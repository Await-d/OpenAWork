import type { CompactionSettings } from './compaction-policy.js';
import { beginCompactionSnapshot } from './compaction-write-barrier.js';
import type { CompactionRequestPrefix } from './compaction-request-prefix.js';
import type { ModelRouteConfig } from '../provider/model-router.js';
import type { StreamCompactionChunk, Message } from '@openAwork/shared';
import {
  executeSessionCompaction,
  isAutoCompactCircuitBreakerTripped,
  prepareSessionCompaction,
  buildPreparedSessionCompactionSignature,
  readNextAutoCompactionAt,
} from '../session/session-compaction.js';
import { isWithinCompactionLeadWindow } from './held-summary-cache.js';
import { heldSessionCompactionCache } from './held-session-compaction-cache.js';
import { heldPrepareThrottle } from './held-prepare-throttle.js';
import { hasPendingSessionInteraction } from '../session/session-runtime-state.js';
import {
  clearCompactionFailureNotification,
  syncCompactionFailureNotification,
} from '../session/compaction-failure-notification.js';
import {
  AGGRESSIVE_TRUNCATION_CONFIG,
  aggressiveTruncateToolOutputs,
  parseContextLimitError,
  recordDiscoveredContextWindow,
  resolveEffectiveContextWindow,
} from './context-window-resolver.js';
import { listActiveSessionMessagesV2 } from '../message/message-v2-adapter.js';
import { publishSessionRunEvent } from '../session/session-run-events.js';
import { reactiveCompactByTokenGap } from './reactive-compact.js';
import { trySessionMemoryCompaction } from './session-memory-compact.js';
import {
  hasReachedAutoCompactionThreshold,
  normalizeCompactionUsage,
  parsePercentageOverride,
  resolveCompactionThreshold,
  type CompactionBufferSetting,
  type CompactionThresholdContract,
  type CompactionTokenUsage,
} from './compaction-parity-contract.js';
import {
  TOOL_DENSE_PRESSURE,
  readRoundGrowth,
  resolveAdaptiveCompactionDecision,
  resolveAdaptivePreserveTokens,
} from './adaptive-compaction-signal.js';
import {
  DEFAULT_AUTOMATIC_TAIL_TURNS,
  boundPreserveTokens,
  estimateMessageTokens,
  estimateToolRatio,
} from './compaction-tail-budget.js';
import { persistCompactionProjection } from './compaction-projection.js';
import { buildLastResortProjection } from './last-resort-compaction.js';
import {
  classifyCompactionFailureMessage,
  isCompactionCircuitBreakerSkip,
} from './compaction-failure-reason.js';
import { readLastCompactionAt } from './compaction-metadata.js';
import { logGatewayWarn } from '../infra/gateway-logger.js';

/**
 * 终局兜底的「每请求一次」标记（会话 metadata 键）。
 *
 * 必须有它：兜底本身是「再吃掉一半历史」，若不限次，一个回合里连续溢出就会
 * 把上下文吃到只剩一组。标记与投影同一次 UPDATE 落库（`extraMetadata`），
 * 所以进程重启后同一请求也不会重来一遍。
 */
const LAST_RESORT_CLIENT_REQUEST_KEY = 'lastResortCompactionClientRequestId';

const RUNTIME_REPLACE_STRATEGY = 'runtime_replace' as const;
const SUMMARY_ONLY_STRATEGY = 'summary_only' as const;
const COMPACTION_PREPARE_LEAD_RATIO = 0.25;

/**
 * 自动压缩**成功之后**的冷却窗口。
 *
 * 解决的问题："压完两轮又压"。压缩把上下文降到目标水位（`autoCompactTargetRatio`
 * 或自适应保留量）之后，只要接下来的几轮继续读文件 / 跑工具，很容易再次越过阈值。
 * 而越过的这段时间里，上一份摘要还完全有效 —— 再压一次只是把同一批信息重新总结
 * 一遍，白付一次 LLM 往返，并且新摘要以旧摘要为锚点，多压几轮后细节会逐次衰减。
 *
 * 与 `nextAutoCompactionAt` 的区别（两者不可混用）：
 * - `nextAutoCompactionAt` 是**失败之后**的退避终点（`compaction-retry-policy.ts`）；
 * - 本常量是**成功之后**的冷却，锚点是 `lastCompactionAt`。
 *
 * 取 5 分钟：压缩本身典型耗时 30~60s，用户在这段时间里通常能推进好几轮。短于这个
 * 值会让冷却形同虚设（刚压完就可能到期），长于 10 分钟又会让窗口在冷却期内直接撞上
 * 上游 413 —— 后者由 `AUTO_COMPACTION_COOLDOWN_BYPASS_PRESSURE` 兜底。
 */
