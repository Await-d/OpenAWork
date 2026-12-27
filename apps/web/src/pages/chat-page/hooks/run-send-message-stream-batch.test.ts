// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '../../../components/conversation-runtime/messages/support.js';
import {
  normalizeChatMessages,
  reconcileSnapshotChatMessages,
} from '../../../components/conversation-runtime/messages/support.js';
import { runSendMessage } from './run-send-message.js';
import type { SendMessageDeps } from './run-send-message.js';
import type { StreamFrameHandle } from '../../../components/conversation-runtime/stream/stream-frame-controller.js';

type Handlers = Parameters<SendMessageDeps['client']['stream']>[2];

function createHarness() {
  let handlers: Handlers | undefined;
  let messages: ChatMessage[] = [];
  const ref = <T>(current: T) => ({ current });
  const deps = {
    activeSessionRef: ref<string | null>('session-1'),
    streamFrameHandleRef: ref<StreamFrameHandle | null>(null),
    streamBufferRef: ref(''),
    streamThinkingBlocksRef: ref([]),
    streamingSegmentsRef: ref([]),
    appendAssistantEventMessages: vi.fn(),
    composerCommandDescriptors: [],
    currentSessionId: 'session-1',
    gatewayUrl: 'http://gateway.test',
    imageGenerationBusy: false,
    imageGenerationMode: false,
    remoteSessionBusyState: null,
    token: null,
    client: {
      getActiveStreamClientRequestId: () => 'request-1',
      stream: (_sid: string, _text: string, callbacks: Handlers) => {
        handlers = callbacks;
      },
    },
    currentAssistantStreamMessageIdRef: ref<string | null>(null),
    dialogueMode: 'coding',
    effectiveAgentId: '',
    effectiveModelId: 'model',
    effectiveProviderId: '',
    ensureSession: async () => ({ sessionId: 'session-1' }),
    isFollowingRef: ref(true),
    prefersReducedMotion: true,
    requestSessionListRefresh: vi.fn(),
    loadCurrentSessionSnapshot: vi.fn(async () => undefined),
    resolveAssistantCapabilityKind: () => 'tool',
    scrollToBottom: vi.fn(),
    sessionModesHydrated: false,
    sessionModelSelectionSourceRef: ref(null),
    setActiveStreamFirstTokenLatencyMs: vi.fn(),
    setActiveStreamRoundStartedAt: vi.fn(),
    setActiveStreamStartedAt: vi.fn(),
    setHasPendingFollowContent: vi.fn(),
    setMessages: (action: Parameters<SendMessageDeps['setMessages']>[0]) => {
      messages = typeof action === 'function' ? action(messages) : action;
      for (const message of messages) {
        message.parts?.forEach(Object.freeze);
        if (message.parts) Object.freeze(message.parts);
        Object.freeze(message);
      }
      Object.freeze(messages);
    },
    setPendingQuestions: vi.fn(),
    openBrowserPreview: vi.fn(),
    setBrowserPreviewUrl: vi.fn(),
    setEditorMode: vi.fn(),
    sessionTerminals: { applyRunEvent: vi.fn() },
    devServerDetectedTerminalIdsRef: ref(new Set<string>()),
    loadPendingQuestionForSession: vi.fn(),
    setReportedStreamUsage: vi.fn(),
    setRightPanelState: vi.fn(),
    setSessionStateStatus: vi.fn(),
    setShowScrollToBottom: vi.fn(),
    setStoppingStream: vi.fn(),
    setStreamBuffer: vi.fn(),
    setStreamError: vi.fn(),
    setStreamThinkingBlocks: vi.fn(),
    setStreamThinkingBuffer: vi.fn(),
    setStreaming: vi.fn(),
    setStreamingSegments: vi.fn(),
    stoppingStreamRef: ref(false),
    streamRevealNextAllowedAtRef: ref(0),
    streamRevealTargetCodePointsRef: ref<string[]>([]),
    streamRevealTargetRef: ref(''),
    streamRevealVisibleCodePointCountRef: ref(0),
    streamRevealVisibleRef: ref(''),
    streaming: false,
    streamingRef: ref(false),
    thinkingEnabled: true,
    webSearchEnabled: false,
    yoloMode: false,
    INITIAL_TURN_LIMIT: 10,
    resetStreamState: vi.fn(() => {
      deps.streamingRef.current = false;
    }),
  } as unknown as SendMessageDeps & {
    setBrowserPreviewUrl: ReturnType<typeof vi.fn>;
    setEditorMode: ReturnType<typeof vi.fn>;
  };
  return {
    deps,
    start: (text = 'hello') => runSendMessage(deps, text),
    messages: () => messages,
    handlers: () => {
      if (!handlers) throw new Error('stream not started');
      return handlers;
    },
    assistants: () => messages.filter((message) => message.role === 'assistant'),
  };
}

