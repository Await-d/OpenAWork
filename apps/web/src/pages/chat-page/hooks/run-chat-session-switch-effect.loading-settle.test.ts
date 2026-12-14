// @vitest-environment jsdom
/**
 * 会话切换加载态收敛的回归护栏。
 *
 * 缺陷形态：`sameSessionLocalStream` 早退与 `shouldSoftReloadCurrentSession` 两条
 * 分支都**不收敛** `isSessionLoading` / `showSkeletonAfterDelay`。它们的前一轮若已
 * abort 在途 recovery，就再没人会把这些标志关掉：
 * - `ChatPage` 的 `showSessionSwitchSkeleton` 以 `isSessionLoading` 为判据 → 骨架永久盖住内容；
 * - 三条快照轮询都要求 `!isSessionLoading` → 没有任何自愈路径；
 * 唯一出路是刷新页面（重建组件才清零这些内存态）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '../../../components/conversation-runtime/messages/support.js';
import type { StreamFrameHandle } from '../../../components/conversation-runtime/stream/stream-frame-controller.js';
import type { StreamingThinkingBlock } from '../../../components/conversation-runtime/stream/streaming-thinking.js';
import { createInitialChatRightPanelState } from '../state/chat-stream-state.js';
import { logger } from '../../../utils/log/logger.js';
import { runChatSessionSwitchEffect } from './run-chat-session-switch-effect.js';
import type { ChatSessionSwitchDeps } from './run-chat-session-switch-effect.js';

const { fetchRecovery } = vi.hoisted(() => ({ fetchRecovery: vi.fn() }));
vi.mock('../../../utils/session/session-recovery-flight.js', () => ({
  fetchSessionRecoveryOnce: fetchRecovery,
  SESSION_RECOVERY_CHILD_TURN_LIMIT: 0,
  SESSION_RECOVERY_MESSAGE_LIMIT: 10,
}));
vi.mock('../../../utils/log/logger.js', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

function userMessage(id: string, content: string): ChatMessage {
  return { id, role: 'user', content } as unknown as ChatMessage;
}

/** 最小可用 recovery：`metadata_json` 必须是 JSON 字符串（`parseSessionModeMetadata` 会解析）。 */
function buildRecovery(sessionId: string, messages: ChatMessage[]) {
  return {
    session: {
      id: sessionId,
      messages: messages.map((message) => ({
        id: message.id,
        role: message.role,
        createdAt: '2026-01-01T00:00:00.000Z',
        content: [{ type: 'text', text: message.content }],
      })),
      runEvents: [],
      metadata_json: '{}',
      state_status: 'idle',
    },
    children: [],
    tasks: [],
    // `todoLanes` 是 `{ main, temp }` 两条泳道，不是扁平数组。
    todoLanes: { main: [], temp: [] },
    ratings: [],
    pendingPermissions: [],
    pendingQuestions: [],
    activeStream: null,
    runEventCursor: null,
    totalTurnCount: 1,
  };
}

