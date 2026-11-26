import type { CSSProperties } from 'react';
import { useCallback, useState } from 'react';
import { changeAccount } from '@openAwork/web-client';
import { useAuthStore } from '../../../stores/auth/auth.js';
import { logger } from '../../../utils/log/logger.js';
import { BP, IS, SS, ST } from '../shared/settings-section-styles.js';
import {
  ACCOUNT_MAX_LENGTH,
  ACCOUNT_MIN_LENGTH,
  validateAccountChangeForm,
} from './account-validation.js';

/**
 * 「安全与权限」→「登录账号」区块：自助修改当前登录账号（邮箱或用户名）。
 *
 * 与「账号安全」（改密码）是同一行的两个字段：账号改的是 `users.email`，密码改的是
 * `users.password_hash`。两者都要求当前密码，成功后服务端作废全部 refresh token 并
 * 补发新令牌对，因此这里必须用返回值覆盖本地登录态，否则界面仍显示旧账号、且
 * access token 过期后无法刷新。
 *
 * 为什么不做「管理员改他人密码」：本仓库是单用户/单管理员部署，没有 `users` 管理
 * 接口，也没有角色字段；多用户场景需要先补用户模型，不能靠这个表单硬塞。
 */

const FIELD_LABEL: CSSProperties = {
  fontSize: 11,
  fontWeight: 600,
  color: 'var(--fg-default)',
};

const NOTICE_BASE: CSSProperties = {
  padding: '8px 12px',
  borderRadius: 8,
  fontSize: 12,
  lineHeight: 1.6,
};

function ErrorNotice({ message }: { message: string }) {
  return (
    <div
      role="alert"
      style={{
        ...NOTICE_BASE,
        border: '1px solid color-mix(in srgb, var(--danger) 35%, transparent)',
        background: 'color-mix(in srgb, var(--danger) 8%, transparent)',
        color: 'var(--danger)',
      }}
    >
      {message}
    </div>
  );
}

function SuccessNotice({ message }: { message: string }) {
  return (
    <div
      role="status"
      aria-live="polite"
      style={{
        ...NOTICE_BASE,
        border: '1px solid color-mix(in srgb, var(--accent) 30%, transparent)',
        background: 'color-mix(in srgb, var(--accent) 8%, transparent)',
        color: 'var(--accent)',
      }}
    >
      {message}
    </div>
  );
}

export function AccountNameSection() {
  const gatewayUrl = useAuthStore((state) => state.gatewayUrl);
  const accessToken = useAuthStore((state) => state.accessToken);
  const email = useAuthStore((state) => state.email);
  const setAuth = useAuthStore((state) => state.setAuth);

  const [currentPassword, setCurrentPassword] = useState('');
  const [newAccount, setNewAccount] = useState('');
  const [confirmAccount, setConfirmAccount] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  const submit = useCallback(() => {
    if (busy) return;
    setError(null);
    setSuccess(null);

    const validationError = validateAccountChangeForm({
      currentPassword,
      newAccount,
      confirmAccount,
      currentAccount: email,
    });
    if (validationError) {
      setError(validationError);
      return;
    }
    if (!accessToken) {
      setError('登录已失效，请重新登录后再修改账号。');
      return;
    }

    setBusy(true);
    // 刻意不用 try/catch/finally：React Compiler 1.0.0 遇到 finally 子句会让整个
    // 组件脱靶，故用两参数 then 表达成败分支（同 account-password-section.tsx）。
    void changeAccount(gatewayUrl, accessToken, currentPassword, newAccount).then(
      (result) => {
        setAuth(result.accessToken, result.email, result.refreshToken, result.expiresIn);
        setBusy(false);
        setCurrentPassword('');
        setNewAccount('');
        setConfirmAccount('');
        setSuccess(
          `登录账号已改为「${result.email}」。下次登录请使用新账号，其它设备需要重新登录。`,
        );
      },
      (err: unknown) => {
        setBusy(false);
        setError(err instanceof Error ? err.message : '修改账号失败。');
        logger.error('change_account failed', err);
      },
    );
  }, [accessToken, busy, confirmAccount, currentPassword, email, gatewayUrl, newAccount, setAuth]);

  return (
    <section style={SS}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <h3 style={ST}>登录账号</h3>
        <div style={{ fontSize: 13, color: 'var(--fg-default)', lineHeight: 1.6 }}>
          当前登录账号为
          <code style={{ fontFamily: 'monospace', padding: '0 4px' }}>{email ?? '（未知）'}</code>
          。可以改成任意用户名（如 <code style={{ fontFamily: 'monospace' }}>admin</code>）或邮箱；
          修改后请用新账号登录，桌面端与本 Web 端共用同一份凭据。
        </div>
      </div>

      <div
        style={{
          borderRadius: 12,
          border: '1px solid var(--border-default)',
          background: 'var(--bg-overlay)',
          padding: '12px 14px',
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
        }}
      >
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
            gap: 10,
          }}
        >
          <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <span style={FIELD_LABEL}>当前密码</span>
            <input
              style={IS}
              type="password"
              aria-label="修改账号的当前密码"
              autoComplete="current-password"
              value={currentPassword}
              disabled={busy}
              onChange={(event) => setCurrentPassword(event.target.value)}
            />
          </label>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <span style={FIELD_LABEL}>新账号</span>
            <input
              style={IS}
              type="text"
              aria-label="新账号"
              autoComplete="username"
              spellCheck={false}
              placeholder={`${ACCOUNT_MIN_LENGTH}–${ACCOUNT_MAX_LENGTH} 位，字母数字或邮箱`}
              value={newAccount}
              disabled={busy}
              onChange={(event) => setNewAccount(event.target.value)}
            />
          </label>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <span style={FIELD_LABEL}>确认新账号</span>
            <input
              style={IS}
              type="text"
              aria-label="确认新账号"
              autoComplete="username"
              spellCheck={false}
              value={confirmAccount}
              disabled={busy}
              onChange={(event) => setConfirmAccount(event.target.value)}
            />
          </label>
        </div>

        {error ? <ErrorNotice message={error} /> : null}
        {success ? <SuccessNotice message={success} /> : null}

        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <button
            type="button"
            onClick={submit}
            disabled={busy}
            style={{ ...BP, opacity: busy ? 0.4 : 1 }}
          >
            {busy ? '提交中…' : '修改账号'}
          </button>
          <span style={{ fontSize: 10, color: 'var(--fg-muted)' }}>
            需要提供当前密码；账号不区分大小写，保存后其它设备的登录会失效。
          </span>
        </div>
      </div>
    </section>
  );
}
