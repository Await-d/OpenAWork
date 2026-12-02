/**
 * 压缩失败的**原因分类**（零依赖纯函数）。
 *
 * 单独成文件而不是塞在 `compaction-llm.ts` 里的理由有两个：
 *
 * 1. 通知模块（`session/compaction-failure-notification.ts`）只需要「这段错误文案属于
 *    哪一类」，不需要把 Effect / 上游运行时 / provider 路由整套依赖拖进来；
 * 2. 分类规则是**跨模块共用的单一真相**：`compaction-llm.ts` 的瞬时失败重试判定与
 *    通知文案都读同一份 patterns。两份副本一旦漂移，就会出现「重试了但通知说不需要重试」
 *    这种自相矛盾的状态。
 *
 * 顺序不可调换（空摘要 → PTL → 上游不可用）：中转常把 413 包成 `internal server error`，
 * 按瞬时失败先判会把它归到「上游不可用」，用户收到的指引就变成「换个模型试试」，
 * 而真正该做的是调挡位 / 新开会话。
 */

/** 429 / 5xx / 连接阶段失败的文案特征（`runUpstreamGenerate` 不重试，压缩层兜底）。 */
export const TRANSIENT_MESSAGE_PATTERNS = [
  /rate limit/i,
  /too many requests/i,
  /\b429\b/,
  /overloaded/i,
  /internal server error/i,
  /bad gateway/i,
  /service unavailable/i,
  /gateway timeout/i,
  /fetch failed/i,
  /socket hang up/i,
  /ECONNRESET/i,
  /ECONNREFUSED/i,
  /ETIMEDOUT/i,
  /EAI_AGAIN/i,
];

/** 压缩请求本身超出窗口（上游 413 / PTL 家族）。 */
const PROMPT_TOO_LONG_PATTERNS = [
  /prompt is too long/i,
  /context[_ ]length/i,
  /maximum context/i,
  /too many tokens/i,
  /exceeds the (?:maximum )?context/i,
];

const EMPTY_SUMMARY_PATTERN = /empty summary/i;

/**
 * 「本轮根本没发 LLM 摘要」的哨兵，**不是失败**。
 *
 * `executeSessionCompaction` 在自动压缩撞上熔断冷却时走这条返回：它借用
 * `llmErrorMessage` 字段把原因带出来，因为调用方（编排层）只认这一个出口。
 * 但语义上这次尝试**从未发生**——冷却本身就是上一次失败留下的结果。
 *
 * 调用方必须用 `isCompactionCircuitBreakerSkip` 判掉它，**不得**把它当普通失败：
 * 投递失败提醒会走 `classifyCompactionFailureMessage`，这个串不含任何上游 / PTL /
 * 空摘要特征，会被归成 `unknown`，于是「自动压缩失败 · 上游不可用」那条未读提醒
 * 被刷成「自动压缩失败 / 本次压缩未能完成」——把用户唯一能据以行动的信息抹掉。
 *
 * 为什么会撞上（熔断状态在编排层与执行层各读一次）：编排层判熔断用的是手里的
 * `metadataJson`，判完还要 `await resolveCompactionRouteForUser`，期间并发路径
 * （另一条流 / 另一轮）完全可能已把会话推进到熔断并落库；执行层读的是新鲜 metadata。
 */
export const COMPACTION_CIRCUIT_BREAKER_SKIP_MESSAGE =
  'automatic compaction circuit breaker cooldown is active';

export function isCompactionCircuitBreakerSkip(message: string | undefined): boolean {
  return message === COMPACTION_CIRCUIT_BREAKER_SKIP_MESSAGE;
}

export type CompactionFailureReason =
  'upstream_unavailable' | 'prompt_too_long' | 'empty_summary' | 'unknown';

export function classifyCompactionFailureMessage(message: string): CompactionFailureReason {
  if (EMPTY_SUMMARY_PATTERN.test(message)) return 'empty_summary';
  if (PROMPT_TOO_LONG_PATTERNS.some((pattern) => pattern.test(message))) return 'prompt_too_long';
  if (TRANSIENT_MESSAGE_PATTERNS.some((pattern) => pattern.test(message))) {
    return 'upstream_unavailable';
  }
  return 'unknown';
}
