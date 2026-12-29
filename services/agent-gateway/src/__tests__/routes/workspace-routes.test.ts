import Fastify, { type FastifyInstance } from 'fastify';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SSHConnection, SSHConnectionManager } from '@openAwork/agent-core';
import type * as AuthModule from '../../infra/auth.js';
import type * as DbModule from '../../infra/db.js';
import { registerErrorHandler } from '../../infra/error-handler.js';
import type * as RequestWorkflowModule from '../../runtime/request-workflow.js';
import type * as SshServiceModule from '../../ssh/ssh-service.js';
import type * as SshStoreModule from '../../ssh/ssh-store.js';
import type * as WorkspaceRoutesModule from '../../routes/workspace.js';
import type * as SshWorkspaceFileIndexModule from '../../workspace/ssh-workspace-file-index.js';
import type * as UserWorkspaceAllowlistModule from '../../workspace/user-workspace-allowlist.js';
import type * as WorkspaceFileIndexModule from '../../workspace/workspace-file-index.js';
import type * as WorkspaceSafetyModule from '../../workspace/workspace-safety.js';
import type * as WorkspaceFilesEventsBusModule from '../../workspace/workspace-files-events-bus.js';
import type { WorkspaceFilesChangedEvent } from '../../workspace/workspace-files-events-bus.js';

const workspaceRoot = mkdtempSync(join(tmpdir(), 'openawork-workspace-routes-'));
const outsideRoot = mkdtempSync(join(tmpdir(), 'openawork-workspace-outside-'));
const projectRoot = join(workspaceRoot, 'demo-project');

process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'workspace-route-test-secret-1234567890';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';
process.env['WORKSPACE_ACCESS_MODE'] = 'restricted';
process.env['WORKSPACE_ROOT'] = workspaceRoot;

let authPlugin: typeof AuthModule.default;
let dbModule: typeof DbModule;
let requestWorkflowPlugin: typeof RequestWorkflowModule.default;
let resetUserWorkspaceAllowlistCache: typeof UserWorkspaceAllowlistModule.__resetUserWorkspaceAllowlistCacheForTest;
let resetWorkspaceFileIndexCache: typeof WorkspaceFileIndexModule.__resetWorkspaceFileIndexCacheForTest;
let invalidateWorkspaceFileIndex: typeof WorkspaceFileIndexModule.invalidateWorkspaceFileIndex;
let workspaceRoutes: typeof WorkspaceRoutesModule.workspaceRoutes;
let workspaceFileSearchThrottle: typeof WorkspaceRoutesModule.workspaceFileSearchThrottle;
let largeFilePreviewGate: typeof WorkspaceRoutesModule.largeFilePreviewGate;
let workspaceFileSearchRateLimit: typeof WorkspaceRoutesModule.WORKSPACE_FILE_SEARCH_RATE_LIMIT;
let setSshService: typeof SshServiceModule.setSshService;
let resetSshServiceForTests: typeof SshServiceModule.__resetSshServiceForTests;
let SshServiceCtor: typeof SshServiceModule.SshService;
let createSshConnection: typeof SshStoreModule.createSshConnection;
let migrateSshTables: typeof SshStoreModule.migrateSshTables;
let resetSshWorkspaceFileIndexCacheForTest: typeof SshWorkspaceFileIndexModule.resetSshWorkspaceFileIndexCacheForTest;
let resolveUnboundSessionWorkspaceFallback: typeof WorkspaceSafetyModule.resolveUnboundSessionWorkspaceFallback;
let resetWorkspaceIgnoreRulesCacheForTest: typeof WorkspaceSafetyModule.__resetWorkspaceIgnoreRulesCacheForTest;
let __clearWorkspaceFilesEventsBusForTesting: typeof WorkspaceFilesEventsBusModule.__clearWorkspaceFilesEventsBusForTesting;
let subscribeToWorkspaceFilesEvents: typeof WorkspaceFilesEventsBusModule.subscribeToWorkspaceFilesEvents;

const USER_ID = 'u-workspace-routes';
const SESSION_ID = 's-workspace-routes';
const SSH_SESSION_ID = 's-workspace-routes-ssh';
const SSH_CONNECTION_ID = 'conn-workspace-routes';
const SSH_REMOTE_ROOT = '/home/dev/remote-project';
const testOnNonWindows = process.platform === 'win32' ? it.skip : it;

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify();
  registerErrorHandler(app);
  await app.register(requestWorkflowPlugin);
  await app.register(authPlugin);
  await app.register(workspaceRoutes);
  await app.ready();
  return app;
}

function bearer(app: FastifyInstance): string {
  return `Bearer ${app.jwt.sign({ sub: USER_ID, email: 'workspace@example.com' })}`;
}

function seedUser(id: string): void {
  dbModule.sqliteRun("INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    id,
    `${id}@example.com`,
  ]);
}

function seedWorkspaceSession(rootPath: string): void {
  dbModule.sqliteRun(
    `INSERT INTO sessions (id, user_id, title, metadata_json, state_status)
     VALUES (?, ?, 'workspace', ?, 'idle')`,
    [SESSION_ID, USER_ID, JSON.stringify({ workingDirectory: rootPath })],
  );
}

function seedSshWorkspaceSession(): void {
  dbModule.sqliteRun(
    `INSERT INTO sessions (id, user_id, title, metadata_json, state_status)
     VALUES (?, ?, 'ssh', ?, 'idle')`,
    [
      SSH_SESSION_ID,
      USER_ID,
      JSON.stringify({
        sshConnectionId: SSH_CONNECTION_ID,
        workingDirectory: SSH_REMOTE_ROOT,
      }),
    ],
  );
}

/** 为任意用户播种一个 SSH 绑定会话（用于跨用户归属校验）。 */
function seedSshSessionForUser(sessionId: string, userId: string): void {
  dbModule.sqliteRun(
    `INSERT INTO sessions (id, user_id, title, metadata_json, state_status)
     VALUES (?, ?, 'ssh', ?, 'idle')`,
    [
      sessionId,
      userId,
      JSON.stringify({
        sshConnectionId: SSH_CONNECTION_ID,
        workingDirectory: SSH_REMOTE_ROOT,
      }),
    ],
  );
}

/** 假 SSH 连接管理器：只提供路由解析与远端 find 所需的最小子集，不建立真实连接。 */
function createFakeSshManager(
  status: SSHConnection['status'],
  execCommandImpl?: (
    connectionId: string,
    command: string,
  ) => Promise<{ stdout: string; stderr: string; exitCode: number }>,
): {
  manager: SSHConnectionManager;
  execCommand: ReturnType<typeof vi.fn>;
} {
  const execCommand = vi.fn(
    execCommandImpl ??
      (async () => ({
        stdout: './src/App.tsx\n./src/utils/format.ts\n',
        stderr: '',
        exitCode: 0,
      })),
  );
  const connection: SSHConnection = {
    id: SSH_CONNECTION_ID,
    name: 'test',
    host: 'example.com',
    port: 22,
    username: 'dev',
    authType: 'password',
    status,
    createdAt: Date.now(),
  };
  const manager: SSHConnectionManager = {
    addConnection: vi.fn(),
    getConnection: vi.fn(() => connection),
    listConnections: vi.fn(() => [connection]),
    connect: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => undefined),
    execCommand,
    readFile: vi.fn(async () => ({
      path: '',
      content: '',
      encoding: 'utf8' as const,
      truncated: false,
    })),
    readFileBytes: vi.fn(async () => ({
      data: Buffer.alloc(0),
      size: 0,
      truncated: false,
      isDirectory: false,
    })),
    writeFile: vi.fn(async () => undefined),
    listFiles: vi.fn(async () => []),
    getStatus: vi.fn(() => status),
  };
  return { manager, execCommand };
}

