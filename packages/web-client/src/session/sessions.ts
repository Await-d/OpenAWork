import type {
  CreatedSessionModelConfig,
  FileBackupKind,
  FileChangeGuaranteeLevel,
  FileChangeSourceKind,
  FileDiffContent,
  Message,
  RunEvent,
  TaskTimeoutSource,
  WorkflowRuntimeState,
} from '@openAwork/shared';
import type { PendingPermissionRequest, PermissionDecision } from './permissions.js';
import type { PendingQuestionRequest } from './questions.js';
import type { SessionCheckpointFrameValue } from '../infra/notification-events.js';
import { normalizePendingQuestionRequests } from './question-normalization.js';
import { fetchWithTimeout, HttpError, isGenericFetchErrorMessage } from '../gateway/http.js';

export type SessionSnapshotScopeKind = 'request' | 'backup' | 'scope' | 'unknown';

export interface SharedSessionPermissionReplyInput {
  alwaysOverride?: string[];
  decision: PermissionDecision;
  requestId: string;
}

export type SessionFileReviewDecision = 'accepted' | 'rejected';

export interface SessionFileDiffEntry extends Omit<FileDiffContent, 'before' | 'after'> {
  before?: string;
  after?: string;
  reviewStatus?: SessionFileReviewDecision;
  revertRequestId?: string | null;
  /** 团队合并文件变更时，该条记录实际所属的后代会话（单会话响应不带）。 */
  sessionId?: string;
}

export interface SessionFileReviewInput {
  requestId: string;
  filePath: string;
  decision: SessionFileReviewDecision;
  forceConflicts?: boolean;
  /** 团队合并文件变更：实际产生该变更的后代会话 id（缺省即当前会话）。 */
  sourceSessionId?: string;
}

export interface SessionFileReviewResult {
  decision: {
    requestId: string;
    filePath: string;
    decision: SessionFileReviewDecision;
    createdAt: string;
  };
  revertClientRequestId: string | null;
}

export interface SessionFileContentRevertInput {
  /** 本次回滚命中的变更块编号，仅用于审计（服务端不解释它）。 */
  blockIds?: string[];
  filePath: string;
  /**
   * 合成后的目标内容：把选中的变更块替换回 before 版本后的全文。
   *
   * 服务端不会重新推导它——变更块是展示层的产物（顺序编号），只有渲染方知道
   * 用户点的是哪一块；服务端只负责「当前磁盘是否仍是我看到的那一版」这道门。
   */
  nextContent: string;
  /** 该文件当前最新一条 diff 记录的请求 id，用于定位 workspace root 与归属。 */
  requestId: string;
  /** 团队合并文件变更：实际产生该变更的后代会话 id（缺省即当前会话）。 */
  sourceSessionId?: string;
}

export interface SessionFileContentRevertResult {
  diff: SessionFileDiffEntry;
  filePath: string;
  revertClientRequestId: string;
}

export interface SessionSnapshotSummary {
  additions: number;
  deletions: number;
  files: number;
  guaranteeLevel?: FileChangeGuaranteeLevel;
  sourceKinds?: FileChangeSourceKind[];
}

export interface SessionFileChangesSummary {
  acceptedCount?: number;
  latestSnapshotAt?: string;
  latestSnapshotRef?: string;
  latestSnapshotScopeKind?: SessionSnapshotScopeKind;
  rejectedCount?: number;
  snapshotCount: number;
  sourceKinds: FileChangeSourceKind[];
  totalAdditions: number;
  totalDeletions: number;
  totalFileDiffs: number;
  weakestGuaranteeLevel?: FileChangeGuaranteeLevel;
}

export interface SessionSnapshot {
  clientRequestId?: string;
  createdAt: string;
  files?: SessionFileDiffEntry[];
  scopeKind: SessionSnapshotScopeKind;
  sessionId?: string;
  snapshotRef: string;
  summary: SessionSnapshotSummary;
}

export interface SessionFileChangesProjection {
  fileDiffs: SessionFileDiffEntry[];
  snapshots: SessionSnapshot[];
  summary: SessionFileChangesSummary;
}

export interface SessionSnapshotComparisonEntry {
  after?: string;
  before?: string;
  changed: boolean;
  file: string;
  fromExists: boolean;
  fromStatus?: 'added' | 'deleted' | 'modified';
  toExists: boolean;
  toStatus?: 'added' | 'deleted' | 'modified';
}

export interface SessionSnapshotComparisonResult {
  comparison: SessionSnapshotComparisonEntry[];
  from: SessionSnapshot;
  to: SessionSnapshot;
}

export interface SessionFileBackupTarget {
  backupId: string;
  contentFormat?: string;
  contentHash: string;
  contentTier: string;
  createdAt?: string;
  filePath: string;
  kind: FileBackupKind;
  requestId?: string;
  sourceTool?: string;
  toolCallId?: string;
}

export interface SessionRestoreHashValidation {
  available: boolean;
  lineCount?: number;
  matchesExpectedAfter?: boolean;
  matchesExpectedBefore?: boolean;
}

export interface SessionRestoreWorkspaceConflict {
  change?: unknown;
  filePath: string;
}

export interface SessionRestoreWorkspaceReview {
  available: boolean;
  conflicts: SessionRestoreWorkspaceConflict[];
  dirtyCount: number;
  reason?: string;
  workspaceRoot?: string;
}

export interface SessionRestorePreviewDiff {
  changed: boolean;
  diff: SessionFileDiffEntry;
}

export interface SessionSnapshotRestorePreviewDiff extends SessionRestorePreviewDiff {
  currentExists: boolean;
  hashValidation: SessionRestoreHashValidation;
  validPath: boolean;
}

export interface SessionBackupRestorePreviewResult {
  hashValidation: SessionRestoreHashValidation;
  mode: 'backup';
  preview: SessionRestorePreviewDiff;
  target: SessionFileBackupTarget;
  validateOnly: true;
  validation: {
    backupContentAvailable: boolean;
    canRestore: boolean;
    currentExists: boolean;
    validPath: boolean;
  };
  workspaceReview: SessionRestoreWorkspaceReview;
}

export interface SessionSnapshotRestorePreviewResult {
  mode: 'snapshot';
  preview: SessionSnapshotRestorePreviewDiff[];
  target: SessionSnapshot;
  validateOnly: true;
  validation: {
    canRestore: boolean;
    fileCount: number;
  };
  workspaceReview: SessionRestoreWorkspaceReview;
}

export type SessionRestorePreviewResult =
  SessionBackupRestorePreviewResult | SessionSnapshotRestorePreviewResult;

export interface SessionRestoreApplyResult {
  applied: true;
  clientRequestId: string;
  fileCount: number;
  mode: 'backup' | 'snapshot';
}

export interface SessionFileChangesQueryOptions {
  /** 是否把当前会话的后代会话变更一并合并返回（团队「变更」tab 使用）。 */
  includeDescendants?: boolean;
  includeText?: boolean;
  signal?: AbortSignal;
}

export interface SessionSnapshotQueryOptions {
  includeText?: boolean;
  signal?: AbortSignal;
}

export interface SessionSnapshotCompareOptions {
  from: string;
  includeText?: boolean;
  signal?: AbortSignal;
  to: string;
}

export interface SessionRestorePreviewInput {
  backupId?: string;
  includeText?: boolean;
  snapshotRef?: string;
}

export interface SessionRestoreApplyInput extends SessionRestorePreviewInput {
  forceConflicts?: boolean;
}

export interface SessionTurnDiffFileSummary {
  additions: number;
  deletions: number;
  file: string;
  guaranteeLevel?: 'strong' | 'medium' | 'weak';
  sourceKind?:
    | 'structured_tool_diff'
    | 'session_snapshot'
    | 'restore_replay'
    | 'workspace_reconcile'
    | 'manual_revert';
  status?: 'added' | 'deleted' | 'modified';
}

export interface SessionTurnDiffReadModel {
  debugSurface: {
    requestFileChangesRouteTemplate: string;
    restorePreviewRoute: string;
    sessionFileChangesRoute: string;
    snapshotCompareRoute: string;
    snapshotDetailRouteTemplate: string;
  };
  sessionSummary: {
    latestSnapshotAt?: string;
    latestSnapshotRef?: string;
    latestSnapshotScopeKind?: 'request' | 'backup' | 'scope' | 'unknown';
    snapshotCount: number;
    sourceKinds: Array<
      | 'structured_tool_diff'
      | 'session_snapshot'
      | 'restore_replay'
      | 'workspace_reconcile'
      | 'manual_revert'
    >;
    totalAdditions: number;
    totalDeletions: number;
    totalFileDiffs: number;
    turnCount: number;
    weakestGuaranteeLevel?: 'strong' | 'medium' | 'weak';
  };
  turns: Array<{
    clientRequestId: string;
    createdAt: string;
    files: SessionTurnDiffFileSummary[];
    snapshotRef: string;
    summary: {
      additions: number;
      deletions: number;
      files: number;
      guaranteeLevel?: 'strong' | 'medium' | 'weak';
      scopeKind: 'request' | 'backup' | 'scope' | 'unknown';
      sourceKinds?: Array<
        | 'structured_tool_diff'
        | 'session_snapshot'
        | 'restore_replay'
        | 'workspace_reconcile'
        | 'manual_revert'
      >;
    };
  }>;
}

export interface SessionTodo {
  content: string;
  lane?: 'main' | 'temp';
  status: 'pending' | 'in_progress' | 'completed' | 'cancelled';
  priority: 'high' | 'medium' | 'low';
}

export interface SessionTodoLanes {
  main: SessionTodo[];
  temp: SessionTodo[];
}

export interface SessionWorkspaceBinding {
  root: string;
  kind: 'directory' | 'worktree';
  repoRoot?: string;
  branch?: string;
  baseRef?: string;
  importedAt?: string;
}

export interface SessionWorktreeInspection {
  root: string;
  repoRoot: string;
  branch: string | null;
  head: string | null;
  detached: boolean;
  dirty: boolean;
  dirtyCount: number;
  standalone: boolean;
}

export interface SessionWorktreeImportResult {
  ok: true;
  workspace: SessionWorkspaceBinding;
  workingDirectory: string;
  inspection: SessionWorktreeInspection;
  warped: boolean;
}

export interface SessionWorktreeCleanupResult {
  ok: true;
  removedPath: string;
  preservedBranch: string;
  branchMerged: boolean;
  unmergedCommitCount: number;
}

export type SessionWorktreeCreateJobStatus =
  'queued' | 'creating' | 'including' | 'binding' | 'completed' | 'failed' | 'cancelled';

export interface SessionWorktreeCreateJobStep {
  at: string;
  step: string;
  progress: number;
  message: string;
}

export interface SessionWorktreeIncludeResult {
  copiedFiles: number;
  copiedBytes: number;
  linkedDirs: number;
  skipped: string[];
  truncated: boolean;
}

