import { describe, expect, it } from 'vitest';

import {
  HeldSummaryCache,
  isWithinCompactionLeadWindow,
  type HeldSummarySignature,
} from '../../compaction/held-summary-cache.js';

const SIGNATURE: HeldSummarySignature = {
  history: 'history-1',
  tail: 'tail-1',
  model: 'model-1',
  config: 'config-1',
};

function deferred<T>() {
  let resolve: ((value: T) => void) | undefined;
  const promise = new Promise<T>((innerResolve) => {
    resolve = innerResolve;
  });
  return {
    promise,
    resolve(value: T): void {
      if (!resolve) throw new Error('deferred resolver was not initialized');
      resolve(value);
    },
  };
}

describe('HeldSummaryCache', () => {
  it('coalesces concurrent preparation for a session and signature', async () => {
    const cache = new HeldSummaryCache<string>();
    const pending = deferred<string | null>();
    let calls = 0;
    const prepare = () => {
      calls += 1;
      return pending.promise;
    };

    const first = cache.prepare('session-a', SIGNATURE, prepare);
    const second = cache.prepare('session-a', SIGNATURE, prepare);
    await Promise.resolve();
    expect(calls).toBe(1);
    pending.resolve('held summary');
    await expect(Promise.all([first, second])).resolves.toEqual(['held summary', 'held summary']);
  });

  it('expires held summaries after the configured TTL', async () => {
    let now = 100;
    const cache = new HeldSummaryCache<string>({ ttlMs: 10, now: () => now });
    await expect(cache.prepare('session-a', SIGNATURE, async () => 'summary')).resolves.toBe(
      'summary',
    );
    expect(cache.get('session-a', SIGNATURE)).toBe('summary');
    now = 110;
    expect(cache.get('session-a', SIGNATURE)).toBeUndefined();
  });

  it('retains an unexpired candidate after an exact-signature miss', async () => {
    const cache = new HeldSummaryCache<string>();
    await cache.prepare('session-a', SIGNATURE, async () => 'held');
    expect(cache.get('session-a', { ...SIGNATURE, history: 'changed-history' })).toBeUndefined();
    expect(cache.getCandidate('session-a')).toEqual({ signature: SIGNATURE, value: 'held' });
  });

  it('replaces a preparation flight without discarding a valid candidate', async () => {
    const cache = new HeldSummaryCache<string>();
    await cache.prepare('session-a', SIGNATURE, async () => 'held');
    const pending = deferred<string | null>();
    const changed = { ...SIGNATURE, history: 'new-history' };
    const replacement = cache.prepare('session-a', changed, () => pending.promise);
    expect(cache.getCandidate('session-a')).toEqual({ signature: SIGNATURE, value: 'held' });
    pending.resolve('replacement');
    await expect(replacement).resolves.toBe('replacement');
    expect(cache.getCandidate('session-a')).toEqual({ signature: changed, value: 'replacement' });
  });

  it('invalidates on explicit invalidation or any changed signature field', async () => {
    const cache = new HeldSummaryCache<string>();
    let calls = 0;
    const prepare = async () => `summary-${++calls}`;
    await cache.prepare('session-a', SIGNATURE, prepare);
    const changedModel = { ...SIGNATURE, model: 'model-2' };
    await expect(cache.prepare('session-a', changedModel, prepare)).resolves.toBe('summary-2');
    cache.invalidate('session-a');
    expect(cache.get('session-a', changedModel)).toBeUndefined();
  });

  it('fences stale completion after invalidation and aborts its signal', async () => {
    const cache = new HeldSummaryCache<string>();
    const stale = deferred<string | null>();
    let staleSignal: AbortSignal | undefined;
    const staleResult = cache.prepare('session-a', SIGNATURE, (signal) => {
      staleSignal = signal;
      return stale.promise;
    });
    await Promise.resolve();
    cache.invalidate('session-a');
    expect(staleSignal?.aborted).toBe(true);

    const currentResult = cache.prepare('session-a', SIGNATURE, async () => 'current');
    stale.resolve('stale');
    await expect(staleResult).resolves.toBeNull();
    await expect(currentResult).resolves.toBe('current');
    expect(cache.get('session-a', SIGNATURE)).toBe('current');
  });

  it('reports why an in-flight preparation was cancelled', () => {
    // 被中断的 flight 对调用方只表现为「promise 永不落地 / resolve null」，而上游侧
    // 看到的是连接被关闭 —— 不把原因报出来，这条路径在日志里完全不可见。
    const events: Array<{ sessionId: string; reason: string }> = [];
    const cache = new HeldSummaryCache<string>({
      onFlightCancelled: (event) => events.push(event),
    });
    const never = () => new Promise<string | null>(() => undefined);

    void cache.prepare('session-a', SIGNATURE, never);
    // 同会话新签名到来 → 顶掉旧 flight。
    void cache.prepare('session-a', { ...SIGNATURE, history: 'history-2' }, never);
    void cache.prepare('session-b', SIGNATURE, never);
    // 显式失效 → invalidated。
    cache.invalidate('session-b');

    expect(events).toEqual([
      { reason: 'superseded', sessionId: 'session-a' },
      { reason: 'invalidated', sessionId: 'session-b' },
    ]);
  });

  it('reports capacity eviction separately from signature churn', () => {
    const events: Array<{ sessionId: string; reason: string }> = [];
    const cache = new HeldSummaryCache<string>({
      capacity: 1,
      onFlightCancelled: (event) => events.push(event),
    });
    const never = () => new Promise<string | null>(() => undefined);

    void cache.prepare('session-a', SIGNATURE, never);
    void cache.prepare('session-b', SIGNATURE, never);

    expect(events).toEqual([{ reason: 'capacity', sessionId: 'session-a' }]);
  });

  it('detaches a superseded flight without aborting its upstream request', async () => {
    // `detach` 语义：签名漂移时不掐断在飞请求（已付费的往返让它跑完），
    // 结果因 generation 失配被丢弃。这是「预生成每轮重发 + 每轮被断开」的修复点。
    const events: Array<{ sessionId: string; reason: string }> = [];
    const cache = new HeldSummaryCache<string>({
      supersedeInFlight: 'detach',
      onFlightCancelled: (event) => events.push(event),
    });
    const first = deferred<string | null>();
    let firstSignal: AbortSignal | undefined;
    const firstResult = cache.prepare('session-a', SIGNATURE, (signal) => {
      firstSignal = signal;
      return first.promise;
    });
    await Promise.resolve();

    const secondResult = cache.prepare(
      'session-a',
      { ...SIGNATURE, history: 'history-2' },
      async () => 'replacement',
    );

    // 观测照旧上报 superseded，但信号没有被 abort。
    expect(events).toEqual([{ reason: 'superseded', sessionId: 'session-a' }]);
    expect(firstSignal?.aborted).toBe(false);

    first.resolve('stale');
    await expect(firstResult).resolves.toBeNull();
    await expect(secondResult).resolves.toBe('replacement');
    expect(cache.get('session-a', { ...SIGNATURE, history: 'history-2' })).toBe('replacement');
  });

  it('still aborts on invalidation even when supersede mode is detach', async () => {
    // `invalidated` / `capacity` 是真正的资源回收，必须保持中断语义。
    const cache = new HeldSummaryCache<string>({ supersedeInFlight: 'detach' });
    const pending = deferred<string | null>();
    let signal: AbortSignal | undefined;
    const result = cache.prepare('session-a', SIGNATURE, (inner) => {
      signal = inner;
      return pending.promise;
    });
    await Promise.resolve();

    cache.invalidate('session-a');
    expect(signal?.aborted).toBe(true);
    pending.resolve('late');
    await expect(result).resolves.toBeNull();
  });

  it('evicts the least-recently-used session when capacity is exceeded', async () => {
    const cache = new HeldSummaryCache<string>({ capacity: 2 });
    await cache.prepare('session-a', SIGNATURE, async () => 'a');
    await cache.prepare('session-b', SIGNATURE, async () => 'b');
    expect(cache.get('session-a', SIGNATURE)).toBe('a');
    await cache.prepare('session-c', SIGNATURE, async () => 'c');
    expect(cache.get('session-a', SIGNATURE)).toBe('a');
    expect(cache.get('session-b', SIGNATURE)).toBeUndefined();
    expect(cache.get('session-c', SIGNATURE)).toBe('c');
  });

  it('suppresses retry after a failure until cooldown expires', async () => {
    let now = 1_000;
    const cache = new HeldSummaryCache<string>({ failureCooldownMs: 25, now: () => now });
    let calls = 0;
    await expect(
      cache.prepare('session-a', SIGNATURE, async () => {
        calls += 1;
        throw new Error('upstream failed');
      }),
    ).rejects.toThrow('upstream failed');
    await expect(
      cache.prepare('session-a', SIGNATURE, async () => 'unexpected'),
    ).resolves.toBeNull();
    expect(calls).toBe(1);
    now += 25;
    await expect(
      cache.prepare('session-a', SIGNATURE, async () => {
        calls += 1;
        return 'recovered';
      }),
    ).resolves.toBe('recovered');
    expect(calls).toBe(2);
  });
});

describe('isWithinCompactionLeadWindow', () => {
  it('includes the boundary but rejects invalid budgets', () => {
    expect(isWithinCompactionLeadWindow(100, 100)).toBe(true);
    expect(isWithinCompactionLeadWindow(101, 100)).toBe(false);
    expect(isWithinCompactionLeadWindow(Number.NaN, 100)).toBe(false);
    expect(isWithinCompactionLeadWindow(1, -1)).toBe(false);
  });
});
