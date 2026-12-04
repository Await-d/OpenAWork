/**
 * `/hooks` 与 `/hooks/trust` 路由测试。
 *
 * 重点不在 CRUD 本身，而在三条容易写错的边界：
 *   1. **信任不存在的路径必须是 400**——静默成功会让用户以为「已信任」，而 hooks 永远不生效；
 *   2. **撤销必须在目录已删除时也能成功**——否则用户会陷入「想撤销但撤销不了」的死角；
 *   3. **`warnings` 与 `untrustedFiles` 必须分开**——前者要用户改 JSON，后者要用户点信任。
 */

import Fastify, { type FastifyInstance } from 'fastify';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as HookDiscoveryModule from '../../hooks/discovery.js';
import type * as HookTrustModule from '../../hooks/trust.js';
import type * as AuthModule from '../../infra/auth.js';
import type * as StoragePathsModule from '../../infra/storage-paths.js';
import type * as HooksRoutesModule from '../../routes/hooks.js';
import type * as RequestWorkflowModule from '../../runtime/request-workflow.js';

const dataDir = mkdtempSync(join(tmpdir(), 'openawork-hooks-routes-data-'));
const workspaceRoot = mkdtempSync(join(tmpdir(), 'openawork-hooks-routes-ws-'));
const USER_ID = 'u-hooks-route';

// 信任文件落在 `resolveGatewayDataDir()` 下。只替换这一个函数，其余路径解析保持真实
// 实现——全量 mock 会连带改掉 `BOOTED_DATA_DIR` 的模块求值语义。
vi.mock('../../infra/storage-paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof StoragePathsModule>();
  return { ...actual, resolveGatewayDataDir: () => dataDir };
});

process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'hooks-routes-test-secret-1234567890';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';
// 逃生门默认关闭，否则「未信任 → untrustedFiles」这条断言会因绕过而失效。
delete process.env['OPENAWORK_TRUST_PROJECT_HOOKS'];

let authPlugin: typeof AuthModule.default;
let requestWorkflowPlugin: typeof RequestWorkflowModule.default;
let hooksRoutes: typeof HooksRoutesModule.hooksRoutes;
let resetHookDiscoveryCacheForTesting: typeof HookDiscoveryModule.resetHookDiscoveryCacheForTesting;
let resetHooksTrustCacheForTesting: typeof HookTrustModule.resetHooksTrustCacheForTesting;
let seedUser: () => void;

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify();
  await app.register(requestWorkflowPlugin);
  await app.register(authPlugin);
  await app.register(hooksRoutes);
  await app.ready();
  return app;
}

function bearer(app: FastifyInstance): string {
  return `Bearer ${app.jwt.sign({ sub: USER_ID, email: 'hooks@example.com' })}`;
}

function writeProjectHooks(content: unknown): void {
  const dir = join(workspaceRoot, '.openawork');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'hooks.json'), JSON.stringify(content), 'utf8');
}

beforeAll(async () => {
  authPlugin = (await import('../../infra/auth.js')).default;
  requestWorkflowPlugin = (await import('../../runtime/request-workflow.js')).default;
  hooksRoutes = (await import('../../routes/hooks.js')).hooksRoutes;
  resetHookDiscoveryCacheForTesting = (await import('../../hooks/discovery.js'))
    .resetHookDiscoveryCacheForTesting;
  resetHooksTrustCacheForTesting = (await import('../../hooks/trust.js'))
    .resetHooksTrustCacheForTesting;

  const db = await import('../../infra/db.js');
  await db.connectDb();
  await db.migrate();
  seedUser = () => {
    db.sqliteRun("INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
      USER_ID,
      'hooks@example.com',
    ]);
  };
});

beforeEach(() => {
  // 兄弟测试文件的 beforeEach 可能 DELETE FROM users（共享内存 DB 无隔离）。
  seedUser();
  resetHookDiscoveryCacheForTesting();
  resetHooksTrustCacheForTesting();
});

afterEach(() => {
  rmSync(join(dataDir, 'hooks-trust.json'), { force: true });
  rmSync(join(workspaceRoot, '.openawork'), { recursive: true, force: true });
  resetHookDiscoveryCacheForTesting();
  resetHooksTrustCacheForTesting();
});

