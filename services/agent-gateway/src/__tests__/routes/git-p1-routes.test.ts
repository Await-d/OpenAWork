import Fastify, { type FastifyInstance } from 'fastify';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type * as AuthModule from '../../infra/auth.js';
import type * as DbModule from '../../infra/db.js';
import { registerErrorHandler } from '../../infra/error-handler.js';
import type * as RequestWorkflowModule from '../../runtime/request-workflow.js';
import type * as GitRoutesModule from '../../routes/git.js';
import { __clearWorkspaceFilesEventsBusForTesting } from '../../workspace/workspace-files-events-bus.js';

/**
 * P1 新端点的 HTTP 契约回归（真实 git）。
 *
 * 覆盖 `/branches`、`/branches/switch`、`/branches/create`、`/log`、`/blame` 五个端点。
 * 断言的都是「错了不会 500、但用户会拿到错数据」的边界：
 *
 *  - 分支切换必须**真的改 HEAD**，且响应里的 `status` 是新状态；
 *  - 非法分支名回 400/409 而不是把 `--orphan` 当选项传下去；
 *  - `/log` 的非法游标回 400（不静默退回第一页）；
 *  - `/blame` 的 `filePath` 越界被 400 拦下（不进 git 进程）。
 */

process.env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';

const sandboxRoot = realpathSync(mkdtempSync(join(tmpdir(), 'openawork-git-p1-')));
process.env.DATABASE_URL = ':memory:';
process.env.JWT_SECRET = 'git-p1-test-secret-1234567890';
process.env.OPENAWORK_APP_VERSION = '0.0.0-test';
process.env.WORKSPACE_ROOT = sandboxRoot;
process.env.WORKSPACE_ACCESS_MODE = 'unrestricted';

const USER_ID = 'u-git-p1';

let authPlugin: typeof AuthModule.default;
let dbModule: typeof DbModule;
let requestWorkflowPlugin: typeof RequestWorkflowModule.default;
let createGitRoutes: typeof GitRoutesModule.createGitRoutes;

const temporaryRoots: string[] = [];

afterAll(async () => {
  await dbModule.closeDb();
  for (const root of temporaryRoots) {
    rmSync(root, { force: true, recursive: true });
  }
  temporaryRoots.length = 0;
  rmSync(sandboxRoot, { force: true, recursive: true });
});

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.connectDb();
  await dbModule.migrate();
  authPlugin = (await import('../../infra/auth.js')).default;
  requestWorkflowPlugin = (await import('../../runtime/request-workflow.js')).default;
  createGitRoutes = (await import('../../routes/git.js')).createGitRoutes;
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM sessions', []);
  dbModule.sqliteRun('DELETE FROM users', []);
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    `${USER_ID}@example.com`,
  ]);
  __clearWorkspaceFilesEventsBusForTesting();
});

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify();
  registerErrorHandler(app);
  await app.register(requestWorkflowPlugin);
  await app.register(authPlugin);
  await app.register(createGitRoutes());
  await app.ready();
  return app;
}

function bearer(app: FastifyInstance): string {
  return `Bearer ${app.jwt.sign({ sub: USER_ID, email: `${USER_ID}@example.com` })}`;
}

function runGit(cwd: string, argv: readonly string[]): string {
  return execFileSync('git', ['-c', 'core.quotepath=false', ...argv], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
  });
}

function createRepo(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'openawork-git-p1-repo-')));
  temporaryRoots.push(root);
  runGit(root, ['init', '-q', '--initial-branch=main']);
  runGit(root, ['config', 'user.name', '测试用户']);
  runGit(root, ['config', 'user.email', 'git-p1-test@example.com']);
  runGit(root, ['config', 'commit.gpgsign', 'false']);
  writeFileSync(join(root, 'a.txt'), 'line1\nline2\n');
  runGit(root, ['add', '--', 'a.txt']);
  runGit(root, ['commit', '-q', '-m', 'init']);
  return root;
}

