import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { NavLink, useLocation } from 'react-router';
import { createWorkspaceClient } from '@openAwork/web-client';
import {
  navItemStyle,
  useAppSidebarNavigation,
  useGatewayStatus,
  useWideViewport,
} from './app-sidebar/app-sidebar-hooks.js';
import type { GatewayStatus } from './app-sidebar/app-sidebar-hooks.js';
import { AppSidebarTeamMenus } from './app-sidebar/AppSidebarTeamMenus.js';
import { useChatWorkspaceActions } from './app-sidebar/use-chat-workspace-actions.js';
import { BrandLogo } from '@openAwork/shared-ui';
import { toast } from '../common/feedback/ToastNotification.js';
import { TOP_NAV_ITEMS, BOTTOM_NAV_ITEMS, railIcon } from './nav/RailIcon.js';
import type { NavItem } from './nav/RailIcon.js';
import { useUIStateStore } from '../../stores/ui/uiState.js';
import { useDisplayPreferencesStore } from '../../stores/settings/display-preferences.js';
import { useSessions } from '../../hooks/workspace/useSessions.js';
import { useTeamSidebarSessions } from '../../hooks/workspace/useTeamSidebarSessions.js';
import NotificationCenter from './notification/NotificationCenter.js';
import { SessionSidebarSessionRow } from './sidebar/SessionSidebarSessionRow.js';
import { SessionOlderToggle } from './sidebar/SessionOlderToggle.js';
import { SessionLoadMoreToggle } from './sidebar/SessionLoadMoreToggle.js';
import { useSessionRecencyTrim } from './sidebar/use-session-recency-trim.js';
import { useSidebarTeamActions } from './sidebar/use-sidebar-team-actions.js';
import { AppSidebarTeamGroupSection } from './app-sidebar/AppSidebarTeamGroupSection.js';
import { AppSidebarBottomCluster } from './app-sidebar/AppSidebarBottomCluster.js';
import { WorkspaceGitBadge } from './sidebar/SidebarHelpers.js';
import SessionContextMenu from './sidebar/SessionContextMenu.js';
import TeamSessionContextMenu from './sidebar/TeamSessionContextMenu.js';
import TeamWorkspaceContextMenu from './sidebar/TeamWorkspaceContextMenu.js';
import ChatWorkspaceContextMenu from './sidebar/ChatWorkspaceContextMenu.js';
import { WorkspaceDeleteConfirmDialog } from './workspace/WorkspaceDeleteConfirmDialog.js';
import { useWorkspaceGroupDeletion } from './workspace/use-workspace-group-deletion.js';
import { WorkspacePathEditDialog } from './workspace/WorkspacePathEditDialog.js';
import { useAppSidebarWorkspacePicker } from './app-sidebar/use-app-sidebar-workspace-picker.js';
import { isWorkspaceGroupCollapsed } from '../../utils/session/session-grouping.js';
import WorkspacePickerModal from '../common/modal/WorkspacePickerModal.js';
import { buildWorkspacePickerDataSource } from '../common/modal/workspace-picker-data-source.js';
import { buildTeamSessionRoute } from '../../utils/session/team-session-route.js';
import type { ClassicSidebarPresentation } from './app-sidebar/use-classic-sidebar-presentation.js';
import { resolveSidebarMenuPosition } from './app-sidebar/app-sidebar-menu-metrics.js';
import { resolveRailTogglePlan } from './app-sidebar/app-sidebar-rail-toggle.js';
import { WorkbenchModeSwitch } from './shared/WorkbenchModeSwitch.js';
import './app-sidebar/classic-sidebar.css';

const SIDEBAR_WIDTH = 260;
const COLLAPSED_WIDTH = 56;

/**
 * 浮层抽屉的宽度上限。
 *
 * 用视口比例而不是固定 260：375px 屏幕上 260px 占 69%，即使浮层不挤压内容，
 * 遮罩只剩 115px 也点不到（关不掉）。`min()` 保证窄屏按比例收窄、宽屏不超过 300。
 */
const OVERLAY_SIDEBAR_WIDTH = 'min(84vw, 300px)';

export interface AppSidebarProps {
  accessToken: string | null;
  gatewayUrl: string;
  theme?: 'dark' | 'light';
  onToggleTheme?: () => void;
  onLogout?: () => void;
  pendingPermissionIndicator?: boolean;
  /**
   * 呈现模式。缺省 `'inline'`——单独渲染本组件时行为与引入该 prop 之前逐字一致。
   *
   * `'overlay'` 下侧栏脱离文档流（`position: fixed`）并带遮罩，`expanded`
   * 只由 `leftSidebarOpen` 决定，不再受持久化的 `navRailExpanded` 影响。
   */
  presentation?: ClassicSidebarPresentation;
  /** 请求关闭（Esc / 遮罩点击）。仅 `overlay` 模式会被调用。 */
  onRequestClose?: () => void;
}

