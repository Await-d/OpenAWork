import type { CSSProperties } from 'react';
import { useEffect, useState } from 'react';
import { isImeComposingKeyboardEvent } from '@openAwork/shared-ui';
import {
  beginTwoFactorSetup,
  disableTwoFactor,
  enableTwoFactor,
  getTwoFactorStatus,
  getTwoFactorTrustedSources,
  regenerateTwoFactorRecoveryCodes,
  setRemoteTwoFactorPolicy,
  setTwoFactorTrustedSources,
} from '@openAwork/web-client';
import type {
  TwoFactorStatus,
  TwoFactorTrustedSources,
  TotpSetupBundle,
} from '@openAwork/web-client';
import { useAuthStore } from '../../../stores/auth/auth.js';
import { logger } from '../../../utils/log/logger.js';
import { BP, BS, IS, SS, ST } from '../shared/settings-section-styles.js';

/**
 * 「安全与权限」→「两步验证」区块。
 *
 * 与 `account-password-section.tsx` 同一模式：只依赖普通登录态（JWT），Web 与
 * 桌面端通用。绑定流程（二维码 → 确认码 → 恢复码）刻意**内联在设置页**而不是
 * 跳去独立路由——它是一次性动作，跳走再回来会让「刚扫的二维码是不是还在有效期内」
 * 变成一个新问题。
 *
 * 三个必须让用户看见的事实（缺一个就会在真出事时卡住）：
 * 1. **恢复码只出现一次**，关掉就再也看不到，只能重新生成一批；
 * 2. **本机访问可以只凭密码关闭两步验证**，这是验证器与恢复码同时丢失时的最后出路；
 * 3. **远程访问策略**决定「未绑定时从非本机登录会不会被要求先绑定」。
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

const RECOVERY_GRID: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))',
  gap: 6,
  padding: '10px 12px',
  borderRadius: 8,
  border: '1px solid var(--border-default)',
  background: 'var(--bg-base)',
  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
  fontSize: 12,
  letterSpacing: '0.04em',
};

export function TwoFactorSection() {
  const gatewayUrl = useAuthStore((state) => state.gatewayUrl);
  const accessToken = useAuthStore((state) => state.accessToken);

  const [status, setStatus] = useState<TwoFactorStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // 绑定流程
  const [setupBundle, setSetupBundle] = useState<TotpSetupBundle | null>(null);
  const [setupCode, setSetupCode] = useState('');
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);

  // 关闭 / 重新生成恢复码都需要密码；非本机访问时关闭还需要一个第二因子
  const [pendingPassword, setPendingPassword] = useState('');
  const [pendingCode, setPendingCode] = useState('');
  const [pendingAction, setPendingAction] = useState<'disable' | 'regenerate' | null>(null);

  // 可信来源白名单（网关级配置）。`trustedAvailable` 为 false 时整块不渲染：
  // 接口对非主管理员返回 403，这一节本来就不属于普通账号的可见面。
  const [trusted, setTrusted] = useState<TwoFactorTrustedSources | null>(null);
  const [trustedAvailable, setTrustedAvailable] = useState(false);
  const [trustedDraft, setTrustedDraft] = useState('');
  const [trustedBusy, setTrustedBusy] = useState(false);

  useEffect(() => {
    if (!accessToken) return;
    let cancelled = false;
    void getTwoFactorStatus(gatewayUrl, accessToken).then(
      (next) => {
        if (!cancelled) setStatus(next);
      },
      (err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : '读取两步验证状态失败。');
      },
    );
    return () => {
      cancelled = true;
    };
  }, [accessToken, gatewayUrl]);

  useEffect(() => {
    if (!accessToken) return;
    let cancelled = false;
    void getTwoFactorTrustedSources(gatewayUrl, accessToken).then(
      (next) => {
        if (cancelled) return;
        setTrusted(next);
        setTrustedDraft(next.entries.join('\n'));
        setTrustedAvailable(true);
      },
      () => {
        // 403（非主管理员）或接口不可用时整块隐藏，不当作错误上报——
        // 这一节是网关级配置，普通账号本就不该看到。
        if (!cancelled) setTrustedAvailable(false);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [accessToken, gatewayUrl]);

  function refreshStatus() {
    if (!accessToken) return;
    void getTwoFactorStatus(gatewayUrl, accessToken).then(
      (next) => setStatus(next),
      (err: unknown) => setError(err instanceof Error ? err.message : '读取两步验证状态失败。'),
    );
  }

  function startSetup() {
    if (!accessToken || busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    void beginTwoFactorSetup(gatewayUrl, accessToken).then(
      (bundle) => {
        setBusy(false);
        setSetupBundle(bundle);
        setSetupCode('');
      },
      (err: unknown) => {
        setBusy(false);
        setError(err instanceof Error ? err.message : '获取绑定二维码失败。');
        logger.error('two_factor_setup_begin failed', err);
      },
    );
  }

  function confirmSetup() {
    if (!accessToken || busy) return;
    const trimmed = setupCode.trim();
    if (trimmed.length === 0) {
      setError('请输入验证器 App 中显示的 6 位动态验证码。');
      return;
    }
    setBusy(true);
    setError(null);
    void enableTwoFactor(gatewayUrl, accessToken, trimmed).then(
      (result) => {
        setBusy(false);
        setSetupBundle(null);
        setSetupCode('');
        setRecoveryCodes(result.recoveryCodes);
        setNotice('两步验证已启用。');
        refreshStatus();
      },
      (err: unknown) => {
        setBusy(false);
        setError(err instanceof Error ? err.message : '启用两步验证失败。');
        logger.error('two_factor_enable failed', err);
      },
    );
  }

  function submitPendingAction() {
    if (!accessToken || busy || pendingAction === null) return;
    if (pendingPassword.length === 0) {
      setError('请输入当前密码。');
      return;
    }
    setBusy(true);
    setError(null);
    if (pendingAction === 'disable') {
      void disableTwoFactor(
        gatewayUrl,
        accessToken,
        pendingPassword,
        pendingCode.length > 0 ? pendingCode : undefined,
      ).then(
        (result) => {
          setBusy(false);
          setPendingAction(null);
          setPendingPassword('');
          setPendingCode('');
          // 服务端关闭 2FA 时会**连带**把「远程访问强制绑定」置 0（否则用户刚关掉
          // 验证器，下一次远程登录立刻又被要求重新绑定，远程设备上根本走不完）。
          // 这里把两件事一起说清楚，避免用户以为还得再去关下面那个开关。
          setStatus((prev) =>
            prev === null
              ? prev
              : { ...prev, enabled: false, requireForRemote: result.requireForRemote },
          );
          setNotice(
            result.requireForRemote
              ? '两步验证已关闭。'
              : '两步验证已关闭；「远程访问强制绑定」也已一并关闭，远程登录不会再被要求重新绑定。',
          );
          refreshStatus();
        },
        (err: unknown) => {
          setBusy(false);
          setError(err instanceof Error ? err.message : '关闭两步验证失败。');
          logger.error('two_factor_disable failed', err);
        },
      );
      return;
    }
    void regenerateTwoFactorRecoveryCodes(gatewayUrl, accessToken, pendingPassword).then(
      (codes) => {
        setBusy(false);
        setPendingAction(null);
        setPendingPassword('');
        setRecoveryCodes(codes);
        setNotice('已生成新的恢复码，旧的立即作废。');
        refreshStatus();
      },
      (err: unknown) => {
        setBusy(false);
        setError(err instanceof Error ? err.message : '重新生成恢复码失败。');
        logger.error('two_factor_regenerate failed', err);
      },
    );
  }

  function toggleRemotePolicy(next: boolean) {
    if (!accessToken || busy || !status) return;
    setBusy(true);
    setError(null);
    void setRemoteTwoFactorPolicy(gatewayUrl, accessToken, next).then(
      (value) => {
        setBusy(false);
        setStatus({ ...status, requireForRemote: value });
        setNotice(value ? '已开启：非本机访问未绑定时需先绑定。' : '已关闭远程访问强制绑定。');
      },
      (err: unknown) => {
        setBusy(false);
        setError(err instanceof Error ? err.message : '保存远程访问策略失败。');
        logger.error('two_factor_remote_policy failed', err);
      },
    );
  }

  /**
   * 保存白名单。
   *
   * 按行拆分（用户习惯一行一个网段），空行自动丢弃。**有非法条目时服务端整体
   * 拒绝**并把不合法的几条写在错误文案里，所以这里不需要再做前端校验——
   * 前端算一套、后端算一套只会两边对不上。
   */
  function saveTrustedSources() {
    if (!accessToken || trustedBusy) return;
    const entries = trustedDraft
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    setTrustedBusy(true);
    setError(null);
    setNotice(null);
    void setTwoFactorTrustedSources(gatewayUrl, accessToken, entries).then(
      (next) => {
        setTrustedBusy(false);
        setTrusted(next);
        setTrustedDraft(next.entries.join('\n'));
        setNotice(
          next.entries.length === 0
            ? '可信来源白名单已清空：现在只信任本机访问。'
            : `已保存 ${next.entries.length} 条可信来源。`,
        );
        // 必须重拉状态：`isTrustedSource` 是服务端按「当前来源 + 新白名单」算的，
        // 不重拉就会继续显示保存前的结论（把本机自己加进/移出白名单时最明显）。
        refreshStatus();
      },
      (err: unknown) => {
        setTrustedBusy(false);
        setError(err instanceof Error ? err.message : '保存可信来源白名单失败。');
        logger.error('two_factor_trusted_sources failed', err);
      },
    );
  }

  const enabled = status?.enabled === true;

  return (
    <section style={SS}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <h3 style={ST}>两步验证</h3>
        <div style={{ fontSize: 13, color: 'var(--fg-default)', lineHeight: 1.6 }}>
          启用后，登录除密码外还需输入验证器 App（Google Authenticator / 1Password / Microsoft
          Authenticator 等）中的 6 位动态验证码。这能挡住「密码已泄漏但攻击者没有你的
          设备」这一类最常见的情况。
        </div>
      </div>

      {error ? (
        <div
          role="alert"
          style={{
            ...NOTICE_BASE,
            border: '1px solid color-mix(in srgb, var(--danger) 35%, transparent)',
            background: 'color-mix(in srgb, var(--danger) 8%, transparent)',
            color: 'var(--danger)',
          }}
        >
          {error}
        </div>
      ) : null}

      {notice ? (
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
          {notice}
        </div>
      ) : null}

      {/* ── 恢复码展示（绑定成功 / 重新生成后） ── */}
      {recoveryCodes !== null ? (
        <div
          style={{
            borderRadius: 12,
            border: '1px solid color-mix(in srgb, var(--accent) 32%, var(--border-default))',
            background: 'var(--bg-overlay)',
            padding: '12px 14px',
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
          }}
        >
          <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--fg-strong)' }}>
            请立即保存这 10 枚恢复码
          </div>
          <div style={RECOVERY_GRID}>
            {recoveryCodes.map((item) => (
              <span key={item}>{item}</span>
            ))}
          </div>
          <div style={{ fontSize: 11, color: 'var(--fg-muted)', lineHeight: 1.6 }}>
            每枚只能使用一次，用于验证器丢失时登录。关闭此卡片后将无法再次查看。
          </div>
          <div>
            <button type="button" style={BS} onClick={() => setRecoveryCodes(null)}>
              我已保存
            </button>
          </div>
        </div>
      ) : null}

      {/* ── 绑定流程 ── */}
      {setupBundle !== null ? (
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
          <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', alignItems: 'flex-start' }}>
            <div
              style={{
                background: '#ffffff',
                borderRadius: 8,
                padding: 8,
                display: 'flex',
                justifyContent: 'center',
              }}
            >
              <img
                src={setupBundle.qrDataUrl}
                alt="两步验证绑定二维码"
                width={180}
                height={180}
                style={{ display: 'block' }}
              />
            </div>
            <div
              style={{ flex: 1, minWidth: 220, display: 'flex', flexDirection: 'column', gap: 8 }}
            >
              <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <span style={FIELD_LABEL}>无法扫码？手动输入此密钥</span>
                <input
                  style={IS}
                  type="text"
                  readOnly
                  value={setupBundle.secret}
                  aria-label="两步验证密钥"
                  onFocus={(event) => event.currentTarget.select()}
                />
              </label>
              <span style={{ fontSize: 10, color: 'var(--fg-muted)' }}>
                算法 SHA1 · 6 位 · 30 秒
              </span>
              <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <span style={FIELD_LABEL}>输入 App 中显示的 6 位验证码</span>
                <input
                  style={IS}
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  placeholder="123456"
                  maxLength={6}
                  value={setupCode}
                  disabled={busy}
                  aria-label="确认动态验证码"
                  onChange={(event) => setSetupCode(event.target.value)}
                  onKeyDown={(event) => {
                    if (isImeComposingKeyboardEvent(event)) return;
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      confirmSetup();
                    }
                  }}
                />
              </label>
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button
              type="button"
              style={{ ...BP, opacity: busy ? 0.4 : 1 }}
              disabled={busy}
              onClick={confirmSetup}
            >
              {busy ? '提交中…' : '确认并启用'}
            </button>
            <button
              type="button"
              style={BS}
              disabled={busy}
              onClick={() => {
                setSetupBundle(null);
                setSetupCode('');
              }}
            >
              取消
            </button>
          </div>
        </div>
      ) : null}

      {/* ── 状态与操作入口 ── */}
      {status === null ? (
        <div style={{ fontSize: 12, color: 'var(--fg-muted)' }}>正在读取状态…</div>
      ) : (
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
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span
              style={{
                fontSize: 12,
                fontWeight: 700,
                color: enabled ? 'var(--accent)' : 'var(--fg-muted)',
              }}
            >
              {enabled ? '已启用' : '未启用'}
            </span>
            {enabled ? (
              <span style={{ fontSize: 11, color: 'var(--fg-muted)' }}>
                剩余恢复码 {status.recoveryCodesRemaining} 枚
              </span>
            ) : null}
            {status.pendingSetup && !enabled ? (
              <span style={{ fontSize: 11, color: 'var(--warning)' }}>
                存在一次未确认的绑定（可重新开始覆盖）
              </span>
            ) : null}
          </div>

          {!enabled && setupBundle === null ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <button
                type="button"
                style={{ ...BP, opacity: busy ? 0.4 : 1 }}
                disabled={busy}
                onClick={startSetup}
              >
                {busy ? '准备中…' : '启用两步验证'}
              </button>
              <span style={{ fontSize: 10, color: 'var(--fg-muted)' }}>
                需要验证器 App；启用后会一次性给出 10 枚恢复码。
              </span>
            </div>
          ) : null}

          {enabled ? (
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button
                type="button"
                style={BS}
                disabled={busy}
                onClick={() => {
                  setPendingAction('regenerate');
                  setPendingPassword('');
                  setPendingCode('');
                  setError(null);
                }}
              >
                重新生成恢复码
              </button>
              <button
                type="button"
                style={BS}
                disabled={busy}
                onClick={() => {
                  setPendingAction('disable');
                  setPendingPassword('');
                  setPendingCode('');
                  setError(null);
                }}
              >
                关闭两步验证
              </button>
            </div>
          ) : null}

          {pendingAction !== null ? (
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
                paddingTop: 8,
                borderTop: '1px solid var(--border-subtle)',
              }}
            >
              <div style={{ fontSize: 11, color: 'var(--fg-muted)', lineHeight: 1.6 }}>
                {pendingAction === 'disable'
                  ? status.isTrustedSource
                    ? '当前来源被信任（本机或白名单）：只需输入密码即可关闭。'
                    : '当前不是本机访问：除密码外还需输入一枚动态验证码或恢复码。'
                  : '重新生成会立即作废现有全部恢复码。'}
              </div>
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
                  gap: 10,
                }}
              >
                <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <span style={FIELD_LABEL}>当前密码</span>
                  <input
                    style={IS}
                    type="password"
                    autoComplete="current-password"
                    value={pendingPassword}
                    disabled={busy}
                    aria-label="当前密码"
                    onChange={(event) => setPendingPassword(event.target.value)}
                  />
                </label>
                {pendingAction === 'disable' && !status.isTrustedSource ? (
                  <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <span style={FIELD_LABEL}>动态验证码或恢复码</span>
                    <input
                      style={IS}
                      type="text"
                      autoComplete="one-time-code"
                      value={pendingCode}
                      disabled={busy}
                      aria-label="动态验证码或恢复码"
                      onChange={(event) => setPendingCode(event.target.value)}
                    />
                  </label>
                ) : null}
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  type="button"
                  style={{ ...BP, opacity: busy ? 0.4 : 1 }}
                  disabled={busy}
                  onClick={submitPendingAction}
                >
                  {busy ? '提交中…' : pendingAction === 'disable' ? '确认关闭' : '确认重新生成'}
                </button>
                <button
                  type="button"
                  style={BS}
                  disabled={busy}
                  onClick={() => {
                    setPendingAction(null);
                    setPendingPassword('');
                    setPendingCode('');
                  }}
                >
                  取消
                </button>
              </div>
            </div>
          ) : null}
        </div>
      )}

      {/* ── 远程访问策略 ── */}
      {status !== null ? (
        <div
          style={{
            borderRadius: 12,
            border: '1px solid var(--border-default)',
            background: 'var(--bg-overlay)',
            padding: '12px 14px',
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
          }}
        >
          <label
            style={{
              display: 'flex',
              alignItems: 'flex-start',
              gap: 8,
              cursor: busy ? 'default' : 'pointer',
            }}
          >
            <input
              type="checkbox"
              checked={status.requireForRemote}
              disabled={busy}
              onChange={(event) => toggleRemotePolicy(event.target.checked)}
              style={{ marginTop: 2 }}
            />
            <span style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
              <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--fg-strong)' }}>
                非本机访问时要求先绑定两步验证
              </span>
              <span style={{ fontSize: 11, color: 'var(--fg-muted)', lineHeight: 1.6 }}>
                开启后，从其它设备或其它 IP 登录且账号尚未绑定时，会先被引导完成绑定才能进入。
                已绑定账号从非可信来源登录时要求动态码，与该开关无关；本机或可信白名单来源免动态码。
              </span>
            </span>
          </label>
          <span style={{ fontSize: 10, color: 'var(--fg-muted)' }}>
            {status.isLocal
              ? '当前是本机访问，因此本次登录未触发远程策略。'
              : status.isTrustedSource
                ? '当前来源在网关可信白名单内，因此本次登录未触发远程策略。'
                : '当前不是本机访问。'}
          </span>
        </div>
      ) : null}

      {/* ── 可信来源白名单 ── */}
      {trustedAvailable ? (
        <div
          style={{
            borderRadius: 12,
            border: '1px solid var(--border-default)',
            background: 'var(--bg-overlay)',
            padding: '12px 14px',
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
          }}
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--fg-strong)' }}>
              可信来源白名单
            </span>
            <span style={{ fontSize: 11, color: 'var(--fg-muted)', lineHeight: 1.6 }}>
              命中这些地址的访问被<strong>视同本机</strong>
              ：登录不再要求动态验证码（已启用两步验证时也一样），
              关闭两步验证也不再要求验证码。每行一条，支持网段（192.168.1.0/24）或单个地址
              （10.0.0.5）；留空表示只信任本机。只填自己控制的内网网段。
            </span>
          </div>
          <textarea
            value={trustedDraft}
            disabled={trustedBusy}
            rows={4}
            spellCheck={false}
            aria-label="可信来源白名单"
            placeholder={'192.168.1.0/24\n10.0.0.5'}
            onChange={(event) => setTrustedDraft(event.target.value)}
            style={{
              ...IS,
              minHeight: 84,
              resize: 'vertical',
              fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
              fontSize: 12,
              lineHeight: 1.6,
            }}
          />
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <button
              type="button"
              style={{ ...BP, opacity: trustedBusy ? 0.4 : 1 }}
              disabled={trustedBusy}
              onClick={saveTrustedSources}
            >
              {trustedBusy ? '保存中…' : '保存白名单'}
            </button>
            <button
              type="button"
              style={BS}
              disabled={trustedBusy}
              onClick={() => setTrustedDraft('')}
            >
              清空输入
            </button>
            <span style={{ fontSize: 10, color: 'var(--fg-muted)' }}>
              {trusted !== null && trusted.entries.length > 0
                ? `当前生效 ${trusted.entries.length} 条`
                : '当前未配置（只信任本机）'}
            </span>
          </div>
          {trusted !== null && trusted.invalid.length > 0 ? (
            <div
              role="alert"
              style={{
                ...NOTICE_BASE,
                border: '1px solid color-mix(in srgb, var(--danger) 35%, transparent)',
                background: 'color-mix(in srgb, var(--danger) 8%, transparent)',
                color: 'var(--danger)',
              }}
            >
              库里存在无法解析的条目（不参与匹配）：{trusted.invalid.join('、')}
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