/** 注册假 SshService 并把指定会话绑定到 SSH_CONNECTION_ID。 */
function registerSshService(
  status: SSHConnection['status'],
  sessionId: string = SSH_SESSION_ID,
  execCommandImpl?: (
    connectionId: string,
    command: string,
  ) => Promise<{ stdout: string; stderr: string; exitCode: number }>,
): ReturnType<typeof vi.fn> {
  const { manager, execCommand } = createFakeSshManager(status, execCommandImpl);
  const service = new SshServiceCtor({ manager });
  service.getBindings().bind(sessionId, SSH_CONNECTION_ID);
  setSshService(service);
  return execCommand;
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.connectDb();
  await dbModule.migrate();
  authPlugin = (await import('../../infra/auth.js')).default;
  requestWorkflowPlugin = (await import('../../runtime/request-workflow.js')).default;
  const workspaceRoutesModule = await import('../../routes/workspace.js');
  workspaceRoutes = workspaceRoutesModule.workspaceRoutes;
  workspaceFileSearchThrottle = workspaceRoutesModule.workspaceFileSearchThrottle;
  largeFilePreviewGate = workspaceRoutesModule.largeFilePreviewGate;
  workspaceFileSearchRateLimit = workspaceRoutesModule.WORKSPACE_FILE_SEARCH_RATE_LIMIT;
  resetUserWorkspaceAllowlistCache = (await import('../../workspace/user-workspace-allowlist.js'))
    .__resetUserWorkspaceAllowlistCacheForTest;
  const workspaceFileIndexModule = await import('../../workspace/workspace-file-index.js');
  resetWorkspaceFileIndexCache = workspaceFileIndexModule.__resetWorkspaceFileIndexCacheForTest;
  invalidateWorkspaceFileIndex = workspaceFileIndexModule.invalidateWorkspaceFileIndex;
  const sshServiceModule = await import('../../ssh/ssh-service.js');
  setSshService = sshServiceModule.setSshService;
  resetSshServiceForTests = sshServiceModule.__resetSshServiceForTests;
  SshServiceCtor = sshServiceModule.SshService;
  const sshStoreModule = await import('../../ssh/ssh-store.js');
  createSshConnection = sshStoreModule.createSshConnection;
  migrateSshTables = sshStoreModule.migrateSshTables;
  // 提前建表，保证每个 beforeEach 都能安全清理 SSH 表（外键 ON）。
  migrateSshTables();
  resetSshWorkspaceFileIndexCacheForTest = (
    await import('../../workspace/ssh-workspace-file-index.js')
  ).resetSshWorkspaceFileIndexCacheForTest;
  resolveUnboundSessionWorkspaceFallback = (await import('../../workspace/workspace-safety.js'))
    .resolveUnboundSessionWorkspaceFallback;
  resetWorkspaceIgnoreRulesCacheForTest = (await import('../../workspace/workspace-safety.js'))
    .__resetWorkspaceIgnoreRulesCacheForTest;
  // 必须动态导入：该模块的导入链会加载 db.ts，若静态导入会在测试文件顶部的
  // 环境变量赋值之前求值，导致 WORKSPACE_ROOT / WORKSPACE_ACCESS_MODE 失效。
  const workspaceFilesEventsBusModule =
    await import('../../workspace/workspace-files-events-bus.js');
  __clearWorkspaceFilesEventsBusForTesting =
    workspaceFilesEventsBusModule.__clearWorkspaceFilesEventsBusForTesting;
  subscribeToWorkspaceFilesEvents = workspaceFilesEventsBusModule.subscribeToWorkspaceFilesEvents;
});

beforeEach(() => {
  rmSync(projectRoot, { recursive: true, force: true });
  mkdirSync(projectRoot, { recursive: true });
  // 外键 ON：SSH 子表先于 users 删除，避免清理 users 时触发约束失败。
  dbModule.sqliteRun('DELETE FROM ssh_dialogs', []);
  dbModule.sqliteRun('DELETE FROM ssh_session_bindings', []);
  dbModule.sqliteRun('DELETE FROM ssh_connections', []);
  dbModule.sqliteRun('DELETE FROM sessions', []);
  dbModule.sqliteRun('DELETE FROM users', []);
  resetUserWorkspaceAllowlistCache();
  resetWorkspaceIgnoreRulesCacheForTest();
  resetWorkspaceFileIndexCache();
  resetSshWorkspaceFileIndexCacheForTest();
  resetSshServiceForTests(null);
  workspaceFileSearchThrottle.reset();
  // 门控是进程级状态：跨用例残留会让人为占位的槽位泄漏到其它用例。
  largeFilePreviewGate.reset();
  seedUser(USER_ID);
  seedWorkspaceSession(projectRoot);
});

afterAll(async () => {
  await dbModule.closeDb();
  rmSync(projectRoot, { recursive: true, force: true });
  rmSync(workspaceRoot, { recursive: true, force: true });
  rmSync(outsideRoot, { recursive: true, force: true });
});

