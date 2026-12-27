// @vitest-environment jsdom
/**
 * 工作台现场同步：本地为种子、远端回灌、GET 在途改动优先本地。
 *
 * 模块是「单例 + 模块级订阅」的形态，每个用例先 `resetModules` 再动态 import，
 * 保证订阅、去抖计时器与 scope 互不串味。
 */

import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const settingsMocks = vi.hoisted(() => ({
  getWorkspaceState: vi.fn(),
  putWorkspaceState: vi.fn(),
}));

let randomUuidCounter = 0;
vi.mock('@openAwork/web-client', () => ({
  createRandomUuid: () => `uuid-${(randomUuidCounter += 1)}`,
  createSettingsClient: () => ({
    getWorkspaceState: settingsMocks.getWorkspaceState,
    putWorkspaceState: settingsMocks.putWorkspaceState,
  }),
}));

const SCOPE = '__session__:session-a';
const TABS_KEY = `openawork:builtin-browser:tabs:v1:${SCOPE}`;
const BOOKMARKS_KEY = 'openawork:builtin-browser:bookmarks:v1';

const SAMPLE_TABS = {
  version: 1,
  activeTabId: 'tab-1',
  tabs: [
    {
      id: 'tab-1',
      url: 'https://example.test/app',
      title: 'App',
      history: ['https://example.test/app'],
      historyIndex: 0,
    },
  ],
};

type SyncModule = typeof import('./workspace-state-sync.js');
type UiStoreModule = typeof import('./uiState.js');
type AuthStoreModule = typeof import('../auth/auth.js');

interface Harness {
  sync: SyncModule;
  ui: UiStoreModule;
  auth: AuthStoreModule;
}

async function loadHarness(): Promise<Harness> {
  vi.resetModules();
  const sync = await import('./workspace-state-sync.js');
  const ui = await import('./uiState.js');
  const auth = (await import('../auth/auth.js')) as AuthStoreModule;
  auth.useAuthStore.setState({
    accessToken: 'token-1',
    email: 'ada@example.com',
    gatewayUrl: 'http://gateway.test',
  });
  return { sync, ui, auth };
}

beforeEach(() => {
  localStorage.clear();
  settingsMocks.getWorkspaceState.mockReset();
  settingsMocks.putWorkspaceState.mockReset();
  // 写入响应刻意不回传快照（只有 `updatedAt` / `byteSize`），mock 与新契约保持一致。
  settingsMocks.putWorkspaceState.mockResolvedValue({
    updatedAt: '2026-01-01T00:00:00.000Z',
    byteSize: 0,
  });
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.useRealTimers();
});

describe('collectBrowserTabsByWorkspace', () => {
  it('按作用域前缀枚举本地标签快照（含按会话分桶的键）', async () => {
    localStorage.setItem(TABS_KEY, JSON.stringify(SAMPLE_TABS));
    // 另一个会话作用域的现场同样按自己的键收进来：服务端按作用域分桶存储。
    localStorage.setItem(
      'openawork:builtin-browser:tabs:v1:__session__:session-b',
      JSON.stringify({
        version: 1,
        activeTabId: 't2',
        tabs: [
          {
            id: 't2',
            url: 'http://localhost:4173/',
            history: ['http://localhost:4173/'],
            historyIndex: 0,
          },
        ],
      }),
    );

    const { sync } = await loadHarness();
    const collected = sync.collectBrowserTabsByWorkspace();

    expect(collected[SCOPE]?.activeTabId).toBe('tab-1');
    expect(collected[SCOPE]?.tabs[0]?.url).toBe('https://example.test/app');
    expect(Object.keys(collected).sort()).toEqual([
      '__session__:session-a',
      '__session__:session-b',
    ]);
  });
});

