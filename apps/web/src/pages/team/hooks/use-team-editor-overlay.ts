/**
 * 团队页编辑器浮层控制 hook。
 *
 * 文件目录 / 对话内文件引用点击后打开的编辑器浮层（全屏 overlay / split 两种模式）
 * 需要一套跨组件共享的控制面：文件状态（useFileEditor）、保存中的反馈、ESC 关闭、
 * 内置浏览器预览入口。TeamPageV2 只负责在布局里摆放浮层，接线细节全部收敛在这里。
 *
 * 状态来源：浮层开关 / pane tab / 预览地址属于「按会话记忆」，由
 * TeamSessionViewStateControls（useTeamSessionViewState + 本目录 context）持有，
 * 本 hook 不直接读写 localStorage。TeamPageV2 自己渲染
 * <TeamSessionViewStateProvider>，其组件体不在该 Provider 内（React context 只向下
 * 流动），因此调用方需显式注入同一个 viewState 实例；能读到 context 的场景优先用
 * context，保证这两条路径始终只有一份来源。
 */

import { useCallback, useEffect, useState, type Dispatch, type SetStateAction } from 'react';
import type { EditorPaneTab } from '../../../components/file-editor/EditorBrowserWorkspace.js';
import { useFileEditor } from '../../../hooks/editor/useFileEditor.js';
import { useUIStateStore } from '../../../stores/ui/uiState.js';
import { useTeamSessionViewStateContextOptional } from './team-session-view-state-context.js';
import type { TeamSessionViewStateControls } from './use-team-session-view-state.js';

/** 未指定 URL 时内置浏览器预览的默认地址（本地网关）。 */
const DEFAULT_BROWSER_PREVIEW_URL = 'http://localhost:3000';

/**
 * 团队页浏览器预览的会话作用域键。
 *
 * 与 chat 的 `__session__:<id>` 刻意分开：团队页会话与 chat 会话是两种宿主，
 * 标签历史 / 一次性打开请求 / 网关 live session 都不应互相串。
 */
export function resolveTeamBrowserScopeKey(sessionId: string | null | undefined): string | null {
  const normalized = typeof sessionId === 'string' ? sessionId.trim() : '';
  return normalized.length > 0 ? `__team__:${normalized}` : null;
}

function normalizeBrowserPreviewUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^[a-z0-9-]+\.[a-z]{2,}/i.test(trimmed)) return `https://${trimmed}`;
  if (/^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+)?(?:\/.*)?$/i.test(trimmed)) {
    return `http://${trimmed}`;
  }
  return trimmed;
}

export interface TeamEditorOverlayControls {
  /** 编辑器工作区根路径（activeWorkspace.defaultWorkingRoot）。 */
  workspacePath: string | null;
  /** 浮层是否打开（按会话记忆）。 */
  open: boolean;
  /** 关闭浮层（ESC / 关闭按钮）。 */
  closeOverlay: () => void;
  /** 当前激活 pane（code / browser，按会话记忆）。 */
  paneTab: EditorPaneTab;
  /** 切换 pane（用户点击 tab）。 */
  setPaneTab: Dispatch<SetStateAction<EditorPaneTab>>;
  /** 内置浏览器预览地址（按会话记忆）。 */
  browserPreviewUrl: string | null;
  /** 浏览器预览的会话作用域键（标签历史 / 一次性打开请求按团队会话隔离）。 */
  browserScopeKey: string | null;
  /** 浏览器空态提交地址 / 关闭预览时写回当前会话记忆。 */
  onBrowserPreviewUrlChange: (url: string | null) => void;
  /** 浮层渲染模式（overlay / split，全局工作台设置）。 */
  mode: 'overlay' | 'split';
  /** split 模式宽度百分比（全局工作台设置）。 */
  splitPos: number;
  setSplitPos: (pos: number) => void;
  setMode: (mode: 'overlay' | 'split') => void;
  fileEditor: ReturnType<typeof useFileEditor>;
  savingFile: boolean;
  /** 文件树 / 对话内文件引用点击：切换 pane 到 code 并打开浮层。 */
  openFile: (path: string) => void;
  /** 保存文件；保存期间 savingFile 为 true。 */
  saveFile: (path: string) => Promise<void>;
  /** 打开内置浏览器预览；不传 URL 时保留当前地址，无地址才用默认预览地址。 */
  openBrowserPreview: (url?: string | null) => void;
  /** 顶栏浏览器开关：已停在浏览器 pane 时收起浮层，否则打开并切到浏览器 pane。 */
  toggleBrowserPreview: () => void;
}

