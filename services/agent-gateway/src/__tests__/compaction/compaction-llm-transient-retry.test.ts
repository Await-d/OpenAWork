/**
 * 压缩调用的瞬时错误重试。
 *
 * 背景（真实缺陷）：`runUpstreamGenerate` 明确「不重试，由调用方决定」，
 * 而压缩层此前只对 PTL 重试一次 —— 429 / 5xx / 连接阶段失败这类**最常见**
 * 的瞬时失败一律当场记一次失败并进入 30s 冷却，用户看到「自动压缩未完成」。
 *
 * 本文件锁定三条行为：
 * 1. 可重试的瞬时错误（429 / 5xx / 连接阶段 / 限流文案）做有界指数退避重试；
 * 2. 非瞬时错误（普通报错）不重试，保持一次调用即失败；
 * 3. 退避等待期间用户取消必须立刻中断，不发起下一次调用。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';
import type { ModelRouteConfig } from '../../provider/model-router.js';
import type * as UpstreamModule from '../../v2-runtime/upstream/index.js';

const mocks = vi.hoisted(() => ({
  runUpstreamGenerate: vi.fn(),
}));

vi.mock('../../v2-runtime/upstream/index.js', async (orig) => ({
  ...(await orig<typeof UpstreamModule>()),
  runUpstreamGenerate: mocks.runUpstreamGenerate,
}));

import { callCompactionLlm } from '../../compaction/compaction-llm.js';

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
  return Effect.succeed({ text, inputTokens: 1, outputTokens: 1 });
}

describe('compaction LLM transient retry', () => {
  beforeEach(() => {
    mocks.runUpstreamGenerate.mockReset();
    vi.useFakeTimers();
    vi.stubEnv('OPENAWORK_COMPACTION_RETRY_BASE_MS', '1');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it('retries a rate-limited error and succeeds on the next attempt', async () => {
    mocks.runUpstreamGenerate
      .mockReturnValueOnce(
        Effect.fail(Object.assign(new Error('rate limited'), { retryable: true })),
      )
      .mockReturnValueOnce(succeed('summary-after-retry'));

    const settled = callCompactionLlm({ conversationMessages, route }).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    await vi.advanceTimersByTimeAsync(50);
    const result = await settled;
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.summary).toBe('summary-after-retry');
    expect(mocks.runUpstreamGenerate).toHaveBeenCalledTimes(2);
  });

  it('retries an HTTP 503-shaped error twice and then gives up', async () => {
    mocks.runUpstreamGenerate.mockReturnValue(
      Effect.fail(Object.assign(new Error('upstream exploded'), { status: 503 })),
    );

    const settled = callCompactionLlm({ conversationMessages, route }).then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    await vi.advanceTimersByTimeAsync(200);
    const result = await settled;
    expect(result.ok).toBe(false);
    if (!result.ok) expect((result.error as Error).message).toContain('upstream exploded');
    expect(mocks.runUpstreamGenerate).toHaveBeenCalledTimes(3);
  });

  it('retries a bare rate-limit message from a relay without structured status', async () => {
    mocks.runUpstreamGenerate
      .mockReturnValueOnce(Effect.fail(new Error('Too Many Requests')))
      .mockReturnValueOnce(succeed('summary-ok'));

    const settled = callCompactionLlm({ conversationMessages, route }).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    await vi.advanceTimersByTimeAsync(50);
    const result = await settled;
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.summary).toBe('summary-ok');
    expect(mocks.runUpstreamGenerate).toHaveBeenCalledTimes(2);
  });

  it('does not retry a non-transient failure', async () => {
    mocks.runUpstreamGenerate.mockReturnValue(Effect.fail(new Error('network failure')));

    const settled = callCompactionLlm({ conversationMessages, route }).then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    await vi.advanceTimersByTimeAsync(200);
    const result = await settled;
    expect(result.ok).toBe(false);
    if (!result.ok) expect((result.error as Error).message).toBe('network failure');
    expect(mocks.runUpstreamGenerate).toHaveBeenCalledTimes(1);
  });

  it('cancels during backoff without starting another upstream call', async () => {
    const controller = new AbortController();
    mocks.runUpstreamGenerate.mockReturnValue(
      Effect.fail(Object.assign(new Error('rate limited'), { retryable: true })),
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
    expect(mocks.runUpstreamGenerate).toHaveBeenCalledTimes(1);
  });
});
