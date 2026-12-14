// @vitest-environment jsdom
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { useUIStateStore } from '../../../stores/ui/uiState.js';
import {
  DEFAULT_BROWSER_PREVIEW_URL,
  resolveFusionBrowserPreviewRoute,
  useOpenFusionBrowserPreview,
  type OpenFusionBrowserPreviewOptions,
} from './use-fusion-browser-preview.js';

const PREVIEW_URL = 'http://localhost:4000';

function resetUiState(): void {
  useUIStateStore.setState({
    browserPreviewUrlByWorkspace: {},
    editorFullScreen: false,
    editorMode: false,
    editorPaneTabByWorkspace: {},
    reviewPanelOpened: false,
    sidePanelActiveTab: 'review',
  });
}

interface OpenerSpies {
  readonly collapseWorkspaceToPanel: Mock<() => void>;
  readonly openMobileBrowserPanel: Mock<() => void>;
  readonly openPreviewPanel: Mock<() => void>;
  readonly setBrowserPreviewUrl: Mock<(url: string | null) => void>;
  readonly setEditorMode: Mock<(value: boolean) => void>;
  readonly setEditorPaneTab: Mock<(tab: 'code' | 'browser') => void>;
}

function renderOpener(
  overrides: Partial<OpenFusionBrowserPreviewOptions> = {},
): OpenerSpies & { readonly result: { readonly current: (url?: string) => void } } {
  // 与 ChatPage 的 openWorkspacePanelTab('preview') 同语义：打开面板并切到预览一级 tab。
  const openPreviewPanel = vi.fn(() => {
    useUIStateStore.getState().setSidePanelActiveTab('preview');
  });
  // 与 ChatPage 的 openMobileBrowserPanel 同语义：切到移动端底部面板的「浏览器」tab。
  // 必须是 `browser` —— 移动端 tab 集不含 `preview`，写 `preview` 会被收敛成 `review`。
  const openMobileBrowserPanel = vi.fn(() => {
    useUIStateStore.getState().setSidePanelActiveTab('browser');
    useUIStateStore.getState().setReviewPanelOpened(true);
  });
  const spies: OpenerSpies = {
    collapseWorkspaceToPanel: vi.fn<() => void>(),
    openMobileBrowserPanel,
    openPreviewPanel,
    setBrowserPreviewUrl: vi.fn<(url: string | null) => void>(),
    setEditorMode: vi.fn<(value: boolean) => void>(),
    setEditorPaneTab: vi.fn<(tab: 'code' | 'browser') => void>(),
  };
  const options: OpenFusionBrowserPreviewOptions = {
    browserPreviewUrl: null,
    dockOwnsWorkspacePanels: true,
    editorMode: false,
    isMobileViewport: false,
    ...spies,
    ...overrides,
    openMobileBrowserPanel,
    openPreviewPanel,
  };

  const { result } = renderHook(() => useOpenFusionBrowserPreview(options));
  return { ...spies, openMobileBrowserPanel, openPreviewPanel, result };
}

beforeEach(() => {
  cleanup();
  resetUiState();
});

afterEach(() => {
  cleanup();
  resetUiState();
});

