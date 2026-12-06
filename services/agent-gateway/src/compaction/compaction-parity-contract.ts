const DEFAULT_CONTEXT_WINDOW_TOKENS = 128_000;
const MAX_SUMMARY_OUTPUT_TOKENS = 20_000;

/**
 * 自动压缩前预留的余量份额与绝对下限。
 *
 * 默认在「窗口 − max(15%, 16K)」处触发，即**窗口用量到 85% 才开始压缩**
 * （对齐 grok 的 `DEFAULT_AUTO_COMPACT_THRESHOLD_PERCENT = 85`）。
 *
 * **这是一次有意的策略回调，代价已知。** 本仓曾按 D2「溢出高风险」决策把余量
 * 从 15% 收紧到 30%（70% 触发），理由是：单条超大 tool_result（子代理摘要与定时
 * 任务产出均不设长度上限，见 `DELEGATION_TOOLS` 与 `cron/delivery.ts`）是
 * **在本轮就发出去**的，而 proactive 判定发生在下一轮之前 —— 等 85% 再压意味着
 * 更容易在下一轮直接撞上游 413，然后才走 reactive 补救。
 *
 * 现在按产品要求回到 85%：收益是压缩次数显著减少、上下文可用区间更长；代价是
 * 上述 413 风险回升。兜底仍在 —— 溢出路径有零 LLM 四级降级链（reactive 投影 →
 * 工具截断 → session memory → last-resort），撞 413 不等于丢整轮对话。
 *
 * 若要重新收紧，把本常量改回 `0.3`（触发点回到 70%）。
 *
 * 与 `autoCompactThresholdRatio` 的关系不变：三者取 `min`，即 ratio 只能
 * **收紧**、不能突破本余量（`lets the reserve win over a high threshold ratio`
 * 这条不变量仍然成立）。
 */
const COMPACTION_BUFFER_SHARE = 0.15;
const COMPACTION_BUFFER_MIN_TOKENS = 16_000;

/** 用户可配置的余量：百分比字符串（`"20%"`）或 token 数。 */
export type CompactionBufferSetting = number | string;

export interface CompactionTokenUsage {
  readonly inputTokens: number;
  readonly outputTokens?: number;
  readonly reasoningTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly cacheTokensAreSeparate?: boolean;
}

export interface CompactionThresholdInput {
  readonly modelContextWindow?: number;
  readonly discoveredContextWindow?: number;
  readonly contextWindowOverride?: number;
  readonly modelMaxOutputTokens?: number;
  readonly autoCompactPercentOverride?: number;
  readonly autoCompactThresholdRatio?: number;
  /** 自动压缩前预留的余量：`"20%"` 或 token 数；缺省按 30% / 16K（窗口 70% 触发）。 */
  readonly autoCompactBuffer?: CompactionBufferSetting;
}

export interface CompactionThresholdContract {
  readonly contextWindow: number;
  /** 可用请求预算（窗口减去必须留给回复的输出空间）。 */
  readonly effectiveContextWindow: number;
  readonly autoCompactThreshold: number;
  /** 本次解析实际采用的预留余量（token）。 */
  readonly autoCompactBuffer: number;
}

export interface NormalizedCompactionUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
}

function positiveInteger(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return Math.trunc(value);
}

function nonNegativeInteger(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.trunc(value);
}

export function parsePositiveOverride(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === '') {
    return undefined;
  }
  return positiveInteger(Number(value));
}

export function parsePercentageOverride(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === '') {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 && parsed <= 100 ? parsed : undefined;
}

/**
 * 解析自动压缩前预留的余量（`"20%"` 或 token 数）。
 *
 * 无效值与「大于等于窗口」的值一律返回 `undefined` 让调用方回落默认值：
 * 留出比整个窗口还大的余量等价于「永不触发自动压缩」，那不会是用量配置的本意，
 * 而静默变成「再也不压缩」比回落默认值危险得多（对齐 opencode 对
 * `tokens < window` 的判定）。
 */
export function resolveCompactionBufferTokens(
  value: CompactionBufferSetting | undefined,
  contextWindow: number,
): number | undefined {
  if (typeof value === 'string') {
    const match = /^(\d{1,3}(?:\.\d+)?)%$/.exec(value.trim());
    const percent = match?.[1] === undefined ? Number.NaN : Number(match[1]);
    if (!Number.isFinite(percent) || percent <= 0 || percent >= 100) {
      return undefined;
    }
    const tokens = Math.round((contextWindow * percent) / 100);
    return tokens > 0 ? tokens : undefined;
  }
  const tokens = positiveInteger(value);
  if (tokens === undefined || tokens >= contextWindow) {
    return undefined;
  }
  return tokens;
}