describe('workspace routes', () => {
  it('GET /workspace/validate 对全局工作区白名单外路径返回中文 403', async () => {
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: `/workspace/validate?path=${encodeURIComponent(outsideRoot)}`,
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({
        valid: false,
        path: outsideRoot,
        error: '工作区路径不在允许范围内。',
      });
    } finally {
      await app.close();
    }
  });

  it('GET /workspace/tree 对用户未注册的工作区路径返回中文权限错误', async () => {
    const otherProject = join(workspaceRoot, 'other-project');
    mkdirSync(otherProject, { recursive: true });

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: `/workspace/tree?path=${encodeURIComponent(otherProject)}&depth=1`,
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({
        error: '当前账号无权访问该工作区路径。',
      });
    } finally {
      await app.close();
    }
  });

  it('GET /workspace/tree 对文件路径返回中文文件夹错误', async () => {
    const filePath = join(projectRoot, 'README.md');
    writeFileSync(filePath, '# demo\n', 'utf8');

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: `/workspace/tree?path=${encodeURIComponent(filePath)}&depth=1`,
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({
        nodes: [],
        error: '目标路径不是文件夹。',
      });
    } finally {
      await app.close();
    }
  });

  it('GET /workspace/tree 只剪 node_modules：.git / dist / temp 等目录一律可见', async () => {
    for (const dir of ['.git', 'dist', 'temp', '.vscode', 'node_modules']) {
      mkdirSync(join(projectRoot, dir), { recursive: true });
    }
    // `.gitignore` 命中项（`temp/` / `dist/`）与内置硬拒绝项（`.git`）都必须出现在
    // 树里：可见性只由 `WORKSPACE_TREE_IGNORED_DIRS` 决定，与 `.gitignore` /
    // 访问控制解耦。曾经的实现拿 `shouldIgnore` 当树的可见性判据，于是这些目录
    // 整片消失且界面没有任何解释。
    writeFileSync(join(projectRoot, '.gitignore'), 'temp/\ndist/\n', 'utf8');

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: `/workspace/tree?path=${encodeURIComponent(projectRoot)}&depth=1`,
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(200);
      const names = (response.json() as { nodes: Array<{ name: string }> }).nodes.map(
        (node) => node.name,
      );
      expect(names).toContain('.git');
      expect(names).toContain('dist');
      expect(names).toContain('temp');
      expect(names).toContain('.vscode');
      expect(names).not.toContain('node_modules');
    } finally {
      await app.close();
    }
  });

  it('GET /workspace/file 对超出指定 workspaceRoot 的文件返回中文越界错误', async () => {
    const filePath = join(projectRoot, 'notes.txt');
    const nestedRoot = join(projectRoot, 'nested');
    mkdirSync(nestedRoot, { recursive: true });
    writeFileSync(filePath, 'hello', 'utf8');

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url:
          `/workspace/file?path=${encodeURIComponent(filePath)}` +
          `&workspaceRoot=${encodeURIComponent(nestedRoot)}`,
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(403);
      // 越界文案必须带上目标与边界根：只给一句「超出当前工作区范围」，用户无法
      // 自查是哪个根在生效（2026-11-30 排障包的 14 条 403 全部只能靠猜）。
      const body = response.json() as { error: string };
      expect(body.error).toContain('目标路径超出当前工作区范围：');
      expect(body.error).toContain(filePath);
      expect(body.error).toContain(nestedRoot);
    } finally {
      await app.close();
    }
  });

  it('GET /workspace/file 带 allowOutsideWorkspace=1 时允许读取 workspaceRoot 之外的文件', async () => {
    const filePath = join(projectRoot, 'notes.txt');
    const nestedRoot = join(projectRoot, 'nested');
    mkdirSync(nestedRoot, { recursive: true });
    writeFileSync(filePath, 'hello', 'utf8');

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url:
          `/workspace/file?path=${encodeURIComponent(filePath)}` +
          `&workspaceRoot=${encodeURIComponent(nestedRoot)}&allowOutsideWorkspace=1`,
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ path: filePath, content: 'hello' });
    } finally {
      await app.close();
    }
  });

  it('GET /workspace/file/binary 带 allowOutsideWorkspace=1 时越界可读，缺省仍 403', async () => {
    const filePath = join(projectRoot, 'notes.bin');
    const nestedRoot = join(projectRoot, 'nested');
    mkdirSync(nestedRoot, { recursive: true });
    writeFileSync(filePath, 'binary-bytes', 'utf8');

    const app = await buildApp();
    try {
      const denied = await app.inject({
        method: 'GET',
        url:
          `/workspace/file/binary?path=${encodeURIComponent(filePath)}` +
          `&workspaceRoot=${encodeURIComponent(nestedRoot)}`,
        headers: { authorization: bearer(app) },
      });
      expect(denied.statusCode).toBe(403);

      const allowed = await app.inject({
        method: 'GET',
        url:
          `/workspace/file/binary?path=${encodeURIComponent(filePath)}` +
          `&workspaceRoot=${encodeURIComponent(nestedRoot)}&allowOutsideWorkspace=1`,
        headers: { authorization: bearer(app) },
      });
      expect(allowed.statusCode).toBe(200);
      expect(allowed.body).toBe('binary-bytes');
    } finally {
      await app.close();
    }
  });

  it('GET /workspace/file/stat 带 allowOutsideWorkspace=1 时越界可读，缺省仍 403', async () => {
    const filePath = join(projectRoot, 'notes.txt');
    const nestedRoot = join(projectRoot, 'nested');
    mkdirSync(nestedRoot, { recursive: true });
    writeFileSync(filePath, 'hello', 'utf8');

    const app = await buildApp();
    try {
      const denied = await app.inject({
        method: 'GET',
        url:
          `/workspace/file/stat?path=${encodeURIComponent(filePath)}` +
          `&workspaceRoot=${encodeURIComponent(nestedRoot)}`,
        headers: { authorization: bearer(app) },
      });
      expect(denied.statusCode).toBe(403);

      const allowed = await app.inject({
        method: 'GET',
        url:
          `/workspace/file/stat?path=${encodeURIComponent(filePath)}` +
          `&workspaceRoot=${encodeURIComponent(nestedRoot)}&allowOutsideWorkspace=1`,
        headers: { authorization: bearer(app) },
      });
      expect(allowed.statusCode).toBe(200);
      expect(allowed.json()).toMatchObject({ path: filePath, exists: true, isFile: true });
    } finally {
      await app.close();
    }
  });

  it('只读预览放行 .agentignore 命中的文件，但内置敏感文件仍拒绝', async () => {
    writeFileSync(join(workspaceRoot, '.agentignore'), '.agentdocs/workflow/old-plan.md\n', 'utf8');
    const docDir = join(projectRoot, '.agentdocs', 'workflow');
    mkdirSync(docDir, { recursive: true });
    const docPath = join(docDir, 'old-plan.md');
    writeFileSync(docPath, '# old plan\n', 'utf8');
    const envPath = join(projectRoot, '.env');
    writeFileSync(envPath, 'TOKEN=1', 'utf8');

    const app = await buildApp();
    try {
      const query = `path=${encodeURIComponent(docPath)}&workspaceRoot=${encodeURIComponent(projectRoot)}`;
      const preview = await app.inject({
        method: 'GET',
        url: `/workspace/file?${query}`,
        headers: { authorization: bearer(app) },
      });
      expect(preview.statusCode).toBe(200);
      expect(preview.json()).toMatchObject({ path: docPath, content: '# old plan\n' });

      const stat = await app.inject({
        method: 'GET',
        url: `/workspace/file/stat?${query}`,
        headers: { authorization: bearer(app) },
      });
      expect(stat.statusCode).toBe(200);

      const binary = await app.inject({
        method: 'GET',
        url: `/workspace/file/binary?${query}`,
        headers: { authorization: bearer(app) },
      });
      expect(binary.statusCode).toBe(200);

      const envDenied = await app.inject({
        method: 'GET',
        url: `/workspace/file?path=${encodeURIComponent(envPath)}&workspaceRoot=${encodeURIComponent(projectRoot)}`,
        headers: { authorization: bearer(app) },
      });
      expect(envDenied.statusCode).toBe(403);
      expect(envDenied.json()).toMatchObject({
        error: '目标路径已被工作区忽略规则拦截。',
      });
    } finally {
      await app.close();
      rmSync(join(workspaceRoot, '.agentignore'), { force: true });
    }
  });

  it('allowOutsideWorkspace=1 不绕过用户 allowlist 与忽略规则保护', async () => {
    const nestedRoot = join(projectRoot, 'nested');
    mkdirSync(nestedRoot, { recursive: true });
    const otherProject = join(workspaceRoot, 'other-project');
    mkdirSync(otherProject, { recursive: true });
    const otherFile = join(otherProject, 'secret.txt');
    writeFileSync(otherFile, 'secret', 'utf8');
    const envFile = join(projectRoot, '.env');
    writeFileSync(envFile, 'TOKEN=1', 'utf8');

    const app = await buildApp();
    try {
      const allowlistDenied = await app.inject({
        method: 'GET',
        url:
          `/workspace/file?path=${encodeURIComponent(otherFile)}` +
          `&workspaceRoot=${encodeURIComponent(nestedRoot)}&allowOutsideWorkspace=1`,
        headers: { authorization: bearer(app) },
      });
      expect(allowlistDenied.statusCode).toBe(403);
      expect(allowlistDenied.json()).toMatchObject({
        error: '当前账号无权访问该工作区路径。',
      });

      const ignoreDenied = await app.inject({
        method: 'GET',
        url:
          `/workspace/file?path=${encodeURIComponent(envFile)}` +
          `&workspaceRoot=${encodeURIComponent(nestedRoot)}&allowOutsideWorkspace=1`,
        headers: { authorization: bearer(app) },
      });
      expect(ignoreDenied.statusCode).toBe(403);
      expect(ignoreDenied.json()).toMatchObject({
        error: '目标路径已被工作区忽略规则拦截。',
      });
    } finally {
      await app.close();
    }
  });

  /** 未绑定工作区的普通 chat 会话：文件读取应回退到「未绑定会话默认工作区」。 */
  function seedUnboundSession(sessionId: string): void {
    dbModule.sqliteRun(
      `INSERT INTO sessions (id, user_id, title, metadata_json, state_status)
       VALUES (?, ?, 'chat', '{}', 'idle')`,
      [sessionId, USER_ID],
    );
  }

  it('GET /workspace/file 未绑定工作区会话按默认工作区解析相对路径', async () => {
    const unboundSessionId = 's-workspace-routes-unbound';
    seedUnboundSession(unboundSessionId);
    const defaultRoot = resolveUnboundSessionWorkspaceFallback();
    mkdirSync(defaultRoot, { recursive: true });
    const fileName = 'news-2026-10-06_10-12-detail.md';
    const filePath = join(defaultRoot, fileName);
    writeFileSync(filePath, '# 默认工作区里的笔记\n', 'utf8');

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url:
          `/workspace/file?path=${encodeURIComponent(fileName)}` +
          `&sessionId=${encodeURIComponent(unboundSessionId)}`,
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body).toMatchObject({
        path: filePath,
        content: '# 默认工作区里的笔记\n',
        truncated: false,
      });
      expect(typeof body.etag).toBe('string');
      expect(body.etag.length).toBeGreaterThan(0);
    } finally {
      await app.close();
    }
  });

  it('GET /workspace/file/binary 未绑定工作区会话按默认工作区解析相对路径', async () => {
    const unboundSessionId = 's-workspace-routes-unbound-binary';
    seedUnboundSession(unboundSessionId);
    const defaultRoot = resolveUnboundSessionWorkspaceFallback();
    mkdirSync(defaultRoot, { recursive: true });
    const payload = Buffer.from('%PDF-1.4 unbound', 'utf8');
    writeFileSync(join(defaultRoot, 'unbound-report.pdf'), payload);

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url:
          `/workspace/file/binary?path=${encodeURIComponent('unbound-report.pdf')}` +
          `&sessionId=${encodeURIComponent(unboundSessionId)}`,
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toContain('application/pdf');
      expect(response.rawPayload.equals(payload)).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('未绑定会话只在绝对路径位于默认工作区内时放行', async () => {
    const unboundSessionId = 's-workspace-routes-unbound-absolute';
    seedUnboundSession(unboundSessionId);
    const defaultRoot = resolveUnboundSessionWorkspaceFallback();
    mkdirSync(defaultRoot, { recursive: true });
    const insidePath = join(defaultRoot, 'unbound-absolute.md');
    writeFileSync(insidePath, '# 默认工作区内的绝对路径\n', 'utf8');
    const outsidePath = join(outsideRoot, 'not-in-default-workspace.md');
    writeFileSync(outsidePath, '# 越界\n', 'utf8');

    const app = await buildApp();
    try {
      const insideResponse = await app.inject({
        method: 'GET',
        url:
          `/workspace/file?path=${encodeURIComponent(insidePath)}` +
          `&sessionId=${encodeURIComponent(unboundSessionId)}`,
        headers: { authorization: bearer(app) },
      });
      const outsideResponse = await app.inject({
        method: 'GET',
        url:
          `/workspace/file?path=${encodeURIComponent(outsidePath)}` +
          `&sessionId=${encodeURIComponent(unboundSessionId)}`,
        headers: { authorization: bearer(app) },
      });

      expect(insideResponse.statusCode).toBe(200);
      expect(insideResponse.json()).toMatchObject({
        path: insidePath,
        content: '# 默认工作区内的绝对路径\n',
      });
      expect(outsideResponse.statusCode).toBe(403);
      expect(outsideResponse.json()).toMatchObject({ error: '工作区路径不在允许范围内。' });
    } finally {
      await app.close();
    }
  });

  it('未绑定会话的相对路径越出默认工作区时返回中文 403', async () => {
    const unboundSessionId = 's-workspace-routes-unbound-escape';
    seedUnboundSession(unboundSessionId);
    const defaultRoot = resolveUnboundSessionWorkspaceFallback();
    mkdirSync(defaultRoot, { recursive: true });
    writeFileSync(join(defaultRoot, '..', 'outside-of-default.txt'), 'leak', 'utf8');

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url:
          `/workspace/file?path=${encodeURIComponent('../outside-of-default.txt')}` +
          `&sessionId=${encodeURIComponent(unboundSessionId)}`,
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({ error: '工作区路径不在允许范围内。' });
    } finally {
      await app.close();
    }
  });

  it('team 会话未绑定工作区时不回退到默认工作区', async () => {
    const teamSessionId = 's-workspace-routes-team-unbound';
    dbModule.sqliteRun(
      `INSERT INTO sessions (id, user_id, title, metadata_json, state_status, role_layer)
       VALUES (?, ?, 'team', '{}', 'idle', 'executor')`,
      [teamSessionId, USER_ID],
    );
    const defaultRoot = resolveUnboundSessionWorkspaceFallback();
    mkdirSync(defaultRoot, { recursive: true });
    writeFileSync(join(defaultRoot, 'team-note.md'), 'team', 'utf8');

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url:
          `/workspace/file?path=${encodeURIComponent('team-note.md')}` +
          `&sessionId=${encodeURIComponent(teamSessionId)}`,
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({ error: '工作区路径不在允许范围内。' });
    } finally {
      await app.close();
    }
  });

  it('已绑定工作目录的会话不会被改写到默认工作区', async () => {
    // SESSION_ID 在 beforeEach 中绑定到 projectRoot。
    const defaultRoot = resolveUnboundSessionWorkspaceFallback();
    mkdirSync(defaultRoot, { recursive: true });
    writeFileSync(join(defaultRoot, 'bound-note.md'), '# 默认工作区', 'utf8');

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url:
          `/workspace/file?path=${encodeURIComponent('bound-note.md')}` +
          `&sessionId=${encodeURIComponent(SESSION_ID)}`,
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({ error: '工作区路径不在允许范围内。' });
    } finally {
      await app.close();
    }
  });

  it('GET /workspace/tree 未绑定工作区会话按默认工作区解析相对路径', async () => {
    const unboundSessionId = 's-workspace-routes-unbound-tree';
    seedUnboundSession(unboundSessionId);
    const defaultRoot = resolveUnboundSessionWorkspaceFallback();
    mkdirSync(join(defaultRoot, 'unbound-tree'), { recursive: true });
    writeFileSync(join(defaultRoot, 'unbound-tree', 'digest.md'), '# 摘要\n', 'utf8');

    const app = await buildApp();
    try {
      // 真实前端（fetchTreeWithIdentity）会把当前浏览根作为 workspaceRoot
      // 下发：未绑定会话下就是默认工作区根，必须通过收窄校验。
      const response = await app.inject({
        method: 'GET',
        url:
          `/workspace/tree?path=${encodeURIComponent('unbound-tree')}&depth=1` +
          `&sessionId=${encodeURIComponent(unboundSessionId)}` +
          `&workspaceRoot=${encodeURIComponent(defaultRoot)}`,
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json() as { nodes: Array<{ name: string; path: string }> };
      const digest = body.nodes.find((node) => node.name === 'digest.md');
      expect(digest?.path).toBe(join(defaultRoot, 'unbound-tree', 'digest.md'));
    } finally {
      await app.close();
    }
  });

  it('GET /workspace/files/search 未绑定工作区会话按默认工作区解析相对路径', async () => {
    const unboundSessionId = 's-workspace-routes-unbound-search';
    seedUnboundSession(unboundSessionId);
    const defaultRoot = resolveUnboundSessionWorkspaceFallback();
    mkdirSync(join(defaultRoot, 'unbound-search'), { recursive: true });
    writeFileSync(
      join(defaultRoot, 'unbound-search', 'target.ts'),
      'export const target = 1;\n',
      'utf8',
    );

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url:
          `/workspace/files/search?path=${encodeURIComponent('unbound-search')}` +
          `&q=${encodeURIComponent('target')}` +
          `&sessionId=${encodeURIComponent(unboundSessionId)}`,
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json() as { files: string[]; root: string };
      expect(body.root).toBe(join(defaultRoot, 'unbound-search'));
      expect(body.files).toContain('target.ts');
    } finally {
      await app.close();
    }
  });

  it('PUT /workspace/file 未绑定工作区会话按默认工作区回退保存', async () => {
    const unboundSessionId = 's-workspace-routes-unbound-put';
    seedUnboundSession(unboundSessionId);
    const defaultRoot = resolveUnboundSessionWorkspaceFallback();
    mkdirSync(defaultRoot, { recursive: true });
    const filePath = join(defaultRoot, 'unbound-put.md');
    writeFileSync(filePath, '# 旧内容\n', 'utf8');

    const app = await buildApp();
    try {
      // 真实前端（文件编辑器写操作）会带上当前浏览根 workspaceRoot：
      // 未绑定会话下即默认工作区根，必须通过收窄校验。
      const response = await app.inject({
        method: 'PUT',
        url: '/workspace/file',
        payload: {
          path: filePath,
          content: '# 新内容\n',
          sessionId: unboundSessionId,
          workspaceRoot: defaultRoot,
        },
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ success: true, path: filePath });
      expect(readFileSync(filePath, 'utf8')).toBe('# 新内容\n');
    } finally {
      await app.close();
    }
  });

  it('PUT /workspace/file 自上次读取后被改动返回 409，force 可覆盖', async () => {
    const filePath = join(projectRoot, 'conflict-write.md');
    writeFileSync(filePath, 'v1', 'utf8');
    const fileReads = await import('../../session/session-file-reads.js');
    fileReads.recordFileRead(SESSION_ID, filePath);
    writeFileSync(filePath, 'v2-changed', 'utf8');

    const app = await buildApp();
    try {
      const conflict = await app.inject({
        method: 'PUT',
        url: '/workspace/file',
        payload: { path: filePath, content: 'v2-from-editor', sessionId: SESSION_ID },
        headers: { authorization: bearer(app) },
      });
      expect(conflict.statusCode).toBe(409);
      expect(conflict.json()).toMatchObject({ code: 'file_changed_since_read' });
      expect(readFileSync(filePath, 'utf8')).toBe('v2-changed');

      const forced = await app.inject({
        method: 'PUT',
        url: '/workspace/file',
        payload: {
          force: true,
          path: filePath,
          content: 'v2-from-editor',
          sessionId: SESSION_ID,
        },
        headers: { authorization: bearer(app) },
      });
      expect(forced.statusCode).toBe(200);
      expect(readFileSync(filePath, 'utf8')).toBe('v2-from-editor');
    } finally {
      await app.close();
    }
  });

  it('DELETE /workspace/entry 未绑定工作区会话可删除默认工作区内条目，但禁止删除根自身', async () => {
    const unboundSessionId = 's-workspace-routes-unbound-delete';
    seedUnboundSession(unboundSessionId);
    const defaultRoot = resolveUnboundSessionWorkspaceFallback();
    mkdirSync(defaultRoot, { recursive: true });
    const filePath = join(defaultRoot, 'unbound-delete.md');
    writeFileSync(filePath, 'delete-me', 'utf8');

    const app = await buildApp();
    try {
      const deleteFile = await app.inject({
        method: 'DELETE',
        url:
          `/workspace/entry?path=${encodeURIComponent(filePath)}` +
          `&sessionId=${encodeURIComponent(unboundSessionId)}`,
        headers: { authorization: bearer(app) },
      });
      expect(deleteFile.statusCode).toBe(200);
      expect(deleteFile.json()).toMatchObject({ ok: true, path: filePath });
      expect(() => readFileSync(filePath, 'utf8')).toThrow();

      const deleteRoot = await app.inject({
        method: 'DELETE',
        url:
          `/workspace/entry?path=${encodeURIComponent(defaultRoot)}` +
          `&sessionId=${encodeURIComponent(unboundSessionId)}`,
        headers: { authorization: bearer(app) },
      });
      expect(deleteRoot.statusCode).toBe(400);
      expect(deleteRoot.json()).toMatchObject({ error: '不能直接操作工作区根目录。' });
    } finally {
      await app.close();
    }
  });

  it('POST /workspace/rename 未绑定工作区会话按默认工作区回退重命名', async () => {
    const unboundSessionId = 's-workspace-routes-unbound-rename';
    seedUnboundSession(unboundSessionId);
    const defaultRoot = resolveUnboundSessionWorkspaceFallback();
    mkdirSync(defaultRoot, { recursive: true });
    const oldPath = join(defaultRoot, 'unbound-rename-old.md');
    const newPath = join(defaultRoot, 'unbound-rename-new.md');
    // 这里用的是「默认工作区」这个**真实**目录，不走 tmp 夹。上一次运行残留的
    // newPath 会让本次 rename 直接撞 `target already exists` → 409，用例第二次跑
    // 必红（首次跑绿只是因为它从没被清过）。先清干净，并在 finally 里收拾现场。
    rmSync(oldPath, { force: true });
    rmSync(newPath, { force: true });
    writeFileSync(oldPath, 'rename-me', 'utf8');

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workspace/rename',
        payload: { oldPath, newPath, sessionId: unboundSessionId },
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ ok: true, oldPath, newPath });
      expect(readFileSync(newPath, 'utf8')).toBe('rename-me');
    } finally {
      await app.close();
      // 必须收拾现场：这两个文件落在真实默认工作区里，不删就会污染下一次运行。
      rmSync(oldPath, { force: true });
      rmSync(newPath, { force: true });
    }
  });

  it('大文件预览并发饱和时返回中文 429 与 Retry-After', async () => {
    const filePath = join(projectRoot, 'big-2mb.txt');
    writeFileSync(filePath, Buffer.alloc(2 * 1024 * 1024, 97));

    const app = await buildApp();
    // 确定性做法：直接占满门控槽位，而不是靠并发时序碰撞。
    // key 形如 `${userId}::${parsed.workspaceRoot}`，此请求未带 workspaceRoot。
    const held = [
      await largeFilePreviewGate.acquire(`${USER_ID}::`),
      await largeFilePreviewGate.acquire(`${USER_ID}::`),
    ];
    try {
      const response = await app.inject({
        method: 'GET',
        url: `/workspace/file?path=${encodeURIComponent(filePath)}`,
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(429);
      expect(response.headers['retry-after']).toBeTruthy();
      expect(response.json()).toMatchObject({
        error: '大文件预览请求过多或等待超时，请稍后重试。',
      });
    } finally {
      for (const slot of held) slot.release?.();
      await app.close();
    }
  });

  it('小文件不计入并发预算：槽位占满时仍可正常读取', async () => {
    const filePath = join(projectRoot, 'small.txt');
    writeFileSync(filePath, 'tiny');

    const app = await buildApp();
    const held = [
      await largeFilePreviewGate.acquire(`${USER_ID}::`),
      await largeFilePreviewGate.acquire(`${USER_ID}::`),
    ];
    try {
      const response = await app.inject({
        method: 'GET',
        url: `/workspace/file?path=${encodeURIComponent(filePath)}`,
        headers: { authorization: bearer(app) },
      });

      // 大文件阈值是 1MB：小文件不该被大文件预算牵连。
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ content: 'tiny' });
    } finally {
      for (const slot of held) slot.release?.();
      await app.close();
    }
  });

  it('GET /workspace/file 对超过 10MB 的文件返回中文 413（不截断）', async () => {
    const filePath = join(projectRoot, 'too-large.txt');
    writeFileSync(filePath, Buffer.alloc(10 * 1024 * 1024 + 1, 97));

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: `/workspace/file?path=${encodeURIComponent(filePath)}`,
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(413);
      expect(response.json()).toMatchObject({
        error: '文件超过 10MB 预览上限，暂不支持预览与编辑。请下载后用本地应用打开。',
      });
    } finally {
      await app.close();
    }
  });

  it('GET /workspace/file 对恰好 10MB 的文件完整返回且 truncated 为 false', async () => {
    const filePath = join(projectRoot, 'edge-size.txt');
    writeFileSync(filePath, Buffer.alloc(10 * 1024 * 1024, 97));

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: `/workspace/file?path=${encodeURIComponent(filePath)}`,
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json() as { content: string; truncated: boolean };
      expect(body.truncated).toBe(false);
      expect(body.content.length).toBe(10 * 1024 * 1024);
    } finally {
      await app.close();
    }
  });

  it('GET /workspace/file 首次返回弱 ETag，且文本端点用 no-cache 允许回源验证', async () => {
    const filePath = join(projectRoot, 'etag-first.txt');
    writeFileSync(filePath, 'first version\n', 'utf8');

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: `/workspace/file?path=${encodeURIComponent(filePath)}`,
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(200);
      const etag = response.headers['etag'];
      expect(typeof etag).toBe('string');
      // 弱校验标签：来自 stat 元数据（size + mtime），不是内容哈希。
      expect(etag as string).toMatch(/^W\/"f-\d+-\d+"$/);
      // `no-cache` = 允许缓存但每次使用前必须回源验证（≠ `no-store`）：
      // 文本是用户可能正在编辑的内容，新鲜度优先于省一次往返。
      expect(response.headers['cache-control']).toBe('private, no-cache');
    } finally {
      await app.close();
    }
  });

  it('GET /workspace/file 携带匹配的 If-None-Match 时返回 304 且无响应体', async () => {
    const filePath = join(projectRoot, 'etag-304.txt');
    writeFileSync(filePath, 'stable content\n', 'utf8');

    const app = await buildApp();
    try {
      const url = `/workspace/file?path=${encodeURIComponent(filePath)}`;
      const headers = { authorization: bearer(app) };

      const first = await app.inject({ method: 'GET', url, headers });
      expect(first.statusCode).toBe(200);
      const etag = first.headers['etag'] as string;

      const second = await app.inject({
        method: 'GET',
        url,
        headers: { ...headers, 'if-none-match': etag },
      });

      expect(second.statusCode).toBe(304);
      // 304 必须没有响应体：省下的正是这一整份文件内容。
      expect(second.body).toBe('');
      expect(second.headers['etag']).toBe(etag);
    } finally {
      await app.close();
    }
  });

  it('GET /workspace/file 客户端去掉 W/ 前缀回传时仍命中 304（弱比较）', async () => {
    const filePath = join(projectRoot, 'etag-weak-compare.txt');
    writeFileSync(filePath, 'weak compare\n', 'utf8');

    const app = await buildApp();
    try {
      const url = `/workspace/file?path=${encodeURIComponent(filePath)}`;
      const headers = { authorization: bearer(app) };
      const first = await app.inject({ method: 'GET', url, headers });
      const etag = first.headers['etag'] as string;

      const second = await app.inject({
        method: 'GET',
        url,
        headers: { ...headers, 'if-none-match': etag.replace('W/', '') },
      });

      expect(second.statusCode).toBe(304);
    } finally {
      await app.close();
    }
  });

  it('GET /workspace/file 文件被改写后同一个 If-None-Match 不再命中', async () => {
    const filePath = join(projectRoot, 'etag-changed.txt');
    writeFileSync(filePath, 'before\n', 'utf8');
    // 显式固定 mtime，避免「同一毫秒内两次写入」让本用例偶发失效。
    utimesSync(filePath, new Date(1_700_000_000_000), new Date(1_700_000_000_000));

    const app = await buildApp();
    try {
      const url = `/workspace/file?path=${encodeURIComponent(filePath)}`;
      const headers = { authorization: bearer(app) };
      const first = await app.inject({ method: 'GET', url, headers });
      const etag = first.headers['etag'] as string;

      writeFileSync(filePath, 'after\n', 'utf8');
      utimesSync(filePath, new Date(1_700_000_001_000), new Date(1_700_000_001_000));

      const second = await app.inject({
        method: 'GET',
        url,
        headers: { ...headers, 'if-none-match': etag },
      });

      // 内容已变必须回完整响应，否则客户端会一直用旧内容（数据损坏级后果）。
      expect(second.statusCode).toBe(200);
      expect(second.json()).toMatchObject({ content: 'after\n' });
      expect(second.headers['etag']).not.toBe(etag);
    } finally {
      await app.close();
    }
  });

  it('GET /workspace/file 超过 10MB 时 413 优先于 304', async () => {
    const filePath = join(projectRoot, 'etag-too-large.txt');
    writeFileSync(filePath, Buffer.alloc(10 * 1024 * 1024 + 1, 97));

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: `/workspace/file?path=${encodeURIComponent(filePath)}`,
        // `*` 对任何当前表示都算命中：若实现把 304 判定放在体积检查之前，
        // 这里会错误地回 304，客户端就会以为自己手里有这份超限文件的内容。
        headers: { authorization: bearer(app), 'if-none-match': '*' },
      });

      expect(response.statusCode).toBe(413);
      expect(response.json()).toMatchObject({
        error: '文件超过 10MB 预览上限，暂不支持预览与编辑。请下载后用本地应用打开。',
      });
    } finally {
      await app.close();
    }
  });

  it('GET /workspace/file/binary 命中 If-None-Match 时返回 304，且保留 max-age=30', async () => {
    const filePath = join(projectRoot, 'etag-binary.bin');
    const payload = Buffer.from([0x00, 0x01, 0x02, 0x03, 0xff]);
    writeFileSync(filePath, payload);

    const app = await buildApp();
    try {
      const url = `/workspace/file/binary?path=${encodeURIComponent(filePath)}`;
      const headers = { authorization: bearer(app) };

      const first = await app.inject({ method: 'GET', url, headers });
      expect(first.statusCode).toBe(200);
      expect(first.rawPayload.equals(payload)).toBe(true);
      const etag = first.headers['etag'] as string;
      expect(etag).toMatch(/^W\/"f-\d+-\d+"$/);
      // 二进制是图片 / PDF / 字体这类几乎只读的内容：30s 内连请求都不发最快，
      // 30s 后才走条件请求拿 304。与文本端点的 `no-cache` 刻意不同。
      expect(first.headers['cache-control']).toBe('private, max-age=30');

      const second = await app.inject({
        method: 'GET',
        url,
        headers: { ...headers, 'if-none-match': etag },
      });

      expect(second.statusCode).toBe(304);
      expect(second.rawPayload.length).toBe(0);
    } finally {
      await app.close();
    }
  });

  it('304 不占用大文件预览的并发预算', async () => {
    const filePath = join(projectRoot, 'etag-big-cached.txt');
    writeFileSync(filePath, Buffer.alloc(2 * 1024 * 1024, 97));

    const app = await buildApp();
    try {
      const url = `/workspace/file?path=${encodeURIComponent(filePath)}`;
      const headers = { authorization: bearer(app) };
      const first = await app.inject({ method: 'GET', url, headers });
      const etag = first.headers['etag'] as string;

      // 占满该 key 的两个槽位：命中 304 时不该读文件，也就不该排队。
      const held = [
        await largeFilePreviewGate.acquire(`${USER_ID}::`),
        await largeFilePreviewGate.acquire(`${USER_ID}::`),
      ];
      try {
        const cached = await app.inject({
          method: 'GET',
          url,
          headers: { ...headers, 'if-none-match': etag },
        });
        // 槽位全满时仍然 304：证明条件请求分支在门控之前返回。若哪天有人把
        // 304 判定挪到 gate 之后，这里会变成 429（排队 8s 后超时）。
        expect(cached.statusCode).toBe(304);
      } finally {
        for (const slot of held) slot.release?.();
      }
    } finally {
      await app.close();
    }
  });

  testOnNonWindows('跨主机 Windows 路径返回明确的中文 400 错误', async () => {
    const windowsPath =
      'E:\\01Project\\appearance-automation\\appearance-automation-web-react\\src\\App.tsx';
    const app = await buildApp();
    try {
      const requests = await Promise.all([
        app.inject({
          method: 'GET',
          url: `/workspace/file?path=${encodeURIComponent(windowsPath)}`,
          headers: { authorization: bearer(app) },
        }),
        app.inject({
          method: 'GET',
          url: `/workspace/file/binary?path=${encodeURIComponent(windowsPath)}`,
          headers: { authorization: bearer(app) },
        }),
        app.inject({
          method: 'GET',
          url: `/workspace/validate?path=${encodeURIComponent(windowsPath)}`,
          headers: { authorization: bearer(app) },
        }),
      ]);

      for (const response of requests) {
        expect(response.statusCode).toBe(400);
        expect(response.json()).toMatchObject({
          name: 'BadRequest',
          data: {
            message: expect.stringMatching(/当前网关运行在 .*，无法访问 Windows 路径/),
          },
        });
      }
    } finally {
      await app.close();
    }
  });

  it('POST /workspace/file 对已存在文件返回中文 409', async () => {
    const filePath = join(projectRoot, 'existing.ts');
    writeFileSync(filePath, 'export {};\n', 'utf8');

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workspace/file',
        headers: {
          authorization: bearer(app),
          'content-type': 'application/json',
        },
        payload: {
          path: filePath,
          content: 'next',
        },
      });

      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({
        error: '目标文件已存在。',
      });
    } finally {
      await app.close();
    }
  });

  it('GET /workspace/review/diff 对非法 filePath 返回中文 400', async () => {
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url:
          `/workspace/review/diff?path=${encodeURIComponent(projectRoot)}` +
          `&filePath=${encodeURIComponent('../escape.ts')}`,
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({
        diff: '',
        error: '目标文件路径无效。',
      });
    } finally {
      await app.close();
    }
  });

  it('DELETE /workspace/entry 支持基于 session 工作区解析相对路径', async () => {
    const filePath = join(projectRoot, 'src', 'index.ts');
    mkdirSync(join(projectRoot, 'src'), { recursive: true });
    writeFileSync(filePath, 'export {};\n', 'utf8');

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'DELETE',
        url:
          `/workspace/entry?path=${encodeURIComponent('src/index.ts')}` +
          `&sessionId=${encodeURIComponent(SESSION_ID)}`,
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ ok: true, path: filePath });
    } finally {
      await app.close();
    }
  });

  it('POST /workspace/rename 支持基于 session 工作区解析相对路径', async () => {
    const sourcePath = join(projectRoot, 'src', 'index.ts');
    const targetPath = join(projectRoot, 'src', 'main.ts');
    mkdirSync(join(projectRoot, 'src'), { recursive: true });
    writeFileSync(sourcePath, 'export {};\n', 'utf8');

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workspace/rename',
        headers: {
          authorization: bearer(app),
          'content-type': 'application/json',
        },
        payload: {
          oldPath: 'src/index.ts',
          newPath: 'src/main.ts',
          sessionId: SESSION_ID,
        },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        ok: true,
        oldPath: sourcePath,
        newPath: targetPath,
      });
    } finally {
      await app.close();
    }
  });

  it('POST /workspace/rename 在目标已存在时返回中文 409 且不覆盖目标文件', async () => {
    const sourcePath = join(projectRoot, 'src', 'index.ts');
    const targetPath = join(projectRoot, 'src', 'main.ts');
    mkdirSync(join(projectRoot, 'src'), { recursive: true });
    writeFileSync(sourcePath, 'source\n', 'utf8');
    writeFileSync(targetPath, 'target\n', 'utf8');

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workspace/rename',
        headers: {
          authorization: bearer(app),
          'content-type': 'application/json',
        },
        payload: {
          oldPath: 'src/index.ts',
          newPath: 'src/main.ts',
          sessionId: SESSION_ID,
        },
      });

      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({
        error: '目标文件已存在。',
      });
      expect(readFileSync(sourcePath, 'utf8')).toBe('source\n');
      expect(readFileSync(targetPath, 'utf8')).toBe('target\n');
    } finally {
      await app.close();
    }
  });

  it('GET /workspace/files/search 全局搜索命中深层文件', async () => {
    const deepFile = join(projectRoot, 'apps', 'web', 'src', 'pages', 'chat-page', 'ChatPage.tsx');
    mkdirSync(dirname(deepFile), { recursive: true });
    writeFileSync(deepFile, 'export {};\n', 'utf8');

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: `/workspace/files/search?path=${encodeURIComponent(projectRoot)}&q=ChatPage`,
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        root: projectRoot,
        query: 'ChatPage',
        files: ['apps/web/src/pages/chat-page/ChatPage.tsx'],
        directories: [],
        truncated: false,
        count: 1,
      });
    } finally {
      await app.close();
    }
  });

  it('GET /workspace/files/search 的 apps/ 下钻只返回直接子级', async () => {
    const directFile = join(projectRoot, 'apps', 'desktop.config.ts');
    const deepFile = join(projectRoot, 'apps', 'web', 'src', 'App.tsx');
    mkdirSync(dirname(directFile), { recursive: true });
    mkdirSync(dirname(deepFile), { recursive: true });
    writeFileSync(directFile, 'export {};\n', 'utf8');
    writeFileSync(deepFile, 'export {};\n', 'utf8');

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url:
          `/workspace/files/search?path=${encodeURIComponent(projectRoot)}` +
          `&q=${encodeURIComponent('apps/')}`,
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        files: ['apps/desktop.config.ts'],
        directories: ['apps/web'],
        count: 2,
      });
    } finally {
      await app.close();
    }
  });

  it('GET /workspace/files/search 对文件路径返回中文 400', async () => {
    const filePath = join(projectRoot, 'notes.txt');
    writeFileSync(filePath, 'hello', 'utf8');

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: `/workspace/files/search?path=${encodeURIComponent(filePath)}&q=note`,
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({
        files: [],
        directories: [],
        truncated: false,
        error: '目标路径不是文件夹。',
      });
    } finally {
      await app.close();
    }
  });

  it('GET /workspace/files/search 对用户未注册的工作区路径返回中文 403', async () => {
    const otherProject = join(workspaceRoot, 'other-project');
    mkdirSync(otherProject, { recursive: true });

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: `/workspace/files/search?path=${encodeURIComponent(otherProject)}&q=app`,
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({
        error: '当前账号无权访问该工作区路径。',
      });
    } finally {
      await app.close();
    }
  });

  it('GET /workspace/files/search 对 limit=51 返回中文 400', async () => {
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: `/workspace/files/search?path=${encodeURIComponent(projectRoot)}` + '&q=app&limit=51',
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({
        name: 'BadRequest',
        data: { message: '查询参数无效。' },
      });
    } finally {
      await app.close();
    }
  });

  it('GET /workspace/files/search 对超过 200 字符的 q 返回中文 400', async () => {
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url:
          `/workspace/files/search?path=${encodeURIComponent(projectRoot)}` +
          `&q=${'a'.repeat(201)}`,
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({
        name: 'BadRequest',
        data: { message: '查询参数无效。' },
      });
    } finally {
      await app.close();
    }
  });

  it('GET /workspace/files/search 缓存命中时不感知新建文件，失效后可见', async () => {
    const firstFile = join(projectRoot, 'src', 'alpha.ts');
    mkdirSync(dirname(firstFile), { recursive: true });
    writeFileSync(firstFile, 'export {};\n', 'utf8');

    const app = await buildApp();
    try {
      const searchUrl =
        `/workspace/files/search?path=${encodeURIComponent(projectRoot)}` + '&q=alpha';

      const first = await app.inject({
        method: 'GET',
        url: searchUrl,
        headers: { authorization: bearer(app) },
      });
      expect(first.statusCode).toBe(200);
      expect(first.json().files).toEqual(['src/alpha.ts']);

      writeFileSync(join(projectRoot, 'src', 'alpha-extra.ts'), 'export {};\n', 'utf8');

      const second = await app.inject({
        method: 'GET',
        url: searchUrl,
        headers: { authorization: bearer(app) },
      });
      expect(second.statusCode).toBe(200);
      expect(second.json().files).not.toContain('src/alpha-extra.ts');

      invalidateWorkspaceFileIndex(projectRoot);

      const third = await app.inject({
        method: 'GET',
        url: searchUrl,
        headers: { authorization: bearer(app) },
      });
      expect(third.statusCode).toBe(200);
      expect(third.json().files).toContain('src/alpha-extra.ts');
    } finally {
      await app.close();
    }
  });

  it('GET /workspace/files/search?refresh=1 忽略新鲜缓存并返回新建文件', async () => {
    const firstFile = join(projectRoot, 'src', 'alpha.ts');
    mkdirSync(dirname(firstFile), { recursive: true });
    writeFileSync(firstFile, 'export {};\n', 'utf8');

    const app = await buildApp();
    try {
      const searchUrl =
        `/workspace/files/search?path=${encodeURIComponent(projectRoot)}` + '&q=alpha';

      const first = await app.inject({
        method: 'GET',
        url: searchUrl,
        headers: { authorization: bearer(app) },
      });
      expect(first.statusCode).toBe(200);
      expect(first.json().files).toEqual(['src/alpha.ts']);

      writeFileSync(join(projectRoot, 'src', 'alpha-extra.ts'), 'export {};\n', 'utf8');

      const cached = await app.inject({
        method: 'GET',
        url: searchUrl,
        headers: { authorization: bearer(app) },
      });
      expect(cached.statusCode).toBe(200);
      expect(cached.json().files).not.toContain('src/alpha-extra.ts');

      const refreshed = await app.inject({
        method: 'GET',
        url: `${searchUrl}&refresh=1`,
        headers: { authorization: bearer(app) },
      });
      expect(refreshed.statusCode).toBe(200);
      expect(refreshed.json().files).toContain('src/alpha-extra.ts');
    } finally {
      await app.close();
    }
  });

  it('GET /workspace/files/search 超出限流预算后返回中文 429 与 Retry-After', async () => {
    const filePath = join(projectRoot, 'src', 'index.ts');
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, 'export {};\n', 'utf8');

    const app = await buildApp();
    try {
      // 单例 throttle 跨 app 实例共享，先重置以隔离本用例。
      workspaceFileSearchThrottle.reset();
      const url = `/workspace/files/search?path=${encodeURIComponent(projectRoot)}&q=index`;
      const headers = { authorization: bearer(app) };

      for (let attempt = 0; attempt < workspaceFileSearchRateLimit; attempt += 1) {
        const response = await app.inject({ method: 'GET', url, headers });
        expect(response.statusCode).toBe(200);
      }

      const throttled = await app.inject({ method: 'GET', url, headers });
      expect(throttled.statusCode).toBe(429);
      const retryAfter = throttled.headers['retry-after'];
      expect(retryAfter).toBeDefined();
      expect(Number(retryAfter)).toBeGreaterThanOrEqual(1);
      expect(throttled.json()).toMatchObject({
        files: [],
        directories: [],
        truncated: false,
        error: '文件搜索请求过于频繁，请稍后再试。',
      });
    } finally {
      workspaceFileSearchThrottle.reset();
      await app.close();
    }
  });

  it('GET /workspace/files/index-version 返回 root 与数值 version', async () => {
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: `/workspace/files/index-version?path=${encodeURIComponent(projectRoot)}`,
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json() as { root: string; version: number };
      expect(body.root).toBe(projectRoot);
      expect(typeof body.version).toBe('number');
    } finally {
      await app.close();
    }
  });

  it('GET /workspace/files/index-version 未认证返回 401', async () => {
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: `/workspace/files/index-version?path=${encodeURIComponent(projectRoot)}`,
      });

      expect(response.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });

  it('GET /workspace/files/index-version 非路径作用域回退到未绑定会话默认工作区', async () => {
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: `/workspace/files/index-version?path=${encodeURIComponent('__session__:s-unbound')}`,
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json() as { root: string; version: number };
      expect(body.root).toBe(resolveUnboundSessionWorkspaceFallback());
      expect(typeof body.version).toBe('number');
    } finally {
      await app.close();
    }
  });

  it('GET /workspace/files/index-version 缺少 path 时回退默认工作区', async () => {
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: '/workspace/files/index-version',
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(200);
      expect((response.json() as { root: string }).root).toBe(
        resolveUnboundSessionWorkspaceFallback(),
      );
    } finally {
      await app.close();
    }
  });

  it('GET /workspace/files/index-version 对白名单外绝对路径仍返回 403', async () => {
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: `/workspace/files/index-version?path=${encodeURIComponent(outsideRoot)}`,
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({ error: '工作区路径不在允许范围内。' });
    } finally {
      await app.close();
    }
  });
});