/**
 * 保存文件的统一包装：置 saving → try → finally 清 saving（**无 catch**：异常上抛）。
 *
 * 必须留在模块级：React Compiler 1.0.0 不支持「无 catch 的 try」与 finally 子句，本 hook
 * 这处 try 会让整个 hook 脱靶（实测）。语义逐字照搬。
 */
async function runSaveFileOnce(ctx: {
  setSaving: (saving: boolean) => void;
  run: () => Promise<void>;
}): Promise<void> {
  ctx.setSaving(true);
  try {
    await ctx.run();
  } finally {
    ctx.setSaving(false);
  }
}

export function useTeamEditorOverlay(input: {
  readonly workspacePath: string | null;
  readonly isMobile: boolean;
  /** 打开浮层前收起移动端侧栏，避免抽屉压住浮层。 */
  readonly setMobileSidebarOpen: Dispatch<SetStateAction<boolean>>;
  /** 当前团队会话 id（浏览器预览作用域按会话隔离）。 */
  readonly sessionId?: string | null;
  /** 页面是否处于激活态（CachedRouteOutlet 下非活动页不得响应 window 广播）。 */
  readonly pageActive?: boolean;
  /** Provider 外调用（TeamPageV2 自身渲染 Provider）时注入同一 viewState 实例。 */
  readonly viewState?: TeamSessionViewStateControls;
}): TeamEditorOverlayControls {
  const contextViewState = useTeamSessionViewStateContextOptional();
  const viewState = contextViewState ?? input.viewState;
  if (!viewState) {
    throw new Error(
      'useTeamEditorOverlay 必须在 TeamSessionViewStateProvider 内使用，或显式传入 viewState',
    );
  }
  const {
    editorOverlayOpen,
    setEditorOverlayOpen,
    editorPaneTab,
    setEditorPaneTab,
    browserPreviewUrl,
    setBrowserPreviewUrl,
  } = viewState;
  const { isMobile, setMobileSidebarOpen } = input;
  const browserScopeKey = resolveTeamBrowserScopeKey(input.sessionId);
  const pageActive = input.pageActive ?? true;

  // team 页没有内置分屏编辑器，这里自己持有一份 useFileEditor 状态；不能依赖只有
  // ChatPage 才会填充的全局 FileEditorContext（/team 路由下那个 ref 永远是 null）。
  const fileEditor = useFileEditor(input.workspacePath, undefined, {
    // 浮层收起时只保留路径记忆、不预读：`EditorBrowserWorkspace` 挂载在浮层里，
    // 收起后仍然挂载，不门控就会在进页面时把上次打开的文件全读一遍。
    restoreEnabled: editorOverlayOpen,
  });
  const [savingFile, setSavingFile] = useState(false);

  // 浮层布局模式 / split 宽度是全局工作台设置（非按会话记忆），只服务本浮层。
  const mode = useUIStateStore((s) => s.teamEditorMode);
  const splitPos = useUIStateStore((s) => s.teamSplitPos);
  const setSplitPos = useUIStateStore((s) => s.setTeamSplitPos);
  const setMode = useUIStateStore((s) => s.setTeamEditorMode);

  const openFile = useCallback(
    (path: string) => {
      if (isMobile) {
        setMobileSidebarOpen(false);
      }
      // 先切 pane 再打开浮层：默认落到 code，避免上次停留在浏览器 tab。
      setEditorPaneTab('code');
      setEditorOverlayOpen(true);
      void fileEditor.openFile(path);
    },
    [fileEditor, isMobile, setMobileSidebarOpen, setEditorOverlayOpen, setEditorPaneTab],
  );

  const saveFile = useCallback(
    async (path: string) => {
      // 置 saving 与 try/finally 一起下沉到模块级 `runSaveFileOnce`（见其注释）。
      await runSaveFileOnce({
        setSaving: setSavingFile,
        run: async () => {
          await fileEditor.saveFile(path);
        },
      });
    },
    [fileEditor],
  );

  const closeOverlay = useCallback(() => {
    setEditorOverlayOpen(false);
  }, [setEditorOverlayOpen]);

  // 编辑器浮层打开时按 ESC 关闭（浮层关闭时不下发监听）。
  useEffect(() => {
    if (!editorOverlayOpen) return;
    const handleEsc = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setEditorOverlayOpen(false);
    };
    document.addEventListener('keydown', handleEsc);
    return () => document.removeEventListener('keydown', handleEsc);
  }, [editorOverlayOpen, setEditorOverlayOpen]);

  const updateBrowserPreviewUrl = useCallback(
    (url: string | null) => {
      const trimmed = url?.trim() ?? '';
      setBrowserPreviewUrl(trimmed.length > 0 ? normalizeBrowserPreviewUrl(trimmed) : null);
    },
    [setBrowserPreviewUrl],
  );

  const openBrowserPreview = useCallback(
    (rawUrl?: string | null) => {
      const trimmed = rawUrl?.trim() ?? '';
      // 不传地址时保留当前会话的预览地址：顶栏开关反复开合不应把用户正在调试的
      // 页面重置回默认地址；只有从未设置过地址时才落到默认预览地址。
      const nextUrl = trimmed
        ? normalizeBrowserPreviewUrl(trimmed)
        : (browserPreviewUrl ?? DEFAULT_BROWSER_PREVIEW_URL);
      if (isMobile) {
        setMobileSidebarOpen(false);
      }
      setBrowserPreviewUrl(nextUrl);
      setEditorPaneTab('browser');
      setEditorOverlayOpen(true);
    },
    [
      browserPreviewUrl,
      isMobile,
      setMobileSidebarOpen,
      setBrowserPreviewUrl,
      setEditorOverlayOpen,
      setEditorPaneTab,
    ],
  );

  const toggleBrowserPreview = useCallback(() => {
    if (editorOverlayOpen && editorPaneTab === 'browser') {
      setEditorOverlayOpen(false);
      return;
    }
    openBrowserPreview();
  }, [editorOverlayOpen, editorPaneTab, openBrowserPreview, setEditorOverlayOpen]);

  useEffect(() => {
    // 非活动页面（CachedRouteOutlet 下保持挂载）不得响应 window 级浏览器广播：
    // 否则 chat 侧的 `/browser` 事件会打开被缓存团队页的浮层。
    if (!pageActive || typeof window === 'undefined') return;

    const handleOpenBrowser = () => {
      openBrowserPreview();
    };
    const handleOpenBrowserUrl = (event: Event) => {
      const detail = (event as CustomEvent<{ url?: string }>).detail;
      openBrowserPreview(detail?.url ?? null);
    };

    window.addEventListener('openAwork:open-browser', handleOpenBrowser);
    window.addEventListener('openawork:browser:open-url', handleOpenBrowserUrl as EventListener);
    return () => {
      window.removeEventListener('openAwork:open-browser', handleOpenBrowser);
      window.removeEventListener(
        'openawork:browser:open-url',
        handleOpenBrowserUrl as EventListener,
      );
    };
  }, [openBrowserPreview, pageActive]);

  return {
    workspacePath: input.workspacePath,
    // 非活动缓存页不挂载浮层：编辑器 / 浏览器（BuiltInBrowser）都是重资源，
    // 且浏览器全局互斥不能靠隐藏页面占着宿主面。状态仍保留，回到本页会原样恢复。
    open: editorOverlayOpen && pageActive,
    closeOverlay,
    paneTab: editorPaneTab,
    setPaneTab: setEditorPaneTab,
    browserPreviewUrl,
    browserScopeKey,
    onBrowserPreviewUrlChange: updateBrowserPreviewUrl,
    mode,
    splitPos,
    setSplitPos,
    setMode,
    fileEditor,
    savingFile,
    openFile,
    saveFile,
    openBrowserPreview,
    toggleBrowserPreview,
  };
}
