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
import { createCompactionRequestPrefix } from '../../compaction/compaction-request-prefix.js';
import { createMessagePrefixFingerprints } from '../../routes/stream-model-request.js';

const mocks = vi.hoisted(() => ({
  runUpstreamStream: vi.fn(),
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

describe('callCompactionLlm — upstreamProtocol forwarding', () => {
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
