/**
 * Robustness: `requestWorkflowLlmCompletion` must enforce a wall-clock
 * deadline on the non-streaming upstream call.
 *
 * The native upstream generator only honours an `abortSignal`; it has no
 * built-in timeout. Every team-runtime LLM hop (reception router /
 * intent rewrite, pm1 artifact chain, pm2 constitution + architecture
 * review, d.4 quality review) routes through this helper. Without an
 * internal deadline a hung upstream socket leaves those awaits pending
 * forever — and because pm2 quality review dedups in-flight work via an
 * in-memory `Set`, a single stuck call wedges that handoff permanently.
 *
 * These tests assert the helper:
 *   1. passes a real `AbortSignal` down to `runUpstreamGenerate`,
 *   2. aborts and throws a stable `workflow LLM timeout` error when the
 *      upstream never settles before the deadline,
 *   3. lets callers opt out (`timeoutMs: 0`) for their own wrapping, and
 *   4. surfaces caller-abort distinctly from a timeout.
 */

import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  runUpstreamGenerate: vi.fn(),
}));

vi.mock('../../v2-runtime/upstream/index.js', async (orig) => {
  type UpstreamModule = typeof UpstreamActual;
  const actual = await (orig() as Promise<UpstreamModule>);
  return {
    ...actual,
    runUpstreamGenerate: mocks.runUpstreamGenerate,
  };
});

import {
  DEFAULT_WORKFLOW_LLM_TIMEOUT_MS,
  requestWorkflowLlmCompletion,
} from '../../routes/workflow-llm.js';
import type * as UpstreamActual from '../../v2-runtime/upstream/index.js';

const BASE_INPUT = {
  apiBaseUrl: 'https://api.openai.com/v1',
  apiKey: 'sk-test',
  model: 'gpt-4o-mini',
  prompt: 'hi',
  temperature: 0.1,
} as const;

