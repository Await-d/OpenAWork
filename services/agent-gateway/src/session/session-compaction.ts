import { randomUUID } from 'node:crypto';
import { createHash } from 'node:crypto';
import type { CompactionTokenEstimate, Message } from '@openAwork/shared';
import {
  buildCompactionTokenEstimate,
  estimateCompactionHistoryTokens,
} from '../compaction/compaction-token-estimate.js';
import { callCompactionLlm } from '../compaction/compaction-llm.js';
import {
  matchCompactionRequestPrefix,
  readCompactionRequestPrefix,
  type CompactionRequestPrefix,
} from '../compaction/compaction-request-prefix.js';
import { filterCompacted, toModelMessages } from '../message/message-to-model-messages.js';
import { streamMessagesWithParts } from '../message/message-store-v2.js';
import { unifiedConversationToNativeMessages } from '../v2-runtime/upstream/native-message-bridge.js';
import {
  classifyCompactionFailureMessage,
  COMPACTION_CIRCUIT_BREAKER_SKIP_MESSAGE,
} from '../compaction/compaction-failure-reason.js';
import { resolveAutoCompactionBackoffMs } from '../compaction/compaction-retry-policy.js';
import {
  mergeCompactionMetadata,
  readLastCompactionLlmSummary,
  readPersistedCompactionMemory,
  type CompactionTrigger,
} from '../compaction/compaction-metadata.js';
import { sqliteGet, sqliteRun, sqliteTransaction } from '../infra/db.js';
import { logGatewayWarn } from '../infra/gateway-logger.js';
import type { HeldSummarySignature } from '../compaction/held-summary-cache.js';
import { heldSessionCompactionCache } from '../compaction/held-session-compaction-cache.js';
import { heldPrepareThrottle } from '../compaction/held-prepare-throttle.js';
import type { UnifiedMessage } from '../message/message-to-model-messages.js';
import type { ModelRouteConfig } from '../provider/model-router.js';
import {
  buildDurableCompactionSummary,
  buildPreparedUpstreamConversation,
  buildStructuredCompactionSummary,
  type DurableCompactionSummary,
} from './session-message-store.js';
import { appendCompactionMarkerMessageV2 as appendCompactionMarkerMessage } from '../message/message-v2-adapter.js';
import { extractToolResultContentsFromMessage } from '../tools/tool-result-contract.js';
import { hasPendingSessionInteraction } from './session-runtime-state.js';
import {
  selectFullReplaceBoundary,
  selectTailByTokenBudget,
  boundPreserveTokens,
  MIN_PRESERVE_RECENT_TOKENS,
} from '../compaction/compaction-tail-budget.js';
import { appendReminderBlock, buildCompactionReminder } from '../compaction/compaction-reminder.js';
import { listSessionTerminals } from './session-terminal-registry.js';
import { listSessionTodos } from '../tools/todo-tools.js';
import { listActive as listActiveTaskJobs } from '../task/task-job.js';

/** Maximum consecutive auto-compaction failures before circuit-breaker trips. */
export const MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES = 3;

/**
 * 收集压缩产物的「运行时状态提醒」（对齐 grok 的 `reminder.rs`）。
 *
 * 这三类都是**活状态**，不在对话历史里，摘要抓不到 —— 尤其在 full_replace
 * 下只剩最后一个 user turn 及其后：
 * - 还在跑的后台任务（`session_terminals`）
 * - TODO 的 pending / in_progress 项（todo store）
 * - 还在跑的子代理（`task-job` 进程内注册表）
 *
 * 前两个是同步 SQLite 查询，子代理走进程内 Map —— 三者都不引入异步开销。
 *
 * 子代理状态来自 `task-job` 的进程内注册表（`listActive`）。注意它**不是**
 * `session_terminals`——那里只有 bash / tmux 等终端类型；子代理走的是
 * child session + task job 这条路（`TaskJobInfo.recovery.kind === 'subagent'`）。
 *
 * 只取**本会话**发起的（`recovery.parentSessionId`），否则会把别的会话的子代理
 * 也列进来 —— 那会让模型去 poll 一个不属于它的任务。
 */
function buildSessionCompactionReminder(input: {
  readonly sessionId: string;
  readonly userId: string;
}): string | null {
  const terminals = listSessionTerminals({
    sessionId: input.sessionId,
    userId: input.userId,
    // 只要还在跑的；已退出的对「接下来做什么」没有指导意义。
    includeClosed: false,
  });
  const todos = listSessionTodos(input.sessionId);

  return buildCompactionReminder({
    backgroundTasks: terminals.map((terminal) => ({
      taskId: terminal.terminalId,
      // description 是发起时给人看的一句话，比裸命令更省 token、更可读。
      command: terminal.description?.trim() || terminal.command,
      status: terminal.status,
      ...(terminal.toolName ? { toolName: terminal.toolName } : {}),
    })),
    todos: todos.map((todo) => ({
      content: todo.content,
      status: todo.status,
      ...(todo.priority ? { priority: todo.priority } : {}),
    })),
    subagents: listActiveTaskJobs()
      // 只要本会话发起的子代理。
      .filter((job) => job.recovery?.parentSessionId === input.sessionId)
      .map((job) => ({
        subagentId: job.id,
        status: job.status,
        ...(job.recovery?.agent ? { kind: job.recovery.agent } : {}),
        ...(job.recovery?.description || job.title
          ? { description: job.recovery?.description ?? job.title }
          : {}),
      })),
    // OpenAWork 的子代理通过后台任务工具 poll / cancel。
    subagentTools: { poll: 'background_output', cancel: 'background_cancel' },
  });
}

