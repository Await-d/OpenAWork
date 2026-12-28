// @vitest-environment jsdom
import type { Dispatch, SetStateAction } from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useTeamEditorOverlay } from './use-team-editor-overlay.js';
import type { TeamSessionViewStateControls } from './use-team-session-view-state.js';
import type { EditorPaneTab } from '../../../components/file-editor/EditorBrowserWorkspace.js';

vi.mock('../../../hooks/editor/useFileEditor.js', () => ({
  useFileEditor: () => ({
    openFile: vi.fn(async () => undefined),
    saveFile: vi.fn(async () => undefined),
  }),
}));

interface OverlayTestState {
  readonly viewState: TeamSessionViewStateControls;
  readonly setEditorOverlayOpen: ReturnType<typeof vi.fn>;
  readonly setEditorPaneTab: ReturnType<typeof vi.fn>;
  readonly setBrowserPreviewUrl: ReturnType<typeof vi.fn>;
  readonly setMobileSidebarOpen: ReturnType<typeof vi.fn<Dispatch<SetStateAction<boolean>>>>;
}

function createOverlayTestState(
  overrides: {
    editorOverlayOpen?: boolean;
    editorPaneTab?: EditorPaneTab;
    browserPreviewUrl?: string | null;
  } = {},
): OverlayTestState {
  const setEditorOverlayOpen = vi.fn();
  const setEditorPaneTab = vi.fn();
  const setBrowserPreviewUrl = vi.fn();
  const setMobileSidebarOpen = vi.fn<Dispatch<SetStateAction<boolean>>>();
  const viewState = {
    editorOverlayOpen: overrides.editorOverlayOpen ?? false,
    setEditorOverlayOpen,
    editorPaneTab: overrides.editorPaneTab ?? 'code',
    setEditorPaneTab,
    browserPreviewUrl: overrides.browserPreviewUrl ?? null,
    setBrowserPreviewUrl,
  } as unknown as TeamSessionViewStateControls;
  return {
    viewState,
    setEditorOverlayOpen,
    setEditorPaneTab,
    setBrowserPreviewUrl,
    setMobileSidebarOpen,
  };
}