describe('requestWorkflowLlmCompletion — wall-clock timeout', () => {
  it('规划重试中图片实际进入上游media消息', async () => {
    const { requestPlanningCompletion } =
      await import('../../handoff/runner/planning-completion.js');
    const imageUrl =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAAAAAAAAQCEeRdzAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';
    mocks.runUpstreamGenerate
      .mockReturnValueOnce(Effect.succeed({ text: '', finishReason: 'length', outputTokens: 8192 }))
      .mockReturnValueOnce(
        Effect.succeed({ text: '完整规划', finishReason: 'stop', outputTokens: 100 }),
      );
    await expect(
      requestPlanningCompletion({ ...BASE_INPUT, inputParts: [{ type: 'input_image', imageUrl }] }),
    ).resolves.toBe('完整规划');
    for (const [arg] of mocks.runUpstreamGenerate.mock.calls) {
      expect(arg.messages).toEqual([
        {
          role: 'user',
          content: [
            { type: 'text', text: 'hi' },
            { type: 'media', mediaType: 'image/png', data: imageUrl },
          ],
        },
      ]);
    }
  });

  it('默认工作流 LLM 截止时间覆盖长时上游响应', () => {
    expect(DEFAULT_WORKFLOW_LLM_TIMEOUT_MS).toBe(1_800_000);
  });

  it('显式业务超时透传给上游 generate，且上游兜底超时归类为 WorkflowLlmTimeoutError', async () => {
    mocks.runUpstreamGenerate.mockReturnValueOnce(
      Effect.succeed({ text: 'ok', finishReason: 'stop', inputTokens: 1, outputTokens: 1 }),
    );
    await expect(requestWorkflowLlmCompletion({ ...BASE_INPUT, timeoutMs: 123_456 })).resolves.toBe(
      'ok',
    );
    expect(mocks.runUpstreamGenerate.mock.calls[0]?.[0].timeoutMs).toBe(123_456);

    mocks.runUpstreamGenerate.mockReturnValueOnce(
      Effect.fail(
        Object.assign(new Error('upstream generate timeout (123456ms)'), {
          name: 'UpstreamGenerateTimeoutError',
        }),
      ),
    );
    await expect(
      requestWorkflowLlmCompletion({ ...BASE_INPUT, timeoutMs: 123_456 }),
    ).rejects.toMatchObject({ name: 'WorkflowLlmTimeoutError', timeoutMs: 123_456 });
  });

  it('规划请求拒绝空正文和达到长度上限的正文', async () => {
    for (const result of [
      { text: '', finishReason: 'stop' },
      { text: '# 半份计划', finishReason: 'length' },
    ]) {
      mocks.runUpstreamGenerate.mockReturnValue(
        Effect.succeed({ ...result, inputTokens: 100, outputTokens: 2048 }),
      );
      await expect(
        requestWorkflowLlmCompletion({ ...BASE_INPUT, requireCompleteOutput: true }),
      ).rejects.toThrow('workflow ');
    }
  });

  it('规划保留 system 角色并按预算重试截断正文', async () => {
    const { requestPlanningCompletion } =
      await import('../../handoff/runner/planning-completion.js');
    mocks.runUpstreamGenerate
      .mockReturnValueOnce(Effect.succeed({ text: '', finishReason: 'length', outputTokens: 8192 }))
      .mockReturnValueOnce(
        Effect.succeed({ text: '完整规划', finishReason: 'stop', outputTokens: 100 }),
      );
    await expect(requestPlanningCompletion({ ...BASE_INPUT, system: '规划职责' })).resolves.toBe(
      '完整规划',
    );
    expect(mocks.runUpstreamGenerate.mock.calls.map(([arg]) => arg.maxOutputTokens)).toEqual([
      8192, 16384,
    ]);
    expect(mocks.runUpstreamGenerate.mock.calls[0]?.[0].system).toBe('规划职责');
  });

  it('超过 16384 预算时继续提升到 32768 重试', async () => {
    const { requestPlanningCompletion } =
      await import('../../handoff/runner/planning-completion.js');
    mocks.runUpstreamGenerate
      .mockReturnValueOnce(Effect.succeed({ text: '', finishReason: 'length', outputTokens: 8192 }))
      .mockReturnValueOnce(
        Effect.succeed({ text: '', finishReason: 'length', outputTokens: 16384 }),
      )
      .mockReturnValueOnce(
        Effect.succeed({ text: '超长规划完整正文', finishReason: 'stop', outputTokens: 100 }),
      );
    await expect(requestPlanningCompletion(BASE_INPUT)).resolves.toBe('超长规划完整正文');
    expect(mocks.runUpstreamGenerate.mock.calls.map(([arg]) => arg.maxOutputTokens)).toEqual([
      8192, 16384, 32768,
    ]);
  });

  it('预算提升后仍无正文则终止，不无限重试', async () => {
    const { requestPlanningCompletion } =
      await import('../../handoff/runner/planning-completion.js');
    mocks.runUpstreamGenerate.mockReturnValue(
      Effect.succeed({ text: '', finishReason: 'stop', outputTokens: 0 }),
    );
    await expect(requestPlanningCompletion(BASE_INPUT)).rejects.toThrow(
      'planning-generation-failed:',
    );
    expect(mocks.runUpstreamGenerate).toHaveBeenCalledTimes(3);
  });

  it('记住已成功的输出预算档位，后续调用从该档位起步并回传成功预算', async () => {
    const { requestPlanningCompletion } =
      await import('../../handoff/runner/planning-completion.js');
    mocks.runUpstreamGenerate.mockReturnValueOnce(
      Effect.succeed({ text: '完整规划', finishReason: 'stop', outputTokens: 100 }),
    );
    const used: number[] = [];
    await expect(
      requestPlanningCompletion(BASE_INPUT, {
        minMaxOutputTokens: 16384,
        onBudgetSuccess: (tokens) => used.push(tokens),
      }),
    ).resolves.toBe('完整规划');
    expect(mocks.runUpstreamGenerate.mock.calls.map(([arg]) => arg.maxOutputTokens)).toEqual([
      16384,
    ]);
    expect(used).toEqual([16384]);
  });
  beforeEach(() => {
    mocks.runUpstreamGenerate.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('forwards an AbortSignal to runUpstreamGenerate', async () => {
    mocks.runUpstreamGenerate.mockReturnValue(
      Effect.succeed({
        text: 'ok',
        inputTokens: 1,
        outputTokens: 1,
        finishReason: 'stop',
      }),
    );

    await requestWorkflowLlmCompletion({ ...BASE_INPUT });

    expect(mocks.runUpstreamGenerate).toHaveBeenCalledTimes(1);
    const callArg = mocks.runUpstreamGenerate.mock.calls[0]?.[0] as { signal?: AbortSignal };
    expect(callArg.signal).toBeInstanceOf(AbortSignal);
    expect(callArg.signal?.aborted).toBe(false);
  });

  it('forwards the configured OpenAI Fast mode to the native upstream caller', async () => {
    mocks.runUpstreamGenerate.mockReturnValue(
      Effect.succeed({
        text: 'ok',
        inputTokens: 1,
        outputTokens: 1,
        finishReason: 'stop',
      }),
    );

    await requestWorkflowLlmCompletion({ ...BASE_INPUT, openaiFastMode: true });

    const callArg = mocks.runUpstreamGenerate.mock.calls[0]?.[0] as {
      openaiFastMode?: boolean;
    };
    expect(callArg.openaiFastMode).toBe(true);
  });

  it('aborts and throws a stable timeout error when upstream hangs', async () => {
    vi.useFakeTimers();

    let abortedReason: unknown;
    mocks.runUpstreamGenerate.mockImplementation((arg: { signal?: AbortSignal }) =>
      Effect.callback<never, Error>((resume) => {
        const abort = () => {
          abortedReason = arg.signal?.reason;
          resume(Effect.fail(new Error('aborted by signal')));
        };
        arg.signal?.addEventListener('abort', abort, { once: true });
        return Effect.sync(() => arg.signal?.removeEventListener('abort', abort));
      }),
    );

    const promise = requestWorkflowLlmCompletion({ ...BASE_INPUT, timeoutMs: 1_000 });
    // Surface the rejection without an unhandled-rejection warning.
    const settled = promise.then(
      () => ({ ok: true as const }),
      (err: unknown) => ({ ok: false as const, err }),
    );

    await vi.advanceTimersByTimeAsync(1_000);

    const result = await settled;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.err).toBeInstanceOf(Error);
      expect((result.err as Error).message).toContain('workflow LLM timeout');
      expect((result.err as Error).message).toContain('1000');
    }
    expect(abortedReason).toBeDefined();
  });

  it('does not arm a deadline when timeoutMs is 0 (caller opt-out)', async () => {
    mocks.runUpstreamGenerate.mockReturnValue(
      Effect.succeed({
        text: 'ok',
        inputTokens: 1,
        outputTokens: 1,
        finishReason: 'stop',
      }),
    );

    await requestWorkflowLlmCompletion({ ...BASE_INPUT, timeoutMs: 0 });

    const callArg = mocks.runUpstreamGenerate.mock.calls[0]?.[0] as { signal?: AbortSignal };
    // With no caller signal and no internal deadline, the forwarded signal
    // must never fire on its own.
    expect(callArg.signal?.aborted).toBe(false);
  });

  it('propagates a non-timeout upstream error unchanged', async () => {
    mocks.runUpstreamGenerate.mockReturnValue(Effect.fail(new Error('upstream 500')));

    await expect(requestWorkflowLlmCompletion({ ...BASE_INPUT })).rejects.toThrow('upstream 500');
  });

  it('honours a caller-supplied abort signal distinctly from timeout', async () => {
    const controller = new AbortController();
    mocks.runUpstreamGenerate.mockImplementation((arg: { signal?: AbortSignal }) =>
      Effect.callback<never, Error>((resume) => {
        const abort = () => resume(Effect.fail(new Error('caller aborted')));
        arg.signal?.addEventListener('abort', abort, { once: true });
        return Effect.sync(() => arg.signal?.removeEventListener('abort', abort));
      }),
    );

    const promise = requestWorkflowLlmCompletion({
      ...BASE_INPUT,
      timeoutMs: 60_000,
      signal: controller.signal,
    });
    const settled = promise.then(
      () => ({ ok: true as const }),
      (err: unknown) => ({ ok: false as const, err }),
    );
    controller.abort();

    const result = await settled;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      // Caller abort is not a timeout, so the stable timeout message must
      // not be substituted.
      expect((result.err as Error).message).not.toContain('workflow LLM timeout');
    }
  });
});

