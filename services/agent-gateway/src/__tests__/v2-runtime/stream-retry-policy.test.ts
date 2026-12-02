import { describe, expect, it } from 'vitest';
import {
  inlineFailureFromUpstreamEvent,
  isVisibleUpstreamEvent,
  NO_VISIBLE_OUTPUT_EXTRA_RETRIES,
} from '../../v2-runtime/upstream/stream-retry-policy.js';

/**
 * 这两个判据共同决定「一次上游失败要不要自动重试」，改动会直接影响
 * 「用户看到重复内容」与「错误一次都不重试」两类现场缺陷，因此单独锁住：
 *
 * - `isVisibleUpstreamEvent`：只有真的会渲染出内容的事件才算「已产出」；
 * - `inlineFailureFromUpstreamEvent`：流内 `provider-error` 只在自报可重试时
 *   转成失败（否则会破坏上下文溢出 / 内容策略等确定性错误的判定）。
 */
describe('isVisibleUpstreamEvent', () => {
  it('把真正会渲染出内容的事件判为可见', () => {
    for (const type of [
      'text-delta',
      'reasoning-delta',
      'tool-input-delta',
      'tool-call',
      'tool-result',
      'tool-error',
      'tool-input-error',
    ]) {
      expect(isVisibleUpstreamEvent({ type })).toBe(true);
    }
  });

  it('边界与心跳事件不算可见内容（否则「连上就断」永远不会重试）', () => {
    for (const type of [
      'step-start',
      'text-start',
      'text-end',
      'reasoning-start',
      'reasoning-end',
      'tool-input-start',
      'tool-input-end',
      'step-finish',
      'finish',
      'provider-error',
    ]) {
      expect(isVisibleUpstreamEvent({ type })).toBe(false);
    }
  });

  it('非对象与未知事件按不可见处理', () => {
    expect(isVisibleUpstreamEvent(null)).toBe(false);
    expect(isVisibleUpstreamEvent('text-delta')).toBe(false);
    expect(isVisibleUpstreamEvent({})).toBe(false);
    expect(isVisibleUpstreamEvent({ type: 'brand-new-upstream-event' })).toBe(false);
  });
});

describe('inlineFailureFromUpstreamEvent', () => {
  it('自报可重试的 provider-error 转成可重试的 LLMError', () => {
    const failure = inlineFailureFromUpstreamEvent({
      type: 'provider-error',
      message: '网络波动请继续任务',
      retryable: true,
    });

    expect(failure).toBeDefined();
    expect(failure?.retryable).toBe(true);
    expect(failure?.message).toContain('网络波动请继续任务');
  });

  it('自报不可重试的 provider-error 保持原路径', () => {
    expect(
      inlineFailureFromUpstreamEvent({
        type: 'provider-error',
        message: 'context_length_exceeded',
        retryable: false,
      }),
    ).toBeUndefined();
  });

  it('未标 retryable 时按消息分类：过载可重试、上下文溢出不可重试', () => {
    expect(
      inlineFailureFromUpstreamEvent({
        type: 'provider-error',
        message: 'upstream is overloaded, please retry',
      }),
    ).toBeDefined();

    expect(
      inlineFailureFromUpstreamEvent({
        type: 'provider-error',
        message: 'context_length_exceeded',
      }),
    ).toBeUndefined();
  });

  it('非 provider-error 事件一律不转换', () => {
    expect(inlineFailureFromUpstreamEvent({ type: 'text-delta', text: 'hello' })).toBeUndefined();
    expect(inlineFailureFromUpstreamEvent(null)).toBeUndefined();
    expect(inlineFailureFromUpstreamEvent('provider-error')).toBeUndefined();
  });
});

describe('NO_VISIBLE_OUTPUT_EXTRA_RETRIES', () => {
  it('零可见输出时至少多给一次重试（「用户没看到内容不该被打断」的产品保证）', () => {
    expect(NO_VISIBLE_OUTPUT_EXTRA_RETRIES).toBeGreaterThanOrEqual(1);
  });
});
