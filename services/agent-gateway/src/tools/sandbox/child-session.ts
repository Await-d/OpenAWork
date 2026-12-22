/**
 * 子会话生命周期域(261009-tool-sandbox 拆分 P1 / T-05)。
 *
 * 由 `tool-sandbox.ts` 原样搬出,行为不变:子会话终态标记、首响应超时、
 * 父工具结果同步、任务更新事件与统一终止入口 `terminateChildSession`。
 *
 * 依赖方向:`tool-sandbox.ts` → 本模块(单向)。本模块**不**反向导入门面,
 * 因此不存在循环依赖;常量与类型由本模块定义并对外导出。
 */
import { AgentTaskManagerImpl } from '@openAwork/agent-core';
import { withTaskGraphMutex } from '../../task/task-graph-mutex.js';
import { deferCompactionWrite } from '../../compaction/compaction-write-barrier.js';
import type { RunEvent } from '@openAwork/shared';
import { sqliteGet, sqliteRun } from '../../infra/db.js';
import {
  appendSessionMessageV2 as appendSessionMessage,
  deleteSessionMessagesByRequestScope,
} from '../../message/message-v2-adapter.js';
import {
  DEFAULT_UPSTREAM_RETRY_MAX_RETRIES,
  normalizeUpstreamRetryMaxRetries,
  UPSTREAM_RETRY_MAX_RETRIES_KEY,
} from '../../provider/upstream-retry-policy.js';
import { stopAnyInFlightStreamRequestForSession } from '../../routes/stream-cancellation.js';
import { clearComposerQueue } from '../../session/composer-queue-store.js';
import { deleteRequestFileDiffs } from '../../session/session-file-diff-store.js';
import {
  deleteSessionRunEventsByRequest,
  publishSessionRunEvent,
} from '../../session/session-run-events.js';
import { deleteRequestSnapshots } from '../../session/session-snapshot-store.js';
import { parseSessionMetadataJson } from '../../session/session-workspace-metadata.js';
import { buildTaskToolTerminalMessage } from '../../task/delegated-task-display.js';
import { resolveTaskGraphProjectRoot } from '../../task/task-graph-root.js';
import { buildTaskJobNotificationId, deliverTaskCompletion } from '../../task/task-job-delivery.js';
import { get as getTaskJob, settle as settleTaskJob } from '../../task/task-job.js';
import { buildToolResultContent, buildToolResultRunEvent } from '../tool-result-contract.js';

export type TaskToolOutputStatus = 'pending' | 'running' | 'done' | 'failed' | 'cancelled';

/** Terminal reason written to child session metadata and propagated through events. */
export type ChildSessionTerminalReason = 'timeout' | 'cancelled';

/** The only timeout source still emitted automatically by the current runtime. */
export type ChildSessionTimeoutSource = 'first_response';

export const CHILD_SESSION_TERMINAL_REASON_KEY = 'terminalReason';
export const CHILD_SESSION_TIMEOUT_SOURCE_KEY = 'timeoutSource';
const DEFAULT_TASK_CHILD_FIRST_RESPONSE_TIMEOUT_MS = 30_000;

export interface TaskParentToolReference {
  clientRequestId: string;
  toolCallId: string;
}

export const TASK_PARENT_TOOL_CALL_ID_KEY = 'taskParentToolCallId';
export const TASK_PARENT_TOOL_REQUEST_ID_KEY = 'taskParentToolRequestId';
export const TASK_CHILD_REQUEST_ID_KEY = 'taskChildRequestId';

export function readTaskChildRequestId(metadata: Record<string, unknown>): string | undefined {
  const value = metadata[TASK_CHILD_REQUEST_ID_KEY];
  return typeof value === 'string' ? value : undefined;
}

/**
 * 子代理「注入消息」队列条目 / 续跑请求的 id 前缀。
 *
 * 续跑轮使用独立 clientRequestId（不能复用原请求键：user 消息按
 * (session, clientRequestId, role) 唯一，会覆盖首轮用户消息）。审批 / 提问续跑后的
 * `reconcileResumedTaskChildSession` 需要识别这类请求仍属于同一子任务，否则会因与
 * `taskChildRequestId` 不相等而跳过结算。
 */
export const SUBAGENT_INJECTION_REQUEST_ID_PREFIX = 'subagent-inject:';

