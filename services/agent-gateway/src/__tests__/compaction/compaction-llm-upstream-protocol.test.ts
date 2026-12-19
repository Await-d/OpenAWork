/**
 * Regression: `callCompactionLlm` must forward the resolved
 * `upstreamProtocol` from its `ModelRouteConfig` to `runUpstreamStream`.
 *
 * Prior to the fix, every compaction call silently degraded into the AI
 * SDK's default `chat_completions` protocol — breaking users on
 * `anthropic_messages` and OpenAI `responses` (GPT-5 / o-series). Long
 * sessions are the most common trigger because compaction fires
 * automatically on context pressure, so a regression here is silent and
 * extremely user-visible.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Stream } from 'effect';
import type { ModelRouteConfig } from '../../provider/model-router.js';
import type { UnifiedMessage } from '../../message/message-to-model-messages.js';
import { unifiedConversationToNativeMessages } from '../../v2-runtime/upstream/index.js';
import { createCompactionRequestPrefix } from '../../compaction/compaction-request-prefix.js';
import { createMessagePrefixFingerprints } from '../../routes/stream-model-request.js';

const mocks = vi.hoisted(() => ({
  runUpstreamStream: vi.fn(),
  logGatewayInfo: vi.fn(),
}));

vi.mock('../../infra/gateway-logger.js', async (orig) => ({
  ...((await orig()) as object),
  logGatewayInfo: mocks.logGatewayInfo,
}));

vi.mock('../../v2-runtime/upstream/index.js', async (orig) => {
  type UpstreamModule = typeof UpstreamActual;
  const actual = await (orig() as Promise<UpstreamModule>);
  return {
    ...actual,
    runUpstreamStream: mocks.runUpstreamStream,
  };
});

import { callCompactionLlm } from '../../compaction/compaction-llm.js';
import type * as UpstreamActual from '../../v2-runtime/upstream/index.js';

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

function prefixFor(route: ModelRouteConfig, unifiedMessages: UnifiedMessage[]) {
  const messages = unifiedConversationToNativeMessages(unifiedMessages);
  return {
    ...createCompactionRequestPrefix({
      route,
      system: [{ type: 'text', text: 'Stable system', cache: { type: 'ephemeral' } }],
      tools: { read: { name: 'read', description: 'Read files', inputSchema: { type: 'object' } } },
      thinking: undefined,
      firstHistoryMessageId: 'first',
      messageFingerprints: createMessagePrefixFingerprints(messages),
    }),
    messages,
    unifiedMessages,
  };
}

function withRetainedTail(route: ModelRouteConfig, tail: UnifiedMessage[]) {
  const prefix = prefixFor(route, [
    { role: 'user', content: 'first requirement' },
    { role: 'assistant', content: 'last to summarize' },
    ...tail,
  ]);
  return {
    ...prefix,
    fullMessages: prefix.messages,
    messages: prefix.messages.slice(0, 2),
    unifiedMessages: prefix.unifiedMessages.slice(0, 2),
  };
}

function summarizeBatches() {
  let batch = 0;
  mocks.runUpstreamStream.mockImplementation((request) => {
    batch++;
    request.onFinish({
      usage: {
        inputTokens: batch === 1 ? 1000 : 100,
        outputTokens: 150,
        inputTokenDetails: { cacheReadTokens: batch === 1 ? 900 : 0, cacheWriteTokens: 20 },
      },
    });
    return Stream.make(
      { type: 'text_delta', delta: `batch-summary-${batch}` },
      { type: 'done', stopReason: 'end_turn' },
    );
  });
}

describe('callCompactionLlm — upstreamProtocol forwarding', () => {
  it('完整发送已验证的历史，只在末尾追加范围指令，保留区不计入退化摘要检测', async () => {
    const route = createRoute();
    const nativePrefix = withRetainedTail(route, [
      { role: 'user', content: 'kept question' },
      { role: 'assistant', content: 'a'.repeat(100_000) },
    ]);
    summarizeBatches();
    const result = await callCompactionLlm({
      route,
      nativePrefix,
      previousSummary: 'existing-anchor',
      conversationMessages: nativePrefix.unifiedMessages,
    });
    expect(result.summary).toBe('batch-summary-1');
    expect(mocks.runUpstreamStream).toHaveBeenCalledTimes(1);
    const request = mocks.runUpstreamStream.mock.calls[0]?.[0];
    expect(request.system).toBe(nativePrefix.system);
    expect(request.tools).toBe(nativePrefix.tools);
    expect(request.compactionFullRequest).toBe(true);
    expect(request.cache).toEqual({ tools: true, system: true, messages: { tail: 2 } });
    expect(request.messages.slice(0, -1)).toEqual(nativePrefix.fullMessages);
    const prompt = JSON.stringify(request.messages.at(-1));
    expect(prompt).toContain('existing-anchor');
    expect(prompt).toContain('最后 2 条消息仅供参考');
    expect(prompt).toContain('不要写入摘要');
  });

  it('已验证前缀的纠正响应仍不合格时不再重建摘要请求', async () => {
    const route = createRoute();
    const nativePrefix = withRetainedTail(route, [{ role: 'user', content: 'retained' }]);
    summarizeBatches();
    await expect(
      callCompactionLlm({
        route,
        nativePrefix,
        conversationMessages: nativePrefix.unifiedMessages,
        validateFormat: true,
      }),
    ).rejects.toThrow('did not match the required section template');
    expect(mocks.runUpstreamStream).toHaveBeenCalledTimes(2);
    const [first, correction] = mocks.runUpstreamStream.mock.calls.map(([request]) => request);
    expect(first.compactionFullRequest).toBe(true);
    expect(correction.messages.slice(0, -1)).toEqual(first.messages);
    expect(correction.messages.at(-1)).toMatchObject({ role: 'user' });
  });

  it.each(['window', 'ptl', 'unsent', 'changed', 'mismatch'])(
    '%s：完整历史不可用时只去掉保留区，不减少待压范围',
    async (reason) => {
      const route = { ...createRoute(), contextWindow: 8_000 };
      const nativePrefix = withRetainedTail(route, [
        {
          role: 'user',
          content: 'kept question' + (reason === 'window' ? 'a'.repeat(32_000) : ''),
        },
      ]);
      if (reason === 'unsent')
        nativePrefix.fullMessages.push({
          role: 'user',
          content: [{ type: 'text', text: 'unsent' }],
        });
      if (reason === 'changed')
        nativePrefix.fullMessages[2] = {
          role: 'user',
          content: [{ type: 'text', text: 'different' }],
        };
      if (reason === 'mismatch')
        nativePrefix.messages[1] = {
          role: 'assistant',
          content: [{ type: 'text', text: 'current' }],
        };
      summarizeBatches();
      if (reason === 'ptl') {
        mocks.runUpstreamStream.mockReturnValueOnce(
          Stream.make({ type: 'error', message: 'prompt is too long' }),
        );
      }
      await callCompactionLlm({
        route,
        nativePrefix,
        conversationMessages: nativePrefix.unifiedMessages,
      });
      expect(mocks.runUpstreamStream).toHaveBeenCalledTimes(reason === 'ptl' ? 2 : 1);
      const request = mocks.runUpstreamStream.mock.calls.at(-1)?.[0];
      expect(request.system).toBe(nativePrefix.system);
      expect(request.messages.slice(0, -1)).toEqual(nativePrefix.messages);
      expect(JSON.stringify(request.messages.at(-1))).not.toContain('仅供参考');
    },
  );

  it('完整历史、待压前缀连续 PTL 后只重建待压范围，缺报不影响重试子集', async () => {
    const route = createRoute();
    const nativePrefix = withRetainedTail(route, [{ role: 'user', content: 'kept' }]);
    const ptl = Stream.make({ type: 'error', message: 'prompt is too long' });
    summarizeBatches();
    mocks.runUpstreamStream.mockReturnValueOnce(ptl).mockImplementationOnce((request) => {
      request.onFinish({ usage: { inputTokens: 200, nonCachedInputTokens: 200, outputTokens: 0 } });
      return ptl;
    });
    await callCompactionLlm({
      route,
      nativePrefix,
      conversationMessages: nativePrefix.unifiedMessages,
    });
    const requests = mocks.runUpstreamStream.mock.calls.map(([request]) => request);
    expect(requests.map((request) => request.includeToolDeclarations)).toEqual([true, true, false]);
    expect(requests[0].messages.slice(0, -1)).toEqual(nativePrefix.fullMessages);
    for (const request of requests.slice(1))
      expect(request.messages.slice(0, -1)).toEqual(nativePrefix.messages);
    expect(mocks.logGatewayInfo.mock.calls[0]?.[1]).toMatchObject({
      modes: ['full', 'prefix', 'dedicated'],
      missingUsage: 1,
      totalInputTokens: null,
      cacheReadRatio: null,
      retryUsage: {
        requests: 2,
        totalInputTokens: 1200,
        inputTokens: 280,
        cacheReadTokens: null,
        cacheReadRatio: null,
      },
    });
  });

  it('超预算时保留最长完整原生前缀，工具组和余下增量按顺序各压一次', async () => {
    const route = { ...createRoute(), contextWindow: 8_000 };
    const nativePrefix = prefixFor(route, [
      { role: 'user', content: 'first:' + 'a'.repeat(8_000) },
      { role: 'assistant', content: 'second:' + 'b'.repeat(8_000) },
      {
        role: 'assistant',
        content: null,
        toolCalls: ['a', 'b'].map((id) => ({ id, name: 'read', arguments: '{}' })),
      },
      { role: 'tool', toolName: 'read', toolCallId: 'a', content: 'result-a' },
      { role: 'tool', toolName: 'read', toolCallId: 'b', content: 'result-b' + 'c'.repeat(18_000) },
      { role: 'user', content: 'last:' + 'd'.repeat(15_000) },
    ]);
    summarizeBatches();
    const result = await callCompactionLlm({
      route,
      nativePrefix,
      sessionId: 'main',
      previousSummary: 'initial-anchor',
      conversationMessages: [{ role: 'user', content: 'different pruned projection' }],
    });
    const requests = mocks.runUpstreamStream.mock.calls.map(([request]) => request);
    expect(requests).toHaveLength(3);
    const [first, tools, last] = requests;
    expect(first.system).toBe(nativePrefix.system);
    expect(first.tools).toBe(nativePrefix.tools);
    expect(first.includeToolDeclarations).toBe(true);
    expect(first.messages.slice(0, -1)).toEqual(nativePrefix.messages.slice(0, 2));
    expect(JSON.stringify(first.messages.at(-1))).toContain('initial-anchor');
    expect(tools.messages.slice(0, -1).map((m: { role: string }) => m.role)).toEqual([
      'assistant',
      'tool',
      'tool',
    ]);
    expect(JSON.stringify(tools.messages)).toContain('result-b');
    expect(last.messages.slice(0, -1)).toEqual(nativePrefix.messages.slice(-1));
    for (const [index, request] of [tools, last].entries()) {
      expect(request.sessionId).toBe('main');
      expect(request.includeToolDeclarations).toBe(false);
      expect(JSON.stringify(request.messages.at(-1))).toContain(`batch-summary-${index + 1}`);
    }
    expect(result).toEqual({
      summary: 'batch-summary-3',
      inputTokens: 240,
      outputTokens: 450,
      cacheReadTokens: 900,
      cacheWriteTokens: 60,
    });
    expect(mocks.logGatewayInfo.mock.calls[0]?.[1]).toMatchObject({
      modes: ['split', 'dedicated', 'dedicated'],
      requests: 3,
      retryUsage: null,
      inputTokens: 240,
      outputTokens: 450,
      cacheReadTokens: 900,
      cacheWriteTokens: 60,
      totalInputTokens: 1200,
      cacheReadRatio: 0.75,
      costUsd: null,
    });
  });

  it('原生摘要无效后降级，按实报汇总所有请求与重试子集，不重复计费', async () => {
    const route = {
      ...createRoute(),
      inputPricePerMillion: 4,
      outputPricePerMillion: 8,
      cacheReadPricePerMillion: 1,
      cacheWritePricePerMillion: 5,
    };
    const nativePrefix = withRetainedTail(route, [{ role: 'user', content: 'kept' }]);
    summarizeBatches();
    mocks.runUpstreamStream.mockImplementationOnce((request) => {
      const usage = {
        inputTokens: 200,
        nonCachedInputTokens: 140,
        outputTokens: 10,
        inputTokenDetails: { cacheReadTokens: 60, cacheWriteTokens: 40 },
      };
      request.onFinish({ usage });
      request.onFinish({ usage });
      return Stream.make({ type: 'done', stopReason: 'tool_use' });
    });
    const result = await callCompactionLlm({
      route,
      nativePrefix,
      conversationMessages: nativePrefix.unifiedMessages,
    });
    expect(result).toEqual({
      summary: 'batch-summary-1',
      inputTokens: 80,
      outputTokens: 150,
      cacheReadTokens: 900,
      cacheWriteTokens: 20,
    });
    expect(mocks.logGatewayInfo).toHaveBeenCalledTimes(1);
    expect(mocks.logGatewayInfo).toHaveBeenCalledWith(
      '压缩 LLM 用量汇总',
      expect.objectContaining({
        requests: 2,
        succeeded: true,
        modes: ['full', 'dedicated'],
        inputTokens: 180,
        outputTokens: 160,
        cacheReadTokens: 960,
        cacheWriteTokens: 60,
        totalInputTokens: 1200,
        cacheReadRatio: 0.8,
        costUsd: 3260 / 1_000_000,
        retryUsage: expect.objectContaining({
          requests: 1,
          totalInputTokens: 1000,
          inputTokens: 80,
          outputTokens: 150,
          cacheReadTokens: 900,
          cacheWriteTokens: 20,
          costUsd: 2520 / 1_000_000,
        }),
      }),
    );
  });

  it('无用量、无价格与显式零用量分开记录，失败也留痕', async () => {
    const route = createRoute();
    mocks.runUpstreamStream.mockReturnValueOnce(
      Stream.make({ type: 'error', message: 'invalid key' }),
    );
    await expect(callCompactionLlm({ route, conversationMessages: [] })).rejects.toThrow(
      'invalid key',
    );
    expect(mocks.logGatewayInfo.mock.calls[0]?.[1]).toMatchObject({
      requests: 1,
      succeeded: false,
      missingUsage: 1,
      totalInputTokens: null,
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      cacheReadRatio: null,
      costUsd: null,
    });
    mocks.runUpstreamStream.mockImplementationOnce((request) => {
      request.onFinish({ usage: { inputTokens: 200, cachedInputTokens: 0, outputTokens: 0 } });
      return Stream.make(
        { type: 'text_delta', delta: 'ok' },
        { type: 'done', stopReason: 'end_turn' },
      );
    });
    await callCompactionLlm({ route, conversationMessages: [] });
    expect(mocks.logGatewayInfo.mock.calls[1]?.[1]).toMatchObject({
      missingUsage: 0,
      totalInputTokens: 200,
      inputTokens: null,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: null,
      cacheReadRatio: 0,
      costUsd: null,
    });
  });

  it('原生首批上游报 PTL 时只缩减一次前缀，后续批次接续成功首批', async () => {
    const route = createRoute();
    const nativePrefix = prefixFor(route, [
      { role: 'user', content: 'early history' },
      { role: 'assistant', content: 'later answer' },
    ]);
    summarizeBatches();
    mocks.runUpstreamStream.mockReturnValueOnce(
      Stream.make({ type: 'error', message: 'prompt is too long' }),
    );
    const result = await callCompactionLlm({
      route,
      nativePrefix,
      conversationMessages: [{ role: 'user', content: 'independent projection' }],
    });
    const [original, retry, tail] = mocks.runUpstreamStream.mock.calls.map(([request]) => request);
    expect(original.messages.slice(0, -1)).toEqual(nativePrefix.messages);
    expect(retry.system).toBe(nativePrefix.system);
    expect(retry.messages.slice(0, -1)).toEqual(nativePrefix.messages.slice(0, 1));
    expect(tail.includeToolDeclarations).toBe(false);
    expect(tail.messages.slice(0, -1)).toEqual(nativePrefix.messages.slice(1));
    expect(JSON.stringify(tail.messages.at(-1))).toContain('batch-summary-1');
    expect(result.summary).toBe('batch-summary-2');
  });

  it.each([
    { reason: '首条过长不能有效缩减', answerSize: 10, attempts: 1 },
    { reason: '缩短前缀后仍然超限', answerSize: 4_000, attempts: 2 },
  ])('PTL 且$reason 时停止原生重试，专用请求从头重建', async ({ answerSize, attempts }) => {
    const route = createRoute();
    const nativePrefix = prefixFor(route, [
      { role: 'user', content: 'long history ' + 'a'.repeat(4_000) },
      { role: 'assistant', content: 'b'.repeat(answerSize) },
      { role: 'user', content: 'short question' },
    ]);
    summarizeBatches();
    for (let i = 0; i < attempts; i++) {
      mocks.runUpstreamStream.mockReturnValueOnce(
        Stream.make({ type: 'error', message: 'prompt is too long' }),
      );
    }
    await callCompactionLlm({
      route,
      nativePrefix,
      conversationMessages: [{ role: 'user', content: 'reconstructed history' }],
    });
    expect(
      mocks.runUpstreamStream.mock.calls.map(([request]) => request.includeToolDeclarations),
    ).toEqual(attempts === 1 ? [true, false] : [true, true, false]);
    const last = mocks.runUpstreamStream.mock.calls.at(-1)?.[0];
    expect(JSON.stringify(last.messages)).toContain('reconstructed history');
  });

  it('超预算且两种历史表示错位时，不拼接不同投影', async () => {
    const route = { ...createRoute(), contextWindow: 8_000 };
    const nativePrefix = prefixFor(route, [
      { role: 'user', content: 'same first chat' },
      { role: 'assistant', content: 'x'.repeat(32_000) },
    ]);
    nativePrefix.unifiedMessages[1] = { role: 'assistant', content: 'stale tail' };
    summarizeBatches();
    await callCompactionLlm({
      route,
      nativePrefix,
      conversationMessages: [{ role: 'user', content: 'safe projection' }],
    });
    expect(mocks.runUpstreamStream).toHaveBeenCalledTimes(1);
    const request = mocks.runUpstreamStream.mock.calls[0]?.[0];
    expect(request.includeToolDeclarations).toBe(false);
    expect(JSON.stringify(request.messages)).toContain('safe projection');
  });

  it('沿用主请求未指定的 providerType 和请求覆盖项，但输出不超过摘要预算', async () => {
    const route = createRoute({
      requestOverrides: {
        topP: 0.4,
        maxTokens: 32_000,
        headers: { 'X-Test': 'main' },
        body: { custom: true },
        omitBodyKeys: ['temperature'],
      },
    });
    delete route.providerType;
    const conversationMessages: UnifiedMessage[] = [{ role: 'user', content: 'hello' }];
    summarizeBatches();
    await callCompactionLlm({
      route,
      conversationMessages,
      nativePrefix: prefixFor(route, conversationMessages),
    });
    const request = mocks.runUpstreamStream.mock.calls[0]?.[0];
    expect(request.providerType).toBeUndefined();
    expect(request.requestOverrides).toEqual({ ...route.requestOverrides, maxTokens: 1024 });
    expect(request.maxOutputTokens).toBe(1024);
    expect(route.requestOverrides.maxTokens).toBe(32_000);
  });

  it('reuses the original system, tool declarations and conversation prefix when they fit', async () => {
    mocks.runUpstreamStream.mockReturnValue(
      Stream.fromIterable([
        { type: 'text_delta', delta: 'summary text' },
        { type: 'done', stopReason: 'end_turn' },
      ]),
    );
    const system = [
      {
        type: 'text' as const,
        text: 'Stable system prefix',
        cache: { type: 'ephemeral' as const },
      },
    ];
    const tools = {
      read: { name: 'read', description: 'Read files', inputSchema: { type: 'object' } },
    };
    const nativeMessage = {
      role: 'user' as const,
      content: [{ type: 'text' as const, text: 'Original conversation' }],
    };
    await callCompactionLlm({
      route: createRoute(),
      conversationMessages: [{ role: 'user', content: 'model fallback' }],
      nativePrefix: {
        ...createCompactionRequestPrefix({
          system,
          tools,
          thinking: undefined,
          messageFingerprints: createMessagePrefixFingerprints([nativeMessage]),
          firstHistoryMessageId: 'turn-1',
          route: createRoute(),
        }),
        messages: [nativeMessage],
      },
    });
    const request = mocks.runUpstreamStream.mock.calls[0]?.[0] as
      | {
          system?: unknown;
          messages?: unknown[];
          tools?: unknown;
          includeToolDeclarations?: boolean;
        }
      | undefined;
    expect(request?.system).toEqual(system);
    expect(JSON.stringify(request?.messages?.[1])).toContain('上下文压缩助手');
    expect(request?.messages?.[0]).toBe(nativeMessage);
    expect(request?.messages?.[1]).toMatchObject({ role: 'user' });
    expect(request?.tools).toBe(tools);
    expect(request?.includeToolDeclarations).toBe(true);
  });

  it('rejects mismatched cache prefixes and uses the history-reconstruction fallback', async () => {
    mocks.runUpstreamStream.mockReturnValue(
      Stream.fromIterable([
        { type: 'text_delta', delta: 'summary text' },
        { type: 'done', stopReason: 'end_turn' },
      ]),
    );
    await callCompactionLlm({
      route: createRoute(),
      conversationMessages: [{ role: 'user', content: 'safe reconstructed history' }],
      nativePrefix: {
        ...createCompactionRequestPrefix({
          system: [{ type: 'text', text: 'stale system prefix', cache: { type: 'ephemeral' } }],
          tools: undefined,
          thinking: undefined,
          messageFingerprints: ['stale-fingerprint'],
          firstHistoryMessageId: 'turn-1',
          route: createRoute(),
        }),
        messages: [{ role: 'user', content: [{ type: 'text', text: 'different user history' }] }],
      },
    });
    const request = mocks.runUpstreamStream.mock.calls[0]?.[0] as
      | {
          system?: unknown;
          includeToolDeclarations?: boolean;
          messages?: readonly { content?: unknown }[];
        }
      | undefined;
    expect(JSON.stringify(request?.system)).not.toContain('stale system prefix');
    expect(request?.includeToolDeclarations).toBe(false);
    expect(JSON.stringify(request?.messages)).toContain('safe reconstructed history');
  });

  it('尾部变动保留公共前缀并区分缓存读写和普通输入', async () => {
    const first = { role: 'user' as const, content: [{ type: 'text' as const, text: 'stable' }] };
    const tail = {
      role: 'assistant' as const,
      content: [{ type: 'text' as const, text: 'current' }],
    };
    mocks.runUpstreamStream.mockImplementationOnce((request) => {
      request.onFinish({
        usage: {
          inputTokens: 1000,
          inputTokenDetails: { cacheReadTokens: 900, cacheWriteTokens: 20 },
        },
      });
      return Stream.fromIterable([
        { type: 'text_delta', delta: 'summary text' },
        { type: 'done', stopReason: 'end_turn' },
      ]);
    });
    const result = await callCompactionLlm({
      route: createRoute(),
      sessionId: 'test',
      conversationMessages: [{ role: 'user', content: 'stable' }],
      nativePrefix: {
        ...createCompactionRequestPrefix({
          route: createRoute(),
          system: [],
          tools: undefined,
          thinking: undefined,
          firstHistoryMessageId: 'first',
          messageFingerprints: createMessagePrefixFingerprints([
            first,
            { role: 'assistant', content: 'old' },
          ]),
        }),
        messages: [first, tail],
      },
    });
    expect(mocks.runUpstreamStream.mock.calls[0]?.[0]).toMatchObject({
      includeToolDeclarations: true,
      sessionId: 'test',
    });
    expect(mocks.runUpstreamStream.mock.calls[0]?.[0].messages[1]).toEqual(tail);
    expect(result).toMatchObject({ inputTokens: 80, cacheReadTokens: 900, cacheWriteTokens: 20 });
  });

  beforeEach(() => {
    mocks.runUpstreamStream.mockReset();
    mocks.logGatewayInfo.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('forwards anthropic_messages so the native upstream targets the native API', async () => {
    mocks.runUpstreamStream.mockReturnValue(
      Stream.fromIterable([
        { type: 'text_delta', delta: 'summary text' },
        { type: 'done', stopReason: 'end_turn' },
      ]),
    );

    await callCompactionLlm({
      route: createRoute({
        upstreamProtocol: 'anthropic_messages',
        providerType: 'anthropic',
        model: 'claude-3-5-sonnet-latest',
        apiBaseUrl: 'https://api.anthropic.com/v1',
      }),
      conversationMessages: [{ role: 'user', content: 'hello' }],
    });

    expect(mocks.runUpstreamStream).toHaveBeenCalledTimes(1);
    const callArgs = mocks.runUpstreamStream.mock.calls[0]?.[0] as
      { providerType?: string; upstreamProtocol?: string } | undefined;
    expect(callArgs?.providerType).toBe('anthropic');
    expect(callArgs?.upstreamProtocol).toBe('anthropic_messages');
  });

  it('forwards responses for OpenAI providers configured for the Responses API', async () => {
    mocks.runUpstreamStream.mockReturnValue(
      Stream.fromIterable([
        { type: 'text_delta', delta: 'summary' },
        { type: 'done', stopReason: 'end_turn' },
      ]),
    );

    await callCompactionLlm({
      route: createRoute({ upstreamProtocol: 'responses' }),
      conversationMessages: [{ role: 'user', content: 'hi' }],
    });

    const callArgs = mocks.runUpstreamStream.mock.calls[0]?.[0] as
      { upstreamProtocol?: string } | undefined;
    expect(callArgs?.upstreamProtocol).toBe('responses');
  });

  it('专用路径先投影再按完整工具组预算，结果超出本批时调用也要后移', async () => {
    const route = { ...createRoute(), contextWindow: 8_000 };
    summarizeBatches();
    await callCompactionLlm({
      route,
      conversationMessages: [
        { role: 'user', content: 'u'.repeat(15_000) },
        {
          role: 'assistant',
          content: null,
          toolCalls: [{ id: 'pair', name: 'read', arguments: '{}' }],
        },
        {
          role: 'tool',
          toolName: 'read',
          toolCallId: 'pair',
          content: 'x'.repeat(8_000) + 'KEEP_END',
        },
      ],
    });
    expect(mocks.runUpstreamStream).toHaveBeenCalledTimes(2);
    const [first, second] = mocks.runUpstreamStream.mock.calls.map(([request]) => request);
    expect(JSON.stringify(first.messages)).not.toContain('pair');
    expect(second.messages.map((m: { role: string }) => m.role)).toEqual([
      'assistant',
      'tool',
      'user',
    ]);
    expect(JSON.stringify(second.messages)).toContain('[truncated for compaction summary]');
    expect(JSON.stringify(second.messages)).not.toContain('KEEP_END');
  });

  it('在公开入口压缩未经治理的大工具结果后再发送给上游', async () => {
    // 上游返回足够长的摘要以通过输入规模对应的质量校验。
    mocks.runUpstreamStream.mockImplementation(
      (request: {
        onFinish?: (info: {
          finishReason: string;
          usage: { inputTokens: number; outputTokens: number };
        }) => void;
      }) => {
        request.onFinish?.({ finishReason: 'stop', usage: { inputTokens: 0, outputTokens: 200 } });
        return Stream.fromIterable([
          { type: 'text_delta', delta: 'summary '.repeat(200) },
          { type: 'done', stopReason: 'end_turn' },
        ]);
      },
    );
    const conversationMessages = Array.from({ length: 8 }, (_, index) => ({
      role: 'tool' as const,
      toolCallId: `call-${index}`,
      toolName: 'web_fetch',
      content: '网页内容'.repeat(4_000),
    }));

    await callCompactionLlm({ route: createRoute(), conversationMessages });

    const callArgs = mocks.runUpstreamStream.mock.calls[0]?.[0] as
      { messages?: readonly { content?: unknown }[] } | undefined;
    const serializedMessages = JSON.stringify(callArgs?.messages);
    expect(serializedMessages.length).toBeLessThan(50_000);
    expect(serializedMessages).not.toContain('网页内容'.repeat(4_000));
    expect(serializedMessages).toContain('[truncated for compaction summary]');
  });
});
