/**
 * 压缩请求必须有自己的预算。
 *
 * 背景（真实缺陷）：`callCompactionLlm` 把「待摘要的全部消息」原样发出，并把
 * `max_tokens` 直接设为主模型的 `route.maxTokens`。压缩请求天然是整条链路里
 * 最大的一次请求（它读的正是接近窗口上限的历史），输入 + 输出相加经常超过
 * 窗口，于是「压缩」自己先 PTL，用户看到的就是「自动压缩未完成」。
 *
 * 本文件锁定三条行为：
 * 1. 超预算的历史必须分批摘要（map-reduce），每批都受预算约束；
 * 2. 后续批次必须把上一批摘要作为 `<previous-summary>` 锚点传下去；
 * 3. 输出上限必须收敛（不能原样透传主模型的 maxTokens）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect, Stream } from 'effect';
import type { ModelRouteConfig } from '../../provider/model-router.js';
import type { UnifiedMessage } from '../../message/message-to-model-messages.js';
import type * as UpstreamModule from '../../v2-runtime/upstream/index.js';

const mocks = vi.hoisted(() => ({
  runUpstreamStream: vi.fn<typeof UpstreamModule.runUpstreamStream>(),
}));

vi.mock('../../v2-runtime/upstream/index.js', async (orig) => ({
  ...(await orig<typeof UpstreamModule>()),
  runUpstreamStream: mocks.runUpstreamStream,
}));

import { callCompactionLlm } from '../../compaction/compaction-llm.js';

const COMPACTION_SUMMARY_MAX_OUTPUT_TOKENS = 8_000;

function createRoute(overrides?: Partial<ModelRouteConfig>): ModelRouteConfig {
  return {
    model: 'test-model',
    apiKey: 'test-key',
    apiBaseUrl: 'https://example.test/v1',
    providerType: 'openai',
    upstreamProtocol: 'chat_completions',
    contextWindow: overrides?.contextWindow ?? 8_000,
    maxTokens: overrides?.maxTokens ?? 32_000,
    temperature: 0,
    requestOverrides: {},
    supportsThinking: false,
  };
}

/** 一条 2000 token 的文本消息（约 8000 字符 + 角色/结构开销）。 */
function bigMessage(index: number): UnifiedMessage {
  return {
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: `M${index}:` + 'x'.repeat(8_000),
  };
}

function summaryFor(index: number) {
  return (input: UpstreamModule.RunUpstreamStreamInput) =>
    Stream.make<UpstreamModule.RunUpstreamStreamEvent[]>(
      { type: 'text_delta', delta: `summary-${index}` },
      { type: 'done', stopReason: 'end_turn' },
    ).pipe(
      Stream.tap((event) =>
        Effect.sync(() => {
          if (event.type !== 'done') return;
          input.onFinish?.({
            finishReason: 'stop',
            usage: { inputTokens: 100, outputTokens: 200, totalTokens: undefined },
          });
        }),
      ),
    );
}

function forwardedMessages(call: number): string {
  return JSON.stringify(mocks.runUpstreamStream.mock.calls[call]?.[0]?.messages);
}

function forwardedPromptText(call: number): string {
  const messages = mocks.runUpstreamStream.mock.calls[call]?.[0]?.messages;
  return JSON.stringify(messages);
}

