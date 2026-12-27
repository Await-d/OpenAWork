import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { useLocation, useNavigate } from 'react-router';
import { useUIStateStore } from '../../../stores/ui/uiState.js';
import type { SessionTab } from '../../../stores/ui/uiState.js';
import { useSessions } from '../../../hooks/workspace/useSessions.js';
import {
  extractSessionIcon,
  extractDialogueMode,
  isSourceManagedSessionMetadata,
  type SessionDialogueMode,
} from '../../../utils/session/session-metadata.js';
import { toast } from '../../common/feedback/ToastNotification.js';
import { copyTextToClipboard } from '../file-tree/file-tree-actions.js';
import { TitlebarHomeButton } from './TitlebarHomeButton.js';
import { TeamTitlebarSummary } from '../shared/TeamTitlebarSummary.js';
import { TeamTitlebarTabs } from './TeamTitlebarTabs.js';
import { TitlebarTab } from './TitlebarTab.js';
import { TitlebarTabOverflowMenu } from './TitlebarTabOverflowMenu.js';
import { TitlebarTabContextMenu } from './TitlebarTabContextMenu.js';
import { TitlebarToolsMenu } from './TitlebarToolsMenu.js';
import { MEDIA } from '../../../styles/breakpoints.js';
import { useMediaQuery } from '../../../styles/use-media-query.js';
import { isTauriRuntime } from '../../../utils/gateway/desktop-gateway.js';
import {
  resolveWorkspaceDisplayName,
  subscribeWorkspaceAlias,
} from '../../../utils/workspace-alias.js';
import { resolveWorkspaceTone } from '../../../utils/workspace-tone.js';
import { useTitlebarKeyboardShortcuts } from './useTitlebarKeyboardShortcuts.js';
import { useTitlebarResponsiveState } from './useTitlebarResponsiveState.js';
import { useHorizontalWheelScroll } from '../../../hooks/use-horizontal-wheel-scroll.js';
import { useHorizontalOverflow } from '../../../hooks/use-horizontal-overflow.js';
import { useScrollActiveTitlebarTab } from './use-scroll-active-titlebar-tab.js';
import { orderTitlebarTabs } from './titlebar-tab-order.js';
import {
  createSessionWorkspaceBindingResolver,
  getWorkspaceGroupKey,
} from '../../../utils/session/session-grouping.js';
import './TitlebarTabStrip.css';
import { loadTauriWindowOnce } from '../../../utils/lazy/lazy-assets.js';

export interface TitlebarTabStripProps {
  readonly theme?: 'dark' | 'light';
  readonly onToggleTheme?: () => void;
}

type TitlebarWindowAction = 'close' | 'minimize' | 'toggleMaximize';

function isMacDesktopTauri(): boolean {
  if (typeof navigator === 'undefined' || !isTauriRuntime()) {
    return false;
  }

  const navigatorWithUserAgentData = navigator as Navigator & {
    userAgentData?: { platform?: string };
  };
  const platform =
    navigatorWithUserAgentData.userAgentData?.platform ?? navigator.platform ?? navigator.userAgent;

  return /mac/i.test(platform);
}