describe('requestPlanningCompletion — per-call planning timeout', () => {
  const originalEnv = process.env['OPENAWORK_TEAM_PLANNING_LLM_TIMEOUT_MS'];

  beforeEach(() => {
    mocks.runUpstreamGenerate.mockReset();
    delete process.env['OPENAWORK_TEAM_PLANNING_LLM_TIMEOUT_MS'];
  });

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env['OPENAWORK_TEAM_PLANNING_LLM_TIMEOUT_MS'];
    } else {
      process.env['OPENAWORK_TEAM_PLANNING_LLM_TIMEOUT_MS'] = originalEnv;
    }
    vi.useRealTimers();
  });

  it('默认单次规划调用超时为 8 分钟，环境变量可覆盖且非法值回落默认', async () => {
    const { DEFAULT_PLANNING_LLM_TIMEOUT_MS, resolvePlanningLlmTimeoutMs } =
      await import('../../handoff/runner/planning-completion.js');
    expect(DEFAULT_PLANNING_LLM_TIMEOUT_MS).toBe(8 * 60 * 1000);
    expect(resolvePlanningLlmTimeoutMs()).toBe(8 * 60 * 1000);
    process.env['OPENAWORK_TEAM_PLANNING_LLM_TIMEOUT_MS'] = '123456';
    expect(resolvePlanningLlmTimeoutMs()).toBe(123_456);
    process.env['OPENAWORK_TEAM_PLANNING_LLM_TIMEOUT_MS'] = '0';
    expect(resolvePlanningLlmTimeoutMs()).toBe(8 * 60 * 1000);
    process.env['OPENAWORK_TEAM_PLANNING_LLM_TIMEOUT_MS'] = 'not-a-number';
    expect(resolvePlanningLlmTimeoutMs()).toBe(8 * 60 * 1000);
  });

  it('规划调用超时抛出可重试的 PlanningFailure 且不叠加输出预算重试', async () => {
    vi.useFakeTimers();
    process.env['OPENAWORK_TEAM_PLANNING_LLM_TIMEOUT_MS'] = '1000';
    mocks.runUpstreamGenerate.mockImplementation((arg: { signal?: AbortSignal }) =>
      Effect.callback<never, Error>((resume) => {
        const abort = () => resume(Effect.fail(new Error('aborted by signal')));
        arg.signal?.addEventListener('abort', abort, { once: true });
        return Effect.sync(() => arg.signal?.removeEventListener('abort', abort));
      }),
    );

    const { requestPlanningCompletion } =
      await import('../../handoff/runner/planning-completion.js');
    const settled = requestPlanningCompletion(BASE_INPUT).then(
      () => ({ ok: true as const }),
      (err: unknown) => ({ ok: false as const, err }),
    );

    await vi.advanceTimersByTimeAsync(1_000);

    const result = await settled;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.err).toBeInstanceOf(Error);
      const message = (result.err as Error).message;
      expect(message).toContain('planning-generation-failed: 规划模型调用超时');
      expect(message).toContain('1 秒');
      expect(message).toContain('已停止等待');
    }
    expect(mocks.runUpstreamGenerate).toHaveBeenCalledTimes(1);
  });
});
