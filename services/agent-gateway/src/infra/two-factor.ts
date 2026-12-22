/**
 * 两步验证（TOTP）的用户维度状态与业务动作。
 *
 * 分工：`totp.ts` 是纯算法（RFC 6238），本模块负责读写 `users` 行、编排
 * 「绑定 → 确认 → 启用」的生命周期，并把策略判定收敛成一个可测的纯函数。
 *
 * ## 生命周期与三道状态
 *
 * ```
 * 未启用 ──beginTotpSetup──▶ 待确认(secret 已写入, enabled=0)
 *                                │
 *                                └──confirmTotpSetup(正确动态码)──▶ 已启用
 * 已启用 ──disableTotp(密码+动态码)──▶ 未启用
 * ```
 *
 * 「待确认」是一个**真实存在的中间态**，必须被显式建模而不是当成未启用：
 * 用户扫码后可能关掉页面再也不回来，此时 `totp_secret` 已写入但 `totp_enabled=0`。
 * 若把「有 secret」当成「已启用」，这个用户下次登录会被要求输入一个他自己都
 * 没绑定成功的账号的动态码——直接锁死。因此所有「是否要求验证码」的判断只看
 * `totp_enabled`，`totp_secret` 只表示「有个待确认或已启用的密钥」。
 *
 * ## 防重放
 *
 * `totp_last_used_step` 记录最近一次**成功**使用的时间步。TOTP 码在所属的
 * 30 秒窗口内恒定不变，不记水位就等于允许同一个码在窗口内反复使用。确认绑定
 * 时也要写入（否则刚绑定用的那个码能立刻再用于登录一次）。
 */

import QRCode from 'qrcode';
import { sqliteGet, sqliteRun, sqliteRunWithChanges } from './db.js';
import {
  RECOVERY_CODE_COUNT,
  TOTP_ISSUER,
  buildTotpUri,
  generateRecoveryCodes,
  generateTotpSecret,
  hashRecoveryCode,
  recoveryCodeHashEquals,
  verifyTotpCode,
} from './totp.js';

/** 二维码边长（像素）。240 在移动端扫码与桌面端显示之间比较均衡。 */
const QR_CODE_WIDTH = 240;

interface TwoFactorUserRow {
  email: string;
  totp_secret: string | null;
  totp_enabled: number | null;
  totp_confirmed_at: string | null;
  totp_last_used_step: number | null;
  totp_recovery_codes: string | null;
  require_totp_for_remote: number | null;
}

/** 恢复码的存储形态（`users.totp_recovery_codes` 里的 JSON 元素）。 */
interface RecoveryCodeRecord {
  /** SHA-256 十六进制。 */
  hash: string;
  /** 使用时间（epoch 毫秒）；`null` 表示未使用。 */
  usedAt: number | null;
}

/** 对外暴露的两步验证状态（不含 secret 本身——它绝不下发到客户端）。 */
export interface TwoFactorState {
  /** 是否已确认启用（只有它为 true 才会在登录时要求动态码）。 */
  enabled: boolean;
  /** 确认时间（SQLite 文本）。 */
  confirmedAt: string | null;
  /** 剩余可用恢复码数量。 */
  recoveryCodesRemaining: number;
  /** 远程访问是否强制两步验证（用户可在设置页关闭）。 */
  requireForRemote: boolean;
  /** 是否存在「已生成 secret 但尚未确认」的残留绑定。 */
  pendingSetup: boolean;
}

export interface TotpSetupBundle {
  /** base32 密钥（供用户手工输入）。 */
  secret: string;
  /** `otpauth://` URI（供第三方 App 导入）。 */
  otpauthUri: string;
  /** 二维码 PNG 的 data URL（前端直接 `<img src>`）。 */
  qrDataUrl: string;
}

export type ConfirmTotpFailure =
  'no_pending_setup' | 'already_enabled' | 'invalid_code' | 'replayed';

export type ConfirmTotpResult =
  { ok: true; recoveryCodes: string[] } | { ok: false; reason: ConfirmTotpFailure };

export type VerifyTotpFailure = 'not_enabled' | 'invalid_code' | 'replayed';

/**
 * 登录策略判定结果。
 * - `allow`：不需要两步验证，直接签发令牌；
 * - `verify-totp`：已启用，必须提交动态码或恢复码；
 * - `enforce-setup`：未启用但当前来源被策略要求，必须先完成绑定才能登录。
 */
