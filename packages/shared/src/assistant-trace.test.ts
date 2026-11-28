/**
 * `partsFromAssistantTrace` 的分片顺序回归。
 *
 * 现场缺陷（「对话结束时的总结导致工具卡错位」）：一轮里模型先跑了若干个工具、
 * 最后才写总结（`tool_use → tool_use → text`），而这条扁平路径把分片一律压成
 * 「reasoning → text → toolCalls」，于是总结被排到工具卡**上面**，整块颠倒。
 *
 * 为什么其它消息没问题：只跑工具的中间轮 `text` 为空、只有正文的轮次没有工具，
 * 都不构成「正文 + 工具」共存的组合；只有带工具又带总结的**收尾轮**才会暴露。
 */
import { describe, expect, it } from 'vitest';

import { partsFromAssistantTrace } from './assistant-trace.js';
import type { AssistantTraceToolCall } from './assistant-trace.js';

function toolCall(toolCallId: string, toolName = 'bash'): AssistantTraceToolCall {
  return {
    toolCallId,
    toolName,
    input: { command: 'ls' },
    output: 'ok',
    status: 'completed',
  };
}

/** 分片类型序列，便于断言相对顺序。 */
function shape(parts: ReturnType<typeof partsFromAssistantTrace>): string[] {
  return parts.map((part) => (part.type === 'tool' ? `tool:${part.toolCallId}` : part.type));
}

describe('partsFromAssistantTrace 分片顺序', () => {
  it('有正文 + 有工具：工具在前、正文总结在后（收尾轮的真实顺序）', () => {
    const parts = partsFromAssistantTrace('msg_1', {
      text: '做完了，结论是……',
      toolCalls: [toolCall('call_a'), toolCall('call_b')],
    });

    expect(shape(parts)).toEqual(['tool:call_a', 'tool:call_b', 'text']);
  });

  it('只有工具、没有正文：只有工具分片，不产出空 text 分片', () => {
    const parts = partsFromAssistantTrace('msg_1', {
      text: '',
      toolCalls: [toolCall('call_a')],
    });

    expect(shape(parts)).toEqual(['tool:call_a']);
  });

  it('正文全是空白也按「没有正文」处理', () => {
    const parts = partsFromAssistantTrace('msg_1', {
      text: '   \n  ',
      toolCalls: [toolCall('call_a')],
    });

    expect(shape(parts)).toEqual(['tool:call_a']);
  });

  it('只有正文、没有工具：正文照旧单条', () => {
    const parts = partsFromAssistantTrace('msg_1', {
      text: '只有一段回答',
      toolCalls: [],
    });

    expect(shape(parts)).toEqual(['text']);
  });

  it('思考块始终排在最前（它是这一轮的起始动作）', () => {
    const parts = partsFromAssistantTrace('msg_1', {
      reasoningBlocks: ['先看看现状'],
      text: '结论',
      toolCalls: [toolCall('call_a')],
    });

    expect(shape(parts)).toEqual(['reasoning', 'tool:call_a', 'text']);
  });

  it('文本分片 id 仍绑定消息 id（快照对账依赖这个前缀）', () => {
    const parts = partsFromAssistantTrace('msg_42', {
      text: '结论',
      toolCalls: [toolCall('call_a')],
    });
    const textPart = parts.find((part) => part.type === 'text');

    expect(textPart?.id).toBe('msg_42:text');
  });

  it('工具分片 id 用上游 toolCallId（两侧同源，按 id 即可对齐）', () => {
    const parts = partsFromAssistantTrace('msg_1', {
      text: '',
      toolCalls: [toolCall('call_a')],
    });
    const toolPart = parts.find((part) => part.type === 'tool');

    expect(toolPart?.id).toBe('call_a');
  });
});
