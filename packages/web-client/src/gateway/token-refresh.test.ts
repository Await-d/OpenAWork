import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { HttpError } from '../session/sessions.js';
import { withTokenRefresh } from './token-refresh.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('withTokenRefresh', () => {
  it('无 access token 时抛出中文 401 错误', async () => {
    const store = {
      getAccessToken: () => null,
      getRefreshToken: () => null,
      setTokens: vi.fn(),
      clearAuth: vi.fn(),
    };

    try {
      await withTokenRefresh('http://localhost:3000', store, async () => 'ok');
      throw new Error('expected withTokenRefresh to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(HttpError);
      expect((error as HttpError).status).toBe(401);
      expect((error as Error).message).toBe('当前未登录或访问令牌已失效。');
    }
  });
});

describe('acquireRefresh', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('并发调用只触发一次底层刷新请求', async () => {
    const { acquireRefresh } = await import('./token-refresh.js');
    const { refreshAccessToken } = await import('./auth.js');

    const refreshSpy = vi
      .spyOn(await import('./auth.js'), 'refreshAccessToken')
      .mockImplementation(async () => {
        // 模拟网络延迟，确保并发窗口
        await new Promise((r) => setTimeout(r, 50));
        return { accessToken: 'new-access', refreshToken: 'new-refresh', expiresIn: '15m' };
      });

    void refreshSpy;
    void refreshAccessToken;

    const store = {
      getAccessToken: () => 'old-access',
      getRefreshToken: () => 'old-refresh',
      setTokens: vi.fn(),
      clearAuth: vi.fn(),
    };

    // 并发 3 次调用
    const results = await Promise.all([
      acquireRefresh('http://localhost:3000', store),
      acquireRefresh('http://localhost:3000', store),
      acquireRefresh('http://localhost:3000', store),
    ]);

    // 三个调用都应该返回同一个新 token
    expect(results[0]).toBe('new-access');
    expect(results[1]).toBe('new-access');
    expect(results[2]).toBe('new-access');
    // setTokens 只应被调用一次（单飞）
    expect(store.setTokens).toHaveBeenCalledTimes(1);
  });

  it('无 refresh token 时返回 null 并清除认证', async () => {
    const { acquireRefresh } = await import('./token-refresh.js');

    const store = {
      getAccessToken: () => 'access',
      getRefreshToken: () => null,
      setTokens: vi.fn(),
      clearAuth: vi.fn(),
    };

    const result = await acquireRefresh('http://localhost:3000', store);
    expect(result).toBeNull();
    expect(store.clearAuth).toHaveBeenCalledOnce();
  });

  it('瞬态刷新失败保留登录态并抛出原始错误（不再清 auth）', async () => {
    const { acquireRefresh } = await import('./token-refresh.js');

    vi.spyOn(await import('./auth.js'), 'refreshAccessToken').mockRejectedValue(
      new Error('网络异常，刷新凭证失败。'),
    );

    const store = {
      getAccessToken: () => 'old-access',
      getRefreshToken: () => 'old-refresh',
      setTokens: vi.fn(),
      clearAuth: vi.fn(),
    };

    await expect(acquireRefresh('http://localhost:3000', store)).rejects.toThrow(
      '网络异常，刷新凭证失败。',
    );
    expect(store.clearAuth).not.toHaveBeenCalled();
    expect(store.setTokens).not.toHaveBeenCalled();
  });

  it('refresh token 被服务端拒绝（401）时清除登录态并返回 null', async () => {
    const { acquireRefresh } = await import('./token-refresh.js');
    const authModule = await import('./auth.js');

    vi.spyOn(authModule, 'refreshAccessToken').mockRejectedValue(
      new authModule.AuthRequestRejectedError('Invalid or expired refresh token', 401),
    );

    const store = {
      getAccessToken: () => 'old-access',
      getRefreshToken: () => 'old-refresh',
      setTokens: vi.fn(),
      clearAuth: vi.fn(),
    };

    await expect(acquireRefresh('http://localhost:3000', store)).resolves.toBeNull();
    expect(store.clearAuth).toHaveBeenCalledOnce();
    expect(store.setTokens).not.toHaveBeenCalled();
  });

  it('瞬态失败后单飞 promise 复位，下一次调用会重新发起刷新', async () => {
    const { acquireRefresh } = await import('./token-refresh.js');

    const refreshSpy = vi
      .spyOn(await import('./auth.js'), 'refreshAccessToken')
      .mockRejectedValueOnce(new Error('网络异常，刷新凭证失败。'))
      .mockResolvedValueOnce({
        accessToken: 'fresh-access',
        refreshToken: 'fresh-refresh',
        expiresIn: '15m',
      });

    const store = {
      getAccessToken: () => 'old-access',
      getRefreshToken: () => 'old-refresh',
      setTokens: vi.fn(),
      clearAuth: vi.fn(),
    };

    await expect(acquireRefresh('http://localhost:3000', store)).rejects.toThrow(
      '网络异常，刷新凭证失败。',
    );
    await expect(acquireRefresh('http://localhost:3000', store)).resolves.toBe('fresh-access');
    expect(refreshSpy).toHaveBeenCalledTimes(2);
    expect(store.clearAuth).not.toHaveBeenCalled();
  });

  it('401 被动刷新遇瞬态失败时抛出瞬态错误，而不是「登录态已过期」', async () => {
    const { withTokenRefresh } = await import('./token-refresh.js');
    const { HttpError } = await import('../session/sessions.js');

    vi.spyOn(await import('./auth.js'), 'refreshAccessToken').mockRejectedValue(
      new Error('网络异常，刷新凭证失败。'),
    );

    const store = {
      getAccessToken: () => 'stale-access',
      getRefreshToken: () => 'old-refresh',
      setTokens: vi.fn(),
      clearAuth: vi.fn(),
    };

    await expect(
      withTokenRefresh('http://localhost:3000', store, async () => {
        throw new HttpError('unauthorized', 401);
      }),
    ).rejects.toThrow('网络异常，刷新凭证失败。');
    expect(store.clearAuth).not.toHaveBeenCalled();
  });
});

