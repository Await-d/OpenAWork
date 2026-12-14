import Fastify, { type FastifyInstance } from 'fastify';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type * as AuthModule from '../../infra/auth.js';
import type * as DbModule from '../../infra/db.js';
import { registerErrorHandler } from '../../infra/error-handler.js';
import type * as RequestWorkflowModule from '../../runtime/request-workflow.js';
import type * as GitRoutesModule from '../../routes/git.js';
import { defaultGitRunner } from '../../workspace/git/executor.js';
import { GitCommandError } from '../../workspace/git/types.js';
import type { GitRunner } from '../../workspace/git/types.js';

/**
 * `/workspace/git/*` 路由层的契约回归（HTTP 边界，跑**真实 git**）。
 *
 * 覆盖的都是「执行层对、边界层错」才会暴露的缺陷：
 *
 *  - **ETag / 304**：面板高频轮询状态，条件请求没接对就会把整张 entries 反复序列化；
 *  - **SSH 必须被拒绝且不碰 git**：远端仓库与本机同名路径是两个世界，放行等于
 *    读写错误的仓库；这里用「被调用即抛错」的 runner 钉住这条不变量；
 *  - **状态码语义**：`not_a_repo` 是产品空态（200 + available:false），不是 500；
 *  - **写操作后的状态一致性**：`{ ok:true, status }` 里的 status 必须是写入**之后**
 *    的真状态，前端据此整表替换；
 *  - **提交前置条件**：身份缺失 / 开启 GPG 签名都必须给可执行中文文案，而不是把
 *    `fatal: unable to auto-detect email address` 原样甩给用户；
 *  - **路径越界**：`../x` 这类 filePath 必须在路由层 400，不能进到 git 进程里。
 *
 * 全部用例都跑真实 git（`mkdtemp` + `git init`），因为本层断言的对象恰好是
 * 「git 到底改没改索引 / 工作区」—— 替身无法验证。
 */

/**
 * 隔离用户的全局 / 系统 gitconfig。
 *
 * 不隔离的两个污染源都真实存在：①「缺 user.email」这条用例会被开发机的全局配置
 * 填上，断言永远失败；②全局 `commit.gpgsign=true` 会让每次提交去等 gpg 口令
 * （CI 直接超时）。仓库局部配置由 `createRepo` 自己写，隔离之后语义在任何机器一致。
 *
 * 执行层的 `defaultGitRunner` 以 `{ ...process.env }` 起子进程，因此这两个变量同样
 * 作用于路由里真正跑的那条 git。
 */
process.env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';

/**
 * 工作区沙箱。
 *
 * `WORKSPACE_ACCESS_MODE=unrestricted`：本文件要验证的是「git 路由怎么表达结果」，
 * 不是 per-user allowlist（那是 `workspace-routes.test.ts` 的职责）。unrestricted 下
 * `validateWorkspacePath` 对任意绝对路径放行、`isUserWorkspaceAccessAllowed` 恒为
 * true，用例因此不必为每个仓库播种 sessions 元数据。
 */
const sandboxRoot = realpathSync(mkdtempSync(join(tmpdir(), 'openawork-git-routes-')));
process.env.DATABASE_URL = ':memory:';
process.env.JWT_SECRET = 'git-route-test-secret-1234567890';
process.env.OPENAWORK_APP_VERSION = '0.0.0-test';
process.env.WORKSPACE_ROOT = sandboxRoot;
process.env.WORKSPACE_ACCESS_MODE = 'unrestricted';

const USER_ID = 'u-git-routes';

let authPlugin: typeof AuthModule.default;
let dbModule: typeof DbModule;
let requestWorkflowPlugin: typeof RequestWorkflowModule.default;
let createGitRoutes: typeof GitRoutesModule.createGitRoutes;

/** 每个用例创建的仓库（afterAll 统一清理，避免 /tmp 里堆出上百个目录）。 */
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
  // requireAuth 会校验 sub 是否仍存在于 users 表（孤儿令牌直接 401），
  // 因此每个用例都要重新播种账号。
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    `${USER_ID}@example.com`,
  ]);
});

