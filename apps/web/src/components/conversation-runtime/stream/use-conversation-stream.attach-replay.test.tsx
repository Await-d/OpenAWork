/**
 * attach 重放的「已提交轮」抑制。
 *
 * ## 背景
 *
 * `/stream/attach` 会把当前 run 的**全部**事件重放一遍，其中包含已经落库、已经渲染
 * 成历史消息的轮次。`deliveredEventIds` 幂等闸只能挡住「本次连接已投递过」的事件
 * ——重连 / 换端 attach 时那个集合是空的，于是已提交轮的正文被再累加一遍，表现为
 * 同一条气泡里的正文成倍变长。
 *
 * ## 收口方式
 *
 * 网关在发布 `text_delta` / `thinking_delta` 时注入权威轮次（`stream.ts` 的轮次循环
 * 变量，随 `payload_json` 落库、随 SSE 下发）。客户端在 attach 时从历史反推「已提交
 * 到第几轮」（`resolveTrailingRequestRoundIndex`），不高于该轮次的增量一律丢弃。
 *
 * ## 两条保护缺一不可
 *
 * - `round === undefined`（实时流 / 老网关）→ **不抑制**；
 * - `committedRoundIndex === null`（未接线 / 开新流 / 历史尾部是 user）→ **不抑制**。
 *
 * 任一缺失都退回既有行为。取舍是明确的：**宁可重复一次，也不吞掉真实内容**——重复
 * 可以被快照对账收敛，而吞内容只能靠用户刷新才能发现。
 */

import { act, cleanup, renderHook } from '@testing-library/react';
import type { RunEvent } from '@openAwork/shared';
import type { PendingPermissionRequest } from '@openAwork/web-client';
import { afterEach, describe, expect, it } from 'vitest';
import type { ChatMessage, ChatMessagePart } from '../messages/support.js';
import {
  useConversationStream,
  type ConversationStreamConfig,
  type ConversationStreamRefs,
  type ConversationStreamSetters,
} from './use-conversation-stream.js';
import type { StreamingThinkingBlock } from './streaming-thinking.js';
import type { ChatBackendUsageSnapshot } from './stream-usage.js';

const noop = () => undefined;

function createHarness(refOverrides?: Partial<ConversationStreamRefs>) {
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
    currentAssistantStreamMessageIdRef: { current: 'round-message' },
    streamingRef: { current: true },
    stoppingStreamRef: { current: false },
    streamClientRequestIdRef: { current: null },
    requestProviderIdRef: { current: undefined },
    requestModelLabelRef: { current: undefined },
    requestAgentIdRef: { current: undefined },
    ...refOverrides,
  };

  return { messages, refs, segments, setters };
}

function renderStream(
  config?: Partial<ConversationStreamConfig>,
  refOverrides?: Partial<ConversationStreamRefs>,
) {
  const harness = createHarness(refOverrides);
  const rendered = renderHook(() =>
    useConversationStream(harness.refs, harness.setters, {
      sessionId: 'session-1',
      requestStartedAt: 1_000,
      ...config,
    }),
  );
  return { ...harness, ...rendered };
}

/** 一条已落库的中间轮助手消息（`clientRequestId` 带派生轮次后缀）。 */
function committedRound(round: number): ChatMessage {
  return {
    id: `assistant-${round}`,
    role: 'assistant',
    content: '已提交内容',
    clientRequestId: `req-1:assistant:${round}`,
    createdAt: 1_000 + round,
    status: 'completed',
  };
}

afterEach(() => {
  cleanup();
});

