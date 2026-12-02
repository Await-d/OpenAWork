import { randomUUID } from 'node:crypto';
import { ApiError } from '../infra/error-response.js';
import {
  COMPACTION_SETTINGS_KEY,
  readCompactionSettings,
} from '../compaction/compaction-policy.js';
import { sqliteGet, sqliteRun } from '../infra/db.js';
import { resolveCompactionRoute, type ModelRouteConfig } from '../provider/model-router.js';
import {
  getCompactionProviderConfig,
  getProviderConfigForSelection,
} from '../provider/provider-config.js';
import { executeSessionCompaction } from '../session/session-compaction.js';
import { classifyCompactionFailureMessage } from '../compaction/compaction-failure-reason.js';
import { syncCompactionFailureNotification } from '../session/compaction-failure-notification.js';
import {
  acquireCompactionSessionBusy,
  type CompactionSessionBusyLease,
} from '../session/compaction-session-busy.js';
import { publishSessionRunEvent } from '../session/session-run-events.js';
import { hasPendingSessionInteraction } from '../session/session-runtime-state.js';
import type { AgentTaskManagerImpl } from '@openAwork/agent-core';
import type { CommandExecutionResult, Message } from '@openAwork/shared';
import { taskManager, parseStoredJson } from './command-executors.js';

type SessionCompactionResult = Awaited<ReturnType<typeof executeSessionCompaction>>;

/**
 * 压缩失败的展示文案。
 *
 * 「用户点了停止」与「压缩真的失败」是两件事：`/stream/stop-active` 会 abort 本次占位，
 * 压缩在下一个检查点（`throwIfCancelled`）抛 `AbortError`。若直接透传 `message`，用户会
 * 在转录里看到 `compaction aborted`——那是他自己刚点的动作，写成「失败」会让人以为出故障。
 *
 * 按 `name === 'AbortError'` 判而不是 `instanceof Error`：`AbortSignal.reason` 允许是任意
 * 值，不同 fetch 实现 / polyfill 抛出的 abort 载荷不一定是 `Error` 实例，但它们都会带
 * `name`。`throwIfCancelled` 自己抛的 `DOMException` 原型链上就是 `Error`，所以两条判据
 * 对它都成立——但只靠 `instanceof` 会漏掉非 `Error` 形态的 abort。
 */
export function describeCompactionFailure(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'name' in error) {
    const name = error.name;
    if (name === 'AbortError') {
      return '压缩已停止。';
    }
  }
  return error instanceof Error ? error.message : '压缩失败。';
}

export function requireCompactionSummary(result: SessionCompactionResult): string {
  if (typeof result.summary === 'string') {
    return result.summary;
  }

  const message = result.llmErrorMessage ?? '压缩未生成摘要。';
  if (result.retryable) {
    throw new ApiError(409, 'BadRequest', message);
  }
  if (result.committed === false && !result.llmErrorMessage && result.durableSummary === null) {
    return '没有新增可压缩内容。';
  }
  throw ApiError.internal(message);
}

async function resolveCompactCommandRoute(userId: string): Promise<ModelRouteConfig | null> {
  const providerRow = sqliteGet<{ value: string }>(
    `SELECT value FROM user_settings WHERE user_id = ? AND key = 'providers'`,
    [userId],
  );
  const selectionRow = sqliteGet<{ value: string }>(
    `SELECT value FROM user_settings WHERE user_id = ? AND key = 'active_selection'`,
    [userId],
  );

  const providers = parseStoredJson(providerRow?.value);
  const activeSelection = parseStoredJson(selectionRow?.value);
  const compactionConfig = await getCompactionProviderConfig(providers, activeSelection);
  if (compactionConfig) {
    return resolveCompactionRoute(compactionConfig.provider, compactionConfig.modelId);
  }

  const chatConfig = await getProviderConfigForSelection(providers, activeSelection);
  if (!chatConfig) {
    return null;
  }

  return resolveCompactionRoute(chatConfig.provider, chatConfig.modelId);
}

