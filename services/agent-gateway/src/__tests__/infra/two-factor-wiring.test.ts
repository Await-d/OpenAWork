/**
 * 两步验证的**接线守卫**（源码级断言）。
 *
 * 这类守卫的存在理由：本模块有几条「写错了也不会报错、也不会让任何既有用例失败」的
 * 不变量——它们只在真实攻击或真实故障下才暴露，而那时已经太晚。用源码扫描把
 * 「必须这么接线」钉住，比指望下一个人记得注释便宜得多。
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const infraDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'infra');
const twoFactorSource = readFileSync(join(infraDir, 'two-factor.ts'), 'utf8');
const authSource = readFileSync(join(infraDir, 'auth.ts'), 'utf8');

describe('防重放水位的写回必须能读到影响行数', () => {
  it('verifyTotpForLogin 用 sqliteRunWithChanges 而不是 sqliteRun', () => {
    // `sqliteRun` 返回 `void`。若用它配 `as { changes?: number }` 再判 `changes === 0`，
    // 条件恒为假 —— 整道并发重放判定会静默失效，而类型检查抓不到（那个 `as` 把它骗过去了）。
    expect(twoFactorSource).toContain('const changedRows = sqliteRunWithChanges(');
    expect(twoFactorSource).not.toMatch(/sqliteRun\(\s*'UPDATE users SET totp_last_used_step/);
  });

  it('条件更新的 WHERE 必须带「水位未推进」判定', () => {
    // 无条件 UPDATE 会让两个并发请求互相覆盖水位，重放检测形同虚设。
    expect(twoFactorSource).toContain(
      'WHERE id = ? AND (totp_last_used_step IS NULL OR totp_last_used_step < ?)',
    );
  });
});

describe('关闭两步验证必须同时作废在途挑战令牌', () => {
  it('disable 分支调用 revokeLoginChallengesForUser', () => {
    // 漏调不会报错：关闭前签发的那条 `totp` 挑战令牌仍能换出正式登录态，
    // 而账号此刻已经没有第二因子了。
    const disableBlockStart = authSource.indexOf("'/auth/2fa/disable'");
    expect(disableBlockStart).toBeGreaterThan(-1);
    const disableBlock = authSource.slice(disableBlockStart, disableBlockStart + 4000);
    expect(disableBlock).toContain('revokeLoginChallengesForUser(user.id)');
  });
});

describe('登录限流计数只在完整登录成功时清空', () => {
  it('/auth/login 的两条两步验证出口都不得 recordSuccess', () => {
    // 若在「密码正确但还要验码」时就清空计数，攻击者可以「输一次密码重置计数 →
    // 试 5 次动态码」无限爆破 6 位码。两条出口之间到 `loginRateLimiter.recordSuccess`
    // 之间不得出现它。
    const verifyExit = authSource.indexOf("if (policy === 'verify-totp') {");
    const setupExit = authSource.indexOf("if (policy === 'enforce-setup') {");
    const successAfter = authSource.indexOf(
      'loginRateLimiter.recordSuccess(rateLimitKey);',
      setupExit,
    );
    expect(verifyExit).toBeGreaterThan(-1);
    expect(setupExit).toBeGreaterThan(verifyExit);
    expect(successAfter).toBeGreaterThan(setupExit);

    const between = authSource.slice(verifyExit, setupExit);
    expect(between).not.toContain('recordSuccess');
  });
});

describe('远程强制绑定不得签发正式令牌', () => {
  it('enforce-setup 分支只返回 setupToken', () => {
    const start = authSource.indexOf("if (policy === 'enforce-setup') {");
    const end = authSource.indexOf('loginRateLimiter.recordSuccess(rateLimitKey);', start);
    const block = authSource.slice(start, end);
    expect(block).toContain('setupToken');
    // 一旦这里出现 issueTokenPair，整个「远程必须 2FA」就只是登录页上的一句提示。
    expect(block).not.toContain('issueTokenPair');
  });
});
