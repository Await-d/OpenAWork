// @vitest-environment jsdom
/**
 * 会话置顶的跨设备同步回归。
 *
 * 现场缺陷：「换一台设备登录，会话列表的置顶就没了」。根因不是「没同步」，而是
 * **同步方向被判反了**——三处独立路径都会让一台「本地全是出厂默认值」的新设备把
 * 服务端记录覆盖掉：
 *
 * 1. 启动 GET 失败时无条件写 `pendingPush`：下次启动跳过 GET、本地优先全量 PUT，
 *    服务端的置顶与全部偏好被本机默认值覆盖。
 * 2. 未与远端对齐过的设备直接推全量：空 `pinnedSessions` 覆盖远端置顶。
 * 3. `workbenchLayoutMode` 同时被工作台现场通道与显示偏好通道写：现场回灌被误判成
 *    「用户改了偏好」，把同步推进本地优先分支。
 *
 * 另外补一条「历史记录缺 `pinnedSessions`」的补推：该字段是后加进网关 schema 的，
 * 在那之前写下的记录里根本没有它，而客户端的缺省策略是「保留本机值」——新设备上
 * 就是空，用户看到的是「我明明置顶过」。
 *
 * 本文件逐条锁住修复后的口径。相邻回归：
 * - `display-preferences-sync.test.ts`（正常双向同步 / 补推 / 置顶回灌）
 * - `workspace-state-sync.test.ts`（工作台现场快照的读写剔除）
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  createSettingsClient: vi.fn(),
  getDisplayPreferences: vi.fn(),
  putDisplayPreferences: vi.fn(),
}));

vi.mock('@openAwork/web-client', () => ({
  acquireRefresh: vi.fn(),
  createSettingsClient: mocks.createSettingsClient,
}));

type AuthModule = typeof import('../auth/auth.js');
type DisplayModule = typeof import('./display-preferences.js');
type UiModule = typeof import('../ui/uiState.js');
type SyncModule = typeof import('./display-preferences-sync.js');

const SYNC_META_KEY = 'openAwork-display-preferences-sync';
const UI_STATE_STORAGE_KEY = 'openAwork-ui-state';
/** 与 `uiState` 的 persist 声明保持一致；写错版本会触发 migrate。 */
const UI_STATE_STORAGE_VERSION = 30;
const GATEWAY_URL = 'https://gw.test';
const EMAIL = 'display@example.com';

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((nextResolve, nextReject) => {
    resolve = nextResolve;
    reject = nextReject;
  });
  return { promise, resolve, reject };
}

/**
 * 重新加载模块（保证模块级同步状态互不串扰）。
 *
 * `prepare` 在 import `uiState` **之前**运行，用于构造「本机早就有这些置顶」的
 * 水合场景——不能改用 `setState`，那会命中 store 订阅并被当成用户刚做的改动。
 */
async function loadModules(prepare?: () => void): Promise<{
  auth: AuthModule;
  display: DisplayModule;
  ui: UiModule;
  sync: SyncModule;
}> {
  const auth = await import('../auth/auth.js');
  const display = await import('./display-preferences.js');
  prepare?.();
  const ui = await import('../ui/uiState.js');
  const sync = await import('./display-preferences-sync.js');
  return { auth, display, ui, sync };
}

function setAuth(auth: AuthModule): void {
  auth.useAuthStore.setState({ accessToken: 'token-a', email: EMAIL, gatewayUrl: GATEWAY_URL });
}

function startBootstrap(sync: SyncModule): void {
  sync.useDisplayPreferencesSyncStore.getState().retry();
}

function readSyncMeta(): Record<string, unknown> {
  return JSON.parse(window.localStorage.getItem(SYNC_META_KEY) ?? '{}') as Record<string, unknown>;
}

/** 远端记录补上两个历史上被 schema 剥除的字段，避免触发无关的 legacy 补推 PUT。 */
function completeRecord(prefs: Record<string, unknown>): Record<string, unknown> {
  return {
    executionTraceMode: 'collapse-after-answer',
    showPinnedQuestion: true,
    ...prefs,
  };
}

