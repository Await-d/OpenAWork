/**
 * 内置浏览器的内容区：CDP 实时画面、Tauri 原生 webview 的加载 / 错误占位，或 iframe
 * 预览（就绪状态条 + iframe + 跨域提示）。
 *
 * 三个分支的优先级是有意的：**CDP 实时画面优先于原生表面**。实时引擎可用时内容区由
 * 网关侧那份页面接管，窗口里看到的、控制台采集的、拾取到的都是同一份 DOM；原生
 * webview / iframe 只在没有实时引擎、或用户显式切到原生渲染时兜底。反过来（原生优先）
 * 会让桌面端出现「画面是这个页面、采集是另一个页面」的分裂——两者不共享 cookie 与
 * 登录态，日志和拾取结果对不上眼前看到的内容。
 *
 * 页面就绪探测与"iframe 已加载 URL"标记跟内容区强相关，因此一并收在这里由本
 * 组件持有；宿主只提供 URL、刷新信号与日志上报回调。
 */

import { memo, useEffect, useRef, type ReactNode, type RefObject } from 'react';
import { BrowserReadinessBar } from '../BrowserReadinessBar.js';
import { injectConsoleProxy } from '../console-proxy.js';
import { isLocalhostUrl } from '../browser-storage.js';
import { resolveDevicePreset } from '../device-presets.js';
import { usePageReadiness } from '../use-page-readiness.js';
import type { ConsoleEntry } from '../browser-console-types.js';
import { CdpLiveEngine } from './cdp-live-engine.js';
import type { BrowserLiveSession } from '../hooks/use-browser-live-session.js';

interface BrowserContentAreaProps {
  containerRef: RefObject<HTMLDivElement | null>;
  isTauri: boolean;
  webviewReady: boolean;
  webviewError: string | null;
  activeUrl: string;
  iframeRef: RefObject<HTMLIFrameElement | null>;
  activeTabId: string;
  refreshKey: number;
  /**
   * 预览作用域（当前 workspace 路径）：并入 iframe 的 key。
   * BuiltInBrowser 的 tabs 是 keep-alive 的内存状态，仅靠 tabId 无法区分「不同工作区
   * 下碰巧同 id 的 tab」，跨工作区切换时若不换 key，旧工作区的画面会留在 iframe 里。
   */
  frameScopeKey: string;
  hidden: boolean;
  appendLogToActiveTab: (entry: ConsoleEntry) => void;
  consoleOpen: boolean;
  onRefreshRequested: () => void;
  /** CDP 实时引擎可用且支持 screencast：接管内容区（iframe 保留为回退）。 */
  liveActive: boolean;
  liveSession: BrowserLiveSession | null;
  /** CDP 实时引擎是否可用（与是否 screencast 无关）：可用时跨域页面同样由 CDP 采集日志。 */
  liveAvailable: boolean;
  /** 预览页内 Alt/⌘+← 触发的后退：由宿主按当前标签自己的历史导航。 */
  onGoBack: () => void;
  /** 预览页内 Alt/⌘+→ 触发的前进：由宿主按当前标签自己的历史导航。 */
  onGoForward: () => void;
  pickArmed: boolean;
  onPickConsumed: () => void;
  /** 拾取被 Esc 取消：宿主解除武装。 */
  onPickCancel: () => void;
  /** 拾取意图（composer 引用 / 检查器取完整样式）；缺省 composer。 */
  pickIntent?: 'composer' | 'styles';
  /** 拾取坐标上报：宿主记录后供检查器复用。 */
  onPickPoint?: (point: { x: number; y: number }) => void;
  /** 设备预设 id：iframe 回退分支按它给容器定尺寸（自适应 = 铺满面板）。 */
  devicePresetId: string;
  /** 画质档位 id：只影响实时画面（iframe 分支由浏览器自己合成，无所谓）。 */
  qualityPresetId: string;
  /** 纯前端缩放档位（1 = 100%）。 */
  zoom: number;
  /** 实时画面持续低帧率时，用户可一键切到原生渲染（iframe）。 */
  onRequestNativeRender?: () => void;
  /** 页面代次门槛（与控制台 / 网络的事件过滤共用同一份）。 */
  minGenerationRef?: RefObject<number | null>;
  /**
   * 新标签页（占位地址）用开始页顶替白板。
   *
   * 传 `undefined` 表示当前地址是真实页面。开始页绝对定位铺满内容区，
   * 底层 iframe / 实时画面保持挂载（切回真实页面时不必重建）。
   */
  startPage?: ReactNode;
}

