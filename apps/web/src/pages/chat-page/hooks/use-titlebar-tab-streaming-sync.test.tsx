// @vitest-environment jsdom
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useTitlebarTabStreamingSync } from './use-titlebar-tab-streaming-sync.js';
import { useUIStateStore } from '../../../stores/ui/uiState.js';

function resetTabs(): void {
  useUIStateStore.setState({ activeTabId: null, tabs: [] });
}

function streamingOf(sessionId: string): boolean | undefined {
  return useUIStateStore.getState().tabs.find((tab) => tab.sessionId === sessionId)?.streaming;
}

function seedTabs(): void {
  useUIStateStore.getState().addSessionTab('session-a', '会话 A');
  useUIStateStore.getState().addSessionTab('session-b', '会话 B');
}

describe('useTitlebarTabStreamingSync', () => {
  beforeEach(resetTabs);

  afterEach(() => {
    cleanup();
    resetTabs();
  });

  it('把当前会话的生成状态写进对应标签', () => {
    seedTabs();

    renderHook(
      ({ sessionId, streaming }: { sessionId: string; streaming: boolean }) =>
        useTitlebarTabStreamingSync(sessionId, streaming),
      { initialProps: { sessionId: 'session-a', streaming: true } },
    );

    expect(streamingOf('session-a')).toBe(true);
    expect(streamingOf('session-b')).toBeUndefined();
  });

  it('切到别的会话时把上一个会话的标记收尾成 false', () => {
    seedTabs();

    const { rerender } = renderHook(
      ({ sessionId, streaming }: { sessionId: string; streaming: boolean }) =>
        useTitlebarTabStreamingSync(sessionId, streaming),
      { initialProps: { sessionId: 'session-a', streaming: true } },
    );
    expect(streamingOf('session-a')).toBe(true);

    // 用户在生成中途切走：旧标签不能永远停在「正在生成」。
    rerender({ sessionId: 'session-b', streaming: false });

    expect(streamingOf('session-a')).toBe(false);
    expect(streamingOf('session-b')).toBe(false);
  });

  it('同一会话内 streaming 翻转只改本会话，不影响别的标签', () => {
    seedTabs();

    const { rerender } = renderHook(
      ({ sessionId, streaming }: { sessionId: string; streaming: boolean }) =>
        useTitlebarTabStreamingSync(sessionId, streaming),
      { initialProps: { sessionId: 'session-a', streaming: true } },
    );

    rerender({ sessionId: 'session-a', streaming: false });
    expect(streamingOf('session-a')).toBe(false);

    rerender({ sessionId: 'session-a', streaming: true });
    expect(streamingOf('session-a')).toBe(true);
    expect(streamingOf('session-b')).toBeUndefined();
  });

  it('卸载时把当前会话的标记收尾成 false', () => {
    seedTabs();

    const { unmount } = renderHook(() => useTitlebarTabStreamingSync('session-a', true));
    expect(streamingOf('session-a')).toBe(true);

    unmount();

    expect(streamingOf('session-a')).toBe(false);
  });

  it('没有当前会话（草稿态）时不碰任何标签', () => {
    seedTabs();
    useUIStateStore.getState().updateTabStreaming('session-a', true);

    renderHook(() => useTitlebarTabStreamingSync(null, true));

    expect(streamingOf('session-a')).toBe(true);
  });
});
