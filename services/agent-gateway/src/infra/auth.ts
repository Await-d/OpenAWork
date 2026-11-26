import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import jwtPlugin from '@fastify/jwt';
import fp from 'fastify-plugin';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'crypto';
import { z } from 'zod';
import { redis, sqliteGet, sqliteRun } from './db.js';
import { ensureDefaultInstalledSkills } from '../skill/default-skills.js';
import { ensureDefaultWorkflowTemplates } from '../runtime/default-workflow-templates.js';
import { syncSystemSkillsForUser } from '../skill/system-skills.js';
import { startRequestWorkflow } from '../runtime/request-workflow.js';
import { LoginRateLimiter, buildLoginRateLimitKey } from './login-rate-limiter.js';
import { hashPassword, verifyPassword } from './password-hash.js';
import { setRequestUserId } from './request-diagnostics.js';

const JWT_SECRET = globalThis.process?.env['JWT_SECRET'] ?? 'change-me-in-production-min-32-chars';
const JWT_EXPIRES_IN = globalThis.process?.env['JWT_EXPIRES_IN'] ?? '15m';
const REFRESH_EXPIRES_DAYS = 7;
const ADMIN_EMAIL = globalThis.process?.env['ADMIN_EMAIL'] ?? 'admin@openAwork.local';
// 与 index.ts 的 seedDefaultAdmin 必须保持一致：env 优先，否则用 'admin123456'。
// 用来判定 admin 是否还在用「写死的弱默认密码」——一旦用户启用 LAN Web 访问，
// 这条密码会变成局域网攻击面。前端会在 toggle on 之前强制改密。
const DEFAULT_ADMIN_PASSWORD = globalThis.process?.env['ADMIN_PASSWORD'] ?? 'admin123456';
const DESKTOP_AUTH_HEADER = 'x-openawork-desktop-auth';

// Brute-force throttle for credential login. Shared module instance so the
// counter survives across requests within the process. See login-rate-limiter.ts.
const loginRateLimiter = new LoginRateLimiter();

/**
 * 登录账号（`users.email` 是历史列名，现在同时接受邮箱与用户名）。
 *
 * 为什么放宽：单用户部署的初始账号是种子写死的 `admin@openAwork.local`，用户需要
 * 能把它改成一个自己记得住的标识；强制邮箱格式等于逼用户去编一个不存在的邮箱。
 * 含 `@` 时仍要求是完整邮箱，避免 `a@b` 这类半成品混进账号列。
 *
 * 统一 `trim + lowercase`：`users.email` 带 UNIQUE 约束，不规范化时 `Admin` 与
 * `admin` 会被当成两个账号，登录也会因大小写对不上而查不到。
 */
const ACCOUNT_MIN_LENGTH = 3;
const ACCOUNT_MAX_LENGTH = 128;
const ACCOUNT_NAME_PATTERN = /^[a-z0-9][a-z0-9._+-]*$/i;
const ACCOUNT_EMAIL_PATTERN = /^[a-z0-9][a-z0-9._+-]*@[a-z0-9-]+(\.[a-z0-9-]+)+$/i;

export function normalizeAccount(value: string): string {
  return value.trim().toLowerCase();
}

function isValidAccount(value: string): boolean {
  return ACCOUNT_NAME_PATTERN.test(value) || ACCOUNT_EMAIL_PATTERN.test(value);
}

const accountSchema = z
  .string()
  .trim()
  .min(ACCOUNT_MIN_LENGTH, { message: `账号至少 ${ACCOUNT_MIN_LENGTH} 位。` })
  .max(ACCOUNT_MAX_LENGTH, { message: `账号不能超过 ${ACCOUNT_MAX_LENGTH} 位。` })
  .refine(isValidAccount, {
    message: '账号只能包含字母、数字与 . _ - +；含 @ 时必须是完整邮箱。',
  })
  .transform(normalizeAccount);

const loginSchema = z.object({
  email: accountSchema,
  password: z.string().min(8),
});

// 自助改密的长度约束与桌面端 `/auth/admin-set-password` 逐字一致，避免两个入口
// 对「什么密码算合法」给出不同答案。
const changePasswordSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: z.string().min(8).max(128),
});