export function buildSubagentInjectionItemId(input: {
  childSessionId: string;
  parentClientRequestId?: string;
  toolCallId: string;
}): string {
  // 带上父回合请求键：不同父回合可能复用相同的 toolCallId（如 call_0），只靠
  // toolCallId 会让后一条注入命中前一条的幂等键而被静默丢弃。
  const scope = input.parentClientRequestId ? `${input.parentClientRequestId}:` : '';
  return `${SUBAGENT_INJECTION_REQUEST_ID_PREFIX}${input.childSessionId}:${scope}${input.toolCallId}`;
}

export function isSubagentInjectionRequestIdForSession(
  requestId: string,
  childSessionId: string,
): boolean {
  return requestId.startsWith(`${SUBAGENT_INJECTION_REQUEST_ID_PREFIX}${childSessionId}:`);
}

export async function loadTaskGraphForSession(
  taskManager: AgentTaskManagerImpl,
  graphSessionId: string,
) {
  return taskManager.loadOrCreate(resolveTaskGraphProjectRoot(graphSessionId), graphSessionId);
}

export function readChildSessionTerminalReason(
  metadata: Record<string, unknown>,
): ChildSessionTerminalReason | undefined {
  const value = metadata[CHILD_SESSION_TERMINAL_REASON_KEY];
  return value === 'timeout' || value === 'cancelled' ? value : undefined;
}

export function readChildSessionTimeoutSource(
  metadata: Record<string, unknown>,
): ChildSessionTimeoutSource | undefined {
  const value = metadata[CHILD_SESSION_TIMEOUT_SOURCE_KEY];
  return value === 'first_response' ? value : undefined;
}

export function writeChildSessionTerminalReason(input: {
  childSessionId: string;
  reason: ChildSessionTerminalReason;
  timeoutSource?: ChildSessionTimeoutSource;
  userId: string;
}): void {
  const childSession = sqliteGet<{ metadata_json: string }>(
    'SELECT metadata_json FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
    [input.childSessionId, input.userId],
  );
  const childMetadata = childSession ? parseSessionMetadataJson(childSession.metadata_json) : {};
  childMetadata[CHILD_SESSION_TERMINAL_REASON_KEY] = input.reason;
  if (input.reason === 'timeout') {
    if (input.timeoutSource) {
      childMetadata[CHILD_SESSION_TIMEOUT_SOURCE_KEY] = input.timeoutSource;
    }
  } else {
    delete childMetadata[CHILD_SESSION_TIMEOUT_SOURCE_KEY];
  }
  sqliteRun(
    "UPDATE sessions SET metadata_json = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?",
    [JSON.stringify(childMetadata), input.childSessionId, input.userId],
  );
}

/** 子代理「重启后续跑」已消耗的次数（存子会话 metadata，无需迁移）。 */
export const TASK_RESUME_ATTEMPTS_KEY = 'taskResumeAttempts';

/**
 * 单个子代理最多被「重启续跑」几次。
 *
 * 对齐 opencode `SessionRestart` 的 `maxAttempts` 语义（计数持久化、只在终态重置），
 * 但取 3 而非 10：那边计的是「一个回合被 resume 的次数」，这里每续跑一次就要重跑
 * 一整个子代理回合，且只有网关重启才会触发——3 次足够覆盖真实重启，又能把
 * 「每次启动都崩」的确定性 crash-loop 在三次内收敛成终态。
 */
export const MAX_TASK_RESUME_ATTEMPTS = 3;

/** 读取已消耗的续跑次数；键缺席 / 非法值一律按 0 处理（存量会话不需要迁移）。 */
export function readTaskResumeAttempts(metadata: Record<string, unknown>): number {
  const value = metadata[TASK_RESUME_ATTEMPTS_KEY];
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : 0;
}

/** 续跑前自增计数：必须**先落库再续跑**，否则崩在续跑里这一轮就不计数，预算形同虚设。 */
export function writeTaskResumeAttempts(input: {
  attempts: number;
  childSessionId: string;
  userId: string;
}): void {
  const childSession = sqliteGet<{ metadata_json: string }>(
    'SELECT metadata_json FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
    [input.childSessionId, input.userId],
  );
  if (!childSession) {
    return;
  }
  const childMetadata = parseSessionMetadataJson(childSession.metadata_json);
  childMetadata[TASK_RESUME_ATTEMPTS_KEY] = input.attempts;
  sqliteRun(
    "UPDATE sessions SET metadata_json = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?",
    [JSON.stringify(childMetadata), input.childSessionId, input.userId],
  );
}