export function TitlebarTabStrip({ theme, onToggleTheme }: TitlebarTabStripProps = {}) {
  const navigate = useNavigate();
  const location = useLocation();

  const tabs = useUIStateStore((s) => s.tabs);
  const activeTabId = useUIStateStore((s) => s.activeTabId);
  const selectTab = useUIStateStore((s) => s.selectTab);
  const closeTab = useUIStateStore((s) => s.closeTab);
  const closeTabs = useUIStateStore((s) => s.closeTabs);
  const reorderTabs = useUIStateStore((s) => s.reorderTabs);
  const addSessionTab = useUIStateStore((s) => s.addSessionTab);
  const navigateToHome = useUIStateStore((s) => s.navigateToHome);
  const updateTabTitle = useUIStateStore((s) => s.updateTabTitle);
  const syncSessionTabTitles = useUIStateStore((s) => s.syncSessionTabTitles);
  // 订阅数组而不是 store 上的 `isPinned`：后者是固定引用的闭包，selector 结果
  // 永远不变（Zustand 按 Object.is 比较），置顶后不会重渲染——标签上的图钉要
  // 刷新页面才出现。
  const pinnedSessions = useUIStateStore((s) => s.pinnedSessions);
  const isPinned = useMemo(() => {
    const pinned = new Set(pinnedSessions);
    return (sessionId: string) => pinned.has(sessionId);
  }, [pinnedSessions]);
  const togglePinSession = useUIStateStore((s) => s.togglePinSession);
  const closedSessionTabIds = useUIStateStore((s) => s.closedSessionTabIds);
  const clearClosedSessionTabIds = useUIStateStore((s) => s.clearClosedSessionTabIds);
  const selectedWorkspacePath = useUIStateStore((s) => s.selectedWorkspacePath);
  const selectedSshConnectionId = useUIStateStore((s) => s.selectedSshConnectionId);
  // 手机档的会话侧栏入口：标题栏是 Fusion 布局里唯一在所有页面都常驻的横条，
  // 把抽屉开关放在这里才能同时覆盖 chat / 会话列表 / 设置等页面（曾经是
  // FusionSidebar 内一个 fixed 悬浮按钮，既压住聊天顶栏、又会被 0 宽容器裁掉）。
  const leftSidebarOpen = useUIStateStore((s) => s.leftSidebarOpen);
  const toggleLeftSidebar = useUIStateStore((s) => s.toggleLeftSidebar);
  // 当前项目名：与侧栏面板头部同源（别名优先），别名被重命名时通过订阅实时刷新。
  // 必须带上 SSH 连接维度：两台服务器上的同名目录是两个工作区，别名不共享。
  const projectDisplayName = useSyncExternalStore(subscribeWorkspaceAlias, () =>
    selectedWorkspacePath
      ? resolveWorkspaceDisplayName(selectedWorkspacePath, selectedSshConnectionId)
      : '',
  );
  // 工作区别名变更时重算标签上的工作区展示名：`tabWorkspaces` 的 memo 只依赖
  // sessions / tabs，不订阅别名会一直停在旧名字，直到会话列表刷新。
  const [workspaceAliasRevision, setWorkspaceAliasRevision] = useState(0);
  useEffect(
    () => subscribeWorkspaceAlias(() => setWorkspaceAliasRevision((revision) => revision + 1)),
    [],
  );

  const { sessions, newSession, quickDeleteSession, isDeletingSession, isLoadingSessions } =
    useSessions();
  const titlebarTabSortMode = useUIStateStore((s) => s.titlebarTabSortMode);
  const pinnedWorkspaces = useUIStateStore((s) => s.pinnedWorkspaces);
  const setTitlebarTabSortMode = useUIStateStore((s) => s.setTitlebarTabSortMode);
  const applyTabOrder = useUIStateStore((s) => s.applyTabOrder);
  const togglePinnedWorkspace = useUIStateStore((s) => s.togglePinnedWorkspace);

  const sessionsById = useMemo(
    () => new Map(sessions.map((session) => [session.id, session])),
    [sessions],
  );

  // 会话 tab 的 SSH 绑定只能从会话数据反查（SessionTab 只带 workspacePath），
  // 因此工作区键在这里解析。解析器按 sessions 建一次索引，避免逐 tab 重建。
  const tabWorkspaces = useMemo(() => {
    const resolveBinding = createSessionWorkspaceBindingResolver(sessions);
    const result = new Map<string, { key: string; label: string; isSsh: boolean }>();
    for (const tab of tabs) {
      const binding =
        tab.type === 'session' && tab.sessionId ? resolveBinding(tab.sessionId) : undefined;
      const workspacePath = binding?.workspacePath ?? tab.workspacePath ?? null;
      if (!workspacePath) {
        continue;
      }
      const sshConnectionId = binding?.sshConnectionId ?? null;
      result.set(tab.id, {
        key: getWorkspaceGroupKey(workspacePath, sshConnectionId),
        label: resolveWorkspaceDisplayName(workspacePath, sshConnectionId),
        isSsh: sshConnectionId !== null,
      });
    }
    return result;
  }, [sessions, tabs, workspaceAliasRevision]);

  // 渲染顺序：置顶工作区整组前置 + 按排序模式决定分区内顺序。
  // 只派生渲染视图，不动 tabs 数组（拖拽下标与持久化顺序都绑定在它上面）。
  const orderedTabs = useMemo(
    () =>
      orderTitlebarTabs({
        tabs,
        sortMode: titlebarTabSortMode,
        pinnedWorkspaces,
        resolveWorkspaceKey: (tab) => tabWorkspaces.get(tab.id)?.key ?? null,
        resolveSessionUpdatedAt: (sessionId) => sessionsById.get(sessionId)?.updated_at ?? null,
        // 运行中的会话在 recency 模式下置顶：它的 updated_at 在长回合里不推进，
        // 只按时间排会被刚聊过的空闲会话顶到后面（详见 titlebar-tab-order 的说明）。
        resolveSessionRunning: (sessionId) =>
          sessionsById.get(sessionId)?.state_status === 'running',
      }),
    [pinnedWorkspaces, sessionsById, tabWorkspaces, tabs, titlebarTabSortMode],
  );
  const pinnedWorkspaceSet = useMemo(() => new Set(pinnedWorkspaces), [pinnedWorkspaces]);

  /**
   * 剔除「会话已不存在」的幽灵标签。
   *
   * store 里的标签是持久化的，而会话可以被多种途径删掉（会话列表删除、批量删除、
   * 另一个标签页删除），只有**本端发起**的删除会走 `closeSessionTabs` 同步标签；
   * 其余途径会留一条点进去 404 / 空白页的标签。渲染层按会话列表兜一层，是能覆盖
   * 全部来源的唯一位置。
   *
   * 首帧（`isLoadingSessions`）**不过滤**：那时 `sessions` 还是空数组，过滤会让整排
   * 标签先消失再出现。判据写成 `!== false` 而不是 `if (isLoadingSessions)`：取数失败 /
   * 宿主没提供该字段时也保守地不删标签 —— 宁多一个可见标签，也不把用户的标签吞掉。
   * 草稿标签没有 sessionId，不受影响。
   */
  const visibleOrderedTabs = useMemo(() => {
    if (isLoadingSessions !== false) {
      return orderedTabs;
    }
    return orderedTabs.filter(
      (entry) =>
        entry.tab.type !== 'session' ||
        entry.tab.sessionId === undefined ||
        sessionsById.has(entry.tab.sessionId),
    );
  }, [isLoadingSessions, orderedTabs, sessionsById]);

  // 置顶会话集合：给「全部标签」菜单的图钉标记用（顶栏用的是下面的 `isPinned`）。
  const pinnedSessionSet = useMemo(() => new Set(pinnedSessions), [pinnedSessions]);

  // 渲染顺序对应的标签数组：菜单需要与顶栏完全一致的顺序（同样不含幽灵标签）。
  const orderedTabList = useMemo(
    () => visibleOrderedTabs.map((entry) => entry.tab),
    [visibleOrderedTabs],
  );

  // 每个标签的会话派生视觉信息（图标 / 对话模式 / 运行态 / 置顶）一次算完。
  // 这段之前写在渲染的 map 里，任意一次 store 变动都要为每个标签重跑一遍；
  // 收进 useMemo 后，配合 `TitlebarTab` 的 memo 才是真的“只重渲变了的那个”。
  const tabVisuals = useMemo(() => {
    const result = new Map<
      string,
      {
        readonly sessionIcon?: string;
        readonly sessionDialogueMode?: SessionDialogueMode;
        readonly sessionStateStatus?: 'idle' | 'running' | 'paused';
        readonly lastTurnStatus?: 'completed' | 'cancelled' | 'error' | null;
        readonly pinned: boolean;
        /**
         * 标签的工作区标识数据：
         * - `undefined`：会话列表尚未加载完成，先不渲染（避免闪一下「未绑定」）
         * - `{ label: null }`：确认未绑定工作区
         * - `{ label: string }`：工作区展示名（别名优先）
         */
        readonly workspace?: {
          readonly label: string | null;
          readonly tone: number | null;
          readonly isSsh: boolean;
        };
      }
    >();
    for (const { tab } of visibleOrderedTabs) {
      const session =
        tab.type === 'session' && tab.sessionId ? sessionsById.get(tab.sessionId) : undefined;
      const resolvedWorkspace = tabWorkspaces.get(tab.id);
      const workspacePending =
        tab.type === 'session' && resolvedWorkspace === undefined && isLoadingSessions === true;
      const workspace = workspacePending
        ? undefined
        : resolvedWorkspace
          ? {
              label: resolvedWorkspace.label,
              tone: resolveWorkspaceTone(resolvedWorkspace.key),
              isSsh: resolvedWorkspace.isSsh,
            }
          : { label: null, tone: null, isSsh: false };
      result.set(tab.id, {
        sessionIcon: session ? extractSessionIcon(session.metadata_json) : undefined,
        // 来源会话（渠道 / 定时任务）没有对话模式：不用假模式的字形冒充。
        sessionDialogueMode:
          session && !isSourceManagedSessionMetadata(session.metadata_json)
            ? extractDialogueMode(session.metadata_json)
            : undefined,
        sessionStateStatus: session?.state_status,
        // 侧栏红点的同一个来源：失败后 `state_status` 已回落到 idle，只能看这一列。
        lastTurnStatus: session?.last_turn_status,
        pinned: tab.type === 'session' && tab.sessionId ? isPinned(tab.sessionId) : false,
        workspace,
      });
    }
    return result;
  }, [isLoadingSessions, isPinned, tabWorkspaces, visibleOrderedTabs, sessionsById]);

  const [dragFromIndex, setDragFromIndex] = useState<number | null>(null);
  const [tabMenu, setTabMenu] = useState<{ tabId: string; x: number; y: number } | null>(null);
  const { stackedTeamTitlebar, compactSidebarEntry } = useTitlebarResponsiveState();
  const { ref: tabListRef, attachRef: attachTabListRef } =
    useHorizontalWheelScroll<HTMLDivElement>();

  // 切换会话时把激活标签滚进标签栏可视区：标签一多就只剩手动滚动，
  // 否则用户看不到「我当前在哪个会话上」。
  useScrollActiveTitlebarTab(tabListRef, activeTabId);

  // 标签列表溢出（超出可视宽度）时挂「全部标签」收纳入口。
  const tabListOverflowing = useHorizontalOverflow(tabListRef, visibleOrderedTabs.length);

  // 打开上限淘汰发生在 store 里，提示只能在这里发一次：读到后立即清空，
  // 避免组件重挂载 / 路由切换时把同一条「标签已自动关闭」重复播报。
  const lastEvictedTab = useUIStateStore((s) => s.lastEvictedTab);
  const clearLastEvictedTab = useUIStateStore((s) => s.clearLastEvictedTab);
  useEffect(() => {
    if (!lastEvictedTab) {
      return;
    }
    toast(`已关闭最久未使用的标签「${lastEvictedTab.title}」`, 'info');
    clearLastEvictedTab();
  }, [clearLastEvictedTab, lastEvictedTab]);

  const currentSessionId = location.pathname.split('/chat/')[1]?.split('/')[0] ?? null;
  const isTeamRoute = location.pathname.startsWith('/team');
  // team 路由 + 窄视口下 `FusionSidebar` 不再被隐藏（与 chat 同口径：Rail + Panel 常驻），
  // 所以「对话 / 团队」切换由 Rail 顶部承担（`SidebarRailV2` 的 `WorkbenchModeSwitch`）——
  // 标题栏不再需要单独补一份 `titlebar` 变体的模式切换。
  const isNarrowViewport = useMediaQuery(MEDIA.belowDesktop);

  // 记录"正在被主动关闭"的会话 ID：closeTab 同步移除 tab 后，navigate 的路由变化
  // 要到下一轮渲染才提交，中间会有一次 currentSessionId 仍指向旧会话、但 tabs 里
  // 已经没有它的"夹缝"渲染。若不跳过，下面的同步 effect 会把它误判为新会话重新建 tab。
  const pendingCloseSessionIdRef = useRef<string | null>(null);

  // 记录「已选中但路由还没跟上」的会话 ID。`selectTab` 是同步的 store 更新，
  // 而 `navigate` 走 React Router 的 transition，中间会有一帧「activeTabId 指向新会话、
  // location 仍是旧会话」。若这段夹缝里让下面的路由同步 effect 按旧 URL 把 activeTabId
  // 抢回去，顶部标签就会先亮新标签再跳回旧标签——自动入视随之来回滚动，看着像抽搐。
  const pendingSelectSessionIdRef = useRef<string | null>(null);

  useEffect(() => {
    // 一旦路由不再指向"正在关闭"的会话（无论是切到新会话还是回到首页），
    // 待跳过标记就失去意义，必须清掉，否则用户之后重新打开同一会话时会被误跳过。
    const pendingCloseSessionId = pendingCloseSessionIdRef.current;
    if (pendingCloseSessionId !== null && pendingCloseSessionId !== currentSessionId) {
      pendingCloseSessionIdRef.current = null;
    }

    // 主动选中的会话一旦与路由对齐，标记就失去意义（后续路由变化要靠本 effect 同步）。
    const pendingSelectSessionId = pendingSelectSessionIdRef.current;
    if (pendingSelectSessionId !== null) {
      if (pendingSelectSessionId !== currentSessionId) {
        return;
      }

      pendingSelectSessionIdRef.current = null;
    }

    if (!currentSessionId) {
      return;
    }

    if (pendingCloseSessionIdRef.current === currentSessionId) {
      return;
    }

    // 会话被外部删除（会话列表删除、批量删除）后标签页已同步关闭，
    // 但路由可能还停留在该会话上——这一轮不要把它重建回来，
    // 等路由真正切走后由下面的 effect 放行。
    if (closedSessionTabIds.includes(currentSessionId)) {
      return;
    }

    const session = sessions.find((s) => s.id === currentSessionId);
    const title = session?.title?.trim() || `会话 ${currentSessionId.slice(0, 8)}`;

    const existingTab = tabs.find(
      (tab) => tab.type === 'session' && tab.sessionId === currentSessionId,
    );
    if (existingTab) {
      // 更新已存在 tab 的标题
      if (existingTab.title !== title) {
        updateTabTitle(existingTab.id, title);
      }
      if (existingTab.id !== activeTabId) {
        selectTab(existingTab.id);
      }
      return;
    }
    // 创建新 tab
    addSessionTab(currentSessionId, title);
  }, [
    activeTabId,
    addSessionTab,
    closedSessionTabIds,
    currentSessionId,
    selectTab,
    sessions,
    tabs,
    updateTabTitle,
  ]);

  /**
   * 标签标题跟随会话数据实时对齐（**不只当前会话**）。
   *
   * 上面那个路由同步 effect 只处理「路由正落在这个会话上」的那一个标签：用户
   * 发完首条消息就切走时，标题还是网关生成之前的占位名（`会话 1a2b3c4d`），
   * 而且再也不会更新 —— 会话标题由网关异步生成，只有重新点回这个标签才会
   * 被写一次。会话列表重命名、别的端改名同理。
   *
   * 这里在每次会话列表变化时把全部标签对齐一次；store 内部逐项比较，没有
   * 实际变化时不产生新的 tabs 数组，因此 15s 兜底刷新不会引起重渲染。
   */
  useEffect(() => {
    const titles = new Map<string, string>();
    for (const session of sessions) {
      const title = session.title?.trim();
      if (title) {
        titles.set(session.id, title);
      }
    }
    if (titles.size === 0) {
      return;
    }
    syncSessionTabTitles(titles);
  }, [sessions, syncSessionTabTitles]);

  // 路由已离开被外部关闭的会话后放行，避免标记长期压制同名会话的标签重建。
  useEffect(() => {
    if (closedSessionTabIds.length === 0) {
      return;
    }

    if (currentSessionId !== null && closedSessionTabIds.includes(currentSessionId)) {
      return;
    }

    clearClosedSessionTabIds();
  }, [clearClosedSessionTabIds, closedSessionTabIds, currentSessionId]);

  // 标签被移除（关闭/删除）后收起悬浮的右键菜单，避免菜单指向不存在的标签。
  useEffect(() => {
    if (tabMenu === null) {
      return;
    }

    if (!tabs.some((tab) => tab.id === tabMenu.tabId)) {
      setTabMenu(null);
    }
  }, [tabMenu, tabs]);

  // 标签切换/关闭后的统一路由落点：会话标签跳到对应会话，草稿标签回新建页，
  // 没有可用标签时回首页。
  const navigateToTab = useCallback(
    (tab: SessionTab | null) => {
      if (tab?.type === 'session' && tab.sessionId) {
        void navigate(`/chat/${tab.sessionId}`);
        return;
      }

      if (tab?.type === 'draft') {
        void navigate('/chat');
        return;
      }

      navigateToHome();
      void navigate('/chat');
    },
    [navigate, navigateToHome],
  );

  const handleClickTab = useCallback(
    (tabId: string) => {
      const tab = selectTab(tabId);
      if (!tab) {
        return;
      }

      pendingSelectSessionIdRef.current =
        tab.type === 'session' && tab.sessionId ? tab.sessionId : null;
      navigateToTab(tab);
    },
    [navigateToTab, selectTab],
  );

  const handleCloseTab = useCallback(
    (tabId: string) => {
      // 从 store 读当前标签，而不是让 `tabs` 进依赖：任意标签变动都会重造这个
      // 回调，`TitlebarTab` 的 memo 随之全量失效（等于白做）。
      const closingTab = useUIStateStore.getState().tabs.find((tab) => tab.id === tabId);
      if (closingTab?.type === 'session' && closingTab.sessionId === currentSessionId) {
        pendingCloseSessionIdRef.current = closingTab.sessionId;
      }

      navigateToTab(closeTab(tabId));
    },
    [closeTab, currentSessionId, navigateToTab],
  );

  const handleOpenTabMenu = useCallback((tabId: string, event: ReactMouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    setTabMenu({ tabId, x: event.clientX, y: event.clientY });
  }, []);

  const handleCloseOtherTabs = useCallback(
    (tabId: string) => {
      const keptTab = tabs.find((tab) => tab.id === tabId) ?? null;
      if (!keptTab) {
        return;
      }

      const closingTabIds = tabs.filter((tab) => tab.id !== tabId).map((tab) => tab.id);
      if (closingTabIds.length > 0) {
        closeTabs(closingTabIds);
      }
      selectTab(tabId);
      navigateToTab(keptTab);
    },
    [closeTabs, navigateToTab, selectTab, tabs],
  );

  const handleCloseAllTabs = useCallback(() => {
    const closingTabIds = tabs.map((tab) => tab.id);
    navigateToTab(closingTabIds.length > 0 ? closeTabs(closingTabIds) : null);
  }, [closeTabs, navigateToTab, tabs]);

  const handleCopySessionId = useCallback((sessionIdToCopy: string) => {
    void copyTextToClipboard(sessionIdToCopy)
      .then(() => toast('已复制会话 ID', 'success'))
      .catch(() => toast('复制会话 ID 失败', 'error'));
  }, []);

  const handleDeleteSessionFromTab = useCallback(
    (sessionIdToDelete: string) => {
      void quickDeleteSession(sessionIdToDelete);
    },
    [quickDeleteSession],
  );

  const handleNewTab = useCallback(() => {
    // 统一走 newSession：工作区按「点击来源」解析（当前会话 → 全局选中值），
    // 并复用唯一草稿标签，避免 Ctrl+T 产生绑定到陈旧工作区的会话。
    void newSession();
  }, [newSession]);

  useTitlebarKeyboardShortcuts({
    activeTabId,
    tabs,
    onClickTab: handleClickTab,
    onCloseTab: handleCloseTab,
    onNewTab: handleNewTab,
  });

  // 拖拽开始时需要「当前视觉顺序」，但它随 tabs 每次变动重建；放进 ref 后
  // `handleDragStart` 的引用保持稳定，不会把整排标签的重渲全部拖下水。
  // 拖拽是事件回调，总发生在 effect 之后，ref 一定已是最新一帧的值。
  //
  // 这里刻意用**未过滤**的 `orderedTabs`：`applyTabOrder` 要求 id 数量等于 store 里的
  // 标签总数（含幽灵标签），否则会直接拒绝，导致「切到手动排序但顺序没固化」。
  const orderedTabIdsRef = useRef<readonly string[]>([]);
  useEffect(() => {
    orderedTabIdsRef.current = orderedTabs.map((entry) => entry.tab.id);
  }, [orderedTabs]);

  const handleDragStart = useCallback(
    (index: number) => {
      // 自动排序下拖拽 = 用户要接管顺序。先把「当前视觉顺序」固化进 tabs 数组，
      // 再切回手动模式：否则 reorderTabs 的下标仍指向数组里的旧位置，拖一下会跳两格。
      if (titlebarTabSortMode !== 'manual') {
        applyTabOrder(orderedTabIdsRef.current);
        setTitlebarTabSortMode('manual');
        toast('已切换为手动排序', 'success');
      }
      setDragFromIndex(index);
    },
    [applyTabOrder, setTitlebarTabSortMode, titlebarTabSortMode],
  );

  const handleDragOver = useCallback(
    (index: number) => {
      if (dragFromIndex === null || dragFromIndex === index) {
        return;
      }
      reorderTabs(dragFromIndex, index);
      setDragFromIndex(index);
    },
    [dragFromIndex, reorderTabs],
  );

  const handleDrop = useCallback(() => {
    setDragFromIndex(null);
  }, []);

  const handleGoHome = useCallback(() => {
    navigateToHome();
    void navigate('/chat');
  }, [navigate, navigateToHome]);

  const handleWindowAction = useCallback((action: TitlebarWindowAction) => {
    if (!isMacDesktopTauri()) {
      return;
    }

    // import() 只能在模块级：见 utils/lazy/lazy-assets.ts。
    void loadTauriWindowOnce()
      .then(async ({ getCurrentWindow }) => {
        const currentWindow = getCurrentWindow();

        switch (action) {
          case 'close':
            await currentWindow.close();
            break;
          case 'minimize':
            await currentWindow.minimize();
            break;
          case 'toggleMaximize':
            await currentWindow.toggleMaximize();
            break;
        }
      })
      .catch(() => undefined);
  }, []);

  const isHomeActive = !currentSessionId && location.pathname.startsWith('/chat');
  const teamTitlebarStacked = isTeamRoute && stackedTeamTitlebar;
  const showTrafficLights = isMacDesktopTauri();
  const className = teamTitlebarStacked
    ? 'titlebar-tab-strip titlebar-tab-strip--stacked'
    : 'titlebar-tab-strip';
  const leadingControls = (
    <div className="titlebar-tab-strip__leading-controls">
      {showTrafficLights ? (
        <div className="titlebar-tab-strip__traffic-lights" aria-label="窗口控制">
          <button
            type="button"
            title="关闭窗口"
            aria-label="关闭窗口"
            className="titlebar-tab-strip__traffic-light"
            data-tone="close"
            onClick={() => handleWindowAction('close')}
          />
          <button
            type="button"
            title="最小化窗口"
            aria-label="最小化窗口"
            className="titlebar-tab-strip__traffic-light"
            data-tone="minimize"
            onClick={() => handleWindowAction('minimize')}
          />
          <button
            type="button"
            title="切换窗口最大化"
            aria-label="切换窗口最大化"
            className="titlebar-tab-strip__traffic-light"
            data-tone="maximize"
            onClick={() => handleWindowAction('toggleMaximize')}
          />
        </div>
      ) : null}
      <div className="titlebar-tab-strip__home-slot">
        <TitlebarHomeButton active={isHomeActive} onClick={handleGoHome} />
      </div>
      {compactSidebarEntry ? (
        <button
          type="button"
          className="titlebar-tab-strip__sidebar-button"
          aria-label={leftSidebarOpen ? '收起会话侧栏' : '展开会话侧栏'}
          aria-pressed={leftSidebarOpen}
          title={leftSidebarOpen ? '收起会话侧栏' : '展开会话侧栏'}
          onClick={toggleLeftSidebar}
        >
          <svg
            aria-hidden="true"
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M4 6h16" />
            <path d="M4 12h16" />
            <path d="M4 18h16" />
          </svg>
        </button>
      ) : null}
      {projectDisplayName ? (
        <span
          className="titlebar-tab-strip__project-name"
          title={selectedWorkspacePath ?? undefined}
        >
          {projectDisplayName}
        </span>
      ) : null}
    </div>
  );
  const layoutControls = (
    <div className="titlebar-tab-strip__global-actions">
      <TitlebarToolsMenu theme={theme} onToggleTheme={onToggleTheme} />
    </div>
  );

  return (
    <div
      role="group"
      aria-label="工作台顶部栏"
      className={className}
      // 大屏（≥1180）用 inline：色点 + 短名后缀；小屏（≤1179）用 stacked：双行副行。
      // 顶栏高度与标签布局由样式表按该属性切换。
      data-workspace-layout={isNarrowViewport ? 'stacked' : 'inline'}
    >
      {teamTitlebarStacked ? (
        <>
          <div aria-label="全局工作台控制" className="titlebar-tab-strip__global-row">
            {leadingControls}
            {layoutControls}
          </div>
          <div aria-label="Team 工作台上下文" className="titlebar-tab-strip__team-row">
            <TeamTitlebarSummary pathname={location.pathname} fill={false} />
            <TeamTitlebarTabs workspaceLayout={isNarrowViewport ? 'stacked' : 'inline'} />
          </div>
        </>
      ) : (
        <>
          {leadingControls}

          {(!isTeamRoute && tabs.length > 0) || isTeamRoute ? (
            <div aria-hidden="true" className="titlebar-tab-strip__divider" />
          ) : null}

          {!isTeamRoute ? (
            <div
              ref={attachTabListRef}
              role="tablist"
              aria-label="Chat 会话标签"
              className="titlebar-tab-strip__tab-list"
            >
              {visibleOrderedTabs.map(({ tab, originalIndex }) => {
                const visual = tabVisuals.get(tab.id);

                return (
                  <TitlebarTab
                    key={tab.id}
                    tab={tab}
                    active={tab.id === activeTabId}
                    // 拖拽下标必须用 store 数组里的原始位置：渲染顺序可能已被
                    // 置顶分区 / 活跃排序打乱，用视觉下标会把标签搬到错误的位置。
                    index={originalIndex}
                    sessionIcon={visual?.sessionIcon}
                    sessionDialogueMode={visual?.sessionDialogueMode}
                    sessionStateStatus={visual?.sessionStateStatus}
                    lastTurnStatus={visual?.lastTurnStatus}
                    isPinned={visual?.pinned ?? false}
                    workspaceLabel={visual?.workspace?.label}
                    workspaceTone={visual?.workspace?.tone ?? null}
                    workspaceIsSsh={visual?.workspace?.isSsh ?? false}
                    workspaceLayout={isNarrowViewport ? 'stacked' : 'inline'}
                    menuOpen={tabMenu?.tabId === tab.id}
                    onSelect={handleClickTab}
                    onCloseTab={handleCloseTab}
                    onContextMenu={handleOpenTabMenu}
                    onDragStart={handleDragStart}
                    onDragOver={handleDragOver}
                    onDrop={handleDrop}
                  />
                );
              })}
            </div>
          ) : (
            <>
              <TeamTitlebarSummary pathname={location.pathname} fill={false} />
              <TeamTitlebarTabs workspaceLayout={isNarrowViewport ? 'stacked' : 'inline'} />
            </>
          )}
          {!isTeamRoute && tabListOverflowing ? (
            <TitlebarTabOverflowMenu
              tabs={orderedTabList}
              activeTabId={activeTabId}
              pinnedSessionIds={pinnedSessionSet}
              onSelectTab={handleClickTab}
              onCloseTab={handleCloseTab}
            />
          ) : null}
          {/* 标签区与右侧工具簇（••• / 齿轮）之间的分组线。
              标签列表是横向滚动的裁剪容器：宽度不够时最后一个标签会被硬切在容器
              边缘，与齿轮之间只隔一个 flex gap（8px），读起来就像「齿轮压住了标签」。
              这条竖线给出明确边界（与左侧「首页 | 标签」的分隔线同一套语言），
              窄屏（520px 档）由样式表里的媒体查询统一隐藏。 */}
          {tabs.length > 0 || isTeamRoute ? (
            <div aria-hidden="true" className="titlebar-tab-strip__divider" />
          ) : null}
          {layoutControls}
        </>
      )}
      <TitlebarTabMenuLayer
        tabMenu={tabMenu}
        tabs={tabs}
        tabWorkspaces={tabWorkspaces}
        pinnedWorkspaceSet={pinnedWorkspaceSet}
        onToggleWorkspacePin={togglePinnedWorkspace}
        isPinned={isPinned}
        isDeletingSession={isDeletingSession}
        onClose={() => setTabMenu(null)}
        onCloseTab={handleCloseTab}
        onCloseOtherTabs={handleCloseOtherTabs}
        onCloseAllTabs={handleCloseAllTabs}
        onTogglePin={togglePinSession}
        onCopySessionId={handleCopySessionId}
        onDeleteSession={handleDeleteSessionFromTab}
      />
    </div>
  );
}

