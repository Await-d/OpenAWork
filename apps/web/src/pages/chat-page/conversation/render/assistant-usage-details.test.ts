import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '../../../../components/conversation-runtime/messages/support.js';
import { buildAssistantUsageDetails } from './assistant-usage-details.js';

/** 构造一条落库形态的压缩标记消息（`role` 为 assistant，content 为 marker JSON）。 */
function compactionMarkerMessage(id: string, summary: string): ChatMessage {
  return {
    id,
    role: 'assistant',
    content: JSON.stringify({
      source: 'openAwork',
      type: 'compaction_marker',
      payload: { summary },
    }),
  };
}

function assistantMessage(id: string, content: string, outputTokens: number): ChatMessage {
  return {
    id,
    role: 'assistant',
    content,
    providerUsage: {
      inputTokens: 100,
      outputTokens,
      totalTokens: 100 + outputTokens,
    },
  };
}

function build(messages: ChatMessage[]) {
  return buildAssistantUsageDetails(
    {
      messages,
      modelPrices: [],
      activeProviderId: '',
      activeModelId: '',
      activeModelLabel: undefined,
    },
    null,
  );
}

describe('buildAssistantUsageDetails', () => {
  it('压缩标记不计入轮次，且不打断后续轮次的连续编号', () => {
    const usage = build([
      { id: 'u1', role: 'user', content: '第一问' },
      assistantMessage('a1', '第一答', 50),
      compactionMarkerMessage('m1', '这是一段压缩摘要正文，长度足以产生可观 token 估算'),
      assistantMessage('a2', '第二答', 80),
    ]);

    // 只有两条真实助手回复。
    expect(usage.size).toBe(2);
    expect(usage.has('m1')).toBe(false);
    expect(usage.get('a1')?.requestIndex).toBe(1);
    expect(usage.get('a2')?.requestIndex).toBe(2);
  });

  it('压缩标记的摘要正文不被计入输出 token', () => {
    const longSummary = '摘要'.repeat(500);
    const usage = build([
      { id: 'u1', role: 'user', content: '问' },
      assistantMessage('a1', '答', 50),
      compactionMarkerMessage('m1', longSummary),
    ]);

    const outputTotal = Array.from(usage.values()).reduce(
      (sum, detail) => sum + detail.outputTokens,
      0,
    );
    expect(outputTotal).toBe(50);
  });

  it('没有压缩标记时行为不变', () => {
    const usage = build([
      { id: 'u1', role: 'user', content: '问' },
      assistantMessage('a1', '答一', 10),
      assistantMessage('a2', '答二', 20),
    ]);

    expect(usage.size).toBe(2);
    expect(Array.from(usage.values()).map((detail) => detail.requestIndex)).toEqual([1, 2]);
  });

  it('压缩标记之后仍会累积上下文 token（它是上下文的一部分）', () => {
    const usage = build([
      { id: 'u1', role: 'user', content: '问' },
      compactionMarkerMessage('m1', '摘要'),
      // 这一轮没有 providerUsage，inputTokens 回退到「此前上下文累计」，
      // 因此它必须包含 marker 自身的 token。
      { id: 'a2', role: 'assistant', content: '答' },
    ]);

    const detail = usage.get('a2');
    expect(detail).toBeDefined();
    expect(detail?.inputTokens).toBeGreaterThan(0);
  });
});