const PRUNED_TOOL_RESULT_PLACEHOLDER = '[Old tool result content cleared by compaction prune]';
const COMPACTION_RESERVATION_LEASE_MINUTES = 5;

/**
 * 保留租约的心跳间隔。
 *
 * 租约原本是**固定 5 分钟**：超过就允许别的请求抢占，于是压缩的可用时长被硬绑在
 * 5 分钟以内（`MAX_COMPACTION_LLM_TIMEOUT_MS` 历史上因此卡在 240s，只为留 60s 余量；
 * 心跳落地后该约束解除，现值为 600s）。
 * 但租约的真实目的是「进程崩溃后回收僵尸 reservation」，不是「限制压缩时长」——
 * 推理模型在压缩这种长上下文任务上思考几分钟是正常行为，不该被当成崩溃。
 *
 * 心跳把租约从「绝对时长」改成「活性信号」：只要执行还在跑就续期，进程死了自然停。
 * 取 60s 是为了让一次心跳丢失后仍有 4 个周期可恢复，不至于一次抖动就丢锁。
 */
const COMPACTION_RESERVATION_HEARTBEAT_MS = 60_000;

export interface ExecuteSessionCompactionInput {
  clientRequestId?: string;
  requestPrefix?: CompactionRequestPrefix;
  metadataJson: string;
  messages: Message[];
  prune?: boolean;
  /** Number of recent messages to keep verbatim after compaction.
   * When > 0, only messages before the keep-boundary are summarized;
   * the boundary is adjusted to preserve tool_call/tool_result pairing.
   *
   * When `preserveRecentTokens` is also set, the token-budget walker
   * runs first and only falls back to this count if it cannot pick
   * any non-empty tail. Setting just this field preserves the legacy
   * count-only behaviour for callers that have not migrated yet. */
  recentMessagesKept?: number;
  /**
   * Token budget for the verbatim tail. When set, the compaction
   * walker selects whole turns (each anchored at a `user` message)
   * from the back of the conversation until the running estimate
   * exceeds the budget, mirroring opencode's
   * `preserve_recent_tokens` selector. Bounded by
   * `MIN_PRESERVE_RECENT_TOKENS` / `MAX_PRESERVE_RECENT_TOKENS`.
   */
  preserveRecentTokens?: number;
  /**
   * Maximum number of recent turns the token-budget walker is allowed
   * to consider. Defaults to 2 (matches opencode's `tail_turns`).
   */
  tailTurns?: number;
  /**
   * 压缩边界策略（见 `compactionSettingsSchema.strategy`）。
   * 缺省按 `tail_keep` 处理，保持旧调用方语义不变。
   */
  strategy?: 'tail_keep' | 'full_replace';
  route: ModelRouteConfig | null;
  round?: number;
  sessionId: string;
  signal?: AbortSignal;
  trigger: CompactionTrigger;
  userId: string;
}

export interface ExecuteSessionCompactionResult {
  committed?: boolean;
  durableSummary: DurableCompactionSummary | null;
  llmErrorMessage?: string;
  llmSummary?: string;
  messagesToKeep?: Message[];
  historyTokenEstimate?: CompactionTokenEstimate;
  metadata: Record<string, unknown>;
  metadataJson: string;
  retryable?: boolean;
  summary?: string;
}