async function waitUntil(assertion: () => void, timeoutMs = 3000): Promise<void> {
  const startedAt = Date.now();
  for (;;) {
    try {
      assertion();
      return;
    } catch (error) {
      if (Date.now() - startedAt > timeoutMs) throw error;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
}

beforeEach(() => {
  vi.resetModules();
  window.localStorage.clear();
  mocks.createSettingsClient.mockReset();
  mocks.getDisplayPreferences.mockReset();
  mocks.putDisplayPreferences.mockReset();
  mocks.createSettingsClient.mockImplementation(() => ({
    getDisplayPreferences: mocks.getDisplayPreferences,
    putDisplayPreferences: mocks.putDisplayPreferences,
  }));
  mocks.putDisplayPreferences.mockResolvedValue({ preferences: {}, updatedAt: null });
});

describe('置顶跨设备同步', () => {
  it('新设备首次登录 GET 失败不得标记 pendingPush：下次启动仍以远端为准', async () => {
    const first = await loadModules();
    setAuth(first.auth);
    mocks.getDisplayPreferences.mockRejectedValue(new Error('network down'));

    startBootstrap(first.sync);
    await waitUntil(() =>
      expect(first.sync.useDisplayPreferencesSyncStore.getState().status).toBe('error'),
    );

    // 本机没有任何用户改动 ⇒ 不能留下「本地优先」的标记。
    expect(readSyncMeta()['pendingPush']).toBe(false);

    // 模拟下次启动：localStorage 保留 meta，模块状态重置。
    vi.resetModules();
    mocks.getDisplayPreferences.mockResolvedValue({
      preferences: completeRecord({
        pinnedSessions: ['s-from-other-device'],
        themeStyle: 'ocean',
        workbenchLayoutMode: 'classic',
      }),
      updatedAt: '2026-10-12T00:00:00.000Z',
    });
    const second = await loadModules();
    setAuth(second.auth);

    startBootstrap(second.sync);
    await waitUntil(() =>
      expect(second.sync.useDisplayPreferencesSyncStore.getState().status).toBe('synced'),
    );

    expect(second.ui.useUIStateStore.getState().pinnedSessions).toEqual(['s-from-other-device']);
    // 回灌不等于要回推：一次 PUT 都不该发生。
    expect(mocks.putDisplayPreferences).not.toHaveBeenCalled();
  });

  it('未对齐设备的 pendingPush 不跳过 GET：先建立基线，再连同用户置顶一起推上去', async () => {
    const first = await loadModules();
    setAuth(first.auth);
    mocks.getDisplayPreferences.mockRejectedValue(new Error('network down'));
    startBootstrap(first.sync);
    await waitUntil(() =>
      expect(first.sync.useDisplayPreferencesSyncStore.getState().status).toBe('error'),
    );

    // 用户在离线状态下改了主题、并置顶了一条会话。
    first.display.useDisplayPreferencesStore.getState().setThemeStyle('ocean');
    first.ui.useUIStateStore.getState().togglePinSession('s-local');
    // 等过防抖窗口（此时 remoteSyncReady 为 false，flushPush 直接 return，不发请求）。
    await new Promise((resolve) => setTimeout(resolve, 650));
    expect(mocks.putDisplayPreferences).not.toHaveBeenCalled();
    expect(readSyncMeta()['pendingPush']).toBe(true);
    expect(readSyncMeta()['pinnedDirty']).toBe(true);

    // 下次启动：网络恢复。必须**先 GET**（本地没有可信基线，不能盲目本地优先）。
    vi.resetModules();
    mocks.getDisplayPreferences.mockReset();
    mocks.getDisplayPreferences.mockResolvedValue({
      preferences: completeRecord({
        pinnedSessions: ['s-from-other-device'],
        themeStyle: 'carbon',
      }),
      updatedAt: '2026-10-12T00:00:00.000Z',
    });
    const second = await loadModules();
    setAuth(second.auth);

    startBootstrap(second.sync);
    await waitUntil(() => expect(mocks.getDisplayPreferences).toHaveBeenCalledTimes(1));
    await waitUntil(() => expect(mocks.putDisplayPreferences).toHaveBeenCalled());

    const payload = mocks.putDisplayPreferences.mock.calls[0]?.[1] as Record<string, unknown>;
    // 用户在这台设备上的改动（主题 + 置顶）作为权威推上去：GET 已经建立基线。
    expect(payload['themeStyle']).toBe('ocean');
    expect(payload['pinnedSessions']).toEqual(['s-local']);
  });

  it('已对齐的设备照常推送置顶（守卫不能误伤正常同步）', async () => {
    const { auth, display, sync } = await loadModules();
    setAuth(auth);
    mocks.getDisplayPreferences.mockResolvedValue({
      preferences: completeRecord({ pinnedSessions: ['s-1'], themeStyle: 'carbon' }),
      updatedAt: '2026-10-12T00:00:00.000Z',
    });

    startBootstrap(sync);
    await waitUntil(() =>
      expect(sync.useDisplayPreferencesSyncStore.getState().status).toBe('synced'),
    );

    display.useDisplayPreferencesStore.getState().setThemeStyle('ocean');
    await waitUntil(() => expect(mocks.putDisplayPreferences).toHaveBeenCalled());

    const payload = mocks.putDisplayPreferences.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(payload['pinnedSessions']).toEqual(['s-1']);
    expect(payload['themeStyle']).toBe('ocean');
  });

  it('服务端记录缺 pinnedSessions 且本机非空：补推一次', async () => {
    const { auth, ui, sync } = await loadModules(() => {
      // 水合时就带着置顶（模拟「这台机器在旧版本上置顶过」）。
      window.localStorage.setItem(
        UI_STATE_STORAGE_KEY,
        JSON.stringify({
          state: { pinnedSessions: ['s-keep-1', 's-keep-2'], savedWorkspaces: [] },
          version: UI_STATE_STORAGE_VERSION,
        }),
      );
    });
    setAuth(auth);
    expect(ui.useUIStateStore.getState().pinnedSessions).toEqual(['s-keep-1', 's-keep-2']);

    mocks.getDisplayPreferences.mockResolvedValue({
      // 历史记录：schema 加 pinnedSessions 之前写入的，所以没有该键。
      preferences: completeRecord({ themeStyle: 'carbon' }),
      updatedAt: '2026-10-12T00:00:00.000Z',
    });

    startBootstrap(sync);
    await waitUntil(() => expect(mocks.putDisplayPreferences).toHaveBeenCalledTimes(1));

    const payload = mocks.putDisplayPreferences.mock.calls[0]?.[1] as Record<string, unknown>;
    // 只提交缺失键，服务端已有字段一个不碰。
    expect(payload).toEqual({ pinnedSessions: ['s-keep-1', 's-keep-2'] });
    // 本机置顶不能被回灌清掉。
    expect(ui.useUIStateStore.getState().pinnedSessions).toEqual(['s-keep-1', 's-keep-2']);
  });

  it('服务端记录缺 pinnedSessions 但本机为空：不补推（避免把空数组写上去）', async () => {
    const { auth, sync } = await loadModules();
    setAuth(auth);
    mocks.getDisplayPreferences.mockResolvedValue({
      preferences: completeRecord({ themeStyle: 'carbon' }),
      updatedAt: '2026-10-12T00:00:00.000Z',
    });

    startBootstrap(sync);
    await waitUntil(() =>
      expect(sync.useDisplayPreferencesSyncStore.getState().status).toBe('synced'),
    );
    // 给补推留出触发窗口。
    await new Promise((resolve) => setTimeout(resolve, 80));

    expect(mocks.putDisplayPreferences).not.toHaveBeenCalled();
  });

  it('换账号时本机置顶被清空，旧账号的置顶不会串给新账号', async () => {
    const { auth, ui, sync } = await loadModules(() => {
      // 上一个账号留下的本地状态：置顶 + 同步元信息都记着它。
      window.localStorage.setItem(
        UI_STATE_STORAGE_KEY,
        JSON.stringify({
          state: { pinnedSessions: ['s-old-account'], savedWorkspaces: [] },
          version: UI_STATE_STORAGE_VERSION,
        }),
      );
      window.localStorage.setItem(
        SYNC_META_KEY,
        JSON.stringify({
          ownerEmail: 'previous@example.com',
          pendingPush: false,
          aligned: true,
          pinnedDirty: false,
        }),
      );
    });
    setAuth(auth);
    expect(ui.useUIStateStore.getState().pinnedSessions).toEqual(['s-old-account']);

    mocks.getDisplayPreferences.mockResolvedValue({
      preferences: completeRecord({ pinnedSessions: ['s-new-account'] }),
      updatedAt: '2026-10-12T00:00:00.000Z',
    });

    startBootstrap(sync);
    await waitUntil(() =>
      expect(sync.useDisplayPreferencesSyncStore.getState().status).toBe('synced'),
    );

    // 只显示新账号的置顶。
    expect(ui.useUIStateStore.getState().pinnedSessions).toEqual(['s-new-account']);
    // 旧账号的置顶一次都不许出现在推送里。
    for (const call of mocks.putDisplayPreferences.mock.calls) {
      const payload = call[1] as Record<string, unknown>;
      expect(payload['pinnedSessions'] ?? []).not.toContain('s-old-account');
    }
  });

  it('GET 在途时布局被现场回灌改动：推送带上的是远端置顶，不是本机空数组', async () => {
    const { auth, ui, sync } = await loadModules();
    setAuth(auth);
    const deferred = createDeferred<{
      preferences: Record<string, unknown>;
      updatedAt: string;
    }>();
    mocks.getDisplayPreferences.mockReturnValue(deferred.promise);

    startBootstrap(sync);
    // 模拟 `applyPersistedUiStateSnapshot` 回灌工作台现场时改了布局：
    // display 通道的订阅会把它当成用户改动（`localDirty`）。
    await new Promise((resolve) => setTimeout(resolve, 30));
    ui.useUIStateStore.getState().setWorkbenchLayoutMode('classic');

    deferred.resolve({
      preferences: completeRecord({
        pinnedSessions: ['s-from-other-device'],
        workbenchLayoutMode: 'classic',
      }),
      updatedAt: '2026-10-12T00:00:00.000Z',
    });

    await waitUntil(() => expect(mocks.putDisplayPreferences).toHaveBeenCalled());
    const payload = mocks.putDisplayPreferences.mock.calls[0]?.[1] as Record<string, unknown>;
    // 本地优先推送前先把远端置顶并入本机：推上去的是另一台设备的置顶，
    // 而不是这台机器「还没读到过」的空数组。
    expect(payload['pinnedSessions']).toEqual(['s-from-other-device']);
    expect(ui.useUIStateStore.getState().pinnedSessions).toEqual(['s-from-other-device']);
  });
});