/**
 * 起一个只挂 Git 路由的 app。
 *
 * 与 `app.ts` 的注册顺序保持一致：错误处理器 → 请求工作流 → 认证 → 业务路由。
 * `startRequestWorkflow` 依赖工作流插件建立的上下文，缺了它每个 handler 都会抛
 * `Request workflow logger not initialized`。
 */
async function buildApp(deps: GitRoutesModule.GitRouteDeps = {}): Promise<FastifyInstance> {
  const app = Fastify();
  registerErrorHandler(app);
  await app.register(requestWorkflowPlugin);
  await app.register(authPlugin);
  await app.register(createGitRoutes(deps));
  await app.ready();
  return app;
}

function bearer(app: FastifyInstance): string {
  return `Bearer ${app.jwt.sign({ sub: USER_ID, email: 'git@example.com' })}`;
}

/** 跑一条 git 命令并返回 stdout；用例里不需要软失败，失败即抛。 */
function runGit(cwd: string, argv: readonly string[]): string {
  return execFileSync('git', ['-c', 'core.quotepath=false', ...argv], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
  });
}

/** 在临时目录里造仓库；`withInitialCommit=false` 即「空仓库」（无 HEAD）。 */
function createRepo(withInitialCommit = true): string {
  // realpath：部分平台的 tmpdir 是符号链接，而 `locateGitRepo` 会拒绝「工作区
  // 看起来不在 workTree 之内」的路径。
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'openawork-git-routes-repo-')));
  temporaryRoots.push(root);
  runGit(root, ['init', '-q']);
  // 身份与签名写进仓库局部配置：全局配置已被隔离，不写这里 preflight 必然 false。
  runGit(root, ['config', 'user.name', '测试用户']);
  runGit(root, ['config', 'user.email', 'git-routes-test@example.com']);
  runGit(root, ['config', 'commit.gpgsign', 'false']);
  if (withInitialCommit) {
    writeRepoFile(root, 'a.txt', 'v1\n');
    runGit(root, ['add', '--', 'a.txt']);
    runGit(root, ['commit', '-q', '-m', 'init']);
  }
  return root;
}

/** 造一个「不是仓库」的普通目录（用于 not_a_repo 空态）。 */
function createPlainDir(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'openawork-git-routes-plain-')));
  temporaryRoots.push(root);
  return root;
}

function writeRepoFile(root: string, relativePath: string, content: string): void {
  const absolute = join(root, relativePath);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
}

function statusUrl(root: string): string {
  return `/workspace/git/status?path=${encodeURIComponent(root)}`;
}

