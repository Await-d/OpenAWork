import type { CompactionSettings } from './compaction-policy.js';
import type { ModelRouteConfig } from '../provider/model-router.js';
import type { StreamCompactionChunk, Message } from '@openAwork/shared';
import {
  executeSessionCompaction,
  isAutoCompactCircuitBreakerTripped,
} from '../session/session-compaction.js';
import {
  AGGRESSIVE_TRUNCATION_CONFIG,
  aggressiveTruncateToolOutputs,
  parseContextLimitError,
  recordDiscoveredContextWindow,
  resolveEffectiveContextWindow,
} from './context-window-resolver.js';
import { resolveCompactionRoute } from '../provider/model-router.js';
import { getCompactionProviderConfig, getFastProviderConfig } from '../provider/provider-config.js';
import { sqliteGet } from '../infra/db.js';
import { listSessionMessagesV2 } from '../message/message-v2-adapter.js';
import { publishSessionRunEvent } from '../session/session-run-events.js';
import { reactiveCompactByTokenGap } from './reactive-compact.js';
import { trySessionMemoryCompaction } from './session-memory-compact.js';
import {
  isCompactionThresholdReached,
  parsePercentageOverride,
  type CompactionTokenUsage,
} from './compaction-parity-contract.js';
import {
  DEFAULT_AUTOMATIC_PRESERVE_RECENT_TOKENS,
  DEFAULT_AUTOMATIC_TAIL_TURNS,
  boundPreserveTokens,
  estimateMessageTokens,
} from './compaction-tail-budget.js';
import { persistCompactionProjection } from './compaction-projection.js';
import { logGatewayWarn } from '../infra/gateway-logger.js';

const RUNTIME_REPLACE_STRATEGY = 'runtime_replace' as const;
const SUMMARY_ONLY_STRATEGY = 'summary_only' as const;

/**
 * 上下文恢复后的强制续跑指令。
 *
 * 三条恢复路径（reactive 投影 / session memory / LLM 摘要）压缩完都必须带上它，
 * 否则模型看到的最后一段是「一份已完成的进展摘要」，没有任何「继续执行」的要求，
 * 最自然的续写就是再总结一遍然后 end_turn —— 现场表现就是「压缩完不干活，只总结」。
 *
 * 措辞上刻意**不提供**「或者向用户请求澄清」这类软出口：那等于给模型一个体面收尾的
 * 许可，而这恰恰是本缺陷的成因。只在真的缺信息时才允许提问。
 */
const CONTEXT_RECOVERY_CONTINUATION_PROMPT = [
  '[SYSTEM DIRECTIVE: OPENAWORK - CONTEXT RECOVERY]',
  '',
  'The conversation was compacted because it exceeded the model context window.',
  'Resume the task that was in progress. Do not restate, recap, or summarise what has already been done.',
  'If the next concrete step is clear, take it now with tools instead of describing it.',
  'Only ask the user when a decision or missing information genuinely blocks progress — then ask exactly one focused question.',
].join('\n');
type CompactionCause = NonNullable<StreamCompactionChunk['cause']>;
type CompactionStrategy = NonNullable<StreamCompactionChunk['strategy']>;

export type AutomaticRequestKind = 'conversation' | 'compaction' | 'session_memory';

export interface AutoCompactionContext {
  readonly userId: string;
  readonly sessionId: string;
  readonly metadataJson: string;
  readonly clientRequestId: string;
  readonly runId: string;
  readonly route: ModelRouteConfig;
  readonly compactionSettings: CompactionSettings;
  readonly signal: AbortSignal;
  readonly requestKind?: AutomaticRequestKind;
}

export interface ProactiveCompactionInput extends AutoCompactionContext {
  readonly round: number;
  readonly lastRoundUsage: {
    readonly inputTokens: number;
    readonly outputTokens?: number;
    readonly cacheReadTokens?: number;
    readonly cacheWriteTokens?: number;
  };
}

export interface ProactiveCompactionResult {
  readonly triggered: boolean;
  readonly metadataJson: string;
}