describe('workspace routes — SSH 远程文件检索', () => {
  it('SSH 绑定会话返回远端结果，且不触碰本地路径校验', async () => {
    seedSshWorkspaceSession();
    const execCommand = registerSshService('connected');

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url:
          // path 是 Windows 路径：本地分支必然 400，SSH 分支在本地校验前返回。
          `/workspace/files/search?path=${encodeURIComponent('E:\\remote\\ignored')}` +
          `&q=App&sessionId=${encodeURIComponent(SSH_SESSION_ID)}`,
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        root: SSH_REMOTE_ROOT,
        query: 'App',
        files: ['src/App.tsx'],
        directories: [],
        truncated: false,
        count: 1,
      });
      expect(execCommand).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });

  it('SSH 连接不可用时返回中文 409 与主机标签', async () => {
    seedSshWorkspaceSession();
    registerSshService('error');

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url:
          `/workspace/files/search?path=${encodeURIComponent(SSH_REMOTE_ROOT)}` +
          `&q=App&sessionId=${encodeURIComponent(SSH_SESSION_ID)}`,
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(409);
      const body = response.json() as { files: string[]; error: string };
      expect(body.files).toEqual([]);
      expect(body.error).toContain('dev@example.com:22');
      expect(body.error).toContain('连接失败');
    } finally {
      await app.close();
    }
  });

  it('未绑定 SSH 的会话继续走本地检索', async () => {
    // 注册 service 但不建立绑定：证明 `unbound` 回退到本地逻辑。
    const { manager } = createFakeSshManager('connected');
    setSshService(new SshServiceCtor({ manager }));
    const filePath = join(projectRoot, 'src', 'local.ts');
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, 'export {};\n', 'utf8');

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url:
          `/workspace/files/search?path=${encodeURIComponent(projectRoot)}` +
          `&q=local&sessionId=${encodeURIComponent(SESSION_ID)}`,
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        root: projectRoot,
        files: ['src/local.ts'],
      });
    } finally {
      await app.close();
    }
  });

  it('借用他人「非 SSH 绑定」会话不再 404，而是回退本地检索', async () => {
    const otherUserId = 'u-workspace-routes-other-local';
    const otherSessionId = 's-workspace-routes-other-local';
    seedUser(otherUserId);
    // 他人会话：纯本地工作区，未绑定任何 SSH 连接。
    dbModule.sqliteRun(
      `INSERT INTO sessions (id, user_id, title, metadata_json, state_status)
       VALUES (?, ?, 'local', ?, 'idle')`,
      [otherSessionId, otherUserId, JSON.stringify({ workingDirectory: projectRoot })],
    );
    const { manager, execCommand } = createFakeSshManager('connected');
    setSshService(new SshServiceCtor({ manager }));
    const filePath = join(projectRoot, 'src', 'other-local.ts');
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, 'export {};\n', 'utf8');

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url:
          `/workspace/files/search?path=${encodeURIComponent(projectRoot)}` +
          `&q=local&sessionId=${encodeURIComponent(otherSessionId)}`,
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json() as { root: string; files: string[]; error?: string };
      expect(body.error).toBeUndefined();
      expect(body.root).toBe(projectRoot);
      expect(body.files).toContain('src/other-local.ts');
      expect(execCommand).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('借用他人 SSH 绑定会话返回 404，且绝不触发远端 find', async () => {
    const otherUserId = 'u-workspace-routes-other';
    const otherSessionId = 's-workspace-routes-other-ssh';
    seedUser(otherUserId);
    seedSshSessionForUser(otherSessionId, otherUserId);
    // 全局绑定注册表把「他人会话」绑定到连接：证明拦截只靠归属校验。
    const execCommand = registerSshService('connected', otherSessionId);

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url:
          `/workspace/files/search?path=${encodeURIComponent(SSH_REMOTE_ROOT)}` +
          `&q=App&sessionId=${encodeURIComponent(otherSessionId)}`,
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(404);
      expect(response.json()).toMatchObject({
        files: [],
        directories: [],
        truncated: false,
        error: '会话不存在或无权访问。',
      });
      // 归属校验必须早于任何 SSH 解析：不得发生远端 find（无越权读取）。
      expect(execCommand).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('SSH 会话的 refresh=1 忽略缓存并重新执行远端 find', async () => {
    seedSshWorkspaceSession();
    let findCount = 0;
    const execCommand = registerSshService('connected', SSH_SESSION_ID, async () => {
      findCount += 1;
      return {
        stdout: findCount === 1 ? './src/App.tsx\n' : './src/App.tsx\n./src/Fresh.tsx\n',
        stderr: '',
        exitCode: 0,
      };
    });

    const app = await buildApp();
    try {
      const searchUrl =
        `/workspace/files/search?path=${encodeURIComponent(SSH_REMOTE_ROOT)}` +
        `&q=Fresh&sessionId=${encodeURIComponent(SSH_SESSION_ID)}`;
      const headers = { authorization: bearer(app) };

      const first = await app.inject({ method: 'GET', url: searchUrl, headers });
      expect(first.statusCode).toBe(200);
      expect(first.json().files).toEqual([]);

      const cached = await app.inject({ method: 'GET', url: searchUrl, headers });
      expect(cached.statusCode).toBe(200);
      expect(cached.json().files).toEqual([]);
      expect(execCommand).toHaveBeenCalledTimes(1);

      const refreshed = await app.inject({
        method: 'GET',
        url: `${searchUrl}&refresh=1`,
        headers,
      });
      expect(refreshed.statusCode).toBe(200);
      expect(refreshed.json().files).toEqual(['src/Fresh.tsx']);
      expect(execCommand).toHaveBeenCalledTimes(2);
    } finally {
      await app.close();
    }
  });

  it('草稿会话的 SSH 连接未连接时返回 409，而非空 200', async () => {
    const { manager } = createFakeSshManager('connected');
    setSshService(new SshServiceCtor({ manager }));
    const connectionId = createSshConnection({
      userId: USER_ID,
      name: 'draft',
      host: 'example.com',
      port: 22,
      username: 'dev',
      authType: 'agent',
    }).id;

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url:
          `/workspace/files/search?path=${encodeURIComponent(SSH_REMOTE_ROOT)}` +
          `&q=App&sshConnectionId=${encodeURIComponent(connectionId)}`,
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(409);
      const body = response.json() as { files: string[]; directories: string[]; error: string };
      expect(body.files).toEqual([]);
      expect(body.directories).toEqual([]);
      expect(body.error).toContain('example.com:22');
      expect(body.error).toContain('未连接');
    } finally {
      await app.close();
    }
  });
});