const changeAccountSchema = z.object({
  currentPassword: z.string().min(1),
  newAccount: accountSchema,
});

/**
 * 桌面端管理账号解析：优先命中 `ADMIN_EMAIL`，否则回落到最早创建的用户。
 *
 * 登录账号可被用户自助修改（`/auth/change-account`）。若仍硬绑 `ADMIN_EMAIL`，
 * 改完账号后桌面端的「Web 端访问」会报「管理员账号不存在」；而种子逻辑若按
 * `ADMIN_EMAIL` 判定「不存在就补一个」，重启还会凭空复活一个默认弱口令账号。
 * 种子账号是 users 表的第一行，因此回落口径与种子语义一致。
 */
export function resolvePrimaryAdminUser(): {
  id: string;
  email: string;
  password_hash: string;
} | null {
  return (
    sqliteGet<{ id: string; email: string; password_hash: string }>(
      'SELECT id, email, password_hash FROM users WHERE lower(email) = ? LIMIT 1',
      [normalizeAccount(ADMIN_EMAIL)],
    ) ??
    sqliteGet<{ id: string; email: string; password_hash: string }>(
      'SELECT id, email, password_hash FROM users ORDER BY created_at ASC, rowid ASC LIMIT 1',
    ) ??
    null
  );
}

/** 主管理账号的 user id；空库返回 `null`。 */
export function resolvePrimaryAdminUserId(): string | null {
  return resolvePrimaryAdminUser()?.id ?? null;
}

/**
 * 判断给定用户是否「主管理账号」。
 *
 * 不能再用 `email === ADMIN_EMAIL` 判定：登录账号可被自助修改
 * （`/auth/change-account`），改完账号后这类判定会全部失效——配对二维码返回 403、
 * 消息上限修改被拒、SSH 主机凭据被当成普通用户拒绝。`ADMIN_EMAIL` 只是「首次播种
 * 用的账号」这一层的首选匹配，真实身份必须按 user id 比较。
 *
 * 单用户/单管理员是本仓当前的前提（`users` 表没有角色列）：`ADMIN_EMAIL` 那一行
 * 不存在时回落「最早创建的用户」，也就是种子账号本身。
 */
export function isPrimaryAdminUser(userId: string | null | undefined): boolean {
  if (!userId) return false;
  const primaryUserId = resolvePrimaryAdminUserId();
  return primaryUserId !== null && primaryUserId === userId;
}

const desktopDefaultLoginSchema = z.object({
  deviceName: z.string().min(1).max(80).optional(),
  platform: z.enum(['desktop']).optional(),
});

export interface JwtPayload {
  sub: string;
  email: string;
}

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
  expiresIn: string;
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function generateRefreshToken(): string {
  return randomBytes(48).toString('base64url');
}

function readHeaderValue(request: FastifyRequest, name: string): string | null {
  const value = request.headers[name];
  if (Array.isArray(value)) {
    return value[0] ?? null;
  }

  return typeof value === 'string' ? value : null;
}

export function hasValidDesktopAuthToken(request: FastifyRequest): boolean {
  const expected = globalThis.process?.env['OPENAWORK_DESKTOP_AUTH_TOKEN'];
  if (!expected || expected.length < 32) {
    return false;
  }

  const provided = readHeaderValue(request, DESKTOP_AUTH_HEADER);
  if (!provided || provided.length !== expected.length) {
    return false;
  }

  const providedBuffer = Buffer.from(provided);
  const expectedBuffer = Buffer.from(expected);
  if (providedBuffer.length !== expectedBuffer.length) {
    return false;
  }

  return timingSafeEqual(providedBuffer, expectedBuffer);
}

/**
 * Delete every already-expired `refresh_tokens` row. Rows are only otherwise
 * removed on rotation / logout / password-change, and the refresh lookup
 * filters expired rows with `expires_at > datetime('now')` WITHOUT deleting
 * them — so a user who closes the browser without logging out leaves a dead
 * row that lingers for the table's lifetime (one per such session, growing
 * unbounded). Token issuance is low-frequency, so we prune opportunistically
 * on each issue/rotate. Best-effort: a prune failure must never block login.
 */
