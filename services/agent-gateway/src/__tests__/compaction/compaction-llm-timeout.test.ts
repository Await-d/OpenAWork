/**
 * Robustness: `callCompactionLlm` must enforce a wall-clock deadline on
 * its upstream summary call.
 *
 * Compaction fires automatically on context pressure (often mid-turn).
 * Compaction owns a total deadline spanning preprocessing and PTL retry,
 * and settles independently of upstream interruption cooperation.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect, Stream } from 'effect';
import type { ModelRouteConfig } from '../../provider/model-router.js';
import type { UnifiedMessage } from '../../message/message-to-model-messages.js';
import type * as UpstreamModule from '../../v2-runtime/upstream/index.js';

const mocks = vi.hoisted(() => ({
  logGatewayWarn: vi.fn(),
  runUpstreamStream: vi.fn<typeof UpstreamModule.runUpstreamStream>(),
}));

vi.mock('../../v2-runtime/upstream/index.js', async (orig) => ({
  ...(await orig<typeof UpstreamModule>()),
  runUpstreamStream: mocks.runUpstreamStream,
}));

// 只替换 warn：中断留痕是本文件的被测行为之一，不能让它真打到 console。
vi.mock('../../infra/gateway-logger.js', async (orig) => ({
  ...((await orig()) as object),
  logGatewayWarn: mocks.logGatewayWarn,
}));

import { callCompactionLlm } from '../../compaction/compaction-llm.js';

function createRoute(overrides?: Partial<ModelRouteConfig>): ModelRouteConfig {
  return {
    model: overrides?.model ?? 'gpt-4o-mini',
    apiBaseUrl: overrides?.apiBaseUrl ?? 'https://api.openai.com/v1',
    apiKey: overrides?.apiKey ?? 'sk-test',
    maxTokens: overrides?.maxTokens ?? 1024,
    temperature: overrides?.temperature ?? 0,
    upstreamProtocol: overrides?.upstreamProtocol ?? 'chat_completions',
    requestOverrides: overrides?.requestOverrides ?? {},
    supportsThinking: overrides?.supportsThinking ?? false,
    providerType: overrides?.providerType ?? 'openai',
  };
}

const CONVERSATION: UnifiedMessage[] = [{ role: 'user', content: 'hello there' }];
const CHUNKED_CONVERSATION: UnifiedMessage[] = Array.from({ length: 3 }, () => ({
  role: 'user',
  content: 'x'.repeat(36_000),
}));
const CHUNKED_ROUTE = { ...createRoute(), contextWindow: 20_000 };
const HANGING_STREAM = Stream.fromEffect(Effect.never);

function summaryStream(text: string) {
  return Stream.make<UpstreamModule.RunUpstreamStreamEvent[]>(
    { type: 'text_delta', delta: text },
    { type: 'done', stopReason: 'end_turn' },
  );
}

function delayedChunkSummary(delayMs: number) {
  return (input: UpstreamModule.RunUpstreamStreamInput) =>
    Stream.unwrap(
      Effect.sleep(delayMs).pipe(
        Effect.map(() => {
          input.onFinish?.({
            finishReason: 'stop',
            usage: { inputTokens: 9_000, outputTokens: 200, totalTokens: undefined },
          });
          return summaryStream('chunk summary');
        }),
      ),
    );
}

function errorEvent(message: string): UpstreamModule.RunUpstreamStreamEvent {
  return { type: 'error', code: 'UPSTREAM_ERROR', message };
}

/**
 * 与 `compaction-llm.ts` 的默认单批预算一致。
 *
 * 这里显式镜像常量而不是导出它：测试要验证的是「默认值变了之后行为跟着变」，
 * 直接引用会让默认值改动时测试静默跟随（改错了也绿）。
 */
const DEFAULT_BATCH_TIMEOUT_MS = 120_000;
/** 与 `MAX_COMPACTION_LLM_TIMEOUT_MS` 一致。 */
const MAX_TOTAL_TIMEOUT_MS = 600_000;

