// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest';

const STORAGE_KEY = 'auth-store';

/** 复现历史脏数据:指定 gatewayUrl 的持久化快照。 */
function persistedState(gatewayUrl: string): string {
  return JSON.stringify({
    state: {
      accessToken: 'token',
      refreshToken: 'refresh',
      tokenExpiresAt: null,
      email: 'admin@openAwork.local',
      gatewayUrl,
      webAccessEnabled: false,
      webPort: 3000,
      webExposeLan: false,
      customBaseUrl: '',
    },
    version: 0,
  });
}

/** 模拟另一个窗口写入登录态后的持久化内容。 */
function persistedTokens(accessToken: string | null, refreshToken: string | null): string {
  return JSON.stringify({
    state: {
      accessToken,
      refreshToken,
      tokenExpiresAt: null,
      email: 'admin@openAwork.local',
      gatewayUrl: 'http://gateway.test:3000',
      webAccessEnabled: false,
      webPort: 3000,
      webExposeLan: false,
      customBaseUrl: '',
    },
    version: 0,
  });
}

/** 派发一次「另一个窗口写入了 auth-store」的 storage 事件。 */
function dispatchStorageWrite(value: string): void {
  window.dispatchEvent(new StorageEvent('storage', { key: STORAGE_KEY, newValue: value }));
}

beforeEach(() => {
  vi.resetModules();
  window.localStorage.clear();
});

describe('useAuthStore 的网关地址', () => {
  it('空字符串写入时回落到默认地址(否则相对 baseUrl 会打到前端自身)', async () => {
    const { useAuthStore } = await import('./auth.js');

    useAuthStore.getState().setGatewayUrl('http://gateway.test:3000');
    useAuthStore.getState().setGatewayUrl('');

    expect(useAuthStore.getState().gatewayUrl).toBe('http://localhost:3000');
  });

  it('仅空白的写入同样回落到默认地址', async () => {
    const { useAuthStore } = await import('./auth.js');

    useAuthStore.getState().setGatewayUrl('   ');

    expect(useAuthStore.getState().gatewayUrl).toBe('http://localhost:3000');
  });

  it('合法地址写入时去掉尾部斜杠', async () => {
    const { useAuthStore } = await import('./auth.js');

    useAuthStore.getState().setGatewayUrl('http://gateway.test:8080///');

    expect(useAuthStore.getState().gatewayUrl).toBe('http://gateway.test:8080');
  });

  it('rehydrate 时把历史遗留的空网关地址就地修复', async () => {
    window.localStorage.setItem(STORAGE_KEY, persistedState(''));

    const { useAuthStore } = await import('./auth.js');

    expect(useAuthStore.getState().gatewayUrl).toBe('http://localhost:3000');
    expect(useAuthStore.getState().accessToken).toBe('token');
  });

  it('rehydrate 时把旧版同源推断留下的「页面自身来源」脏值修复', async () => {
    // jsdom 的 location.origin 为 http://localhost;旧版逻辑会把 dev server 端口(如
    // 5180)当成网关地址持久化,导致 /usage、/dev-logs 全部落到 SPA 兜底。
    window.localStorage.setItem(STORAGE_KEY, persistedState(window.location.origin));

    const { useAuthStore } = await import('./auth.js');

    expect(useAuthStore.getState().gatewayUrl).toBe('http://localhost:3000');
  });

  it('rehydrate 不会改写非空且非页面来源的自定义网关地址', async () => {
    window.localStorage.setItem(STORAGE_KEY, persistedState('http://gateway.test:8080'));

    const { useAuthStore } = await import('./auth.js');

    expect(useAuthStore.getState().gatewayUrl).toBe('http://gateway.test:8080');
  });
});

/**
 * 同一浏览器的多个窗口共享 localStorage，但每个窗口的 JS 上下文各自持有一份
 * 登录态内存。刷新令牌是单次轮换的，不跨窗口同步就意味着「另一个窗口刚刷的新令牌，
 * 本窗口完全不知道」，随后必然拿已作废的旧令牌吃 401 并把自己（连带对方）登出。
 */