export const AUTO_COMPACTION_COOLDOWN_MS = 5 * 60_000;

/**
 * 冷却期内允许**突破冷却**的硬压力阈值。
 *
 * 冷却不能把会话拖到溢出：一旦压力达到窗口的 90%，说明增长已经远超压缩目标水位，
 * 再等下去就是下一轮直接 413。此时放弃冷却、允许再压一次。
 *
 * 取固定的 0.98 而不是 `1 - buffer`：后者是**触发点本身**，拿它当绕过线等于
 * 冷却永不生效 —— 冷却只在「已达阈值」之后才会被问到，压力必然 ≥ 触发点。
 * 绕过线必须**严格高于**当前触发点（95%），否则区间为空、冷却再次失效。
 */
const AUTO_COMPACTION_COOLDOWN_BYPASS_PRESSURE = 0.98;

/**
 * 是否处于「刚压过、还不该再压」的冷却窗口。
 *
 * 三个前提同时成立才返回 `true`：
 * 1. 本会话有过**成功**压缩（`lastCompactionAt` 存在）；
 * 2. 距那次压缩不足 `AUTO_COMPACTION_COOLDOWN_MS`；
 * 3. 当前压力仍低于 `AUTO_COMPACTION_COOLDOWN_BYPASS_PRESSURE`。
 *
 * 只挡**主动**压缩。溢出恢复（`runOverflow`）不经过这里 —— 上游已经报 413 时，
 * 唯一的正确动作就是立刻压，没有冷却的余地。
 */
export function isWithinAutoCompactionCooldown(input: {
  readonly metadataJson: string;
  readonly usage: CompactionTokenUsage;
  readonly contextWindow: number;
}): boolean {
  const lastCompactionAt = readLastCompactionAt(input.metadataJson);
  if (lastCompactionAt === undefined) return false;

  const elapsedMs = Date.now() - lastCompactionAt;
  // 负数 = 系统时间被往回调过。此时"刚压过"的结论不可信，放行比误挡安全：
  // 误挡会让上下文在冷却期里持续上涨，误放只是多压一次。
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0 || elapsedMs >= AUTO_COMPACTION_COOLDOWN_MS) {
    return false;
  }

  if (input.contextWindow <= 0) return false;
  const pressure = normalizeCompactionUsage(input.usage).totalTokens / input.contextWindow;
  return pressure < AUTO_COMPACTION_COOLDOWN_BYPASS_PRESSURE;
}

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

/**
 * 这一轮请求的种类。
 *
 * 刻意**没有** `'compaction'`：`callCompactionLlm` 只复用底层 `runUpstreamStream`，
 * 不经过 `runModelRound`，因此不存在「压缩请求再触发压缩」
 * 这条路径 —— 保留该取值只会留下一个永远不成立的守卫。真正需要挡的是
 * `session_memory`：它在 `trySessionMemoryCompaction` 内部会再次进入编排入口。
 */
export type AutomaticRequestKind = 'conversation' | 'session_memory';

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
  readonly requestPrefix?: CompactionRequestPrefix;
  readonly lastRoundUsage: {
    readonly inputTokens: number;
    readonly outputTokens?: number;
    readonly cacheReadTokens?: number;
    readonly cacheWriteTokens?: number;
  };
}

export interface ProactiveCompactionResult {
  readonly triggered: boolean;
  /** 即使没有提交摘要，补投子任务结果后也不能发送先前组装的请求。 */
  readonly historyChanged?: boolean;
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
  return input.requestKind === 'session_memory';
}

function parseStoredJson<T>(value: string | undefined): T | undefined {
  if (!value) return undefined;
  try {
    return JSON.parse(value) as T;
  } catch {
    return undefined;
  }
}