describe('attach 重放的已提交轮抑制', () => {
  it('attach 时丢弃已提交轮的重放正文', () => {
    const { result } = renderStream({ getMessages: () => [committedRound(2)] });

    act(() => {
      result.current.resetRoundAccumulators({ preserveDeliveredEventIds: true });
      result.current.handleEvent({ type: 'text_delta', delta: '重复的正文', round: 2 });
    });

    expect(result.current.getAccumulatedText()).toBe('');
  });

  it('attach 时新轮（round 高于已提交）的正文正常累加', () => {
    const { result } = renderStream({ getMessages: () => [committedRound(2)] });

    act(() => {
      result.current.resetRoundAccumulators({ preserveDeliveredEventIds: true });
      result.current.handleEvent({ type: 'text_delta', delta: '新内容', round: 3 });
    });

    expect(result.current.getAccumulatedText()).toBe('新内容');
  });

  it('attach 时缺 round 的正文照常累加（实时流不受影响）', () => {
    const { result } = renderStream({ getMessages: () => [committedRound(2)] });

    act(() => {
      result.current.resetRoundAccumulators({ preserveDeliveredEventIds: true });
      result.current.handleEvent({ type: 'text_delta', delta: '实时内容' });
    });

    expect(result.current.getAccumulatedText()).toBe('实时内容');
  });

  it('开新流（默认 reset）时不做任何抑制', () => {
    const { result } = renderStream({ getMessages: () => [committedRound(2)] });

    act(() => {
      // 不传 preserveDeliveredEventIds：这是新回合，历史里没有本请求的轮次。
      result.current.resetRoundAccumulators();
      result.current.handleEvent({ type: 'text_delta', delta: '新请求正文', round: 2 });
    });

    expect(result.current.getAccumulatedText()).toBe('新请求正文');
  });

  it('历史尾部是 user 时基准为 null，不做抑制', () => {
    // `resolveTrailingRequestRoundIndex` 遇 user 即返回 null：那条 user 之后属于
    // 新请求，把上一个请求的轮次套上去会误杀本轮的实时内容。
    const { result } = renderStream({
      getMessages: () => [
        committedRound(2),
        {
          id: 'user-new',
          role: 'user',
          content: '新提问',
          createdAt: 2_000,
        },
      ],
    });

    act(() => {
      result.current.resetRoundAccumulators({ preserveDeliveredEventIds: true });
      result.current.handleEvent({ type: 'text_delta', delta: '本轮正文', round: 2 });
    });

    expect(result.current.getAccumulatedText()).toBe('本轮正文');
  });

  it('thinking_delta 与正文同口径：已提交轮的思考也被抑制', () => {
    const { result } = renderStream({ getMessages: () => [committedRound(2)] });

    act(() => {
      result.current.resetRoundAccumulators({ preserveDeliveredEventIds: true });
      result.current.handleEvent({
        type: 'thinking_delta',
        delta: '重复的思考',
        round: 2,
      } as RunEvent);
    });

    // 未抑制时 `appendStreamingThinkingDelta` 会往 segments 落一条 reasoning 分片。
    expect(result.current.getCurrentSegments()).toHaveLength(0);
  });

  it('attach 后新轮的提交沿用网关轮次号，不从 1 重来', () => {
    // 回归背景：`resetRoundAccumulators` 曾把 `currentRoundIndex` 恒置为 1，而
    // `commitCurrentRound` 用它在 `clientRequestId` 上拼派生后缀。已提交到第 2 轮
    // 的会话 attach 后，第 3 轮的内容会以 `req:assistant:1` 落库，而网关落的是
    // `req:assistant:3` —— 两侧身份对不上，快照对账又退回内容匹配（就是重复
    // 渲染那条老路）。chat 侧早已是 `(lastCompletedRoundIndex ?? 0) + 1`。
    const { result, messages } = renderStream(
      { getMessages: () => [committedRound(2)] },
      { streamClientRequestIdRef: { current: 'req-1' } },
    );

    act(() => {
      result.current.resetRoundAccumulators({ preserveDeliveredEventIds: true });
      // 已提交轮的重放：被抑制
      result.current.handleEvent({ type: 'text_delta', delta: '第二轮重放', round: 2 });
      // 新轮内容：正常累加
      result.current.handleEvent({ type: 'text_delta', delta: '第三轮正文', round: 3 });
      // 该轮结束（网关上报轮次）
      result.current.handleEvent({
        type: 'usage',
        inputTokens: 10,
        outputTokens: 5,
        totalTokens: 15,
        round: 3,
      });
      // 下一轮开始：触发第三轮的 intermediate 提交
      result.current.handleEvent({ type: 'text_delta', delta: '第四轮正文', round: 4 });
    });

    const committed = messages.current.find((message) => message.content.includes('第三轮正文'));
    expect(committed?.clientRequestId).toBe('req-1:assistant:3');
  });
});