export type TwoFactorPolicy = 'allow' | 'verify-totp' | 'enforce-setup';

function readTwoFactorUser(userId: string): TwoFactorUserRow | null {
  return (
    sqliteGet<TwoFactorUserRow>(
      'SELECT email, totp_secret, totp_enabled, totp_confirmed_at, totp_last_used_step, totp_recovery_codes, require_totp_for_remote FROM users WHERE id = ? LIMIT 1',
      [userId],
    ) ?? null
  );
}

/**
 * 解析恢复码列。
 *
 * 容错是刻意的：这一列可能被手工改坏（`sqlite3` 直接 UPDATE），也可能来自将来
 * 的格式变更。解析失败时按「没有恢复码」处理——绝不能因为一个坏 JSON 让
 * 整个登录流程抛 500，那会把「验证器丢了、只能靠恢复码」的用户彻底锁死。
 */
function parseRecoveryCodes(raw: string | null): RecoveryCodeRecord[] {
  if (typeof raw !== 'string' || raw.trim().length === 0) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((item): RecoveryCodeRecord[] => {
      if (!item || typeof item !== 'object') return [];
      const record = item as Record<string, unknown>;
      const hash = record['hash'];
      if (typeof hash !== 'string' || hash.length === 0) return [];
      const usedAt = record['usedAt'];
      return [{ hash, usedAt: typeof usedAt === 'number' ? usedAt : null }];
    });
  } catch {
    return [];
  }
}

function serializeRecoveryCodes(codes: RecoveryCodeRecord[]): string {
  return JSON.stringify(codes);
}

/** 读取用户的两步验证状态；用户不存在返回 `null`。 */
export function getTwoFactorState(userId: string): TwoFactorState | null {
  const row = readTwoFactorUser(userId);
  if (!row) return null;
  const codes = parseRecoveryCodes(row.totp_recovery_codes);
  return {
    enabled: row.totp_enabled === 1,
    confirmedAt: row.totp_confirmed_at,
    recoveryCodesRemaining: codes.filter((code) => code.usedAt === null).length,
    // 列有 `NOT NULL DEFAULT 1`，理论上不会是 null；`!== 0` 让旧库/异常值都落到
    // 「要求」这一侧（fail-closed），与远程判定的方向保持一致。
    requireForRemote: row.require_totp_for_remote !== 0,
    pendingSetup: typeof row.totp_secret === 'string' && row.totp_secret.length > 0,
  };
}

/**
 * 策略判定（纯函数，无 IO）。
 *
 * 规则，顺序不可调换：
 * 1. **可信来源直接放行**（`isLocal` 由调用方传入 `isTrustedSource`：本机回环或
 *    可信来源白名单）。白名单的语义就是「这些来源视同本机、免两步验证」，因此
 *    已绑定账号从可信来源登录也不再要求动态码。若把已启用分支放在前面，白名单在
 *    已启用 2FA 的账号上完全没有可观察效果——现场表现就是「白名单配了没用」。
 * 2. 非可信来源 + 已启用 → 必须验码。
 * 3. 非可信来源 + 未启用 + 远程策略开启 → 必须先绑定（用户要求的「远程访问需要开启」）。
 * 4. 其余放行。
 *
 * 注意与「桌面端本机免密登录」不冲突：那条路径（`/auth/desktop-default`）压根
 * 不走本函数，它由 `X-OpenAWork-Desktop-Auth` 令牌认证，语义是「本机进程已认证」，
 * 刻意保留为验证器丢失时的自助恢复通道。
 */
export function resolveTwoFactorPolicy(input: {
  enabled: boolean;
  requireForRemote: boolean;
  /** 本次请求是否来自本机回环或可信来源白名单。 */
  isLocal: boolean;
}): TwoFactorPolicy {
  if (input.isLocal) return 'allow';
  if (input.enabled) return 'verify-totp';
  if (input.requireForRemote) return 'enforce-setup';
  return 'allow';
}

