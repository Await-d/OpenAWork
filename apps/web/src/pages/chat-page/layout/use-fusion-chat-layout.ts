import { useCallback, useEffect, useMemo, useRef, type CSSProperties } from 'react';
import {
  resolveFusionConversationLayoutState,
  type ConversationLayoutState,
} from './conversation-layout-state.js';

/**
 * 会话面板在融合布局下的呈现方式。
 *
 * - `docked`：宽视口（≥1180px）常驻停靠，与对话列按百分比分栏；
 * - `overlay`：中等视口（768–1179px）以浮层抽屉覆盖在对话区右侧；
 * - `mobile`：移动视口（<768px）由底部 tab 面板承接（`FusionMobileBottomPanel`）；
 * - `hidden`：面板不该出现（未启用 / 未展开 / 无会话 / 工作区放大态）。
 *
 * **`overlay` 这一档是必需的，不是可选项**：`canDockSidePanel` 的门槛是
 * `min-width: 1180px`，而移动端底部面板要到 `<768px` 才渲染 —— 中间的
 * 768–1179px 曾经是彻底的死区：顶栏「会话面板」按钮点下去 `reviewPanelOpened`
 * 变成了 true，但没有任何容器渲染面板，用户看到的就是「点了没反应」。
 * 桌面端默认窗口只有 1200px，并排两个窗口（桌面端 + Web 端）各占半屏时正好落在
 * 这个区间，因此这条缺陷在多端并行使用时最容易暴露。
 */
export type FusionSidePanelPresentation = 'docked' | 'overlay' | 'mobile' | 'hidden';

export interface UseFusionChatLayoutOptions {
  readonly canDockSidePanel: boolean;
  readonly currentSessionId: string | null;
  readonly editorFullScreen: boolean;
  readonly editorMode: boolean;
  readonly enabled: boolean;
  /** 移动视口（<768px）：面板由底部 tab 面板承接，不走停靠 / 浮层。 */
  readonly isMobileViewport: boolean;
  readonly isNarrowViewport: boolean;
  readonly reviewPanelOpened: boolean;
  readonly setEditorFullScreen: (value: boolean) => void;
  readonly setEditorMode: (value: boolean) => void;
  readonly setReviewPanelOpened: (open: boolean) => void;
  readonly setTerminalPanelOpened: (open: boolean) => void;
  readonly terminalPanelOpened: boolean;
  readonly terminalRunningCount: number;
}

export interface FusionChatLayoutState {
  readonly conversationLayoutState: ConversationLayoutState;
  readonly pageRootClassName: string;
  readonly pageRootStyle: CSSProperties | undefined;
  readonly rightPanelCommandDescription: string;
  readonly rightPanelCommandLabel: string;
  /** 面板是否以停靠分栏呈现（`FusionChatMainShell` 据此决定是否让出宽度）。 */
  readonly showDockedSidePanel: boolean;
  /** 面板是否以浮层抽屉呈现（中等视口，不挤压对话列）。 */
  readonly showOverlaySidePanel: boolean;
  /** 面板此刻是否有可见承载容器（docked / overlay / mobile）。 */
  readonly sidePanelVisible: boolean;
  readonly sidePanelPresentation: FusionSidePanelPresentation;
  readonly toggleReviewPanel: () => void;
}

/**
 * 解析会话面板的呈现方式（唯一裁决处）。
 *
 * 门控顺序刻意固定：先判「该不该出现」，再按视口从宽到窄降级。把视口判定写在
 * 前面会让「无会话 / 放大态」这类硬条件在降级分支里被漏掉。
 */
export function resolveFusionSidePanelPresentation(input: {
  readonly canDockSidePanel: boolean;
  readonly currentSessionId: string | null;
  readonly editorFullScreen: boolean;
  readonly editorMode: boolean;
  readonly enabled: boolean;
  readonly isMobileViewport: boolean;
  readonly isNarrowViewport: boolean;
  readonly reviewPanelOpened: boolean;
}): FusionSidePanelPresentation {
  if (!input.enabled) return 'hidden';
  if (!input.reviewPanelOpened) return 'hidden';
  if (input.currentSessionId === null) return 'hidden';
  // 工作区放大态：整块会话工作台被隐藏，面板没有落点（顶栏按钮的语义是「收起到会话面板」）。
  if (input.editorMode && input.editorFullScreen) return 'hidden';
  if (input.isMobileViewport) return 'mobile';
  if (input.canDockSidePanel && !input.isNarrowViewport) return 'docked';
  return 'overlay';
}

