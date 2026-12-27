import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import {
  DEFAULT_EXPANDED_DIRS_SESSION_KEY,
  DEFAULT_TERMINAL_PANEL_SESSION_KEY,
  EMPTY_EXPANDED_DIRS,
  EMPTY_READ_IDENTITY,
  REVIEW_PANEL_WIDTH_BOUNDS,
  SIDEBAR_PANEL_WIDTH_BOUNDS,
  TERMINAL_LAYOUT_MAX_DEPTH,
  TERMINAL_LAYOUT_MAX_NODES,
  TERMINAL_PANEL_CHROME_HEIGHT,
  TERMINAL_PANEL_HEIGHT_BOUNDS,
  TERMINAL_PANEL_POSITIONS,
  TERMINAL_PANEL_STORAGE_HEIGHT_BOUNDS,
  TERMINAL_MIN_PANE_HEIGHT,
  clampReviewPanelWidth,
  clampSidebarPanelWidth,
  clampTerminalPanelHeight,
  clampTerminalPanelHeightToBounds,
  normalizeExpandedDirsSessionKey,
  resolveEffectiveTerminalPanelPosition,
  resolveTerminalPanelHeightBounds,
  resolveTerminalPanelHeightWithPaneFloor,
  readPersistedUiStateSnapshot,
  terminalPanelSessionKeyFor,
  useUIStateStore,
  useWorkspaceReadIdentity,
  type WorkspaceReadIdentity,
} from './uiState.js';
import type {
  TerminalLayout,
  TerminalPaneNode,
  TerminalSplitNode,
} from '../../components/chat/terminal/layout/types.js';

function resetLayoutState(): void {
  useUIStateStore.setState({
    activeTabId: null,
    closedSessionTabIds: [],
    collapsedSubagentParentIds: [],
    collapsedSubagentRunListBySession: {},
    activeChildSessionIdBySession: {},
    expandedDirsBySession: {},
    lastChatPath: null,
    reviewPanelOpened: false,
    reviewPanelWidth: REVIEW_PANEL_WIDTH_BOUNDS.default,
    sidebarPanelOpened: true,
    sidebarPanelWidth: SIDEBAR_PANEL_WIDTH_BOUNDS.default,
    tabs: [],
    teamEditorMode: 'overlay',
    teamSplitPos: 50,
    terminalLayoutBySession: {},
    terminalPanelHeight: TERMINAL_PANEL_HEIGHT_BOUNDS.default,
    terminalPanelHeightCustomized: false,
    terminalPanelMaximized: false,
    terminalPanelOpened: false,
    terminalPanelOpenedBySession: {},
    terminalPanelPosition: 'bottom',
    readIdentity: EMPTY_READ_IDENTITY,
    sidePanelActiveTab: 'review',
    sidePanelActiveTabBySession: {},
    workbenchLayoutMode: 'fusion',
    // 工作区列表是跨用例共享的单例 store 状态，不重置会让身份相关用例互相污染。
    savedWorkspaces: [],
    selectedWorkspacePath: null,
    selectedSshConnectionId: null,
    fileTreeRootPath: null,
  });
}

beforeEach(resetLayoutState);
afterEach(() => {
  vi.restoreAllMocks();
  resetLayoutState();
});

describe('useUIStateStore 浏览器设备预设', () => {
  it('设备预设写进 UI store，并随工作台现场快照同步', () => {
    const store = useUIStateStore.getState();
    store.setBrowserDevicePresetId('phone-375');

    expect(useUIStateStore.getState().browserDevicePresetId).toBe('phone-375');
    // 快照是跨设备同步的载荷：字段不在剥离名单里，才能跟着 tabs / 布局一起恢复。
    const snapshot = readPersistedUiStateSnapshot();
    expect(snapshot.state['browserDevicePresetId']).toBe('phone-375');
  });

  it('重复写入同一个预设不产生新的 state（避免无意义的整包快照推送）', () => {
    useUIStateStore.getState().setBrowserDevicePresetId('tablet-768');
    const before = useUIStateStore.getState();
    useUIStateStore.getState().setBrowserDevicePresetId('tablet-768');
    expect(useUIStateStore.getState()).toBe(before);
  });
});

describe('useUIStateStore tabs', () => {
  it('复用已打开的 session tab 并更新标题', () => {
    const firstTabId = useUIStateStore.getState().addSessionTab('s-1', '旧标题');
    const secondTabId = useUIStateStore.getState().addSessionTab('s-1', '新标题');

    const state = useUIStateStore.getState();
    expect(secondTabId).toBe(firstTabId);
    expect(state.tabs).toHaveLength(1);
    expect(state.tabs[0]?.title).toBe('新标题');
    expect(state.activeTabId).toBe(firstTabId);
  });

  it('关闭活跃 tab 后选择右侧相邻 tab', () => {
    const firstTabId = useUIStateStore.getState().addSessionTab('s-1', '会话一');
    const secondTabId = useUIStateStore.getState().addSessionTab('s-2', '会话二');
    useUIStateStore.getState().selectTab(firstTabId);

    const nextTab = useUIStateStore.getState().closeTab(firstTabId);

    expect(nextTab?.id).toBe(secondTabId);
    expect(useUIStateStore.getState().activeTabId).toBe(secondTabId);
  });

  it('按方向循环选择相邻 tab', () => {
    const firstTabId = useUIStateStore.getState().addDraftTab();
    const secondTabId = useUIStateStore.getState().addSessionTab('s-2', '会话二');
    useUIStateStore.getState().selectTab(secondTabId);

    const nextTab = useUIStateStore.getState().selectAdjacentTab('next');

    expect(nextTab?.id).toBe(firstTabId);
    expect(useUIStateStore.getState().activeTabId).toBe(firstTabId);
  });

  it('支持拖拽后的顺序重排', () => {
    const firstTabId = useUIStateStore.getState().addSessionTab('s-1', '会话一');
    const secondTabId = useUIStateStore.getState().addSessionTab('s-2', '会话二');

    useUIStateStore.getState().reorderTabs(0, 1);

    expect(useUIStateStore.getState().tabs.map((tab) => tab.id)).toEqual([secondTabId, firstTabId]);
  });

  it('closeTabs 批量关闭并落到最靠左被关闭位置的幸存标签', () => {
    const firstTabId = useUIStateStore.getState().addSessionTab('s-1', '会话一');
    const secondTabId = useUIStateStore.getState().addSessionTab('s-2', '会话二');
    const thirdTabId = useUIStateStore.getState().addDraftTab();
    useUIStateStore.getState().selectTab(secondTabId);

    const nextTab = useUIStateStore.getState().closeTabs([firstTabId, secondTabId]);

    expect(nextTab?.id).toBe(thirdTabId);
    expect(useUIStateStore.getState().activeTabId).toBe(thirdTabId);
    expect(useUIStateStore.getState().tabs.map((tab) => tab.id)).toEqual([thirdTabId]);
  });

  it('closeTabs 未命中任何标签时保持状态不变', () => {
    const firstTabId = useUIStateStore.getState().addSessionTab('s-1', '会话一');
    const tabsBefore = useUIStateStore.getState().tabs;

    const nextTab = useUIStateStore.getState().closeTabs(['not-exist']);

    expect(nextTab?.id).toBe(firstTabId);
    expect(useUIStateStore.getState().tabs).toBe(tabsBefore);
  });

  it('closeSessionTabs 按会话 id 关闭标签并记录待放行的会话', () => {
    const firstTabId = useUIStateStore.getState().addSessionTab('s-1', '会话一');
    const secondTabId = useUIStateStore.getState().addSessionTab('s-2', '会话二');
    useUIStateStore.getState().selectTab(firstTabId);

    const nextTab = useUIStateStore.getState().closeSessionTabs(['s-1']);

    expect(nextTab?.id).toBe(secondTabId);
    expect(useUIStateStore.getState().tabs.map((tab) => tab.id)).toEqual([secondTabId]);
    // 已删除会话在路由切走前需要被标记，避免顶部标签栏重新建回标签。
    expect(useUIStateStore.getState().closedSessionTabIds).toEqual(['s-1']);

    useUIStateStore.getState().clearClosedSessionTabIds();
    expect(useUIStateStore.getState().closedSessionTabIds).toEqual([]);
  });

  it('关闭草稿标签不会写入已删除会话标记', () => {
    const draftTabId = useUIStateStore.getState().addDraftTab();

    useUIStateStore.getState().closeTabs([draftTabId]);

    expect(useUIStateStore.getState().tabs).toEqual([]);
    expect(useUIStateStore.getState().closedSessionTabIds).toEqual([]);
  });

  it('重复「新建会话」只复用同一个草稿标签', () => {
    const firstDraftTabId = useUIStateStore.getState().addDraftTab('/ws/a');
    const secondDraftTabId = useUIStateStore.getState().addDraftTab('/ws/a');

    const state = useUIStateStore.getState();
    expect(secondDraftTabId).toBe(firstDraftTabId);
    expect(state.tabs).toHaveLength(1);
    expect(state.tabs[0]?.type).toBe('draft');
    expect(state.activeTabId).toBe(firstDraftTabId);
  });

  it('复用草稿标签时按最新工作区更新绑定路径', () => {
    const draftTabId = useUIStateStore.getState().addDraftTab('/ws/a');

    const nextDraftTabId = useUIStateStore.getState().addDraftTab('/ws/b');

    expect(nextDraftTabId).toBe(draftTabId);
    expect(useUIStateStore.getState().tabs).toHaveLength(1);
    expect(useUIStateStore.getState().tabs[0]?.workspacePath).toBe('/ws/b');
  });

  it('显式传 null 复用草稿标签时清掉已有工作区', () => {
    const draftTabId = useUIStateStore.getState().addDraftTab('/ws/a');

    const nextDraftTabId = useUIStateStore.getState().addDraftTab(null);

    expect(nextDraftTabId).toBe(draftTabId);
    expect(useUIStateStore.getState().tabs).toHaveLength(1);
    expect(useUIStateStore.getState().tabs[0]?.workspacePath).toBeUndefined();
  });

  it('省略工作区参数时保留草稿标签已有工作区', () => {
    useUIStateStore.getState().addDraftTab('/ws/a');

    useUIStateStore.getState().addDraftTab();

    expect(useUIStateStore.getState().tabs[0]?.workspacePath).toBe('/ws/a');
  });

  it('openDraftSession 落工作区、加草稿标签并回到 Chat 首页', () => {
    useUIStateStore.setState({ chatView: 'session', selectedWorkspacePath: '/ws/old' });

    const tabId = useUIStateStore.getState().openDraftSession('/ws/new');

    const state = useUIStateStore.getState();
    expect(state.selectedWorkspacePath).toBe('/ws/new');
    expect(state.savedWorkspaces).toContainEqual({
      workspacePath: '/ws/new',
      sshConnectionId: null,
    });
    expect(state.chatView).toBe('home');
    expect(state.activeTabId).toBe(tabId);
    expect(state.tabs[0]?.type).toBe('draft');
    expect(state.tabs[0]?.workspacePath).toBe('/ws/new');
  });

  it('openDraftSession(null) 显式不绑定工作区并清掉选中值', () => {
    useUIStateStore.setState({ selectedWorkspacePath: '/ws/old' });
    useUIStateStore.getState().addDraftTab('/ws/old');

    useUIStateStore.getState().openDraftSession(null);

    const state = useUIStateStore.getState();
    expect(state.selectedWorkspacePath).toBeNull();
    expect(state.tabs).toHaveLength(1);
    expect(state.tabs[0]?.workspacePath).toBeUndefined();
  });

  it('openDraftSession 可成对写入 SSH 连接 id（远端工作区继承）', () => {
    useUIStateStore.getState().openDraftSession('/remote/repo', 'ssh-1');

    const state = useUIStateStore.getState();
    expect(state.selectedWorkspacePath).toBe('/remote/repo');
    expect(state.selectedSshConnectionId).toBe('ssh-1');
  });

  it('openDraftSession 省略 SSH 参数时保留现有草稿绑定，显式 null 时清空', () => {
    useUIStateStore.getState().openDraftSession('/remote/repo', 'ssh-1');

    useUIStateStore.getState().openDraftSession('/remote/repo');
    expect(useUIStateStore.getState().selectedSshConnectionId).toBe('ssh-1');

    useUIStateStore.getState().openDraftSession('/ws/local', null);
    expect(useUIStateStore.getState().selectedSshConnectionId).toBeNull();
  });
});