export interface OverflowCompactionInput extends AutoCompactionContext {
  readonly round: number;
  readonly roundResult: {
    readonly overflow: boolean;
    readonly stopReason: string;
    readonly usage?: {
      readonly inputTokens: number;
      readonly outputTokens: number;
      readonly totalTokens: number;
      readonly cacheReadTokens?: number;
      readonly cacheWriteTokens?: number;
    };
    readonly upstreamError?: unknown;
  };
}

export interface OverflowCompactionResult {
  readonly triggered: boolean;
  readonly recovered: boolean;
  readonly metadataJson: string;
  readonly syntheticContinuationPrompt?: string;
}

export type AutomaticCompactionRequest =
  | { readonly kind: 'proactive'; readonly input: ProactiveCompactionInput }
  | { readonly kind: 'overflow'; readonly input: OverflowCompactionInput };

function isCompactionSubrequest(input: AutoCompactionContext): boolean {
  return input.requestKind === 'compaction' || input.requestKind === 'session_memory';
}

function parseStoredJson<T>(value: string | undefined): T | undefined {
  if (!value) return undefined;
  try {
    return JSON.parse(value) as T;
  } catch {
    return undefined;
  }
}

function shouldAutomaticallyCompact(input: {
  readonly usage: CompactionTokenUsage;
  readonly contextWindow: number;
  readonly modelMaxOutputTokens: number | undefined;
  readonly autoCompactThresholdRatio?: number;
}): boolean {
  return isCompactionThresholdReached(input.usage, {
    modelContextWindow: input.contextWindow,
    modelMaxOutputTokens: input.modelMaxOutputTokens,
    autoCompactPercentOverride: parsePercentageOverride(
      process.env['CLAUDE_AUTOCOMPACT_PCT_OVERRIDE'],
    ),
    autoCompactThresholdRatio: input.autoCompactThresholdRatio,
  });
}

function resolveAutomaticPreserveRecentTokens(
  route: ModelRouteConfig,
  contextWindow: number,
): number {
  const targetRatio = route.autoCompactTargetRatio;
  if (
    targetRatio === undefined ||
    !Number.isFinite(targetRatio) ||
    targetRatio <= 0 ||
    targetRatio >= 1
  ) {
    return DEFAULT_AUTOMATIC_PRESERVE_RECENT_TOKENS;
  }
  return boundPreserveTokens(Math.floor(contextWindow * targetRatio));
}

async function resolveCompactionRouteForUser(
  userId: string,
  fallbackRoute: ModelRouteConfig,
): Promise<ModelRouteConfig> {
  const providerRow = sqliteGet<{ value: string }>(
    `SELECT value FROM user_settings WHERE user_id = ? AND key = 'providers'`,
    [userId],
  );
  const selectionRow = sqliteGet<{ value: string }>(
    `SELECT value FROM user_settings WHERE user_id = ? AND key = 'active_selection'`,
    [userId],
  );
  const compactionProviderConfig = await getCompactionProviderConfig(
    parseStoredJson(providerRow?.value),
    parseStoredJson(selectionRow?.value),
  );
  if (compactionProviderConfig) {
    return resolveCompactionRoute(
      compactionProviderConfig.provider,
      compactionProviderConfig.modelId,
    );
  }
  // 未配置专职压缩模型时优先用 fast 通道：压缩读的正是接近窗口上限的历史，
  // 而 120s 总时限 + 大 prompt 恰恰最容易被主模型/主渠道撞穿。`fast` 本就是
  // 为辅助调用准备的通道，压缩属于同一类负载。
  const fastProviderConfig = await getFastProviderConfig(
    parseStoredJson(providerRow?.value),
    parseStoredJson(selectionRow?.value),
  );
  if (fastProviderConfig) {
    return resolveCompactionRoute(fastProviderConfig.provider, fastProviderConfig.modelId);
  }
  return fallbackRoute;
}

