import { useState } from 'react';
import { verifyLoginTotp } from '@openAwork/web-client';
import type { TokenPair } from '@openAwork/web-client';

/**
 * 登录第二阶段：动态码 / 恢复码。
 *
 * 为什么单独成文件而不是塞进 `LoginPage.tsx`：登录页已经有「服务器设置」那一大块
 * 展开面板，再把两个 2FA 阶段内联进去会让单文件逼近体积上限，而且这三段的
 * 状态互不共享（密码 / 挑战令牌 / 绑定令牌分属三个阶段），拆开后每段只持有一份
 * 自己的输入与错误状态，改一段不会碰到另一段。
 *
 * 交互要点：
 * - 单一输入框而不是 6 个独立格子。6 格实现要处理「粘贴 6 位自动分发」「退格回退」
 *   「移动端键盘遮挡」三件事，而浏览器原生 `one-time-code` 自动填充对单框支持最好；
 *   服务端本来就接受带空格的输入（`normalizeTotpCode`），用户从短信/剪贴板粘贴也无需清洗。
 * - 「使用恢复码」是一个显式开关而不是猜。恢复码是 10 位字母数字，与 6 位数字
 *   形态不同，但**不能让前端凭形态判断**——一旦判断错，用户会看到「验证码不正确」
 *   而手里那串明明是恢复码。交给用户明确选择，服务端两条路径互斥。
 */
interface LoginTwoFactorStepProps {
  gatewayUrl: string;
  challengeToken: string;
  onCancel: () => void;
  onSuccess: (tokens: TokenPair) => void;
}

export function LoginTwoFactorStep({
  gatewayUrl,
  challengeToken,
  onCancel,
  onSuccess,
}: LoginTwoFactorStepProps) {
  const [code, setCode] = useState('');
  const [useRecoveryCode, setUseRecoveryCode] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function submit() {
    if (busy) return;
    const trimmed = code.trim();
    if (trimmed.length === 0) {
      setError(useRecoveryCode ? '请输入恢复码。' : '请输入动态验证码。');
      return;
    }
    setBusy(true);
    setError(null);
    // 刻意不用 try/catch/finally：React Compiler 遇到 finally 子句会让整个组件
    // 脱靶（同 `account-password-section.tsx` 的约束），故用两参数 then 表达成败。
    void verifyLoginTotp(gatewayUrl, challengeToken, trimmed, { useRecoveryCode }).then(
      (tokens) => {
        setBusy(false);
        onSuccess(tokens);
      },
      (err: unknown) => {
        setBusy(false);
        setError(err instanceof Error ? err.message : '验证失败，请重试。');
      },
    );
  }

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <div className="login-card-header">
        <h2>两步验证</h2>
        <p>
          {useRecoveryCode
            ? '请输入你保存的其中一枚恢复码（每枚仅可使用一次）。'
            : '请输入验证器 App 中当前显示的 6 位动态验证码。'}
        </p>
      </div>

      {error && (
        <div className="login-error" role="alert">
          <span>{error}</span>
        </div>
      )}

      <div className="login-field">
        <label className="login-label" htmlFor="login-totp-code">
          {useRecoveryCode ? '恢复码' : '动态验证码'}
        </label>
        <div className="login-input-wrapper">
          <input
            id="login-totp-code"
            className="login-input"
            type="text"
            value={code}
            onChange={(event) => setCode(event.target.value)}
            autoFocus
            autoComplete="one-time-code"
            inputMode={useRecoveryCode ? 'text' : 'numeric'}
            spellCheck={false}
            placeholder={useRecoveryCode ? 'XXXXX-XXXXX' : '123456'}
            maxLength={useRecoveryCode ? 32 : 6}
            disabled={busy}
          />
        </div>
      </div>

      <button type="submit" disabled={busy} className="login-submit-btn">
        <span className="login-btn-shine" />
        {busy ? '验证中…' : '验证并登录'}
      </button>

      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          marginTop: 12,
        }}
      >
        <button
          type="button"
          className="login-advanced-toggle"
          onClick={() => {
            setUseRecoveryCode((value) => !value);
            setCode('');
            setError(null);
          }}
          disabled={busy}
        >
          {useRecoveryCode ? '改用动态验证码' : '使用恢复码'}
        </button>
        <button type="button" className="login-advanced-toggle" onClick={onCancel} disabled={busy}>
          返回上一步
        </button>
      </div>
    </form>
  );
}
