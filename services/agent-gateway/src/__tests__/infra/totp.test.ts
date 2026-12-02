/**
 * TOTP 核心算法（RFC 6238 / RFC 4226）与恢复码。
 *
 * 正确性锚点是 **RFC 6238 附录 B 的官方 SHA-1 测试向量**——不是「我们自己算出来
 * 的结果」。自己实现的密码学算法如果没有外部权威向量，测试只能证明「两次调用一致」，
 * 而错位的动态截断（offset 取错、字节序反了）恰恰是自洽的错误。
 */

import { describe, expect, it } from 'vitest';
import {
  RECOVERY_CODE_COUNT,
  buildTotpUri,
  computeTotpCode,
  decodeBase32,
  encodeBase32,
  generateRecoveryCodes,
  generateTotpSecret,
  hashRecoveryCode,
  normalizeRecoveryCode,
  normalizeTotpCode,
  recoveryCodeHashEquals,
  verifyTotpCode,
} from '../../infra/totp.js';

/** RFC 6238 用的种子：ASCII "12345678901234567890"。 */
const RFC_SECRET = encodeBase32(Buffer.from('12345678901234567890', 'ascii'));

describe('base32', () => {
  it('编码结果与 RFC 6238 种子一致', () => {
    expect(RFC_SECRET).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  });

  it('编解码往返保持字节不变', () => {
    const bytes = Buffer.from([0x00, 0x01, 0x7f, 0x80, 0xff, 0x2a, 0x55]);
    expect(decodeBase32(encodeBase32(bytes)).equals(bytes)).toBe(true);
  });

  it('容忍小写、空格与尾部填充', () => {
    const canonical = decodeBase32(RFC_SECRET);
    expect(decodeBase32(RFC_SECRET.toLowerCase()).equals(canonical)).toBe(true);
    expect(decodeBase32('GEZD GNBV GY3T QOJQ GEZD GNBV GY3T QOJQ').equals(canonical)).toBe(true);
    expect(decodeBase32('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ====').equals(canonical)).toBe(true);
  });

  it('遇到非法字符抛错（调用方据此判为密钥损坏）', () => {
    expect(() => decodeBase32('GEZD!NBV')).toThrow();
    expect(() => decodeBase32('')).toThrow();
  });
});

describe('TOTP 与 RFC 6238 官方向量对齐', () => {
  // 期望值逐字来自 RFC 6238 附录 B（SHA-1 部分）。
  const vectors: Array<[number, string]> = [
    [59, '94287082'],
    [1111111109, '07081804'],
    [1111111111, '14050471'],
    [1234567890, '89005924'],
    [2000000000, '69279037'],
    [20000000000, '65353130'],
  ];

  it.each(vectors)('T=%i 应产出 %s', (atSeconds, expected) => {
    expect(computeTotpCode({ secret: RFC_SECRET, atSeconds, digits: 8 })).toBe(expected);
  });

  it('6 位码是同一 HMAC 结果取模 10^6', () => {
    const code = computeTotpCode({ secret: RFC_SECRET, atSeconds: 59 });
    expect(code).toHaveLength(6);
    // 8 位 94287082 的后 6 位是 287082。
    expect(code).toBe('287082');
  });
});

