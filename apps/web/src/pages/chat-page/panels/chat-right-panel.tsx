import { useEffect, useRef, useState, type CSSProperties } from 'react';
import {
  PlanPanel,
  ToolCallCard,
  AgentDAGGraph,
  AgentVizPanel,
  MCPServerList,
  isSubagentToolName,
} from '@openAwork/shared-ui';
import type {
  MCPServerStatus,
  AttachmentItem,
  HistoricalPlan,
  DAGNodeInfo,
  DAGEdgeInfo,
  AgentVizEvent,
  ToolCallCardProps,
  PlanTask,
} from '@openAwork/shared-ui';
import type { PendingPermissionRequest, Session, SessionTask } from '@openAwork/web-client';
import type { UpstreamStreamSummary } from '@openAwork/shared';
import type { CompactionItem } from './chat-overview-model.js';
import { copyTextToClipboard } from '../../../components/layout/file-tree/file-tree-actions.js';
import type { ComposerPermissionMode } from '../../../components/chat/composer/ComposerPermissionModeSelect.js';
import { TaskToolInline } from '../../../components/chat/tool-call/display/task-tool-inline.js';
import SkillSettingsPanel from '../../../components/chat/misc/SkillSettingsPanel.js';
import {
  buildUpstreamSummaryGroupContextText,
  ChatHistoryTabContent,
  ChatOverviewTabContent,
  groupUpstreamSummariesByRequest,
  formatUpstreamSummaryGroupHeadline,
} from './right-panel-sections.js';
import { SnapshotTimelinePanel } from '../../../components/chat/snapshot/SnapshotTimelinePanel.js';
import type { SessionTerminalView } from '../../../components/conversation-runtime/terminals/terminals-api.js';
import { deleteSessionTerminal } from '../../../components/conversation-runtime/terminals/terminals-api.js';
import {
  TerminalListNoMatch,
  TerminalListToolbar,
  filterSessionTerminals,
  useSessionTerminalFilter,
} from '../../../components/chat/terminal/TerminalListToolbar.js';
import type { SessionTerminalStatus } from '@openAwork/shared';
import { SubSessionDetailPanel } from './sub-session-detail-panel.js';
import { BackgroundTaskPanel } from './background-task-panel.js';
import type { BackgroundTaskPanelModel } from './use-background-task-panel.js';
import { BookmarksPanel } from '../../../components/chat/misc/bookmarks-panel.js';
import {
  RIGHT_PANEL_TABS,
  RIGHT_PANEL_TAB_META,
  renderRightPanelTabIcon,
} from './right-panel-tabs.js';
import type { RightPanelTabId } from './right-panel-tabs.js';
import { FocusedRequestBanner } from './focused-request-banner.js';
import { RequestScopeEffectNote } from './request-scope-effect-note.js';
import type {
  ChatMessage,
  WorkspaceFileMentionItem,
} from '../../../components/conversation-runtime/messages/support.js';
import type { ChatContextUsageSnapshot } from '../../../components/conversation-runtime/messages/context-usage.js';
import type {
  SessionStateStatus,
  SessionTodoItem,
} from '../../../components/conversation-runtime/session/session-runtime.js';
import type {
  TaskToolRuntimeLookup,
  TaskToolRuntimeSnapshot,
} from '../conversation/render/task-tool-runtime.js';
import type { DialogueMode } from '../../../utils/chat/dialogue-mode.js';

const EMPTY_KILL_SET = new Set<string>();

/** 后台任务面板的稳定空集合：避免每次渲染新建 Set 触发子组件无谓重渲染。 */
const EMPTY_BACKGROUND_ID_SET: ReadonlySet<string> = new Set<string>();

/** 可选回调的缺省占位：面板签名要求必填，宿主未接线时保持无操作而非崩溃。 */
const NOOP_BACKGROUND_PANEL_CALLBACK = (): void => {};

/** 后台任务模型缺省值：宿主尚未提供数据时渲染空面板（三态由 loading / error 表达）。 */
const EMPTY_BACKGROUND_TASK_MODEL: BackgroundTaskPanelModel = {
  rows: [],
  summary: { activeTotal: 0, runningShells: 0, runningSubagents: 0 },
  now: 0,
};

const TERMINAL_STATUS_LABELS: Record<SessionTerminalStatus, string> = {
  running: '运行中',
  idle: '空闲',
  exited: '已退出',
  aborted: '已取消',
  timeout: '超时',
  spawn_error: '启动失败',
  killed: '已终止',
  stale: '已失效',
  'tmux-spawned': 'tmux 运行中',
  'tmux-killed': 'tmux 已关闭',
};

const TERMINAL_STATUS_COLORS: Record<SessionTerminalStatus, string> = {
  running: 'var(--success)',
  idle: 'var(--fg-muted)',
  exited: 'var(--fg-muted)',
  aborted: 'var(--warning)',
  timeout: 'var(--warning)',
  spawn_error: 'var(--danger)',
  killed: 'var(--danger)',
  stale: 'var(--fg-muted)',
  'tmux-spawned': 'var(--aux)',
  'tmux-killed': 'var(--fg-muted)',
};

const ACTIVE_TERMINAL_STATUSES: ReadonlySet<SessionTerminalStatus> = new Set([
  'running',
  'tmux-spawned',
]);

/**
 * 终端卡片「详情」里渲染的输出预览字符上限。
 *
 * `<pre>` 的可视区只有 `maxHeight: 220px`（约 15–20 行），把 8KB 的
 * `outputTail` 整段塞进去只是给 DOM 增加几百 KB 文本。完整输出请看终端面板的
 * 实时视图（WS/SSE 流），那里才是全量的正确去处。
 */
const TERMINAL_PREVIEW_TAIL_CHARS = 2000;

function terminalPreviewTail(outputTail: string): string {
  if (outputTail.length === 0) return '(无输出)';
  if (outputTail.length <= TERMINAL_PREVIEW_TAIL_CHARS) return outputTail;
  return `…\n${outputTail.slice(-TERMINAL_PREVIEW_TAIL_CHARS)}`;
}

interface UpstreamSummaryItem {
  id: string;
  occurredAt: number;
  requestId?: string;
  runId?: string;
  summary: UpstreamStreamSummary;
}

type HierarchicalSessionTask = SessionTask & {
  completedSubtaskCount?: number;
  depth?: number;
  readySubtaskCount?: number;
  subtaskCount?: number;
  unmetDependencyCount?: number;
};

interface ToolCallCardEntry {
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
  requestId?: string;
  output?: unknown;
  isError: boolean;
  resumedAfterApproval?: boolean;
  status?: ToolCallCardProps['status'];
}

