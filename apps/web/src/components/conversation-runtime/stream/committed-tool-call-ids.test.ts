import { describe, expect, it } from 'vitest';
import { createAssistantTraceContent, type ChatMessage } from '../messages/support.js';
import { collectCommittedToolCallIds } from './committed-tool-call-ids.js';

describe('collectCommittedToolCallIds', () => {
  it('识别历史助手消息中已提交的工具调用，并忽略用户消息', () => {
    const messages = [
      {
        id: 'assistant-with-parts',
        role: 'assistant',
        content: '已提问',
        parts: [
          {
            id: 'question-call',
            type: 'tool',
            toolCallId: 'question-call',
            toolName: 'question',
            input: {},
          },
        ],
      },
      { id: 'user', role: 'user', content: '忽略用户消息' },
    ] as ChatMessage[];

    expect([...collectCommittedToolCallIds(messages)]).toEqual(['question-call']);
  });

  it('兼容没有 parts 的历史 trace 消息', () => {
    const message: ChatMessage = {
      id: 'assistant-legacy',
      role: 'assistant',
      content: createAssistantTraceContent({
        text: '已完成',
        toolCalls: [{ toolCallId: 'legacy-tool-call', toolName: 'question', input: {} }],
      }),
    };

    expect([...collectCommittedToolCallIds([message])]).toEqual(['legacy-tool-call']);
  });
});
