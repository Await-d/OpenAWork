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
