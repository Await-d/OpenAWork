/**
 * OpenAI Chat **流内错误体**的响应侧宽容度。
 *
 * 回归背景（真实端点）：上游把连接中断上报成流内 error 帧
 * `{"error":{"message":"上游在返回完整响应前关闭了流式连接，请重试","type":"upstream_error","code":502}}`。
 * `code` 是**数字**时整帧被判非法，`step()` 走不到 `event.error` 分支，用户看到的是
 * `Invalid custom/openai-compatible-chat stream event: {...}` —— 上游原话被埋在一段
 * 转义过的 JSON 里，既不可读也没有错误语义。
 */

import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'vitest';
import * as Chat from '../openai-chat.js';
import { LLMEvent, LLMRequest } from '../../schema/index.js';

const decode = Schema.decodeUnknownSync(Chat.protocol.stream.event);

const makeRequest = () =>
  new LLMRequest({
    model: Chat.route.model({ id: 'gpt-4.1' }),
    system: [],
    messages: [],
    tools: [],
  });

const runFrames = async (frames: ReadonlyArray<unknown>) => {
  let state = Chat.protocol.stream.initial(makeRequest());
  const events: LLMEvent[] = [];
  for (const frame of frames) {
    const [next, emitted] = await Effect.runPromise(
      Chat.protocol.stream.step(state, decode(JSON.stringify(frame))),
    );
    state = next;
    events.push(...emitted);
  }
  return events;
};

describe('OpenAI Chat 流内错误体兼容', () => {
  it('读取缓存命中与缓存写入 usage 字段', async () => {
    const request = makeRequest();
    const [state] = await Effect.runPromise(
      Chat.protocol.stream.step(
        Chat.protocol.stream.initial(request),
        decode(
          JSON.stringify({
            choices: [{ delta: {}, finish_reason: 'stop' }],
            usage: {
              prompt_tokens: 1000,
              prompt_tokens_details: { cached_tokens: 700, cache_write_tokens: 100 },
              completion_tokens: 100,
              completion_tokens_details: { reasoning_tokens: 40 },
              total_tokens: 1100,
            },
          }),
        ),
      ),
    );
    const events = await Effect.runPromise(Chat.protocol.stream.onHalt!(state));
    const finish = events.find(LLMEvent.is.finish);
    expect(finish?.usage).toMatchObject({
      inputTokens: 1000,
      nonCachedInputTokens: 200,
      cacheReadInputTokens: 700,
      cacheWriteInputTokens: 100,
      outputTokens: 100,
      reasoningTokens: 40,
      totalTokens: 1100,
    });
  });

  it('数字 code 不让整帧非法，并映射为带原话的 provider-error', async () => {
    const events = await runFrames([
      {
        error: {
          message: '上游在返回完整响应前关闭了流式连接，请重试',
          type: 'upstream_error',
          code: 502,
        },
      },
    ]);

    const error = events.find(LLMEvent.is.providerError);
    expect(error?.message).toContain('上游在返回完整响应前关闭了流式连接，请重试');
    expect(error?.message).toContain('502');
    expect(error?.retryable).toBe(true);
  });

  it('字符串 code 的既有标签格式不变', async () => {
    const events = await runFrames([
      { error: { code: 'rate_limit_exceeded', message: 'slow down' } },
    ]);

    const error = events.find(LLMEvent.is.providerError);
    expect(error?.message).toBe('rate_limit_exceeded: slow down');
    expect(error?.retryable).toBe(true);
  });

  it('数字 504 code 映射为可重试的 provider-error', async () => {
    const events = await runFrames([
      {
        error: {
          code: 504,
          message: '上游流式响应长时间无数据返回，已终止本次请求',
        },
      },
    ]);

    const error = events.find(LLMEvent.is.providerError);
    expect(error?.message).toBe('504: 上游流式响应长时间无数据返回，已终止本次请求');
    expect(error?.retryable).toBe(true);
  });
});
