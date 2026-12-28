import { useEffect } from 'react';
import { usePageActivation } from '../../../components/common/routing/CachedRouteOutlet.js';
import { BuiltInBrowser } from '../../../components/chat/misc/BuiltInBrowser.js';
import { BrowserPreviewStartPage } from '../../../components/chat/misc/browser/BrowserPreviewStartPage.js';
import { requestBrowserOpen } from '../../../components/chat/misc/browser/browser-open-request.js';
import { useUIStateStore } from '../../../stores/ui/uiState.js';
import {
  resolveBrowserPreviewScopeKey,
  resolveChatUiWorkspaceScope,
} from '../hooks/use-chat-ui-state.js';
import './FusionSessionSidePanel.css';

export interface FusionBrowserTabProps {
  readonly currentSessionId: string | null;
  readonly effectiveWorkingDirectory: string | null;
}

/**
 * 停靠侧面板里的「浏览器预览」tab。
 *
 * 单一浏览器互斥：`BuiltInBrowser` 内部持有网关实时会话（WebSocket），同一用户
 * 同一时刻只能有一条连接，因此全应用同一时刻最多只允许挂载一个
 * `BuiltInBrowser` 实例。互斥闸门就落在本组件：挂载即通过
 * `browserPreviewSurface = 'dock'` 声明所有权，卸载（切走 tab / 关闭停靠面板 /
 * 编辑器全屏）时归还 `'editor'`；`EditorBrowserWorkspace` 读取同一标记，在停靠
 * 面板持有浏览器期间不挂载自己的浏览器实例。
 *
 * 没有预览地址时展示与浏览器新标签页同一份开始页（`BrowserPreviewStartPage`）：
 * 输入框就是「填入地址」的入口，下面的快捷入口来自书签与该会话上次的标签历史。
 */
export function FusionBrowserTab({
  currentSessionId,
  effectiveWorkingDirectory,
}: FusionBrowserTabProps) {
  const workspaceScope = resolveChatUiWorkspaceScope(effectiveWorkingDirectory, currentSessionId);
  const browserScopeKey = resolveBrowserPreviewScopeKey(currentSessionId);
  const browserPreviewUrlBySession = useUIStateStore((s) => s.browserPreviewUrlBySession);
  const setBrowserPreviewUrlForSession = useUIStateStore((s) => s.setBrowserPreviewUrlForSession);
  const browserPreviewSurface = useUIStateStore((s) => s.browserPreviewSurface);
  const setBrowserPreviewSurface = useUIStateStore((s) => s.setBrowserPreviewSurface);
  const pageActive = usePageActivation();

  useEffect(() => {
    // 非活动缓存页不占用浏览器宿主面：Chat 被 CachedRouteOutlet 缓存时组件不卸载，
    // 若仍持有 'dock'，切到 Team 后团队页浏览器实例会拿不到宿主面。
    if (!pageActive) return;
    setBrowserPreviewSurface('dock');
    return () => {
      setBrowserPreviewSurface('editor');
    };
  }, [pageActive, setBrowserPreviewSurface]);

  const browserPreviewUrl = browserPreviewUrlBySession[browserScopeKey] ?? null;
  const ownsBrowserSurface = browserPreviewSurface === 'dock';

  // 预览宿主是 keep-alive 的，不会因为切 tab 而卸载；没有这个出口时用户只能靠
  // 换地址绕开，清空当前预览（回到开始页）是唯一能主动收掉它的动作。
  const handleClosePreview = () => {
    setBrowserPreviewUrlForSession(browserScopeKey, null);
  };

  /**
   * 空态提交地址。
   *
   * 必须**同时**写地址桶并下发一次性打开请求：地址桶只表达「这个会话的预览
   * 入口」，而 `BuiltInBrowser` 挂载时会优先恢复 localStorage 里的旧标签（并按设计
   * 忽略与恢复地址不同的 `previewUrl`，否则刷新会把页面内导航撤销）。缺了这条请求，
   * 只要该会话以前访问过任何地址，用户在这里输入的新地址就会被旧标签静默
   * 顶掉——现场表现正是「输入什么都被重定向回上次那个页面」。
   *
   * 与 `/open <url>` 走的是同一条通道（`useOpenFusionBrowserPreview`），语义一致。
   */
  const handleStartPageSubmit = (url: string) => {
    setBrowserPreviewUrlForSession(browserScopeKey, url);
    requestBrowserOpen(browserScopeKey, url, 'currentTab');
  };

  return (
    <div className="fusion-side-panel__scroll">
      {browserPreviewUrl !== null ? (
        ownsBrowserSurface ? (
          <div className="fusion-side-panel__browser-wrap">
            <div className="fusion-side-panel__browser-bar">
              <button
                type="button"
                className="fusion-side-panel__ghost-button"
                onClick={handleClosePreview}
              >
                关闭预览
              </button>
            </div>
            <div className="fusion-side-panel__browser-host" data-testid="fusion-browser-tab-host">
              <BuiltInBrowser
                previewUrl={browserPreviewUrl}
                workspacePath={workspaceScope}
                browserScopeKey={browserScopeKey}
                hidden={false}
              />
            </div>
          </div>
        ) : null
      ) : (
        <div className="fusion-side-panel__browser-start">
          <BrowserPreviewStartPage scopeKey={browserScopeKey} onSubmit={handleStartPageSubmit} />
        </div>
      )}
    </div>
  );
}
