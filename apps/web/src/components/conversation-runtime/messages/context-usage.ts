export interface ChatContextUsageSnapshot {
  estimated: boolean;
  maxTokens: number;
  usedTokens: number;
  autoCompactThresholdTokens?: number | null;
  /**
   * `usedTokens` 中「本轮已生成、但还不包含在最近一次 `usage` 上报里」的估算增量。
   *
   * 大于 0 时 `usedTokens` = 上报值 + 该增量，因此是真实占用的**下界**而不是精确值；
   * 省略 / 为 0 时 `usedTokens` 完全来自单一口径（上报或估算）。UI 据此把 tooltip
   * 拆成「上报值 + 本轮已生成」两段，避免把下界当精确值展示。
   */
  inflightTokens?: number;
}

export function resolveEffectiveContextWindow(
  contextWindow?: number,
  contextWindowOverride?: number,
): number | undefined {
  // 挡位是权威值：配置后直接作为有效窗口（可高于模型预设，与网关解析口径一致），
  // 未配置时回落模型预设。
  if (
    contextWindowOverride !== undefined &&
    Number.isFinite(contextWindowOverride) &&
    contextWindowOverride > 0
  ) {
    return contextWindowOverride;
  }
  return contextWindow !== undefined && Number.isFinite(contextWindow) && contextWindow > 0
    ? contextWindow
    : undefined;
}

/**
 * 把**会话级**上下文挡位叠加到模型选项上，供「上下文占用条 / 模型弹层」使用。
 *
 * 优先级与会话运行时（网关 `resolveStreamModelRoute`）一致：
 * 会话级 > 模型级（`user_settings.providers` 里该模型的 `contextWindowOverride`）> 模型 preset。
 * 会话未覆盖时**原样返回同一引用**，避免让下游 memo 因新对象而失效。
 */
export function applyContextWindowOverride<T extends { contextWindowOverride?: number }>(
  option: T | null | undefined,
  sessionOverride: number | undefined,
): T | null | undefined {
  if (!option || sessionOverride === undefined) return option;
  return { ...option, contextWindowOverride: sessionOverride };
}

export function buildChatContextUsageSnapshot({
  contextWindow,
  autoCompactThresholdTokens,
  historicalTokens,
  preferHistoricalEstimate = false,
  preferReportedUsage = false,
  reportedTotalTokens,
  streamingTotalTokens,
  inflightTokens,
  compactionTokensAfter,
}: {
  contextWindow?: number;
  autoCompactThresholdTokens?: number | null;
  historicalTokens: number;
  preferHistoricalEstimate?: boolean;
  /** Use a provider report known to be newer than the last compaction boundary. */
  preferReportedUsage?: boolean;
  reportedTotalTokens?: number;
  streamingTotalTokens?: number;
  /** Estimated post-compaction history from the latest completed compaction event. */
  compactionTokensAfter?: number;
  /**
   * 当前轮已生成、且**尚未**被 `reportedTotalTokens` 覆盖的 token 增量。
   *
   * 网关的 `usage` 是轮级事件，同一回合里第 N 轮生成期间最近一次上报仍是第 N-1 轮
   * 的完整值。不叠加这段增量，仪表就会冻结在上一轮直到本轮结束（“永远慢一组”）。
   * 调用方必须先确认「当前轮开始于最近一次上报之后」，否则会把已上报的输出重复计入。
   */
  inflightTokens?: number;
}): ChatContextUsageSnapshot | null {
  if (!contextWindow || contextWindow <= 0) {
    return null;
  }

  const safeHistoricalTokens = Math.max(0, historicalTokens);
  const safeReportedTotalTokens =
    reportedTotalTokens !== undefined ? Math.max(0, reportedTotalTokens) : undefined;
  const safeStreamingTotalTokens =
    streamingTotalTokens !== undefined ? Math.max(0, streamingTotalTokens) : undefined;
  const safeCompactionTokensAfter =
    compactionTokensAfter !== undefined && Number.isFinite(compactionTokensAfter)
      ? Math.max(0, compactionTokensAfter)
      : 0;
  const safeInflightTokens = inflightTokens !== undefined ? Math.max(0, inflightTokens) : 0;
  const estimatedUsedTokens = Math.max(
    safeHistoricalTokens,
    safeStreamingTotalTokens ?? 0,
    safeCompactionTokensAfter,
  );
  const budget = autoCompactThresholdTokens === undefined ? {} : { autoCompactThresholdTokens };

  if (
    !preferHistoricalEstimate &&
    safeReportedTotalTokens !== undefined &&
    (preferReportedUsage || safeReportedTotalTokens >= estimatedUsedTokens) &&
    (safeReportedTotalTokens > 0 || estimatedUsedTokens === 0)
  ) {
    return {
      // 叠加了本轮增量就不再是纯上报值，仍按「含估算成分」标记。
      estimated: safeInflightTokens > 0,
      maxTokens: contextWindow,
      usedTokens: safeReportedTotalTokens + safeInflightTokens,
      ...(safeInflightTokens > 0 ? { inflightTokens: safeInflightTokens } : {}),
      ...budget,
    };
  }

  // 估算分支不叠加 `inflightTokens`：无上报时 `streamingTotalTokens` 已经包含当前轮
  // 输出，再叠加会重复计数；有上报却被估算压过时宁可不加，也不制造回跳。
  return {
    estimated: true,
    maxTokens: contextWindow,
    usedTokens: estimatedUsedTokens,
    ...budget,
  };
}

/**
 * 判定「当前正在生成的这一轮」还有多少已生成 token 没被最近一次 `usage` 覆盖。
 *
 * 网关的 `usage` 是**轮级**事件（每轮模型调用结束才发一次），而正文会 token 级实时
 * 到达；客户端唯一能区分「缓冲区里这段内容是否已经计入上报值」的依据，就是**时间
 * 先后**：实时缓冲区在轮边界被清空（`commit-streaming-round.ts` 的 `setStreamBuffer('')`），
 * 因此「当前轮开始时刻晚于最近一次上报时刻」⇒ 缓冲区里的全部内容都属于还没上报的这一轮。
 *
 * 三条都必须成立，缺一返回 0：
 * - 正在流式（非流式时没有增量可言）；
 * - 两侧时刻都已知——**缺失时宁可慢一拍，也不能把已上报的输出重复计入**，那会让数字
 *   先虚高再回跳，比「显示上一轮的值」更难解释；
 * - 当前轮确实开始于上报之后（`roundStartedAt > reportedAt`）。反过来说明这一轮就是
 *   被上报覆盖的那一轮，缓冲区内容已经算在 `totalTokens` 里了。
 */
export function resolveContextInflightTokens({
  streaming,
  reportedAt,
  roundStartedAt,
  streamingOutputTokens,
}: {
  streaming: boolean;
  reportedAt?: number | null;
  roundStartedAt?: number | null;
  streamingOutputTokens: number;
}): number {
  if (!streaming) {
    return 0;
  }
  if (reportedAt == null || roundStartedAt == null) {
    return 0;
  }
  if (roundStartedAt <= reportedAt) {
    return 0;
  }
  return Math.max(0, streamingOutputTokens);
}
