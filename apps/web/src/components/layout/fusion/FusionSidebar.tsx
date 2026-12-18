/**
 * FusionSidebar — 融合布局专用侧边栏。
 *
 * S2 方案：Rail(64px 固定) + Panel(244px 可折叠) 物理分离。
 * 只在 fusion 模式下使用，不影响 classic 模式的 AppSidebar。
 *
 * Rail: 项目头像 + Chat/Team + 功能导航 + 底部图标
 * Panel: 项目名 + 搜索 + 会话列表 + 新建按钮
 */

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { useLocation, useNavigate } from 'react-router';
import { createSessionsClient, createSshClient } from '@openAwork/web-client';
import { InlineEditor } from '@openAwork/shared-ui';
import {
  SIDEBAR_PANEL_WIDTH_BOUNDS,
  clampSidebarPanelWidth,
  useUIStateStore,
} from '../../../stores/ui/uiState.js';
import { useSessions } from '../../../hooks/workspace/useSessions.js';
import { useTeamSidebarSessions } from '../../../hooks/workspace/useTeamSidebarSessions.js';
import SessionContextMenu from '../sidebar/SessionContextMenu.js';
import TeamSessionContextMenu from '../sidebar/TeamSessionContextMenu.js';
import TeamWorkspaceContextMenu from '../sidebar/TeamWorkspaceContextMenu.js';
import {
  filterSessionTreeGroupsByMatcher,
  getWorkspaceGroupKey,
} from '../../../utils/session/session-grouping.js';
import { preloadRouteModuleByPath } from '../../../routes/preloadable-route-modules.js';
import { getPathBasename, formatWorkspacePathLabel } from '../../../utils/workspace-path.js';
import { readWorkspaceAlias } from '../../../utils/workspace-alias.js';
import {
  renameWorkspaceDisplay,
  useWorkspaceDisplayName,
} from '../../../hooks/workspace/useWorkspaceAlias.js';
import { buildTeamSessionRoute } from '../../../utils/session/team-session-route.js';
import WorkspacePickerModal from '../../common/modal/WorkspacePickerModal.js';
import SshWorkspacePickerModal from '../../common/modal/SshWorkspacePickerModal.js';
import { useWorkspacePickerSources } from '../../common/modal/use-workspace-picker-sources.js';
import type { SshWorkspaceSelection } from '../../common/modal/SshWorkspacePickerModal.js';
import { SidebarRailV2 } from './SidebarRailV2.js';
import { FusionMobileDrawerNav } from './FusionMobileDrawerNav.js';
import { FusionSidebarPeek } from './FusionSidebarPeek.js';
import { ResizeHandle } from '../shared/resize-handle.js';
import { FusionSidebarChatGroupSection } from './FusionSidebarChatGroupSection.js';
import type { FusionChatSessionRowHandlers } from './FusionSidebarChatGroupSection.js';
import { FusionSidebarListState, FusionSidebarSkeleton } from './FusionSidebarListStates.js';
import { FusionSidebarTeamGroupSection } from './FusionSidebarTeamGroupSection.js';
import { useScrollActiveSessionIntoView } from '../sidebar/use-scroll-active-session.js';
import { useSessionContentSearch } from '../sidebar/use-session-content-search.js';
import { buildFusionChatGroups } from './fusion-sidebar-session-groups.js';
import { useSidebarTeamActions } from '../sidebar/use-sidebar-team-actions.js';
import { useWorkspaceGroupDeletion } from '../workspace/use-workspace-group-deletion.js';
import { useWorkspaceGroupPathEdit } from '../workspace/use-workspace-group-path-edit.js';
import { WorkspacePathEditDialog } from '../workspace/WorkspacePathEditDialog.js';
import { migrateSessionWorkspaceToPath } from '../workspace/workspace-group-path-edit.js';
import { requestSessionListRefresh } from '../../../utils/session/session-list-events.js';
import { MEDIA } from '../../../styles/breakpoints.js';
import '../sidebar/sidebar-interactions.css';

export interface FusionSidebarProps {
  readonly accessToken: string | null;
  readonly gatewayUrl: string;
  readonly theme?: 'dark' | 'light';
  readonly onToggleTheme?: () => void;
  readonly onLogout?: () => void;
  readonly pendingPermissionIndicator?: boolean;
}

/** Rail 固定宽度（Peek 定位与手柄偏移都依赖它） */
const RAIL_WIDTH = 64;
const PEEK_CLOSE_DELAY_MS = 300;

const CONTAINER_STYLE: CSSProperties = {
  display: 'flex',
  height: '100%',
  overflow: 'hidden',
  position: 'relative',
  flexShrink: 0,
  borderRight: '1px solid var(--border-subtle)',
};

const PANEL_STYLE: CSSProperties = {
  flexShrink: 0,
  overflow: 'hidden',
  transition: 'width 240ms cubic-bezier(0.4, 0, 0.2, 1)',
  height: '100%',
  display: 'flex',
  flexDirection: 'column',
  background: 'var(--bg-surface)',
};

/**
 * 面板头部（项目名 + 路径 + 图标按钮）。
 *
 * **高度必须恒定**：头部下方就是会话列表，任何一行内容（标题 / 路径 / 编辑态
 * 输入框）增高都会把整列会话往下推。而切换会话时头部文案会经历
 * 「未选择工作区 →(1 行) 正在解析工作区… →(2 行) 已落定」，行数一变高度就跳，
 * 视觉上就是「切会话时整栏抖一下」。因此这里把高度锁死：
 *
 * - 头部 `height` 固定 = 上下 padding(8×2) + 标题行(17) + 行距(1) + 路径行(15)；
 * - 两行各自固定 `height` + `lineHeight`，不再由内容决定。
 *
 * 副作用是「无路径」的两态（未选择工作区 / 正在解析）会在原本路径的位置留一行
 * 空白——这比每次切换都撑动整个列表要好，且 `minHeight` 抬起时代码已经默认
 * 接受这两态占用同样的垂直空间。
 */
const PANEL_HEADER_STYLE: CSSProperties = {
  flexShrink: 0,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 8,
  padding: '8px 12px',
  borderBottom: '1px solid var(--border-subtle)',
  height: 49,
};

/**
 * 标题行（项目名 / InlineEditor 展示态）。
 *
 * `height` + `lineHeight` 双固定：`whiteSpace: nowrap` 只保证不换行，行高仍会
 * 跟着字体度量变化，固定 `lineHeight` 才能让两行高度与 padding 精确相加。
 */
const PANEL_TITLE_LINE_HEIGHT = 17;
const PANEL_SUBTITLE_LINE_HEIGHT = 15;

const PANEL_TITLE_STYLE: CSSProperties = {
  fontSize: 13,
  fontWeight: 800,
  lineHeight: `${PANEL_TITLE_LINE_HEIGHT}px`,
  color: 'var(--fg-strong)',
  whiteSpace: 'nowrap',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
};

const PANEL_SUBTITLE_STYLE: CSSProperties = {
  fontSize: 11,
  lineHeight: `${PANEL_SUBTITLE_LINE_HEIGHT}px`,
  color: 'var(--fg-subtle)',
  whiteSpace: 'nowrap',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
};

/**
 * 路径行专用样式：等宽字体让`/` `.` `-` 的分隔节奏更清晰，
 * 也把「机器路径」和上一行的「人写的项目名」在质感上区分开。
 */