function readLastResortClientRequestId(metadataJson: string): string | undefined {
  const metadata = parseStoredJson<Record<string, unknown>>(metadataJson);
  const value = metadata?.[LAST_RESORT_CLIENT_REQUEST_KEY];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * 解析本次回合实际生效的自动压缩阈值契约。
 *
 * 单独抽出是因为它有两个消费方，且两者必须用**同一份**参数：
 *   1. `shouldAutomaticallyCompact`（是否已达阈值）；
 *   2. `runProactive` 的 lead 窗口判定（离阈值还差多少）。
 * 各写一份参数构造必然漂移，而漂移的后果是「阈值提前了、lead 窗口没跟上」。
 */
function resolveAutomaticThreshold(input: {
  readonly contextWindow: number;
  readonly modelMaxOutputTokens: number | undefined;
  readonly autoCompactThresholdRatio?: number;
  readonly autoCompactBuffer?: CompactionBufferSetting;
}): CompactionThresholdContract {
  return resolveCompactionThreshold({
    modelContextWindow: input.contextWindow,
    modelMaxOutputTokens: input.modelMaxOutputTokens,
    autoCompactPercentOverride: parsePercentageOverride(
      process.env['CLAUDE_AUTOCOMPACT_PCT_OVERRIDE'],
    ),
    autoCompactThresholdRatio: input.autoCompactThresholdRatio,
    ...(input.autoCompactBuffer !== undefined
      ? { autoCompactBuffer: input.autoCompactBuffer }
      : {}),
  });
}

/**
 * 用户是否显式配置了任何阈值项。
 *
 * 三个来源任一存在即视为「用户已表达意图」：走原有的窗口派生阈值，行为零变化。
 * 全都没有时才用自适应判定（见 `adaptive-compaction-signal.ts`）。
 */
function hasExplicitThresholdConfig(input: {
  readonly autoCompactThresholdRatio?: number;
  readonly autoCompactBuffer?: CompactionBufferSetting;
}): boolean {
  return (
    input.autoCompactThresholdRatio !== undefined ||
    input.autoCompactBuffer !== undefined ||
    parsePercentageOverride(process.env['CLAUDE_AUTOCOMPACT_PCT_OVERRIDE']) !== undefined
  );
}

/**
 * 是否已达自动压缩触发点。
 *
 * **用户配置优先**：任一阈值项被显式配置 → 完全走原有的
 * `hasReachedAutoCompactionThreshold`（已配置用户行为零变化）。
 * 全部未配置 → 走自适应（增长趋势 / 信息密度 / 轮次），这是「未配置用户的默认值」。
 */
function shouldAutomaticallyCompact(input: {
  readonly usage: CompactionTokenUsage;
  readonly contextWindow: number;
  readonly modelMaxOutputTokens: number | undefined;
  readonly autoCompactThresholdRatio?: number;
  readonly autoCompactBuffer?: CompactionBufferSetting;
  readonly sessionId: string;
  readonly messageCount?: number;
  /**
   * 工具结果 token 占比。缺省表示「未采集」—— `tool-density` 分支因此不命中。
   * 采集成本是一次全量历史扫描，所以调用方只在压力跨过
   * `TOOL_DENSE_PRESSURE` 时才去算它。
   */
  readonly toolRatio?: number;
}): boolean {
  const threshold = resolveAutomaticThreshold(input);
  if (hasExplicitThresholdConfig(input)) {
    return hasReachedAutoCompactionThreshold(input.usage, threshold);
  }

  const normalized = normalizeCompactionUsage(input.usage);
  return resolveAdaptiveCompactionDecision({
    usedTokens: normalized.totalTokens,
    contextWindow: threshold.contextWindow,
    // 契约里 `effectiveContextWindow = contextWindow − summaryOutputTokens`，
    // 差值就是必须留给回复的输出空间。
    outputReserve: Math.max(0, threshold.contextWindow - threshold.effectiveContextWindow),
    messageCount: input.messageCount,
    ...(input.toolRatio !== undefined ? { toolRatio: input.toolRatio } : {}),
    growthTokens: readRoundGrowth(input.sessionId),
  }).shouldCompact;
}

/**
 * 解析自动压缩保留的近期 token 预算。
 *
 * **用户配置优先**：`route.autoCompactTargetRatio` 合法时按它算（既有语义不变）。
 * 未配置时改用自适应：窗口比例 × 密度缩放，替代常量 `13_000`
 * —— 那个常量让 1M 窗口只保留 1.3%、128K 窗口保留 10%，同一策略在两种窗口下
 * 语义完全不同，且小窗口反而更慷慨。
 */
function resolveAutomaticPreserveRecentTokens(
  route: ModelRouteConfig,
  contextWindow: number,
  adaptiveSignals?: { readonly messageCount?: number; readonly usedTokens?: number },
): number {
  const targetRatio = route.autoCompactTargetRatio;
  if (
    targetRatio !== undefined &&
    Number.isFinite(targetRatio) &&
    targetRatio > 0 &&
    targetRatio < 1
  ) {
    return boundPreserveTokens(Math.floor(contextWindow * targetRatio));
  }
  return resolveAdaptivePreserveTokens({
    contextWindow,
    messageCount: adaptiveSignals?.messageCount ?? 1,
    usedTokens: adaptiveSignals?.usedTokens ?? 0,
  });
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
      trigger: 'automatic' as const,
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
  const summary = describeCompactionError(error);
  publishSessionRunEvent(
    input.sessionId,
    {
      type: 'compaction',
      summary,
      trigger: 'automatic' as const,
      phase: 'failed',
      cause,
      strategy: SUMMARY_ONLY_STRATEGY,
      // 客户端靠它把状态条 / 概览里的「压缩失败」补成「压缩失败 · 上游不可用」，
      // 不必自己再对原始错误文案做正则（分类规则只在网关有一份）。
      failureReason: classifyCompactionFailureMessage(summary),
      eventId: `${input.clientRequestId}:auto-compact:${round}:failed`,
      runId: input.runId,
      occurredAt: Date.now(),
    },
    { clientRequestId: input.clientRequestId },
  );
}

/** 把任意抛出物归一成可展示 / 可分类的字符串（`publishFailed` 与失败提醒共用）。 */
function describeCompactionError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return '自动压缩失败，保留当前上下文状态。';
}