describe('collectTeamLocalState', () => {
  it('收集 teamV2 打开状态与布局键，排除调试开关与运行时暂停标记', async () => {
    localStorage.setItem(
      'teamV2.sessionViewState',
      JSON.stringify({ 'team-1': { middleTab: 'graph' } }),
    );
    localStorage.setItem('teamV2.leftSidebar.collapsed', '1');
    localStorage.setItem('teamV2.cardWall.expanded.team-1', JSON.stringify(['card-a']));
    localStorage.setItem('teamV2.workflowCanvas.layout', JSON.stringify({ a: { x: 1, y: 2 } }));
    localStorage.setItem('teamV2.inboundComposer.enabled', '0');
    localStorage.setItem('teamV2.paused', '1');
    localStorage.setItem('unrelated-key', 'keep-out');

    const { sync } = await loadHarness();
    const collected = sync.collectTeamLocalState();

    expect(collected['teamV2.sessionViewState']).toBe(
      JSON.stringify({ 'team-1': { middleTab: 'graph' } }),
    );
    expect(collected['teamV2.leftSidebar.collapsed']).toBe('1');
    expect(collected['teamV2.cardWall.expanded.team-1']).toBe(JSON.stringify(['card-a']));
    expect(collected['teamV2.workflowCanvas.layout']).toBe(JSON.stringify({ a: { x: 1, y: 2 } }));
    expect(collected).not.toHaveProperty('teamV2.inboundComposer.enabled');
    expect(collected).not.toHaveProperty('teamV2.paused');
    expect(collected).not.toHaveProperty('unrelated-key');
  });
});

