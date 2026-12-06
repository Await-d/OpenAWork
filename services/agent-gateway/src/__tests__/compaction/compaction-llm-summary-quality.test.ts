import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';
import type { ModelRouteConfig } from '../../provider/model-router.js';
import type { UnifiedMessage } from '../../message/message-to-model-messages.js';
import type { runUpstreamGenerate } from '../../v2-runtime/upstream/index.js';
import type * as UpstreamModule from '../../v2-runtime/upstream/index.js';

const mocks = vi.hoisted(() => ({
  runUpstreamGenerate:
    vi.fn<(...args: Parameters<typeof runUpstreamGenerate>) => Effect.Effect<unknown, Error>>(),
}));
vi.mock('../../v2-runtime/upstream/index.js', async (orig) => ({
  ...(await orig<typeof UpstreamModule>()),
  runUpstreamGenerate: mocks.runUpstreamGenerate,
}));

import { callCompactionLlm } from '../../compaction/compaction-llm.js';

const route: ModelRouteConfig = {
  model: 'claude-test',
  apiKey: 'test-key',
  apiBaseUrl: 'https://example.test/v1',
  providerType: 'anthropic',
  upstreamProtocol: 'anthropic_messages',
  maxTokens: 1024,
  temperature: 0,
  requestOverrides: {},
  supportsThinking: false,
};

/**
 * 足够大的历史：估算 token 远超 1K 门槛，让两条质量校验都生效。
 * 用「大历史 + 极端 output」而不是硬编码 token 数字，避免依赖估算精度。
 */
const bigHistoryText = '历史内容'.repeat(1_200);
const BIG_HISTORY: UnifiedMessage[] = [
  { role: 'user', content: bigHistoryText },
  { role: 'assistant', content: bigHistoryText },
];

/** 短历史：估算 token 低于 1K 门槛，两条校验都应跳过。 */
const SHORT_HISTORY: UnifiedMessage[] = [
  { role: 'user', content: '历史问题' },
  { role: 'assistant', content: '历史回答' },
];

function succeed(text: string, inputTokens: number, outputTokens: number) {
  return Effect.succeed({
    text,
    inputTokens,
    outputTokens,
    finishReason: 'stop' as const,
  });
}

function call(messages: UnifiedMessage[] = BIG_HISTORY) {
  return callCompactionLlm({
    conversationMessages: messages,
    route,
    signal: new AbortController().signal,
    sessionId: 'session-quality',
  });
}

describe('摘要质量校验（对齐 grok 的 is_degenerate_summary / max_reduction_ratio）', () => {
  beforeEach(() => mocks.runUpstreamGenerate.mockReset());

  it('输出远低于历史 1% 时判为退化摘要并抛错', async () => {
    mocks.runUpstreamGenerate.mockReturnValue(succeed('以上是对话摘要。', 50_000, 1));

    await expect(call()).rejects.toThrow(/degenerate summary/);
  });

  it('输出超过历史 80% 时判为压缩率不足并抛错', async () => {
    mocks.runUpstreamGenerate.mockReturnValue(succeed('伪摘要', 50_000, 100_000));

    await expect(call()).rejects.toThrow(/insufficient reduction/);
  });

  it('健康摘要正常返回', async () => {
    mocks.runUpstreamGenerate.mockReturnValue(succeed('结构化摘要正文', 50_000, 500));

    const result = await call();
    expect(result.summary).toBe('结构化摘要正文');
    expect(result.outputTokens).toBe(500);
  });

  it('短历史不判质量（短对话的摘要本来就短）', async () => {
    mocks.runUpstreamGenerate.mockReturnValue(succeed('简短摘要', 500, 5));

    const result = await call(SHORT_HISTORY);
    expect(result.summary).toBe('简短摘要');
  });

  it('分母是历史 token，不是上游 inputTokens：大 system 不得放大下限', async () => {
    // 历史很短（< 1K 门槛），但上游 inputTokens 极大（system + 工具目录占绝大部分）。
    // 若分母错用 inputTokens，退化下限会变成 max(8, 1_000_000 × 1%) = 10_000，
    // 这条 5 token 的摘要会被误判退化 —— 正是本轮修掉的那个缺陷。
    mocks.runUpstreamGenerate.mockReturnValue(succeed('短摘要', 1_000_000, 5));

    const result = await call(SHORT_HISTORY);
    expect(result.summary).toBe('短摘要');
  });
});