function publishStarted(
  input: AutoCompactionContext,
  round: number,
  cause: CompactionCause,
  strategy: CompactionStrategy,
) {
  publishSessionRunEvent(
    input.sessionId,
    {
      type: 'compaction',
      summary: '正在压缩会话上下文。',
      trigger: 'automatic',
      phase: 'started',
      cause,
      strategy,
      eventId: `${input.clientRequestId}:auto-compact:${round}:started`,
      runId: input.runId,
      occurredAt: Date.now(),
    },
    { clientRequestId: input.clientRequestId },
  );
}

function publishFailed(
  input: AutoCompactionContext,
  round: number,
  cause: CompactionCause,
  error: unknown,
) {
  const summary =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : '自动压缩失败，保留当前上下文状态。';
  publishSessionRunEvent(
    input.sessionId,
    {
      type: 'compaction',
      summary,
      trigger: 'automatic',
      phase: 'failed',
      cause,
      strategy: SUMMARY_ONLY_STRATEGY,
      eventId: `${input.clientRequestId}:auto-compact:${round}:failed`,
      runId: input.runId,
      occurredAt: Date.now(),
    },
    { clientRequestId: input.clientRequestId },
  );
}

function publishCompleted(
  input: AutoCompactionContext,
  round: number,
  cause: CompactionCause,
  summary: string,
  details: Pick<
    StreamCompactionChunk,
    'compactedMessages' | 'representedMessages' | 'historyTokenEstimate'
  >,
  suffix: string,
): void {
  publishSessionRunEvent(
    input.sessionId,
    {
      type: 'compaction',
      summary,
      trigger: 'automatic',
      phase: 'completed',
      cause,
      strategy: RUNTIME_REPLACE_STRATEGY,
      ...(details.compactedMessages !== undefined
        ? { compactedMessages: details.compactedMessages }
        : {}),
      ...(details.representedMessages !== undefined
        ? { representedMessages: details.representedMessages }
        : {}),
      ...(details.historyTokenEstimate
        ? { historyTokenEstimate: details.historyTokenEstimate }
        : {}),
      eventId: `${input.clientRequestId}:auto-compact:${round}:${suffix}:completed`,
      runId: input.runId,
      occurredAt: Date.now(),
    },
    { clientRequestId: input.clientRequestId },
  );
}

interface ToolOutputRecoveryInput {
  readonly context: AutoCompactionContext;
  readonly round: number;
  readonly cause: CompactionCause;
  readonly messages: Message[];
  readonly currentTokens: number;
  readonly maxTokens: number;
  readonly targetRatio?: number;
}

/**
 * 工具输出激进截断的共用实现（零 LLM 恢复）。
 *
 * 溢出恢复与「预防性压缩失败后的降级」走的都是同一条路：把最大的工具输出换成
 * 占位符，把上下文拉回可用区间。返回新的 metadataJson；没截到东西则返回 null，
 * 让调用方继续往下走。
 */
async function persistToolOutputRecovery(input: ToolOutputRecoveryInput): Promise<string | null> {
  input.context.signal.throwIfAborted();
  const targetRatio = input.targetRatio;
  const truncationConfig =
    targetRatio !== undefined && Number.isFinite(targetRatio) && targetRatio > 0 && targetRatio < 1
      ? { ...AGGRESSIVE_TRUNCATION_CONFIG, targetTokenRatio: targetRatio }
      : AGGRESSIVE_TRUNCATION_CONFIG;
  const truncationResult = aggressiveTruncateToolOutputs(
    input.messages,
    input.currentTokens,
    input.maxTokens,
    truncationConfig,
  );
  if (
    !truncationResult.success ||
    !truncationResult.sufficient ||
    truncationResult.truncatedCount <= 0
  ) {
    return null;
  }
  try {
    publishStarted(input.context, input.round, input.cause, RUNTIME_REPLACE_STRATEGY);
    input.context.signal.throwIfAborted();
    const persisted = persistCompactionProjection({
      clientRequestId: input.context.clientRequestId,
      kind: 'tool_output',
      metadataJson: input.context.metadataJson,
      originalMessages: input.messages,
      projectedMessages: truncationResult.messages,
      round: input.round,
      sessionId: input.context.sessionId,
      truncatedCount: truncationResult.truncatedCount,
      userId: input.context.userId,
    });
    publishCompleted(
      input.context,
      input.round,
      input.cause,
      `上下文超限，已持久化 ${truncationResult.truncatedCount} 个大型工具输出的快速投影。`,
      {
        compactedMessages: truncationResult.truncatedCount,
        representedMessages: input.messages.length,
        historyTokenEstimate: persisted.historyTokenEstimate,
      },
      `tool-output-${persisted.signature ?? Date.now()}`,
    );
    return persisted.metadataJson;
  } catch (error: unknown) {
    if (error instanceof Error && error.name === 'AbortError') throw error;
    input.context.signal.throwIfAborted();
    logGatewayWarn('tool output projection failed, falling through', error);
    return null;
  }
}

