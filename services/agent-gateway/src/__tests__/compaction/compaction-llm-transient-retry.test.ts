/**
 * 压缩调用的瞬时错误重试。
 *
 * 压缩调用关闭上游 runner 的重试，由压缩层在自己的总预算内决定是否重试。
 * 压缩层此前只对 PTL 重试一次 —— 429 / 5xx / 连接阶段失败这类**最常见**
 * 的瞬时失败一律当场记一次失败并进入 30s 冷却，用户看到「自动压缩未完成」。
 *
 * 本文件锁定三条行为：
 * 1. 可重试的瞬时错误（429 / 5xx / 连接阶段 / 限流文案）做有界指数退避重试；
 * 2. 非瞬时错误（普通报错）不重试，保持一次调用即失败；
 * 3. 退避等待期间用户取消必须立刻中断，不发起下一次调用。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect, Stream } from 'effect';
import type { ModelRouteConfig } from '../../provider/model-router.js';
import type * as UpstreamModule from '../../v2-runtime/upstream/index.js';

const mocks = vi.hoisted(() => ({
  runUpstreamStream: vi.fn<typeof UpstreamModule.runUpstreamStream>(),
}));

vi.mock('../../v2-runtime/upstream/index.js', async (orig) => ({
  ...(await orig<typeof UpstreamModule>()),
  runUpstreamStream: mocks.runUpstreamStream,
}));

import { callCompactionLlm } from '../../compaction/compaction-llm.js';
import { createCompactionRequestPrefix } from '../../compaction/compaction-request-prefix.js';
import { createMessagePrefixFingerprints } from '../../routes/stream-model-request.js';

function nativePrefix() {
  const messages = [
    { role: 'user' as const, content: [{ type: 'text' as const, text: 'history' }] },
  ];
  return {
    ...createCompactionRequestPrefix({
      route,
      system: [],
      tools: undefined,
      thinking: undefined,
      firstHistoryMessageId: 'message-1',
      messageFingerprints: createMessagePrefixFingerprints(messages),
    }),
    messages,
  };
}

const route: ModelRouteConfig = {
  model: 'test-model',
  apiKey: 'test-key',
  apiBaseUrl: 'https://example.test/v1',
  providerType: 'openai',
  upstreamProtocol: 'chat_completions',
  contextWindow: 128_000,
  maxTokens: 2_000,
  temperature: 0,
  requestOverrides: {},
  supportsThinking: false,
};

const conversationMessages = [{ role: 'user' as const, content: 'history' }];

function succeed(text: string) {
  return Stream.make<UpstreamModule.RunUpstreamStreamEvent[]>(
    { type: 'text_delta', delta: text },
    { type: 'done', stopReason: 'end_turn' },
  );
}

function errorEvent(message: string): UpstreamModule.RunUpstreamStreamEvent {
  return { type: 'error', code: 'UPSTREAM_ERROR', message };
}

function fail(error: Error) {
  return (input: UpstreamModule.RunUpstreamStreamInput) =>
    Stream.fromEffect(
      Effect.sync(() => {
        input.onFailure?.(error);
        return errorEvent(error.message);
      }),
    );
}

describe('compaction LLM transient retry', () => {
  beforeEach(() => {
    mocks.runUpstreamStream.mockReset();
    vi.useFakeTimers();
    vi.stubEnv('OPENAWORK_COMPACTION_RETRY_BASE_MS', '1');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it('retries a transient native-prefix failure without changing the cached request', async () => {
    mocks.runUpstreamStream
      .mockImplementationOnce(fail(Object.assign(new Error('busy'), { status: 503 })))
      .mockReturnValueOnce(succeed('recovered'));
    const result = expect(
      callCompactionLlm({ conversationMessages, route, nativePrefix: nativePrefix() }),
    ).resolves.toMatchObject({ summary: 'recovered' });
    await Promise.all([result, vi.advanceTimersByTimeAsync(50)]);
    const [first, retry] = mocks.runUpstreamStream.mock.calls;
    expect(retry?.[0].includeToolDeclarations).toBe(true);
    expect(retry?.[0].messages).toEqual(first?.[0].messages);
  });

  it('falls back to a tool-free request when a cached prefix elicits a tool call', async () => {
    mocks.runUpstreamStream
      .mockReturnValueOnce(
        Stream.make<UpstreamModule.RunUpstreamStreamEvent[]>({
          type: 'done',
          stopReason: 'tool_use',
        }),
      )
      .mockReturnValueOnce(succeed('reconstructed'));
    await expect(
      callCompactionLlm({ conversationMessages, route, nativePrefix: nativePrefix() }),
    ).resolves.toMatchObject({ summary: 'reconstructed' });
    expect(mocks.runUpstreamStream.mock.calls[1]?.[0].includeToolDeclarations).toBe(false);
  });

  it('preserves retryable and retryAfterMs on the original error', async () => {
    const upstreamError = Object.assign(new Error('upstream busy'), {
      retryable: true,
      retryAfterMs: 40,
    });
    mocks.runUpstreamStream
      .mockImplementationOnce(fail(upstreamError))
      .mockReturnValueOnce(succeed('summary-after-retry'));

    const settled = callCompactionLlm({ conversationMessages, route }).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    await vi.advanceTimersByTimeAsync(39);
    expect(mocks.runUpstreamStream).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    const result = await settled;
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.summary).toBe('summary-after-retry');
    expect(mocks.runUpstreamStream).toHaveBeenCalledTimes(2);
  });

  it('retries an HTTP 503-shaped error twice and then gives up', async () => {
    const upstreamError = Object.assign(new Error('upstream exploded'), { status: 503 });
    mocks.runUpstreamStream.mockImplementation(fail(upstreamError));

    const settled = callCompactionLlm({ conversationMessages, route }).then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    await vi.advanceTimersByTimeAsync(200);
    const result = await settled;
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe(upstreamError);
    expect(mocks.runUpstreamStream).toHaveBeenCalledTimes(3);
  });

  it('retries a bare rate-limit message from a relay without structured status', async () => {
    mocks.runUpstreamStream
      .mockReturnValueOnce(Stream.make(errorEvent('Too Many Requests')))
      .mockReturnValueOnce(succeed('summary-ok'));

    const settled = callCompactionLlm({ conversationMessages, route }).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    await vi.advanceTimersByTimeAsync(50);
    const result = await settled;
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.summary).toBe('summary-ok');
    expect(mocks.runUpstreamStream).toHaveBeenCalledTimes(2);
  });

  it('does not retry a non-transient failure', async () => {
    mocks.runUpstreamStream.mockImplementation(fail(new Error('network failure')));

    const settled = callCompactionLlm({ conversationMessages, route }).then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    await vi.advanceTimersByTimeAsync(200);
    const result = await settled;
    expect(result.ok).toBe(false);
    if (!result.ok) expect((result.error as Error).message).toBe('network failure');
    expect(mocks.runUpstreamStream).toHaveBeenCalledTimes(1);
  });

  it('cancels during backoff without starting another upstream call', async () => {
    const controller = new AbortController();
    mocks.runUpstreamStream.mockImplementation(
      fail(Object.assign(new Error('upstream busy'), { retryable: true })),
    );

    const settled = callCompactionLlm({
      conversationMessages,
      route,
      signal: controller.signal,
    }).then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await vi.advanceTimersByTimeAsync(100);
    const result = await settled;
    expect(result.ok).toBe(false);
    if (!result.ok) expect((result.error as Error).name).toBe('AbortError');
    expect(mocks.runUpstreamStream).toHaveBeenCalledTimes(1);
  });
});