describe('GET /workspace/git/branches', () => {
  it('返回分支列表与当前分支', async () => {
    const root = createRepo();
    runGit(root, ['branch', 'feature']);
    const app = await buildApp();

    try {
      const response = await app.inject({
        method: 'GET',
        url: `/workspace/git/branches?path=${encodeURIComponent(root)}`,
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json<{ branches: { name: string }[]; current: string }>();
      expect(body.current).toBe('main');
      expect(body.branches.map((branch) => branch.name).sort()).toEqual(['feature', 'main']);
    } finally {
      await app.close();
    }
  });

  it('非 git 仓库回 409（不是 500）', async () => {
    const plain = realpathSync(mkdtempSync(join(tmpdir(), 'openawork-git-p1-plain-')));
    temporaryRoots.push(plain);
    const app = await buildApp();

    try {
      const response = await app.inject({
        method: 'GET',
        url: `/workspace/git/branches?path=${encodeURIComponent(plain)}`,
        headers: { authorization: bearer(app) },
      });
      expect(response.statusCode).toBe(409);
    } finally {
      await app.close();
    }
  });
});

describe('POST /workspace/git/branches/switch', () => {
  it('真的切过去，响应里带新 status', async () => {
    const root = createRepo();
    runGit(root, ['branch', 'feature']);
    const app = await buildApp();

    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workspace/git/branches/switch',
        headers: { authorization: bearer(app) },
        payload: { path: root, branch: 'feature' },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json<{
        ok: boolean;
        branch: string;
        previous: string;
        status: { branch: { head: string } };
      }>();
      expect(body.ok).toBe(true);
      expect(body.branch).toBe('feature');
      expect(body.previous).toBe('main');
      // 响应里的 status 必须是**切换之后**的真相，前端据此整表替换。
      expect(body.status.branch.head).toBe('feature');
      expect(runGit(root, ['rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe('feature');
    } finally {
      await app.close();
    }
  });

  it('以 - 开头的分支名被拒绝为 400（不能被当成 switch 选项）', async () => {
    const root = createRepo();
    const app = await buildApp();

    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workspace/git/branches/switch',
        headers: { authorization: bearer(app) },
        payload: { path: root, branch: '--orphan' },
      });
      // 400 而不是 409：这是**输入校验**失败（我们在 spawn 之前就拒了），
      // 不是「仓库状态不允许」。用户改个名字即可，与等锁 / 解冲突是两种恢复动作。
      expect(response.statusCode).toBe(400);
      // 关键：HEAD 没被改，也没创建任何新分支。
      expect(runGit(root, ['rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe('main');
    } finally {
      await app.close();
    }
  });
});

describe('POST /workspace/git/branches/create', () => {
  it('建分支并切过去', async () => {
    const root = createRepo();
    const app = await buildApp();

    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workspace/git/branches/create',
        headers: { authorization: bearer(app) },
        payload: { path: root, branch: 'feature/new' },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json<{ branch: string }>().branch).toBe('feature/new');
      expect(runGit(root, ['rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe('feature/new');
    } finally {
      await app.close();
    }
  });

  it('重名时回 409 而不是 500', async () => {
    const root = createRepo();
    const app = await buildApp();

    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workspace/git/branches/create',
        headers: { authorization: bearer(app) },
        payload: { path: root, branch: 'main' },
      });
      expect(response.statusCode).toBe(409);
    } finally {
      await app.close();
    }
  });
});

describe('GET /workspace/git/log', () => {
  it('返回提交页与游标', async () => {
    const root = createRepo();
    const app = await buildApp();

    try {
      const response = await app.inject({
        method: 'GET',
        url: `/workspace/git/log?path=${encodeURIComponent(root)}&limit=10`,
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json<{ commits: { subject: string }[]; nextCursor: string | null }>();
      expect(body.commits.map((commit) => commit.subject)).toEqual(['init']);
      expect(body.nextCursor).toBeNull();
    } finally {
      await app.close();
    }
  });

  it('非法游标回 400（不静默退回第一页）', async () => {
    const root = createRepo();
    const app = await buildApp();

    try {
      const response = await app.inject({
        method: 'GET',
        url: `/workspace/git/log?path=${encodeURIComponent(root)}&cursor=garbage`,
        headers: { authorization: bearer(app) },
      });
      expect(response.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });

  it('filePath 越界回 400（不进 git 进程）', async () => {
    const root = createRepo();
    const app = await buildApp();

    try {
      const response = await app.inject({
        method: 'GET',
        url: `/workspace/git/log?path=${encodeURIComponent(root)}&filePath=${encodeURIComponent('../etc/passwd')}`,
        headers: { authorization: bearer(app) },
      });
      expect(response.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });
});

describe('GET /workspace/git/blame', () => {
  it('返回区间内的行级归属', async () => {
    const root = createRepo();
    const app = await buildApp();

    try {
      const response = await app.inject({
        method: 'GET',
        url: `/workspace/git/blame?path=${encodeURIComponent(root)}&filePath=a.txt&startLine=1&endLine=2`,
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json<{
        lines: { content: string; line: number }[];
        clamped: boolean;
      }>();
      expect(body.clamped).toBe(false);
      expect(body.lines.map((line) => line.content)).toEqual(['line1', 'line2']);
    } finally {
      await app.close();
    }
  });

  it('缺少必填参数回 400', async () => {
    const root = createRepo();
    const app = await buildApp();

    try {
      const response = await app.inject({
        method: 'GET',
        url: `/workspace/git/blame?path=${encodeURIComponent(root)}&filePath=a.txt`,
        headers: { authorization: bearer(app) },
      });
      expect(response.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });
});

/**
 * 冲突解决端点的 HTTP 契约回归。
 *
 * 这里只断言**路由层负责的事**（鉴权、路径安全、SSH 拒绝、错误码分流、响应形状）；
 * 「rebase 时 stage 反转」「modify/delete 缺 stage」这些执行层的语义在
 * `__tests__/workspace/git/conflict.test.ts` 里用真实仓库钉死。
 */
function createConflictRepo(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'openawork-git-conflict-route-')));
  temporaryRoots.push(root);
  runGit(root, ['init', '-q', '--initial-branch=main']);
  runGit(root, ['config', 'user.name', '测试用户']);
  runGit(root, ['config', 'user.email', 'git-conflict-route@example.com']);
  runGit(root, ['config', 'commit.gpgsign', 'false']);
  writeFileSync(join(root, 'f.txt'), 'base\n');
  runGit(root, ['add', '--', 'f.txt']);
  runGit(root, ['commit', '-q', '-m', 'base']);
  runGit(root, ['checkout', '-q', '-b', 'feature']);
  writeFileSync(join(root, 'f.txt'), 'feature\n');
  runGit(root, ['commit', '-q', '-am', 'feature']);
  runGit(root, ['checkout', '-q', 'main']);
  writeFileSync(join(root, 'f.txt'), 'mainline\n');
  runGit(root, ['commit', '-q', '-am', 'mainline']);
  try {
    runGit(root, ['merge', 'feature']);
  } catch {
    // 冲突时 merge 以非零退出，这是预期的构造结果。
  }
  return root;
}

describe('GET /workspace/git/conflict', () => {
  it('干净仓库返回 operation=none 与空列表', async () => {
    const root = createRepo();
    const app = await buildApp();

    try {
      const response = await app.inject({
        method: 'GET',
        url: `/workspace/git/conflict?path=${encodeURIComponent(root)}`,
        headers: { authorization: bearer(app) },
      });
      expect(response.statusCode).toBe(200);
      const body = response.json<{ operation: string; files: unknown[] }>();
      expect(body.operation).toBe('none');
      expect(body.files).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('merge 冲突中返回 operation=merge 与冲突文件（路径是工作区相对）', async () => {
    const root = createConflictRepo();
    const app = await buildApp();

    try {
      const response = await app.inject({
        method: 'GET',
        url: `/workspace/git/conflict?path=${encodeURIComponent(root)}`,
        headers: { authorization: bearer(app) },
      });
      expect(response.statusCode).toBe(200);
      const body = response.json<{
        operation: string;
        files: { path: string; hasCurrent: boolean; hasIncoming: boolean }[];
      }>();
      expect(body.operation).toBe('merge');
      expect(body.files).toHaveLength(1);
      expect(body.files[0]?.path).toBe('f.txt');
      // 契约只给用户视角的布尔，不给 stage 编号（后者依赖 operation）。
      expect(body.files[0]?.hasCurrent).toBe(true);
      expect(body.files[0]?.hasIncoming).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('带 SSH 身份时回 403 且不碰 git', async () => {
    const root = createRepo();
    const app = await buildApp();

    try {
      const response = await app.inject({
        method: 'GET',
        url: `/workspace/git/conflict?path=${encodeURIComponent(root)}&sshConnectionId=ssh-1`,
        headers: { authorization: bearer(app) },
      });
      expect(response.statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });
});

describe('POST /workspace/git/conflict/resolve', () => {
  it('解决后返回 ok 与不含冲突的 status', async () => {
    const root = createConflictRepo();
    const app = await buildApp();

    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workspace/git/conflict/resolve',
        headers: { authorization: bearer(app) },
        payload: { path: root, filePath: 'f.txt', side: 'incoming' },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json<{
        ok: boolean;
        status: { available: boolean; entries: { path: string; conflict?: string }[] };
      }>();
      expect(body.ok).toBe(true);
      expect(body.status.available).toBe(true);
      // 冲突被标记解决后，该条目不再是 conflicted。
      const entry = body.status.entries.find((item) => item.path === 'f.txt');
      expect(entry?.conflict).toBeUndefined();
      expect(readFileSync(join(root, 'f.txt'), 'utf8')).toBe('feature\n');
    } finally {
      await app.close();
    }
  });

  it('非冲突路径回 400（调用方输入错误，不是仓库状态问题）', async () => {
    const root = createConflictRepo();
    const app = await buildApp();

    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workspace/git/conflict/resolve',
        headers: { authorization: bearer(app) },
        payload: { path: root, filePath: 'nope.txt', side: 'current' },
      });
      expect(response.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });

  it('非法 side 被 schema 拦下（400）', async () => {
    const root = createConflictRepo();
    const app = await buildApp();

    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workspace/git/conflict/resolve',
        headers: { authorization: bearer(app) },
        payload: { path: root, filePath: 'f.txt', side: 'ours' },
      });
      expect(response.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });

  it('缺少 filePath 回 400', async () => {
    const root = createConflictRepo();
    const app = await buildApp();

    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workspace/git/conflict/resolve',
        headers: { authorization: bearer(app) },
        payload: { path: root, side: 'current' },
      });
      expect(response.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });
});

describe('POST /workspace/git/conflict/abort', () => {
  it('中止后返回被中止的操作类型与干净 status', async () => {
    const root = createConflictRepo();
    const app = await buildApp();

    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workspace/git/conflict/abort',
        headers: { authorization: bearer(app) },
        payload: { path: root },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json<{
        ok: boolean;
        operation: string;
        status: { available: boolean; entries: unknown[] };
      }>();
      expect(body.ok).toBe(true);
      expect(body.operation).toBe('merge');
      expect(body.status.entries).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('干净仓库上中止是幂等的：operation=none 且仍是 200', async () => {
    const root = createRepo();
    const app = await buildApp();

    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workspace/git/conflict/abort',
        headers: { authorization: bearer(app) },
        payload: { path: root },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json<{ operation: string }>().operation).toBe('none');
    } finally {
      await app.close();
    }
  });
});

/**
 * `.gitignore` 编辑端点。
 *
 * 只断言路由层职责；转义正确性与「规则真的生效」在
 * `__tests__/workspace/git/gitignore.test.ts` 用真实 git 钉死。
 */
describe('POST /workspace/git/ignore', () => {
  it('追加规则并返回新增行与解决后的 status', async () => {
    const root = createRepo();
    writeFileSync(join(root, 'debug.log'), 'x\n');
    const app = await buildApp();

    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workspace/git/ignore',
        headers: { authorization: bearer(app) },
        payload: { path: root, filePaths: ['debug.log'] },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json<{
        ok: boolean;
        added: string[];
        ineffective: string[];
        status: { available: boolean };
      }>();
      expect(body.ok).toBe(true);
      expect(body.added).toEqual(['debug.log']);
      // 写入后 git 自己认这条规则，才不算静默失败。
      expect(body.ineffective).toEqual([]);
      expect(body.status.available).toBe(true);
      expect(readFileSync(join(root, '.gitignore'), 'utf8')).toBe('debug.log\n');
    } finally {
      await app.close();
    }
  });

  it('filePaths 为空时回 400', async () => {
    const root = createRepo();
    const app = await buildApp();

    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workspace/git/ignore',
        headers: { authorization: bearer(app) },
        payload: { path: root, filePaths: [] },
      });
      expect(response.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });

  it('带 SSH 身份时回 403', async () => {
    const root = createRepo();
    const app = await buildApp();

    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workspace/git/ignore',
        headers: { authorization: bearer(app) },
        payload: { path: root, filePaths: ['a.log'], sshConnectionId: 'ssh-1' },
      });
      expect(response.statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });
});
