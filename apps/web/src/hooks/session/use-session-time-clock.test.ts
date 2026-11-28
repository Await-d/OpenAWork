// @vitest-environment jsdom
/**
 * 会话时间文案的本地时钟：
 *  - 档位决定节拍（`row`：1 分钟内 10s / 1 小时内 30s / 更久按自然日；`admin`：24 小时内 5 分钟）；
 *  - 时间不可解析时不排定时器；
 *  - value 变化立刻重算一次；
 *  - 侧栏薄壳 `useSessionRowClock` 与 `row` 档位一致。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import {
  SESSION_TIME_CLOCK_FAST_MS,
  SESSION_TIME_CLOCK_HOUR_MS,
  SESSION_TIME_CLOCK_MAX_IDLE_MS,
  SESSION_TIME_CLOCK_MINUTE_MS,
  resolveSessionAdminClockDelayMs,
  resolveSessionRowClockDelayMs,
  useSessionTimeClock,
} from './use-session-time-clock.js';
import { useSessionRowClock } from '../../components/layout/sidebar/use-session-row-clock.js';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** 用一个「本地 12:00」的基准做档位断言，避免依赖运行环境时区。 */
const LOCAL_NOON = new Date(2026, 0, 5, 12, 0, 0, 0).getTime();

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('resolveSessionRowClockDelayMs（会话侧栏行）', () => {
  it('1 分钟内按相对档位节拍（10s）复查', () => {
    expect(resolveSessionRowClockDelayMs(LOCAL_NOON - 5_000, LOCAL_NOON)).toBe(
      SESSION_TIME_CLOCK_FAST_MS,
    );
    // 边界：差 1ms 到 1 分钟仍在相对档位
    expect(resolveSessionRowClockDelayMs(LOCAL_NOON - 59_999, LOCAL_NOON)).toBe(
      SESSION_TIME_CLOCK_FAST_MS,
    );
  });

  it('1 分钟到 1 小时按分钟档位节拍（30s）复查', () => {
    expect(resolveSessionRowClockDelayMs(LOCAL_NOON - MINUTE_MS, LOCAL_NOON)).toBe(
      SESSION_TIME_CLOCK_MINUTE_MS,
    );
    expect(resolveSessionRowClockDelayMs(LOCAL_NOON - 59 * MINUTE_MS, LOCAL_NOON)).toBe(
      SESSION_TIME_CLOCK_MINUTE_MS,
    );
  });

  it('1 小时以上显示 HH:mm / 昨天，封顶 30 分钟复查', () => {
    expect(resolveSessionRowClockDelayMs(LOCAL_NOON - 61 * MINUTE_MS, LOCAL_NOON)).toBe(
      SESSION_TIME_CLOCK_MAX_IDLE_MS,
    );
    expect(resolveSessionRowClockDelayMs(LOCAL_NOON - 26 * 60 * MINUTE_MS, LOCAL_NOON)).toBe(
      SESSION_TIME_CLOCK_MAX_IDLE_MS,
    );
  });

  it('临近本地零点时按最小 1s 复查，而不是跳过日边界', () => {
    const almostMidnight = new Date(2026, 0, 5, 23, 59, 59, 999).getTime();
    const justBefore = new Date(2026, 0, 5, 20, 0, 0, 0).getTime();

    expect(resolveSessionRowClockDelayMs(justBefore, almostMidnight)).toBe(1_000);
  });

  it('服务端时间超前时按相对档位复查（避免长期显示「刚刚」）', () => {
    expect(resolveSessionRowClockDelayMs(LOCAL_NOON + 5_000, LOCAL_NOON)).toBe(
      SESSION_TIME_CLOCK_FAST_MS,
    );
  });

  it('时间不可解析时不排定时器', () => {
    expect(resolveSessionRowClockDelayMs(undefined, LOCAL_NOON)).toBeNull();
    expect(resolveSessionRowClockDelayMs('', LOCAL_NOON)).toBeNull();
    expect(resolveSessionRowClockDelayMs('not-a-date', LOCAL_NOON)).toBeNull();
  });
});

