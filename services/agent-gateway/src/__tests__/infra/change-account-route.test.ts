/**
 * `POST /auth/change-account` —— 登录账号（`users.email`，接受邮箱或用户名）自助修改。
 *
 * 覆盖：未登录 401 / 旧密码错 400 / 非法账号 400 / 与当前相同 400 / 被占用 409 /
 * 成功后旧 refresh token 失效、新账号可登录、旧账号不可登录。
 */

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as AuthModule from '../../infra/auth.js';
import type * as DbModule from '../../infra/db.js';
import type * as RequestWorkflowModule from '../../runtime/request-workflow.js';
import { hashPassword } from '../../infra/password-hash.js';

const TEST_EMAIL = 'change-account-spec@openAwork.local';
const TEST_USER_ID = 'change-account-spec-user';
const OTHER_EMAIL = 'change-account-taken@openAwork.local';
const OTHER_USER_ID = 'change-account-taken-user';
const ORIGINAL_PASSWORD = 'original-pass-1234';
const NEW_ACCOUNT = 'renamed-admin';

let authPlugin: typeof AuthModule.default;
let dbModule: typeof DbModule;
let requestWorkflowPlugin: typeof RequestWorkflowModule.default;

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify();
  await app.register(requestWorkflowPlugin);
  await app.register(authPlugin);
  await app.ready();
  return app;
}

function seedUsers(): void {
  dbModule.sqliteRun(
    `INSERT INTO users (id, email, password_hash) VALUES (?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET email = excluded.email, password_hash = excluded.password_hash`,
    [TEST_USER_ID, TEST_EMAIL, hashPassword(ORIGINAL_PASSWORD)],
  );
  dbModule.sqliteRun(
    `INSERT INTO users (id, email, password_hash) VALUES (?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET email = excluded.email, password_hash = excluded.password_hash`,
    [OTHER_USER_ID, OTHER_EMAIL, hashPassword(ORIGINAL_PASSWORD)],
  );
  dbModule.sqliteRun('DELETE FROM refresh_tokens WHERE user_id IN (?, ?)', [
    TEST_USER_ID,
    OTHER_USER_ID,
  ]);
}

async function login(
  app: FastifyInstance,
  email: string,
): Promise<{ accessToken: string; refreshToken: string }> {
  const response = await app.inject({
    method: 'POST',
    url: '/auth/login',
    payload: { email, password: ORIGINAL_PASSWORD },
  });
  expect(response.statusCode).toBe(200);
  return response.json() as { accessToken: string; refreshToken: string };
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.connectDb();
  await dbModule.migrate();
  authPlugin = (await import('../../infra/auth.js')).default;
  requestWorkflowPlugin = (await import('../../runtime/request-workflow.js')).default;
});

afterAll(async () => {
  await dbModule.closeDb();
});

beforeEach(() => {
  seedUsers();
});

describe('POST /auth/change-account', () => {
  it('未携带令牌时返回 401', async () => {
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/auth/change-account',
        payload: { currentPassword: ORIGINAL_PASSWORD, newAccount: NEW_ACCOUNT },
      });
      expect(response.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });

  it('当前密码错误时返回 400 且不改账号', async () => {
    const app = await buildApp();
    try {
      const { accessToken } = await login(app, TEST_EMAIL);
      const response = await app.inject({
        method: 'POST',
        url: '/auth/change-account',
        headers: { authorization: `Bearer ${accessToken}` },
        payload: { currentPassword: 'wrong-password', newAccount: NEW_ACCOUNT },
      });
      expect(response.statusCode).toBe(400);
      expect((response.json() as { error: string }).error).toContain('当前密码不正确');

      const row = dbModule.sqliteGet<{ email: string }>(
        'SELECT email FROM users WHERE id = ? LIMIT 1',
        [TEST_USER_ID],
      );
      expect(row?.email).toBe(TEST_EMAIL);
    } finally {
      await app.close();
    }
  });

  it('非法账号（半成品邮箱）返回 400', async () => {
    const app = await buildApp();
    try {
      const { accessToken } = await login(app, TEST_EMAIL);
      const response = await app.inject({
        method: 'POST',
        url: '/auth/change-account',
        headers: { authorization: `Bearer ${accessToken}` },
        payload: { currentPassword: ORIGINAL_PASSWORD, newAccount: 'a@b' },
      });
      expect(response.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });

  it('与当前账号相同返回 400', async () => {
    const app = await buildApp();
    try {
      const { accessToken } = await login(app, TEST_EMAIL);
      const response = await app.inject({
        method: 'POST',
        url: '/auth/change-account',
        headers: { authorization: `Bearer ${accessToken}` },
        payload: { currentPassword: ORIGINAL_PASSWORD, newAccount: TEST_EMAIL.toUpperCase() },
      });
      expect(response.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });

  it('账号已被他人占用时返回 409', async () => {
    const app = await buildApp();
    try {
      const { accessToken } = await login(app, TEST_EMAIL);
      const response = await app.inject({
        method: 'POST',
        url: '/auth/change-account',
        headers: { authorization: `Bearer ${accessToken}` },
        payload: { currentPassword: ORIGINAL_PASSWORD, newAccount: OTHER_EMAIL },
      });
      expect(response.statusCode).toBe(409);
    } finally {
      await app.close();
    }
  });

  it('成功后返回新令牌对与规范化账号，旧账号不可登录、旧 refresh token 失效', async () => {
    const app = await buildApp();
    try {
      const { accessToken, refreshToken } = await login(app, TEST_EMAIL);
      const response = await app.inject({
        method: 'POST',
        url: '/auth/change-account',
        headers: { authorization: `Bearer ${accessToken}` },
        payload: { currentPassword: ORIGINAL_PASSWORD, newAccount: '  Renamed-Admin  ' },
      });
      expect(response.statusCode).toBe(200);
      const body = response.json() as {
        email: string;
        accessToken: string;
        refreshToken: string;
        expiresIn: string;
      };
      expect(body.email).toBe(NEW_ACCOUNT);
      expect(body.accessToken.length).toBeGreaterThan(0);

      const oldLogin = await app.inject({
        method: 'POST',
        url: '/auth/login',
        payload: { email: TEST_EMAIL, password: ORIGINAL_PASSWORD },
      });
      expect(oldLogin.statusCode).toBe(401);

      const newLogin = await app.inject({
        method: 'POST',
        url: '/auth/login',
        payload: { email: NEW_ACCOUNT, password: ORIGINAL_PASSWORD },
      });
      expect(newLogin.statusCode).toBe(200);

      const refreshed = await app.inject({
        method: 'POST',
        url: '/auth/refresh',
        payload: { refreshToken },
      });
      expect(refreshed.statusCode).toBe(401);

      const renamed = dbModule.sqliteGet<{ email: string }>(
        'SELECT email FROM users WHERE id = ? LIMIT 1',
        [TEST_USER_ID],
      );
      expect(renamed?.email).toBe(NEW_ACCOUNT);
    } finally {
      await app.close();
    }
  });
});
