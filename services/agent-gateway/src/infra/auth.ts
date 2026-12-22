import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import jwtPlugin from '@fastify/jwt';
import fp from 'fastify-plugin';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'crypto';
import { Readable } from 'node:stream';
import { z } from 'zod';
import { redis, sqliteGet, sqliteRun } from './db.js';
import { ensureDefaultInstalledSkills } from '../skill/default-skills.js';
import { ensureDefaultWorkflowTemplates } from '../runtime/default-workflow-templates.js';
import { syncSystemSkillsForUser } from '../skill/system-skills.js';
import { startRequestWorkflow } from '../runtime/request-workflow.js';
import { LoginRateLimiter, buildLoginRateLimitKey } from './login-rate-limiter.js';
import { hashPassword, verifyPassword } from './password-hash.js';
import { setRequestUserId } from './request-diagnostics.js';
import { isLocalRequest } from './request-origin.js';
import {
  TRUSTED_SOURCES_MAX_ENTRIES,
  getTrustedSourceConfig,
  isTrustedSource,
  replaceTrustedSources,
} from './trusted-sources.js';
import {
  consumeLoginChallenge,
  findLoginChallenge,
  issueLoginChallenge,
  recordLoginChallengeFailure,
  revokeLoginChallengesForUser,
} from './login-challenge.js';
import {
  beginTotpSetup,
  confirmTotpSetup,
  consumeRecoveryCode,
  disableTotp,
  getTwoFactorState,
  regenerateRecoveryCodes,
  resolveTwoFactorPolicy,
  setRemoteRequirement,
  verifyTotpForLogin,
} from './two-factor.js';
import type { LoginChallengeFailure } from './login-challenge.js';
import type { VerifyTotpFailure } from './two-factor.js';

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

/**
 * 刷新令牌轮换的幂等宽限期。
 *
 * `/auth/refresh` 是「查行 → 删行 → 插新行」的单次轮换，而同一个浏览器的多个窗口
 * 各持一份内存登录态、各有一个到期巡检定时器（持久化下来的过期时间相同，因此几乎
 * 同时触发刷新）。后到的那个窗口必然查不到刚被前一个删掉的行 —— 这不是概率问题：
 * 处理器体从 SELECT 到 DELETE 之间没有任何 await（better-sqlite3 是同步驱动），
 * 两个请求一定串行跑完，后一个必定 401。客户端把 401 当「凭证失效」处理，于是多开
 * 窗口时整片登录态一起被清掉。
 *
 * 这里缓存「旧 token hash → 刚签发的那一对令牌」，宽限期内的重复请求直接返回**同一
 * 对**令牌，让并发的第二个窗口收敛到与第一个完全一致的登录态，而不是 401。
 *
 * 为什么缓存令牌对而不仅是「放行已被删的行」：新 refresh token 的明文无法从库里存的
 * hash 反推，只有把它留在这里才能让两个窗口拿到同一份凭证。同一个旧令牌在宽限期内
 * 重复使用也只对应一对令牌，不会放大有效令牌数量。
 *
 * 网关是单实例（sqlite 落在本地 volume），进程内 Map 足够；进程重启导致缓存丢失只
 * 意味着回到「迟到的那个窗口吃 401」的旧行为，不影响正确性。
 */
const ROTATED_REFRESH_REUSE_GRACE_MS = 30_000;

interface RecentlyRotatedRefresh {
  userId: string;
  pair: TokenPair;
  expiresAt: number;
}

const recentlyRotatedRefreshes = new Map<string, RecentlyRotatedRefresh>();

function pruneRecentlyRotatedRefreshes(now = Date.now()): void {
  for (const [hash, entry] of recentlyRotatedRefreshes) {
    if (entry.expiresAt <= now) recentlyRotatedRefreshes.delete(hash);
  }
}

/**
 * 取宽限期内的轮换结果。命中即表示「这个旧令牌刚刚被某个窗口换过」。
 */