describe('acquireRefresh 的多窗口令牌采纳', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  /**
   * 同一浏览器的多个窗口共享 localStorage，但刷新令牌是单次轮换的、内存状态互不
   * 相通：A 窗口轮换后，B 手里的旧令牌在网关侧已被删除。
   *
   * 修复后的顺序是「先采纳、再进锁、最后才发请求」，所以下面这些用例同时锁住两件事：
   * ① 能省掉刷新就别发（对端已经换好）；② 省不掉时绝不因 401 把登录态一起清掉。
   */
  it('对端刚轮换过且 access token 仍新鲜时，直接采用、一次刷新请求都不发', async () => {
    const { acquireRefresh } = await import('./token-refresh.js');

    const refreshSpy = vi.spyOn(await import('./auth.js'), 'refreshAccessToken');

    let currentRefreshToken = 'rotated-away-refresh';
    const store = {
      getAccessToken: () => 'stale-access',
      getRefreshToken: () => currentRefreshToken,
      setTokens: vi.fn(),
      clearAuth: vi.fn(),
      syncFromPersistentStorage: () => {
        currentRefreshToken = 'peer-refresh';
        return true;
      },
      // 对端刚换出来的一对，剩余有效期充足。
      getAccessTokenExpiresAt: () => Date.now() + 10 * 60 * 1000,
    };

    await expect(acquireRefresh('http://localhost:3000', store)).resolves.toBe('stale-access');

    // 关键：不再把注定 401 的那次刷新发出去。
    expect(refreshSpy).not.toHaveBeenCalled();
    expect(store.setTokens).not.toHaveBeenCalled();
    expect(store.clearAuth).not.toHaveBeenCalled();
  });

  it('采纳到的 access token 剩余有效期不足时仍走刷新，且用的是采纳来的 refresh token', async () => {
    const { acquireRefresh } = await import('./token-refresh.js');

    const refreshSpy = vi.spyOn(await import('./auth.js'), 'refreshAccessToken').mockResolvedValue({
      accessToken: 'peer-access-2',
      refreshToken: 'peer-refresh-2',
      expiresIn: '15m',
    });

    let currentRefreshToken = 'rotated-away-refresh';
    const store = {
      getAccessToken: () => 'stale-access',
      getRefreshToken: () => currentRefreshToken,
      setTokens: vi.fn(),
      clearAuth: vi.fn(),
      syncFromPersistentStorage: () => {
        currentRefreshToken = 'peer-refresh';
        return true;
      },
      // 只剩 5s：不敢直接用，宁可按正常路径再刷一次。
      getAccessTokenExpiresAt: () => Date.now() + 5_000,
    };

    await expect(acquireRefresh('http://localhost:3000', store)).resolves.toBe('peer-access-2');

    expect(refreshSpy).toHaveBeenCalledTimes(1);
    expect(refreshSpy.mock.calls[0]?.[1]).toBe('peer-refresh');
    expect(store.setTokens).toHaveBeenCalledWith('peer-access-2', 'peer-refresh-2', '15m');
    expect(store.clearAuth).not.toHaveBeenCalled();
  });

  it('持久化存储里没有更新的令牌时仍然登出（真失效不能被当成并发）', async () => {
    const { acquireRefresh } = await import('./token-refresh.js');
    const authModule = await import('./auth.js');

    const refreshSpy = vi
      .spyOn(authModule, 'refreshAccessToken')
      .mockRejectedValue(
        new authModule.AuthRequestRejectedError('Invalid or expired refresh token', 401),
      );

    const store = {
      getAccessToken: () => 'stale-access',
      getRefreshToken: () => 'dead-refresh',
      setTokens: vi.fn(),
      clearAuth: vi.fn(),
      syncFromPersistentStorage: () => false,
    };

    await expect(acquireRefresh('http://localhost:3000', store)).resolves.toBeNull();

    expect(refreshSpy).toHaveBeenCalledTimes(1);
    expect(store.clearAuth).toHaveBeenCalledOnce();
    expect(store.setTokens).not.toHaveBeenCalled();
  });

  it('回读到的令牌与刚被拒的那份相同则不重试，直接登出', async () => {
    const { acquireRefresh } = await import('./token-refresh.js');
    const authModule = await import('./auth.js');

    const refreshSpy = vi
      .spyOn(authModule, 'refreshAccessToken')
      .mockRejectedValue(
        new authModule.AuthRequestRejectedError('Invalid or expired refresh token', 401),
      );

    const store = {
      getAccessToken: () => 'stale-access',
      getRefreshToken: () => 'same-dead-refresh',
      setTokens: vi.fn(),
      clearAuth: vi.fn(),
      // 持久化里就是同一份（本窗口是唯一持有者），不构成「别的窗口已轮换」。
      syncFromPersistentStorage: () => true,
    };

    await expect(acquireRefresh('http://localhost:3000', store)).resolves.toBeNull();

    expect(refreshSpy).toHaveBeenCalledTimes(1);
    expect(store.clearAuth).toHaveBeenCalledOnce();
  });

  /**
   * 401 兜底分支必须继续存在：前置探测看不到更新的令牌，不代表对端不会在**刷新请求
   * 往返期间**写完。这条用例把 sync 的前两次（锁外 + 锁内前置探测）挡掉，只在 401
   * 之后的回读里才给出对端令牌。
   */
  it('刷新被拒后对端恰好写完新令牌 → 采纳并重试一次成功', async () => {
    const { acquireRefresh } = await import('./token-refresh.js');
    const authModule = await import('./auth.js');

    const refreshSpy = vi
      .spyOn(authModule, 'refreshAccessToken')
      .mockRejectedValueOnce(
        new authModule.AuthRequestRejectedError('Invalid or expired refresh token', 401),
      )
      .mockResolvedValueOnce({
        accessToken: 'peer-access-2',
        refreshToken: 'peer-refresh-2',
        expiresIn: '15m',
      });

    let currentRefreshToken = 'rotated-away-refresh';
    let syncCalls = 0;
    const store = {
      getAccessToken: () => 'stale-access',
      getRefreshToken: () => currentRefreshToken,
      setTokens: vi.fn(),
      clearAuth: vi.fn(),
      syncFromPersistentStorage: () => {
        syncCalls += 1;
        // 前置探测（锁外一次、锁内一次）时持久化里还没有更新的一对。
        if (syncCalls <= 2) return false;
        currentRefreshToken = 'peer-refresh';
        return true;
      },
    };

    await expect(acquireRefresh('http://localhost:3000', store)).resolves.toBe('peer-access-2');

    expect(refreshSpy).toHaveBeenCalledTimes(2);
    // 第二次请求必须用的是从持久化存储采纳来的令牌，而不是刚被拒的那份。
    expect(refreshSpy.mock.calls[1]?.[1]).toBe('peer-refresh');
    expect(store.setTokens).toHaveBeenCalledWith('peer-access-2', 'peer-refresh-2', '15m');
    expect(store.clearAuth).not.toHaveBeenCalled();
  });

  it('采纳来的令牌同样被拒时才登出（不多次重试）', async () => {
    const { acquireRefresh } = await import('./token-refresh.js');
    const authModule = await import('./auth.js');

    const refreshSpy = vi
      .spyOn(authModule, 'refreshAccessToken')
      .mockRejectedValue(
        new authModule.AuthRequestRejectedError('Invalid or expired refresh token', 401),
      );

    let currentRefreshToken = 'rotated-away-refresh';
    const store = {
      getAccessToken: () => 'stale-access',
      getRefreshToken: () => currentRefreshToken,
      setTokens: vi.fn(),
      clearAuth: vi.fn(),
      syncFromPersistentStorage: () => {
        currentRefreshToken = 'peer-refresh';
        return true;
      },
    };

    await expect(acquireRefresh('http://localhost:3000', store)).resolves.toBeNull();

    // 只发一次：用的是采纳来的令牌，被拒即认定真失效。
    expect(refreshSpy).toHaveBeenCalledTimes(1);
    expect(refreshSpy.mock.calls[0]?.[1]).toBe('peer-refresh');
    expect(store.clearAuth).toHaveBeenCalledOnce();
  });

  it('采纳来的令牌重试遇瞬态失败时保留登录态并抛出', async () => {
    const { acquireRefresh } = await import('./token-refresh.js');
    const authModule = await import('./auth.js');

    vi.spyOn(authModule, 'refreshAccessToken')
      .mockRejectedValueOnce(
        new authModule.AuthRequestRejectedError('Invalid or expired refresh token', 401),
      )
      .mockRejectedValueOnce(new Error('网络异常，刷新凭证失败。'));

    let currentRefreshToken = 'rotated-away-refresh';
    let syncCalls = 0;
    const store = {
      getAccessToken: () => 'stale-access',
      getRefreshToken: () => currentRefreshToken,
      setTokens: vi.fn(),
      clearAuth: vi.fn(),
      syncFromPersistentStorage: () => {
        syncCalls += 1;
        if (syncCalls <= 2) return false;
        currentRefreshToken = 'peer-refresh';
        return true;
      },
    };

    await expect(acquireRefresh('http://localhost:3000', store)).rejects.toThrow(
      '网络异常，刷新凭证失败。',
    );

    expect(store.clearAuth).not.toHaveBeenCalled();
  });
});