export interface PreparedSessionCompaction {
  durableSummary: DurableCompactionSummary;
  llmErrorMessage?: string;
  llmSummary?: string;
  messagesToKeep: Message[];
  prefixMessages: Message[];
  prefixSignature: HeldSummarySignature;
  summary: string;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * 统一的压缩边界解析 —— 签名 / 预生成 / 执行三处**必须**共用。
 *
 * 签名与执行边界不一致时，held 预生成产出的签名永远对不上，缓存 100% miss，
 * 每次压缩都退化成同步 LLM 往返。
 */
function resolveCompactionBoundary(input: ExecuteSessionCompactionInput): {
  readonly boundary: number;
  readonly tailStartMessageId: string | undefined;
} {
  if (input.strategy === 'full_replace') {
    const { boundary } = selectFullReplaceBoundary(input.messages);
    return {
      boundary,
      tailStartMessageId:
        boundary > 0 && boundary < input.messages.length ? input.messages[boundary]?.id : undefined,
    };
  }

  const tailSelection =
    typeof input.preserveRecentTokens === 'number' && input.preserveRecentTokens > 0
      ? selectTailByTokenBudget({
          messages: input.messages,
          preserveRecentTokens: boundPreserveTokens(input.preserveRecentTokens),
          maxTurns: input.tailTurns ?? 2,
        })
      : undefined;
  const boundary =
    tailSelection && tailSelection.boundary < input.messages.length
      ? tailSelection.boundary
      : calculateKeepBoundary(input.messages, input.recentMessagesKept ?? 0);
  return {
    boundary,
    tailStartMessageId:
      tailSelection?.tailStartMessageId ??
      (boundary > 0 && boundary < input.messages.length ? input.messages[boundary]?.id : undefined),
  };
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Complete deterministic identity for a preparation, including both history and preserved tail. */
export function buildPreparedSessionCompactionSignature(
  input: ExecuteSessionCompactionInput,
): HeldSummarySignature {
  const { boundary } = resolveCompactionBoundary(input);
  return buildPreparedPrefixSignature(input, input.messages.slice(0, boundary));
}

function buildPreparedPrefixSignature(
  input: ExecuteSessionCompactionInput,
  prefixMessages: readonly Message[],
): HeldSummarySignature {
  const boundary = compactionBoundary(input.metadataJson);
  const parsedMetadata = parseCompactionRequestMetadata(input.metadataJson);
  const route = input.route
    ? {
        providerId: input.route.providerId,
        providerType: input.route.providerType,
        model: input.route.model,
        variant: input.route.variant,
        apiBaseUrl: input.route.apiBaseUrl,
        upstreamProtocol: input.route.upstreamProtocol,
        requestOverrides: input.route.requestOverrides,
        contextWindow: input.route.contextWindow,
        contextWindowOverride: input.route.contextWindowOverride,
        maxOutputTokens: input.route.maxOutputTokens,
      }
    : null;
  return {
    history: hash(stableJson(prefixMessages)),
    tail: 'prepared-prefix',
    model: hash(stableJson(route)),
    config: hash(
      stableJson({
        metadataBoundary: boundary,
        agentId: parsedMetadata['agentId'],
        routeSystemPrompt: input.route?.systemPrompt,
        settings: {
          trigger: input.trigger,
          prune: input.prune,
          preserveRecentTokens: input.preserveRecentTokens,
          tailTurns: input.tailTurns,
        },
      }),
    ),
  };
}

interface CompactionRequestIdentity {
  clientRequestId: string;
  round: number;
  sessionId: string;
  signature: string;
  userId: string;
}

interface CompactionRequestRow {
  reservation_expired: number;
  llm_error_message: string | null;
  llm_summary: string | null;
  metadata_json: string | null;
  status: string;
  summary: string | null;
}

type CompactionRequestReservation =
  { kind: 'acquired'; ownerToken: string } | { kind: 'existing'; row: CompactionRequestRow };

function getCompactionRequestIdentity(
  input: ExecuteSessionCompactionInput,
  signature: string | undefined,
): CompactionRequestIdentity | undefined {
  if (
    !input.clientRequestId ||
    typeof input.round !== 'number' ||
    !Number.isInteger(input.round) ||
    !signature
  ) {
    return undefined;
  }

  return {
    clientRequestId: input.clientRequestId,
    round: input.round,
    sessionId: input.sessionId,
    signature,
    userId: input.userId,
  };
}

function reserveCompactionRequest(
  identity: CompactionRequestIdentity,
): CompactionRequestReservation {
  return sqliteTransaction(() => {
    const existing = sqliteGet<CompactionRequestRow>(
      `SELECT status, metadata_json, summary, llm_summary, llm_error_message
              , (status = 'reserved' AND created_at <= datetime('now', '-${COMPACTION_RESERVATION_LEASE_MINUTES} minutes')) AS reservation_expired
       FROM compaction_requests
       WHERE session_id = ? AND user_id = ? AND client_request_id = ? AND round = ? AND signature = ?`,
      [
        identity.sessionId,
        identity.userId,
        identity.clientRequestId,
        identity.round,
        identity.signature,
      ],
    );
    if (existing && existing.reservation_expired !== 1) {
      return { kind: 'existing', row: existing };
    }

    if (existing) {
      sqliteRun(
        `DELETE FROM compaction_requests
         WHERE session_id = ? AND user_id = ? AND client_request_id = ? AND round = ?
           AND signature = ? AND status = 'reserved'`,
        [
          identity.sessionId,
          identity.userId,
          identity.clientRequestId,
          identity.round,
          identity.signature,
        ],
      );
    }

    // The composite-key table has no AUTOINCREMENT: rowid can be reused.
    // Reserved rows use this otherwise-unused error field as a private fencing token.
    // Legacy NULL-token reservations remain busy until their normal lease expires.
    const ownerToken = `reservation:${randomUUID()}`;
    sqliteRun(
      `INSERT INTO compaction_requests
       (session_id, user_id, client_request_id, round, signature, status, llm_error_message)
       VALUES (?, ?, ?, ?, ?, 'reserved', ?)`,
      [
        identity.sessionId,
        identity.userId,
        identity.clientRequestId,
        identity.round,
        identity.signature,
        ownerToken,
      ],
    );
    return { kind: 'acquired', ownerToken };
  });
}

/**
 * 启动保留租约心跳，返回停止句柄。
 *
 * 只续 `status = 'reserved'` 且 fencing token 仍是我们自己那一行：一旦被抢占或已
 * 提交，心跳自然失效（UPDATE 影响 0 行），不需要额外判据。
 */
function startReservationHeartbeat(
  identity: CompactionRequestIdentity,
  ownerToken: string,
): { stop: () => void } {
  const timer = setInterval(() => {
    try {
      sqliteRun(
        `UPDATE compaction_requests SET created_at = datetime('now')
         WHERE session_id = ? AND user_id = ? AND client_request_id = ? AND round = ?
           AND signature = ? AND status = 'reserved' AND llm_error_message = ?`,
        [
          identity.sessionId,
          identity.userId,
          identity.clientRequestId,
          identity.round,
          identity.signature,
          ownerToken,
        ],
      );
    } catch (error: unknown) {
      // 心跳失败不中断压缩：最坏情况是租约到期后别的请求来抢占，而提交时还有
      // fencing token 兵底（影响 0 行则不提交）。
      logGatewayWarn('压缩保留租约心跳失败', {
        message: error instanceof Error ? error.message : String(error),
        sessionId: identity.sessionId,
      });
    }
  }, COMPACTION_RESERVATION_HEARTBEAT_MS);
  timer.unref?.();
  return { stop: () => clearInterval(timer) };
}

function isMetadataRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseCompactionRequestMetadata(metadataJson: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(metadataJson);
    if (isMetadataRecord(parsed)) {
      return parsed;
    }
  } catch (error: unknown) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
  }
  return {};
}

