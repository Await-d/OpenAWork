import { describe, expect, it } from 'vitest';
import {
  classifyCompactionFailureMessage,
  COMPACTION_CIRCUIT_BREAKER_SKIP_MESSAGE,
  isCompactionCircuitBreakerSkip,
  TRANSIENT_MESSAGE_PATTERNS,
} from '../../compaction/compaction-failure-reason.js';

describe('压缩失败原因分类', () => {
  it.each([
    ['rate limit exceeded', 'upstream_unavailable'],
    ['503 service unavailable', 'upstream_unavailable'],
    ['fetch failed', 'upstream_unavailable'],
    ['socket hang up', 'upstream_unavailable'],
    ['ECONNRESET', 'upstream_unavailable'],
  ] as const)('上游不可用：%s', (message, expected) => {
    expect(classifyCompactionFailureMessage(message)).toBe(expected);
  });

  it.each([
    // 压缩链路三条超时来源的真实文案：总/单批截止、generate 兜底、HTTP 传输层。
    // 它们都不含 429/5xx 措辞，旧实现会归成 `unknown`，通知退化成「本次压缩未能完成」。
    ['compaction LLM timeout (120000ms)', 'upstream_unavailable'],
    ['compaction LLM timeout (200000ms, chunk 2/3)', 'upstream_unavailable'],
    ['upstream generate timeout (180000ms)', 'upstream_unavailable'],
    ['Timed out waiting for response headers', 'upstream_unavailable'],
    ['Timed out waiting for response data', 'upstream_unavailable'],
  ] as const)('超时归入上游不可用（否则文案退化成 unknown）：%s', (message, expected) => {
    expect(classifyCompactionFailureMessage(message)).toBe(expected);
  });

  it('超时文案不得进入重试白名单：超时重试只会重复计费', () => {
    // 分类（给用户行动指引）与重试（预算决策）是两件事，必须分开维护。
    for (const message of [
      'compaction LLM timeout (120000ms)',
      'upstream generate timeout (180000ms)',
      'Timed out waiting for response headers',
    ]) {
      expect(TRANSIENT_MESSAGE_PATTERNS.some((pattern) => pattern.test(message))).toBe(false);
    }
  });

  it.each([
    ['prompt is too long: 200000 tokens > 128000 maximum', 'prompt_too_long'],
    ['context_length_exceeded', 'prompt_too_long'],
    ['exceeds the maximum context length', 'prompt_too_long'],
  ] as const)('压缩请求过长：%s', (message, expected) => {
    expect(classifyCompactionFailureMessage(message)).toBe(expected);
  });

  it('空摘要优先于其它特征', () => {
    // 真实文案：「Compaction LLM returned empty summary after analysis stripping」
    expect(
      classifyCompactionFailureMessage('Compaction LLM returned empty summary after stripping'),
    ).toBe('empty_summary');
  });

  it('同时含 PTL 与瞬时特征时按 PTL 归类（顺序不可调换）', () => {
    // 中转常见形态：413 文案里带「internal server error」。
    expect(classifyCompactionFailureMessage('prompt is too long: internal server error')).toBe(
      'prompt_too_long',
    );
  });

  it('无法识别时归到 unknown，而不是误报成上游故障', () => {
    expect(classifyCompactionFailureMessage('assertion failed: bad state')).toBe('unknown');
  });
});

describe('熔断冷却哨兵', () => {
  it('冷却占位串被识别为「跳过」而不是失败', () => {
    expect(isCompactionCircuitBreakerSkip(COMPACTION_CIRCUIT_BREAKER_SKIP_MESSAGE)).toBe(true);
  });

  it('真实的失败文案一律不算跳过', () => {
    expect(isCompactionCircuitBreakerSkip('503 service unavailable')).toBe(false);
    expect(isCompactionCircuitBreakerSkip('prompt is too long')).toBe(false);
    expect(isCompactionCircuitBreakerSkip(undefined)).toBe(false);
  });

  it('若被误当普通失败，会退化成分不清原因的 unknown（这就是要显式判掉它的理由）', () => {
    expect(classifyCompactionFailureMessage(COMPACTION_CIRCUIT_BREAKER_SKIP_MESSAGE)).toBe(
      'unknown',
    );
  });
});
