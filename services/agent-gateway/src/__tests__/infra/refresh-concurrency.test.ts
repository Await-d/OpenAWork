/**
 * `POST /auth/refresh` 的并发轮换语义。
 *
 * 缺陷现场：同一个浏览器开多个窗口访问 Web 端，各窗口各持一份内存登录态，只有
 * localStorage 共享。`/auth/refresh` 是「删旧行 → 插新行」的单次轮换，且处理器体内
 * 没有任何 await（better-sqlite3 是同步驱动），两个请求必然串行跑完 —— 后到的那个
 * 查不到刚被前一个删掉的行，**必定** 401。客户端把 401 当凭证失效处理，于是一次并发
 * 刷新就把整片登录态一起清掉。
 *
 * 修复口径：网关把「旧 token hash → 刚签发的那一对令牌」缓存一个很短的宽限期，
 * 期内重复请求返回**同一对**令牌。本文件锁住这条语义，以及它的三条边界：
 * 宽限期结束后回到 401、登出与改密必须立刻清掉缓存（否则「立即让其它端失效」被开后门）。
 */

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as AuthModule from '../../infra/auth.js';
import type * as DbModule from '../../infra/db.js';
import type * as RequestWorkflowModule from '../../runtime/request-workflow.js';
import { hashPassword } from '../../infra/password-hash.js';

/** 独立 email / user id，避免与其它测试文件种入的行撞唯一约束与限流 key。 */
const TEST_EMAIL = 'refresh-concurrency-spec@openAwork.local';
const TEST_USER_ID = 'refresh-concurrency-spec-user';
const PASSWORD = 'refresh-concurrency-pass-1234';

/** 比服务端宽限期（30s）多留一点余量，避免贴着边界抖动。 */
const GRACE_OVERFLOW_MS = 31_000;

let authPlugin: typeof AuthModule.default;
let dbModule: typeof DbModule;
let authModule: typeof AuthModule;
let requestWorkflowPlugin: typeof RequestWorkflowModule.default;

interface TokenPairBody {
  accessToken: string;
  refreshToken: string;
  expiresIn: string;
}

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify();
  await app.register(requestWorkflowPlugin);
  await app.register(authPlugin);
  await app.ready();
  return app;
}

function seedUser(): void {
  dbModule.sqliteRun(
    `INSERT INTO users (id, email, password_hash) VALUES (?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET email = excluded.email, password_hash = excluded.password_hash`,
    [TEST_USER_ID, TEST_EMAIL, hashPassword(PASSWORD)],
  );
  dbModule.sqliteRun('DELETE FROM refresh_tokens WHERE user_id = ?', [TEST_USER_ID]);
}

async function login(app: FastifyInstance): Promise<TokenPairBody> {
  const response = await app.inject({
    method: 'POST',
    url: '/auth/login',
    payload: { email: TEST_EMAIL, password: PASSWORD },
  });
  expect(response.statusCode).toBe(200);
  return response.json() as TokenPairBody;
}

async function refresh(app: FastifyInstance, refreshToken: string) {
  return app.inject({ method: 'POST', url: '/auth/refresh', payload: { refreshToken } });
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.connectDb();
  await dbModule.migrate();
  authModule = await import('../../infra/auth.js');
  authPlugin = authModule.default;
  requestWorkflowPlugin = (await import('../../runtime/request-workflow.js')).default;
});

afterAll(async () => {
  await dbModule.closeDb();
});

beforeEach(() => {
  // 宽限期缓存是模块级 Map，用例之间必须清空，否则前一个用例的轮换结果会让后一个
  // 「已作废令牌」用例意外拿到 200。
  authModule.resetRotatedRefreshCache();
  seedUser();
});

