/**
 * 共置测试：`latest-assistant-reply.ts`。
 *
 * 「最新一条真正的助手回复」身份判定的唯一来源。它必须跳过 assistant 事件卡
 * （权限 / 工具结果 / 压缩 / 审计）——否则真正的回复会失去 `isLatestMessage`
 * 身份，被 `CollapsibleAssistantContent` 当历史消息折叠，并连带把滚动跟随挂起。
 */
import { describe, expect, it } from 'vitest';
import {
  isAssistantReplyMessage,
  resolveLatestAssistantReplyId,
} from './latest-assistant-reply.js';
import { createAssistantEventCardContent } from './card-codec.js';
import type { ChatMessage } from './message-model.js';

function userMessage(id: string): ChatMessage {
  return { id, role: 'user', content: '问题' };
}

function reply(id: string, text = '回答', status?: ChatMessage['status']): ChatMessage {
  return { id, role: 'assistant', content: text, ...(status ? { status } : {}) };
}

function eventCard(id: string, kind: 'tool' | 'permission' = 'tool'): ChatMessage {
  return {
    id,
    role: 'assistant',
    content: createAssistantEventCardContent({
      kind,
      title: '事件',
      message: '已处理',
      status: 'success',
    }),
    status: 'completed',
  };
}

describe('isAssistantReplyMessage', () => {
  it('普通助手正文是回复', () => {
    expect(isAssistantReplyMessage(reply('a-1'))).toBe(true);
  });

  it('assistant 事件卡不是回复', () => {
    expect(isAssistantReplyMessage(eventCard('card-1', 'permission'))).toBe(false);
  });

  it('用户消息不是助手回复', () => {
    expect(isAssistantReplyMessage(userMessage('u-1'))).toBe(false);
  });
});

describe('resolveLatestAssistantReplyId', () => {
  it('末尾是事件卡时，返回它之前那条真正的回复', () => {
    const messages = [userMessage('u-1'), reply('a-1'), eventCard('card-1')];
    expect(resolveLatestAssistantReplyId(messages)).toBe('a-1');
  });

  it('尾部连续多张事件卡也跳过', () => {
    const messages = [
      userMessage('u-1'),
      reply('a-1'),
      eventCard('card-1'),
      eventCard('card-2', 'permission'),
    ];
    expect(resolveLatestAssistantReplyId(messages)).toBe('a-1');
  });

  it('只有事件卡时返回 null', () => {
    expect(resolveLatestAssistantReplyId([userMessage('u-1'), eventCard('card-1')])).toBeNull();
  });

  it('空列表返回 null', () => {
    expect(resolveLatestAssistantReplyId([])).toBeNull();
  });

  it('仍标记 streaming 的回复也算最新（保留流式光标语义）', () => {
    const messages = [userMessage('u-1'), reply('a-live', '正在生成', 'streaming')];
    expect(resolveLatestAssistantReplyId(messages)).toBe('a-live');
  });

  it('多回合时取最后一个回合的回复', () => {
    const messages = [
      userMessage('u-1'),
      reply('a-1'),
      userMessage('u-2'),
      reply('a-2'),
      eventCard('card-1'),
    ];
    expect(resolveLatestAssistantReplyId(messages)).toBe('a-2');
  });
});
