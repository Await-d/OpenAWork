import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_MIN_INTERVAL_MS,
  HeldPrepareThrottle,
} from '../../compaction/held-prepare-throttle.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('HeldPrepareThrottle', () => {
  it('admits the first preparation and rejects a second one inside the window', () => {
    let now = 1_000;
    const throttle = new HeldPrepareThrottle({ minIntervalMs: 120_000, now: () => now });

    expect(throttle.tryAcquire('session-a')).toBe(true);
    now += 119_999;
    expect(throttle.tryAcquire('session-a')).toBe(false);
    now += 1;
    expect(throttle.tryAcquire('session-a')).toBe(true);
  });

  it('scopes the quota per session', () => {
    const throttle = new HeldPrepareThrottle({ minIntervalMs: 60_000, now: () => 1_000 });

    expect(throttle.tryAcquire('session-a')).toBe(true);
    // 另一个会话有自己的配额：一个会话的预生成不得饿死其它会话。
    expect(throttle.tryAcquire('session-b')).toBe(true);
    expect(throttle.tryAcquire('session-a')).toBe(false);
  });

  it('disables throttling when the interval is zero', () => {
    const throttle = new HeldPrepareThrottle({ minIntervalMs: 0, now: () => 1_000 });

    expect(throttle.tryAcquire('session-a')).toBe(true);
    expect(throttle.tryAcquire('session-a')).toBe(true);
  });

  it('releases the quota on reset so a committed compaction can prepare immediately', () => {
    let now = 1_000;
    const throttle = new HeldPrepareThrottle({ minIntervalMs: 120_000, now: () => now });

    expect(throttle.tryAcquire('session-a')).toBe(true);
    now += 1_000;
    expect(throttle.tryAcquire('session-a')).toBe(false);
    throttle.reset('session-a');
    expect(throttle.tryAcquire('session-a')).toBe(true);
  });

  it('evicts the least recently acquired session beyond capacity', () => {
    let now = 1_000;
    const throttle = new HeldPrepareThrottle({
      minIntervalMs: 60_000,
      capacity: 2,
      now: () => now,
    });

    expect(throttle.tryAcquire('session-a')).toBe(true);
    now += 1;
    expect(throttle.tryAcquire('session-b')).toBe(true);
    now += 1;
    expect(throttle.tryAcquire('session-c')).toBe(true);
    // 容量驱逐最旧的 session-a（被拒绝的请求不刷新 LRU，否则「反复尝试」能续命）。
    expect(throttle.tryAcquire('session-a')).toBe(true);
  });

  it('reads the interval from the environment and treats 0 as explicitly disabled', () => {
    vi.stubEnv('OPENAWORK_COMPACTION_PREPARE_MIN_INTERVAL_MS', '0');
    const disabled = new HeldPrepareThrottle({ now: () => 1_000 });
    expect(disabled.tryAcquire('s')).toBe(true);
    expect(disabled.tryAcquire('s')).toBe(true);

    vi.stubEnv('OPENAWORK_COMPACTION_PREPARE_MIN_INTERVAL_MS', '5000');
    const fromEnv = new HeldPrepareThrottle({ now: () => 1_000 });
    expect(fromEnv.tryAcquire('s')).toBe(true);
    expect(fromEnv.tryAcquire('s')).toBe(false);

    // 非正整数回退默认值：那说明这一项没被有意配置。
    vi.stubEnv('OPENAWORK_COMPACTION_PREPARE_MIN_INTERVAL_MS', 'not-a-number');
    const fallback = new HeldPrepareThrottle({ now: () => 1_000 });
    expect(fallback.tryAcquire('s')).toBe(true);
    expect(fallback.tryAcquire('s')).toBe(false);
    expect(DEFAULT_MIN_INTERVAL_MS).toBe(120_000);
  });
});
