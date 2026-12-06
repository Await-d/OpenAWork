import { describe, expect, it } from 'vitest';
import type { Message } from '@openAwork/shared';
import {
  estimateMessageTokens,
  estimateToolRatio,
  estimateToolResultTokens,
} from '../../compaction/compaction-tail-budget.js';

function textMessage(id: string, text: string): Message {
  return { id, role: 'user', content: [{ type: 'text', text }], createdAt: 1 };
}

function toolResultMessage(id: string, toolCallId: string, output: string): Message {
  return {
    id,
    role: 'tool',
    content: [{ type: 'tool_result', toolCallId, output, isError: false }],
    createdAt: 1,
  };
}

describe('工具结果占比（自适应 tool-density 的输入）', () => {
  it('全是 tool_result 时占比为 1', () => {
    const ratio = estimateToolRatio([
      toolResultMessage('m1', 'call-1', 'x'.repeat(1_000)),
      toolResultMessage('m2', 'call-2', 'y'.repeat(1_000)),
    ]);

    expect(ratio).toBeCloseTo(1, 5);
  });

  it('没有 tool_result 时为 0（与「无从判断」的 undefined 区分）', () => {
    expect(estimateToolRatio([textMessage('m1', '纯文本')])).toBe(0);
  });

  it('混合时占比介于 0 与 1 之间', () => {
    const ratio = estimateToolRatio([
      textMessage('m1', 'x'.repeat(1_000)),
      toolResultMessage('m2', 'call-1', 'y'.repeat(1_000)),
    ]);

    expect(ratio).toBeGreaterThan(0);
    expect(ratio).toBeLessThan(1);
  });

  it('空历史返回 undefined（无从判断，而不是 0%）', () => {
    expect(estimateToolRatio([])).toBeUndefined();
  });

  it('占比不超过 1（分数不会越界）', () => {
    const ratio = estimateToolRatio([toolResultMessage('m1', 'c', 'z'.repeat(10_000))]);

    expect(ratio).toBeLessThanOrEqual(1);
  });

  it('与 estimateMessageTokens 同一口径：分项之和不超过消息总量', () => {
    const message = toolResultMessage('m1', 'call-1', 'a'.repeat(500));

    // 分项估算必须内嵌在整条消息的估算里 —— 两处公式一旦漂移，ratio 就会算错。
    expect(estimateToolResultTokens(message.content[0] as never)).toBeLessThanOrEqual(
      estimateMessageTokens(message),
    );
  });
});
