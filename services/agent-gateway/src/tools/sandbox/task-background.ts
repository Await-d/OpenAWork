/**
 * 后台子任务生命周期域(261009-tool-sandbox 拆分 P1 / T-06)。
 *
 * 由 `tool-sandbox.ts` 原样搬出,行为不变:子任务后台运行、终结算器
 * (`finalizeChildTaskRun*`)、取消 / 等待终态、后台输出格式化、恢复重建
 * (`reconcileResumedTaskChildSession`)与任务状态映射辅助。
 */

import { AgentTaskManagerImpl } from '@openAwork/agent-core';
import type { RunEvent } from '@openAwork/shared';
import { sqliteGet, sqliteRun } from '../../infra/db.js';
import { logGatewayWarn } from '../../infra/gateway-logger.js';
import {
  appendSessionMessageV2,
  getSessionMessageByRequestId,
  listSessionMessagesV2 as listSessionMessages,
} from '../../message/message-v2-adapter.js';
import {
  clearComposerQueue,
  listComposerQueueItems,
  removeComposerQueueItem,
} from '../../session/composer-queue-store.js';
import {
  cancelPendingPermissionRequestsForSession,
  cancelPendingQuestionRequestsForSession,
} from '../../session/session-pending-interaction-cleanup.js';
import {
  stopAnyInFlightStreamRequestForSession,
  stopInFlightStreamRequest,
} from '../../routes/stream-cancellation.js';
import { clearRequestArtifacts } from '../../routes/stream-persistence.js';
import { publishSessionRunEvent } from '../../session/session-run-events.js';
import { parseSessionMetadataJson } from '../../session/session-workspace-metadata.js';
import {
  get as getTaskJob,
  settle as settleTaskJob,
  startBackground as startBackgroundTaskJob,
} from '../../task/task-job.js';
import { clearTaskParentContext } from '../../task/task-parent-context-store.js';
import {
  buildTaskJobNoticeText,
  buildTaskJobNotificationId,
  deliverTaskCompletion,
} from '../../task/task-job-delivery.js';
import { isTaskCreatedSessionMetadata } from '../../task/subagent-limits.js';
import { withTaskGraphMutex } from '../../task/task-graph-mutex.js';
import { tryResolveTaskPendingInteractionWithParent } from '../../task/task-parent-auto-decision.js';
import { extractLatestChildSessionSummary } from '../../task/task-result-extraction.js';
import {
  applyDelegatedTaskThinkingFallbackStep,
  buildDelegatedTaskThinkingFallbackSteps,
  isUnsupportedReasoningEffortError,
} from '../../task/task-thinking-effort.js';
import {
  buildTaskUpdateEvent,
  clearTimedOutChildSessionAttemptArtifacts,
  getTaskChildFirstResponseRetryMaxRetries,
  getTaskChildFirstResponseTimeoutMs,
  isChildSessionFirstResponseEvent,
  isSubagentInjectionRequestIdForSession,
  loadTaskGraphForSession,
  mapTaskStatusToToolOutputStatus,
  readChildSessionTerminalReason,
  readChildSessionTimeoutSource,
  readTaskChildRequestId,
  readTaskParentToolReference,
  readTaskRequestedSkills,
  settleChildTaskNotification,
  syncParentTaskToolResult,
  type ChildSessionTerminalReason,
  type TaskParentToolReference,
  writeChildSessionTerminalReason,
} from './child-session.js';
import {
  getSessionMetadata,
  getSessionOwnerUserId,
  type TaskBackgroundRunResult,
} from './session-context.js';
import { findTaskBySessionId, readTaskCategory } from './task-reference.js';

/**
 * 子代理首条消息已产生「进展」的 RunEvent 类型。
 *
 * 用来区分「首条消息刚发出就被上游拒绝」与「已经产出正文 / 调用工具后才失败」：
 * 只有前者允许做思考等级回退重试；后者重试会重复输出或重复执行工具。
 */
const CHILD_MESSAGE_PROGRESS_EVENT_TYPES: ReadonlySet<RunEvent['type']> = new Set([
  'text_delta',
  'thinking_start',
  'thinking_delta',
  'thinking_end',
  'tool_call_delta',
  'tool_search',
  'tool_result',
  'tool_progress',
  'permission_asked',
  'question_asked',
  'task_update',
  'session_child',
  'compaction',
  'usage',
]);