interface CompactCommandParams {
  args: string[];
  commandId: string;
  executionId?: string;
  graph: Awaited<ReturnType<AgentTaskManagerImpl['loadOrCreate']>>;
  messages: Message[];
  metadataJson: string;
  rawInput?: string;
  sessionId: string;
  userId: string;
}

async function executeCompactCommand(
  params: CompactCommandParams,
): Promise<CommandExecutionResult> {
  const executionId = params.executionId?.trim() || randomUUID();

  // 压缩读的是**消息快照**，与 agent 回合并发必然互相覆盖（压缩的 `tailStartMessageId`
  // 基于开始时的旧快照，而新一轮已经在往 `message_v2` 写消息）。所以这里不排队，直接
  // 拒绝：前端在 `running` / `paused` 时已把 `/compact` 降级为入队，正常 UI 路径走不到
  // 这里；能走到的是其它端 / 脚本 / 内部调用。
  if (hasPendingSessionInteraction(params.sessionId)) {
    throw ApiError.conflict('会话正在等待审批或回答，请先处理后再压缩。');
  }
  const busy = acquireCompactionSessionBusy({
    clientRequestId: `compaction:${params.sessionId}:${executionId}`,
    sessionId: params.sessionId,
    userId: params.userId,
  });
  if (!busy) {
    throw ApiError.conflict('会话正在运行，请等本轮结束后再压缩。');
  }

  try {
    return await runCompactCommand({ ...params, executionId }, busy);
  } finally {
    // 成功 / 失败 / 被「停止」中断都要交还占用：它同时负责把 `state_status` 收敛回
    // idle，并触发一次待发队列续跑（压缩期间用户按 Enter 排进队列的消息靠它发出）。
    busy.finish();
  }
}