let frames: Map<number, FrameRequestCallback>;
beforeEach(() => {
  vi.useFakeTimers();
  frames = new Map();
  let next = 0;
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
    frames.set(++next, callback);
    return next;
  });
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
    frames.delete(id);
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const reason = (delta: string, eventId: string) => ({
  type: 'thinking_delta' as const,
  delta,
  eventId,
  itemId: 'reason',
  occurredAt: 100,
});

describe('runSendMessage stream delta batching', () => {
  it('新建会话的首条消息显式透传建会话选型，不依赖会被会话切换清空的 source ref', async () => {
    const h = createHarness();
    (h.deps as unknown as { ensureSession: SendMessageDeps['ensureSession'] }).ensureSession =
      async () => ({
        sessionId: 'session-1',
        newSessionModel: {
          modelId: 'model-confirmed',
          providerId: 'provider-confirmed',
          modelLabel: 'Confirmed Model',
          thinkingRequest: { thinkingEnabled: false, reasoningEffort: undefined },
        },
      });
    // 复现真实时序：`runEnsureSession` 里 `navigate('/chat/<id>')` 之后，会话切换
    // effect 把 source 清成 null；而 `sessionModesHydrated` 仍是欢迎页那次渲染的
    // 闭包值（false）。旧实现因此判定成「不显式发送」，退化到 `model: 'default'`，
    // 让网关按「会话 metadata → chat 默认 → gpt-4o」自行兜底。
    (h.deps.sessionModelSelectionSourceRef as { current: string | null }).current = null;
    (h.deps as unknown as { sessionModesHydrated: boolean }).sessionModesHydrated = false;

    await h.start();

    expect(h.handlers().model).toBe('model-confirmed');
    expect(h.handlers().providerId).toBe('provider-confirmed');
  });

  it('发送流检测开发服务时通过布局入口打开预览且每个终端只打开一次', async () => {
    const h = createHarness();
    await h.start();
    const event = {
      type: 'terminal_output' as const,
      terminalId: 'dev',
      outputBytesTotal: 29,
      outputTail: 'Local: http://localhost:5173/',
    };
    h.handlers().onEvent?.(event);
    h.handlers().onEvent?.(event);
    expect(h.deps.openBrowserPreview).toHaveBeenCalledExactlyOnceWith(
      'http://localhost:5173/',
      'currentTab',
    );
    expect(h.deps.setBrowserPreviewUrl).not.toHaveBeenCalled();
    expect(h.deps.setEditorMode).not.toHaveBeenCalled();
  });

  it('切换会话后迟到的开发服务输出不打开预览', async () => {
    const h = createHarness();
    await h.start();
    h.deps.activeSessionRef.current = 'session-2';
    h.handlers().onEvent?.({
      type: 'terminal_output',
      terminalId: 'dev',
      outputBytesTotal: 29,
      outputTail: 'Local: http://localhost:5173/',
    });
    expect(h.deps.openBrowserPreview).not.toHaveBeenCalled();
  });

  it.each([null, 'request-1', 'stale-request'])(
    '仅关联本次乐观用户消息，已有请求为 %s',
    async (existingRequestId) => {
      const h = createHarness();
      const otherMessages: ChatMessage[] = [
        { id: 'other-user', role: 'user', content: 'hello', clientRequestId: 'other-request' },
        { id: 'other-assistant', role: 'assistant', content: 'hello' },
      ];
      h.deps.setMessages(otherMessages);
      const stream = h.deps.client.stream;
      let optimistic: ChatMessage | undefined;
      h.deps.client.stream = (sid, text, callbacks) => {
        stream(sid, text, callbacks);
        if (existingRequestId) {
          h.deps.setMessages((previous) =>
            previous.map((message, index) =>
              index === 2 ? { ...message, clientRequestId: existingRequestId } : message,
            ),
          );
        }
        optimistic = h.messages()[2];
      };
      if (existingRequestId === null) {
        h.deps.client.getActiveStreamClientRequestId = () => null;
      }

      await h.start();
      expect(h.messages()[0]).toBe(otherMessages[0]);
      expect(h.messages()[1]).toBe(otherMessages[1]);
      expect(h.messages()[2]?.clientRequestId).toBe(
        existingRequestId === null ? undefined : 'request-1',
      );
      if (existingRequestId === 'stale-request') expect(h.messages()[2]).not.toBe(optimistic);
      else expect(h.messages()[2]).toBe(optimistic);
    },
  );

  it.each([
    [-60_000, 'hello'],
    [60_000, 'hello'],
    [-60_000, '服务端改写后的正文'],
    [60_000, '服务端改写后的正文'],
  ])('普通发送在时钟偏差 %s 和正文规范化后按请求对账：%s', async (clockOffset, serverText) => {
    const h = createHarness();
    const serverTime = Date.now() + clockOffset;
    // 每条用例必须用**不同的** requestId：`tool-settlement-reconciliation` 的
    // 单飞集合（`inFlightRequestIds`）是模块级的，而一次对账链会 sleep 满 4 档
    // （800/1500/3000/6000），测试只推进 800ms 就断言，链会**悬在下一档 sleep 上**
    // —— `finally` 没跑，同一个 id 就一直占着名额。共用 `request-1` 时，第 2 条
    // 起的对账会被单飞判定挡住直接让位（`attempts: 0`，零次快照请求）。
    const requestId = `request-${clockOffset}-${serverText}`;
    h.deps.client.getActiveStreamClientRequestId = () => requestId;
    const snapshot = normalizeChatMessages([
      {
        id: 'server-user',
        role: 'user',
        content: [{ type: 'text', text: `${serverText}  \n` }],
        createdAt: serverTime,
        clientRequestId: requestId,
      },
      {
        id: 'server-assistant',
        role: 'assistant',
        content: [{ type: 'text', text: 'reply' }],
        createdAt: serverTime + 1,
        clientRequestId: requestId,
      },
    ]);
    vi.mocked(h.deps.loadCurrentSessionSnapshot).mockImplementation(async () => {
      h.deps.setMessages((previous) => reconcileSnapshotChatMessages(previous, snapshot));
    });

    await h.start('hello  \n');
    expect.soft(h.messages()[0]?.clientRequestId).toBe(requestId);
    h.handlers().onDelta?.('reply');
    h.handlers().onDone?.('end_turn');
    await vi.advanceTimersByTimeAsync(799);
    expect(h.deps.loadCurrentSessionSnapshot).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    // 收尾对账要把**服务端视图**交给确认链（`onSnapshot`）——这是「不许改查本地
    // messages」那条不变量在调用签名上的体现，所以断言必须带上它；只写 messageLimit
    // 会在新增回调时变成一条「参数不匹配」的假失败。
    expect(h.deps.loadCurrentSessionSnapshot).toHaveBeenCalledWith('session-1', {
      messageLimit: 10,
      onSnapshot: expect.any(Function),
    });
    expect.soft(h.messages().map((message) => message.role)).toEqual(['user', 'assistant']);
    expect
      .soft(h.messages().map((message) => message.id))
      .toEqual(['server-user', 'server-assistant']);

    const otherUser: ChatMessage = {
      id: 'other-user',
      role: 'user',
      content: serverText,
      createdAt: serverTime,
      clientRequestId: 'other-request',
    };
    h.deps.setMessages((previous) => [...previous, otherUser]);
    await h.deps.loadCurrentSessionSnapshot('session-1');
    const secondSnapshot = h.messages();
    await h.deps.loadCurrentSessionSnapshot('session-1');
    expect(h.messages()).toEqual(secondSnapshot);
    expect(h.messages()).toHaveLength(3);
    expect(h.messages().find((message) => message.id === 'other-user')).toBe(otherUser);
  });

  it.each([true, false])(
    '收尾快照已持久化最新回复=%s 时，旧历史不会挤出最近 20 条消息',
    async (hasPersistedReply) => {
      const h = createHarness();
      const now = Date.now();
      const history = normalizeChatMessages(
        Array.from({ length: 24 }, (_, index) => [
          {
            id: `user-${index}`,
            role: 'user',
            content: `问题 ${index}`,
            createdAt: now - 60_000 + index * 2,
            clientRequestId: `request-old-${index}`,
          },
          {
            id: `assistant-${index}`,
            role: 'assistant',
            content: `回答 ${index}`,
            createdAt: now - 60_000 + index * 2 + 1,
            clientRequestId: `request-old-${index}:assistant:0`,
          },
        ]).flat(),
      );
      h.deps.setMessages(history);

      await h.start('最新问题');
      h.handlers().onDelta?.('最新回答');
      h.handlers().onDone?.('end_turn');
      const [latestUser, latestAssistant] = h.messages().slice(-2);
      expect(latestUser?.content).toBe('最新问题');
      expect(latestAssistant?.parts?.at(-1)).toMatchObject({ text: '最新回答' });

      const snapshot = hasPersistedReply
        ? [...history.slice(-18), latestUser!, { ...latestAssistant!, id: 'persisted-latest' }]
        : history.slice(-20);
      vi.mocked(h.deps.loadCurrentSessionSnapshot).mockImplementation(async () => {
        h.deps.setMessages((previous) => reconcileSnapshotChatMessages(previous, snapshot));
      });
      await vi.advanceTimersByTimeAsync(800);

      expect(h.messages().slice(0, -2)).toEqual(history);
      expect(h.messages().slice(-20).at(-2)?.content).toBe('最新问题');
      expect(h.messages().slice(-20).at(-1)?.parts?.at(-1)).toMatchObject({ text: '最新回答' });
    },
  );

  it('commits wire ordering and thinking end before the pending frame runs', async () => {
    const h = createHarness();
    await h.start();
    const callbacks = h.handlers();
    callbacks.onThinkingDelta?.(reason('think', '1'));
    callbacks.onThinkingEnd?.({ type: 'thinking_end', itemId: 'reason', occurredAt: 150 });
    callbacks.onDelta?.('before');
    callbacks.onEvent?.({
      type: 'tool_call_delta',
      toolCallId: 'tool',
      toolName: 'bash',
      inputDelta: '{}',
    });
    callbacks.onDelta?.('after');
    callbacks.onDone?.('end_turn');
    expect(h.assistants()).toHaveLength(1);
    expect(h.assistants()[0]?.parts).toMatchObject([
      { type: 'reasoning', text: 'think', endedAt: 150 },
      { type: 'text', text: 'before' },
      { type: 'tool', toolCallId: 'tool' },
      { type: 'text', text: 'after' },
    ]);
    expect(frames.size).toBe(0);
  });

  it('流内错误沿用当前流式消息 id，避免与实时气泡并排出现两条助手消息', async () => {
    const h = createHarness();
    await h.start();
    // 流式气泡在界面上由 overlay（id = currentAssistantStreamMessageIdRef）绘制，
    // messages 里此刻还没有这一轮。错误收尾若另铸 id，overlay 仍指着旧 id，
    // 结果就是「错误气泡 + 残留的流式气泡」两条并排（刷新后服务端只剩一条）。
    const streamingId = h.deps.currentAssistantStreamMessageIdRef.current;
    expect(streamingId).toBeTruthy();

    h.handlers().onError?.('STREAM_ERROR', '上游中断');

    const errored = h.assistants().filter((message) => message.status === 'error');
    expect(errored).toHaveLength(1);
    // 必须复用流式气泡的 id：merge 层靠 `activeStreamMessageId` 认领 overlay。
    expect(errored[0]?.id).toBe(streamingId);
    expect(errored[0]?.content).toContain('上游中断');
  });

  it('flushes each round before resetting accumulators and persists the final tail', async () => {
    const h = createHarness();
    await h.start();
    const callbacks = h.handlers();
    callbacks.onThinkingDelta?.(reason('first thought', '1'));
    callbacks.onDelta?.('first');
    callbacks.onEvent?.({ type: 'usage', round: 1 } as Parameters<
      NonNullable<Handlers['onEvent']>
    >[0]);
    callbacks.onDelta?.('second');
    callbacks.onThinkingDelta?.(reason('second thought', '2'));
    callbacks.onDone?.('end_turn');
    expect(h.assistants()).toHaveLength(2);
    expect(h.assistants()[0]?.parts).toMatchObject([
      { type: 'reasoning', text: 'first thought' },
      { type: 'text', text: 'first' },
    ]);
    expect(h.assistants()[1]?.parts).toMatchObject([
      { type: 'text', text: 'second' },
      { type: 'reasoning', text: 'second thought' },
    ]);
    expect(frames.size).toBe(0);
  });

  it.each(['cancelled', 'error'] as const)('flushes pending thinking on %s', async (terminal) => {
    const h = createHarness();
    await h.start();
    h.handlers().onThinkingDelta?.(reason('tail thought', '1'));
    if (terminal === 'cancelled') h.handlers().onDone?.('cancelled');
    else h.handlers().onError?.('TEST_ERROR', 'failed');
    expect(h.assistants()).toHaveLength(1);
    expect(h.assistants()[0]).toMatchObject({ status: terminal });
    expect(JSON.stringify(h.assistants()[0])).toContain('tail thought');
    expect(frames.size).toBe(0);
  });

  it('releases local streaming state when the run pauses for a question', async () => {
    const h = createHarness();
    await h.start();
    const callbacks = h.handlers();
    callbacks.onDelta?.('before question');
    callbacks.onEvent?.({
      type: 'question_asked',
      requestId: 'question-1',
      toolName: 'question',
      title: '需要补充信息',
    });
    callbacks.onDone?.('end_turn');

    expect(h.deps.streamingRef.current).toBe(false);
    expect(h.deps.setStreaming).toHaveBeenLastCalledWith(false);
    expect(h.deps.setSessionStateStatus).toHaveBeenCalledWith('paused');
    expect(h.deps.setStreamBuffer).toHaveBeenCalledWith('before question');
    expect(h.deps.resetStreamState).not.toHaveBeenCalled();
  });

  it('flushes the wire tail to cache refs after active session changes without publishing state', async () => {
    const h = createHarness();
    await h.start();
    h.handlers().onThinkingDelta?.(reason('cached thought', '1'));
    h.handlers().onDelta?.('cached text');
    vi.mocked(h.deps.setStreamingSegments).mockClear();
    vi.mocked(h.deps.setStreamThinkingBlocks).mockClear();
    h.deps.activeSessionRef.current = 'session-2';
    h.deps.streamFrameHandleRef.current?.flushToRefs();
    expect(h.deps.streamBufferRef.current).toBe('cached text');
    expect(h.deps.streamThinkingBlocksRef.current[0]?.text).toBe('cached thought');
    expect(h.deps.streamingSegmentsRef.current).toMatchObject([
      { type: 'reasoning', text: 'cached thought' },
      { type: 'text', text: 'cached text' },
    ]);
    expect(h.deps.setStreamingSegments).not.toHaveBeenCalled();
    expect(h.deps.setStreamThinkingBlocks).not.toHaveBeenCalled();
    expect(frames.size).toBe(0);
  });

  it.each(['done', 'error'] as const)(
    'late %s cannot clear a newer request on the same session',
    async (terminal) => {
      const h = createHarness();
      await h.start();
      const old = h.handlers();
      h.deps.streamingRef.current = false;
      await h.start();
      const current = h.deps.streamFrameHandleRef.current;
      const resets = vi.mocked(h.deps.resetStreamState).mock.calls.length;
      if (terminal === 'done') old.onDone?.('end_turn');
      else old.onError?.('LATE', 'old error');
      expect(h.deps.streamFrameHandleRef.current).toBe(current);
      expect(h.deps.resetStreamState).toHaveBeenCalledTimes(resets);
      expect(h.assistants()).toEqual([]);
    },
  );

  it('keeps the same handle across rounds and flushes only the new round', async () => {
    const h = createHarness();
    await h.start();
    const handle = h.deps.streamFrameHandleRef.current;
    h.handlers().onDelta?.('first');
    handle?.flushToRefs();
    const oldParts = h.deps.streamingSegmentsRef.current;
    h.handlers().onEvent?.({ type: 'usage', round: 1 } as Parameters<
      NonNullable<Handlers['onEvent']>
    >[0]);
    h.handlers().onDelta?.('second');
    handle?.flushToRefs();
    expect(h.deps.streamFrameHandleRef.current).toBe(handle);
    expect(h.deps.streamBufferRef.current).toBe('second');
    expect(h.deps.streamingSegmentsRef.current).toMatchObject([{ type: 'text', text: 'second' }]);
    expect(oldParts).toMatchObject([{ type: 'text', text: 'first' }]);
  });

  it('网关推进到下一轮时，仍停在运行中的工具在提交前收口为完成并触发快照补全', async () => {
    const h = createHarness();
    await h.start();
    const callbacks = h.handlers();
    callbacks.onThinkingDelta?.(reason('先查一下', '1'));
    callbacks.onEvent?.({
      type: 'tool_call_delta',
      toolCallId: 'rc1',
      toolName: 'run_code',
      inputDelta: '{"code":"return 1;"}',
    } as Parameters<NonNullable<Handlers['onEvent']>>[0]);
    callbacks.onEvent?.({
      type: 'usage',
      round: 1,
      inputTokens: 1,
      outputTokens: 1,
      totalTokens: 2,
    } as Parameters<NonNullable<Handlers['onEvent']>>[0]);
    callbacks.onEvent?.({
      type: 'tool_progress',
      toolCallId: 'rc1',
      toolName: 'run_code',
      subTools: [{ index: 0, tool: 'grep', status: 'completed', durationMs: 64 }],
      completedCount: 1,
      totalCount: 1,
    } as Parameters<NonNullable<Handlers['onEvent']>>[0]);
    // 注意：故意不投递 tool_result —— 模拟结果事件丢失。
    callbacks.onThinkingDelta?.(reason('下一轮', '2'));

    expect(h.assistants()).toHaveLength(1);
    const toolPart = h.assistants()[0]?.parts?.find((part) => part.type === 'tool');
    expect(toolPart).toMatchObject({ toolCallId: 'rc1', status: 'completed' });
  });

  it('正常收尾（end_turn）同样收口仍停在运行中的工具；取消收尾不收口', async () => {
    const h = createHarness();
    await h.start();
    const callbacks = h.handlers();
    callbacks.onEvent?.({
      type: 'tool_call_delta',
      toolCallId: 'rc1',
      toolName: 'run_code',
      inputDelta: '{"code":"return 1;"}',
    } as Parameters<NonNullable<Handlers['onEvent']>>[0]);
    callbacks.onEvent?.({
      type: 'tool_progress',
      toolCallId: 'rc1',
      toolName: 'run_code',
      subTools: [{ index: 0, tool: 'grep', status: 'completed', durationMs: 64 }],
      completedCount: 1,
      totalCount: 1,
    } as Parameters<NonNullable<Handlers['onEvent']>>[0]);
    callbacks.onDone?.('end_turn');
    expect(h.assistants()).toHaveLength(1);
    expect(h.assistants()[0]?.parts?.find((part) => part.type === 'tool')).toMatchObject({
      toolCallId: 'rc1',
      status: 'completed',
    });

    const cancelled = createHarness();
    await cancelled.start();
    const cancelledCallbacks = cancelled.handlers();
    cancelledCallbacks.onEvent?.({
      type: 'tool_call_delta',
      toolCallId: 'rc2',
      toolName: 'run_code',
      inputDelta: '{"code":"return 2;"}',
    } as Parameters<NonNullable<Handlers['onEvent']>>[0]);
    cancelledCallbacks.onDone?.('cancelled');
    expect(cancelled.assistants()).toHaveLength(1);
    expect(cancelled.assistants()[0]?.parts?.find((part) => part.type === 'tool')).toMatchObject({
      toolCallId: 'rc2',
      status: 'running',
    });
  });

  it('ignores queued frames and late completion after a session switch', async () => {
    const h = createHarness();
    await h.start();
    h.handlers().onThinkingDelta?.(reason('old thought', '1'));
    h.deps.activeSessionRef.current = 'session-2';
    for (const callback of frames.values()) callback(0);
    expect(h.deps.setStreamingSegments).not.toHaveBeenCalled();
    expect(h.deps.setStreamThinkingBlocks).toHaveBeenCalledTimes(1);
    h.handlers().onDone?.('end_turn');
    expect(h.assistants()).toEqual([]);
    expect(h.deps.resetStreamState).not.toHaveBeenCalled();
  });
});