describe('acquireRefresh 的跨窗口锁接线', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /**
   * 锁不是正确性依赖，但接线错了会白等 2 秒或者干脆不刷新。这里用 `navigator.locks`
   * 的替身直接观察「刷新是否真的发生在锁内」。
   */
  it('刷新在 Web Locks 的临界区内执行，且结束后释放锁', async () => {
    const lockNames: string[] = [];
    let held = false;
    let refreshSawLockHeld = false;

    vi.stubGlobal('navigator', {
      locks: {
        request: async <T>(name: string, callback: () => Promise<T>): Promise<T> => {
          lockNames.push(name);
          held = true;
          try {
            return await callback();
          } finally {
            held = false;
          }
        },
      },
    });

    const { acquireRefresh } = await import('./token-refresh.js');
    vi.spyOn(await import('./auth.js'), 'refreshAccessToken').mockImplementation(async () => {
      refreshSawLockHeld = held;
      return { accessToken: 'fresh-access', refreshToken: 'fresh-refresh', expiresIn: '15m' };
    });

    const store = {
      getAccessToken: () => 'stale-access',
      getRefreshToken: () => 'old-refresh',
      setTokens: vi.fn(),
      clearAuth: vi.fn(),
    };

    await expect(acquireRefresh('http://localhost:3000', store)).resolves.toBe('fresh-access');

    expect(lockNames).toEqual(['openawork-auth-refresh']);
    expect(refreshSawLockHeld).toBe(true);
    // 释放后替身的 finally 才会跑：held 归位说明 handle 确实被 release 了。
    expect(held).toBe(false);
  });

  it('锁请求本身失败时照常刷新（绝不因拿不到锁而失败）', async () => {
    vi.stubGlobal('navigator', {
      locks: {
        request: async () => {
          throw new Error('locks unavailable');
        },
      },
    });

    const { acquireRefresh } = await import('./token-refresh.js');
    const refreshSpy = vi.spyOn(await import('./auth.js'), 'refreshAccessToken').mockResolvedValue({
      accessToken: 'fresh-access',
      refreshToken: 'fresh-refresh',
      expiresIn: '15m',
    });

    const store = {
      getAccessToken: () => 'stale-access',
      getRefreshToken: () => 'old-refresh',
      setTokens: vi.fn(),
      clearAuth: vi.fn(),
    };

    await expect(acquireRefresh('http://localhost:3000', store)).resolves.toBe('fresh-access');
    expect(refreshSpy).toHaveBeenCalledTimes(1);
  });
});