export interface SessionWorktreeUncommittedCopyResult {
  trackedPatchApplied: boolean;
  untrackedFilesCopied: number;
  untrackedBytesCopied: number;
  skipped: string[];
}

export interface SessionWorktreeProvisionRollback {
  attempted: boolean;
  removedWorktree: boolean;
  deletedBranch: boolean;
  errors: string[];
}

export interface SessionWorktreeCreateJob {
  id: string;
  sessionId: string;
  userId: string;
  status: SessionWorktreeCreateJobStatus;
  step: string;
  progress: number;
  message: string;
  repoRoot: string | null;
  path: string | null;
  branch: string | null;
  baseRef: string | null;
  force: boolean;
  copyUncommitted: boolean;
  include: SessionWorktreeIncludeResult | null;
  uncommittedCopy: SessionWorktreeUncommittedCopyResult | null;
  workspace: SessionWorkspaceBinding | null;
  error: string | null;
  errorCode: string | null;
  rollback: SessionWorktreeProvisionRollback | null;
  cancelRequested: boolean;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  steps: SessionWorktreeCreateJobStep[];
}

export interface SessionWorktreeCreateInput {
  repoRoot?: string;
  targetPath?: string;
  branchName?: string;
  baseRef?: string;
  force?: boolean;
  copyUncommitted?: boolean;
}

export interface Session {
  id: string;
  title?: string;
  createdAt?: number;
  updatedAt?: number;
  parentSessionId?: string | null;
  team_parent_session_id?: string | null;
  state_status?: 'idle' | 'running' | 'paused';
  /**
   * 最近一轮的终态结果（与 `state_status` 正交）。
   *
   * `state_status` 只表达「此刻在不在跑」，失败后回落到 `idle`，列表上就看不出
   * 「上一轮炸了」。服务端在收尾时写这一列：正常 `completed`、用户停止 `cancelled`、
   * 失败 `error`；起流时清空（重试后旧的失败标识消失）。
   */
  last_turn_status?: 'completed' | 'cancelled' | 'error' | null;
  role_layer?: string | null;
  substate?: string | null;
  messages?: Message[];
  /**
   * 会话内消息总条数（服务端 `message_v2` 行数）。
   *
   * `/recovery` 的**子会话预览**在 `childTurnLimit=0` 时 `messages` 恒为空数组，
   * 条数只能从这里取——不要再回落到 `messages.length`（那会恒显示 0 条）。
   */
  messageCount?: number;
  metadata_json?: string;
  workflowRuntime?: WorkflowRuntimeState;
  runEvents?: RunEvent[];
  todos?: SessionTodo[];
  fileChangesSummary?: SessionFileChangesSummary;
}

/** 一轮提问的台账条目（`GET /sessions/:id/turns`）。 */
export interface SessionTurnSummaryRecord {
  /** 该轮 user 消息 id，用作消息锚点。 */
  messageId: string;
  /** 真实轮次号（1 基，按会话内全部 user 消息计）。 */
  ordinal: number;
  /** 压平后的原文摘要（可能为空：纯图片 / 纯附件提问）。 */
  preview: string;
  /** 该消息时间戳（epoch ms）。 */
  createdAt: number;
}

/** 轮次台账分页。 */
export interface SessionTurnsPage {
  /** 旧 → 新。 */
  turns: SessionTurnSummaryRecord[];
  /** 会话内 user 消息总数。 */
  total: number;
  /** 是否还有更早的页。 */
  more: boolean;
  /** 传回 `before` 可翻到更早一页。 */
  cursor?: string;
}

export interface SessionMessagesPage {
  messages: Message[];
  more: boolean;
  nextCursor?: string;
}

export interface SharedSessionCommentRecord {
  authorEmail: string;
  content: string;
  createdAt: string;
  id: string;
  sessionId: string;
}

export interface SharedSessionPresenceRecord {
  active: boolean;
  firstSeenAt: string;
  lastSeenAt: string;
  viewerEmail: string;
  viewerUserId: string;
}

export type SharedSessionPermission = 'view' | 'comment' | 'operate';

export interface SharedSessionSummaryRecord {
  sessionId: string;
  title: string | null;
  stateStatus: string;
  workspacePath: string | null;
  sharedByEmail: string;
  permission: SharedSessionPermission;
  createdAt: string;
  updatedAt: string;
  shareCreatedAt: string;
  shareUpdatedAt: string;
}

export interface SharedSessionDetailRecord {
  comments: SharedSessionCommentRecord[];
  pendingPermissions: PendingPermissionRequest[];
  pendingQuestions: PendingQuestionRequest[];
  presence: SharedSessionPresenceRecord[];
  share: SharedSessionSummaryRecord;
  session: Session;
}

export interface SharedSessionCommentActionResult {
  comment: SharedSessionCommentRecord;
  detail?: SharedSessionDetailRecord;
}

export interface SharedSessionDetailActionResult {
  detail?: SharedSessionDetailRecord;
  ok: true;
}

export interface SessionImportInput {
  exportedAt?: string;
  id?: string;
  messages?: unknown[];
}

export interface SessionImportResult {
  sessionId: string;
}

export interface SessionSearchResult {
  createdAtMs: number;
  messageId: string;
  role: string;
  sessionId: string;
  snippet: string;
  title: string | null;
  updatedAt: string;
}

export type SessionMessageRatingValue = 'up' | 'down';

export interface SessionMessageRatingRecord {
  messageId: string;
  notes: string | null;
  rating: SessionMessageRatingValue;
  reason: string | null;
  updatedAt: string;
}

export interface SessionActiveStream {
  clientRequestId: string;
  heartbeatAtMs: number;
  lastSeq: number;
  sessionId: string;
  startedAtMs: number;
}

export interface SessionRecoveryReadModel {
  activeStream: SessionActiveStream | null;
  children: Session[];
  pendingPermissions: PendingPermissionRequest[];
  pendingQuestions: PendingQuestionRequest[];
  ratings: SessionMessageRatingRecord[];
  /**
   * 活跃 run scope 的高水位 seq —— **所有模式都会返回**，不是增量模式专属。
   *
   * 两个用途：
   * - 增量续读：请求带 `runEventAfterSeq` 时，`session.runEvents` 是**增量**而非全量，
   *   本字段是这批增量里实际交付到的最大 seq，下次请求用它作为新的 `runEventAfterSeq`；
   * - 非增量（全量 / `runEventLimit` 尾部窗口）：本字段是该 scope 一共产到了哪里。
   *   客户端据此判断「本地已重建的内容覆盖到哪个 seq」，作为 attach 的**排他**游标
   *   （`afterSeq`），把已持有内容与新增量精确切开 —— 少了它就只能从 0 重放（内容
   *   重复）或从最新 seq 接（内容缺失）。
   *
   * 只有两种情况为 null / 缺省：没有活跃 scope，或本次增量请求没有任何新事件。
   * 后者的调用方必须保持原游标，**不要**回退到 0。
   */
  runEventCursor?: number | null;
  session: Session;
  tasks: SessionTask[];
  todoLanes: SessionTodoLanes;
  totalMessageCount?: number;
  totalTurnCount?: number | null;
}

export interface SessionRecoveryLoadResult {
  errorMessage?: string;
  ok: boolean;
  recovery?: SessionRecoveryReadModel;
  retryable: boolean;
  status?: number;
}

export interface SessionLoadResult {
  errorMessage?: string;
  ok: boolean;
  retryable: boolean;
  session?: Session;
  status?: number;
}

export interface SessionStatusReadModel {
  /**
   * 会话运行态（网关持久化值）。
   *
   * `/status` 过去不返回它，于是客户端在**没收到 `session.state.changed` 事件**时
   * （页面刚打开、WS 一直不通）无从知道会话在跑还是空闲，只能等 recovery 全量或
   * 15s 的列表刷新。有了它，3s / 15s 的运行态探测就能直接对齐。
   *
   * **可选**：老网关不带该字段，调用方必须按 `undefined` 分支处理（保持旧行为）。
   * 消费方还**必须**只在 `activeStream === null` 时用它修正本地状态——见
   * `use-session-snapshot-loader.ts` 的说明。
   */
  stateStatus?: 'idle' | 'running' | 'paused';
  activeStream: SessionActiveStream | null;
  children: Session[];
  pendingPermissions: PendingPermissionRequest[];
  pendingQuestions: PendingQuestionRequest[];
  tasks: SessionTask[];
  todoLanes: SessionTodoLanes;
  workflowRuntime: WorkflowRuntimeState;
  /**
   * agent 回合并发排队状态（网关侧的全局并发闸门）。
   *
   * `selfQueued` 是**本会话**是否在等执行槽位——由网关精确登记，不是启发式推断。
   * 它与 `activeStream` 互补：排队中 `activeStream` 为 `null`（runtime 心跳尚未启动），
   * 所以只看 `activeStream` 会把「排队」误认为「空闲」，用户就会看到「点了发送没反应」。
   * 旧网关不返回该字段（`undefined`），消费方必须容忍。
   */
  runQueue?: SessionRunQueueState | null;
}

/** 与网关 `SessionRunConcurrencySnapshot` 同形（跨包不复用服务端类型）。 */
export interface SessionRunQueueState {
  /** 本会话是否正在等执行槽位。 */
  selfQueued: boolean;
  /** 全局运行中的 agent 回合数。 */
  active: number;
  /** 全局并发上限。 */
  limit: number;
  /** 全局排队中的交互请求数（含本会话）。 */
  queuedInteractive: number;
  /** 全局排队中的后台请求数（cron / 渠道 / 子代理唤醒等）。 */
  queuedBackground: number;
  /** 排队长度上限。 */
  queueLimit?: number;
  /**
   * 交互回合是否也受闸门约束。默认 `false`：用户自己会话里的回合直接开跑，
   * `selfQueued` 恒为 false（旧网关不返回该字段，按 `false` 理解）。
   */
  interactiveGated?: boolean;
}

export interface SessionTask {
  id: string;
  title: string;
  description?: string;
  status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';
  blockedBy: string[];
  completedSubtaskCount: number;
  parentTaskId?: string;
  readySubtaskCount: number;
  sessionId?: string;
  assignedAgent?: string;
  taskThreadId?: string;
  priority: 'low' | 'medium' | 'high';
  tags: string[];
  createdAt: number;
  updatedAt: number;
  startedAt?: number;
  completedAt?: number;
  depth: number;
  subtaskCount: number;
  unmetDependencyCount: number;
  result?: string;
  errorMessage?: string;
  metadata?: Record<string, unknown>;
  terminalReason?: string;
  timeoutSource?: TaskTimeoutSource;
}

export interface DeleteSessionResult {
  deletedSessionIds: string[];
}

