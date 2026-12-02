// @vitest-environment jsdom
/**
 * 回归：bash 轮之后终轮正文整段丢失时，收尾不得写空助手消息
 *
 * 现场形态（用户报告）：工具卡片停在「已完成」、总结气泡消失、刷新后才出现。
 * 根因链：`done` 早于服务端落库 + 终轮 delta 没进到本地 → 旧实现照样定稿，写出一条
 * 零高度空助手消息，并占住「最新消息」位置；此后没有任何路径再对账（`/recovery` 周期
 * 轮询只在 running 时跑），界面永久停在工具卡片上。
 *
 * 新契约：
 * 1. 终轮无内容时**不定稿**（不写空助手消息）；
 * 2. 改为按退避向服务端确认（重试链见 `final-round-confirmation.test.ts`），
 *    确认到就把服务端那条取回来。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '../../../components/conversation-runtime/messages/support.js';
import { normalizeChatMessages } from '../../../components/conversation-runtime/messages/support.js';
import { runSendMessage } from './run-send-message.js';
import type { SendMessageDeps } from './run-send-message.js';
import type { StreamFrameHandle } from '../../../components/conversation-runtime/stream/stream-frame-controller.js';

type Handlers = Parameters<SendMessageDeps['client']['stream']>[2];
type SnapshotMessages = ReturnType<typeof normalizeChatMessages>;

function createHarness(snapshots: SnapshotMessages[], options?: { requestId?: string | null }) {
  let handlers: Handlers | undefined;
  let messages: ChatMessage[] = [];
  const ref = <T>(current: T) => ({ current });
  const pending = [...snapshots];
  const loadCurrentSessionSnapshot = vi.fn(
    async (
      _sessionId: string,
      opts?: { onSnapshot?: (messages: ChatMessage[]) => void } | undefined,
    ) => {
      const snapshot = pending.shift() ?? [];
      opts?.onSnapshot?.(snapshot);
      if (snapshot.length > 0) {
        messages = snapshot;
      }
    },
  );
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
      getActiveStreamClientRequestId: () =>
        options?.requestId === undefined ? 'request-1' : options.requestId,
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
    loadCurrentSessionSnapshot,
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
  } as unknown as SendMessageDeps;
  return {
    deps,
    start: (text = '帮我看看目录') => runSendMessage(deps, text),
    messages: () => messages,
    handlers: () => {
      if (!handlers) throw new Error('stream not started');
      return handlers;
    },
    assistants: () => messages.filter((message) => message.role === 'assistant'),
    loadCurrentSessionSnapshot,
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

function serverSnapshot(now: number, options?: { withFinalRound?: boolean }): SnapshotMessages {
  const rows: unknown[] = [
    {
      id: 'srv-user',
      role: 'user' as const,
      content: [{ type: 'text' as const, text: '帮我看看目录' }],
      createdAt: now,
      clientRequestId: 'request-1',
    },
    {
      id: 'srv-round-1',
      role: 'assistant' as const,
      content: [
        {
          type: 'tool_call' as const,
          toolCallId: 'call-1',
          toolName: 'bash',
          input: { command: 'ls' },
        },
      ],
      createdAt: now + 1,
      clientRequestId: 'request-1:assistant:1',
    },
    {
      id: 'srv-tool-1',
      role: 'tool' as const,
      content: [
        {
          type: 'tool_result' as const,
          toolCallId: 'call-1',
          toolName: 'bash',
          output: 'a.txt',
        },
      ],
      createdAt: now + 40_000,
      clientRequestId: 'request-1',
    },
  ];
  if (options?.withFinalRound === true) {
    rows.push({
      id: 'srv-round-2',
      role: 'assistant' as const,
      content: [{ type: 'text' as const, text: '目录里只有 a.txt' }],
      createdAt: now + 41_000,
      clientRequestId: 'request-1',
    });
  }
  return normalizeChatMessages(rows);
}

/** 驱动到「bash 轮已提交、终轮正文一个 delta 都没到」的现场形态。 */
function driveBashThenEmptyFinalRound(h: ReturnType<typeof createHarness>) {
  const cb = h.handlers();
  cb.onEvent?.({
    type: 'tool_call_delta',
    toolCallId: 'call-1',
    toolName: 'bash',
    inputDelta: '{"command":"ls"}',
  } as Parameters<NonNullable<Handlers['onEvent']>>[0]);
  cb.onEvent?.({ type: 'usage', round: 1 } as Parameters<NonNullable<Handlers['onEvent']>>[0]);
  cb.onEvent?.({
    type: 'tool_result',
    toolCallId: 'call-1',
    toolName: 'bash',
    output: 'a.txt',
    isError: false,
  } as Parameters<NonNullable<Handlers['onEvent']>>[0]);
  cb.onDone?.('end_turn');
  return cb;
}

