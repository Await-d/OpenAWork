import { useCallback, useEffect, useRef, useState } from 'react';
import type { RunEvent, SubagentNotice } from '@openAwork/shared';
import { collectSubagentNotices } from '../../../components/conversation-runtime/messages/subagent-notices.js';
import { collectDispatchAnchorGroups } from '../../../components/conversation-runtime/messages/dispatch-anchor-groups.js';
import type { ChatRenderDispatchGroup } from '../../../components/chat/message/chat-message-group-list.js';
import {
  createSessionsClient,
  type NotificationEventsStatus,
  type PendingPermissionRequest,
  type PendingQuestionRequest,
  type SessionActiveStream,
} from '@openAwork/web-client';
import type {
  ChatMessage,
  ChatMessagePart,
} from '../../../components/conversation-runtime/messages/support.js';
import {
  normalizeChatMessages,
  reconcileSnapshotChatMessages,
} from '../../../components/conversation-runtime/messages/support.js';
import type {
  SessionStateStatus,
  SessionTodoItem,
} from '../../../components/conversation-runtime/session/session-runtime.js';
import {
  mergeSessionRunStateIntoStatus,
  preserveEqualList,
} from '../../../components/conversation-runtime/session/session-runtime.js';
import { startSequentialPolling } from '../../../components/conversation-runtime/session/sequential-polling.js';
import type { ChatBackendUsageSnapshot } from '../../../components/conversation-runtime/stream/stream-usage.js';
import type { StreamingThinkingBlock } from '../../../components/conversation-runtime/stream/streaming-thinking.js';
import {
  publishSessionPendingPermissions,
  publishSessionPendingQuestion,
  publishSessionRunState,
  subscribeSessionRunState,
} from '../../../utils/session/session-list-events.js';
import {
  getNotificationEventsStatus,
  subscribeNotificationEventsStatus,
} from '../../../stores/notification-events.js';
import {
  reconcilePendingPermissionsSnapshot,
  toSessionPendingPermissionStates,
} from '../../../utils/permission/pending-permission-state.js';
import { filterLocallyResolvedPermissionRequests } from '../../../utils/permission/permission-resolved-registry.js';
import {
  useLayerStore,
  useTeamEventsConnectionStore,
  useTeamNotificationStore,
} from '../../../stores/team/team-events.js';
import { nextTeamEventWatermark, shouldReloadForTeamEvents } from './team-event-reload-policy.js';
import { preserveChildStreamingPlaceholder } from './extras/team-layer-messages.js';
import { clearRollbackScope } from '../../../stores/team/rollback-tombstones.js';
import { writeRefCurrent } from '../../../utils/ref/ref-current.js';
import {
  computeTeamConversationRecoveryRetryDelay,
  formatTeamConversationRecoveryLoadError,
  isSessionBusyForSidebar,
  resolveSessionSidebarRunState,
  TEAM_CONVERSATION_ACTIVE_POLL_INTERVAL_MS,
  TEAM_CONVERSATION_CHILD_TURN_LIMIT,
  TEAM_CONVERSATION_IDLE_RUNTIME_PROBE_DEGRADED_MS,
  TEAM_CONVERSATION_IDLE_RUNTIME_PROBE_MS,
  TEAM_CONVERSATION_INITIAL_TURN_LIMIT,
  TEAM_CONVERSATION_LOAD_MORE_TURN_INCREMENT,
  TEAM_CONVERSATION_POLL_INTERVAL_MS,
  TEAM_RECOVERY_RUN_EVENT_LIMIT,
  toTeamRoleLayer,
} from './team-conversation-load-policy.js';
import { useRecoverableRetryController } from '../hooks/use-recoverable-retry.js';
import { resolveDisplayRoleLayer } from '../../../stores/team/team-layer-display.js';
import { subscribeSessionExternalActivity } from './session-external-activity.js';
import {
  readTeamConversationSnapshotCache,
  writeTeamConversationSnapshotCache,
  type TeamConversationSnapshotCacheData,
  type TeamConversationSnapshotCacheEntry,
} from './team-conversation-snapshot-cache.js';

export interface UseTeamConversationSnapshotOptions {
  sessionId: string | null;
  gatewayUrl: string;
  token: string | null;
  enabled: boolean;
  /** 是否启用内部定时轮询；只读嵌入视图可关闭并由外部活动信号触发节流刷新。 */
  snapshotPolling?: boolean;
  /**
   * 快照内存缓存作用域（例如 `${gatewayUrl}\0${currentUserEmail}`）。
   * 传入时会在首帧优先回显上次快照，再后台刷新最新 recovery。
   */
  snapshotCacheScope?: string;
  streaming: boolean;
  multiAttachActive: boolean;
  streamingRef: React.MutableRefObject<boolean>;
  scrollRegionRef: React.RefObject<HTMLDivElement | null>;
  setActiveProviderId: React.Dispatch<React.SetStateAction<string>>;
  setActiveModelId: React.Dispatch<React.SetStateAction<string>>;
  setStreaming: React.Dispatch<React.SetStateAction<boolean>>;
  setStoppingStream: React.Dispatch<React.SetStateAction<boolean>>;
  setStreamBuffer: React.Dispatch<React.SetStateAction<string>>;
  setStreamThinkingBuffer: React.Dispatch<React.SetStateAction<string>>;
  setStreamThinkingBlocks: React.Dispatch<React.SetStateAction<StreamingThinkingBlock[]>>;
  setStreamingSegments: React.Dispatch<React.SetStateAction<ChatMessagePart[]>>;
  setReportedStreamUsage: React.Dispatch<React.SetStateAction<ChatBackendUsageSnapshot | null>>;
  setStreamError: React.Dispatch<React.SetStateAction<string | null>>;
  setInput: React.Dispatch<React.SetStateAction<string>>;
  setShowScrollToBottom: React.Dispatch<React.SetStateAction<boolean>>;
  setHasPendingFollowContent: React.Dispatch<React.SetStateAction<boolean>>;
}