export function pruneExpiredRefreshTokens(): void {
  try {
    sqliteRun("DELETE FROM refresh_tokens WHERE expires_at <= datetime('now')");
  } catch {
    // Best-effort cleanup — never break token issuance on a prune failure.
  }
}

export function issueTokenPair(
  app: FastifyInstance,
  user: { id: string; email: string },
): TokenPair {
  const payload: JwtPayload = { sub: user.id, email: user.email };
  const accessToken = app.jwt.sign(payload);

  const refreshToken = generateRefreshToken();
  const tokenHash = hashToken(refreshToken);
  const expiresAt = new Date(Date.now() + REFRESH_EXPIRES_DAYS * 86400 * 1000).toISOString();

  sqliteRun(
    'INSERT INTO refresh_tokens (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)',
    [randomUUID(), user.id, tokenHash, expiresAt],
  );

  // Opportunistic cleanup of expired rows on this low-frequency write path.
  pruneExpiredRefreshTokens();

  redis.setex(`session:${user.id}:active`, 900, '1');
  return { accessToken, refreshToken, expiresIn: JWT_EXPIRES_IN };
}

async function authPlugin(app: FastifyInstance): Promise<void> {
  await app.register(jwtPlugin, {
    secret: JWT_SECRET,
    sign: { expiresIn: JWT_EXPIRES_IN },
  });

  app.post('/auth/login', async (request: FastifyRequest, reply: FastifyReply) => {
    const { step, child } = startRequestWorkflow(request, 'auth.login');
    const body = loginSchema.safeParse(request.body);
    if (!body.success) {
      step.fail('invalid input');
      return reply.status(400).send({ error: '请求参数无效。', issues: body.error.issues });
    }

    const { email, password } = body.data;

    // Brute-force throttle: reject early once a key (email+ip) has accumulated
    // too many recent failures, so an attacker can't hammer credentials.
    const rateLimitKey = buildLoginRateLimitKey(email, request.ip);
    const limit = loginRateLimiter.check(rateLimitKey);
    if (!limit.allowed) {
      step.fail('rate limited');
      return reply.status(429).header('retry-after', String(limit.retryAfterSeconds)).send({
        error: '登录尝试过于频繁，请稍后再试。',
        retryAfterSeconds: limit.retryAfterSeconds,
      });
    }

    const lookupStep = child('lookup-user');
    const user = sqliteGet<{ id: string; email: string; password_hash: string }>(
      'SELECT id, email, password_hash FROM users WHERE lower(email) = ? LIMIT 1',
      [email],
    );

    if (!user) {
      loginRateLimiter.recordFailure(rateLimitKey);
      lookupStep.fail('invalid credentials');
      step.fail('invalid credentials');
      return reply.status(401).send({ error: '账号或密码错误。' });
    }
    lookupStep.succeed(undefined, { userId: user.id });

    const verification = verifyPassword(password, user.password_hash);
    if (!verification.valid) {
      loginRateLimiter.recordFailure(rateLimitKey);
      step.fail('invalid credentials');
      return reply.status(401).send({ error: '账号或密码错误。' });
    }

    // Transparent upgrade: a legacy unsalted-SHA256 hash that just verified is
    // re-hashed with the current scheme on this successful login, so stored
    // credentials migrate to scrypt without forcing a reset.
    if (verification.needsUpgrade) {
      try {
        sqliteRun('UPDATE users SET password_hash = ? WHERE id = ?', [
          hashPassword(password),
          user.id,
        ]);
      } catch {
        // Best-effort migration: never block a valid login on the re-hash write.
      }
    }

    // Successful login clears the failure counter for this key.
    loginRateLimiter.recordSuccess(rateLimitKey);

    const issueTokenStep = child('issue-tokens', undefined, { userId: user.id });
    const tokenPair = issueTokenPair(app, user);
    issueTokenStep.succeed();
    step.succeed(undefined, { userId: user.id });

    return reply.send(tokenPair);
  });

  app.post('/auth/desktop-default', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!hasValidDesktopAuthToken(request)) {
      return reply.status(403).send({ error: '当前未启用桌面默认登录。' });
    }

    const body = desktopDefaultLoginSchema.safeParse(request.body ?? {});
    if (!body.success) {
      return reply.status(400).send({ error: '请求参数无效。', issues: body.error.issues });
    }

    const user = resolvePrimaryAdminUser();
    if (!user) {
      return reply.status(404).send({ error: '默认管理员账号不存在。' });
    }

    return reply.send(issueTokenPair(app, user));
  });

  /**
   * 桌面端用：检测 admin 账号当前的密码是否仍为种子默认值。返回 isDefault=true 时，
   * 桌面端 UI 应强制弹出改密表单，并禁止开启 LAN Web 访问；否则视作用户已自定义。
   * 用 X-OpenAWork-Desktop-Auth header 鉴权（仅桌面 sidecar 父进程能签发），
   * LAN 上的攻击者无法读到这个状态。
   */
  app.get('/auth/admin-password-status', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!hasValidDesktopAuthToken(request)) {
      return reply.status(403).send({ error: '需要桌面端鉴权。' });
    }
    const user = resolvePrimaryAdminUser();
    if (!user) {
      return reply.send({ exists: false, isDefault: false, email: ADMIN_EMAIL });
    }
    return reply.send({
      exists: true,
      isDefault: verifyPassword(DEFAULT_ADMIN_PASSWORD, user.password_hash).valid,
      email: user.email,
    });
  });

  /**
   * 桌面端用：覆盖 admin 账号密码。同样要求 X-OpenAWork-Desktop-Auth header；
   * 改完顺手把所有 refresh_tokens 失效掉，避免历史会话继续用旧凭据。
   */
  app.post('/auth/admin-set-password', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!hasValidDesktopAuthToken(request)) {
      return reply.status(403).send({ error: '需要桌面端鉴权。' });
    }
    const body = z.object({ newPassword: z.string().min(8).max(128) }).safeParse(request.body);
    if (!body.success) {
      return reply.status(400).send({ error: '请求参数无效。', issues: body.error.issues });
    }
    const user = resolvePrimaryAdminUser();
    if (!user) {
      return reply.status(404).send({ error: '管理员账号不存在。' });
    }
    const newHash = hashPassword(body.data.newPassword);
    sqliteRun('UPDATE users SET password_hash = ? WHERE id = ?', [newHash, user.id]);
    sqliteRun('DELETE FROM refresh_tokens WHERE user_id = ?', [user.id]);
    redis.del(`session:${user.id}:active`);
    return reply.send({ ok: true });
  });

  /**
   * 桌面端专用：请求 sidecar 优雅退出。用途——
   * 1. 用户在「桌面端 → Web 端访问」section 点「关闭」时，即使 Tauri 进程并未持有
   *    该 sidecar 的 CommandChild 句柄（例如上次桌面崩溃残留的孤儿进程被新桌面
   *    adopt 了），仍然能通过本接口把它杀掉；
   * 2. 新桌面启动发现端口被占用时，先请占用方退出再 spawn 自己，保证 CommandChild
   *    句柄总是对应当前真实运行的 sidecar。
   *
   * 同样用 X-OpenAWork-Desktop-Auth header 鉴权（仅桌面 sidecar 父进程签发），
   * LAN 上的攻击者拿不到 token，也就无法把用户的 sidecar 停掉。
   */
  app.post('/__internal/shutdown', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!hasValidDesktopAuthToken(request)) {
      return reply.status(403).send({ error: '需要桌面端鉴权。' });
    }
    void reply.code(202).send({ status: 'shutting_down' });
    // 给 reply 一点时间 flush；再把 Fastify 主动关了以便 linger 中的 socket 能收到 FIN。
    setTimeout(() => {
      const proc = globalThis.process;
      if (proc) {
        proc.exit(0);
      }
    }, 100);
  });

  app.post('/auth/refresh', async (request: FastifyRequest, reply: FastifyReply) => {
    const { step, child } = startRequestWorkflow(request, 'auth.refresh');
    const body = z.object({ refreshToken: z.string() }).safeParse(request.body);
    if (!body.success) {
      step.fail('refresh token missing');
      return reply.status(400).send({ error: 'refreshToken required' });
    }

    const tokenHash = hashToken(body.data.refreshToken);

    const tokenLookupStep = child('lookup-token');
    const token = sqliteGet<{ user_id: string; expires_at: string }>(
      "SELECT user_id, expires_at FROM refresh_tokens WHERE token_hash = ? AND expires_at > datetime('now') LIMIT 1",
      [tokenHash],
    );

    if (!token) {
      tokenLookupStep.fail('invalid or expired token');
      step.fail('invalid or expired token');
      return reply.status(401).send({ error: 'Invalid or expired refresh token' });
    }
    tokenLookupStep.succeed(undefined, { userId: token.user_id });

    const userLookupStep = child('lookup-user', undefined, { userId: token.user_id });
    const user = sqliteGet<{ id: string; email: string }>(
      'SELECT id, email FROM users WHERE id = ? LIMIT 1',
      [token.user_id],
    );

    if (!user) {
      userLookupStep.fail('user not found');
      step.fail('user not found');
      return reply.status(401).send({ error: 'User not found' });
    }
    userLookupStep.succeed(undefined, { userId: user.id });

    const rotateTokenStep = child('rotate-token', undefined, { userId: user.id });
    sqliteRun('DELETE FROM refresh_tokens WHERE token_hash = ?', [tokenHash]);

    const payload: JwtPayload = { sub: user.id, email: user.email };
    const accessToken = app.jwt.sign(payload);
    const newRefreshToken = generateRefreshToken();
    const newHash = hashToken(newRefreshToken);
    const expiresAt = new Date(Date.now() + REFRESH_EXPIRES_DAYS * 86400 * 1000).toISOString();

    sqliteRun(
      'INSERT INTO refresh_tokens (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)',
      [randomUUID(), user.id, newHash, expiresAt],
    );

    // Opportunistic cleanup of expired rows on this low-frequency write path.
    pruneExpiredRefreshTokens();

    rotateTokenStep.succeed();
    step.succeed(undefined, { userId: user.id });

    return reply.send({ accessToken, refreshToken: newRefreshToken, expiresIn: JWT_EXPIRES_IN });
  });

  app.post(
    '/auth/logout',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step } = startRequestWorkflow(request, 'auth.logout');
      const payload = request.user as JwtPayload;
      sqliteRun('DELETE FROM refresh_tokens WHERE user_id = ?', [payload.sub]);
      redis.del(`session:${payload.sub}:active`);
      step.succeed(undefined, { userId: payload.sub });
      return reply.send({ ok: true });
    },
  );

  /**
   * 已登录用户自助改密（Web / 桌面端通用）。
   *
   * 与桌面端 `/auth/admin-set-password` 写的是 users 表的同一行 —— 因此「Web 端改的
   * 密码」与「桌面端改的密码」天然是同一份凭据，这也是本接口存在的理由：Docker 部署
   * 的网关托管着前端，但拿不到桌面端的 `X-OpenAWork-Desktop-Auth` 令牌，那条改密链路
   * 在浏览器里恒 403，必须有一条只依赖普通登录态（JWT）的路径。
   *
   * 需要旧密码：本接口仅凭 access token 就可能被别人冒用（共享设备 / 令牌泄漏），
   * 而改密是能永久接管账号的操作，故不采用桌面端那条「本地已自动认证」的免密语义。
   *
   * 失败计入与登录同一个 (email+ip) 限流桶：猜「当前密码」与猜登录密码是同一威胁
   * 模型，共享计数器可避免攻击者挑一个计数更松的入口绕过锁定。
   *
   * 成功后作废该用户全部 refresh_tokens（其它端立即失效），并为当前端补发一对新
   * 令牌 —— 否则改密者自己会在 access token 过期后无法刷新，等同被登出。
   */
  app.post(
    '/auth/change-password',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step } = startRequestWorkflow(request, 'auth.change-password');
      const payload = request.user as JwtPayload;

      const body = changePasswordSchema.safeParse(request.body);
      if (!body.success) {
        step.fail('invalid input');
        return reply.status(400).send({ error: '请求参数无效。', issues: body.error.issues });
      }

      const rateLimitKey = buildLoginRateLimitKey(payload.email, request.ip);
      const limit = loginRateLimiter.check(rateLimitKey);
      if (!limit.allowed) {
        step.fail('rate limited');
        return reply
          .status(429)
          .header('retry-after', String(limit.retryAfterSeconds))
          .send({
            error: `尝试过于频繁，请在 ${limit.retryAfterSeconds} 秒后重试。`,
            retryAfterSeconds: limit.retryAfterSeconds,
          });
      }

      const user = sqliteGet<{ id: string; email: string; password_hash: string }>(
        'SELECT id, email, password_hash FROM users WHERE id = ? LIMIT 1',
        [payload.sub],
      );
      if (!user) {
        step.fail('user not found');
        return reply.status(404).send({ error: '账号不存在。' });
      }

      if (!verifyPassword(body.data.currentPassword, user.password_hash).valid) {
        loginRateLimiter.recordFailure(rateLimitKey);
        step.fail('current password mismatch');
        return reply.status(400).send({ error: '当前密码不正确。' });
      }

      sqliteRun('UPDATE users SET password_hash = ? WHERE id = ?', [
        hashPassword(body.data.newPassword),
        user.id,
      ]);
      sqliteRun('DELETE FROM refresh_tokens WHERE user_id = ?', [user.id]);
      redis.del(`session:${user.id}:active`);
      loginRateLimiter.recordSuccess(rateLimitKey);

      // 账号可能已被 `/auth/change-account` 改过，签发必须以 DB 里的当前值为准，
      // 而不是 access token 里那份可能过时的 `payload.email`。
      const tokenPair = issueTokenPair(app, { id: user.id, email: user.email });
      step.succeed(undefined, { userId: user.id });
      return reply.send(tokenPair);
    },
  );

  /**
   * 已登录用户自助修改登录账号（`users.email` 列，现在接受邮箱或用户名）。
   *
   * 与改密同一威胁模型：账号是登录入口，改掉它等于改变登录方式，因此同样要求当前
   * 密码、共用一个 (账号+ip) 限流桶，成功后作废全部 refresh token 并给当前端补发
   * 新令牌对 —— 旧令牌里的 `email` 声明已经过时，继续放行会让限流键、桌面端 admin
   * 判定与真实账号三者不一致。
   */
  app.post(
    '/auth/change-account',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step } = startRequestWorkflow(request, 'auth.change-account');
      const payload = request.user as JwtPayload;

      const body = changeAccountSchema.safeParse(request.body);
      if (!body.success) {
        step.fail('invalid input');
        return reply.status(400).send({ error: '请求参数无效。', issues: body.error.issues });
      }

      const rateLimitKey = buildLoginRateLimitKey(payload.email, request.ip);
      const limit = loginRateLimiter.check(rateLimitKey);
      if (!limit.allowed) {
        step.fail('rate limited');
        return reply
          .status(429)
          .header('retry-after', String(limit.retryAfterSeconds))
          .send({
            error: `尝试过于频繁，请在 ${limit.retryAfterSeconds} 秒后重试。`,
            retryAfterSeconds: limit.retryAfterSeconds,
          });
      }

      const user = sqliteGet<{ id: string; email: string; password_hash: string }>(
        'SELECT id, email, password_hash FROM users WHERE id = ? LIMIT 1',
        [payload.sub],
      );
      if (!user) {
        step.fail('user not found');
        return reply.status(404).send({ error: '账号不存在。' });
      }

      if (!verifyPassword(body.data.currentPassword, user.password_hash).valid) {
        loginRateLimiter.recordFailure(rateLimitKey);
        step.fail('current password mismatch');
        return reply.status(400).send({ error: '当前密码不正确。' });
      }

      const newAccount = body.data.newAccount;
      if (newAccount === normalizeAccount(user.email)) {
        step.fail('account unchanged');
        return reply.status(400).send({ error: '新账号与当前账号相同。' });
      }

      const taken = sqliteGet<{ id: string }>(
        'SELECT id FROM users WHERE lower(email) = ? AND id <> ? LIMIT 1',
        [newAccount, user.id],
      );
      if (taken) {
        loginRateLimiter.recordSuccess(rateLimitKey);
        step.fail('account taken');
        return reply.status(409).send({ error: '该账号已被占用。' });
      }

      try {
        sqliteRun('UPDATE users SET email = ? WHERE id = ?', [newAccount, user.id]);
      } catch {
        // UNIQUE 约束兜底：两个端并发改到同一个账号时，应用层预检会双双通过。
        loginRateLimiter.recordSuccess(rateLimitKey);
        step.fail('account update conflict');
        return reply.status(409).send({ error: '该账号已被占用。' });
      }

      sqliteRun('DELETE FROM refresh_tokens WHERE user_id = ?', [user.id]);
      redis.del(`session:${user.id}:active`);
      loginRateLimiter.recordSuccess(rateLimitKey);

      const tokenPair = issueTokenPair(app, { id: user.id, email: newAccount });
      step.succeed(undefined, { userId: user.id });
      return reply.send({ ...tokenPair, email: newAccount });
    },
  );

  app.post('/auth/register', async (request: FastifyRequest, reply: FastifyReply) => {
    const { step, child } = startRequestWorkflow(request, 'auth.register');
    const body = loginSchema.safeParse(request.body);
    if (!body.success) {
      step.fail('invalid input');
      return reply.status(400).send({ error: '请求参数无效。', issues: body.error.issues });
    }

    const { email, password } = body.data;
    const existingUserStep = child('check-existing');
    const existing = sqliteGet('SELECT id FROM users WHERE lower(email) = ? LIMIT 1', [email]);
    if (existing) {
      existingUserStep.fail('account already registered');
      step.fail('account already registered');
      return reply.status(409).send({ error: '该账号已被占用。' });
    }
    existingUserStep.succeed();

    const id = randomUUID();
    const passwordHash = hashPassword(password);
    const createUserStep = child('insert-user', undefined, { userId: id });
    sqliteRun('INSERT INTO users (id, email, password_hash) VALUES (?, ?, ?)', [
      id,
      email,
      passwordHash,
    ]);
    ensureDefaultInstalledSkills(id);
    ensureDefaultWorkflowTemplates(id);
    await syncSystemSkillsForUser(id).catch(() => {
      // System skills are best-effort: a missing or unreadable
      // ~/.claude/skills must not break user signup.
    });
    createUserStep.succeed();
    step.succeed(undefined, { userId: id });

    return reply.status(201).send({ ok: true });
  });
}

