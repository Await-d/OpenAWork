/**
 * `useConversationStream` 对 `user_message`（待发队列「立刻发送」插入的用户消息）的处理。
 *
 * 这条路径的可观测后果有两件，缺一都算失败：
 * 1. **用户能看到自己插的那句话**——网关已在 `message_v2` 落库，但客户端不渲染就等于
 *    「模型在回应一句自己没见过的消息」；
 * 2. **本地待发条目要被摘掉**——服务端已出队，本地不摘会一直显示一条永远不会发出的
 *    待发行（由 `onQueuedMessageSteeringApplied` 总线通知队列持方）。
 */

import { act, cleanup, renderHook } from '@testing-library/react';
import type { RunEvent } from '@openAwork/shared';
import type { PendingPermissionRequest } from '@openAwork/web-client';
import { afterEach, describe, expect, it } from 'vitest';
import type { ChatMessage, ChatMessagePart } from '../messages/support.js';
import {
  useConversationStream,
  type ConversationStreamRefs,
  type ConversationStreamSetters,
} from './use-conversation-stream.js';
import type { StreamingThinkingBlock } from './streaming-thinking.js';
import type { ChatBackendUsageSnapshot } from './stream-usage.js';

const noop = () => undefined;

function createHarness() {
  const messages: { current: ChatMessage[] } = { current: [] };
  const segments: { current: ChatMessagePart[] } = { current: [] };

  const applySetter =
    <T,>(store: { current: T }) =>
    (value: React.SetStateAction<T>) => {
      store.current =
        typeof value === 'function' ? (value as (previous: T) => T)(store.current) : value;
    };

  const setters: ConversationStreamSetters = {
    setMessages: applySetter(messages),
    setStreaming: noop,
    setStoppingStream: noop,
    setStreamBuffer: noop,
    setStreamThinkingBuffer: noop,
    setStreamThinkingBlocks: noop as React.Dispatch<React.SetStateAction<StreamingThinkingBlock[]>>,
    setStreamingSegments: applySetter(segments),
    setReportedStreamUsage: noop as React.Dispatch<
      React.SetStateAction<ChatBackendUsageSnapshot | null>
    >,
    setStreamError: noop,
    setActiveStreamStartedAt: noop,
    setActiveStreamFirstTokenLatencyMs: noop,
    setLatestUpstreamSummary: noop,
    setSessionStateStatus: noop,
    setPendingPermissions: noop as React.Dispatch<React.SetStateAction<PendingPermissionRequest[]>>,
  };

  const refs: ConversationStreamRefs = {
    currentAssistantStreamMessageIdRef: { current: 'streaming-message' },
    streamingRef: { current: true },
    stoppingStreamRef: { current: false },
    streamClientRequestIdRef: { current: null },
    requestProviderIdRef: { current: undefined },
    requestModelLabelRef: { current: undefined },
    requestAgentIdRef: { current: undefined },
  };

  const rendered = renderHook(() =>
    useConversationStream(refs, setters, {
      sessionId: 'session-1',
      requestStartedAt: 1_000,
    }),
  );

  return { messages, ...rendered };
}

afterEach(() => {
  cleanup();
});

describe('useConversationStream · user_message', () => {
  it('把插入的用户消息渲染成普通 user 气泡（id 用网关的 messageId）', () => {
    const { messages, result } = createHarness();
    const event: RunEvent = {
      type: 'user_message',
      messageId: 'msg-injected-1',
      text: '先跑测试再加功能',
      queueItemId: 'queue-item-1',
    };

    act(() => {
      result.current.handleEvent(event);
    });

    expect(messages.current).toHaveLength(1);
    expect(messages.current[0]).toMatchObject({
      id: 'msg-injected-1',
      role: 'user',
      content: '先跑测试再加功能',
      status: 'completed',
    });
  });

  it('同一 messageId 重放不产生第二条（attach 重连会重放事件）', () => {
    const { messages, result } = createHarness();
    const event: RunEvent = {
      type: 'user_message',
      messageId: 'msg-injected-1',
      text: '只应出现一次',
    };

    act(() => {
      result.current.handleEvent(event);
      result.current.handleEvent(event);
      result.current.handleEvent(event);
    });

    expect(messages.current).toHaveLength(1);
  });

  it('通知队列持方摘掉本地条目，并带上条目 id 与会话 id', () => {
    const { result } = createHarness();
    const received: Array<{ itemId: string; sessionId: string }> = [];
    const handler = (event: Event): void => {
      const detail = (event as CustomEvent<{ itemId: string; sessionId: string } | null>).detail;
      if (detail) {
        received.push(detail);
      }
    };
    window.addEventListener('openAwork:queued-message-steering-applied', handler);

    try {
      act(() => {
        result.current.handleEvent({
          type: 'user_message',
          messageId: 'msg-injected-2',
          text: '插一句',
          queueItemId: 'queue-item-2',
        });
      });
    } finally {
      window.removeEventListener('openAwork:queued-message-steering-applied', handler);
    }

    expect(received).toEqual([{ itemId: 'queue-item-2', sessionId: 'session-1' }]);
  });

  it('没有 queueItemId 时不广播（正常发送的用户轮不会带该字段）', () => {
    const { result } = createHarness();
    const received: unknown[] = [];
    const handler = (event: Event): void => {
      received.push((event as CustomEvent<unknown>).detail);
    };
    window.addEventListener('openAwork:queued-message-steering-applied', handler);

    try {
      act(() => {
        result.current.handleEvent({
          type: 'user_message',
          messageId: 'msg-plain',
          text: '普通消息',
        });
      });
    } finally {
      window.removeEventListener('openAwork:queued-message-steering-applied', handler);
    }

    expect(received).toHaveLength(0);
  });
});