async function runProactive(input: ProactiveCompactionInput): Promise<ProactiveCompactionResult> {
  input.signal.throwIfAborted();
  const effectiveContextWindow = resolveEffectiveContextWindow(
    input.userId,
    input.route.model,
    input.route.contextWindow,
    input.route.contextWindowOverride,
  );
  if (
    isCompactionSubrequest(input) ||
    !input.compactionSettings.auto ||
    typeof effectiveContextWindow !== 'number' ||
    isAutoCompactCircuitBreakerTripped(input.metadataJson) ||
    !shouldAutomaticallyCompact({
      usage: input.lastRoundUsage,
      contextWindow: effectiveContextWindow,
      modelMaxOutputTokens: input.route.maxOutputTokens,
      autoCompactThresholdRatio: input.route.autoCompactThresholdRatio,
    })
  ) {
    return { triggered: false, metadataJson: input.metadataJson };
  }

  const tryLocalDowngrade = async (): Promise<ProactiveCompactionResult | null> => {
    const messages = listSessionMessagesV2({
      sessionId: input.sessionId,
      userId: input.userId,
      statuses: ['final'],
    });
    const estimatedTokens = messages.reduce(
      (total, message) => total + estimateMessageTokens(message),
      0,
    );
    // 只有真顶到窗口才动手：还有余量时截断工具输出是白白丢信息。
    if (estimatedTokens < effectiveContextWindow) return null;
    const metadataJson = await persistToolOutputRecovery({
      context: input,
      round: input.round,
      cause: 'proactive_near_overflow',
      messages,
      currentTokens: Math.max(estimatedTokens, input.lastRoundUsage.inputTokens),
      maxTokens: effectiveContextWindow,
      ...(input.route.autoCompactTargetRatio !== undefined
        ? { targetRatio: input.route.autoCompactTargetRatio }
        : {}),
    });
    return metadataJson ? { triggered: true, metadataJson } : null;
  };

  try {
    const compactionRoute = await resolveCompactionRouteForUser(input.userId, input.route);
    input.signal.throwIfAborted();
    const allMessages = listSessionMessagesV2({
      sessionId: input.sessionId,
      userId: input.userId,
      statuses: ['final'],
    });
    publishStarted(input, input.round, 'proactive_near_overflow', RUNTIME_REPLACE_STRATEGY);
    const compactionResult = await executeSessionCompaction({
      clientRequestId: input.clientRequestId,
      metadataJson: input.metadataJson,
      messages: allMessages,
      prune: input.compactionSettings.prune,
      recentMessagesKept: input.compactionSettings.recentMessagesKept,
      preserveRecentTokens: resolveAutomaticPreserveRecentTokens(
        input.route,
        effectiveContextWindow,
      ),
      round: input.round,
      route: compactionRoute,
      sessionId: input.sessionId,
      signal: input.signal,
      trigger: 'automatic',
      tailTurns: DEFAULT_AUTOMATIC_TAIL_TURNS,
      userId: input.userId,
    });
    input.signal.throwIfAborted();
    const compactedCount =
      compactionResult.durableSummary?.newlySummarizedMessages ?? allMessages.length;
    const representedCount =
      compactionResult.durableSummary?.totalRepresentedMessages ?? allMessages.length;
    if (compactionResult.retryable) {
      return { triggered: false, metadataJson: compactionResult.metadataJson };
    }
    if (compactionResult.llmErrorMessage) {
      publishFailed(
        input,
        input.round,
        'proactive_near_overflow',
        compactionResult.llmErrorMessage,
      );
      // 失败后立即降到零 LLM 降级，不再空等 30~300s 冷却。
      const downgraded = await tryLocalDowngrade();
      if (downgraded) return downgraded;
      return { triggered: false, metadataJson: compactionResult.metadataJson };
    }
    if (
      compactionResult.committed === false ||
      (compactionResult.committed === undefined && !compactionResult.summary)
    ) {
      return { triggered: false, metadataJson: compactionResult.metadataJson };
    }
    publishCompleted(
      input,
      input.round,
      'proactive_near_overflow',
      `已预防性压缩 ${compactedCount} 条较早消息，保留 ${input.compactionSettings.recentMessagesKept} 条近期消息。`,
      {
        compactedMessages: compactedCount,
        representedMessages: representedCount,
        historyTokenEstimate: compactionResult.historyTokenEstimate,
      },
      compactionResult.durableSummary?.signature ?? String(Date.now()),
    );
    return { triggered: true, metadataJson: compactionResult.metadataJson };
  } catch (error: unknown) {
    if (error instanceof Error && error.name === 'AbortError') throw error;
    input.signal.throwIfAborted();
    publishFailed(input, input.round, 'proactive_near_overflow', error);
    logGatewayWarn('proactive compaction failed', error);
    const downgraded = await tryLocalDowngrade();
    if (downgraded) return downgraded;
    return { triggered: false, metadataJson: input.metadataJson };
  }
}

