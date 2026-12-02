/**
 * 一次性登录挑战（login challenge）的落库与消费。
 *
 * ## 它解决什么问题
 *
 * 密码校验通过、但还需要动态码时，**不能**直接签发 access token —— 那等于
 * 「知道密码就进来」，2FA 形同虚设。因此第一步只签发一个短期、一次性、
 * 用途受限的挑战令牌，第二步凭它 + 动态码换取正式令牌对。
 *
 * ## 为什么落库而不是签一个 JWT
 *
 * 用 JWT 实现看起来更省事（无状态、自带过期），但有两个绕不过去的缺口：
 * 1. **一次性**：JWT 无法自失效。要让「用过的挑战令牌不能再用」，必须有一份
 *    服务端状态，那就已经落库了。
 * 2. **尝试次数**：挑战令牌是验证码的 oracle。6 位码只有 10^6 空间，若不限次数，
 *    一个已知密码的攻击者可以在令牌有效期内把 6 位码全部试一遍。计数同样需要状态。
 *
 * 而且 JWT 方案还多一条**极易写错的隐性要求**：`requireAuth` 必须显式拒绝
 * `scope=mfa` 的令牌。漏掉这一行，挑战令牌就是一把万能钥匙——它由同一个密钥
 * 签名，`requireAuth` 只看签名不看用途。落库的随机串从根上没有这个风险：
 * 它根本不是 JWT，任何需要 JWT 的地方都不会接受它。
 *
 * ## 三道闸门
 *
 * - **TTL 5 分钟**：够用户摸出手机解锁 App，又短到截获后难以利用。
 * - **最多 5 次尝试**：达到即整条删除，必须重新输密码。配合 `auth.ts` 里把
 *   失败计入 `(账号+IP)` 限流桶，攻击者无法靠「重新登录换新令牌」重置计数。
 * - **一次性**：成功即删除，重放同一令牌返回 `not_found`。
 *
 * `expires_at` 存 epoch 秒（INTEGER）而非 ISO 文本，理由见 `db.ts` 的
 * `migrateTwoFactorAuth` 注释：ISO 文本与 `datetime('now')` 做字符串比较时，
 * 同一自然日内「已过期」判不出来。
 */

import { createHash, randomBytes, randomUUID } from 'crypto';
import { sqliteGet, sqliteRun } from './db.js';

/**
 * 挑战令牌的用途。用途必须显式区分：
 * - `totp`：账号已绑定 2FA，等用户输入动态码；
 * - `totp_setup`：账号未绑定但策略要求，只允许调用绑定接口。
 *
 * 混用会让「未绑定用户拿到的令牌」直接能换正式 token（跳过绑定），所以
 * 消费时**必须**比对用途，不能只认令牌。
 */
export type LoginChallengePurpose = 'totp' | 'totp_setup';

/** 挑战令牌有效期（秒）。 */
export const LOGIN_CHALLENGE_TTL_SECONDS = 300;

/** 单条挑战令牌允许的最大失败次数。 */
export const LOGIN_CHALLENGE_MAX_ATTEMPTS = 5;

export interface IssuedLoginChallenge {
  token: string;
  expiresInSeconds: number;
}

export type LoginChallengeFailure =
  'not_found' | 'expired' | 'purpose_mismatch' | 'too_many_attempts';

export type LoginChallengeLookup =
  | { ok: true; id: string; userId: string; attempts: number }
  | { ok: false; reason: LoginChallengeFailure };

interface LoginChallengeRow {
  id: string;
  user_id: string;
  purpose: string;
  expires_at: number;
  attempts: number;
}

function hashChallengeToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/**
 * 签发一条挑战令牌。
 *
 * 顺手**全局**删掉已过期的行：本函数只在「密码校验通过」时调用，属于低频写路径。
 * 不能只删该用户的——用户登录一次后再也不登录，那条行会一直留到永远，表规模随
 * 「历史用户数」无界增长。`WHERE expires_at <= ?` 走 `idx_login_challenges_expires`
 * 索引，没有过期行时是一次空索引扫描，成本可忽略。
 */
