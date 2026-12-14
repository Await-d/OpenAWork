// @vitest-environment jsdom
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
 * 每个用例重置模块缓存后重新加载，保证模块级同步状态（scope / 快照 / 队列）互不串扰。
 * `prepareDisplay` 在同步模块注册订阅之前运行，用于构造「本机已有设置」的初始状态。
 */
async function loadModules(options?: {
  prepareDisplay?: (display: DisplayModule) => void;
}): Promise<{ auth: AuthModule; display: DisplayModule; ui: UiModule; sync: SyncModule }> {
  const auth = await import('../auth/auth.js');
  const display = await import('./display-preferences.js');
  options?.prepareDisplay?.(display);
  const ui = await import('../ui/uiState.js');
  const sync = await import('./display-preferences-sync.js');
  return { auth, display, ui, sync };
}

function setAuth(
  auth: AuthModule,
  overrides?: { accessToken?: string; email?: string; gatewayUrl?: string },
): void {
  auth.useAuthStore.setState({
    accessToken: overrides?.accessToken ?? 'token-a',
    email: overrides?.email ?? EMAIL,
    gatewayUrl: overrides?.gatewayUrl ?? GATEWAY_URL,
  });
}

/** 触发一次启动方向决策（与 `useDisplayPreferencesSyncBootstrap` 同一入口，免去 React 渲染）。 */
function startBootstrap(sync: SyncModule): void {
  sync.useDisplayPreferencesSyncStore.getState().retry();
}

/**
 * 给 mock 的「服务端已有记录」补上两个历史上被 schema 剥除的字段。
 *
 * 修复后真实记录都含它们；不补的话 `backfillLegacyFields` 会按设计多发一次补推（
 * PUT 只带这两个键），把那些「本次不该有 PUT」的断言误报成失败。
 */
function completeRecord(prefs: Record<string, unknown>): Record<string, unknown> {
  return {
    executionTraceMode: 'collapse-after-answer',
    showPinnedQuestion: true,
    ...prefs,
  };
}