export type DeleteSessionBlockReason = 'pendingInteraction' | 'runtimeThread' | 'state' | 'stream';

export interface DeleteSessionErrorData {
  blockReason?: DeleteSessionBlockReason;
  error?: string;
  sessionId?: string;
  state_status?: string;
}

/**
 * `list()` 固定请求的页大小。达到该长度说明网关可能还有未返回的会话，
 * 调用方**不可**据此认定「未出现 = 已删除」（例如据此清理本地折叠状态）。
 */
export const SESSIONS_LIST_PAGE_LIMIT = 100;

/**
 * 会话列表的 ETag 缓存（按请求 URL 归档，上限封顶防无界增长）。
 *
 * 为什么要它：侧栏每 30s 轮询一次 `/sessions`，而网关会返回 `ETag`；未变化时回 304
 * 且**不跑**对账与序列化。客户端必须把上次的 etag 与结果留在手里才能享受到这个收益。
 *
 * 为什么缓存键里不带 token：ETag 本身已经含用户维度哈希（服务端生成），换账号后旧
 * etag 一定不命中、服务端会正常回 200，因此不需要也不应该把 token 拼进键（那会让每次
 * token 刷新都丢掉缓存）。
 */
const SESSION_LIST_ETAG_CACHE_MAX_ENTRIES = 8;
const sessionListEtagCache = new Map<
  string,
  { etag: string; sessions: Session[]; nextCursor: string | null }
>();

function rememberSessionListEtag(
  requestUrl: string,
  etag: string,
  sessions: Session[],
  nextCursor: string | null,
): void {
  if (
    !sessionListEtagCache.has(requestUrl) &&
    sessionListEtagCache.size >= SESSION_LIST_ETAG_CACHE_MAX_ENTRIES
  ) {
    const oldest = sessionListEtagCache.keys().next();
    if (oldest.done !== true) {
      sessionListEtagCache.delete(oldest.value);
    }
  }
  sessionListEtagCache.set(requestUrl, { etag, sessions, nextCursor });
}

/** 仅供测试：清空 ETag 缓存。 */
export function __resetSessionListEtagCacheForTesting(): void {
  sessionListEtagCache.clear();
}

/**
 * Optional filters that the gateway `/sessions` route honours
 * (P3-PATH, opencode #24849 parity). Older gateway versions ignore
 * unknown query params, so omitting these is safe.
 */
export interface SessionsListOptions {
  /** Absolute filesystem path to scope the list to. */
  path?: string;
  /**
   * When `path` is set, controls whether descendants of that path
   * also match. Defaults to `true` server-side.
   */
  includeDescendants?: boolean;
  /**
   * Scope `path` to a single SSH connection.
   *
   * Only meaningful together with `path`: remote working directories are not
   * unique across hosts, so a bare path filter would also return sessions from
   * any other server carrying the same directory. Omit it to keep the legacy
   * path-only (or local) behaviour.
   */
  sshConnectionId?: string | null;
  /**
   * When `true`, excludes team sessions (identified by `role_layer` column
   * or `teamWorkspaceId` in `metadata_json`) from the result set.
   * Used by the chat sidebar to avoid showing team conversations.
   */
  excludeTeam?: boolean;
  /**
   * 游标分页：上一页响应里的 `nextCursor`（不透明字符串，不要解析）。
   *
   * **不要用 offset 翻页**：列表按活跃度（`updated_at`）排序，翻页途中任何会话被
   * 推高都会让窗口漂移，用户会看到「加载更多之后有会话凭空消失 / 重复」。
   */
  cursor?: string | null;
}

/**
 * 回合回退（turn rollback）回执。
 *
 * 「回退到消息 M」= 撤销 M（含）之后的一切回合产物。回执是前端「作废窗口」的载体：
 * `affectedSessionIds` 内的会话，其落在 `[cutoffTimeMs, tombstoneAtMs)` 区间的时间线
 * 记录（handoff / 任务 / 事件）都视为已作废——即便晚到的 WS 事件把旧状态重新写回，
 * 读取期过滤也会把它们挡掉（多端幂等失效）。
 */
/**
 * 会话列表的一页：`nextCursor` 为 `null` 表示没有更多。
 *
 * 网关满页时才给 `nextCursor`；客户端拿到空数组同样应把 `nextCursor` 置空
 * （满页但恰好没有更多时会返回一个「下一页为空」的游标）。
 */
export interface SessionListPage {
  sessions: Session[];
  nextCursor: string | null;
}

export interface RollbackReceipt {
  sessionId: string;
  cutoffMessageId: string;
  cutoffTimeMs: number;
  tombstoneAtMs: number;
  removedMessageIds: string[];
  invalidatedClientRequestIds: string[];
  affectedSessionIds: string[];
  /**
   * `false` 表示幂等重放的空操作：没有删除任何消息、没有失效任何请求，
   * `cutoffTimeMs` / `tombstoneAtMs` 只是「当前时刻」而非真实回退窗口。
   * 前端据此跳过作废窗口登记；旧网关不返回该字段（`undefined`），
   * 由「两个数组均为空」兜底识别为同一类空操作。
   */
  applied?: boolean;
}

/**
 * `truncateMessages` 的返回结构：消息列表保持向后兼容，
 * `rollback` 是回执（网关未实现回退契约的旧版本返回 `null`，消费方需容忍）。
 */
export interface SessionTruncateMessagesResult {
  messages: Message[];
  rollback: RollbackReceipt | null;
}

/**
 * 回执是否代表「什么都没删」的空操作。
 *
 * 三种来源归一到**唯一**判定（消费方一律用它，不要各自比 `applied`）：
 *   - `applied === false`：网关对「幂等重放 / 定位不到目标消息」的显式标记；
 *   - `applied` 缺席（旧网关）：按「两个归因数组均为空」兜底识别为同一类空操作；
 *   - `null`（更旧的网关不返回回执）：无法判定，按「已生效」处理——此时只能沿用
 *     既有反馈，不得凭猜测宣称「没有可清除的内容」。
 *
 * 两类消费方必须共用本函数：作废窗口登记（空窗口会把右界推到 now，误伤重发回合）
 * 与回退结果反馈（空操作时宣称「后续内容已清除」是假话）。
 */
export function isNoopRollbackReceipt(receipt: RollbackReceipt | null): boolean {
  if (!receipt) return false;
  if (receipt.applied === false) return true;
  if (receipt.applied === true) return false;
  return receipt.removedMessageIds.length === 0 && receipt.invalidatedClientRequestIds.length === 0;
}

export type StopChildrenSkipReason = 'not_found' | 'not_direct_child' | 'already_terminal';

export interface StopChildrenResult {
  stopped: string[];
  skipped: Array<{ childSessionId: string; reason: StopChildrenSkipReason }>;
  failed: Array<{ childSessionId: string; error: string }>;
  interactions: { permissions: number; questions: number };
}

/**
 * `POST /sessions/:id/stream/stop-active` 的结构化结果。
 *
 * 网关侧有两条停止通道：内存里的在飞流表（`in_flight`）与线程级执行句柄
 * （`runtime_handle`，与 `session_runtime_threads` 同生命周期）。二者都可能单独失效，
 * 因此「没停下」与「停在哪一级」必须分开表达 —— 只回一个 boolean 会让前端把
 * 「找不到可中断的执行」和「停住了」混为一谈。
 */
export interface StopActiveStreamResult {
  /** 是否已经停下（含「网关确认没有可中断的执行」）。 */
  stopped: boolean;
  /** 停在哪一级；null 表示未命中任何通道。 */
  stoppedVia: 'in_flight' | 'runtime_handle' | null;
  /**
   * 网关发现「运行线程表说在跑、但本进程没有任何执行引用」（进程重启后的残留行 /
   * 由别的进程驱动），只清理了残留标记。此时实际执行可能仍在别处继续。
   */
  staleRuntimeThread: boolean;
}