describe('POST /workspace/entries/delete', () => {
  it('批量删除多个文件，逐条返回成功', async () => {
    writeFileSync(join(projectRoot, 'batch-a.ts'), 'a', 'utf8');
    writeFileSync(join(projectRoot, 'batch-b.ts'), 'b', 'utf8');

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workspace/entries/delete',
        headers: { authorization: bearer(app) },
        payload: {
          paths: [join(projectRoot, 'batch-a.ts'), join(projectRoot, 'batch-b.ts')],
          sessionId: SESSION_ID,
        },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body).toMatchObject({ ok: true, deleted: 2, failed: 0 });
      expect(body.results).toHaveLength(2);
      expect(body.results.every((entry: { ok: boolean }) => entry.ok)).toBe(true);
      // 磁盘状态必须与响应一致：只报成功但文件还在是最难排查的一类缺陷。
      expect(() => readFileSync(join(projectRoot, 'batch-a.ts'))).toThrow();
      expect(() => readFileSync(join(projectRoot, 'batch-b.ts'))).toThrow();
    } finally {
      await app.close();
    }
  });

  it('目录按递归删除', async () => {
    const dir = join(projectRoot, 'batch-dir');
    mkdirSync(join(dir, 'nested'), { recursive: true });
    writeFileSync(join(dir, 'nested', 'deep.ts'), 'x', 'utf8');

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workspace/entries/delete',
        headers: { authorization: bearer(app) },
        payload: { paths: [dir], sessionId: SESSION_ID },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ ok: true, deleted: 1, failed: 0 });
      expect(() => readFileSync(join(dir, 'nested', 'deep.ts'))).toThrow();
    } finally {
      await app.close();
    }
  });

  it('部分失败仍返回 200，逐条带中文原因', async () => {
    // 设计要点：把「1 成功 1 失败」压成一句笼统 4xx，用户无法知道哪条没删掉。
    writeFileSync(join(projectRoot, 'batch-ok.ts'), 'x', 'utf8');

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workspace/entries/delete',
        headers: { authorization: bearer(app) },
        payload: {
          paths: [join(projectRoot, 'batch-ok.ts'), join(projectRoot, 'batch-missing.ts')],
          sessionId: SESSION_ID,
        },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body).toMatchObject({ ok: false, deleted: 1, failed: 1 });
      expect(body.results[0]).toMatchObject({ ok: true });
      expect(body.results[1]).toMatchObject({ ok: false, error: '目标路径不存在。' });
    } finally {
      await app.close();
    }
  });

  it('拒绝删除会话工作区根目录本身', async () => {
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workspace/entries/delete',
        headers: { authorization: bearer(app) },
        payload: { paths: [projectRoot], sessionId: SESSION_ID },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body).toMatchObject({ ok: false, deleted: 0, failed: 1 });
      expect(body.results[0]).toMatchObject({ error: '不能直接操作工作区根目录。' });
      // 根目录必须还在：这条用例真正防的是「把整个工作区删掉」。
      mkdirSync(join(projectRoot, 'still-alive'), { recursive: true });
      expect(() => readFileSync(join(projectRoot, 'still-alive', 'x.txt'))).toThrow();
    } finally {
      await app.close();
    }
  });

  it('空路径数组被 schema 拒绝', async () => {
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workspace/entries/delete',
        headers: { authorization: bearer(app) },
        payload: { paths: [], sessionId: SESSION_ID },
      });

      expect(response.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });

  it('超过单次上限被 schema 拒绝', async () => {
    const tooMany = Array.from({ length: 201 }, (_unused, index) =>
      join(projectRoot, 'f-' + index + '.ts'),
    );

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workspace/entries/delete',
        headers: { authorization: bearer(app) },
        payload: { paths: tooMany, sessionId: SESSION_ID },
      });

      expect(response.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });

  it('重复路径只处理一次，不产生「删成功了还报错」', async () => {
    const target = join(projectRoot, 'batch-dup.ts');
    writeFileSync(target, 'x', 'utf8');

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workspace/entries/delete',
        headers: { authorization: bearer(app) },
        payload: { paths: [target, target], sessionId: SESSION_ID },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body).toMatchObject({ ok: true, deleted: 1, failed: 0 });
      expect(body.results).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it('SSH 远程工作区明确拒绝，让客户端回退逐条删除', async () => {
    seedSshWorkspaceSession();
    // 真实链路里「会话绑定 SSH」是运行时绑定注册表 + 连接状态共同决定的，
    // 只插 sessions 行会被解析成 unbound，测不到 SSH 分支。
    registerSshService('connected');

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workspace/entries/delete',
        headers: { authorization: bearer(app) },
        payload: {
          paths: [join(SSH_REMOTE_ROOT, 'a.ts')],
          sessionId: SSH_SESSION_ID,
          sshConnectionId: SSH_CONNECTION_ID,
        },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ code: 'batch_not_supported_for_ssh' });
    } finally {
      await app.close();
    }
  });

  it('只带 sessionId 的 SSH 绑定会话同样被拒绝，不能落到本地删除', async () => {
    // 前端对 SSH 绑定会话**只发 sessionId**（`sshConnectionId` 仅用于草稿会话）。
    // 只按 body 里的 sshConnectionId 判定会漏判，把远端路径交给本机 fsp.rm ——
    // 在 Linux 网关上会删掉同名本地文件，且不可撤销。
    seedSshWorkspaceSession();
    registerSshService('connected');

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workspace/entries/delete',
        headers: { authorization: bearer(app) },
        payload: {
          paths: [join(SSH_REMOTE_ROOT, 'a.ts')],
          sessionId: SSH_SESSION_ID,
        },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ code: 'batch_not_supported_for_ssh' });
    } finally {
      await app.close();
    }
  });
});

