import Fastify, { type FastifyInstance } from 'fastify';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
function createFakeSshManager(status: SSHConnection['status']): {
  manager: SSHConnectionManager;
  execCommand: ReturnType<typeof vi.fn>;
} {
  const execCommand = vi.fn(async () => ({
    stdout: './src/App.tsx\n./src/utils/format.ts\n',
    stderr: '',
    exitCode: 0,
  }));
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
): ReturnType<typeof vi.fn> {
  const { manager, execCommand } = createFakeSshManager(status);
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
      expect(response.json()).toMatchObject({
        error: '目标路径超出当前工作区范围。',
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
      expect(response.json()).toEqual({
        path: filePath,
        content: '# 默认工作区里的笔记\n',
        truncated: false,
      });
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