describe('GET /workspace/git/status', () => {
  it('单个改动文件：available / entries / etag / repo.prefix 都到位', async () => {
    const root = createRepo();
    writeRepoFile(root, 'a.txt', 'v2\n');

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: statusUrl(root),
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.available).toBe(true);
      // 工作区就是仓库根：prefix 必须是空串（不是 '/'、不是 '.'）。
      expect(body.repo.prefix).toBe('');
      expect(body.repo.workTree).toBe(root);
      expect(typeof body.repo.gitDir).toBe('string');
      expect(typeof body.etag).toBe('string');
      expect(String(body.etag).length).toBeGreaterThan(0);
      expect(body.entries).toHaveLength(1);
      expect(body.entries[0]).toMatchObject({ path: 'a.txt', worktree: 'modified' });
      // 响应头与响应体里的 etag 必须一致，否则客户端回传后永远命不中 304。
      expect(response.headers.etag).toBe(body.etag);
    } finally {
      await app.close();
    }
  });

  it('If-None-Match 命中时返回 304 且不带响应体', async () => {
    const root = createRepo();
    writeRepoFile(root, 'a.txt', 'v2\n');

    const app = await buildApp();
    try {
      const authorization = bearer(app);
      const first = await app.inject({
        method: 'GET',
        url: statusUrl(root),
        headers: { authorization },
      });
      expect(first.statusCode).toBe(200);
      const etag = first.headers.etag;
      expect(etag).toBeTruthy();

      const second = await app.inject({
        method: 'GET',
        url: statusUrl(root),
        headers: { authorization, 'if-none-match': String(etag) },
      });
      expect(second.statusCode).toBe(304);
      expect(second.body).toBe('');
    } finally {
      await app.close();
    }
  });

  it('普通目录返回 200 + not_a_repo 空态，而不是 500', async () => {
    const plain = createPlainDir();

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: statusUrl(plain),
        headers: { authorization: bearer(app) },
      });

      // 产品空态必须是 200：前端据 reason 显示「在该目录执行 git init」。
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ available: false, reason: 'not_a_repo' });
    } finally {
      await app.close();
    }
  });

  it('带 sshConnectionId 的请求返回 403 且一次 git 子进程都不起', async () => {
    const root = createRepo();
    let calls = 0;
    // 「被调用即抛错」的 runner：任何 git 调用都会让用例失败，而不只是断言计数。
    const forbiddenRunner: GitRunner = {
      run: async () => {
        calls += 1;
        throw new Error('SSH 会话下不应启动任何 git 子进程');
      },
    };

    const app = await buildApp({ runner: forbiddenRunner, resolveSshBoundSessionId: () => null });
    try {
      const response = await app.inject({
        method: 'GET',
        url: `${statusUrl(root)}&sshConnectionId=conn-git-routes`,
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(403);
      const body = response.json();
      expect(body).toMatchObject({ available: false, reason: 'ssh_unsupported' });
      // message 是 presentGitError('ssh_unsupported') 的「说明 + 动作」。
      expect(String(body.message)).toContain('源代码管理只在本机仓库可用');
      expect(String(body.message)).toContain('终端使用 git');
      expect(calls).toBe(0);
    } finally {
      await app.close();
    }
  });

  it('sessionId 解析出 SSH 绑定时拒绝；解析不出绑定时照常处理', async () => {
    const root = createRepo();
    writeRepoFile(root, 'a.txt', 'v2\n');
    let calls = 0;
    const countingRunner: GitRunner = {
      run: async (argv, options) => {
        calls += 1;
        return defaultGitRunner.run(argv, options);
      },
    };

    const app = await buildApp({
      runner: countingRunner,
      resolveSshBoundSessionId: (sessionId) => (sessionId === 's-ssh-bound' ? 'conn-1' : null),
    });
    try {
      const authorization = bearer(app);
      const sshBound = await app.inject({
        method: 'GET',
        url: `${statusUrl(root)}&sessionId=s-ssh-bound`,
        headers: { authorization },
      });
      expect(sshBound.statusCode).toBe(403);
      expect(sshBound.json()).toMatchObject({ reason: 'ssh_unsupported' });
      expect(calls).toBe(0);

      // 对照：本地会话同样带 sessionId，不能被「带了就拒」误伤。
      const local = await app.inject({
        method: 'GET',
        url: `${statusUrl(root)}&sessionId=s-local`,
        headers: { authorization },
      });
      expect(local.statusCode).toBe(200);
      expect(local.json()).toMatchObject({ available: true });
      expect(calls).toBeGreaterThan(0);
    } finally {
      await app.close();
    }
  });
});

