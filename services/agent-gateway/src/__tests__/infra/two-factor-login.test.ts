/**
 * 两步验证（TOTP）登录链路：两阶段登录、远程强制绑定、恢复码、防重放、防爆破。
 *
 * 用真实的 Fastify + 内存 SQLite 跑完整链路（不是 mock），因为这里要守的几条
 * 不变量都**跨模块**：限流桶与挑战令牌计数要同时生效、`requireAuth` 不能接受
 * 挑战令牌、`loginRateLimiter` 不能在「密码对了但还没验码」时被清空。任何一条
 * 用 mock 验证都会把真正的接线问题漏掉。
 *
 * 每个用例用**不同的来源 IP**：限流键是 `(账号, IP)`，共用 IP 会让前一个用例的
 * 失败次数把后一个用例锁死（那正是限流该有的行为，但不该成为测试间的耦合）。
 */

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as AuthModule from '../../infra/auth.js';
import type * as DbModule from '../../infra/db.js';
import type * as RequestWorkflowModule from '../../runtime/request-workflow.js';
import { hashPassword } from '../../infra/password-hash.js';
import { computeTotpCode } from '../../infra/totp.js';
import { registerErrorHandler } from '../../infra/error-handler.js';

const TEST_EMAIL = 'two-factor-spec@openAwork.local';
const TEST_USER_ID = 'two-factor-spec-user';
const PASSWORD = 'two-factor-pass-1234';

const LOCAL_IP = '127.0.0.1';

let authPlugin: typeof AuthModule.default;
let dbModule: typeof DbModule;
let requestWorkflowPlugin: typeof RequestWorkflowModule.default;

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify();
  // 生产路径里 error handler 由 index.ts 注册。这里一并挂上，否则「客户端构造错误」
  // 会落到 Fastify 默认处理器，断言到的文案与实际部署时看到的不一样。
  registerErrorHandler(app);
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
  // 清干净两步验证状态与在途挑战，避免用例之间互相污染。
  dbModule.sqliteRun(
    `UPDATE users SET totp_secret = NULL, totp_enabled = 0, totp_confirmed_at = NULL,
       totp_last_used_step = NULL, totp_recovery_codes = NULL,
       require_totp_for_remote = 1
     WHERE id = ?`,
    [TEST_USER_ID],
  );
  dbModule.sqliteRun('DELETE FROM refresh_tokens WHERE user_id = ?', [TEST_USER_ID]);
  dbModule.sqliteRun('DELETE FROM login_challenges WHERE user_id = ?', [TEST_USER_ID]);
}

/** 读取已写入的 secret（白盒：测试需要自己算出正确的动态码）。 */
function readSecret(): string | null {
  const row = dbModule.sqliteGet<{ totp_secret: string | null }>(
    'SELECT totp_secret FROM users WHERE id = ?',
    [TEST_USER_ID],
  );
  return row?.totp_secret ?? null;
}

/** 把防重放水位清空，让同一时间步的码可以再次用于下一个用例。 */
function resetTotpWatermark(): void {
  dbModule.sqliteRun('UPDATE users SET totp_last_used_step = NULL WHERE id = ?', [TEST_USER_ID]);
}

function currentCode(): string {
  const secret = readSecret();
  if (!secret) throw new Error('测试预期已存在 totp_secret');
  return computeTotpCode({ secret, atSeconds: Math.floor(Date.now() / 1000) });
}

interface LoginResponse {
  accessToken?: string;
  refreshToken?: string;
  twoFactorRequired?: boolean;
  twoFactorSetupRequired?: boolean;
  challengeToken?: string;
  setupToken?: string;
  recoveryCodes?: string[];
}

function loginAs(app: FastifyInstance, remoteAddress: string) {
  return app.inject({
    method: 'POST',
    url: '/auth/login',
    payload: { email: TEST_EMAIL, password: PASSWORD },
    remoteAddress,
  });
}

