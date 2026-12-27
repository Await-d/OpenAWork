import { useCallback, useMemo, useState, type CSSProperties, type ReactElement } from 'react';
import {
  createBrowserLiveClient,
  createDesktopAutomationClient,
  type DesktopAutomationStatus,
} from '@openAwork/web-client';
import { InstallBrowserProgress } from '../../../components/chat/misc/browser/InstallBrowserProgress.js';
import { useBrowserInstall } from '../../../components/chat/misc/browser/hooks/use-browser-install.js';

interface DesktopAutomationPluginPanelProps {
  gatewayUrl: string;
  token: string | null;
  pluginEnabled: boolean;
  saving: boolean;
}

type ProbeOutcome = { ok: true; status: DesktopAutomationStatus } | { ok: false; error: string };

const CARD_STYLE: CSSProperties = {
  background: 'var(--bg-overlay)',
  border: '1px solid var(--border-subtle)',
  borderRadius: 12,
  display: 'grid',
  gap: 12,
  padding: '12px 14px',
};

const BUTTON_STYLE: CSSProperties = {
  alignSelf: 'flex-start',
  background: 'var(--accent)',
  border: '1px solid var(--accent-border)',
  borderRadius: 8,
  color: '#fff',
  cursor: 'pointer',
  fontSize: 12,
  fontWeight: 600,
  padding: '6px 12px',
};

const CHECK_ROW_STYLE: CSSProperties = {
  alignItems: 'center',
  display: 'flex',
  fontSize: 11,
  gap: 8,
  lineHeight: 1.6,
};

async function probeDesktopAutomationStatus(
  gatewayUrl: string,
  token: string,
): Promise<ProbeOutcome> {
  try {
    const status = await createDesktopAutomationClient(gatewayUrl).getStatus(token);
    return { ok: true, status };
  } catch (error) {
    const message = error instanceof Error ? error.message.trim() : '';
    return { ok: false, error: message.length > 0 ? message : '检测失败，请稍后重试。' };
  }
}

function describeBrowserReason(reason: string | undefined): string {
  switch (reason) {
    case 'browser-missing':
      return '未检测到可用 Chromium。请安装 Google Chrome / Microsoft Edge，或在网关机器执行 npx playwright install chromium。';
    case 'browser-outdated':
      return '托管浏览器版本与当前 Playwright 不匹配，请执行 npx playwright install chromium 重新安装。';
    case 'probe-failed':
      return '浏览器检测失败，请稍后重试或确认 Playwright 浏览器安装完整。';
    default:
      return '未检测到可用浏览器，请确认网关机器已安装 Chrome / Edge 或 Playwright Chromium。';
  }
}