describe('workspace state bootstrap', () => {
  it('服务端无记录时以本地现场为种子推送', async () => {
    settingsMocks.getWorkspaceState.mockResolvedValue({ state: null, updatedAt: null });
    localStorage.setItem(TABS_KEY, JSON.stringify(SAMPLE_TABS));
    localStorage.setItem(
      BOOKMARKS_KEY,
      JSON.stringify([{ id: 'bm-1', url: 'https://example.test/', title: '站点', createdAt: 1 }]),
    );

    const { sync } = await loadHarness();
    renderHook(() => sync.useWorkspaceStateSyncBootstrap(true));

    await waitFor(() => expect(settingsMocks.putWorkspaceState).toHaveBeenCalledTimes(1));

    const payload = settingsMocks.putWorkspaceState.mock.calls[0]?.[1] as {
      uiState: Record<string, unknown>;
      bookmarks: unknown[];
      browserTabsByWorkspace: Record<string, { activeTabId: string }>;
    };
    expect(payload.uiState).toBeTypeOf('object');
    expect(payload.bookmarks).toHaveLength(1);
    expect(payload.browserTabsByWorkspace[SCOPE]?.activeTabId).toBe('tab-1');
  });

  it('服务端有快照且本地无改动时回灌（UI 状态 / 书签 / 标签页）', async () => {
    settingsMocks.getWorkspaceState.mockResolvedValue({
      state: {
        version: 1,
        uiStateVersion: 31,
        uiState: {
          browserPreviewUrlBySession: { [SCOPE]: 'http://localhost:5173' },
          rightOpen: true,
          rightTab: 'overview',
        },
        bookmarks: [
          { id: 'bm-remote', url: 'https://remote.test/', title: '远端书签', createdAt: 2 },
        ],
        browserTabsByWorkspace: {
          [SCOPE]: { tabs: SAMPLE_TABS.tabs, activeTabId: 'tab-remote' },
        },
      },
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    const { sync, ui } = await loadHarness();
    renderHook(() => sync.useWorkspaceStateSyncBootstrap(true));

    await waitFor(() =>
      expect(ui.useUIStateStore.getState().browserPreviewUrlBySession[SCOPE]).toBe(
        'http://localhost:5173',
      ),
    );
    expect(ui.useUIStateStore.getState().rightOpen).toBe(true);

    const storedBookmarks = JSON.parse(localStorage.getItem(BOOKMARKS_KEY) ?? '[]') as Array<{
      id: string;
    }>;
    expect(storedBookmarks[0]?.id).toBe('bm-remote');

    const storedTabs = JSON.parse(localStorage.getItem(TABS_KEY) ?? '{}') as {
      activeTabId?: string;
    };
    expect(storedTabs.activeTabId).toBe('tab-remote');

    // 回灌不等于需要回推：远端内容刚写回本地，不应立刻再 PUT 一次。
    expect(settingsMocks.putWorkspaceState).not.toHaveBeenCalled();
  });

  it('团队本地现场随快照推送，远端回灌时整体写回并派发重新读取事件', async () => {
    settingsMocks.getWorkspaceState.mockResolvedValue({
      state: {
        version: 1,
        uiStateVersion: 32,
        uiState: {},
        bookmarks: [],
        browserTabsByWorkspace: {},
        teamState: {
          'teamV2.sessionViewState': JSON.stringify({ 'team-1': { middleTab: 'graph' } }),
          'teamV2.leftSidebar.collapsed': '1',
        },
      },
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    localStorage.setItem('teamV2.workflowCanvas.layout', JSON.stringify({ stale: true }));

    const { sync } = await loadHarness();
    let appliedEvents = 0;
    const handler = () => {
      appliedEvents += 1;
    };
    window.addEventListener('openawork:team-state-applied', handler);
    try {
      renderHook(() => sync.useWorkspaceStateSyncBootstrap(true));

      await waitFor(() =>
        expect(localStorage.getItem('teamV2.sessionViewState')).toBe(
          JSON.stringify({ 'team-1': { middleTab: 'graph' } }),
        ),
      );
      expect(localStorage.getItem('teamV2.leftSidebar.collapsed')).toBe('1');
      // 整体替换：远端没有的团队现场键会被清掉。
      expect(localStorage.getItem('teamV2.workflowCanvas.layout')).toBeNull();
      expect(appliedEvents).toBeGreaterThan(0);
      expect(settingsMocks.putWorkspaceState).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('openawork:team-state-applied', handler);
    }
  });

  it('本地改动经去抖合并后推送，内容未变不重复 PUT', async () => {
    settingsMocks.getWorkspaceState.mockResolvedValue({ state: null, updatedAt: null });

    const { sync, ui } = await loadHarness();
    renderHook(() => sync.useWorkspaceStateSyncBootstrap(true));

    // 首次种子推送。
    await waitFor(() => expect(settingsMocks.putWorkspaceState).toHaveBeenCalledTimes(1));

    vi.useFakeTimers();
    act(() => {
      ui.useUIStateStore.getState().setRightOpen(true);
    });
    await act(async () => {
      vi.advanceTimersByTime(900);
    });
    expect(settingsMocks.putWorkspaceState).toHaveBeenCalledTimes(2);

    // 再写一次同样的值：内容没变，不该再打一次 PUT。
    act(() => {
      ui.useUIStateStore.getState().setRightOpen(true);
    });
    await act(async () => {
      vi.advanceTimersByTime(900);
    });
    expect(settingsMocks.putWorkspaceState).toHaveBeenCalledTimes(2);
  });

  it('上次推送失败（pendingPush）时跳过 GET，以本地为准推送', async () => {
    // `aligned: true` 是这条自愈路径的**前提**：只有读到过远端快照的机器，本地现场
    // 才等于「基线 + 用户改动」，跳过 GET 直接推才安全（未对齐的机器见下一条用例）。
    localStorage.setItem(
      'openAwork-workspace-state-sync',
      JSON.stringify({ ownerEmail: 'ada@example.com', pendingPush: true, aligned: true }),
    );
    localStorage.setItem(TABS_KEY, JSON.stringify(SAMPLE_TABS));

    const { sync } = await loadHarness();
    renderHook(() => sync.useWorkspaceStateSyncBootstrap(true));

    await waitFor(() => expect(settingsMocks.putWorkspaceState).toHaveBeenCalledTimes(1));
    // 本地优先自愈：不读远端，避免把远端旧值盖到本地未推成功的改动上。
    expect(settingsMocks.getWorkspaceState).not.toHaveBeenCalled();

    const payload = settingsMocks.putWorkspaceState.mock.calls[0]?.[1] as {
      browserTabsByWorkspace: Record<string, { activeTabId: string }>;
    };
    expect(payload.browserTabsByWorkspace[SCOPE]?.activeTabId).toBe('tab-1');
  });

  it('新设备 pendingPush 但从未对齐：不得跳过 GET，也不得把空现场推上去', async () => {
    // 现场：网关首次启动失败留下了 pendingPush（旧实现无条件标记），本机没有任何现场。
    // 旧实现会在这里跳过 GET、把空快照推上去，把另一台设备的标签页 / 面板布局 / 书签
    // 整片清空——用户从头到尾什么都没做。
    localStorage.setItem(
      'openAwork-workspace-state-sync',
      JSON.stringify({ ownerEmail: 'ada@example.com', pendingPush: true }),
    );
    settingsMocks.getWorkspaceState.mockResolvedValue({
      state: {
        version: 1,
        uiStateVersion: 31,
        uiState: { browserPreviewUrlBySession: { [SCOPE]: 'http://localhost:5173' } },
        bookmarks: [],
        browserTabsByWorkspace: {},
      },
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    const { sync, ui } = await loadHarness();
    renderHook(() => sync.useWorkspaceStateSyncBootstrap(true));

    // 未对齐 → 必须先 GET 建立基线，再决定要不要推。
    await waitFor(() => expect(settingsMocks.getWorkspaceState).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(ui.useUIStateStore.getState().browserPreviewUrlBySession[SCOPE]).toBe(
        'http://localhost:5173',
      ),
    );
    // 空现场绝不能推上去：那等于把远端的标签页 / 布局 / 书签清空。
    expect(settingsMocks.putWorkspaceState).not.toHaveBeenCalled();
  });

  it('本机没有持久化现场（换设备 / 清缓存）：无条件采用远端，启动噪声不回推', async () => {
    let resolveGet: ((value: { state: unknown; updatedAt: string }) => void) | null = null;
    settingsMocks.getWorkspaceState.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveGet = resolve;
        }),
    );

    const { sync, ui } = await loadHarness();
    renderHook(() => sync.useWorkspaceStateSyncBootstrap(true));

    await waitFor(() => expect(settingsMocks.getWorkspaceState).toHaveBeenCalledTimes(1));

    // 启动期自身写入的状态（例如路由 / 面板初始化）不算用户意图。
    act(() => {
      ui.useUIStateStore.getState().setRightOpen(true);
    });

    await act(async () => {
      resolveGet?.({
        state: {
          version: 1,
          uiStateVersion: 31,
          uiState: {
            browserPreviewUrlBySession: { [SCOPE]: 'http://localhost:5173' },
            rightOpen: false,
          },
          bookmarks: [],
          browserTabsByWorkspace: {},
        },
        updatedAt: '2026-01-01T00:00:00.000Z',
      });
    });

    await waitFor(() =>
      expect(ui.useUIStateStore.getState().browserPreviewUrlBySession[SCOPE]).toBe(
        'http://localhost:5173',
      ),
    );
    expect(ui.useUIStateStore.getState().rightOpen).toBe(false);
    expect(settingsMocks.putWorkspaceState).not.toHaveBeenCalled();
  });

  it('access token 轮换（仍是同一账号）不重跑同步方向决策', async () => {
    settingsMocks.getWorkspaceState.mockResolvedValue({ state: null, updatedAt: null });
    const { sync, auth } = await loadHarness();
    renderHook(() => sync.useWorkspaceStateSyncBootstrap(true));

    await waitFor(() => expect(settingsMocks.putWorkspaceState).toHaveBeenCalledTimes(1));
    expect(settingsMocks.getWorkspaceState).toHaveBeenCalledTimes(1);

    // 令牌轮换：值变了，但「有没有令牌」没变。effect 不该重跑，否则会重新 GET
    // 并把远端快照整包回灌（重写标签页 / 面板开关 / 布局）。
    act(() => {
      auth.useAuthStore.setState({ accessToken: 'token-2' });
    });

    await act(async () => {
      await Promise.resolve();
    });
    expect(settingsMocks.getWorkspaceState).toHaveBeenCalledTimes(1);
    expect(settingsMocks.putWorkspaceState).toHaveBeenCalledTimes(1);
  });

  it('登出（有令牌 → 无令牌）时重置同步现场', async () => {
    settingsMocks.getWorkspaceState.mockResolvedValue({ state: null, updatedAt: null });
    const { sync, auth } = await loadHarness();
    renderHook(() => sync.useWorkspaceStateSyncBootstrap(true));

    await waitFor(() => expect(settingsMocks.putWorkspaceState).toHaveBeenCalledTimes(1));

    act(() => {
      auth.useAuthStore.setState({ accessToken: null });
    });

    await act(async () => {
      await Promise.resolve();
    });
    // 登出后不再发起任何同步往返。
    expect(settingsMocks.getWorkspaceState).toHaveBeenCalledTimes(1);
    expect(settingsMocks.putWorkspaceState).toHaveBeenCalledTimes(1);
  });

  it('推送的工作台快照不携带置顶、面板开关与工作台布局（各有权威通道）', async () => {
    settingsMocks.getWorkspaceState.mockResolvedValue({ state: null, updatedAt: null });

    const { sync, ui } = await loadHarness();
    act(() => {
      ui.useUIStateStore.getState().togglePinSession('session-keep');
      ui.useUIStateStore.getState().setReviewPanelOpened(true);
      ui.useUIStateStore.getState().setWorkbenchLayoutMode('classic');
      ui.useUIStateStore.getState().setLeftSidebarOpen(true);
    });
    renderHook(() => sync.useWorkspaceStateSyncBootstrap(true));

    await waitFor(() => expect(settingsMocks.putWorkspaceState).toHaveBeenCalledTimes(1));
    const payload = settingsMocks.putWorkspaceState.mock.calls[0]?.[1] as {
      uiState: Record<string, unknown>;
    };
    // 置顶走显示偏好通道、面板开关是本端意图：都不能进整包 LWW 快照，
    // 否则另一端的任意一次 UI 变化就会把它们覆盖成旧值。
    expect(payload.uiState).not.toHaveProperty('pinnedSessions');
    expect(payload.uiState).not.toHaveProperty('reviewPanelOpened');
    // 侧栏开合按视口语义：桌面端 true = 侧栏常驻展开，紧凑视口 true = 模态抽屉打开。
    // 跨端同步会让手机登录回灌后抽屉重新盖住工作台。
    expect(payload.uiState).not.toHaveProperty('leftSidebarOpen');
    // 工作台布局同样由显示偏好通道负责。留在整包快照里会变成「两条通道写同一个键」：
    // 现场回灌会改掉它，display 通道的订阅又把它当成用户改动，把同步推进「本地优先」
    // 分支——新设备随后就会用默认值覆盖服务端的置顶与全部偏好。
    expect(payload.uiState).not.toHaveProperty('workbenchLayoutMode');
    // 其余现场字段照旧同步（不是把整份快照清空）。
    expect(payload.uiState).toHaveProperty('browserPreviewUrlBySession');
  });

  it('回灌历史快照时不得覆盖本端的置顶、面板开关与工作台布局', async () => {
    // 服务端记录是逐版本累积的：旧快照里仍然带着这几个键。
    settingsMocks.getWorkspaceState.mockResolvedValue({
      state: {
        version: 1,
        uiStateVersion: 31,
        uiState: {
          browserPreviewUrlBySession: { [SCOPE]: 'http://localhost:5173' },
          pinnedSessions: ['session-from-old-snapshot'],
          reviewPanelOpened: true,
          workbenchLayoutMode: 'classic',
          leftSidebarOpen: true,
        },
        bookmarks: [],
        browserTabsByWorkspace: {},
      },
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    const { sync, ui } = await loadHarness();
    act(() => {
      ui.useUIStateStore.getState().togglePinSession('session-local');
      ui.useUIStateStore.getState().setReviewPanelOpened(false);
      // 紧凑视口刚被「自动收起」按成 false 的侧栏。
      ui.useUIStateStore.getState().setLeftSidebarOpen(false);
    });

    renderHook(() => sync.useWorkspaceStateSyncBootstrap(true));

    // 现场字段（预览地址）照常回灌。
    await waitFor(() =>
      expect(ui.useUIStateStore.getState().browserPreviewUrlBySession[SCOPE]).toBe(
        'http://localhost:5173',
      ),
    );
    // 置顶 / 面板开关保留本端值，不被历史快照回滚。
    expect(ui.useUIStateStore.getState().pinnedSessions).toEqual(['session-local']);
    expect(ui.useUIStateStore.getState().reviewPanelOpened).toBe(false);
    // 侧栏开合同理：手机端抽屉不得被桌面推上去的 true 重新打开。
    expect(ui.useUIStateStore.getState().leftSidebarOpen).toBe(false);
    // 布局同理：权威是显示偏好通道，历史现场快照不能把它改回 classic。
    expect(ui.useUIStateStore.getState().workbenchLayoutMode).toBe('fusion');
  });
});