async function runOverflow(input: OverflowCompactionInput): Promise<OverflowCompactionResult> {
  input.signal.throwIfAborted();
  const { roundResult } = input;
  const effectiveContextWindow = resolveEffectiveContextWindow(
    input.userId,
    input.route.model,
    input.route.contextWindow,
    input.route.contextWindowOverride,
  );
  let discoveredLimit: { currentTokens: number; maxTokens: number } | undefined;
  // 「上游报了类型不明的溢出错」也算信号：文案可能抽不出 token 数，但仍然是溢出。
  let contextLimitRecognized = false;
  if (roundResult.stopReason === 'error' && roundResult.upstreamError) {
    const parsed = parseContextLimitError(roundResult.upstreamError);
    if (parsed) {
      contextLimitRecognized = true;
    }
    if (parsed && parsed.maxTokens > 0) {
      discoveredLimit = { currentTokens: parsed.currentTokens, maxTokens: parsed.maxTokens };
      recordDiscoveredContextWindow(
        input.userId,
        input.route.model,
        parsed.maxTokens,
        // 以有效窗口（含挡位）为参照：挡位抬高后，高于模型预设但低于挡位的
        // 真实上游限制同样需要缓存，否则每轮都会重复撞同一个错误。
        effectiveContextWindow,
      );
    }
  }
  const shouldAutoCompact =
    !isCompactionSubrequest(input) &&
    input.compactionSettings.auto &&
    roundResult.overflow === true &&
    ((roundResult.usage &&
      typeof effectiveContextWindow === 'number' &&
      shouldAutomaticallyCompact({
        usage: roundResult.usage,
        contextWindow: effectiveContextWindow,
        modelMaxOutputTokens: input.route.maxOutputTokens,
        autoCompactThresholdRatio: input.route.autoCompactThresholdRatio,
      })) ||
      (!roundResult.usage && roundResult.stopReason === 'error'));
  if (!shouldAutoCompact) {
    return { triggered: false, recovered: false, metadataJson: input.metadataJson };
  }

  const allMessages = listSessionMessagesV2({
    sessionId: input.sessionId,
    userId: input.userId,
    statuses: ['final'],
  });
  const cause = roundResult.usage ? 'usage_overflow' : 'provider_overflow';

  // 本地兜底不得依赖「上游报错能被解析出数字」：中转/非 OpenAI 系渠道经常抽不出
  // token 数，此前会让第①②级（快速投影 / 工具输出截断）整体跳过，直接落到最重的
  // LLM 摘要（它读的正是刚溢出过的全量历史，最不可能成功）—— 这就是「压缩很容易
  // 失败」的主路径。这里改成「解析值 → 本轮 usage → 本地估算」三级兜底。
  const estimatedHistoryTokens = allMessages.reduce(
    (total, message) => total + estimateMessageTokens(message),
    0,
  );
  const overflowTokenGap = (() => {
    if (discoveredLimit && discoveredLimit.currentTokens > discoveredLimit.maxTokens) {
      return discoveredLimit.currentTokens - discoveredLimit.maxTokens;
    }
    if (typeof effectiveContextWindow !== 'number') return undefined;
    const currentTokens =
      roundResult.usage && roundResult.usage.totalTokens > 0
        ? roundResult.usage.totalTokens
        : estimatedHistoryTokens;
    return currentTokens > effectiveContextWindow ? currentTokens - effectiveContextWindow : 0;
  })();

  const persistReactiveProjection = async (
    allowEstimatedGap: boolean,
  ): Promise<OverflowCompactionResult | null> => {
    if (!discoveredLimit && !allowEstimatedGap) return null;
    if (!discoveredLimit && overflowTokenGap === undefined && !contextLimitRecognized) {
      return null;
    }
    // gap 未知时交给 `reactiveCompactByTokenGap` 自己的「丢 20% 组」兜底分支。
    const reactiveGap =
      overflowTokenGap !== undefined && overflowTokenGap > 0 ? overflowTokenGap : undefined;
    const reactiveResult = reactiveCompactByTokenGap(allMessages, reactiveGap);
    if (
      reactiveResult?.recovered &&
      (overflowTokenGap === undefined || reactiveResult.tokensFreed >= overflowTokenGap)
    ) {
      try {
        const remainingIds = new Set(reactiveResult.remainingMessages.map((message) => message.id));
        const droppedMessages = allMessages.filter((message) => !remainingIds.has(message.id));
        publishStarted(input, input.round, cause, RUNTIME_REPLACE_STRATEGY);
        input.signal.throwIfAborted();
        const persisted = persistCompactionProjection({
          clientRequestId: input.clientRequestId,
          droppedMessages,
          kind: 'reactive',
          metadataJson: input.metadataJson,
          originalMessages: allMessages,
          projectedMessages: reactiveResult.remainingMessages,
          round: input.round,
          sessionId: input.sessionId,
          userId: input.userId,
        });
        publishCompleted(
          input,
          input.round,
          cause,
          `上下文超限，已持久化丢弃 ${reactiveResult.droppedGroups} 个较早对话轮次的快速投影。`,
          {
            compactedMessages: reactiveResult.droppedMessages,
            representedMessages: allMessages.length,
            historyTokenEstimate: persisted.historyTokenEstimate,
          },
          `reactive-${persisted.signature ?? Date.now()}`,
        );
        return {
          triggered: true,
          recovered: true,
          metadataJson: persisted.metadataJson,
          syntheticContinuationPrompt: CONTEXT_RECOVERY_CONTINUATION_PROMPT,
        };
      } catch (error: unknown) {
        if (error instanceof Error && error.name === 'AbortError') throw error;
        input.signal.throwIfAborted();
        logGatewayWarn('reactive compaction projection failed, falling through', error);
      }
    }
    return null;
  };

  const persistToolOutputProjection = async (
    allowEstimatedGap: boolean,
  ): Promise<OverflowCompactionResult | null> => {
    if (!discoveredLimit && !allowEstimatedGap) return null;
    const currentTokens = discoveredLimit
      ? discoveredLimit.currentTokens
      : typeof effectiveContextWindow === 'number'
        ? Math.max(estimatedHistoryTokens, roundResult.usage?.totalTokens ?? 0)
        : undefined;
    const maxTokens = discoveredLimit?.maxTokens ?? effectiveContextWindow;
    if (currentTokens === undefined || typeof maxTokens !== 'number' || currentTokens <= 0) {
      return null;
    }
    const metadataJson = await persistToolOutputRecovery({
      context: input,
      round: input.round,
      cause,
      messages: allMessages,
      currentTokens,
      maxTokens,
      ...(input.route.autoCompactTargetRatio !== undefined
        ? { targetRatio: input.route.autoCompactTargetRatio }
        : {}),
    });
    return metadataJson
      ? {
          triggered: true,
          recovered: true,
          metadataJson,
          syntheticContinuationPrompt: CONTEXT_RECOVERY_CONTINUATION_PROMPT,
        }
      : null;
  };

  if (discoveredLimit && discoveredLimit.currentTokens > discoveredLimit.maxTokens) {
    const confirmedReactive = await persistReactiveProjection(false);
    if (confirmedReactive) return confirmedReactive;
  }
  if (discoveredLimit && discoveredLimit.currentTokens > 0) {
    const confirmedToolOutput = await persistToolOutputProjection(false);
    if (confirmedToolOutput) return confirmedToolOutput;
  }

  try {
    input.signal.throwIfAborted();
    const smResult = await trySessionMemoryCompaction({
      clientRequestId: input.clientRequestId,
      sessionId: input.sessionId,
      userId: input.userId,
      messages: allMessages,
      metadataJson: input.metadataJson,
      requestKind: 'session_memory',
      round: input.round,
      // 压完仍超限就必须让位给下一级：否则下一轮又溢出、又“成功”，空转到轮次上限。
      ...(typeof effectiveContextWindow === 'number'
        ? { autoCompactThreshold: effectiveContextWindow }
        : {}),
    });
    input.signal.throwIfAborted();
    if (smResult?.success) {
      if (smResult.committed) {
        publishStarted(input, input.round, cause, RUNTIME_REPLACE_STRATEGY);
        publishCompleted(
          input,
          input.round,
          cause,
          `已使用会话记忆进行压缩（保留 ${smResult.messagesToKeep.length} 条近期消息）。`,
          {
            compactedMessages: allMessages.length - smResult.messagesToKeep.length,
            historyTokenEstimate: smResult.historyTokenEstimate,
          },
          `session-memory-${smResult.signature}`,
        );
      }
      return {
        triggered: true,
        recovered: true,
        metadataJson: smResult.metadataJson,
        syntheticContinuationPrompt: CONTEXT_RECOVERY_CONTINUATION_PROMPT,
      };
    }
  } catch (error: unknown) {
    if (error instanceof Error && error.name === 'AbortError') throw error;
    input.signal.throwIfAborted();
    logGatewayWarn('session memory compaction failed, falling through', error);
  }

  // 没有可解析的数字证据时，才在这一层用估算 gap 兜底：确认溢出的路径仍保持
  // reactive → aggressive → session-memory → full 的既定顺序。
  if (!discoveredLimit) {
    const estimatedReactive = await persistReactiveProjection(true);
    if (estimatedReactive) return estimatedReactive;
    const estimatedToolOutput = await persistToolOutputProjection(true);
    if (estimatedToolOutput) return estimatedToolOutput;
  }

  if (isAutoCompactCircuitBreakerTripped(input.metadataJson)) {
    return { triggered: false, recovered: false, metadataJson: input.metadataJson };
  }
  try {
    const compactionRoute = await resolveCompactionRouteForUser(input.userId, input.route);
    input.signal.throwIfAborted();
    const latestFinalMessage = allMessages.at(-1);
    const replayMessage =
      !roundResult.usage &&
      roundResult.stopReason === 'error' &&
      latestFinalMessage?.role === 'user'
        ? latestFinalMessage
        : null;
    const strategy = replayMessage
      ? ('replay' as const)
      : !roundResult.usage && roundResult.stopReason === 'error'
        ? ('synthetic_continue' as const)
        : RUNTIME_REPLACE_STRATEGY;
    const messagesForCompaction = replayMessage ? allMessages.slice(0, -1) : allMessages;
    if (messagesForCompaction.length === 0) {
      throw new Error('no earlier history available for overflow compaction recovery');
    }
    publishStarted(input, input.round, cause, strategy);
    const compactionResult = await executeSessionCompaction({
      clientRequestId: input.clientRequestId,
      metadataJson: input.metadataJson,
      messages: messagesForCompaction,
      prune: input.compactionSettings.prune,
      recentMessagesKept: input.compactionSettings.recentMessagesKept,
      preserveRecentTokens: resolveAutomaticPreserveRecentTokens(
        input.route,
        effectiveContextWindow,
      ),
      round: input.round,
      route: compactionRoute,
      sessionId: input.sessionId,
      signal: input.signal,
      trigger: 'automatic',
      tailTurns: DEFAULT_AUTOMATIC_TAIL_TURNS,
      userId: input.userId,
    });
    input.signal.throwIfAborted();
    const compactedCount =
      compactionResult.durableSummary?.newlySummarizedMessages ?? messagesForCompaction.length;
    const representedCount =
      compactionResult.durableSummary?.totalRepresentedMessages ?? messagesForCompaction.length;
    if (compactionResult.retryable) {
      return { triggered: false, recovered: false, metadataJson: compactionResult.metadataJson };
    }
    if (compactionResult.llmErrorMessage) {
      publishFailed(input, input.round, cause, compactionResult.llmErrorMessage);
      return { triggered: false, recovered: false, metadataJson: compactionResult.metadataJson };
    }
    if (
      compactionResult.committed === false ||
      (compactionResult.committed === undefined && !compactionResult.summary)
    ) {
      return { triggered: false, recovered: false, metadataJson: compactionResult.metadataJson };
    }
    publishCompleted(
      input,
      input.round,
      cause,
      replayMessage
        ? `已压缩 ${compactedCount} 条较早消息，并保留当前用户请求继续执行。`
        : `已压缩 ${compactedCount} 条较早消息，并注入继续执行提示。`,
      {
        compactedMessages: compactedCount,
        representedMessages: representedCount,
        historyTokenEstimate: compactionResult.historyTokenEstimate,
      },
      compactionResult.durableSummary?.signature ?? String(Date.now()),
    );
    return {
      triggered: true,
      recovered: true,
      metadataJson: compactionResult.metadataJson,
      ...(replayMessage
        ? {}
        : { syntheticContinuationPrompt: CONTEXT_RECOVERY_CONTINUATION_PROMPT }),
    };
  } catch (error: unknown) {
    if (error instanceof Error && error.name === 'AbortError') throw error;
    input.signal.throwIfAborted();
    publishFailed(input, input.round, cause, error);
    logGatewayWarn('automatic compaction failed', error);
    return { triggered: false, recovered: false, metadataJson: input.metadataJson };
  }
}

export function orchestrateAutomaticCompaction(
  input: ProactiveCompactionInput,
): Promise<ProactiveCompactionResult>;
export function orchestrateAutomaticCompaction(
  input: OverflowCompactionInput,
): Promise<OverflowCompactionResult>;
export function orchestrateAutomaticCompaction(
  input: AutomaticCompactionRequest,
): Promise<ProactiveCompactionResult | OverflowCompactionResult>;
export async function orchestrateAutomaticCompaction(
  input: ProactiveCompactionInput | OverflowCompactionInput | AutomaticCompactionRequest,
): Promise<ProactiveCompactionResult | OverflowCompactionResult> {
  const request: AutomaticCompactionRequest =
    'kind' in input
      ? input
      : 'roundResult' in input
        ? { kind: 'overflow', input }
        : { kind: 'proactive', input };
  if (isCompactionSubrequest(request.input)) {
    return request.kind === 'proactive'
      ? { triggered: false, metadataJson: request.input.metadataJson }
      : { triggered: false, recovered: false, metadataJson: request.input.metadataJson };
  }
  return request.kind === 'proactive' ? runProactive(request.input) : runOverflow(request.input);
}

export const runAutomaticCompaction = orchestrateAutomaticCompaction;