describe('POST /workspace/git/stage / unstage / discard', () => {
  it('stage 把改动搬进索引列（index=modified、worktree=null）', async () => {
    const root = createRepo();
    writeRepoFile(root, 'a.txt', 'v2\n');

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workspace/git/stage',
        headers: { authorization: bearer(app) },
        payload: { path: root, filePaths: ['a.txt'] },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.ok).toBe(true);
      expect(body.status.available).toBe(true);
      expect(body.status.entries).toHaveLength(1);
      expect(body.status.entries[0]).toMatchObject({
        index: 'modified',
        path: 'a.txt',
        worktree: null,
      });
      // 交叉验证：真实索引确实变了（路由回的状态不是凭空构造的）。
      expect(runGit(root, ['status', '--porcelain', '-z']).slice(0, 2)).toBe('M ');
    } finally {
      await app.close();
    }
  });

  it('unstage 把索引列退回 HEAD，工作区改动保留', async () => {
    const root = createRepo();
    writeRepoFile(root, 'a.txt', 'v2\n');
    runGit(root, ['add', '--', 'a.txt']);

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workspace/git/unstage',
        headers: { authorization: bearer(app) },
        payload: { path: root, filePaths: ['a.txt'] },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.ok).toBe(true);
      expect(body.status.entries[0]).toMatchObject({ index: null, worktree: 'modified' });
      expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('v2\n');
    } finally {
      await app.close();
    }
  });

  it('discard 把工作区内容还原成 HEAD 里的版本', async () => {
    const root = createRepo();
    writeRepoFile(root, 'a.txt', 'v2\n');

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workspace/git/discard',
        headers: { authorization: bearer(app) },
        payload: { path: root, filePaths: ['a.txt'] },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.ok).toBe(true);
      expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('v1\n');
      expect(body.status.entries).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it('filePaths 为空返回 400（静默 no-op 会被误当成成功）', async () => {
    const root = createRepo();

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workspace/git/stage',
        headers: { authorization: bearer(app) },
        payload: { path: root, filePaths: [] },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ ok: false });
      expect(String(response.json().error)).toContain('请至少选择一个文件');
    } finally {
      await app.close();
    }
  });

  it('filePath 越界（../x）返回 400 且不会暂存任何东西', async () => {
    const root = createRepo();
    writeRepoFile(root, 'a.txt', 'v2\n');

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workspace/git/stage',
        headers: { authorization: bearer(app) },
        payload: { path: root, filePaths: ['../x'] },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ ok: false });
      expect(String(response.json().error)).toContain('目标文件路径无效');
      expect(runGit(root, ['status', '--porcelain', '-z'])).toBe(' M a.txt\0');
    } finally {
      await app.close();
    }
  });

  it('执行层的「预期内」失败映射成 409 + reason，而不是 500', async () => {
    const root = createRepo();
    writeRepoFile(root, 'a.txt', 'v2\n');
    // 只让写入命令失败：读路径（rev-parse / status）照常走真 git，
    // 这样 409 的来源确定是 `stagePaths` 抛出的 `index_locked`。
    const indexLockedRunner: GitRunner = {
      run: async (argv, options) => {
        if (argv.includes('add')) {
          throw new GitCommandError('index.lock 被占用', {
            argv,
            code: 'index_locked',
            exitCode: 128,
          });
        }
        return defaultGitRunner.run(argv, options);
      },
    };

    const app = await buildApp({ runner: indexLockedRunner });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workspace/git/stage',
        headers: { authorization: bearer(app) },
        payload: { path: root, filePaths: ['a.txt'] },
      });

      expect(response.statusCode).toBe(409);
      const body = response.json();
      expect(body).toMatchObject({ ok: false, reason: 'index_locked' });
      expect(String(body.error)).toContain('索引被占用');
    } finally {
      await app.close();
    }
  });
});

describe('POST /workspace/git/commit', () => {
  it('提交成功：commitHash 与 git rev-parse HEAD 一致，之后状态为空', async () => {
    const root = createRepo();
    writeRepoFile(root, 'a.txt', 'v2\n');
    runGit(root, ['add', '--', 'a.txt']);

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workspace/git/commit',
        headers: { authorization: bearer(app) },
        payload: { path: root, message: '路由层提交测试' },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.ok).toBe(true);
      expect(body.commitHash).toBe(runGit(root, ['rev-parse', 'HEAD']).trim());
      expect(body.summary).toBe('路由层提交测试');
      expect(typeof body.branch).toBe('string');
      expect(body.status.entries).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it('没有已暂存改动时 400，且不产生新提交', async () => {
    const root = createRepo();
    const headBefore = runGit(root, ['rev-parse', 'HEAD']).trim();

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workspace/git/commit',
        headers: { authorization: bearer(app) },
        payload: { path: root, message: '空提交' },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ ok: false });
      expect(String(response.json().error)).toContain('没有已暂存的改动');
      expect(runGit(root, ['rev-parse', 'HEAD']).trim()).toBe(headBefore);
    } finally {
      await app.close();
    }
  });

  it('user.email 未配置时 400 并给出中文配置指引', async () => {
    const root = createRepo();
    runGit(root, ['config', '--unset', 'user.email']);
    writeRepoFile(root, 'a.txt', 'v2\n');
    runGit(root, ['add', '--', 'a.txt']);
    const headBefore = runGit(root, ['rev-parse', 'HEAD']).trim();

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workspace/git/commit',
        headers: { authorization: bearer(app) },
        payload: { path: root, message: '缺身份' },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ ok: false });
      expect(String(response.json().error)).toContain('未配置 git 提交身份');
      expect(runGit(root, ['rev-parse', 'HEAD']).trim()).toBe(headBefore);
    } finally {
      await app.close();
    }
  });
});