/**
 * 回归锁定：工作区列表的身份维度。
 *
 * 旧结构只有裸路径，`savedWorkspacePaths` → `savedWorkspaces` 迁移时无法还原
 * 「这条路径属于哪台主机」，只能按本地归一；若不做事后校正，远端目录会留下一条
 * 「本地 /srv/app」残条，混进本地投影后被工作区选择器当成本机目录绑定。
 */
describe('savedWorkspaces 工作区身份', () => {
  it('addSavedWorkspace 同名跨主机各自保留，互不覆盖', () => {
    const store = useUIStateStore.getState();
    store.addSavedWorkspace({ workspacePath: '/srv/app', sshConnectionId: 'ssh-a' });
    store.addSavedWorkspace({ workspacePath: '/srv/app', sshConnectionId: 'ssh-b' });
    store.addSavedWorkspace({ workspacePath: '/srv/app', sshConnectionId: null });

    expect(useUIStateStore.getState().savedWorkspaces).toEqual([
      { workspacePath: '/srv/app', sshConnectionId: null },
      { workspacePath: '/srv/app', sshConnectionId: 'ssh-b' },
      { workspacePath: '/srv/app', sshConnectionId: 'ssh-a' },
    ]);
  });

  it('重复登记同一身份只保留一条', () => {
    const store = useUIStateStore.getState();
    store.addSavedWorkspace({ workspacePath: '/srv/app', sshConnectionId: 'ssh-a' });
    store.addSavedWorkspace({ workspacePath: '/srv/app', sshConnectionId: 'ssh-a' });

    expect(useUIStateStore.getState().savedWorkspaces).toHaveLength(1);
  });

  it('merge 反推出的远端身份清掉迁移误标的本地残条', () => {
    // 模拟 v27 → v28 迁移结果：旧裸路径数组里的远端目录被按本地归一。
    useUIStateStore.setState({
      savedWorkspaces: [
        { workspacePath: '/srv/app', sshConnectionId: null },
        { workspacePath: '/ws/local', sshConnectionId: null },
      ],
    });

    // 会话列表反推：/srv/app 属于远端 ssh-a，本地会话只涉及 /ws/local。
    useUIStateStore.getState().mergeSavedWorkspaces([
      { workspacePath: '/srv/app', sshConnectionId: 'ssh-a' },
      { workspacePath: '/ws/local', sshConnectionId: null },
    ]);

    const identities = useUIStateStore.getState().savedWorkspaces;
    expect(identities).toContainEqual({ workspacePath: '/srv/app', sshConnectionId: 'ssh-a' });
    expect(
      identities.filter(
        (entry) => entry.workspacePath === '/srv/app' && entry.sshConnectionId === null,
      ),
    ).toEqual([]);
    // 真实的本地工作区不受影响。
    expect(identities).toContainEqual({ workspacePath: '/ws/local', sshConnectionId: null });
  });

  it('同名本地与远端都真实存在时，本地条目必须保留', () => {
    useUIStateStore.setState({
      savedWorkspaces: [{ workspacePath: '/srv/app', sshConnectionId: null }],
    });

    useUIStateStore.getState().mergeSavedWorkspaces([
      { workspacePath: '/srv/app', sshConnectionId: 'ssh-a' },
      { workspacePath: '/srv/app', sshConnectionId: null },
    ]);

    const identities = useUIStateStore.getState().savedWorkspaces;
    expect(identities).toContainEqual({ workspacePath: '/srv/app', sshConnectionId: 'ssh-a' });
    expect(identities).toContainEqual({ workspacePath: '/srv/app', sshConnectionId: null });
  });

  it('removeSavedWorkspace 只移除指定主机的条目', () => {
    const store = useUIStateStore.getState();
    store.addSavedWorkspace({ workspacePath: '/srv/app', sshConnectionId: 'ssh-a' });
    store.addSavedWorkspace({ workspacePath: '/srv/app', sshConnectionId: 'ssh-b' });

    store.removeSavedWorkspace({ workspacePath: '/srv/app', sshConnectionId: 'ssh-a' });

    expect(useUIStateStore.getState().savedWorkspaces).toEqual([
      { workspacePath: '/srv/app', sshConnectionId: 'ssh-b' },
    ]);
  });

  it('移除本地同名工作区不会清掉另一台主机的选中态', () => {
    const store = useUIStateStore.getState();
    store.addSavedWorkspace({ workspacePath: '/srv/app', sshConnectionId: 'ssh-a' });
    store.setSelectedWorkspacePath('/srv/app');
    store.setSelectedSshConnectionId('ssh-a');

    store.removeSavedWorkspace({ workspacePath: '/srv/app', sshConnectionId: null });

    const state = useUIStateStore.getState();
    expect(state.selectedWorkspacePath).toBe('/srv/app');
    expect(state.selectedSshConnectionId).toBe('ssh-a');
  });

  it('closeDraftTabs 在草稿转正后移除草稿标签并落到幸存标签', () => {
    const draftTabId = useUIStateStore.getState().addDraftTab();
    const sessionTabId = useUIStateStore.getState().addSessionTab('s-1', '会话一');

    useUIStateStore.getState().closeDraftTabs();

    const state = useUIStateStore.getState();
    expect(draftTabId).not.toBe(sessionTabId);
    expect(state.tabs.map((tab) => tab.id)).toEqual([sessionTabId]);
    expect(state.activeTabId).toBe(sessionTabId);
    expect(state.closedSessionTabIds).toEqual([]);
  });

  it('closeDraftTabs 无草稿标签时保持状态不变', () => {
    const sessionTabId = useUIStateStore.getState().addSessionTab('s-1', '会话一');
    const tabsBefore = useUIStateStore.getState().tabs;

    useUIStateStore.getState().closeDraftTabs();

    expect(useUIStateStore.getState().tabs).toBe(tabsBefore);
    expect(useUIStateStore.getState().activeTabId).toBe(sessionTabId);
  });
});

describe('sidebar panel width', () => {
  it('把侧栏面板宽度夹在持久化范围内', () => {
    expect(clampSidebarPanelWidth(10)).toBe(SIDEBAR_PANEL_WIDTH_BOUNDS.min);
    expect(clampSidebarPanelWidth(9999)).toBe(SIDEBAR_PANEL_WIDTH_BOUNDS.max);
    expect(clampSidebarPanelWidth(Number.NaN)).toBe(SIDEBAR_PANEL_WIDTH_BOUNDS.default);
  });
});

describe('chat panels state', () => {
  it('把审阅面板宽度和终端面板高度夹在持久化范围内', () => {
    expect(clampReviewPanelWidth(10)).toBe(REVIEW_PANEL_WIDTH_BOUNDS.min);
    expect(clampReviewPanelWidth(9999)).toBe(REVIEW_PANEL_WIDTH_BOUNDS.max);
    expect(clampReviewPanelWidth(Number.NaN)).toBe(REVIEW_PANEL_WIDTH_BOUNDS.default);

    expect(clampTerminalPanelHeight(10)).toBe(TERMINAL_PANEL_HEIGHT_BOUNDS.min);
    expect(clampTerminalPanelHeight(9999)).toBe(TERMINAL_PANEL_HEIGHT_BOUNDS.max);
    expect(clampTerminalPanelHeight(Number.NaN)).toBe(TERMINAL_PANEL_HEIGHT_BOUNDS.default);
  });

  it('持久化审阅与终端面板的开关状态', () => {
    useUIStateStore.getState().toggleReviewPanelOpened();
    useUIStateStore.getState().setTerminalPanelOpened(true);

    expect(useUIStateStore.getState().reviewPanelOpened).toBe(true);
    expect(useUIStateStore.getState().terminalPanelOpened).toBe(true);
  });
});

