/**
 * FusionSidebarChatGroupSection — 融合侧栏 Chat 会话分组列表。
 *
 * 由 FusionSidebar 主文件拆出：渲染工作区分组标题（可折叠、含计数与
 * 新建会话入口）以及组内会话行。
 *
 * 置顶不改分组结构：置顶会话仍留在它所属的工作区里，只是排在组内最前面
 * （排序由 `groupSessionsByWorkspace` 的 `pinnedSessionIds` 完成）。因此这里
 * 没有「置顶分区」这一特殊分组——每个分组标题都是真实工作区，都能新建会话。
 *
 * 分组标题额外承载两项工作区元信息：用户自定义名称（别名）与 SSH 远程标识——
 * 远端目录与同名本地目录仅靠路径无法区分，必须在标题上显式标注来源。
 */

import {
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { SessionSidebarSessionRow } from '../sidebar/SessionSidebarSessionRow.js';
import type { Session, SessionLoadMoreScope } from '../../../hooks/workspace/useSessions.js';
import { useSshConnectionLabels } from '../../../hooks/workspace/useSshConnectionLabels.js';
import {
  renameWorkspaceDisplay,
  useWorkspaceDisplayName,
} from '../../../hooks/workspace/useWorkspaceAlias.js';
import { readWorkspaceAlias } from '../../../utils/workspace-alias.js';
import { useUIStateStore } from '../../../stores/ui/uiState.js';
import {
  isWorkspaceGroupCollapsed,
  resolveWorkspaceGroupDisplayName,
} from '../../../utils/session/session-grouping.js';
import WorkspaceGroupMenu from '../workspace/WorkspaceGroupMenu.js';
import { WorkspaceDeleteConfirmDialog } from '../workspace/WorkspaceDeleteConfirmDialog.js';
import { WorkspaceRenameDialog } from '../workspace/WorkspaceRenameDialog.js';
import { WorkspaceSshBadge } from '../workspace/WorkspaceSshBadge.js';
import {
  isUnboundWorkspaceGroup,
  type WorkspaceGroupDeletionTarget,
} from '../workspace/workspace-group-deletion.js';
import type { WorkspaceGroupPathEditTarget } from '../workspace/workspace-group-path-edit.js';
import { countRunningSessions, type FusionChatGroupRow } from './fusion-sidebar-session-groups.js';
import { SessionOlderToggle } from '../sidebar/SessionOlderToggle.js';
import { SessionLoadMoreToggle } from '../sidebar/SessionLoadMoreToggle.js';
import { useSessionRecencyTrim } from '../sidebar/use-session-recency-trim.js';
import { toast } from '../../common/feedback/ToastNotification.js';
import { MEDIA } from '../../../styles/breakpoints.js';
import { useMediaQuery } from '../../../styles/use-media-query.js';

/**
 * 分组头长按：500ms / 8px 容差，与 `BaseSessionRow` 的会话行保持一致。
 *
 * 移动端没有右键，分组头如果不支持长按，「重命名 / 删除工作区 / 编辑工作区路径」
 * 这三个动作在手机上就永远打不开（会话行有长按，分组头一直缺）。
 */
const GROUP_LONG_PRESS_DELAY_MS = 500;
const GROUP_LONG_PRESS_MOVE_TOLERANCE_PX = 8;

/**
 * 分组头 SSH 徽标的宽度上限。
 *
 * 侧栏可缩到 244px：减去内边距 / 箭头 / 文件夹图标 / 两个计数后，标题与徽标
 * 共享不到 200px。徽标占默认 160px 会把工作区名压成省略号，所以侧栏让它先让位
 * （显示成 `SSH · 别名` 的截断形态，完整连接名与端点仍在悬浮提示里）。
 */
const GROUP_SSH_BADGE_MAX_WIDTH = 120;

/**
 * 手机抽屉（≤640px）的徽标宽度上限。
 *
 * 抽屉近乎全宽，不受桌面 244px 侧栏的挤压，别名可以多留一点；仍然设上限是为了
 * 给工作区名留出可读宽度（长别名优先截断）。
 */
const MOBILE_GROUP_SSH_BADGE_MAX_WIDTH = 160;

/** 会话行共享回调：由主组件一次性构造，避免逐行透传。 */
export interface FusionChatSessionRowHandlers {
  activeSessionId: string | null;
  commitRename: (sessionId: string) => Promise<void>;
  /** 命中消息内容的会话 ID：用于在行内标记「内容命中」 */
  contentMatchedSessionIds: ReadonlySet<string>;
  hoveredSessionId: string | null;
  isDeletingSession: (sessionId: string) => boolean;
  isPinned: (sessionId: string) => boolean;
  onHoveredSessionChange: (sessionId: string | null) => void;
  onOpenContextMenu: (sessionId: string, x: number, y: number) => void;
  onPointerPositionChange: (position: { x: number; y: number } | null) => void;
  openChatSession: (sessionId: string) => void;
  preloadChatRoute: (sessionId: string) => void;
  quickDeleteSession: (sessionId: string) => Promise<boolean>;
  quickExportSession: (sessionId: string) => Promise<void>;
  renameValue: string;
  renamingSessionId: string | null;
  /** 当前搜索词：非空时标题以高亮文本渲染 */
  searchQuery: string;
  setRenameValue: (value: string) => void;
  startRename: (session: Session) => void;
}

export interface FusionSidebarChatGroupSectionProps {
  groups: readonly FusionChatGroupRow[];
  collapsedGroups: ReadonlySet<string>;
  isSearching: boolean;
  toggleGroupCollapsed: (groupKey: string) => void;
  /**
   * 在指定工作区新建会话。
   *
   * `sshConnectionId` 是分组所属的 SSH 连接：远端分组必须与路径成对传出去，
   * 否则新建的会话会退化成裸路径，网关按本地目录解释。
   */
  onCreateSession: (workspacePath: string | null, sshConnectionId: string | null) => void;
  rowHandlers: FusionChatSessionRowHandlers;
  /**
   * 各分组下的**全部**会话 id（跨搜索态的全量）。
   *
   * 删除工作区必须用这份而不是当前渲染的 `group.roots`：搜索态下 `roots` 只剩命中项，
   * 拿它当删除目标会得到「只删了搜到的几条、工作区却没了」的半成品。
   */
  workspaceSessionIdsByGroupKey: ReadonlyMap<string, readonly string[]>;
  /** 当前等待确认的删除目标；非空时展示确认弹窗。 */
  pendingWorkspaceDeletion: WorkspaceGroupDeletionTarget | null;
  /** 确认后是否正在删除（弹窗按钮转「删除中…」并屏蔽双提交）。 */
  workspaceDeletionSubmitting: boolean;
  onRequestWorkspaceDeletion: (target: WorkspaceGroupDeletionTarget) => void;
  /**
   * 请求「编辑工作区路径」：改路径并迁移组内全部会话。
   *
   * 与删除同一口径，目标必须取 `workspaceSessionIdsByGroupKey` 的全量 id——搜索态下
   * `roots` 只剩命中项，用它当迁移目标会把未命中的会话留在旧路径。
   */
  onRequestWorkspacePathEdit: (target: WorkspaceGroupPathEditTarget) => void;
  onCancelWorkspaceDeletion: () => void;
  onConfirmWorkspaceDeletion: () => void;
  /**
   * **该分组**是否还能「从服务端加载更早的会话」（按工作区作用域，见 useSessions 的
   * `hasMoreSessionsFor`：未探测过 → true；已探测到底 / 该分组没有工作区 → false）。
   *
   * 不能再用列表级的 `hasMoreSessions`：分组建组键是工作区，续页也必须按工作区拉，
   * 否则在 A 分组底下点一下会把 B / C 的更早会话拉进来（A 可能一条都不多）。
   */
  hasMoreSessionsFor: (scope: SessionLoadMoreScope) => boolean;
  /** 该分组是否**正在**续页（只让被点的那一组转加载态）。 */
  isLoadingMoreSessionsFor: (scope: SessionLoadMoreScope) => boolean;
  /** 是否有续页在飞（串行加载：其它分组的按钮要禁用）。 */
  isLoadingMoreSessions: boolean;
  onLoadMoreSessions: (scope: SessionLoadMoreScope) => void;
}

export function FusionSidebarChatGroupSection({
  groups,
  collapsedGroups,
  isSearching,
  toggleGroupCollapsed,
  onCreateSession,
  rowHandlers,
  workspaceSessionIdsByGroupKey,
  pendingWorkspaceDeletion,
  workspaceDeletionSubmitting,
  onRequestWorkspaceDeletion,
  onRequestWorkspacePathEdit,
  onCancelWorkspaceDeletion,
  onConfirmWorkspaceDeletion,
  hasMoreSessionsFor,
  isLoadingMoreSessionsFor,
  isLoadingMoreSessions,
  onLoadMoreSessions,
}: FusionSidebarChatGroupSectionProps) {
  /**
   * 手机档（≤640px）：分组头与「新建会话」＋ 都是手指要点的目标，桌面的
   * 28px / 20px 在手机上点不中（20px 只有拇指指甲盖大小）。
   */
  const compactViewport = useMediaQuery(MEDIA.compactMobile);
  const groupHeaderPadding = compactViewport ? '10px 6px 10px 8px' : '6px 6px 6px 8px';
  const groupActionSize = compactViewport ? 32 : 20;
  const resolveWorkspaceName = useWorkspaceDisplayName();
  // 置顶工作区：与顶部标签右键菜单共用同一份状态（跨端同步）。
  const pinnedWorkspaceKeys = useUIStateStore((s) => s.pinnedWorkspaces);
  const togglePinnedWorkspace = useUIStateStore((s) => s.togglePinnedWorkspace);
  const sshConnections = useSshConnectionLabels(
    groups.some((group) => group.sshConnectionId !== null),
  );
  const [workspaceMenuTarget, setWorkspaceMenuTarget] = useState<{
    group: FusionChatGroupRow;
    x: number;
    y: number;
  } | null>(null);
  const [renamingWorkspace, setRenamingWorkspace] = useState<{
    workspacePath: string;
    sshConnectionId: string | null;
    defaultName: string;
  } | null>(null);
  const groupLongPressRef = useRef<{
    timer: ReturnType<typeof setTimeout> | null;
    start: { x: number; y: number } | null;
    triggered: boolean;
  }>({ timer: null, start: null, triggered: false });

  const clearGroupLongPressTimer = () => {
    const current = groupLongPressRef.current;
    if (current.timer !== null) {
      clearTimeout(current.timer);
      current.timer = null;
    }
    current.start = null;
  };

  const beginGroupLongPress = (
    event: ReactPointerEvent<HTMLButtonElement>,
    group: FusionChatGroupRow,
  ) => {
    if (event.button !== 0) {
      return;
    }
    const current = groupLongPressRef.current;
    clearGroupLongPressTimer();
    current.triggered = false;
    current.start = { x: event.clientX, y: event.clientY };
    current.timer = setTimeout(() => {
      current.timer = null;
      current.triggered = true;
      const start = current.start;
      if (start) {
        setWorkspaceMenuTarget({ group, x: start.x, y: start.y });
      }
    }, GROUP_LONG_PRESS_DELAY_MS);
  };

  const trackGroupLongPressMove = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const current = groupLongPressRef.current;
    const start = current.start;
    if (!start || current.timer === null) {
      return;
    }
    // 手指在列表上滑动（滚动）不算长按，超容差即取消。
    if (
      Math.abs(event.clientX - start.x) > GROUP_LONG_PRESS_MOVE_TOLERANCE_PX ||
      Math.abs(event.clientY - start.y) > GROUP_LONG_PRESS_MOVE_TOLERANCE_PX
    ) {
      clearGroupLongPressTimer();
    }
  };

  /** 长按已弹出菜单：吃掉紧随其后的 click，否则会顺带把分组折叠掉。 */
  const suppressClickAfterGroupLongPress = (event: ReactMouseEvent<HTMLButtonElement>) => {
    const current = groupLongPressRef.current;
    if (!current.triggered) {
      return;
    }
    current.triggered = false;
    event.preventDefault();
    event.stopPropagation();
  };

  useEffect(() => clearGroupLongPressTimer, []);

  // 每个工作区默认只渲染「昨天到今天」活跃过的会话，更早的收进组底部按钮。
  // 搜索态关闭窗口：搜索是主动找某条会话的行为，历史会话被藏起来就会搜不到。
  const { trimGroup, loadOlder } = useSessionRecencyTrim({
    disabled: isSearching,
    refreshToken: groups,
  });

  return (
    <>
      {groups.map((group) => {
        const groupKey = group.key;
        const isCollapsed = isWorkspaceGroupCollapsed(
          collapsedGroups,
          group.workspacePath,
          group.sshConnectionId,
        );
        const groupBodyId = `fusion-session-group-${encodeURIComponent(groupKey)}`;
        const runningCount = countRunningSessions(group.roots);
        const groupDisplayName = resolveWorkspaceGroupDisplayName(group, resolveWorkspaceName);
        // 组标题计数仍取全量（`group.sessionCount`）：被收起的会话依然属于
        // 这个工作区，把计数改成「可见条数」会让用户以为会话丢了。
        const recencyTrim = trimGroup(groupKey, group.roots);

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
            {/* 分组标题 */}
            <div style={{ display: 'flex', alignItems: 'center' }}>
              <button
                type="button"
                className="sidebar-group-toggle"
                aria-expanded={!isCollapsed}
                aria-controls={groupBodyId}
                onClick={() => toggleGroupCollapsed(groupKey)}
                onClickCapture={suppressClickAfterGroupLongPress}
                onContextMenu={(event) => {
                  event.preventDefault();
                  setWorkspaceMenuTarget({ group, x: event.clientX, y: event.clientY });
                }}
                onPointerDown={(event) => beginGroupLongPress(event, group)}
                onPointerMove={trackGroupLongPressMove}
                onPointerUp={clearGroupLongPressTimer}
                onPointerCancel={clearGroupLongPressTimer}
                onPointerLeave={clearGroupLongPressTimer}
                style={{
                  flex: 1,
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  padding: groupHeaderPadding,
                  fontSize: 11,
                  fontWeight: 700,
                  color: 'var(--fg-default)',
                  borderRadius: 6,
                  textAlign: 'left',
                  minWidth: 0,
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
                    transform: isCollapsed ? 'rotate(0deg)' : 'rotate(90deg)',
                    transition: 'transform 150ms ease',
                  }}
                >
                  <polyline points="9 18 15 12 9 6" />
                </svg>
                <svg
                  width="15"
                  height="15"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                  style={{ flexShrink: 0, color: 'var(--accent)' }}
                >
                  <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
                </svg>
                <span
                  style={{
                    flex: 1,
                    minWidth: 0,
                    fontSize: 12.5,
                    fontWeight: 700,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    letterSpacing: '0.015em',
                    color: 'var(--fg-strong)',
                  }}
                  title={group.workspacePath ?? groupDisplayName}
                >
                  {groupDisplayName}
                </span>
                {group.sshConnectionId !== null && (
                  <WorkspaceSshBadge
                    connectionId={group.sshConnectionId}
                    connections={sshConnections}
                    showConnectionName
                    maxWidth={
                      compactViewport ? MOBILE_GROUP_SSH_BADGE_MAX_WIDTH : GROUP_SSH_BADGE_MAX_WIDTH
                    }
                  />
                )}
                {runningCount > 0 ? (
                  <span
                    style={{
                      alignItems: 'center',
                      color: 'var(--accent)',
                      display: 'inline-flex',
                      flexShrink: 0,
                      fontSize: 10,
                      gap: 3,
                    }}
                    title={`${runningCount} 个会话运行中`}
                  >
                    <span
                      aria-hidden="true"
                      style={{
                        background: 'var(--accent)',
                        borderRadius: '50%',
                        height: 5,
                        width: 5,
                      }}
                    />
                    {runningCount}
                  </span>
                ) : null}
                <span
                  style={{
                    fontSize: 10,
                    color: 'var(--fg-muted)',
                    flexShrink: 0,
                  }}
                  title={isSearching ? `匹配 ${group.sessionCount} 个会话` : undefined}
                >
                  {group.sessionCount}
                </span>
              </button>
              <button
                type="button"
                title={`在 ${groupDisplayName} 中新建会话`}
                aria-label={`在 ${groupDisplayName} 中新建会话`}
                onClick={() => onCreateSession(group.workspacePath, group.sshConnectionId)}
                className="sidebar-icon-button"
                style={{
                  flexShrink: 0,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  width: groupActionSize,
                  height: groupActionSize,
                  borderRadius: 5,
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
            {/* 分组下的会话列表：缩进 + 引导线，与组标题形成层级 */}
            <div
              id={groupBodyId}
              style={{
                display: isCollapsed ? 'none' : 'flex',
                marginLeft: 16,
                marginTop: 2,
                paddingLeft: 4,
                paddingTop: 2,
                paddingBottom: 2,
                borderLeft: '1px solid var(--border-subtle)',
                flexDirection: 'column',
                gap: 1,
              }}
            >
              {recencyTrim.roots.map((node) => (
                <SessionSidebarSessionRow
                  key={node.session.id}
                  activeSessionId={rowHandlers.activeSessionId ?? undefined}
                  commitRename={rowHandlers.commitRename}
                  contentMatched={rowHandlers.contentMatchedSessionIds.has(node.session.id)}
                  hoveredSessionId={rowHandlers.hoveredSessionId}
                  isDeletingSession={rowHandlers.isDeletingSession}
                  isPinned={rowHandlers.isPinned}
                  node={node}
                  onHoveredSessionChange={rowHandlers.onHoveredSessionChange}
                  onOpenContextMenu={rowHandlers.onOpenContextMenu}
                  onPointerPositionChange={rowHandlers.onPointerPositionChange}
                  openChatSession={rowHandlers.openChatSession}
                  preloadChatRoute={rowHandlers.preloadChatRoute}
                  quickDeleteSession={rowHandlers.quickDeleteSession}
                  quickExportSession={rowHandlers.quickExportSession}
                  renameValue={rowHandlers.renameValue}
                  renamingSessionId={rowHandlers.renamingSessionId}
                  searchQuery={rowHandlers.searchQuery}
                  setRenameValue={rowHandlers.setRenameValue}
                  startRename={rowHandlers.startRename}
                />
              ))}
              {/* 先放本地窗口外的，本地放完才提示去服务端拉（两者同时出现会让人分不清
                  「点了会发生什么」，且先拉服务端白多一次往返）。 */}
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
                    onLoadMoreSessions({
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
      {workspaceMenuTarget &&
        createPortal(
          <WorkspaceGroupMenu
            workspacePath={workspaceMenuTarget.group.workspacePath}
            workspaceLabel={workspaceMenuTarget.group.workspaceLabel}
            // 计数取未过滤的全量：搜索态下 `group.sessionCount` 只是命中数，用它当删除
            // 文案会出现「说删 2 个、实际删 5 个」的落差。
            sessionCount={
              workspaceSessionIdsByGroupKey.get(workspaceMenuTarget.group.key)?.length ??
              workspaceMenuTarget.group.sessionCount
            }
            x={workspaceMenuTarget.x}
            y={workspaceMenuTarget.y}
            isPinned={pinnedWorkspaceKeys.includes(workspaceMenuTarget.group.key)}
            onTogglePin={() => togglePinnedWorkspace(workspaceMenuTarget.group.key)}
            isCollapsed={isWorkspaceGroupCollapsed(
              collapsedGroups,
              workspaceMenuTarget.group.workspacePath,
              workspaceMenuTarget.group.sshConnectionId,
            )}
            // 删除入口必须有的两个条件：分组关联了工作区（可摘除），或组内还有会话
            // （只能删会话）。两者都不满足时没有可删的东西，菜单项直接不展示。
            canDelete={
              workspaceMenuTarget.group.workspacePath !== null ||
              (workspaceSessionIdsByGroupKey.get(workspaceMenuTarget.group.key)?.length ?? 0) > 0
            }
            hasCustomName={
              readWorkspaceAlias(
                workspaceMenuTarget.group.workspacePath,
                workspaceMenuTarget.group.sshConnectionId,
              ) !== ''
            }
            onClose={() => setWorkspaceMenuTarget(null)}
            onNewSession={() =>
              onCreateSession(
                workspaceMenuTarget.group.workspacePath,
                workspaceMenuTarget.group.sshConnectionId,
              )
            }
            onToggleCollapse={() => toggleGroupCollapsed(workspaceMenuTarget.group.key)}
            onDelete={() => {
              const target = workspaceMenuTarget.group;
              onRequestWorkspaceDeletion({
                groupKey: target.key,
                workspacePath: target.workspacePath,
                workspaceLabel: target.workspaceLabel,
                sessionIds: workspaceSessionIdsByGroupKey.get(target.key) ?? [],
                sshConnectionId: target.sshConnectionId,
              });
            }}
            onEditPath={() => {
              const target = workspaceMenuTarget.group;
              if (target.workspacePath === null) {
                return;
              }
              onRequestWorkspacePathEdit({
                groupKey: target.key,
                workspacePath: target.workspacePath,
                workspaceLabel: target.workspaceLabel,
                sessionIds: workspaceSessionIdsByGroupKey.get(target.key) ?? [],
                sshConnectionId: target.sshConnectionId,
              });
            }}
            onRename={() => {
              const workspacePath = workspaceMenuTarget.group.workspacePath;
              if (!workspacePath) {
                return;
              }
              setRenamingWorkspace({
                workspacePath,
                sshConnectionId: workspaceMenuTarget.group.sshConnectionId,
                defaultName: workspaceMenuTarget.group.workspaceLabel,
              });
            }}
          />,
          document.body,
        )}
      <WorkspaceRenameDialog
        open={renamingWorkspace !== null}
        workspacePath={renamingWorkspace?.workspacePath ?? null}
        sshConnectionId={renamingWorkspace?.sshConnectionId ?? null}
        defaultName={renamingWorkspace?.defaultName ?? ''}
        onCancel={() => setRenamingWorkspace(null)}
        onSubmit={(alias) => {
          renameWorkspaceDisplay(
            renamingWorkspace?.workspacePath ?? null,
            alias,
            renamingWorkspace?.sshConnectionId ?? null,
          );
          setRenamingWorkspace(null);
          toast(alias ? '工作区已重命名' : '已恢复默认名称', 'success');
        }}
      />
      {pendingWorkspaceDeletion &&
        createPortal(
          <WorkspaceDeleteConfirmDialog
            open
            workspaceLabel={pendingWorkspaceDeletion.workspaceLabel}
            sessionCount={pendingWorkspaceDeletion.sessionIds.length}
            isUnboundGroup={isUnboundWorkspaceGroup(pendingWorkspaceDeletion)}
            deleting={workspaceDeletionSubmitting}
            onCancel={onCancelWorkspaceDeletion}
            onConfirm={onConfirmWorkspaceDeletion}
          />,
          document.body,
        )}
    </>
  );
}
