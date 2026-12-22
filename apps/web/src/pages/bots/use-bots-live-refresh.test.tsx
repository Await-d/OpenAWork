// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { publishSessionRunState } from '../../utils/session/session-list-events.js';
import {
  BOTS_LIVE_REFRESH_DEBOUNCE_MS,
  BOTS_LIVE_REFRESH_POLL_INTERVAL_MS,
  useBotsLiveRefresh,
} from './use-bots-live-refresh.js';

// 可控的 notification-events 连接状态：默认 closed（兜底轮询启用），
// 测试可切到 connected 验证轮询停用。
const notificationEventsStatus = vi.hoisted(() => {
  const listeners = new Set<(status: 'closed' | 'connected') => void>();
  return {
    current: 'closed' as 'closed' | 'connected',
    listeners,
    set(status: 'closed' | 'connected') {
      this.current = status;
      for (const listener of [...listeners]) listener(status);
    },
  };
});

vi.mock('../../stores/notification-events.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../stores/notification-events.js')>();
  return {
    ...actual,
    getNotificationEventsStatus: () => notificationEventsStatus.current,
    subscribeNotificationEventsStatus: (listener: (status: 'closed' | 'connected') => void) => {
      notificationEventsStatus.listeners.add(listener);
      return () => {
        notificationEventsStatus.listeners.delete(listener);
      };
    },
  };
});

function Probe({ onRefresh, enabled = true }: { onRefresh: () => void; enabled?: boolean }) {
  useBotsLiveRefresh(enabled, onRefresh);
  return <div data-testid="probe" />;
}

beforeEach(() => {
  vi.useFakeTimers();
  notificationEventsStatus.current = 'closed';
  notificationEventsStatus.listeners.clear();
});

afterEach(() => {
  cleanup();
  notificationEventsStatus.current = 'closed';
  notificationEventsStatus.listeners.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('useBotsLiveRefresh', () => {
  it('可见期按固定间隔轮询刷新', () => {
    const onRefresh = vi.fn();
    render(<Probe onRefresh={onRefresh} />);

    act(() => {
      vi.advanceTimersByTime(BOTS_LIVE_REFRESH_POLL_INTERVAL_MS);
    });
    expect(onRefresh).toHaveBeenCalledTimes(1);

    act(() => {
      vi.advanceTimersByTime(BOTS_LIVE_REFRESH_POLL_INTERVAL_MS);
    });
    expect(onRefresh).toHaveBeenCalledTimes(2);
  });

  it('事件通道已连接时停用兜底轮询，断开后恢复', () => {
    notificationEventsStatus.current = 'connected';
    const onRefresh = vi.fn();
    render(<Probe onRefresh={onRefresh} />);

    act(() => {
      vi.advanceTimersByTime(BOTS_LIVE_REFRESH_POLL_INTERVAL_MS * 3);
    });
    expect(onRefresh).not.toHaveBeenCalled();

    act(() => {
      notificationEventsStatus.set('closed');
    });
    act(() => {
      vi.advanceTimersByTime(BOTS_LIVE_REFRESH_POLL_INTERVAL_MS);
    });
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it('会话运行态变化触发去抖刷新：连续事件合并为一次', async () => {
    const onRefresh = vi.fn();
    render(<Probe onRefresh={onRefresh} />);

    act(() => {
      publishSessionRunState('session-1', 'running');
      publishSessionRunState('session-1', 'idle');
    });
    // publishSessionRunState 在微任务里派发 window 事件。
    await act(async () => {
      await Promise.resolve();
    });
    act(() => {
      vi.advanceTimersByTime(BOTS_LIVE_REFRESH_DEBOUNCE_MS);
    });
    expect(onRefresh).toHaveBeenCalledTimes(1);

    // 去抖窗口内再来一次事件：计时器重置，合并成一次刷新。
    act(() => {
      publishSessionRunState('session-2', 'running');
    });
    await act(async () => {
      await Promise.resolve();
    });
    act(() => {
      vi.advanceTimersByTime(BOTS_LIVE_REFRESH_DEBOUNCE_MS - 100);
    });
    expect(onRefresh).toHaveBeenCalledTimes(1);

    act(() => {
      publishSessionRunState('session-2', 'idle');
    });
    await act(async () => {
      await Promise.resolve();
    });
    act(() => {
      vi.advanceTimersByTime(BOTS_LIVE_REFRESH_DEBOUNCE_MS - 100);
    });
    expect(onRefresh).toHaveBeenCalledTimes(1);

    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(onRefresh).toHaveBeenCalledTimes(2);
  });

  it('enabled=false 时不轮询、不响应事件', async () => {
    const onRefresh = vi.fn();
    render(<Probe onRefresh={onRefresh} enabled={false} />);

    act(() => {
      vi.advanceTimersByTime(BOTS_LIVE_REFRESH_POLL_INTERVAL_MS * 3);
    });
    act(() => {
      publishSessionRunState('session-1', 'running');
    });
    await act(async () => {
      await Promise.resolve();
    });
    act(() => {
      vi.advanceTimersByTime(BOTS_LIVE_REFRESH_DEBOUNCE_MS);
    });
    expect(onRefresh).not.toHaveBeenCalled();
  });
});