export interface UseTeamConversationSnapshotResult {
  messages: ChatMessage[];
  setMessages: React.Dispatch<React.SetStateAction<ChatMessage[]>>;
  /** 子代理完成通知（`role: 'synthetic'`），与 `messages` 同源解析但走独立通道。 */
  subagentNotices: SubagentNotice[];
  /** 派工锚点卡（与 chat 侧同口径，从原始消息行派生）。 */
  dispatchAnchors: ChatRenderDispatchGroup[];
  childSessions: Array<{ id: string; role_layer?: string | null; messages: ChatMessage[] }>;
  setChildSessions: React.Dispatch<
    React.SetStateAction<Array<{ id: string; role_layer?: string | null; messages: ChatMessage[] }>>
  >;
  sessionStateStatus: SessionStateStatus | null;
  setSessionStateStatus: React.Dispatch<React.SetStateAction<SessionStateStatus | null>>;
  isSessionSnapshotReady: boolean;
  isSessionLoading: boolean;
  snapshotError: string | null;
  setSnapshotError: React.Dispatch<React.SetStateAction<string | null>>;
  sessionTodos: SessionTodoItem[];
  pendingPermissions: PendingPermissionRequest[];
  setPendingPermissions: React.Dispatch<React.SetStateAction<PendingPermissionRequest[]>>;
  pendingQuestions: PendingQuestionRequest[];
  setPendingQuestions: React.Dispatch<React.SetStateAction<PendingQuestionRequest[]>>;
  runEvents: RunEvent[];
  setRunEvents: React.Dispatch<React.SetStateAction<RunEvent[]>>;
  roleLayer: string | null;
  substate: string | null;
  sessionMetadata: Record<string, unknown> | null;
  serverTotalTurnCount: number | null;
  isLoadingEarlier: boolean;
  /**
   * 会话级活跃流快照（来自 `/recovery` 的 `activeStream`）。
   *
   * 供「状态疑似卡住」的客户端兜底判断「本会话是否仍在跑」——不能拿本端
   * `streaming` 代替：team 会话的轮次常由后台成员 / 其他端驱动，本端没有 attach 时
   * `streaming` 恒为 false，会误亮「重新同步」。
   */
  recoveryActiveStream: SessionActiveStream | null;
  reload: () => Promise<void>;
  loadEarlierMessagesWithAnchor: () => Promise<void>;
}

/**
 * 解析会话 `metadata_json`；失败或非对象时返回 null（原语义：catch 分支与「无
 * metadataJson」分支都会把 metadata 置 null）。
 *
 * 必须留在模块级：try 内的 `&&` / 三元是值块，会让编译器报
 * "Support value blocks ... within a try/catch statement" 并放弃优化整个 hook（实测）。
 */
function parseSessionMetadataOnce(metadataJson: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(metadataJson) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * 从子会话的 `metadata_json` 解析 teamRoleInstance 的展示名与 personaKey；解析失败返回双 null。
 *
 * 必须留在模块级：try 内的 `&&` / `!Array.isArray(...)` / `typeof` 都是值块，会让编译器报
 * "Support value blocks ... within a try/catch statement" 并放弃优化整个 hook（实测）。
 */
function parseChildRoleInstance(metadataJson: string | null | undefined): {
  displayName: string | null;
  personaKey: string | null;
} {
  if (!metadataJson) {
    return { displayName: null, personaKey: null };
  }
  try {
    const parsed = JSON.parse(metadataJson) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const metadata = parsed as Record<string, unknown>;
      const roleInstance = metadata['teamRoleInstance'] as Record<string, unknown> | undefined;
      if (roleInstance) {
        return {
          displayName:
            typeof roleInstance['displayName'] === 'string' ? roleInstance['displayName'] : null,
          personaKey:
            typeof roleInstance['personaKey'] === 'string' ? roleInstance['personaKey'] : null,
        };
      }
    }
  } catch {
    // ignore parse errors
  }
  return { displayName: null, personaKey: null };
}

/** 从已解析的 session metadata 读取会话绑定的 provider/model（两者都存在才返回）。 */
export function resolveTeamConversationProviderModel(
  metadata: Record<string, unknown> | null,
): { providerId: string; modelId: string } | null {
  if (!metadata) return null;
  const providerId = typeof metadata['providerId'] === 'string' ? metadata['providerId'] : '';
  const modelId = typeof metadata['modelId'] === 'string' ? metadata['modelId'] : '';
  return providerId && modelId ? { providerId, modelId } : null;
}