/**
 * 开始绑定：生成新 secret 并返回二维码。
 *
 * 每次调用都**覆盖**旧 secret：用户扫码失败、App 卸载、页面刷新都会重来一次，
 * 而旧 secret 从未被确认过，留着只会让「用户以为绑的是这个、实际库里是那个」。
 * 覆盖的同时清空 `last_used_step` 与恢复码——它们属于上一个密钥。
 *
 * 注意这里**不**置 `totp_enabled`：启用只能由 `confirmTotpSetup` 在验证成功
 * 之后完成。否则用户扫码后直接关页面就变成了「已启用但自己不知道密钥」。
 */
export async function beginTotpSetup(userId: string): Promise<TotpSetupBundle | null> {
  const row = readTwoFactorUser(userId);
  if (!row) return null;

  const secret = generateTotpSecret();
  sqliteRun(
    'UPDATE users SET totp_secret = ?, totp_enabled = 0, totp_confirmed_at = NULL, totp_last_used_step = NULL, totp_recovery_codes = NULL WHERE id = ?',
    [secret, userId],
  );

  const otpauthUri = buildTotpUri({ secret, account: row.email, issuer: TOTP_ISSUER });
  // 二维码里装的是 secret 本身，因此这个 data URL 只在本次响应里出现一次，
  // 不落库、不写日志。
  const qrDataUrl = await QRCode.toDataURL(otpauthUri, {
    width: QR_CODE_WIDTH,
    margin: 1,
    errorCorrectionLevel: 'M',
  });
  return { secret, otpauthUri, qrDataUrl };
}

/**
 * 确认绑定：校验动态码，成功则启用并返回一次性恢复码。
 *
 * 恢复码明文**只在这里返回一次**。库里只有 SHA-256，之后再也无法取回明文——
 * 用户没抄下来就只能重新生成一批。
 */
export function confirmTotpSetup(userId: string, code: string): ConfirmTotpResult {
  const row = readTwoFactorUser(userId);
  if (!row) return { ok: false, reason: 'no_pending_setup' };
  if (row.totp_enabled === 1) return { ok: false, reason: 'already_enabled' };
  const secret = row.totp_secret;
  if (typeof secret !== 'string' || secret.length === 0) {
    return { ok: false, reason: 'no_pending_setup' };
  }

  const verification = verifyTotpCode({ secret, code, lastUsedStep: null });
  if (!verification.valid) {
    return { ok: false, reason: verification.replayed ? 'replayed' : 'invalid_code' };
  }

  const recoveryCodes = generateRecoveryCodes(RECOVERY_CODE_COUNT);
  const records: RecoveryCodeRecord[] = recoveryCodes.map((plain) => ({
    hash: hashRecoveryCode(plain),
    usedAt: null,
  }));

  sqliteRun(
    "UPDATE users SET totp_enabled = 1, totp_confirmed_at = datetime('now'), totp_last_used_step = ?, totp_recovery_codes = ? WHERE id = ?",
    [verification.step, serializeRecoveryCodes(records), userId],
  );

  return { ok: true, recoveryCodes };
}

/**
 * 关闭两步验证。**不校验任何凭据**——调用方（路由层）必须先验密码。
 *
 * 把校验留在路由层而不是这里，是因为「关闭 2FA」是一个需要多因子确认的高危动作
 * （密码 + 动态码），而本模块拿不到请求上下文。这里只负责清干净：
 * 连 `last_used_step` 与恢复码一起清，否则重新启用时会继承上一轮的防重放水位，
 * 让新密钥的第一个码被误判成重放。
 */
export function disableTotp(userId: string): void {
  sqliteRun(
    'UPDATE users SET totp_secret = NULL, totp_enabled = 0, totp_confirmed_at = NULL, totp_last_used_step = NULL, totp_recovery_codes = NULL WHERE id = ?',
    [userId],
  );
}

/**
 * 校验登录用动态码。成功后推进防重放水位。
 *
 * 水位写回用**条件更新**（`WHERE totp_last_used_step IS NULL OR totp_last_used_step < ?`）
 * 并检查影响行数：命中 0 行说明「读取水位之后，另一个请求已经用掉了这个时间步」。
 *
 * 注意这里是 `sqliteRunWithChanges` 而不是 `sqliteRun` —— 后者返回 `void`，拿它判
 * `changes === 0` 会恒为假，整道判定静默失效（本仓曾这样写错过一次）。
 *
 * **这道判定的定位是纵深防御，不是主防线**：`/auth/login/totp` 的整条校验链
 * （查挑战 → 读用户 → 验码 → 写水位）目前全程同步，Node 单线程下两个请求不可能
 * 在中间交错，真正拦住重放的是 `verifyTotpCode` 的 `lastUsedStep` 比较。只有当将来
 * 在「读取」与「写回」之间引入 `await`（比如把密钥挪到外部 KMS）时，这里才会成为
 * 唯一防线。
 */