describe('GET /workspace/file/stat 与写操作脏标记广播', () => {
  beforeEach(() => {
    __clearWorkspaceFilesEventsBusForTesting();
  });

  it('GET /workspace/file/stat 返回与读取一致的弱 ETag 且禁止缓存', async () => {
    const filePath = join(projectRoot, 'stat-target.txt');
    writeFileSync(filePath, 'hello stat', 'utf8');

    const app = await buildApp();
    try {
      const headers = { authorization: bearer(app) };
      const [fileResponse, statResponse] = await Promise.all([
        app.inject({
          method: 'GET',
          url: `/workspace/file?path=${encodeURIComponent(filePath)}`,
          headers,
        }),
        app.inject({
          method: 'GET',
          url: `/workspace/file/stat?path=${encodeURIComponent(filePath)}`,
          headers,
        }),
      ]);

      expect(fileResponse.statusCode).toBe(200);
      expect(statResponse.statusCode).toBe(200);
      expect(statResponse.headers['cache-control']).toBe('private, no-store');
      const body = statResponse.json() as {
        path: string;
        exists: boolean;
        isFile: boolean;
        size: number;
        mtimeMs: number;
        etag: string;
      };
      expect(body).toMatchObject({ path: filePath, exists: true, isFile: true, size: 10 });
      expect(typeof body.mtimeMs).toBe('number');
      expect(body.etag).toBe(fileResponse.headers['etag']);
    } finally {
      await app.close();
    }
  });

  it('GET /workspace/file/stat 文件不存在返回中文 404', async () => {
    const missingPath = join(projectRoot, 'stat-missing.txt');
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: `/workspace/file/stat?path=${encodeURIComponent(missingPath)}`,
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(404);
      expect(response.json()).toMatchObject({ error: '目标文件不存在。' });
    } finally {
      await app.close();
    }
  });

  it('GET /workspace/file/stat 在 SSH 绑定会话读取远端元数据', async () => {
    seedSshWorkspaceSession();
    registerSshService('connected', SSH_SESSION_ID, async (_connectionId, command) => {
      if (command.includes('stat -c')) {
        return { stdout: '42 1700000000\n', stderr: '', exitCode: 0 };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    });

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url:
          `/workspace/file/stat?path=${encodeURIComponent(join(SSH_REMOTE_ROOT, 'remote.ts'))}` +
          `&sessionId=${encodeURIComponent(SSH_SESSION_ID)}`,
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        path: join(SSH_REMOTE_ROOT, 'remote.ts'),
        exists: true,
        isFile: true,
        size: 42,
        mtimeMs: 1_700_000_000_000,
        etag: 'W/"f-42-1700000000000000"',
      });
    } finally {
      await app.close();
    }
  });

  it('PUT /workspace/file 成功后返回新 ETag 并广播 http_write 脏标记', async () => {
    const filePath = join(projectRoot, 'broadcast-write.md');
    writeFileSync(filePath, 'old content', 'utf8');
    const events: WorkspaceFilesChangedEvent[] = [];
    const stop = subscribeToWorkspaceFilesEvents((event) => events.push(event));

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'PUT',
        url: '/workspace/file',
        payload: {
          path: filePath,
          content: 'new content',
          sessionId: SESSION_ID,
        },
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json() as { success: boolean; etag?: string };
      expect(body.success).toBe(true);
      expect(typeof body.etag).toBe('string');
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: 'workspace.files.changed',
        reason: 'http_write',
        userId: USER_ID,
        sessionId: SESSION_ID,
        workspaceRoot: projectRoot,
      });
    } finally {
      stop();
      await app.close();
    }
  });
});