export interface ChatRightPanelProps {
  rightOpen: boolean;
  rightTab: RightPanelTabId;
  setRightTab: (tab: RightPanelTabId) => void;
  selectedChildSessionId: string | null;
  currentUserEmail: string | undefined;
  currentUserDisplayName?: string;
  gatewayUrl: string;
  token: string | null | undefined;
  navigate: (path: string) => void;
  openChildSessionInspector: (sessionId: string) => void;
  taskToolRuntimeLookup: TaskToolRuntimeLookup | undefined;
  toolCallCards: ToolCallCardEntry[];
  toolFilter: string;
  setToolFilter: (f: 'all' | 'lsp' | 'file' | 'network' | 'other') => void;
  compactions: CompactionItem[];
  upstreamSummaries: UpstreamSummaryItem[];
  pendingPermissions: PendingPermissionRequest[];
  resolveInlinePermissionActions?: (requestId: string) =>
    | {
        errorMessage?: string;
        helperMessage?: string;
        items: Array<{
          danger?: boolean;
          disabled?: boolean;
          hint?: string;
          id: string;
          label: string;
          onClick: () => void;
          primary?: boolean;
        }>;
        pendingLabel?: string;
      }
    | undefined;
  planTasks: PlanTask[];
  planHistory: HistoricalPlan[];
  sessionTodos: SessionTodoItem[];
  sessionTasks: HierarchicalSessionTask[];
  childSessions: Session[];
  pendingQuestions: Array<unknown>;
  dagNodes: DAGNodeInfo[];
  dagEdges: DAGEdgeInfo[];
  agentEvents: AgentVizEvent[];
  mcpServers: MCPServerStatus[];
  onRetryMcpServer?: (serverId: string) => void;
  sharedUiThemeVars: CSSProperties;
  resolveTaskToolRuntimeSnapshot: (
    input: Record<string, unknown>,
    output: unknown,
    lookup: TaskToolRuntimeLookup | undefined,
    toolCallId?: string,
  ) => TaskToolRuntimeSnapshot | undefined;
  onCompactSession: () => void;
  onOpenRecoveryStrategy: () => void;
  providerCatalog: Map<string, { id: string; name: string; type: string }>;
  attachmentItems: AttachmentItem[];
  artifactsWorkspaceHref: string | null;
  contextUsageSnapshot: ChatContextUsageSnapshot | null;
  contentArtifactCount: number;
  contentArtifactCountStatus: 'idle' | 'loading' | 'ready' | 'error';
  currentSessionId: string | null;
  /** 审查/快照刷新 revision：会话结束、切回页面等时递增，驱动快照时间线重拉。 */
  reviewRevision?: number;
  /** 对话模式；来源会话 / metadata 未水合时不传（概览行显示占位而不是假模式）。 */
  dialogueMode?: DialogueMode;
  effectiveWorkingDirectory: string | null;
  effectiveContextMessageCount?: number;
  messages: ChatMessage[];
  sessionStateStatus: SessionStateStatus | null;
  workspaceFileItems: WorkspaceFileMentionItem[];
  /** 审批方式档位（比 yoloMode 布尔更细），透传给 overview 面板。 */
  permissionMode?: ComposerPermissionMode;
  yoloMode: boolean;
  sessionTerminals?: SessionTerminalView[];
  sessionTerminalsRunningCount?: number;
  sessionTerminalsLoading?: boolean;
  sessionTerminalsError?: string | null;
  sessionTerminalsPendingKillIds?: Set<string>;
  onKillTerminal?: (terminalId: string) => Promise<void>;
  onReloadTerminals?: () => void;
  /** 后台任务面板模型（`ChatPage` 的 `useBackgroundTaskPanel` 产出）。 */
  backgroundTaskModel?: BackgroundTaskPanelModel;
  /** 正在停止中的子代理 id：后台面板行内呈现「停止中」。 */
  stoppingSubAgentIds?: ReadonlySet<string>;
  /** 终端列表最近一次成功同步的时间戳（后台面板顶部「同步于 Xs 前」）。 */
  sessionTerminalsLastSyncedAtMs?: number | null;
  /** 停止单个子代理（后台面板行内操作，透传 `handleStopChildSession`）。 */
  onStopSubagent?: (childSessionId: string) => void;
  /** 停止全部子代理（后台面板汇总条操作，透传 `handleStopAllChildSessions`）。 */
  onStopAllSubagents?: () => void;
  /**
   * 从后台面板跳转「终端管理」并选中目标终端。选中态由 `ChatPage` 提升，
   * 经 `backgroundTaskPreviewTerminalId` 回传，用于终端列表展开 / 高亮该行。
   */
  onPreviewTerminal?: (terminalId: string) => void;
  /** 由 `onPreviewTerminal` 选中的终端 id；终端面板据此展开并高亮该行。 */
  backgroundTaskPreviewTerminalId?: string | null;
  /**
   * Bridge from `ChatPage`: bookmark navigate / future message-jump
   * surfaces use this to expand pagination so a target message that's
   * currently outside the rendered window actually appears in the DOM
   * before we try to scroll to it.
   */
  ensureMessageVisible?: (messageId: string) => Promise<void> | void;
  /**
   * 呈现形态。缺省 `'docked'` —— 不传时行为与引入该 prop 之前逐字一致（零回归）。
   *
   * - `docked`     ：静态 flex 项，占位挤压（≥1180，桌面唯一形态）
   * - `overlay`    ：`position: absolute` 浮层，覆盖在对话区右侧、不挤压
   * - `fullscreen` ：`position: fixed; inset: 0` 全屏覆盖（≤767）
   *
   * ⚠ **`overlay` 目前没有调用方**（经典布局只在 ≤767 用 `fullscreen`、其余 `docked`）。
   * 启用前必须验证「不遮挡 composer」：面板宽 `min(520px, 88%)` 且 `z-index` 高于
   * 对话区，768px 上会盖掉 520px —— 实测可见对话区只剩 192px，composer 的模型控件
   * 与发送按钮被物理遮挡（点不到，比 docked 的挤压更糟）。要启用就得先把宽度改成
   * 「保证对话区至少留 N px」的约束，而不是按视口百分比。
   *
   * 为什么必须有：`width: clamp(300px, 30vw, 380px)` 配 `flexShrink: 0` 在 375px
   * 屏幕上（叠加 56px 侧栏）会把对话区压到几十像素，而父级 `overflow: hidden`
   * 让页面不产生横向滚动条——内容被压扁而不是可滚动。
   */
  presentation?: ChatRightPanelPresentation;
  /**
   * 关闭面板。**浮层 / 全屏形态必需**——这两种形态会覆盖对话区（全屏连顶栏
   * 的开关按钮一起盖住），没有面板内入口用户就出不去了。docked 形态可省略。
   */
  onRequestClose?: () => void;
}