const PANEL_PATH_STYLE: CSSProperties = {
  ...PANEL_SUBTITLE_STYLE,
  fontFamily: 'var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace)',
  fontSize: 10.5,
  letterSpacing: '0.01em',
};

/**
 * 头部图标按钮的布局尺寸。
 *
 * 外观（描边 / 底色 / hover / focus ring）统一由 `.sidebar-icon-button` 提供，
 * 这里**只放布局**：此前把 `background: transparent` 等外观属性内联进按钮，
 * 内联优先级高于 class，hover 底色因此被压掉，交互态形同虚设。
 */
const PANEL_ICON_BUTTON_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  width: 26,
  height: 26,
  borderRadius: 6,
  flexShrink: 0,
};

/** 头部右侧图标按钮的排列容器。 */
const PANEL_HEADER_ACTIONS_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 2,
  flexShrink: 0,
};

const SEARCH_STYLE: CSSProperties = {
  width: '100%',
  background: 'var(--bg-overlay)',
  border: '1px solid var(--border-subtle)',
  borderRadius: 6,
  padding: '5px 22px 5px 8px',
  fontSize: 11,
  color: 'var(--fg-strong)',
  outline: 'none',
  boxSizing: 'border-box',
};

/**
 * 面板底部主操作按钮。
 *
 * Chat 路由承载「新建会话」（头部 ＋ 是「新建工作空间」，两者不是同一动作）；
 * Team 路由不再渲染 —— 头部 ＋ 已经是同一个「新建工作空间」动作，重复放两个
 * 只会让人分不清哪个才是入口。
 */
const NEW_SESSION_BTN_STYLE: CSSProperties = {
  flexShrink: 0,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 6,
  padding: '8px 12px',
  fontSize: 12,
  fontWeight: 700,
  borderTop: '1px solid var(--border-subtle)',
};

/**
 * 手机端会话侧栏抽屉的层级。
 *
 * **必须高于 ChatPage 移动端底部面板的 398 / 400 / 401**（`FusionMobileBottomPanel.css`）。
 * 那套层级里 `reviewPanelOpened` 为 true 时渲染的是一块 `position: fixed; inset: 0`
 * 的**全屏遮罩**，而 `reviewPanelOpened` 是持久化偏好——手机上点过任一底部 tab
 * （文件 / 浏览器 / 审查 / 会话概览）之后它就是 true。抽屉若低于它，用户点标题栏
 * 的「展开会话侧栏」后**界面毫无变化**：抽屉被那块全屏遮罩整块盖住，点哪里都是
 * 「关闭侧面板」。这正是「手机端融合布局无法切换会话」的成因（jsdom 不计算层级，
 * 所以既有单测全绿）。
 *
 * 也**必须高于底部 tab 条的 401**：抽屉底部就是「新建会话」按钮，被压住 40px
 * 等于点不到。
 *
 * 上限刻意停在 500（全局待处理提示：审批卡 / 提问卡 / 通知面板）与 1000
 * （从抽屉内部打开的工作区选择器、重命名弹窗）之下：抽屉是导航层，既不该吞掉
 * 待审批提醒，也不该盖住自己打开的模态。
 */
const MOBILE_DRAWER_Z_INDEX = 450;

const MOBILE_BACKDROP_STYLE: CSSProperties = {
  position: 'fixed',
  inset: 0,
  background: 'color-mix(in srgb, var(--bg-base) 38%, transparent)',
  backdropFilter: 'blur(4px)',
  zIndex: MOBILE_DRAWER_Z_INDEX,
};

const MOBILE_DRAWER_STYLE: CSSProperties = {
  // 抽屉已 portal 到 `document.body`（见渲染处的注释）—— 之前它就渲染在
  // `<aside class="fusion-sidebar">` 内，而紧凑视口下那个 aside 是 `width: 0` +
  // `overflow: hidden` 且带 `layout-titlebar-slide-down` 的 transform 动画，
  // 会把 `position: fixed` 的抽屉当相对 0 宽容器定位并整块裁掉（`leftSidebarOpen`
  // 翻转了但看不见，现场就是「点展开会话列表没反应」）。
  //
  // portal 之后包含块是视口，这里必须是 `fixed`（不能用 absolute：body 的 absolute
  // 仍受文档流影响，且页面滚动会带走它）。top/left/bottom 都以视口为基准。
  position: 'fixed',
  // 标题栏高度 + 8px：抽屉贴在标题栏下方（fixed 后 top 相对视口，与标题栏结构无关）。
  top: 'calc(var(--spacing-4) + var(--spacing-5) + var(--spacing-2))',
  left: 'var(--spacing-2)',
  // 让出 iOS 底部安全区：贴到 8px 时底部「新建会话」会被 Home Indicator 压住。
  bottom: 'calc(var(--spacing-2) + env(safe-area-inset-bottom, 0px))',
  // 320px 在 375px 屏上只剩 55px 给对话区，而列表本身又窄到放不下
  // 「工作区名 + 会话标题 + 时间」三列；92vw 兼顾可读性与「还能看到背后在聊什么」。
  width: 'min(92vw, 360px)',
  maxWidth: 'calc(100vw - (var(--spacing-2) * 2))',
  overscrollBehavior: 'contain',
  display: 'flex',
  flexDirection: 'column',
  borderRadius: 'var(--radius-lg)',
  border: '1px solid var(--border-default)',
  background: 'var(--bg-surface)',
  boxShadow: 'var(--shadow-lg)',
  overflow: 'hidden',
};

const MOBILE_CLOSE_LAYER_STYLE: CSSProperties = {
  position: 'absolute',
  inset: 0,
  border: 'none',
  background: 'transparent',
  cursor: 'default',
};

function basename(path: string | null): string {
  return getPathBasename(path, 'OpenAWork');
}

function isCompactFusionSidebarViewport(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }

  return window.matchMedia(MEDIA.compactMobile).matches;
}