export async function requireAuth(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const { step } = startRequestWorkflow(request, 'auth.verify');
  try {
    await request.jwtVerify();
  } catch (error) {
    const message = error instanceof Error ? error.message : '未授权或登录已失效。';
    step.fail(message);
    reply.status(401).send({ error: '未授权或登录已失效。' });
    return;
  }

  // 令牌签名有效，但其 sub 可能已不存在于 users 表（DB 重置 / 用户被删 /
  // admin 重新播种生成了新 UUID 后旧令牌仍在用）。此时若放行，后续任何带
  // `user_id REFERENCES users(id)` 外键的写入（team_workspaces / sessions /
  // tasks …）都会以不透明的 `FOREIGN KEY constraint failed` 500 收场。
  // 在认证层提前拦截：孤儿令牌直接返回 401，提示前端重新登录。
  const payload = request.user as JwtPayload | undefined;
  const userId = payload?.sub;
  if (!userId) {
    step.fail('token missing subject');
    reply.status(401).send({ error: '未授权或登录已失效。' });
    return;
  }
  try {
    const userRow = sqliteGet<{ id: string }>('SELECT id FROM users WHERE id = ? LIMIT 1', [
      userId,
    ]);
    if (!userRow) {
      step.fail('user no longer exists');
      reply.status(401).send({
        error: '登录账号已失效，请重新登录。',
        code: 'auth_user_not_found',
      });
      return;
    }
  } catch (error) {
    // DB 查询本身失败（极少见）——不要把它误判成「用户不存在」而锁死所有请求，
    // 放行让下游按既有逻辑处理，避免一次 DB 抖动导致全站 401。
    step.fail(error instanceof Error ? error.message : 'user lookup failed');
    return;
  }

  // 鉴权通过：把 userId 写入请求诊断上下文，使后续任何错误日志都能按用户聚合，
  // 而不必再从 request.user 上重复解析（解析失败时错误日志就退化成无用户信息）。
  setRequestUserId(request, userId);

  step.succeed(undefined, { userId });
}

export default fp(authPlugin, { name: 'auth' });