function mapTaskStatusToUpdateStatus(
  status: string,
): 'pending' | 'in_progress' | 'done' | 'failed' | 'cancelled' {
  switch (status) {
    case 'running':
      return 'in_progress';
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
/**
 * 子任务失败摘要（按来源分档）。
 *
 * 为什么必须分档：`reconcileResumedTaskChildSession` 有两个来源完全不同的调用方——
 *
 * - `resume-request`：真实的续跑请求失败（`routes/stream-runtime.ts`），`statusCode`
 *   是那一次 HTTP 响应的真实状态码；
 * - `stale-runtime-reset`：运行时对账把「无活跃信号且持久态非 idle」的会话判成异常
 *   残留后的补救（`session/session-runtime-reconciler.ts`）。那里的 `statusCode` 是
 *   **硬编码的 500**，不是任何真实响应。
 *
 * 两者原先共用「子代理续跑失败。」，于是「子代理压根没启动」被读成「续跑失败」，
 * 排查方向会一路跑到模型 / 网络上去，而真正的原因在状态对账时机。
 */
export const CHILD_TASK_FAILURE_SUMMARY = {
  'resume-request': '子代理续跑失败。',
  'stale-runtime-reset': '子代理未能启动（运行时对账重置）。',
} as const;

export type ChildTaskFailureKind = keyof typeof CHILD_TASK_FAILURE_SUMMARY;

export async function reconcileResumedTaskChildSession(input: {
  childSessionId: string;
  clientRequestId?: string;
  /**
   * 失败来源。缺省按 `resume-request` 处理（既有调用方全是这一类）。
   *
   * 只影响失败摘要的文案，不参与任何状态判定。
   */
  failureKind?: ChildTaskFailureKind;
  pendingInteraction: boolean;
  statusCode: number;
  /**
   * 调用方已拿到更具体的失败原因时覆盖默认摘要。
   *
   * 默认口径是「按来源分档的固定文案」（见 `CHILD_TASK_FAILURE_SUMMARY`），
   * 对「运行时对账重置」这类没有真实响应的情况是对的；但重启续跑拿到的是
   * **真实**的 `errorSummary`，丢掉它会让排障重新回到猜谜。
   */
  summaryOverride?: string;
  userId: string;
}): Promise<void> {
  const childSession = sqliteGet<{ metadata_json: string }>(
    'SELECT metadata_json FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
    [input.childSessionId, input.userId],
  );
  if (!childSession) {
    return;
  }

  const metadata = parseSessionMetadataJson(childSession.metadata_json);
  if (!isTaskCreatedSessionMetadata(metadata)) {
    return;
  }

  const parentSessionId =
    typeof metadata.parentSessionId === 'string' ? metadata.parentSessionId : null;
  if (!parentSessionId) {
    return;
  }

  const childClientRequestId = readTaskChildRequestId(metadata);
  if (
    input.clientRequestId &&
    childClientRequestId &&
    input.clientRequestId !== childClientRequestId &&
    // 注入续跑使用独立请求键（不能复用原键，否则覆盖首轮用户消息）；它在审批 / 提问
    // 续跑后仍需允许结算，否则任务会永远停在 running。
    !isSubagentInjectionRequestIdForSession(input.clientRequestId, input.childSessionId)
  ) {
    return;
  }
  const taskManager = new AgentTaskManagerImpl();
  const graph = await loadTaskGraphForSession(taskManager, parentSessionId);
  const task = findTaskBySessionId(graph, input.childSessionId);
  if (!task) {
    return;
  }

  await finalizeChildTaskRun({
    assignedAgent:
      task.assignedAgent ??
      (typeof metadata.subagentType === 'string' ? metadata.subagentType : 'task'),
    childSessionId: input.childSessionId,
    childClientRequestId,
    childTaskId: task.id,
    parentToolReference: readTaskParentToolReference(metadata),
    parentSessionId,
    requestedSkills: readTaskRequestedSkills(metadata),
    result: {
      pendingInteraction: input.pendingInteraction,
      statusCode: input.statusCode,
      summary:
        input.summaryOverride ??
        (input.statusCode >= 400
          ? CHILD_TASK_FAILURE_SUMMARY[input.failureKind ?? 'resume-request']
          : getChildRequestSummary({
              sessionId: input.childSessionId,
              userId: input.userId,
              clientRequestId: input.clientRequestId ?? childClientRequestId,
            })),
    },
    taskCategory: readTaskCategory(metadata),
    taskManager,
    taskTitle: task.title,
    userId: input.userId,
  });
}

export function formatValidationIssues(
  issues: Array<{
    message: string;
    path: PropertyKey[];
  }>,
): string {
  return issues
    .map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join('.') : null;
      return path ? `${path}: ${issue.message}` : issue.message;
    })
    .join(', ');
}

export function getChildSessionSummary(sessionId: string, userId: string): string {
  // 对齐参考库：只在**已完成**的 assistant 消息里找最终文本
  //（`subagent-job.ts` 的 `message.error === undefined` 判定 → 这里用 statuses 过滤）。
  return extractLatestChildSessionSummary(
    listSessionMessages({ sessionId, userId, statuses: ['final'] }),
  );
}

function getChildRequestSummary(input: {
  sessionId: string;
  userId: string;
  clientRequestId?: string;
}): string {
  if (!input.clientRequestId) return '';
  const result = getSessionMessageByRequestId({
    ...input,
    clientRequestId: input.clientRequestId,
    role: 'assistant',
  });
  return result?.message.status === 'final'
    ? extractLatestChildSessionSummary([result.message])
    : '';
}

function stripThinkingBlocks(value: string): string {
  return value.replace(/`{3,}thinking\n[\s\S]*?`{3,}\n*/g, '').trim();
}

/**
 * `background_output(full_session: true)` 的消息正文总字符预算。
 *
 * full_session 是显式 opt-in 的排查入口，但仍要有上限：历史上出现过单次
 * 约 20 万字符的返回被父会话整段吃掉。超出预算时保留最近的消息并从最早
 * 处淘汰，同时回传 `omittedMessages` 计数供模型判断是否还需要更早上下文。
 */
export const BACKGROUND_OUTPUT_MESSAGES_MAX_CHARS = 50_000;

/**
 * `background_output(full_session: true)` 单条消息正文的字符上限。
 *
 * 总预算只能淘汰“更早”的消息；如果最新一条消息本身极大（例如子代理把整个
 * 文件贴进回复），预算守卫会因“至少保留最新一条”而失效。这里对每条文本
 * 再设硬上限，保证单条消息也不会失控。
 */
const BACKGROUND_OUTPUT_MESSAGE_MAX_TEXT_CHARS = 20_000;