describe('useAuthStore 的多窗口登录态同步', () => {
  it('其它窗口写入新令牌后，本窗口内存同步到新值', async () => {
    window.localStorage.setItem(STORAGE_KEY, persistedTokens('old-access', 'old-refresh'));

    const { useAuthStore } = await import('./auth.js');
    expect(useAuthStore.getState().refreshToken).toBe('old-refresh');

    const nextValue = persistedTokens('new-access', 'new-refresh');
    window.localStorage.setItem(STORAGE_KEY, nextValue);
    dispatchStorageWrite(nextValue);

    expect(useAuthStore.getState().accessToken).toBe('new-access');
    expect(useAuthStore.getState().refreshToken).toBe('new-refresh');
  });

  it('采纳其它窗口的令牌时不得回写存储（否则多窗口会来回乒乓）', async () => {
    window.localStorage.setItem(STORAGE_KEY, persistedTokens('old-access', 'old-refresh'));

    const { useAuthStore } = await import('./auth.js');

    const nextValue = persistedTokens('new-access', 'new-refresh');
    window.localStorage.setItem(STORAGE_KEY, nextValue);

    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');
    dispatchStorageWrite(nextValue);

    expect(useAuthStore.getState().refreshToken).toBe('new-refresh');
    expect(setItemSpy).not.toHaveBeenCalled();
    setItemSpy.mockRestore();
  });

  it('持久化里令牌为空时不采纳（不能把本窗口仍然有效的会话踢掉）', async () => {
    window.localStorage.setItem(STORAGE_KEY, persistedTokens('my-access', 'my-refresh'));

    const { useAuthStore } = await import('./auth.js');
    expect(useAuthStore.getState().refreshToken).toBe('my-refresh');

    const emptied = persistedTokens(null, null);
    window.localStorage.setItem(STORAGE_KEY, emptied);
    dispatchStorageWrite(emptied);

    expect(useAuthStore.getState().accessToken).toBe('my-access');
    expect(useAuthStore.getState().refreshToken).toBe('my-refresh');
  });

  it('无关键的 storage 事件不影响登录态', async () => {
    window.localStorage.setItem(STORAGE_KEY, persistedTokens('my-access', 'my-refresh'));

    const { useAuthStore } = await import('./auth.js');

    const nextValue = persistedTokens('other-access', 'other-refresh');
    window.localStorage.setItem('unrelated-store', nextValue);
    window.dispatchEvent(
      new StorageEvent('storage', { key: 'unrelated-store', newValue: nextValue }),
    );

    expect(useAuthStore.getState().refreshToken).toBe('my-refresh');
  });

  /**
   * 端到端接线：真刷新请求吃 401 时，必须能从持久化存储里拿到另一个窗口已轮换的
   * 令牌并重试成功，而不是直接 clearAuth。
   *
   * 注意这条用例刻意让「另一个窗口」在本窗口**请求往返期间**才写完 —— 前置探测
   * （锁外 / 锁内各一次）都发生在它之前，看不到更新的令牌。这样才能测到 401 之后
   * 的回读兜底分支，而不是被前置采纳直接短路掉。
   */
  it('刷新遇 401 后回读持久化，采纳其它窗口已轮换的令牌并重试成功', async () => {
    const { useAuthStore } = await import('./auth.js');

    // 本窗口内存里是那份已被轮换掉的旧令牌（setState 会同步回写存储）。
    useAuthStore.setState({
      accessToken: 'stale-access',
      refreshToken: 'stale-refresh',
      tokenExpiresAt: null,
    });

    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { refreshToken?: string };
      if (body.refreshToken === 'stale-refresh') {
        // 就在这次往返期间，另一个窗口完成轮换并写入了共享存储。
        window.localStorage.setItem(STORAGE_KEY, persistedTokens('peer-access', 'peer-refresh'));
        return new Response(JSON.stringify({ error: 'Invalid or expired refresh token' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          accessToken: 'next-access',
          refreshToken: 'next-refresh',
          expiresIn: '15m',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    // 不要用 `vi.stubGlobal` + `vi.unstubAllGlobals`：后者在 Node 22 + jsdom 下会
    // 连带把 `window.localStorage` 恢复成 undefined，导致后续用例的 beforeEach 抛错。
    // spyOn 只动 fetch，恢复范围与它严格对应。
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(fetchMock);

    try {
      await useAuthStore.getState().refreshAccessToken();
    } finally {
      fetchSpy.mockRestore();
    }

    // 两次请求：先吃 401，再用从持久化存储采纳来的令牌重试。
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const secondInit = fetchMock.mock.calls[1]?.[1] as RequestInit | undefined;
    expect(JSON.parse(String(secondInit?.body))).toEqual({ refreshToken: 'peer-refresh' });

    expect(useAuthStore.getState().accessToken).toBe('next-access');
    expect(useAuthStore.getState().refreshToken).toBe('next-refresh');
  });

  /**
   * 前置采纳：对端刚换出、access token 仍新鲜时，连锁都不用排队、请求也不用发。
   * 这是多窗口并发打开时最常见的结局，也是「多开窗口就掉登录态」被消掉的关键一步。
   */
  it('其它窗口已换好且令牌仍新鲜时，本窗口直接采用、不发刷新请求', async () => {
    const { useAuthStore } = await import('./auth.js');

    useAuthStore.setState({
      accessToken: 'stale-access',
      refreshToken: 'stale-refresh',
      tokenExpiresAt: null,
    });

    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        state: {
          accessToken: 'peer-access',
          refreshToken: 'peer-refresh',
          tokenExpiresAt: Date.now() + 10 * 60 * 1000,
          email: 'admin@openAwork.local',
          gatewayUrl: 'http://gateway.test:3000',
          webAccessEnabled: false,
          webPort: 3000,
          webExposeLan: false,
          customBaseUrl: '',
        },
        version: 0,
      }),
    );

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('unexpected fetch');
    });

    try {
      await useAuthStore.getState().refreshAccessToken();
    } finally {
      fetchSpy.mockRestore();
    }

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(useAuthStore.getState().accessToken).toBe('peer-access');
    expect(useAuthStore.getState().refreshToken).toBe('peer-refresh');
  });
});
