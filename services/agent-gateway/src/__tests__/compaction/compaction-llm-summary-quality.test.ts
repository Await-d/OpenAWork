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

function succeed(
  text: string,
  inputTokens: number,
  outputTokens: number,
  stopReason: 'end_turn' | 'max_tokens' | 'error' = 'end_turn',
) {
  return (input: UpstreamModule.RunUpstreamStreamInput) =>
    Stream.make<UpstreamModule.RunUpstreamStreamEvent[]>(
      { type: 'text_delta', delta: text },
      { type: 'done', stopReason },
    ).pipe(
      Stream.tap((event) =>
        Effect.sync(() => {
          if (event.type !== 'done') return;
          input.onFinish?.({
            finishReason: 'stop',
            usage: { inputTokens, outputTokens, totalTokens: undefined },
          });
        }),
      ),
    );
}

function call(messages: UnifiedMessage[] = BIG_HISTORY, validateFormat = false) {
  return callCompactionLlm({
    conversationMessages: messages,
    route,
    signal: new AbortController().signal,
    sessionId: 'session-quality',
    validateFormat,
  });
}

describe('摘要质量校验（对齐 grok 的 is_degenerate_summary / max_reduction_ratio）', () => {
  beforeEach(() => mocks.runUpstreamStream.mockReset());

  it('输出远低于历史 1% 时判为退化摘要并抛错', async () => {
    mocks.runUpstreamStream.mockImplementation(succeed('以上是对话摘要。', 50_000, 1));

    await expect(call()).rejects.toThrow(/degenerate summary/);
  });

  it('输出超过历史 80% 时判为压缩率不足并抛错', async () => {
    mocks.runUpstreamStream.mockImplementation(succeed('伪摘要', 50_000, 100_000));

    await expect(call()).rejects.toThrow(/insufficient reduction/);
  });

  it('上游因输出上限截断时拒绝将部分文本用作摘要', async () => {
    mocks.runUpstreamStream.mockImplementation(
      succeed('被截断的摘要正文'.repeat(100), 50_000, 500, 'max_tokens'),
    );

    await expect(call()).rejects.toThrow(/max_tokens/);
  });

  it('上游结束原因未知时拒绝将部分文本用作摘要', async () => {
    mocks.runUpstreamStream.mockImplementation(
      succeed('结束原因不明的摘要'.repeat(100), 50_000, 500, 'error'),
    );

    await expect(call()).rejects.toThrow(/ended with error/);
  });

  it('长历史的最低摘要长度不能超过模型输出预算', async () => {
    mocks.runUpstreamStream.mockImplementation(
      succeed('目标和待办及验证结果。'.repeat(100), 120_000, 500),
    );
    await expect(call([{ role: 'user', content: 'a'.repeat(450_000) }])).resolves.toMatchObject({
      outputTokens: 500,
    });
  });

  it('健康摘要正常返回', async () => {
    mocks.runUpstreamStream.mockImplementation(succeed('结构化摘要正文', 50_000, 500));

    const result = await call();
    expect(result.summary).toBe('结构化摘要正文');
    expect(result.outputTokens).toBe(500);
  });

  it.each(['unstructured summary', '', '<analysis>hidden reasoning</analysis>'])(
    '摘要 %j 没有模板标题时追加独立纠正项，并采用纠正后的摘要',
    async (initialSummary) => {
      const formatted = [
        '## 目标',
        '- intent',
        '## 需求',
        '- requirements',
        '## 决策',
        '- decisions',
        '## 工作状态',
        '### 已完成',
        '- done',
        '## 下一步',
        '1. next',
        '## 相关文件',
        '- `src/a.ts`: matters',
        '## 重要上下文',
        '- context',
      ].join('\n');
      mocks.runUpstreamStream
        .mockImplementationOnce(succeed(initialSummary, 10_000, 100))
        .mockImplementationOnce(succeed(formatted, 10_000, 200));

      const result = await call(BIG_HISTORY, true);
      expect(result.summary).toBe(formatted);
      expect(mocks.runUpstreamStream).toHaveBeenCalledTimes(2);
      const first = mocks.runUpstreamStream.mock.calls[0]![0].messages;
      const correction = mocks.runUpstreamStream.mock.calls[1]![0].messages;
      expect(correction).toHaveLength(first.length + 1);
      expect(correction.slice(0, -1)).toEqual(first);
      expect(JSON.stringify(first)).not.toContain('使用模板中的准确章节标题');
      expect(JSON.stringify(correction.at(-1))).toContain('使用模板中的准确章节标题');
    },
  );

  it('纠正请求仍不符合模板时失败且不做第三次重试', async () => {
    mocks.runUpstreamStream
      .mockImplementationOnce(succeed('first unstructured summary', 10_000, 100))
      .mockImplementationOnce(succeed('still unstructured', 10_000, 100));

    await expect(call(BIG_HISTORY, true)).rejects.toThrow(
      /did not match the required section template/,
    );
    expect(mocks.runUpstreamStream).toHaveBeenCalledTimes(2);
  });

  it('短历史不判质量（短对话的摘要本来就短）', async () => {
    mocks.runUpstreamStream.mockImplementation(succeed('简短摘要', 500, 5));

    const result = await call(SHORT_HISTORY);
    expect(result.summary).toBe('简短摘要');
  });

  it('分母是历史 token，不是上游 inputTokens：大 system 不得放大下限', async () => {
    // 历史很短（< 1K 门槛），但上游 inputTokens 极大（system + 工具目录占绝大部分）。
    // 若分母错用 inputTokens，退化下限会变成 max(8, 1_000_000 × 1%) = 10_000，
    // 这条 5 token 的摘要会被误判退化 —— 正是本轮修掉的那个缺陷。
    mocks.runUpstreamStream.mockImplementation(succeed('短摘要', 1_000_000, 5));

    const result = await call(SHORT_HISTORY);
    expect(result.summary).toBe('短摘要');
  });
});