describe('hooks 信任路由', () => {
  it('未鉴权时拒绝访问', async () => {
    const app = await buildApp();
    const response = await app.inject({ method: 'GET', url: '/hooks/trust' });
    expect(response.statusCode).toBe(401);
    await app.close();
  });

  it('初始状态为「没有信任任何工作区」且逃生门关闭', async () => {
    const app = await buildApp();
    const response = await app.inject({
      method: 'GET',
      url: '/hooks/trust',
      headers: { authorization: bearer(app) },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ bypassed: false, trustedWorkspaces: [] });
    await app.close();
  });

  it('信任一个已存在的目录后列表包含它', async () => {
    const app = await buildApp();
    const response = await app.inject({
      method: 'POST',
      url: '/hooks/trust',
      headers: { authorization: bearer(app) },
      payload: { workspaceRoot },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ trustedWorkspaces: [workspaceRoot] });
    await app.close();
  });

  it('信任一个不存在的路径返回 400（不静默成功）', async () => {
    const app = await buildApp();
    const response = await app.inject({
      method: 'POST',
      url: '/hooks/trust',
      headers: { authorization: bearer(app) },
      payload: { workspaceRoot: join(workspaceRoot, 'does-not-exist') },
    });

    expect(response.statusCode).toBe(400);
    await app.close();
  });

  it('信任一个文件（非目录）返回 400', async () => {
    const filePath = join(workspaceRoot, 'not-a-dir.txt');
    writeFileSync(filePath, 'x', 'utf8');

    const app = await buildApp();
    const response = await app.inject({
      method: 'POST',
      url: '/hooks/trust',
      headers: { authorization: bearer(app) },
      payload: { workspaceRoot: filePath },
    });

    expect(response.statusCode).toBe(400);
    await app.close();
  });

  it('撤销信任后列表不再包含它', async () => {
    const app = await buildApp();
    const auth = { authorization: bearer(app) };

    await app.inject({
      method: 'POST',
      url: '/hooks/trust',
      headers: auth,
      payload: { workspaceRoot },
    });
    const response = await app.inject({
      method: 'DELETE',
      url: `/hooks/trust?workspaceRoot=${encodeURIComponent(workspaceRoot)}`,
      headers: auth,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ trustedWorkspaces: [] });
    await app.close();
  });

  it('撤销时缺少 workspaceRoot 返回 400', async () => {
    const app = await buildApp();
    const response = await app.inject({
      method: 'DELETE',
      url: '/hooks/trust',
      headers: { authorization: bearer(app) },
    });

    expect(response.statusCode).toBe(400);
    await app.close();
  });

  it('目录已被删除时撤销仍然成功（撤销不校验存在性）', async () => {
    const app = await buildApp();
    const auth = { authorization: bearer(app) };

    await app.inject({
      method: 'POST',
      url: '/hooks/trust',
      headers: auth,
      payload: { workspaceRoot },
    });
    // 模拟「用户把仓库目录删了 / 挂载点卸载了」之后仍要能撤销。
    const gone = join(workspaceRoot, 'will-be-removed');
    mkdirSync(gone, { recursive: true });
    await app.inject({
      method: 'POST',
      url: '/hooks/trust',
      headers: auth,
      payload: { workspaceRoot: gone },
    });
    rmSync(gone, { recursive: true, force: true });

    const response = await app.inject({
      method: 'DELETE',
      url: `/hooks/trust?workspaceRoot=${encodeURIComponent(gone)}`,
      headers: auth,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().trustedWorkspaces).not.toContain(gone);
    await app.close();
  });
});

describe('hooks 发现路由', () => {
  it('未信任时项目级 hooks 出现在 untrustedFiles 而不是 hooks 里', async () => {
    writeProjectHooks({ PreToolUse: [{ name: 'guard', command: './guard.sh' }] });

    const app = await buildApp();
    const response = await app.inject({
      method: 'GET',
      url: `/hooks?workspaceRoot=${encodeURIComponent(workspaceRoot)}`,
      headers: { authorization: bearer(app) },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    // 「配置没错，但还没授权」——必须与 warnings 分开，否则用户会去翻一个正确的文件。
    expect(body.untrustedFiles).toContain(join(workspaceRoot, '.openawork', 'hooks.json'));
    expect(body.hooks).toEqual([]);
    expect(body.warnings).toEqual([]);
    await app.close();
  });

  it('信任之后同一份配置立刻生效（不需要重启或等待缓存过期）', async () => {
    writeProjectHooks({ PreToolUse: [{ name: 'guard', command: './guard.sh' }] });

    const app = await buildApp();
    const auth = { authorization: bearer(app) };
    const url = `/hooks?workspaceRoot=${encodeURIComponent(workspaceRoot)}`;

    await app.inject({
      method: 'POST',
      url: '/hooks/trust',
      headers: auth,
      payload: { workspaceRoot },
    });
    const response = await app.inject({ method: 'GET', url, headers: auth });

    const body = response.json();
    expect(body.untrustedFiles).toEqual([]);
    expect(body.hooks).toHaveLength(1);
    expect(body.hooks[0]).toMatchObject({ event: 'PreToolUse', name: 'guard', source: 'project' });
    await app.close();
  });

  it('配置写错时进入 warnings 而不是 untrustedFiles', async () => {
    const dir = join(workspaceRoot, '.openawork');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'hooks.json'), '{ broken', 'utf8');

    const app = await buildApp();
    const auth = { authorization: bearer(app) };
    await app.inject({
      method: 'POST',
      url: '/hooks/trust',
      headers: auth,
      payload: { workspaceRoot },
    });
    const response = await app.inject({
      method: 'GET',
      url: `/hooks?workspaceRoot=${encodeURIComponent(workspaceRoot)}`,
      headers: auth,
    });

    const body = response.json();
    expect(body.warnings.length).toBeGreaterThan(0);
    expect(body.untrustedFiles).toEqual([]);
    await app.close();
  });

  it('不传 workspaceRoot 时仍可读取用户级配置（不报错）', async () => {
    const app = await buildApp();
    const response = await app.inject({
      method: 'GET',
      url: '/hooks',
      headers: { authorization: bearer(app) },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(Array.isArray(body.hooks)).toBe(true);
    expect(body.workspaceRoot).toBeNull();
    await app.close();
  });
});
