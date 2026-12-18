import {
  requestBrowserOpen,
  type BrowserOpenMode,
} from '../../../components/chat/misc/browser/browser-open-request.js';

/** 经典布局在无地址时填入的兜底地址，保持既有行为不变。 */
export const DEFAULT_BROWSER_PREVIEW_URL = 'http://localhost:3000';

export type FusionBrowserPreviewRoute =
  | { readonly kind: 'dock'; readonly returnToPanel: boolean }
  | { readonly kind: 'mobile-panel'; readonly returnToPanel: boolean }
  | { readonly kind: 'main-area'; readonly fillDefaultUrl: boolean };

export interface FusionBrowserPreviewRouteOptions {
  /** Fusion 桌面（非移动端）：统一面板工作区是浏览器的唯一入口。 */
  readonly dockOwnsWorkspacePanels: boolean;
  /** 移动视口（<768px）：底部 tab 面板的「浏览器」tab 承接预览。 */
  readonly isMobileViewport: boolean;
  /** 主内容区工作区是否处于提升 / 分屏态。 */
  readonly workspacePromoted: boolean;
  readonly hasPreviewUrl: boolean;
}

/**
 * 「打开浏览器预览」的路由决策（纯函数，便于锁定回归）：
 *   - 移动端：路由到底部 tab 面板的「浏览器」tab。桌面那两套承载（停靠面板 /
 *     主内容区分屏）在 <768px 下都不可用——主内容区分屏会把对话列挤到看不见，
 *     而全屏浏览器浮层没有可达的关闭入口（关闭按钮被顶出视口），现场表现就是
 *     「打开了关不掉」。提升态下面板被外壳隐藏，先收回再切 tab。
 *   - 桌面 Fusion：只路由到面板的「预览」一级 tab，**绝不伪造默认地址**——
 *     空态由工作区提供地址输入，地址只从用户输入 / dev-server 检测 / `/open` 进来。
 *     提升态下面板被外壳隐藏，先收回面板，保证命令一定落到可见的预览视图。
 *   - 经典布局：主内容区分屏工作区 + 浏览器 tab（无地址时才填兜底地址）。
 *
 * 移动端同样不填兜底地址：底部面板的空态由 `BrowserPreviewStartPage` 提供地址
 * 输入，与桌面停靠面板语义一致；伪造一个 `localhost:3000` 只会让手机端打开一个
 * 必然连不上的页面。
 */
export function resolveFusionBrowserPreviewRoute(
  options: FusionBrowserPreviewRouteOptions,
): FusionBrowserPreviewRoute {
  if (options.isMobileViewport) {
    return { kind: 'mobile-panel', returnToPanel: options.workspacePromoted };
  }
  if (options.dockOwnsWorkspacePanels) {
    return { kind: 'dock', returnToPanel: options.workspacePromoted };
  }
  return { kind: 'main-area', fillDefaultUrl: !options.hasPreviewUrl };
}

export interface OpenFusionBrowserPreviewOptions {
  /** 浏览器预览的会话作用域键（一次性打开请求按会话隔离，见 resolveBrowserPreviewScopeKey）。 */
  readonly browserScopeKey?: string | null;
  readonly browserPreviewUrl: string | null;
  readonly collapseWorkspaceToPanel: () => void;
  readonly dockOwnsWorkspacePanels: boolean;
  readonly editorMode: boolean;
  readonly isMobileViewport: boolean;
  /** 打开底部 tab 面板并切到「浏览器」tab（移动端）。 */
  readonly openMobileBrowserPanel: () => void;
  /** 打开停靠面板并切到「预览」一级 tab。 */
  readonly openPreviewPanel: () => void;
  readonly setBrowserPreviewUrl: (url: string | null) => void;
  readonly setEditorMode: (value: boolean) => void;
  readonly setEditorPaneTab: (tab: 'code' | 'browser') => void;
}

/**
 * 命令面板 / `/browser` 事件 / agent 浏览器工具调用共用的「打开浏览器预览」编排：
 * 按 {@link resolveFusionBrowserPreviewRoute} 的决策落地到底部面板、停靠面板预览 tab
 * 或主内容区。
 */
export function useOpenFusionBrowserPreview(
  options: OpenFusionBrowserPreviewOptions,
): (url?: string, mode?: BrowserOpenMode) => void {
  return (url, mode = 'currentTab') => {
    if (url !== undefined) {
      if (options.browserScopeKey) requestBrowserOpen(options.browserScopeKey, url, mode);
      options.setBrowserPreviewUrl(url);
    }
    const route = resolveFusionBrowserPreviewRoute({
      dockOwnsWorkspacePanels: options.dockOwnsWorkspacePanels,
      isMobileViewport: options.isMobileViewport,
      hasPreviewUrl: options.browserPreviewUrl !== null,
      workspacePromoted: options.editorMode,
    });

    if (route.kind === 'dock') {
      if (route.returnToPanel) {
        options.collapseWorkspaceToPanel();
      }
      options.openPreviewPanel();
      return;
    }

    if (route.kind === 'mobile-panel') {
      // 提升态（主内容区全屏编辑器）下底部面板不渲染：先收回，否则
      // `setReviewPanelOpened(true)` 只是改了一个没有承载容器的偏好值。
      if (route.returnToPanel) {
        options.collapseWorkspaceToPanel();
      }
      options.openMobileBrowserPanel();
      return;
    }

    if (url === undefined && route.fillDefaultUrl) {
      options.setBrowserPreviewUrl(DEFAULT_BROWSER_PREVIEW_URL);
    }
    options.setEditorMode(true);
    options.setEditorPaneTab('browser');
  };
}