/** 终态后清零：只有终态事件能重置预算，否则「续跑成功」会被下一次重启重复计数。 */
export function clearTaskResumeAttempts(input: { childSessionId: string; userId: string }): void {
  const childSession = sqliteGet<{ metadata_json: string }>(
    'SELECT metadata_json FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
    [input.childSessionId, input.userId],
  );
  if (!childSession) {
    return;
  }
  const childMetadata = parseSessionMetadataJson(childSession.metadata_json);
  if (!(TASK_RESUME_ATTEMPTS_KEY in childMetadata)) {
    return;
  }
  delete childMetadata[TASK_RESUME_ATTEMPTS_KEY];
  sqliteRun(
    "UPDATE sessions SET metadata_json = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?",
    [JSON.stringify(childMetadata), input.childSessionId, input.userId],
  );
}

export function getTaskChildFirstResponseTimeoutMs(): number {
  const raw = process.env.OPENAWORK_TASK_CHILD_FIRST_RESPONSE_TIMEOUT_MS;
  if (!raw) {
    return DEFAULT_TASK_CHILD_FIRST_RESPONSE_TIMEOUT_MS;
  }

  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_TASK_CHILD_FIRST_RESPONSE_TIMEOUT_MS;
  }

  return Math.floor(parsed);
}

export function getTaskChildFirstResponseRetryMaxRetries(
  requestData: Record<string, unknown>,
): number {
  return (
    normalizeUpstreamRetryMaxRetries(requestData[UPSTREAM_RETRY_MAX_RETRIES_KEY]) ??
    DEFAULT_UPSTREAM_RETRY_MAX_RETRIES
  );
}

export function isChildSessionFirstResponseEvent(
  _event: RunEvent,
  timedOut: boolean,
  alreadyReceived: boolean,
): boolean {
  if (timedOut || alreadyReceived) {
    return false;
  }

  // task_update may be the first visible sign that a delegated child is actively
  // progressing through nested work. Treat it as first activity so nested task
  // execution does not trip the child response timeout prematurely.
  return true;
}

export function clearTimedOutChildSessionAttemptArtifacts(input: {
  childSessionId: string;
  clientRequestId?: string;
  userId: string;
}): void {
  if (!input.clientRequestId) {
    return;
  }

  deleteSessionMessagesByRequestScope({
    clientRequestId: input.clientRequestId,
    roles: ['assistant', 'tool', 'synthetic'],
    sessionId: input.childSessionId,
    userId: input.userId,
  });
  deleteRequestFileDiffs({
    clientRequestId: input.clientRequestId,
    sessionId: input.childSessionId,
    userId: input.userId,
  });
  deleteRequestSnapshots({
    clientRequestId: input.clientRequestId,
    sessionId: input.childSessionId,
    userId: input.userId,
  });
  deleteSessionRunEventsByRequest({
    sessionId: input.childSessionId,
    clientRequestId: input.clientRequestId,
  });
}

export function readTaskRequestedSkills(metadata: Record<string, unknown>): string[] | undefined {
  const candidate = metadata.requestedSkills;
  if (!Array.isArray(candidate)) {
    return undefined;
  }

  const skills = candidate.filter((value): value is string => typeof value === 'string');
  return skills.length > 0 ? skills : undefined;
}

export function readTaskParentToolReference(
  metadata: Record<string, unknown>,
): TaskParentToolReference | undefined {
  const clientRequestId = metadata[TASK_PARENT_TOOL_REQUEST_ID_KEY];
  const toolCallId = metadata[TASK_PARENT_TOOL_CALL_ID_KEY];
  if (typeof clientRequestId !== 'string' || typeof toolCallId !== 'string') {
    return undefined;
  }

  return { clientRequestId, toolCallId };
}

export function clearTaskParentToolReference(
  metadata: Record<string, unknown>,
): Record<string, unknown> {
  if (
    !(TASK_PARENT_TOOL_REQUEST_ID_KEY in metadata) &&
    !(TASK_PARENT_TOOL_CALL_ID_KEY in metadata)
  ) {
    return metadata;
  }

  const nextMetadata = { ...metadata };
  delete nextMetadata[TASK_PARENT_TOOL_REQUEST_ID_KEY];
  delete nextMetadata[TASK_PARENT_TOOL_CALL_ID_KEY];
  return nextMetadata;
}