export function pruneMessagesForCompaction(
  messages: Message[],
  options: { keepRecentToolResults?: number } = {},
): Message[] {
  const keepRecentToolResults = options.keepRecentToolResults ?? 2;
  const toolResultPositions: Array<{ contentIndex: number; messageIndex: number }> = [];

  messages.forEach((message, messageIndex) => {
    message.content.forEach((content, contentIndex) => {
      if (content.type === 'tool_result') {
        toolResultPositions.push({ messageIndex, contentIndex });
      }
    });
  });

  const keepStartIndex = Math.max(0, toolResultPositions.length - keepRecentToolResults);
  const keepKeys = new Set(
    toolResultPositions
      .slice(keepStartIndex)
      .map((item) => `${item.messageIndex}:${item.contentIndex}`),
  );

  return messages.map((message, messageIndex) => ({
    ...message,
    content: message.content.map((content, contentIndex) => {
      if (content.type !== 'tool_result') {
        return content;
      }

      if (keepKeys.has(`${messageIndex}:${contentIndex}`)) {
        return content;
      }

      return {
        ...content,
        output: PRUNED_TOOL_RESULT_PLACEHOLDER,
      };
    }),
  }));
}

/**
 * Calculate the split index for compaction, preserving tool_call/tool_result
 * pairing and ensuring the kept tail has a valid conversation start.
 * Returns the index at which to split: messages[:splitIndex] are summarized,
 * messages[splitIndex:] are kept verbatim.
 */
export function calculateKeepBoundary(messages: Message[], recentMessagesKept: number): number {
  if (messages.length === 0) {
    return 0;
  }

  // recentMessagesKept = 0 means summarize everything, keep nothing verbatim
  if (recentMessagesKept <= 0) {
    return messages.length;
  }

  const splitIndex = Math.max(0, messages.length - recentMessagesKept);
  if (splitIndex === 0) {
    return 0;
  }

  return adjustBoundaryForToolPairing(messages, splitIndex);
}

/**
 * Adjust a boundary index so that tool_call/tool_result pairs are not split
 * across the summarize/keep divide. Moves the boundary backward (more messages
 * summarized) when a tool_call in the kept section has its tool_result in
 * the summarized section, or forward when a tool_result in the kept section
 * has its tool_call in the summarized section.
 */
function adjustBoundaryForToolPairing(messages: Message[], boundary: number): number {
  let adjusted = boundary;

  // Collect tool_call IDs in the summarized section
  const summarizedToolCallIds = new Set<string>();
  for (let index = 0; index < adjusted; index += 1) {
    const message = messages[index];
    if (!message || message.role !== 'assistant') continue;
    for (const content of message.content) {
      if (content.type === 'tool_call') {
        summarizedToolCallIds.add(content.toolCallId);
      }
    }
  }

  // Collect tool_call IDs in the kept section
  const keptToolCallIds = new Set<string>();
  for (let index = adjusted; index < messages.length; index += 1) {
    const message = messages[index];
    if (!message) continue;
    if (message.role === 'assistant') {
      for (const content of message.content) {
        if (content.type === 'tool_call') {
          keptToolCallIds.add(content.toolCallId);
        }
      }
    }
  }

  // Check tool_result messages in the kept section: if any reference a
  // tool_call in the summarized section, move boundary backward to include
  // that assistant message (and its tool_call) in the summarized section.
  for (let index = adjusted; index < messages.length; index += 1) {
    const message = messages[index];
    if (!message) continue;
    extractToolResultContentsFromMessage(message).forEach((content) => {
      if (summarizedToolCallIds.has(content.toolCallId)) {
        adjusted = Math.min(adjusted + 1, messages.length);
      }
    });
  }

  // Check tool_call messages in the kept section: if any have their
  // tool_result in the summarized section, move boundary backward to
  // include the tool_call in the summarized section instead.
  for (let index = adjusted; index < messages.length; index += 1) {
    const message = messages[index];
    if (!message || message.role !== 'assistant') continue;
    for (const content of message.content) {
      if (
        content.type === 'tool_call' &&
        !messages.some(
          (m, mIdx) =>
            mIdx >= adjusted &&
            extractToolResultContentsFromMessage(m).some(
              (c) => c.toolCallId === content.toolCallId,
            ),
        )
      ) {
        // tool_result is in summarized section — move boundary backward
        adjusted = Math.max(0, adjusted - 1);
      }
    }
  }

  // Ensure the kept section starts with a valid first message for the API
  // (must be 'user' or 'system', not 'assistant' or 'tool')
  while (
    adjusted < messages.length &&
    messages[adjusted] !== undefined &&
    messages[adjusted]?.role !== 'user' &&
    messages[adjusted]?.role !== 'system'
  ) {
    adjusted += 1;
  }

  return adjusted;
}