/**
 * 默认余量：`max(窗口 × 30%, 16K)`；窗口不足 32K 时只按份额算。
 *
 * 导出给 `adaptive-compaction-signal.ts` 复用：自适应缓冲**不得小于**这份既有余量，
 * 否则等于放弃 D2「窗口 70% 触发」的防护。
 */
export function defaultCompactionBufferTokens(contextWindow: number): number {
  const share = Math.floor(contextWindow * COMPACTION_BUFFER_SHARE);
  const floor =
    contextWindow >= 2 * COMPACTION_BUFFER_MIN_TOKENS ? COMPACTION_BUFFER_MIN_TOKENS : 0;
  return Math.max(share, floor);
}

export function resolveCompactionThreshold(
  input: CompactionThresholdInput,
): CompactionThresholdContract {
  const presetContextWindow = positiveInteger(input.modelContextWindow);
  const overrideContextWindow = positiveInteger(input.contextWindowOverride);
  const discoveredContextWindow = positiveInteger(input.discoveredContextWindow);
  // 用户挡位是权威值：配置后直接作为有效窗口（可高于或低于模型预设——预设来自
  // models.dev / 内置目录的估计，未必等于 relay 的实际上限），运行时从上游报错
  // 发现的真实限制仍可向下收紧。未配置挡位时保持 min(模型预设, 发现值) 的既有
  // 语义；全部缺失时回落 128K 兜底值。
  const modelContextWindow =
    overrideContextWindow ?? presetContextWindow ?? DEFAULT_CONTEXT_WINDOW_TOKENS;
  const contextWindow = Math.min(modelContextWindow, discoveredContextWindow ?? modelContextWindow);
  const summaryOutputTokens = Math.min(
    positiveInteger(input.modelMaxOutputTokens) ?? MAX_SUMMARY_OUTPUT_TOKENS,
    MAX_SUMMARY_OUTPUT_TOKENS,
  );
  // `effectiveContextWindow` 的语义保持不变：窗口减去必须留给回复的输出空间，
  // 即「可用请求预算」。它是窗口上限，不是触发点。
  const effectiveContextWindow = Math.max(0, contextWindow - summaryOutputTokens);
  // 触发点由「预留余量」决定，默认 `max(30%, 16K)`（即窗口 70% 处触发）。此前直接把
  // `effectiveContextWindow` 当触发点，等于把「给回复留的空间」误当成「提前压缩的余量」
  // ——`maxOutputTokens` 越小时触发越晚（200K 窗口 / 8K 输出时落在 96%），现场表现就是
  // 「快爆满才压缩」。余量不得小于输出预留，否则提前压缩会把回复空间吃掉。
  const configuredBuffer = resolveCompactionBufferTokens(input.autoCompactBuffer, contextWindow);
  const autoCompactBuffer = Math.max(
    configuredBuffer ?? defaultCompactionBufferTokens(contextWindow),
    summaryOutputTokens,
  );
  const referenceThreshold = Math.max(0, contextWindow - autoCompactBuffer);
  const percentOverride = input.autoCompactPercentOverride;
  const percentageThreshold =
    percentOverride !== undefined &&
    Number.isFinite(percentOverride) &&
    percentOverride > 0 &&
    percentOverride <= 100
      ? Math.floor(effectiveContextWindow * (percentOverride / 100))
      : referenceThreshold;
  const ratioThreshold =
    input.autoCompactThresholdRatio !== undefined &&
    Number.isFinite(input.autoCompactThresholdRatio) &&
    input.autoCompactThresholdRatio > 0 &&
    input.autoCompactThresholdRatio < 1
      ? Math.floor(effectiveContextWindow * input.autoCompactThresholdRatio)
      : referenceThreshold;

  return {
    contextWindow,
    effectiveContextWindow,
    autoCompactThreshold: Math.min(referenceThreshold, percentageThreshold, ratioThreshold),
    autoCompactBuffer,
  };
}

export function normalizeCompactionUsage(usage: CompactionTokenUsage): NormalizedCompactionUsage {
  const cacheTokens =
    nonNegativeInteger(usage.cacheReadTokens) + nonNegativeInteger(usage.cacheWriteTokens);
  const inputTokens =
    nonNegativeInteger(usage.inputTokens) +
    (usage.cacheTokensAreSeparate === false ? 0 : cacheTokens);
  const outputTokens =
    nonNegativeInteger(usage.outputTokens) + nonNegativeInteger(usage.reasoningTokens);

  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
  };
}

export function hasReachedAutoCompactionThreshold(
  usage: CompactionTokenUsage,
  threshold: CompactionThresholdContract,
): boolean {
  return normalizeCompactionUsage(usage).totalTokens >= threshold.autoCompactThreshold;
}

export function isCompactionThresholdReached(
  usage: CompactionTokenUsage,
  input: CompactionThresholdInput,
): boolean {
  return hasReachedAutoCompactionThreshold(usage, resolveCompactionThreshold(input));
}