describe('reviewPanelOpened 刷新后保持（持久化偏好）', () => {
  it('partialize 保留 reviewPanelOpened，不再被排除出存储', () => {
    const partialize = useUIStateStore.persist.getOptions().partialize;
    if (!partialize) {
      throw new Error('useUIStateStore.persist 未配置 partialize');
    }

    const partial = partialize({
      ...useUIStateStore.getState(),
      reviewPanelOpened: true,
    }) as { reviewPanelOpened?: boolean };

    expect(partial.reviewPanelOpened).toBe(true);
  });

  it('merge 尊重存储值；缺省与非布尔脏数据回落 false', () => {
    const merge = useUIStateStore.persist.getOptions().merge;
    if (!merge) {
      throw new Error('useUIStateStore.persist 未配置 merge');
    }
    // 水合期 currentState 取 store 默认值（reviewPanelOpened: false）。
    const defaultCurrent = { ...useUIStateStore.getState(), reviewPanelOpened: false };

    // 存储中的展开态必须被保留（本次修复的核心：不再被水合强制关闭）。
    expect(merge({ reviewPanelOpened: true }, defaultCurrent).reviewPanelOpened).toBe(true);
    // 存储中的收起态同样保留，覆盖 currentState 的 true。
    expect(
      merge({ reviewPanelOpened: false }, { ...defaultCurrent, reviewPanelOpened: true })
        .reviewPanelOpened,
    ).toBe(false);
    // 旧版本未持久化该键 → 保留 currentState 的默认 false。
    expect(merge({}, defaultCurrent).reviewPanelOpened).toBe(false);
    // 手改出的非布尔值不穿到渲染期。
    expect(
      merge({ reviewPanelOpened: 'yes' }, { ...defaultCurrent, reviewPanelOpened: true })
        .reviewPanelOpened,
    ).toBe(false);
  });

  it('migrate 对 v20 之前的历史快照强制关闭，尾部兜底非布尔值', () => {
    // v20 起该字段才停止持久化，因此 v19 及更早存储里可能残留 true，需清掉。
    expect(runPersistMigration({ reviewPanelOpened: true }, 19).reviewPanelOpened).toBe(false);
    expect(runPersistMigration({ reviewPanelOpened: 'yes' }, 26).reviewPanelOpened).toBe(false);
    expect(runPersistMigration({}, 26).reviewPanelOpened).toBe(false);
  });
});

describe('sidePanelActiveTab 载入期兜底（统一面板 tab）', () => {
  it('merge 保留已知 tab（含新增的 code / preview），未知值回落 review', () => {
    const merge = useUIStateStore.persist.getOptions().merge;
    if (!merge) {
      throw new Error('useUIStateStore.persist 未配置 merge');
    }
    const defaultCurrent = { ...useUIStateStore.getState(), sidePanelActiveTab: 'review' as const };

    for (const tab of ['review', 'code', 'preview', 'context', 'files', 'browser'] as const) {
      expect(merge({ sidePanelActiveTab: tab }, defaultCurrent).sidePanelActiveTab).toBe(tab);
    }

    expect(merge({ sidePanelActiveTab: 'legacy-unknown' }, defaultCurrent).sidePanelActiveTab).toBe(
      'review',
    );
    expect(merge({ sidePanelActiveTab: 42 }, defaultCurrent).sidePanelActiveTab).toBe('review');
    expect(merge({}, defaultCurrent).sidePanelActiveTab).toBe('review');
  });

  it('merge 丢弃桶内非法值，只保留已知成员；结构非法回落空桶', () => {
    const merge = useUIStateStore.persist.getOptions().merge;
    if (!merge) {
      throw new Error('useUIStateStore.persist 未配置 merge');
    }
    const current = useUIStateStore.getState();

    const merged = merge(
      {
        sidePanelActiveTabBySession: {
          '/chat/session-a': 'code',
          '/chat/session-b': 'legacy-unknown',
          '/chat/session-c': 42,
        },
      },
      current,
    );
    expect(merged.sidePanelActiveTabBySession).toEqual({ '/chat/session-a': 'code' });

    const mergedNonObject = merge({ sidePanelActiveTabBySession: ['/chat/session-a'] }, current);
    expect(mergedNonObject.sidePanelActiveTabBySession).toEqual({});
    expect(merge({}, current).sidePanelActiveTabBySession).toEqual(
      current.sidePanelActiveTabBySession,
    );
  });
});

describe('sidePanelActiveTab 按会话记忆', () => {
  it('会话 A 选代码 → 切到 B 回落审查 → 切回 A 仍是代码', () => {
    const store = useUIStateStore.getState();
    store.setLastChatPath('/chat/session-a');
    store.setSidePanelActiveTab('code');

    store.setLastChatPath('/chat/session-b');
    expect(useUIStateStore.getState().sidePanelActiveTab).toBe('review');

    store.setLastChatPath('/chat/session-a');
    expect(useUIStateStore.getState().sidePanelActiveTab).toBe('code');
  });

  it('setSidePanelActiveTab 只写当前会话桶，不污染其他会话', () => {
    const store = useUIStateStore.getState();
    store.setLastChatPath('/chat/session-a');
    store.setSidePanelActiveTab('agent');
    store.setLastChatPath('/chat/session-b');
    store.setSidePanelActiveTab('background');

    const state = useUIStateStore.getState();
    expect(state.sidePanelActiveTabBySession['/chat/session-a']).toBe('agent');
    expect(state.sidePanelActiveTabBySession['/chat/session-b']).toBe('background');
    expect(state.sidePanelActiveTab).toBe('background');
  });

  it('同一会话内重复 setLastChatPath 不重置镜像', () => {
    const store = useUIStateStore.getState();
    store.setLastChatPath('/chat/session-a');
    store.setSidePanelActiveTab('preview');

    store.setLastChatPath('/chat/session-a');
    store.setLastChatPath('/chat/session-a  ');

    expect(useUIStateStore.getState().sidePanelActiveTab).toBe('preview');
  });

  it('无 chat path 时归入 __default__ 桶', () => {
    useUIStateStore.getState().setSidePanelActiveTab('context');

    const state = useUIStateStore.getState();
    expect(state.sidePanelActiveTabBySession[DEFAULT_TERMINAL_PANEL_SESSION_KEY]).toBe('context');
    expect(state.sidePanelActiveTab).toBe('context');
  });

  it('缺省值 review 不落桶（等价于无记录）', () => {
    const store = useUIStateStore.getState();
    store.setLastChatPath('/chat/session-a');
    store.setSidePanelActiveTab('code');
    store.setSidePanelActiveTab('review');

    expect(
      useUIStateStore.getState().sidePanelActiveTabBySession['/chat/session-a'],
    ).toBeUndefined();
    expect(useUIStateStore.getState().sidePanelActiveTab).toBe('review');
  });
});

describe('sidePanelWorkspaceTab 已移除（一级 tab 扁平化）', () => {
  it('store 不再暴露该字段，旧持久化残留值在 merge 被丢弃且无害', () => {
    const state = useUIStateStore.getState();
    expect('sidePanelWorkspaceTab' in state).toBe(false);
    expect('setSidePanelWorkspaceTab' in state).toBe(false);

    const merge = useUIStateStore.persist.getOptions().merge;
    if (!merge) {
      throw new Error('useUIStateStore.persist 未配置 merge');
    }
    const merged = merge({ sidePanelWorkspaceTab: 'browser' }, state);

    expect('sidePanelWorkspaceTab' in merged).toBe(false);
    expect(merged.sidePanelActiveTab).toBe(state.sidePanelActiveTab);
  });
});

describe('terminal panel height bounds（视口相对）', () => {
  it.each([
    [768, 553, 269],
    [800, 576, 280],
    [1080, 778, 378],
    [1440, 900, 504],
  ])('视口 %ipx → min 120 / max %i / default %i', (viewportHeight, max, defaultHeight) => {
    const bounds = resolveTerminalPanelHeightBounds(viewportHeight);

    expect(bounds).toEqual({
      min: TERMINAL_PANEL_HEIGHT_BOUNDS.min,
      max,
      default: defaultHeight,
    });
    expect(bounds.default).toBeLessThanOrEqual(bounds.max);
    expect(bounds.max).toBeGreaterThanOrEqual(bounds.min + 120);
  });

  it('极矮视口仍保证 max ≥ min + 120，default 不低于 min + 40', () => {
    const bounds = resolveTerminalPanelHeightBounds(200);

    expect(bounds.max).toBe(TERMINAL_PANEL_HEIGHT_BOUNDS.min + 120);
    expect(bounds.default).toBe(TERMINAL_PANEL_HEIGHT_BOUNDS.min + 40);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -100])(
    '视口为 %s 时回落到静态 bounds',
    (viewportHeight) => {
      expect(resolveTerminalPanelHeightBounds(viewportHeight)).toEqual({
        ...TERMINAL_PANEL_HEIGHT_BOUNDS,
      });
    },
  );
});

describe('clampTerminalPanelHeightToBounds', () => {
  const bounds = resolveTerminalPanelHeightBounds(800);

  it('下越界抬到 min、上越界压到 max', () => {
    expect(clampTerminalPanelHeightToBounds(10, bounds)).toBe(bounds.min);
    expect(clampTerminalPanelHeightToBounds(9999, bounds)).toBe(bounds.max);
  });

  it('NaN 回落到 bounds.default', () => {
    expect(clampTerminalPanelHeightToBounds(Number.NaN, bounds)).toBe(bounds.default);
  });

  it('边界值原样保留，中间值四舍五入', () => {
    expect(clampTerminalPanelHeightToBounds(bounds.min, bounds)).toBe(bounds.min);
    expect(clampTerminalPanelHeightToBounds(bounds.max, bounds)).toBe(bounds.max);
    expect(clampTerminalPanelHeightToBounds(300.6, bounds)).toBe(301);
  });
});

describe('分屏下限抬升（resolveTerminalPanelHeightWithPaneFloor）', () => {
  const bounds = resolveTerminalPanelHeightBounds(800);

  it('单 pane 不抬升', () => {
    expect(resolveTerminalPanelHeightWithPaneFloor(200, 1, bounds)).toBe(200);
  });

  it('2 pane 抬到 chrome + 2 × 单 pane 下限', () => {
    expect(resolveTerminalPanelHeightWithPaneFloor(200, 2, bounds)).toBe(
      TERMINAL_PANEL_CHROME_HEIGHT + 2 * TERMINAL_MIN_PANE_HEIGHT,
    );
  });

  it('4 pane 抬到 chrome + 4 × 单 pane 下限', () => {
    expect(resolveTerminalPanelHeightWithPaneFloor(200, 4, bounds)).toBe(
      TERMINAL_PANEL_CHROME_HEIGHT + 4 * TERMINAL_MIN_PANE_HEIGHT,
    );
  });

  it('已超过所需高度时不动', () => {
    expect(resolveTerminalPanelHeightWithPaneFloor(400, 2, bounds)).toBe(400);
  });

  it('抬升结果仍受 bounds.max 约束', () => {
    const shortBounds = resolveTerminalPanelHeightBounds(500);
    const floor = TERMINAL_PANEL_CHROME_HEIGHT + 4 * TERMINAL_MIN_PANE_HEIGHT;

    expect(floor).toBeGreaterThan(shortBounds.max);
    expect(resolveTerminalPanelHeightWithPaneFloor(200, 4, shortBounds)).toBe(shortBounds.max);
  });

  it('paneCount 非有限数按单 pane 处理', () => {
    expect(resolveTerminalPanelHeightWithPaneFloor(200, Number.NaN, bounds)).toBe(200);
  });
});