export default function AppSidebar({
  accessToken,
  gatewayUrl,
  theme = 'dark',
  onToggleTheme,
  onLogout,
  pendingPermissionIndicator = false,
  presentation = 'inline',
  onRequestClose,
}: AppSidebarProps) {
  const { navigate, preloadRoute, preloadChatRoute, openChatSession, handleNewTeamWorkspace } =
    useAppSidebarNavigation();
  const location = useLocation();
  const wideViewport = useWideViewport();
  const gatewayStatus = useGatewayStatus(gatewayUrl);
  const showGatewayStatusIndicator = useDisplayPreferencesStore(
    (s) => s.showGatewayStatusIndicator,
  );

  const navRailExpandedPref = useUIStateStore((state) => state.navRailExpanded);
  const setNavRailExpanded = useUIStateStore((state) => state.setNavRailExpanded);
  const leftSidebarOpen = useUIStateStore((state) => state.leftSidebarOpen);
  const setLeftSidebarOpen = useUIStateStore((state) => state.setLeftSidebarOpen);
  const togglePinSession = useUIStateStore((state) => state.togglePinSession);
  // 订阅数组而不是 store 上的 `isPinned`：后者是固定引用的闭包，selector 结果
  // 永远不变（Zustand 按 Object.is 比较），置顶后不会重渲染——行上的图标要刷新
  // 页面才出现。重建闭包并让引用随数组变化，memo 的行组件才会更新。
  const pinnedSessions = useUIStateStore((state) => state.pinnedSessions);
  const isPinned = useMemo(() => {
    const pinned = new Set(pinnedSessions);
    return (sessionId: string) => pinned.has(sessionId);
  }, [pinnedSessions]);
  const collapsedSessionGroups = useUIStateStore((s) => s.collapsedSessionGroups);
  const toggleSessionGroupCollapsed = useUIStateStore((s) => s.toggleSessionGroupCollapsed);
  const chatSectionCollapsed = collapsedSessionGroups.includes('section:chat');
  const teamSectionCollapsed = collapsedSessionGroups.includes('section:team');

  const isOverlayPresentation = presentation === 'overlay';
  /**
   * 浮层模式下 `expanded` 只由 `leftSidebarOpen` 决定。
   *
   * `navRailExpanded` 是**持久化偏好**，语义是「宽屏下侧栏要不要常驻展开」。
   * 混进来会让桌面端的展开态污染窄视口：在 1280px 展开过一次之后，同一浏览器
   * 窗口缩到 375px 仍是 `true`，侧栏直接吃掉 69% 视口且没有横向滚动条可退。
   */
  const expanded = isOverlayPresentation
    ? leftSidebarOpen
    : (navRailExpandedPref ?? wideViewport) && leftSidebarOpen;
  /** 浮层抽屉此刻是否真的盖在内容上（决定遮罩、dialog 语义与 Esc 监听）。 */
  const isDrawerOpen = isOverlayPresentation && expanded;
  const sidebarWidth = expanded ? SIDEBAR_WIDTH : COLLAPSED_WIDTH;

  // 对话工作区选择器的数据源（只服务渲染，不参与会话归属决策）。
  const removeSavedWorkspace = useUIStateStore((s) => s.removeSavedWorkspace);
  const selectedWorkspacePath = useUIStateStore((s) => s.selectedWorkspacePath);
  const fileTreeRootPath = useUIStateStore((s) => s.fileTreeRootPath);
  const workspacePickerDataSource = useMemo(
    () =>
      buildWorkspacePickerDataSource({
        client: createWorkspaceClient(gatewayUrl),
        token: accessToken,
      }),
    [accessToken, gatewayUrl],
  );

  /**
   * 折叠 / 展开侧栏。
   *
   * **必须按 `expanded`（最终状态）判断，不能按 `leftSidebarOpen`**。
   * `expanded` 是「`navRailExpanded ?? wideViewport` **且** `leftSidebarOpen`」的
   * 组合结果，而旧实现只翻转后者：一旦 `navRailExpanded` 被写成 `false`
   * （用户折叠过一次就会落盘），`expanded` 恒为 false，于是按钮在
   * 「收起 → 收起」之间空转，侧栏**再也打不开**——现场就是「看不见会话列表，
   * 只能靠顶部标签滚动切会话」。
   *
   * 展开时只清掉残留的 `false`，不主动写 `true`：`null` 要继续跟随视口默认值
   * （`?? wideViewport`），无谓落盘会改变桌面端「跟随视口」的语义。
   */
  const handleToggleRail = () => {
    const plan = resolveRailTogglePlan({ expanded, isOverlayPresentation });
    setLeftSidebarOpen(plan.nextLeftSidebarOpen);
    if (plan.nextNavRailExpanded !== null) {
      setNavRailExpanded(plan.nextNavRailExpanded);
    }
  };

  /**
   * 浮层抽屉的 Esc 关闭。
   *
   * 监听必须挂 `window`，不能挂 `role="dialog"` 的 `<nav>` —— 该元素没有
   * `tabIndex`，焦点不在内部按钮时按键根本传不进来（同类缺陷已在
   * `PermissionConfirmDialog` / `WorkspaceDeleteConfirmDialog` 上出现过）。
   */
  useEffect(() => {
    if (!isDrawerOpen || !onRequestClose) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onRequestClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isDrawerOpen, onRequestClose]);

  const gatewayStatusLabel: Record<GatewayStatus, string> = {
    online: '已连接',
    offline: '未连接',
    warning: '连接异常',
  };

  // ─── 会话列表数据 ───
  const {
    sessions,
    groupedSessions,
    groupedSessionTrees,
    sessionCountByWorkspace,
    workspaceSessionIdsByGroupKey,
    renamingSessionId,
    renameValue,
    setRenameValue,
    hoveredSessionId,
    setHoveredSessionId,
    isDeletingSession,
    collapsedGroups,
    toggleGroupCollapsed,
    sessionSearch,
    setSessionSearch,
    newSession,
    startRename,
    commitRename,
    quickDeleteSession,
    quickExportSession,
    exportSessionAsMarkdown,
    exportSessionAsJson,
    hasMoreSessionsFor,
    isLoadingMoreSessionsFor,
    isLoadingMoreSessions,
    loadMoreSessions,
  } = useSessions();

  /**
   * 每个工作区默认只渲染「昨天到今天」活跃过的会话，更早的收进组底部按钮。
   *
   * 与融合侧栏（`FusionSidebarChatGroupSection`）共用同一套裁剪：两套布局的口径
   * 必须一致，否则同一批会话在经典布局里全量铺开、在融合布局里被收起来。
   * 搜索态关闭窗口——搜索是主动找某条会话的行为，历史会话被藏起来就会搜不到。
   */
  const { trimGroup, loadOlder } = useSessionRecencyTrim({
    disabled: sessionSearch.trim().length > 0,
    refreshToken: groupedSessionTrees,
  });

  // 新建会话：统一走 newSession，工作区按「点击来源」解析（当前会话 → 全局选中值）。
  const handleNewTask = useCallback(() => {
    preloadRoute('/chat');
    void newSession();
  }, [newSession, preloadRoute]);

  // ─── 团队会话数据 ───
  const {
    sessions: teamSessions,
    workspaceGroups: teamWorkspaceGroups,
    loading: teamLoading,
    error: teamError,
  } = useTeamSidebarSessions();

  const currentSessionId = location.pathname.split('/chat/')[1]?.split('/')[0] ?? null;
  // 仅在当前路由处于 /team 下时才读取 activeTeamSessionId。
  // CachedRouteOutlet 会缓存 TeamPageV2 组件（不卸载），导致离开 team 页面后
  // store 中的 activeTeamSessionId 不会被 cleanup 清除。如果这里无条件使用，
  // 切到 chat 页面后 team 会话行仍然高亮。
  const isTeamRoute = location.pathname.startsWith('/team');
  const storedActiveTeamSessionId = useUIStateStore((s) => s.activeTeamSessionId);
  const activeTeamSessionId = isTeamRoute ? storedActiveTeamSessionId : null;
  const lastPointerPositionRef = useRef<{ x: number; y: number } | null>(null);

  // ─── 底部更多菜单状态 ───
  const [showMoreMenu, setShowMoreMenu] = useState(false);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);
  const moreBtnRef = useRef<HTMLButtonElement | null>(null);
  const [moreMenuPos, setMoreMenuPos] = useState<{ bottom: number; left: number } | null>(null);

  useEffect(() => {
    if (!showMoreMenu) {
      setMoreMenuPos(null);
      return;
    }
    const btn = moreBtnRef.current;
    if (!btn) return;
    // 定位数学收敛到 `app-sidebar-menu-metrics.ts`：原先水平夹取在这里写了两遍
    // （首次 + resize），而垂直方向完全没有夹取 —— 横屏矮视口下菜单顶部会被切掉。
    const update = () => {
      setMoreMenuPos(
        resolveSidebarMenuPosition({
          buttonRect: btn.getBoundingClientRect(),
          viewportWidth: window.innerWidth,
          viewportHeight: window.innerHeight,
        }),
      );
    };
    update();
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
    };
  }, [showMoreMenu]);

  useEffect(() => {
    if (!showMoreMenu) return;
    const handlePointerDown = (e: MouseEvent) => {
      const menu = moreMenuRef.current;
      const btn = moreBtnRef.current;
      if (
        menu &&
        e.target instanceof Node &&
        !menu.contains(e.target) &&
        btn &&
        !btn.contains(e.target)
      ) {
        setShowMoreMenu(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setShowMoreMenu(false);
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [showMoreMenu]);

  const [contextMenu, setContextMenu] = useState<{
    sessionId: string;
    x: number;
    y: number;
  } | null>(null);

  const {
    sessionMenu: teamContextMenu,
    workspaceMenu: teamWorkspaceContextMenu,
    renamingSessionId: teamRenamingSessionId,
    renameValue: teamRenameValue,
    setRenameValue: setTeamRenameValue,
    deletingSessionId: teamDeletingSessionId,
    workspaceRenamingId: teamWorkspaceRenamingId,
    workspaceRenameValue: teamWorkspaceRenameValue,
    setWorkspaceRenameValue: setTeamWorkspaceRenameValue,
    workspaceDeletingId: teamWorkspaceDeletingId,
    openSessionMenu: handleTeamSessionContextMenu,
    closeSessionMenu: closeTeamSessionMenu,
    startSessionRename: handleTeamRename,
    commitSessionRename: handleTeamRenameCommit,
    toggleSessionPause: handleTeamTogglePause,
    copySessionId: handleTeamCopyId,
    deleteSession: handleTeamDelete,
    openWorkspaceMenu: handleTeamWorkspaceContextMenu,
    closeWorkspaceMenu: closeTeamWorkspaceMenu,
    startWorkspaceRename: handleTeamWorkspaceRename,
    commitWorkspaceRename: handleTeamWorkspaceRenameCommit,
    copyWorkspaceId: handleTeamWorkspaceCopyId,
    deleteWorkspace: handleTeamWorkspaceDelete,
  } = useSidebarTeamActions();

  const {
    chatWorkspaceContextMenu,
    openChatWorkspaceMenu: handleChatWorkspaceContextMenu,
    closeChatWorkspaceMenu: closeChatWorkspaceMenu,
    activateChatWorkspace: handleChatWorkspaceActivate,
    copyChatWorkspacePath: handleChatWorkspaceCopyPath,
  } = useChatWorkspaceActions();

  // 对话工作区删除：逐条删除会话（静默）+ 全部成功后才摘除已保存工作区。
  // 与融合侧栏、会话管理页共用同一个 hook，避免三条入口给出不同结论。
  const deleteChatSessionSilently = useCallback(
    (sessionId: string) => quickDeleteSession(sessionId, { suppressToast: true }),
    [quickDeleteSession],
  );
  const {
    pendingWorkspaceDeletion,
    isWorkspaceGroupDeleting,
    requestWorkspaceGroupDeletion,
    cancelWorkspaceGroupDeletion,
    confirmWorkspaceGroupDeletion,
  } = useWorkspaceGroupDeletion({
    deleteSession: deleteChatSessionSilently,
    removeWorkspace: removeSavedWorkspace,
  });

  /**
   * 工作区选择器：意图状态机 + 三条收口（选择 / 新建 / 改路径）全在 hook 内。
   * 为什么必须分三路、以及每路的会话归属语义，见
   * `use-app-sidebar-workspace-picker.ts` 的模块注释。
   */
  const {
    showWorkspacePicker,
    workspacePickerInitialPath,
    workspacePickerCreateMode,
    closeWorkspacePicker,
    handleWorkspacePickerSelect,
    openCreateWorkspacePicker,
    requestWorkspacePathEdit,
    pendingWorkspacePathEdit,
    isWorkspaceGroupPathEditing,
    confirmWorkspacePathEdit,
    cancelPendingWorkspacePathEdit,
  } = useAppSidebarWorkspacePicker({
    accessToken,
    gatewayUrl,
    workspaceSessionIdsByGroupKey,
  });

  const triggerTeamNewSession = useUIStateStore((s) => s.triggerTeamNewSession);
  const triggerTeamSelectSession = useUIStateStore((s) => s.triggerTeamSelectSession);

  // ─── 渲染 ───
  return (
    <nav
      className="layout-app-sidebar"
      data-sidebar-expanded={expanded ? 'true' : 'false'}
      data-sidebar-presentation={isOverlayPresentation ? 'overlay' : 'inline'}
      {...(isDrawerOpen
        ? { role: 'dialog' as const, 'aria-modal': true as const, 'aria-label': '主导航' }
        : {})}
      style={{
        // 浮层用视口比例，避免 375px 上 260px 的固定值把遮罩挤到点不到
        width: isDrawerOpen ? OVERLAY_SIDEBAR_WIDTH : sidebarWidth,
        flexShrink: 0,
        display: 'flex',
        flexDirection: 'column',
        height: isDrawerOpen ? '100dvh' : '100%',
        overflow: 'hidden',
        // inline 分支与引入呈现模式之前逐字一致：只有宽度过渡，无定位属性
        ...(isDrawerOpen
          ? {
              position: 'fixed' as const,
              top: 0,
              left: 0,
              zIndex: 60,
              boxShadow: 'var(--shadow-lg)',
              borderRight: '1px solid var(--border-default)',
              animation: 'classic-sidebar-slide-in 200ms cubic-bezier(0.4, 0, 0.2, 1)',
            }
          : {
              transition: 'width 240ms cubic-bezier(0.4, 0, 0.2, 1)',
            }),
      }}
    >
      {/* ═══ 顶部区块 ═══ */}
      <div
        style={{
          flexShrink: 0,
          display: 'flex',
          flexDirection: 'column',
          padding: '8px 6px 6px',
          gap: 2,
          borderBottom: '1px solid var(--border-subtle)',
          // 固定 chrome ≈ 190px（Logo 32 + 4×34 + padding）。视口高度不足时
          // 若不给滚动，导航项会被根 nav 的 overflow:hidden 直接裁掉且无法到达
          // —— 横屏手机（高 ~375px）扣掉底部块后就落在这个区间。
          maxHeight: '50dvh',
          overflowY: 'auto',
          overflowX: 'hidden',
        }}
      >
        {/* Logo + 状态 + 折叠按钮 */}
        <div
          style={{
            display: 'flex',
            // 折叠态（56px 图标 rail）横向塞不下：22px logo + 8px gap + 24px 按钮 = 54px，
            // 而可用宽度只有 56 − 8（块 padding）− 8（行 padding）≈ 40px。按钮会被根
            // nav 的 `overflow: hidden` 裁到只剩几像素 —— 用户点不到「展开」，
            // 于是「看不见会话列表，只能靠顶部标签滚动切会话」。
            // 改为纵向堆叠后两者各占一行，命中区完整。
            flexDirection: expanded ? 'row' : 'column',
            alignItems: 'center',
            gap: expanded ? 8 : 4,
            padding: expanded ? '2px 6px 6px' : '2px 4px 6px',
            minHeight: 32,
          }}
        >
          <span
            aria-label="OpenAWork"
            title={`OpenAWork · ${gatewayStatusLabel[gatewayStatus]}`}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              flex: expanded ? 1 : undefined,
              minWidth: 0,
              color: 'var(--fg-strong)',
              fontSize: 13,
              fontWeight: 700,
              letterSpacing: '-0.02em',
            }}
          >
            <span style={{ width: 22, height: 22, flexShrink: 0 }}>
              <BrandLogo size={22} />
            </span>
            {expanded && (
              <span
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  flex: 1,
                  minWidth: 0,
                  fontSize: 12.5,
                  fontWeight: 700,
                }}
              >
                <span
                  style={{
                    background:
                      'linear-gradient(90deg, var(--fg-strong), color-mix(in oklch, var(--fg-strong) 60%, var(--accent) 40%))',
                    WebkitBackgroundClip: 'text',
                    backgroundClip: 'text',
                    WebkitTextFillColor: 'transparent',
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                  }}
                >
                  OpenAWork
                </span>
                {showGatewayStatusIndicator && (
                  <span
                    className="nav-rail-status-dot"
                    data-status={gatewayStatus}
                    aria-label={gatewayStatusLabel[gatewayStatus]}
                  />
                )}
              </span>
            )}
          </span>

          <button
            type="button"
            title={expanded ? '折叠侧边栏' : '展开侧边栏'}
            aria-label={expanded ? '折叠侧边栏' : '展开侧边栏'}
            aria-pressed={expanded}
            onClick={handleToggleRail}
            data-touch-target="sm"
            className="icon-btn"
            style={{
              display: 'flex',
              width: 24,
              height: 24,
              alignItems: 'center',
              justifyContent: 'center',
              borderRadius: 6,
              border: 'none',
              background: 'transparent',
              color: 'var(--fg-muted)',
              cursor: 'pointer',
              flexShrink: 0,
            }}
          >
            <svg
              aria-hidden="true"
              width="13"
              height="13"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              {expanded ? (
                <>
                  <polyline points="11 17 6 12 11 7" />
                  <polyline points="18 17 13 12 18 7" />
                </>
              ) : (
                <>
                  <polyline points="13 17 18 12 13 7" />
                  <polyline points="6 17 11 12 6 7" />
                </>
              )}
            </svg>
          </button>
        </div>

        {/*
          对话 / 团队 模式切换：classic 布局没有 Rail，此前全应用只有 fusion Rail 上有这
          对入口，classic 用户（含手机抽屉）只能绕道 /home 的「团队编排」卡片。跳转口径
          收口在共享 WorkbenchModeSwitch（与 fusion Rail、fusion 手机抽屉同一份）。
          浮层抽屉（isDrawerOpen）下导航后收起抽屉；桌面常驻侧栏保持展开。
          折叠态（56px 图标 rail）自动切换成纵向纯图标排布（见 WorkbenchModeSwitch 的
          collapsed 分支），不与 logo/展开按钮争夺横向空间。
        */}
        <WorkbenchModeSwitch
          variant="panel"
          collapsed={!expanded}
          onAfterNavigate={() => {
            if (isDrawerOpen) {
              setLeftSidebarOpen(false);
            }
          }}
        />

        {/* 顶部导航项 */}
        {TOP_NAV_ITEMS.map((item: NavItem) => {
          const isActive = location.pathname.startsWith(item.to);
          return (
            <NavLink
              key={item.to}
              to={item.to}
              onPointerEnter={() => preloadRoute(item.to)}
              onFocus={() => preloadRoute(item.to)}
              onPointerDown={() => preloadRoute(item.to)}
              title={item.label}
              className={isActive ? 'nav-rail-btn nav-rail-link-active' : 'nav-rail-btn'}
              style={{
                ...navItemStyle,
                color: isActive ? 'var(--accent)' : 'var(--fg-muted)',
                fontWeight: isActive ? 600 : 500,
                justifyContent: expanded ? 'flex-start' : 'center',
                padding: expanded ? '0 12px' : '0',
              }}
            >
              <span className="nav-rail-icon">{railIcon(item.iconKey)}</span>
              {expanded && (
                <span
                  style={{
                    // 缺 flex/minWidth 时 span 的 min-width 是 auto（= 内容宽度），
                    // 长标签会撑破 260px 容器并被根 nav 的 overflow:hidden 硬切，
                    // 省略号反而不生效。补上这两条才有真正的 ellipsis。
                    flex: 1,
                    minWidth: 0,
                    fontSize: 12,
                    fontWeight: 500,
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                  }}
                >
                  {item.label}
                </span>
              )}
            </NavLink>
          );
        })}
      </div>

      {/* ═══ 中间区块 ═══ */}
      <div
        style={{
          flex: 1,
          minHeight: 0,
          overflow: 'hidden',
          display: 'flex',
          flexDirection: 'column',
        }}
      >
        {expanded ? (
          <>
            {/* 搜索框 */}
            <div style={{ padding: '0 8px 6px', flexShrink: 0 }}>
              <input
                type="text"
                placeholder="搜索会话…"
                value={sessionSearch}
                onChange={(e) => setSessionSearch(e.target.value)}
                style={{
                  width: '100%',
                  background: 'var(--bg-overlay)',
                  border: '1px solid var(--border-subtle)',
                  borderRadius: 6,
                  padding: '5px 8px',
                  fontSize: 11,
                  color: 'var(--fg-strong)',
                  outline: 'none',
                  boxSizing: 'border-box',
                }}
              />
            </div>

            {/* 对话工作空间标题行：点击折叠/展开会话列表 */}
            <div
              role="button"
              tabIndex={0}
              aria-expanded={!chatSectionCollapsed}
              onClick={() => toggleSessionGroupCollapsed('section:chat')}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  toggleSessionGroupCollapsed('section:chat');
                }
              }}
              title={chatSectionCollapsed ? '展开会话列表' : '折叠会话列表'}
              className="sidebar-group-toggle"
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                padding: '4px 8px 4px 8px',
                fontSize: 11,
                fontWeight: 700,
                color: 'var(--fg-default)',
                flexShrink: 0,
                cursor: 'pointer',
                borderRadius: 6,
              }}
            >
              <svg
                width="10"
                height="10"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.5"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
                style={{
                  flexShrink: 0,
                  transform: chatSectionCollapsed ? 'rotate(0deg)' : 'rotate(90deg)',
                  transition: 'transform 150ms ease',
                }}
              >
                <polyline points="9 18 15 12 9 6" />
              </svg>
              <svg
                width="13"
                height="13"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
                style={{ flexShrink: 0 }}
              >
                <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
              </svg>
              <span>对话工作空间</span>
              <span style={{ fontSize: 10, color: 'var(--fg-muted)' }}>
                {groupedSessions.length}
              </span>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  void newSession();
                }}
                title="新建会话"
                data-touch-target="sm"
                style={{
                  flexShrink: 0,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  width: 20,
                  height: 20,
                  borderRadius: 5,
                  background: 'transparent',
                  border: 'none',
                  color: 'var(--fg-muted)',
                  cursor: 'pointer',
                  padding: 0,
                  marginLeft: 'auto',
                  marginRight: 2,
                }}
              >
                <svg
                  width="12"
                  height="12"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <line x1="12" y1="5" x2="12" y2="19" />
                  <line x1="5" y1="12" x2="19" y2="12" />
                </svg>
              </button>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  openCreateWorkspacePicker();
                }}
                title="新建工作区"
                data-touch-target="sm"
                style={{
                  flexShrink: 0,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  width: 20,
                  height: 20,
                  borderRadius: 5,
                  background: 'transparent',
                  border: 'none',
                  color: 'var(--fg-muted)',
                  cursor: 'pointer',
                  padding: 0,
                  marginRight: 2,
                }}
              >
                <svg
                  width="12"
                  height="12"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
                  <line x1="12" y1="11" x2="12" y2="17" />
                  <line x1="9" y1="14" x2="15" y2="14" />
                </svg>
              </button>
            </div>

            {/* 会话列表（对话工作区，含已绑定和未绑定） */}
            <div
              style={{
                flexGrow: 1,
                flexShrink: 1,
                flexBasis: '0%',
                minHeight: 0,
                overflowY: 'auto',
                overflowX: 'hidden',
                padding: '4px 6px',
                display: chatSectionCollapsed ? 'none' : 'flex',
                flexDirection: 'column',
                gap: 0,
              }}
            >
              {groupedSessions.length === 0 && (
                <p
                  style={{
                    padding: '24px 8px',
                    textAlign: 'center',
                    fontSize: 12,
                    color: 'var(--fg-muted)',
                  }}
                >
                  暂无工作区
                </p>
              )}
              {groupedSessions.map((group) => {
                const groupKey = group.groupKey;
                const isCollapsed = isWorkspaceGroupCollapsed(
                  collapsedGroups,
                  group.workspacePath,
                  group.sshConnectionId,
                );
                const groupBodyId = `app-session-group-${encodeURIComponent(groupKey)}`;
                const actualSessionCount = sessionCountByWorkspace.get(groupKey) ?? 0;
                // 从 groupedSessionTrees 中查找对应的 roots（树形结构）
                const treeGroup = groupedSessionTrees.find((tg) => tg.groupKey === groupKey);
                const roots = treeGroup?.roots ?? [];
                // 组标题计数仍取全量（`actualSessionCount`），只有渲染树被窗口裁剪——
                // 把计数改成「可见条数」会让用户以为会话丢了。
                const recencyTrim = trimGroup(groupKey, roots);
                return (
                  <div
                    key={groupKey}
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 0,
                      marginBottom: 2,
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center' }}>
                      <button
                        type="button"
                        className="sidebar-group-toggle"
                        aria-expanded={!isCollapsed}
                        aria-controls={groupBodyId}
                        onClick={() => toggleGroupCollapsed(groupKey)}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          handleChatWorkspaceContextMenu(
                            {
                              groupKey,
                              workspacePath: group.workspacePath,
                              workspaceLabel: group.workspaceLabel,
                              sshConnectionId: group.sshConnectionId ?? null,
                              // 删除目标必须用未过滤的全量集合（搜索态下 `group.sessions` 只剩命中项）。
                              sessionCount:
                                workspaceSessionIdsByGroupKey.get(groupKey)?.length ??
                                group.sessions.length,
                            },
                            e.clientX,
                            e.clientY,
                          );
                        }}
                        style={{
                          flex: 1,
                          display: 'flex',
                          alignItems: 'center',
                          gap: 6,
                          minWidth: 0,
                          padding: '5px 4px 4px 8px',
                          borderRadius: 6,
                          color: 'var(--fg-default)',
                          textAlign: 'left',
                        }}
                      >
                        <svg
                          width="9"
                          height="9"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="2.5"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          aria-hidden="true"
                          style={{
                            flexShrink: 0,
                            transform: isCollapsed ? 'rotate(0deg)' : 'rotate(90deg)',
                            transition: 'transform 150ms ease',
                          }}
                        >
                          <polyline points="9 18 15 12 9 6" />
                        </svg>
                        <svg
                          width="13"
                          height="13"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="2"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          aria-hidden="true"
                          style={{ flexShrink: 0 }}
                        >
                          <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
                        </svg>
                        <span
                          style={{
                            flex: 1,
                            minWidth: 0,
                            fontSize: 11,
                            fontWeight: 700,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {group.workspaceLabel}
                        </span>
                        {group.workspacePath && (
                          <WorkspaceGitBadge
                            workspacePath={group.workspacePath}
                            gatewayUrl={gatewayUrl}
                            accessToken={accessToken ?? ''}
                          />
                        )}
                        <span
                          style={{
                            fontSize: 10,
                            color: 'var(--fg-muted)',
                            flexShrink: 0,
                            marginRight: 2,
                          }}
                        >
                          {group.sessions.length}
                        </span>
                      </button>
                      <button
                        type="button"
                        onClick={() => void newSession(group.workspacePath, group.sshConnectionId)}
                        title={`在 ${group.workspaceLabel} 中新建会话`}
                        data-touch-target="sm"
                        style={{
                          flexShrink: 0,
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          width: 20,
                          height: 20,
                          borderRadius: 5,
                          background: 'transparent',
                          border: 'none',
                          color: 'var(--fg-muted)',
                          cursor: 'pointer',
                          padding: 0,
                          marginRight: 4,
                        }}
                      >
                        <svg
                          width="12"
                          height="12"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="2"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          aria-hidden="true"
                        >
                          <line x1="12" y1="5" x2="12" y2="19" />
                          <line x1="5" y1="12" x2="19" y2="12" />
                        </svg>
                      </button>
                    </div>

                    <div
                      id={groupBodyId}
                      style={{
                        display: isCollapsed ? 'none' : 'flex',
                        marginLeft: 16,
                        marginTop: 2,
                        borderLeft: '1px solid var(--border-subtle)',
                        paddingLeft: 4,
                        flexDirection: 'column',
                        gap: 1,
                      }}
                    >
                      {recencyTrim.roots.map((node) => (
                        <SessionSidebarSessionRow
                          key={node.session.id}
                          activeSessionId={currentSessionId ?? undefined}
                          commitRename={commitRename}
                          hoveredSessionId={hoveredSessionId}
                          isDeletingSession={isDeletingSession}
                          isPinned={isPinned}
                          node={node}
                          onHoveredSessionChange={setHoveredSessionId}
                          onOpenContextMenu={(sessionIdToOpen, x, y) => {
                            setContextMenu({ sessionId: sessionIdToOpen, x, y });
                          }}
                          onPointerPositionChange={(position) => {
                            lastPointerPositionRef.current = position;
                          }}
                          openChatSession={openChatSession}
                          preloadChatRoute={preloadChatRoute}
                          quickDeleteSession={quickDeleteSession}
                          quickExportSession={quickExportSession}
                          renameValue={renameValue}
                          renamingSessionId={renamingSessionId}
                          searchQuery={sessionSearch}
                          setRenameValue={setRenameValue}
                          startRename={startRename}
                        />
                      ))}
                      {group.sessions.length === 0 && (
                        <div
                          style={{
                            padding: '8px 10px 8px 8px',
                            borderRadius: 6,
                            color: 'var(--fg-muted)',
                            fontSize: 11,
                            lineHeight: 1.5,
                          }}
                        >
                          {actualSessionCount === 0
                            ? '暂无会话，可在此工作区中新建一个会话。'
                            : '当前筛选条件下暂无匹配会话。'}
                        </div>
                      )}
                      {/* 先放本地窗口外的，本地放完才提示去服务端拉（两者同时出现会让人
                          分不清「点了会发生什么」，且先拉服务端白多一次往返）。 */}
                      {recencyTrim.nextBatchSize > 0 ? (
                        <SessionOlderToggle
                          nextBatchSize={recencyTrim.nextBatchSize}
                          hiddenCount={recencyTrim.hiddenCount}
                          onLoadOlder={() => loadOlder(groupKey)}
                        />
                      ) : hasMoreSessionsFor({
                          workspacePath: group.workspacePath,
                          sshConnectionId: group.sshConnectionId ?? null,
                        }) ? (
                        <SessionLoadMoreToggle
                          isLoading={isLoadingMoreSessionsFor({
                            workspacePath: group.workspacePath,
                            sshConnectionId: group.sshConnectionId ?? null,
                          })}
                          disabled={isLoadingMoreSessions}
                          onLoadMore={() =>
                            void loadMoreSessions({
                              workspacePath: group.workspacePath,
                              sshConnectionId: group.sshConnectionId ?? null,
                            })
                          }
                        />
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>

            {/* ─── 团队会话列表（按工作空间分组） ─── */}
            <div
              style={{
                // 折叠后不再参与空间分配，把剩余空间让给对话列表
                flexGrow: teamSectionCollapsed ? 0 : 1,
                flexShrink: 1,
                flexBasis: teamSectionCollapsed ? 'auto' : '0%',
                minHeight: 0,
                display: 'flex',
                flexDirection: 'column',
                marginTop: 6,
                paddingTop: 6,
                borderTop: '1px solid var(--border-subtle)',
              }}
            >
              {/* 团队工作空间标题行：点击折叠/展开团队会话列表 */}
              <div
                role="button"
                tabIndex={0}
                aria-expanded={!teamSectionCollapsed}
                onClick={() => toggleSessionGroupCollapsed('section:team')}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    toggleSessionGroupCollapsed('section:team');
                  }
                }}
                title={teamSectionCollapsed ? '展开团队会话列表' : '折叠团队会话列表'}
                className="sidebar-group-toggle"
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  padding: '4px 8px 4px 8px',
                  fontSize: 11,
                  fontWeight: 700,
                  color: 'var(--fg-default)',
                  cursor: 'pointer',
                  borderRadius: 6,
                }}
              >
                <svg
                  width="10"
                  height="10"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                  style={{
                    flexShrink: 0,
                    transform: teamSectionCollapsed ? 'rotate(0deg)' : 'rotate(90deg)',
                    transition: 'transform 150ms ease',
                  }}
                >
                  <polyline points="9 18 15 12 9 6" />
                </svg>
                <svg
                  width="13"
                  height="13"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                  style={{ flexShrink: 0 }}
                >
                  <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
                  <circle cx="9" cy="7" r="4" />
                  <path d="M23 21v-2a4 4 0 0 0-3-3.87" />
                  <path d="M16 3.13a4 4 0 0 1 0 7.75" />
                </svg>
                <span>团队工作空间</span>
                <span style={{ fontSize: 10, color: 'var(--fg-muted)' }}>
                  {teamLoading ? '…' : teamSessions.length}
                </span>
                <button
                  type="button"
                  onClick={handleNewTeamWorkspace}
                  title="新建团队工作区"
                  data-touch-target="sm"
                  style={{
                    flexShrink: 0,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    width: 20,
                    height: 20,
                    borderRadius: 5,
                    background: 'transparent',
                    border: 'none',
                    color: 'var(--fg-muted)',
                    cursor: 'pointer',
                    padding: 0,
                    marginLeft: 'auto',
                    marginRight: 2,
                  }}
                >
                  <svg
                    width="12"
                    height="12"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
                    <line x1="12" y1="11" x2="12" y2="17" />
                    <line x1="9" y1="14" x2="15" y2="14" />
                  </svg>
                </button>
              </div>

              {/* 团队会话滚动区域 */}
              <div
                style={{
                  flex: 1,
                  minHeight: 0,
                  overflowY: 'auto',
                  overflowX: 'hidden',
                  display: teamSectionCollapsed ? 'none' : undefined,
                }}
              >
                {teamError && (
                  <div
                    style={{
                      padding: '6px 10px',
                      fontSize: 11,
                      color: 'var(--fg-muted)',
                    }}
                  >
                    {teamError}
                  </div>
                )}

                {!teamLoading && !teamError && teamWorkspaceGroups.length === 0 && (
                  <div
                    style={{
                      padding: '16px 10px',
                      textAlign: 'center',
                      fontSize: 11,
                      lineHeight: 1.5,
                      color: 'var(--fg-muted)',
                    }}
                  >
                    暂无团队工作空间
                  </div>
                )}

                {/* 按工作空间分组渲染 */}
                {teamWorkspaceGroups.map((wg) => (
                  <AppSidebarTeamGroupSection
                    key={wg.id}
                    group={wg}
                    activeTeamSessionId={activeTeamSessionId}
                    preloadRoute={preloadRoute}
                    navigate={navigate}
                    onNewSession={(wsId) => {
                      preloadRoute('/team');
                      triggerTeamNewSession(wsId);
                      void navigate(`/team/${wsId}`);
                    }}
                    onSelectSession={(wsId, sessionId) => {
                      preloadRoute('/team');
                      triggerTeamSelectSession(wsId, sessionId);
                      void navigate(buildTeamSessionRoute(wsId, sessionId));
                    }}
                    onSessionContextMenu={handleTeamSessionContextMenu}
                    renamingSessionId={teamRenamingSessionId}
                    renameValue={teamRenameValue}
                    onRenameChange={setTeamRenameValue}
                    onRenameCommit={(id) => void handleTeamRenameCommit(id)}
                    onStartRename={handleTeamRename}
                    onTogglePause={(sessionId, stateStatus) =>
                      void handleTeamTogglePause(sessionId, stateStatus)
                    }
                    onDelete={(sessionId) => void handleTeamDelete(sessionId)}
                    onWorkspaceContextMenu={handleTeamWorkspaceContextMenu}
                    workspaceRenamingId={teamWorkspaceRenamingId}
                    workspaceRenameValue={teamWorkspaceRenameValue}
                    onWorkspaceRenameChange={setTeamWorkspaceRenameValue}
                    onWorkspaceRenameCommit={(id) => void handleTeamWorkspaceRenameCommit(id)}
                  />
                ))}
              </div>
            </div>
          </>
        ) : (
          /* 折叠模式：仅显示 + 按钮 */
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              padding: '6px 0',
              gap: 2,
            }}
          >
            <button
              type="button"
              onClick={handleNewTask}
              title="新建任务"
              data-touch-target="sm"
              className="icon-btn"
              style={{
                display: 'flex',
                width: 34,
                height: 34,
                alignItems: 'center',
                justifyContent: 'center',
                borderRadius: 8,
                border: 'none',
                background: 'var(--accent)',
                color: 'var(--fg-on-accent)',
                cursor: 'pointer',
              }}
            >
              <svg
                aria-hidden="true"
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <line x1="12" y1="5" x2="12" y2="19" />
                <line x1="5" y1="12" x2="19" y2="12" />
              </svg>
            </button>
          </div>
        )}
      </div>

      <AppSidebarBottomCluster
        expanded={expanded}
        moreBtnRef={moreBtnRef}
        moreMenuPos={moreMenuPos}
        moreMenuRef={moreMenuRef}
        onLogout={onLogout}
        onToggleTheme={onToggleTheme}
        preloadRoute={preloadRoute}
        setShowMoreMenu={setShowMoreMenu}
        showMoreMenu={showMoreMenu}
        theme={theme}
      />

      {/* 右键菜单 Portal */}
      {contextMenu &&
        createPortal(
          (() => {
            const ctxSession = sessions.find((s) => s.id === contextMenu.sessionId);
            const pinned = ctxSession ? isPinned(ctxSession.id) : false;
            return (
              <SessionContextMenu
                sessionId={contextMenu.sessionId}
                sessionTitle={ctxSession?.title ?? null}
                x={contextMenu.x}
                y={contextMenu.y}
                isPinned={pinned}
                hasMessages
                onClose={() => setContextMenu(null)}
                onRename={() => {
                  if (ctxSession) startRename(ctxSession);
                }}
                onExportMarkdown={() => exportSessionAsMarkdown(contextMenu.sessionId)}
                onExportJson={() => exportSessionAsJson(contextMenu.sessionId)}
                onClearMessages={() => toast('清空消息功能开发中', 'info')}
                onPin={() => togglePinSession(contextMenu.sessionId)}
                onDelete={() => void quickDeleteSession(contextMenu.sessionId)}
              />
            );
          })(),
          document.body,
        )}

      {/* 团队会话 / 团队工作区右键菜单 Portal */}
      <AppSidebarTeamMenus
        sessionMenu={teamContextMenu}
        workspaceMenu={teamWorkspaceContextMenu}
        renamingSessionId={teamRenamingSessionId}
        deletingSessionId={teamDeletingSessionId}
        workspaceRenamingId={teamWorkspaceRenamingId}
        workspaceDeletingId={teamWorkspaceDeletingId}
        onCloseSessionMenu={closeTeamSessionMenu}
        onRenameSession={handleTeamRename}
        onToggleSessionPause={(sessionId, stateStatus) =>
          void handleTeamTogglePause(sessionId, stateStatus)
        }
        onCopySessionId={handleTeamCopyId}
        onDeleteSession={(sessionId) => void handleTeamDelete(sessionId)}
        onCloseWorkspaceMenu={closeTeamWorkspaceMenu}
        onRenameWorkspace={handleTeamWorkspaceRename}
        onCopyWorkspaceId={handleTeamWorkspaceCopyId}
        onDeleteWorkspace={(workspaceId) => void handleTeamWorkspaceDelete(workspaceId)}
      />

      {/* 对话工作区右键菜单 Portal */}
      {chatWorkspaceContextMenu &&
        createPortal(
          <ChatWorkspaceContextMenu
            workspacePath={chatWorkspaceContextMenu.workspacePath}
            workspaceLabel={chatWorkspaceContextMenu.workspaceLabel}
            sessionCount={chatWorkspaceContextMenu.sessionCount}
            x={chatWorkspaceContextMenu.x}
            y={chatWorkspaceContextMenu.y}
            isActive={
              chatWorkspaceContextMenu.workspacePath !== null &&
              selectedWorkspacePath === chatWorkspaceContextMenu.workspacePath
            }
            onClose={closeChatWorkspaceMenu}
            onActivate={() => {
              const workspacePath = chatWorkspaceContextMenu.workspacePath;
              if (workspacePath) {
                handleChatWorkspaceActivate(workspacePath);
              }
            }}
            onCopyPath={() => {
              const workspacePath = chatWorkspaceContextMenu.workspacePath;
              if (workspacePath) {
                handleChatWorkspaceCopyPath(workspacePath);
              }
            }}
            onRequestEditPath={() => {
              requestWorkspacePathEdit({
                groupKey: chatWorkspaceContextMenu.groupKey,
                workspacePath: chatWorkspaceContextMenu.workspacePath,
                workspaceLabel: chatWorkspaceContextMenu.workspaceLabel,
                sshConnectionId: chatWorkspaceContextMenu.sshConnectionId,
              });
            }}
            onRequestDelete={() => {
              requestWorkspaceGroupDeletion({
                groupKey: chatWorkspaceContextMenu.groupKey,
                workspacePath: chatWorkspaceContextMenu.workspacePath,
                workspaceLabel: chatWorkspaceContextMenu.workspaceLabel,
                sessionIds:
                  workspaceSessionIdsByGroupKey.get(chatWorkspaceContextMenu.groupKey) ?? [],
                sshConnectionId: chatWorkspaceContextMenu.sshConnectionId,
              });
            }}
          />,
          document.body,
        )}

      {/* 工作区删除确认弹窗：与融合侧栏同一套文案与级联行为 */}
      {pendingWorkspaceDeletion &&
        createPortal(
          <WorkspaceDeleteConfirmDialog
            open
            workspaceLabel={pendingWorkspaceDeletion.workspaceLabel}
            sessionCount={pendingWorkspaceDeletion.sessionIds.length}
            isUnboundGroup={pendingWorkspaceDeletion.workspacePath === null}
            deleting={isWorkspaceGroupDeleting(pendingWorkspaceDeletion.groupKey)}
            onCancel={cancelWorkspaceGroupDeletion}
            onConfirm={confirmWorkspaceGroupDeletion}
          />,
          document.body,
        )}

      {/* 工作区路径编辑确认弹窗：与融合侧栏同一套文案与迁移语义 */}
      {pendingWorkspacePathEdit &&
        createPortal(
          <WorkspacePathEditDialog
            open
            workspaceLabel={pendingWorkspacePathEdit.target.workspaceLabel}
            fromPath={pendingWorkspacePathEdit.target.workspacePath}
            toPath={pendingWorkspacePathEdit.nextPath}
            sessionCount={pendingWorkspacePathEdit.target.sessionIds.length}
            migrating={isWorkspaceGroupPathEditing(pendingWorkspacePathEdit.target.groupKey)}
            onCancel={cancelPendingWorkspacePathEdit}
            onConfirm={confirmWorkspacePathEdit}
          />,
          document.body,
        )}

      {createPortal(
        <WorkspacePickerModal
          isOpen={showWorkspacePicker}
          onClose={closeWorkspacePicker}
          onSelect={handleWorkspacePickerSelect}
          initialCreateMode={workspacePickerCreateMode}
          fetchRootPath={workspacePickerDataSource.fetchRootPath}
          fetchWorkspaceRoots={workspacePickerDataSource.fetchWorkspaceRoots}
          fetchTree={workspacePickerDataSource.fetchTree}
          createDirectory={workspacePickerDataSource.createDirectory}
          validatePath={workspacePickerDataSource.validatePath}
          initialPath={
            workspacePickerInitialPath ?? fileTreeRootPath ?? selectedWorkspacePath ?? undefined
          }
        />,
        document.body,
      )}
    </nav>
  );
}
