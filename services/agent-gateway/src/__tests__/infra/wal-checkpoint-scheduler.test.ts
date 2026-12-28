import { describe, expect, it, vi } from 'vitest';
import { startWalCheckpointScheduler } from '../../infra/wal-checkpoint-scheduler.js';

function createTimerHarness() {
  let scheduled: ((...args: unknown[]) => void) | null = null;
  let scheduledMs: number | null = null;
  const unref = vi.fn();
  const timer = { unref } as unknown as ReturnType<typeof setInterval>;
  const clearIntervalFn = vi.fn();
  const setIntervalFn = vi.fn((fn: (...args: unknown[]) => void, ms: number) => {
    scheduled = fn;
    scheduledMs = ms;
    return timer;
  });
  return {
    setIntervalFn: setIntervalFn as unknown as typeof setInterval,
    clearIntervalFn: clearIntervalFn as unknown as typeof clearInterval,
    tick: () => {
      scheduled?.();
    },
    get scheduledMs() {
      return scheduledMs;
    },
    unref,
    clearIntervalFnMock: clearIntervalFn,
  };
}

describe('startWalCheckpointScheduler', () => {
  it('interval <= 0 时不注册定时器', () => {
    const harness = createTimerHarness();
    const runCheckpoint = vi.fn();
    const scheduler = startWalCheckpointScheduler({
      intervalMs: 0,
      runCheckpoint,
      setIntervalFn: harness.setIntervalFn,
      clearIntervalFn: harness.clearIntervalFn,
    });
    expect(harness.setIntervalFn).not.toHaveBeenCalled();
    scheduler.stop();
    expect(harness.clearIntervalFnMock).not.toHaveBeenCalled();
  });

  it('每一拍都执行 checkpoint 并 unref 定时器', () => {
    const harness = createTimerHarness();
    const runCheckpoint = vi.fn();
    startWalCheckpointScheduler({
      intervalMs: 1000,
      runCheckpoint,
      setIntervalFn: harness.setIntervalFn,
      clearIntervalFn: harness.clearIntervalFn,
    });
    expect(harness.scheduledMs).toBe(1000);
    harness.tick();
    harness.tick();
    expect(runCheckpoint).toHaveBeenCalledTimes(2);
    expect(harness.unref).toHaveBeenCalledTimes(1);
  });

  it('checkpoint 抛错只告警，不终止后续调度', () => {
    const harness = createTimerHarness();
    const logWarn = vi.fn();
    const runCheckpoint = vi
      .fn<() => void>()
      .mockImplementationOnce(() => {
        throw new Error('database is locked');
      })
      .mockImplementationOnce(() => undefined);
    startWalCheckpointScheduler({
      intervalMs: 1000,
      runCheckpoint,
      logWarn,
      setIntervalFn: harness.setIntervalFn,
      clearIntervalFn: harness.clearIntervalFn,
    });
    harness.tick();
    expect(logWarn).toHaveBeenCalledTimes(1);
    expect(logWarn.mock.calls[0]?.[1]).toMatchObject({ error: 'database is locked' });
    harness.tick();
    expect(runCheckpoint).toHaveBeenCalledTimes(2);
    expect(logWarn).toHaveBeenCalledTimes(1);
  });

  it('stop 后清掉定时器且不再执行', () => {
    const harness = createTimerHarness();
    const runCheckpoint = vi.fn();
    const scheduler = startWalCheckpointScheduler({
      intervalMs: 1000,
      runCheckpoint,
      setIntervalFn: harness.setIntervalFn,
      clearIntervalFn: harness.clearIntervalFn,
    });
    scheduler.stop();
    expect(harness.clearIntervalFnMock).toHaveBeenCalledTimes(1);
    harness.tick();
    expect(runCheckpoint).not.toHaveBeenCalled();
  });
});