describe('terminalPanelHeight 自定义标记', () => {
  it('默认为未自定义', () => {
    expect(useUIStateStore.getState().terminalPanelHeightCustomized).toBe(false);
  });

  it('setTerminalPanelHeight 写值并置自定义标记', () => {
    useUIStateStore.getState().setTerminalPanelHeight(240);

    const state = useUIStateStore.getState();
    expect(state.terminalPanelHeight).toBe(240);
    expect(state.terminalPanelHeightCustomized).toBe(true);
  });

  it('写入值按持久化域 bounds 钳制（上限放宽到绝对上限）', () => {
    useUIStateStore.getState().setTerminalPanelHeight(9999);
    expect(useUIStateStore.getState().terminalPanelHeight).toBe(
      TERMINAL_PANEL_STORAGE_HEIGHT_BOUNDS.max,
    );

    useUIStateStore.getState().setTerminalPanelHeight(10);
    expect(useUIStateStore.getState().terminalPanelHeight).toBe(
      TERMINAL_PANEL_STORAGE_HEIGHT_BOUNDS.min,
    );
  });
});

describe('workbench layout state', () => {
  it('保留 classic/fusion 切换和 Team 编辑器布局偏好', () => {
    useUIStateStore.getState().setWorkbenchLayoutMode('classic');
    useUIStateStore.getState().setTeamEditorMode('split');
    useUIStateStore.getState().setTeamSplitPos(90);

    expect(useUIStateStore.getState().workbenchLayoutMode).toBe('classic');
    expect(useUIStateStore.getState().teamEditorMode).toBe('split');
    expect(useUIStateStore.getState().teamSplitPos).toBe(80);

    useUIStateStore.getState().setWorkbenchLayoutMode('fusion');
    useUIStateStore.getState().setTeamSplitPos(10);

    expect(useUIStateStore.getState().workbenchLayoutMode).toBe('fusion');
    expect(useUIStateStore.getState().teamSplitPos).toBe(20);
  });
});

type PersistedSnapshot = Record<string, unknown>;

/**
 * persist 中间件只在版本不一致时才调用 migrate；这里直接取出迁移函数执行，
 * 避免依赖 rehydrate 的异步时序与节流存储的待写入缓冲。
 */
function runPersistMigration(
  snapshot: PersistedSnapshot,
  version: number,
): Record<string, unknown> {
  const migrate = useUIStateStore.persist.getOptions().migrate;
  if (!migrate) {
    throw new Error('useUIStateStore.persist 未配置 migrate');
  }

  const migrated: unknown = migrate(snapshot, version);
  if (typeof migrated !== 'object' || migrated === null) {
    throw new Error('迁移结果不是普通对象');
  }
  return migrated as Record<string, unknown>;
}

const DIRTY_LEGACY_EXPANDED_DIRS: ReadonlyArray<[label: string, value: unknown]> = [
  ['空数组', []],
  ['缺失', undefined],
  ['非字符串数组', [1, 2]],
  ['字符串', 'x'],
  ['null', null],
];

const NON_OBJECT_EXPANDED_DIRS_BY_SESSION: ReadonlyArray<[label: string, value: unknown]> = [
  ['null', null],
  ['数组', ['/a']],
  ['数字', 42],
  ['缺失', undefined],
];

const NULLISH_SESSION_KEYS: ReadonlyArray<[label: string, key: string | null | undefined]> = [
  ['undefined', undefined],
  ['null', null],
  ['空字符串', ''],
  ['纯空白', '   '],
];

describe('expandedDirs v22 → v23 迁移', () => {
  it('把旧的全局展开目录归入 __default__ 桶并删除旧字段', () => {
    const migrated = runPersistMigration({ expandedDirs: ['/a/src', '/b'] }, 22);

    expect(Reflect.has(migrated, 'expandedDirs')).toBe(false);
    expect(migrated.expandedDirsBySession).toEqual({
      [DEFAULT_EXPANDED_DIRS_SESSION_KEY]: ['/a/src', '/b'],
    });
  });

  it.each(DIRTY_LEGACY_EXPANDED_DIRS)(
    '旧 expandedDirs 为 %s 时迁移为空桶且不抛错',
    (_label, value) => {
      const snapshot: PersistedSnapshot = {};
      if (value !== undefined) {
        snapshot.expandedDirs = value;
      }

      const migrated = runPersistMigration(snapshot, 22);

      expect(Reflect.has(migrated, 'expandedDirs')).toBe(false);
      expect(migrated.expandedDirsBySession).toEqual({});
    },
  );
});

describe('expandedDirsBySession 迁移守卫', () => {
  it.each(NON_OBJECT_EXPANDED_DIRS_BY_SESSION)(
    'expandedDirsBySession 为 %s 时归一为空桶',
    (_label, value) => {
      const snapshot: PersistedSnapshot = {};
      if (value !== undefined) {
        snapshot.expandedDirsBySession = value;
      }

      expect(runPersistMigration(snapshot, 23).expandedDirsBySession).toEqual({});
    },
  );

  it('丢弃非法桶并剔除空数组桶，只保留非空字符串数组', () => {
    const migrated = runPersistMigration(
      {
        expandedDirsBySession: {
          'session-a': ['/a/src'],
          'session-b': [],
          'session-c': [1, 2],
          'session-d': 'x',
          'session-e': null,
        },
      },
      23,
    );

    expect(migrated.expandedDirsBySession).toEqual({ 'session-a': ['/a/src'] });
  });
});

describe('setExpandedDirsForSession', () => {
  it('写入非空数组并在写入空数组时删除该桶', () => {
    useUIStateStore.getState().setExpandedDirsForSession('session-a', ['/a/src']);
    expect(useUIStateStore.getState().expandedDirsBySession).toEqual({
      'session-a': ['/a/src'],
    });

    useUIStateStore.getState().setExpandedDirsForSession('session-a', []);
    expect('session-a' in useUIStateStore.getState().expandedDirsBySession).toBe(false);
    expect(useUIStateStore.getState().expandedDirsBySession).toEqual({});
  });

  it.each(NULLISH_SESSION_KEYS)('sessionKey 为 %s 时落到 __default__ 桶', (_label, key) => {
    useUIStateStore.getState().setExpandedDirsForSession(key, ['/a']);

    expect(useUIStateStore.getState().expandedDirsBySession).toEqual({
      [DEFAULT_EXPANDED_DIRS_SESSION_KEY]: ['/a'],
    });
  });

  it('trim sessionKey 后再写入', () => {
    useUIStateStore.getState().setExpandedDirsForSession('  abc  ', ['/a']);

    expect(Object.keys(useUIStateStore.getState().expandedDirsBySession)).toEqual(['abc']);
  });
});

describe('normalizeExpandedDirsSessionKey', () => {
  it.each(NULLISH_SESSION_KEYS)('%s → __default__', (_label, key) => {
    expect(normalizeExpandedDirsSessionKey(key)).toBe(DEFAULT_EXPANDED_DIRS_SESSION_KEY);
  });

  it('去空格后返回会话 id', () => {
    expect(normalizeExpandedDirsSessionKey(' abc ')).toBe('abc');
  });
});

describe('EMPTY_EXPANDED_DIRS', () => {
  it('selector 兜底返回同一引用，避免每次渲染生成新数组', () => {
    const readExpandedDirs = (sessionKey: string): readonly string[] =>
      useUIStateStore.getState().expandedDirsBySession[sessionKey] ?? EMPTY_EXPANDED_DIRS;

    expect(readExpandedDirs('session-a')).toBe(EMPTY_EXPANDED_DIRS);
    expect(readExpandedDirs('session-a')).toBe(readExpandedDirs('session-b'));
    expect(EMPTY_EXPANDED_DIRS).toHaveLength(0);
  });
});

describe('terminalPanelSessionKeyFor', () => {
  it('无 chat path 时回退到 __default__ 桶键', () => {
    expect(terminalPanelSessionKeyFor(null)).toBe(DEFAULT_TERMINAL_PANEL_SESSION_KEY);
    expect(terminalPanelSessionKeyFor('   ')).toBe(DEFAULT_TERMINAL_PANEL_SESSION_KEY);
  });

  it('直接用规范化后的完整 chat path 作键', () => {
    expect(terminalPanelSessionKeyFor('/chat/session-a')).toBe('/chat/session-a');
    expect(terminalPanelSessionKeyFor('/chat')).toBe('/chat');
  });
});

describe('terminalPanelOpened 按会话隔离', () => {
  it('会话 A 展开 → 切到 B 收起 → 切回 A 仍展开', () => {
    const store = useUIStateStore.getState();
    store.setLastChatPath('/chat/session-a');
    store.setTerminalPanelOpened(true);
    expect(useUIStateStore.getState().terminalPanelOpened).toBe(true);

    store.setLastChatPath('/chat/session-b');
    expect(useUIStateStore.getState().terminalPanelOpened).toBe(false);

    store.setLastChatPath('/chat/session-a');
    expect(useUIStateStore.getState().terminalPanelOpened).toBe(true);
  });

  it('setTerminalPanelOpened 只写当前会话桶，不污染其他会话', () => {
    const store = useUIStateStore.getState();
    store.setLastChatPath('/chat/session-a');
    store.setTerminalPanelOpened(true);
    store.setLastChatPath('/chat/session-b');
    store.setTerminalPanelOpened(false);

    const state = useUIStateStore.getState();
    expect(state.terminalPanelOpenedBySession['/chat/session-a']).toBe(true);
    expect(state.terminalPanelOpenedBySession['/chat/session-b']).toBe(false);
    expect(state.terminalPanelOpened).toBe(false);
  });

  it('toggleTerminalPanelOpened 对当前会话取反并同步镜像', () => {
    const store = useUIStateStore.getState();
    store.setLastChatPath('/chat/session-a');

    store.toggleTerminalPanelOpened();
    expect(useUIStateStore.getState().terminalPanelOpened).toBe(true);
    expect(useUIStateStore.getState().terminalPanelOpenedBySession['/chat/session-a']).toBe(true);

    store.toggleTerminalPanelOpened();
    expect(useUIStateStore.getState().terminalPanelOpened).toBe(false);
    expect(useUIStateStore.getState().terminalPanelOpenedBySession['/chat/session-a']).toBe(false);
  });

  it('同一会话内重复 setLastChatPath 不重置镜像', () => {
    const store = useUIStateStore.getState();
    store.setLastChatPath('/chat/session-a');
    store.setTerminalPanelOpened(true);

    store.setLastChatPath('/chat/session-a');
    store.setLastChatPath('/chat/session-a  ');

    expect(useUIStateStore.getState().terminalPanelOpened).toBe(true);
    expect(useUIStateStore.getState().terminalPanelOpenedBySession['/chat/session-a']).toBe(true);
  });

  it('无 chat path 时归入 __default__ 桶', () => {
    const store = useUIStateStore.getState();
    store.setTerminalPanelOpened(true);

    expect(
      useUIStateStore.getState().terminalPanelOpenedBySession[DEFAULT_TERMINAL_PANEL_SESSION_KEY],
    ).toBe(true);
    expect(useUIStateStore.getState().terminalPanelOpened).toBe(true);
  });
});

