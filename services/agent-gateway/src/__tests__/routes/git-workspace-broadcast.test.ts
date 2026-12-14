import Fastify, { type FastifyInstance } from 'fastify';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type * as AuthModule from '../../infra/auth.js';
import type * as DbModule from '../../infra/db.js';
import { registerErrorHandler } from '../../infra/error-handler.js';
import type * as RequestWorkflowModule from '../../runtime/request-workflow.js';
import type * as GitRoutesModule from '../../routes/git.js';
import {
  __clearWorkspaceFilesEventsBusForTesting,
  getWorkspaceFilesEventsBusStats,
  subscribeToWorkspaceFilesEvents,
  type WorkspaceFilesChangedEvent,
} from '../../workspace/workspace-files-events-bus.js';

/**
 * `/workspace/git/*` 写路由的「工作区变了」广播接线回归。
 *
 * 断言的是接线级不变量 —— 错了不会报错，只会让**另一个端**永远慢一拍：
 *
 *  - 每条写路由成功后都必须发一帧（漏一个发布点 = 一次静默的跨端不同步）；
 *  - 帧里必须带**正确的 userId 与 workspaceRoot**（带错 userId 谁都收不到，
 *    带错 workspaceRoot 会让别的工作区的面板白读一次 status）；
 *  - 只读路由（status / diff / hunks / preflight）**不得**发（否则等于把轮询退化成
 *    「每次读都触发一次读」）。
 *
 * 用真实 git：本层断言的对象是「写操作到底有没有真的发生」，替身无法验证。
 */

process.env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';

const sandboxRoot = realpathSync(mkdtempSync(join(tmpdir(), 'openawork-git-broadcast-')));
process.env.DATABASE_URL = ':memory:';
process.env.JWT_SECRET = 'git-broadcast-test-secret-1234567890';
process.env.OPENAWORK_APP_VERSION = '0.0.0-test';
process.env.WORKSPACE_ROOT = sandboxRoot;
process.env.WORKSPACE_ACCESS_MODE = 'unrestricted';

const USER_ID = 'u-git-broadcast';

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

afterEach(() => {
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
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'openawork-git-broadcast-repo-')));
  temporaryRoots.push(root);
  runGit(root, ['init', '-q']);
  runGit(root, ['config', 'user.name', '测试用户']);
  runGit(root, ['config', 'user.email', 'git-broadcast-test@example.com']);
  runGit(root, ['config', 'commit.gpgsign', 'false']);
  writeFileSync(join(root, 'a.txt'), 'v1\n');
  runGit(root, ['add', '--', 'a.txt']);
  runGit(root, ['commit', '-q', '-m', 'init']);
  return root;
}

/** 收集一次请求期间发出的所有帧。 */
function collect(): { events: WorkspaceFilesChangedEvent[]; stop: () => void } {
  const events: WorkspaceFilesChangedEvent[] = [];
  const stop = subscribeToWorkspaceFilesEvents((event) => events.push(event));
  return { events, stop };
}

describe('/workspace/git 写路由的「工作区变了」广播', () => {
  it('stage 成功后发一帧，带正确的 userId / workspaceRoot / reason', async () => {
    const root = createRepo();
    writeFileSync(join(root, 'a.txt'), 'v2\n');
    const app = await buildApp();
    const { events, stop } = collect();

    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workspace/git/stage',
        headers: { authorization: bearer(app) },
        payload: { path: root, filePaths: ['a.txt'] },
      });

      expect(response.statusCode).toBe(200);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        reason: 'git_write',
        sessionId: null,
        type: 'workspace.files.changed',
        userId: USER_ID,
        workspaceRoot: root,
      });
    } finally {
      stop();
      await app.close();
    }
  });

  it('unstage / discard / commit 各发一帧', async () => {
    const root = createRepo();
    writeFileSync(join(root, 'a.txt'), 'v2\n');
    const app = await buildApp();
    const { events, stop } = collect();

    try {
      const auth = { authorization: bearer(app) };
      const payload = { path: root, filePaths: ['a.txt'] };

      await app.inject({ method: 'POST', url: '/workspace/git/stage', headers: auth, payload });
      expect(events).toHaveLength(1);

      await app.inject({ method: 'POST', url: '/workspace/git/unstage', headers: auth, payload });
      expect(events).toHaveLength(2);

      await app.inject({ method: 'POST', url: '/workspace/git/discard', headers: auth, payload });
      expect(events).toHaveLength(3);

      // discard 已经把工作区回退到 HEAD，这里必须**再改一次文件**才有内容可暂存 ——
      // 否则 stage 是静默 no-op、commit 会以「没有已暂存的改动」回 400。
      writeFileSync(join(root, 'a.txt'), 'v3\n');
      await app.inject({
        method: 'POST',
        url: '/workspace/git/stage',
        headers: auth,
        payload,
      });
      await app.inject({
        method: 'POST',
        url: '/workspace/git/commit',
        headers: auth,
        payload: { path: root, message: 'update' },
      });
      expect(events).toHaveLength(5);
      // 全部是 git_write，没有混进别的来源。
      expect(new Set(events.map((event) => event.reason))).toEqual(new Set(['git_write']));
    } finally {
      stop();
      await app.close();
    }
  });

  it('只读路由不发帧（否则等于把轮询退化成每次读都触发一次读）', async () => {
    const root = createRepo();
    writeFileSync(join(root, 'a.txt'), 'v2\n');
    const app = await buildApp();
    const { events, stop } = collect();

    try {
      const auth = { authorization: bearer(app) };
      await app.inject({
        method: 'GET',
        url: `/workspace/git/status?path=${encodeURIComponent(root)}`,
        headers: auth,
      });
      await app.inject({
        method: 'GET',
        url: `/workspace/git/diff?path=${encodeURIComponent(root)}&filePath=a.txt`,
        headers: auth,
      });
      await app.inject({
        method: 'GET',
        url: `/workspace/git/preflight?path=${encodeURIComponent(root)}`,
        headers: auth,
      });

      expect(events).toHaveLength(0);
      expect(getWorkspaceFilesEventsBusStats().publishedCount).toBe(0);
    } finally {
      stop();
      await app.close();
    }
  });

  it('写操作失败时不发帧（失败没有改变工作区）', async () => {
    const root = createRepo();
    const app = await buildApp();
    const { events, stop } = collect();

    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workspace/git/stage',
        headers: { authorization: bearer(app) },
        // 空 filePaths 在路由层就被 400 拦下，不会走到 git。
        payload: { path: root, filePaths: [] },
      });

      expect(response.statusCode).toBe(400);
      expect(events).toHaveLength(0);
    } finally {
      stop();
      await app.close();
    }
  });
});