export function DesktopAutomationPluginPanel({
  gatewayUrl,
  token,
  pluginEnabled,
  saving,
}: DesktopAutomationPluginPanelProps): ReactElement {
  const [probing, setProbing] = useState(false);
  const [result, setResult] = useState<DesktopAutomationStatus | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleProbe = useCallback(() => {
    if (!token) {
      setError('未登录，无法检测运行环境。');
      return;
    }
    setProbing(true);
    setError(null);
    void probeDesktopAutomationStatus(gatewayUrl, token).then((outcome) => {
      setProbing(false);
      if (outcome.ok) {
        setResult(outcome.status);
        return;
      }
      setError(outcome.error);
    });
  }, [gatewayUrl, token]);

  const effectivePluginEnabled = result?.pluginEnabled ?? pluginEnabled;
  const browser = result?.browser ?? result?.liveView;
  const browserAvailable = browser?.available === true;
  const supported = result
    ? (result.supported ?? (effectivePluginEnabled && browserAvailable))
    : false;
  const browserDetail = browserAvailable
    ? `可用${browser?.engine ? `（${browser.engine}）` : ''}`
    : '不可用';

  const browserLiveClient = useMemo(() => createBrowserLiveClient(gatewayUrl), [gatewayUrl]);
  const install = useBrowserInstall({
    installable: browser?.available === false && browser.installable === true,
    client: token ? browserLiveClient : null,
    token,
    onInstalled: handleProbe,
  });

  const checks = result
    ? [
        {
          label: '插件开关',
          ok: effectivePluginEnabled,
          detail: effectivePluginEnabled ? '已开启' : '未开启',
        },
        {
          label: '浏览器',
          ok: browserAvailable,
          detail: browserDetail,
        },
      ]
    : [];

  const hints: string[] = [];
  if (result && !supported) {
    if (!effectivePluginEnabled) {
      hints.push('请先打开上方「浏览器自动化」插件开关。');
    }
    if (!browserAvailable) {
      hints.push(
        browser?.installable === true
          ? '检测到浏览器缺失或版本不匹配，可点击下方「安装调试浏览器」一键安装。'
          : describeBrowserReason(browser?.reason),
      );
    }
  }

  const buttonDisabled = probing || saving || !token;

  return (
    <section style={CARD_STYLE}>
      <div>
        <h3 style={{ color: 'var(--fg-strong)', fontSize: 12, fontWeight: 700, margin: 0 }}>
          运行环境检测
        </h3>
        <p style={{ color: 'var(--fg-muted)', fontSize: 11, lineHeight: 1.5, margin: '2px 0 0' }}>
          检测插件开关与浏览器是否满足 desktop_automation 的使用条件。
        </p>
      </div>

      <button
        type="button"
        onClick={handleProbe}
        disabled={buttonDisabled}
        style={{
          ...BUTTON_STYLE,
          cursor: buttonDisabled ? 'not-allowed' : 'pointer',
          opacity: buttonDisabled ? 0.6 : 1,
        }}
      >
        {probing ? '检测中…' : saving ? '保存中…' : result ? '重新检测' : '检测环境'}
      </button>

      {error ? (
        <div role="alert" style={{ color: 'var(--danger)', fontSize: 11, lineHeight: 1.6 }}>
          {error}
        </div>
      ) : null}

      {result ? (
        <div aria-live="polite" style={{ display: 'grid', gap: 8 }}>
          <div style={{ alignItems: 'center', display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            <span
              style={{
                background: supported
                  ? 'color-mix(in srgb, var(--success) 15%, transparent)'
                  : 'color-mix(in srgb, var(--danger) 15%, transparent)',
                border: `1px solid ${supported ? 'color-mix(in srgb, var(--success) 35%, transparent)' : 'color-mix(in srgb, var(--danger) 35%, transparent)'}`,
                borderRadius: 9999,
                color: supported ? 'var(--success)' : 'var(--danger)',
                fontSize: 11,
                fontWeight: 600,
                padding: '2px 8px',
              }}
            >
              {supported ? '支持使用' : '暂不支持'}
            </span>
            {browserAvailable && browser?.executablePath ? (
              <span
                style={{
                  color: 'var(--fg-muted)',
                  fontFamily: "'JetBrains Mono', 'Fira Code', ui-monospace, monospace",
                  fontSize: 10,
                  overflowWrap: 'anywhere',
                }}
              >
                {browser.executablePath}
              </span>
            ) : null}
          </div>

          <div style={{ display: 'grid', gap: 4 }}>
            {checks.map((check) => (
              <div key={check.label} style={CHECK_ROW_STYLE}>
                <span
                  aria-hidden
                  style={{
                    background: check.ok ? 'var(--success)' : 'var(--danger)',
                    borderRadius: '50%',
                    flexShrink: 0,
                    height: 7,
                    width: 7,
                  }}
                />
                <span style={{ color: 'var(--fg-default)' }}>{check.label}：</span>
                <span style={{ color: check.ok ? 'var(--success)' : 'var(--danger)' }}>
                  {check.detail}
                </span>
              </div>
            ))}
          </div>

          {hints.length > 0 ? (
            <ul
              style={{
                color: 'var(--fg-muted)',
                display: 'grid',
                fontSize: 11,
                gap: 2,
                lineHeight: 1.6,
                margin: 0,
                paddingLeft: 18,
              }}
            >
              {hints.map((hint) => (
                <li key={hint}>{hint}</li>
              ))}
            </ul>
          ) : null}

          {install.canInstall ? (
            <div style={{ display: 'grid', gap: 4 }}>
              <div style={{ color: 'var(--fg-muted)', fontSize: 11, lineHeight: 1.6 }}>
                一键安装会下载 Playwright Chromium 到网关机器。
              </div>
              <InstallBrowserProgress controller={install} />
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