describe('terminalPanelOpened v23 → v24 迁移', () => {
  it('把旧的全局打开状态归入 __default__ 桶并保留镜像字段', () => {
    const migrated = runPersistMigration({ terminalPanelOpened: true }, 23);

    expect(migrated.terminalPanelOpened).toBe(true);
    expect(migrated.terminalPanelOpenedBySession).toEqual({
      [DEFAULT_TERMINAL_PANEL_SESSION_KEY]: true,
    });
  });

  it('旧值为 false / 非布尔时迁移为空桶', () => {
    expect(
      runPersistMigration({ terminalPanelOpened: false }, 23).terminalPanelOpenedBySession,
    ).toEqual({});
    expect(
      runPersistMigration({ terminalPanelOpened: 'yes' }, 23).terminalPanelOpenedBySession,
    ).toEqual({});
    expect(runPersistMigration({}, 23).terminalPanelOpenedBySession).toEqual({});
  });
});

const NON_OBJECT_TERMINAL_PANEL_BUCKETS: ReadonlyArray<[label: string, value: unknown]> = [
  ['null', null],
  ['数组', ['/chat/session-a']],
  ['数字', 42],
  ['缺失', undefined],
];

describe('terminalPanelOpenedBySession 迁移守卫', () => {
  it.each(NON_OBJECT_TERMINAL_PANEL_BUCKETS)(
    'terminalPanelOpenedBySession 为 %s 时归一为空桶',
    (_label, value) => {
      const snapshot: PersistedSnapshot = {};
      if (value !== undefined) {
        snapshot.terminalPanelOpenedBySession = value;
      }

      expect(runPersistMigration(snapshot, 24).terminalPanelOpenedBySession).toEqual({});
    },
  );

  it('丢弃非布尔桶值，保留布尔桶（含 false）', () => {
    const migrated = runPersistMigration(
      {
        terminalPanelOpenedBySession: {
          '/chat/session-a': true,
          '/chat/session-b': false,
          '/chat/session-c': 'yes',
          '/chat/session-d': null,
          '/chat/session-e': 1,
        },
      },
      24,
    );

    expect(migrated.terminalPanelOpenedBySession).toEqual({
      '/chat/session-a': true,
      '/chat/session-b': false,
    });
  });
});

const VALID_PANE: TerminalPaneNode = {
  kind: 'pane',
  id: 'p1',
  terminalIds: ['t1'],
  activeTerminalId: 't1',
};

const VALID_SPLIT: TerminalSplitNode = {
  kind: 'split',
  id: 's1',
  direction: 'row',
  ratio: 0.5,
  children: [
    { kind: 'pane', id: 'p1', terminalIds: ['t1'], activeTerminalId: 't1' },
    { kind: 'pane', id: 'p2', terminalIds: ['t2'], activeTerminalId: 't2' },
  ],
};

/** 左倾链：n 个 split + n+1 个 pane，最深节点位于第 n+1 层。 */
function chainLayout(n: number): unknown {
  let node: unknown = {
    kind: 'pane',
    id: 'chain-leaf',
    terminalIds: ['chain-leaf'],
    activeTerminalId: 'chain-leaf',
  };
  for (let index = 0; index < n; index += 1) {
    node = {
      kind: 'split',
      id: `chain-split-${index}`,
      direction: 'row',
      ratio: 0.5,
      children: [
        node,
        {
          kind: 'pane',
          id: `chain-pane-${index}`,
          terminalIds: [`chain-t-${index}`],
          activeTerminalId: `chain-t-${index}`,
        },
      ],
    };
  }
  return node;
}

/** 满二叉树：depth 层 → (2^depth - 1) 个 split + 2^depth 个 pane。 */
function fullBinaryLayout(depth: number): unknown {
  if (depth === 0) {
    return { kind: 'pane', id: 'leaf', terminalIds: ['leaf'], activeTerminalId: 'leaf' };
  }
  return {
    kind: 'split',
    id: `binary-${depth}`,
    direction: 'column',
    ratio: 0.5,
    children: [fullBinaryLayout(depth - 1), fullBinaryLayout(depth - 1)],
  };
}

describe('terminalLayoutBySession v24 → v25 迁移', () => {
  it('persist 版本已提升到 32（v30 快捷终端按会话分桶、v31 浏览器预览按会话分桶、v32 团队会话标签）', () => {
    expect(useUIStateStore.persist.getOptions().version).toBe(32);
  });

  it('v24 快照迁移得到空桶（分屏能力本轮才引入，无历史值可迁移）', () => {
    const migrated = runPersistMigration({ terminalPanelOpened: true }, 24);

    expect(migrated.terminalLayoutBySession).toEqual({});
  });
});

describe('quickTerminalActiveId v29 → v30 迁移', () => {
  it('旧 workspace 桶一律丢弃，新会话桶从空开始', () => {
    // 旧键是 workspacePath、值是会话级终端 id，二者没有可用映射关系 —— 挑任意会话
    // 塞进去等于给别的会话凭空写一条指向不存在终端的记录，因此迁移刻意不搬运。
    const migrated = runPersistMigration(
      {
        quickTerminalActiveIdByWorkspace: { '/repo': 'term-1', __default__: 'term-2' },
      },
      29,
    );

    expect(migrated.quickTerminalActiveIdBySession).toEqual({});
    expect('quickTerminalActiveIdByWorkspace' in migrated).toBe(false);
  });

  it('新桶里的非字符串条目整条丢弃（手改存储也不能穿到渲染期）', () => {
    const migrated = runPersistMigration(
      {
        quickTerminalActiveIdBySession: {
          '/chat/a': 'term-1',
          '/chat/b': null,
          '/chat/c': 42,
          '/chat/d': '   ',
        },
      },
      30,
    );

    expect(migrated.quickTerminalActiveIdBySession).toEqual({ '/chat/a': 'term-1' });
  });
});

describe('browserPreviewUrl v30 → v31 迁移', () => {
  it('workspace 键丢弃（无法判定归属），session / draft 键迁入新会话桶', () => {
    const migrated = runPersistMigration(
      {
        browserPreviewUrlByWorkspace: {
          '/repo': 'http://localhost:5173',
          '__session__:session-a': 'http://localhost:5174',
          __default__: 'http://localhost:3000',
        },
      },
      30,
    );

    expect(migrated.browserPreviewUrlBySession).toEqual({
      '__session__:session-a': 'http://localhost:5174',
      __default__: 'http://localhost:3000',
    });
    expect('browserPreviewUrlByWorkspace' in migrated).toBe(false);
  });

  it('新桶里的非字符串 / 空值条目整条丢弃', () => {
    const migrated = runPersistMigration(
      {
        browserPreviewUrlBySession: {
          '__session__:a': 'http://localhost:5173',
          '__session__:b': null,
          '__session__:c': 42,
          '__session__:d': '   ',
        },
      },
      31,
    );

    expect(migrated.browserPreviewUrlBySession).toEqual({
      '__session__:a': 'http://localhost:5173',
    });
  });
});

describe('terminalPanelHeightCustomized v25 → v26 迁移', () => {
  it('老数据无自定义标记 → false（老用户也能拿到视口默认高）', () => {
    const migrated = runPersistMigration({ terminalPanelHeight: 240 }, 25);

    expect(migrated.terminalPanelHeightCustomized).toBe(false);
    expect(migrated.terminalPanelHeight).toBe(240);
  });

  it('老数据高度越界 → 钳到持久化域上限', () => {
    const migrated = runPersistMigration({ terminalPanelHeight: 9999 }, 25);

    expect(migrated.terminalPanelHeight).toBe(TERMINAL_PANEL_STORAGE_HEIGHT_BOUNDS.max);
    expect(migrated.terminalPanelHeightCustomized).toBe(false);
  });

  it('同版本脏数据（非布尔标记 / 越界高度）在载入期被归一', () => {
    const migrated = runPersistMigration(
      { terminalPanelHeight: 1_000_000, terminalPanelHeightCustomized: 'yes' },
      26,
    );

    expect(migrated.terminalPanelHeight).toBe(TERMINAL_PANEL_STORAGE_HEIGHT_BOUNDS.max);
    expect(migrated.terminalPanelHeightCustomized).toBe(false);
  });
});

