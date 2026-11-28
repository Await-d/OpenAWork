// @vitest-environment jsdom
/**
 * 回归：chat 端必须消费 `user_message`（待发队列「立刻发送」插入的用户消息）。
 *
 * 现场缺陷（「点了立刻发送，消息发出去了，队列面板还挂着，刷新才消失」）：
 *
 * 1. 网关在**当前回合的工具调用边界**把条目写进 `message_v2` 并广播 `user_message`，
 *    同时**已经把它从服务端队列出队**（`composer-queue-steering.ts` 的
 *    `removeComposerQueueItem`）。
 * 2. chat 端有两条独立的流消费路径（`run-send-message.ts` / `run-session-attach-effect.ts`），
 *    它们**不共用** `conversation-runtime/stream/use-conversation-stream.ts`
 *    —— 那个 hook 只有 team 用，`user_message` 分支只写在那里。
 * 3. 于是 chat 端既不渲染用户气泡，也不发 `onQueuedMessageSteeringApplied`
 *    → 本地队列条目永远不摘 → 只有刷新后水合（服务端已空）才消失。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RunEvent } from '@openAwork/shared';
import { applyStreamUserMessage } from './apply-stream-user-message.js';
import type { ChatMessage } from '../../../../components/conversation-runtime/messages/support.js';

type UserMessageEvent = Extract<RunEvent, { type: 'user_message' }>;

function userMessageEvent(overrides: Partial<UserMessageEvent> = {}): UserMessageEvent {
  return {
    type: 'user_message',
    messageId: 'msg_steering_1',
    text: '顺便把这个也改掉',
    ...overrides,
  } as UserMessageEvent;
}

/** 用真实的 `setMessages` 语义收集结果（hook 的 setter 就是同签名）。 */
function createSink(initial: ChatMessage[] = []) {
  let current = initial;
  return {
    get messages() {
      return current;
    },
    setMessages: (action: ChatMessage[] | ((prev: ChatMessage[]) => ChatMessage[])) => {
      current = typeof action === 'function' ? action(current) : action;
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('applyStreamUserMessage', () => {
  it('把插入的用户消息落成一条 completed 的用户气泡', () => {
    const sink = createSink();

    applyStreamUserMessage({
      event: userMessageEvent({ occurredAt: 1_700_000_000_000 }),
      sessionId: 'sess-1',
      setMessages: sink.setMessages,
    });

    expect(sink.messages).toHaveLength(1);
    expect(sink.messages[0]).toMatchObject({
      id: 'msg_steering_1',
      role: 'user',
      content: '顺便把这个也改掉',
      createdAt: 1_700_000_000_000,
      status: 'completed',
    });
    expect(sink.messages[0]?.rawContent).toEqual([{ type: 'text', text: '顺便把这个也改掉' }]);
  });

  it('带 queueItemId 时通知队列摘掉本地条目（本次缺陷的收口点）', () => {
    const sink = createSink();
    const applied = vi.fn();
    const listener = (event: Event): void => {
      applied((event as CustomEvent<{ itemId: string; sessionId: string }>).detail);
    };
    window.addEventListener('openAwork:queued-message-steering-applied', listener);

    try {
      applyStreamUserMessage({
        event: userMessageEvent({ queueItemId: 'queue-item-9' }),
        sessionId: 'sess-1',
        setMessages: sink.setMessages,
      });
    } finally {
      window.removeEventListener('openAwork:queued-message-steering-applied', listener);
    }

    expect(applied).toHaveBeenCalledTimes(1);
    expect(applied).toHaveBeenCalledWith({ itemId: 'queue-item-9', sessionId: 'sess-1' });
  });

  it('不带 queueItemId（正常发送的用户轮）不误发队列摘除事件', () => {
    const sink = createSink();
    const applied = vi.fn();
    const listener = (): void => {
      applied();
    };
    window.addEventListener('openAwork:queued-message-steering-applied', listener);

    try {
      applyStreamUserMessage({
        event: userMessageEvent(),
        sessionId: 'sess-1',
        setMessages: sink.setMessages,
      });
    } finally {
      window.removeEventListener('openAwork:queued-message-steering-applied', listener);
    }

    expect(applied).not.toHaveBeenCalled();
  });

  it('同一 messageId 重复到达不产生第二条（快照先到时幂等）', () => {
    const existing: ChatMessage = {
      id: 'msg_steering_1',
      role: 'user',
      content: '顺便把这个也改掉',
      status: 'completed',
    };
    const sink = createSink([existing]);

    applyStreamUserMessage({
      event: userMessageEvent({ queueItemId: 'queue-item-9' }),
      sessionId: 'sess-1',
      setMessages: sink.setMessages,
    });

    expect(sink.messages).toHaveLength(1);
    expect(sink.messages[0]).toBe(existing);
  });

  it('空正文不造 rawContent 空文本项（只有附件/纯图片消息形态）', () => {
    const sink = createSink();

    applyStreamUserMessage({
      event: userMessageEvent({ text: '' }),
      sessionId: 'sess-1',
      setMessages: sink.setMessages,
    });

    expect(sink.messages[0]?.rawContent).toEqual([]);
  });
});