export function FusionSidebar({
  accessToken,
  gatewayUrl,
  theme = 'dark',
  onToggleTheme,
  onLogout,
  pendingPermissionIndicator = false,
}: FusionSidebarProps) {
  const navigate = useNavigate();
  const location = useLocation();

  const leftSidebarOpen = useUIStateStore((state) => state.leftSidebarOpen);
  const setLeftSidebarOpen = useUIStateStore((state) => state.setLeftSidebarOpen);
  const selectedWorkspacePath = useUIStateStore((s) => s.selectedWorkspacePath);
  const addSavedWorkspace = useUIStateStore((s) => s.addSavedWorkspace);
  const replaceSavedWorkspace = useUIStateStore((s) => s.replaceSavedWorkspace);
  const removeSavedWorkspace = useUIStateStore((s) => s.removeSavedWorkspace);
  const setSelectedWorkspacePath = useUIStateStore((s) => s.setSelectedWorkspacePath);
  const setFileTreeRootPath = useUIStateStore((s) => s.setFileTreeRootPath);
  const fileTreeRootPath = useUIStateStore((s) => s.fileTreeRootPath);
  const triggerTeamSelectSession = useUIStateStore((s) => s.triggerTeamSelectSession);
  const triggerTeamNewWorkspace = useUIStateStore((s) => s.triggerTeamNewWorkspace);
  const triggerTeamNewSession = useUIStateStore((s) => s.triggerTeamNewSession);
  const togglePinSession = useUIStateStore((s) => s.togglePinSession);
  // 订阅数组而不是 store 上的 `isPinned`：后者是固定引用的闭包，selector 结果
  // 永远不变（Zustand 按 Object.is 比较），置顶后不会重渲染——行上的图标要刷新
  // 页面才出现。重建闭包并让引用随数组变化，memo 的行组件才会更新。
  const pinnedSessions = useUIStateStore((s) => s.pinnedSessions);
  // 置顶工作区：侧栏分组排序与「置顶此工作区」菜单共用同一份状态。
  const pinnedWorkspaceKeys = useUIStateStore((s) => s.pinnedWorkspaces);
  const isPinned = useMemo(() => {
    const pinned = new Set(pinnedSessions);
    return (sessionId: string) => pinned.has(sessionId);
  }, [pinnedSessions]);

  const [teamSearch, setTeamSearch] = useState('');
  const [peekWorkspacePath, setPeekWorkspacePath] = useState<string | null>(null);
  const [compactViewport, setCompactViewport] = useState(isCompactFusionSidebarViewport);
  const sidebarPanelWidth = useUIStateStore((s) => s.sidebarPanelWidth);
  const setSidebarPanelWidth = useUIStateStore((s) => s.setSidebarPanelWidth);
  // 拖拽中的宽度只存在本地 state：拖拽实时生效，松手才写回 store 持久化。
  const [resizingPanelWidth, setResizingPanelWidth] = useState<number | null>(null);
  const panelWidth = resizingPanelWidth ?? sidebarPanelWidth;
  const isResizingPanel = resizingPanelWidth !== null;
  const peekCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const panelContainerRef = useRef<HTMLDivElement>(null);
  const sessionListRef = useRef<HTMLDivElement>(null);
  const selectedSshConnectionId = useUIStateStore((s) => s.selectedSshConnectionId);
  const setSelectedSshConnectionId = useUIStateStore((s) => s.setSelectedSshConnectionId);
  const setActiveSessionWorkspace = useUIStateStore((s) => s.setActiveSessionWorkspace);
  // 当前会话 id：SSH 绑定与头部工作区口径都要用它，必须早于相关回调声明。
  const currentSessionId = location.pathname.split('/chat/')[1]?.split('/')[0] ?? null;

  // 去 useCallback / useMemo 的手写包装：编译器会对函数表达式与派生值自动 memo
  // （引用稳定性与手写等价）。保留手写 memo 会让编译器报
  // 「Existing memoization could not be preserved」而放弃优化整个组件。
  const handleSelectWorkspace = async (path: string) => {
    // 本地目录：连接维度恒为 null。
    addSavedWorkspace({ workspacePath: path, sshConnectionId: null });
    setSelectedWorkspacePath(path);
    setFileTreeRootPath(path);
    // 选中本地目录即清理 SSH 草稿连接，避免头部继续标注「远端」。
    setSelectedSshConnectionId(null);
    // 切换工作区时桌面端保持 Panel 展开，让用户看到新工作区的会话列表；
    // 移动端才收起，避免遮挡内容区。
    if (compactViewport) {
      setLeftSidebarOpen(false);
    }
  };

  /**
   * SSH 远端工作区的落地：远端目录不写入本地文件树根（否则会对`/workspace/*`
   * 发起无效的本地请求），并记录连接 id 供读取身份使用。
   *
   * 已有会话时把绑定同步进网关 + store，否则头部会继续显示旧工作区 ——
   * `selectedWorkspacePath` 只是全局选中值，会话实际绑定由
   * `activeSessionWorkspace` 承载。
   */
  const handleSelectSshWorkspace = async (selection: SshWorkspaceSelection): Promise<void> => {
    const path = selection.path.trim();
    if (!path) {
      return;
    }

    if (currentSessionId) {
      if (!accessToken) {
        throw new Error('未登录，无法绑定远端工作区。');
      }
      await createSshClient(gatewayUrl).bind(accessToken, selection.connectionId, currentSessionId);
      await createSessionsClient(gatewayUrl).updateMetadata(accessToken, currentSessionId, {
        workingDirectory: path,
        sshConnectionId: selection.connectionId,
      });
      setActiveSessionWorkspace(currentSessionId, path, selection.connectionId);
    }

    // 远端目录必须连同连接 id 登记：同名远端目录在其它主机上是另一个工作区，
    // 只按路径登记会让两者的会话在侧栏合并成一组。
    addSavedWorkspace({ workspacePath: path, sshConnectionId: selection.connectionId });
    setSelectedWorkspacePath(path);
    setSelectedSshConnectionId(selection.connectionId);
    setFileTreeRootPath(null);
    if (compactViewport) {
      setLeftSidebarOpen(false);
    }
  };

  /**
   * 「新建工作空间」入口在 SSH 来源下的落地：只登记远端工作区身份并设为全局选中，
   * **不改写当前会话的 SSH / 工作区绑定**。
   *
   * 与 `handleSelectSshWorkspace` 的区别只有一条：那个入口的语义是「把当前会话切到
   * 这个远端工作区」，而新建工作区只是创造一个可供后续会话使用的工作区，不应把
   * 创建前活跃的会话搬过去。
   */
  const handleCreateSshWorkspace = async (selection: SshWorkspaceSelection): Promise<void> => {
    const path = selection.path.trim();
    if (!path) {
      return;
    }

    addSavedWorkspace({ workspacePath: path, sshConnectionId: selection.connectionId });
    setSelectedWorkspacePath(path);
    setSelectedSshConnectionId(selection.connectionId);
    setFileTreeRootPath(null);
    if (compactViewport) {
      setLeftSidebarOpen(false);
    }
  };

  /**
   * 工作区选择弹窗：本地 + SSH 双来源，与 ChatPage 的绑定入口能力一致。
   * 侧栏不消费弹窗自身状态，只需把「选中后怎么落地」交给上面的收口。
   *
   * 接线位置在 `useSessions` 之后：编辑路径的落地收口需要 `fetchSessions` 刷新列表，
   * 而 hook 的返回值又要交给 picker（避免在 hooks 之间形成声明顺序环）。
   */

  const preloadRoute = (path: string) => {
    void preloadRouteModuleByPath(path);
  };

  const {
    sessions,
    groupedSessions,
    groupedSessionTrees,
    sessionTreeGroups,
    sessionCountByWorkspace,
    workspaceSessionIdsByGroupKey,
    isLoadingSessions,
    sessionsError,
    fetchSessions,
    collapsedGroups,
    toggleGroupCollapsed,
    renamingSessionId,
    renameValue,
    setRenameValue,
    hoveredSessionId,
    setHoveredSessionId,
    isDeletingSession,
    hasMoreSessionsFor,
    isLoadingMoreSessionsFor,
    isLoadingMoreSessions,
    loadMoreSessions,
    sessionSearch,
    setSessionSearch,
    newSession,
    startRename,
    commitRename,
    quickDeleteSession,
    quickExportSession,
    exportSessionAsMarkdown,
    exportSessionAsJson,
  } = useSessions();

  // 侧栏「删除工作区」：逐条删除会话（静默）+ 全部成功后才摘除已保存工作区。
  // 逐条删除必须静默：批量场景下逐条弹 toast 会刷满屏幕，结果由 hook 汇总成一条。
  // 不包 `useCallback`：本文件已约定交给 React Compiler 自动 memo（见上方注释）。
  const deleteChatSessionSilently = (sessionId: string) =>
    quickDeleteSession(sessionId, { suppressToast: true });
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
   * 「编辑工作区路径」控制器：选目录 → （有会话时）确认 → 逐条迁移 → 替换登记。
   * 放在 `useSessions` 之后：收尾需要用 `fetchSessions` 刷新列表。
   */
  const {
    pendingWorkspacePathEdit,
    isWorkspaceGroupPathEditing,
    beginWorkspacePathEdit,
    cancelWorkspacePathEdit,
    pickWorkspacePath,
    confirmWorkspacePathEdit,
    cancelPendingWorkspacePathEdit,
  } = useWorkspaceGroupPathEdit({
    migrateSession: (sessionId, target, nextPath) =>
      migrateSessionWorkspaceToPath({
        gatewayUrl,
        token: accessToken,
        sessionId,
        sshConnectionId: target.sshConnectionId,
        nextPath,
      }),
    replaceWorkspace: (from, to) => replaceSavedWorkspace({ from, to }),
    onCompleted: () => {
      void fetchSessions();
      requestSessionListRefresh();
    },
  });

  /**
   * 工作区选择弹窗：本地 + SSH 双来源，与 ChatPage 的绑定入口能力一致。
   *
   * 三种用途各走各的收口：普通选择（绑定当前会话）/ 新建工作区（只登记）/
   * 编辑路径（迁移会话并替换登记）。picker 本身不判断用途，由 `openLocal` 的
   * mode 决定，见 `useWorkspacePickerSources`。
   */
  const {
    openLocal: openWorkspacePicker,
    openSsh: openSshWorkspacePicker,
    localPickerProps,
    sshPickerProps,
  } = useWorkspacePickerSources({
    gatewayUrl,
    token: accessToken,
    initialPath: fileTreeRootPath ?? selectedWorkspacePath ?? undefined,
    initialSshConnectionId: selectedSshConnectionId,
    onSelectLocal: handleSelectWorkspace,
    onSelectSsh: handleSelectSshWorkspace,
    // 新建入口（头部 ＋ / 底部「新建工作空间」）只登记工作区，不改会话绑定。
    onCreateLocal: handleSelectWorkspace,
    onCreateSsh: handleCreateSshWorkspace,
    // 编辑路径入口：调用方负责把组内会话迁过去并替换登记。
    onEditLocal: (path) => pickWorkspacePath(path),
    onEditSsh: (selection) => pickWorkspacePath(selection.path),
    // 选择器被取消 / 关闭时清掉待选目标：否则下一次普通选目录会被误判成编辑。
    onDismiss: cancelWorkspacePathEdit,
  });

  const {
    workspaceGroups: teamWorkspaceGroups,
    loading: teamLoading,
    error: teamError,
    refresh: refreshTeamSessions,
  } = useTeamSidebarSessions();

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

  const isTeamRoute = location.pathname.startsWith('/team');

  // ---- 面板头部的工作区身份 -------------------------------------------------
  // 口径必须与 ChatPage 的 effectiveWorkingDirectory 一致「会话优先、草稿回落」：
  // 已有会话时，权威来源是 useWorkspace 解析后写进 store 的 activeSessionWorkspace，
  // 它在「切会话 / 改会话绑定 / 会话继承父会话工作区」时都会更新，
  // 但从!== 写 selectedWorkspacePath——只盯后者正是「切换后标题仍是旧工作区」的根因。
  // 解析尚未落定时取null（而不是回落旧值），避免闪回上一个工作区造成误导。
  const activeSessionWorkspace = useUIStateStore((s) => s.activeSessionWorkspace);
  const activeSessionWorkspaceForCurrent =
    currentSessionId !== null && activeSessionWorkspace?.sessionId === currentSessionId
      ? activeSessionWorkspace
      : null;
  const headerWorkspacePath = currentSessionId
    ? (activeSessionWorkspaceForCurrent?.path ?? null)
    : selectedWorkspacePath;
  // 会话已切换但工作区还没解析落定：这中间态既不能闪回上一个工作区，也不能谎称
  // 「未选择工作区」，因此单列一态（与主区文件树的宽限期同源）。
  const isWorkspaceHeaderPending =
    currentSessionId !== null && activeSessionWorkspaceForCurrent === null;

  // 展示名走共享的订阅式解析器：别名写入会广播事件，因此分组头右键重命名 /
  // 会话管理页 / 标题栏任一入口改名后，头部立刻同步，不需要刷新页面。
  const resolveDisplayName = useWorkspaceDisplayName();
  const workspaceDisplayName = resolveDisplayName(headerWorkspacePath);
  const hasWorkspace = Boolean(headerWorkspacePath);

  const handleWorkspaceAliasChange = (newAlias: string): void => {
    // 写空串即清除别名，展示名回落到路径末段；path 为空时写入是 no-op。
    // 落点是「头部正在展示的那个工作区」，否则改的是另一个工作区的别名。
    renameWorkspaceDisplay(headerWorkspacePath, newAlias);
  };

  // 头部两行的分工：标题行给人看的名字（别名优先），第二行给机器路径。
  // 未设置别名时标题本身就是路径末段，第二行只保留父级链，避免两行重复同一段文字；
  // 设了别名才需要把末段补回路径里，保证「名字 ↔ 位置」仍可对照。
  const hasCustomWorkspaceName = readWorkspaceAlias(headerWorkspacePath) !== '';
  const workspacePathLabel = headerWorkspacePath
    ? formatWorkspacePathLabel(headerWorkspacePath, {
        includeBasename: hasCustomWorkspaceName,
      })
    : '';

  const workspaceTitleText = isWorkspaceHeaderPending
    ? '正在解析工作区…'
    : hasWorkspace
      ? workspaceDisplayName
      : '未选择工作区';
  // 未落定 / 未选择工作区时不渲染副行：此时标题行已经说明了状态，
  // 再补一句引导文案只会重复，而且路径行已回到纯展示职责。
  const workspaceSubtitleText = hasWorkspace ? workspacePathLabel || '本机文件系统根目录' : '';

  const storedActiveTeamSessionId = useUIStateStore((s) => s.activeTeamSessionId);
  const activeTeamSessionId = isTeamRoute ? storedActiveTeamSessionId : null;
  const activeSessionId = currentSessionId ?? activeTeamSessionId;
  useScrollActiveSessionIntoView(sessionListRef, activeSessionId);
  const expanded = leftSidebarOpen && !compactViewport;
  const isSearchingSessions = sessionSearch.trim().length > 0;
  const contentSearch = useSessionContentSearch(isTeamRoute ? '' : sessionSearch);
  const contentMatchedSessionIds = contentSearch.matchedSessionIds;
  // 搜索态：标题命中 ∪ 消息内容命中；非搜索态直接使用全量会话树。
  const normalizedQuery = sessionSearch.trim().toLowerCase();
  const searchedSessionTreeGroups = isSearchingSessions
    ? filterSessionTreeGroupsByMatcher(
        sessionTreeGroups,
        (session) =>
          (session.title ?? session.id).toLowerCase().includes(normalizedQuery) ||
          contentMatchedSessionIds.has(session.id),
      ).filter((group) => group.sessions.length > 0)
    : sessionTreeGroups;
  const chatGroups = buildFusionChatGroups({
    groupedSessions,
    groupedSessionTrees: searchedSessionTreeGroups,
    sessionCountByWorkspace,
    isSearching: isSearchingSessions,
    pinnedWorkspaceKeys,
  });
  const chatSessionNodes = chatGroups.flatMap((group) => group.roots);
  const peekGroupKey = getWorkspaceGroupKey(peekWorkspacePath);
  const peekTreeGroup = searchedSessionTreeGroups.find(
    (group) => getWorkspaceGroupKey(group.workspacePath) === peekGroupKey,
  );
  const peekSessionNodes = peekTreeGroup?.roots ?? chatSessionNodes;

  // 团队搜索沿用原口径：`trim` 只用于判空，匹配串保留未 trim 的小写原值。
  const isTeamSearchActive = teamSearch.trim().length > 0;
  const teamSearchQuery = teamSearch.toLowerCase();
  const filteredTeamGroups = isTeamSearchActive
    ? teamWorkspaceGroups
        .map((wg) => ({
          ...wg,
          sessions: wg.sessions.filter((s) => s.title.toLowerCase().includes(teamSearchQuery)),
        }))
        .filter((wg) => wg.label.toLowerCase().includes(teamSearchQuery) || wg.sessions.length > 0)
    : teamWorkspaceGroups;

  const preloadChatRoute = (sessionIdToPreload: string) => {
    void preloadRouteModuleByPath(`/chat/${sessionIdToPreload}`);
  };

  const openChatSession = (sessionIdToOpen: string) => {
    preloadChatRoute(sessionIdToOpen);
    // 手机端的抽屉是**模态**的：点选会话后必须收起，否则它会继续盖住刚切换到的会话，
    // 用户还得多点一次遮罩才能看到内容——这正是「手机上不好切换会话」的体感来源。
    // 桌面端的 Panel 是行内占位、不是模态，保持不变（由用户主动点收起按钮）。
    if (compactViewport) {
      setLeftSidebarOpen(false);
    }
    void navigate(`/chat/${sessionIdToOpen}`);
  };

  const handleNewTask = () => {
    preloadRoute('/chat');
    // 统一走 newSession：工作区按「点击来源」解析（当前会话 → 全局选中值），
    // 并保证草稿标签 / 路由落点与其它新建入口一致。
    void newSession();
  };

  const handleNewTeamWorkspace = () => {
    preloadRoute('/team');
    triggerTeamNewWorkspace();
    void navigate('/team?action=newWorkspace');
  };
  const clearPeekCloseTimer = () => {
    if (peekCloseTimerRef.current) {
      clearTimeout(peekCloseTimerRef.current);
      peekCloseTimerRef.current = null;
    }
  };
  const scheduleCloseProjectPeek = () => {
    clearPeekCloseTimer();
    peekCloseTimerRef.current = setTimeout(() => {
      setPeekWorkspacePath(null);
      peekCloseTimerRef.current = null;
    }, PEEK_CLOSE_DELAY_MS);
  };
  const handlePeekSelectSession = (sessionId: string) => {
    setPeekWorkspacePath(null);
    openChatSession(sessionId);
  };
  // ─── Chat 会话右键菜单状态 ───
  const [chatContextMenu, setChatContextMenu] = useState<{
    sessionId: string;
    x: number;
    y: number;
  } | null>(null);

  const handleSessionContextMenu = (sessionId: string, x: number, y: number) => {
    setChatContextMenu({ sessionId, x, y });
  };

  const handleNewTeamSession = (workspaceId: string) => {
    preloadRoute('/team');
    triggerTeamNewSession(workspaceId);
    void navigate(`/team/${workspaceId}`);
  };

  const handleTeamSelectSession = (workspaceId: string, sessionId: string) => {
    preloadRoute('/team');
    triggerTeamSelectSession(workspaceId, sessionId);
    void navigate(buildTeamSessionRoute(workspaceId, sessionId));
  };

  const handlePointerPositionChange = (_position: { x: number; y: number } | null) => undefined;

  const handlePanelWidthChange = (width: number) => {
    setResizingPanelWidth(width);
  };

  const handlePanelWidthCommit = (width: number) => {
    setResizingPanelWidth(null);
    setSidebarPanelWidth(width);
  };

  // 会话列表键盘导航：↑ / ↓ 在会话行之间移动焦点，Enter 由行自身处理打开。
  const handleSessionListKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') {
      return;
    }

    const activeElement = document.activeElement;
    if (activeElement instanceof HTMLElement && activeElement.closest('input, textarea')) {
      return;
    }

    const rows = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[data-session-id]'));
    if (rows.length === 0) {
      return;
    }

    const currentIndex = rows.findIndex(
      (row) => row === activeElement || row.contains(activeElement),
    );
    const nextIndex =
      event.key === 'ArrowDown'
        ? currentIndex < 0
          ? 0
          : Math.min(currentIndex + 1, rows.length - 1)
        : currentIndex < 0
          ? rows.length - 1
          : Math.max(currentIndex - 1, 0);
    const nextRow = rows[nextIndex];
    if (!nextRow) {
      return;
    }

    event.preventDefault();
    nextRow.focus();
  };

  const chatRowHandlers: FusionChatSessionRowHandlers = {
    activeSessionId: currentSessionId,
    commitRename,
    contentMatchedSessionIds,
    hoveredSessionId,
    isDeletingSession,
    isPinned,
    onHoveredSessionChange: setHoveredSessionId,
    onOpenContextMenu: handleSessionContextMenu,
    onPointerPositionChange: handlePointerPositionChange,
    openChatSession,
    preloadChatRoute,
    quickDeleteSession,
    quickExportSession,
    renameValue,
    renamingSessionId,
    searchQuery: isSearchingSessions ? sessionSearch : '',
    setRenameValue,
    startRename,
  };

  // 清理定时器不依赖回调身份：把清理逻辑内联，避免「去包装后回调每帧换身份 →
  // 该 effect 每次重渲染都重跑 cleanup → 顺带清掉刚设的 peek 关闭计时器」。
  useEffect(() => {
    return () => {
      if (peekCloseTimerRef.current) {
        clearTimeout(peekCloseTimerRef.current);
        peekCloseTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }

    const viewportQuery = window.matchMedia(MEDIA.compactMobile);
    const updateCompactViewport = () => setCompactViewport(viewportQuery.matches);

    updateCompactViewport();
    viewportQuery.addEventListener('change', updateCompactViewport);

    return () => {
      viewportQuery.removeEventListener('change', updateCompactViewport);
    };
  }, []);

  useEffect(() => {
    if (compactViewport) {
      setPeekWorkspacePath(null);
    }
  }, [compactViewport]);

  /**
   * 手机端抽屉与桌面「侧栏面板展开」是**两种语义**：桌面默认展开是有意的
   * （Rail + Panel 常驻占位），而抽屉是模态的——沿用桌面持久化下来的 true 会
   * 让手机一进页面就被抽屉盖住对话区，用户第一反应就是「怎么一直挡着」。
   *
   * 因此进入紧凑视口时强制收起一次。ref 守卫保证只在本次挂载内跑一次：
   * 用户之后手动打开（或从 /settings 等页面回来）不会被反复抢走。
   */
  const mobileSidebarAutoCollapsedRef = useRef(false);
  useEffect(() => {
    if (!compactViewport || mobileSidebarAutoCollapsedRef.current) {
      return;
    }
    mobileSidebarAutoCollapsedRef.current = true;
    setLeftSidebarOpen(false);
  }, [compactViewport, setLeftSidebarOpen]);

  // Panel 收起(expanded: true → false)时，如果焦点还留在 Panel 内部
  // (例如刚点击的会话行)，需要主动挪走。Panel 收起后会被打上
  // aria-hidden="true"，若焦点元素仍是其后代，浏览器会报
  // "Blocked aria-hidden on an element because its descendant retained
  // focus" 并强制把焦点丢到 document.body，打断键盘用户后续的 Tab 导航。
  useEffect(() => {
    if (expanded || compactViewport) {
      return;
    }
    const activeElement = document.activeElement;
    if (
      activeElement instanceof HTMLElement &&
      panelContainerRef.current?.contains(activeElement)
    ) {
      activeElement.blur();
    }
  }, [expanded, compactViewport]);

  // 仅在移动端/紧凑视口下收起 Panel（桌面端点击 section 标题或工作区头像时面板应保持展开）
  const closeCompactSidebar = () => {
    if (compactViewport) {
      setLeftSidebarOpen(false);
    }
  };

  const mobileDrawerOpen = compactViewport && leftSidebarOpen;
  /**
   * 面板头部图标按钮：桌面的 26px 在手机上点不中（「＋ 新建工作空间」尤其关键），
   * 紧凑视口统一放大到 34px。
   */
  const headerIconButtonStyle: CSSProperties = compactViewport
    ? { ...PANEL_ICON_BUTTON_STYLE, width: 34, height: 34 }
    : PANEL_ICON_BUTTON_STYLE;
  /** 抽屉底部的「新建会话」是手机端最常用的入口，抬高到 44px 触摸高度。 */
  const newSessionButtonStyle: CSSProperties = compactViewport
    ? { ...NEW_SESSION_BTN_STYLE, padding: '13px 12px', fontSize: 13 }
    : NEW_SESSION_BTN_STYLE;
  const panelContent = (
    <>
      {/* 项目名 + 路径 + 菜单 / 团队专属 Header */}
      <div style={PANEL_HEADER_STYLE}>
        {isTeamRoute ? (
          <>
            <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0, gap: 1 }}>
              <span style={PANEL_TITLE_STYLE}>团队空间</span>
              {/* 行高固定 ⇒ 高度不再随文案长短变化，头部保持恒定 */}
              <span style={PANEL_SUBTITLE_STYLE}>
                {teamLoading ? '加载中…' : `${teamWorkspaceGroups.length} 个工作空间`}
              </span>
            </div>
            <div style={PANEL_HEADER_ACTIONS_STYLE}>
              <button
                type="button"
                className="sidebar-icon-button"
                title="新建工作空间"
                aria-label="新建工作空间"
                onClick={handleNewTeamWorkspace}
                style={headerIconButtonStyle}
              >
                <svg
                  aria-hidden="true"
                  width="16"
                  height="16"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.75"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <line x1="12" y1="5" x2="12" y2="19" />
                  <line x1="5" y1="12" x2="19" y2="12" />
                </svg>
              </button>
              {!compactViewport && (
                <button
                  type="button"
                  className="sidebar-icon-button"
                  title="收起面板"
                  aria-label="收起面板"
                  onClick={() => setLeftSidebarOpen(false)}
                  style={headerIconButtonStyle}
                >
                  <svg
                    aria-hidden="true"
                    width="15"
                    height="15"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <line x1="18" y1="6" x2="6" y2="18" />
                    <line x1="6" y1="6" x2="18" y2="18" />
                  </svg>
                </button>
              )}
            </div>
          </>
        ) : (
          <>
            <div
              style={{ display: 'flex', flexDirection: 'column', minWidth: 0, gap: 1 }}
              title={
                isWorkspaceHeaderPending
                  ? undefined
                  : `${headerWorkspacePath ?? ''} · 双击名称可重命名`
              }
            >
              <InlineEditor
                value={workspaceTitleText}
                label="项目名称"
                emptyFallback={basename(headerWorkspacePath)}
                onSave={handleWorkspaceAliasChange}
                disabled={isWorkspaceHeaderPending}
                style={{ ...PANEL_TITLE_STYLE, width: '100%' }}
                buttonStyle={{ ...PANEL_TITLE_STYLE, padding: '1px 2px' }}
                // 展示态锁死高度：内联样式会压掉 shared-ui 默认的 `padding: 2px 4px`，
                // 让标题行严格等于 17px，头部高度才能在任意工作区名/解析态下保持不变。
                displayStyle={{ height: PANEL_TITLE_LINE_HEIGHT, padding: 0, lineHeight: '17px' }}
                inputStyle={{ fontSize: 13, fontWeight: 800 }}
              />
              {/* 副行是纯展示：切换/新建工作区的动作统一由右侧 ＋ 按钮触发，
                  两处都挂同一个 picker 会让「哪里能点」变得不可预期。

                  行高与高度固定（不写 `? :` 条件渲染）：此前「未选择工作区 / 正在解析」
                  不渲染副行，切会话时头部会在 1 行 / 2 行之间来回跳，把下面的会话列表
                  整列推上推下。缺失路径时渲染 `\u00a0` 占位，保证行数恒定。 */}
              <span style={PANEL_PATH_STYLE}>{workspaceSubtitleText || '\u00a0'}</span>
            </div>
            <div style={PANEL_HEADER_ACTIONS_STYLE}>
              {/* 手机档补一个**明确的**切换工作区入口：头部标题是「双击重命名」语义，
                  ＋ 是「新建工作空间」语义，两者都不是「切到另一个工作区」——
                  抽屉里没有这个按钮时，用户只能靠猜。桌面端不加：那里标题与路径
                  常驻可见，且分组列表本身就能点。 */}
              {compactViewport ? (
                <button
                  type="button"
                  className="sidebar-icon-button"
                  title="切换工作区"
                  aria-label="切换工作区"
                  onClick={() => openWorkspacePicker()}
                  style={headerIconButtonStyle}
                >
                  <svg
                    aria-hidden="true"
                    width="16"
                    height="16"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.75"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <polyline points="17 1 21 5 17 9" />
                    <path d="M3 11V9a4 4 0 0 1 4-4h14" />
                    <polyline points="7 23 3 19 7 15" />
                    <path d="M21 13v2a4 4 0 0 1-4 4H3" />
                  </svg>
                </button>
              ) : null}
              <button
                type="button"
                className="sidebar-icon-button"
                title="新建工作空间"
                aria-label="新建工作空间"
                onClick={() => openWorkspacePicker('create')}
                style={headerIconButtonStyle}
              >
                <svg
                  aria-hidden="true"
                  width="16"
                  height="16"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.75"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <line x1="12" y1="5" x2="12" y2="19" />
                  <line x1="5" y1="12" x2="19" y2="12" />
                </svg>
              </button>
              {!compactViewport && (
                <button
                  type="button"
                  className="sidebar-icon-button"
                  title="收起面板"
                  aria-label="收起面板"
                  onClick={() => setLeftSidebarOpen(false)}
                  style={headerIconButtonStyle}
                >
                  <svg
                    aria-hidden="true"
                    width="15"
                    height="15"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <line x1="18" y1="6" x2="6" y2="18" />
                    <line x1="6" y1="6" x2="18" y2="18" />
                  </svg>
                </button>
              )}
            </div>
          </>
        )}
      </div>

      {/* 搜索 + 会话列表 */}
      <div
        style={{
          flex: 1,
          minHeight: 0,
          overflow: 'hidden',
          display: 'flex',
          flexDirection: 'column',
        }}
      >
        <div style={{ padding: '6px 8px', flexShrink: 0, position: 'relative' }}>
          <input
            type="text"
            placeholder={isTeamRoute ? '搜索工作空间…' : '搜索会话…'}
            value={isTeamRoute ? teamSearch : sessionSearch}
            onChange={(e) =>
              isTeamRoute ? setTeamSearch(e.target.value) : setSessionSearch(e.target.value)
            }
            style={SEARCH_STYLE}
          />
          {(isTeamRoute ? teamSearch : sessionSearch).length > 0 ? (
            <button
              type="button"
              className="sidebar-search-clear"
              aria-label="清除搜索"
              title="清除搜索"
              onClick={() => (isTeamRoute ? setTeamSearch('') : setSessionSearch(''))}
            >
              <svg
                aria-hidden="true"
                width="12"
                height="12"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <line x1="18" y1="6" x2="6" y2="18" />
                <line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
          ) : null}
        </div>

        <div
          ref={sessionListRef}
          onKeyDown={handleSessionListKeyDown}
          style={{
            flexGrow: 1,
            flexShrink: 1,
            flexBasis: '0%',
            minHeight: 0,
            overflowY: 'auto',
            overflowX: 'hidden',
            padding: '4px 6px',
            display: 'flex',
            flexDirection: 'column',
            gap: 0,
          }}
        >
          {/* Team 路由：只显示团队会话 */}
          {isTeamRoute ? (
            <>
              {teamError ? (
                <FusionSidebarListState
                  title={teamError}
                  hint="网络恢复后可以重试"
                  actionLabel="重试"
                  onAction={refreshTeamSessions}
                />
              ) : null}
              {teamLoading && !teamError && teamWorkspaceGroups.length === 0 ? (
                <FusionSidebarSkeleton />
              ) : null}
              {!teamLoading && !teamError && teamWorkspaceGroups.length === 0 ? (
                <FusionSidebarListState
                  title="暂无团队工作空间"
                  hint="新建工作空间后即可开始协作"
                />
              ) : null}
              {!teamLoading &&
              !teamError &&
              teamWorkspaceGroups.length > 0 &&
              filteredTeamGroups.length === 0 ? (
                <FusionSidebarListState title="无匹配结果" hint="换个关键词试试" />
              ) : null}
              {filteredTeamGroups.map((wg) => (
                <FusionSidebarTeamGroupSection
                  key={wg.id}
                  group={wg}
                  activeTeamSessionId={activeTeamSessionId}
                  preloadRoute={preloadRoute}
                  navigate={navigate}
                  onSelectSession={handleTeamSelectSession}
                  onSessionContextMenu={handleTeamSessionContextMenu}
                  renamingSessionId={teamRenamingSessionId}
                  renameValue={teamRenameValue}
                  onRenameChange={setTeamRenameValue}
                  onRenameCommit={(id) => void handleTeamRenameCommit(id)}
                  onStartRename={handleTeamRename}
                  onWorkspaceContextMenu={handleTeamWorkspaceContextMenu}
                  workspaceRenamingId={teamWorkspaceRenamingId}
                  workspaceRenameValue={teamWorkspaceRenameValue}
                  onWorkspaceRenameChange={setTeamWorkspaceRenameValue}
                  onWorkspaceRenameCommit={(id) => void handleTeamWorkspaceRenameCommit(id)}
                  onNewSession={handleNewTeamSession}
                  onTogglePause={handleTeamTogglePause}
                  onDelete={handleTeamDelete}
                />
              ))}
            </>
          ) : (
            <>
              {/* Chat 路由：按工作区分组显示 Chat 会话 */}
              {sessionsError ? (
                <FusionSidebarListState
                  title={sessionsError}
                  hint="网络恢复后可以重试"
                  actionLabel="重试"
                  onAction={() => void fetchSessions()}
                />
              ) : null}
              {isLoadingSessions && !sessionsError && chatGroups.length === 0 ? (
                <FusionSidebarSkeleton />
              ) : null}
              {!isLoadingSessions && !sessionsError && chatGroups.length === 0 ? (
                isSearchingSessions ? (
                  <FusionSidebarListState title="无匹配会话" hint="换个关键词试试" />
                ) : (
                  <FusionSidebarListState
                    title="暂无会话"
                    hint="新建一个会话开始工作"
                    actionLabel="立即新建"
                    onAction={handleNewTask}
                  />
                )
              ) : null}
              <FusionSidebarChatGroupSection
                groups={chatGroups}
                collapsedGroups={collapsedGroups}
                isSearching={isSearchingSessions}
                toggleGroupCollapsed={toggleGroupCollapsed}
                onCreateSession={(workspacePath, sshConnectionId) =>
                  void newSession(workspacePath, sshConnectionId)
                }
                rowHandlers={chatRowHandlers}
                workspaceSessionIdsByGroupKey={workspaceSessionIdsByGroupKey}
                pendingWorkspaceDeletion={pendingWorkspaceDeletion}
                workspaceDeletionSubmitting={
                  pendingWorkspaceDeletion
                    ? isWorkspaceGroupDeleting(pendingWorkspaceDeletion.groupKey)
                    : false
                }
                onRequestWorkspaceDeletion={requestWorkspaceGroupDeletion}
                onRequestWorkspacePathEdit={(target) => {
                  beginWorkspacePathEdit(target);
                  // 分组属于远端时用 SSH 选择器（远端路径不受本地 roots 校验），
                  // 否则用本地目录选择器；两者都从当前路径开始浏览。
                  if (target.sshConnectionId) {
                    openSshWorkspacePicker('edit', { initialPath: target.workspacePath });
                  } else {
                    openWorkspacePicker('edit', { initialPath: target.workspacePath });
                  }
                }}
                onCancelWorkspaceDeletion={cancelWorkspaceGroupDeletion}
                onConfirmWorkspaceDeletion={confirmWorkspaceGroupDeletion}
                hasMoreSessionsFor={hasMoreSessionsFor}
                isLoadingMoreSessionsFor={isLoadingMoreSessionsFor}
                isLoadingMoreSessions={isLoadingMoreSessions}
                onLoadMoreSessions={(scope) => void loadMoreSessions(scope)}
              />
            </>
          )}
        </div>
      </div>

      {/*新建会话（团队路由的新建工作空间入口已在头部，底部不再重复） */}
      {!isTeamRoute ? (
        <button
          type="button"
          className="sidebar-primary-action"
          onClick={handleNewTask}
          style={newSessionButtonStyle}
        >
          <svg
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <line x1="12" y1="5" x2="12" y2="19" />
            <line x1="5" y1="12" x2="19" y2="12" />
          </svg>
          新建会话
        </button>
      ) : null}
    </>
  );

  return (
    // <aside> 提供 complementary landmark：侧栏内容（Rail + 会话面板）此前全在
    // div 里，axe 会把「会话列表加载失败」这类文案判成「内容不在 landmark 内」。
    <aside
      className="fusion-sidebar"
      data-compact-viewport={compactViewport ? 'true' : 'false'}
      style={{
        ...CONTAINER_STYLE,
        ...(compactViewport ? { width: 0 } : {}),
      }}
    >
      {!compactViewport ? (
        <SidebarRailV2
          accessToken={accessToken}
          gatewayUrl={gatewayUrl}
          theme={theme}
          onToggleTheme={onToggleTheme}
          onLogout={onLogout}
          pendingPermissionIndicator={pendingPermissionIndicator}
        />
      ) : null}

      {!compactViewport && !expanded && peekWorkspacePath ? (
        <FusionSidebarPeek
          activeSessionId={currentSessionId}
          nodes={peekSessionNodes}
          onCreateSession={() => void newSession(peekWorkspacePath)}
          onMouseEnter={clearPeekCloseTimer}
          onMouseLeave={scheduleCloseProjectPeek}
          onSelectSession={handlePeekSelectSession}
          onOpenFullList={() => {
            // 预览只放前 8 条：剩余会话由完整侧栏承接（面板里有「显示更早」按钮）。
            setPeekWorkspacePath(null);
            setLeftSidebarOpen(true);
          }}
          width={panelWidth}
          workspacePath={peekWorkspacePath}
        />
      ) : null}

      {/* Panel */}
      {!compactViewport ? (
        <>
          <div
            ref={panelContainerRef}
            data-fusion-sidebar-panel="true"
            style={{
              ...PANEL_STYLE,
              width: expanded ? panelWidth : 0,
              // 拖拽期间禁用宽度过渡，保证跟手
              transition: isResizingPanel ? 'none' : PANEL_STYLE.transition,
            }}
            aria-hidden={expanded ? undefined : true}
          >
            {panelContent}
          </div>
          {expanded ? (
            <div
              style={{
                position: 'absolute',
                top: 0,
                bottom: 0,
                left: RAIL_WIDTH + panelWidth,
                width: 0,
                zIndex: 5,
              }}
            >
              <ResizeHandle
                width={panelWidth}
                bounds={SIDEBAR_PANEL_WIDTH_BOUNDS}
                clamp={clampSidebarPanelWidth}
                ariaLabel="调整会话侧栏宽度"
                onWidthChange={handlePanelWidthChange}
                onWidthCommit={handlePanelWidthCommit}
              />
            </div>
          ) : null}
        </>
      ) : mobileDrawerOpen ? (
        /**
         * **必须 portal 到 document.body，不能就地渲染在 `<aside class="fusion-sidebar">` 里**。
         *
         * 那个根 aside 在紧凑视口下是 `width: 0` + `overflow: hidden`，并且
         * `.layout-switch-wrapper > *:nth-child(1)` 还给它挂了 `animation:
         * layout-titlebar-slide-down ... both`。带 transform 动画的祖先会成为
         * `position: fixed` 后代的包含块 —— 抽屉被裁进这个 0 宽容器里，**整块不可见**。
         * 现场反馈：「点展开会话列表没反应 / 融合布局打不开会话列表」——`leftSidebarOpen`
         * 确实翻成 true 了（classic 布局同一个 store 能打开就是证据），只是抽屉被裁掉。
         * portal 之后它脱离 aside 的 overflow/transform，直接挂在 body 下，和 classic 的
         * `AppSidebar` 抽屉（`<nav>` 直接挂 LayoutClassic 根下）同层级。
         */
        createPortal(
          <div role="dialog" aria-modal="true" aria-label="会话侧栏" style={MOBILE_BACKDROP_STYLE}>
            <button
              type="button"
              aria-label="关闭会话侧栏"
              style={MOBILE_CLOSE_LAYER_STYLE}
              onClick={closeCompactSidebar}
            />
            <aside style={MOBILE_DRAWER_STYLE}>
              {/* 手机端 Rail 不渲染，模式切换与全局导航在这里补齐（与桌面 Rail 同源）。
                  只放在抽屉内容里、不放进 panelContent：桌面端由 Rail 常驻承担，
                  在 Panel 里再放一份会出现两套入口。 */}
              <FusionMobileDrawerNav />
              {panelContent}
            </aside>
          </div>,
          document.body,
        )
      ) : null}

      {createPortal(
        <>
          <WorkspacePickerModal {...localPickerProps} />
          <SshWorkspacePickerModal {...sshPickerProps} />
        </>,
        document.body,
      )}

      {/* 编辑工作区路径确认弹窗：展示旧 → 新路径与将迁移的会话数 */}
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

      {/* Chat 会话右键菜单 Portal */}
      {chatContextMenu &&
        createPortal(
          (() => {
            const ctxSession = sessions.find((s) => s.id === chatContextMenu.sessionId);
            return (
              <SessionContextMenu
                sessionId={chatContextMenu.sessionId}
                sessionTitle={ctxSession?.title ?? null}
                x={chatContextMenu.x}
                y={chatContextMenu.y}
                isPinned={isPinned(chatContextMenu.sessionId)}
                hasMessages
                onClose={() => setChatContextMenu(null)}
                onRename={() => {
                  if (ctxSession) startRename(ctxSession);
                  setChatContextMenu(null);
                }}
                onExportMarkdown={() => exportSessionAsMarkdown(chatContextMenu.sessionId)}
                onExportJson={() => exportSessionAsJson(chatContextMenu.sessionId)}
                onClearMessages={() => setChatContextMenu(null)}
                onPin={() => togglePinSession(chatContextMenu.sessionId)}
                onDelete={() => {
                  void quickDeleteSession(chatContextMenu.sessionId);
                  setChatContextMenu(null);
                }}
              />
            );
          })(),
          document.body,
        )}

      {/* 团队会话右键菜单 Portal */}
      {teamContextMenu &&
        createPortal(
          <TeamSessionContextMenu
            sessionId={teamContextMenu.session.id}
            sessionTitle={teamContextMenu.session.title}
            x={teamContextMenu.x}
            y={teamContextMenu.y}
            stateStatus={teamContextMenu.session.stateStatus}
            isRenaming={teamRenamingSessionId === teamContextMenu.session.id}
            isDeleting={teamDeletingSessionId === teamContextMenu.session.id}
            onClose={closeTeamSessionMenu}
            onRename={() => handleTeamRename(teamContextMenu.session)}
            onTogglePause={() =>
              void handleTeamTogglePause(
                teamContextMenu.session.id,
                teamContextMenu.session.stateStatus,
              )
            }
            onCopyId={() => handleTeamCopyId(teamContextMenu.session.id)}
            onDelete={() => void handleTeamDelete(teamContextMenu.session.id)}
          />,
          document.body,
        )}

      {/* 团队工作区右键菜单 Portal */}
      {teamWorkspaceContextMenu &&
        createPortal(
          <TeamWorkspaceContextMenu
            workspaceId={teamWorkspaceContextMenu.workspace.id}
            workspaceName={teamWorkspaceContextMenu.workspace.name}
            x={teamWorkspaceContextMenu.x}
            y={teamWorkspaceContextMenu.y}
            isRenaming={teamWorkspaceRenamingId === teamWorkspaceContextMenu.workspace.id}
            isDeleting={teamWorkspaceDeletingId === teamWorkspaceContextMenu.workspace.id}
            isUnbound={teamWorkspaceContextMenu.workspace.id === '__unbound__'}
            onClose={closeTeamWorkspaceMenu}
            onRename={() => handleTeamWorkspaceRename(teamWorkspaceContextMenu.workspace)}
            onCopyId={() => handleTeamWorkspaceCopyId(teamWorkspaceContextMenu.workspace.id)}
            onDelete={() => void handleTeamWorkspaceDelete(teamWorkspaceContextMenu.workspace.id)}
          />,
          document.body,
        )}
    </aside>
  );
}