describe('resolveFusionBrowserPreviewRoute', () => {
  it('桌面 Fusion 只路由到停靠面板的预览一级 tab，不携带任何地址兜底', () => {
    expect(
      resolveFusionBrowserPreviewRoute({
        dockOwnsWorkspacePanels: true,
        isMobileViewport: false,
        hasPreviewUrl: false,
        workspacePromoted: false,
      }),
    ).toEqual({ kind: 'dock', returnToPanel: false });

    expect(
      resolveFusionBrowserPreviewRoute({
        dockOwnsWorkspacePanels: true,
        isMobileViewport: false,
        hasPreviewUrl: false,
        workspacePromoted: true,
      }),
    ).toEqual({ kind: 'dock', returnToPanel: true });
  });

  it('移动端优先路由到底部面板的浏览器 tab，压过停靠 / 主内容区两种承载', () => {
    // `dockOwnsWorkspacePanels` 在移动端恒为 false，两个取值都验一遍防回归：
    // 一旦有人把移动端重新并进桌面分支，这条会立刻失败。
    for (const dockOwnsWorkspacePanels of [true, false]) {
      expect(
        resolveFusionBrowserPreviewRoute({
          dockOwnsWorkspacePanels,
          isMobileViewport: true,
          hasPreviewUrl: false,
          workspacePromoted: false,
        }),
      ).toEqual({ kind: 'mobile-panel', returnToPanel: false });
    }

    expect(
      resolveFusionBrowserPreviewRoute({
        dockOwnsWorkspacePanels: false,
        isMobileViewport: true,
        hasPreviewUrl: true,
        workspacePromoted: true,
      }),
    ).toEqual({ kind: 'mobile-panel', returnToPanel: true });
  });

  it('经典布局走主内容区，仅在无地址时填兜底地址', () => {
    const routeWithoutUrl = resolveFusionBrowserPreviewRoute({
      dockOwnsWorkspacePanels: false,
      isMobileViewport: false,
      hasPreviewUrl: false,
      workspacePromoted: false,
    });
    expect(routeWithoutUrl).toEqual({ kind: 'main-area', fillDefaultUrl: true });
    expect('url' in routeWithoutUrl).toBe(false);

    expect(
      resolveFusionBrowserPreviewRoute({
        dockOwnsWorkspacePanels: false,
        isMobileViewport: false,
        hasPreviewUrl: true,
        workspacePromoted: true,
      }),
    ).toEqual({ kind: 'main-area', fillDefaultUrl: false });
  });
});

