// @vitest-environment jsdom
/**
 * 标签栏排序 / 置顶工作区的跨端同步回归。
 *
 * 与 `display-preferences-pinned-cross-device.test.ts` 同一套骨架，锁住两个新字段：
 * - `titlebarTabSortMode`：标量偏好，变化即推、远端可回灌；
 * - `pinnedWorkspaces`：与 `pinnedSessions` 同族的**整包替换**字段，未对齐且用户
 *   没在本机改过时**不得推送**——否则一台新设备的空数组会把另一端的置顶工作区清空。
 *
 * 两个 dirty 标记刻意独立：只改过会话置顶的设备不该顺手把远端的工作区置顶推空
 * （反之亦然），因此这里专门验证「只改其中一类」时的载荷。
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
const GATEWAY_URL = 'https://gw.test';
const EMAIL = 'tab-order@example.com';

async function loadModules(): Promise<{
  auth: AuthModule;
  display: DisplayModule;
  ui: UiModule;
  sync: SyncModule;
}> {
  const auth = await import('../auth/auth.js');
  const display = await import('./display-preferences.js');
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

/** 补上历史上被 schema 剥除的字段，避免触发无关的 legacy 补推 PUT。 */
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

describe('标签栏排序 / 置顶工作区跨端同步', () => {
  it('远端回灌：排序模式与置顶工作区都应用到本机，且不回推', async () => {
    const { auth, ui, sync } = await loadModules();
    setAuth(auth);
    mocks.getDisplayPreferences.mockResolvedValue({
      preferences: completeRecord({
        titlebarTabSortMode: 'recency',
        pinnedWorkspaces: ['/repo/a', 'conn-1::/srv/app'],
      }),
      updatedAt: '2026-12-01T00:00:00.000Z',
    });

    startBootstrap(sync);
    await waitUntil(() =>
      expect(sync.useDisplayPreferencesSyncStore.getState().status).toBe('synced'),
    );

    expect(ui.useUIStateStore.getState().titlebarTabSortMode).toBe('recency');
    expect(ui.useUIStateStore.getState().pinnedWorkspaces).toEqual(['/repo/a', 'conn-1::/srv/app']);
    expect(mocks.putDisplayPreferences).not.toHaveBeenCalled();
  });

  it('只改主题的设备不会清空远端置顶工作区：并入远端基线后再推', async () => {
    const first = await loadModules();
    setAuth(first.auth);
    mocks.getDisplayPreferences.mockRejectedValue(new Error('network down'));
    startBootstrap(first.sync);
    await waitUntil(() =>
      expect(first.sync.useDisplayPreferencesSyncStore.getState().status).toBe('error'),
    );

    // 用户只改了主题（没碰置顶工作区）。
    first.display.useDisplayPreferencesStore.getState().setThemeStyle('ocean');
    first.ui.useUIStateStore.getState().setTitlebarTabSortMode('recency');
    await new Promise((resolve) => setTimeout(resolve, 650));
    expect(mocks.putDisplayPreferences).not.toHaveBeenCalled();
    // 置顶工作区的 dirty 标记必须**没有**被置位：那是另一类用户意图。
    expect(readSyncMeta()['pinnedWorkspacesDirty']).toBeUndefined();

    vi.resetModules();
    mocks.getDisplayPreferences.mockReset();
    mocks.getDisplayPreferences.mockResolvedValue({
      preferences: completeRecord({
        pinnedWorkspaces: ['/repo/from-other-device'],
        themeStyle: 'carbon',
      }),
      updatedAt: '2026-12-01T00:00:00.000Z',
    });
    const second = await loadModules();
    setAuth(second.auth);

    startBootstrap(second.sync);
    await waitUntil(() => expect(mocks.putDisplayPreferences).toHaveBeenCalled());

    const payload = mocks.putDisplayPreferences.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(payload['themeStyle']).toBe('ocean');
    expect(payload['titlebarTabSortMode']).toBe('recency');
    // 关键不变量：本机没改过置顶工作区，就不能把「空数组」推上去。
    // 这条路径上 GET 已成功、`applyRemotePinnedOnly` 已把远端基线并入本机，
    // 因此载荷里是远端的值原样回推，而不是清空。
    expect(payload['pinnedWorkspaces']).toEqual(['/repo/from-other-device']);
  });

  it('用户在本机置顶工作区后：即使未对齐也作为权威推上去', async () => {
    const first = await loadModules();
    setAuth(first.auth);
    mocks.getDisplayPreferences.mockRejectedValue(new Error('network down'));
    startBootstrap(first.sync);
    await waitUntil(() =>
      expect(first.sync.useDisplayPreferencesSyncStore.getState().status).toBe('error'),
    );

    first.ui.useUIStateStore.getState().togglePinnedWorkspace('/repo/local');
    await new Promise((resolve) => setTimeout(resolve, 650));
    expect(readSyncMeta()['pinnedWorkspacesDirty']).toBe(true);

    vi.resetModules();
    mocks.getDisplayPreferences.mockReset();
    mocks.getDisplayPreferences.mockResolvedValue({
      preferences: completeRecord({ pinnedWorkspaces: ['/repo/from-other-device'] }),
      updatedAt: '2026-12-01T00:00:00.000Z',
    });
    const second = await loadModules();
    setAuth(second.auth);

    startBootstrap(second.sync);
    await waitUntil(() => expect(mocks.putDisplayPreferences).toHaveBeenCalled());

    const payload = mocks.putDisplayPreferences.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(payload['pinnedWorkspaces']).toEqual(['/repo/local']);
  });

  it('置顶工作区列表按整包替换回灌（取消置顶可被表达）', async () => {
    const { auth, ui, sync } = await loadModules();
    setAuth(auth);
    mocks.getDisplayPreferences.mockResolvedValue({
      preferences: completeRecord({ pinnedWorkspaces: [] }),
      updatedAt: '2026-12-01T00:00:00.000Z',
    });

    startBootstrap(sync);
    await waitUntil(() =>
      expect(sync.useDisplayPreferencesSyncStore.getState().status).toBe('synced'),
    );

    // 远端显式空数组 = 用户在所有设备上都没有置顶工作区，本机必须跟随清空。
    expect(ui.useUIStateStore.getState().pinnedWorkspaces).toEqual([]);
  });
});