export function formatBackgroundOutputMessages(input: {
  includeThinking: boolean;
  includeToolResults: boolean;
  limit: number;
  sinceMessageId?: string;
  thinkingMaxChars: number;
  userId: string;
  sessionId: string;
}): { messages: unknown[]; omittedCount: number } {
  const maxTextChars = Math.max(input.thinkingMaxChars, BACKGROUND_OUTPUT_MESSAGE_MAX_TEXT_CHARS);
  const messages = listSessionMessages({
    sessionId: input.sessionId,
    userId: input.userId,
  });
  const startIndex = input.sinceMessageId
    ? messages.findIndex((message) => message.id === input.sinceMessageId)
    : -1;
  const sliced = startIndex >= 0 ? messages.slice(startIndex + 1) : messages;
  const filtered = sliced
    .map((message) => ({
      ...message,
      content: input.includeToolResults
        ? message.content
        : message.content.filter((part) => part.type !== 'tool_result'),
    }))
    .filter((message) => message.content.length > 0);
  const formatted = filtered.slice(-input.limit).map((message) => ({
    id: message.id,
    role: message.role,
    createdAt: message.createdAt,
    content: message.content.map((part) => {
      if (part.type !== 'text') {
        return part;
      }
      const stripped = input.includeThinking ? part.text : stripThinkingBlocks(part.text);
      return {
        ...part,
        text:
          stripped.length > maxTextChars
            ? `${stripped.slice(0, maxTextChars)}\n…[消息文本已截断，完整内容见子会话 sessionID: ${input.sessionId}]`
            : stripped,
      };
    }),
  }));

  // 从最新一条往前保留，直到预算用尽；至少保留最新一条。
  const kept: typeof formatted = [];
  let totalChars = 0;
  for (let index = formatted.length - 1; index >= 0; index -= 1) {
    const entry = formatted[index];
    if (!entry) continue;
    const entryChars = JSON.stringify(entry).length;
    if (kept.length > 0 && totalChars + entryChars > BACKGROUND_OUTPUT_MESSAGES_MAX_CHARS) {
      break;
    }
    kept.unshift(entry);
    totalChars += entryChars;
  }

  return { messages: kept, omittedCount: formatted.length - kept.length };
}

