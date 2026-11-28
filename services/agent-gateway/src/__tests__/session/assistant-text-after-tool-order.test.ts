import { describe, expect, it } from 'vitest';
import type { Message, MessageContent } from '@openAwork/shared';
import { buildNormalizedConversationFromHistory } from '../../session/session-message-store.js';

/**
 * 同一轮里「先调工具、后写总结」时，归一化后的上游序列必须是
 *
 *   assistant(toolCalls) → tool(结果) → assistant(text=总结)
 *
 * 旧实现把该条 message 的所有 text 拼进 assistant.content，于是总结落在
 * 工具结果**之前** —— 模型据此会认为「总结时工具还没跑完」，进而重复调工具
 * 或重复总结。这里的口径与 `message-to-model-messages.ts` 的 `toModelMessages`
 * 必须完全一致（两条路径若分叉，压缩摘要与正常回合会看到不同的历史顺序）。
 */
function assistantWith(content: MessageContent[]): Message {
  return { id: 'assistant-1', role: 'assistant', content, createdAt: 1 };
}

const text = (value: string): MessageContent => ({ type: 'text', text: value });

const toolCall = (toolCallId: string): MessageContent => ({
  type: 'tool_call',
  toolCallId,
  toolName: 'bash',
  input: { command: 'ls' },
});

const toolResult = (toolCallId: string): MessageContent => ({
  type: 'tool_result',
  toolCallId,
  toolName: 'bash',
  output: 'ok',
  isError: false,
});

/** 压成「角色 + 正文 + 工具 id」的简表，便于断言顺序。 */
function shape(messages: ReturnType<typeof buildNormalizedConversationFromHistory>) {
  return messages.map((message) => {
    if (message.role === 'tool') {
      return { role: message.role, toolCallId: message.toolCallId };
    }
    if (message.role === 'assistant') {
      return {
        role: message.role,
        content: message.content,
        ...(message.toolCalls ? { toolCalls: message.toolCalls.map((call) => call.id) } : {}),
      };
    }
    return { role: message.role, content: message.content };
  });
}

describe('归一化历史的「先工具、后总结」顺序', () => {
  it('总结落在工具结果之后，不与 toolCalls 一起排在工具之前', () => {
    const message = assistantWith([
      text('先看一眼现状。'),
      toolCall('call-1'),
      toolResult('call-1'),
      text('一句话结论。'),
    ]);

    expect(shape(buildNormalizedConversationFromHistory([message]))).toEqual([
      { role: 'assistant', content: '先看一眼现状。', toolCalls: ['call-1'] },
      { role: 'tool', toolCallId: 'call-1' },
      { role: 'assistant', content: '一句话结论。' },
    ]);
  });

  it('工具之前的正文仍与 toolCalls 同条下发', () => {
    const message = assistantWith([
      text('我先看一下仓库结构。'),
      toolCall('call-1'),
      toolResult('call-1'),
    ]);

    expect(shape(buildNormalizedConversationFromHistory([message]))).toEqual([
      { role: 'assistant', content: '我先看一下仓库结构。', toolCalls: ['call-1'] },
      { role: 'tool', toolCallId: 'call-1' },
    ]);
  });

  it('多个工具 + 尾部总结：全部工具结果之后再落总结', () => {
    const message = assistantWith([
      text('跑两个检查。'),
      toolCall('call-1'),
      toolResult('call-1'),
      toolCall('call-2'),
      toolResult('call-2'),
      text('两个检查都过了。'),
    ]);

    expect(shape(buildNormalizedConversationFromHistory([message]))).toEqual([
      { role: 'assistant', content: '跑两个检查。', toolCalls: ['call-1', 'call-2'] },
      { role: 'tool', toolCallId: 'call-1' },
      { role: 'tool', toolCallId: 'call-2' },
      { role: 'assistant', content: '两个检查都过了。' },
    ]);
  });

  it('只有正文的轮次不受影响（不切出第二条 assistant）', () => {
    const message = assistantWith([text('只有一句话。')]);

    expect(shape(buildNormalizedConversationFromHistory([message]))).toEqual([
      { role: 'assistant', content: '只有一句话。' },
    ]);
  });

  it('只有工具的轮次不产出空的尾部 assistant', () => {
    const message = assistantWith([toolCall('call-1'), toolResult('call-1')]);

    expect(shape(buildNormalizedConversationFromHistory([message]))).toEqual([
      { role: 'assistant', content: null, toolCalls: ['call-1'] },
      { role: 'tool', toolCallId: 'call-1' },
    ]);
  });

  it('尾部只有空白文本时不额外产出一条空 assistant', () => {
    const message = assistantWith([toolCall('call-1'), toolResult('call-1'), text('   ')]);

    expect(shape(buildNormalizedConversationFromHistory([message]))).toEqual([
      { role: 'assistant', content: null, toolCalls: ['call-1'] },
      { role: 'tool', toolCallId: 'call-1' },
    ]);
  });

  it('工具之间夹的正文并入首条 assistant（协议固有限制，与 toModelMessages 同口径）', () => {
    // 上游协议里「带 toolCalls 的 assistant」只能有一条、且后面必须紧跟全部工具结果，
    // 因此 wire 上的 `text → tool → text → tool` 无法逐段还原：中间那段只能并进
    // 首条 assistant。这不是本实现的取舍，`toModelMessages` 行为完全相同 ——
    // 两侧必须一致，改其一时同步另一处。
    const message = assistantWith([
      text('第一段。'),
      toolCall('call-1'),
      toolResult('call-1'),
      text('第二段。'),
      toolCall('call-2'),
      toolResult('call-2'),
    ]);

    expect(shape(buildNormalizedConversationFromHistory([message]))).toEqual([
      { role: 'assistant', content: '第一段。\n第二段。', toolCalls: ['call-1', 'call-2'] },
      { role: 'tool', toolCallId: 'call-1' },
      { role: 'tool', toolCallId: 'call-2' },
    ]);
  });

  it('用户消息的正文不受该切分影响', () => {
    const user: Message = {
      id: 'user-1',
      role: 'user',
      content: [text('做一下')],
      createdAt: 0,
    };
    const message = assistantWith([toolCall('call-1'), toolResult('call-1'), text('结论。')]);

    expect(shape(buildNormalizedConversationFromHistory([user, message]))).toEqual([
      { role: 'user', content: '做一下' },
      { role: 'assistant', content: null, toolCalls: ['call-1'] },
      { role: 'tool', toolCallId: 'call-1' },
      { role: 'assistant', content: '结论。' },
    ]);
  });
});
