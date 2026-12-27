import { describe, expect, it } from 'vitest';
import {
  DEFAULT_UPSTREAM_STREAM_MAX_RETRIES,
  extractUpstreamTextDelta,
  inlineFailureFromUpstreamEvent,
  isTerminalUpstreamEvent,
  isToolActivityUpstreamEvent,
  isToolInputUpstreamEvent,
  isVisibleUpstreamEvent,
  MAX_UPSTREAM_STREAM_MAX_RETRIES,
  NO_VISIBLE_OUTPUT_EXTRA_RETRIES,
  normalizeUpstreamStreamMaxRetries,
} from '../../v2-runtime/upstream/stream-retry-policy.js';
import {
  MAX_UPSTREAM_RETRY_MAX_RETRIES,
  upstreamRetryMaxRetriesSchema,
} from '../../provider/upstream-retry-policy.js';

/**
 * 这两个判据共同决定「一次上游失败要不要自动重试」，改动会直接影响
 * 「用户看到重复内容」与「错误一次都不重试」两类现场缺陷，因此单独锁住：
 *
 * - `isVisibleUpstreamEvent`：只有真的会渲染出内容的事件才算「已产出」；
 * - `inlineFailureFromUpstreamEvent`：流内 `provider-error` 除确定性失败
 *   （上下文溢出 / 内容策略 / 认证 / 配额 / 4xx 前缀）外一律转成可重试失败。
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

  it('确定性失败（上下文溢出）即使 retryable=false 也保持原路径', () => {
    expect(
      inlineFailureFromUpstreamEvent({
        type: 'provider-error',
        message: 'context_length_exceeded',
        retryable: false,
      }),
    ).toBeUndefined();
  });

  it('放开更多：retryable=false 的 504 / 超时 / 未知瞬时错误也转成可重试失败', () => {
    for (const message of [
      '504: 上游流式响应长时间无数据返回，已终止本次请求',
      'upstream stream timed out',
      'something odd happened on the relay',
    ]) {
      const failure = inlineFailureFromUpstreamEvent({
        type: 'provider-error',
        message,
        retryable: false,
      });
      expect(failure).toBeDefined();
      expect(failure?.retryable).toBe(true);
      expect(failure?.message).toContain(message);
    }
  });

  it('确定性失败（内容策略 / 认证 / 配额 / 4xx 前缀）不重试', () => {
    for (const message of [
      'content policy violation',
      'invalid api key',
      'insufficient_quota',
      '400: bad request',
      '401: unauthorized',
    ]) {
      expect(
        inlineFailureFromUpstreamEvent({
          type: 'provider-error',
          message,
          retryable: false,
        }),
      ).toBeUndefined();
    }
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

describe('isToolActivityUpstreamEvent', () => {
  it('把工具调用相关事件判为不可续写（出现即不重试）', () => {
    for (const type of [
      'tool-input-start',
      'tool-input-delta',
      'tool-call',
      'tool-result',
      'tool-error',
      'tool-input-error',
    ]) {
      expect(isToolActivityUpstreamEvent({ type })).toBe(true);
    }
  });

  it('文本 / 思考增量与边界事件不算工具调用活动', () => {
    for (const type of [
      'text-delta',
      'reasoning-delta',
      'step-start',
      'finish',
      'provider-error',
    ]) {
      expect(isToolActivityUpstreamEvent({ type })).toBe(false);
    }
    expect(isToolActivityUpstreamEvent(null)).toBe(false);
    expect(isToolActivityUpstreamEvent('tool-call')).toBe(false);
  });
});

describe('isToolInputUpstreamEvent', () => {
  it('把尚未定稿的工具入参事件（start / delta / end）判为可缓冲丢弃', () => {
    for (const type of ['tool-input-start', 'tool-input-delta', 'tool-input-end']) {
      expect(isToolInputUpstreamEvent({ type })).toBe(true);
    }
  });

  it('已定稿的 tool-call 与其它事件不属于未定稿入参', () => {
    for (const type of ['tool-call', 'tool-result', 'tool-error', 'text-delta', 'finish']) {
      expect(isToolInputUpstreamEvent({ type })).toBe(false);
    }
    expect(isToolInputUpstreamEvent(null)).toBe(false);
    expect(isToolInputUpstreamEvent('tool-input-delta')).toBe(false);
  });
});

describe('extractUpstreamTextDelta', () => {
  it('只取 text-delta 的文本（续写上下文只包含用户已看到的正文）', () => {
    expect(extractUpstreamTextDelta({ type: 'text-delta', text: '前半段' })).toBe('前半段');
    expect(extractUpstreamTextDelta({ type: 'reasoning-delta', text: '思考' })).toBeUndefined();
    expect(extractUpstreamTextDelta({ type: 'tool-input-delta', text: '{"a"' })).toBeUndefined();
    expect(extractUpstreamTextDelta({ type: 'text-delta' })).toBeUndefined();
    expect(extractUpstreamTextDelta(null)).toBeUndefined();
  });
});

describe('isTerminalUpstreamEvent', () => {
  it('只有 finish 是终止事件（收到后不再重试）', () => {
    expect(isTerminalUpstreamEvent({ type: 'finish' })).toBe(true);
    expect(isTerminalUpstreamEvent({ type: 'step-finish' })).toBe(false);
    expect(isTerminalUpstreamEvent({ type: 'text-delta', text: 'x' })).toBe(false);
    expect(isTerminalUpstreamEvent(null)).toBe(false);
  });
});

describe('NO_VISIBLE_OUTPUT_EXTRA_RETRIES', () => {
  it('零可见输出时至少多给一次重试（「用户没看到内容不该被打断」的产品保证）', () => {
    expect(NO_VISIBLE_OUTPUT_EXTRA_RETRIES).toBeGreaterThanOrEqual(1);
  });
});

describe('自动重试次数上限', () => {
  it('默认 5 次、上限 10 次，且与设置项 schema 同源', () => {
    expect(DEFAULT_UPSTREAM_STREAM_MAX_RETRIES).toBe(5);
    expect(MAX_UPSTREAM_STREAM_MAX_RETRIES).toBe(10);
    expect(MAX_UPSTREAM_RETRY_MAX_RETRIES).toBe(10);
    expect(normalizeUpstreamStreamMaxRetries(undefined)).toBe(5);
    expect(normalizeUpstreamStreamMaxRetries(99)).toBe(10);
    expect(normalizeUpstreamStreamMaxRetries(0)).toBe(0);
    expect(upstreamRetryMaxRetriesSchema.parse(10)).toBe(10);
    expect(upstreamRetryMaxRetriesSchema.safeParse(11).success).toBe(false);
  });
});