/**
 * 往 iframe 注入控制台代理；跨域等异常返回 false（由调用方补一条日志）。
 *
 * 必须留在模块级：try 内的 `?.` 是值块，会让编译器报
 * "Support value blocks ... within a try/catch statement" 并放弃优化整个组件（实测）。
 */
function injectConsoleProxyOnce(iframe: HTMLIFrameElement | null): boolean {
  try {
    const iframeWindow = iframe?.contentWindow;
    if (iframeWindow) {
      injectConsoleProxy(iframeWindow);
    }
    return true;
  } catch {
    return false;
  }
}

export const BrowserContentArea = memo(function BrowserContentArea({
  containerRef,
  isTauri,
  webviewReady,
  webviewError,
  activeUrl,
  iframeRef,
  activeTabId,
  refreshKey,
  frameScopeKey,
  hidden,
  appendLogToActiveTab,
  consoleOpen,
  onRefreshRequested,
  liveActive,
  liveSession,
  liveAvailable,
  onGoBack,
  onGoForward,
  pickArmed,
  onPickConsumed,
  onPickCancel,
  pickIntent,
  onPickPoint,
  devicePresetId,
  qualityPresetId,
  zoom,
  onRequestNativeRender,
  minGenerationRef,
  startPage,
}: BrowserContentAreaProps) {
  /**
   * 记录"iframe 已经成功加载过哪个 URL"。页面就绪探测成功后据此判断
   * 是否需要重新加载：只有当当前 URL 从没加载成功过（典型的"服务还没
   * 起来就先加载了"）才刷新，正常情况不会多打一次请求。
   */
  const iframeLoadedUrlRef = useRef<string | null>(null);

  // ── 页面就绪探测 ────────────────────────────────────────────────────
  // dev server 从启动到开始监听端口有几秒空窗，这段时间加载必然是错误页。
  // 这里主动探活，就绪后如果当前 URL 还没加载成功过就自动重载一次，
  // 用户不必再手动刷新；探测期间顶部状态条给出明确反馈。
  // Tauri 原生 webview 由宿主管理加载，不参与探测；实时引擎接管时 iframe 不渲染，
  // 探测也没有意义。
  const pageReadiness = usePageReadiness({
    url: activeUrl,
    enabled: !isTauri && !liveActive,
    onReady: () => {
      if (iframeLoadedUrlRef.current === activeUrl) return;
      onRefreshRequested();
    },
  });

  // URL 变化时重置"已加载"标记，让新地址重新走一次就绪判断。
  useEffect(() => {
    iframeLoadedUrlRef.current = null;
  }, [activeUrl]);

  // iframe 回退分支没有 UA 覆写能力：设备预设只体现为容器尺寸 + 纯前端缩放。
  const preset = resolveDevicePreset(devicePresetId);
  const deviceViewport =
    preset !== null && preset.width > 0 && preset.height > 0
      ? { width: preset.width, height: preset.height }
      : null;

  return (
    <div
      ref={containerRef}
      style={{
        flex: 1,
        minHeight: 0,
        position: 'relative',
        overflow: 'hidden',
      }}
    >
      {liveActive && liveSession !== null ? (
        <CdpLiveEngine
          session={liveSession}
          url={activeUrl}
          tabId={activeTabId}
          scopeKey={frameScopeKey}
          hidden={hidden}
          pickArmed={pickArmed}
          onPickConsumed={onPickConsumed}
          onPickCancel={onPickCancel}
          pickIntent={pickIntent}
          onPickPoint={onPickPoint}
          refreshKey={refreshKey}
          onGoBack={onGoBack}
          onGoForward={onGoForward}
          devicePresetId={devicePresetId}
          qualityPresetId={qualityPresetId}
          zoom={zoom}
          {...(onRequestNativeRender !== undefined ? { onRequestNativeRender } : {})}
          {...(minGenerationRef !== undefined ? { minGenerationRef } : {})}
        />
      ) : isTauri ? (
        <>
          {!webviewReady && !webviewError && (
            <div
              style={{
                position: 'absolute',
                inset: 0,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: 'var(--fg-muted)',
                fontSize: 12,
              }}
            >
              正在加载 Webview…
            </div>
          )}
          {webviewError && (
            <div
              style={{
                position: 'absolute',
                inset: 0,
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 8,
                padding: 16,
                color: 'var(--fg-muted)',
                fontSize: 11,
                textAlign: 'center',
              }}
            >
              <span style={{ color: 'var(--danger)', fontWeight: 600 }}>Webview 创建失败</span>
              <span style={{ maxWidth: 260, wordBreak: 'break-word' }}>{webviewError}</span>
            </div>
          )}
        </>
      ) : (
        <>
          <BrowserReadinessBar
            state={pageReadiness.state}
            attempt={pageReadiness.attempt}
            nextRetryInMs={pageReadiness.nextRetryInMs}
            url={activeUrl}
            onRetry={pageReadiness.retry}
          />
          <div
            style={{
              position: 'absolute',
              inset: 0,
              display: 'flex',
              overflow: 'auto',
              scrollbarWidth: 'thin',
            }}
          >
            <div
              data-testid="browser-iframe-stage"
              style={{
                margin: 'auto',
                flexShrink: 0,
                width: deviceViewport?.width ?? '100%',
                height: deviceViewport?.height ?? '100%',
                transform: zoom === 1 ? undefined : `scale(${zoom})`,
                transformOrigin: 'center',
                display: hidden ? 'none' : undefined,
              }}
            >
              <iframe
                ref={iframeRef}
                key={`${frameScopeKey}-${activeTabId}-${refreshKey}`}
                src={activeUrl}
                title="内置浏览器"
                sandbox="allow-same-origin allow-scripts allow-popups allow-forms allow-popups-to-escape-sandbox"
                referrerPolicy="no-referrer"
                allow="clipboard-read; clipboard-write"
                style={{
                  width: '100%',
                  height: '100%',
                  border: 'none',
                  display: 'block',
                }}
                onLoad={() => {
                  iframeLoadedUrlRef.current = activeUrl;
                  // 注入（含 try/catch 与 `?.`）下沉到模块级 `injectConsoleProxyOnce`。
                  if (!injectConsoleProxyOnce(iframeRef.current)) {
                    appendLogToActiveTab({
                      id: `${Date.now()}-info`,
                      level: 'info',
                      message: liveAvailable
                        ? `页面已加载: ${activeUrl}（控制台与网络由网关侧实时引擎采集）`
                        : `页面已加载: ${activeUrl}（跨域页面无法捕获控制台输出）`,
                      timestamp: Date.now(),
                    });
                  }
                }}
                onError={() => {
                  appendLogToActiveTab({
                    id: `${Date.now()}-err`,
                    level: 'error',
                    message: `无法加载: ${activeUrl}`,
                    timestamp: Date.now(),
                  });
                }}
              />
            </div>
          </div>
          {activeUrl && !isLocalhostUrl(activeUrl) && !consoleOpen && startPage === undefined && (
            <div
              style={{
                position: 'absolute',
                bottom: 8,
                left: 8,
                right: 8,
                padding: '6px 10px',
                borderRadius: 6,
                background: 'color-mix(in oklch, var(--bg-overlay) 95%, var(--warning) 5%)',
                border: '1px solid color-mix(in oklch, var(--warning) 30%, var(--border-default))',
                fontSize: 10,
                color: 'var(--fg-default)',
                pointerEvents: 'none',
                opacity: 0.9,
              }}
            >
              💡 提示：大多数外部网站禁止在 iframe
              中加载。本地开发服务器（localhost）可正常预览，外部站点请用「在系统浏览器中打开」。
            </div>
          )}
        </>
      )}
      {startPage !== undefined && (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            zIndex: 2,
            display: 'flex',
            minWidth: 0,
            minHeight: 0,
          }}
        >
          {startPage}
        </div>
      )}
    </div>
  );
});
