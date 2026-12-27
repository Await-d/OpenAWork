import { Effect, Stream } from 'effect';
import * as OpenCodeLLM from '@openAwork/opencode-llm';
import * as OpenAI from '@openAwork/opencode-llm/providers/openai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  UPSTREAM_STREAM_CONTINUATION_PROMPT,
  runUpstreamStream,
} from '../../v2-runtime/upstream/stream-runner.js';

const model = OpenAI.chat('test-model');

const collect = async <A>(stream: Stream.Stream<A, never>) => {
  const chunks = await Effect.runPromise(Stream.runCollect(stream));
  return Array.from(chunks);
};

const messageTexts = (request: OpenCodeLLM.LLMRequest | undefined) =>
  (request?.messages ?? []).map((message) => ({
    role: message.role,
    text: message.content
      .map((part) => (part.type === 'text' && 'text' in part ? part.text : ''))
      .join(''),
  }));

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

  it('已输出正文后遇到可重试断流：带续写上下文重跑，已输出正文只出现一遍', async () => {
    vi.useFakeTimers();
    const upstreamError = new OpenCodeLLM.LLMError({
      module: 'ProviderShared',
      method: 'stream',
      reason: new OpenCodeLLM.TransportReason({
        _tag: 'Transport',
        message:
          'Failed to read custom/openai-compatible-chat stream: HTTP 响应流读取失败 (ECONNRESET)',
        kind: 'ECONNRESET',
      }),
    });
    const requests: OpenCodeLLM.LLMRequest[] = [];
    let attempts = 0;
    const streamSpy = vi.spyOn(OpenCodeLLM.LLMClient, 'stream').mockImplementation((request) => {
      requests.push(request);
      attempts += 1;
      if (attempts === 1) {
        return Stream.concat(
          Stream.make(OpenCodeLLM.LLMEvent.textDelta({ id: 'text-1', text: '前半段' })),
          Stream.fail(upstreamError),
        );
      }
      return Stream.fromIterable([
        OpenCodeLLM.LLMEvent.textDelta({ id: 'text-2', text: '后半段' }),
        OpenCodeLLM.LLMEvent.finish({ reason: { normalized: 'stop' } }),
      ]);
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

    const chunks = await pending;
    expect(chunks.some((chunk) => chunk.type === 'error')).toBe(false);
    expect(chunks.map((chunk) => (chunk.type === 'text_delta' ? chunk.delta : '')).join('')).toBe(
      '前半段后半段',
    );

    expect(requests).toHaveLength(2);
    expect(messageTexts(requests[0]).map((message) => message.role)).toEqual(['user']);
    const retryMessages = messageTexts(requests[1]);
    expect(retryMessages.map((message) => message.role)).toEqual(['user', 'assistant', 'user']);
    expect(retryMessages[1]?.text).toBe('前半段');
    expect(retryMessages[2]?.text).toBe(UPSTREAM_STREAM_CONTINUATION_PROMPT);
  });

  it('已输出正文后工具入参只流了一半再断流：丢弃半截入参后照常续写重试', async () => {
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
    const requests: OpenCodeLLM.LLMRequest[] = [];
    let attempts = 0;
    const streamSpy = vi.spyOn(OpenCodeLLM.LLMClient, 'stream').mockImplementation((request) => {
      requests.push(request);
      attempts += 1;
      if (attempts === 1) {
        return Stream.concat(
          Stream.fromIterable([
            OpenCodeLLM.LLMEvent.textDelta({ id: 'text-1', text: 'partial' }),
            OpenCodeLLM.LLMEvent.toolInputStart({ id: 'call-1', name: 'bash' }),
            OpenCodeLLM.LLMEvent.toolInputDelta({ id: 'call-1', name: 'bash', text: '{"cmd":' }),
          ]),
          Stream.fail(upstreamError),
        );
      }
      return Stream.fromIterable([
        OpenCodeLLM.LLMEvent.textDelta({ id: 'text-2', text: ' continued' }),
        OpenCodeLLM.LLMEvent.toolInputStart({ id: 'call-2', name: 'bash' }),
        OpenCodeLLM.LLMEvent.toolInputDelta({ id: 'call-2', name: 'bash', text: '{"cmd":"ls"}' }),
        OpenCodeLLM.LLMEvent.toolInputEnd({ id: 'call-2', name: 'bash' }),
        OpenCodeLLM.LLMEvent.toolCall({ id: 'call-2', name: 'bash', input: { cmd: 'ls' } }),
        OpenCodeLLM.LLMEvent.finish({ reason: { normalized: 'tool-calls' } }),
      ]);
    });

    const pending = collect(
      runUpstreamStream({
        model,
        messages: [OpenCodeLLM.Message.user('q')],
        idleTimeoutMs: 0,
        maxRetries: 2,
      }),
    );

    await vi.advanceTimersByTimeAsync(5_000);
    const chunks = await pending;

    expect(streamSpy).toHaveBeenCalledTimes(2);
    expect(chunks.some((chunk) => chunk.type === 'error')).toBe(false);
    // 失败尝试里半截的工具入参不得流给下游（否则会留下幽灵工具调用 / 被误执行）。
    expect(
      chunks.some((chunk) => chunk.type === 'tool_call_delta' && chunk.toolCallId === 'call-1'),
    ).toBe(false);
    // 重试成功后的完整工具调用照常下发。
    expect(
      chunks.some((chunk) => chunk.type === 'tool_call_delta' && chunk.toolCallId === 'call-2'),
    ).toBe(true);
    // 已输出正文走续写重试。
    const retryMessages = messageTexts(requests[1]);
    expect(retryMessages.map((message) => message.role)).toEqual(['user', 'assistant', 'user']);
    expect(retryMessages[1]?.text).toBe('partial');
    expect(retryMessages[2]?.text).toBe(UPSTREAM_STREAM_CONTINUATION_PROMPT);
  });

  it('只收到 tool-input-start 就断流：丢弃半截入参后重试（不留幽灵工具调用）', async () => {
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
      if (attempts === 1) {
        return Stream.concat(
          Stream.make(OpenCodeLLM.LLMEvent.toolInputStart({ id: 'call-1', name: 'bash' })),
          Stream.fail(upstreamError),
        );
      }
      return Stream.fromIterable([
        OpenCodeLLM.LLMEvent.toolInputStart({ id: 'call-2', name: 'bash' }),
        OpenCodeLLM.LLMEvent.toolInputDelta({ id: 'call-2', name: 'bash', text: '{"cmd":"ls"}' }),
        OpenCodeLLM.LLMEvent.toolCall({ id: 'call-2', name: 'bash', input: { cmd: 'ls' } }),
        OpenCodeLLM.LLMEvent.finish({ reason: { normalized: 'tool-calls' } }),
      ]);
    });

    const pending = collect(
      runUpstreamStream({
        model,
        messages: [OpenCodeLLM.Message.user('q')],
        idleTimeoutMs: 0,
        maxRetries: 2,
      }),
    );

    await vi.advanceTimersByTimeAsync(5_000);
    const chunks = await pending;

    expect(streamSpy).toHaveBeenCalledTimes(2);
    expect(chunks.some((chunk) => chunk.type === 'error')).toBe(false);
    expect(
      chunks.some((chunk) => chunk.type === 'tool_call_delta' && chunk.toolCallId === 'call-1'),
    ).toBe(false);
    expect(
      chunks.some((chunk) => chunk.type === 'tool_call_delta' && chunk.toolCallId === 'call-2'),
    ).toBe(true);
  });

  it('tool-call 已定稿后再断流：不重试（已流出的工具调用不能重复下发）', async () => {
    const upstreamError = new OpenCodeLLM.LLMError({
      module: 'test',
      method: 'stream',
      reason: new OpenCodeLLM.ProviderInternalReason({
        _tag: 'ProviderInternal',
        message: 'temporary provider failure',
        status: 503,
      }),
    });
    const streamSpy = vi.spyOn(OpenCodeLLM.LLMClient, 'stream').mockReturnValue(
      Stream.concat(
        Stream.fromIterable([
          OpenCodeLLM.LLMEvent.toolInputStart({ id: 'call-1', name: 'bash' }),
          OpenCodeLLM.LLMEvent.toolInputDelta({
            id: 'call-1',
            name: 'bash',
            text: '{"cmd":"ls"}',
          }),
          OpenCodeLLM.LLMEvent.toolInputEnd({ id: 'call-1', name: 'bash' }),
          OpenCodeLLM.LLMEvent.toolCall({ id: 'call-1', name: 'bash', input: { cmd: 'ls' } }),
        ]),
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
    expect(chunks.some((chunk) => chunk.type === 'error')).toBe(true);
    expect(
      chunks.some((chunk) => chunk.type === 'tool_call_delta' && chunk.toolCallId === 'call-1'),
    ).toBe(true);
  });

  it('只输出思考后断流：没有可续写正文，按原请求重试', async () => {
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
    const requests: OpenCodeLLM.LLMRequest[] = [];
    let attempts = 0;
    const streamSpy = vi.spyOn(OpenCodeLLM.LLMClient, 'stream').mockImplementation((request) => {
      requests.push(request);
      attempts += 1;
      if (attempts === 1) {
        return Stream.concat(
          Stream.make(OpenCodeLLM.LLMEvent.reasoningDelta({ id: 'reason-1', text: '思考中' })),
          Stream.fail(upstreamError),
        );
      }
      return Stream.fromIterable([
        OpenCodeLLM.LLMEvent.textDelta({ id: 'text-1', text: 'answer' }),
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
    expect(messageTexts(requests[1]).map((message) => message.role)).toEqual(['user']);
  });

  it('已输出正文后流内 provider-error（可重试）同样续写重跑', async () => {
    vi.useFakeTimers();
    const requests: OpenCodeLLM.LLMRequest[] = [];
    let attempts = 0;
    const streamSpy = vi.spyOn(OpenCodeLLM.LLMClient, 'stream').mockImplementation((request) => {
      requests.push(request);
      attempts += 1;
      if (attempts === 1) {
        return Stream.fromIterable([
          OpenCodeLLM.LLMEvent.textDelta({ id: 'text-1', text: 'part' }),
          OpenCodeLLM.LLMEvent.providerError({
            message: '504: 上游流式响应长时间无数据返回，已终止本次请求',
            retryable: false,
          }),
        ]);
      }
      return Stream.fromIterable([
        OpenCodeLLM.LLMEvent.textDelta({ id: 'text-2', text: ' rest' }),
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
    expect(chunks.map((chunk) => (chunk.type === 'text_delta' ? chunk.delta : '')).join('')).toBe(
      'part rest',
    );
    expect(messageTexts(requests[1])[1]?.text).toBe('part');
  });

  it('续写重试受 maxRetries 预算限制：耗尽后落终态错误', async () => {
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
      return Stream.concat(
        Stream.make(
          OpenCodeLLM.LLMEvent.textDelta({ id: `text-${attempts}`, text: `chunk-${attempts}` }),
        ),
        Stream.fail(upstreamError),
      );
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
    await vi.advanceTimersByTimeAsync(5_000);
    expect(streamSpy).toHaveBeenCalledTimes(2);

    const chunks = await pending;
    expect(chunks.some((chunk) => chunk.type === 'error' && chunk.code === 'MODEL_ERROR')).toBe(
      true,
    );
  });

  it('收到 finish 终止事件之后的断流不重试', async () => {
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
          Stream.make(OpenCodeLLM.LLMEvent.finish({ reason: { normalized: 'stop' } })),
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
    expect(chunks.some((chunk) => chunk.type === 'done')).toBe(true);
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

  it('maxRetries = 0 时显式关闭自动重试（零可见输出也不重试）', async () => {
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
      .mockReturnValue(Stream.fail(upstreamError));

    const chunks = await collect(
      runUpstreamStream({
        model,
        messages: [OpenCodeLLM.Message.user('q')],
        idleTimeoutMs: 0,
        maxRetries: 0,
      }),
    );

    expect(streamSpy).toHaveBeenCalledTimes(1);
    expect(chunks.some((chunk) => chunk.type === 'error')).toBe(true);
  });
});
