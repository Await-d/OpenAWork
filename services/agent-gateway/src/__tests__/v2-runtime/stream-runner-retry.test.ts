import { Effect, Stream } from 'effect';
import * as OpenCodeLLM from '@openAwork/opencode-llm';
import * as OpenAI from '@openAwork/opencode-llm/providers/openai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runUpstreamStream } from '../../v2-runtime/upstream/stream-runner.js';

const model = OpenAI.chat('test-model');

const collect = async <A>(stream: Stream.Stream<A, never>) => {
  const chunks = await Effect.runPromise(Stream.runCollect(stream));
  return Array.from(chunks);
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('runUpstreamStream retry policy', () => {
  it('retries transient upstream stream failures with a fixed interval', async () => {
    vi.useFakeTimers();
    const upstreamError = new OpenCodeLLM.LLMError({
      module: 'test',
      method: 'stream',
      reason: new OpenCodeLLM.ProviderInternalReason({
        _tag: 'ProviderInternal',
        message: 'temporary provider failure',
        status: 503,
      }),
    });
    let attempts = 0;
    const streamSpy = vi.spyOn(OpenCodeLLM.LLMClient, 'stream').mockImplementation(() => {
      attempts += 1;
      if (attempts < 3) return Stream.fail(upstreamError);
      return Stream.fromIterable([OpenCodeLLM.LLMEvent.finish({ reason: { normalized: 'stop' } })]);
    });

    const pending = collect(
      runUpstreamStream({
        model,
        messages: [OpenCodeLLM.Message.user('q')],
        idleTimeoutMs: 0,
        maxRetries: 2,
      }),
    );

    await vi.advanceTimersByTimeAsync(0);
    expect(streamSpy).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(streamSpy).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(streamSpy).toHaveBeenCalledTimes(2);
    // 固定间隔：第二次重试同样只等 5s，而不是指数退避的 10s。
    await vi.advanceTimersByTimeAsync(4_999);
    expect(streamSpy).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(streamSpy).toHaveBeenCalledTimes(3);
    await pending;
  });

  it('does not retry non-retryable upstream failures', async () => {
    vi.useFakeTimers();
    const upstreamError = new OpenCodeLLM.LLMError({
      module: 'test',
      method: 'stream',
      reason: new OpenCodeLLM.InvalidRequestReason({
        _tag: 'InvalidRequest',
        message: 'invalid request',
      }),
    });
    const streamSpy = vi
      .spyOn(OpenCodeLLM.LLMClient, 'stream')
      .mockReturnValue(Stream.fail(upstreamError));

    const chunks = await collect(
      runUpstreamStream({
        model,
        messages: [OpenCodeLLM.Message.user('q')],
        idleTimeoutMs: 0,
        maxRetries: 2,
      }),
    );

    expect(streamSpy).toHaveBeenCalledTimes(1);
    expect(chunks.some((chunk) => chunk.type === 'error')).toBe(true);
  });

  it('retries transport failures before any upstream event', async () => {
    vi.useFakeTimers();
    const upstreamError = new OpenCodeLLM.LLMError({
      module: 'test',
      method: 'stream',
      reason: new OpenCodeLLM.TransportReason({
        _tag: 'Transport',
        message: 'connection reset by peer',
      }),
    });
    let attempts = 0;
    const streamSpy = vi.spyOn(OpenCodeLLM.LLMClient, 'stream').mockImplementation(() => {
      attempts += 1;
      if (attempts === 1) return Stream.fail(upstreamError);
      return Stream.fromIterable([OpenCodeLLM.LLMEvent.finish({ reason: { normalized: 'stop' } })]);
    });

    const pending = collect(
      runUpstreamStream({
        model,
        messages: [OpenCodeLLM.Message.user('q')],
        idleTimeoutMs: 0,
        maxRetries: 1,
      }),
    );

    await vi.advanceTimersByTimeAsync(0);
    expect(streamSpy).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(streamSpy).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(streamSpy).toHaveBeenCalledTimes(2);
    await pending;
  });

  it('does not duplicate partial output after a later transient failure', async () => {
    vi.useFakeTimers();
    const upstreamError = new OpenCodeLLM.LLMError({
      module: 'test',
      method: 'stream',
      reason: new OpenCodeLLM.ProviderInternalReason({
        _tag: 'ProviderInternal',
        message: 'temporary provider failure',
        status: 503,
      }),
    });
    const streamSpy = vi
      .spyOn(OpenCodeLLM.LLMClient, 'stream')
      .mockReturnValue(
        Stream.concat(
          Stream.make(OpenCodeLLM.LLMEvent.textDelta({ id: 'text-1', text: 'partial' })),
          Stream.fail(upstreamError),
        ),
      );

    const chunks = await collect(
      runUpstreamStream({
        model,
        messages: [OpenCodeLLM.Message.user('q')],
        idleTimeoutMs: 0,
        maxRetries: 2,
      }),
    );

    expect(streamSpy).toHaveBeenCalledTimes(1);
    expect(
      chunks.filter((chunk) => chunk.type === 'text_delta' && chunk.delta === 'partial'),
    ).toHaveLength(1);
    expect(chunks.some((chunk) => chunk.type === 'error')).toBe(true);
  });

  it('只收到 step-start 边界事件就失败时仍要重试（用户一个字都没看到）', async () => {
    vi.useFakeTimers();
    const upstreamError = new OpenCodeLLM.LLMError({
      module: 'test',
      method: 'stream',
      reason: new OpenCodeLLM.ProviderInternalReason({
        _tag: 'ProviderInternal',
        message: 'Provider request failed with HTTP 504: 网络波动请继续任务',
        status: 504,
      }),
    });
    let attempts = 0;
    const streamSpy = vi.spyOn(OpenCodeLLM.LLMClient, 'stream').mockImplementation(() => {
      attempts += 1;
      if (attempts === 1) {
        // 「响应头 200 → 先发 step-start → 随即 504」是最典型的中转故障形态。
        return Stream.concat(
          Stream.make(OpenCodeLLM.LLMEvent.stepStart({ index: 0 })),
          Stream.fail(upstreamError),
        );
      }
      return Stream.fromIterable([
        OpenCodeLLM.LLMEvent.textDelta({ id: 'text-1', text: 'recovered' }),
        OpenCodeLLM.LLMEvent.finish({ reason: { normalized: 'stop' } }),
      ]);
    });

    const pending = collect(
      runUpstreamStream({
        model,
        messages: [OpenCodeLLM.Message.user('q')],
        idleTimeoutMs: 0,
        maxRetries: 1,
      }),
    );

    await vi.advanceTimersByTimeAsync(0);
    expect(streamSpy).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(streamSpy).toHaveBeenCalledTimes(2);

    const chunks = await pending;
    expect(chunks.some((chunk) => chunk.type === 'error')).toBe(false);
    expect(chunks.some((chunk) => chunk.type === 'text_delta' && chunk.delta === 'recovered')).toBe(
      true,
    );
  });

  it('流内自报可重试的 provider-error 会被重跑，而不是直接变成终态错误', async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const streamSpy = vi.spyOn(OpenCodeLLM.LLMClient, 'stream').mockImplementation(() => {
      attempts += 1;
      if (attempts === 1) {
        return Stream.fromIterable([
          OpenCodeLLM.LLMEvent.providerError({
            message: '网络波动请继续任务',
            retryable: true,
          }),
        ]);
      }
      return Stream.fromIterable([
        OpenCodeLLM.LLMEvent.textDelta({ id: 'text-1', text: 'ok' }),
        OpenCodeLLM.LLMEvent.finish({ reason: { normalized: 'stop' } }),
      ]);
    });

    const pending = collect(
      runUpstreamStream({
        model,
        messages: [OpenCodeLLM.Message.user('q')],
        idleTimeoutMs: 0,
        maxRetries: 1,
      }),
    );

    await vi.advanceTimersByTimeAsync(5_000);
    const chunks = await pending;

    expect(streamSpy).toHaveBeenCalledTimes(2);
    expect(chunks.some((chunk) => chunk.type === 'error')).toBe(false);
    expect(chunks.some((chunk) => chunk.type === 'text_delta' && chunk.delta === 'ok')).toBe(true);
  });

  it('流内明确不可重试的 provider-error 不重跑，保持原错误路径', async () => {
    vi.useFakeTimers();
    const streamSpy = vi.spyOn(OpenCodeLLM.LLMClient, 'stream').mockReturnValue(
      Stream.fromIterable([
        OpenCodeLLM.LLMEvent.providerError({
          message: 'context_length_exceeded',
          retryable: false,
        }),
      ]),
    );

    const chunks = await collect(
      runUpstreamStream({
        model,
        messages: [OpenCodeLLM.Message.user('q')],
        idleTimeoutMs: 0,
        maxRetries: 2,
      }),
    );

    expect(streamSpy).toHaveBeenCalledTimes(1);
    expect(chunks.some((chunk) => chunk.type === 'error')).toBe(true);
  });

  it('零可见输出时在基础次数之外再补一次韧性重试', async () => {
    vi.useFakeTimers();
    const upstreamError = new OpenCodeLLM.LLMError({
      module: 'test',
      method: 'stream',
      reason: new OpenCodeLLM.ProviderInternalReason({
        _tag: 'ProviderInternal',
        message: 'temporary provider failure',
        status: 503,
      }),
    });
    let attempts = 0;
    const streamSpy = vi.spyOn(OpenCodeLLM.LLMClient, 'stream').mockImplementation(() => {
      attempts += 1;
      // maxRetries = 1 ⇒ 基础 1 次 + 韧性 1 次 = 第 3 次才成功。
      if (attempts < 3) return Stream.fail(upstreamError);
      return Stream.fromIterable([OpenCodeLLM.LLMEvent.finish({ reason: { normalized: 'stop' } })]);
    });

    const pending = collect(
      runUpstreamStream({
        model,
        messages: [OpenCodeLLM.Message.user('q')],
        idleTimeoutMs: 0,
        maxRetries: 1,
      }),
    );

    await vi.advanceTimersByTimeAsync(0);
    expect(streamSpy).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(streamSpy).toHaveBeenCalledTimes(2);
    // 固定间隔：额外补的那一次也等 5s，而不是指数退避的 10s。
    await vi.advanceTimersByTimeAsync(5_000);
    expect(streamSpy).toHaveBeenCalledTimes(3);
    await pending;
  });

  it('流内 504 provider-error（协议默认 retryable:false）也会被重跑', async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const streamSpy = vi.spyOn(OpenCodeLLM.LLMClient, 'stream').mockImplementation(() => {
      attempts += 1;
      if (attempts === 1) {
        return Stream.fromIterable([
          OpenCodeLLM.LLMEvent.providerError({
            message: '504: 上游流式响应长时间无数据返回，已终止本次请求',
            retryable: false,
          }),
        ]);
      }
      return Stream.fromIterable([
        OpenCodeLLM.LLMEvent.textDelta({ id: 'text-1', text: 'recovered' }),
        OpenCodeLLM.LLMEvent.finish({ reason: { normalized: 'stop' } }),
      ]);
    });

    const pending = collect(
      runUpstreamStream({
        model,
        messages: [OpenCodeLLM.Message.user('q')],
        idleTimeoutMs: 0,
        maxRetries: 1,
      }),
    );

    await vi.advanceTimersByTimeAsync(5_000);
    const chunks = await pending;

    expect(streamSpy).toHaveBeenCalledTimes(2);
    expect(chunks.some((chunk) => chunk.type === 'error')).toBe(false);
    expect(chunks.some((chunk) => chunk.type === 'text_delta' && chunk.delta === 'recovered')).toBe(
      true,
    );
  });
});
