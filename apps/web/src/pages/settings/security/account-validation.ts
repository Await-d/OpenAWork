/**
 * 登录账号（服务端 `users.email` 列）的前端校验。
 *
 * 必须与服务端 `services/agent-gateway/src/infra/auth.ts` 的 `accountSchema` 保持
 * 同一套规则——前端只是提前给出可读提示，服务端才是判定方。两边不一致的典型后果
 * 是「本地放行、服务端 400」，用户看到一句「请求参数无效」却不知道哪里错了。
 *
 * 规则：3–128 位；纯用户名只允许字母数字与 `. _ - +`，且以字母或数字开头；含 `@`
 * 时必须是完整邮箱（避免 `a@b` 这类半成品占掉账号）。
 */
export const ACCOUNT_MIN_LENGTH = 3;
export const ACCOUNT_MAX_LENGTH = 128;

const ACCOUNT_NAME_PATTERN = /^[a-z0-9][a-z0-9._+-]*$/i;
const ACCOUNT_EMAIL_PATTERN = /^[a-z0-9][a-z0-9._+-]*@[a-z0-9-]+(\.[a-z0-9-]+)+$/i;

/** 与服务端一致的规范化：`trim + lowercase`。 */
export function normalizeAccount(value: string): string {
  return value.trim().toLowerCase();
}

export function isValidAccount(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length < ACCOUNT_MIN_LENGTH || trimmed.length > ACCOUNT_MAX_LENGTH) {
    return false;
  }
  return ACCOUNT_NAME_PATTERN.test(trimmed) || ACCOUNT_EMAIL_PATTERN.test(trimmed);
}

/**
 * 校验「修改登录账号」表单。返回中文错误文案，`null` 表示可以提交。
 *
 * 单独抽出来是为了让纯校验逻辑可测（组件里的提交分支难以覆盖全部文案）。
 */
export function validateAccountChangeForm(input: {
  currentPassword: string;
  newAccount: string;
  confirmAccount: string;
  currentAccount: string | null | undefined;
}): string | null {
  if (input.currentPassword.length === 0) {
    return '请输入当前密码。';
  }

  const normalized = normalizeAccount(input.newAccount);
  if (normalized.length === 0) {
    return '请输入新账号。';
  }
  if (!isValidAccount(normalized)) {
    return `账号需为 ${ACCOUNT_MIN_LENGTH}–${ACCOUNT_MAX_LENGTH} 位字母数字（可含 . _ - +）；含 @ 时必须是完整邮箱。`;
  }
  if (input.confirmAccount.length === 0) {
    return '请再次输入新账号以确认。';
  }
  if (normalizeAccount(input.confirmAccount) !== normalized) {
    return '两次输入的账号不一致。';
  }
  if (input.currentAccount && normalized === normalizeAccount(input.currentAccount)) {
    return '新账号与当前账号相同。';
  }

  return null;
}
