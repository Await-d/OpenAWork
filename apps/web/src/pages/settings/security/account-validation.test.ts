import { describe, expect, it } from 'vitest';
import {
  ACCOUNT_MAX_LENGTH,
  isValidAccount,
  normalizeAccount,
  validateAccountChangeForm,
} from './account-validation.js';

describe('account-validation', () => {
  it('接受用户名与完整邮箱，统一小写并 trim', () => {
    expect(isValidAccount('admin')).toBe(true);
    expect(isValidAccount('  Admin.User  ')).toBe(true);
    expect(isValidAccount('dev+bot')).toBe(true);
    expect(isValidAccount('me@example.com')).toBe(true);
    expect(normalizeAccount('  Admin.User  ')).toBe('admin.user');
  });

  it('拒绝过短 / 过长 / 以符号开头 / 半成品邮箱', () => {
    expect(isValidAccount('ab')).toBe(false);
    expect(isValidAccount('_admin')).toBe(false);
    expect(isValidAccount('a@b')).toBe(false);
    expect(isValidAccount(`${'a'.repeat(ACCOUNT_MAX_LENGTH + 1)}`)).toBe(false);
  });

  it('表单校验覆盖缺密码、非法账号、两次不一致、与当前相同', () => {
    const base = {
      currentPassword: 'old-pass-1234',
      newAccount: 'new-admin',
      confirmAccount: 'new-admin',
      currentAccount: 'admin@openAwork.local',
    };

    expect(validateAccountChangeForm({ ...base, currentPassword: '' })).toBe('请输入当前密码。');
    expect(validateAccountChangeForm({ ...base, newAccount: '', confirmAccount: '' })).toBe(
      '请输入新账号。',
    );
    expect(
      validateAccountChangeForm({ ...base, newAccount: 'a@b', confirmAccount: 'a@b' }),
    ).toContain('账号需为');
    expect(validateAccountChangeForm({ ...base, confirmAccount: '' })).toBe(
      '请再次输入新账号以确认。',
    );
    expect(validateAccountChangeForm({ ...base, confirmAccount: 'other-admin' })).toBe(
      '两次输入的账号不一致。',
    );
    expect(
      validateAccountChangeForm({
        ...base,
        newAccount: 'Admin@openAwork.local',
        confirmAccount: 'Admin@openAwork.local',
      }),
    ).toBe('新账号与当前账号相同。');
    expect(validateAccountChangeForm(base)).toBeNull();
  });
});