export function useTeamConversationSnapshot(
  options: UseTeamConversationSnapshotOptions,
): UseTeamConversationSnapshotResult {
  const {
    sessionId,
    gatewayUrl,
    token,
    enabled,
    snapshotPolling = true,
    snapshotCacheScope,
    streaming,
    multiAttachActive,
    streamingRef,
    scrollRegionRef,
    setActiveProviderId,
    setActiveModelId,
    setStreaming,
    setStoppingStream,
    setStreamBuffer,
    setStreamThinkingBuffer,
    setStreamThinkingBlocks,
    setStreamingSegments,
    setReportedStreamUsage,
    setStreamError,
    setInput,
    setShowScrollToBottom,
    setHasPendingFollowContent,
  } = options;

  const cacheScope = snapshotCacheScope?.trim() ? snapshotCacheScope : null;
  const [initialCachedSnapshot] = useState<TeamConversationSnapshotCacheEntry | null>(() =>
    cacheScope && sessionId && enabled && token
      ? readTeamConversationSnapshotCache(cacheScope, sessionId)
      : null,
  );
  /** 'cache' 表示当前状态来自一次性缓存、尚未获得权威 recovery；用于避免把旧 live 状态发布到全局。 */
  const [snapshotSource, setSnapshotSource] = useState<'cache' | 'live'>(
    initialCachedSnapshot ? 'cache' : 'live',
  );
  const [messages, setMessages] = useState<ChatMessage[]>(
    () => initialCachedSnapshot?.messages ?? [],
  );
  /**
   * 子代理完成通知（网关注入的 `role: 'synthetic'` 消息）。
   * 与 `messages` 同源解析；通知不进 transcript，由渲染层按时间位置插入消息群组之间。
   */
  const [subagentNotices, setSubagentNotices] = useState<SubagentNotice[]>(
    () => initialCachedSnapshot?.subagentNotices ?? [],
  );
  /** 派工锚点卡（与 chat 侧同口径：从原始消息行的 `metadata.source === 'dispatch'` 派生）。 */
  const [dispatchAnchors, setDispatchAnchors] = useState<ChatRenderDispatchGroup[]>(
    () => initialCachedSnapshot?.dispatchAnchors ?? [],
  );
  const [childSessions, setChildSessions] = useState<
    Array<{ id: string; role_layer?: string | null; messages: ChatMessage[] }>
  >(() => initialCachedSnapshot?.childSessions ?? []);
  const [sessionStateStatus, setSessionStateStatus] = useState<SessionStateStatus | null>(
    () => initialCachedSnapshot?.sessionStateStatus ?? null,
  );
  const [isSessionSnapshotReady, setIsSessionSnapshotReady] = useState(() =>
    Boolean(initialCachedSnapshot),
  );
  const [isSessionLoading, setIsSessionLoading] = useState(false);
  const [snapshotError, setSnapshotError] = useState<string | null>(null);
  const [sessionTodos, _setSessionTodos] = useState<SessionTodoItem[]>([]);
  const [pendingPermissions, setPendingPermissions] = useState<PendingPermissionRequest[]>(
    () => initialCachedSnapshot?.pendingPermissions ?? [],
  );
  const pendingPermissionsRef = useRef<PendingPermissionRequest[]>(
    initialCachedSnapshot?.pendingPermissions ?? [],
  );
  const [pendingQuestions, setPendingQuestions] = useState<PendingQuestionRequest[]>(
    () => initialCachedSnapshot?.pendingQuestions ?? [],
  );
  const [recoveryActiveStream, setRecoveryActiveStream] = useState<SessionActiveStream | null>(
    () => initialCachedSnapshot?.recoveryActiveStream ?? null,
  );
  const [runEvents, setRunEvents] = useState<RunEvent[]>(
    () => initialCachedSnapshot?.runEvents ?? [],
  );
  const [roleLayer, setRoleLayer] = useState<string | null>(
    () => initialCachedSnapshot?.roleLayer ?? null,
  );
  const [substate, setSubstate] = useState<string | null>(
    () => initialCachedSnapshot?.substate ?? null,
  );
  const [serverTotalTurnCount, setServerTotalTurnCount] = useState<number | null>(
    () => initialCachedSnapshot?.serverTotalTurnCount ?? null,
  );
  const [sessionMetadata, setSessionMetadata] = useState<Record<string, unknown> | null>(
    () => initialCachedSnapshot?.sessionMetadata ?? null,
  );
  const [resolvedParentSessionId, setResolvedParentSessionId] = useState<string | null>(
    () => initialCachedSnapshot?.resolvedParentSessionId ?? null,
  );
  const hasRecoverySnapshotRef = useRef(Boolean(initialCachedSnapshot));
  const requestedTurnLimitRef = useRef(
    initialCachedSnapshot?.requestedTurnLimit ?? TEAM_CONVERSATION_INITIAL_TURN_LIMIT,
  );
  const reloadPromiseRef = useRef<{ promise: Promise<void>; sessionId: string | null } | null>(
    null,
  );
  const latestSessionIdRef = useRef<string | null>(sessionId);
  /** 最近一次已提交的会话运行态：事件回调据此判断是否需要同步状态 / 补拉快照。 */
  const sessionStateStatusRef = useRef<SessionStateStatus | null>(sessionStateStatus);
  const previousSessionIdRef = useRef<string | null>(sessionId);
  const previousCacheScopeRef = useRef<string | null>(cacheScope);
  /** 最近一次已提交的缓存数据；仅在切走/卸载/切换会话时落缓存，避免逐 token 重算。 */
  const latestCacheDataRef = useRef<TeamConversationSnapshotCacheData | null>(null);
  /** 首次成功恢复快照需要用权威快照替换缓存，而不是并集 reconcile。 */
  const firstAuthoritativeApplyRef = useRef(Boolean(initialCachedSnapshot));
  /** 只有本次挂载真的应用过权威快照后才允许离开时回写缓存，避免把未刷新的旧缓存续期。 */
  const hasAuthoritativeSnapshotForCacheRef = useRef(false);
  /** 只读嵌入模式下由外部会话活动触发的节流刷新计时。 */
  const externalReloadTimerRef = useRef<number | null>(null);
  const lastExternalReloadAtRef = useRef(0);
  // 渲染期直接写 ref 会被编译器判为 "Cannot update ref during render" 并放弃优化整个 hook，
  // 故改为 effect 同步；读取点都在事件 / 异步回调里（晚于提交）。
  useEffect(() => {
    latestSessionIdRef.current = sessionId;
  }, [sessionId]);

  useEffect(() => {
    sessionStateStatusRef.current = sessionStateStatus;
  }, [sessionStateStatus]);

  // 同步"最近已提交快照"给卸载/切换清理使用；不在这里写缓存（写缓存需要估算体量，
  // 逐 token / 每次状态变化重算成本太高，只在离开当前会话时落一次）。
  useEffect(() => {
    if (!cacheScope || !sessionId) {
      latestCacheDataRef.current = null;
      return;
    }
    latestCacheDataRef.current = {
      messages,
      subagentNotices,
      dispatchAnchors,
      childSessions,
      sessionStateStatus,
      pendingPermissions,
      pendingQuestions,
      runEvents,
      roleLayer,
      substate,
      sessionMetadata,
      resolvedParentSessionId,
      serverTotalTurnCount,
      recoveryActiveStream,
      requestedTurnLimit: requestedTurnLimitRef.current,
    };
  }, [
    cacheScope,
    sessionId,
    messages,
    subagentNotices,
    dispatchAnchors,
    childSessions,
    sessionStateStatus,
    pendingPermissions,
    pendingQuestions,
    runEvents,
    roleLayer,
    substate,
    sessionMetadata,
    resolvedParentSessionId,
    serverTotalTurnCount,
    recoveryActiveStream,
  ]);

  useEffect(() => {
    return () => {
      if (!cacheScope || !sessionId || !hasAuthoritativeSnapshotForCacheRef.current) return;
      const data = latestCacheDataRef.current;
      if (data) {
        writeTeamConversationSnapshotCache(cacheScope, sessionId, data);
      }
    };
  }, [cacheScope, sessionId]);
  const teamEventsRecoveredAt = useTeamEventsConnectionStore((state) => state.lastRecoveredAt);
  const [notificationEventsStatus, setNotificationEventsStatus] =
    useState<NotificationEventsStatus>(getNotificationEventsStatus);
  useEffect(() => {
    setNotificationEventsStatus(getNotificationEventsStatus());
    return subscribeNotificationEventsStatus(setNotificationEventsStatus);
  }, []);
  const { clearRetry, resetRetry, scheduleRetry } = useRecoverableRetryController();

  useEffect(() => {
    pendingPermissionsRef.current = pendingPermissions;
  }, [pendingPermissions]);

  useEffect(() => {
    if (!sessionId || snapshotSource === 'cache') {
      return;
    }
    publishSessionPendingPermissions(
      sessionId,
      toSessionPendingPermissionStates(pendingPermissions),
    );
  }, [pendingPermissions, sessionId, snapshotSource]);

  useEffect(() => {
    if (!sessionId || snapshotSource === 'cache') {
      return;
    }
    publishSessionPendingQuestion(
      sessionId,
      pendingQuestions.find((question) => question.status === 'pending') ?? null,
    );
  }, [pendingQuestions, sessionId, snapshotSource]);

  useEffect(() => {
    if (!sessionId || snapshotSource === 'cache') {
      return;
    }

    publishSessionRunState(sessionId, resolveSessionSidebarRunState(streaming, sessionStateStatus));

    return () => {
      if (isSessionBusyForSidebar(streaming, sessionStateStatus)) {
        return;
      }
      publishSessionRunState(sessionId, 'idle');
    };
  }, [sessionId, sessionStateStatus, snapshotSource, streaming]);

  useEffect(
    () => () => {
      if (!sessionId) {
        return;
      }
      publishSessionPendingPermissions(sessionId, []);
      publishSessionPendingQuestion(sessionId, null);
    },
    [sessionId],
  );

  // `reload` 内部会递归触发自己；直接写 `void reload()` 会被编译器判为
  // "Cannot access variable before it is declared" 并放弃优化整个 hook，故走 ref 间接调用
  // （ref 在下面的 effect 里同步）。
  const reloadRef = useRef<(() => Promise<void>) | null>(null);

  const reload = useCallback(async (): Promise<void> => {
    if (reloadPromiseRef.current?.sessionId === sessionId) {
      return reloadPromiseRef.current.promise;
    }
    const reloadSessionId = sessionId;

    const reloadPromise = (async () => {
      clearRetry();

      if (!reloadSessionId || !token || !enabled) {
        hasRecoverySnapshotRef.current = false;
        resetRetry();
        setMessages([]);
        setChildSessions([]);
        setSessionStateStatus(null);
        setIsSessionSnapshotReady(false);
        setPendingPermissions([]);
        setPendingQuestions([]);
        setRunEvents([]);
        setRoleLayer(null);
        setSubstate(null);
        setServerTotalTurnCount(null);
        setSessionMetadata(null);
        setSnapshotError(null);
        setIsSessionLoading(false);
        return;
      }

      const hasCachedSnapshot = hasRecoverySnapshotRef.current;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        resetRetry();
        setIsSessionLoading(false);
        setSnapshotError(
          formatTeamConversationRecoveryLoadError({
            hasCachedSnapshot,
            result: {
              errorMessage: '当前网络离线，团队会话快照暂时不可用。',
              retryable: true,
            },
          }),
        );
        return;
      }

      setIsSessionLoading(!hasCachedSnapshot);
      setSnapshotError(null);
      const pendingStartIds = new Set(pendingPermissionsRef.current.map((item) => item.requestId));
      const sessionsClient = createSessionsClient(gatewayUrl);
      const result = await sessionsClient.getRecoveryResult(token, reloadSessionId, {
        messageLimit: requestedTurnLimitRef.current,
        // 子会话消息按**独立预算**取：卡片墙 / 合并 feed 只呈现末尾若干条，
        // 而跟随主会话的 50 轮会让「8 个子会话 × 各自完整转录」把响应推到 20 MiB
        // 量级（5s 轮询一次）。完整转录走 LayerConversationDrawer 的 GET /sessions/:id。
        childTurnLimit: TEAM_CONVERSATION_CHILD_TURN_LIMIT,
        // 这里的 runEvents 只喂 TeamRunEventsPreview（合并文本事件后取最后 8 条），
        // 不参与任何累加重建，因此按有界窗口取即可。省略它会让服务端在会话 running
        // 期间每 2.5s 全量读 + 逐行 JSON.parse + 整包回传本轮 run 的全部 delta 行 ——
        // 而活跃 scope 的行数只增不减（retention 只按 scope 保留，在飞 scope 永不清理），
        // 正是「会话活跃时 /recovery 容易超时」的主因。
        runEventLimit: TEAM_RECOVERY_RUN_EVENT_LIMIT,
      });
      if (reloadSessionId !== latestSessionIdRef.current) {
        return;
      }
      if (!result.ok || !result.recovery) {
        const nextRetryAtMs = scheduleRetry({
          computeDelay: computeTeamConversationRecoveryRetryDelay,
          onRetry: () => {
            // 经 ref 间接调用：`reload` 不能在自己的函数体内引用自己（见上方声明处注释）。
            void reloadRef.current?.();
          },
          retryable: result.retryable,
        });
        if (!hasCachedSnapshot) {
          setIsSessionSnapshotReady(false);
        }
        setIsSessionLoading(false);
        setSnapshotError(
          formatTeamConversationRecoveryLoadError({
            hasCachedSnapshot,
            nextRetryAtMs,
            result,
          }),
        );
        return;
      }

      const recovery = result.recovery;
      // 活跃流快照：会话状态与「是否真的在跑」是两个维度，兜底判定需要后者。
      setRecoveryActiveStream(recovery.activeStream ?? null);

      const normalized = normalizeChatMessages(recovery.session?.messages ?? []);
      // 缓存恢复后的第一份权威 recovery 必须直接替换旧缓存（不是并集 reconcile）：
      // reconcile 会保留快照里已不存在的本地消息，服务端回滚 / 压缩掉的轮次会被
      // 重新并回来。替换只在本端没有正在进行的流式输出时执行；流式期间保持
      // 现有行为（multi-attach 活跃时仍更新消息），等本轮结束后再权威替换。
      if (!streamingRef.current) {
        if (firstAuthoritativeApplyRef.current) {
          firstAuthoritativeApplyRef.current = false;
          setMessages(normalized);
        } else {
          setMessages((previous) => reconcileSnapshotChatMessages(previous, normalized));
        }
        hasAuthoritativeSnapshotForCacheRef.current = true;
      } else if (multiAttachActive) {
        // 多路 SSE 活跃时服务端快照仍持续合流，避免「连接在、事件无」时消息停更；
        // 此时不解除 firstAuthoritativeApplyRef，后续非流式快照再权威替换，也不允许
        // 把这份未替换的缓存并集写回缓存。
        setMessages((previous) => reconcileSnapshotChatMessages(previous, normalized));
      }
      setSubagentNotices(collectSubagentNotices(recovery.session?.messages ?? []));
      setDispatchAnchors(collectDispatchAnchorGroups(recovery.session?.messages ?? []));

      setChildSessions((previous) => {
        const previousById = new Map(previous.map((child) => [child.id, child]));
        return recovery.children.map((child) => {
          // 从 child.metadata_json 中解析 teamRoleInstance 信息
          // 解析（含 try/catch 与值块）下沉到模块级 `parseChildRoleInstance`。
          const { displayName, personaKey } = parseChildRoleInstance(child.metadata_json);
          const normalizedMessages = normalizeChatMessages(child.messages ?? []);
          // 快照不含前端 multi-attach 累积的 streaming:<id> 占位：子会话仍在跑时
          // 把它接回末尾，否则每次轮询 / 事件 reload 都会把实时流式输出冲掉。
          const layerNodeState = useLayerStore.getState().nodes.get(child.id)?.state;
          const childRunning =
            child.state_status === 'running' ||
            child.state_status === 'paused' ||
            layerNodeState === 'running' ||
            layerNodeState === 'claimed' ||
            layerNodeState === 'pending';
          return {
            id: child.id,
            role_layer: typeof child.role_layer === 'string' ? child.role_layer : null,
            messages: preserveChildStreamingPlaceholder({
              childRunning,
              nextMessages: normalizedMessages,
              previousMessages: previousById.get(child.id)?.messages,
              sessionId: child.id,
            }),
            displayName,
            personaKey,
          };
        });
      });
      setServerTotalTurnCount(
        typeof recovery.totalTurnCount === 'number' ? recovery.totalTurnCount : null,
      );

      const stateStatus = (recovery.session?.state_status ?? null) as SessionStateStatus | null;
      setSessionStateStatus(stateStatus);
      setIsSessionSnapshotReady(true);

      // L1.8 / L1.3 字段：后端 sessions 表已扩展 role_layer（Phase B），
      // substate 待 L1.3 改造 2 落地。两者都用 unknown cast 读取，缺失时为 null。
      const sessionRow = recovery.session as unknown as Record<string, unknown> | undefined;
      const recoveryParentSessionId =
        typeof sessionRow?.['parentSessionId'] === 'string'
          ? (sessionRow['parentSessionId'] as string)
          : typeof sessionRow?.['team_parent_session_id'] === 'string'
            ? (sessionRow['team_parent_session_id'] as string)
            : null;
      const roleLayerValue =
        typeof sessionRow?.['role_layer'] === 'string'
          ? (sessionRow['role_layer'] as string)
          : null;
      const substateValue =
        typeof sessionRow?.['substate'] === 'string' ? (sessionRow['substate'] as string) : null;
      setRoleLayer(roleLayerValue);
      setSubstate(substateValue);

      // sessions.metadata_json：后端写入的 team session 结构（teamDefinition 等）。
      // 解析失败时不抛错，让消费方按 null 处理；前端只读，不回写不重试。
      const metadataJson =
        typeof sessionRow?.['metadata_json'] === 'string'
          ? (sessionRow['metadata_json'] as string)
          : null;
      // 解析（含 try/catch 与值块）下沉到模块级 `parseSessionMetadataOnce`。
      const parsedMetadata = metadataJson ? parseSessionMetadataOnce(metadataJson) : null;
      setSessionMetadata(parsedMetadata);
      if (parsedMetadata) {
        const providerModel = resolveTeamConversationProviderModel(parsedMetadata);
        if (providerModel) {
          setActiveProviderId(providerModel.providerId);
          setActiveModelId(providerModel.modelId);
        }
        const metadataParentSessionId =
          typeof parsedMetadata['parentSessionId'] === 'string'
            ? (parsedMetadata['parentSessionId'] as string)
            : null;
        setResolvedParentSessionId(recoveryParentSessionId ?? metadataParentSessionId);
      } else {
        setResolvedParentSessionId(recoveryParentSessionId);
      }

      // pending permissions / questions（来自 recovery，避免再发请求）
      setPendingPermissions((previous) =>
        preserveEqualList(
          previous,
          reconcilePendingPermissionsSnapshot({
            previous,
            incoming: filterLocallyResolvedPermissionRequests(recovery.pendingPermissions ?? []),
            startIds: pendingStartIds,
          }),
        ),
      );
      setPendingQuestions(recovery.pendingQuestions ?? []);
      setRunEvents(Array.isArray(recovery.session?.runEvents) ? recovery.session.runEvents : []);
      hasRecoverySnapshotRef.current = true;
      setSnapshotSource('live');
      resetRetry();
      setSnapshotError(null);
      setIsSessionLoading(false);
    })();

    reloadPromiseRef.current = { promise: reloadPromise, sessionId: reloadSessionId };
    // 用 `promise.finally()` 取代 try/finally：编译器不支持 finally 子句（会让整个 hook
    // 脱靶）。语义一致——无论成功 / 失败都在结算后清引用，异常照旧向上抛。
    await reloadPromise.finally(() => {
      if (reloadPromiseRef.current?.promise === reloadPromise) {
        reloadPromiseRef.current = null;
      }
    });
    // 补齐编译器推断出的依赖（setter / ref，见 apps/web/AGENTS.md ②）。
  }, [
    clearRetry,
    enabled,
    gatewayUrl,
    multiAttachActive,
    resetRetry,
    scheduleRetry,
    sessionId,
    setActiveModelId,
    setActiveProviderId,
    setRecoveryActiveStream,
    streamingRef,
    token,
  ]);

  // Keep a ref to reload for use in effects that need to trigger a refresh
  // without adding it to their dependency array (avoids re-registration churn).
  // 渲染期直接写 ref 会被编译器判为 "Cannot update ref during render"，故改为 effect 同步。
  useEffect(() => {
    reloadRef.current = reload;
  }, [reload]);

  // ─── 网关侧起轮 / 收尾实时同步到本页会话运行态 ──────────────────────
  // `session.state.changed` 是网关 `setPersistedSessionStateStatus` 的唯一出口，覆盖
  // 用户发消息、待发队列 auto-run、定时任务、渠道入站、子代理唤醒、审批续跑的全部
  // 起流路径。team 会话的轮次常由后台成员 / 其它端驱动：不接这条总线，页面刷新后
  // 首份 recovery 若拿到 `idle`（例如刷新发生在起流落库前），或者旁观端在空闲页面
  // 外部起轮，`sessionStateStatus` 会一直停在 idle → 忙态轮询与自动 attach 两条通道
  // 同时为假，界面永远等不到实时输出（只能再手动刷新一次）。
  //
  // 与 chat 侧 `use-chat-conversation-state` 同口径：`idle` 只收敛 running/paused，
  // 不把未就绪的 `null` 写成 idle；本端流式期间忽略回声。状态真的变化时立即 reload
  // 一次拉齐消息（外部起轮时本页还没有那条用户消息），随后自动 attach 接管实时流。
  useEffect(() => {
    if (!sessionId || !enabled) return undefined;
    const targetSessionId = sessionId;
    return subscribeSessionRunState((changedSessionId, state) => {
      if (changedSessionId !== targetSessionId) return;
      const current = sessionStateStatusRef.current;
      const next = mergeSessionRunStateIntoStatus({
        current,
        next: state,
        streaming: streamingRef.current,
      });
      if (next === current) return;
      sessionStateStatusRef.current = next;
      setSessionStateStatus(next);
      if (!streamingRef.current) {
        void reloadRef.current?.();
      }
    });
  }, [enabled, sessionId, setSessionStateStatus, streamingRef]);

  // ─── 加载更早消息（滚动到顶部触发 + 手动按钮） ───────────────────
  // 加载前记录滚动位置，加载后恢复 —— 防止新消息插入顶部后视口跳到底部
  // ref 用于同步防抖，state 用于驱动 UI
  const isLoadingEarlierRef = useRef(false);
  const [isLoadingEarlier, setIsLoadingEarlier] = useState(false);

  const loadEarlierMessagesWithAnchor = useCallback(async (): Promise<void> => {
    if (isLoadingEarlierRef.current) return;
    isLoadingEarlierRef.current = true;
    setIsLoadingEarlier(true);

    const sr = scrollRegionRef.current;
    const prevScrollHeight = sr?.scrollHeight ?? 0;
    const prevScrollTop = sr?.scrollTop ?? 0;

    const previousTurnLimit = requestedTurnLimitRef.current;
    requestedTurnLimitRef.current = previousTurnLimit + TEAM_CONVERSATION_LOAD_MORE_TURN_INCREMENT;

    // ⚠️ 必须先把「在飞 reload」等落地，再发自己的请求。
    // `reload` 顶部按 sessionId 去重，而在飞那次的 `messageLimit` 是在**同步段**就读走的
    // （扩容前的窗口，见 `reload` 里 `getRecoveryResult` 的入参）。直接 `await reload()`
    // 会 join 它 ⇒ 请求一次都没发出去、窗口却已经 +50，表现是「点了没反应」：加载态复位了、
    // 一条更早的消息都没多出来，用户只能再点一次。
    // 会话 running / paused 期间轮询每 2.5s 起一次 reload，撞上这个窗口的概率很高。
    const inFlight = reloadPromiseRef.current;
    if (inFlight && inFlight.sessionId === sessionId) {
      await inFlight.promise.catch(() => undefined);
    }

    try {
      await reload();
    } catch (error) {
      // 兜底复位：`reload` 正常路径不会抛（`getRecoveryResult` 把网络 / HTTP 错误都收成
      // `{ ok: false }`），但一旦抛出，`isLoadingEarlierRef` 这个一次性守卫会留在 true ——
      // 按钮与 `onNearTop` 的自动触发双双失效，按钮还一直显示「加载中…」。
      // 窗口一并回滚：什么都没取到就不该把 messageLimit 推高。
      requestedTurnLimitRef.current = previousTurnLimit;
      isLoadingEarlierRef.current = false;
      setIsLoadingEarlier(false);
      const message = error instanceof Error ? error.message : '未知错误';
      // 失败必须让用户看见：`snapshotError` 经 TeamConversationView 汇入 `streamError`，
      // 由 ChatStreamErrorBar 渲染成可关闭的错误条。静默失败会被读成「没有更早的消息了」。
      setSnapshotError(`加载更早消息失败，请重试：${message}`);
      return;
    }

    // 加载完成后恢复滚动位置：新插入的消息高度 = 新 scrollHeight - 旧 scrollHeight
    requestAnimationFrame(() => {
      if (sr) {
        const newScrollHeight = sr.scrollHeight;
        const heightDiff = newScrollHeight - prevScrollHeight;
        sr.scrollTop = prevScrollTop + Math.max(0, heightDiff);
      }
      isLoadingEarlierRef.current = false;
      setIsLoadingEarlier(false);
    });
    // 补齐编译器推断出的依赖（`sessionId` 用于判定在飞 reload 是否属于当前会话）。
  }, [reload, scrollRegionRef, sessionId, setSnapshotError]);

  // ─── 当 sessionId / 缓存作用域变化时恢复缓存并自动 reload ─────────────
  useEffect(() => {
    if (
      previousSessionIdRef.current === sessionId &&
      previousCacheScopeRef.current === cacheScope
    ) {
      return;
    }
    const previousSessionId = previousSessionIdRef.current;
    previousSessionIdRef.current = sessionId;
    previousCacheScopeRef.current = cacheScope;
    // 离开的会话不再需要作废窗口兜底（窗口只服务于当前视图；再次进入会拉权威快照），
    // 只清它自己的 scope，其它会话的窗口保持有效。
    if (previousSessionId) {
      clearRollbackScope(previousSessionId);
    }
    const cachedSnapshot =
      cacheScope && sessionId && token && enabled
        ? readTeamConversationSnapshotCache(cacheScope, sessionId)
        : null;
    hasRecoverySnapshotRef.current = Boolean(cachedSnapshot);
    firstAuthoritativeApplyRef.current = Boolean(cachedSnapshot);
    hasAuthoritativeSnapshotForCacheRef.current = false;
    setSnapshotSource(cachedSnapshot ? 'cache' : 'live');
    requestedTurnLimitRef.current =
      cachedSnapshot?.requestedTurnLimit ?? TEAM_CONVERSATION_INITIAL_TURN_LIMIT;
    setMessages(cachedSnapshot?.messages ?? []);
    setSubagentNotices(cachedSnapshot?.subagentNotices ?? []);
    setDispatchAnchors(cachedSnapshot?.dispatchAnchors ?? []);
    setChildSessions(cachedSnapshot?.childSessions ?? []);
    setSessionStateStatus(cachedSnapshot?.sessionStateStatus ?? null);
    setIsSessionSnapshotReady(Boolean(cachedSnapshot));
    setPendingPermissions(cachedSnapshot?.pendingPermissions ?? []);
    setPendingQuestions(cachedSnapshot?.pendingQuestions ?? []);
    setRecoveryActiveStream(cachedSnapshot?.recoveryActiveStream ?? null);
    setRunEvents(cachedSnapshot?.runEvents ?? []);
    setRoleLayer(cachedSnapshot?.roleLayer ?? null);
    setSubstate(cachedSnapshot?.substate ?? null);
    setServerTotalTurnCount(cachedSnapshot?.serverTotalTurnCount ?? null);
    setSessionMetadata(cachedSnapshot?.sessionMetadata ?? null);
    setResolvedParentSessionId(cachedSnapshot?.resolvedParentSessionId ?? null);
    const cachedProviderModel = resolveTeamConversationProviderModel(
      cachedSnapshot?.sessionMetadata ?? null,
    );
    if (cachedProviderModel) {
      setActiveProviderId(cachedProviderModel.providerId);
      setActiveModelId(cachedProviderModel.modelId);
    }
    setSnapshotError(null);
    latestCacheDataRef.current = cachedSnapshot
      ? {
          messages: cachedSnapshot.messages,
          subagentNotices: cachedSnapshot.subagentNotices,
          dispatchAnchors: cachedSnapshot.dispatchAnchors,
          childSessions: cachedSnapshot.childSessions,
          sessionStateStatus: cachedSnapshot.sessionStateStatus,
          pendingPermissions: cachedSnapshot.pendingPermissions,
          pendingQuestions: cachedSnapshot.pendingQuestions,
          runEvents: cachedSnapshot.runEvents,
          roleLayer: cachedSnapshot.roleLayer,
          substate: cachedSnapshot.substate,
          sessionMetadata: cachedSnapshot.sessionMetadata,
          resolvedParentSessionId: cachedSnapshot.resolvedParentSessionId,
          serverTotalTurnCount: cachedSnapshot.serverTotalTurnCount,
          recoveryActiveStream: cachedSnapshot.recoveryActiveStream,
          requestedTurnLimit: cachedSnapshot.requestedTurnLimit,
        }
      : null;
    // 重置流式状态：session 切换时旧 attach/stream 连接已由 useGatewayClient
    // 内部 closeExistingTransports 关闭，这里同步清理本地 streaming 标记。
    // streamingRef 由调用方创建后作为参数传入（跨 hook 边界的共享 ref 池），直接写 .current
    // 会被编译器判为「修改函数返回值」；写入统一走收敛函数（见 utils/ref/ref-current.ts）。
    writeRefCurrent(streamingRef, false);
    setStreaming(false);
    setStoppingStream(false);
    setStreamBuffer('');
    setStreamThinkingBuffer('');
    setStreamThinkingBlocks([]);
    setStreamingSegments([]);
    setReportedStreamUsage(null);
    setStreamError(null);
    // 重置 composer 输入和滚动状态，防止上一个会话的草稿/滚动位置残留
    setInput('');
    setShowScrollToBottom(false);
    setHasPendingFollowContent(false);
    setIsSessionLoading(Boolean(sessionId && token && enabled) && !cachedSnapshot);
  }, [cacheScope, enabled, sessionId, setActiveModelId, setActiveProviderId, token]);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    return () => {
      clearRetry();
    };
  }, [clearRetry]);

  useEffect(() => {
    if (!sessionId || !enabled || typeof window === 'undefined') {
      return undefined;
    }
    const handleOnline = () => {
      resetRetry();
      void reload();
    };
    const handleOffline = () => {
      resetRetry();
      setIsSessionLoading(false);
      setSnapshotError(
        formatTeamConversationRecoveryLoadError({
          hasCachedSnapshot: hasRecoverySnapshotRef.current,
          result: {
            errorMessage: '当前网络离线，团队会话快照暂时不可用。',
            retryable: true,
          },
        }),
      );
    };
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, [enabled, reload, resetRetry, sessionId]);

  useEffect(() => {
    if (!sessionId || !enabled || !teamEventsRecoveredAt) {
      return;
    }
    resetRetry();
    void reload();
  }, [enabled, reload, resetRetry, sessionId, teamEventsRecoveredAt]);

  // 当前快照持有的团队子树 session id（子会话来自 recovery.children）。用 ref 读取，
  // 避免 childSessions 每次更新重订阅并重置事件水位（会把旧事件反复当新事件 reload）。
  const relatedTeamSessionIdsRef = useRef<string[]>([]);
  useEffect(() => {
    relatedTeamSessionIdsRef.current = childSessions.map((child) => child.id);
  }, [childSessions]);

  // ─── 订阅 team events：reception orchestrator 异步落 ack 消息后，
  //     通过 'session.inbound.submitted' / 'session.substate.changed'
  //     事件通知前端再 reload。也覆盖 handoff completed / failed 之后
  //     pm1 在子 session 写产物完后 reception 端自动刷新。
  //     判定逻辑（按 payload 两端匹配 + 子树 sessionId + 扫整批事件）见
  //     team-event-reload-policy.ts。
  useEffect(() => {
    if (!sessionId || !enabled) return undefined;
    let lastSeenTimestamp = 0;
    const unsub = useTeamNotificationStore.subscribe((state) => {
      const events = state.events;
      if (events.length === 0) return;
      const shouldReload = shouldReloadForTeamEvents({
        events,
        sessionId,
        lastSeenTimestamp,
        relatedSessionIds: relatedTeamSessionIdsRef.current,
      });
      lastSeenTimestamp = nextTeamEventWatermark(events, lastSeenTimestamp);
      if (shouldReload) {
        void reload();
      }
    });
    return () => {
      unsub();
    };
  }, [sessionId, enabled, reload]);

  // ─── 从 layer store 实时读取 substate ──────────────────────────────
  // dispatchTeamEvent 收到 session.substate.changed 事件后会实时更新 layer store，
  // 这里订阅 layer store 中当前 session 的 substate，无需等待 HTTP reload。
  // 这让进度条（TeamSubstateProgressBar）能在 substate 变更后立即更新。
  useEffect(() => {
    if (!sessionId || !enabled) return undefined;
    const unsub = useLayerStore.subscribe((state) => {
      const node = state.nodes.get(sessionId);
      if (node?.substate !== undefined) {
        setSubstate(node.substate);
      }
    });
    return () => {
      unsub();
    };
  }, [sessionId, enabled]);

  // ─── 高频 polling：当 session 处于 running 状态时自动刷新 ──────────
  // e/f/g 层用 runSessionInBackground 跑 stream 时，消息实时写入 DB。
  // 前端通过定时 reload 来"准实时"看到新消息。
  // 当 session 回到 idle/completed 时停止 polling。
  // **paused 也算活跃**：暂停期间 pending 交互（含他端裁决）与 `activeStream` 都会变，
  // 不轮询就无法区分「真的在等用户处理」与「paused 残留」——陈旧数据会让
  // `useStaleRunningResync` 的 `pendingInteractionCount` 误报。
  // **多路 SSE 活跃时降频而不是停摆**（P0-3 fix）：multi-attach / startStream 只把
  // 当前会话的 text_delta 逐 token 交给流层，子会话（各层级角色）的工具调用、
  // 消息边界、终态都不走那条通道。历史实现在「multiAttachActive && streaming」时
  // 直接 `return undefined` 跳过轮询，于是只要当前会话还在流式（团队协作里几乎全程），
  // 各层级卡片就永远停在上一次快照上 —— 用户只能刷新页面才看得到最新内容。
  // 现在保留轮询、只把间隔放宽到 `TEAM_CONVERSATION_ACTIVE_POLL_INTERVAL_MS`。
  useEffect(() => {
    if (!sessionId || !enabled || !snapshotPolling) return undefined;
    if (sessionStateStatus !== 'running' && sessionStateStatus !== 'paused') return undefined;
    const intervalMs =
      multiAttachActive && streaming
        ? TEAM_CONVERSATION_ACTIVE_POLL_INTERVAL_MS
        : TEAM_CONVERSATION_POLL_INTERVAL_MS;
    // 使用 visibility check：只在 tab 可见时 poll
    let active = true;
    const interval = setInterval(() => {
      if (!active) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      void reload();
    }, intervalMs);
    return () => {
      active = false;
      clearInterval(interval);
    };
  }, [
    sessionId,
    enabled,
    sessionStateStatus,
    reload,
    multiAttachActive,
    streaming,
    snapshotPolling,
  ]);

  // ─── 空闲期运行态探测：发现「页面先停在 idle、后台稍后才起轮」 ──────────
  // `session.state.changed` 不持久化、不重放：页面刷新时首份 recovery 可能拿到
  // idle（起流尚未注册运行线程），或 `/notification-events` WS 正在重连。此时上面的
  // 轮询因 `sessionStateStatus` 非 running/paused 而不启动，自动 attach 也永远不会
  // 触发——表现就是「刷新页面后会话不自动重连 / 看不到实时输出」。
  // 与 chat 页 `use-session-recovery-polling` 的空闲探测同口径：只打轻量 `/status`，
  // 事件通道正常时 15s 一次、通道断开时 3s 一次，命中 running/paused 或 activeStream
  // 立即同步状态并 reload 全量快照，由自动 attach 接管实时流。
  useEffect(() => {
    if (
      !sessionId ||
      !token ||
      !enabled ||
      !snapshotPolling ||
      !isSessionSnapshotReady ||
      sessionStateStatus === 'running' ||
      sessionStateStatus === 'paused' ||
      streamingRef.current ||
      pendingPermissions.length > 0 ||
      pendingQuestions.length > 0
    ) {
      return undefined;
    }
    const targetSessionId = sessionId;
    const authToken = token;
    const idleProbeMs =
      notificationEventsStatus === 'connected'
        ? TEAM_CONVERSATION_IDLE_RUNTIME_PROBE_MS
        : TEAM_CONVERSATION_IDLE_RUNTIME_PROBE_DEGRADED_MS;
    const sessionsClient = createSessionsClient(gatewayUrl);
    const polling = startSequentialPolling({
      initialDelayMs: idleProbeMs,
      intervalMs: idleProbeMs,
      run: async (signal) => {
        if (typeof document !== 'undefined' && document.hidden) return;
        const status = await sessionsClient.getStatus(authToken, targetSessionId, { signal });
        if (targetSessionId !== latestSessionIdRef.current) return;
        if (status.activeStream) {
          setRecoveryActiveStream(status.activeStream);
        }
        const detectedStatus: 'running' | 'paused' | null =
          status.stateStatus === 'running' || status.stateStatus === 'paused'
            ? status.stateStatus
            : status.activeStream
              ? 'running'
              : null;
        if (!detectedStatus) return;
        setSessionStateStatus((current) =>
          mergeSessionRunStateIntoStatus({
            current,
            next: detectedStatus,
            streaming: streamingRef.current,
          }),
        );
        void reloadRef.current?.();
      },
    });
    return () => {
      polling.cancel();
    };
  }, [
    enabled,
    gatewayUrl,
    isSessionSnapshotReady,
    notificationEventsStatus,
    pendingPermissions.length,
    pendingQuestions.length,
    sessionId,
    sessionStateStatus,
    setRecoveryActiveStream,
    setSessionStateStatus,
    snapshotPolling,
    streamingRef,
    token,
  ]);

  // 只读嵌入模式（snapshotPolling=false）：不再独立开定时轮询，改为监听外部活动信号
  // （主对话已收到同会话树的消息 / 流式更新），按与轮询相同的间隔节流刷新快照。
  useEffect(() => {
    if (!sessionId || !enabled || snapshotPolling || typeof window === 'undefined') {
      return undefined;
    }
    lastExternalReloadAtRef.current = Date.now();
    const triggerReload = (): void => {
      const now = Date.now();
      const elapsed = now - lastExternalReloadAtRef.current;
      const delay = TEAM_CONVERSATION_POLL_INTERVAL_MS - elapsed;
      if (delay <= 0) {
        lastExternalReloadAtRef.current = now;
        void reloadRef.current?.();
        return;
      }
      if (externalReloadTimerRef.current != null) return;
      externalReloadTimerRef.current = window.setTimeout(() => {
        externalReloadTimerRef.current = null;
        lastExternalReloadAtRef.current = Date.now();
        void reloadRef.current?.();
      }, delay);
    };
    const unsubscribe = subscribeSessionExternalActivity(sessionId, triggerReload);
    return () => {
      unsubscribe();
      if (externalReloadTimerRef.current != null) {
        window.clearTimeout(externalReloadTimerRef.current);
        externalReloadTimerRef.current = null;
      }
    };
  }, [enabled, sessionId, snapshotPolling]);

  // ─── 把"当前正在看的这个 session"注册到 layer store ────────────────
  // 「层级流动 / 层级 / 消息」三个 tab 的数据源是 useLayerStore.nodes +
  // useHandoffStore.handoffs，它们靠 /team/runtime 快照 + WS 事件填充。但一个
  // 只做了直答、还没派发任何 handoff 的 reception 会话，快照里可能尚未把它当成
  // 团队节点回灌（或时序上晚于本视图），导致这三个 tab 全空——用户会以为坏了。
  // 这里在会话加载出 roleLayer 后，主动把它 upsert 进 layer store，保证「层级」
  // 视图至少能看到当前这层的节点，handoff 链路一旦展开再由 WS/快照补全。
  useEffect(() => {
    if (!sessionId || !enabled || !roleLayer || snapshotSource === 'cache') return;
    const existingNode = useLayerStore.getState().nodes.get(sessionId);
    const metadataParentSessionId =
      typeof sessionMetadata?.['parentSessionId'] === 'string'
        ? (sessionMetadata['parentSessionId'] as string)
        : null;
    const parentSessionId =
      resolvedParentSessionId ?? metadataParentSessionId ?? existingNode?.parentSessionId ?? null;
    const rawRoleInstance = sessionMetadata?.['teamRoleInstance'];
    const roleInstance =
      typeof rawRoleInstance === 'object' &&
      rawRoleInstance !== null &&
      !Array.isArray(rawRoleInstance)
        ? (rawRoleInstance as Record<string, unknown>)
        : null;
    const rootSessionId =
      typeof roleInstance?.['rootSessionId'] === 'string' &&
      roleInstance['rootSessionId'].trim().length > 0
        ? roleInstance['rootSessionId'].trim()
        : null;
    const personaKey =
      typeof roleInstance?.['personaKey'] === 'string' &&
      roleInstance['personaKey'].trim().length > 0
        ? roleInstance['personaKey'].trim()
        : null;
    const displayName =
      typeof roleInstance?.['displayName'] === 'string' &&
      roleInstance['displayName'].trim().length > 0
        ? roleInstance['displayName'].trim()
        : null;
    const normalizedRoleLayer = toTeamRoleLayer(resolveDisplayRoleLayer({ roleLayer, personaKey }));
    if (!normalizedRoleLayer) return;
    const existing = existingNode;
    // 已存在且核心字段一致就不重复写（避免无谓 set 触发渲染）。
    if (
      existing &&
      existing.roleLayer === normalizedRoleLayer &&
      existing.parentSessionId === parentSessionId &&
      (existing.rootSessionId ?? null) === rootSessionId &&
      existing.displayName === displayName &&
      existing.personaKey === personaKey
    ) {
      return;
    }
    useLayerStore.getState().addNode({
      sessionId,
      roleLayer: normalizedRoleLayer,
      parentSessionId,
      // 用远端运行状态映射节点状态；未知时给 idle（store 接受 'idle'）。
      state:
        sessionStateStatus === 'running'
          ? 'running'
          : sessionStateStatus === 'paused'
            ? 'claimed'
            : 'idle',
      ...(rootSessionId ? { rootSessionId } : {}),
      ...(personaKey ? { personaKey } : {}),
      ...(displayName ? { displayName } : {}),
      ...(typeof sessionMetadata?.['title'] === 'string'
        ? { title: sessionMetadata['title'] as string }
        : {}),
    });
  }, [
    sessionId,
    enabled,
    roleLayer,
    resolvedParentSessionId,
    sessionMetadata,
    sessionStateStatus,
    snapshotSource,
  ]);

  return {
    messages,
    setMessages,
    subagentNotices,
    dispatchAnchors,
    childSessions,
    setChildSessions,
    sessionStateStatus,
    setSessionStateStatus,
    isSessionSnapshotReady,
    isSessionLoading,
    snapshotError,
    setSnapshotError,
    sessionTodos,
    pendingPermissions,
    setPendingPermissions,
    pendingQuestions,
    setPendingQuestions,
    runEvents,
    setRunEvents,
    roleLayer,
    substate,
    sessionMetadata,
    serverTotalTurnCount,
    isLoadingEarlier,
    recoveryActiveStream,
    reload,
    loadEarlierMessagesWithAnchor,
  };
}
