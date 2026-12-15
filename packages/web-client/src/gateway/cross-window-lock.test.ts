import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createLocalStorageLeaseBackend,
  createWebLocksBackend,
  withCrossWindowLock,
  type CrossWindowLockBackend,
} from './cross-window-lock.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/**
 * `cross-window-lock` 的两条核心契约：跑在 `node` 环境（没有 `navigator.locks`、
 * 没有 `localStorage`）时必须**无锁直通**，不能因为「环境不支持」就把刷新卡死；
 * 有后端时必须真的在临界区内执行、并且无论成败都释放。
 */
describe('withCrossWindowLock', () => {
  it('无锁后端（node / RN / SSR）时直接执行', async () => {
    const result = await withCrossWindowLock('k', async () => 'done');
    expect(result).toBe('done');
  });

  it('显式传 backend: null 时直接执行', async () => {
    const result = await withCrossWindowLock('k', async () => 'done', { backend: null });
    expect(result).toBe('done');
  });

  it('取锁超时（acquire 返回 null）时仍在无锁状态下执行，不抛错', async () => {
    const acquire = vi.fn().mockResolvedValue(null);
    const backend: CrossWindowLockBackend = { acquire };

    const result = await withCrossWindowLock('k', async () => 'done', { backend, timeoutMs: 5 });

    expect(result).toBe('done');
    expect(acquire).toHaveBeenCalledWith('k', 5);
  });

  it('持锁期间执行，结束后释放', async () => {
    const events: string[] = [];
    const backend: CrossWindowLockBackend = {
      acquire: async () => ({
        release: () => {
          events.push('release');
        },
      }),
    };

    const result = await withCrossWindowLock(
      'k',
      async () => {
        events.push('run');
        return 'done';
      },
      { backend },
    );

    expect(result).toBe('done');
    expect(events).toEqual(['run', 'release']);
  });

  it('执行体抛错时同样释放锁（否则后续窗口永远等超时）', async () => {
    const release = vi.fn();
    const backend: CrossWindowLockBackend = { acquire: async () => ({ release }) };

    await expect(
      withCrossWindowLock(
        'k',
        async () => {
          throw new Error('boom');
        },
        { backend },
      ),
    ).rejects.toThrow('boom');

    expect(release).toHaveBeenCalledOnce();
  });
});

describe('createWebLocksBackend', () => {
  it('拿到锁后返回 handle，release 后原生回调才结束', async () => {
    let callbackFinished = false;
    const locks = {
      request: async <T>(_name: string, callback: () => Promise<T>): Promise<T> => {
        try {
          return await callback();
        } finally {
          callbackFinished = true;
        }
      },
    };

    const backend = createWebLocksBackend(locks);
    const handle = await backend.acquire('k', 1_000);

    expect(handle).not.toBeNull();
    // 锁仍被持有：原生回调还挂在 holder 上。
    expect(callbackFinished).toBe(false);

    handle?.release();
    // holder 解开后回调还要经过几层 await 才返回，用宏任务让出一次。
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(callbackFinished).toBe(true);
  });

  it('等锁超时返回 null，并让那把「迟早会排到」的锁立刻还回去', async () => {
    // 真实的 LockManager 在锁被占时会挂起回调；这里用一个永不结算的 request 模拟排队，
    // 手动持有回调，好在超时之后检查它是否仍会挂住。
    const queued: { callback: (() => Promise<unknown>) | null } = { callback: null };
    const locks = {
      request: <T>(_name: string, callback: () => Promise<T>): Promise<T> => {
        queued.callback = callback as () => Promise<unknown>;
        return new Promise<T>(() => {
          // 永不放行：模拟「锁一直被别的窗口占着」。
        });
      },
    };

    const backend = createWebLocksBackend(locks);
    const handle = await backend.acquire('k', 10);

    expect(handle).toBeNull();

    // 超时后浏览器才真的把锁交给这个回调：必须立刻结束（= 立刻释放），
    // 否则这把锁会被一个已经放弃的窗口长期占住。
    const callback = queued.callback;
    expect(callback).not.toBeNull();

    let releasedImmediately = false;
    await Promise.resolve(callback?.()).then(() => {
      releasedImmediately = true;
    });

    expect(releasedImmediately).toBe(true);
  });

  it('原生 request 失败时返回 null（调用方无锁执行）', async () => {
    const locks = {
      request: async () => {
        throw new Error('SecurityError');
      },
    };

    const backend = createWebLocksBackend(locks);
    await expect(backend.acquire('k', 1_000)).resolves.toBeNull();
  });
});

