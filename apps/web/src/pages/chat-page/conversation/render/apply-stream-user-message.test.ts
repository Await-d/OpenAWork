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

  // 不变量：同一条用户消息（同一 `messageId` = `message_v2` 主键）无论经几条通道到达，
  // 本地都只能有一条气泡。attach 重放与快照水合是**两条独立通道**：谁先到都合法，
  // 后到的那次必须被精确 id 去重挡住，否则用户会看到自己的一句话出现两遍。
  it('attach 重放与快照水合携带同一 messageId 时只产生一条气泡', () => {
    const sink = createSink();

    // 第一次：attach 重放（`run-session-attach-effect.ts` 的 onEvent）。
    applyStreamUserMessage({
      event: userMessageEvent({ occurredAt: 1_700_000_000_000 }),
      sessionId: 'sess-1',
      setMessages: sink.setMessages,
    });
    // 第二次：同一拍的快照水合把同一条消息再带回来一次。
    applyStreamUserMessage({
      event: userMessageEvent({ occurredAt: 1_700_000_000_000 }),
      sessionId: 'sess-1',
      setMessages: sink.setMessages,
    });

    expect(sink.messages).toHaveLength(1);
    expect(sink.messages[0]?.id).toBe('msg_steering_1');
  });

  // 发起端（发送消息的那一端）在发送瞬间已经用本地有序 id 乐观插过一条用户气泡，
  // 与 `message_v2` 主键必然不同。这条 `user_message` 平时不回发起端，但断线重连后
  // attach 会把它重放回来 —— 若只按 id 精确去重，用户会看到自己刚发的话出现两遍。
  it('重放回来的 user_message 认领发起端的乐观气泡（不追加第二条）', () => {
    const optimistic: ChatMessage = {
      id: 'ordered-local-user-1',
      role: 'user',
      content: '顺便把这个也改掉',
      status: 'completed',
    };
    const sink = createSink([optimistic]);

    applyStreamUserMessage({
      event: userMessageEvent(),
      sessionId: 'sess-1',
      setMessages: sink.setMessages,
    });

    expect(sink.messages).toHaveLength(1);
    // 认领后本地气泡携带服务端主键，后续快照/去重都以它为准。
    expect(sink.messages[0]?.id).toBe('msg_steering_1');
    expect(sink.messages[0]?.content).toBe('顺便把这个也改掉');
  });

  // 反向约束：带 `queueItemId` 的是待发队列「立刻发送」插入的**另一条真实消息**，
  // 即使正文与末尾那条完全一致，也必须单独成一条（否则用户的两句话会被吞成一句）。
  it('带 queueItemId 的同文消息不被认领，单独成条', () => {
    const optimistic: ChatMessage = {
      id: 'ordered-local-user-1',
      role: 'user',
      content: '顺便把这个也改掉',
      status: 'completed',
    };
    const sink = createSink([optimistic]);

    applyStreamUserMessage({
      event: userMessageEvent({ queueItemId: 'queue-item-9' }),
      sessionId: 'sess-1',
      setMessages: sink.setMessages,
    });

    expect(sink.messages).toHaveLength(2);
    expect(sink.messages[0]?.id).toBe('ordered-local-user-1');
    expect(sink.messages[1]?.id).toBe('msg_steering_1');
  });

  // 反向约束二：**已被快照对账过的历史消息**（带 `clientRequestId`）绝不能被认领。
  //
  // 触发场景：用户连着发两条完全相同的消息（如两次「继续」），第二条由待发队列
  // auto-run 发出 —— 那不是本端手动发送，本地**没有**对应的乐观气泡。若认领判据只看
  // 「末尾 + 同文本」，就会把上一条历史消息的 id 改写成新主键：两条消息被合并成一条，
  // 旧 id 从列表里消失（后续按 id 引用的跳转 / 分支 / 删除全部失效）。
  it('已被快照对账的历史消息（带 clientRequestId）不被认领', () => {
    const settled: ChatMessage = {
      id: 'db-user-1',
      role: 'user',
      content: '继续',
      clientRequestId: 'req-previous',
      status: 'completed',
    };
    const sink = createSink([settled]);

    applyStreamUserMessage({
      event: userMessageEvent({ messageId: 'msg-from-queue', text: '继续' }),
      sessionId: 'sess-1',
      setMessages: sink.setMessages,
    });

    expect(sink.messages).toHaveLength(2);
    expect(sink.messages[0]?.id).toBe('db-user-1');
    expect(sink.messages[1]?.id).toBe('msg-from-queue');
  });
});
