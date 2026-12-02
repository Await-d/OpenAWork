/**
 * 压缩失败退避策略。
 *
 * 两档口径不能合并：
 * - 上游不可用（429 / 5xx / 连接失败）是**外部瞬时状态**，15s 起、封顶 60s —— 否则
 *   「上游已经恢复、会话还在干等 5 分钟」；
 * - PTL / 空摘要 / 未知是**配置或输入问题**，30s 起、封顶 300s —— 等 15 秒不会让它变好。
 *
 * 后半部分把公式与 `isAutoCompactCircuitBreakerTripped` 联起来：只断言公式、不断言
 * 「熔断真的按这个时间放行」，等于没锁住行为。
 */
import { describe, expect, it } from 'vitest';
import {
  COMPACTION_FAILURE_RETRY_BASE_MS,
  COMPACTION_FAILURE_RETRY_CAP_MS,
  UPSTREAM_UNAVAILABLE_RETRY_BASE_MS,
  UPSTREAM_UNAVAILABLE_RETRY_CAP_MS,
  resolveAutoCompactionBackoffMs,
} from '../../compaction/compaction-retry-policy.js';
import { isAutoCompactCircuitBreakerTripped } from '../../session/session-compaction.js';

describe('压缩失败退避策略', () => {
  it.each([
    [1, 15_000],
    [2, 30_000],
    [3, 60_000],
    [4, 60_000],
    [50, 60_000],
  ])('上游不可用：第 %i 次失败 → %ims（15s 起、封顶 60s）', (failures, expected) => {
    expect(
      resolveAutoCompactionBackoffMs({
        consecutiveFailures: failures,
        reason: 'upstream_unavailable',
      }),
    ).toBe(expected);
  });

  it.each([
    [1, 30_000],
    [2, 60_000],
    [3, 120_000],
    [4, 240_000],
    [5, 300_000],
    [50, 300_000],
  ])('内容 / 配置类：第 %i 次失败 → %ims（30s 起、封顶 300s）', (failures, expected) => {
    expect(
      resolveAutoCompactionBackoffMs({ consecutiveFailures: failures, reason: 'prompt_too_long' }),
    ).toBe(expected);
  });

  it.each(['prompt_too_long', 'empty_summary', 'unknown'] as const)(
    '%s 走长退避，不跟着上游不可用一起缩短',
    (reason) => {
      expect(resolveAutoCompactionBackoffMs({ consecutiveFailures: 1, reason })).toBe(
        COMPACTION_FAILURE_RETRY_BASE_MS,
      );
    },
  );

  it('失败次数非法时按 1 次处理，不会产生 0 / NaN / 负延迟', () => {
    for (const failures of [0, -3, Number.NaN, Number.POSITIVE_INFINITY]) {
      const delay = resolveAutoCompactionBackoffMs({
        consecutiveFailures: failures,
        reason: 'upstream_unavailable',
      });
      expect(delay).toBe(UPSTREAM_UNAVAILABLE_RETRY_BASE_MS);
    }
  });

  it('小数次数向下取整，超大次数夹到上限', () => {
    expect(
      resolveAutoCompactionBackoffMs({ consecutiveFailures: 2.9, reason: 'upstream_unavailable' }),
    ).toBe(30_000);
    expect(
      resolveAutoCompactionBackoffMs({ consecutiveFailures: 100_000, reason: 'prompt_too_long' }),
    ).toBe(COMPACTION_FAILURE_RETRY_CAP_MS);
  });

  it('上游不可用 15s 退避：窗口内熔断、过期后放行', () => {
    const delay = resolveAutoCompactionBackoffMs({
      consecutiveFailures: 1,
      reason: 'upstream_unavailable',
    });
    expect(delay).toBe(UPSTREAM_UNAVAILABLE_RETRY_BASE_MS);

    const justFailed = Date.now();
    expect(
      isAutoCompactCircuitBreakerTripped(
        JSON.stringify({
          lastCompactionFailureAt: justFailed,
          nextAutoCompactionAt: justFailed + delay,
        }),
      ),
    ).toBe(true);

    const expiredFailure = Date.now() - (delay + 1_000);
    expect(
      isAutoCompactCircuitBreakerTripped(
        JSON.stringify({
          lastCompactionFailureAt: expiredFailure,
          nextAutoCompactionAt: expiredFailure + delay,
        }),
      ),
    ).toBe(false);
  });

  it('第 5 次失败：网络类已放行，内容类仍熔断（两档不会被拉平）', () => {
    const upstreamDelay = resolveAutoCompactionBackoffMs({
      consecutiveFailures: 5,
      reason: 'upstream_unavailable',
    });
    const contentDelay = resolveAutoCompactionBackoffMs({
      consecutiveFailures: 5,
      reason: 'prompt_too_long',
    });
    expect(upstreamDelay).toBe(UPSTREAM_UNAVAILABLE_RETRY_CAP_MS);
    expect(contentDelay).toBe(COMPACTION_FAILURE_RETRY_CAP_MS);

    // 两分钟后：网络类（封顶 60s）早已过窗，内容类（封顶 300s）仍在冷却。
    const failureAt = Date.now() - 120_000;
    expect(
      isAutoCompactCircuitBreakerTripped(
        JSON.stringify({
          lastCompactionFailureAt: failureAt,
          nextAutoCompactionAt: failureAt + upstreamDelay,
        }),
      ),
    ).toBe(false);
    expect(
      isAutoCompactCircuitBreakerTripped(
        JSON.stringify({
          lastCompactionFailureAt: failureAt,
          nextAutoCompactionAt: failureAt + contentDelay,
        }),
      ),
    ).toBe(true);
  });
});