describe('withTokenRefresh 的前置等待（在飞刷新）', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('已有刷新在飞时先等它，用刷新后的 token 发一次请求，而不是先吃 401', async () => {
    const { acquireRefresh, withTokenRefresh } = await import('./token-refresh.js');

    vi.spyOn(await import('./auth.js'), 'refreshAccessToken').mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return { accessToken: 'fresh-access', refreshToken: 'fresh-refresh', expiresIn: '15m' };
    });

    const store = {
      getAccessToken: () => 'stale-access',
      getRefreshToken: () => 'old-refresh',
      setTokens: vi.fn(),
      clearAuth: vi.fn(),
    };

    // 模拟 rehydrate / 定时器已经触发了一轮刷新
    const pending = acquireRefresh('http://localhost:3000', store);

    const seen: string[] = [];
    const result = await withTokenRefresh('http://localhost:3000', store, async (token) => {
      seen.push(token);
      return 'ok';
    });

    expect(result).toBe('ok');
    // 关键：请求只发一次，且带的是刷新后的 token。
    // 改动前这里会拿到 'stale-access'，等于先上线吃一个 401 再回头重试。
    expect(seen).toEqual(['fresh-access']);
    await expect(pending).resolves.toBe('fresh-access');
  });

  it('在飞刷新瞬态失败时仍用当前 token 发出请求，不阻断也不清登录态', async () => {
    const { acquireRefresh, withTokenRefresh } = await import('./token-refresh.js');

    vi.spyOn(await import('./auth.js'), 'refreshAccessToken').mockRejectedValue(
      new Error('网络异常，刷新凭证失败。'),
    );

    const store = {
      getAccessToken: () => 'stale-access',
      getRefreshToken: () => 'old-refresh',
      setTokens: vi.fn(),
      clearAuth: vi.fn(),
    };

    const pending = acquireRefresh('http://localhost:3000', store);
    // 自己先挂一个 rejection 处理器，避免 vitest 报 unhandled rejection；
    // withTokenRefresh 内部 await 同一个 promise 并吞掉瞬态错误。
    const settled = pending.catch(() => 'rejected');

    const seen: string[] = [];
    const result = await withTokenRefresh('http://localhost:3000', store, async (token) => {
      seen.push(token);
      return 'ok';
    });

    expect(result).toBe('ok');
    // 回落到当前 token 照常发出，行为与改动前一致。
    expect(seen).toEqual(['stale-access']);
    expect(store.clearAuth).not.toHaveBeenCalled();
    await expect(settled).resolves.toBe('rejected');
  });
});
