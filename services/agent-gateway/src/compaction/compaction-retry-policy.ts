/**
 * 压缩失败后的自动重试退避策略（零依赖纯函数）。
 *
 * 为什么按**失败原因**分两档，而不是一条统一曲线：
 *
 * - `upstream_unavailable`（429 / 5xx / 连接失败 / 超时）是**外部瞬时状态**。上游恢复
 *   通常在秒级到分钟级，把冷却拉到 5 分钟会让「上游已经好了、会话还在干等」——期间
 *   预防性压缩完全停摆（只能靠熔断期那一次工具输出截断兜着）。因此 15s 起、封顶 60s。
 * - 其余原因（`prompt_too_long` / `empty_summary` / `unknown`）是**配置或输入问题**：
 *   压缩请求本身就超过真实窗口、或推理模型把输出预算耗在思考上。这类问题不会因为
 *   「等 15 秒」而消失，快速重试只会重复失败并烧配额，因此保持 30s 起、封顶 300s。
 *
 * 两档都按「连续失败次数」指数增长（2 的幂，指数封顶 4 次，即最多翻 16 倍），
 * 且最终被各自的 cap 夹住。`consecutiveFailures` 的夹取与
 * `session-compaction.ts` 写入 `consecutiveCompactionFailures` 的口径一致（1..100）。
 */

import type { CompactionFailureReason } from './compaction-failure-reason.js';

/** 上游不可用：15s → 30s → 60s（封顶）。 */
export const UPSTREAM_UNAVAILABLE_RETRY_BASE_MS = 15_000;
export const UPSTREAM_UNAVAILABLE_RETRY_CAP_MS = 60_000;

/** 内容 / 配置类失败：30s → 60s → 120s → 240s → 300s（封顶）。 */
export const COMPACTION_FAILURE_RETRY_BASE_MS = 30_000;
export const COMPACTION_FAILURE_RETRY_CAP_MS = 300_000;

/** 指数最多翻 16 倍；再往后只由 cap 决定，避免 `2 ** n` 溢出。 */
const MAX_BACKOFF_EXPONENT = 4;

export interface AutoCompactionBackoffInput {
  readonly reason: CompactionFailureReason;
  readonly consecutiveFailures: number;
}

export function resolveAutoCompactionBackoffMs(input: AutoCompactionBackoffInput): number {
  const failures = Math.min(
    Math.max(
      1,
      Number.isFinite(input.consecutiveFailures) ? Math.floor(input.consecutiveFailures) : 1,
    ),
    100,
  );
  const isUpstreamUnavailable = input.reason === 'upstream_unavailable';
  const base = isUpstreamUnavailable
    ? UPSTREAM_UNAVAILABLE_RETRY_BASE_MS
    : COMPACTION_FAILURE_RETRY_BASE_MS;
  const cap = isUpstreamUnavailable
    ? UPSTREAM_UNAVAILABLE_RETRY_CAP_MS
    : COMPACTION_FAILURE_RETRY_CAP_MS;
  return Math.min(cap, base * 2 ** Math.min(failures - 1, MAX_BACKOFF_EXPONENT));
}
