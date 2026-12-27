// @vitest-environment jsdom

import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  REVISION_POLL_MS,
  WORKSPACE_FILES_CHANGED_DEBOUNCE_MS,
  useTeamReviewRevision,
  type UseTeamReviewRevisionInput,
} from './use-team-review-revision.js';

type WorkspaceFilesChangedHandler = (event: { workspaceRoot: string }) => void;
type SessionReviewChangedHandler = (event: { sessionId: string }) => void;

type Subscription = {
  onSessionReviewChanged?: SessionReviewChangedHandler;
  onWorkspaceFilesChanged?: WorkspaceFilesChangedHandler;
};

const notificationEventsMock = vi.hoisted(() => ({
  subscribeNotificationEvents: vi.fn(),
}));

vi.mock('../../../../stores/notification-events.js', () => ({
  subscribeNotificationEvents: notificationEventsMock.subscribeNotificationEvents,
}));

let subscriptions: Subscription[] = [];
let subscription: Subscription | null = null;
const unsubscribeMock = vi.fn();

function findSubscription<K extends keyof Subscription>(key: K): Subscription[K] | undefined {
  return subscriptions.find((item) => typeof item[key] === 'function')?.[key];
}

function setDocumentVisibility(state: DocumentVisibilityState): void {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => state,
  });
}

function emitVisibilityChange(state: DocumentVisibilityState): void {
  setDocumentVisibility(state);
  document.dispatchEvent(new Event('visibilitychange'));
}

function buildInput(
  overrides: Partial<UseTeamReviewRevisionInput> = {},
): UseTeamReviewRevisionInput {
  return {
    enabled: true,
    sessionId: 'session-1',
    workspacePath: '/repo',
    sessionStatus: 'idle',
    ...overrides,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  subscriptions = [];
  subscription = null;
  unsubscribeMock.mockReset();
  notificationEventsMock.subscribeNotificationEvents.mockReset();
  notificationEventsMock.subscribeNotificationEvents.mockImplementation((next: Subscription) => {
    subscriptions.push(next);
    subscription = next;
    return unsubscribeMock;
  });
  setDocumentVisibility('visible');
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('useTeamReviewRevision', () => {
  it('首次挂载返回 0，不因初始 sessionId 自增', () => {
    const { result } = renderHook(() => useTeamReviewRevision(buildInput()));
    expect(result.current).toBe(0);
  });

  it('sessionId 变化时自增（忽略首次挂载）', () => {
    const { result, rerender } = renderHook(
      (input: UseTeamReviewRevisionInput) => useTeamReviewRevision(input),
      { initialProps: buildInput({ sessionId: 'session-1' }) },
    );
    expect(result.current).toBe(0);

    rerender(buildInput({ sessionId: 'session-2' }));
    expect(result.current).toBe(1);

    rerender(buildInput({ sessionId: 'session-2' }));
    expect(result.current).toBe(1);
  });

  it('运行态从 running / paused 落回非运行态时自增，running → paused 不自增', () => {
    const { result, rerender } = renderHook(
      (input: UseTeamReviewRevisionInput) => useTeamReviewRevision(input),
      { initialProps: buildInput({ sessionStatus: 'running' }) },
    );
    expect(result.current).toBe(0);

    rerender(buildInput({ sessionStatus: 'paused' }));
    expect(result.current).toBe(0);

    rerender(buildInput({ sessionStatus: 'completed' }));
    expect(result.current).toBe(1);

    rerender(buildInput({ sessionStatus: 'idle' }));
    expect(result.current).toBe(1);

    rerender(buildInput({ sessionStatus: 'running' }));
    expect(result.current).toBe(1);

    rerender(buildInput({ sessionStatus: null }));
    expect(result.current).toBe(2);
  });

  it('页面回到前台（visibilityState === visible）时自增，hidden 不自增', () => {
    const { result } = renderHook(() => useTeamReviewRevision(buildInput()));

    act(() => {
      emitVisibilityChange('hidden');
    });
    expect(result.current).toBe(0);

    act(() => {
      emitVisibilityChange('visible');
    });
    expect(result.current).toBe(1);
  });

  it('工作区文件变化事件按 workspaceRoot 过滤，并在 300ms 去抖后只自增一次', () => {
    const { result } = renderHook(() => useTeamReviewRevision(buildInput()));
    const onWorkspaceFilesChanged = findSubscription('onWorkspaceFilesChanged');
    expect(onWorkspaceFilesChanged).toBeTypeOf('function');

    act(() => {
      onWorkspaceFilesChanged?.({ workspaceRoot: '/other' });
    });
    act(() => {
      vi.advanceTimersByTime(WORKSPACE_FILES_CHANGED_DEBOUNCE_MS);
    });
    expect(result.current).toBe(0);

    act(() => {
      onWorkspaceFilesChanged?.({ workspaceRoot: '/repo' });
      vi.advanceTimersByTime(100);
      onWorkspaceFilesChanged?.({ workspaceRoot: '/repo' });
      vi.advanceTimersByTime(100);
      onWorkspaceFilesChanged?.({ workspaceRoot: '/repo' });
    });
    expect(result.current).toBe(0);

    act(() => {
      vi.advanceTimersByTime(WORKSPACE_FILES_CHANGED_DEBOUNCE_MS);
    });
    expect(result.current).toBe(1);
  });

  it('审查变更广播按 sessionId 过滤并立即自增（不去抖）', () => {
    const { result } = renderHook(() => useTeamReviewRevision(buildInput()));
    const onSessionReviewChanged = findSubscription('onSessionReviewChanged');
    expect(onSessionReviewChanged).toBeTypeOf('function');

    act(() => {
      onSessionReviewChanged?.({ sessionId: 'session-other' });
    });
    expect(result.current).toBe(0);

    act(() => {
      onSessionReviewChanged?.({ sessionId: 'session-1' });
    });
    expect(result.current).toBe(1);
  });

  it('enabled 期间每 20s 轮询自增；enabled 为 false 时不轮询也不订阅', () => {
    const { result, rerender } = renderHook(
      (input: UseTeamReviewRevisionInput) => useTeamReviewRevision(input),
      { initialProps: buildInput({ enabled: false }) },
    );
    expect(notificationEventsMock.subscribeNotificationEvents).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(REVISION_POLL_MS * 2);
    });
    expect(result.current).toBe(0);

    rerender(buildInput({ enabled: true }));
    act(() => {
      vi.advanceTimersByTime(REVISION_POLL_MS);
    });
    expect(result.current).toBe(1);

    act(() => {
      vi.advanceTimersByTime(REVISION_POLL_MS);
    });
    expect(result.current).toBe(2);
  });

  it('卸载时清理订阅、事件监听与定时器', () => {
    const { unmount } = renderHook(() => useTeamReviewRevision(buildInput()));

    act(() => {
      subscription?.onWorkspaceFilesChanged?.({ workspaceRoot: '/repo' });
    });
    unmount();

    // 工作区文件 + 审查变更两条订阅都在卸载时退订。
    expect(unsubscribeMock).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);

    act(() => {
      emitVisibilityChange('visible');
      vi.advanceTimersByTime(REVISION_POLL_MS * 2);
    });
    expect(vi.getTimerCount()).toBe(0);
  });
});