function takeRotatedRefresh(tokenHash: string): RecentlyRotatedRefresh | null {
  const entry = recentlyRotatedRefreshes.get(tokenHash);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    recentlyRotatedRefreshes.delete(tokenHash);
    return null;
  }
  return entry;
}

function rememberRotatedRefresh(tokenHash: string, userId: string, pair: TokenPair): void {
  pruneRecentlyRotatedRefreshes();
  recentlyRotatedRefreshes.set(tokenHash, {
    userId,
    pair,
    expiresAt: Date.now() + ROTATED_REFRESH_REUSE_GRACE_MS,
  });
}

/**
 * 作废某用户全部 refresh token 时同步清掉宽限期缓存。
 *
 * 不清的话，登出 / 改密 / 改账号之后那个旧令牌还能在 30 秒内换回一对**仍然有效**的
 * 令牌，等于给这些「立即让其它端失效」的语义开了个后门。
 */
export function forgetRotatedRefreshesForUser(userId: string): void {
  for (const [hash, entry] of recentlyRotatedRefreshes) {
    if (entry.userId === userId) recentlyRotatedRefreshes.delete(hash);
  }
}

/** 仅测试用：清空宽限期缓存，避免用例之间互相污染。 */
export function resetRotatedRefreshCache(): void {
  recentlyRotatedRefreshes.clear();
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

/** 按 user id 取登录所需的凭据行（含 email，用于构造限流键）。 */
function loadLoginUser(
  userId: string,
): { id: string; email: string; password_hash: string } | null {
  return (
    sqliteGet<{ id: string; email: string; password_hash: string }>(
      'SELECT id, email, password_hash FROM users WHERE id = ? LIMIT 1',
      [userId],
    ) ?? null
  );
}

/**
 * 挑战令牌失效的统一响应。
 *
 * `not_found` 与 `purpose_mismatch` 刻意**合并成同一条文案**：区分二者等于告诉
 * 攻击者「这个令牌确实存在，只是用途不对」，而令牌是否存在的信息对他没有正当用途。
 * 过期与次数耗尽则分开返回，因为它们是用户可据以行动的不同处境（等一会儿重试 vs
 * 必须重新登录）。
 */
function sendLoginChallengeFailure(
  reply: FastifyReply,
  reason: LoginChallengeFailure,
): FastifyReply {
  if (reason === 'expired') {
    return reply.status(410).send({
      error: '验证已超时，请重新登录。',
      code: 'login_challenge_expired',
    });
  }
  if (reason === 'too_many_attempts') {
    return reply.status(429).send({
      error: '验证码错误次数过多，请重新登录。',
      code: 'login_challenge_exhausted',
    });
  }
  return reply.status(401).send({
    error: '登录验证已失效，请重新登录。',
    code: 'login_challenge_invalid',
  });
}

/** 动态码校验失败的用户可读文案。 */
function describeSecondFactorFailure(reason: VerifyTotpFailure): string {
  if (reason === 'replayed') {
    return '该验证码已被使用，请等待验证器刷新出下一个验证码。';
  }
  if (reason === 'not_enabled') {
    return '当前账号未启用两步验证。';
  }
  return '验证码不正确。';
}

/**
 * 让「明确不读请求体」的 POST 容忍空 JSON body。
 *
 * Fastify 内置解析器在 `Content-Type: application/json` 但没有 body 时直接抛
 * `FST_ERR_CTP_EMPTY_JSON_BODY`（400）。而一个**本来就不读 body** 的端点不该因为
 * 客户端多带一个头就失败——`POST /auth/2fa/setup` 就这么整条不可用过：Web 端
 * `requestAuthJson` 当时无条件带 Content-Type，浏览器 `fetch` 的 `body: null`
 * 等价于「不发送请求体」，于是必然 400，而错误又被全局错误处理器统一改写成
 * 「请求参数无效。」，完全指不到真实原因（现场表现就是「点启用两步验证没反应」）。
 *
 * 客户端已改成「有 body 才带 Content-Type」，这里再加一层是因为：
 * - 用户当前页面里可能还是旧 bundle，**刷新之前**也得能用；
 * - 第三方客户端（curl / Postman / 脚本）同样会这么发。
 *
 * 实现用 `preParsing` 把 payload 替换成字面量 `"null"`：该路由不读 body，丢弃任何
 * 传入内容无副作用，而 `null` 能让 JSON 解析器正常返回而不是抛错。
 */
export const acceptEmptyJsonBody = async (): Promise<Readable> => Readable.from(['null']);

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
    //
    // ⚠ 这一步**只在完整登录成功时**执行（见下方三条出口）。若在「密码正确」
    // 就清空，攻击者可以：输一次正确密码重置计数 → 试 5 次动态码 → 再输一次
    // 密码重置 → 再试 5 次…… 从而无限爆破 6 位码（10^6 空间）。密码正确但
    // 还没完成第二步时，既不清空也不记失败——它只是一次「尚未结束的登录」。
    const twoFactor = getTwoFactorState(user.id);
    const policy = resolveTwoFactorPolicy({
      enabled: twoFactor?.enabled === true,
      // 读不到状态时按「要求」处理（fail-closed），与 request-origin 同向。
      requireForRemote: twoFactor?.requireForRemote !== false,
      isLocal: isTrustedSource(request),
    });

    if (policy === 'verify-totp') {
      const challenge = issueLoginChallenge(user.id, 'totp');
      step.succeed(undefined, { userId: user.id, twoFactor: 'verify-totp' });
      return reply.send({
        twoFactorRequired: true,
        challengeToken: challenge.token,
        expiresInSeconds: challenge.expiresInSeconds,
      });
    }

    if (policy === 'enforce-setup') {
      // 未绑定 + 远程访问 + 策略开启。这里**不签发正式令牌**，只给一个仅能
      // 调用绑定接口的短期令牌：否则「远程必须 2FA」就只是登录页上的一句提示，
      // 直接调 API 即可绕过。
      //
      // 已知且接受的语义：知道密码的人此刻可以绑定**他自己的**验证器并完成登录。
      // 这不是新增的暴露面——账号从未绑定过 2FA 时，密码本来就是唯一防线，
      // 攻击者直接登录即可接管；强制绑定只是让这次接管留下一个可被原用户察觉的
      // 痕迹（下次登录时验证器不是他自己的那个）。
      const challenge = issueLoginChallenge(user.id, 'totp_setup');
      step.succeed(undefined, { userId: user.id, twoFactor: 'enforce-setup' });
      return reply.send({
        twoFactorSetupRequired: true,
        setupToken: challenge.token,
        expiresInSeconds: challenge.expiresInSeconds,
      });
    }

    loginRateLimiter.recordSuccess(rateLimitKey);

    const issueTokenStep = child('issue-tokens', undefined, { userId: user.id });
    const tokenPair = issueTokenPair(app, user);
    issueTokenStep.succeed();
    step.succeed(undefined, { userId: user.id });

    return reply.send(tokenPair);
  });

  /**
   * 登录第二步：动态码或恢复码换取正式令牌。
   *
   * 失败**同时**计入两个计数器：挑战令牌自身的 attempts（单条令牌最多 5 次）与
   * `(账号+IP)` 限流桶（跨令牌）。只做前者不够——攻击者只要知道密码，就能反复
   * 走第一步换新令牌，把「每条 5 次」变成无限次。
   */
  app.post('/auth/login/totp', async (request: FastifyRequest, reply: FastifyReply) => {
    const { step } = startRequestWorkflow(request, 'auth.login.totp');
    const body = z
      .object({
        challengeToken: z.string().min(1),
        code: z.string().min(1).max(64),
        useRecoveryCode: z.boolean().optional(),
      })
      .safeParse(request.body);
    if (!body.success) {
      step.fail('invalid input');
      return reply.status(400).send({ error: '请求参数无效。', issues: body.error.issues });
    }

    const challenge = findLoginChallenge(body.data.challengeToken, 'totp');
    if (!challenge.ok) {
      step.fail(challenge.reason);
      return sendLoginChallengeFailure(reply, challenge.reason);
    }

    const user = loadLoginUser(challenge.userId);
    if (!user) {
      consumeLoginChallenge(challenge.id);
      step.fail('user not found');
      return reply.status(401).send({ error: '登录验证已失效，请重新登录。' });
    }

    const rateLimitKey = buildLoginRateLimitKey(user.email, request.ip);
    const limit = loginRateLimiter.check(rateLimitKey);
    if (!limit.allowed) {
      step.fail('rate limited');
      return reply.status(429).header('retry-after', String(limit.retryAfterSeconds)).send({
        error: '登录尝试过于频繁，请稍后再试。',
        retryAfterSeconds: limit.retryAfterSeconds,
      });
    }

    let verified: { ok: true } | { ok: false; reason: VerifyTotpFailure };
    if (body.data.useRecoveryCode === true) {
      verified = consumeRecoveryCode(user.id, body.data.code)
        ? { ok: true }
        : { ok: false, reason: 'invalid_code' };
    } else {
      verified = verifyTotpForLogin(user.id, body.data.code);
    }

    if (!verified.ok) {
      const failure = recordLoginChallengeFailure(challenge.id);
      loginRateLimiter.recordFailure(rateLimitKey);
      step.fail(verified.reason);
      return reply.status(401).send({
        error: describeSecondFactorFailure(verified.reason),
        code: verified.reason,
        remainingAttempts: failure.remaining,
      });
    }

    consumeLoginChallenge(challenge.id);
    loginRateLimiter.recordSuccess(rateLimitKey);
    const tokenPair = issueTokenPair(app, user);
    step.succeed(undefined, { userId: user.id });
    return reply.send(tokenPair);
  });

  /**
   * 强制绑定的第一步：用 `setupToken` 换取二维码。
   *
   * 这条路存在的唯一理由是「远程访问 + 策略要求 + 尚未绑定」——此时用户还没有
   * 任何登录态，不能走需要 JWT 的 `/auth/2fa/setup`，但又必须能完成绑定才能登录。
   *
   * **已知边界（有意不处理）**：本端点每次都会重新生成密钥并渲染二维码（CPU 开销
   * 在毫秒级），且不计入挑战令牌的 attempts——计了会让「扫码失败重来」的正常用户
   * 被锁。要走到这里必须先通过密码校验（受 `loginRateLimiter` 约束）并持有一条
   * 5 分钟有效的 `setupToken`，因此滥用面被前一道门限得很窄；真要做到「单令牌
   * begin 次数上限」需要给 `login_challenges` 加一列计数，收益不及复杂度。
   */
  app.post('/auth/login/totp-setup/begin', async (request: FastifyRequest, reply: FastifyReply) => {
    const { step } = startRequestWorkflow(request, 'auth.login.totp-setup.begin');
    const body = z.object({ setupToken: z.string().min(1) }).safeParse(request.body);
    if (!body.success) {
      step.fail('invalid input');
      return reply.status(400).send({ error: '请求参数无效。', issues: body.error.issues });
    }

    const challenge = findLoginChallenge(body.data.setupToken, 'totp_setup');
    if (!challenge.ok) {
      step.fail(challenge.reason);
      return sendLoginChallengeFailure(reply, challenge.reason);
    }

    const bundle = await beginTotpSetup(challenge.userId);
    if (!bundle) {
      consumeLoginChallenge(challenge.id);
      step.fail('user not found');
      return reply.status(401).send({ error: '登录验证已失效，请重新登录。' });
    }

    step.succeed(undefined, { userId: challenge.userId });
    return reply.send(bundle);
  });

  /** 强制绑定的第二步：提交动态码完成绑定，并直接登录（返回恢复码）。 */
  app.post(
    '/auth/login/totp-setup/confirm',
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step } = startRequestWorkflow(request, 'auth.login.totp-setup.confirm');
      const body = z
        .object({ setupToken: z.string().min(1), code: z.string().min(1).max(16) })
        .safeParse(request.body);
      if (!body.success) {
        step.fail('invalid input');
        return reply.status(400).send({ error: '请求参数无效。', issues: body.error.issues });
      }

      const challenge = findLoginChallenge(body.data.setupToken, 'totp_setup');
      if (!challenge.ok) {
        step.fail(challenge.reason);
        return sendLoginChallengeFailure(reply, challenge.reason);
      }

      const user = loadLoginUser(challenge.userId);
      if (!user) {
        consumeLoginChallenge(challenge.id);
        step.fail('user not found');
        return reply.status(401).send({ error: '登录验证已失效，请重新登录。' });
      }

      const rateLimitKey = buildLoginRateLimitKey(user.email, request.ip);
      const limit = loginRateLimiter.check(rateLimitKey);
      if (!limit.allowed) {
        step.fail('rate limited');
        return reply.status(429).header('retry-after', String(limit.retryAfterSeconds)).send({
          error: '登录尝试过于频繁，请稍后再试。',
          retryAfterSeconds: limit.retryAfterSeconds,
        });
      }

      const result = confirmTotpSetup(user.id, body.data.code);
      if (!result.ok) {
        const failure = recordLoginChallengeFailure(challenge.id);
        loginRateLimiter.recordFailure(rateLimitKey);
        step.fail(result.reason);
        return reply.status(400).send({
          error:
            result.reason === 'invalid_code' ? '验证码不正确。' : '绑定状态已变化，请重新登录。',
          code: result.reason,
          remainingAttempts: failure.remaining,
        });
      }

      consumeLoginChallenge(challenge.id);
      loginRateLimiter.recordSuccess(rateLimitKey);
      const tokenPair = issueTokenPair(app, user);
      step.succeed(undefined, { userId: user.id });
      return reply.send({ ...tokenPair, recoveryCodes: result.recoveryCodes });
    },
  );

  /** 读取当前账号的两步验证状态（设置页用）。 */
  app.get(
    '/auth/2fa/status',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const payload = request.user as JwtPayload;
      const state = getTwoFactorState(payload.sub);
      if (!state) {
        return reply.status(404).send({ error: '账号不存在。' });
      }
      // `isLocal` 一并下发：设置页据此提示「当前是本机访问，远程访问会被要求绑定」，
      // 而不是让用户自己猜为什么远程登录多了一步。
      //
      // `isTrustedSource` 与 `isLocal` 分开下发而不是复用一个字段：前者含白名单，
      // 是**策略判定**用的口径（与登录、关闭 2FA 的判定同源），后者是纯回环，
      // 供需要区分「真本机」的展示使用。混用一个字段会让「白名单来源」在 UI 上
      // 被描述成本机，用户看不出自己其实靠白名单才免掉的强制绑定。
      return reply.send({
        ...state,
        isLocal: isLocalRequest(request),
        isTrustedSource: isTrustedSource(request),
      });
    },
  );

  /** 开始绑定：生成新密钥并返回二维码（需已登录，且**不读任何请求体**）。 */
  app.post(
    '/auth/2fa/setup',
    { onRequest: [requireAuth], preParsing: acceptEmptyJsonBody },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const payload = request.user as JwtPayload;
      const bundle = await beginTotpSetup(payload.sub);
      if (!bundle) {
        return reply.status(404).send({ error: '账号不存在。' });
      }
      return reply.send(bundle);
    },
  );

  /** 确认绑定：提交动态码，成功后返回一次性恢复码。 */
  app.post(
    '/auth/2fa/enable',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const payload = request.user as JwtPayload;
      const body = z.object({ code: z.string().min(1).max(16) }).safeParse(request.body);
      if (!body.success) {
        return reply.status(400).send({ error: '请求参数无效。', issues: body.error.issues });
      }

      const result = confirmTotpSetup(payload.sub, body.data.code);
      if (!result.ok) {
        const status = result.reason === 'invalid_code' || result.reason === 'replayed' ? 400 : 409;
        return reply.status(status).send({
          error:
            result.reason === 'invalid_code'
              ? '验证码不正确。'
              : result.reason === 'replayed'
                ? '该验证码已被使用，请等待下一个验证码。'
                : '当前没有待确认的绑定，请重新获取二维码。',
          code: result.reason,
        });
      }

      return reply.send({ ok: true, recoveryCodes: result.recoveryCodes });
    },
  );

  /**
   * 关闭两步验证。
   *
   * 需要密码；若已启用且**非本机**请求，还要一个第二因子（动态码或恢复码）。
   * 本机请求只验密码是刻意保留的逃生口：它与 `/auth/desktop-default` 的
   * 「本机进程已认证」语义一致，也是用户同时丢失验证器与恢复码时唯一的自助出路
   * （物理接触本机本来就是最高权限，不该被一个自己忘了的验证器锁死）。
   *
   * **关闭是连带的**：成功后同时把 `require_totp_for_remote` 置 0。两个开关
   * （`totp_enabled` / `require_totp_for_remote`）看起来是一件事，实际是两条独立
   * 策略；只关前者会让「关闭两步验证」在远程访问下变成一句空话——下一次登录立刻
   * 被判成 `enforce-setup`、被要求重新绑定，而用户此刻往往正因为验证器丢了才来关，
   * 在远程设备上再也走不完绑定流程，只能改库自救。响应里回传 `requireForRemote:false`
   * 供设置页把「远程强制绑定也已一并关闭」说清楚。
   */
  app.post(
    '/auth/2fa/disable',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const payload = request.user as JwtPayload;
      const body = z
        .object({ password: z.string().min(1), code: z.string().max(64).optional() })
        .safeParse(request.body);
      if (!body.success) {
        return reply.status(400).send({ error: '请求参数无效。', issues: body.error.issues });
      }

      const user = loadLoginUser(payload.sub);
      if (!user) {
        return reply.status(404).send({ error: '账号不存在。' });
      }

      const rateLimitKey = buildLoginRateLimitKey(user.email, request.ip);
      const limit = loginRateLimiter.check(rateLimitKey);
      if (!limit.allowed) {
        return reply
          .status(429)
          .header('retry-after', String(limit.retryAfterSeconds))
          .send({
            error: `尝试过于频繁，请在 ${limit.retryAfterSeconds} 秒后重试。`,
            retryAfterSeconds: limit.retryAfterSeconds,
          });
      }

      if (!verifyPassword(body.data.password, user.password_hash).valid) {
        loginRateLimiter.recordFailure(rateLimitKey);
        return reply.status(400).send({ error: '当前密码不正确。' });
      }

      const state = getTwoFactorState(user.id);
      if (!state) {
        return reply.status(404).send({ error: '账号不存在。' });
      }

      if (state.enabled && !isTrustedSource(request)) {
        const code = body.data.code?.trim() ?? '';
        if (code.length === 0) {
          return reply.status(400).send({
            error: '关闭两步验证需要输入动态验证码或恢复码。',
            code: 'second_factor_required',
          });
        }
        const secondFactorOk =
          verifyTotpForLogin(user.id, code).ok || consumeRecoveryCode(user.id, code);
        if (!secondFactorOk) {
          loginRateLimiter.recordFailure(rateLimitKey);
          return reply.status(400).send({ error: '验证码不正确。', code: 'invalid_code' });
        }
      }

      disableTotp(user.id);
      // 联动关闭「远程访问强制绑定」。
      //
      // 这是**两个独立策略**：`totp_enabled` 决定「登录要不要动态码」，
      // `require_totp_for_remote` 决定「未绑定 + 远程访问要不要先绑定」。只关前者
      // 会留下一个自相矛盾的状态：用户刚关掉两步验证，下一条远程登录立刻被判成
      // `enforce-setup`、被要求重新绑定——现场表现就是「关了也提示、不关也提示，
      // 怎么都进不去」，而用户此刻往往正是因为验证器丢了才来关（远程设备上尤其
      // 无解：关掉之后再也拿不到验证码，也就再也没法完成强制绑定）。
      //
      // 关闭两步验证的语义就是「不再用第二因子」，策略必须跟着退场；想保留
      // 「远程必须 2FA」的用户可以在设置页重新打开，那时会走强制绑定流程，语义
      // 自洽。本机访问不受影响——它本来就不看这条策略。
      setRemoteRequirement(user.id, false);
      // 在途的挑战令牌必须一起作废：否则一条在关闭前签发的 `totp` 令牌还能
      // 换出正式登录态，而账号此刻已经没有第二因子了。
      revokeLoginChallengesForUser(user.id);
      loginRateLimiter.recordSuccess(rateLimitKey);
      return reply.send({ ok: true, requireForRemote: false });
    },
  );

  /** 重新生成恢复码（旧的立即作废）。需密码：恢复码是 2FA 的旁路凭据。 */
  app.post(
    '/auth/2fa/recovery-codes',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const payload = request.user as JwtPayload;
      const body = z.object({ password: z.string().min(1) }).safeParse(request.body);
      if (!body.success) {
        return reply.status(400).send({ error: '请求参数无效。', issues: body.error.issues });
      }

      const user = loadLoginUser(payload.sub);
      if (!user) {
        return reply.status(404).send({ error: '账号不存在。' });
      }

      const rateLimitKey = buildLoginRateLimitKey(user.email, request.ip);
      const limit = loginRateLimiter.check(rateLimitKey);
      if (!limit.allowed) {
        return reply
          .status(429)
          .header('retry-after', String(limit.retryAfterSeconds))
          .send({
            error: `尝试过于频繁，请在 ${limit.retryAfterSeconds} 秒后重试。`,
            retryAfterSeconds: limit.retryAfterSeconds,
          });
      }

      if (!verifyPassword(body.data.password, user.password_hash).valid) {
        loginRateLimiter.recordFailure(rateLimitKey);
        return reply.status(400).send({ error: '当前密码不正确。' });
      }

      const recoveryCodes = regenerateRecoveryCodes(user.id);
      if (!recoveryCodes) {
        return reply.status(409).send({ error: '两步验证尚未启用。' });
      }

      loginRateLimiter.recordSuccess(rateLimitKey);
      return reply.send({ ok: true, recoveryCodes });
    },
  );

  /** 设置「远程访问是否强制两步验证」。 */
  app.patch(
    '/auth/2fa/remote-policy',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const payload = request.user as JwtPayload;
      const body = z.object({ requireForRemote: z.boolean() }).safeParse(request.body);
      if (!body.success) {
        return reply.status(400).send({ error: '请求参数无效。', issues: body.error.issues });
      }
      setRemoteRequirement(payload.sub, body.data.requireForRemote);
      return reply.send({ ok: true, requireForRemote: body.data.requireForRemote });
    },
  );

  /**
   * 可信来源白名单（**网关级**配置，因此只允许主管理员读写）。
   *
   * 为什么不是 per-user：判定发生在登录时，那时还不知道是哪个账号（甚至可能
   * 一个账号都没有），这份配置天然属于网关而不是某个用户。若允许普通账号修改，
   * 任何一个能登录的人都能把「自己的来源」加进去，等于自行关闭远程强制策略。
   *
   * 权限按 **user id** 判定（`isPrimaryAdminUser`）而不是邮箱：登录账号可被
   * 自助修改，按邮箱判定会在改账号后失效。
   */
  app.get(
    '/auth/2fa/trusted-sources',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const payload = request.user as JwtPayload;
      if (!isPrimaryAdminUser(payload.sub)) {
        return reply.status(403).send({ error: '只有主管理员可以查看可信来源白名单。' });
      }
      return reply.send(getTrustedSourceConfig());
    },
  );

  /**
   * 覆盖整份白名单。
   *
   * **有非法条目时整体拒绝**（返回 400 + `invalid`）：设置页是「一次编辑一整个
   * 列表」的语义，静默丢掉写错的那几行，用户会以为存上了，然后在远程设备上被
   * 拦住时完全找不到原因。
   *
   * 空数组是合法输入，语义是「清空 → 只信任回环」，因此不需要单独的删除接口。
   */
  app.put(
    '/auth/2fa/trusted-sources',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const payload = request.user as JwtPayload;
      if (!isPrimaryAdminUser(payload.sub)) {
        return reply.status(403).send({ error: '只有主管理员可以修改可信来源白名单。' });
      }

      const body = z
        .object({
          entries: z.array(z.string().max(128)).max(TRUSTED_SOURCES_MAX_ENTRIES),
        })
        .safeParse(request.body);
      if (!body.success) {
        return reply.status(400).send({ error: '请求参数无效。', issues: body.error.issues });
      }

      const result = replaceTrustedSources(body.data.entries);
      if (!result.ok) {
        // 两种失败分开报：「条数太多」与「格式不对」是不同用户错误，合并成一句会让
        // 人对着合法的 IP 反复检查。
        if (result.reason === 'too-many') {
          return reply.status(400).send({
            error: `可信来源最多 ${result.limit} 条，当前提交了 ${result.count} 条。`,
            code: 'too_many_trusted_sources',
          });
        }
        return reply.status(400).send({
          error: `以下条目不是合法的 IP 或网段：${result.invalid.join('、')}`,
          code: 'invalid_trusted_source',
          invalid: result.invalid,
        });
      }
      return reply.send(result.config);
    },
  );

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
    forgetRotatedRefreshesForUser(user.id);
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

    // 并发窗口：同一个浏览器里另一个窗口刚刚用这枚 refresh token 换过令牌。
    // 本轮换已经是「删除旧行 + 插入新行」的单次语义，迟到的那个窗口查不到旧行、
    // 必然 401（处理器体内没有 await，两个请求一定串行跑完）。这里直接把先到者
    // 换到的那一对原样返回，让两个窗口收敛到同一份登录态，而不是一起被登出。
    //
    // 必须在查库之前判断：此刻旧行已被先到者删掉，只能靠这份宽限期缓存兜住。
    const rotated = takeRotatedRefresh(tokenHash);
    if (rotated) {
      step.succeed(undefined, { userId: rotated.userId, reused: true });
      return reply.send(rotated.pair);
    }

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

    const pair: TokenPair = {
      accessToken,
      refreshToken: newRefreshToken,
      expiresIn: JWT_EXPIRES_IN,
    };
    // 记在**旧** token 的 hash 上：并发窗口手里拿的正是那个已经被删掉的旧值。
    rememberRotatedRefresh(tokenHash, user.id, pair);

    rotateTokenStep.succeed();
    step.succeed(undefined, { userId: user.id });

    return reply.send(pair);
  });

  app.post(
    '/auth/logout',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step } = startRequestWorkflow(request, 'auth.logout');
      const payload = request.user as JwtPayload;
      sqliteRun('DELETE FROM refresh_tokens WHERE user_id = ?', [payload.sub]);
      // 同步清掉轮换宽限期缓存，否则登出后旧令牌还能在 30 秒内换回有效令牌。
      forgetRotatedRefreshesForUser(payload.sub);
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
      // 改密 / 改账号会让其它端立即失效，宽限期缓存必须一起清，
      // 否则刚被作废的旧令牌还能在 30 秒内换回一对有效令牌。
      forgetRotatedRefreshesForUser(user.id);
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
      // 改密 / 改账号会让其它端立即失效，宽限期缓存必须一起清，
      // 否则刚被作废的旧令牌还能在 30 秒内换回一对有效令牌。
      forgetRotatedRefreshesForUser(user.id);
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