describe('GET /workspace/git/diff', () => {
  it('scope=index-vs-head 对已暂存文件给出非空 patch（D-4 的路由层回归）', async () => {
    const root = createRepo();
    writeRepoFile(root, 'a.txt', 'v2\n');
    runGit(root, ['add', '--', 'a.txt']);

    const app = await buildApp();
    try {
      const url = `/workspace/git/diff?path=${encodeURIComponent(root)}&filePath=a.txt&scope=index-vs-head`;
      const response = await app.inject({
        method: 'GET',
        url,
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.path).toBe('a.txt');
      expect(body.scope).toBe('index-vs-head');
      // 旧实现只跑 `git diff -- <path>`，暂存过的文件在这里是空 patch。
      expect(String(body.patch)).toContain('diff --git');
      expect(String(body.patch)).toContain('-v1');
      expect(String(body.patch)).toContain('+v2');
    } finally {
      await app.close();
    }
  });
});

describe('POST /workspace/git/hunks', () => {
  /** 30 行文件，改动第 3 行与第 27 行 —— 两处相距 24 行，必然切成两个代码块。 */
  function writeTwoHunkFile(root: string): void {
    const lines: string[] = [];
    for (let index = 1; index <= 30; index += 1) {
      lines.push(`line-${String(index)}`);
    }
    writeRepoFile(root, 'multi.txt', `${lines.join('\n')}\n`);
    runGit(root, ['add', '--', 'multi.txt']);
    runGit(root, ['commit', '-q', '-m', 'multi']);

    lines[2] = 'line-3-第一处改动';
    lines[26] = 'line-27-第二处改动';
    writeRepoFile(root, 'multi.txt', `${lines.join('\n')}\n`);
  }

  it('读出两个代码块，只暂存第一块时索引里只出现第一处改动', async () => {
    const root = createRepo();
    writeTwoHunkFile(root);

    const app = await buildApp();
    try {
      const authorization = bearer(app);
      const hunksResponse = await app.inject({
        method: 'POST',
        url: '/workspace/git/hunks',
        headers: { authorization },
        payload: { path: root, filePath: 'multi.txt' },
      });
      expect(hunksResponse.statusCode).toBe(200);
      const hunksBody = hunksResponse.json();
      expect(hunksBody.hunks.length).toBeGreaterThanOrEqual(2);
      expect(hunksBody.hunks[0]).toMatchObject({ index: 0 });
      expect(String(hunksBody.patch)).toContain('@@');

      const stageResponse = await app.inject({
        method: 'POST',
        url: '/workspace/git/hunks/stage',
        headers: { authorization },
        payload: { path: root, filePath: 'multi.txt', hunkIndexes: [0] },
      });
      expect(stageResponse.statusCode).toBe(200);
      expect(stageResponse.json()).toMatchObject({ ok: true });

      const cached = runGit(root, ['diff', '--cached', '--', 'multi.txt']);
      expect(cached).toContain('第一处改动');
      expect(cached).not.toContain('第二处改动');
      // 索引里只有第一块 → 状态是 MM（索引已改 + 工作区仍有未暂存改动）。
      expect(stageResponse.json().status.entries[0]).toMatchObject({
        index: 'modified',
        worktree: 'modified',
      });
    } finally {
      await app.close();
    }
  });
});

describe('GET /workspace/git/preflight', () => {
  it('没有提交的仓库：headExists=false，身份与签名取仓库局部配置', async () => {
    const root = createRepo(false);

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: `/workspace/git/preflight?path=${encodeURIComponent(root)}`,
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body).toMatchObject({
        gpgSignEnabled: false,
        hasUserEmail: true,
        hasUserName: true,
        headExists: false,
      });
      expect(body.gitVersion).toMatchObject({ major: expect.any(Number) });
    } finally {
      await app.close();
    }
  });
});
