// @vitest-environment jsdom
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useFusionChatLayout } from './use-fusion-chat-layout.js';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('useFusionChatLayout', () => {
  it('Fusion 终端不再自动展开，但自动打开的终端归零后会自动收起', async () => {
    const setEditorFullScreen = vi.fn();
    const setEditorMode = vi.fn();
    const setReviewPanelOpened = vi.fn();
    const setTerminalPanelOpened = vi.fn();

    const { rerender } = renderHook(
      (props: { readonly terminalPanelOpened: boolean; readonly terminalRunningCount: number }) =>
        useFusionChatLayout({
          canDockSidePanel: true,
          currentSessionId: 'session-1',
          editorFullScreen: false,
          editorMode: false,
          enabled: true,
          isMobileViewport: false,
          isNarrowViewport: false,
          reviewPanelOpened: true,
          setEditorFullScreen,
          setEditorMode,
          setReviewPanelOpened,
          setTerminalPanelOpened,
          terminalPanelOpened: props.terminalPanelOpened,
          terminalRunningCount: props.terminalRunningCount,
        }),
      {
        initialProps: {
          terminalPanelOpened: false,
          terminalRunningCount: 1,
        },
      },
    );

    // 终端启动时不再自动打开
    await waitFor(() => {
      expect(setTerminalPanelOpened).not.toHaveBeenCalledWith(true);
    });

    // 用户手动打开终端面板后，当终端归零时会自动关闭（如果是自动打开的）
    rerender({
      terminalPanelOpened: true,
      terminalRunningCount: 0,
    });

    // 因为面板不是自动打开的，所以不会自动关闭
    expect(setTerminalPanelOpened).not.toHaveBeenCalledWith(false);
  });

  it('Fusion 会话面板未展开时只展开，不改动会话记忆的一级 tab', () => {
    const setEditorFullScreen = vi.fn();
    const setEditorMode = vi.fn();
    const setReviewPanelOpened = vi.fn();
    const setTerminalPanelOpened = vi.fn();

    const { result } = renderHook(() =>
      useFusionChatLayout({
        canDockSidePanel: true,
        currentSessionId: 'session-1',
        editorFullScreen: false,
        editorMode: false,
        enabled: true,
        isMobileViewport: false,
        isNarrowViewport: false,
        reviewPanelOpened: false,
        setEditorFullScreen,
        setEditorMode,
        setReviewPanelOpened,
        setTerminalPanelOpened,
        terminalPanelOpened: false,
        terminalRunningCount: 0,
      }),
    );

    result.current.toggleReviewPanel();

    expect(setReviewPanelOpened).toHaveBeenCalledWith(true);
  });

  it('Fusion 会话面板已展开时再次触发会收起', () => {
    const setEditorFullScreen = vi.fn();
    const setEditorMode = vi.fn();
    const setReviewPanelOpened = vi.fn();
    const setTerminalPanelOpened = vi.fn();

    const { result } = renderHook(() =>
      useFusionChatLayout({
        canDockSidePanel: true,
        currentSessionId: 'session-1',
        editorFullScreen: false,
        editorMode: false,
        enabled: true,
        isMobileViewport: false,
        isNarrowViewport: false,
        reviewPanelOpened: true,
        setEditorFullScreen,
        setEditorMode,
        setReviewPanelOpened,
        setTerminalPanelOpened,
        terminalPanelOpened: true,
        terminalRunningCount: 1,
      }),
    );

    result.current.toggleReviewPanel();

    expect(setReviewPanelOpened).toHaveBeenCalledWith(false);
  });

  it('Fusion 会话面板已展开但停在其他 tab 时，一次点击直接收起且不改 tab', () => {
    const setEditorFullScreen = vi.fn();
    const setEditorMode = vi.fn();
    const setReviewPanelOpened = vi.fn();
    const setTerminalPanelOpened = vi.fn();

    const { result } = renderHook(() =>
      useFusionChatLayout({
        canDockSidePanel: true,
        currentSessionId: 'session-1',
        editorFullScreen: false,
        editorMode: false,
        enabled: true,
        isMobileViewport: false,
        isNarrowViewport: false,
        reviewPanelOpened: true,
        setEditorFullScreen,
        setEditorMode,
        setReviewPanelOpened,
        setTerminalPanelOpened,
        terminalPanelOpened: false,
        terminalRunningCount: 0,
      }),
    );

    result.current.toggleReviewPanel();

    expect(setReviewPanelOpened).toHaveBeenCalledWith(false);
    expect(setReviewPanelOpened).not.toHaveBeenCalledWith(true);
  });

  it('放大态下触发面板入口会退出全屏并把内容收回到会话面板', () => {
    const setEditorFullScreen = vi.fn();
    const setEditorMode = vi.fn();
    const setReviewPanelOpened = vi.fn();
    const setTerminalPanelOpened = vi.fn();

    const { result } = renderHook(() =>
      useFusionChatLayout({
        canDockSidePanel: true,
        currentSessionId: 'session-1',
        editorFullScreen: true,
        editorMode: true,
        enabled: true,
        isMobileViewport: false,
        isNarrowViewport: false,
        reviewPanelOpened: true,
        setEditorFullScreen,
        setEditorMode,
        setReviewPanelOpened,
        setTerminalPanelOpened,
        terminalPanelOpened: false,
        terminalRunningCount: 0,
      }),
    );

    result.current.toggleReviewPanel();

    expect(setEditorFullScreen).toHaveBeenCalledWith(false);
    expect(setEditorMode).toHaveBeenCalledWith(false);
    expect(setReviewPanelOpened).toHaveBeenCalledWith(true);
  });

  it('禁用时仅关闭副作用，不回传 Classic 根布局', () => {
    const setEditorFullScreen = vi.fn();
    const setEditorMode = vi.fn();
    const setReviewPanelOpened = vi.fn();
    const setTerminalPanelOpened = vi.fn();

    const { result } = renderHook(() =>
      useFusionChatLayout({
        canDockSidePanel: true,
        currentSessionId: 'session-1',
        editorFullScreen: false,
        editorMode: false,
        enabled: false,
        isMobileViewport: false,
        isNarrowViewport: false,
        reviewPanelOpened: true,
        setEditorFullScreen,
        setEditorMode,
        setReviewPanelOpened,
        setTerminalPanelOpened,
        terminalPanelOpened: false,
        terminalRunningCount: 1,
      }),
    );

    expect(result.current.pageRootClassName).toBe('page-root page-root-fusion-col');
    expect(result.current.conversationLayoutState).toEqual({
      centerContent: true,
      contentMaxWidth: 'centered',
    });
    expect(setTerminalPanelOpened).not.toHaveBeenCalled();
  });

  it('中等视口（不能停靠）降级为 overlay 抽屉，面板仍然可见', () => {
    const { result } = renderHook(() =>
      useFusionChatLayout({
        canDockSidePanel: false,
        currentSessionId: 'session-1',
        editorFullScreen: false,
        editorMode: false,
        enabled: true,
        isMobileViewport: false,
        isNarrowViewport: false,
        reviewPanelOpened: true,
        setEditorFullScreen: vi.fn(),
        setEditorMode: vi.fn(),
        setReviewPanelOpened: vi.fn(),
        setTerminalPanelOpened: vi.fn(),
        terminalPanelOpened: false,
        terminalRunningCount: 0,
      }),
    );

    // 768–1179px：既不能停靠、也还没到移动端底部面板 —— 必须走 overlay，
    // 否则就是「点开会话面板什么都没出现」。
    expect(result.current.sidePanelPresentation).toBe('overlay');
    expect(result.current.showOverlaySidePanel).toBe(true);
    expect(result.current.showDockedSidePanel).toBe(false);
    expect(result.current.sidePanelVisible).toBe(true);
  });

  it('窄视口（961 以下但非移动端）同样降级为 overlay，不留死区', () => {
    const { result } = renderHook(() =>
      useFusionChatLayout({
        canDockSidePanel: false,
        currentSessionId: 'session-1',
        editorFullScreen: false,
        editorMode: false,
        enabled: true,
        isMobileViewport: false,
        isNarrowViewport: true,
        reviewPanelOpened: true,
        setEditorFullScreen: vi.fn(),
        setEditorMode: vi.fn(),
        setReviewPanelOpened: vi.fn(),
        setTerminalPanelOpened: vi.fn(),
        terminalPanelOpened: false,
        terminalRunningCount: 0,
      }),
    );

    expect(result.current.sidePanelPresentation).toBe('overlay');
  });

  it('移动视口交给底部面板，不走停靠 / 浮层', () => {
    const { result } = renderHook(() =>
      useFusionChatLayout({
        canDockSidePanel: false,
        currentSessionId: 'session-1',
        editorFullScreen: false,
        editorMode: false,
        enabled: true,
        isMobileViewport: true,
        isNarrowViewport: true,
        reviewPanelOpened: true,
        setEditorFullScreen: vi.fn(),
        setEditorMode: vi.fn(),
        setReviewPanelOpened: vi.fn(),
        setTerminalPanelOpened: vi.fn(),
        terminalPanelOpened: false,
        terminalRunningCount: 0,
      }),
    );

    expect(result.current.sidePanelPresentation).toBe('mobile');
    expect(result.current.showDockedSidePanel).toBe(false);
    expect(result.current.showOverlaySidePanel).toBe(false);
  });

  it('偏好为已展开但面板因视口不可见时，点击仍然展开（不能变成纯状态翻转）', () => {
    const setReviewPanelOpened = vi.fn();
    const { result } = renderHook(() =>
      useFusionChatLayout({
        // 无会话：面板无论如何都不出现。
        canDockSidePanel: true,
        currentSessionId: null,
        editorFullScreen: false,
        editorMode: false,
        enabled: true,
        isMobileViewport: false,
        isNarrowViewport: false,
        reviewPanelOpened: true,
        setEditorFullScreen: vi.fn(),
        setEditorMode: vi.fn(),
        setReviewPanelOpened,
        setTerminalPanelOpened: vi.fn(),
        terminalPanelOpened: false,
        terminalRunningCount: 0,
      }),
    );

    expect(result.current.sidePanelVisible).toBe(false);
    result.current.toggleReviewPanel();

    // 收起判据是「面板此刻是否可见」，不是持久化偏好：否则第一次点击只会把
    // reviewPanelOpened 从 true 翻成 false，界面上什么都没发生。
    expect(setReviewPanelOpened).toHaveBeenCalledWith(true);
    expect(setReviewPanelOpened).not.toHaveBeenCalledWith(false);
  });

  it('按钮文案跟随可见性而不是偏好', () => {
    const { result } = renderHook(() =>
      useFusionChatLayout({
        canDockSidePanel: false,
        currentSessionId: 'session-1',
        editorFullScreen: false,
        editorMode: false,
        enabled: true,
        isMobileViewport: false,
        isNarrowViewport: false,
        // 偏好已展开且 overlay 可见：文案应是「收起」。
        reviewPanelOpened: true,
        setEditorFullScreen: vi.fn(),
        setEditorMode: vi.fn(),
        setReviewPanelOpened: vi.fn(),
        setTerminalPanelOpened: vi.fn(),
        terminalPanelOpened: false,
        terminalRunningCount: 0,
      }),
    );

    expect(result.current.rightPanelCommandLabel).toBe('收起会话面板');
  });
});
