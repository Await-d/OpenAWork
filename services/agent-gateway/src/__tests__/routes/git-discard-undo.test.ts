import Fastify, { type FastifyInstance } from 'fastify';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type * as AuthModule from '../../infra/auth.js';
import type * as DbModule from '../../infra/db.js';
import { registerErrorHandler } from '../../infra/error-handler.js';
import type * as RequestWorkflowModule from '../../runtime/request-workflow.js';
import type * as GitRoutesModule from '../../routes/git.js';
import type { ShadowGitStore } from '../../snapshot/shadow-git-store.js';
import { createDiscardUndoRegistry } from '../../workspace/git/undo.js';

/**
 * 「丢弃可撤销」的路由层回归（真实 git + 假影子仓库）。
 *
 * 断言的都是接线级不变量 —— 任何一条错了都不会报错，只会让用户白丢改动：
 *
 *  - **capture 必须早于 discard**：顺序反了拍到的就是「已经丢弃」的状态，
 *    撤销等于什么都没恢复（最容易写反、且完全静默的一处）；
 *  - **撤销必须真的把内容写回工作区**，而不是只回 200；
 *  - **凭据一次性**：第二次撤销必须 400，不能拿同一份快照覆盖用户的新改动；
 *  - **越权 403 / 跨工作区 400**：token 是 UUID，但校验不能只靠「猜不到」；
 *  - **快照失败不阻断丢弃**：影子仓库不可用时 `undo` 为 `null`，丢弃本身照常成功。
 *
 * 影子仓库用假实现而不是真的 `createShadowGitStore()`：真实实现要在临时仓库里
 * 再 init 一个 shadow git dir，慢且与「路由有没有把调用接对」无关。
 */

process.env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';

const sandboxRoot = realpathSync(mkdtempSync(join(tmpdir(), 'openawork-git-undo-')));
process.env.DATABASE_URL = ':memory:';
process.env.JWT_SECRET = 'git-undo-test-secret-1234567890';
process.env.OPENAWORK_APP_VERSION = '0.0.0-test';
process.env.WORKSPACE_ROOT = sandboxRoot;
process.env.WORKSPACE_ACCESS_MODE = 'unrestricted';

const USER_ID = 'u-git-undo';
const OTHER_USER_ID = 'u-git-undo-other';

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
});

// ─── 脚手架 ────────────────────────────────────────────────────────────────

/**
 * 假影子仓库：`capture` 真的把工作区文件读进内存，`restoreSelective` 真的写回。
 *
 * 只有这样才能验证「capture 发生在 discard 之前」—— 若顺序写反，快照里存的就是
 * 丢弃后的内容，撤销后再读工作区仍然是空的，断言会失败。
 */
interface FakeShadowStore {
  readonly store: ShadowGitStore;
  /** 调用顺序（只记录关键三项，够定位接线错误）。 */
  readonly calls: string[];
  /** 快照内容（工作区相对路径 → 文本），capture 时写入。 */
  readonly snapshot: Map<string, string>;
  available: boolean;
  failCapture: boolean;
}

function collectWorkspaceFiles(root: string, prefix = ''): string[] {
  const entries = readdirSync(join(root, prefix), { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const relative = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      files.push(...collectWorkspaceFiles(root, relative));
    } else if (entry.isFile()) {
      files.push(relative);
    }
  }
  return files;
}

function createFakeShadowStore(): FakeShadowStore {
  const calls: string[] = [];
  const snapshot = new Map<string, string>();
  const fake: FakeShadowStore = {
    available: true,
    calls,
    failCapture: false,
    snapshot,
    store: {
      isAvailable: async () => {
        calls.push('isAvailable');
        return fake.available;
      },
      init: async () => {
        calls.push('init');
      },
      capture: async (workspaceRoot: string) => {
        calls.push('capture');
        if (fake.failCapture) {
          throw new Error('shadow capture failed');
        }
        snapshot.clear();
        for (const relative of collectWorkspaceFiles(workspaceRoot)) {
          const absolute = join(workspaceRoot, relative);
          if (statSync(absolute).size > 2 * 1024 * 1024) continue;
          snapshot.set(relative, readFileSync(absolute, 'utf8'));
        }
        return 'tree-hash-1';
      },
      diff: async () => [],
      diffFull: async () => [],
      readFileAt: async () => null,
      restoreFile: async () => undefined,
      restoreAll: async () => undefined,
      restoreSelective: async (workspaceRoot: string, _hash, files, options) => {
        calls.push(`restoreSelective:${files.join(',')}`);
        for (const relative of files) {
          const content = snapshot.get(relative);
          if (content === undefined) {
            if (options?.deleteMissing === true) {
              rmSync(join(workspaceRoot, relative), { force: true });
            }
            continue;
          }
          mkdirSync(dirname(join(workspaceRoot, relative)), { recursive: true });
          writeFileSync(join(workspaceRoot, relative), content);
        }
      },
      gc: async () => undefined,
    },
  };
  return fake;
}

