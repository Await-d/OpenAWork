import { describe, expect, it } from 'vitest';
import { toModelMessages } from '../../message/message-to-model-messages.js';
import type { MessageWithParts } from '../../message/message-v2-schema.js';
import { makeMessageId, makePartId } from '../../message/message-v2-schema.js';

/**
 * 同一轮里「先调工具、后写总结」时，上游消息序列必须是
 *
 *   assistant(toolCalls) → tool(结果) → assistant(text=总结)
 *
 * 旧实现把该条 message 的所有 text 拼进 assistant.content（与 toolCalls 同级），
 * 于是总结跑到工具结果**之前** —— 上游看到的是
 *
 *   assistant(content=总结, toolCalls) → tool(结果)
 *
 * 即「总结被插入到 tool_calls 与对应 tool 结果之间」。模型据此会认为
 * 「总结时工具还没跑完」，进而重复调用工具 / 重复总结。
 */
function assistantWith(parts: MessageWithParts['parts']): MessageWithParts {
  const messageID = makeMessageId();
  return {
    info: {
      id: messageID,
      sessionID: 'session-1',
      role: 'assistant',
      time: { created: 1 },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    parts: parts.map((part) => ({ ...part, messageID })),
  } as MessageWithParts;
}

function textPart(text: string): MessageWithParts['parts'][number] {
  return {
    id: makePartId(),
    messageID: 'placeholder',
    sessionID: 'session-1',
    type: 'text',
    text,
  } as unknown as MessageWithParts['parts'][number];
}

function toolPart(callID: string): MessageWithParts['parts'][number] {
  return {
    id: makePartId(),
    messageID: 'placeholder',
    sessionID: 'session-1',
    type: 'tool',
    callID,
    tool: 'bash',
    state: {
      status: 'completed',
      input: { command: 'ls' },
      output: 'ok',
      title: 'bash',
      metadata: {},
      time: { start: 1, end: 2 },
    },
  } as unknown as MessageWithParts['parts'][number];
}

/** 把投影结果压成「角色 + 正文 + 工具数量」的简表，便于断言顺序。 */
function shape(messages: ReturnType<typeof toModelMessages>) {
  return messages.map((entry) => ({
    role: entry.role,
    content: entry.content,
    ...(entry.role === 'assistant' && entry.toolCalls
      ? { toolCalls: entry.toolCalls.map((call) => call.id) }
      : {}),
  }));
}

describe('同一轮「先工具、后总结」的上游序列', () => {
  it('总结落在工具结果之后，不与 tool_calls 一起排在工具之前', () => {
    const message = assistantWith([
      textPart('先看一眼现状。'),
      toolPart('call-1'),
      textPart('一句话结论。'),
    ]);

    expect(shape(toModelMessages([message]))).toEqual([
      { role: 'assistant', content: '先看一眼现状。', toolCalls: ['call-1'] },
      { role: 'tool', content: 'ok' },
      { role: 'assistant', content: '一句话结论。' },
    ]);
  });

  it('工具之前的正文仍与 tool_calls 同条下发（模型「边说边调工具」的合法形态）', () => {
    const message = assistantWith([textPart('我先看一下仓库结构。'), toolPart('call-1')]);

    expect(shape(toModelMessages([message]))).toEqual([
      { role: 'assistant', content: '我先看一下仓库结构。', toolCalls: ['call-1'] },
      { role: 'tool', content: 'ok' },
    ]);
  });

  it('多个工具 + 尾部总结：全部工具结果之后再落总结', () => {
    const message = assistantWith([
      textPart('跑两个检查。'),
      toolPart('call-1'),
      toolPart('call-2'),
      textPart('两个检查都过了。'),
    ]);

    expect(shape(toModelMessages([message]))).toEqual([
      { role: 'assistant', content: '跑两个检查。', toolCalls: ['call-1', 'call-2'] },
      { role: 'tool', content: 'ok' },
      { role: 'tool', content: 'ok' },
      { role: 'assistant', content: '两个检查都过了。' },
    ]);
  });

  it('只有正文的轮次不受影响（不会凭空切出第二条 assistant）', () => {
    const message = assistantWith([textPart('只有一句话。')]);

    expect(shape(toModelMessages([message]))).toEqual([
      { role: 'assistant', content: '只有一句话。' },
    ]);
  });

  it('只有工具的轮次不受影响（不产出空的尾部 assistant）', () => {
    const message = assistantWith([toolPart('call-1')]);

    expect(shape(toModelMessages([message]))).toEqual([
      { role: 'assistant', content: null, toolCalls: ['call-1'] },
      { role: 'tool', content: 'ok' },
    ]);
  });

  it('工具之间夹的正文并入首条 assistant（与 V1 归一化路径同口径）', () => {
    // 上游协议里「带 toolCalls 的 assistant」只能有一条、后面必须紧跟全部工具结果，
    // 因此 `text → tool → text → tool` 无法逐段还原：中间那段只能并进首条 assistant。
    // `session-message-store.ts` 的 `buildNormalizedConversationFromHistory` 行为必须相同。
    const message = assistantWith([
      textPart('第一段。'),
      toolPart('call-1'),
      textPart('第二段。'),
      toolPart('call-2'),
    ]);

    expect(shape(toModelMessages([message]))).toEqual([
      { role: 'assistant', content: '第一段。\n第二段。', toolCalls: ['call-1', 'call-2'] },
      { role: 'tool', content: 'ok' },
      { role: 'tool', content: 'ok' },
    ]);
  });

  it('尾部只有空白文本时不额外产出一条空 assistant', () => {
    const message = assistantWith([toolPart('call-1'), textPart('   ')]);

    expect(shape(toModelMessages([message]))).toEqual([
      { role: 'assistant', content: null, toolCalls: ['call-1'] },
      { role: 'tool', content: 'ok' },
    ]);
  });
});