export function mapTaskStatusToToolOutputStatus(status: string): TaskToolOutputStatus {
  switch (status) {
    case 'running':
      return 'running';
    case 'completed':
      return 'done';
    case 'failed':
      return 'failed';
    case 'cancelled':
      return 'cancelled';
    default:
      return 'pending';
  }
}

function createTaskToolResultClientRequestId(clientRequestId: string, toolCallId: string): string {
  return `${clientRequestId}:tool:${toolCallId}`;
}

export function buildTaskToolOutput(input: {
  assignedAgent: string;
  category?: string;
  errorMessage?: string;
  message?: string;
  reason?: string;
  requestedSkills?: string[];
  result?: string;
  sessionId: string;
  status: TaskToolOutputStatus;
  taskId: string;
  timeoutSource?: ChildSessionTimeoutSource;
}) {
  return {
    taskId: input.taskId,
    sessionId: input.sessionId,
    status: input.status,
    assignedAgent: input.assignedAgent,
    ...(input.category ? { category: input.category } : {}),
    ...(input.requestedSkills && input.requestedSkills.length > 0
      ? { requestedSkills: input.requestedSkills }
      : {}),
    ...(input.result !== undefined ? { result: input.result } : {}),
    ...(input.errorMessage ? { errorMessage: input.errorMessage } : {}),
    ...(input.message ? { message: input.message } : {}),
    ...(input.reason ? { reason: input.reason } : {}),
    ...(input.timeoutSource ? { timeoutSource: input.timeoutSource } : {}),
  };
}

export function syncParentTaskToolResult(input: {
  assignedAgent: string;
  category?: string;
  errorMessage?: string;
  parentSessionId: string;
  parentToolReference?: TaskParentToolReference;
  /** 启动扫描补投时，释放压缩屏障后仍要重新核对派发与交付状态。 */
  shouldWrite?: () => boolean;
  reason?: string;
  requestedSkills?: string[];
  result?: string;
  sessionId: string;
  status: TaskToolOutputStatus;
  taskId: string;
  timeoutSource?: ChildSessionTimeoutSource;
  userId: string;
}): boolean {
  if (!input.parentToolReference || input.shouldWrite?.() === false) {
    return false;
  }
  const parentToolResultClientRequestId = createTaskToolResultClientRequestId(
    input.parentToolReference.clientRequestId,
    input.parentToolReference.toolCallId,
  );
  // 屏障去重键：与请求键无关，只是同一父工具结果的补投标识。
  const deferredWriteId = `tool:${parentToolResultClientRequestId}`;
  if (
    deferCompactionWrite(
      { sessionId: input.parentSessionId, userId: input.userId },
      deferredWriteId,
      (batch) => {
        if (syncParentTaskToolResult(input)) batch.historyChanged = true;
      },
    )
  ) {
    return false;
  }

  const parentSession = sqliteGet<{ id: string }>(
    'SELECT id FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
    [input.parentSessionId, input.userId],
  );
  if (!parentSession) {
    return false;
  }

  const terminalMessage =
    input.status === 'done' || input.status === 'failed' || input.status === 'cancelled'
      ? buildTaskToolTerminalMessage({
          agent: input.assignedAgent,
          category: input.category,
          errorMessage: input.errorMessage,
          resultText: input.result,
          sessionId: input.sessionId,
          status: input.status,
        })
      : undefined;

  const output = buildTaskToolOutput({
    assignedAgent: input.assignedAgent,
    category: input.category,
    errorMessage: input.errorMessage,
    ...(terminalMessage ? { message: terminalMessage } : {}),
    reason: input.reason,
    requestedSkills: input.requestedSkills,
    result: input.result,
    sessionId: input.sessionId,
    status: input.status,
    taskId: input.taskId,
    timeoutSource: input.timeoutSource,
  });
  appendSessionMessage({
    sessionId: input.parentSessionId,
    userId: input.userId,
    role: 'tool',
    content: [
      buildToolResultContent({
        toolCallId: input.parentToolReference.toolCallId,
        toolName: 'task',
        sessionId: input.parentSessionId,
        clientRequestId: parentToolResultClientRequestId,
        output,
        isError: input.status === 'failed',
        reason: input.reason,
      }),
    ],
    clientRequestId: parentToolResultClientRequestId,
    replaceExisting: true,
  });
  publishSessionRunEvent(
    input.parentSessionId,
    buildToolResultRunEvent({
      toolCallId: input.parentToolReference.toolCallId,
      toolName: 'task',
      clientRequestId: parentToolResultClientRequestId,
      output,
      isError: input.status === 'failed',
      reason: input.reason,
      eventMeta: {
        eventId: `${input.parentSessionId}:${input.parentToolReference.toolCallId}:tool_result`,
        runId: `task:${input.taskId}`,
        occurredAt: Date.now(),
      },
    }),
    { clientRequestId: parentToolResultClientRequestId },
  );
  return true;
}