export interface SessionsClient {
  list(token: string, options?: SessionsListOptions): Promise<Session[]>;
  /**
   * 会话列表**分页**读取：`cursor` 传上一页的 `nextCursor`。
   *
   * `list()` 是它的一页封装（丢弃游标）；需要「加载更多」的调用方必须用本方法，
   * 否则永远拿不到第二页。
   */
  listPage(token: string, options?: SessionsListOptions): Promise<SessionListPage>;
  /**
   * 确认会话的「上一轮失败」标识（用户打开会话后调用）。
   *
   * 幂等、无返回值：没有失败标识时服务端命中 0 行。调用方应当 fire-and-forget，
   * 不要因为这里失败而阻塞会话打开。
   */
  ackTurnFailure(token: string, sessionId: string): Promise<void>;
  listSharedWithMe(
    token: string,
    options?: { limit?: number; offset?: number; signal?: AbortSignal },
  ): Promise<SharedSessionSummaryRecord[]>;
  create(
    token: string,
    opts?: {
      title?: string;
      metadata?: Record<string, unknown>;
      resolveModelConfig?: { useDefaultModel: boolean; useDefaultThinking: boolean };
    },
  ): Promise<Session & { modelConfig?: CreatedSessionModelConfig }>;
  getResult(
    token: string,
    sessionId: string,
    options?: { includeMessages?: boolean; signal?: AbortSignal },
  ): Promise<SessionLoadResult>;
  /**
   * `includeMessages: false` 只取会话元数据(parentSessionId / workingDirectory /
   * sshConnectionId 等),跳过全量转录 / run event / 文件变更聚合 —— 供只需元数据的
   * 调用方(如沿父链解析工作区)避免把每一级的全量转录都拉回来。
   */
  get(
    token: string,
    sessionId: string,
    options?: { includeMessages?: boolean; signal?: AbortSignal },
  ): Promise<Session>;
  listMessages(
    token: string,
    sessionId: string,
    options?: { before?: string; limit?: number; signal?: AbortSignal },
  ): Promise<SessionMessagesPage>;
  /**
   * 轮次台账：只含 user 消息的轻量索引（真实轮次号 + 摘要 + messageId）。
   *
   * 固定提问条与历史提问跳转列表共用它：从 `messages` 派生只能覆盖已加载范围，
   * 更早的轮次列不出来，序号也只能是窗口内序号。
   */
  listTurns(
    token: string,
    sessionId: string,
    options?: { before?: string; limit?: number; signal?: AbortSignal },
  ): Promise<SessionTurnsPage>;
  getSharedWithMe(
    token: string,
    sessionId: string,
    options?: { signal?: AbortSignal },
  ): Promise<SharedSessionDetailRecord>;
  createSharedComment(
    token: string,
    sessionId: string,
    input: { content: string },
  ): Promise<SharedSessionCommentActionResult>;
  touchSharedPresence(token: string, sessionId: string): Promise<SharedSessionPresenceRecord[]>;
  replySharedSessionPermission(
    token: string,
    sessionId: string,
    input: SharedSessionPermissionReplyInput,
  ): Promise<SharedSessionDetailActionResult>;
  replySharedQuestion(
    token: string,
    sessionId: string,
    input: { answers?: string[][]; requestId: string; status: 'answered' | 'dismissed' },
  ): Promise<SharedSessionDetailActionResult>;
  getRecovery(
    token: string,
    sessionId: string,
    options?: {
      messageLimit?: number;
      /**
       * **每个子会话**回多少条消息（按轮计）。缺省沿用 `messageLimit`（旧行为）。
       *
       * 传 `0` = 只回子会话元数据（`messages: []` + `messageCount`）——chat 页只读
       * 子会话的标题 / 状态 / 条数，一个字节的转录正文都不消费，而子会话转录实测
       * 能占整个响应体的 94%（22 个子代理 / 25 MiB / 公网 8 秒）。
       */
      childTurnLimit?: number;
      runEventAfterSeq?: number;
      runEventLimit?: number;
      signal?: AbortSignal;
      /** 显式关闭 tool 输出瘦身（默认开启）；仅供要把历史写回存储的调用方。 */
      slim?: boolean;
      since?: number;
    },
  ): Promise<SessionRecoveryReadModel>;
  getRecoveryResult(
    token: string,
    sessionId: string,
    options?: {
      messageLimit?: number;
      /**
       * **每个子会话**回多少条消息（按轮计）。缺省沿用 `messageLimit`（旧行为）。
       *
       * 传 `0` = 只回子会话元数据（`messages: []` + `messageCount`）——chat 页只读
       * 子会话的标题 / 状态 / 条数，一个字节的转录正文都不消费，而子会话转录实测
       * 能占整个响应体的 94%（22 个子代理 / 25 MiB / 公网 8 秒）。
       */
      childTurnLimit?: number;
      runEventAfterSeq?: number;
      runEventLimit?: number;
      signal?: AbortSignal;
      /** 显式关闭 tool 输出瘦身（默认开启）；仅供要把历史写回存储的调用方。 */
      slim?: boolean;
      since?: number;
    },
  ): Promise<SessionRecoveryLoadResult>;
  getStatus(
    token: string,
    sessionId: string,
    options?: { signal?: AbortSignal },
  ): Promise<SessionStatusReadModel>;
  /** 轻量读取会话检查点；未设置 / 旧网关返回 null。 */
  getSessionCheckpoint(
    token: string,
    sessionId: string,
    options?: { signal?: AbortSignal },
  ): Promise<SessionCheckpointFrameValue | null>;
  getActiveStream(
    token: string,
    sessionId: string,
    options?: { signal?: AbortSignal },
  ): Promise<SessionActiveStream | null>;
  getFileChangesReadModel(
    token: string,
    sessionId: string,
    options?: { signal?: AbortSignal },
  ): Promise<SessionTurnDiffReadModel>;
  getFileChanges(
    token: string,
    sessionId: string,
    options?: SessionFileChangesQueryOptions,
  ): Promise<SessionFileChangesProjection>;
  getSharedFileChanges(
    token: string,
    sessionId: string,
    options?: SessionFileChangesQueryOptions,
  ): Promise<SessionFileChangesProjection>;
  /** 共享会话（operate 权限）提交文件审查决定；决定落在会话 owner 名下。 */
  reviewSharedFileChange(
    token: string,
    sessionId: string,
    input: SessionFileReviewInput,
  ): Promise<SessionFileReviewResult>;
  /** 共享会话（operate 权限）回滚单个变更块；不写审查决定。 */
  revertSharedFileContent(
    token: string,
    sessionId: string,
    input: SessionFileContentRevertInput,
  ): Promise<SessionFileContentRevertResult>;
  getRequestFileChanges(
    token: string,
    sessionId: string,
    clientRequestId: string,
    options?: SessionFileChangesQueryOptions,
  ): Promise<{ clientRequestId: string; fileChanges: SessionFileChangesProjection }>;
  listSnapshots(
    token: string,
    sessionId: string,
    options?: { signal?: AbortSignal },
  ): Promise<SessionSnapshot[]>;
  getSnapshot(
    token: string,
    sessionId: string,
    snapshotRef: string,
    options?: SessionSnapshotQueryOptions,
  ): Promise<SessionSnapshot>;
  compareSnapshots(
    token: string,
    sessionId: string,
    options: SessionSnapshotCompareOptions,
  ): Promise<SessionSnapshotComparisonResult>;
  previewRestore(
    token: string,
    sessionId: string,
    data: SessionRestorePreviewInput,
  ): Promise<SessionRestorePreviewResult>;
  applyRestore(
    token: string,
    sessionId: string,
    data: SessionRestoreApplyInput,
  ): Promise<SessionRestoreApplyResult>;
  reviewFileChange(
    token: string,
    sessionId: string,
    input: SessionFileReviewInput,
  ): Promise<SessionFileReviewResult>;
  /**
   * 把文件回滚到「只撤销了指定变更块」的状态（审查面板的「回滚此块」）。
   *
   * 与 `reviewFileChange('rejected')` 的区别：那个是整文件回滚并落审查决定，
   * 这个是局部回滚，**不写审查决定**——用户只是手工改回了某处。
   */
  revertFileContent(
    token: string,
    sessionId: string,
    input: SessionFileContentRevertInput,
  ): Promise<SessionFileContentRevertResult>;
  getChildren(
    token: string,
    sessionId: string,
    options?: { signal?: AbortSignal },
  ): Promise<Session[]>;
  search(
    token: string,
    query: string,
    options?: { limit?: number; signal?: AbortSignal },
  ): Promise<SessionSearchResult[]>;
  listMessageRatings(
    token: string,
    sessionId: string,
    options?: { signal?: AbortSignal },
  ): Promise<SessionMessageRatingRecord[]>;
  setMessageRating(
    token: string,
    sessionId: string,
    messageId: string,
    input: { rating: SessionMessageRatingValue; reason?: string; notes?: string },
  ): Promise<SessionMessageRatingRecord>;
  deleteMessageRating(token: string, sessionId: string, messageId: string): Promise<void>;
  getTasks(
    token: string,
    sessionId: string,
    options?: { signal?: AbortSignal },
  ): Promise<SessionTask[]>;
  getTodos(
    token: string,
    sessionId: string,
    options?: { signal?: AbortSignal },
  ): Promise<SessionTodo[]>;
  getTodoLanes(
    token: string,
    sessionId: string,
    options?: { signal?: AbortSignal },
  ): Promise<SessionTodoLanes>;
  delete(token: string, sessionId: string): Promise<DeleteSessionResult>;
  rename(token: string, sessionId: string, title: string): Promise<void>;
  updateMetadata(
    token: string,
    sessionId: string,
    metadata: Record<string, unknown>,
  ): Promise<void>;
  truncateMessages(
    token: string,
    sessionId: string,
    messageId: string,
    options?: { inclusive?: boolean; messageText?: string },
  ): Promise<SessionTruncateMessagesResult>;
  cancelTask(
    token: string,
    sessionId: string,
    taskId: string,
  ): Promise<{ cancelled: boolean; stopped: boolean }>;
  stopChildren(
    token: string,
    sessionId: string,
    input: { childSessionIds?: string[]; all?: boolean },
  ): Promise<StopChildrenResult>;
  stopActiveStream(token: string, sessionId: string): Promise<StopActiveStreamResult>;
  stopStream(token: string, sessionId: string, clientRequestId: string): Promise<boolean>;
  importSession(token: string, data: SessionImportInput): Promise<SessionImportResult>;
  /**
   * P3-WARP stage 0 (workflow 260509): rebind a session's
   * `workingDirectory`. Without `force`, the gateway preserves the
   * legacy "first workspace wins" lock and returns a 409 if the
   * session is already bound to a different path. `force: true` is
   * the user-explicit warp opt-in — the gateway records a
   * `workspaceWarpHistory` entry alongside the rebind so audits can
   * reconstruct the move later.
   */
  warpWorkspace(
    token: string,
    sessionId: string,
    input: { workingDirectory: string | null; force?: boolean },
  ): Promise<{ ok: true; workingDirectory: string | null; warped?: boolean }>;
  importWorktree(
    token: string,
    sessionId: string,
    input: { path: string; force?: boolean; baseRef?: string },
  ): Promise<SessionWorktreeImportResult>;
  cleanupWorktree(token: string, sessionId: string): Promise<SessionWorktreeCleanupResult>;
  createWorktreeJob(
    token: string,
    sessionId: string,
    input: SessionWorktreeCreateInput,
  ): Promise<SessionWorktreeCreateJob>;
  listWorktreeCreateJobs(
    token: string,
    sessionId: string,
    limit?: number,
  ): Promise<SessionWorktreeCreateJob[]>;
  getWorktreeCreateJob(
    token: string,
    sessionId: string,
    jobId: string,
  ): Promise<SessionWorktreeCreateJob>;
  cancelWorktreeCreateJob(
    token: string,
    sessionId: string,
    jobId: string,
  ): Promise<{ cancelled: boolean; job: SessionWorktreeCreateJob }>;
}

/**
 * 复用 `gateway/http.js` 的 `HttpError`，**不得**在本文件再声明一份。
 *
 * 历史上这里是本地 class，而包入口 `index.ts` 导出的是 `gateway/http.js` 那一份。
 * 两个 class 声明 = 两条原型链：上层 `error instanceof HttpError` 对本文件
 * `performSessionRequest` 抛出的错误**恒为 false**，调用方的 404 / 401 分支全部失效。
 * 现场表现：置顶会话被删后 404 摘不掉置顶，每次刷新都重新请求一遍，永不收敛
 * （`apps/web` 的 `useSessions.ts` 里三处 `instanceof` 判定全部中招）。
 *
 * 共享版构造签名 `(message, status, data?, context?)` 与本文件全部调用点兼容。
 */
export { HttpError };

function authHeader(token: string): { Authorization: string } {
  return { Authorization: `Bearer ${token}` };
}

async function readJsonErrorData<T>(response: Response): Promise<T | undefined> {
  const data = (await response.json().catch(() => null)) as T | null;
  return data ?? undefined;
}

interface SessionErrorData {
  data?: {
    message?: string;
  };
  error?: string;
  message?: string;
  name?: string;
}

function extractSessionErrorMessage(data: SessionErrorData | undefined): string | null {
  if (typeof data?.error === 'string' && data.error.length > 0) {
    return data.error;
  }
  if (typeof data?.message === 'string' && data.message.length > 0) {
    return data.message;
  }
  if (typeof data?.data?.message === 'string' && data.data.message.length > 0) {
    return data.data.message;
  }
  return null;
}

function isRetryableSessionRecoveryStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

function isRetryableSessionStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