describe('callCompactionLlm — wall-clock timeout', () => {
  beforeEach(() => {
    mocks.logGatewayWarn.mockReset();
    mocks.runUpstreamStream.mockReset();
    vi.stubEnv('OPENAWORK_COMPACTION_TIMEOUT_MS', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function observe(input: Parameters<typeof callCompactionLlm>[0]) {
    const state: { result?: Awaited<ReturnType<typeof callCompactionLlm>>; error?: unknown } = {};
    const done = callCompactionLlm(input).then(
      (result) => {
        state.result = result;
      },
      (error: unknown) => {
        state.error = error;
      },
    );
    return { state, done };
  }

  it.each(['resolve', 'reject'] as const)(
    'settles despite ignored abort and safely handles late %s',
    async (late) => {
      vi.useFakeTimers();
      let resolve!: (event: UpstreamModule.RunUpstreamStreamEvent) => void;
      let reject!: (error: Error) => void;
      const pending = new Promise<UpstreamModule.RunUpstreamStreamEvent>((yes, no) => {
        resolve = yes;
        reject = no;
      });
      mocks.runUpstreamStream.mockReturnValue(
        Stream.fromEffect(Effect.promise(() => pending).pipe(Effect.uninterruptible)),
      );
      const { state, done } = observe({ conversationMessages: CONVERSATION, route: createRoute() });
      await vi.advanceTimersByTimeAsync(DEFAULT_BATCH_TIMEOUT_MS);
      expect(state.error).toMatchObject({
        cancelReason: 'deadline',
        message: expect.stringContaining('compaction LLM timeout'),
      });
      expect(mocks.runUpstreamStream.mock.calls[0]?.[0].signal?.aborted).toBe(true);
      expect(mocks.runUpstreamStream).toHaveBeenCalledTimes(1);
      if (late === 'resolve') resolve({ type: 'text_delta', delta: 'late' });
      else reject(new Error('late rejection'));
      await vi.advanceTimersByTimeAsync(0);
      await done;
      expect(state.result).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('does not start upstream when already cancelled, even with a PTL-shaped reason', async () => {
    const controller = new AbortController();
    controller.abort(new Error('prompt is too long'));
    mocks.runUpstreamStream.mockReturnValue(summaryStream('ignored'));
    await expect(
      callCompactionLlm({
        conversationMessages: Array(8).fill(CONVERSATION[0]),
        route: createRoute(),
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(mocks.runUpstreamStream).not.toHaveBeenCalled();
  });

  it('settles caller cancellation during an uncooperative call and removes listeners', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const add = vi.spyOn(controller.signal, 'addEventListener');
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    mocks.runUpstreamStream.mockReturnValue(HANGING_STREAM);
    const { state, done } = observe({
      conversationMessages: Array(8).fill(CONVERSATION[0]),
      route: createRoute(),
      signal: controller.signal,
    });
    await vi.advanceTimersByTimeAsync(10);
    controller.abort('prompt is too long');
    await vi.advanceTimersByTimeAsync(0);
    expect(state.error).toMatchObject({ cancelReason: 'caller_aborted', name: 'AbortError' });
    expect(mocks.runUpstreamStream.mock.calls[0]?.[0].signal?.aborted).toBe(true);
    expect(mocks.runUpstreamStream).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledWith('abort', add.mock.calls[0]?.[1]);
    expect(vi.getTimerCount()).toBe(0);
    await done;
  });

  it('shares one deadline across the initial stream and PTL retry', async () => {
    vi.useFakeTimers();
    mocks.runUpstreamStream
      .mockReturnValueOnce(
        Stream.fromEffect(Effect.sleep(90_000).pipe(Effect.as(errorEvent('prompt is too long')))),
      )
      .mockReturnValueOnce(HANGING_STREAM);
    const { state, done } = observe({
      conversationMessages: Array(8).fill(CONVERSATION[0]),
      route: createRoute(),
    });
    await vi.advanceTimersByTimeAsync(89_999);
    expect(mocks.runUpstreamStream).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.runUpstreamStream).toHaveBeenCalledTimes(2);
    // 单批基准 120s，首次调用已消耗 90s；重试不能重置截止时间。
    await vi.advanceTimersByTimeAsync(29_999);
    expect(state.error).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(state.error).toMatchObject({
      cancelReason: 'deadline',
      message: expect.stringContaining('compaction LLM timeout'),
    });
    expect(vi.getTimerCount()).toBe(0);
    await done;
  });

  it.each([
    ['1', 1],
    ['240000', 240_000],
    ['180001', 180_001],
    ['', DEFAULT_BATCH_TIMEOUT_MS],
    ['0', DEFAULT_BATCH_TIMEOUT_MS],
    ['-1', DEFAULT_BATCH_TIMEOUT_MS],
    ['1.5', DEFAULT_BATCH_TIMEOUT_MS],
    // 越界值夹取到上限（600s），而不是回退默认值：运维写 `999999` 想「调大一点」时，
    // 回退语义会把它变成默认值 —— 比不配置还短，「调大了反而更容易超时」。
    ['240001', 240_001],
    ['999999', MAX_TOTAL_TIMEOUT_MS],
    ['Infinity', DEFAULT_BATCH_TIMEOUT_MS],
    ['no', DEFAULT_BATCH_TIMEOUT_MS],
    ['1e3', DEFAULT_BATCH_TIMEOUT_MS],
  ])('uses bounded environment timeout %j as %i ms', async (raw, expected) => {
    vi.useFakeTimers();
    vi.stubEnv('OPENAWORK_COMPACTION_TIMEOUT_MS', raw);
    mocks.runUpstreamStream.mockReturnValue(HANGING_STREAM);
    const { state, done } = observe({ conversationMessages: CONVERSATION, route: createRoute() });
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.runUpstreamStream).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(expected - 1);
    expect(state.error).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(state.error).toMatchObject({
      message: expect.stringContaining('compaction LLM timeout'),
    });
    expect(vi.getTimerCount()).toBe(0);
    await done;
  });

  it('scales the total deadline with chunk count instead of starving later chunks', async () => {
    vi.useFakeTimers();
    // 3 批：总预算 = min(600s, 120s × 3) = 360s；首批额度 = 360s − 2×20s 保底 = 320s。
    // 首批故意跑到接近额度上限，验证后两批仍能拿到预算（不被首批吃掉）。
    mocks.runUpstreamStream
      .mockImplementationOnce(delayedChunkSummary(310_000))
      .mockImplementationOnce(delayedChunkSummary(25_000))
      .mockImplementationOnce(delayedChunkSummary(24_999));
    const { state, done } = observe({
      conversationMessages: CHUNKED_CONVERSATION,
      route: CHUNKED_ROUTE,
    });
    await vi.advanceTimersByTimeAsync(309_999);
    expect(mocks.runUpstreamStream).toHaveBeenCalledTimes(1);
    expect(state.error).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.runUpstreamStream).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(25_000);
    expect(mocks.runUpstreamStream).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(24_999);
    await done;
    expect(state.error).toBeUndefined();
    expect(state.result?.summary).toBe('chunk summary');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cleans the deadline and caller listener after success or upstream failure', async () => {
    vi.useFakeTimers();
    for (const stream of [summaryStream('summary'), Stream.make(errorEvent('network failure'))]) {
      const controller = new AbortController();
      const add = vi.spyOn(controller.signal, 'addEventListener');
      const remove = vi.spyOn(controller.signal, 'removeEventListener');
      mocks.runUpstreamStream.mockReturnValue(stream);
      const { done } = observe({
        conversationMessages: CONVERSATION,
        route: createRoute(),
        signal: controller.signal,
      });
      await done;
      expect(remove).toHaveBeenCalledWith('abort', add.mock.calls[0]?.[1]);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it.each(['cancel', 'deadline'] as const)(
    'rejects success when %s wins before the timer callback runs',
    async (cause) => {
      vi.useFakeTimers();
      const controller = new AbortController();
      mocks.runUpstreamStream.mockReturnValue(
        Stream.unwrap(
          Effect.sync(() => {
            if (cause === 'cancel') controller.abort(new Error('too many tokens'));
            else
              vi.spyOn(performance, 'now').mockReturnValue(
                performance.now() + DEFAULT_BATCH_TIMEOUT_MS,
              );
            return summaryStream('must not be accepted');
          }),
        ),
      );
      const { state, done } = observe({
        conversationMessages: CONVERSATION,
        route: createRoute(),
        signal: controller.signal,
      });
      await done;
      expect(state.result).toBeUndefined();
      expect(state.error).toMatchObject(
        cause === 'cancel'
          ? { name: 'AbortError' }
          : { message: expect.stringContaining('compaction LLM timeout') },
      );
      expect(mocks.runUpstreamStream).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('forwards an AbortSignal to runUpstreamStream', async () => {
    mocks.runUpstreamStream.mockReturnValue(summaryStream('summary'));
    await callCompactionLlm({ conversationMessages: CONVERSATION, route: createRoute() });

    const signal = mocks.runUpstreamStream.mock.calls[0]?.[0].signal;
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal?.aborted).toBe(false);
  });

  it('stops a hung batch before the total deadline and records its interruption', async () => {
    vi.useFakeTimers();
    const finalize = vi.fn();
    mocks.runUpstreamStream.mockReturnValue(
      HANGING_STREAM.pipe(Stream.ensuring(Effect.sync(finalize))),
    );
    const { state, done } = observe({
      conversationMessages: CHUNKED_CONVERSATION,
      route: CHUNKED_ROUTE,
    });

    // 3 批的总预算 = 360s；首批额度 = 360s − 2×20s 保底 = 320s，必须在此前被停。
    await vi.advanceTimersByTimeAsync(319_999);
    expect(state.error).toBeUndefined();
    expect(finalize).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(state.error).toMatchObject({
      cancelReason: 'deadline',
      message: expect.stringContaining('compaction LLM timeout'),
    });
    await done;
    expect(finalize).toHaveBeenCalledTimes(1);
    expect(mocks.runUpstreamStream).toHaveBeenCalledTimes(1);
    expect(mocks.logGatewayWarn).toHaveBeenCalledWith(
      '压缩 LLM 调用被中断',
      expect.objectContaining({ cancelReason: 'deadline', chunksDone: 0, chunksTotal: 3 }),
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not report ordinary failures as interruptions', async () => {
    vi.useFakeTimers();
    mocks.runUpstreamStream.mockReturnValue(Stream.make(errorEvent('503 service unavailable')));
    const { state, done } = observe({ conversationMessages: CONVERSATION, route: createRoute() });
    await vi.runAllTimersAsync();
    await done;

    expect(state.error).toMatchObject({ message: '503 service unavailable' });
    // 429/5xx 是上游拒绝，不是中断 —— 记成中断会把「谁断的」这个信号稀释掉。
    expect(mocks.logGatewayWarn).not.toHaveBeenCalled();
  });

  it('aborts and throws a stable timeout error when upstream hangs', async () => {
    vi.useFakeTimers();

    let abortFired = false;
    mocks.runUpstreamStream.mockImplementation(({ signal }) =>
      Stream.fromEffect(
        Effect.callback<UpstreamModule.RunUpstreamStreamEvent>((resume) => {
          const abort = () => {
            abortFired = true;
            resume(Effect.succeed(errorEvent('aborted by signal')));
          };
          signal?.addEventListener('abort', abort, { once: true });
          return Effect.sync(() => signal?.removeEventListener('abort', abort));
        }),
      ),
    );

    const promise = callCompactionLlm({ conversationMessages: CONVERSATION, route: createRoute() });
    const settled = promise.then(
      () => ({ ok: true as const }),
      (err: unknown) => ({ ok: false as const, err }),
    );

    await vi.advanceTimersByTimeAsync(DEFAULT_BATCH_TIMEOUT_MS);
    const result = await settled;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect((result.err as Error).message).toContain('compaction LLM timeout');
    }
    expect(abortFired).toBe(true);
  });
});
