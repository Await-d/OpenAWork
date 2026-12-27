/**
 * TeamTitlebarTabs — Team 路由顶部会话标签栏。
 *
 * 与 Chat 顶部标签栏（`TitlebarTabStrip`）同一套交互：打开 / 切换 / 关闭、右键菜单、
 * 拖拽排序、溢出收纳、激活标签自动入视。状态落在 `uiState` 的 `teamTabs` /
 * `activeTeamTabId`（与 chat 的 `tabs` 隔离），因此会随 `/settings/workspace-state`
 * 的工作台现场快照同步到后台，刷新 / 换端后可恢复打开的团队会话。
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { useLocation, useNavigate } from 'react-router';
import { createTeamClient } from '@openAwork/web-client';
import { useTeamSidebarSessions } from '../../../hooks/workspace/useTeamSidebarSessions.js';
import { useHorizontalOverflow } from '../../../hooks/use-horizontal-overflow.js';
import { useHorizontalWheelScroll } from '../../../hooks/use-horizontal-wheel-scroll.js';
import { useAuthStore } from '../../../stores/auth/auth.js';
import { useUIStateStore } from '../../../stores/ui/uiState.js';
import type { SessionTab } from '../../../stores/ui/uiState.js';
import { requestSessionListRefresh } from '../../../utils/session/session-list-events.js';
import { getWorkspaceGroupKey } from '../../../utils/session/session-grouping.js';
import { buildTeamSessionRoute } from '../../../utils/session/team-session-route.js';
import {
  resolveWorkspaceDisplayName,
  subscribeWorkspaceAlias,
} from '../../../utils/workspace-alias.js';
import { resolveWorkspaceTone } from '../../../utils/workspace-tone.js';
import { toast } from '../../common/feedback/ToastNotification.js';
import { copyTextToClipboard } from '../file-tree/file-tree-actions.js';
import { TitlebarTab } from './TitlebarTab.js';
import { TitlebarTabContextMenu } from './TitlebarTabContextMenu.js';
import { TitlebarTabOverflowMenu } from './TitlebarTabOverflowMenu.js';
import { orderTitlebarTabs } from './titlebar-tab-order.js';
import { useScrollActiveTitlebarTab } from './use-scroll-active-titlebar-tab.js';

function resolveTeamRouteSessionId(search: string): string | null {
  const sessionId = new URLSearchParams(search).get('sessionId')?.trim();
  return sessionId && sessionId.length > 0 ? sessionId : null;
}

function resolveTeamRouteWorkspaceId(pathname: string): string | null {
  const match = /^\/team\/([^/?#]+)/.exec(pathname);
  if (!match?.[1]) {
    return null;
  }
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

function buildTeamTabRoute(tab: Pick<SessionTab, 'sessionId' | 'teamWorkspaceId'>): string | null {
  const sessionId = tab.sessionId?.trim();
  if (!sessionId) {
    return null;
  }
  const workspaceId = tab.teamWorkspaceId?.trim();
  if (workspaceId && workspaceId !== '__unbound__') {
    return buildTeamSessionRoute(workspaceId, sessionId);
  }
  return `/team?sessionId=${encodeURIComponent(sessionId)}`;
}

function normalizeTeamStateStatus(status: string | undefined): 'idle' | 'running' | 'paused' {
  if (status === 'running' || status === 'paused') {
    return status;
  }
  return 'idle';
}

export interface TeamTitlebarTabsProps {
  /**
   * 工作区标识布局档位，与 Chat 标签栏同一套规则：
   * - `inline`（大屏 ≥1180）：标题后追加「色点 + 工作区短名」
   * - `stacked`（小屏 ≤1179）：标题下方第二行展示工作区名
   */
  readonly workspaceLayout?: 'inline' | 'stacked';
}