function buildSessionErrorMessage(status: number, data: SessionErrorData | undefined): string {
  const extracted = extractSessionErrorMessage(data);
  if (extracted) {
    return extracted;
  }
  if (status === 401 || status === 403) {
    return '认证失效或当前账号无权读取该会话。';
  }
  if (status === 404) {
    return '目标会话不存在。';
  }
  return `加载会话失败（HTTP ${status}）。`;
}

function buildSessionRecoveryErrorMessage(
  status: number,
  data: SessionErrorData | undefined,
): string {
  const extracted = extractSessionErrorMessage(data);
  if (extracted) {
    return extracted;
  }
  if (status === 401 || status === 403) {
    return '认证失效或当前账号无权读取会话快照。';
  }
  if (status === 404) {
    return '目标会话不存在，无法读取会话快照。';
  }
  return `加载会话快照失败（HTTP ${status}）。`;
}

function buildSessionActionErrorMessage(
  actionLabel: string,
  status: number,
  data: SessionErrorData | undefined,
): string {
  const extracted = extractSessionErrorMessage(data);
  if (extracted) {
    return extracted;
  }
  if (status === 401 || status === 403) {
    return `认证失效或当前账号无权${actionLabel}。`;
  }
  if (status === 404) {
    return `目标会话资源不存在，无法${actionLabel}。`;
  }
  if (status === 409) {
    return `当前状态不允许${actionLabel}。`;
  }
  return `${actionLabel}失败（HTTP ${status}）。`;
}

/**
 * 复用中心 helper，而不是本地再抄一份浏览器原生文案表。
 *
 * 本地旧表只认 'Failed to fetch' 等少数几条原生文案，认不出 `fetchWithTimeout`
 * 墙钟超时抛出的 `AbortError`（'The operation was aborted' /
 * 'signal is aborted without reason'），于是超时的英文原文会直接泄漏到 UI。
 * 统一走 `isGenericFetchErrorMessage` 后与其余资源客户端保持一致。
 */
function isGenericSessionNetworkErrorMessage(message: string): boolean {
  return isGenericFetchErrorMessage(message);
}

function normalizeSessionActionError(actionLabel: string, error: unknown): Error {
  if (error instanceof HttpError) {
    const extracted = extractSessionErrorMessage(
      (error.data ?? undefined) as SessionErrorData | undefined,
    );
    if (extracted) {
      return new HttpError(extracted, error.status, error.data);
    }
    return error;
  }
  if (error instanceof Error) {
    const message = error.message.trim();
    if (message.length > 0 && !isGenericSessionNetworkErrorMessage(message)) {
      return error;
    }
  }
  return new Error(`网络异常，${actionLabel}失败。`);
}

async function performSessionRequest<
  T,
  TError extends { error?: string } = { error?: string },
>(input: {
  actionLabel: string;
  parseJson?: boolean;
  request: () => Promise<Response>;
  /**
   * 304 Not Modified 时的返回值（条件请求用）。
   *
   * 为什么需要它：`res.ok` 对 304 为 `false`（304 不在 2xx 区间），通用分支会把它
   * 当成错误抛出。条件请求的调用方用这个回调声明「304 是成功的一种」，避免为了
   * 一个端点把整个错误口径改掉。缺省时 304 仍按非 2xx 报错（既有调用方行为不变）。
   */
  onNotModified?: () => T;
}): Promise<T> {
  try {
    const res = await input.request();
    if (res.status === 304 && input.onNotModified) {
      return input.onNotModified();
    }
    if (!res.ok) {
      const data = await readJsonErrorData<TError>(res);
      throw new HttpError(
        buildSessionActionErrorMessage(input.actionLabel, res.status, data),
        res.status,
        data,
      );
    }
    if (input.parseJson === false || res.status === 204) {
      return undefined as T;
    }
    return (await res.json()) as T;
  } catch (error) {
    throw normalizeSessionActionError(input.actionLabel, error);
  }
}

function readStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

/**
 * 回执边界解析：形状完整的对象才被接受；旧网关（尚未返回 receipt）得到 `null`，
 * 由消费方按「无失效范围」处理，而不是把 undefined 当作 receipt 使用。
 */
function normalizeRollbackReceipt(value: unknown): RollbackReceipt | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const sessionId = record['sessionId'];
  const cutoffMessageId = record['cutoffMessageId'];
  const cutoffTimeMs = record['cutoffTimeMs'];
  const tombstoneAtMs = record['tombstoneAtMs'];
  if (
    typeof sessionId !== 'string' ||
    typeof cutoffMessageId !== 'string' ||
    typeof cutoffTimeMs !== 'number' ||
    typeof tombstoneAtMs !== 'number'
  ) {
    return null;
  }
  const applied = record['applied'];
  return {
    sessionId,
    cutoffMessageId,
    cutoffTimeMs,
    tombstoneAtMs,
    removedMessageIds: readStringArray(record['removedMessageIds']),
    invalidatedClientRequestIds: readStringArray(record['invalidatedClientRequestIds']),
    affectedSessionIds: readStringArray(record['affectedSessionIds']),
    // 只在显式布尔值时透传：保持「旧网关缺字段」与「applied === false」可区分。
    ...(typeof applied === 'boolean' ? { applied } : {}),
  };
}

