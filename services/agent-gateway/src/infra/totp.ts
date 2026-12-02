/**
 * TOTP（RFC 6238，基于 HOTP / RFC 4226）与一次性恢复码的零依赖实现。
 *
 * 为什么自己实现而不引 `otplib` / `speakeasy`：
 * 算法本体是「HMAC-SHA1 + 动态截断」共约 30 行，`node:crypto` 已提供全部原语；
 * 引入第三方库会为一个可穷举验证的纯函数增加一条供应链与版本对齐面（本仓已因
 * `fastify` / `react` 分叉付过两次代价）。测试用 RFC 6238 附录 B 的官方向量钉住，
 * 正确性不依赖实现者的信心。
 *
 * 安全边界（改动前必读）：
 * - TOTP secret **必须明文存储**——验证码要靠它重算 HMAC，任何单向哈希都会让
 *   校验不可能。这与「密码必须哈希」不矛盾：密码是用户记忆的低熵秘密，secret 是
 *   服务端生成的 160 bit 随机数。行业实现（AWS / GitHub / 1Password）同样存原文。
 *   真正要防的是「库被读走」，那是磁盘加密与文件权限的问题，不是本模块能解决的。
 * - 恢复码相反：它本身就是凭据，且用户可读，因此只存 SHA-256。它由 50 bit 随机数
 *   构成，穷举不可行，不需要 scrypt 这类慢哈希（慢哈希是为低熵密码设计的）。
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** 验证码位数。6 位是 Google Authenticator 等所有主流 App 的默认值。 */
export const TOTP_DIGITS = 6;

/** 时间步长（秒）。30 秒是 RFC 6238 推荐值，也是所有验证器 App 的默认值。 */
export const TOTP_PERIOD_SECONDS = 30;

/** secret 字节数：RFC 4226 要求至少 128 bit，取 160 bit（与 Google 一致）。 */
export const TOTP_SECRET_BYTES = 20;

/**
 * 校验时容忍的时间步数（±1 步 = ±30 秒）。
 *
 * 不能取 0：手机与网关的时钟天然有几秒到十几秒漂移，而验证码每 30 秒整体翻转，
 * 取 0 会让「刚好跨步边界」的用户反复失败（现场表现是「明明输对了却说错」）。
 * 也不能取大：每放宽一步就多一个可被同时接受的码，攻击窗口线性变大。±1 是通行折中。
 */
export const TOTP_VERIFY_WINDOW = 1;

/** otpauth URI 里展示给用户的服务名。 */
export const TOTP_ISSUER = 'OpenAWork';

/** 恢复码数量。 */
export const RECOVERY_CODE_COUNT = 10;

/** 恢复码字符数（不含分组连字符）。 */
export const RECOVERY_CODE_LENGTH = 10;

/**
 * 恢复码字母表：去掉易混淆的 `I` / `O` / `0` / `1`。
 *
 * 长度刻意取 32——256 能被 32 整除，因此 `randomByte % 32` **无模偏**，
 * 不必引入拒绝采样。改字母表长度时必须重新确认这一点，否则分布会出现可测偏差。
 */
const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/** base32 编码（RFC 4648，无 `=` 填充——otpauth 惯例）。 */
export function encodeBase32(bytes: Uint8Array): string {
  let out = '';
  let bits = 0;
  let value = 0;
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(value >>> bits) & 0x1f] ?? '';
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 0x1f] ?? '';
  }
  return out;
}

/**
 * base32 解码。大小写不敏感、容忍空格与尾部 `=` 填充。
 *
 * 验证器 App 生成的 URI 有时带填充，用户手抄密钥时也常带空格，两者都不该
 * 让一个正确的密钥变成「无效」。非法字符直接抛错（调用方视为「密钥损坏」）。
 */
export function decodeBase32(input: string): Buffer {
  const normalized = input.replace(/\s+/g, '').replace(/=+$/u, '').toUpperCase();
  if (normalized.length === 0) {
    throw new Error('base32 密钥为空。');
  }
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of normalized) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index < 0) {
      throw new Error(`base32 密钥包含非法字符：${char}`);
    }
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((value >>> bits) & 0xff);
    }
  }
  return Buffer.from(out);
}