describe('verifyTotpCode', () => {
  const secret = RFC_SECRET;
  const now = 1234567890;
  const currentCode = computeTotpCode({ secret, atSeconds: now });

  it('当前时间步通过，并回报命中的 step', () => {
    const result = verifyTotpCode({ secret, code: currentCode, atSeconds: now });
    expect(result.valid).toBe(true);
    expect(result.step).toBe(Math.floor(now / 30));
    expect(result.replayed).toBe(false);
  });

  it('±1 步的时钟漂移仍接受（手机与网关常有几秒偏差）', () => {
    expect(verifyTotpCode({ secret, code: currentCode, atSeconds: now + 30 }).valid).toBe(true);
    expect(verifyTotpCode({ secret, code: currentCode, atSeconds: now - 30 }).valid).toBe(true);
  });

  it('±2 步以外拒绝', () => {
    expect(verifyTotpCode({ secret, code: currentCode, atSeconds: now + 90 }).valid).toBe(false);
    expect(verifyTotpCode({ secret, code: currentCode, atSeconds: now - 90 }).valid).toBe(false);
  });

  it('同一时间步重复使用被拒，并标出 replayed', () => {
    const step = Math.floor(now / 30);
    const result = verifyTotpCode({
      secret,
      code: currentCode,
      atSeconds: now,
      lastUsedStep: step,
    });
    expect(result.valid).toBe(false);
    expect(result.replayed).toBe(true);
    expect(result.step).toBeNull();
  });

  it('水位之前的码即使仍在窗口内也拒绝', () => {
    // 模拟「用户上一步已成功登录」，此刻窗口内只允许更新的一步。
    const step = Math.floor(now / 30);
    expect(
      verifyTotpCode({ secret, code: currentCode, atSeconds: now, lastUsedStep: step - 1 }).valid,
    ).toBe(true);
    expect(
      verifyTotpCode({ secret, code: currentCode, atSeconds: now, lastUsedStep: step + 1 }).valid,
    ).toBe(false);
  });

  it('位数不对 / 非数字直接拒绝，不消耗重放判断', () => {
    for (const bad of ['', '12345', '1234567', 'abcdef', '12 34 5']) {
      const result = verifyTotpCode({ secret, code: bad, atSeconds: now });
      expect(result.valid).toBe(false);
      expect(result.replayed).toBe(false);
    }
  });

  it('密钥损坏时按验证失败处理而不是抛错', () => {
    expect(() =>
      verifyTotpCode({ secret: 'not-base32!!', code: '123456', atSeconds: now }),
    ).not.toThrow();
    expect(verifyTotpCode({ secret: 'not-base32!!', code: '123456', atSeconds: now }).valid).toBe(
      false,
    );
  });

  it('接受带空格与连字符的输入', () => {
    const spaced = `${currentCode.slice(0, 3)} ${currentCode.slice(3)}`;
    expect(verifyTotpCode({ secret, code: spaced, atSeconds: now }).valid).toBe(true);
    expect(normalizeTotpCode('123-456')).toBe('123456');
  });
});

describe('buildTotpUri', () => {
  it('生成 otpauth:// URI，带 issuer 与算法参数', () => {
    const uri = buildTotpUri({ secret: 'ABC234', account: 'me@example.com' });
    expect(uri.startsWith('otpauth://totp/')).toBe(true);
    expect(uri).toContain('secret=ABC234');
    expect(uri).toContain('issuer=OpenAWork');
    expect(uri).toContain('algorithm=SHA1');
    expect(uri).toContain('digits=6');
    expect(uri).toContain('period=30');
    // 账号里的 @ 必须被编码进 label。
    expect(uri).toContain(encodeURIComponent('me@example.com'));
  });
});

describe('generateTotpSecret', () => {
  it('每次生成不同，且长度对应 160 bit', () => {
    const first = generateTotpSecret();
    const second = generateTotpSecret();
    expect(first).not.toBe(second);
    // 20 字节 base32 无填充 = 32 个字符。
    expect(first).toHaveLength(32);
    expect(decodeBase32(first)).toHaveLength(20);
  });
});

describe('恢复码', () => {
  it('默认生成 10 枚，格式为 XXXXX-XXXXX 且互不重复', () => {
    const codes = generateRecoveryCodes();
    expect(codes).toHaveLength(RECOVERY_CODE_COUNT);
    expect(new Set(codes).size).toBe(RECOVERY_CODE_COUNT);
    for (const code of codes) {
      expect(code).toMatch(/^[A-Z2-9]{5}-[A-Z2-9]{5}$/u);
    }
  });

  it('不含易混淆字符 I / O / 0 / 1', () => {
    const joined = generateRecoveryCodes(50).join('').replace(/-/gu, '');
    expect(joined).not.toMatch(/[IO01]/u);
  });

  it('哈希对大小写与分隔符不敏感', () => {
    const code = 'ABCDE-FGHJK';
    expect(hashRecoveryCode(code)).toBe(hashRecoveryCode('abcde fghjk'));
    expect(hashRecoveryCode(code)).toBe(hashRecoveryCode('ABCDEFGHJK'));
    expect(normalizeRecoveryCode(code)).toBe('ABCDEFGHJK');
  });

  it('哈希比对是常量时间且区分不同码', () => {
    const left = hashRecoveryCode('ABCDE-FGHJK');
    const right = hashRecoveryCode('ABCDE-FGHJL');
    expect(recoveryCodeHashEquals(left, left)).toBe(true);
    expect(recoveryCodeHashEquals(left, right)).toBe(false);
    expect(recoveryCodeHashEquals(left, 'short')).toBe(false);
  });
});