describe('bash 之后终轮正文丢失', () => {
  it('不写空助手消息，并在服务端已落库时把总结取回本地', async () => {
    const now = Date.now();
    const h = createHarness([serverSnapshot(now, { withFinalRound: true })]);
    await h.start();
    driveBashThenEmptyFinalRound(h);

    // 不定稿：不出现空助手消息（只有第 1 轮的 bash 卡片）
    expect(h.assistants()).toHaveLength(1);
    expect(JSON.stringify(h.assistants()[0])).toContain('call-1');

    await vi.advanceTimersByTimeAsync(800);
    expect(h.loadCurrentSessionSnapshot).toHaveBeenCalledTimes(1);
    expect(h.loadCurrentSessionSnapshot.mock.calls[0]?.[1]).toMatchObject({ messageLimit: 10 });
    expect(h.messages().some((message) => message.content.includes('目录里只有 a.txt'))).toBe(true);
  });

  it('服务端尚未落库时，界面上留下的是 bash 卡片而不是一条空消息', async () => {
    const now = Date.now();
    const h = createHarness([serverSnapshot(now)]);
    await h.start();
    driveBashThenEmptyFinalRound(h);

    await vi.advanceTimersByTimeAsync(800);
    expect(h.loadCurrentSessionSnapshot).toHaveBeenCalledTimes(1);
    expect(h.assistants()).toHaveLength(1);
    expect(JSON.stringify(h.assistants()[0])).toContain('call-1');
    expect(h.messages().some((message) => message.content.trim().length === 0)).toBe(false);
  });

  it('正常回合（终轮有正文）只在首档 800ms 拉一次快照', async () => {
    // 首档快照就带「本请求已落库 + 工具已结算」：收尾对账（`reconcileToolSettlement`）
    // 应立刻收工，不再进入 1500 / 3000 / 6000 的退避重试 —— 「正常回合一个请求都不多发」
    // 这条契约在「有界重试」实现下依然成立，前提是探测真的看到了本请求。
    const now = Date.now();
    const h = createHarness([serverSnapshot(now)]);
    await h.start();
    const cb = h.handlers();
    cb.onEvent?.({
      type: 'tool_call_delta',
      toolCallId: 'call-1',
      toolName: 'bash',
      inputDelta: '{"command":"ls"}',
    } as Parameters<NonNullable<Handlers['onEvent']>>[0]);
    cb.onEvent?.({ type: 'usage', round: 1 } as Parameters<NonNullable<Handlers['onEvent']>>[0]);
    cb.onEvent?.({
      type: 'tool_result',
      toolCallId: 'call-1',
      toolName: 'bash',
      output: 'a.txt',
      isError: false,
    } as Parameters<NonNullable<Handlers['onEvent']>>[0]);
    cb.onDelta?.('目录里只有 a.txt');
    cb.onDone?.('end_turn');

    expect(h.assistants()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(799);
    expect(h.loadCurrentSessionSnapshot).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(h.loadCurrentSessionSnapshot).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.loadCurrentSessionSnapshot).toHaveBeenCalledTimes(1);
  });

  it('停止原因是 error 且本轮为空时，仍保留一条 error 状态的定稿消息', async () => {
    const h = createHarness([]);
    await h.start();
    const cb = h.handlers();
    cb.onEvent?.({
      type: 'tool_call_delta',
      toolCallId: 'call-1',
      toolName: 'bash',
      inputDelta: '{"command":"ls"}',
    } as Parameters<NonNullable<Handlers['onEvent']>>[0]);
    cb.onEvent?.({ type: 'usage', round: 1 } as Parameters<NonNullable<Handlers['onEvent']>>[0]);
    cb.onEvent?.({
      type: 'tool_result',
      toolCallId: 'call-1',
      toolName: 'bash',
      output: 'a.txt',
      isError: false,
    } as Parameters<NonNullable<Handlers['onEvent']>>[0]);
    cb.onDone?.('error');

    // error 终态不走 onError 回调，错误只能靠消息状态呈现 —— 不得被「空终轮」逻辑吞掉。
    // 本用例里 bash 轮尚未提交（没有轮次边界），所以定稿的就是那一条、长度仍是 1。
    expect(h.assistants()).toHaveLength(1);
    expect(h.assistants()[0]?.status).toBe('error');
  });

  it('拿不到请求 id 时收尾仍刷新一次快照（不写空消息，也不空跑确认链）', async () => {
    const h = createHarness([], { requestId: null });
    await h.start();
    driveBashThenEmptyFinalRound(h);

    expect(h.assistants()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(799);
    expect(h.loadCurrentSessionSnapshot).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(h.loadCurrentSessionSnapshot).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_000);
    // 没有身份就无法确认：只保留这一档刷新，不进入退避重试。
    expect(h.loadCurrentSessionSnapshot).toHaveBeenCalledTimes(1);
  });
});