/**
 * 失败提醒的投递入口。
 *
 * `nextRetryAt` 直接读 metadata 里的 `nextAutoCompactionAt`：失败退避窗口是
 * `executeSessionCompaction` 写在同一个 metadata 上的，两处口径必须同源。
 */
function notifyCompactionFailure(input: {
  readonly context: AutoCompactionContext;
  readonly message: string;
  readonly metadataJson: string;
}): void {
  syncCompactionFailureNotification({
    message: input.message,
    nextRetryAt: readNextAutoCompactionAt(input.metadataJson),
    sessionId: input.context.sessionId,
    userId: input.context.userId,
  });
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
  options?: { readonly clearFailureNotice?: boolean },
): void {
  publishSessionRunEvent(
    input.sessionId,
    {
      type: 'compaction',
      summary,
      trigger: 'automatic' as const,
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
  // 只有「LLM 摘要重新成功」才收起失败提醒。零 LLM 降级成功不代表上游恢复，
  // 提前收口会让用户误以为问题已解决（见 `compaction-failure-notification`）。
  if (options?.clearFailureNotice !== false) {
    clearCompactionFailureNotification({ sessionId: input.sessionId, userId: input.userId });
  }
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
      // 零 LLM 降级不代表上游恢复：保留失败提醒，等 LLM 摘要真的成功再收。
      { clearFailureNotice: false },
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
    typeof effectiveContextWindow !== 'number'
  ) {
    return { triggered: false, metadataJson: input.metadataJson };
  }

  /**
   * 只在压力可能进入 `tool-density` 区间时才预取历史。
   *
   * `tool-density` 要求 `pressure ≥ TOOL_DENSE_PRESSURE`，低于它时即便工具占比
   * 100% 也不会提前压 —— 没必要为它付一次全量扫描。取到的快照同时供后面的
   * `allMessages` 复用，所以判定通过时不会二次查询。
   */
  const usagePressure =
    effectiveContextWindow > 0 ? input.lastRoundUsage.inputTokens / effectiveContextWindow : 0;
  const prefetchedMessages =
    usagePressure >= TOOL_DENSE_PRESSURE
      ? listActiveSessionMessagesV2({
          sessionId: input.sessionId,
          userId: input.userId,
          statuses: ['final'],
        })
      : undefined;
  const toolRatio = prefetchedMessages ? estimateToolRatio(prefetchedMessages) : undefined;

  const prepareInput = (messages: Message[], route: ModelRouteConfig) => ({
    metadataJson: input.metadataJson,
    messages,
    prune: input.compactionSettings.prune,
    recentMessagesKept: input.compactionSettings.recentMessagesKept,
    preserveRecentTokens: resolveAutomaticPreserveRecentTokens(
      input.route,
      effectiveContextWindow,
      {
        messageCount: input.requestPrefix?.messageFingerprints.length ?? messages.length,
        usedTokens: input.lastRoundUsage.inputTokens,
      },
    ),
    requestPrefix: input.requestPrefix,
    route,
    sessionId: input.sessionId,
    strategy: input.compactionSettings.strategy,
    trigger: 'automatic' as const,
    tailTurns: DEFAULT_AUTOMATIC_TAIL_TURNS,
    userId: input.userId,
  });

  // lead 窗口必须按「到自动压缩阈值的剩余距离」算，**不能**按窗口比例算。
  //
  // `COMPACTION_PREPARE_LEAD_RATIO` 是相对**可用窗口**的比例，而阈值是按
  // 「窗口 − 预留余量」算的。D2 把余量从 15% 收紧到 30% 后两者会**倒挂**：
  // 100K 窗口下 lead 要 75K 才进（窗口 25%），而阈值已是 70K —— 于是 lead 分支
  // 永远被 `shouldAutomaticallyCompact` 短路，`held` 预生成**永不触发**，
  // 每次压缩都退化成同步 LLM 往返。那正是 D1 明确接受成本、但**不该白付**的部分。
  const leadThreshold = resolveAutomaticThreshold({
    contextWindow: effectiveContextWindow,
    modelMaxOutputTokens: input.route.maxOutputTokens,
    ...(input.route.autoCompactThresholdRatio !== undefined
      ? { autoCompactThresholdRatio: input.route.autoCompactThresholdRatio }
      : {}),
    ...(input.compactionSettings.buffer !== undefined
      ? { autoCompactBuffer: input.compactionSettings.buffer }
      : {}),
  });
  const remainingTokens = leadThreshold.autoCompactThreshold - input.lastRoundUsage.inputTokens;
  if (
    !isAutoCompactCircuitBreakerTripped(input.metadataJson) &&
    !shouldAutomaticallyCompact({
      usage: input.lastRoundUsage,
      contextWindow: effectiveContextWindow,
      modelMaxOutputTokens: input.route.maxOutputTokens,
      autoCompactThresholdRatio: input.route.autoCompactThresholdRatio,
      ...(input.compactionSettings.buffer !== undefined
        ? { autoCompactBuffer: input.compactionSettings.buffer }
        : {}),
      sessionId: input.sessionId,
      // 零成本的消息条数：`requestPrefix` 的逐条指纹数组长度即当前窗口消息数。
      // 刻意**不传** `turns`：`input.round` 是「本回合内的模型轮次」而非对话轮数，
      // 而 proactive 恰好挂在 round 1 —— 用它当门槛会让首轮永远不压缩。
      ...(input.requestPrefix
        ? { messageCount: input.requestPrefix.messageFingerprints.length }
        : {}),
      ...(toolRatio !== undefined ? { toolRatio } : {}),
    }) &&
    isWithinCompactionLeadWindow(
      remainingTokens,
      effectiveContextWindow * COMPACTION_PREPARE_LEAD_RATIO,
    )
  ) {
    // Pending approvals/questions make a history snapshot unsafe: the continuation is not yet
    // settled, and this orchestrator has no input describing that interaction. Stay conservative.
    //
    // `heldPrepareThrottle` 是这条分支的**唯一配额闸门**：预生成挂在 `beforeUpstreamCall`
    // 上，只要上一轮用过工具就会进来，而窗口 45%~70% 这一整段都满足 lead 条件 —— 不节流
    // 就是「每轮发一次完整历史压缩请求」，并且每次都把上一轮在飞的那次顶掉。实测上游侧
    // 表现为同一会话 15 分钟内 27 次重发、17 次中途断开。跳过是静默的：它在 lead 区间
    // 内每轮都会命中，打日志只会淹没真正的异常。
    if (
      !hasPendingSessionInteraction(input.sessionId) &&
      heldPrepareThrottle.tryAcquire(input.sessionId)
    ) {
      void (async () => {
        try {
          const messages =
            prefetchedMessages ??
            listActiveSessionMessagesV2({
              sessionId: input.sessionId,
              userId: input.userId,
              statuses: ['final'],
            });
          const preparedInput = prepareInput(messages, input.route);
          const signature = buildPreparedSessionCompactionSignature(preparedInput);
          await heldSessionCompactionCache.prepare(
            input.sessionId,
            signature,
            (signal: AbortSignal) => prepareSessionCompaction({ ...preparedInput, signal }),
          );
        } catch (error: unknown) {
          if (!(error instanceof Error && error.name === 'AbortError')) {
            logGatewayWarn('background compaction preparation failed', error);
          }
        }
      })();
    }
  }

  const tryLocalDowngrade = async (): Promise<ProactiveCompactionResult | null> => {
    const messages = listActiveSessionMessagesV2({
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

  // 熔断（通常是上游连续不可用）只该挡「LLM 摘要」。若连零 LLM 的本地降压一起
  // 停掉，上游爆的这几分钟里上下文照涨，所有代价都堆到溢出那一刻（丢整轮对话）。
  // tryLocalDowngrade 自带「真顶到窗口才动手」，因此不会每轮做无谓截断，也不会
  // 把还没到阈值的会话提前裁剪。
  if (isAutoCompactCircuitBreakerTripped(input.metadataJson)) {
    const downgraded = await tryLocalDowngrade();
    return downgraded ?? { triggered: false, metadataJson: input.metadataJson };
  }

  if (
    !shouldAutomaticallyCompact({
      usage: input.lastRoundUsage,
      contextWindow: effectiveContextWindow,
      modelMaxOutputTokens: input.route.maxOutputTokens,
      autoCompactThresholdRatio: input.route.autoCompactThresholdRatio,
      ...(input.compactionSettings.buffer !== undefined
        ? { autoCompactBuffer: input.compactionSettings.buffer }
        : {}),
      sessionId: input.sessionId,
      // 零成本的消息条数：`requestPrefix` 的逐条指纹数组长度即当前窗口消息数。
      // 刻意**不传** `turns`：`input.round` 是「本回合内的模型轮次」而非对话轮数，
      // 而 proactive 恰好挂在 round 1 —— 用它当门槛会让首轮永远不压缩。
      ...(input.requestPrefix
        ? { messageCount: input.requestPrefix.messageFingerprints.length }
        : {}),
      ...(toolRatio !== undefined ? { toolRatio } : {}),
    })
  ) {
    return { triggered: false, metadataJson: input.metadataJson };
  }

  // 成功压缩后的冷却：已经到阈值，但上一份摘要还很新。再压一次只会把同一批信息
  // 重新总结一遍（并以旧摘要为锚点，逐轮衰减细节）。压力顶到 90% 时冷却自动失效，
  // 避免把会话拖到溢出。
  if (
    isWithinAutoCompactionCooldown({
      metadataJson: input.metadataJson,
      usage: input.lastRoundUsage,
      contextWindow: effectiveContextWindow,
    })
  ) {
    return { triggered: false, metadataJson: input.metadataJson };
  }

  try {
    input.signal.throwIfAborted();
    // 复用判定前那次预取，避免同一轮扫两遍全量历史。
    const allMessages =
      prefetchedMessages ??
      listActiveSessionMessagesV2({
        sessionId: input.sessionId,
        userId: input.userId,
        statuses: ['final'],
      });
    publishStarted(input, input.round, 'proactive_near_overflow', RUNTIME_REPLACE_STRATEGY);
    const executionInput = {
      ...prepareInput(allMessages, input.route),
      clientRequestId: input.clientRequestId,
      round: input.round,
      signal: input.signal,
    };
    const compactionResult = await executeSessionCompaction(executionInput);
    input.signal.throwIfAborted();
    const compactedCount =
      compactionResult.durableSummary?.newlySummarizedMessages ?? allMessages.length;
    const representedCount =
      compactionResult.durableSummary?.totalRepresentedMessages ?? allMessages.length;
    if (compactionResult.retryable) {
      return { triggered: false, metadataJson: compactionResult.metadataJson };
    }
    if (compactionResult.llmErrorMessage) {
      // 冷却中不是失败：这一轮根本没发 LLM 请求（编排层判熔断用的是手里的 metadata，
      // 判完到执行层读新鲜 metadata 之间，并发路径可能已把会话推进到熔断）。发 failed
      // 事件会闪一条「压缩失败」，投递提醒还会把已有的真实原因刷成「未知」。
      if (isCompactionCircuitBreakerSkip(compactionResult.llmErrorMessage)) {
        return { triggered: false, metadataJson: compactionResult.metadataJson };
      }
      publishFailed(
        input,
        input.round,
        'proactive_near_overflow',
        compactionResult.llmErrorMessage,
      );
      notifyCompactionFailure({
        context: input,
        message: compactionResult.llmErrorMessage,
        metadataJson: compactionResult.metadataJson,
      });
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
    notifyCompactionFailure({
      context: input,
      message: describeCompactionError(error),
      metadataJson: input.metadataJson,
    });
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
        // 探底值按挡位分桶：不带上它就会把本会话的实测限额写进「无挡位」桶，
        // 进而压过同模型其它会话的显式挡位。
        input.route.contextWindowOverride,
      );
    }
  }
  // 模型轮已按实测锚点和阈值判定。原始 usage 仅供恢复阶段估算裁剪量。
  if (isCompactionSubrequest(input) || !input.compactionSettings.auto || !roundResult.overflow) {
    return { triggered: false, recovered: false, metadataJson: input.metadataJson };
  }

  const allMessages = listActiveSessionMessagesV2({
    sessionId: input.sessionId,
    userId: input.userId,
    statuses: ['final'],
  });
  // 「真溢出」与「达到阈值」是两件事，必须分开：
  //
  // - `providerOverflow`：这一轮是**上游失败**（`stopReason === 'error'`），或能从报错里
  //   解析出真实限制值。此刻刚被拒的历史还在，先用零 LLM 投影快速降级最省事。
  // - 达阈值：`resolveModelRoundOverflow` 把「用量达到 autoCompactThreshold」也返回
  //   `overflow: true`，但上游根本没报错。这类会话应该直接产出结构化摘要——
  //   reactive 投影会**静默丢弃最老 20% 的轮次**（`overflowTokenGap === 0` 时
  //   `reactiveCompactByTokenGap` 走「丢 20%」兜底分支），用户既看不到摘要，
  //   也真的丢了一段历史。此前两条路径共用同一套降级顺序，达阈值的会话几乎
  //   永远停在 reactive 那一级。
  //
  // `stopReason === 'error'` 必须算进 providerOverflow：`runOverflow` 的入口条件之一是
  // 「无 usage 且 error」（`shouldAutoCompact` 的第二个分支），而中转 / 非 OpenAI 系渠道
  // 恰恰最抽不出 token 数字。只按「解析出限制值」判定会让这条路径跳过下面的估算 gap
  // 兜底，直接落到最重的 LLM 摘要——那正是这段注释下方所说「最不可能成功」的路径。
  const providerOverflow =
    contextLimitRecognized || discoveredLimit !== undefined || roundResult.stopReason === 'error';
  const cause = providerOverflow ? 'provider_overflow' : 'usage_overflow';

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
  const recoveryCurrentTokens =
    discoveredLimit?.currentTokens ??
    Math.max(estimatedHistoryTokens, roundResult.usage?.totalTokens ?? 0);

  /**
   * 最后一档：既有降级全部失败时的零 LLM 强制投影。
   *
   * 目标不是「回到窗口内」而是压到窗口的 50%，宁可多丢一点也要让本轮继续跑：
   * 到了这里，用户已经没有别的出路（前面的 LLM 摘要刚刚失败过，指望它再来
   * 一次只会再超时一次）。同一请求只做一次，标记随投影一起落库。
   */
  const tryLastResortRecovery = async (
    metadataJson: string,
  ): Promise<OverflowCompactionResult | null> => {
    if (typeof effectiveContextWindow !== 'number') return null;
    if (readLastResortClientRequestId(metadataJson) === input.clientRequestId) return null;
    const projection = buildLastResortProjection({
      messages: allMessages,
      currentTokens: recoveryCurrentTokens,
      effectiveContextWindow,
      ...(input.route.autoCompactTargetRatio !== undefined
        ? { targetRatio: input.route.autoCompactTargetRatio }
        : {}),
    });
    if (!projection) return null;
    try {
      publishStarted(input, input.round, cause, RUNTIME_REPLACE_STRATEGY);
      input.signal.throwIfAborted();
      const persisted = persistCompactionProjection({
        clientRequestId: input.clientRequestId,
        droppedMessages: projection.droppedMessages,
        kind: 'reactive',
        metadataJson,
        originalMessages: allMessages,
        projectedMessages: projection.projectedMessages,
        round: input.round,
        sessionId: input.sessionId,
        userId: input.userId,
        extraMetadata: {
          [LAST_RESORT_CLIENT_REQUEST_KEY]: input.clientRequestId,
          lastResortCompactionAt: Date.now(),
          lastResortCompactionDroppedGroups: projection.droppedGroups,
        },
      });
      publishCompleted(
        input,
        input.round,
        cause,
        `上下文超限且常规压缩未成功，已强制丢弃 ${projection.droppedGroups} 个较早对话轮次以继续执行。`,
        {
          compactedMessages: projection.droppedMessages.length,
          representedMessages: allMessages.length,
          historyTokenEstimate: persisted.historyTokenEstimate,
        },
        `last-resort-${persisted.signature ?? Date.now()}`,
        { clearFailureNotice: false },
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
      logGatewayWarn('last-resort compaction projection failed, falling through', error);
      return null;
    }
  };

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
          { clearFailureNotice: false },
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

  if (
    providerOverflow &&
    discoveredLimit &&
    discoveredLimit.currentTokens > discoveredLimit.maxTokens
  ) {
    const confirmedReactive = await persistReactiveProjection(false);
    if (confirmedReactive) return confirmedReactive;
  }
  if (providerOverflow && discoveredLimit && discoveredLimit.currentTokens > 0) {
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
          { clearFailureNotice: false },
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

  // 估算 gap 兜底只服务于「真溢出但抽不出数字」的路径：达阈值的会话不该在这里
  // 被 reactive 丢 20%，它需要的是摘要（下游会走到 LLM 摘要）。
  if (providerOverflow && !discoveredLimit) {
    const estimatedReactive = await persistReactiveProjection(true);
    if (estimatedReactive) return estimatedReactive;
    const estimatedToolOutput = await persistToolOutputProjection(true);
    if (estimatedToolOutput) return estimatedToolOutput;
  }

  if (isAutoCompactCircuitBreakerTripped(input.metadataJson)) {
    // 熔断只挡 LLM 摘要，不得连带堵死零 LLM 的最后一档：熔断通常就是连续
    // 几次 LLM 摘要失败的结果，此时「少丢一点历史的普通投影」也已经试过且
    // 不够狠，正是最需要强投影的时刻。
    const lastResort = await tryLastResortRecovery(input.metadataJson);
    if (lastResort) return lastResort;
    return { triggered: false, recovered: false, metadataJson: input.metadataJson };
  }
  try {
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
    const executionInput = {
      clientRequestId: input.clientRequestId,
      metadataJson: input.metadataJson,
      messages: messagesForCompaction,
      prune: input.compactionSettings.prune,
      recentMessagesKept: input.compactionSettings.recentMessagesKept,
      preserveRecentTokens: resolveAutomaticPreserveRecentTokens(
        input.route,
        effectiveContextWindow,
        {
          messageCount: messagesForCompaction.length,
          usedTokens: input.roundResult.usage?.inputTokens ?? 0,
        },
      ),
      round: input.round,
      route: input.route,
      sessionId: input.sessionId,
      signal: input.signal,
      trigger: 'automatic' as const,
      tailTurns: DEFAULT_AUTOMATIC_TAIL_TURNS,
      strategy: input.compactionSettings.strategy,
      userId: input.userId,
    };
    const compactionResult = await executeSessionCompaction(executionInput);
    input.signal.throwIfAborted();
    const compactedCount =
      compactionResult.durableSummary?.newlySummarizedMessages ?? messagesForCompaction.length;
    const representedCount =
      compactionResult.durableSummary?.totalRepresentedMessages ?? messagesForCompaction.length;
    if (compactionResult.retryable) {
      const lastResort = await tryLastResortRecovery(compactionResult.metadataJson);
      if (lastResort) return lastResort;
      return { triggered: false, recovered: false, metadataJson: compactionResult.metadataJson };
    }
    if (compactionResult.llmErrorMessage) {
      // 冷却中不是失败，但零 LLM 的最后一档仍要跑：熔断本就是连续 LLM 摘要失败的
      // 结果，此刻正是最需要强投影的时刻。跳过发布与提醒，只跳过这一层。
      if (!isCompactionCircuitBreakerSkip(compactionResult.llmErrorMessage)) {
        publishFailed(input, input.round, cause, compactionResult.llmErrorMessage);
        notifyCompactionFailure({
          context: input,
          message: compactionResult.llmErrorMessage,
          metadataJson: compactionResult.metadataJson,
        });
      }
      const lastResort = await tryLastResortRecovery(compactionResult.metadataJson);
      if (lastResort) return lastResort;
      return { triggered: false, recovered: false, metadataJson: compactionResult.metadataJson };
    }
    if (
      compactionResult.committed === false ||
      (compactionResult.committed === undefined && !compactionResult.summary)
    ) {
      const lastResort = await tryLastResortRecovery(compactionResult.metadataJson);
      if (lastResort) return lastResort;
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
    notifyCompactionFailure({
      context: input,
      message: describeCompactionError(error),
      metadataJson: input.metadataJson,
    });
    const lastResort = await tryLastResortRecovery(input.metadataJson);
    if (lastResort) return lastResort;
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
  // 回合内压缩没有独立的 in-flight 租约；覆盖所有降级与异常出口，不等待只读的后台预生成。
  const releaseSnapshot = beginCompactionSnapshot(request.input);
  let result: ProactiveCompactionResult | OverflowCompactionResult;
  let historyChanged: boolean;
  try {
    result = await (request.kind === 'proactive'
      ? runProactive(request.input)
      : runOverflow(request.input));
  } finally {
    historyChanged = releaseSnapshot();
  }
  return request.kind === 'proactive' && historyChanged ? { ...result, historyChanged } : result;
}

export const runAutomaticCompaction = orchestrateAutomaticCompaction;