async function buildApp(deps: GitRoutesModule.GitRouteDeps = {}): Promise<FastifyInstance> {
  const app = Fastify();
  registerErrorHandler(app);
  await app.register(requestWorkflowPlugin);
  await app.register(authPlugin);
  await app.register(createGitRoutes(deps));
  await app.ready();
  return app;
}

function bearer(app: FastifyInstance, userId = USER_ID): string {
  return `Bearer ${app.jwt.sign({ sub: userId, email: `${userId}@example.com` })}`;
}

function runGit(cwd: string, argv: readonly string[]): string {
  return execFileSync('git', ['-c', 'core.quotepath=false', ...argv], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
  });
}

function createRepo(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'openawork-git-undo-repo-')));
  temporaryRoots.push(root);
  runGit(root, ['init', '-q']);
  runGit(root, ['config', 'user.name', '测试用户']);
  runGit(root, ['config', 'user.email', 'git-undo-test@example.com']);
  runGit(root, ['config', 'commit.gpgsign', 'false']);
  writeFileSync(join(root, 'a.txt'), 'v1\n');
  runGit(root, ['add', '--', 'a.txt']);
  runGit(root, ['commit', '-q', '-m', 'init']);
  return root;
}

interface DiscardResponse {
  ok: boolean;
  undo: { token: string; expiresAt: string } | null;
  status: { available: boolean; entries?: { path: string }[] };
}

describe('POST /workspace/git/discard（撤销凭据）', () => {
  it('先 capture 再 discard，并下发 undo 凭据', async () => {
    const root = createRepo();
    writeFileSync(join(root, 'a.txt'), 'v2\n');
    const fake = createFakeShadowStore();
    const app = await buildApp({ shadowStore: fake.store });

    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workspace/git/discard',
        headers: { authorization: bearer(app) },
        payload: { path: root, filePaths: ['a.txt'] },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json<DiscardResponse>();
      expect(body.ok).toBe(true);
      expect(body.undo?.token).toBeTruthy();
      expect(body.status.entries).toHaveLength(0);
      // 快照里必须是丢弃**之前**的内容：顺序写反时这里是 'v1\n'（已回退的值）。
      expect(fake.snapshot.get('a.txt')).toBe('v2\n');
      expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('v1\n');
      expect(fake.calls.slice(0, 3)).toEqual(['isAvailable', 'init', 'capture']);
    } finally {
      await app.close();
    }
  });

  it('影子仓库不可用时丢弃照常成功，只是没有撤销凭据', async () => {
    const root = createRepo();
    writeFileSync(join(root, 'a.txt'), 'v2\n');
    const fake = createFakeShadowStore();
    fake.available = false;
    const app = await buildApp({ shadowStore: fake.store });

    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workspace/git/discard',
        headers: { authorization: bearer(app) },
        payload: { path: root, filePaths: ['a.txt'] },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json<DiscardResponse>().undo).toBeNull();
      expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('v1\n');
    } finally {
      await app.close();
    }
  });

  it('capture 抛错同样不阻断丢弃', async () => {
    const root = createRepo();
    writeFileSync(join(root, 'a.txt'), 'v2\n');
    const fake = createFakeShadowStore();
    fake.failCapture = true;
    const app = await buildApp({ shadowStore: fake.store });

    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workspace/git/discard',
        headers: { authorization: bearer(app) },
        payload: { path: root, filePaths: ['a.txt'] },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json<DiscardResponse>().undo).toBeNull();
      expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('v1\n');
    } finally {
      await app.close();
    }
  });
});