describe('POST /auth/refresh · 同 token 并发轮换', () => {
  it('两个窗口同时用同一枚令牌刷新，都拿到同一对令牌而不是后到者 401', async () => {
    const app = await buildApp();
    try {
      const { refreshToken } = await login(app);

      // 模拟同一浏览器的两个窗口：各自发出一次刷新，服务端串行处理。
      const [first, second] = await Promise.all([
        refresh(app, refreshToken),
        refresh(app, refreshToken),
      ]);

      expect(first.statusCode).toBe(200);
      expect(second.statusCode).toBe(200);

      const firstPair = first.json() as TokenPairBody;
      const secondPair = second.json() as TokenPairBody;

      // 关键断言：两窗口必须收敛到**同一份**登录态。若各自换出不同令牌，
      // 先写入 localStorage 的那个会被后写入的覆盖，另一个窗口随即失效。
      expect(secondPair.accessToken).toBe(firstPair.accessToken);
      expect(secondPair.refreshToken).toBe(firstPair.refreshToken);
      expect(firstPair.refreshToken).not.toBe(refreshToken);
    } finally {
      await app.close();
    }
  });

  it('宽限期内的重复刷新不会放大有效令牌数量', async () => {
    const app = await buildApp();
    try {
      const { refreshToken } = await login(app);

      const firstPair = (await refresh(app, refreshToken)).json() as TokenPairBody;
      // 同一枚旧令牌再换三次，都应命中缓存、返回同一对。
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const again = await refresh(app, refreshToken);
        expect(again.statusCode).toBe(200);
        expect((again.json() as TokenPairBody).refreshToken).toBe(firstPair.refreshToken);
      }

      // 库里该用户只剩一行有效 refresh token（旧行被删、新行只插入一次）。
      const rows = dbModule.sqliteGet<{ count: number }>(
        'SELECT COUNT(*) AS count FROM refresh_tokens WHERE user_id = ?',
        [TEST_USER_ID],
      );
      expect(rows?.count).toBe(1);
    } finally {
      await app.close();
    }
  });

  it('宽限期结束后，已被轮换的旧令牌回到 401', async () => {
    const app = await buildApp();
    try {
      const { refreshToken } = await login(app);
      const firstPair = (await refresh(app, refreshToken)).json() as TokenPairBody;

      // 只伪造 Date：sqlite 的 datetime('now') 走真实时钟，令牌 7 天才过期。
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(new Date(Date.now() + GRACE_OVERFLOW_MS));
        const stale = await refresh(app, refreshToken);
        expect(stale.statusCode).toBe(401);
      } finally {
        vi.useRealTimers();
      }

      // 先到者换到的那枚新令牌不受影响。
      const stillValid = await refresh(app, firstPair.refreshToken);
      expect(stillValid.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('完全无效的令牌仍然 401（缓存不会把任意字符串放行）', async () => {
    const app = await buildApp();
    try {
      await login(app);
      const response = await refresh(app, 'definitely-not-a-real-refresh-token');
      expect(response.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });
});

describe('POST /auth/refresh · 作废语义不被宽限期缓存削弱', () => {
  it('登出后旧令牌即使仍在宽限期内也不再换出令牌', async () => {
    const app = await buildApp();
    try {
      const { accessToken, refreshToken } = await login(app);
      // 先轮换一次，把这个旧令牌放进宽限期缓存。
      const rotated = await refresh(app, refreshToken);
      expect(rotated.statusCode).toBe(200);

      const logout = await app.inject({
        method: 'POST',
        url: '/auth/logout',
        headers: { authorization: `Bearer ${accessToken}` },
      });
      expect(logout.statusCode).toBe(200);

      const afterLogout = await refresh(app, refreshToken);
      expect(afterLogout.statusCode).toBe(401);

      // 登出也删掉了轮换产生的新行，那枚令牌同样失效。
      const rotatedPair = rotated.json() as TokenPairBody;
      const afterLogoutFresh = await refresh(app, rotatedPair.refreshToken);
      expect(afterLogoutFresh.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });

  it('改密后旧令牌即使仍在宽限期内也不再换出令牌', async () => {
    const app = await buildApp();
    try {
      const { accessToken, refreshToken } = await login(app);
      const rotated = await refresh(app, refreshToken);
      expect(rotated.statusCode).toBe(200);

      const change = await app.inject({
        method: 'POST',
        url: '/auth/change-password',
        headers: { authorization: `Bearer ${accessToken}` },
        payload: { currentPassword: PASSWORD, newPassword: `${PASSWORD}-rotated` },
      });
      expect(change.statusCode).toBe(200);

      const afterChange = await refresh(app, refreshToken);
      expect(afterChange.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });
});