describe('resolveSessionAdminClockDelayMs（会话管理页卡片）', () => {
  it('24 小时内显示 N小时前，按小时档位节拍（5 分钟）复查', () => {
    expect(resolveSessionAdminClockDelayMs(LOCAL_NOON - HOUR_MS, LOCAL_NOON)).toBe(
      SESSION_TIME_CLOCK_HOUR_MS,
    );
    expect(resolveSessionAdminClockDelayMs(LOCAL_NOON - 23 * HOUR_MS, LOCAL_NOON)).toBe(
      SESSION_TIME_CLOCK_HOUR_MS,
    );
  });

  it('相对档位与分钟档位与侧栏一致（同一套阈值）', () => {
    expect(resolveSessionAdminClockDelayMs(LOCAL_NOON - 5_000, LOCAL_NOON)).toBe(
      SESSION_TIME_CLOCK_FAST_MS,
    );
    expect(resolveSessionAdminClockDelayMs(LOCAL_NOON - 30 * MINUTE_MS, LOCAL_NOON)).toBe(
      SESSION_TIME_CLOCK_MINUTE_MS,
    );
  });

  it('超过 24 小时按自然日推进（封顶 30 分钟）', () => {
    expect(resolveSessionAdminClockDelayMs(LOCAL_NOON - 26 * HOUR_MS, LOCAL_NOON)).toBe(
      SESSION_TIME_CLOCK_MAX_IDLE_MS,
    );
    expect(resolveSessionAdminClockDelayMs(LOCAL_NOON - 40 * 24 * HOUR_MS, LOCAL_NOON)).toBe(
      SESSION_TIME_CLOCK_MAX_IDLE_MS,
    );
  });

  it('时间不可解析时不排定时器', () => {
    expect(resolveSessionAdminClockDelayMs(null, LOCAL_NOON)).toBeNull();
  });
});

describe('useSessionTimeClock', () => {
  it('row 档位：按 10s 节拍推进 now', () => {
    vi.useFakeTimers();
    vi.setSystemTime(LOCAL_NOON);

    const { result } = renderHook(() => useSessionTimeClock(LOCAL_NOON - 5_000, 'row'));
    expect(result.current.getTime()).toBe(LOCAL_NOON);

    act(() => {
      vi.advanceTimersByTime(SESSION_TIME_CLOCK_FAST_MS);
    });
    expect(result.current.getTime()).toBe(LOCAL_NOON + SESSION_TIME_CLOCK_FAST_MS);
  });

  it('admin 档位：1 小时以上的行按小时节拍推进', () => {
    vi.useFakeTimers();
    vi.setSystemTime(LOCAL_NOON);

    const { result } = renderHook(() => useSessionTimeClock(LOCAL_NOON - 2 * HOUR_MS, 'admin'));

    act(() => {
      vi.advanceTimersByTime(SESSION_TIME_CLOCK_HOUR_MS);
    });
    expect(result.current.getTime()).toBe(LOCAL_NOON + SESSION_TIME_CLOCK_HOUR_MS);
  });

  it('时间不可解析时不排定时器', () => {
    vi.useFakeTimers();
    vi.setSystemTime(LOCAL_NOON);

    renderHook(() => useSessionTimeClock('', 'admin'));

    expect(vi.getTimerCount()).toBe(0);
  });

  it('value 变化时立刻重算，且不残留旧定时器', () => {
    vi.useFakeTimers();
    vi.setSystemTime(LOCAL_NOON);

    const { result, rerender } = renderHook<Date, { value: number | undefined }>(
      ({ value }) => useSessionTimeClock(value, 'admin'),
      { initialProps: { value: LOCAL_NOON - 5_000 } },
    );
    expect(result.current.getTime()).toBe(LOCAL_NOON);
    expect(vi.getTimerCount()).toBe(1);

    rerender({ value: undefined });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('卸载后清掉定时器', () => {
    vi.useFakeTimers();
    vi.setSystemTime(LOCAL_NOON);

    const view = renderHook(() => useSessionTimeClock(LOCAL_NOON - 5_000, 'row'));
    expect(vi.getTimerCount()).toBe(1);

    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('useSessionRowClock（侧栏薄壳）', () => {
  it('等价于 row 档位：本地时钟推进', () => {
    vi.useFakeTimers();
    vi.setSystemTime(LOCAL_NOON);

    const { result } = renderHook(() => useSessionRowClock(LOCAL_NOON - 5_000));

    act(() => {
      vi.advanceTimersByTime(SESSION_TIME_CLOCK_FAST_MS);
    });
    expect(result.current.getTime()).toBe(LOCAL_NOON + SESSION_TIME_CLOCK_FAST_MS);
  });
});