export async function replySharedSessionPermissionRequest(input: {
  gatewayUrl: string;
  payload: SharedSessionPermissionReplyInput;
  sessionId: string;
  token: string;
}): Promise<SharedSessionDetailActionResult> {
  return performSessionRequest<SharedSessionDetailActionResult>({
    actionLabel: '回复共享权限请求',
    request: () =>
      fetchWithTimeout(
        `${input.gatewayUrl}/sessions/shared-with-me/${input.sessionId}/permissions/reply`,
        {
          method: 'POST',
          headers: {
            ...authHeader(input.token),
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(input.payload),
        },
      ),
  });
}

function appendBooleanQuery(
  params: URLSearchParams,
  key: string,
  value: boolean | undefined,
): void {
  if (value === undefined) {
    return;
  }
  params.set(key, value ? '1' : '0');
}

export function createSessionsClient(gatewayUrl: string): SessionsClient {
  const getResult = async (
    token: string,
    sessionId: string,
    options?: { includeMessages?: boolean; signal?: AbortSignal },
  ): Promise<SessionLoadResult> => {
    try {
      const params = new URLSearchParams();
      if (options?.includeMessages === false) {
        params.set('messages', '0');
      }
      const query = params.toString();
      const res = await fetchWithTimeout(
        `${gatewayUrl}/sessions/${sessionId}${query.length > 0 ? `?${query}` : ''}`,
        {
          headers: authHeader(token),
          signal: options?.signal,
        },
      );
      if (!res.ok) {
        return {
          ok: false,
          retryable: isRetryableSessionStatus(res.status),
          errorMessage: buildSessionErrorMessage(
            res.status,
            await readJsonErrorData<SessionErrorData>(res),
          ),
          status: res.status,
        };
      }
      const data = (await res.json()) as { session: Session };
      return {
        ok: true,
        retryable: false,
        session: data.session,
      };
    } catch (error) {
      return {
        ok: false,
        retryable: true,
        errorMessage: normalizeSessionActionError('加载会话', error).message,
      };
    }
  };

  const getRecoveryResult = async (
    token: string,
    sessionId: string,
    options?: {
      messageLimit?: number;
      /**
       * **每个子会话**回多少条消息（按轮计）。缺省沿用 `messageLimit`（旧行为）。
       *
       * 传 `0` = 只回子会话元数据（`messages: []` + `messageCount`）——chat 页只读
       * 子会话的标题 / 状态 / 条数，一个字节的转录正文都不消费，而子会话转录实测
       * 能占整个响应体的 94%（22 个子代理 / 25 MiB / 公网 8 秒）。
       */
      childTurnLimit?: number;
      runEventAfterSeq?: number;
      runEventLimit?: number;
      signal?: AbortSignal;
      /** 显式关闭 tool 输出瘦身（默认开启）；仅供要把历史写回存储的调用方。 */
      slim?: boolean;
      since?: number;
    },
  ): Promise<SessionRecoveryLoadResult> => {
    const params = new URLSearchParams();
    if (typeof options?.messageLimit === 'number') {
      params.set('messageLimit', String(options.messageLimit));
    }
    // 子会话消息预算（0 = 只要元数据）。缺省不传 = 跟随 messageLimit（旧行为）。
    if (typeof options?.childTurnLimit === 'number') {
      params.set('childTurnLimit', String(options.childTurnLimit));
    }
    // 只回活跃 scope 的尾部 N 条 run events。**仅**供只看最近若干条的消费者使用
    // （团队会话的过程时间线预览）；需要完整序列做累加重建的调用方（chat 页
    // recoverActiveAssistantStream / buildChatRightPanelStateFromRunEvents）必须省略。
    if (typeof options?.runEventLimit === 'number') {
      params.set('runEventLimit', String(options.runEventLimit));
    }
    // 增量续读：`session.runEvents` 变成「seq 大于该游标的增量」，由调用方自己把
    // 「已持有前缀 + 增量」拼成完整序列（`runEventCursor` 给出新的游标）。
    // 需要全量序列、且没有维护前缀缓冲的调用方必须省略这个参数。
    if (typeof options?.runEventAfterSeq === 'number') {
      params.set('runEventAfterSeq', String(options.runEventAfterSeq));
    }
    if (typeof options?.since === 'number') {
      params.set('since', String(options.since));
    }
    // 关闭 tool 输出瘦身（默认开启）。仅给「要把历史写回存储」的调用方用；
    // 完整转录的正规通道是 `GET /sessions/:id`。
    if (options?.slim === false) {
      params.set('slim', '0');
    }
    const qs = params.toString();
    try {
      const res = await fetchWithTimeout(
        `${gatewayUrl}/sessions/${sessionId}/recovery${qs ? `?${qs}` : ''}`,
        {
          headers: authHeader(token),
          signal: options?.signal,
        },
      );
      if (!res.ok) {
        return {
          ok: false,
          retryable: isRetryableSessionRecoveryStatus(res.status),
          errorMessage: buildSessionRecoveryErrorMessage(
            res.status,
            await readJsonErrorData<SessionErrorData>(res),
          ),
          status: res.status,
        };
      }
      const data = (await res.json()) as { recovery: SessionRecoveryReadModel };
      return {
        ok: true,
        retryable: false,
        // 网关原样透传 `questions_json`，多选标记的字段名（工具入参的 `multiSelect`）
        // 与前端模型（`multiple`）不一致。**必须在这里归一化**：本读模型的消费方
        // （`use-chat-conversation-state` / `use-team-conversation-state-snapshot`）
        // 直接把 `recovery.pendingQuestions` 灌进面板，漏掉这步就会把题目按单选渲染。
        recovery: {
          ...data.recovery,
          pendingQuestions: normalizePendingQuestionRequests(data.recovery?.pendingQuestions),
        },
      };
    } catch (error) {
      return {
        ok: false,
        retryable: true,
        errorMessage: normalizeSessionActionError('加载会话快照', error).message,
      };
    }
  };

  const listPage = async (
    token: string,
    options?: SessionsListOptions,
  ): Promise<SessionListPage> => {
    const params = new URLSearchParams();
    params.set('limit', String(SESSIONS_LIST_PAGE_LIMIT));
    const cursor = options?.cursor?.trim();
    if (cursor) {
      params.set('cursor', cursor);
    }
    if (options?.path && options.path.trim().length > 0) {
      params.set('path', options.path.trim());
      if (options.includeDescendants === false) {
        params.set('includeDescendants', '0');
      }
      const sshConnectionId = options.sshConnectionId?.trim();
      if (sshConnectionId) {
        params.set('sshConnectionId', sshConnectionId);
      }
    }
    if (options?.excludeTeam) {
      params.set('excludeTeam', 'true');
    }
    const requestUrl = `${gatewayUrl}/sessions?${params.toString()}`;
    // 条件请求：上次拿到过 ETag 就回传 `If-None-Match`。服务端未变化时回 304，
    // 连「读 N 行 + 逐会话对账 + 序列化」都跳过。
    const cached = sessionListEtagCache.get(requestUrl);
    const capture: { response: Response | null } = { response: null };
    const data = await performSessionRequest<{ sessions?: Session[]; nextCursor?: string | null }>({
      actionLabel: '读取会话列表',
      // 304 = 服务端确认「你手里那份仍有效」：直接回上次结果（**同一数组引用**，
      // 调用方的 setState 会因 Object.is 相等而自动跳过重渲染）。
      onNotModified: () => ({
        sessions: cached?.sessions ?? [],
        nextCursor: cached?.nextCursor ?? null,
      }),
      request: async () => {
        const response = await fetchWithTimeout(requestUrl, {
          headers: {
            ...authHeader(token),
            ...(cached === undefined ? {} : { 'if-none-match': cached.etag }),
          },
        });
        capture.response = response;
        return response;
      },
    });
    const etag = capture.response?.headers.get('etag') ?? null;
    if (etag !== null && etag.length > 0) {
      rememberSessionListEtag(requestUrl, etag, data.sessions ?? [], data.nextCursor ?? null);
    }
    return { sessions: data.sessions ?? [], nextCursor: data.nextCursor ?? null };
  };

  return {
    listPage,
    list: async (token: string, options?: SessionsListOptions) =>
      (await listPage(token, options)).sessions,

    async listSharedWithMe(token, options) {
      const params = new URLSearchParams();
      if (typeof options?.limit === 'number') {
        params.set('limit', String(options.limit));
      }
      if (typeof options?.offset === 'number') {
        params.set('offset', String(options.offset));
      }
      const suffix = params.toString();
      const data = await performSessionRequest<{ sessions?: SharedSessionSummaryRecord[] }>({
        actionLabel: '读取共享会话列表',
        request: () =>
          fetchWithTimeout(`${gatewayUrl}/sessions/shared-with-me${suffix ? `?${suffix}` : ''}`, {
            headers: authHeader(token),
            signal: options?.signal,
          }),
      });
      return data.sessions ?? [];
    },

    async create(token, opts = {}) {
      const data = await performSessionRequest<{
        session?: Session;
        sessionId?: string;
        modelConfig?: CreatedSessionModelConfig;
      }>({
        actionLabel: '创建会话',
        request: () =>
          fetchWithTimeout(`${gatewayUrl}/sessions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...authHeader(token) },
            body: JSON.stringify(opts),
          }),
      });
      const session = data.session ?? { id: data.sessionId ?? '' };
      return data.modelConfig ? { ...session, modelConfig: data.modelConfig } : session;
    },

    getResult,

    async get(token, sessionId, options) {
      const result = await getResult(token, sessionId, options);
      if (!result.ok || !result.session) {
        throw new HttpError(result.errorMessage ?? '加载会话失败', result.status ?? 500);
      }
      return result.session;
    },

    async listMessages(token, sessionId, options) {
      const params = new URLSearchParams();
      if (options?.before) {
        params.set('before', options.before);
      }
      if (typeof options?.limit === 'number') {
        params.set('limit', String(options.limit));
      }
      const query = params.toString();
      return performSessionRequest<SessionMessagesPage>({
        actionLabel: '读取会话消息',
        request: () =>
          fetchWithTimeout(
            `${gatewayUrl}/sessions/${encodeURIComponent(sessionId)}/messages${query ? `?${query}` : ''}`,
            {
              headers: authHeader(token),
              signal: options?.signal,
            },
          ),
      });
    },

    async listTurns(token, sessionId, options) {
      const params = new URLSearchParams();
      if (options?.before) {
        params.set('before', options.before);
      }
      if (typeof options?.limit === 'number') {
        params.set('limit', String(options.limit));
      }
      const query = params.toString();
      return performSessionRequest<SessionTurnsPage>({
        actionLabel: '读取会话轮次',
        request: () =>
          fetchWithTimeout(
            `${gatewayUrl}/sessions/${encodeURIComponent(sessionId)}/turns${query ? `?${query}` : ''}`,
            {
              headers: authHeader(token),
              signal: options?.signal,
            },
          ),
      });
    },

    async getSharedWithMe(token, sessionId, options) {
      const detail = await performSessionRequest<SharedSessionDetailRecord>({
        actionLabel: '读取共享会话详情',
        request: () =>
          fetchWithTimeout(`${gatewayUrl}/sessions/shared-with-me/${sessionId}`, {
            headers: authHeader(token),
            signal: options?.signal,
          }),
      });
      // 共享会话详情同样回传原始 `questions_json`；团队观看面板会用它渲染问答卡，
      // 漏掉归一化会让多选退化成单选。
      return {
        ...detail,
        pendingQuestions: normalizePendingQuestionRequests(detail.pendingQuestions),
      };
    },

    async createSharedComment(token, sessionId, input) {
      return performSessionRequest<SharedSessionCommentActionResult>({
        actionLabel: '发送共享评论',
        request: () =>
          fetchWithTimeout(`${gatewayUrl}/sessions/shared-with-me/${sessionId}/comments`, {
            method: 'POST',
            headers: {
              ...authHeader(token),
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(input),
          }),
      });
    },

    async touchSharedPresence(token, sessionId) {
      const data = await performSessionRequest<{ presence?: SharedSessionPresenceRecord[] }>({
        actionLabel: '刷新共享会话在线状态',
        request: () =>
          fetchWithTimeout(`${gatewayUrl}/sessions/shared-with-me/${sessionId}/presence`, {
            method: 'POST',
            headers: authHeader(token),
          }),
      });
      return data.presence ?? [];
    },

    async replySharedSessionPermission(token, sessionId, input) {
      return replySharedSessionPermissionRequest({
        gatewayUrl,
        payload: input,
        sessionId,
        token,
      });
    },

    async replySharedQuestion(token, sessionId, input) {
      return performSessionRequest<SharedSessionDetailActionResult>({
        actionLabel: '回复共享提问',
        request: () =>
          fetchWithTimeout(`${gatewayUrl}/sessions/shared-with-me/${sessionId}/questions/reply`, {
            method: 'POST',
            headers: {
              ...authHeader(token),
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(input),
          }),
      });
    },

    async getRecovery(token, sessionId, options) {
      const result = await getRecoveryResult(token, sessionId, options);
      options?.signal?.throwIfAborted();
      if (!result.ok || !result.recovery) {
        throw new HttpError(result.errorMessage ?? '加载会话快照失败', result.status ?? 500);
      }
      return result.recovery;
    },

    getRecoveryResult,

    async getStatus(token, sessionId, options) {
      const data = await performSessionRequest<{ status: SessionStatusReadModel }>({
        actionLabel: '读取会话状态',
        request: () =>
          fetchWithTimeout(`${gatewayUrl}/sessions/${sessionId}/status`, {
            headers: authHeader(token),
            signal: options?.signal,
          }),
      });
      // 同上（recovery）：这条路径由 `use-session-snapshot-loader` 以 3s 轮询驱动，会用
      // 未归一化的原始条目覆盖掉 `listPending` 已归一化的那份（`preserveEqualList`
      // 深比较不相等 → 替换），症状即「刚出来是可多选、几秒后又变回单选」。
      return {
        ...data.status,
        pendingQuestions: normalizePendingQuestionRequests(data.status?.pendingQuestions),
      };
    },

    async getSessionCheckpoint(token, sessionId, options) {
      const data = await performSessionRequest<{
        checkpoint?: SessionCheckpointFrameValue | null;
      }>({
        actionLabel: '读取会话检查点',
        request: () =>
          fetchWithTimeout(`${gatewayUrl}/sessions/${sessionId}/checkpoint`, {
            headers: authHeader(token),
            signal: options?.signal,
          }),
      });
      return data.checkpoint ?? null;
    },

    async search(token, query, options) {
      const params = new URLSearchParams({ q: query });
      if (typeof options?.limit === 'number') {
        params.set('limit', String(options.limit));
      }
      const data = await performSessionRequest<{ results?: SessionSearchResult[] }>({
        actionLabel: '搜索会话',
        request: () =>
          fetchWithTimeout(`${gatewayUrl}/sessions/search?${params.toString()}`, {
            headers: authHeader(token),
            signal: options?.signal,
          }),
      });
      return data.results ?? [];
    },

    async listMessageRatings(token, sessionId, options) {
      const data = await performSessionRequest<{ ratings?: SessionMessageRatingRecord[] }>({
        actionLabel: '读取消息评分',
        request: () =>
          fetchWithTimeout(`${gatewayUrl}/sessions/${sessionId}/message-ratings`, {
            headers: authHeader(token),
            signal: options?.signal,
          }),
      });
      return data.ratings ?? [];
    },

    async setMessageRating(token, sessionId, messageId, input) {
      const data = await performSessionRequest<{ rating?: SessionMessageRatingRecord }>({
        actionLabel: '保存消息评分',
        request: () =>
          fetchWithTimeout(`${gatewayUrl}/sessions/${sessionId}/messages/${messageId}/rating`, {
            method: 'PUT',
            headers: {
              ...authHeader(token),
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(input),
          }),
      });
      if (!data.rating) {
        throw new Error('评分响应缺少 rating 数据。');
      }
      return data.rating;
    },

    async deleteMessageRating(token, sessionId, messageId) {
      await performSessionRequest({
        actionLabel: '删除消息评分',
        parseJson: false,
        request: () =>
          fetchWithTimeout(`${gatewayUrl}/sessions/${sessionId}/messages/${messageId}/rating`, {
            method: 'DELETE',
            headers: authHeader(token),
          }),
      });
    },

    async getActiveStream(token, sessionId, options) {
      const data = await performSessionRequest<{ active?: SessionActiveStream | null }>({
        actionLabel: '读取活跃流状态',
        request: () =>
          fetchWithTimeout(`${gatewayUrl}/sessions/${sessionId}/stream/active`, {
            headers: authHeader(token),
            signal: options?.signal,
          }),
      });
      return data.active ?? null;
    },

    async getFileChangesReadModel(token, sessionId, options) {
      const data = await performSessionRequest<{ readModel: SessionTurnDiffReadModel }>({
        actionLabel: '读取文件变更读模型',
        request: () =>
          fetchWithTimeout(`${gatewayUrl}/sessions/${sessionId}/file-changes/read-model`, {
            headers: authHeader(token),
            signal: options?.signal,
          }),
      });
      return data.readModel;
    },

    async getFileChanges(token, sessionId, options) {
      const params = new URLSearchParams();
      appendBooleanQuery(params, 'includeDescendants', options?.includeDescendants);
      appendBooleanQuery(params, 'includeText', options?.includeText);
      const query = params.size > 0 ? `?${params.toString()}` : '';
      const data = await performSessionRequest<{ fileChanges: SessionFileChangesProjection }>({
        actionLabel: '读取会话文件变更',
        request: () =>
          fetchWithTimeout(`${gatewayUrl}/sessions/${sessionId}/file-changes${query}`, {
            headers: authHeader(token),
            signal: options?.signal,
          }),
      });
      return data.fileChanges;
    },

    async getSharedFileChanges(token, sessionId, options) {
      const params = new URLSearchParams();
      appendBooleanQuery(params, 'includeDescendants', options?.includeDescendants);
      appendBooleanQuery(params, 'includeText', options?.includeText);
      const query = params.size > 0 ? `?${params.toString()}` : '';
      const data = await performSessionRequest<{ fileChanges: SessionFileChangesProjection }>({
        actionLabel: '读取共享会话文件变更',
        request: () =>
          fetchWithTimeout(
            `${gatewayUrl}/sessions/shared-with-me/${encodeURIComponent(sessionId)}/file-changes${query}`,
            {
              headers: authHeader(token),
              signal: options?.signal,
            },
          ),
      });
      return data.fileChanges;
    },

    async getRequestFileChanges(token, sessionId, clientRequestId, options) {
      const params = new URLSearchParams();
      appendBooleanQuery(params, 'includeText', options?.includeText);
      const query = params.size > 0 ? `?${params.toString()}` : '';
      return await performSessionRequest<{
        clientRequestId: string;
        fileChanges: SessionFileChangesProjection;
      }>({
        actionLabel: '读取请求级文件变更',
        request: () =>
          fetchWithTimeout(
            `${gatewayUrl}/sessions/${sessionId}/requests/${encodeURIComponent(clientRequestId)}/file-changes${query}`,
            {
              headers: authHeader(token),
              signal: options?.signal,
            },
          ),
      });
    },

    async listSnapshots(token, sessionId, options) {
      const data = await performSessionRequest<{ snapshots: SessionSnapshot[] }>({
        actionLabel: '读取会话快照列表',
        request: () =>
          fetchWithTimeout(`${gatewayUrl}/sessions/${sessionId}/snapshots`, {
            headers: authHeader(token),
            signal: options?.signal,
          }),
      });
      return data.snapshots;
    },

    async getSnapshot(token, sessionId, snapshotRef, options) {
      const params = new URLSearchParams();
      appendBooleanQuery(params, 'includeText', options?.includeText);
      const query = params.size > 0 ? `?${params.toString()}` : '';
      const data = await performSessionRequest<{ snapshot: SessionSnapshot }>({
        actionLabel: '读取会话快照',
        request: () =>
          fetchWithTimeout(
            `${gatewayUrl}/sessions/${sessionId}/snapshots/${encodeURIComponent(snapshotRef)}${query}`,
            {
              headers: authHeader(token),
              signal: options?.signal,
            },
          ),
      });
      return data.snapshot;
    },

    async compareSnapshots(token, sessionId, options) {
      const params = new URLSearchParams({ from: options.from, to: options.to });
      appendBooleanQuery(params, 'includeText', options.includeText);
      return performSessionRequest<SessionSnapshotComparisonResult>({
        actionLabel: '比较会话快照',
        request: () =>
          fetchWithTimeout(
            `${gatewayUrl}/sessions/${sessionId}/snapshots/compare?${params.toString()}`,
            {
              headers: authHeader(token),
              signal: options.signal,
            },
          ),
      });
    },

    async previewRestore(token, sessionId, data) {
      return performSessionRequest<SessionRestorePreviewResult>({
        actionLabel: '预览会话恢复',
        request: () =>
          fetchWithTimeout(`${gatewayUrl}/sessions/${sessionId}/restore/preview`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...authHeader(token) },
            body: JSON.stringify(data),
          }),
      });
    },

    async applyRestore(token, sessionId, data) {
      return performSessionRequest<SessionRestoreApplyResult>({
        actionLabel: '应用会话恢复',
        request: () =>
          fetchWithTimeout(`${gatewayUrl}/sessions/${sessionId}/restore/apply`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...authHeader(token) },
            body: JSON.stringify(data),
          }),
      });
    },

    async reviewFileChange(token, sessionId, input) {
      return performSessionRequest<SessionFileReviewResult>({
        actionLabel: '提交文件审查决定',
        request: () =>
          fetchWithTimeout(`${gatewayUrl}/sessions/${sessionId}/file-changes/review`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...authHeader(token) },
            body: JSON.stringify(input),
          }),
      });
    },

    async revertFileContent(token, sessionId, input) {
      return performSessionRequest<SessionFileContentRevertResult>({
        actionLabel: '回滚文件变更块',
        request: () =>
          fetchWithTimeout(`${gatewayUrl}/sessions/${sessionId}/file-changes/revert-content`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...authHeader(token) },
            body: JSON.stringify(input),
          }),
      });
    },

    async reviewSharedFileChange(token, sessionId, input) {
      return performSessionRequest<SessionFileReviewResult>({
        actionLabel: '提交共享会话文件审查决定',
        request: () =>
          fetchWithTimeout(
            `${gatewayUrl}/sessions/shared-with-me/${encodeURIComponent(sessionId)}/file-changes/review`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', ...authHeader(token) },
              body: JSON.stringify(input),
            },
          ),
      });
    },

    async revertSharedFileContent(token, sessionId, input) {
      return performSessionRequest<SessionFileContentRevertResult>({
        actionLabel: '回滚共享会话文件变更块',
        request: () =>
          fetchWithTimeout(
            `${gatewayUrl}/sessions/shared-with-me/${encodeURIComponent(sessionId)}/file-changes/revert-content`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', ...authHeader(token) },
              body: JSON.stringify(input),
            },
          ),
      });
    },

    async getChildren(token, sessionId, options) {
      const data = await performSessionRequest<{ sessions?: Session[] }>({
        actionLabel: '读取子会话列表',
        request: () =>
          fetchWithTimeout(`${gatewayUrl}/sessions/${sessionId}/children`, {
            headers: authHeader(token),
            signal: options?.signal,
          }),
      });
      return data.sessions ?? [];
    },

    async getTasks(token, sessionId, options) {
      const data = await performSessionRequest<{ tasks?: SessionTask[] }>({
        actionLabel: '读取会话任务',
        request: () =>
          fetchWithTimeout(`${gatewayUrl}/sessions/${sessionId}/tasks`, {
            headers: authHeader(token),
            signal: options?.signal,
          }),
      });
      return data.tasks ?? [];
    },

    async getTodos(token, sessionId, options) {
      const data = await performSessionRequest<{ todos?: SessionTodo[] }>({
        actionLabel: '读取会话待办',
        request: () =>
          fetchWithTimeout(`${gatewayUrl}/sessions/${sessionId}/todos`, {
            headers: authHeader(token),
            signal: options?.signal,
          }),
      });
      return data.todos ?? [];
    },

    async getTodoLanes(token, sessionId, options) {
      const data = await performSessionRequest<Partial<SessionTodoLanes>>({
        actionLabel: '读取会话待办泳道',
        request: () =>
          fetchWithTimeout(`${gatewayUrl}/sessions/${sessionId}/todo-lanes`, {
            headers: authHeader(token),
            signal: options?.signal,
          }),
      });
      return {
        main: data.main ?? [],
        temp: data.temp ?? [],
      };
    },

    async ackTurnFailure(token, sessionId) {
      await performSessionRequest<{ ok?: boolean }>({
        actionLabel: '确认会话失败标识',
        request: () =>
          fetchWithTimeout(`${gatewayUrl}/sessions/${sessionId}/turn-outcome/ack`, {
            method: 'POST',
            headers: authHeader(token),
          }),
      });
    },

    async delete(token, sessionId) {
      const data = await performSessionRequest<
        Partial<DeleteSessionResult>,
        DeleteSessionErrorData
      >({
        actionLabel: '删除会话',
        request: () =>
          fetchWithTimeout(`${gatewayUrl}/sessions/${sessionId}`, {
            method: 'DELETE',
            headers: authHeader(token),
          }),
      });
      return {
        deletedSessionIds: Array.isArray(data?.deletedSessionIds)
          ? data.deletedSessionIds.filter(
              (deletedSessionId): deletedSessionId is string =>
                typeof deletedSessionId === 'string' && deletedSessionId.length > 0,
            )
          : [],
      };
    },

    async rename(token, sessionId, title) {
      await performSessionRequest({
        actionLabel: '重命名会话',
        parseJson: false,
        request: () =>
          fetchWithTimeout(`${gatewayUrl}/sessions/${sessionId}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', ...authHeader(token) },
            body: JSON.stringify({ title }),
          }),
      });
    },

    async updateMetadata(token, sessionId, metadata) {
      await performSessionRequest({
        actionLabel: '更新会话元数据',
        parseJson: false,
        request: () =>
          fetchWithTimeout(`${gatewayUrl}/sessions/${sessionId}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', ...authHeader(token) },
            body: JSON.stringify({ metadata }),
          }),
      });
    },

    async truncateMessages(token, sessionId, messageId, options = {}) {
      const data = await performSessionRequest<{ messages?: Message[]; rollback?: unknown }>({
        actionLabel: '截断会话消息',
        request: () =>
          fetchWithTimeout(`${gatewayUrl}/sessions/${sessionId}/messages/truncate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...authHeader(token) },
            body: JSON.stringify({
              messageId,
              inclusive: options.inclusive ?? true,
              ...(options.messageText !== undefined ? { messageText: options.messageText } : {}),
            }),
          }),
      });
      return {
        messages: data.messages ?? [],
        rollback: normalizeRollbackReceipt(data.rollback),
      };
    },

    async stopStream(token, sessionId, clientRequestId) {
      const data = await performSessionRequest<{ stopped?: boolean }>({
        actionLabel: '停止流式输出',
        request: () =>
          fetchWithTimeout(`${gatewayUrl}/sessions/${sessionId}/stream/stop`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...authHeader(token) },
            body: JSON.stringify({ clientRequestId }),
          }),
      });
      return data.stopped === true;
    },

    async stopActiveStream(token, sessionId) {
      const data = await performSessionRequest<{
        stopped?: boolean;
        stoppedVia?: 'in_flight' | 'runtime_handle' | null;
        staleRuntimeThread?: boolean;
      }>({
        actionLabel: '停止当前活跃流',
        request: () =>
          fetchWithTimeout(`${gatewayUrl}/sessions/${sessionId}/stream/stop-active`, {
            method: 'POST',
            headers: authHeader(token),
          }),
      });
      return {
        stopped: data.stopped === true,
        stoppedVia:
          data.stoppedVia === 'in_flight' || data.stoppedVia === 'runtime_handle'
            ? data.stoppedVia
            : null,
        staleRuntimeThread: data.staleRuntimeThread === true,
      };
    },

    async cancelTask(token, sessionId, taskId) {
      const data = await performSessionRequest<{ cancelled?: boolean; stopped?: boolean }>({
        actionLabel: '取消会话任务',
        request: () =>
          fetchWithTimeout(`${gatewayUrl}/sessions/${sessionId}/tasks/${taskId}/cancel`, {
            method: 'POST',
            headers: authHeader(token),
          }),
      });
      return { cancelled: data.cancelled === true, stopped: data.stopped === true };
    },

    async stopChildren(token, sessionId, input) {
      return performSessionRequest<StopChildrenResult>({
        actionLabel: '停止子代理',
        request: () =>
          fetchWithTimeout(
            `${gatewayUrl}/sessions/${encodeURIComponent(sessionId)}/children/stop`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', ...authHeader(token) },
              body: JSON.stringify(input),
            },
          ),
      });
    },

    async importSession(token, data) {
      return performSessionRequest<SessionImportResult>({
        actionLabel: '导入会话',
        request: () =>
          fetchWithTimeout(`${gatewayUrl}/sessions/import`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...authHeader(token) },
            body: JSON.stringify(data),
          }),
      });
    },

    async warpWorkspace(token, sessionId, input) {
      return performSessionRequest<
        {
          ok: true;
          workingDirectory: string | null;
          warped?: boolean;
        },
        { error?: string }
      >({
        actionLabel: '切换会话工作区',
        request: () =>
          fetchWithTimeout(`${gatewayUrl}/sessions/${encodeURIComponent(sessionId)}/workspace`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', ...authHeader(token) },
            body: JSON.stringify({
              workingDirectory: input.workingDirectory,
              ...(input.force ? { force: true } : {}),
            }),
          }),
      });
    },

    async importWorktree(token, sessionId, input) {
      return performSessionRequest<SessionWorktreeImportResult, { code?: string; error?: string }>({
        actionLabel: '导入 worktree',
        request: () =>
          fetchWithTimeout(
            `${gatewayUrl}/sessions/${encodeURIComponent(sessionId)}/workspace/import-worktree`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', ...authHeader(token) },
              body: JSON.stringify({
                path: input.path,
                ...(input.force ? { force: true } : {}),
                ...(input.baseRef ? { baseRef: input.baseRef } : {}),
              }),
            },
          ),
      });
    },

    async cleanupWorktree(token, sessionId) {
      return performSessionRequest<SessionWorktreeCleanupResult, { code?: string; error?: string }>(
        {
          actionLabel: '清理 worktree',
          request: () =>
            fetchWithTimeout(
              `${gatewayUrl}/sessions/${encodeURIComponent(sessionId)}/workspace/worktree/cleanup`,
              {
                method: 'POST',
                headers: { Authorization: `Bearer ${token}` },
              },
            ),
        },
      );
    },

    async createWorktreeJob(token, sessionId, input) {
      const data = await performSessionRequest<
        { ok?: boolean; job?: SessionWorktreeCreateJob },
        { code?: string; error?: string }
      >({
        actionLabel: '自动创建 worktree',
        request: () =>
          fetchWithTimeout(
            `${gatewayUrl}/sessions/${encodeURIComponent(sessionId)}/workspace/worktree/create`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', ...authHeader(token) },
              body: JSON.stringify(input),
            },
          ),
      });
      if (!data.job) {
        throw new HttpError('自动创建 worktree 响应缺少任务信息。', 200);
      }
      return data.job;
    },

    async listWorktreeCreateJobs(token, sessionId, limit) {
      const params = new URLSearchParams();
      if (limit !== undefined) params.set('limit', String(limit));
      const query = params.size > 0 ? `?${params.toString()}` : '';
      const data = await performSessionRequest<
        { ok?: boolean; jobs?: SessionWorktreeCreateJob[] },
        { code?: string; error?: string }
      >({
        actionLabel: '读取 worktree 创建任务',
        request: () =>
          fetchWithTimeout(
            `${gatewayUrl}/sessions/${encodeURIComponent(sessionId)}/workspace/worktree/create-jobs${query}`,
            { headers: { Authorization: `Bearer ${token}` } },
          ),
      });
      return Array.isArray(data.jobs) ? data.jobs : [];
    },

    async getWorktreeCreateJob(token, sessionId, jobId) {
      const data = await performSessionRequest<
        { ok?: boolean; job?: SessionWorktreeCreateJob },
        { code?: string; error?: string }
      >({
        actionLabel: '读取 worktree 创建进度',
        request: () =>
          fetchWithTimeout(
            `${gatewayUrl}/sessions/${encodeURIComponent(sessionId)}/workspace/worktree/create-jobs/${encodeURIComponent(jobId)}`,
            { headers: { Authorization: `Bearer ${token}` } },
          ),
      });
      if (!data.job) {
        throw new HttpError('worktree 创建任务响应缺少任务信息。', 200);
      }
      return data.job;
    },

    async cancelWorktreeCreateJob(token, sessionId, jobId) {
      const data = await performSessionRequest<
        { ok?: boolean; cancelled?: boolean; job?: SessionWorktreeCreateJob },
        { code?: string; error?: string }
      >({
        actionLabel: '取消 worktree 创建',
        request: () =>
          fetchWithTimeout(
            `${gatewayUrl}/sessions/${encodeURIComponent(sessionId)}/workspace/worktree/create-jobs/${encodeURIComponent(jobId)}/cancel`,
            {
              method: 'POST',
              headers: { Authorization: `Bearer ${token}` },
            },
          ),
      });
      if (!data.job) {
        throw new HttpError('取消 worktree 创建响应缺少任务信息。', 200);
      }
      return { cancelled: data.cancelled === true, job: data.job };
    },
  };
}