export function buildTaskUpdateEvent(input: {
  assignedAgent: string;
  category?: string;
  childSessionId: string;
  errorMessage?: string;
  parentSessionId: string;
  reason?: string;
  requestedSkills?: string[];
  result?: string;
  status: 'pending' | 'in_progress' | 'done' | 'failed' | 'cancelled';
  taskId: string;
  taskTitle: string;
  timeoutSource?: ChildSessionTimeoutSource;
}): Extract<RunEvent, { type: 'task_update' }> {
  return {
    type: 'task_update',
    taskId: input.taskId,
    label: input.taskTitle,
    status: input.status,
    assignedAgent: input.assignedAgent,
    ...(input.category ? { category: input.category } : {}),
    ...(input.requestedSkills && input.requestedSkills.length > 0
      ? { requestedSkills: input.requestedSkills }
      : {}),
    ...(input.result ? { result: input.result } : {}),
    ...(input.errorMessage ? { errorMessage: input.errorMessage } : {}),
    ...(input.reason ? { reason: input.reason } : {}),
    ...(input.timeoutSource ? { timeoutSource: input.timeoutSource } : {}),
    sessionId: input.childSessionId,
    parentSessionId: input.parentSessionId,
    eventId: `${input.parentSessionId}:${input.taskId}:${input.status}`,
    runId: `task:${input.taskId}`,
    occurredAt: Date.now(),
  };
}

export async function settleChildTaskNotification(input: {
  agent: string;
  childSessionId: string;
  childClientRequestId?: string;
  error: string;
  parentSessionId: string;
  sourceToolCallId?: string;
  status: 'failed' | 'cancelled';
  taskTitle: string;
  taskUpdatedAt: number;
  userId: string;
}): Promise<void> {
  const notificationId = buildTaskJobNotificationId({
    childSessionId: input.childSessionId,
    childClientRequestId: input.childClientRequestId,
    taskUpdatedAt: input.taskUpdatedAt,
  });
  const job = getTaskJob(input.childSessionId);
  if (job && job.recovery?.childClientRequestId === input.childClientRequestId) {
    settleTaskJob(input.childSessionId, {
      notificationId,
      status: input.status === 'cancelled' ? 'cancelled' : 'error',
      error: input.error,
    });
  }
  await deliverTaskCompletion({
    agent: input.agent,
    childSessionId: input.childSessionId,
    description: input.taskTitle,
    notificationId,
    parentSessionId: input.parentSessionId,
    ...(input.sourceToolCallId ? { sourceToolCallId: input.sourceToolCallId } : {}),
    ...(input.status === 'cancelled' ? { resume: false } : {}),
    state: input.status,
    text: input.error,
    userId: input.userId,
  });
}

/**
 * Unified termination entry point for a child session.
 * Handles: abort stream → mark task failed/cancelled → sync parent tool result → publish event → propagate to parent chain.
 * Uses `failed + terminalReason=timeout` for timeout; `cancelled` for explicit cancel.
 */