export function useFusionChatLayout({
  canDockSidePanel,
  currentSessionId,
  editorFullScreen,
  editorMode,
  enabled,
  isMobileViewport,
  isNarrowViewport,
  reviewPanelOpened,
  setEditorFullScreen,
  setEditorMode,
  setReviewPanelOpened,
  setTerminalPanelOpened,
  terminalPanelOpened,
  terminalRunningCount,
}: UseFusionChatLayoutOptions): FusionChatLayoutState {
  const autoOpenedTerminalPanelRef = useRef(false);
  const previousTerminalRunningCountRef = useRef(0);

  useEffect(() => {
    const previousRunningCount = previousTerminalRunningCountRef.current;

    if (!enabled || !currentSessionId) {
      autoOpenedTerminalPanelRef.current = false;
      previousTerminalRunningCountRef.current = terminalRunningCount;
      return;
    }

    // 移除自动打开逻辑，避免界面跳动
    // 用户可以通过折叠栏的状态提示或手动点击来打开终端面板

    // 保留自动关闭逻辑：当所有终端都结束且面板是自动打开的，则自动关闭
    if (terminalRunningCount === 0 && autoOpenedTerminalPanelRef.current && terminalPanelOpened) {
      autoOpenedTerminalPanelRef.current = false;
      setTerminalPanelOpened(false);
    }

    if (terminalRunningCount === 0) {
      autoOpenedTerminalPanelRef.current = false;
    }

    previousTerminalRunningCountRef.current = terminalRunningCount;
  }, [
    currentSessionId,
    enabled,
    setTerminalPanelOpened,
    terminalPanelOpened,
    terminalRunningCount,
  ]);

  const sidePanelPresentation = resolveFusionSidePanelPresentation({
    canDockSidePanel,
    currentSessionId,
    editorFullScreen,
    editorMode,
    enabled,
    isMobileViewport,
    isNarrowViewport,
    reviewPanelOpened,
  });
  const sidePanelVisible = sidePanelPresentation !== 'hidden';

  const toggleReviewPanel = useCallback(() => {
    // 放大态（editorMode + editorFullScreen）下面板被隐藏：顶栏按钮的语义是
    // 「收起到会话面板」——退出全屏、收起主区分屏并展开面板。一级 tab 保持
    // 会话记忆值，不要把用户刚选好的代码 / 预览强行换成审查。
    if (editorMode && editorFullScreen) {
      setEditorFullScreen(false);
      setEditorMode(false);
      setReviewPanelOpened(true);
      return;
    }

    // 收起判据必须是「面板此刻是否真的可见」，不能只看 `reviewPanelOpened`：
    // 后者是**持久化偏好**，刷新后可能为 true 而面板因视口 / 无会话 / 放大态
    // 并不存在。那时按偏好判「已展开 → 收起」，第一次点击就变成了纯状态翻转，
    // 界面上什么都不会发生（用户观感：按钮坏了）。
    if (sidePanelVisible) {
      setReviewPanelOpened(false);
      return;
    }

    // 展开时保留该会话记忆的一级 tab：按钮文案是「展开会话面板」而非「打开审查」，
    // 需要直达审查的入口（文件变更通知 / openFileChangesPanel）会自己把 tab 切过去。
    setReviewPanelOpened(true);
  }, [
    editorFullScreen,
    editorMode,
    setEditorFullScreen,
    setEditorMode,
    setReviewPanelOpened,
    sidePanelVisible,
  ]);

  const showDockedSidePanel = sidePanelPresentation === 'docked';
  const showOverlaySidePanel = sidePanelPresentation === 'overlay';

  const conversationLayoutState = useMemo(
    () =>
      resolveFusionConversationLayoutState({
        showDockedReviewPanel: showDockedSidePanel,
      }),
    [showDockedSidePanel],
  );

  const pageRootStyle = useMemo<CSSProperties>(
    () => ({
      display: 'flex',
      flex: 1,
      flexDirection: 'column',
      gap: 0,
      minHeight: 0,
      overflow: 'hidden',
    }),
    [],
  );

  return {
    conversationLayoutState,
    pageRootClassName: 'page-root page-root-fusion-col',
    pageRootStyle,
    rightPanelCommandDescription: '代码 / 预览 / 审查 / 子代理 / 会话概览 停靠侧栏',
    rightPanelCommandLabel: sidePanelVisible ? '收起会话面板' : '展开会话面板',
    showDockedSidePanel,
    showOverlaySidePanel,
    sidePanelPresentation,
    sidePanelVisible,
    toggleReviewPanel,
  };
}