export type ChatRightPanelPresentation = 'docked' | 'overlay' | 'fullscreen';

/**
 * 右面板批量操作（终止 / 清理）的统一包装：置 batchBusy → try → finally 清 batchBusy
 * （可附带一次刷新）。原代码**没有 catch**（异常向上抛），保持同一语义。
 *
 * 必须留在模块级：React Compiler 1.0.0 不支持「无 catch 的 try」与 finally 子句，本组件
 * 2 处这类 try 会让整个组件脱靶（实测）。语义逐字照搬。
 */
async function runRightPanelBatchActionOnce(ctx: {
  setBusy: (busy: boolean) => void;
  onFinally?: () => void;
  run: () => Promise<void>;
}): Promise<void> {
  ctx.setBusy(true);
  try {
    await ctx.run();
  } finally {
    ctx.setBusy(false);
    ctx.onFinally?.();
  }
}

export function ChatRightPanel(props: ChatRightPanelProps) {
  const {
    rightOpen,
    rightTab,
    setRightTab,
    selectedChildSessionId,
    currentUserEmail,
    currentUserDisplayName,
    gatewayUrl,
    token,
    navigate,
    openChildSessionInspector,
    taskToolRuntimeLookup,
    toolCallCards,
    toolFilter,
    setToolFilter,
    compactions,
    upstreamSummaries,
    pendingPermissions,
    resolveInlinePermissionActions,
    planTasks,
    planHistory,
    sessionTodos,
    sessionTasks,
    childSessions,
    pendingQuestions,
    dagNodes,
    dagEdges,
    agentEvents,
    mcpServers,
    onRetryMcpServer,
    sharedUiThemeVars,
    resolveTaskToolRuntimeSnapshot,
    onCompactSession,
    onOpenRecoveryStrategy,
    providerCatalog,
    attachmentItems,
    artifactsWorkspaceHref,
    contextUsageSnapshot,
    contentArtifactCount,
    contentArtifactCountStatus,
    currentSessionId,
    reviewRevision,
    dialogueMode,
    effectiveWorkingDirectory,
    effectiveContextMessageCount,
    messages,
    sessionStateStatus,
    workspaceFileItems,
    permissionMode,
    yoloMode,
  } = props;

  const [selectedDagNodeId, setSelectedDagNodeId] = useState<string | null>(null);
  const presentation = props.presentation ?? 'docked';
  const isFloatingPresentation = presentation !== 'docked';
  const rightPanelWidth = !rightOpen
    ? 0
    : presentation === 'fullscreen'
      ? '100%'
      : presentation === 'overlay'
        ? 'min(520px, 88%)'
        : rightTab === 'agent'
          ? 'clamp(360px, 40vw, 520px)'
          : 'clamp(300px, 30vw, 380px)';
  // 浮层不再依赖 `calc(100vw - 88px)`：那个 88px 是按「桌面 56px 侧栏 + 32px 余量」
  // 推出来的，在手机上会让面板宽到把对话区挤成几十像素。
  const rightPanelMaxWidth = !rightOpen
    ? 0
    : isFloatingPresentation
      ? '100%'
      : 'calc(100vw - 88px)';
  const activeRightTabMeta = RIGHT_PANEL_TAB_META[rightTab ?? 'overview'];
  /**
   * 浮层 / 全屏形态的 Esc 关闭。
   *
   * 与侧栏抽屉同一取舍：监听挂 `window` 而不是面板根节点——面板根是普通 `div`，
   * 焦点不在内部时按键传不进来。
   */
  // 提到 effect 外部：deps 数组的作用域在回调之外，闭包内的局部变量写不进去
  // （写进去就是 TS2304）。
  const requestClosePanel = props.onRequestClose;
  useEffect(() => {
    if (!isFloatingPresentation || !rightOpen || !requestClosePanel) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        requestClosePanel();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isFloatingPresentation, rightOpen, requestClosePanel]);

  const [focusedUpstreamGroupKey, setFocusedUpstreamGroupKey] = useState<string | null>(null);
  const focusedRequestId = focusedUpstreamGroupKey?.startsWith('request:')
    ? focusedUpstreamGroupKey.slice('request:'.length)
    : null;
  const clearFocusedRequest = () => setFocusedUpstreamGroupKey(null);
  const visibleAgentEvents = focusedRequestId
    ? agentEvents.filter((event) => event.requestId === focusedRequestId)
    : agentEvents;
  const focusedUpstreamGroup = focusedRequestId
    ? (groupUpstreamSummariesByRequest(upstreamSummaries).find(
        (candidate) => candidate.key === `request:${focusedRequestId}`,
      ) ?? null)
    : null;
  const focusedRequestToolCalls = focusedRequestId
    ? toolCallCards.filter((toolCall) => toolCall.requestId === focusedRequestId)
    : toolCallCards;
  const focusedRequestSummary = focusedUpstreamGroup
    ? formatUpstreamSummaryGroupHeadline(focusedUpstreamGroup)
    : null;
  const handleCopyFocusedRequestSummary = () => {
    if (!focusedRequestId) return;
    const summaryText = focusedUpstreamGroup
      ? buildUpstreamSummaryGroupContextText(focusedUpstreamGroup)
      : `请求 ${focusedRequestId}`;
    void copyTextToClipboard(summaryText);
  };

  return (
    <div
      aria-hidden={!rightOpen}
      data-testid="chat-right-panel-shell"
      data-presentation={presentation}
      style={{
        width: rightPanelWidth,
        maxWidth: rightPanelMaxWidth,
        flexShrink: isFloatingPresentation ? undefined : 0,
        overflow: 'hidden',
        borderLeft: rightOpen ? '1px solid var(--border-default)' : 'none',
        transition: isFloatingPresentation ? undefined : 'width 200ms ease',
        display: 'flex',
        flexDirection: 'column',
        alignSelf: 'stretch',
        // docked 分支与引入 presentation 之前逐字一致：无任何定位属性。
        ...(isFloatingPresentation && rightOpen
          ? presentation === 'fullscreen'
            ? {
                position: 'fixed' as const,
                inset: 0,
                zIndex: 70,
                background: 'var(--bg-overlay)',
              }
            : {
                position: 'absolute' as const,
                top: 0,
                right: 0,
                bottom: 0,
                zIndex: 30,
                background: 'var(--bg-overlay)',
                boxShadow: 'var(--shadow-lg)',
              }
          : {}),
      }}
    >
      {rightOpen ? (
        <div
          style={{
            width: rightPanelWidth,
            maxWidth: rightPanelMaxWidth,
            display: 'flex',
            flexDirection: 'row',
            height: '100%',
            minWidth: 0,
            minHeight: 0,
            background: 'var(--bg-overlay)',
          }}
        >
          {/* ─── Compact nav rail ─── */}
          <div
            data-testid="chat-right-nav-rail"
            style={{
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              gap: 2,
              width: 40,
              minWidth: 40,
              padding: '6px 2px',
              borderRight: '1px solid var(--border-subtle)',
              flexShrink: 0,
              background: 'var(--bg-overlay)',
              overflowY: 'auto',
              overflowX: 'hidden',
            }}
          >
            <div
              role="tablist"
              aria-label="右侧面板切换"
              aria-orientation="vertical"
              style={{ display: 'flex', flexDirection: 'column', gap: 2, width: '100%' }}
            >
              {RIGHT_PANEL_TABS.map((tab) => {
                const isActive = rightTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-label={tab.label}
                    aria-selected={isActive}
                    aria-controls={`chat-right-panel-${tab.id}`}
                    id={`chat-right-tab-${tab.id}`}
                    tabIndex={isActive ? 0 : -1}
                    title={tab.label}
                    onClick={() => setRightTab(tab.id)}
                    style={{
                      width: 34,
                      height: 30,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      borderRadius: 7,
                      border: 'none',
                      background: isActive ? 'var(--accent)' : 'transparent',
                      color: isActive ? 'var(--fg-on-accent)' : 'var(--fg-muted)',
                      cursor: 'pointer',
                      transition: 'background 100ms ease, color 100ms ease, transform 80ms ease',
                      transform: isActive ? 'scale(1)' : 'scale(0.92)',
                      opacity: isActive ? 1 : 0.75,
                      margin: '0 auto',
                      padding: 0,
                      fontSize: 0,
                    }}
                  >
                    {renderRightPanelTabIcon(tab.id)}
                  </button>
                );
              })}
            </div>

            {/* 浮层 / 全屏形态的关闭入口：全屏会盖住顶栏的开关按钮，
                没有面板内按钮用户无法退出。docked 形态不渲染——顶栏 toggle 常驻。 */}
            {isFloatingPresentation && props.onRequestClose ? (
              <button
                type="button"
                onClick={props.onRequestClose}
                title="关闭面板"
                aria-label="关闭面板"
                data-touch-target="sm"
                style={{
                  marginTop: 'auto',
                  display: 'flex',
                  width: 32,
                  height: 32,
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                  borderRadius: 6,
                  border: 'none',
                  background: 'transparent',
                  color: 'var(--fg-muted)',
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

          {/* ─── Panel content ─── */}
          <div
            role="tabpanel"
            id={`chat-right-panel-${rightTab}`}
            aria-labelledby={`chat-right-tab-${rightTab}`}
            style={{
              flex: 1,
              minHeight: 0,
              minWidth: 0,
              overflow: 'hidden',
              padding: 0,
              display: 'flex',
              flexDirection: 'column',
              background: 'var(--bg-overlay)',
            }}
          >
            {rightTab === 'agent' && (
              <div
                style={{
                  flex: 1,
                  minHeight: 0,
                  minWidth: 0,
                  display: 'flex',
                  flexDirection: 'column',
                  overflow: 'hidden',
                  padding: '10px 10px 12px',
                  boxSizing: 'border-box',
                }}
              >
                <SubSessionDetailPanel
                  childSessionId={selectedChildSessionId}
                  currentUserEmail={currentUserEmail ?? ''}
                  currentUserDisplayName={currentUserDisplayName}
                  gatewayUrl={gatewayUrl}
                  onOpenFullSession={(nextSessionId) => {
                    void navigate(`/chat/${nextSessionId}`);
                  }}
                  parentTaskRuntimeLookup={taskToolRuntimeLookup}
                  providerCatalog={providerCatalog}
                  token={token ?? null}
                />
              </div>
            )}
            {rightTab !== 'agent' && (
              <>
                <div
                  data-testid={`chat-right-panel-header-${rightTab}`}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    padding: '8px 12px',
                    borderBottom: '1px solid var(--border-subtle)',
                    flexShrink: 0,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <span
                      style={{
                        fontSize: 12,
                        fontWeight: 700,
                        color: 'var(--fg-strong)',
                        letterSpacing: '-0.01em',
                      }}
                    >
                      {activeRightTabMeta.title}
                    </span>
                  </div>
                  <span
                    style={{
                      fontSize: 9,
                      color: 'var(--fg-subtle)',
                      maxWidth: 140,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                    title={activeRightTabMeta.description}
                  >
                    {activeRightTabMeta.description}
                  </span>
                </div>
                {focusedRequestId && (
                  <FocusedRequestBanner
                    requestId={focusedRequestId}
                    summary={focusedRequestSummary ?? undefined}
                    onCopy={handleCopyFocusedRequestSummary}
                    onClear={clearFocusedRequest}
                  />
                )}
                <div
                  data-testid={`chat-right-panel-body-${rightTab}`}
                  style={{
                    flex: 1,
                    minHeight: 0,
                    overflowY: 'auto',
                    overflowX: 'hidden',
                    padding: '6px 8px 10px',
                    scrollbarGutter: 'stable',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 6,
                  }}
                >
                  {rightTab === 'plan' && <PlanPanel tasks={planTasks} />}
                  {rightTab === 'tools' && (
                    <ToolsPanel
                      toolCallCards={toolCallCards}
                      toolFilter={toolFilter}
                      setToolFilter={setToolFilter}
                      focusedRequestId={focusedRequestId}
                      focusedToolCount={focusedRequestToolCalls.length}
                      focusedRequestSummary={focusedRequestSummary}
                      openChildSessionInspector={openChildSessionInspector}
                      taskToolRuntimeLookup={taskToolRuntimeLookup}
                      resolveTaskToolRuntimeSnapshot={resolveTaskToolRuntimeSnapshot}
                      selectedChildSessionId={selectedChildSessionId}
                    />
                  )}
                  {rightTab === 'bookmarks' && (
                    <BookmarksPanel
                      sessionId={currentSessionId ?? ''}
                      onNavigateToMessage={(messageId) => {
                        // Scroll to the message in the chat. If it's
                        // not in the rendered window (paged-out), let
                        // the host expand pagination first, then poll
                        // briefly for the node to land in the DOM.
                        const flash = (target: HTMLElement) => {
                          target.scrollIntoView({ behavior: 'smooth', block: 'center' });
                          target.setAttribute('data-search-flash', 'true');
                          setTimeout(() => {
                            target.removeAttribute('data-search-flash');
                          }, 1500);
                        };
                        const tryFocus = () => {
                          const scrollRegion = document.querySelector(
                            '[data-testid="chat-scroll-region"]',
                          );
                          if (!scrollRegion) return null;
                          return scrollRegion.querySelector<HTMLElement>(
                            `[data-message-id="${messageId}"]`,
                          );
                        };
                        const initial = tryFocus();
                        if (initial) {
                          flash(initial);
                          return;
                        }
                        if (!props.ensureMessageVisible) return;
                        void Promise.resolve(props.ensureMessageVisible(messageId)).then(
                          async () => {
                            const deadlineMs = performance.now() + 1500;
                            let target: HTMLElement | null = null;
                            while (!target && performance.now() < deadlineMs) {
                              await new Promise<void>((resolve) =>
                                requestAnimationFrame(() => resolve()),
                              );
                              target = tryFocus();
                            }
                            if (target) flash(target);
                          },
                        );
                      }}
                    />
                  )}
                  {rightTab === 'viz' &&
                    (() => {
                      const selectedDagNode =
                        dagNodes.find((node) => node.id === selectedDagNodeId) ?? null;
                      return (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                          {focusedRequestId && (
                            <RequestScopeEffectNote
                              title="当前可视化已聚焦"
                              requestId={focusedRequestId}
                              visibleCount={visibleAgentEvents.length}
                              totalCount={agentEvents.length}
                              summary={focusedRequestSummary ?? undefined}
                              description="下方事件时间线仅显示当前 request 的相关事件。"
                            />
                          )}
                          <div style={sharedUiThemeVars}>
                            <AgentDAGGraph
                              nodes={dagNodes}
                              edges={dagEdges}
                              onNodeClick={(nodeId) =>
                                setSelectedDagNodeId((prev) => (prev === nodeId ? null : nodeId))
                              }
                            />
                          </div>
                          {selectedDagNode && (
                            <DagNodeDetailStrip
                              node={selectedDagNode}
                              onClose={() => setSelectedDagNodeId(null)}
                            />
                          )}
                          <div style={sharedUiThemeVars}>
                            <AgentVizPanel events={visibleAgentEvents} title="Agent 活动" />
                          </div>
                        </div>
                      );
                    })()}
                  {rightTab === 'history' && (
                    <ChatHistoryTabContent
                      childSessions={childSessions}
                      compactions={compactions}
                      upstreamSummaries={upstreamSummaries}
                      focusedUpstreamGroupKey={focusedUpstreamGroupKey}
                      onSelectUpstreamGroup={setFocusedUpstreamGroupKey}
                      pendingPermissions={pendingPermissions}
                      resolveInlinePermissionActions={resolveInlinePermissionActions}
                      planHistory={planHistory}
                      sessionTodos={sessionTodos}
                      sessionTasks={sessionTasks}
                      onOpenSession={(nextSessionId) => {
                        void navigate(`/chat/${nextSessionId}`);
                      }}
                      sharedUiThemeVars={sharedUiThemeVars}
                    />
                  )}
                  {rightTab === 'overview' && (
                    <ChatOverviewTabContent
                      attachmentItems={attachmentItems}
                      artifactsWorkspaceHref={artifactsWorkspaceHref}
                      childSessions={childSessions}
                      compactions={compactions}
                      upstreamSummaries={upstreamSummaries}
                      focusedUpstreamGroupKey={focusedUpstreamGroupKey}
                      contextUsageSnapshot={contextUsageSnapshot}
                      contentArtifactCount={contentArtifactCount}
                      contentArtifactCountStatus={contentArtifactCountStatus}
                      currentSessionId={currentSessionId}
                      dialogueMode={dialogueMode}
                      effectiveWorkingDirectory={effectiveWorkingDirectory}
                      effectiveContextMessageCount={effectiveContextMessageCount}
                      messages={messages}
                      pendingPermissions={pendingPermissions}
                      pendingQuestionsCount={pendingQuestions.length}
                      sessionStateStatus={sessionStateStatus ?? null}
                      sessionTodos={sessionTodos}
                      sessionTasks={sessionTasks}
                      workspaceFileItems={workspaceFileItems}
                      permissionMode={permissionMode}
                      yoloMode={yoloMode}
                      onCompactSession={onCompactSession}
                      onOpenRecoveryStrategy={onOpenRecoveryStrategy}
                    />
                  )}
                  {rightTab === 'terminals' && (
                    <RightPanelTerminalsContent
                      terminals={props.sessionTerminals ?? []}
                      runningCount={props.sessionTerminalsRunningCount ?? 0}
                      loading={props.sessionTerminalsLoading ?? false}
                      error={props.sessionTerminalsError ?? null}
                      pendingKillIds={props.sessionTerminalsPendingKillIds ?? EMPTY_KILL_SET}
                      focusTerminalId={props.backgroundTaskPreviewTerminalId ?? null}
                      onKill={props.onKillTerminal}
                      onReload={props.onReloadTerminals}
                      gatewayUrl={gatewayUrl}
                      token={token}
                      sessionId={currentSessionId}
                    />
                  )}
                  {rightTab === 'background' && (
                    <BackgroundTaskPanel
                      model={props.backgroundTaskModel ?? EMPTY_BACKGROUND_TASK_MODEL}
                      loading={props.sessionTerminalsLoading ?? false}
                      error={props.sessionTerminalsError ?? null}
                      lastSyncedAtMs={props.sessionTerminalsLastSyncedAtMs ?? null}
                      stoppingSubAgentIds={props.stoppingSubAgentIds ?? EMPTY_BACKGROUND_ID_SET}
                      pendingKillIds={props.sessionTerminalsPendingKillIds ?? EMPTY_KILL_SET}
                      onReloadTerminals={props.onReloadTerminals ?? NOOP_BACKGROUND_PANEL_CALLBACK}
                      onOpenSession={openChildSessionInspector}
                      onStopSubagent={props.onStopSubagent ?? NOOP_BACKGROUND_PANEL_CALLBACK}
                      onStopAllSubagents={
                        props.onStopAllSubagents ?? NOOP_BACKGROUND_PANEL_CALLBACK
                      }
                      onPreviewTerminal={props.onPreviewTerminal ?? NOOP_BACKGROUND_PANEL_CALLBACK}
                      onKillTerminal={props.onKillTerminal ?? NOOP_BACKGROUND_PANEL_CALLBACK}
                    />
                  )}
                  {rightTab === 'mcp' && (
                    <div style={sharedUiThemeVars}>
                      <MCPServerList servers={mcpServers} onRetry={onRetryMcpServer} />
                    </div>
                  )}
                  {rightTab === 'skills' && (
                    <SkillSettingsPanel
                      sessionId={currentSessionId}
                      workspacePath={effectiveWorkingDirectory}
                      accessToken={token ?? null}
                      gatewayUrl={gatewayUrl}
                    />
                  )}
                  {rightTab === 'snapshots' && currentSessionId && (
                    <SnapshotTimelinePanel
                      sessionId={currentSessionId}
                      gatewayUrl={gatewayUrl}
                      revision={reviewRevision}
                    />
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}

const DAG_NODE_TYPE_LABELS: Record<DAGNodeInfo['type'], string> = {
  orchestrator: '编排者',
  subagent: '子代理',
  tool: '工具',
  human_input: '用户输入',
};

const DAG_NODE_STATUS_LABELS: Record<DAGNodeInfo['status'], string> = {
  pending: '待开始',
  running: '进行中',
  paused: '已暂停',
  completed: '已完成',
  failed: '失败',
  skipped: '已跳过',
};

function DagNodeDetailStrip({ node, onClose }: { node: DAGNodeInfo; onClose: () => void }) {
  return (
    <div
      data-testid="dag-node-detail-strip"
      style={{
        margin: 0,
        padding: '6px 8px',
        borderRadius: 8,
        border: '1px solid color-mix(in oklch, var(--accent) 24%, var(--border-default))',
        background: 'color-mix(in oklch, var(--accent) 8%, var(--bg-overlay))',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
        flexShrink: 0,
      }}
    >
      <div style={{ minWidth: 0, fontSize: 10.5, color: 'var(--fg-default)' }}>
        <span style={{ color: 'var(--accent)', fontWeight: 700 }}>{node.label}</span>
        <span style={{ color: 'var(--fg-muted)' }}>
          {' '}
          · {DAG_NODE_TYPE_LABELS[node.type]} · {DAG_NODE_STATUS_LABELS[node.status]}
        </span>
      </div>
      <button
        type="button"
        onClick={onClose}
        style={{
          borderRadius: 999,
          border: '1px solid color-mix(in oklch, var(--accent) 26%, var(--border-default))',
          background: 'color-mix(in oklch, var(--accent) 10%, transparent)',
          color: 'var(--accent)',
          fontSize: 10,
          fontWeight: 700,
          padding: '2px 7px',
          cursor: 'pointer',
          flexShrink: 0,
        }}
      >
        关闭
      </button>
    </div>
  );
}

function RightPanelTerminalsContent({
  terminals,
  runningCount,
  loading,
  error,
  pendingKillIds,
  focusTerminalId,
  onKill,
  onReload,
  gatewayUrl,
  token,
  sessionId,
}: {
  terminals: SessionTerminalView[];
  runningCount: number;
  loading: boolean;
  error: string | null;
  pendingKillIds: Set<string>;
  /** 由后台面板跳转选中的终端：进入时自动展开并滚动到该行。 */
  focusTerminalId?: string | null;
  onKill?: (terminalId: string) => Promise<void>;
  onReload?: () => void;
  gatewayUrl: string;
  token: string | null | undefined;
  sessionId: string | null;
}) {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [batchBusy, setBatchBusy] = useState(false);
  const focusRowRef = useRef<HTMLDivElement | null>(null);
  const filter = useSessionTerminalFilter();

  useEffect(() => {
    if (!focusTerminalId) return;
    // 后台面板跳转过来时展开目标行；滚动放到下一帧，确保展开后的行已完成布局。
    setExpandedId(focusTerminalId);
    const frame = requestAnimationFrame(() => {
      const node = focusRowRef.current;
      // jsdom 不实现 scrollIntoView：守卫后组件测试不会因此抛错。
      if (node && typeof node.scrollIntoView === 'function') {
        node.scrollIntoView({ block: 'nearest' });
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [focusTerminalId]);

  const active = terminals.filter((t) => ACTIVE_TERMINAL_STATUSES.has(t.status));
  const closed = terminals.filter((t) => !ACTIVE_TERMINAL_STATUSES.has(t.status));
  const visible = filterSessionTerminals([...active, ...closed], filter);
  const visibleActive = visible.filter((t) => ACTIVE_TERMINAL_STATUSES.has(t.status));
  const visibleClosed = visible.filter((t) => !ACTIVE_TERMINAL_STATUSES.has(t.status));

  const handleKillAllActive = async (): Promise<void> => {
    if (!onKill) return;
    // try/finally 下沉到模块级 `runRightPanelBatchActionOnce`（见其注释）。
    await runRightPanelBatchActionOnce({
      setBusy: setBatchBusy,
      run: async () => {
        await Promise.all(visibleActive.map((t) => onKill(t.terminalId)));
      },
    });
  };

  const handleDeleteAllClosed = async (): Promise<void> => {
    if (!sessionId || !token) return;
    // 同上；清理完成后额外触发一次刷新（与原 finally 顺序一致：先清 busy 再刷新）。
    await runRightPanelBatchActionOnce({
      setBusy: setBatchBusy,
      onFinally: () => {
        onReload?.();
      },
      run: async () => {
        await Promise.all(
          visibleClosed.map((t) =>
            deleteSessionTerminal({ gatewayUrl, sessionId, terminalId: t.terminalId, token }).catch(
              () => undefined,
            ),
          ),
        );
      },
    });
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <span style={{ fontSize: 11, color: 'var(--fg-muted)' }}>
          {runningCount > 0 ? `${runningCount} 个运行中` : '无运行中终端'}
          {' / '}共 {terminals.length} 条
        </span>
        {onReload && (
          <button
            type="button"
            onClick={onReload}
            style={{
              fontSize: 10,
              border: '1px solid var(--border-subtle)',
              background: 'transparent',
              color: 'var(--fg-default)',
              padding: '2px 8px',
              borderRadius: 5,
              cursor: 'pointer',
            }}
          >
            刷新
          </button>
        )}
        {loading && <span style={{ fontSize: 10, color: 'var(--fg-muted)' }}>加载中…</span>}
      </div>
      {terminals.length > 0 && (
        <TerminalListToolbar
          compact
          totalCount={terminals.length}
          activeCount={active.length}
          closedCount={closed.length}
          batchActiveCount={visibleActive.length}
          batchCleanupCount={visibleClosed.length}
          filter={filter}
          busy={batchBusy}
          onKillAllActive={onKill ? handleKillAllActive : undefined}
          onCleanupAllClosed={handleDeleteAllClosed}
        />
      )}
      {error && (
        <div style={{ fontSize: 11, color: 'var(--danger)', padding: '4px 0' }}>{error}</div>
      )}
      {visible.length === 0 ? (
        terminals.length === 0 ? (
          <div style={{ fontSize: 11, color: 'var(--fg-muted)', padding: '6px 2px' }}>
            当前会话还没有跑过终端命令。
          </div>
        ) : (
          <TerminalListNoMatch onReset={filter.reset} />
        )
      ) : (
        visible.map((terminal) => {
          const isActive = ACTIVE_TERMINAL_STATUSES.has(terminal.status);
          const isExpanded = expandedId === terminal.terminalId;
          const isPendingKill = pendingKillIds.has(terminal.terminalId);
          const isFocused = focusTerminalId === terminal.terminalId;
          const statusColor = TERMINAL_STATUS_COLORS[terminal.status] ?? 'var(--fg-muted)';
          const statusLabel = TERMINAL_STATUS_LABELS[terminal.status] ?? terminal.status;
          return (
            <div
              key={terminal.terminalId}
              ref={isFocused ? focusRowRef : undefined}
              data-terminal-id={terminal.terminalId}
              data-focused={isFocused ? 'true' : undefined}
              style={{
                border: isFocused
                  ? '1px solid color-mix(in oklch, var(--accent) 45%, var(--border-default))'
                  : '1px solid var(--border-subtle)',
                borderRadius: 8,
                padding: '8px 10px',
                background: isFocused
                  ? 'color-mix(in oklch, var(--accent) 8%, var(--bg-overlay))'
                  : isActive
                    ? 'color-mix(in oklch, var(--bg-overlay) 94%, var(--success) 6%)'
                    : 'var(--bg-overlay)',
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <span
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                    padding: '1px 7px',
                    borderRadius: 9999,
                    fontSize: 10,
                    fontWeight: 600,
                    color: statusColor,
                    background: `${statusColor}1a`,
                  }}
                >
                  <span
                    style={{
                      width: 6,
                      height: 6,
                      borderRadius: '50%',
                      background: statusColor,
                      animation: isActive ? 'pulse 1.4s ease-in-out infinite' : undefined,
                    }}
                  />
                  {statusLabel}
                </span>
                <code
                  style={{
                    flex: 1,
                    minWidth: 0,
                    overflow: 'hidden',
                    whiteSpace: 'nowrap',
                    textOverflow: 'ellipsis',
                    fontSize: 11,
                    fontFamily: 'var(--font-mono, monospace)',
                    color: 'var(--fg-strong)',
                  }}
                  title={terminal.command}
                >
                  {terminal.command}
                </code>
                <button
                  type="button"
                  onClick={() => setExpandedId(isExpanded ? null : terminal.terminalId)}
                  style={{
                    fontSize: 10,
                    border: '1px solid var(--border-subtle)',
                    background: 'transparent',
                    color: 'var(--fg-default)',
                    padding: '2px 7px',
                    borderRadius: 5,
                    cursor: 'pointer',
                  }}
                >
                  {isExpanded ? '收起' : '详情'}
                </button>
                {isActive && onKill ? (
                  <button
                    type="button"
                    disabled={isPendingKill}
                    onClick={() => void onKill(terminal.terminalId)}
                    style={{
                      fontSize: 10,
                      fontWeight: 600,
                      border: '1px solid color-mix(in srgb, var(--danger) 50%, transparent)',
                      background: 'color-mix(in srgb, var(--danger) 14%, transparent)',
                      color: 'var(--danger)',
                      padding: '2px 7px',
                      borderRadius: 5,
                      cursor: isPendingKill ? 'wait' : 'pointer',
                      opacity: isPendingKill ? 0.6 : 1,
                    }}
                  >
                    {isPendingKill ? '终止中…' : '终止'}
                  </button>
                ) : !isActive && sessionId && token ? (
                  <button
                    type="button"
                    onClick={() => {
                      void deleteSessionTerminal({
                        gatewayUrl,
                        sessionId,
                        terminalId: terminal.terminalId,
                        token,
                      }).then(() => onReload?.());
                    }}
                    style={{
                      fontSize: 10,
                      border: '1px solid var(--border-subtle)',
                      background: 'transparent',
                      color: 'var(--fg-muted)',
                      padding: '2px 7px',
                      borderRadius: 5,
                      cursor: 'pointer',
                    }}
                  >
                    清理
                  </button>
                ) : null}
              </div>
              <div
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  gap: 10,
                  fontSize: 10,
                  color: 'var(--fg-muted)',
                }}
              >
                <span>{terminal.toolName}</span>
                <span
                  style={{
                    maxWidth: 200,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                  title={terminal.cwd}
                >
                  {terminal.cwd}
                </span>
                {terminal.exitCode !== undefined && (
                  <span
                    style={{
                      color: terminal.exitCode === 0 ? 'var(--success)' : 'var(--danger)',
                    }}
                  >
                    exit {terminal.exitCode}
                  </span>
                )}
              </div>
              {isExpanded && (
                <pre
                  style={{
                    margin: 0,
                    padding: '6px 8px',
                    background: 'var(--bg-overlay)',
                    color: 'var(--fg-default)',
                    border: '1px solid var(--border-subtle)',
                    borderRadius: 6,
                    maxHeight: 220,
                    overflow: 'auto',
                    whiteSpace: 'pre-wrap',
                    wordBreak: 'break-word',
                    fontFamily: 'var(--font-mono, monospace)',
                    fontSize: 10.5,
                    lineHeight: 1.45,
                  }}
                >
                  {terminalPreviewTail(terminal.outputTail)}
                </pre>
              )}
            </div>
          );
        })
      )}
    </div>
  );
}

// `mcp__lsp__*` 排在 `mcp_` 之前判定：虚拟 LSP MCP 属于语言服务，不该落进「网络」。
const TOOL_FILTER_LSP_PREFIXES = ['lsp_', 'mcp__lsp__', 'ast_grep'];
const TOOL_FILTER_FILE_PREFIXES = ['read', 'write', 'edit', 'glob', 'multi_edit', 'workspace_'];
const TOOL_FILTER_NETWORK_PREFIXES = [
  'webfetch',
  'websearch',
  'web_search',
  'google_search',
  'playwright',
  'mcp_',
];

function matchesToolFilterCategory(
  toolName: string,
  category: 'all' | 'lsp' | 'file' | 'network' | 'other',
): boolean {
  if (category === 'all') return true;
  const n = toolName.toLowerCase();
  if (category === 'lsp') return TOOL_FILTER_LSP_PREFIXES.some((p) => n.startsWith(p));
  if (category === 'file') return TOOL_FILTER_FILE_PREFIXES.some((p) => n.startsWith(p));
  if (category === 'network') return TOOL_FILTER_NETWORK_PREFIXES.some((p) => n.startsWith(p));
  return (
    !TOOL_FILTER_LSP_PREFIXES.some((p) => n.startsWith(p)) &&
    !TOOL_FILTER_FILE_PREFIXES.some((p) => n.startsWith(p)) &&
    !TOOL_FILTER_NETWORK_PREFIXES.some((p) => n.startsWith(p))
  );
}

function matchesToolSearchQuery(toolCall: ToolCallCardEntry, query: string): boolean {
  const keyword = query.trim().toLowerCase();
  if (keyword.length === 0) return true;
  return [toolCall.toolName, toolCall.requestId]
    .filter((field): field is string => Boolean(field))
    .some((field) => field.toLowerCase().includes(keyword));
}

function ToolsPanel({
  toolCallCards,
  toolFilter,
  setToolFilter,
  focusedRequestId,
  focusedToolCount,
  focusedRequestSummary,
  openChildSessionInspector,
  taskToolRuntimeLookup,
  resolveTaskToolRuntimeSnapshot,
  selectedChildSessionId,
}: {
  toolCallCards: ToolCallCardEntry[];
  toolFilter: string;
  setToolFilter: (f: 'all' | 'lsp' | 'file' | 'network' | 'other') => void;
  focusedRequestId: string | null;
  focusedToolCount: number;
  focusedRequestSummary: string | null;
  openChildSessionInspector: (sessionId: string) => void;
  taskToolRuntimeLookup: TaskToolRuntimeLookup | undefined;
  resolveTaskToolRuntimeSnapshot: (
    input: Record<string, unknown>,
    output: unknown,
    lookup: TaskToolRuntimeLookup | undefined,
    toolCallId?: string,
  ) => TaskToolRuntimeSnapshot | undefined;
  selectedChildSessionId: string | null;
}) {
  const [searchQuery, setSearchQuery] = useState('');
  const isInFocusedScope = Boolean(focusedRequestId);
  const scopedToolCallCards = focusedRequestId
    ? toolCallCards.filter((tc) => tc.requestId === focusedRequestId)
    : toolCallCards;
  const categoryCounts = (['all', 'lsp', 'file', 'network', 'other'] as const).map((f) => ({
    id: f,
    count: scopedToolCallCards.filter((tc) => matchesToolFilterCategory(tc.toolName, f)).length,
  }));
  const filtered = scopedToolCallCards.filter(
    (tc) =>
      matchesToolFilterCategory(tc.toolName, toolFilter as (typeof categoryCounts)[number]['id']) &&
      matchesToolSearchQuery(tc, searchQuery),
  );
  const scopeVisibleCount = scopedToolCallCards.length;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      {isInFocusedScope && (
        <RequestScopeEffectNote
          title="当前工具视图已聚焦"
          requestId={focusedRequestId ?? 'unknown-request'}
          visibleCount={scopeVisibleCount}
          totalCount={focusedToolCount}
          summary={focusedRequestSummary ?? '当前已限制到单个 request。'}
          description="工具分类筛选只会在这个 request 的工具调用范围内继续细分。"
        />
      )}
      <input
        type="search"
        value={searchQuery}
        onChange={(event) => setSearchQuery(event.target.value)}
        placeholder="搜索工具名 / requestId…"
        style={{
          borderRadius: 8,
          border: '1px solid var(--border-default)',
          background: 'var(--bg-overlay)',
          color: 'var(--fg-strong)',
          fontSize: 11,
          padding: '5px 8px',
        }}
      />
      <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
        {categoryCounts.map(({ id: f, count }) => (
          <button
            key={f}
            type="button"
            onClick={() => setToolFilter(f)}
            style={{
              minHeight: 22,
              padding: '0 7px',
              borderRadius: 999,
              border:
                toolFilter === f
                  ? '1px solid color-mix(in oklch, var(--accent) 26%, var(--border-default))'
                  : '1px solid var(--border-subtle)',
              fontSize: 10,
              fontWeight: 600,
              cursor: 'pointer',
              background:
                toolFilter === f
                  ? 'color-mix(in oklch, var(--accent) 14%, var(--bg-overlay))'
                  : 'var(--bg-overlay)',
              color: toolFilter === f ? 'var(--accent)' : 'var(--fg-muted)',
            }}
          >
            {f === 'all'
              ? '全部'
              : f === 'lsp'
                ? 'LSP'
                : f === 'file'
                  ? '文件'
                  : f === 'network'
                    ? '网络'
                    : '其他'}{' '}
            ({count})
          </button>
        ))}
      </div>
      {filtered.length > 0 ? (
        filtered.map((toolCall, index) =>
          isSubagentToolName(toolCall.toolName) ? (
            <TaskToolInline
              key={`${toolCall.toolName}-${index}`}
              toolCallId={toolCall.toolCallId}
              toolName={toolCall.toolName}
              input={toolCall.input}
              output={toolCall.output}
              isError={toolCall.isError}
              status={toolCall.status}
              onOpenChildSession={openChildSessionInspector}
              runtimeSnapshot={resolveTaskToolRuntimeSnapshot(
                toolCall.input,
                toolCall.output,
                taskToolRuntimeLookup,
                toolCall.toolCallId,
              )}
              selectedChildSessionId={selectedChildSessionId}
            />
          ) : (
            <ToolCallCard
              key={`${toolCall.toolName}-${index}`}
              toolCallId={toolCall.toolCallId}
              toolName={toolCall.toolName}
              input={toolCall.input}
              output={toolCall.output}
              isError={toolCall.isError}
              resumedAfterApproval={toolCall.resumedAfterApproval}
              status={toolCall.status}
            />
          ),
        )
      ) : (
        <div style={{ fontSize: 11, color: 'var(--fg-muted)', padding: '6px 2px' }}>
          暂无工具调用记录
        </div>
      )}
    </div>
  );
}