/** Read consecutive auto-compaction failure count from session metadata. */
export function readConsecutiveCompactionFailures(metadataJson: string): number {
  try {
    const parsed = JSON.parse(metadataJson) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      const count = record['consecutiveCompactionFailures'];
      return typeof count === 'number' && Number.isFinite(count) && count >= 0
        ? Math.floor(count)
        : 0;
    }
  } catch {
    // ignore parse errors
  }
  return 0;
}

/** Check if the circuit-breaker has tripped for auto-compaction. */
export function isAutoCompactCircuitBreakerTripped(metadataJson: string): boolean {
  const metadata = parseCompactionRequestMetadata(metadataJson);
  const next = metadata['nextAutoCompactionAt'];
  const last = metadata['lastCompactionFailureAt'];
  if (
    typeof next !== 'number' ||
    !Number.isFinite(next) ||
    typeof last !== 'number' ||
    !Number.isFinite(last)
  )
    return false;
  // Anchor the bound to the failure, never to each probe's current time.
  const now = Date.now();
  return last <= now && now < Math.min(next, last + 300_000);
}

/**
 * 下一次允许自动压缩的时间点（失败退避窗口的终点）。
 *
 * 只供「失败提醒」展示用：用户需要知道「是等 30 秒还是该换模型」。判定本身
 * 仍走 `isAutoCompactCircuitBreakerTripped`，不要在这里复制窗口逻辑。
 */
export function readNextAutoCompactionAt(metadataJson: string): number | undefined {
  const metadata = parseCompactionRequestMetadata(metadataJson);
  const next = metadata['nextAutoCompactionAt'];
  return typeof next === 'number' && Number.isFinite(next) ? next : undefined;
}

function throwIfCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException('compaction aborted', 'AbortError');
}

function resolveNativeCompactionPrefix(
  input: ExecuteSessionCompactionInput,
  messagesToSummarize: readonly Message[],
) {
  const { userId, sessionId, route } = input;
  const prefix = input.requestPrefix ?? readCompactionRequestPrefix(userId, sessionId);
  if (!prefix || !route) return undefined;

  const history = filterCompacted(streamMessagesWithParts({ userId, sessionId }));
  const selectedIds = new Set(messagesToSummarize.map((message) => message.id));
  // The stream reorders a prior summary before its retained tail. Apply the
  // current keep boundary to that same ordering, not to a flattened transcript.
  const retained = new Set(
    input.messages.slice(messagesToSummarize.length).map((message) => message.id),
  );
  const end = history.findIndex((message) => retained.has(message.info.id));
  const head = end < 0 ? history : history.slice(0, end);
  const headIds = new Set(head.map((message) => message.info.id));
  // A prior summary can stand in for already-compacted rows; selected active
  // rows must not disappear, and rows outside this operation's snapshot must not leak in.
  if (
    history.some((message) => selectedIds.has(message.info.id) && !headIds.has(message.info.id))
  ) {
    return undefined;
  }
  const selected = head.filter((message) => selectedIds.has(message.info.id));
  const messages = unifiedConversationToNativeMessages(
    toModelMessages(selected, {
      currentModel: {
        providerID: route.providerId ?? route.providerType ?? 'unknown',
        modelID: route.model,
      },
    }),
  );
  if (!matchCompactionRequestPrefix(prefix, route, messages, selected[0]?.info.id))
    return undefined;
  return {
    ...prefix,
    messages,
  };
}

/**
 * Prepare a summary without reserving a request or writing any session state.
 * This phase may call the configured LLM, but has no persistence or busy-lease
 * dependencies; callers that need a durable compaction must still commit it
 * through `executeSessionCompaction`.
 */
export async function prepareSessionCompaction(
  input: ExecuteSessionCompactionInput,
): Promise<PreparedSessionCompaction | null> {
  throwIfCancelled(input.signal);
  const recentMessagesKept = input.recentMessagesKept ?? 0;
  const { boundary: keepBoundary } = resolveCompactionBoundary(input);
  const messagesToSummarize = input.messages.slice(0, keepBoundary);
  if (messagesToSummarize.length === 0) return null;
  const prefixBoundary = Math.floor(messagesToSummarize.length * 0.6);
  const prefixMessages = messagesToSummarize.slice(0, prefixBoundary);
  if (prefixMessages.length === 0) return null;

  const existingMemory = readPersistedCompactionMemory(input.metadataJson);
  const durableSummary = buildDurableCompactionSummary({
    existingMemory,
    messages: messagesToSummarize,
    recentMessagesKept,
    trigger: input.trigger,
  });
  if (!durableSummary || durableSummary.newlySummarizedMessages === 0) return null;

  if (
    !input.route ||
    (input.trigger === 'automatic' && isAutoCompactCircuitBreakerTripped(input.metadataJson))
  )
    return null;

  const prunedMessages =
    input.prune === false ? prefixMessages : pruneMessagesForCompaction(prefixMessages);
  const conversationMessages = buildPreparedUpstreamConversation(prunedMessages, {
    contextWindow: 1,
    metadataJson: input.metadataJson,
    persistedMemory: existingMemory,
  }).normalizedMessages;
  const previousSummary = readLastCompactionLlmSummary(input.metadataJson);
  const { summary } = await callCompactionLlm({
    conversationMessages,
    nativePrefix: resolveNativeCompactionPrefix(input, prefixMessages),
    route: input.route,
    sessionId: input.sessionId,
    signal: input.signal,
    ...(previousSummary ? { previousSummary } : {}),
  });
  throwIfCancelled(input.signal);
  if (!summary?.trim()) throw new Error('compaction LLM returned an empty summary');

  return {
    durableSummary,
    llmSummary: summary,
    messagesToKeep: keepBoundary > 0 ? input.messages.slice(keepBoundary) : [],
    prefixMessages,
    prefixSignature: buildPreparedPrefixSignature(input, prefixMessages),
    summary,
  };
}