export function TeamTitlebarTabs({ workspaceLayout = 'inline' }: TeamTitlebarTabsProps = {}) {
  const navigate = useNavigate();
  const location = useLocation();
  const accessToken = useAuthStore((state) => state.accessToken);
  const gatewayUrl = useAuthStore((state) => state.gatewayUrl);

  const teamTabs = useUIStateStore((s) => s.teamTabs);
  const activeTeamTabId = useUIStateStore((s) => s.activeTeamTabId);
  const selectTeamTab = useUIStateStore((s) => s.selectTeamTab);
  const closeTeamTab = useUIStateStore((s) => s.closeTeamTab);
  const closeTeamTabs = useUIStateStore((s) => s.closeTeamTabs);
  const closeTeamSessionTabs = useUIStateStore((s) => s.closeTeamSessionTabs);
  const reorderTeamTabs = useUIStateStore((s) => s.reorderTeamTabs);
  const addTeamSessionTab = useUIStateStore((s) => s.addTeamSessionTab);
  const updateTeamTabTitle = useUIStateStore((s) => s.updateTeamTabTitle);
  const updateTeamTabWorkspace = useUIStateStore((s) => s.updateTeamTabWorkspace);
  const syncTeamTabTitles = useUIStateStore((s) => s.syncTeamTabTitles);
  const closedTeamSessionTabIds = useUIStateStore((s) => s.closedTeamSessionTabIds);
  const clearClosedTeamSessionTabIds = useUIStateStore((s) => s.clearClosedTeamSessionTabIds);
  const pinnedSessions = useUIStateStore((s) => s.pinnedSessions);
  const togglePinSession = useUIStateStore((s) => s.togglePinSession);
  const titlebarTabSortMode = useUIStateStore((s) => s.titlebarTabSortMode);
  const applyTeamTabOrder = useUIStateStore((s) => s.applyTeamTabOrder);
  const lastEvictedTab = useUIStateStore((s) => s.lastEvictedTab);
  const clearLastEvictedTab = useUIStateStore((s) => s.clearLastEvictedTab);
  const triggerTeamSelectSession = useUIStateStore((s) => s.triggerTeamSelectSession);
  const triggerResetToWelcome = useUIStateStore((s) => s.triggerResetToWelcome);

  const { sessions, runtime } = useTeamSidebarSessions();

  // 工作区别名变更时重算标签上的工作区展示名（与 Chat 标签栏同一套别名解析）。
  const [workspaceAliasRevision, setWorkspaceAliasRevision] = useState(0);
  useEffect(
    () => subscribeWorkspaceAlias(() => setWorkspaceAliasRevision((revision) => revision + 1)),
    [],
  );

  const sessionsById = useMemo(
    () => new Map(sessions.map((session) => [session.id, session])),
    [sessions],
  );
  const pinnedSessionSet = useMemo(() => new Set(pinnedSessions), [pinnedSessions]);

  const currentSessionId = resolveTeamRouteSessionId(location.search);
  const routeWorkspaceId = resolveTeamRouteWorkspaceId(location.pathname);

  // 与 chat 标签栏同款夹缝保护：select / close 是同步 store 更新，navigate 走 transition，
  // 中间一帧 location 仍指旧会话，不能让路由同步 effect 把标签抢回去或重建已关闭标签。
  const pendingCloseSessionIdRef = useRef<string | null>(null);
  const pendingSelectSessionIdRef = useRef<string | null>(null);

  useEffect(() => {
    const pendingCloseSessionId = pendingCloseSessionIdRef.current;
    if (pendingCloseSessionId !== null && pendingCloseSessionId !== currentSessionId) {
      pendingCloseSessionIdRef.current = null;
    }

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
    if (closedTeamSessionTabIds.includes(currentSessionId)) {
      return;
    }

    const session = sessionsById.get(currentSessionId);
    const title = session?.title?.trim() || `团队会话 ${currentSessionId.slice(0, 8)}`;
    const teamWorkspaceId = session?.teamWorkspaceId ?? routeWorkspaceId;
    const existingTab = teamTabs.find(
      (tab) => tab.type === 'session' && tab.sessionId === currentSessionId,
    );
    if (existingTab) {
      if (existingTab.title !== title) {
        updateTeamTabTitle(existingTab.id, title);
      }
      const normalizedWorkspaceId = teamWorkspaceId?.trim() || undefined;
      if (normalizedWorkspaceId && existingTab.teamWorkspaceId !== normalizedWorkspaceId) {
        updateTeamTabWorkspace(existingTab.id, normalizedWorkspaceId);
      }
      if (existingTab.id !== activeTeamTabId) {
        selectTeamTab(existingTab.id);
      }
      return;
    }
    addTeamSessionTab(currentSessionId, title, teamWorkspaceId);
  }, [
    activeTeamTabId,
    addTeamSessionTab,
    closedTeamSessionTabIds,
    currentSessionId,
    routeWorkspaceId,
    selectTeamTab,
    sessionsById,
    teamTabs,
    updateTeamTabTitle,
    updateTeamTabWorkspace,
  ]);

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
    syncTeamTabTitles(titles);
  }, [sessions, syncTeamTabTitles]);

  useEffect(() => {
    if (closedTeamSessionTabIds.length === 0) {
      return;
    }
    if (currentSessionId !== null && closedTeamSessionTabIds.includes(currentSessionId)) {
      return;
    }
    clearClosedTeamSessionTabIds();
  }, [clearClosedTeamSessionTabIds, closedTeamSessionTabIds, currentSessionId]);

  useEffect(() => {
    if (!lastEvictedTab) {
      return;
    }
    toast(`已关闭最久未使用的标签「${lastEvictedTab.title}」`, 'info');
    clearLastEvictedTab();
  }, [clearLastEvictedTab, lastEvictedTab]);

  // 渲染顺序：与 chat 标签栏共用 recency 排序偏好（团队标签不参与工作区置顶）。
  const orderedTabs = useMemo(
    () =>
      orderTitlebarTabs({
        tabs: teamTabs,
        sortMode: titlebarTabSortMode,
        pinnedWorkspaces: [],
        resolveWorkspaceKey: () => null,
        resolveSessionUpdatedAt: (sessionId) => sessionsById.get(sessionId)?.updatedAt ?? null,
        resolveSessionRunning: (sessionId) =>
          sessionsById.get(sessionId)?.stateStatus === 'running',
      }),
    [sessionsById, teamTabs, titlebarTabSortMode],
  );

  // runtime 已加载后才过滤「会话已不存在」的幽灵标签；加载前/失败时保守保留。
  const visibleOrderedTabs = useMemo(() => {
    if (runtime === null) {
      return orderedTabs;
    }
    return orderedTabs.filter(
      (entry) =>
        entry.tab.type !== 'session' ||
        entry.tab.sessionId === undefined ||
        sessionsById.has(entry.tab.sessionId),
    );
  }, [orderedTabs, runtime, sessionsById]);

  const orderedTabList = useMemo(
    () => visibleOrderedTabs.map((entry) => entry.tab),
    [visibleOrderedTabs],
  );

  const tabVisuals = useMemo(() => {
    const result = new Map<
      string,
      {
        readonly sessionStateStatus: 'idle' | 'running' | 'paused';
        readonly pinned: boolean;
        /**
         * 标签的工作区标识数据（团队会话的工作目录）：
         * - `undefined`：团队运行时尚未加载完成，先不渲染（避免闪一下「未绑定」）
         * - `{ label: null }`：确认未绑定工作区
         * - `{ label: string }`：工作区展示名（别名优先，回落到目录末段）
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
      const workspacePath = session?.workspacePath?.trim() || null;
      const workspace =
        runtime === null
          ? undefined
          : workspacePath
            ? {
                label: resolveWorkspaceDisplayName(workspacePath, null),
                tone: resolveWorkspaceTone(getWorkspaceGroupKey(workspacePath, null)),
                isSsh: false,
              }
            : { label: null, tone: null, isSsh: false };
      result.set(tab.id, {
        sessionStateStatus: normalizeTeamStateStatus(session?.stateStatus),
        pinned:
          tab.type === 'session' && tab.sessionId ? pinnedSessionSet.has(tab.sessionId) : false,
        workspace,
      });
    }
    return result;
  }, [pinnedSessionSet, runtime, sessionsById, visibleOrderedTabs, workspaceAliasRevision]);

  const [dragFromIndex, setDragFromIndex] = useState<number | null>(null);
  const [tabMenu, setTabMenu] = useState<{ tabId: string; x: number; y: number } | null>(null);
  const [deletingSessionId, setDeletingSessionId] = useState<string | null>(null);
  const { ref: tabListRef, attachRef: attachTabListRef } =
    useHorizontalWheelScroll<HTMLDivElement>();
  useScrollActiveTitlebarTab(tabListRef, activeTeamTabId);
  const tabListOverflowing = useHorizontalOverflow(tabListRef, visibleOrderedTabs.length);

  useEffect(() => {
    if (tabMenu === null) {
      return;
    }
    if (!teamTabs.some((tab) => tab.id === tabMenu.tabId)) {
      setTabMenu(null);
    }
  }, [tabMenu, teamTabs]);

  const orderedTabIdsRef = useRef<readonly string[]>([]);
  useEffect(() => {
    orderedTabIdsRef.current = orderedTabs.map((entry) => entry.tab.id);
  }, [orderedTabs]);

  const navigateToTab = useCallback(
    (tab: SessionTab | null) => {
      if (tab?.type === 'session' && tab.sessionId) {
        const workspaceId = tab.teamWorkspaceId?.trim();
        triggerTeamSelectSession(
          workspaceId && workspaceId !== '__unbound__' ? workspaceId : (routeWorkspaceId ?? ''),
          tab.sessionId,
        );
        const route = buildTeamTabRoute(tab);
        if (route) {
          void navigate(route);
          return;
        }
      }
      // 没有可落脚的标签：回到 Team 欢迎页，并通知页面清掉选中会话
      // （TeamPageV2 在活跃态下不会仅凭 URL 变化反向覆盖本地选中态）。
      triggerResetToWelcome('team');
      void navigate('/team');
    },
    [navigate, routeWorkspaceId, triggerResetToWelcome, triggerTeamSelectSession],
  );

  const handleClickTab = useCallback(
    (tabId: string) => {
      const tab = selectTeamTab(tabId);
      if (!tab) {
        return;
      }
      pendingSelectSessionIdRef.current = tab.sessionId ?? null;
      navigateToTab(tab);
    },
    [navigateToTab, selectTeamTab],
  );

  const handleCloseTab = useCallback(
    (tabId: string) => {
      const closingTab = useUIStateStore.getState().teamTabs.find((tab) => tab.id === tabId);
      if (closingTab?.sessionId && closingTab.sessionId === currentSessionId) {
        pendingCloseSessionIdRef.current = closingTab.sessionId;
      }
      navigateToTab(closeTeamTab(tabId));
    },
    [closeTeamTab, currentSessionId, navigateToTab],
  );

  const handleOpenTabMenu = useCallback((tabId: string, event: ReactMouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    setTabMenu({ tabId, x: event.clientX, y: event.clientY });
  }, []);

  const handleCloseOtherTabs = useCallback(
    (tabId: string) => {
      const keptTab = teamTabs.find((tab) => tab.id === tabId) ?? null;
      if (!keptTab) {
        return;
      }
      const closingTabIds = teamTabs.filter((tab) => tab.id !== tabId).map((tab) => tab.id);
      if (closingTabIds.length > 0) {
        closeTeamTabs(closingTabIds);
      }
      selectTeamTab(tabId);
      navigateToTab(keptTab);
    },
    [closeTeamTabs, navigateToTab, selectTeamTab, teamTabs],
  );

  const handleCloseAllTabs = useCallback(() => {
    const closingTabIds = teamTabs.map((tab) => tab.id);
    navigateToTab(closingTabIds.length > 0 ? closeTeamTabs(closingTabIds) : null);
  }, [closeTeamTabs, navigateToTab, teamTabs]);

  const handleCopySessionId = useCallback((sessionIdToCopy: string) => {
    void copyTextToClipboard(sessionIdToCopy)
      .then(() => toast('已复制会话 ID', 'success'))
      .catch(() => toast('复制会话 ID 失败', 'error'));
  }, []);

  const handleDeleteSessionFromTab = useCallback(
    async (sessionIdToDelete: string) => {
      if (!accessToken || !gatewayUrl || deletingSessionId === sessionIdToDelete) {
        return;
      }
      setDeletingSessionId(sessionIdToDelete);
      try {
        await createTeamClient(gatewayUrl).deleteSession(accessToken, sessionIdToDelete);
        requestSessionListRefresh();
        const nextTab = useUIStateStore.getState().closeTeamSessionTabs([sessionIdToDelete]);
        if (sessionIdToDelete === currentSessionId) {
          navigateToTab(nextTab);
        }
      } catch {
        toast('删除团队会话失败', 'error');
      } finally {
        setDeletingSessionId(null);
      }
    },
    [accessToken, currentSessionId, deletingSessionId, gatewayUrl, navigateToTab],
  );

  const handleDragStart = useCallback(
    (index: number) => {
      if (titlebarTabSortMode !== 'manual') {
        applyTeamTabOrder(orderedTabIdsRef.current);
        useUIStateStore.getState().setTitlebarTabSortMode('manual');
        toast('已切换为手动排序', 'success');
      }
      setDragFromIndex(index);
    },
    [applyTeamTabOrder, titlebarTabSortMode],
  );

  const handleDragOver = useCallback(
    (index: number) => {
      if (dragFromIndex === null || dragFromIndex === index) {
        return;
      }
      reorderTeamTabs(dragFromIndex, index);
      setDragFromIndex(index);
    },
    [dragFromIndex, reorderTeamTabs],
  );

  const handleDrop = useCallback(() => {
    setDragFromIndex(null);
  }, []);

  const menuTab = tabMenu ? (teamTabs.find((tab) => tab.id === tabMenu.tabId) ?? null) : null;
  const menuSessionId = menuTab?.type === 'session' ? menuTab.sessionId : undefined;

  return (
    <>
      <div
        ref={attachTabListRef}
        role="tablist"
        aria-label="Team 会话标签"
        className="titlebar-tab-strip__tab-list"
      >
        {visibleOrderedTabs.map(({ tab, originalIndex }) => {
          const visual = tabVisuals.get(tab.id);
          return (
            <TitlebarTab
              key={tab.id}
              tab={tab}
              active={tab.id === activeTeamTabId}
              index={originalIndex}
              sessionStateStatus={visual?.sessionStateStatus}
              isPinned={visual?.pinned ?? false}
              workspaceLabel={visual?.workspace?.label}
              workspaceTone={visual?.workspace?.tone ?? null}
              workspaceIsSsh={false}
              workspaceLayout={workspaceLayout}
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
      {tabListOverflowing ? (
        <TitlebarTabOverflowMenu
          tabs={orderedTabList}
          activeTabId={activeTeamTabId}
          pinnedSessionIds={pinnedSessionSet}
          onSelectTab={handleClickTab}
          onCloseTab={handleCloseTab}
        />
      ) : null}
      {tabMenu && menuTab ? (
        <TitlebarTabContextMenu
          key={menuTab.id}
          x={tabMenu.x}
          y={tabMenu.y}
          tabTitle={menuTab.title}
          tabCount={teamTabs.length}
          isSessionTab={menuSessionId !== undefined}
          isPinned={menuSessionId !== undefined && pinnedSessionSet.has(menuSessionId)}
          deleting={menuSessionId !== undefined && deletingSessionId === menuSessionId}
          onClose={() => setTabMenu(null)}
          onCloseTab={() => handleCloseTab(menuTab.id)}
          onCloseOtherTabs={() => handleCloseOtherTabs(menuTab.id)}
          onCloseAllTabs={handleCloseAllTabs}
          onTogglePin={() => {
            if (menuSessionId !== undefined) {
              togglePinSession(menuSessionId);
            }
          }}
          onCopySessionId={() => {
            if (menuSessionId !== undefined) {
              handleCopySessionId(menuSessionId);
            }
          }}
          onDeleteSession={() => {
            if (menuSessionId !== undefined) {
              void handleDeleteSessionFromTab(menuSessionId);
            }
          }}
        />
      ) : null}
    </>
  );
}