/** 内存版 storage：只实现锁后端真正用到的三个方法。 */
function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
  };
}

describe('createLocalStorageLeaseBackend', () => {
  it('已被占用时等到超时返回 null，释放后可再次获取', async () => {
    const storage = createMemoryStorage();
    const backend = createLocalStorageLeaseBackend(storage, { leaseTtlMs: 5_000, retryMs: 5 });

    const first = await backend.acquire('k', 500);
    expect(first).not.toBeNull();

    const second = await backend.acquire('k', 30);
    expect(second).toBeNull();

    first?.release();
    const third = await backend.acquire('k', 500);
    expect(third).not.toBeNull();
    third?.release();

    expect(storage.map.size).toBe(0);
  });

  it('租约过期后被别的窗口接管（进程被杀不会留下永久死锁）', async () => {
    const storage = createMemoryStorage();
    const backend = createLocalStorageLeaseBackend(storage, { leaseTtlMs: 5_000, retryMs: 5 });

    const first = await backend.acquire('k', 500);
    expect(first).not.toBeNull();

    // 模拟持有者进程消失：把租约写成已过期。
    const key = 'openawork:lock:k';
    const stale = JSON.parse(storage.map.get(key) ?? '{}') as Record<string, unknown>;
    storage.setItem(key, JSON.stringify({ owner: stale['owner'], expiresAt: Date.now() - 1 }));

    const second = await backend.acquire('k', 500);
    expect(second).not.toBeNull();

    second?.release();
    // 旧持有者的 release 不得删掉新持有者的锁。
    first?.release();
    expect(storage.map.has(key)).toBe(false);
  });

  it('release 只删自己那一份：被别人接管后不会误删对方的锁', async () => {
    const storage = createMemoryStorage();
    const backend = createLocalStorageLeaseBackend(storage, { leaseTtlMs: 5_000, retryMs: 5 });

    const handle = await backend.acquire('k', 500);
    expect(handle).not.toBeNull();

    // 模拟被另一个 owner 抢走（真实的过期接管路径）。
    const key = 'openawork:lock:k';
    storage.setItem(key, JSON.stringify({ owner: 'someone-else', expiresAt: Date.now() + 60_000 }));

    handle?.release();
    expect(storage.map.has(key)).toBe(true);
  });

  it('损坏的租约行当成空闲，直接接管（不会永久卡住）', async () => {
    const storage = createMemoryStorage();
    storage.setItem('openawork:lock:k', '{not json');

    const backend = createLocalStorageLeaseBackend(storage, { leaseTtlMs: 5_000, retryMs: 5 });
    const handle = await backend.acquire('k', 500);

    expect(handle).not.toBeNull();
    handle?.release();
  });
});

describe('resolveDefaultBackend 的环境选择', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('内网 HTTP（无 Web Locks）时回落 localStorage 租约，且只拦 setItem', async () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
    });
    // node 自带 navigator，但没有 locks —— 与内网 HTTP 下的浏览器同形。
    vi.stubGlobal('navigator', {});

    const { withCrossWindowLock: withLock } = await import('./cross-window-lock.js');

    let inLock = false;
    await withLock('k', async () => {
      inLock = store.has('openawork:lock:k');
      return null;
    });

    expect(inLock).toBe(true);
    // 释放后租约被清掉。
    expect(store.has('openawork:lock:k')).toBe(false);
  });

  it('存在 Web Locks 时优先用它，不写 localStorage', async () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
    });

    const request = vi.fn(async <T>(_name: string, callback: () => Promise<T>): Promise<T> =>
      callback(),
    );
    vi.stubGlobal('navigator', { locks: { request } });

    const { withCrossWindowLock: withLock } = await import('./cross-window-lock.js');
    await withLock('k', async () => null);

    expect(request).toHaveBeenCalledOnce();
    expect(store.size).toBe(0);
  });
});