export function verifyTotpForLogin(
  userId: string,
  code: string,
): { ok: true } | { ok: false; reason: VerifyTotpFailure } {
  const row = readTwoFactorUser(userId);
  if (!row || row.totp_enabled !== 1) {
    return { ok: false, reason: 'not_enabled' };
  }
  const secret = row.totp_secret;
  if (typeof secret !== 'string' || secret.length === 0) {
    return { ok: false, reason: 'not_enabled' };
  }

  const verification = verifyTotpCode({
    secret,
    code,
    lastUsedStep: row.totp_last_used_step,
  });
  if (!verification.valid || verification.step === null) {
    return { ok: false, reason: verification.replayed ? 'replayed' : 'invalid_code' };
  }

  const changedRows = sqliteRunWithChanges(
    'UPDATE users SET totp_last_used_step = ? WHERE id = ? AND (totp_last_used_step IS NULL OR totp_last_used_step < ?)',
    [verification.step, userId, verification.step],
  );
  if (changedRows === 0) {
    return { ok: false, reason: 'replayed' };
  }
  return { ok: true };
}

/**
 * 校验并**消费**一枚恢复码。
 *
 * 恢复码是一次性的：匹配成功即标记 `usedAt`。这里刻意不返回「哪一枚」，
 * 避免调用方把它回显给客户端（那等于把剩余码的信息泄露出去）。
 *
 * **单实例前提**：实现是「读 JSON → 标记 → 整列写回」，两个进程并发消费同一枚
 * 恢复码时会互相覆盖（都成功）。当前网关是单进程 + 同步 SQLite，调用链上没有
 * `await`，因此进程内不存在交错窗口；多实例部署前需要改成「按索引条件更新」
 * （例如把恢复码拆成独立表、用 `UPDATE ... WHERE used_at IS NULL` 的 changes 判定，
 * 与 `verifyTotpForLogin` 的水位写回同一套路）。
 */
export function consumeRecoveryCode(userId: string, code: string): boolean {
  const row = readTwoFactorUser(userId);
  if (!row || row.totp_enabled !== 1) return false;
  const codes = parseRecoveryCodes(row.totp_recovery_codes);
  if (codes.length === 0) return false;

  const candidate = hashRecoveryCode(code);
  let matchedIndex = -1;
  for (let index = 0; index < codes.length; index += 1) {
    const record = codes[index];
    if (!record || record.usedAt !== null) continue;
    if (recoveryCodeHashEquals(record.hash, candidate)) {
      matchedIndex = index;
      break;
    }
  }
  if (matchedIndex < 0) return false;

  const target = codes[matchedIndex];
  if (!target) return false;
  codes[matchedIndex] = { hash: target.hash, usedAt: Date.now() };
  sqliteRun('UPDATE users SET totp_recovery_codes = ? WHERE id = ?', [
    serializeRecoveryCodes(codes),
    userId,
  ]);
  return true;
}

/**
 * 重新生成恢复码（旧的全部作废）。
 *
 * 需要调用方先验密码：恢复码等价于 2FA 的旁路凭据，能换恢复码就能绕过动态码。
 */
export function regenerateRecoveryCodes(userId: string): string[] | null {
  const row = readTwoFactorUser(userId);
  if (!row || row.totp_enabled !== 1) return null;
  const recoveryCodes = generateRecoveryCodes(RECOVERY_CODE_COUNT);
  const records: RecoveryCodeRecord[] = recoveryCodes.map((plain) => ({
    hash: hashRecoveryCode(plain),
    usedAt: null,
  }));
  sqliteRun('UPDATE users SET totp_recovery_codes = ? WHERE id = ?', [
    serializeRecoveryCodes(records),
    userId,
  ]);
  return recoveryCodes;
}

/** 设置「远程访问是否强制两步验证」。 */
export function setRemoteRequirement(userId: string, required: boolean): void {
  sqliteRun('UPDATE users SET require_totp_for_remote = ? WHERE id = ?', [
    required ? 1 : 0,
    userId,
  ]);
}