function compactionBoundary(metadataJson: string): string {
  const metadata = parseCompactionRequestMetadata(metadataJson);
  return JSON.stringify([
    metadata['lastCompactionSignature'],
    metadata['lastCompactionAt'],
    metadata['lastCompactionLlmSummary'],
    metadata['compactionMemory'],
  ]);
}

export async function executeSessionCompaction(
  input: ExecuteSessionCompactionInput,
): Promise<ExecuteSessionCompactionResult> {
  throwIfCancelled(input.signal);
  const recentMessagesKept = input.recentMessagesKept ?? 0;
  // Prefer the opencode-style token-budget tail selection when the
  // caller passes `preserveRecentTokens`. Falls back to the legacy
  // message-count walker if no tail fits or the budget is unset.
  const { boundary: keepBoundary, tailStartMessageId } = resolveCompactionBoundary(input);
  const messagesToSummarize = input.messages.slice(0, keepBoundary);
  const messagesToKeep = keepBoundary > 0 ? input.messages.slice(keepBoundary) : [];
  // Suppress lint: kept for telemetry surface even when not yet exported in the result.
  void MIN_PRESERVE_RECENT_TOKENS;

  // If there are no messages to summarize, nothing to compact
  if (messagesToSummarize.length === 0) {
    return {
      committed: false,
      durableSummary: null,
      messagesToKeep: input.messages,
      metadata: parseCompactionRequestMetadata(input.metadataJson),
      metadataJson: input.metadataJson,
    };
  }

  const existingMemory = readPersistedCompactionMemory(input.metadataJson);
  // Anchor-update path: when the session has already been compacted before,
  // pass the previous LLM summary back as the anchor so the model can
  // merge new facts in place instead of re-summarising from scratch.
  // Mirrors opencode #23870.
  const previousLlmSummary = readLastCompactionLlmSummary(input.metadataJson);
  const durableSummary = buildDurableCompactionSummary({
    existingMemory,
    messages: messagesToSummarize,
    recentMessagesKept,
    trigger: input.trigger,
  });
  const signature = durableSummary?.signature;
  const compactionRequest = getCompactionRequestIdentity(input, signature);
  const reservation = compactionRequest ? reserveCompactionRequest(compactionRequest) : undefined;
  // 租约心跳：把「固定 5 分钟」变成「活性信号」，让压缩可以跑得比租约长。
  const reservationHeartbeat =
    compactionRequest && reservation?.kind === 'acquired'
      ? startReservationHeartbeat(compactionRequest, reservation.ownerToken)
      : undefined;
  try {
    const fallbackSummary =
      durableSummary?.structuredSummary ??
      buildStructuredCompactionSummary({
        messages: messagesToSummarize,
        recentMessagesKept,
        trigger: input.trigger,
      });

    if (reservation?.kind === 'existing') {
      const isCompleted = reservation.row.status === 'completed';
      if (!isCompleted) {
        return {
          committed: false,
          durableSummary,
          llmErrorMessage: 'compaction request is in progress; retry this request',
          ...(messagesToKeep.length > 0 ? { messagesToKeep } : {}),
          metadata: parseCompactionRequestMetadata(input.metadataJson),
          metadataJson: input.metadataJson,
          retryable: true,
        };
      }
      const completedMetadataJson = reservation.row.metadata_json ?? input.metadataJson;
      const fresh = sqliteGet<{ metadata_json: string }>(
        'SELECT metadata_json FROM sessions WHERE id = ? AND user_id = ?',
        [input.sessionId, input.userId],
      );
      const metadataJson = fresh?.metadata_json ?? input.metadataJson;
      const metadata = parseCompactionRequestMetadata(metadataJson);
      if (compactionBoundary(metadataJson) !== compactionBoundary(completedMetadataJson)) {
        return { committed: false, durableSummary: null, metadata, metadataJson };
      }
      const summary = reservation.row.summary ?? fallbackSummary;

      return {
        committed: true,
        durableSummary,
        ...(reservation.row.llm_error_message
          ? { llmErrorMessage: reservation.row.llm_error_message }
          : {}),
        ...(reservation.row.llm_summary ? { llmSummary: reservation.row.llm_summary } : {}),
        ...(messagesToKeep.length > 0 ? { messagesToKeep } : {}),
        metadata,
        metadataJson,
        summary,
      };
    }

    if (!durableSummary || durableSummary.newlySummarizedMessages === 0) {
      return {
        committed: false,
        durableSummary: null,
        metadata: parseCompactionRequestMetadata(input.metadataJson),
        metadataJson: input.metadataJson,
      };
    }

    const tripsAutomaticCircuitBreaker =
      input.trigger === 'automatic' && isAutoCompactCircuitBreakerTripped(input.metadataJson);
    let llmSummary: string | undefined;
    // 熔断冷却**不是失败**，只是「这一轮没发 LLM 摘要」；借 `llmErrorMessage` 出口把它
    // 带出去是因为调用方只认这一个字段。调用方必须用 `isCompactionCircuitBreakerSkip`
    // 判掉它，否则会投出一条「原因未知」的失败提醒覆盖掉真正的失败原因。
    let llmErrorMessage = tripsAutomaticCircuitBreaker
      ? COMPACTION_CIRCUIT_BREAKER_SKIP_MESSAGE
      : input.route
        ? undefined
        : 'compaction LLM route unavailable';
    let preparedPrefixSummary: PreparedSessionCompaction | undefined;
    if (
      input.route &&
      !tripsAutomaticCircuitBreaker &&
      !hasPendingSessionInteraction(input.sessionId)
    ) {
      const candidate = heldSessionCompactionCache.getCandidate(input.sessionId)?.value;
      const prefixLength = candidate?.prefixMessages.length ?? 0;
      // A preparation request can match exactly while its summary covers only part
      // of the commit boundary. Validate the summarized prefix on every hit.
      if (
        candidate &&
        prefixLength > 0 &&
        prefixLength <= messagesToSummarize.length &&
        !candidate.llmErrorMessage &&
        candidate.llmSummary?.trim() &&
        stableJson(candidate.prefixSignature) ===
          stableJson(
            buildPreparedPrefixSignature(input, messagesToSummarize.slice(0, prefixLength)),
          )
      ) {
        preparedPrefixSummary = candidate;
      }
    }
    if (input.route && !tripsAutomaticCircuitBreaker) {
      const summarizedMessages = preparedPrefixSummary
        ? messagesToSummarize.slice(preparedPrefixSummary.prefixMessages.length)
        : messagesToSummarize;
      if (summarizedMessages.length === 0 && preparedPrefixSummary?.llmSummary) {
        llmSummary = preparedPrefixSummary.llmSummary;
      } else {
        const prunedMessages =
          input.prune === false
            ? summarizedMessages
            : pruneMessagesForCompaction(summarizedMessages);
        const conversationMessages: UnifiedMessage[] = buildPreparedUpstreamConversation(
          prunedMessages,
          {
            contextWindow: 1,
            metadataJson: input.metadataJson,
            persistedMemory: existingMemory,
          },
        ).normalizedMessages;
        try {
          const result = await callCompactionLlm({
            conversationMessages,
            nativePrefix: preparedPrefixSummary
              ? undefined
              : resolveNativeCompactionPrefix(input, messagesToSummarize),
            route: input.route,
            sessionId: input.sessionId,
            signal: input.signal,
            ...(preparedPrefixSummary?.llmSummary
              ? { previousSummary: preparedPrefixSummary.llmSummary }
              : previousLlmSummary
                ? { previousSummary: previousLlmSummary }
                : {}),
          });
          llmSummary = result.summary;
          if (!llmSummary?.trim()) {
            llmSummary = undefined;
            llmErrorMessage = 'compaction LLM returned an empty summary';
          }
        } catch (error: unknown) {
          if (isMetadataRecord(error) && error['name'] === 'AbortError') throw error;
          llmErrorMessage = error instanceof Error ? error.message : 'unknown compaction llm error';
        }
      }
    }

    throwIfCancelled(input.signal);

    // **只在这里追加**（首次生成）。重放路径读回的 `reservation.row.summary`
    // 已经是含提醒的完整版，再追加会重复。
    const summary = appendReminderBlock(
      llmSummary ?? fallbackSummary,
      buildSessionCompactionReminder(input),
    );

    return sqliteTransaction(() => {
      throwIfCancelled(input.signal);
      const fresh = sqliteGet<{ metadata_json: string }>(
        'SELECT metadata_json FROM sessions WHERE id = ? AND user_id = ?',
        [input.sessionId, input.userId],
      );
      const freshJson = fresh?.metadata_json ?? input.metadataJson;
      const unchanged = (): ExecuteSessionCompactionResult => ({
        committed: false,
        durableSummary: null,
        metadata: parseCompactionRequestMetadata(freshJson),
        metadataJson: freshJson,
      });
      if (compactionRequest && reservation?.kind === 'acquired') {
        const owned = sqliteGet<{ status: string }>(
          `SELECT status FROM compaction_requests WHERE session_id = ? AND user_id = ?
         AND client_request_id = ? AND round = ? AND signature = ?
         AND status = 'reserved' AND llm_error_message = ?`,
          [
            compactionRequest.sessionId,
            compactionRequest.userId,
            compactionRequest.clientRequestId,
            compactionRequest.round,
            compactionRequest.signature,
            reservation.ownerToken,
          ],
        );
        if (!owned)
          return {
            ...unchanged(),
            retryable: true,
            llmErrorMessage: 'compaction reservation ownership lost; retry this request',
          };
      }
      if (compactionBoundary(freshJson) !== compactionBoundary(input.metadataJson)) {
        return { ...unchanged(), llmErrorMessage: 'compaction boundary changed during request' };
      }
      if (tripsAutomaticCircuitBreaker) return { ...unchanged(), llmErrorMessage };
      // full_replace 下**禁止**回退到零 LLM 的结构化摘要。
      //
      // `buildStructuredCompactionSummary` 只有 5 段且硬截断（userGoals 3 条 /
      // assistantProgress 4 条），而 full_replace 会把**全部中间历史**整体换掉 ——
      // 用一份流水账替换 20 轮工具调试等于信息毁灭，且没有指针可回溯。
      // 宁可这次不压（上下文照涨，交给 overflow 的 reactive 投影兜底），也不静默降级。
      //
      // 只拦非 automatic 路径：automatic 的失败已由下面那段熔断 + 退避处理，
      // 让它继续走，避免「每轮重试同一次失败」。
      if (input.strategy === 'full_replace' && llmErrorMessage && input.trigger !== 'automatic') {
        return { ...unchanged(), llmErrorMessage };
      }
      if (llmErrorMessage && input.trigger === 'automatic') {
        const previousFailures = readConsecutiveCompactionFailures(freshJson);
        const nextFailures = Math.min(Math.max(0, previousFailures) + 1, 100);
        const now = Date.now();
        // 退避按**失败原因**分两档（见 `compaction-retry-policy.ts`）：上游不可用是外部
        // 瞬时状态，15s 起、封顶 60s；PTL / 空摘要是配置或输入问题，快速重试只会重复
        // 失败，保持 30s 起、封顶 300s。分类结果一并落库，供通知与排障直接读取。
        const failureReason = classifyCompactionFailureMessage(llmErrorMessage);
        const metadata = {
          ...parseCompactionRequestMetadata(freshJson),
          consecutiveCompactionFailures: nextFailures,
          lastCompactionFailureAt: now,
          lastCompactionFailureReason: failureReason,
          nextAutoCompactionAt:
            now +
            resolveAutoCompactionBackoffMs({
              consecutiveFailures: nextFailures,
              reason: failureReason,
            }),
          lastCompactionLlmError: llmErrorMessage,
        };
        const metadataJson = JSON.stringify(metadata);
        sqliteRun('UPDATE sessions SET metadata_json = ? WHERE id = ? AND user_id = ?', [
          metadataJson,
          input.sessionId,
          input.userId,
        ]);
        return { committed: false, durableSummary: null, llmErrorMessage, metadata, metadataJson };
      }
      const metadata: Record<string, unknown> = {
        ...mergeCompactionMetadata(freshJson, {
          persistedMemory: durableSummary?.persistedMemory,
          summary,
          trigger: input.trigger,
          omittedMessages: durableSummary?.totalRepresentedMessages ?? messagesToSummarize.length,
          recentMessagesKept,
          signature: durableSummary?.signature,
        }),
        lastCompactionLlmSummary: summary,
        consecutiveCompactionFailures: 0,
      };
      delete metadata['nextAutoCompactionAt'];
      delete metadata['lastCompactionFailureAt'];
      delete metadata['lastCompactionFailureReason'];
      delete metadata['lastCompactionLlmError'];
      const metadataJson = JSON.stringify(metadata);
      sqliteRun(
        "UPDATE sessions SET metadata_json = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?",
        [metadataJson, input.sessionId, input.userId],
      );

      const historyTokensBefore = estimateCompactionHistoryTokens(input);
      appendCompactionMarkerMessage({
        sessionId: input.sessionId,
        userId: input.userId,
        persistedMemory: durableSummary?.persistedMemory,
        signature,
        summary,
        trigger: input.trigger,
        omittedMessages: durableSummary?.totalRepresentedMessages ?? messagesToSummarize.length,
        ...(tailStartMessageId ? { tailStartMessageId } : {}),
        ...(input.clientRequestId && typeof input.round === 'number' && signature
          ? {
              clientRequestId: `compaction-marker:${input.clientRequestId}:${input.round}:${signature}`,
            }
          : {}),
      });

      const historyTokenEstimate = buildCompactionTokenEstimate(historyTokensBefore, () =>
        estimateCompactionHistoryTokens(input),
      );
      heldSessionCompactionCache.invalidate(input.sessionId);
      // 压缩已提交：同步清掉预生成配额。否则「刚压完、窗口回到低水位」之后的第一轮
      // 会被上一轮的配额挡在节流窗口之外，重新爬升到 lead 区间时反而拿不到预生成。
      heldPrepareThrottle.reset(input.sessionId);
      if (compactionRequest) {
        sqliteRun(
          `UPDATE compaction_requests
           SET status = 'completed', metadata_json = ?, summary = ?, llm_summary = ?,
               llm_error_message = ?, completed_at = datetime('now')
           WHERE session_id = ? AND user_id = ? AND client_request_id = ? AND round = ?
             AND signature = ? AND status = 'reserved' AND llm_error_message = ?`,
          [
            metadataJson,
            summary,
            llmSummary,
            llmErrorMessage,
            compactionRequest.sessionId,
            compactionRequest.userId,
            compactionRequest.clientRequestId,
            compactionRequest.round,
            compactionRequest.signature,
            reservation?.kind === 'acquired' ? reservation.ownerToken : undefined,
          ],
        );
      }
      return {
        committed: true,
        durableSummary,
        ...(llmErrorMessage ? { llmErrorMessage } : {}),
        ...(llmSummary ? { llmSummary } : {}),
        ...(historyTokenEstimate ? { historyTokenEstimate } : {}),
        ...(messagesToKeep.length > 0 ? { messagesToKeep } : {}),
        metadata,
        metadataJson,
        summary,
      };
    });
  } finally {
    reservationHeartbeat?.stop();
    if (compactionRequest && reservation?.kind === 'acquired') {
      sqliteRun(
        `DELETE FROM compaction_requests WHERE session_id = ? AND user_id = ?
         AND client_request_id = ? AND round = ? AND signature = ?
         AND status = 'reserved' AND llm_error_message = ?`,
        [
          compactionRequest.sessionId,
          compactionRequest.userId,
          compactionRequest.clientRequestId,
          compactionRequest.round,
          compactionRequest.signature,
          reservation.ownerToken,
        ],
      );
    }
  }
}