/** 生成一个新的 TOTP secret（base32，无填充）。 */
export function generateTotpSecret(): string {
  return encodeBase32(randomBytes(TOTP_SECRET_BYTES));
}

/**
 * HOTP：对计数器做 HMAC-SHA1，再按 RFC 4226 §5.3 动态截断成十进制码。
 *
 * 计数器写成 8 字节大端：高 32 位用除法取，低 32 位用 `>>> 0` 取——直接用
 * `writeUInt32BE(counter)` 在 counter > 2^32 时会抛 RangeError，而 TOTP 的 step
 * 虽然要几百年才溢出，把边界写对没有成本。
 */
function hotp(secret: Buffer, counter: number, digits: number): string {
  const counterBuffer = Buffer.alloc(8);
  counterBuffer.writeUInt32BE(Math.floor(counter / 0x1_0000_0000), 0);
  counterBuffer.writeUInt32BE(counter >>> 0, 4);

  const digest = createHmac('sha1', secret).update(counterBuffer).digest();
  const offset = (digest[digest.length - 1] ?? 0) & 0x0f;
  const binary =
    (((digest[offset] ?? 0) & 0x7f) << 24) |
    (((digest[offset + 1] ?? 0) & 0xff) << 16) |
    (((digest[offset + 2] ?? 0) & 0xff) << 8) |
    ((digest[offset + 3] ?? 0) & 0xff);

  return String(binary % 10 ** digits).padStart(digits, '0');
}

/** 计算某一时刻的 TOTP 码（导出以便测试与排障，生产路径只用 `verifyTotpCode`）。 */
export function computeTotpCode(options: {
  secret: string;
  atSeconds: number;
  digits?: number;
  periodSeconds?: number;
}): string {
  const digits = options.digits ?? TOTP_DIGITS;
  const period = options.periodSeconds ?? TOTP_PERIOD_SECONDS;
  const step = Math.floor(options.atSeconds / period);
  return hotp(decodeBase32(options.secret), step, digits);
}

/** 归一化用户输入的验证码：去掉空格与常见分隔符（`123 456` / `123-456`）。 */
export function normalizeTotpCode(input: string): string {
  return input.replace(/[\s-]+/gu, '');
}

export interface TotpVerifyResult {
  valid: boolean;
  /** 命中的时间步；未命中时为 `null`。调用方据此推进防重放水位。 */
  step: number | null;
  /**
   * 命中但被防重放规则拒绝（该步已用过）。与「码本身错误」区分开，以便
   * 前端给出「该验证码已被使用，请等待下一个」这类可操作提示，而不是让用户
   * 反复输入同一个刚刚用过的码。
   */
  replayed: boolean;
}

/**
 * 校验 TOTP 码。
 *
 * `lastUsedStep` 是防重放的唯一手段：TOTP 码在它所属的 30 秒窗口内**恒定不变**，
 * 攻击者只要在用户登录时截获一次（肩窥、录屏、中间人读明文表单），就能在剩余窗口
 * 内重放。RFC 6238 §5.2 明确要求「同一时间步的码只接受一次」。窗口放宽到 ±1 之后
 * 这条更关键——否则一个码最长可用 90 秒。
 *
 * 比较用 `timingSafeEqual`：验证码只有 6 位（10^6 空间），逐字符短路比较理论上
 * 可被时间侧信道逐位猜解，成本几乎为零的常量时间比较没有理由不用。
 */