describe('savedWorkspaces v27 → v28 迁移', () => {
  it('旧裸路径数组按本地工作区归一并清掉旧键', () => {
    const migrated = runPersistMigration({ savedWorkspacePaths: ['/ws/a', '/ws/b'] }, 27);

    expect(migrated.savedWorkspacePaths).toBeUndefined();
    expect(migrated.savedWorkspaces).toEqual([
      { workspacePath: '/ws/a', sshConnectionId: null },
      { workspacePath: '/ws/b', sshConnectionId: null },
    ]);
  });

  it('旧数组里的脏项（空串 / 非字符串）被丢弃', () => {
    const migrated = runPersistMigration(
      { savedWorkspacePaths: ['/ws/a', '', 42, null, '   '] },
      27,
    );

    expect(migrated.savedWorkspaces).toEqual([{ workspacePath: '/ws/a', sshConnectionId: null }]);
  });

  it('旧数组内的重复路径被去重', () => {
    const migrated = runPersistMigration({ savedWorkspacePaths: ['/ws/a', '/ws/a'] }, 27);

    expect(migrated.savedWorkspaces).toEqual([{ workspacePath: '/ws/a', sshConnectionId: null }]);
  });

  it('已是新格式时保留 SSH 连接维度，并按身份去重', () => {
    const migrated = runPersistMigration(
      {
        savedWorkspaces: [
          { workspacePath: '/srv/app', sshConnectionId: 'ssh-a' },
          { workspacePath: '/srv/app', sshConnectionId: 'ssh-a' },
          { workspacePath: '/srv/app', sshConnectionId: 'ssh-b' },
          { workspacePath: '/srv/app', sshConnectionId: null },
        ],
      },
      28,
    );

    // 同名路径分属三台「主机」，必须各自保留——这正是本次修复的核心诉求。
    expect(migrated.savedWorkspaces).toEqual([
      { workspacePath: '/srv/app', sshConnectionId: 'ssh-a' },
      { workspacePath: '/srv/app', sshConnectionId: 'ssh-b' },
      { workspacePath: '/srv/app', sshConnectionId: null },
    ]);
  });

  it('同版本脏数据（非法结构）在载入期被归一为空数组', () => {
    expect(runPersistMigration({ savedWorkspaces: 'oops' }, 28).savedWorkspaces).toEqual([]);
    expect(
      runPersistMigration(
        { savedWorkspaces: [{ workspacePath: 1 }, null, { workspacePath: '/ws/a' }] },
        28,
      ).savedWorkspaces,
    ).toEqual([]);
  });
});

const INVALID_LAYOUT_VALUES: ReadonlyArray<[label: string, value: unknown]> = [
  ['非对象（数字）', 42],
  ['数组', [VALID_PANE]],
  ['字符串', 'pane'],
  ['未知 kind', { kind: 'grid', id: 'g' }],
  ['ratio 为 NaN', { ...VALID_SPLIT, ratio: Number.NaN }],
  ['ratio 为 Infinity', { ...VALID_SPLIT, ratio: Number.POSITIVE_INFINITY }],
  ['ratio 非 number', { ...VALID_SPLIT, ratio: '0.5' }],
  ['children 含 null 元素', { ...VALID_SPLIT, children: [VALID_PANE, null] }],
  ['children 只有一个', { ...VALID_SPLIT, children: [VALID_PANE] }],
  ['children 不是数组', { ...VALID_SPLIT, children: VALID_PANE }],
  ['direction 非法', { ...VALID_SPLIT, direction: 'diagonal' }],
  [
    'pane 空 terminalIds（禁止空 pane）',
    { kind: 'pane', id: 'p', terminalIds: [], activeTerminalId: 'x' },
  ],
  [
    'pane active 不在 terminalIds',
    { kind: 'pane', id: 'p', terminalIds: ['a'], activeTerminalId: 'b' },
  ],
  [
    'pane terminalIds 含非字符串',
    { kind: 'pane', id: 'p', terminalIds: ['a', 1], activeTerminalId: 'a' },
  ],
];

describe('terminalLayoutBySession 迁移守卫（结构校验）', () => {
  it.each(INVALID_LAYOUT_VALUES)('%s → 丢弃该桶', (_label, value) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const migrated = runPersistMigration(
      { terminalLayoutBySession: { '/chat/session-a': value } },
      25,
    );

    expect(migrated.terminalLayoutBySession).toEqual({});
  });

  it('保留合法树与 null，丢弃非法桶，每个非法桶 warn 一次', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const migrated = runPersistMigration(
      {
        terminalLayoutBySession: {
          '/chat/valid-split': VALID_SPLIT,
          '/chat/valid-pane': VALID_PANE,
          '/chat/no-split': null,
          '/chat/dirty-ratio': { ...VALID_SPLIT, ratio: Number.NaN },
          '/chat/dirty-shape': 42,
        },
      },
      25,
    );

    expect(migrated.terminalLayoutBySession).toEqual({
      '/chat/valid-split': VALID_SPLIT,
      '/chat/valid-pane': VALID_PANE,
      '/chat/no-split': null,
    });
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['null', null],
    ['数组', ['/chat/session-a']],
    ['数字', 42],
    ['字符串', 'x'],
    ['缺失', undefined],
  ] as ReadonlyArray<[string, unknown]>)('整桶为 %s 时归一为空桶', (_label, value) => {
    const snapshot: PersistedSnapshot = {};
    if (value !== undefined) {
      snapshot.terminalLayoutBySession = value;
    }

    expect(runPersistMigration(snapshot, 25).terminalLayoutBySession).toEqual({});
  });
});

describe('terminalLayoutBySession 三道硬限制（防深递归炸弹）', () => {
  it('限制值就是 32 / 64', () => {
    expect(TERMINAL_LAYOUT_MAX_DEPTH).toBe(32);
    expect(TERMINAL_LAYOUT_MAX_NODES).toBe(64);
  });

  it('硬限制一/二：31 层链（63 节点，深度 32）在预算内 → 保留', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const migrated = runPersistMigration(
      { terminalLayoutBySession: { '/chat/session-a': chainLayout(31) } },
      25,
    );

    expect(migrated.terminalLayoutBySession).toHaveProperty('/chat/session-a');
  });

  it('硬限制一/二：40 层链（81 节点，深度 41）超限 → 丢弃且不抛错', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const migrated = runPersistMigration(
      { terminalLayoutBySession: { '/chat/session-a': chainLayout(40) } },
      25,
    );

    expect(migrated.terminalLayoutBySession).toEqual({});
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('硬限制二：满二叉树 depth 5（63 节点）保留，depth 6（127 节点）超节点预算 → 丢弃', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const shallow = runPersistMigration(
      { terminalLayoutBySession: { '/chat/shallow': fullBinaryLayout(5) } },
      25,
    );
    const tooManyNodes = runPersistMigration(
      { terminalLayoutBySession: { '/chat/deep': fullBinaryLayout(6) } },
      25,
    );

    expect(shallow.terminalLayoutBySession).toHaveProperty('/chat/shallow');
    expect(tooManyNodes.terminalLayoutBySession).toEqual({});
  });

  it('硬限制三：ratio 为 NaN / Infinity / 非 number 的每个桶都被丢弃', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const migrated = runPersistMigration(
      {
        terminalLayoutBySession: {
          '/chat/nan': { ...VALID_SPLIT, ratio: Number.NaN },
          '/chat/inf': { ...VALID_SPLIT, ratio: Number.POSITIVE_INFINITY },
          '/chat/str': { ...VALID_SPLIT, ratio: '0.5' },
        },
      },
      25,
    );

    expect(migrated.terminalLayoutBySession).toEqual({});
    expect(warn).toHaveBeenCalledTimes(3);
  });
});

describe('setTerminalLayoutForSession', () => {
  it('写入合法树；写 null 时删除该桶', () => {
    const store = useUIStateStore.getState();
    store.setTerminalLayoutForSession('/chat/session-a', VALID_SPLIT);

    expect(useUIStateStore.getState().terminalLayoutBySession).toEqual({
      '/chat/session-a': VALID_SPLIT,
    });

    store.setTerminalLayoutForSession('/chat/session-a', null);
    expect(useUIStateStore.getState().terminalLayoutBySession).toEqual({});
    expect('/chat/session-a' in useUIStateStore.getState().terminalLayoutBySession).toBe(false);
  });

  it('sessionKey 经 terminalPanelSessionKeyFor 规范化（trim / 空值落 __default__）', () => {
    const store = useUIStateStore.getState();
    store.setTerminalLayoutForSession('  /chat/session-a  ', VALID_PANE);
    expect(Object.keys(useUIStateStore.getState().terminalLayoutBySession)).toEqual([
      '/chat/session-a',
    ]);

    store.setTerminalLayoutForSession('', VALID_PANE);
    expect(
      useUIStateStore.getState().terminalLayoutBySession[DEFAULT_TERMINAL_PANEL_SESSION_KEY],
    ).toEqual(VALID_PANE);
  });

  it('只写目标会话桶，不影响其他会话', () => {
    const store = useUIStateStore.getState();
    store.setTerminalLayoutForSession('/chat/session-a', VALID_PANE);
    store.setTerminalLayoutForSession('/chat/session-b', VALID_SPLIT);

    const buckets = useUIStateStore.getState().terminalLayoutBySession;
    expect(buckets['/chat/session-a']).toEqual(VALID_PANE);
    expect(buckets['/chat/session-b']).toEqual(VALID_SPLIT);

    store.setTerminalLayoutForSession('/chat/session-a', null);
    expect(useUIStateStore.getState().terminalLayoutBySession['/chat/session-b']).toEqual(
      VALID_SPLIT,
    );
  });
});