async function waitUntil(assertion: () => void, timeoutMs = 2000): Promise<void> {
  const startedAt = Date.now();
  for (;;) {
    try {
      assertion();
      return;
    } catch (error) {
      if (Date.now() - startedAt > timeoutMs) {
        throw error;
      }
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
});

describe('display preferences remote sync', () => {
  it('服务端已有记录时应用远端值（含主题镜像 key），且不回推', async () => {
    const { auth, display, ui, sync } = await loadModules();
    setAuth(auth);
    mocks.getDisplayPreferences.mockResolvedValue({
      preferences: completeRecord({
        themeMode: 'dark',
        themeStyle: 'ocean',
        showMetaLine: false,
        messageLayout: 'split',
        workbenchLayoutMode: 'classic',
      }),
      updatedAt: '2026-10-12T00:00:00.000Z',
    });

    startBootstrap(sync);

    await waitUntil(() =>
      expect(sync.useDisplayPreferencesSyncStore.getState().status).toBe('synced'),
    );
    const state = display.useDisplayPreferencesStore.getState();
    expect(state.themeMode).toBe('dark');
    expect(state.themeStyle).toBe('ocean');
    expect(state.showMetaLine).toBe(false);
    expect(state.messageLayout).toBe('split');
    expect(ui.useUIStateStore.getState().workbenchLayoutMode).toBe('classic');
    expect(window.localStorage.getItem('theme-style')).toBe('ocean');
    expect(window.localStorage.getItem('theme-mode')).toBe('dark');
    expect(mocks.putDisplayPreferences).not.toHaveBeenCalled();
  });

  it('服务端记录缺字段时只补缺失键，不用本机值覆盖服务端已有字段', async () => {
    const { auth, display, sync } = await loadModules();
    setAuth(auth);
    // 旧记录：`executionTraceMode` / `showPinnedQuestion` 曾被网关 schema 静默剥除，
    // 所以服务端记录里根本没有这两个键。
    mocks.getDisplayPreferences.mockResolvedValue({
      preferences: { themeStyle: 'ocean', themeMode: 'dark', metaLineScope: 'all' },
      updatedAt: '2026-10-12T00:00:00.000Z',
    });
    mocks.putDisplayPreferences.mockResolvedValue({
      preferences: {},
      updatedAt: '2026-10-12T00:00:10.000Z',
    });

    startBootstrap(sync);

    await waitUntil(() => expect(mocks.putDisplayPreferences).toHaveBeenCalledTimes(1), 3000);
    const patch = mocks.putDisplayPreferences.mock.calls[0]?.[1] as Record<string, unknown>;

    // 缺的键必须补上，否则用户换设备后这两项静默回落默认值。
    expect(patch).toHaveProperty('executionTraceMode');
    expect(patch).toHaveProperty('showPinnedQuestion');
    // 服务端已有的键一个都不能带：PUT 是读旧合并，带上就是拿本机值覆盖另一端的改动。
    expect(patch).not.toHaveProperty('themeStyle');
    expect(patch).not.toHaveProperty('themeMode');
    expect(patch).not.toHaveProperty('metaLineScope');

    // 补推属于历史数据维护，不能影响「已同步」的判定。
    await waitUntil(() =>
      expect(sync.useDisplayPreferencesSyncStore.getState().status).toBe('synced'),
    );
    // 远端已有值照常应用。
    expect(display.useDisplayPreferencesStore.getState().themeStyle).toBe('ocean');
    expect(display.useDisplayPreferencesStore.getState().metaLineScope).toBe('all');
  });

  it('服务端记录完整时一次补推都不发', async () => {
    const { auth, display, sync } = await loadModules();
    setAuth(auth);
    // 用本机全量口径构造一条「完整」记录：每个键都存在（值不重要）。
    const completeRecord: Record<string, unknown> = {
      ...display.pickDisplayPreferenceValues(display.useDisplayPreferencesStore.getState()),
      workbenchLayoutMode: 'fusion',
      pinnedSessions: [],
    };
    mocks.getDisplayPreferences.mockResolvedValue({
      preferences: completeRecord,
      updatedAt: '2026-10-12T00:00:00.000Z',
    });

    startBootstrap(sync);
    await waitUntil(() =>
      expect(sync.useDisplayPreferencesSyncStore.getState().status).toBe('synced'),
    );

    // 给补推留出触发窗口：键都齐时它必须直接返回，不能变成「每次启动多一次 PUT」。
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mocks.putDisplayPreferences).not.toHaveBeenCalled();
  });

  it('补推失败只记日志，不把已达成的 synced 改判成 error', async () => {
    const { auth, sync } = await loadModules();
    setAuth(auth);
    mocks.getDisplayPreferences.mockResolvedValue({
      preferences: { themeStyle: 'ocean' },
      updatedAt: '2026-10-12T00:00:00.000Z',
    });
    mocks.putDisplayPreferences.mockRejectedValue(new Error('补齐失败'));

    startBootstrap(sync);

    await waitUntil(() => expect(mocks.putDisplayPreferences).toHaveBeenCalledTimes(1), 3000);
    // 这是维护动作，用户没做任何操作；把状态行刷成「同步失败」会是一个
    // 他既无法理解、也无法处理的错误（重试按钮点下去也只是再补一次历史字段）。
    expect(sync.useDisplayPreferencesSyncStore.getState().status).toBe('synced');
    expect(sync.useDisplayPreferencesSyncStore.getState().errorMessage).toBeNull();
  });

  it('服务端无记录时把本机已有设置作为种子推上去', async () => {
    const { auth, sync } = await loadModules({
      prepareDisplay: (display) => {
        display.useDisplayPreferencesStore.getState().setThemeStyle('sakura');
        display.useDisplayPreferencesStore.getState().setShowVoiceInputButton(false);
      },
    });
    setAuth(auth);
    mocks.getDisplayPreferences.mockResolvedValue({ preferences: null, updatedAt: null });
    mocks.putDisplayPreferences.mockResolvedValue({
      preferences: {},
      updatedAt: '2026-10-12T00:00:00.000Z',
    });

    startBootstrap(sync);

    await waitUntil(() => expect(mocks.putDisplayPreferences).toHaveBeenCalledTimes(1));
    const payload = mocks.putDisplayPreferences.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(payload['themeStyle']).toBe('sakura');
    expect(payload['showVoiceInputButton']).toBe(false);
    expect(payload).toHaveProperty('workbenchLayoutMode');
    await waitUntil(() =>
      expect(sync.useDisplayPreferencesSyncStore.getState().status).toBe('synced'),
    );
    const meta = JSON.parse(window.localStorage.getItem(SYNC_META_KEY) ?? '{}') as {
      ownerEmail?: string;
      pendingPush?: boolean;
    };
    expect(meta.ownerEmail).toBe(EMAIL);
    expect(meta.pendingPush).toBe(false);
  });

  it('启动 GET 失败时保留本地设置并给出错误状态', async () => {
    const { auth, display, sync } = await loadModules({
      prepareDisplay: (display) => {
        display.useDisplayPreferencesStore.getState().setThemeStyle('forest');
      },
    });
    setAuth(auth);
    mocks.getDisplayPreferences.mockRejectedValue(new Error('云端读取失败'));

    startBootstrap(sync);

    await waitUntil(() =>
      expect(sync.useDisplayPreferencesSyncStore.getState().status).toBe('error'),
    );
    expect(display.useDisplayPreferencesStore.getState().themeStyle).toBe('forest');
    expect(sync.useDisplayPreferencesSyncStore.getState().errorMessage).toBe('云端读取失败');
    expect(mocks.putDisplayPreferences).not.toHaveBeenCalled();
  });

  it('本地修改经 500ms 防抖合并成一次全量 PUT', async () => {
    const { auth, display, sync } = await loadModules();
    setAuth(auth);
    mocks.getDisplayPreferences.mockResolvedValue({
      preferences: completeRecord({ themeMode: 'dark' }),
      updatedAt: '2026-10-12T00:00:00.000Z',
    });
    mocks.putDisplayPreferences.mockResolvedValue({
      preferences: {},
      updatedAt: '2026-10-12T00:00:01.000Z',
    });

    startBootstrap(sync);
    await waitUntil(() =>
      expect(sync.useDisplayPreferencesSyncStore.getState().status).toBe('synced'),
    );

    display.useDisplayPreferencesStore.getState().setShowMetaLine(false);
    display.useDisplayPreferencesStore.getState().setShowMessageTimestamps(false);
    expect(mocks.putDisplayPreferences).not.toHaveBeenCalled();

    await waitUntil(() => expect(mocks.putDisplayPreferences).toHaveBeenCalledTimes(1));
    const payload = mocks.putDisplayPreferences.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(payload['showMetaLine']).toBe(false);
    expect(payload['showMessageTimestamps']).toBe(false);
    expect(payload['themeMode']).toBe('dark');
    expect(payload).toHaveProperty('workbenchLayoutMode');

    // 防抖窗口内两次修改只发一次请求；等待一个窗口期确认没有追加请求。
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(mocks.putDisplayPreferences).toHaveBeenCalledTimes(1);
  });

  it('防抖窗口内还没推送的改动也要立刻落 pendingPush', async () => {
    const { auth, display, sync } = await loadModules();
    setAuth(auth);
    mocks.getDisplayPreferences.mockResolvedValue({
      preferences: completeRecord({ themeStyle: 'carbon', themeMode: 'system' }),
      updatedAt: '2026-10-12T00:00:00.000Z',
    });
    mocks.putDisplayPreferences.mockResolvedValue({
      preferences: {},
      updatedAt: '2026-10-12T00:00:01.000Z',
    });

    startBootstrap(sync);
    await waitUntil(() =>
      expect(sync.useDisplayPreferencesSyncStore.getState().status).toBe('synced'),
    );

    // 用户切换主题，此刻 500ms 防抖还没到点，PUT 一次都没发出。
    display.useDisplayPreferencesStore.getState().setThemeStyle('ocean');
    expect(mocks.putDisplayPreferences).not.toHaveBeenCalled();

    // 关键不变量：标记必须**同步**写进 localStorage，而不是等 PUT 失败才写。
    // 缺了它，改动只活在内存里——防抖窗口内刷新 / 关页面 / 崩溃时，镜像 key 里是新主题、
    // 服务端还是旧主题，而下一次启动的 GET 是「远端为权威」，会把主题改回 carbon。
    // 用户看到的就是「刚选好的主题，刷新一下又变回去了」，且没有任何自愈标记可用。
    const meta = JSON.parse(window.localStorage.getItem(SYNC_META_KEY) ?? '{}') as {
      pendingPush?: boolean;
      ownerEmail?: string;
    };
    expect(meta.pendingPush).toBe(true);
    expect(meta.ownerEmail).toBe(EMAIL);

    // 收尾：等这条用例留下的防抖定时器跑完（它会成功 PUT 并清掉标记）。
    // 真实浏览器里「关页面」会一并销毁定时器，测试进程不会——不排空就会在**下一条**
    // 用例里多出一次 PUT，把那些按 `calls[0]` / `toHaveBeenCalledTimes(1)` 断言的行为
    // 判成失败。标记清除后的自愈路径由「PUT 失败后记录 pendingPush，下次启动跳过 GET
    // 直接推本地」那条用例覆盖，这里不重复。
    await waitUntil(() => expect(mocks.putDisplayPreferences).toHaveBeenCalledTimes(1), 3000);
  });

  it('PUT 失败后记录 pendingPush，下次启动跳过 GET 直接推本地', async () => {
    const first = await loadModules();
    setAuth(first.auth);
    mocks.getDisplayPreferences.mockResolvedValue({ preferences: null, updatedAt: null });
    mocks.putDisplayPreferences.mockRejectedValue(new Error('云端写入失败'));

    startBootstrap(first.sync);
    await waitUntil(() =>
      expect(first.sync.useDisplayPreferencesSyncStore.getState().status).toBe('error'),
    );
    const meta = JSON.parse(window.localStorage.getItem(SYNC_META_KEY) ?? '{}') as {
      ownerEmail?: string;
      pendingPush?: boolean;
    };
    expect(meta.pendingPush).toBe(true);
    expect(meta.ownerEmail).toBe(EMAIL);

    // 模拟重启：模块状态清零，但 localStorage（meta + 本地偏好）保留。
    vi.resetModules();
    mocks.getDisplayPreferences.mockClear();
    mocks.putDisplayPreferences.mockClear();
    mocks.putDisplayPreferences.mockResolvedValue({
      preferences: {},
      updatedAt: '2026-10-12T00:00:02.000Z',
    });

    const second = await loadModules();
    setAuth(second.auth);
    startBootstrap(second.sync);

    await waitUntil(() => expect(mocks.putDisplayPreferences).toHaveBeenCalledTimes(1));
    expect(mocks.getDisplayPreferences).not.toHaveBeenCalled();
    await waitUntil(() =>
      expect(second.sync.useDisplayPreferencesSyncStore.getState().status).toBe('synced'),
    );
    const healedMeta = JSON.parse(window.localStorage.getItem(SYNC_META_KEY) ?? '{}') as {
      pendingPush?: boolean;
    };
    expect(healedMeta.pendingPush).toBe(false);
  });

  it('换账号且服务端为空时重置为出厂默认，不把旧账号设置当种子', async () => {
    window.localStorage.setItem(
      SYNC_META_KEY,
      JSON.stringify({ ownerEmail: 'user-a@example.com' }),
    );
    const { auth, display, ui, sync } = await loadModules({
      prepareDisplay: (display) => {
        display.useDisplayPreferencesStore.getState().setThemeStyle('ocean');
        display.useDisplayPreferencesStore.getState().setThemeMode('dark');
        display.useDisplayPreferencesStore.getState().setShowMetaLine(false);
      },
    });
    setAuth(auth, { accessToken: 'token-b', email: 'user-b@example.com' });
    mocks.getDisplayPreferences.mockResolvedValue({ preferences: null, updatedAt: null });

    startBootstrap(sync);

    await waitUntil(() =>
      expect(sync.useDisplayPreferencesSyncStore.getState().status).toBe('synced'),
    );
    const state = display.useDisplayPreferencesStore.getState();
    expect(state.themeStyle).toBe('carbon');
    expect(state.themeMode).toBe('system');
    expect(state.showMetaLine).toBe(true);
    expect(ui.useUIStateStore.getState().workbenchLayoutMode).toBe('fusion');
    expect(mocks.putDisplayPreferences).not.toHaveBeenCalled();
  });

  it('本地在 GET 返回前有改动时保留本地并推上去自愈', async () => {
    const { auth, display, sync } = await loadModules();
    setAuth(auth);
    const deferred = createDeferred<{
      preferences: Record<string, unknown> | null;
      updatedAt: string | null;
    }>();
    mocks.getDisplayPreferences.mockReturnValue(deferred.promise);
    mocks.putDisplayPreferences.mockResolvedValue({
      preferences: {},
      updatedAt: '2026-10-12T00:00:03.000Z',
    });

    startBootstrap(sync);
    await waitUntil(() => expect(mocks.getDisplayPreferences).toHaveBeenCalledTimes(1));

    // 用户在 GET 返回前改了主题。
    display.useDisplayPreferencesStore.getState().setThemeStyle('sakura');

    deferred.resolve({
      preferences: { themeStyle: 'carbon' },
      updatedAt: '2026-10-12T00:00:00.000Z',
    });

    await waitUntil(() =>
      expect(sync.useDisplayPreferencesSyncStore.getState().status).toBe('synced'),
    );
    expect(display.useDisplayPreferencesStore.getState().themeStyle).toBe('sakura');
    await waitUntil(() => expect(mocks.putDisplayPreferences).toHaveBeenCalledTimes(1));
    const payload = mocks.putDisplayPreferences.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(payload['themeStyle']).toBe('sakura');
  });

  it('工作台布局变更会触发同步推送', async () => {
    const { auth, ui, sync } = await loadModules();
    setAuth(auth);
    mocks.getDisplayPreferences.mockResolvedValue({
      preferences: completeRecord({ themeMode: 'system' }),
      updatedAt: '2026-10-12T00:00:00.000Z',
    });
    mocks.putDisplayPreferences.mockResolvedValue({
      preferences: {},
      updatedAt: '2026-10-12T00:00:04.000Z',
    });

    startBootstrap(sync);
    await waitUntil(() =>
      expect(sync.useDisplayPreferencesSyncStore.getState().status).toBe('synced'),
    );

    ui.useUIStateStore.getState().setWorkbenchLayoutMode('classic');

    // 用「最后一次载荷含 classic」而不是「第一次调用」：上一条用例可能留下未到期的
    // 500ms 防抖推送，它会先打进本用例的 mock。断言目标不变——布局变更必须被推上去。
    await waitUntil(() => {
      const payload = mocks.putDisplayPreferences.mock.calls.at(-1)?.[1] as
        Record<string, unknown> | undefined;
      expect(payload?.['workbenchLayoutMode']).toBe('classic');
    });
  });

  it('同 scope 重新 bootstrap 时，GET 在途期间已成功推送的改动不会被旧响应回滚', async () => {
    const { auth, display, sync } = await loadModules();
    setAuth(auth);
    mocks.getDisplayPreferences.mockResolvedValueOnce({
      preferences: completeRecord({ themeStyle: 'ocean' }),
      updatedAt: '2026-10-12T00:00:00.000Z',
    });
    mocks.putDisplayPreferences.mockResolvedValue({
      preferences: {},
      updatedAt: '2026-10-12T00:00:07.000Z',
    });

    startBootstrap(sync);
    await waitUntil(() =>
      expect(sync.useDisplayPreferencesSyncStore.getState().status).toBe('synced'),
    );

    // token 刷新等导致的同 scope 重跑：第二次 GET 挂起不返回。
    const deferred = createDeferred<{
      preferences: Record<string, unknown> | null;
      updatedAt: string | null;
    }>();
    mocks.getDisplayPreferences.mockReturnValueOnce(deferred.promise);
    startBootstrap(sync);
    await waitUntil(() => expect(mocks.getDisplayPreferences).toHaveBeenCalledTimes(2));

    // 用户在 GET 在途期间修改并成功推送。
    display.useDisplayPreferencesStore.getState().setThemeStyle('sakura');
    await waitUntil(() => expect(mocks.putDisplayPreferences).toHaveBeenCalledTimes(1), 3000);

    // 旧 GET 响应（推送前的服务端数据）此刻才返回：不得回滚本地。
    // 计数用相对基线：前序用例可能留下未到期的防抖推送，绝对次数会把它算进来。
    const putsBeforeResolve = mocks.putDisplayPreferences.mock.calls.length;
    deferred.resolve({
      preferences: { themeStyle: 'ocean' },
      updatedAt: '2026-10-12T00:00:00.000Z',
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(display.useDisplayPreferencesStore.getState().themeStyle).toBe('sakura');
    expect(mocks.putDisplayPreferences.mock.calls.length).toBe(putsBeforeResolve);
  });

  it('改回快照值后走快进分支时会清除 pendingPush 标记', async () => {
    const { auth, display, sync } = await loadModules();
    setAuth(auth);
    mocks.getDisplayPreferences.mockResolvedValue({
      preferences: completeRecord({ themeStyle: 'ocean' }),
      updatedAt: '2026-10-12T00:00:00.000Z',
    });
    mocks.putDisplayPreferences.mockRejectedValueOnce(new Error('云端写入失败'));
    mocks.putDisplayPreferences.mockResolvedValue({
      preferences: {},
      updatedAt: '2026-10-12T00:00:08.000Z',
    });

    startBootstrap(sync);
    await waitUntil(() =>
      expect(sync.useDisplayPreferencesSyncStore.getState().status).toBe('synced'),
    );

    // 改一个值 → 推送失败 → 写入 pendingPush。
    display.useDisplayPreferencesStore.getState().setThemeStyle('sakura');
    await waitUntil(
      () => expect(sync.useDisplayPreferencesSyncStore.getState().status).toBe('error'),
      3000,
    );
    const failedMeta = JSON.parse(window.localStorage.getItem(SYNC_META_KEY) ?? '{}') as {
      pendingPush?: boolean;
    };
    expect(failedMeta.pendingPush).toBe(true);

    // 改回原值 → 载荷与已知远端快照一致 → 快进分支应同步清除标记，
    // 否则下次启动会跳过 GET 盲目覆盖服务端。
    display.useDisplayPreferencesStore.getState().setThemeStyle('ocean');
    await waitUntil(
      () => expect(sync.useDisplayPreferencesSyncStore.getState().status).toBe('synced'),
      3000,
    );
    const healedMeta = JSON.parse(window.localStorage.getItem(SYNC_META_KEY) ?? '{}') as {
      pendingPush?: boolean;
    };
    expect(healedMeta.pendingPush).toBe(false);
  });

  it('换账号且服务端已有部分记录时，缺失字段回落出厂默认而不是沿用旧账号', async () => {
    window.localStorage.setItem(
      SYNC_META_KEY,
      JSON.stringify({ ownerEmail: 'user-a@example.com' }),
    );
    const { auth, display, sync } = await loadModules({
      prepareDisplay: (display) => {
        display.useDisplayPreferencesStore.getState().setThemeStyle('ocean');
        display.useDisplayPreferencesStore.getState().setThemeMode('dark');
        display.useDisplayPreferencesStore.getState().setShowMetaLine(false);
      },
    });
    setAuth(auth, { accessToken: 'token-b', email: 'user-b@example.com' });
    mocks.getDisplayPreferences.mockResolvedValue({
      preferences: { themeMode: 'light' },
      updatedAt: '2026-10-12T00:00:00.000Z',
    });

    startBootstrap(sync);
    await waitUntil(() =>
      expect(sync.useDisplayPreferencesSyncStore.getState().status).toBe('synced'),
    );
    const state = display.useDisplayPreferencesStore.getState();
    expect(state.themeMode).toBe('light');
    expect(state.themeStyle).toBe('carbon');
    expect(state.showMetaLine).toBe(true);

    // 这里会发一次「历史字段补推」，但只能带缺失的那两个键：
    // 带上任何旧账号的值（themeStyle / showMetaLine / …）都意味着跨账号污染又回来了。
    const pushes = mocks.putDisplayPreferences.mock.calls;
    expect(pushes).toHaveLength(1);
    const patch = pushes[0]?.[1] as Record<string, unknown>;
    expect(Object.keys(patch).sort()).toEqual(['executionTraceMode', 'showPinnedQuestion']);
    expect(patch['executionTraceMode']).toBe('collapse-after-answer');
    expect(patch['showPinnedQuestion']).toBe(true);
  });

  it('远端非法或未知字段被忽略，本机值保留', async () => {
    const { auth, display, sync } = await loadModules();
    setAuth(auth);
    mocks.getDisplayPreferences.mockResolvedValue({
      preferences: {
        themeMode: 'neon',
        toolExpandedOverrides: { bash: true },
        unknownField: 'x',
        showMetaLine: false,
      },
      updatedAt: '2026-10-12T00:00:00.000Z',
    });

    startBootstrap(sync);
    await waitUntil(() =>
      expect(sync.useDisplayPreferencesSyncStore.getState().status).toBe('synced'),
    );
    const state = display.useDisplayPreferencesStore.getState();
    expect(state.themeMode).toBe('system');
    expect(state.toolExpandedOverrides).toEqual({
      bash: false,
      fileEdit: true,
      fileRead: false,
      mcp: false,
      skill: false,
      web: false,
      batch: false,
      other: false,
    });
    expect(state.showMetaLine).toBe(false);
  });

  it('pendingPush 属于其他账号时必须走 GET，而不是跳过 GET 盲目推本地', async () => {
    window.localStorage.setItem(
      SYNC_META_KEY,
      JSON.stringify({ pendingPush: true, ownerEmail: 'user-a@example.com' }),
    );
    const { auth, display, sync } = await loadModules();
    setAuth(auth, { accessToken: 'token-b', email: 'user-b@example.com' });
    mocks.getDisplayPreferences.mockResolvedValue({
      preferences: completeRecord({ themeStyle: 'forest' }),
      updatedAt: '2026-10-12T00:00:00.000Z',
    });

    startBootstrap(sync);
    await waitUntil(() =>
      expect(sync.useDisplayPreferencesSyncStore.getState().status).toBe('synced'),
    );
    expect(mocks.getDisplayPreferences).toHaveBeenCalledTimes(1);
    expect(mocks.putDisplayPreferences).not.toHaveBeenCalled();
    expect(display.useDisplayPreferencesStore.getState().themeStyle).toBe('forest');
  });

  it('GET 失败后重试成功时，失败期间的本地编辑会被推送上去', async () => {
    const { auth, display, sync } = await loadModules();
    setAuth(auth);
    mocks.getDisplayPreferences.mockRejectedValueOnce(new Error('云端读取失败'));
    mocks.getDisplayPreferences.mockResolvedValue({
      preferences: { themeStyle: 'ocean' },
      updatedAt: '2026-10-12T00:00:00.000Z',
    });
    mocks.putDisplayPreferences.mockResolvedValue({
      preferences: {},
      updatedAt: '2026-10-12T00:00:09.000Z',
    });

    startBootstrap(sync);
    await waitUntil(() =>
      expect(sync.useDisplayPreferencesSyncStore.getState().status).toBe('error'),
    );

    // GET 失败期间用户改动：同步方向未定，推送被拦截。
    display.useDisplayPreferencesStore.getState().setThemeStyle('sakura');
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(mocks.putDisplayPreferences).not.toHaveBeenCalled();
    expect(display.useDisplayPreferencesStore.getState().themeStyle).toBe('sakura');

    // 状态必须**仍为 error**：这里若被刷成 `pending`（「正在保存到账号…」），
    // 状态行上的「重试」按钮会随文案一起消失，而 `flushPush` 在方向未定时是直接
    // return 的——用户就卡在一个永远不变的「正在保存」上，唯一的出路是等下次启动。
    expect(sync.useDisplayPreferencesSyncStore.getState().status).toBe('error');

    // 手动重试：服务端有记录但本地有未推送改动 → 保留本地并推送。
    sync.useDisplayPreferencesSyncStore.getState().retry();
    await waitUntil(() => expect(mocks.putDisplayPreferences).toHaveBeenCalledTimes(1), 3000);
    const payload = mocks.putDisplayPreferences.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(payload['themeStyle']).toBe('sakura');
    expect(display.useDisplayPreferencesStore.getState().themeStyle).toBe('sakura');
  });

  it('远端置顶列表回灌到 uiState（跨端恢复），非法项被丢弃', async () => {
    const { auth, ui, sync } = await loadModules();
    setAuth(auth);
    mocks.getDisplayPreferences.mockResolvedValue({
      preferences: completeRecord({ pinnedSessions: ['s-1', 42, 's-2'] }),
      updatedAt: '2026-10-12T00:00:00.000Z',
    });

    startBootstrap(sync);
    await waitUntil(() =>
      expect(sync.useDisplayPreferencesSyncStore.getState().status).toBe('synced'),
    );

    expect(ui.useUIStateStore.getState().pinnedSessions).toEqual(['s-1', 's-2']);
    // 回灌不等于需要回推。
    expect(mocks.putDisplayPreferences).not.toHaveBeenCalled();
  });

  it('只有置顶变化才触发推送：面板开关等每端现场不携带置顶', async () => {
    const { auth, ui, sync } = await loadModules();
    setAuth(auth);
    mocks.getDisplayPreferences.mockResolvedValue({ preferences: null, updatedAt: null });
    mocks.putDisplayPreferences.mockResolvedValue({ preferences: {}, updatedAt: null });

    startBootstrap(sync);
    await waitUntil(() => expect(mocks.putDisplayPreferences).toHaveBeenCalledTimes(1), 3000);
    const seedPayload = mocks.putDisplayPreferences.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(seedPayload['pinnedSessions']).toEqual([]);

    // 每端现场变化（会话面板开关）不属于显示偏好，不应触发推送。
    ui.useUIStateStore.getState().setReviewPanelOpened(true);
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(mocks.putDisplayPreferences).toHaveBeenCalledTimes(1);

    // 置顶变化才推送，并且带上完整列表。
    ui.useUIStateStore.getState().togglePinSession('s-9');
    await waitUntil(() => expect(mocks.putDisplayPreferences).toHaveBeenCalledTimes(2), 3000);
    const pinPayload = mocks.putDisplayPreferences.mock.calls[1]?.[1] as Record<string, unknown>;
    expect(pinPayload['pinnedSessions']).toEqual(['s-9']);
  });

  it('跨重启遗留的 pendingPush 没有脏键时以远端为准，绝不拿本机默认值覆盖', async () => {
    // 现场：老版本客户端留下的 pendingPush 只有布尔、没有 dirtyKeys；本机 localStorage
    // 里没有任何显示偏好（新设备 / 清过缓存）——整片是出厂默认值。旧实现会跳过 GET 或
    // 走本地优先分支，把这份默认值整包写进服务端，另一台设备的真实配置就此消失。
    window.localStorage.setItem(
      SYNC_META_KEY,
      JSON.stringify({ ownerEmail: EMAIL, pendingPush: true, aligned: true }),
    );
    const { auth, display, sync } = await loadModules();
    setAuth(auth);
    mocks.getDisplayPreferences.mockResolvedValue({
      preferences: completeRecord({
        themeStyle: 'ocean',
        themeMode: 'dark',
        showMetaLine: false,
        messageLayout: 'split',
      }),
      updatedAt: '2026-10-12T00:00:00.000Z',
    });

    startBootstrap(sync);

    await waitUntil(() =>
      expect(sync.useDisplayPreferencesSyncStore.getState().status).toBe('synced'),
    );
    // 没有任何可归因到用户的字段：一次 PUT 都不该发生。
    expect(mocks.putDisplayPreferences).not.toHaveBeenCalled();
    // 本机被远端值填充（而不是停在默认值）。
    const state = display.useDisplayPreferencesStore.getState();
    expect(state.themeStyle).toBe('ocean');
    expect(state.themeMode).toBe('dark');
    expect(state.showMetaLine).toBe(false);
    expect(state.messageLayout).toBe('split');
    // 遗留标记被清掉，下次启动不会再来一遍。
    const meta = JSON.parse(window.localStorage.getItem(SYNC_META_KEY) ?? '{}') as {
      pendingPush?: boolean;
    };
    expect(meta.pendingPush).toBe(false);
  });

  it('本地优先推送只带用户改过的字段，其余字段回到远端基线', async () => {
    const { auth, display, sync } = await loadModules();
    setAuth(auth);
    const deferred = createDeferred<{
      preferences: Record<string, unknown> | null;
      updatedAt: string | null;
    }>();
    mocks.getDisplayPreferences.mockReturnValue(deferred.promise);
    mocks.putDisplayPreferences.mockResolvedValue({
      preferences: {},
      updatedAt: '2026-10-12T00:00:03.000Z',
    });

    startBootstrap(sync);
    await waitUntil(() => expect(mocks.getDisplayPreferences).toHaveBeenCalledTimes(1));

    // 用户在 GET 返回前只改了主题风格，其余字段仍是出厂默认值。
    display.useDisplayPreferencesStore.getState().setThemeStyle('sakura');

    deferred.resolve({
      preferences: completeRecord({
        themeStyle: 'carbon',
        themeMode: 'dark',
        showMetaLine: false,
        messageLayout: 'split',
        showVoiceInputButton: false,
      }),
      updatedAt: '2026-10-12T00:00:00.000Z',
    });

    await waitUntil(() => expect(mocks.putDisplayPreferences).toHaveBeenCalledTimes(1));
    const payload = mocks.putDisplayPreferences.mock.calls[0]?.[1] as Record<string, unknown>;
    // 载荷只带用户真改过的键——其余默认值一个都不许出现（否则就是覆盖远端老配置）。
    expect(payload['themeStyle']).toBe('sakura');
    expect(payload).not.toHaveProperty('themeMode');
    expect(payload).not.toHaveProperty('showMetaLine');
    expect(payload).not.toHaveProperty('messageLayout');
    expect(payload).not.toHaveProperty('showVoiceInputButton');
    // 本机未改过的字段回到远端基线，不能停在出厂默认值（否则两端显示不一致）。
    const state = display.useDisplayPreferencesStore.getState();
    expect(state.themeMode).toBe('dark');
    expect(state.showMetaLine).toBe(false);
    expect(state.messageLayout).toBe('split');
    expect(state.showVoiceInputButton).toBe(false);
    // 用户改过的值保留。
    expect(state.themeStyle).toBe('sakura');
  });

  it('新设备 GET 失败后改一项、重启再同步：只推那一项，远端老配置不被默认值覆盖', async () => {
    // 用户抱怨的现场：换客户端 / 清缓存后网关还没起，GET 失败；此时顺手改了一项设置。
    // 旧实现会在下次启动走「本地优先」全量推本机——而本机其余字段全是出厂默认值，
    // 于是另一台设备精心调好的主题 / 布局 / 消息展示被整片写成默认。
    const first = await loadModules();
    setAuth(first.auth);
    mocks.getDisplayPreferences.mockRejectedValue(new Error('网关未就绪'));
    startBootstrap(first.sync);
    await waitUntil(() =>
      expect(first.sync.useDisplayPreferencesSyncStore.getState().status).toBe('error'),
    );

    // 用户在失败状态下只改了一项，其余仍是出厂默认值。
    first.display.useDisplayPreferencesStore.getState().setShowMetaLine(false);

    // 模拟重启：模块状态清零，localStorage（sync meta + 本地偏好）保留。
    vi.resetModules();
    mocks.getDisplayPreferences.mockReset();
    mocks.putDisplayPreferences.mockReset();
    mocks.getDisplayPreferences.mockResolvedValue({
      preferences: completeRecord({
        themeStyle: 'ocean',
        themeMode: 'dark',
        messageLayout: 'split',
        showVoiceInputButton: false,
      }),
      updatedAt: '2026-10-12T00:00:00.000Z',
    });
    mocks.putDisplayPreferences.mockResolvedValue({
      preferences: {},
      updatedAt: '2026-10-12T00:00:05.000Z',
    });

    const second = await loadModules();
    setAuth(second.auth);
    startBootstrap(second.sync);

    await waitUntil(() =>
      expect(second.sync.useDisplayPreferencesSyncStore.getState().status).toBe('synced'),
    );
    await waitUntil(() => expect(mocks.putDisplayPreferences).toHaveBeenCalledTimes(1));

    const payload = mocks.putDisplayPreferences.mock.calls[0]?.[1] as Record<string, unknown>;
    // 只有用户真改过的那一项被推上去；其余默认值一个都不许出现。
    expect(payload['showMetaLine']).toBe(false);
    expect(payload).not.toHaveProperty('themeStyle');
    expect(payload).not.toHaveProperty('themeMode');
    expect(payload).not.toHaveProperty('messageLayout');
    expect(payload).not.toHaveProperty('showVoiceInputButton');

    // 本机未改过的字段回到远端老配置（而不是停在默认值）。
    const state = second.display.useDisplayPreferencesStore.getState();
    expect(state.themeStyle).toBe('ocean');
    expect(state.themeMode).toBe('dark');
    expect(state.messageLayout).toBe('split');
    expect(state.showVoiceInputButton).toBe(false);
  });

  it('GET 在途期间推送成功后用户又改：新改动继续推，不被收尾丢掉', async () => {
    // 这条守的是「以本机为准」那条分支的边界：它不能顺手把推送成功之后的新改动一起
    // 收尾掉（`finishSyncWithoutPush` 会清空脏键，那些改动既没落库也不会再重试）。
    const { auth, display, sync } = await loadModules();
    setAuth(auth);
    mocks.getDisplayPreferences.mockResolvedValueOnce({
      preferences: completeRecord({ themeStyle: 'ocean' }),
      updatedAt: '2026-10-12T00:00:00.000Z',
    });
    mocks.putDisplayPreferences.mockResolvedValue({
      preferences: {},
      updatedAt: '2026-10-12T00:00:07.000Z',
    });

    startBootstrap(sync);
    await waitUntil(() =>
      expect(sync.useDisplayPreferencesSyncStore.getState().status).toBe('synced'),
    );

    // 第二次 bootstrap：GET 挂起。
    const deferred = createDeferred<{
      preferences: Record<string, unknown> | null;
      updatedAt: string | null;
    }>();
    mocks.getDisplayPreferences.mockReturnValueOnce(deferred.promise);
    startBootstrap(sync);
    await waitUntil(() => expect(mocks.getDisplayPreferences).toHaveBeenCalledTimes(2));

    // 改动 A → 推送成功（服务端此刻已是 sakura）。
    display.useDisplayPreferencesStore.getState().setThemeStyle('sakura');
    await waitUntil(() => expect(mocks.putDisplayPreferences).toHaveBeenCalledTimes(1), 3000);

    // 推送成功后用户又改了 B，随后旧 GET 才返回（脏键集合此刻非空）。
    display.useDisplayPreferencesStore.getState().setShowMetaLine(false);
    deferred.resolve({
      preferences: { themeStyle: 'ocean' },
      updatedAt: '2026-10-12T00:00:00.000Z',
    });

    // B 必须被推上去，而不是被「以本机为准」的收尾静默丢掉。
    await waitUntil(() => {
      const payload = mocks.putDisplayPreferences.mock.calls.at(-1)?.[1] as
        Record<string, unknown> | undefined;
      expect(payload?.['showMetaLine']).toBe(false);
    });
    // 本机两项都在：A 没被旧快照回滚，B 没被收尾清掉。
    const state = display.useDisplayPreferencesStore.getState();
    expect(state.themeStyle).toBe('sakura');
    expect(state.showMetaLine).toBe(false);
  });

  it('脏键集合缺 pinnedSessions 时，远端置顶仍不得覆盖本机置顶', async () => {
    // 跨版本 / 手改可能留下「pinnedDirty 为真但脏键集合里没有 pinnedSessions」的不一致
    // 状态。此时「无脏键」分支若走无守卫的 applyRemoteValues，会绕过置顶守卫把远端
    // 旧置顶盖到本机——用户的置顶就白改了。
    const { auth, ui, sync } = await loadModules();
    setAuth(auth);
    ui.useUIStateStore.getState().setPinnedSessions(['local-pin']);
    // 模拟不一致：meta 里 pinnedDirty 为真，但脏键集合丢了。
    const meta = JSON.parse(window.localStorage.getItem(SYNC_META_KEY) ?? '{}') as Record<
      string,
      unknown
    >;
    window.localStorage.setItem(SYNC_META_KEY, JSON.stringify({ ...meta, dirtyKeys: [] }));
    mocks.getDisplayPreferences.mockResolvedValue({
      preferences: completeRecord({ pinnedSessions: ['remote-pin'] }),
      updatedAt: '2026-10-12T00:00:00.000Z',
    });

    startBootstrap(sync);
    await waitUntil(() =>
      expect(sync.useDisplayPreferencesSyncStore.getState().status).toBe('synced'),
    );

    expect(ui.useUIStateStore.getState().pinnedSessions).toEqual(['local-pin']);
  });
});