function renderOverlayHook(
  state: OverlayTestState,
  input: { sessionId?: string | null; pageActive?: boolean; isMobile?: boolean } = {},
) {
  return renderHook(() =>
    useTeamEditorOverlay({
      workspacePath: '/repo/demo',
      isMobile: input.isMobile ?? false,
      setMobileSidebarOpen: state.setMobileSidebarOpen,
      sessionId: input.sessionId === undefined ? 'team-sess-1' : input.sessionId,
      pageActive: input.pageActive ?? true,
      viewState: state.viewState,
    }),
  );
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('useTeamEditorOverlay · 浏览器预览', () => {
  it('无地址打开浏览器：落默认预览地址、切到 browser pane 并打开浮层', () => {
    const state = createOverlayTestState();
    const { result } = renderOverlayHook(state);

    act(() => {
      result.current.openBrowserPreview();
    });

    expect(state.setBrowserPreviewUrl).toHaveBeenCalledWith('http://localhost:3000');
    expect(state.setEditorPaneTab).toHaveBeenCalledWith('browser');
    expect(state.setEditorOverlayOpen).toHaveBeenCalledWith(true);
  });

  it('已有预览地址时再次打开不重置地址', () => {
    const state = createOverlayTestState({ browserPreviewUrl: 'http://localhost:5173/app' });
    const { result } = renderOverlayHook(state);

    act(() => {
      result.current.openBrowserPreview();
    });

    expect(state.setBrowserPreviewUrl).toHaveBeenCalledWith('http://localhost:5173/app');
    expect(state.setEditorPaneTab).toHaveBeenCalledWith('browser');
    expect(state.setEditorOverlayOpen).toHaveBeenCalledWith(true);
  });

  it('显式传入地址时补全 scheme；移动端同时收起侧栏', () => {
    const state = createOverlayTestState();
    const { result } = renderOverlayHook(state, { isMobile: true });

    act(() => {
      result.current.openBrowserPreview('localhost:5173');
    });

    expect(state.setBrowserPreviewUrl).toHaveBeenCalledWith('http://localhost:5173');
    expect(state.setMobileSidebarOpen).toHaveBeenCalledWith(false);
  });

  it('顶栏开关：已停在浏览器 pane 时收起浮层，否则打开并切到浏览器', () => {
    const openState = createOverlayTestState({
      editorOverlayOpen: true,
      editorPaneTab: 'browser',
    });
    const openHook = renderOverlayHook(openState);
    act(() => {
      openHook.result.current.toggleBrowserPreview();
    });
    expect(openState.setEditorOverlayOpen).toHaveBeenCalledWith(false);
    expect(openState.setBrowserPreviewUrl).not.toHaveBeenCalled();
    openHook.unmount();

    const codeState = createOverlayTestState({ editorOverlayOpen: true, editorPaneTab: 'code' });
    const codeHook = renderOverlayHook(codeState);
    act(() => {
      codeHook.result.current.toggleBrowserPreview();
    });
    expect(codeState.setEditorOverlayOpen).toHaveBeenCalledWith(true);
    expect(codeState.setEditorPaneTab).toHaveBeenCalledWith('browser');
  });

  it('写回预览地址时规范化 URL；清空 / 空白回写 null', () => {
    const state = createOverlayTestState();
    const { result } = renderOverlayHook(state);

    act(() => {
      result.current.onBrowserPreviewUrlChange('localhost:3000');
    });
    expect(state.setBrowserPreviewUrl).toHaveBeenLastCalledWith('http://localhost:3000');

    act(() => {
      result.current.onBrowserPreviewUrlChange(null);
    });
    expect(state.setBrowserPreviewUrl).toHaveBeenLastCalledWith(null);

    act(() => {
      result.current.onBrowserPreviewUrlChange('   ');
    });
    expect(state.setBrowserPreviewUrl).toHaveBeenLastCalledWith(null);
  });

  it('浏览器作用域按团队会话隔离，无会话时为 null', () => {
    const state = createOverlayTestState();
    const withSession = renderOverlayHook(state, { sessionId: 'team-sess-1' });
    expect(withSession.result.current.browserScopeKey).toBe('__team__:team-sess-1');
    withSession.unmount();

    const withoutSession = renderOverlayHook(state, { sessionId: null });
    expect(withoutSession.result.current.browserScopeKey).toBeNull();
  });

  it('非活动缓存页不返回 open，避免编辑器 / 浏览器在后台占用宿主面', () => {
    const state = createOverlayTestState({ editorOverlayOpen: true });
    const inactive = renderOverlayHook(state, { pageActive: false });
    expect(inactive.result.current.open).toBe(false);
    inactive.unmount();

    const active = renderOverlayHook(state, { pageActive: true });
    expect(active.result.current.open).toBe(true);
  });

  it('window 浏览器广播仅在页面激活时响应', () => {
    const state = createOverlayTestState();
    renderOverlayHook(state, { pageActive: false });

    act(() => {
      window.dispatchEvent(new CustomEvent('openAwork:open-browser'));
      window.dispatchEvent(
        new CustomEvent('openawork:browser:open-url', {
          detail: { url: 'http://localhost:4173' },
        }),
      );
    });
    expect(state.setEditorOverlayOpen).not.toHaveBeenCalled();

    cleanup();
    const activeState = createOverlayTestState();
    renderOverlayHook(activeState, { pageActive: true });
    act(() => {
      window.dispatchEvent(
        new CustomEvent('openawork:browser:open-url', {
          detail: { url: 'http://localhost:4173' },
        }),
      );
    });
    expect(activeState.setBrowserPreviewUrl).toHaveBeenCalledWith('http://localhost:4173');
    expect(activeState.setEditorPaneTab).toHaveBeenCalledWith('browser');
    expect(activeState.setEditorOverlayOpen).toHaveBeenCalledWith(true);
  });
});