export async function waitForTaskTerminalState(input: {
  sessionId: string;
  taskId: string;
  timeoutMs: number;
  signal: AbortSignal;
}) {
  const taskManager = new AgentTaskManagerImpl();
  const deadline = Date.now() + input.timeoutMs;
  while (true) {
    if (input.signal.aborted) {
      throw new Error('Background task wait aborted');
    }
    const graph = await loadTaskGraphForSession(taskManager, input.sessionId);
    const task = graph.tasks[input.taskId];
    if (!task || (task.status !== 'running' && task.status !== 'pending')) {
      return { task, timedOut: false };
    }
    if (Date.now() >= deadline) {
      return { task, timedOut: true };
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

export async function cancelBackgroundTaskEntry(input: {
  graph: Awaited<ReturnType<AgentTaskManagerImpl['loadOrCreate']>>;
  graphSessionId: string;
  reason?: ChildSessionTerminalReason;
  taskManager: AgentTaskManagerImpl;
  taskId: string;
  userId: string;
}): Promise<{
  agent: string;
  description: string;
  previousStatus: string;
  requestedSkills: string[];
  taskId: string;
  sessionId?: string;
  status: string;
  stopped: boolean;
} | null> {
  const taskEntry = input.graph.tasks[input.taskId];
  if (!taskEntry) {
    return null;
  }

  if (
    taskEntry.status === 'completed' ||
    taskEntry.status === 'failed' ||
    taskEntry.status === 'cancelled'
  ) {
    return {
      agent: taskEntry.assignedAgent ?? 'task',
      description: taskEntry.title ?? taskEntry.id,
      previousStatus: taskEntry.status,
      requestedSkills: [],
      taskId: taskEntry.id,
      sessionId: taskEntry.sessionId,
      status: taskEntry.status,
      stopped: false,
    };
  }

  const reason = input.reason ?? 'cancelled';
  const previousStatus = taskEntry.status;

  input.graph.tasks[input.taskId] = {
    ...taskEntry,
    status: 'cancelled',
    completedAt: Date.now(),
    updatedAt: Date.now(),
  };

  const childSessionId = taskEntry.sessionId;
  if (!childSessionId) {
    return {
      agent: taskEntry.assignedAgent ?? 'task',
      description: taskEntry.title ?? taskEntry.id,
      previousStatus,
      requestedSkills: [],
      taskId: taskEntry.id,
      sessionId: undefined,
      status: 'cancelled',
      stopped: false,
    };
  }

  await input.taskManager.save(input.graph);

  sqliteRun(
    "UPDATE sessions SET state_status = 'idle', updated_at = datetime('now') WHERE id = ? AND user_id = ?",
    [childSessionId, input.userId],
  );
  // 与 `terminateChildSession` 对齐：写终态原因并清理待审批 / 待提问交互与注入队列。
  // 缺了这些，`background_cancel` 取消暂停中的子代理后会残留 pending 交互（下次
  // reconcile 又把状态掰回 paused），且已取消子会话可能被迟到的批准 / 回答复活。
  writeChildSessionTerminalReason({
    childSessionId,
    reason,
    userId: input.userId,
  });
  cancelPendingPermissionRequestsForSession({ sessionId: childSessionId, userId: input.userId });
  cancelPendingQuestionRequestsForSession({ sessionId: childSessionId, userId: input.userId });
  clearComposerQueue({ sessionId: childSessionId, userId: input.userId });
  const stopped = await stopAnyInFlightStreamRequestForSession({
    sessionId: childSessionId,
    userId: input.userId,
  });
  const childSession = sqliteGet<{ metadata_json: string }>(
    'SELECT metadata_json FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
    [childSessionId, input.userId],
  );
  const childMetadata = childSession ? parseSessionMetadataJson(childSession.metadata_json) : {};
  const assignedAgent =
    taskEntry.assignedAgent ??
    (typeof childMetadata.subagentType === 'string' ? childMetadata.subagentType : 'task');
  const category =
    typeof childMetadata.taskCategory === 'string' ? childMetadata.taskCategory : undefined;
  const requestedSkills = readTaskRequestedSkills(childMetadata) ?? [];
  syncParentTaskToolResult({
    assignedAgent,
    category,
    parentSessionId: input.graphSessionId,
    parentToolReference: readTaskParentToolReference(childMetadata),
    reason,
    requestedSkills,
    sessionId: childSessionId,
    status: 'cancelled',
    taskId: taskEntry.id,
    userId: input.userId,
  });
  await settleChildTaskNotification({
    agent: assignedAgent,
    childSessionId,
    childClientRequestId: readTaskChildRequestId(childMetadata),
    error: '子代理已被取消。',
    parentSessionId: input.graphSessionId,
    sourceToolCallId: readTaskParentToolReference(childMetadata)?.toolCallId,
    status: 'cancelled',
    taskTitle: taskEntry.title ?? taskEntry.id,
    taskUpdatedAt: input.graph.tasks[input.taskId]?.updatedAt ?? Date.now(),
    userId: input.userId,
  });
  publishSessionRunEvent(
    input.graphSessionId,
    buildTaskUpdateEvent({
      assignedAgent,
      category,
      childSessionId,
      parentSessionId: input.graphSessionId,
      reason,
      requestedSkills,
      status: 'cancelled',
      taskId: taskEntry.id,
      taskTitle: taskEntry.title ?? taskEntry.id,
    }),
  );

  return {
    agent: assignedAgent,
    description: taskEntry.title ?? taskEntry.id,
    previousStatus,
    requestedSkills,
    taskId: taskEntry.id,
    sessionId: childSessionId,
    status: 'cancelled',
    stopped,
  };
}

export function registerBackgroundChildTask(input: {
  assignedAgent: string;
  childSessionId: string;
  childClientRequestId?: string;
  childTaskId: string;
  parentSessionId: string;
  parentToolReference?: TaskParentToolReference;
  taskTitle: string;
}): void {
  startBackgroundTaskJob({
    id: input.childSessionId,
    title: input.taskTitle,
    ...(input.childClientRequestId
      ? {
          notificationId: buildTaskJobNotificationId({
            childSessionId: input.childSessionId,
            childClientRequestId: input.childClientRequestId,
            taskUpdatedAt: 0,
          }),
        }
      : {}),
    recovery: {
      kind: 'subagent',
      parentSessionId: input.parentSessionId,
      childSessionId: input.childSessionId,
      agent: input.assignedAgent,
      description: input.taskTitle,
      childClientRequestId: input.childClientRequestId,
      sourceToolCallId: input.parentToolReference?.toolCallId,
      parentClientRequestId: input.parentToolReference?.clientRequestId,
      taskId: input.childTaskId,
    },
  });
}

export async function runChildTaskSessionInBackground(input: {
  assignedAgent: string;
  childSessionId: string;
  childTaskId: string;
  parentToolReference?: TaskParentToolReference;
  parentSessionId: string;
  requestData: Record<string, unknown>;
  requestedSkills?: string[];
  taskCategory?: string;
  taskTitle: string;
  userId: string;
}): Promise<void> {
  const taskManager = new AgentTaskManagerImpl();
  const requestClientRequestId =
    typeof input.requestData.clientRequestId === 'string'
      ? input.requestData.clientRequestId
      : undefined;
  const firstResponseTimeoutMs = getTaskChildFirstResponseTimeoutMs();
  const firstResponseRetryMaxRetries = getTaskChildFirstResponseRetryMaxRetries(input.requestData);

  const existingJob = getTaskJob(input.childSessionId);
  const isSameJob =
    existingJob && existingJob.recovery?.childClientRequestId === requestClientRequestId;
  const isCurrentDispatch = () =>
    readTaskChildRequestId(getSessionMetadata(input.childSessionId)) === requestClientRequestId;
  if (!isCurrentDispatch() || (isSameJob && existingJob.status !== 'running')) return;
  // try 从「加载任务图」之前就生效：派发方（新建路径 / resume 路径）已先把子会话
  // 置为 `running`，此前的准备阶段一旦抛错逃出本函数，子会话会永久残留 `running`
  // —— 既不再有任何执行、也无 reconcile 触发点，持续占用任务树的活跃子代理名额
  // （后台路径还会额外产生 unhandled rejection）。
  try {
    const graph = await loadTaskGraphForSession(taskManager, input.parentSessionId);
    const task = graph.tasks[input.childTaskId];
    if (!isCurrentDispatch()) return;
    // 查不到自己时**不得**静默 return（261130）：那是「任务图写入被并发覆盖 / 任务已删除」
    // 的表象，不归位子会话就会永久停在 `running`（占活跃名额、`background_output`
    // 永远报 running），也不 settle job，日志里一个字都看不到。
    if (!task) {
      logGatewayWarn(
        `[task] 子代理启动跳过：任务图中已无 childTaskId=${input.childTaskId}（childSessionId=${input.childSessionId}）。` +
          '任务记录可能在派发期被并发写入覆盖或已被删除；子会话已归位 idle，job 结算为失败。',
      );
      releaseChildSessionActiveSlot({
        childSessionId: input.childSessionId,
        userId: input.userId,
      });
      settleTaskJob(input.childSessionId, {
        notificationId: buildTaskJobNotificationId({
          childSessionId: input.childSessionId,
          taskUpdatedAt: Date.now(),
        }),
        status: 'error',
        error: '任务记录在启动前消失（可能被并发写入覆盖或已删除），本次派发已放弃。',
      });
      return;
    }
    if (task.status !== 'running') return;
    if (isSameJob && getTaskJob(input.childSessionId)?.status !== 'running') return;
    if (!isSameJob) {
      registerBackgroundChildTask({
        ...input,
        childClientRequestId: requestClientRequestId,
      });
    }

    const { runSessionInBackground } = await import('../../routes/stream-runtime.js');
    let finalResult: TaskBackgroundRunResult | null = null;

    // 「新建子代理的首条消息」判定：进入执行前子会话还没有任何消息。
    // 续跑 / 注入的既有子代理已有历史消息，不参与思考等级回退。
    const isNewChildFirstMessage =
      isTaskCreatedSessionMetadata(getSessionMetadata(input.childSessionId)) &&
      listSessionMessages({ sessionId: input.childSessionId, userId: input.userId }).length === 0;
    const thinkingFallbackSteps = isNewChildFirstMessage
      ? buildDelegatedTaskThinkingFallbackSteps(
          typeof input.requestData.reasoningEffort === 'string'
            ? input.requestData.reasoningEffort
            : undefined,
        )
      : [];
    let thinkingFallbackStepIndex = 0;
    let attemptRequestData: Record<string, unknown> = { ...input.requestData };
    let timeoutRetriesUsed = 0;

    const tryThinkingFallbackRetry = (failure: {
      errorText: string;
      sawAssistantProgress: boolean;
    }): boolean => {
      if (
        !isNewChildFirstMessage ||
        failure.sawAssistantProgress ||
        requestClientRequestId === undefined ||
        thinkingFallbackStepIndex >= thinkingFallbackSteps.length ||
        !isUnsupportedReasoningEffortError(failure.errorText)
      ) {
        return false;
      }
      const step = thinkingFallbackSteps[thinkingFallbackStepIndex];
      if (!step) return false;
      thinkingFallbackStepIndex += 1;
      clearRequestArtifacts({
        clientRequestId: requestClientRequestId,
        sessionId: input.childSessionId,
        userId: input.userId,
      });
      attemptRequestData = applyDelegatedTaskThinkingFallbackStep(attemptRequestData, step);
      logGatewayWarn(
        `[task] 子代理首条消息因思考等级不支持报错，回退后重试（childSessionId=${input.childSessionId}，` +
          `effort=${step.reasoningEffort ?? 'disabled'}，thinkingEnabled=${String(step.thinkingEnabled)}）：` +
          `${failure.errorText.slice(0, 300)}`,
      );
      return true;
    };

    while (true) {
      if (!isCurrentDispatch() || getTaskJob(input.childSessionId)?.status !== 'running') return;
      let pendingInteraction = false;
      let firstActivityReceived = false;
      let firstActivityTimedOut = false;
      let sawAssistantProgress = false;
      const firstResponseTimer = setTimeout(() => {
        firstActivityTimedOut = true;
        const stream = { sessionId: input.childSessionId, userId: input.userId };
        if (requestClientRequestId) {
          void stopInFlightStreamRequest({ ...stream, clientRequestId: requestClientRequestId });
        } else if (isCurrentDispatch()) {
          void stopAnyInFlightStreamRequestForSession(stream);
        }
      }, firstResponseTimeoutMs);
      const markFirstActivityReceived = () => {
        if (firstActivityReceived) {
          return;
        }

        firstActivityReceived = true;
        clearTimeout(firstResponseTimer);
      };

      try {
        const result = await runSessionInBackground({
          onStarted: markFirstActivityReceived,
          requestData: attemptRequestData,
          sessionId: input.childSessionId,
          userId: input.userId,
          writeChunk: (chunk: RunEvent) => {
            if (CHILD_MESSAGE_PROGRESS_EVENT_TYPES.has(chunk.type)) {
              sawAssistantProgress = true;
            }
            if (
              isChildSessionFirstResponseEvent(chunk, firstActivityTimedOut, firstActivityReceived)
            ) {
              markFirstActivityReceived();
            }

            if (chunk.type === 'permission_asked') {
              pendingInteraction = true;
              return;
            }

            if (
              chunk.type === 'tool_result' &&
              typeof chunk.pendingPermissionRequestId === 'string'
            ) {
              pendingInteraction = true;
            }
          },
        });

        clearTimeout(firstResponseTimer);

        if (firstActivityTimedOut && !firstActivityReceived) {
          clearTimedOutChildSessionAttemptArtifacts({
            childSessionId: input.childSessionId,
            clientRequestId: requestClientRequestId,
            userId: input.userId,
          });

          if (timeoutRetriesUsed < firstResponseRetryMaxRetries) {
            timeoutRetriesUsed += 1;
            continue;
          }

          finalResult = {
            pendingInteraction: false,
            reason: 'timeout',
            statusCode: 504,
            summary: `子代理在 ${firstResponseTimeoutMs}ms 内未启动或返回可见活动，已重试 ${timeoutRetriesUsed} 次后停止。`,
          };
          break;
        }

        const resultErrorText = [result.errorDetail, result.errorSummary]
          .filter((value): value is string => typeof value === 'string' && value.length > 0)
          .join('\n');
        if (
          result.stopReason === 'error' &&
          tryThinkingFallbackRetry({
            errorText: resultErrorText,
            sawAssistantProgress,
          })
        ) {
          continue;
        }

        const statusCode =
          result.stopReason === 'error' && result.statusCode < 400 ? 500 : result.statusCode;
        const childSummary = getChildRequestSummary({
          sessionId: input.childSessionId,
          userId: input.userId,
          clientRequestId: requestClientRequestId,
        });
        finalResult = {
          pendingInteraction: pendingInteraction || result.stopReason === 'tool_permission',
          statusCode,
          summary:
            statusCode >= 400
              ? (result.errorSummary ?? (childSummary || '子代理执行失败：未产生可用结果。'))
              : childSummary,
        };
        break;
      } catch (error) {
        clearTimeout(firstResponseTimer);

        if (firstActivityTimedOut && !firstActivityReceived) {
          clearTimedOutChildSessionAttemptArtifacts({
            childSessionId: input.childSessionId,
            clientRequestId: requestClientRequestId,
            userId: input.userId,
          });

          if (timeoutRetriesUsed < firstResponseRetryMaxRetries) {
            timeoutRetriesUsed += 1;
            continue;
          }

          finalResult = {
            pendingInteraction: false,
            reason: 'timeout',
            statusCode: 504,
            summary: `子代理在 ${firstResponseTimeoutMs}ms 内未启动或返回可见活动，已重试 ${timeoutRetriesUsed} 次后停止。`,
          };
          break;
        }

        const errorMessage = error instanceof Error ? error.message : String(error);
        if (
          tryThinkingFallbackRetry({
            errorText: errorMessage,
            sawAssistantProgress,
          })
        ) {
          continue;
        }

        finalResult = {
          pendingInteraction: false,
          statusCode: 500,
          summary: errorMessage,
        };
        break;
      }
    }

    await finalizeChildTaskRunSafely({
      childSessionId: input.childSessionId,
      childClientRequestId: requestClientRequestId,
      childTaskId: input.childTaskId,
      assignedAgent: input.assignedAgent,
      parentToolReference: input.parentToolReference,
      parentSessionId: input.parentSessionId,
      requestedSkills: input.requestedSkills,
      result: finalResult ?? {
        pendingInteraction: false,
        statusCode: 500,
        summary: '子代理执行失败：未产生可用结果。',
      },
      taskCategory: input.taskCategory,
      taskManager,
      taskTitle: input.taskTitle,
      userId: input.userId,
    });
  } catch (error) {
    await finalizeChildTaskRunSafely({
      childSessionId: input.childSessionId,
      childClientRequestId: requestClientRequestId,
      childTaskId: input.childTaskId,
      assignedAgent: input.assignedAgent,
      parentToolReference: input.parentToolReference,
      parentSessionId: input.parentSessionId,
      requestedSkills: input.requestedSkills,
      result: {
        pendingInteraction: false,
        statusCode: 500,
        summary: error instanceof Error ? error.message : String(error),
      },
      taskCategory: input.taskCategory,
      taskManager,
      taskTitle: input.taskTitle,
      userId: input.userId,
    });
  }
}

/**
 * 派发期失败回滚：把子会话从 `running` 归位为 `idle`，立即释放任务树的活跃名额。
 *
 * 只处理 `running` —— `idle` 无需动作，`paused` 表示子代理确实在等用户交互、
 * 仍可被恢复，不能在此被静默抹平。条件写在 SQL 里保证幂等：重复回滚无副作用。
 */
export function releaseChildSessionActiveSlot(input: {
  childSessionId: string;
  userId: string;
}): void {
  sqliteRun(
    `UPDATE sessions SET state_status = 'idle', updated_at = datetime('now')
     WHERE id = ? AND user_id = ? AND state_status = 'running'`,
    [input.childSessionId, input.userId],
  );
}

function isIgnorableChildFinalizeError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }

  return (
    // 关库竞态：后台终结算器可能晚于 `closeDb()` 执行（网关关停 / 验收脚本收尾）。
    // ⚠️ 各运行时的措辞不同，必须都覆盖——只匹配一种会让「容忍」在另一种运行时**形同虚设**：
    //   - `database is not open`：旧运行时（迁移前）的措辞，保留兼容；
    //   - `Cannot use a closed database`：**bun:sqlite 的实际措辞**（迁移后曾漏配，
    //     导致本该被吞掉的竞态照样以 unhandled rejection 抛出、进程退出码为 1）。
    error.message.includes('database is not open') ||
    error.message.includes('Cannot use a closed database') ||
    (typeof (error as { code?: unknown }).code === 'string' &&
      (error as { code?: string }).code === 'ERR_INVALID_STATE')
  );
}

interface QueuedSubagentInjection {
  id: string;
  text: string;
}

/**
 * 取出子会话队列中下一条待注入消息（steering 优先，其余按 FIFO）。
 *
 * 注入走 composer 队列（与用户「立刻发送」同一套 steering 机制），但子会话没有
 * 客户端消费者：若当前回合结束前没碰到工具边界，由 `finalizeChildTaskRun` 在这里
 * 取出并续跑下一轮，保证「多次注入」不丢消息，也不会被 auto-run 当成普通会话起轮。
 */
function takeNextQueuedSubagentMessage(
  childSessionId: string,
  userId: string,
): QueuedSubagentInjection | null {
  const items = listComposerQueueItems({ sessionId: childSessionId, userId });
  if (items.length === 0) {
    return null;
  }
  const next = items.find((item) => item.deliveryMode === 'steering') ?? items[0];
  if (!next) {
    return null;
  }
  if (!removeComposerQueueItem({ itemId: next.id, sessionId: childSessionId, userId })) {
    return null;
  }
  return { id: next.id, text: next.text };
}

export async function finalizeChildTaskRunSafely(
  input: Parameters<typeof finalizeChildTaskRun>[0],
): Promise<void> {
  try {
    await finalizeChildTaskRun(input);
  } catch (error) {
    if (isIgnorableChildFinalizeError(error)) {
      return;
    }
    throw error;
  }
}

async function finalizeChildTaskRun(input: {
  assignedAgent: string;
  childSessionId: string;
  childClientRequestId?: string;
  childTaskId: string;
  parentToolReference?: TaskParentToolReference;
  parentSessionId: string;
  requestedSkills?: string[];
  result: TaskBackgroundRunResult;
  taskCategory?: string;
  taskManager: AgentTaskManagerImpl;
  taskTitle: string;
  userId: string;
}): Promise<void> {
  const summary = input.result.summary;
  const timeoutSource = input.result.reason === 'timeout' ? 'first_response' : undefined;

  // ── 任务图互斥（261130）───────────────────────────────────────────────
  // 「load → 改 → save」必须原子：并发的派发 / 结算各自读到同一份旧图后写回，
  // 后写者会整条覆盖前者的 task。锁只覆盖图读写；会唤醒父会话（可能跑完整轮）
  // 的 `deliverTaskCompletion` 收集到锁外依次执行。
  const pendingDeliveries: Array<() => Promise<unknown>> = [];
  const continuationRef: { current: QueuedSubagentInjection | null } = { current: null };
  await withTaskGraphMutex(input.parentSessionId, async () => {
    const graph = await loadTaskGraphForSession(input.taskManager, input.parentSessionId);
    const task = graph.tasks[input.childTaskId];
    const childMetadata = getSessionMetadata(input.childSessionId);
    if (readTaskChildRequestId(childMetadata) !== input.childClientRequestId) return;
    if (getSessionOwnerUserId(input.childSessionId) !== input.userId) return;
    if (input.result.reason) {
      writeChildSessionTerminalReason({
        childSessionId: input.childSessionId,
        reason: input.result.reason,
        timeoutSource,
        userId: input.userId,
      });
    }
    sqliteRun(
      "UPDATE sessions SET state_status = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?",
      [input.result.pendingInteraction ? 'paused' : 'idle', input.childSessionId, input.userId],
    );
    if (
      !task ||
      task.sessionId !== input.childSessionId ||
      getSessionOwnerUserId(input.parentSessionId) !== input.userId
    )
      return;

    if (task.status === 'cancelled' || task.status === 'failed' || task.status === 'completed') {
      // 任务已终态：丢弃尚未消费的注入消息，避免复活时旧消息意外生效。
      clearComposerQueue({ sessionId: input.childSessionId, userId: input.userId });
      const assignedAgent = task.assignedAgent ?? input.assignedAgent;
      const terminalOutputStatus = mapTaskStatusToToolOutputStatus(task.status);
      const terminalUpdateStatus = mapTaskStatusToUpdateStatus(task.status);
      const notificationId = buildTaskJobNotificationId({
        childSessionId: input.childSessionId,
        childClientRequestId: input.childClientRequestId,
        taskUpdatedAt: task.updatedAt,
      });
      settleTaskJob(input.childSessionId, {
        notificationId,
        status:
          task.status === 'completed'
            ? 'completed'
            : task.status === 'failed'
              ? 'error'
              : 'cancelled',
        ...(task.result ? { output: task.result } : {}),
        ...(task.errorMessage ? { error: task.errorMessage } : {}),
      });
      await input.taskManager.save(graph);
      pendingDeliveries.push(() =>
        deliverTaskCompletion({
          agent: assignedAgent,
          childSessionId: input.childSessionId,
          description: input.taskTitle,
          notificationId,
          parentSessionId: input.parentSessionId,
          sourceToolCallId: input.parentToolReference?.toolCallId,
          ...(task.status === 'cancelled' ? { resume: false } : {}),
          state:
            task.status === 'completed'
              ? 'done'
              : task.status === 'failed'
                ? 'failed'
                : 'cancelled',
          text: buildTaskJobNoticeText({
            errorMessage: task.errorMessage,
            result: task.result,
            summary,
          }),
          userId: input.userId,
        }),
      );
      const childMetadata = getSessionMetadata(input.childSessionId);
      const terminalReason = input.result.reason ?? readChildSessionTerminalReason(childMetadata);
      const timeoutSource = readChildSessionTimeoutSource(childMetadata);
      syncParentTaskToolResult({
        assignedAgent,
        category: input.taskCategory,
        errorMessage: task.errorMessage,
        parentSessionId: input.parentSessionId,
        parentToolReference: input.parentToolReference,
        reason: terminalReason,
        requestedSkills: input.requestedSkills,
        result: task.result,
        sessionId: input.childSessionId,
        status: terminalOutputStatus,
        taskId: task.id,
        timeoutSource,
        userId: input.userId,
      });
      publishSessionRunEvent(
        input.parentSessionId,
        buildTaskUpdateEvent({
          assignedAgent,
          category: input.taskCategory,
          childSessionId: input.childSessionId,
          errorMessage: task.errorMessage,
          parentSessionId: input.parentSessionId,
          reason: terminalReason,
          requestedSkills: input.requestedSkills,
          result: task.result,
          status: terminalUpdateStatus,
          taskId: task.id,
          taskTitle: input.taskTitle,
          timeoutSource,
        }),
      );
      return;
    }

    if (input.result.pendingInteraction) {
      const resolvedByParent = await tryResolveTaskPendingInteractionWithParent({
        childSessionId: input.childSessionId,
        userId: input.userId,
      });
      if (resolvedByParent) {
        return;
      }

      input.taskManager.updateTask(graph, task.id, {
        result: summary,
      });
      await input.taskManager.save(graph);
      const nextTask = graph.tasks[input.childTaskId] ?? task;
      syncParentTaskToolResult({
        assignedAgent: nextTask.assignedAgent ?? input.assignedAgent,
        category: input.taskCategory,
        parentSessionId: input.parentSessionId,
        parentToolReference: input.parentToolReference,
        requestedSkills: input.requestedSkills,
        result: nextTask.result,
        sessionId: input.childSessionId,
        status: mapTaskStatusToToolOutputStatus(nextTask.status),
        taskId: task.id,
        userId: input.userId,
      });
      publishSessionRunEvent(
        input.parentSessionId,
        buildTaskUpdateEvent({
          assignedAgent: nextTask.assignedAgent ?? input.assignedAgent,
          category: input.taskCategory,
          childSessionId: input.childSessionId,
          parentSessionId: input.parentSessionId,
          requestedSkills: input.requestedSkills,
          result: nextTask.result,
          status: mapTaskStatusToUpdateStatus(nextTask.status),
          taskId: task.id,
          taskTitle: input.taskTitle,
        }),
      );
      return;
    }

    const didChildRunFail = input.result.statusCode >= 400;
    // 回合正常结束但队列里还有「注入消息」：不结算任务，保留 running 并在锁外续跑下一轮。
    if (!didChildRunFail && task.status === 'running') {
      const pendingInjection = takeNextQueuedSubagentMessage(input.childSessionId, input.userId);
      if (pendingInjection) {
        sqliteRun(
          "UPDATE sessions SET state_status = 'running', updated_at = datetime('now') WHERE id = ? AND user_id = ?",
          [input.childSessionId, input.userId],
        );
        continuationRef.current = pendingInjection;
        return;
      }
    }
    if (task.status === 'running') {
      if (didChildRunFail) {
        input.taskManager.failTask(graph, task.id, summary);
        // 失败结算后丢弃尚未消费的注入消息，避免后续复活时旧消息意外生效。
        clearComposerQueue({ sessionId: input.childSessionId, userId: input.userId });
      } else {
        input.taskManager.completeTask(graph, task.id, summary);
      }
    } else {
      input.taskManager.updateTask(graph, task.id, {
        errorMessage: didChildRunFail ? summary : undefined,
        result: didChildRunFail ? task.result : summary,
      });
    }

    const nextTask = graph.tasks[input.childTaskId];
    const eventStatus = mapTaskStatusToUpdateStatus(nextTask?.status ?? task.status);
    const nextAssignedAgent = nextTask?.assignedAgent ?? input.assignedAgent;
    const terminalToolOutputStatus = mapTaskStatusToToolOutputStatus(
      nextTask?.status ?? task.status,
    );
    const notificationId = buildTaskJobNotificationId({
      childSessionId: input.childSessionId,
      childClientRequestId: input.childClientRequestId,
      taskUpdatedAt: nextTask?.updatedAt ?? task.updatedAt,
    });
    if (
      terminalToolOutputStatus === 'done' ||
      terminalToolOutputStatus === 'failed' ||
      terminalToolOutputStatus === 'cancelled'
    ) {
      settleTaskJob(input.childSessionId, {
        notificationId,
        status:
          terminalToolOutputStatus === 'done'
            ? 'completed'
            : terminalToolOutputStatus === 'failed'
              ? 'error'
              : 'cancelled',
        ...(nextTask?.result ? { output: nextTask.result } : {}),
        ...(nextTask?.errorMessage ? { error: nextTask.errorMessage } : {}),
      });
    }
    await input.taskManager.save(graph);
    syncParentTaskToolResult({
      assignedAgent: nextAssignedAgent,
      category: input.taskCategory,
      errorMessage: nextTask?.errorMessage,
      parentSessionId: input.parentSessionId,
      parentToolReference: input.parentToolReference,
      reason: input.result.reason,
      requestedSkills: input.requestedSkills,
      result: nextTask?.result,
      sessionId: input.childSessionId,
      status: terminalToolOutputStatus,
      taskId: task.id,
      timeoutSource,
      userId: input.userId,
    });
    if (
      terminalToolOutputStatus === 'done' ||
      terminalToolOutputStatus === 'failed' ||
      terminalToolOutputStatus === 'cancelled'
    ) {
      // ── 单通道交付（T-25）：合成通知（幂等）+ 唤醒决策 ──────────────────
      // 取代旧的「伪造用户请求 + 定时重试」路径；忙时由交付层留库待消费。
      // 取消任务只投递通知、不唤醒（与旧语义一致）。
      pendingDeliveries.push(() =>
        deliverTaskCompletion({
          agent: nextAssignedAgent,
          childSessionId: input.childSessionId,
          description: input.taskTitle,
          notificationId,
          parentSessionId: input.parentSessionId,
          sourceToolCallId: input.parentToolReference?.toolCallId,
          ...(terminalToolOutputStatus === 'cancelled' ? { resume: false } : {}),
          state:
            terminalToolOutputStatus === 'done'
              ? 'done'
              : terminalToolOutputStatus === 'failed'
                ? 'failed'
                : 'cancelled',
          text: buildTaskJobNoticeText({
            errorMessage: nextTask?.errorMessage,
            result: nextTask?.result,
            summary,
          }),
          userId: input.userId,
        }),
      );
      // 任务已终态：父会话上下文不再需要（自动决策只在子代理中途停顿时读取）。
      clearTaskParentContext({
        childSessionId: input.childSessionId,
        userId: input.userId,
      });
    }
    publishSessionRunEvent(
      input.parentSessionId,
      buildTaskUpdateEvent({
        assignedAgent: nextAssignedAgent,
        category: input.taskCategory,
        childSessionId: input.childSessionId,
        errorMessage: nextTask?.errorMessage,
        parentSessionId: input.parentSessionId,
        reason: input.result.reason,
        requestedSkills: input.requestedSkills,
        result: nextTask?.result,
        status: eventStatus,
        taskId: task.id,
        taskTitle: input.taskTitle,
        timeoutSource,
      }),
    );
  });
  for (const deliver of pendingDeliveries) {
    await deliver();
  }

  // 回合结束但队列里还有注入消息：把消息落成子会话的新一轮用户消息并续跑，
  // 结束后递归进入 finalize（继续消费下一条注入消息或正常结算任务）。
  const continuation = continuationRef.current;
  if (continuation) {
    // 取消 / 终止可能在释放任务图锁后抢跑：已写终态的子会话不得再被续跑唤起。
    if (readChildSessionTerminalReason(getSessionMetadata(input.childSessionId))) {
      return;
    }
    const injection = continuation;
    // 与回合内 steering 插入共用 itemId 作为 clientRequestId：同一条注入消息无论从
    // 工具边界插入还是从回合收尾续跑，都命中同一幂等键。
    const continuationRequestId = injection.id;
    let continuationResult: { statusCode: number; errorSummary?: string; stopReason?: string };
    try {
      appendSessionMessageV2({
        sessionId: input.childSessionId,
        userId: input.userId,
        role: 'user',
        content: [{ type: 'text', text: injection.text }],
        clientRequestId: continuationRequestId,
      });
      const { continueSessionFromHistory } = await import('../../routes/stream-runtime.js');
      continuationResult = await continueSessionFromHistory({
        clientRequestId: continuationRequestId,
        sessionId: input.childSessionId,
        userId: input.userId,
      });
    } catch (error) {
      continuationResult = {
        statusCode: 500,
        errorSummary: error instanceof Error ? error.message : String(error),
      };
    }
    const continuationSummary =
      continuationResult.statusCode >= 400
        ? (continuationResult.errorSummary ?? '子代理执行失败：未产生可用结果。')
        : getChildRequestSummary({
            sessionId: input.childSessionId,
            userId: input.userId,
            clientRequestId: continuationRequestId,
          }) ||
          getChildSessionSummary(input.childSessionId, input.userId) ||
          '子代理执行失败：未产生可用结果。';
    await finalizeChildTaskRunSafely({
      ...input,
      result: {
        pendingInteraction: continuationResult.stopReason === 'tool_permission',
        statusCode: continuationResult.statusCode,
        summary: continuationSummary,
      },
    });
  }
}