function createHarness() {
  const ref = <T>(current: T) => ({ current });
  const deps: ChatSessionSwitchDeps = {
    activateSessionView: vi.fn((sessionId) => {
      deps.activeSessionRef.current = sessionId;
      return 2;
    }),
    activeSessionRef: ref<string | null>('A'),
    activeStreamStartedAtRef: ref<number | null>(null),
    attachAttemptedSessionRef: ref(null),
    cancelAttachRetry: vi.fn(),
    chatView: 'session',
    clearSessionMetadataDirty: vi.fn(),
    currentAssistantStreamMessageIdRef: ref<string | null>(null),
    currentLoadedSessionIdRef: ref<string | null>('A'),
    forceFollowToLatest: vi.fn(() => vi.fn()),
    gatewayUrl: 'http://gateway.test',
    getActiveStreamLastSeq: vi.fn(() => null),
    isCurrentSessionView: vi.fn(() => true),
    isFollowEngaged: vi.fn(() => true),
    lastPersistedSessionMetadataSnapshotRef: ref(null),
    latestUpstreamSummary: null,
    messagesRef: ref<ChatMessage[]>([userMessage('user-A', 'A 的问题')]),
    navigateToHome: vi.fn(),
    navigateToSession: vi.fn(),
    pendingBootstrapSessionRef: ref<string | null>(null),
    pendingSessionNormalizeTimeoutRef: ref<number | null>(null),
    reportedStreamUsageRef: ref(null),
    resetStreamState: vi.fn(() => {
      deps.streamingRef.current = false;
    }),
    savedChatDefaultsRef: ref(null),
    restoreScrollTop: vi.fn(),
    rightPanelStateRef: ref(createInitialChatRightPanelState()),
    scrollRegionRef: ref<HTMLDivElement | null>(null),
    sessionId: 'B',
    sessionMetadataDirtyRef: ref(false),
    sessionModelSelectionSourceRef: ref(null),
    sessionReloadNonce: 0,
    sessionRestoredFromCacheRef: ref(false),
    sessionStateStatus: 'idle',
    sessionViewCache: {
      save: vi.fn(),
      restore: vi.fn(() => null),
      invalidate: vi.fn(),
    },
    setActiveModelId: vi.fn(),
    setActiveProviderId: vi.fn(),
    setChildSessions: vi.fn(),
    setCurrentSessionId: vi.fn(),
    setDialogueMode: vi.fn(),
    setRunCodeDisabled: vi.fn(),
    setIsSessionLoading: vi.fn(),
    setIsSnapshotSyncPending: vi.fn(),
    setPendingSnapshotNewMessageCount: vi.fn(),
    setIsSessionSnapshotReady: vi.fn(),
    setManualAgentId: vi.fn(),
    setMessageRatings: vi.fn(),
    setMessages: vi.fn(),
    setMessagesOwnerSessionId: vi.fn(),
    messagesOwnerSessionIdRef: ref<string | null>('A'),
    setPendingPermissions: vi.fn(),
    setPendingQuestions: vi.fn(),
    setPermissionMode: vi.fn(),
    setReasoningEffort: vi.fn(),
    setContextWindowOverride: vi.fn(),
    setRecoveredStreamSnapshot: vi.fn(),
    setRecoveryActiveStream: vi.fn(),
    setRightPanelState: vi.fn(),
    setSelectedChildSessionId: vi.fn(),
    setServerTotalTurnCount: vi.fn(),
    setSessionModesHydrated: vi.fn(),
    setSessionOriginBadge: vi.fn(),
    setSessionStateStatus: vi.fn(),
    setSessionTasks: vi.fn(),
    setSessionTodos: vi.fn(),
    setShowSkeletonAfterDelay: vi.fn(),
    setSubagentNotices: vi.fn(),
    setThinkingEnabled: vi.fn(),
    setVisibleMessageCount: vi.fn(),
    setWebSearchEnabled: vi.fn(),
    skeletonDelayTimerRef: ref<number | null>(null),
    startSessionSwitchTransition: (callback) => callback(),
    streamFrameHandleRef: ref<StreamFrameHandle | null>(null),
    streamBufferRef: ref(''),
    streamThinkingBlocksRef: ref<StreamingThinkingBlock[]>([]),
    streamingRef: ref(false),
    streamingSegmentsRef: ref([]),
    syncRecoveredStreamSnapshot: vi.fn(),
    tokenRef: ref<string | null>('token'),
    webSearchAvailable: false,
    DEFAULT_VISIBLE_MESSAGE_COUNT: 20,
    INITIAL_TURN_LIMIT: 10,
  };
  return { deps };
}

function expectLoadingSettled(deps: ChatSessionSwitchDeps) {
  expect(deps.setIsSessionLoading).toHaveBeenCalledWith(false);
  expect(deps.setShowSkeletonAfterDelay).toHaveBeenCalledWith(false);
}

afterEach(() => {
  vi.clearAllMocks();
});

describe('会话切换加载态收敛', () => {
  it('同会话本地流早退时收敛加载态（不再把 loading 永久留成 true）', () => {
    const h = createHarness();
    // requested === loaded 且仍在流式 ⇒ 命中 sameSessionLocalStream 早退分支。
    // 接口字段是 readonly，用 Object.assign 表达「构造时传参」而不是赋值。
    Object.assign(h.deps, { sessionId: 'A' });
    h.deps.currentLoadedSessionIdRef.current = 'A';
    h.deps.streamingRef.current = true;

    runChatSessionSwitchEffect(h.deps);

    expectLoadingSettled(h.deps);
  });

  it('软重载成功时与内容同批收敛加载态', async () => {
    const h = createHarness();
    // 粘性 nonce：页面生命周期里发生过一次 refresh（流恢复 / 图片生成 / 权限交互）
    // 就会 > 0，之后每次「requested === loaded」的重跑都命中软重载。
    Object.assign(h.deps, { sessionReloadNonce: 1 });
    h.deps.currentLoadedSessionIdRef.current = 'B';
    fetchRecovery.mockResolvedValue(
      buildRecovery('B', [userMessage('user-B', 'B 的问题')]) as never,
    );

    const cleanup = runChatSessionSwitchEffect(h.deps);
    await new Promise((resolve) => setTimeout(resolve, 0));

    const errArg = vi.mocked(logger.error).mock.calls[0]?.[1] as { error?: unknown } | undefined;
    // 先确认 recovery 能被 prepareSessionRecoveryState 解析（否则本用例走的是 catch 分支）。
    expect(errArg?.error).toBeUndefined();
    expect(h.deps.setIsSessionSnapshotReady).toHaveBeenCalledWith(true);
    expectLoadingSettled(h.deps);
    cleanup?.();
  });

  it('软重载失败时同样收敛加载态（不再静默吞掉）', async () => {
    const h = createHarness();
    Object.assign(h.deps, { sessionReloadNonce: 1 });
    h.deps.currentLoadedSessionIdRef.current = 'B';
    fetchRecovery.mockRejectedValue(new Error('gateway down'));

    const cleanup = runChatSessionSwitchEffect(h.deps);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expectLoadingSettled(h.deps);
    cleanup?.();
  });
});