interface TitlebarTabMenuLayerProps {
  readonly tabMenu: { tabId: string; x: number; y: number } | null;
  readonly tabs: readonly SessionTab[];
  /** 每个标签解析出的工作区键与展示名（无工作区的标签不在表里）。 */
  readonly tabWorkspaces: ReadonlyMap<string, { key: string; label: string }>;
  readonly pinnedWorkspaceSet: ReadonlySet<string>;
  readonly onToggleWorkspacePin: (workspaceKey: string) => void;
  readonly isPinned: (sessionId: string) => boolean;
  readonly isDeletingSession: (sessionId: string) => boolean;
  readonly onClose: () => void;
  readonly onCloseTab: (tabId: string) => void;
  readonly onCloseOtherTabs: (tabId: string) => void;
  readonly onCloseAllTabs: () => void;
  readonly onTogglePin: (sessionId: string) => void;
  readonly onCopySessionId: (sessionId: string) => void;
  readonly onDeleteSession: (sessionId: string) => void;
}

/**
 * 顶部标签右键菜单的挂载层：只负责把菜单项与会话/草稿标签的差异收敛在一处，
 * 菜单本体由 `TitlebarTabContextMenu` 通过 portal 渲染到 body。
 */
function TitlebarTabMenuLayer({
  tabMenu,
  tabs,
  tabWorkspaces,
  pinnedWorkspaceSet,
  onToggleWorkspacePin,
  isPinned,
  isDeletingSession,
  onClose,
  onCloseTab,
  onCloseOtherTabs,
  onCloseAllTabs,
  onTogglePin,
  onCopySessionId,
  onDeleteSession,
}: TitlebarTabMenuLayerProps) {
  const menuTab = tabMenu ? (tabs.find((tab) => tab.id === tabMenu.tabId) ?? null) : null;
  if (!tabMenu || !menuTab) {
    return null;
  }

  const menuSessionId = menuTab.type === 'session' ? menuTab.sessionId : undefined;
  const menuWorkspace = tabWorkspaces.get(menuTab.id);

  return (
    <TitlebarTabContextMenu
      key={menuTab.id}
      x={tabMenu.x}
      y={tabMenu.y}
      tabTitle={menuTab.title}
      tabCount={tabs.length}
      isSessionTab={menuSessionId !== undefined}
      isPinned={menuSessionId !== undefined && isPinned(menuSessionId)}
      workspaceLabel={menuWorkspace?.label}
      isWorkspacePinned={menuWorkspace ? pinnedWorkspaceSet.has(menuWorkspace.key) : false}
      onToggleWorkspacePin={() => {
        if (menuWorkspace) {
          onToggleWorkspacePin(menuWorkspace.key);
        }
      }}
      deleting={menuSessionId !== undefined && isDeletingSession(menuSessionId)}
      onClose={onClose}
      onCloseTab={() => onCloseTab(menuTab.id)}
      onCloseOtherTabs={() => onCloseOtherTabs(menuTab.id)}
      onCloseAllTabs={onCloseAllTabs}
      onTogglePin={() => {
        if (menuSessionId !== undefined) {
          onTogglePin(menuSessionId);
        }
      }}
      onCopySessionId={() => {
        if (menuSessionId !== undefined) {
          onCopySessionId(menuSessionId);
        }
      }}
      onDeleteSession={() => {
        if (menuSessionId !== undefined) {
          onDeleteSession(menuSessionId);
        }
      }}
    />
  );
}
