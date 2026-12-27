import { useEffect, useState } from 'react';
import { isImeComposingKeyboardEvent } from '@openAwork/shared-ui';
import { beginLoginTotpSetup, confirmLoginTotpSetup } from '@openAwork/web-client';
import type { TokenPair, TotpSetupBundle } from '@openAwork/web-client';

/**
 * 登录阶段：远程访问被策略要求先绑定两步验证。
 *
 * 这段界面存在的理由：账号从未绑定 2FA 时，若当前访问来源被判为远程（非本机），
 * 服务端不会签发正式令牌，只给一个仅能调用绑定接口的短期 `setupToken`。因此绑定
 * 必须能在**未登录**状态下完成——这就是它不复用设置页那套组件的原因（那套走的是
 * 需要 JWT 的 `/auth/2fa/setup`）。
 *
 * 恢复码在绑定成功的同一个响应里返回，且是**唯一一次**能看到明文的时机。因此
 * 成功后不立刻跳转：先把恢复码摊开让用户抄，确认后再进工作台。用户跳过这一步的
 * 代价是「验证器丢了就只能靠本机访问重置」，所以按钮文案必须写清后果，而不是
 * 一个中性的「继续」。
 */
interface LoginTwoFactorSetupStepProps {
  gatewayUrl: string;
  setupToken: string;
  onCancel: () => void;
  onBound: (tokens: TokenPair) => void;
}

export function LoginTwoFactorSetupStep({
  gatewayUrl,
  setupToken,
  onCancel,
  onBound,
}: LoginTwoFactorSetupStepProps) {
  const [bundle, setBundle] = useState<TotpSetupBundle | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [secretCopied, setSecretCopied] = useState(false);

  // 挂载即取二维码。`cancelled` 守卫是必要的：用户可能在请求在途时点「返回上一步」，
  // 那时组件已卸载，迟到的 setState 在 React 19 里虽不再告警，但会把一份已经作废的
  // 密钥留在内存里。
  useEffect(() => {
    let cancelled = false;
    void beginLoginTotpSetup(gatewayUrl, setupToken).then(
      (result) => {
        if (!cancelled) setBundle(result);
      },
      (err: unknown) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : '获取绑定信息失败，请重试。');
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [gatewayUrl, setupToken]);

  function submit() {
    if (busy) return;
    const trimmed = code.trim();
    if (trimmed.length === 0) {
      setError('请输入验证器 App 中显示的 6 位动态验证码。');
      return;
    }
    setBusy(true);
    setError(null);
    void confirmLoginTotpSetup(gatewayUrl, setupToken, trimmed).then(
      (result) => {
        setBusy(false);
        // 先落地登录态（令牌已经有效），再展示恢复码；跳转由父组件在用户确认后触发。
        onBound(result);
        setRecoveryCodes(result.recoveryCodes);
      },
      (err: unknown) => {
        setBusy(false);
        setError(err instanceof Error ? err.message : '绑定失败，请重试。');
      },
    );
  }

  if (recoveryCodes !== null) {
    return (
      <div>
        <div className="login-card-header">
          <h2>绑定成功</h2>
          <p>请立即保存下面这 10 枚恢复码。它们每枚只能使用一次。</p>
        </div>

        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
            gap: 8,
            padding: '12px 14px',
            borderRadius: 10,
            border: '1px solid var(--border-default)',
            background: 'var(--bg-overlay)',
            fontFamily: 'monospace',
            fontSize: 13,
            letterSpacing: '0.04em',
            marginBottom: 12,
          }}
        >
          {recoveryCodes.map((item) => (
            <span key={item}>{item}</span>
          ))}
        </div>

        <p style={{ fontSize: 11, color: 'var(--fg-muted)', lineHeight: 1.6, marginBottom: 12 }}>
          关闭此页后将无法再次查看。若验证器丢失且没有恢复码，你只能在本机访问时关闭两步验证。
        </p>

        <button type="button" className="login-submit-btn" onClick={onCancel}>
          <span className="login-btn-shine" />
          我已保存，进入工作台
        </button>
      </div>
    );
  }

  return (
    <div>
      <div className="login-card-header">
        <h2>需要先绑定两步验证</h2>
        <p>
          当前访问来源不是本机，按安全策略需要先绑定两步验证才能登录。请用验证器 App （Google
          Authenticator / 1Password / Microsoft Authenticator 等）扫描下方二维码。
        </p>
      </div>

      {error && (
        <div className="login-error" role="alert">
          <span>{error}</span>
        </div>
      )}

      {bundle === null && error === null ? (
        <p style={{ fontSize: 12, color: 'var(--fg-muted)', marginBottom: 12 }}>
          正在生成绑定信息…
        </p>
      ) : null}

      {bundle !== null ? (
        <>
          <div
            style={{
              display: 'flex',
              justifyContent: 'center',
              padding: '12px 0',
              background: '#ffffff',
              borderRadius: 10,
              marginBottom: 12,
            }}
          >
            <img
              src={bundle.qrDataUrl}
              alt="两步验证绑定二维码"
              width={200}
              height={200}
              style={{ display: 'block' }}
            />
          </div>

          <div className="login-field">
            <label className="login-label" htmlFor="login-totp-secret">
              无法扫码？手动输入此密钥
            </label>
            <div className="login-input-wrapper">
              <input
                id="login-totp-secret"
                className="login-input"
                type="text"
                value={bundle.secret}
                readOnly
                spellCheck={false}
                onFocus={(event) => event.currentTarget.select()}
              />
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 6 }}>
              <button
                type="button"
                className="login-advanced-toggle"
                onClick={() => {
                  void navigator.clipboard?.writeText(bundle.secret).then(
                    () => setSecretCopied(true),
                    () => setSecretCopied(false),
                  );
                }}
              >
                {secretCopied ? '已复制' : '复制密钥'}
              </button>
              <span style={{ fontSize: 10, color: 'var(--fg-muted)' }}>
                算法 SHA1 · 6 位 · 30 秒
              </span>
            </div>
          </div>

          <div className="login-field">
            <label className="login-label" htmlFor="login-totp-setup-code">
              输入 App 中显示的 6 位验证码以完成绑定
            </label>
            <div className="login-input-wrapper">
              <input
                id="login-totp-setup-code"
                className="login-input"
                type="text"
                value={code}
                onChange={(event) => setCode(event.target.value)}
                inputMode="numeric"
                autoComplete="one-time-code"
                spellCheck={false}
                placeholder="123456"
                maxLength={6}
                disabled={busy}
                onKeyDown={(event) => {
                  if (isImeComposingKeyboardEvent(event)) return;
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    submit();
                  }
                }}
              />
            </div>
          </div>

          <button type="button" className="login-submit-btn" onClick={submit} disabled={busy}>
            <span className="login-btn-shine" />
            {busy ? '绑定中…' : '完成绑定并登录'}
          </button>
        </>
      ) : null}

      <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 12 }}>
        <button type="button" className="login-advanced-toggle" onClick={onCancel} disabled={busy}>
          返回上一步
        </button>
      </div>
    </div>
  );
}