export async function terminateChildSession(input: {
  childSessionId: string;
  graphSessionId: string;
  reason: ChildSessionTerminalReason;
  taskId: string;
  timeoutSource?: ChildSessionTimeoutSource;
  userId: string;
}): Promise<{ stopped: boolean; terminated: boolean }> {
  const taskManager = new AgentTaskManagerImpl();
  // 「load → 改 → save」必须与派发 / 结算互斥（见 `task/task-graph-mutex.ts`）。
  const termination = await withTaskGraphMutex(input.graphSessionId, async () => {
    const graph = await loadTaskGraphForSession(taskManager, input.graphSessionId);
    const taskEntry = graph.tasks[input.taskId];
    if (!taskEntry || taskEntry.sessionId !== input.childSessionId) {
      return null;
    }

    if (
      taskEntry.status === 'completed' ||
      taskEntry.status === 'failed' ||
      taskEntry.status === 'cancelled'
    ) {
      return null;
    }

    const nextTaskStatus = input.reason === 'timeout' ? 'failed' : 'cancelled';
    const nextTerminalErrorMessage =
      input.reason === 'timeout' ? '子代理执行已超时,已被终止。' : '子代理已被取消。';

    const childSession = sqliteGet<{ metadata_json: string }>(
      'SELECT metadata_json FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
      [input.childSessionId, input.userId],
    );
    const childMetadata = childSession ? parseSessionMetadataJson(childSession.metadata_json) : {};
    graph.tasks[input.taskId] = {
      ...taskEntry,
      status: nextTaskStatus,
      errorMessage: nextTerminalErrorMessage,
      completedAt: Date.now(),
      updatedAt: Date.now(),
    };
    childMetadata[CHILD_SESSION_TERMINAL_REASON_KEY] = input.reason;
    if (input.reason === 'timeout') {
      if (input.timeoutSource) {
        childMetadata[CHILD_SESSION_TIMEOUT_SOURCE_KEY] = input.timeoutSource;
      }
    } else {
      delete childMetadata[CHILD_SESSION_TIMEOUT_SOURCE_KEY];
    }
    sqliteRun(
      "UPDATE sessions SET state_status = 'idle', metadata_json = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?",
      [JSON.stringify(childMetadata), input.childSessionId, input.userId],
    );
    // 终止即丢弃尚未消费的注入消息，避免复活时旧消息意外生效。
    clearComposerQueue({ sessionId: input.childSessionId, userId: input.userId });
    await taskManager.save(graph);
    // 在锁内捕获并中止当前流，锁外等待它收尾。
    const stopPromise = stopAnyInFlightStreamRequestForSession({
      sessionId: input.childSessionId,
      userId: input.userId,
    });
    return {
      childMetadata,
      stopPromise,
      taskEntry,
      terminalErrorMessage: nextTerminalErrorMessage,
      taskUpdatedAt: graph.tasks[input.taskId]?.updatedAt ?? Date.now(),
    };
  });
  if (!termination) {
    return { stopped: false, terminated: false };
  }
  const { childMetadata, taskEntry, terminalErrorMessage } = termination;
  const taskStatus = input.reason === 'timeout' ? 'failed' : 'cancelled';
  const stopped = await termination.stopPromise;

  const assignedAgent =
    taskEntry.assignedAgent ??
    (typeof childMetadata.subagentType === 'string' ? childMetadata.subagentType : 'task');
  const category =
    typeof childMetadata.taskCategory === 'string' ? childMetadata.taskCategory : undefined;
  const requestedSkills = readTaskRequestedSkills(childMetadata);
  const parentToolReference = readTaskParentToolReference(childMetadata);
  const toolOutputStatus: TaskToolOutputStatus =
    input.reason === 'timeout' ? 'failed' : 'cancelled';

  syncParentTaskToolResult({
    assignedAgent,
    category,
    errorMessage: terminalErrorMessage,
    parentSessionId: input.graphSessionId,
    parentToolReference,
    reason: input.reason,
    requestedSkills,
    sessionId: input.childSessionId,
    status: toolOutputStatus,
    taskId: taskEntry.id,
    timeoutSource: input.timeoutSource,
    userId: input.userId,
  });

  await settleChildTaskNotification({
    agent: assignedAgent,
    childSessionId: input.childSessionId,
    childClientRequestId: readTaskChildRequestId(childMetadata),
    error: terminalErrorMessage,
    parentSessionId: input.graphSessionId,
    sourceToolCallId: parentToolReference?.toolCallId,
    status: taskStatus,
    taskTitle: taskEntry.title ?? taskEntry.id,
    taskUpdatedAt: termination.taskUpdatedAt,
    userId: input.userId,
  });

  publishSessionRunEvent(
    input.graphSessionId,
    buildTaskUpdateEvent({
      assignedAgent,
      category,
      childSessionId: input.childSessionId,
      errorMessage: terminalErrorMessage,
      parentSessionId: input.graphSessionId,
      reason: input.reason,
      requestedSkills,
      status: input.reason === 'timeout' ? 'failed' : 'cancelled',
      taskId: taskEntry.id,
      taskTitle: taskEntry.title,
      timeoutSource: input.timeoutSource,
    }),
  );

  return { stopped, terminated: true };
}