export function issueLoginChallenge(
  userId: string,
  purpose: LoginChallengePurpose,
): IssuedLoginChallenge {
  const now = nowSeconds();
  const token = randomBytes(32).toString('base64url');
  sqliteRun('DELETE FROM login_challenges WHERE expires_at <= ?', [now]);
  sqliteRun(
    'INSERT INTO login_challenges (id, user_id, token_hash, purpose, expires_at, attempts, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)',
    [
      randomUUID(),
      userId,
      hashChallengeToken(token),
      purpose,
      now + LOGIN_CHALLENGE_TTL_SECONDS,
      now,
    ],
  );
  return { token, expiresInSeconds: LOGIN_CHALLENGE_TTL_SECONDS };
}

/**
 * 按令牌查一条挑战（**不消费**）。
 *
 * 分成「查 → 校验码 → 成功才消费」三步而不是一次性取走，是因为验证码可能输错：
 * 取走再失败会让用户必须重新输密码，而正确的语义是「同一个令牌允许重试若干次」。
 *
 * 过期与用途不符都会**当场删除**该行：过期行没有保留价值，用途不符说明有人在
 * 拿绑定令牌去换正式登录态（或反之），删掉比留着更安全。
 */
export function findLoginChallenge(
  token: string,
  purpose: LoginChallengePurpose,
): LoginChallengeLookup {
  if (typeof token !== 'string' || token.trim().length === 0) {
    return { ok: false, reason: 'not_found' };
  }
  const row = sqliteGet<LoginChallengeRow>(
    'SELECT id, user_id, purpose, expires_at, attempts FROM login_challenges WHERE token_hash = ? LIMIT 1',
    [hashChallengeToken(token.trim())],
  );
  if (!row) {
    return { ok: false, reason: 'not_found' };
  }
  if (row.expires_at <= nowSeconds()) {
    sqliteRun('DELETE FROM login_challenges WHERE id = ?', [row.id]);
    return { ok: false, reason: 'expired' };
  }
  if (row.purpose !== purpose) {
    sqliteRun('DELETE FROM login_challenges WHERE id = ?', [row.id]);
    return { ok: false, reason: 'purpose_mismatch' };
  }
  if (row.attempts >= LOGIN_CHALLENGE_MAX_ATTEMPTS) {
    sqliteRun('DELETE FROM login_challenges WHERE id = ?', [row.id]);
    return { ok: false, reason: 'too_many_attempts' };
  }
  return { ok: true, id: row.id, userId: row.user_id, attempts: row.attempts };
}

/**
 * 记录一次校验失败；达到上限即整条删除。
 *
 * 返回是否还有剩余尝试次数，让路由层能给出「还可以试 N 次」这类可操作提示，
 * 而不是让用户在第 6 次时才突然发现令牌已失效。
 */
export function recordLoginChallengeFailure(challengeId: string): {
  attempts: number;
  remaining: number;
  exhausted: boolean;
} {
  const row = sqliteGet<{ attempts: number }>(
    'SELECT attempts FROM login_challenges WHERE id = ? LIMIT 1',
    [challengeId],
  );
  const attempts = (row?.attempts ?? 0) + 1;
  if (attempts >= LOGIN_CHALLENGE_MAX_ATTEMPTS) {
    sqliteRun('DELETE FROM login_challenges WHERE id = ?', [challengeId]);
    return { attempts, remaining: 0, exhausted: true };
  }
  sqliteRun('UPDATE login_challenges SET attempts = ? WHERE id = ?', [attempts, challengeId]);
  return { attempts, remaining: LOGIN_CHALLENGE_MAX_ATTEMPTS - attempts, exhausted: false };
}

/** 消费（删除）一条挑战令牌。只在第二步验证成功后调用。 */
export function consumeLoginChallenge(challengeId: string): void {
  sqliteRun('DELETE FROM login_challenges WHERE id = ?', [challengeId]);
}

/** 作废某用户的全部挑战令牌（改密 / 关闭 2FA 后应调用，避免在途令牌继续可用）。 */
export function revokeLoginChallengesForUser(userId: string): void {
  sqliteRun('DELETE FROM login_challenges WHERE user_id = ?', [userId]);
}