// ─── Multi-Attach SSE ─────────────────────────────────────────────────────

/**
 * Callbacks for the multi-attach SSE stream.
 * Unlike the single attach, this does NOT require a clientRequestId — the
 * server auto-discovers the session's active thread and streams all events.
 */
export interface MultiAttachCallbacks {
  onEvent: (event: RunEvent, meta: { rowId: number; clientRequestId?: string }) => void;
  onStatus: (status: {
    type: 'multi-attach:status';
    sessionId: string;
    activeClientRequestId: string | null;
  }) => void;
  onNoActiveStream: (info: { type: 'multi-attach:no-active-stream'; sessionId: string }) => void;
  onError: (code: string, message?: string) => void;
  onDone: () => void;
}

/**
 * Create an EventSource connection to the multi-attach SSE endpoint.
 * Returns the EventSource and a cleanup function.
 *
 * The caller is responsible for closing the EventSource when done.
 */
export function createMultiAttachStream(input: {
  gatewayUrl: string;
  sessionId: string;
  token: string;
  afterSeq?: number;
  callbacks: MultiAttachCallbacks;
}): { eventSource: EventSource; close: () => void } {
  const params = new URLSearchParams({
    token: input.token,
    afterSeq: String(input.afterSeq ?? 0),
  });
  const url = `${input.gatewayUrl}/sessions/${input.sessionId}/stream/multi-attach?${params.toString()}`;
  const eventSource = new EventSource(url);
  let settled = false;

  const close = () => {
    if (settled) return;
    settled = true;
    eventSource.close();
  };

  eventSource.onmessage = (event) => {
    if (settled) return;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(event.data) as Record<string, unknown>;
    } catch {
      input.callbacks.onError('MULTI_ATTACH_INVALID_PAYLOAD', '多路流数据解析失败。');
      return;
    }

    const type = parsed['type'] as string | undefined;

    // Control events
    if (type === 'multi-attach:status') {
      input.callbacks.onStatus({
        type: 'multi-attach:status',
        sessionId: (parsed['sessionId'] as string) ?? input.sessionId,
        activeClientRequestId: (parsed['activeClientRequestId'] as string | null) ?? null,
      });
      return;
    }
    if (type === 'multi-attach:no-active-stream') {
      input.callbacks.onNoActiveStream({
        type: 'multi-attach:no-active-stream',
        sessionId: (parsed['sessionId'] as string) ?? input.sessionId,
      });
      settled = true;
      eventSource.close();
      input.callbacks.onDone();
      return;
    }

    // RunEventEnvelope: extract the RunEvent from payload.event
    const payload = parsed['payload'];
    if (payload && typeof payload === 'object' && 'event' in payload) {
      const envelopePayload = payload as Record<string, unknown>;
      const runEvent = envelopePayload['event'] as RunEvent;
      const cursor = envelopePayload['cursor'] as
        { seq?: number; clientRequestId?: string } | undefined;
      const rowId = cursor?.seq ?? (parsed['seq'] as number | undefined) ?? 0;
      const clientRequestId = cursor?.clientRequestId;

      // P1-1 fix: Do NOT close on terminal events (done/error). The session
      // may start a new round. The connection stays open until the client
      // explicitly closes it (when the session leaves 'running' state) or
      // the server sends 'multi-attach:no-active-stream'.
      input.callbacks.onEvent(runEvent, { rowId, clientRequestId });
      return;
    }

    // Direct RunEvent (without envelope wrapper)
    if (type && typeof type === 'string') {
      const runEvent = parsed as unknown as RunEvent;
      input.callbacks.onEvent(runEvent, { rowId: 0 });
    }
  };

  eventSource.onerror = () => {
    if (settled) return;
    settled = true;
    eventSource.close();
    // Only call onError — do NOT also call onDone.
    // The caller's onError handles reconnection; calling onDone too would
    // cause double-reconnect timers (both onError and onDone schedule
    // reconnects, leading to race conditions).
    input.callbacks.onError('MULTI_ATTACH_DISCONNECTED', '多路流连接已断开。');
  };

  return { eventSource, close };
}