export function verifyTotpCode(options: {
  secret: string;
  code: string;
  atSeconds?: number;
  window?: number;
  digits?: number;
  periodSeconds?: number;
  lastUsedStep?: number | null;
}): TotpVerifyResult {
  const digits = options.digits ?? TOTP_DIGITS;
  const period = options.periodSeconds ?? TOTP_PERIOD_SECONDS;
  const window = options.window ?? TOTP_VERIFY_WINDOW;
  const atSeconds = options.atSeconds ?? Math.floor(Date.now() / 1000);
  const lastUsedStep = options.lastUsedStep ?? null;

  const normalized = normalizeTotpCode(options.code);
  if (!/^\d+$/u.test(normalized) || normalized.length !== digits) {
    return { valid: false, step: null, replayed: false };
  }

  let secret: Buffer;
  try {
    secret = decodeBase32(options.secret);
  } catch {
    // 密钥损坏（手工写库 / 迁移残留）时按「验证失败」处理，而不是抛错把登录打成 500。
    return { valid: false, step: null, replayed: false };
  }

  const currentStep = Math.floor(atSeconds / period);
  const provided = Buffer.from(normalized, 'utf8');

  let replayed = false;
  for (let offset = -window; offset <= window; offset += 1) {
    const step = currentStep + offset;
    if (step < 0) continue;
    const expected = Buffer.from(hotp(secret, step, digits), 'utf8');
    if (expected.length !== provided.length) continue;
    if (!timingSafeEqual(expected, provided)) continue;

    if (lastUsedStep !== null && step <= lastUsedStep) {
      // 码正确但这一步已经用过：继续扫描其它步，理论上不该再有命中，但把
      // `replayed` 记下来让调用方能给出准确提示。
      replayed = true;
      continue;
    }
    return { valid: true, step, replayed: false };
  }

  return { valid: false, step: null, replayed };
}

/**
 * 构造 `otpauth://` URI，供验证器 App 扫码。
 *
 * 标签部分按 `issuer:account` 拼接（Google Authenticator 与 1Password 都靠这个
 * 前缀分组），query 里再带一次 `issuer` 以兼容只读 query 的实现。
 */
export function buildTotpUri(options: {
  secret: string;
  account: string;
  issuer?: string;
  digits?: number;
  periodSeconds?: number;
}): string {
  const issuer = options.issuer ?? TOTP_ISSUER;
  const digits = options.digits ?? TOTP_DIGITS;
  const period = options.periodSeconds ?? TOTP_PERIOD_SECONDS;
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(options.account)}`;
  const params = new URLSearchParams({
    secret: options.secret,
    issuer,
    algorithm: 'SHA1',
    digits: String(digits),
    period: String(period),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

/**
 * 生成一批一次性恢复码（明文，仅在此刻返回给用户一次）。
 *
 * 恢复码是「验证器丢失」时唯一的自助逃生通道。没有它，用户换手机就等于永久失去
 * 账号——而本仓是单机部署，没有客服可以人工解锁。
 */
export function generateRecoveryCodes(count = RECOVERY_CODE_COUNT): string[] {
  const codes: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const bytes = randomBytes(RECOVERY_CODE_LENGTH);
    let raw = '';
    for (const byte of bytes) {
      raw += RECOVERY_ALPHABET[byte % RECOVERY_ALPHABET.length] ?? '';
    }
    codes.push(formatRecoveryCode(raw));
  }
  return codes;
}

/** 把裸码格式化成 `XXXXX-XXXXX`（便于用户抄写与朗读）。 */
export function formatRecoveryCode(raw: string): string {
  const half = Math.ceil(raw.length / 2);
  return `${raw.slice(0, half)}-${raw.slice(half)}`;
}

/** 归一化恢复码：去空格、去连字符、转大写。 */
export function normalizeRecoveryCode(input: string): string {
  return input.replace(/[\s-]+/gu, '').toUpperCase();
}

/**
 * 恢复码的存储形态。
 *
 * 用 SHA-256 而不是 scrypt：恢复码是 50 bit 的服务端随机数，暴力枚举不可行，
 * 慢哈希只会让「用恢复码登录」多花几百毫秒却换不到实际安全性。与用户密码
 * （低熵、必须用 scrypt）的取舍刻意不同。
 */
export function hashRecoveryCode(input: string): string {
  return createHash('sha256').update(normalizeRecoveryCode(input)).digest('hex');
}

/** 常量时间比较两个恢复码哈希。 */
export function recoveryCodeHashEquals(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left, 'utf8');
  const rightBuffer = Buffer.from(right, 'utf8');
  if (leftBuffer.length !== rightBuffer.length) return false;
  return timingSafeEqual(leftBuffer, rightBuffer);
}