describe('terminalLayoutBySession 持久化装配（partialize / merge 核查）', () => {
  it('partialize 经 rest 解构自动带上新字段', () => {
    const partialize = useUIStateStore.persist.getOptions().partialize;
    if (!partialize) {
      throw new Error('useUIStateStore.persist 未配置 partialize');
    }

    const partial = partialize({
      ...useUIStateStore.getState(),
      terminalLayoutBySession: { '/chat/session-a': VALID_SPLIT },
    }) as { terminalLayoutBySession?: Record<string, TerminalLayout | null> };

    expect(partial.terminalLayoutBySession).toEqual({ '/chat/session-a': VALID_SPLIT });
  });

  it('merge 的覆盖方向是 persisted 盖 currentState —— 空桶不会冲掉已持久化布局', () => {
    const merge = useUIStateStore.persist.getOptions().merge;
    if (!merge) {
      throw new Error('useUIStateStore.persist 未配置 merge');
    }

    const merged = merge(
      { terminalLayoutBySession: { '/chat/session-a': VALID_SPLIT } },
      { ...useUIStateStore.getState(), terminalLayoutBySession: {} },
    );

    expect(merged.terminalLayoutBySession).toEqual({ '/chat/session-a': VALID_SPLIT });
  });

  it('merge 对同版本脏数据兜底结构校验（不经 migrate 也不放行）', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const merge = useUIStateStore.persist.getOptions().merge;
    if (!merge) {
      throw new Error('useUIStateStore.persist 未配置 merge');
    }

    const merged = merge(
      {
        terminalLayoutBySession: {
          '/chat/good': VALID_PANE,
          '/chat/bad': { kind: 'pane', id: 'p', terminalIds: [], activeTerminalId: 'x' },
        },
      },
      { ...useUIStateStore.getState(), terminalLayoutBySession: {} },
    );

    expect(merged.terminalLayoutBySession).toEqual({ '/chat/good': VALID_PANE });
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('terminalPanelMaximized 瞬态契约（不落盘 + 启动强制 false）', () => {
  it('默认 false，setter / toggle 只改瞬态字段', () => {
    expect(useUIStateStore.getState().terminalPanelMaximized).toBe(false);

    useUIStateStore.getState().setTerminalPanelMaximized(true);
    expect(useUIStateStore.getState().terminalPanelMaximized).toBe(true);

    useUIStateStore.getState().toggleTerminalPanelMaximized();
    expect(useUIStateStore.getState().terminalPanelMaximized).toBe(false);
  });

  it('partialize 把 terminalPanelMaximized 排除在持久化之外', () => {
    const partialize = useUIStateStore.persist.getOptions().partialize;
    if (!partialize) {
      throw new Error('useUIStateStore.persist 未配置 partialize');
    }

    const partial = partialize({
      ...useUIStateStore.getState(),
      terminalPanelMaximized: true,
    }) as { terminalPanelMaximized?: boolean };

    expect(partial.terminalPanelMaximized).toBeUndefined();
  });

  it('merge 强制 false：存储里的 true 不得带进启动态', () => {
    const merge = useUIStateStore.persist.getOptions().merge;
    if (!merge) {
      throw new Error('useUIStateStore.persist 未配置 merge');
    }

    const merged = merge(
      { terminalPanelMaximized: true },
      { ...useUIStateStore.getState(), terminalPanelMaximized: true },
    );

    expect(merged.terminalPanelMaximized).toBe(false);
  });
});

describe('readIdentity 瞬态契约（不落盘 + merge 强制空身份）', () => {
  it('默认空身份，setter / clear 只改瞬态字段', () => {
    expect(useUIStateStore.getState().readIdentity).toEqual(EMPTY_READ_IDENTITY);

    useUIStateStore.getState().setReadIdentity({
      sessionId: 'session-1',
      sshConnectionId: null,
      workspaceRoot: '/workspace/demo',
      remote: true,
    });
    expect(useUIStateStore.getState().readIdentity).toEqual({
      sessionId: 'session-1',
      sshConnectionId: null,
      workspaceRoot: '/workspace/demo',
      remote: true,
    });

    useUIStateStore.getState().clearReadIdentity();
    expect(useUIStateStore.getState().readIdentity).toEqual(EMPTY_READ_IDENTITY);
  });

  it('useWorkspaceReadIdentity 选择器跟随 store 的 setter / clear', () => {
    const { result } = renderHook(() => useWorkspaceReadIdentity());
    expect(result.current).toEqual(EMPTY_READ_IDENTITY);

    act(() => {
      useUIStateStore.getState().setReadIdentity({
        sessionId: 'session-9',
        sshConnectionId: null,
        workspaceRoot: '/workspace/demo',
        remote: true,
      });
    });
    expect(result.current).toEqual({
      sessionId: 'session-9',
      sshConnectionId: null,
      workspaceRoot: '/workspace/demo',
      remote: true,
    });

    act(() => {
      useUIStateStore.getState().clearReadIdentity();
    });
    expect(result.current).toEqual(EMPTY_READ_IDENTITY);
  });

  it('partialize 把 readIdentity 排除在持久化之外', () => {
    const partialize = useUIStateStore.persist.getOptions().partialize;
    if (!partialize) {
      throw new Error('useUIStateStore.persist 未配置 partialize');
    }

    const partial = partialize({
      ...useUIStateStore.getState(),
      readIdentity: {
        sessionId: 'session-1',
        sshConnectionId: 'conn-1',
        workspaceRoot: '/workspace/demo',
        remote: true,
      },
    }) as { readIdentity?: WorkspaceReadIdentity };

    expect(partial.readIdentity).toBeUndefined();
  });

  it('merge 强制空身份：存储里的跨会话身份不得带进启动态', () => {
    const merge = useUIStateStore.persist.getOptions().merge;
    if (!merge) {
      throw new Error('useUIStateStore.persist 未配置 merge');
    }

    const merged = merge(
      { readIdentity: { sessionId: 'session-old', sshConnectionId: 'conn-old', remote: true } },
      useUIStateStore.getState(),
    );

    expect(merged.readIdentity).toEqual(EMPTY_READ_IDENTITY);
  });
});

describe('terminalPanelPosition 停靠位置（持久化偏好）', () => {
  it('默认底部，setter 在三档位置间往返', () => {
    expect(TERMINAL_PANEL_POSITIONS).toEqual(['bottom', 'left', 'right']);
    expect(useUIStateStore.getState().terminalPanelPosition).toBe('bottom');

    useUIStateStore.getState().setTerminalPanelPosition('right');
    expect(useUIStateStore.getState().terminalPanelPosition).toBe('right');

    useUIStateStore.getState().setTerminalPanelPosition('left');
    expect(useUIStateStore.getState().terminalPanelPosition).toBe('left');

    useUIStateStore.getState().setTerminalPanelPosition('bottom');
    expect(useUIStateStore.getState().terminalPanelPosition).toBe('bottom');
  });

  it('partialize 保留位置（用户布局偏好，不在排除名单里）', () => {
    const partialize = useUIStateStore.persist.getOptions().partialize;
    if (!partialize) {
      throw new Error('useUIStateStore.persist 未配置 partialize');
    }

    const partial = partialize({
      ...useUIStateStore.getState(),
      terminalPanelPosition: 'left',
    }) as { terminalPanelPosition?: string };

    expect(partial.terminalPanelPosition).toBe('left');
  });

  it('merge 把非成员值退回底部，成员值原样保留', () => {
    const merge = useUIStateStore.persist.getOptions().merge;
    if (!merge) {
      throw new Error('useUIStateStore.persist 未配置 merge');
    }
    const current = { ...useUIStateStore.getState(), terminalPanelPosition: 'bottom' as const };

    expect(merge({ terminalPanelPosition: 'diagonal' }, current).terminalPanelPosition).toBe(
      'bottom',
    );
    expect(merge({ terminalPanelPosition: 42 }, current).terminalPanelPosition).toBe('bottom');
    expect(merge({}, current).terminalPanelPosition).toBe('bottom');
    expect(merge({ terminalPanelPosition: 'right' }, current).terminalPanelPosition).toBe('right');
  });

  it('migrate 尾部同样兜底成员校验（同版本脏数据 / 旧数据缺省）', () => {
    expect(
      runPersistMigration({ terminalPanelPosition: 'diagonal' }, 26).terminalPanelPosition,
    ).toBe('bottom');
    expect(runPersistMigration({ terminalPanelPosition: 'left' }, 26).terminalPanelPosition).toBe(
      'left',
    );
    expect(runPersistMigration({}, 1).terminalPanelPosition).toBe('bottom');
  });
});

describe('resolveEffectiveTerminalPanelPosition（窄视口降级）', () => {
  it('宽视口保留三档位置', () => {
    expect(resolveEffectiveTerminalPanelPosition('bottom', false)).toBe('bottom');
    expect(resolveEffectiveTerminalPanelPosition('left', false)).toBe('left');
    expect(resolveEffectiveTerminalPanelPosition('right', false)).toBe('right');
  });

  it('窄视口一律降级为底部', () => {
    expect(resolveEffectiveTerminalPanelPosition('left', true)).toBe('bottom');
    expect(resolveEffectiveTerminalPanelPosition('right', true)).toBe('bottom');
    expect(resolveEffectiveTerminalPanelPosition('bottom', true)).toBe('bottom');
  });
});

describe('collapsedSubagentParentIds 子代理列表折叠', () => {
  it('toggleSubagentCollapsed 为纯切换：首次加入父会话 ID，再次调用移除', () => {
    const store = useUIStateStore.getState();
    expect(store.collapsedSubagentParentIds).toEqual([]);

    store.toggleSubagentCollapsed('parent-a');
    expect(useUIStateStore.getState().collapsedSubagentParentIds).toEqual(['parent-a']);

    store.toggleSubagentCollapsed('parent-a');
    expect(useUIStateStore.getState().collapsedSubagentParentIds).toEqual([]);
  });

  it('折叠某个父会话不影响工作区分组折叠状态', () => {
    useUIStateStore.setState({ collapsedSessionGroups: ['ws-a'] });

    useUIStateStore.getState().toggleSubagentCollapsed('parent-a');

    const state = useUIStateStore.getState();
    expect(state.collapsedSessionGroups).toEqual(['ws-a']);
    expect(state.collapsedSubagentParentIds).toEqual(['parent-a']);
  });

  it('v27 迁移初始化空数组，且不覆盖既有分组折叠值', () => {
    const migrated = runPersistMigration({ collapsedSessionGroups: ['ws-a'] }, 26);

    expect(migrated.collapsedSubagentParentIds).toEqual([]);
    expect(migrated.collapsedSessionGroups).toEqual(['ws-a']);
  });

  it.each([
    ['字符串', 'x'],
    ['数字', 42],
    ['null', null],
  ] as ReadonlyArray<[string, unknown]>)(
    '同版本脏数据（%s）在迁移尾部归一为空数组',
    (_label, value) => {
      expect(
        runPersistMigration({ collapsedSubagentParentIds: value }, 27).collapsedSubagentParentIds,
      ).toEqual([]);
    },
  );

  it('retainSubagentCollapsed 仅保留仍存在的父会话 ID', () => {
    useUIStateStore.setState({ collapsedSubagentParentIds: ['a', 'b', 'c'] });

    useUIStateStore.getState().retainSubagentCollapsed(['a', 'c']);

    expect(useUIStateStore.getState().collapsedSubagentParentIds).toEqual(['a', 'c']);
  });

  it('retainSubagentCollapsed 在无项可剪除时不更新 state', () => {
    useUIStateStore.setState({ collapsedSubagentParentIds: ['a'] });
    const before = useUIStateStore.getState();

    useUIStateStore.getState().retainSubagentCollapsed(['a', 'b']);

    expect(useUIStateStore.getState()).toBe(before);
  });

  it('retainSubagentCollapsed 传入空集合时清空全部残留', () => {
    useUIStateStore.setState({ collapsedSubagentParentIds: ['a', 'b'] });

    useUIStateStore.getState().retainSubagentCollapsed([]);

    expect(useUIStateStore.getState().collapsedSubagentParentIds).toEqual([]);
  });
});

describe('会话内子视图持久化（子代理列表折叠 / 当前子会话）', () => {
  it('子代理列表折叠按会话分桶：展开时删除桶键而非写 false', () => {
    const store = useUIStateStore.getState();

    store.setSubagentRunListCollapsed('parent-a', true);
    expect(useUIStateStore.getState().collapsedSubagentRunListBySession).toEqual({
      'parent-a': true,
    });

    useUIStateStore.getState().setSubagentRunListCollapsed('parent-a', false);
    expect(useUIStateStore.getState().collapsedSubagentRunListBySession).toEqual({});
  });

  it('无实际变化时返回原引用，不产生多余订阅通知', () => {
    useUIStateStore.getState().setSubagentRunListCollapsed('parent-a', true);
    const before = useUIStateStore.getState().collapsedSubagentRunListBySession;

    useUIStateStore.getState().setSubagentRunListCollapsed('parent-a', true);

    expect(useUIStateStore.getState().collapsedSubagentRunListBySession).toBe(before);
  });

  it('未提供会话 id 时落 __default__ 桶', () => {
    useUIStateStore.getState().setSubagentRunListCollapsed(null, true);

    expect(useUIStateStore.getState().collapsedSubagentRunListBySession).toEqual({
      __default__: true,
    });
  });

  it('当前子会话按会话记录；传 null 清除该会话的记录', () => {
    useUIStateStore.getState().setActiveChildSessionId('parent-a', 'child-1');
    useUIStateStore.getState().setActiveChildSessionId('parent-b', 'child-2');

    expect(useUIStateStore.getState().activeChildSessionIdBySession).toEqual({
      'parent-a': 'child-1',
      'parent-b': 'child-2',
    });

    useUIStateStore.getState().setActiveChildSessionId('parent-a', null);

    expect(useUIStateStore.getState().activeChildSessionIdBySession).toEqual({
      'parent-b': 'child-2',
    });
  });

  it('v29 迁移初始化空桶，且不覆盖其它既有偏好', () => {
    const migrated = runPersistMigration({ collapsedSessionGroups: ['ws-a'] }, 28);

    expect(migrated.collapsedSubagentRunListBySession).toEqual({});
    expect(migrated.activeChildSessionIdBySession).toEqual({});
    expect(migrated.collapsedSessionGroups).toEqual(['ws-a']);
  });

  it.each([
    ['字符串', 'x'],
    ['数字', 42],
    ['null', null],
    ['数组', ['a']],
  ] as ReadonlyArray<[string, unknown]>)('同版本脏数据（%s）在迁移尾部归一为空桶', (_l, value) => {
    const migrated = runPersistMigration(
      { collapsedSubagentRunListBySession: value, activeChildSessionIdBySession: value },
      29,
    );

    expect(migrated.collapsedSubagentRunListBySession).toEqual({});
    expect(migrated.activeChildSessionIdBySession).toEqual({});
  });

  it('forgetSessionSubviews 注销被删除会话的折叠 / 子会话记录，保留 __default__', () => {
    useUIStateStore.setState({
      collapsedSubagentRunListBySession: { 'parent-a': true, 'parent-b': true, __default__: true },
      activeChildSessionIdBySession: { 'parent-a': 'child-1', 'parent-b': 'child-2' },
    });

    useUIStateStore.getState().forgetSessionSubviews(['parent-a']);

    const state = useUIStateStore.getState();
    expect(state.collapsedSubagentRunListBySession).toEqual({
      'parent-b': true,
      __default__: true,
    });
    expect(state.activeChildSessionIdBySession).toEqual({ 'parent-b': 'child-2' });
  });

  it('被删除的是子会话时，一并清掉指向它的「当前子会话」记忆', () => {
    useUIStateStore.setState({
      activeChildSessionIdBySession: { 'parent-a': 'child-1', 'parent-b': 'child-2' },
    });

    useUIStateStore.getState().forgetSessionSubviews(['child-1']);

    expect(useUIStateStore.getState().activeChildSessionIdBySession).toEqual({
      'parent-b': 'child-2',
    });
  });

  it('forgetSessionSubviews 无命中时返回原 state（不触发多余通知）', () => {
    useUIStateStore.setState({
      collapsedSubagentRunListBySession: { 'parent-b': true },
      activeChildSessionIdBySession: { 'parent-b': 'child-2' },
    });
    const before = useUIStateStore.getState();

    useUIStateStore.getState().forgetSessionSubviews(['not-exist']);
    expect(useUIStateStore.getState()).toBe(before);

    useUIStateStore.getState().forgetSessionSubviews([]);
    expect(useUIStateStore.getState()).toBe(before);
  });

  it('桶内非法条目逐条丢弃（折叠桶只认 true，子会话桶只认非空字符串）', () => {
    const migrated = runPersistMigration(
      {
        collapsedSubagentRunListBySession: { ok: true, no: false, str: 'true' },
        activeChildSessionIdBySession: { ok: 'child-1', empty: '', num: 1 },
      },
      29,
    );

    expect(migrated.collapsedSubagentRunListBySession).toEqual({ ok: true });
    expect(migrated.activeChildSessionIdBySession).toEqual({ ok: 'child-1' });
  });
});

describe('resetBrowserPreviewView（会话切换时收起预览）', () => {
  beforeEach(() => {
    useUIStateStore.setState({
      editorMode: true,
      editorFullScreen: true,
      editorPaneTabByWorkspace: {
        '/ws/alpha': 'browser',
        '/ws/beta': 'code',
      },
      browserActive: true,
      browserPreviewUrlBySession: {
        '__session__:session-a': 'http://localhost:5173',
      },
      sidePanelActiveTab: 'preview',
    });
  });

  it('回收「谁可见」这一层视图状态', () => {
    act(() => {
      useUIStateStore.getState().resetBrowserPreviewView();
    });

    const state = useUIStateStore.getState();
    expect(state.editorMode).toBe(false);
    expect(state.editorFullScreen).toBe(false);
    expect(state.browserActive).toBe(false);
    expect(state.sidePanelActiveTab).toBe('review');
  });

  it('只把停在 browser 的工作区桶拉回 code，其余桶不动', () => {
    act(() => {
      useUIStateStore.getState().resetBrowserPreviewView();
    });

    expect(useUIStateStore.getState().editorPaneTabByWorkspace).toEqual({
      '/ws/alpha': 'code',
      '/ws/beta': 'code',
    });
  });

  it('保留预览地址桶：切会话只收起视图，不丢会话级地址记忆', () => {
    act(() => {
      useUIStateStore.getState().resetBrowserPreviewView();
    });

    expect(useUIStateStore.getState().browserPreviewUrlBySession).toEqual({
      '__session__:session-a': 'http://localhost:5173',
    });
  });

  it('一级 tab 停在非预览时保持原样', () => {
    useUIStateStore.setState({ sidePanelActiveTab: 'agent' });

    act(() => {
      useUIStateStore.getState().resetBrowserPreviewView();
    });

    expect(useUIStateStore.getState().sidePanelActiveTab).toBe('agent');
  });

  it('移动端 browser tab（脏值收敛前的成员）同样被收起', () => {
    useUIStateStore.setState({ sidePanelActiveTab: 'browser' });

    act(() => {
      useUIStateStore.getState().resetBrowserPreviewView();
    });

    expect(useUIStateStore.getState().sidePanelActiveTab).toBe('review');
  });

  it('收起结果同步写回当前会话桶，不被旧桶在下次换镜时载回', () => {
    const store = useUIStateStore.getState();
    store.setLastChatPath('/chat/session-a');
    store.setSidePanelActiveTab('preview');

    act(() => {
      useUIStateStore.getState().resetBrowserPreviewView();
    });

    // review 是缺省值（等价于「没有记录」）：桶里清空条目，读取端回落 review。
    expect(
      useUIStateStore.getState().sidePanelActiveTabBySession['/chat/session-a'],
    ).toBeUndefined();
    expect(useUIStateStore.getState().sidePanelActiveTab).toBe('review');

    useUIStateStore.getState().setLastChatPath('/chat/session-b');
    useUIStateStore.getState().setLastChatPath('/chat/session-a');

    expect(useUIStateStore.getState().sidePanelActiveTab).toBe('review');
  });
});

describe('标签栏排序与置顶工作区（跨端偏好状态）', () => {
  beforeEach(() => {
    useUIStateStore.setState({ titlebarTabSortMode: 'manual', pinnedWorkspaces: [] });
  });

  it('setTitlebarTabSortMode 写入排序模式；相同值不产生新状态', () => {
    const store = useUIStateStore.getState();
    store.setTitlebarTabSortMode('recency');
    expect(useUIStateStore.getState().titlebarTabSortMode).toBe('recency');

    const before = useUIStateStore.getState();
    useUIStateStore.getState().setTitlebarTabSortMode('recency');
    // 引用不变 = 没有多余的订阅通知与同步推送。
    expect(useUIStateStore.getState()).toBe(before);
  });

  it('togglePinnedWorkspace 追加 / 移除，空键被忽略', () => {
    const store = useUIStateStore.getState();
    store.togglePinnedWorkspace('/repo/a');
    store.togglePinnedWorkspace('/repo/b');
    expect(useUIStateStore.getState().pinnedWorkspaces).toEqual(['/repo/a', '/repo/b']);

    useUIStateStore.getState().togglePinnedWorkspace('/repo/a');
    expect(useUIStateStore.getState().pinnedWorkspaces).toEqual(['/repo/b']);

    const before = useUIStateStore.getState();
    useUIStateStore.getState().togglePinnedWorkspace('   ');
    expect(useUIStateStore.getState()).toBe(before);
  });

  it('setPinnedWorkspaces 保留顺序并去重（远端回灌的整包写入）', () => {
    useUIStateStore.getState().setPinnedWorkspaces(['/repo/b', '/repo/a', '/repo/b']);
    expect(useUIStateStore.getState().pinnedWorkspaces).toEqual(['/repo/b', '/repo/a']);
  });

  it('applyTabOrder 按给定 id 顺序重写 tabs；集合不一致时整体忽略', () => {
    const store = useUIStateStore.getState();
    store.addSessionTab('s1', '会话一');
    store.addSessionTab('s2', '会话二');
    const ids = useUIStateStore.getState().tabs.map((tab) => tab.id);

    useUIStateStore.getState().applyTabOrder([ids[1]!, ids[0]!]);
    expect(useUIStateStore.getState().tabs.map((tab) => tab.id)).toEqual([ids[1], ids[0]]);

    const before = useUIStateStore.getState();
    // 少一个 id：不是一次完整的重排，整体忽略（防御脏调用）。
    useUIStateStore.getState().applyTabOrder([ids[1]!]);
    expect(useUIStateStore.getState().tabs).toBe(before.tabs);
  });
});