async function runCompactCommand(
  params: CompactCommandParams & { executionId: string },
  busy: CompactionSessionBusyLease,
): Promise<CommandExecutionResult> {
  const strategy = 'runtime_replace' as const;
  const fallbackStrategy = 'summary_only' as const;
  const executionId = params.executionId;
  const commandRunId = `command:${params.sessionId}:${params.commandId}:${executionId}`;
  const task = taskManager.addTask(params.graph, {
    title: '压缩会话',
    description: '执行 /compact 命令并生成摘要卡片',
    status: 'pending',
    blockedBy: [],
    sessionId: params.sessionId,
    priority: 'medium',
    tags: ['command', 'compaction'],
  });
  taskManager.startTask(params.graph, task.id);
  const compactionRoute = await resolveCompactCommandRoute(params.userId);
  const compactionSettingsRow = sqliteGet<{ value: string }>(
    `SELECT value FROM user_settings WHERE user_id = ? AND key = ?`,
    [params.userId, COMPACTION_SETTINGS_KEY],
  );
  const compactionSettings = readCompactionSettings(parseStoredJson(compactionSettingsRow?.value));
  const startedAt = Date.now();
  const startedEvent = {
    type: 'compaction' as const,
    summary: '正在压缩会话上下文。',
    trigger: 'manual' as const,
    phase: 'started' as const,
    cause: 'manual' as const,
    strategy,
    runId: commandRunId,
    eventId: `${params.sessionId}:${params.commandId}:${executionId}:compaction:started`,
    occurredAt: startedAt,
  };
  publishSessionRunEvent(params.sessionId, startedEvent, {
    clientRequestId: `${params.sessionId}:${params.commandId}:${executionId}`,
  });

  let compaction: SessionCompactionResult;
  let summary: string;
  // 失败后是否属于「压缩正在进行」的并发重入（409 retryable）。它不该投铃铛：
  // 那不是故障，而是另一条路径已在压。catch 里要靠它判定，因此在 try 外初始化。
  let compactionAttemptRetryable = false;
  try {
    compaction = await executeSessionCompaction({
      metadataJson: params.metadataJson,
      messages: params.messages,
      prune: compactionSettings.prune,
      recentMessagesKept: compactionSettings.recentMessagesKept,
      route: compactionRoute,
      sessionId: params.sessionId,
      // 「停止」按钮会 abort 本次占位 → 这里在下一个检查点抛 `AbortError`，
      // 压缩事务随之回滚，不会留下半成品标记。
      signal: busy.signal,
      trigger: 'manual',
      userId: params.userId,
    });
    compactionAttemptRetryable = compaction.retryable === true;
    summary = requireCompactionSummary(compaction);
  } catch (error: unknown) {
    const failureMessage = describeCompactionFailure(error);
    publishSessionRunEvent(
      params.sessionId,
      {
        type: 'compaction',
        summary: failureMessage,
        trigger: 'manual',
        phase: 'failed',
        cause: 'manual',
        strategy: fallbackStrategy,
        failureReason: classifyCompactionFailureMessage(failureMessage),
        runId: commandRunId,
        eventId: `${params.sessionId}:${params.commandId}:${executionId}:compaction:failed`,
        occurredAt: Date.now(),
      },
      { clientRequestId: `${params.sessionId}:${params.commandId}:${executionId}` },
    );
    // 用户点「停止」不是故障；并发重入（retryable）也不是。只有其余失败才留铃铛 ——
    // 手动压缩的报错是一次性 toast，用户很可能当场切走，切走后就没有任何痕迹了。
    if (!busy.signal.aborted && !compactionAttemptRetryable) {
      syncCompactionFailureNotification({
        message: failureMessage,
        sessionId: params.sessionId,
        trigger: 'manual',
        userId: params.userId,
      });
    }
    throw error;
  }
  const completedAt = Date.now();
  const card = {
    type: 'compaction' as const,
    title: 'compact',
    summary,
    trigger: 'manual' as const,
  };

  sqliteRun("UPDATE sessions SET updated_at = datetime('now') WHERE id = ? AND user_id = ?", [
    params.sessionId,
    params.userId,
  ]);
  taskManager.completeTask(params.graph, task.id, summary);
  await taskManager.save(params.graph);

  const failedEvent = compaction.llmErrorMessage
    ? ({
        type: 'compaction' as const,
        summary: `压缩 LLM 失败，已回退到结构化摘要：${compaction.llmErrorMessage}`,
        trigger: 'manual' as const,
        phase: 'failed' as const,
        cause: 'manual' as const,
        strategy: fallbackStrategy,
        failureReason: classifyCompactionFailureMessage(compaction.llmErrorMessage),
        runId: commandRunId,
        eventId: `${params.sessionId}:${params.commandId}:${executionId}:compaction:failed`,
        occurredAt: completedAt,
      } as const)
    : null;
  const completedEvent = {
    type: 'compaction' as const,
    summary,
    trigger: 'manual' as const,
    phase: 'completed' as const,
    cause: 'manual' as const,
    strategy,
    compactedMessages:
      compaction.durableSummary?.newlySummarizedMessages ??
      (compaction.committed === false ? 0 : params.messages.length),
    representedMessages:
      compaction.durableSummary?.totalRepresentedMessages ??
      (compaction.committed === false ? 0 : params.messages.length),
    ...(compaction.historyTokenEstimate
      ? { historyTokenEstimate: compaction.historyTokenEstimate }
      : {}),
    runId: commandRunId,
    eventId: `${params.sessionId}:${params.commandId}:${executionId}:compaction:completed`,
    occurredAt: completedAt,
  };
  if (failedEvent) {
    publishSessionRunEvent(params.sessionId, failedEvent, {
      clientRequestId: `${params.sessionId}:${params.commandId}:${executionId}`,
    });
  }
  publishSessionRunEvent(params.sessionId, completedEvent, {
    clientRequestId: `${params.sessionId}:${params.commandId}:${executionId}`,
  });

  return {
    sessionId: params.sessionId,
    events: [
      {
        type: 'task_update',
        taskId: task.id,
        label: task.title,
        status: 'done',
        sessionId: params.sessionId,
        parentTaskId: task.parentTaskId,
        runId: commandRunId,
        eventId: `${params.sessionId}:${params.commandId}:${executionId}:task`,
        occurredAt: Date.now(),
      },
      startedEvent,
      ...(failedEvent ? [failedEvent] : []),
      completedEvent,
    ],
    card,
  };
}

export { executeCompactCommand };