describe('compaction LLM input budget', () => {
  beforeEach(() => {
    mocks.runUpstreamStream.mockReset();
  });

  it('splits oversized history into ordered batches and anchors each batch on the previous summary', async () => {
    const conversationMessages: UnifiedMessage[] = Array.from({ length: 6 }, (_, index) =>
      bigMessage(index + 1),
    );
    for (let index = 0; index < 6; index += 1) {
      mocks.runUpstreamStream.mockImplementationOnce(summaryFor(index + 1));
    }

    const result = await callCompactionLlm({
      conversationMessages,
      route: createRoute({ contextWindow: 8_000, maxTokens: 32_000 }),
      sessionId: 'session-budget',
    });

    const calls = mocks.runUpstreamStream.mock.calls.length;
    expect(calls).toBeGreaterThan(1);

    // 每个历史消息恰好出现在一个批次里，且批次顺序保持时间顺序。
    const seen = conversationMessages.map((_message, index) =>
      Array.from({ length: calls }, (_unused, call) =>
        forwardedMessages(call).includes(`M${index + 1}:`),
      ),
    );
    const seenCounts = seen.map((occurrences) => occurrences.filter(Boolean).length);
    expect(seenCounts).toEqual(conversationMessages.map(() => 1));
    const firstBatch = forwardedMessages(0);
    const lastBatch = forwardedMessages(calls - 1);
    expect(firstBatch).toContain('M1:');
    expect(firstBatch).not.toContain('M6:');
    expect(lastBatch).toContain('M6:');

    // 第一批之外，每批都要带上上一批的摘要作为锚点。
    expect(forwardedPromptText(0)).not.toContain('<previous-summary>');
    for (let call = 1; call < calls; call += 1) {
      const prompt = forwardedPromptText(call);
      expect(prompt).toContain('<previous-summary>');
      expect(prompt).toContain(`summary-${call}`);
    }

    // 汇总结果取最后一批，token 用量按批次累加。
    expect(result.summary).toBe(`summary-${calls}`);
    expect(result.inputTokens).toBe(100 * calls);
    expect(result.outputTokens).toBe(200 * calls);
  });

  it('keeps a single call for history that already fits the budget', async () => {
    mocks.runUpstreamStream.mockImplementationOnce(summaryFor(1));
    const result = await callCompactionLlm({
      conversationMessages: [{ role: 'user', content: 'short history' }],
      route: createRoute({ contextWindow: 128_000, maxTokens: 4_096 }),
    });
    expect(mocks.runUpstreamStream).toHaveBeenCalledTimes(1);
    expect(result.summary).toBe('summary-1');
  });

  it('caps the forwarded output budget instead of forwarding the main model maxTokens', async () => {
    mocks.runUpstreamStream.mockImplementation(summaryFor(1));
    await callCompactionLlm({
      conversationMessages: [{ role: 'user', content: 'short history' }],
      route: createRoute({ contextWindow: 128_000, maxTokens: 32_000 }),
    });
    const forwarded = mocks.runUpstreamStream.mock.calls[0]?.[0];
    expect(forwarded?.maxOutputTokens).toBeDefined();
    expect(forwarded?.maxOutputTokens).toBeLessThanOrEqual(COMPACTION_SUMMARY_MAX_OUTPUT_TOKENS);
    expect(forwarded?.maxOutputTokens).toBeLessThan(32_000);
  });

  it('scales the input budget with the effective window so small windows still leave output room', async () => {
    mocks.runUpstreamStream.mockImplementation(summaryFor(1));
    await callCompactionLlm({
      conversationMessages: [{ role: 'user', content: 'short history' }],
      route: createRoute({ contextWindow: 8_000, maxTokens: 32_000 }),
    });
    const forwarded = mocks.runUpstreamStream.mock.calls[0]?.[0];
    expect(forwarded?.maxOutputTokens).toBeLessThanOrEqual(1_200);
  });

  it('never splits a tool result away from its tool call', async () => {
    // 累积到 tool 消息时刚好超预算：若此时切批，下一批会以 role='tool' 开头。
    // Anthropic / Gemini 要求 tool_result 紧跟对应的 tool_use，孤儿结果直接 400。
    const conversationMessages: UnifiedMessage[] = [
      { role: 'user', content: 'U1:' + 'x'.repeat(12_000) },
      {
        role: 'assistant',
        content: 'A1',
        toolCalls: [{ id: 'c1', name: 'read', arguments: '{"path":"a.ts"}' }],
      },
      { role: 'tool', toolCallId: 'c1', toolName: 'read', content: 'T1:' + 'y'.repeat(4_000) },
    ];
    mocks.runUpstreamStream.mockImplementation(summaryFor(1));

    await callCompactionLlm({
      conversationMessages,
      route: createRoute({ contextWindow: 8_000, maxTokens: 32_000 }),
    });

    for (const call of mocks.runUpstreamStream.mock.calls) {
      const messages = call[0]?.messages as Array<{ role?: string }>;
      expect(messages[0]?.role).not.toBe('tool');
    }
    const batchesCarryingTheCall = mocks.runUpstreamStream.mock.calls.filter((call) =>
      JSON.stringify(call[0]?.messages).includes('c1'),
    );
    expect(batchesCarryingTheCall).toHaveLength(1);
  });
});