describe('useOpenFusionBrowserPreview', () => {
  it.each([true, false])(
    '显式地址覆盖已有 URL 并激活正确浏览器 tab，dock=%s',
    (dockOwnsWorkspacePanels) => {
      const { result, ...spies } = renderOpener({
        dockOwnsWorkspacePanels,
        browserPreviewUrl: PREVIEW_URL,
      });
      result.current('http://localhost:5173/');
      expect(spies.setBrowserPreviewUrl).toHaveBeenCalledWith('http://localhost:5173/');
      if (dockOwnsWorkspacePanels) {
        expect(spies.openPreviewPanel).toHaveBeenCalledTimes(1);
        expect(spies.setEditorMode).not.toHaveBeenCalled();
      } else {
        expect(spies.setEditorPaneTab).toHaveBeenCalledWith('browser');
        expect(spies.setEditorMode).toHaveBeenCalledWith(true);
      }
    },
  );

  it('桌面 Fusion：落到预览一级 tab，绝不伪造默认地址', () => {
    const { result, ...spies } = renderOpener();

    result.current();

    expect(useUIStateStore.getState().sidePanelActiveTab).toBe('preview');
    expect(spies.openPreviewPanel).toHaveBeenCalledTimes(1);
    expect(spies.openMobileBrowserPanel).not.toHaveBeenCalled();
    expect(spies.collapseWorkspaceToPanel).not.toHaveBeenCalled();
    expect(spies.setBrowserPreviewUrl).not.toHaveBeenCalled();
    expect(useUIStateStore.getState().browserPreviewUrlByWorkspace).toEqual({});
    expect(spies.setEditorMode).not.toHaveBeenCalled();
    expect(spies.setEditorPaneTab).not.toHaveBeenCalled();
  });

  it('桌面 Fusion 已提升：先收回面板再落到预览一级 tab', () => {
    const { result, ...spies } = renderOpener({ editorMode: true });

    result.current();

    expect(spies.collapseWorkspaceToPanel).toHaveBeenCalledTimes(1);
    expect(spies.openPreviewPanel).toHaveBeenCalledTimes(1);
    expect(spies.collapseWorkspaceToPanel.mock.invocationCallOrder[0]).toBeLessThan(
      spies.openPreviewPanel.mock.invocationCallOrder[0] ?? 0,
    );
    expect(useUIStateStore.getState().sidePanelActiveTab).toBe('preview');
    expect(spies.setBrowserPreviewUrl).not.toHaveBeenCalled();
  });

  it('桌面 Fusion 已有地址：同样只路由到面板预览，不写地址', () => {
    const { result, ...spies } = renderOpener({ browserPreviewUrl: PREVIEW_URL });

    result.current();

    expect(useUIStateStore.getState().sidePanelActiveTab).toBe('preview');
    expect(spies.setBrowserPreviewUrl).not.toHaveBeenCalled();
    expect(useUIStateStore.getState().browserPreviewUrlByWorkspace).toEqual({});
  });

  it('移动端无地址：切到底部面板的浏览器 tab，绝不开主内容区大屏', () => {
    const { result, ...spies } = renderOpener({ isMobileViewport: true });

    result.current();

    expect(spies.openMobileBrowserPanel).toHaveBeenCalledTimes(1);
    expect(useUIStateStore.getState().sidePanelActiveTab).toBe('browser');
    expect(useUIStateStore.getState().reviewPanelOpened).toBe(true);
    // 关键回归点：不得回落到桌面那套承载，也不得伪造地址。
    expect(spies.openPreviewPanel).not.toHaveBeenCalled();
    expect(spies.setEditorMode).not.toHaveBeenCalled();
    expect(spies.setEditorPaneTab).not.toHaveBeenCalled();
    expect(spies.setBrowserPreviewUrl).not.toHaveBeenCalled();
  });

  it('移动端已有地址：同样只切底部面板，不写地址', () => {
    const { result, ...spies } = renderOpener({
      isMobileViewport: true,
      browserPreviewUrl: PREVIEW_URL,
    });

    result.current();

    expect(spies.openMobileBrowserPanel).toHaveBeenCalledTimes(1);
    expect(spies.setBrowserPreviewUrl).not.toHaveBeenCalled();
    expect(spies.setEditorMode).not.toHaveBeenCalled();
  });

  it('移动端显式地址：写入地址桶并切底部面板（agent 打开浏览器的主路径）', () => {
    const { result, ...spies } = renderOpener({ isMobileViewport: true });

    result.current('http://localhost:5173/');

    expect(spies.setBrowserPreviewUrl).toHaveBeenCalledWith('http://localhost:5173/');
    expect(spies.openMobileBrowserPanel).toHaveBeenCalledTimes(1);
    expect(useUIStateStore.getState().sidePanelActiveTab).toBe('browser');
    expect(spies.setEditorMode).not.toHaveBeenCalled();
  });

  it('移动端提升态：先收回主内容区再切底部面板', () => {
    const { result, ...spies } = renderOpener({ isMobileViewport: true, editorMode: true });

    result.current();

    expect(spies.collapseWorkspaceToPanel).toHaveBeenCalledTimes(1);
    expect(spies.openMobileBrowserPanel).toHaveBeenCalledTimes(1);
    expect(spies.collapseWorkspaceToPanel.mock.invocationCallOrder[0]).toBeLessThan(
      spies.openMobileBrowserPanel.mock.invocationCallOrder[0] ?? 0,
    );
    expect(spies.setEditorMode).not.toHaveBeenCalled();
  });

  it('经典布局无地址：保留兜底地址并打开主内容区浏览器', () => {
    const { result, ...spies } = renderOpener({ dockOwnsWorkspacePanels: false });

    result.current();

    expect(spies.setBrowserPreviewUrl).toHaveBeenCalledWith(DEFAULT_BROWSER_PREVIEW_URL);
    expect(spies.setEditorMode).toHaveBeenCalledWith(true);
    expect(spies.setEditorPaneTab).toHaveBeenCalledWith('browser');
    expect(spies.openPreviewPanel).not.toHaveBeenCalled();
    expect(spies.openMobileBrowserPanel).not.toHaveBeenCalled();
    expect(useUIStateStore.getState().sidePanelActiveTab).toBe('review');
  });

  it('经典布局已有地址：不再填入兜底地址', () => {
    const { result, ...spies } = renderOpener({
      browserPreviewUrl: PREVIEW_URL,
      dockOwnsWorkspacePanels: false,
    });

    result.current();

    expect(spies.setBrowserPreviewUrl).not.toHaveBeenCalled();
    expect(spies.setEditorMode).toHaveBeenCalledWith(true);
    expect(spies.setEditorPaneTab).toHaveBeenCalledWith('browser');
  });
});
