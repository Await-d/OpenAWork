import { describe, expect, it } from 'vitest';
import {
  classifyCompactionFailureMessage,
  COMPACTION_CIRCUIT_BREAKER_SKIP_MESSAGE,
  isCompactionCircuitBreakerSkip,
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