describe('POST /workspace/git/discard/undo', () => {
  it('撤销把内容恢复回丢弃前，并返回最新状态', async () => {
    const root = createRepo();
    writeFileSync(join(root, 'a.txt'), 'v2\n');
    const fake = createFakeShadowStore();
    const app = await buildApp({ shadowStore: fake.store });

    try {
      const discard = await app.inject({
        method: 'POST',
        url: '/workspace/git/discard',
        headers: { authorization: bearer(app) },
        payload: { path: root, filePaths: ['a.txt'] },
      });
      const token = discard.json<DiscardResponse>().undo?.token;
      expect(token).toBeTruthy();

      const undo = await app.inject({
        method: 'POST',
        url: '/workspace/git/discard/undo',
        headers: { authorization: bearer(app) },
        payload: { path: root, undoToken: token },
      });

      expect(undo.statusCode).toBe(200);
      expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('v2\n');
      const body = undo.json<DiscardResponse>();
      expect(body.ok).toBe(true);
      expect(body.status.entries?.map((entry) => entry.path)).toEqual(['a.txt']);
      expect(fake.calls).toContain('restoreSelective:a.txt');
    } finally {
      await app.close();
    }
  });

  it('凭据一次性：第二次撤销 400 且不改内容', async () => {
    const root = createRepo();
    writeFileSync(join(root, 'a.txt'), 'v2\n');
    const fake = createFakeShadowStore();
    const app = await buildApp({ shadowStore: fake.store });

    try {
      const discard = await app.inject({
        method: 'POST',
        url: '/workspace/git/discard',
        headers: { authorization: bearer(app) },
        payload: { path: root, filePaths: ['a.txt'] },
      });
      const token = discard.json<DiscardResponse>().undo?.token;

      const first = await app.inject({
        method: 'POST',
        url: '/workspace/git/discard/undo',
        headers: { authorization: bearer(app) },
        payload: { path: root, undoToken: token },
      });
      expect(first.statusCode).toBe(200);

      // 用户在这之后又改了文件：第二次撤销必须被拒，而不是把它覆盖回 v2。
      writeFileSync(join(root, 'a.txt'), 'v3\n');
      const second = await app.inject({
        method: 'POST',
        url: '/workspace/git/discard/undo',
        headers: { authorization: bearer(app) },
        payload: { path: root, undoToken: token },
      });

      expect(second.statusCode).toBe(400);
      expect(second.json<{ error: string }>().error).toContain('撤销窗口已过');
      expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('v3\n');
    } finally {
      await app.close();
    }
  });

  it('别人的凭据 403，且不消耗本人的撤销机会', async () => {
    dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
      OTHER_USER_ID,
      `${OTHER_USER_ID}@example.com`,
    ]);
    const root = createRepo();
    writeFileSync(join(root, 'a.txt'), 'v2\n');
    const fake = createFakeShadowStore();
    const app = await buildApp({ shadowStore: fake.store });

    try {
      const discard = await app.inject({
        method: 'POST',
        url: '/workspace/git/discard',
        headers: { authorization: bearer(app) },
        payload: { path: root, filePaths: ['a.txt'] },
      });
      const token = discard.json<DiscardResponse>().undo?.token;

      const forbidden = await app.inject({
        method: 'POST',
        url: '/workspace/git/discard/undo',
        headers: { authorization: bearer(app, OTHER_USER_ID) },
        payload: { path: root, undoToken: token },
      });
      expect(forbidden.statusCode).toBe(403);

      // 本人仍然可以撤销。
      const mine = await app.inject({
        method: 'POST',
        url: '/workspace/git/discard/undo',
        headers: { authorization: bearer(app) },
        payload: { path: root, undoToken: token },
      });
      expect(mine.statusCode).toBe(200);
      expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('v2\n');
    } finally {
      await app.close();
    }
  });

  it('凭据属于另一个工作区时 400', async () => {
    const first = createRepo();
    const second = createRepo();
    writeFileSync(join(first, 'a.txt'), 'v2\n');
    const fake = createFakeShadowStore();
    const app = await buildApp({ shadowStore: fake.store });

    try {
      const discard = await app.inject({
        method: 'POST',
        url: '/workspace/git/discard',
        headers: { authorization: bearer(app) },
        payload: { path: first, filePaths: ['a.txt'] },
      });
      const token = discard.json<DiscardResponse>().undo?.token;

      const response = await app.inject({
        method: 'POST',
        url: '/workspace/git/discard/undo',
        headers: { authorization: bearer(app) },
        payload: { path: second, undoToken: token },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json<{ error: string }>().error).toContain('另一个工作区');
    } finally {
      await app.close();
    }
  });

  it('过期凭据 400（窗口按 ttl 判定，不靠前端倒计时）', async () => {
    const root = createRepo();
    writeFileSync(join(root, 'a.txt'), 'v2\n');
    const fake = createFakeShadowStore();
    // ttlMs: 0 → register 之后立刻过期，模拟「用户 60s 后才点撤销」。
    const registry = createDiscardUndoRegistry({ ttlMs: 0 });
    const app = await buildApp({ shadowStore: fake.store, discardUndo: registry });

    try {
      const discard = await app.inject({
        method: 'POST',
        url: '/workspace/git/discard',
        headers: { authorization: bearer(app) },
        payload: { path: root, filePaths: ['a.txt'] },
      });
      const token = discard.json<DiscardResponse>().undo?.token;
      expect(token).toBeTruthy();

      const response = await app.inject({
        method: 'POST',
        url: '/workspace/git/discard/undo',
        headers: { authorization: bearer(app) },
        payload: { path: root, undoToken: token },
      });

      expect(response.statusCode).toBe(400);
      expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('v1\n');
    } finally {
      await app.close();
    }
  });

  it('未知凭据 400', async () => {
    const root = createRepo();
    const fake = createFakeShadowStore();
    const app = await buildApp({ shadowStore: fake.store });

    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workspace/git/discard/undo',
        headers: { authorization: bearer(app) },
        payload: { path: root, undoToken: 'not-a-real-token' },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json<{ error: string }>().error).toContain('撤销窗口已过');
    } finally {
      await app.close();
    }
  });
});
