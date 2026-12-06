/**
 * Regression: `callCompactionLlm` must forward the resolved
 * `upstreamProtocol` from its `ModelRouteConfig` to `runUpstreamGenerate`.
 *
 * Prior to the fix, every compaction call silently degraded into the AI
 * SDK's default `chat_completions` protocol — breaking users on
 * `anthropic_messages` and OpenAI `responses` (GPT-5 / o-series). Long
 * sessions are the most common trigger because compaction fires
 * automatically on context pressure, so a regression here is silent and
 * extremely user-visible.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';
import type { ModelRouteConfig } from '../../provider/model-router.js';
import { createCompactionRequestPrefix } from '../../compaction/compaction-request-prefix.js';
import { createMessagePrefixFingerprints } from '../../routes/stream-model-request.js';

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
    mocks.runUpstreamGenerate.mockReturnValue(
      Effect.succeed({
        text: 'summary text',
        inputTokens: 2,
        outputTokens: 1,
        finishReason: 'stop',
      }),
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
    const request = mocks.runUpstreamGenerate.mock.calls[0]?.[0] as
      | {
          system?: unknown;
          messages?: unknown[];
          tools?: unknown;
          preserveRequestPrefix?: boolean;
        }
      | undefined;
    expect(request?.system).toEqual([...system, { type: 'text', text: expect.any(String) }]);
    expect(JSON.stringify(request?.system)).toContain('上下文压缩助手');
    expect(request?.messages?.[0]).toBe(nativeMessage);
    expect(request?.messages?.[1]).toMatchObject({ role: 'user' });
    expect(request?.tools).toBe(tools);
    expect(request?.preserveRequestPrefix).toBe(true);
  });

  it('rejects mismatched cache prefixes and uses the history-reconstruction fallback', async () => {
    mocks.runUpstreamGenerate.mockReturnValue(
      Effect.succeed({
        text: 'summary text',
        inputTokens: 2,
        outputTokens: 1,
        finishReason: 'stop',
      }),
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
    const request = mocks.runUpstreamGenerate.mock.calls[0]?.[0] as
      | {
          system?: unknown;
          preserveRequestPrefix?: boolean;
          messages?: readonly { content?: unknown }[];
        }
      | undefined;
    expect(JSON.stringify(request?.system)).not.toContain('stale system prefix');
    expect(request?.preserveRequestPrefix).toBeUndefined();
    expect(JSON.stringify(request?.messages)).toContain('safe reconstructed history');
  });

  beforeEach(() => {
    mocks.runUpstreamGenerate.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('forwards anthropic_messages so the native upstream targets the native API', async () => {
    mocks.runUpstreamGenerate.mockReturnValue(
      Effect.succeed({
        text: 'summary text',
        inputTokens: 100,
        outputTokens: 200,
        finishReason: 'stop',
      }),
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

    expect(mocks.runUpstreamGenerate).toHaveBeenCalledTimes(1);
    const callArgs = mocks.runUpstreamGenerate.mock.calls[0]?.[0] as
      { providerType?: string; upstreamProtocol?: string } | undefined;
    expect(callArgs?.providerType).toBe('anthropic');
    expect(callArgs?.upstreamProtocol).toBe('anthropic_messages');
  });

  it('forwards responses for OpenAI providers configured for the Responses API', async () => {
    mocks.runUpstreamGenerate.mockReturnValue(
      Effect.succeed({
        text: 'summary',
        inputTokens: 0,
        outputTokens: 0,
        finishReason: 'stop',
      }),
    );

    await callCompactionLlm({
      route: createRoute({ upstreamProtocol: 'responses' }),
      conversationMessages: [{ role: 'user', content: 'hi' }],
    });

    const callArgs = mocks.runUpstreamGenerate.mock.calls[0]?.[0] as
      { upstreamProtocol?: string } | undefined;
    expect(callArgs?.upstreamProtocol).toBe('responses');
  });

  it('在公开入口压缩未经治理的大工具结果后再发送给上游', async () => {
    mocks.runUpstreamGenerate.mockReturnValue(
      Effect.succeed({
        text: 'summary',
        inputTokens: 0,
        // 质量校验的分母是「被压历史 token」，这条用例的历史有数千 token，
        // 输出必须是合理量级，否则会先被退化检测拦下、验不到本用例真正关心的
        // 「大工具结果先被压缩再发送」。
        outputTokens: 200,
        finishReason: 'stop',
      }),
    );
    const conversationMessages = Array.from({ length: 8 }, (_, index) => ({
      role: 'tool' as const,
      toolCallId: `call-${index}`,
      toolName: 'web_fetch',
      content: '网页内容'.repeat(4_000),
    }));

    await callCompactionLlm({ route: createRoute(), conversationMessages });

    const callArgs = mocks.runUpstreamGenerate.mock.calls[0]?.[0] as
      { messages?: readonly { content?: unknown }[] } | undefined;
    const serializedMessages = JSON.stringify(callArgs?.messages);
    expect(serializedMessages.length).toBeLessThan(50_000);
    expect(serializedMessages).not.toContain('网页内容'.repeat(4_000));
    expect(serializedMessages).toContain('[truncated for compaction summary]');
  });
});