/** 走完整登录并返回令牌；要求这次登录**不需要**两步验证。 */
async function loginAndGetToken(app: FastifyInstance, remoteAddress = LOCAL_IP): Promise<string> {
  const response = await loginAs(app, remoteAddress);
  expect(response.statusCode).toBe(200);
  const body = response.json() as LoginResponse;
  expect(body.accessToken).toBeTruthy();
  return body.accessToken ?? '';
}

/** 通过已登录路径绑定两步验证，返回恢复码。 */
async function enableTotp(app: FastifyInstance, accessToken: string): Promise<string[]> {
  const setup = await app.inject({
    method: 'POST',
    url: '/auth/2fa/setup',
    headers: { authorization: `Bearer ${accessToken}` },
  });
  expect(setup.statusCode).toBe(200);
  const enable = await app.inject({
    method: 'POST',
    url: '/auth/2fa/enable',
    headers: { authorization: `Bearer ${accessToken}` },
    payload: { code: currentCode() },
  });
  expect(enable.statusCode).toBe(200);
  return (enable.json() as { recoveryCodes: string[] }).recoveryCodes;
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
  seedUser();
});

describe('未绑定账号的登录', () => {
  it('本机登录直接签发令牌（策略不生效）', async () => {
    const app = await buildApp();
    try {
      const response = await loginAs(app, LOCAL_IP);
      expect(response.statusCode).toBe(200);
      const body = response.json() as LoginResponse;
      expect(body.accessToken).toBeTruthy();
      expect(body.twoFactorRequired).toBeUndefined();
      expect(body.twoFactorSetupRequired).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it('远程登录被要求先绑定，且**不签发**正式令牌', async () => {
    const app = await buildApp();
    try {
      const response = await loginAs(app, '203.0.113.10');
      expect(response.statusCode).toBe(200);
      const body = response.json() as LoginResponse;
      expect(body.twoFactorSetupRequired).toBe(true);
      expect(typeof body.setupToken).toBe('string');
      // 关键：绝不能同时给出 accessToken，否则策略可被直接绕过。
      expect(body.accessToken).toBeUndefined();
      expect(body.refreshToken).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it('关闭远程策略后，远程登录直接签发令牌', async () => {
    const app = await buildApp();
    try {
      const token = await loginAndGetToken(app, LOCAL_IP);
      const patch = await app.inject({
        method: 'PATCH',
        url: '/auth/2fa/remote-policy',
        headers: { authorization: `Bearer ${token}` },
        payload: { requireForRemote: false },
        remoteAddress: LOCAL_IP,
      });
      expect(patch.statusCode).toBe(200);

      const response = await loginAs(app, '203.0.113.11');
      expect(response.statusCode).toBe(200);
      expect((response.json() as LoginResponse).accessToken).toBeTruthy();
    } finally {
      await app.close();
    }
  });
});

describe('绑定流程', () => {
  it('setup 返回二维码与密钥，enable 返回 10 枚恢复码', async () => {
    const app = await buildApp();
    try {
      const token = await loginAndGetToken(app);
      const setup = await app.inject({
        method: 'POST',
        url: '/auth/2fa/setup',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(setup.statusCode).toBe(200);
      const bundle = setup.json() as { secret: string; otpauthUri: string; qrDataUrl: string };
      expect(bundle.secret.length).toBeGreaterThan(0);
      expect(bundle.otpauthUri.startsWith('otpauth://totp/')).toBe(true);
      expect(bundle.qrDataUrl.startsWith('data:image/png;base64,')).toBe(true);

      // setup 之后仍未启用（等待确认）。
      const statusBefore = await app.inject({
        method: 'GET',
        url: '/auth/2fa/status',
        headers: { authorization: `Bearer ${token}` },
      });
      const before = statusBefore.json() as { enabled: boolean; pendingSetup: boolean };
      expect(before.enabled).toBe(false);
      expect(before.pendingSetup).toBe(true);

      const recoveryCodes = await enableTotp(app, token);
      expect(recoveryCodes).toHaveLength(10);

      const statusAfter = await app.inject({
        method: 'GET',
        url: '/auth/2fa/status',
        headers: { authorization: `Bearer ${token}` },
      });
      const after = statusAfter.json() as { enabled: boolean; recoveryCodesRemaining: number };
      expect(after.enabled).toBe(true);
      expect(after.recoveryCodesRemaining).toBe(10);
    } finally {
      await app.close();
    }
  });

  it('确认码错误时不启用', async () => {
    const app = await buildApp();
    try {
      const token = await loginAndGetToken(app);
      await app.inject({
        method: 'POST',
        url: '/auth/2fa/setup',
        headers: { authorization: `Bearer ${token}` },
      });
      const enable = await app.inject({
        method: 'POST',
        url: '/auth/2fa/enable',
        headers: { authorization: `Bearer ${token}` },
        payload: { code: '000000' },
      });
      expect(enable.statusCode).toBe(400);
      const row = dbModule.sqliteGet<{ totp_enabled: number }>(
        'SELECT totp_enabled FROM users WHERE id = ?',
        [TEST_USER_ID],
      );
      expect(row?.totp_enabled).toBe(0);
    } finally {
      await app.close();
    }
  });

  it('未登录不能调用 /auth/2fa/setup 与 /auth/2fa/status', async () => {
    const app = await buildApp();
    try {
      for (const [method, url] of [
        ['POST', '/auth/2fa/setup'],
        ['GET', '/auth/2fa/status'],
        ['POST', '/auth/2fa/enable'],
        ['POST', '/auth/2fa/disable'],
        ['POST', '/auth/2fa/recovery-codes'],
        ['PATCH', '/auth/2fa/remote-policy'],
      ] as const) {
        const response = await app.inject({ method, url, payload: {} });
        expect(response.statusCode).toBe(401);
      }
    } finally {
      await app.close();
    }
  });
});

/**
 * 真实浏览器请求形态的回归。
 *
 * **这个 describe 存在的理由**：`app.inject` 不带 `content-type` 时 Fastify 根本
 * 不启动 body 解析器，而浏览器 `fetch` 会带。于是「无 body 的 POST 被 body 解析器
 * 拒掉」这类缺陷，上面所有用例都测不出来——`POST /auth/2fa/setup` 就曾因此整条
 * 不可用（线上表现是点「启用两步验证」没反应，响应体还是被错误处理器统一改写成
 * 的「请求参数无效。」）。新增「不需要请求体」的 POST 端点时，必须在这里补一条。
 */
describe('浏览器请求形态（带 Content-Type 但无请求体）', () => {
  it('/auth/2fa/setup 仍能取到二维码', async () => {
    const app = await buildApp();
    try {
      const accessToken = await loginAndGetToken(app);
      // 与 Web 端 fetch 等价：有 application/json 头，但没有 body。
      const response = await app.inject({
        method: 'POST',
        url: '/auth/2fa/setup',
        headers: {
          authorization: `Bearer ${accessToken}`,
          'content-type': 'application/json',
        },
      });
      expect(response.statusCode).toBe(200);
      const bundle = response.json() as { secret: string; otpauthUri: string; qrDataUrl: string };
      expect(bundle.secret).toMatch(/^[A-Z2-7]+$/u);
      expect(bundle.otpauthUri.startsWith('otpauth://totp/')).toBe(true);
      expect(bundle.qrDataUrl.startsWith('data:image/png;base64,')).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('需要请求体的端点给出指向 Content-Type 的错误文案，而不是「请求参数无效」', async () => {
    const app = await buildApp();
    try {
      const accessToken = await loginAndGetToken(app);
      const response = await app.inject({
        method: 'POST',
        url: '/auth/2fa/enable',
        headers: {
          authorization: `Bearer ${accessToken}`,
          'content-type': 'application/json',
        },
      });
      expect(response.statusCode).toBe(400);
      // 笼统的「请求参数无效。」会让人去检查请求体字段；真实原因是多带了一个头。
      expect(JSON.stringify(response.json())).toContain('Content-Type');
    } finally {
      await app.close();
    }
  });
});

describe('已绑定账号的登录', () => {
  async function setupEnabledUser(app: FastifyInstance): Promise<string[]> {
    const token = await loginAndGetToken(app);
    const codes = await enableTotp(app, token);
    resetTotpWatermark();
    return codes;
  }

  it('本机登录同样要求动态码（规则 1 与来源无关）', async () => {
    const app = await buildApp();
    try {
      await setupEnabledUser(app);
      const response = await loginAs(app, LOCAL_IP);
      expect(response.statusCode).toBe(200);
      const body = response.json() as LoginResponse;
      expect(body.twoFactorRequired).toBe(true);
      expect(body.accessToken).toBeUndefined();
      expect(typeof body.challengeToken).toBe('string');
    } finally {
      await app.close();
    }
  });

  it('正确动态码换取令牌', async () => {
    const app = await buildApp();
    try {
      await setupEnabledUser(app);
      const first = await loginAs(app, LOCAL_IP);
      const challengeToken = (first.json() as LoginResponse).challengeToken ?? '';
      const verify = await app.inject({
        method: 'POST',
        url: '/auth/login/totp',
        payload: { challengeToken, code: currentCode() },
        remoteAddress: LOCAL_IP,
      });
      expect(verify.statusCode).toBe(200);
      expect((verify.json() as LoginResponse).accessToken).toBeTruthy();
    } finally {
      await app.close();
    }
  });

  it('错误动态码返回 401，且递减剩余尝试次数', async () => {
    const app = await buildApp();
    try {
      await setupEnabledUser(app);
      const first = await loginAs(app, '203.0.113.20');
      const challengeToken = (first.json() as LoginResponse).challengeToken ?? '';
      const verify = await app.inject({
        method: 'POST',
        url: '/auth/login/totp',
        payload: { challengeToken, code: '000000' },
        remoteAddress: '203.0.113.20',
      });
      expect(verify.statusCode).toBe(401);
      const body = verify.json() as { code: string; remainingAttempts: number };
      expect(body.code).toBe('invalid_code');
      expect(body.remainingAttempts).toBe(4);
    } finally {
      await app.close();
    }
  });

  it('同一时间步的码重复使用被判为重放', async () => {
    const app = await buildApp();
    try {
      await setupEnabledUser(app);
      const code = currentCode();
      const first = await loginAs(app, '203.0.113.21');
      const firstVerify = await app.inject({
        method: 'POST',
        url: '/auth/login/totp',
        payload: { challengeToken: (first.json() as LoginResponse).challengeToken, code },
        remoteAddress: '203.0.113.21',
      });
      expect(firstVerify.statusCode).toBe(200);

      const second = await loginAs(app, '203.0.113.21');
      const secondVerify = await app.inject({
        method: 'POST',
        url: '/auth/login/totp',
        payload: { challengeToken: (second.json() as LoginResponse).challengeToken, code },
        remoteAddress: '203.0.113.21',
      });
      expect(secondVerify.statusCode).toBe(401);
      expect((secondVerify.json() as { code: string }).code).toBe('replayed');
    } finally {
      await app.close();
    }
  });

  it('挑战令牌是一次性的：成功后再用同一令牌无效', async () => {
    const app = await buildApp();
    try {
      await setupEnabledUser(app);
      const first = await loginAs(app, '203.0.113.22');
      const challengeToken = (first.json() as LoginResponse).challengeToken ?? '';
      const ok = await app.inject({
        method: 'POST',
        url: '/auth/login/totp',
        payload: { challengeToken, code: currentCode() },
        remoteAddress: '203.0.113.22',
      });
      expect(ok.statusCode).toBe(200);

      resetTotpWatermark();
      const replay = await app.inject({
        method: 'POST',
        url: '/auth/login/totp',
        payload: { challengeToken, code: currentCode() },
        remoteAddress: '203.0.113.22',
      });
      expect(replay.statusCode).toBe(401);
      expect((replay.json() as { code: string }).code).toBe('login_challenge_invalid');
    } finally {
      await app.close();
    }
  });

  it('恢复码可登录，且每枚只能用一次', async () => {
    const app = await buildApp();
    try {
      const recoveryCodes = await setupEnabledUser(app);
      const code = recoveryCodes[0] ?? '';

      const first = await loginAs(app, '203.0.113.23');
      const ok = await app.inject({
        method: 'POST',
        url: '/auth/login/totp',
        payload: {
          challengeToken: (first.json() as LoginResponse).challengeToken,
          code,
          useRecoveryCode: true,
        },
        remoteAddress: '203.0.113.23',
      });
      expect(ok.statusCode).toBe(200);

      const second = await loginAs(app, '203.0.113.23');
      const reused = await app.inject({
        method: 'POST',
        url: '/auth/login/totp',
        payload: {
          challengeToken: (second.json() as LoginResponse).challengeToken,
          code,
          useRecoveryCode: true,
        },
        remoteAddress: '203.0.113.23',
      });
      expect(reused.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });

  it('连续失败耗尽挑战令牌后，即使码正确也不再用', async () => {
    const app = await buildApp();
    try {
      await setupEnabledUser(app);
      // 每次都用不同 IP 重新拿挑战令牌会重置单条令牌的 attempts，因此这里刻意
      // 复用同一条令牌把 5 次耗尽。
      const first = await loginAs(app, '203.0.113.24');
      const challengeToken = (first.json() as LoginResponse).challengeToken ?? '';
      for (let attempt = 0; attempt < 5; attempt += 1) {
        await app.inject({
          method: 'POST',
          url: '/auth/login/totp',
          payload: { challengeToken, code: '000000' },
          remoteAddress: '203.0.113.24',
        });
      }
      const exhausted = await app.inject({
        method: 'POST',
        url: '/auth/login/totp',
        payload: { challengeToken, code: currentCode() },
        remoteAddress: '203.0.113.24',
      });
      expect(exhausted.statusCode).toBe(401);
      expect((exhausted.json() as { code: string }).code).toBe('login_challenge_invalid');
    } finally {
      await app.close();
    }
  });
});

describe('远程强制绑定全流程', () => {
  it('setupToken 能完成绑定并直接登录，同时拿到恢复码', async () => {
    const app = await buildApp();
    try {
      const first = await loginAs(app, '203.0.113.30');
      const setupToken = (first.json() as LoginResponse).setupToken ?? '';
      expect(setupToken.length).toBeGreaterThan(0);

      const begin = await app.inject({
        method: 'POST',
        url: '/auth/login/totp-setup/begin',
        payload: { setupToken },
        remoteAddress: '203.0.113.30',
      });
      expect(begin.statusCode).toBe(200);
      expect((begin.json() as { qrDataUrl: string }).qrDataUrl).toContain('data:image/png');

      const confirm = await app.inject({
        method: 'POST',
        url: '/auth/login/totp-setup/confirm',
        payload: { setupToken, code: currentCode() },
        remoteAddress: '203.0.113.30',
      });
      expect(confirm.statusCode).toBe(200);
      const body = confirm.json() as LoginResponse;
      expect(body.accessToken).toBeTruthy();
      expect(body.recoveryCodes).toHaveLength(10);
    } finally {
      await app.close();
    }
  });

  it('setupToken 不能用于换取正式令牌的 /auth/login/totp（用途隔离）', async () => {
    const app = await buildApp();
    try {
      const first = await loginAs(app, '203.0.113.31');
      const setupToken = (first.json() as LoginResponse).setupToken ?? '';
      const misuse = await app.inject({
        method: 'POST',
        url: '/auth/login/totp',
        payload: { challengeToken: setupToken, code: '123456' },
        remoteAddress: '203.0.113.31',
      });
      expect(misuse.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });
});

describe('关闭两步验证', () => {
  it('本机只需密码', async () => {
    const app = await buildApp();
    try {
      const token = await loginAndGetToken(app);
      await enableTotp(app, token);
      const disable = await app.inject({
        method: 'POST',
        url: '/auth/2fa/disable',
        headers: { authorization: `Bearer ${token}` },
        payload: { password: PASSWORD },
        remoteAddress: LOCAL_IP,
      });
      expect(disable.statusCode).toBe(200);
      const row = dbModule.sqliteGet<{ totp_enabled: number; totp_secret: string | null }>(
        'SELECT totp_enabled, totp_secret FROM users WHERE id = ?',
        [TEST_USER_ID],
      );
      expect(row?.totp_enabled).toBe(0);
      expect(row?.totp_secret).toBeNull();
    } finally {
      await app.close();
    }
  });

  it('非本机访问必须再给一个第二因子', async () => {
    const app = await buildApp();
    try {
      const token = await loginAndGetToken(app);
      await enableTotp(app, token);
      resetTotpWatermark();

      const withoutCode = await app.inject({
        method: 'POST',
        url: '/auth/2fa/disable',
        headers: { authorization: `Bearer ${token}` },
        payload: { password: PASSWORD },
        remoteAddress: '203.0.113.40',
      });
      expect(withoutCode.statusCode).toBe(400);
      expect((withoutCode.json() as { code: string }).code).toBe('second_factor_required');

      const withCode = await app.inject({
        method: 'POST',
        url: '/auth/2fa/disable',
        headers: { authorization: `Bearer ${token}` },
        payload: { password: PASSWORD, code: currentCode() },
        remoteAddress: '203.0.113.40',
      });
      expect(withCode.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('密码错误时不关闭', async () => {
    const app = await buildApp();
    try {
      const token = await loginAndGetToken(app);
      await enableTotp(app, token);
      const disable = await app.inject({
        method: 'POST',
        url: '/auth/2fa/disable',
        headers: { authorization: `Bearer ${token}` },
        payload: { password: 'wrong-password-1' },
        remoteAddress: LOCAL_IP,
      });
      expect(disable.statusCode).toBe(400);
      const row = dbModule.sqliteGet<{ totp_enabled: number }>(
        'SELECT totp_enabled FROM users WHERE id = ?',
        [TEST_USER_ID],
      );
      expect(row?.totp_enabled).toBe(1);
    } finally {
      await app.close();
    }
  });
});

describe('重新生成恢复码', () => {
  it('需要密码；成功后旧码全部作废', async () => {
    const app = await buildApp();
    try {
      const token = await loginAndGetToken(app);
      const oldCodes = await enableTotp(app, token);

      const wrong = await app.inject({
        method: 'POST',
        url: '/auth/2fa/recovery-codes',
        headers: { authorization: `Bearer ${token}` },
        payload: { password: 'wrong-password-1' },
      });
      expect(wrong.statusCode).toBe(400);

      const ok = await app.inject({
        method: 'POST',
        url: '/auth/2fa/recovery-codes',
        headers: { authorization: `Bearer ${token}` },
        payload: { password: PASSWORD },
      });
      expect(ok.statusCode).toBe(200);
      const fresh = (ok.json() as { recoveryCodes: string[] }).recoveryCodes;
      expect(fresh).toHaveLength(10);
      expect(fresh.some((code) => oldCodes.includes(code))).toBe(false);
    } finally {
      await app.close();
    }
  });

  it('未启用时返回 409', async () => {
    const app = await buildApp();
    try {
      const token = await loginAndGetToken(app);
      const response = await app.inject({
        method: 'POST',
        url: '/auth/2fa/recovery-codes',
        headers: { authorization: `Bearer ${token}` },
        payload: { password: PASSWORD },
      });
      expect(response.statusCode).toBe(409);
    } finally {
      await app.close();
    }
  });
});

/**
 * 关闭两步验证必须**连带**关闭「远程访问强制绑定」。
 *
 * 两个开关是两条独立策略：`totp_enabled` 决定「登录要不要动态码」，
 * `require_totp_for_remote` 决定「未绑定 + 远程访问要不要先绑定」。只关前者会留下
 * 一个自相矛盾的状态：用户刚关掉验证器，下一条远程登录立刻被判成 `enforce-setup`、
 * 被要求重新绑定——而远程设备上他再也拿不到动态码，等于把自己锁在门外（现场就是
 * 「不管我是否设置了都提示两步验证」）。这组用例锁住「关闭即连带」这条语义。
 */
describe('关闭两步验证的连带效果', () => {
  it('本机关闭（只需密码）会把远程强制绑定一并置 0，之后远程登录直接放行', async () => {
    const app = await buildApp();
    try {
      const token = await loginAndGetToken(app);
      await enableTotp(app, token);

      const disable = await app.inject({
        method: 'POST',
        url: '/auth/2fa/disable',
        headers: { authorization: `Bearer ${token}` },
        payload: { password: PASSWORD },
        remoteAddress: LOCAL_IP,
      });
      expect(disable.statusCode).toBe(200);
      expect((disable.json() as { requireForRemote?: boolean }).requireForRemote).toBe(false);

      const row = dbModule.sqliteGet<{ require_totp_for_remote: number }>(
        'SELECT require_totp_for_remote FROM users WHERE id = ?',
        [TEST_USER_ID],
      );
      expect(row?.require_totp_for_remote).toBe(0);

      // 关键：远程登录不能再落到 enforce-setup，否则「关闭」等于没关。
      const after = await loginAs(app, '203.0.113.30');
      expect(after.statusCode).toBe(200);
      const body = after.json() as LoginResponse;
      expect(body.twoFactorSetupRequired).toBeUndefined();
      expect(body.accessToken).toBeTruthy();
    } finally {
      await app.close();
    }
  });

  it('远程关闭（密码 + 第二因子）同样连带关闭，且不再要求重新绑定', async () => {
    const app = await buildApp();
    try {
      const token = await loginAndGetToken(app);
      await enableTotp(app, token);
      resetTotpWatermark();

      // 已启用后远程登录必须验码。
      const remoteLogin = await loginAs(app, '203.0.113.40');
      const remoteBody = remoteLogin.json() as LoginResponse;
      expect(remoteBody.twoFactorRequired).toBe(true);
      const verify = await app.inject({
        method: 'POST',
        url: '/auth/login/totp',
        payload: { challengeToken: remoteBody.challengeToken ?? '', code: currentCode() },
      });
      expect(verify.statusCode).toBe(200);
      const remoteToken = (verify.json() as LoginResponse).accessToken ?? '';
      expect(remoteToken.length).toBeGreaterThan(0);

      // 同一时间步的码已被上一步用掉，关闭前重置水位才能再次使用。
      resetTotpWatermark();
      const disable = await app.inject({
        method: 'POST',
        url: '/auth/2fa/disable',
        headers: { authorization: `Bearer ${remoteToken}` },
        payload: { password: PASSWORD, code: currentCode() },
        remoteAddress: '203.0.113.40',
      });
      expect(disable.statusCode).toBe(200);
      expect((disable.json() as { requireForRemote?: boolean }).requireForRemote).toBe(false);

      const after = await loginAs(app, '203.0.113.41');
      expect(after.statusCode).toBe(200);
      const afterBody = after.json() as LoginResponse;
      expect(afterBody.twoFactorSetupRequired).toBeUndefined();
      expect(afterBody.accessToken).toBeTruthy();
    } finally {
      await app.close();
    }
  });
});
