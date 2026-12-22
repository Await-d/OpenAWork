import { useState, useRef, useCallback, useEffect, useMemo } from 'react';
import {
  View,
  Text,
  FlatList,
  TouchableOpacity,
  ActivityIndicator,
  Alert,
  AppState,
  Share,
  Platform,
} from 'react-native';
import type { NativeScrollEvent, NativeSyntheticEvent } from 'react-native';
import { useFocusEffect, useRouter } from 'expo-router';
import { useAuthStore } from '../store/auth';
import { clearSessionTurnFailure, getSession } from '../db/session-store';
import { useGatewayClient } from '../hooks/useGatewayClient';
import { useAuthErrorHandler } from '../hooks/use-auth-error-handler';
import { useKeyboardHeight } from '../hooks/useKeyboardHeight';
import {
  createComposerQueueClient,
  createPermissionsClient,
  createQuestionsClient,
  createRandomUuid,
  createSessionsClient,
  isNoopRollbackReceipt,
} from '@openAwork/web-client';
import type {
  ComposerQueueAttachment,
  PendingPermissionRequest,
  PendingQuestionRequest,
  QuestionReplyResult,
} from '@openAwork/web-client';
import { validateImageGenerationSize } from '@openAwork/shared';
import type { DialogueMode, InputImageContent } from '@openAwork/shared';
import {
  buildSessionOriginBadgeLabel,
  isSourceManagedSession,
  readSessionOrigin,
  UNKNOWN_SESSION_ORIGIN,
} from '../utils/session-origin';
import type { SessionOrigin } from '../utils/session-origin';
import {
  buildChatStreamToken,
  shouldApplyChatSessionMutation,
  shouldApplyChatStreamMutation,
} from '../hooks/chat-stream-guard';
import type { AgentActivity } from '../components/AgentActivityPanel';
import { AgentActivityPanel } from '../components/AgentActivityPanel';
import type { SubagentIntervention } from '../components/SubagentDetailModal';
import { SubagentNoticeList } from '../components/SubagentNoticeRow';
import { MobileVoiceRecorder } from '../components/MobileVoiceRecorder';
import { MobilePendingInteractions } from '../components/MobilePendingInteractions';
import { MobileAttachmentBar } from '../components/MobileAttachmentBar';
import type { MobileAttachmentItem } from '../components/MobileAttachmentBar';
import { ChatMessageBubble } from '../components/chat-message-bubble';
import { RollbackNotice } from '../components/RollbackNotice';
import { MobileCompanionStage } from '../components/MobileCompanionStage';
import { MobileChatSearchBar } from '../components/MobileChatSearchBar';
import { ActionSheet } from '../components/ActionSheet';
import type { ActionSheetButton } from '../components/ActionSheet';
import * as DocumentPicker from 'expo-document-picker';
import { reconcileTaskActivities } from './chat-task-activities';
import { runSubagentIntervention } from '../chat/subagent-intervention';
import {
  buildChatScreenSessionResetState,
  buildChatScreenStaleSendAbortState,
  reconcileMobileChatMessages,
} from './chat-screen-state';
import { createChatScreenGuardedStreamHandlers } from './chat-screen-stream-handlers';
import ExpoPersistenceAdapter from '../store/providerPersistence';
import {
  collectMobileSubagentNotices,
  mergeMobileSubagentNotices,
  normalizeMobileChatMessages,
} from '../chat/chat-message-content';
import type { MobileSubagentNotice } from '../chat/chat-message-content';
import {
  buildChatDraftSummary,
  findChatMessageMatches,
  findPreviousUserMessage,
  getChatRestoreFocusLabel,
  insertMobilePromptTemplate,
  isNearChatBottom,
  moveChatSearchCursor,
  toInputImageParts,
} from './chat-message-actions';
import { Screen } from '../components/Screen';
import { resolveComposerBottomInset } from '../layout/keyboard';
import { colors } from '../theme/colors';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ChatComposer } from './chat-screen/chat-composer';
import { ChatComposerMetaBar, ChatPromptTemplateBar } from './chat-screen/composer-extras';
import {
  resolveMobileSessionBusyState,
  shouldQueueInsteadOfSend,
} from './chat-screen/composer-queue';
import type { QueuedComposerMessage } from './chat-screen/composer-queue';
import { useComposerQueue } from './chat-screen/use-composer-queue';
import { ChatHeader } from './chat-screen/chat-header';
import { ChatImageGenerationPanel } from './chat-screen/image-generation-panel';
import { ChatImageViewerLayer } from './chat-screen/chat-image-viewer-layer';
import { ChatModeBar } from './chat-screen/chat-mode-bar';
import { ChatStreamErrorBar } from './chat-screen/stream-error-bar';
import { styles } from './chat-screen/styles';
import type { ChatScreenProps, Message, RetryableTextRequest } from './chat-screen/types';
import { inferAttachmentType, resolveAttachmentMimeType } from './chat-screen/chat-attachments';
import { takePendingChatAttachments } from '../attachments/pending-attachments';
import { takePendingInputInsert } from '../chat/pending-input-insert';
import { takePendingAnswerRetry } from '../chat/pending-answer-retry';
import { useChatArtifacts } from './chat-screen/use-chat-artifacts';
import { useChatImageViewer } from './chat-screen/use-chat-image-viewer';
import { useMobileImageGenerationSettings } from './chat-screen/use-mobile-image-generation-settings';
import { useRollbackFileChoice } from './chat-screen/use-rollback-file-choice';
import { isMobileSessionRuntimeActive } from './chat-screen/mobile-status-activity';
import { resolvePendingQuestionReplyOutcome } from './chat-screen/pending-question-reply';
import { shouldAttachToActiveStream } from './chat-screen/stream-attach';
import { readSessionHostBadge, type MobileSessionHostBadge } from '../utils/session-host';

/**
 * `/status` 轮询档位。
 *
 * 活跃档与 `taskSyncIntervalMs` 的活跃档一致（1.8s），保证「发消息后 todo / 待审批
 * 立刻跟手」；空闲档放宽到 60s——它只负责兜底对账（WS 重连、cron 改过 todo、
 * 团队页回复了审批），不承担及时性。
 */
const MOBILE_STATUS_ACTIVE_POLL_MS = 1800;
const MOBILE_STATUS_IDLE_POLL_MS = 60_000;

export function ChatScreen({ sessionId }: ChatScreenProps) {
  const { accessToken, gatewayUrl, userEmail } = useAuthStore();
  const handleAuthError = useAuthErrorHandler();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const keyboardHeight = useKeyboardHeight();
  const composerBottomInset = resolveComposerBottomInset({
    keyboardHeight,
    safeBottom: insets.bottom,
    gap: 8,
    platform: Platform.OS,
  });
  const { stream, disconnect, attach, detach } = useGatewayClient(gatewayUrl, accessToken);
  const sessionsClient = useMemo(() => createSessionsClient(gatewayUrl), [gatewayUrl]);
  const permissionsClient = useMemo(() => createPermissionsClient(gatewayUrl), [gatewayUrl]);
  const questionsClient = useMemo(() => createQuestionsClient(gatewayUrl), [gatewayUrl]);
  const persistence = useMemo(() => new ExpoPersistenceAdapter(), []);
  const [messages, setMessages] = useState<Message[]>([]);
  const [subagentNotices, setSubagentNotices] = useState<MobileSubagentNotice[]>([]);
  const [historyLoading, setHistoryLoading] = useState(true);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [activities, setActivities] = useState<AgentActivity[]>([]);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [selectedMessage, setSelectedMessage] = useState<Message | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [activeSearchResultIndex, setActiveSearchResultIndex] = useState(-1);
  const [showRestoreFocus, setShowRestoreFocus] = useState(false);
  const [showVoice, setShowVoice] = useState(false);
  const [attachments, setAttachments] = useState<MobileAttachmentItem[]>([]);
  const [artifactHistory, setArtifactHistory] = useState<MobileAttachmentItem[]>([]);
  const [dialogueMode, setDialogueMode] = useState<DialogueMode>('coding');
  /**
   * 会话来源（`metadata.source`）。渠道 / 定时任务会话**没有**「澄清 / 编程 / 程序员」
   * 模式：其模式与工具面由来源侧配置决定，模式栏必须退化为只读标识。
   * 判定与文案真源在 @openAwork/web-client 的 session-origin（与 Web 端共用同一份）。
   */
  const [sessionOrigin, setSessionOrigin] = useState<SessionOrigin>(UNKNOWN_SESSION_ORIGIN);
  /**
   * 本会话的来源是否已判定（随历史/会话详情一起拿到）。
   *
   * 未判定前不渲染模式选择器：此刻 `dialogueMode` 只是本地默认值这个假值，对渠道 /
   * 定时任务会话会短暂显示出一个可点击的错误模式（与 Web 端的水合门控同一取舍）。
   */
  const [sessionOriginResolved, setSessionOriginResolved] = useState(false);
  const [sessionHostBadge, setSessionHostBadge] = useState<MobileSessionHostBadge>('本机');
  const [imageGenerationMode, setImageGenerationMode] = useState(false);
  const [imageGenerationBusy, setImageGenerationBusy] = useState(false);
  const { hasConfiguredImageModel, imageDefaults, imageModelLabel, setImageDefaults } =
    useMobileImageGenerationSettings({ persistence, sessionId });
  const [todoCount, setTodoCount] = useState(0);
  const [pendingPermissionCount, setPendingPermissionCount] = useState(0);
  const [pendingPermissions, setPendingPermissions] = useState<PendingPermissionRequest[]>([]);
  const [pendingQuestions, setPendingQuestions] = useState<PendingQuestionRequest[]>([]);
  const [pendingInteractionBusyId, setPendingInteractionBusyId] = useState<string | null>(null);
  /**
   * 递增即触发 `/status` 立即重拉。
   *
   * 用于「另一端已处理提问」这类必须立刻与网关对齐的场景：递增会让下面同步状态的
   * effect 重建并马上补拉一次，卡片 / 忙态 / 待处理列表都与服务端收口。
   */
  const [statusRefreshNonce, setStatusRefreshNonce] = useState(0);
  /**
   * 服务端侧是否存在活跃运行时——由上一次 `/status` 响应的信号自持推导。
   *
   * 它与 `sending` / `hasRunningSubagents`（本地信号）一起决定 `/status` 的轮询档位。
   * 见 `isMobileSessionRuntimeActive` 的口径说明。
   */
  const [serverRuntimeActive, setServerRuntimeActive] = useState(false);
  const imageViewer = useChatImageViewer();
  const { handlePressMessageImage, reset: resetImageViewer } = imageViewer;
  const listRef = useRef<FlatList>(null);
  const keyboardHeightRef = useRef(0);
  const isMountedRef = useRef(true);
  const isNearBottomRef = useRef(true);
  const lastContentHeightRef = useRef(0);
  const latestSessionIdRef = useRef(sessionId);
  const streamRequestVersionRef = useRef(0);
  const activeStreamTokenRef = useRef<string | null>(null);
  const lastTextRequestRef = useRef<RetryableTextRequest | null>(null);
  const hasRunningSubagents = activities.some(
    (activity) => activity.kind === 'subagent' && activity.status === 'running',
  );
  const taskSyncIntervalMs = sending || hasRunningSubagents ? 1800 : 10000;
  /**
   * `sending` / `hasRunningSubagents` 的最新值，供轮询回调读取。
   *
   * 它们**刻意不进** `/status` 轮询 effect 的依赖——那样每次流状态翻转都会重建定时器
   * 并立即补拉一次。但直接读闭包里的值又会陈旧：会话结束时 `sending` 由 `true` 变
   * `false`，只要 `serverRuntimeActive` 仍为 `true`，`statusSyncIntervalMs` 前后都是
   * 活跃档 → effect 不重跑 → 回调永远读到 `sending === true` → 判定恒为活跃，
   * 轮询再也退不回空闲档（这个门控就白加了）。
   *
   * 官方推荐的「最新值 ref」模式：每次渲染同步赋值，回调读 `.current`。
   */
  const sendingRef = useRef(sending);
  sendingRef.current = sending;
  const hasRunningSubagentsRef = useRef(hasRunningSubagents);
  hasRunningSubagentsRef.current = hasRunningSubagents;
  /**
   * `/status` 的轮询档位：活跃时跟手，空闲时退到低频保底。
   *
   * 只取固定两档，避免响应驱动的 `serverRuntimeActive` 在临界点来回翻转时反复重建
   * 定时器（每次重建都会立刻补拉一次，反而制造请求风暴）。翻转的成本是每次最多多打
   * 一发——换来的是空闲时请求量降一个数量级。
   */
  const isRuntimeActive = sending || hasRunningSubagents || serverRuntimeActive;
  const statusSyncIntervalMs = isRuntimeActive
    ? MOBILE_STATUS_ACTIVE_POLL_MS
    : MOBILE_STATUS_IDLE_POLL_MS;
  // 来源托管会话（渠道 / 定时任务）没有对话模式：不把本地模式塞进 stream 请求。
  // 网关侧对来源会话也会忽略请求级 `dialogueMode`，这里只是不再发无意义的字段。
  const streamOptions = useMemo(
    () => (isSourceManagedSession(sessionOrigin) ? {} : { dialogueMode }),
    [dialogueMode, sessionOrigin],
  );
  const searchMatches = useMemo(
    () => findChatMessageMatches(messages, searchQuery),
    [messages, searchQuery],
  );
  const activeSearchMatch = searchMatches[activeSearchResultIndex] ?? null;
  const draftSummary = useMemo(
    () =>
      buildChatDraftSummary({
        attachmentCount: attachments.length,
        imageGenerationMode,
        text: input,
      }),
    [attachments.length, imageGenerationMode, input],
  );

  const applySessionResetState = useCallback(() => {
    const resetState = buildChatScreenSessionResetState<
      Message,
      AgentActivity,
      MobileAttachmentItem
    >();
    setHistoryLoading(resetState.historyLoading);
    setMessages(resetState.messages);
    setSubagentNotices([]);
    setArtifactHistory(resetState.artifactHistory);
    setActivities(resetState.activities);
    setSending(resetState.sending);
    setStreamError(null);
    setSearchOpen(false);
    setSearchQuery('');
    setActiveSearchResultIndex(-1);
    setShowRestoreFocus(false);
    resetImageViewer();
    // 会话来源未知：等本次历史加载带回 metadata 再按 source 重判，避免上一会话的标识串台。
    setSessionOrigin(UNKNOWN_SESSION_ORIGIN);
    setSessionOriginResolved(false);
    isNearBottomRef.current = true;
    lastContentHeightRef.current = 0;
  }, [resetImageViewer]);
  const clearSendingAfterStaleAbort = useCallback(() => {
    const nextState = buildChatScreenStaleSendAbortState({
      activities,
      artifactHistory,
      historyLoading,
      messages,
      sending,
    });
    setSending(nextState.sending);
  }, [activities, artifactHistory, historyLoading, messages, sending]);

  useEffect(() => {
    latestSessionIdRef.current = sessionId;
    streamRequestVersionRef.current += 1;
    activeStreamTokenRef.current = null;
    applySessionResetState();
  }, [applySessionResetState, sessionId]);

  // 用户真的进入失败会话后才确认「上一轮失败」红点：先 ack 网关，再清本地标识。
  useEffect(() => {
    if (!accessToken || !gatewayUrl || !sessionId) return;
    let cancelled = false;
    void (async () => {
      try {
        const local = await getSession(sessionId);
        if (cancelled || local?.last_turn_status !== 'error') return;
        await sessionsClient.ackTurnFailure(accessToken, sessionId);
        if (!cancelled) await clearSessionTurnFailure(sessionId);
      } catch {
        // ack 是尽力而为；失败时保留红点，下次打开会话再确认。
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [accessToken, gatewayUrl, sessionId, sessionsClient]);

  useEffect(() => {
    return () => {
      isMountedRef.current = false;
      streamRequestVersionRef.current += 1;
      activeStreamTokenRef.current = null;
    };
  }, []);

  useEffect(() => {
    setActiveSearchResultIndex(searchMatches.length > 0 ? 0 : -1);
  }, [searchMatches.length, searchQuery]);

  // 附件页 / 上下文页通过模块级待处理项回传选择，聚焦时消费一次。
  useFocusEffect(
    useCallback(() => {
      const pendingAttachments = takePendingChatAttachments(sessionId);
      if (pendingAttachments.length > 0) {
        setAttachments((prev) => {
          const existing = new Set(prev.map((item) => item.artifactId ?? item.id));
          const additions = pendingAttachments
            .filter((item) => !existing.has(item.artifactId))
            .map((item) => ({
              id: `artifact-${item.artifactId}`,
              artifactId: item.artifactId,
              name: item.name,
              type: item.type,
              sizeBytes: item.sizeBytes,
              ...(item.mimeType ? { mimeType: item.mimeType } : {}),
            }));
          return additions.length > 0 ? [...prev, ...additions] : prev;
        });
      }
      const pendingInsert = takePendingInputInsert(sessionId);
      if (pendingInsert) {
        setInput((prev) => (prev.trim() ? `${prev.trimEnd()}\n${pendingInsert}` : pendingInsert));
      }
    }, [sessionId]),
  );

  useEffect(() => {
    if (!activeSearchMatch) {
      return;
    }

    listRef.current?.scrollToIndex({
      animated: true,
      index: activeSearchMatch.index,
      viewPosition: 0.42,
    });
  }, [activeSearchMatch]);

  // When the keyboard opens, keep the latest messages above the raised composer.
  useEffect(() => {
    const previous = keyboardHeightRef.current;
    keyboardHeightRef.current = keyboardHeight;
    if (keyboardHeight > 0 && previous === 0 && isNearBottomRef.current) {
      requestAnimationFrame(() => {
        listRef.current?.scrollToEnd({ animated: true });
      });
    }
  }, [keyboardHeight]);

  const canApplySessionMutation = useCallback(
    (requestSessionId: string | undefined) =>
      shouldApplyChatSessionMutation({
        currentSessionId: latestSessionIdRef.current,
        mounted: isMountedRef.current,
        requestSessionId,
      }),
    [],
  );

  const syncTaskActivities = useCallback(
    async (requestSessionId = sessionId): Promise<void> => {
      if (!accessToken) {
        return;
      }

      try {
        const tasks = await sessionsClient.getTasks(accessToken, requestSessionId);
        if (!canApplySessionMutation(requestSessionId)) {
          return;
        }
        setActivities((prev) => reconcileTaskActivities(prev, tasks));
      } catch (error) {
        if (handleAuthError(error)) return;
        console.warn('Failed to sync mobile task activities', error);
      }
    },
    [accessToken, canApplySessionMutation, sessionId, sessionsClient],
  );

  useEffect(() => {
    void syncTaskActivities();
  }, [syncTaskActivities]);

  const handleSubagentIntervention = useCallback(
    async (intervention: SubagentIntervention): Promise<void> => {
      if (!accessToken || !gatewayUrl) {
        throw new Error('缺少登录凭据，无法干预子代理。');
      }
      const result = await runSubagentIntervention(
        {
          token: accessToken,
          composerQueueClient: createComposerQueueClient(gatewayUrl),
          sessionsClient,
          itemIdFactory: createRandomUuid,
        },
        {
          ...intervention,
          parentSessionId: sessionId,
          taskId: intervention.subagentId,
        },
      );
      if (result.mode === 'cancelled') {
        Alert.alert('已中断', '子代理执行已停止。');
      } else {
        Alert.alert(
          '已发送',
          result.action === 'redirect'
            ? '执行目标调整已发送，子代理将在下一个工具调用边界收到。'
            : '干预消息已发送，子代理将在下一个工具调用边界收到。',
        );
      }
      void syncTaskActivities();
    },
    [accessToken, gatewayUrl, sessionId, sessionsClient, syncTaskActivities],
  );

  /**
   * 子代理完成通知的增量刷新通道。
   *
   * 网关的 synthetic 通知只落库、没有独立的实时事件，因此移动端在流式期间
   * 收到子任务终态 `task_update`（注入严格先于该事件发布）或流结束时，重新
   * 拉取父会话并重算通知列表；合并按 id 幂等，重复触发不会产生重复行，
   * 也不会覆盖已经展示过的通知。
   */
  const refreshSubagentNotices = useCallback(
    (requestSessionId: string) => {
      if (!accessToken || !canApplySessionMutation(requestSessionId)) {
        return;
      }

      void (async () => {
        try {
          const session = await sessionsClient.get(accessToken, requestSessionId);
          if (!canApplySessionMutation(requestSessionId)) {
            return;
          }
          setSubagentNotices((previous) =>
            mergeMobileSubagentNotices(
              previous,
              collectMobileSubagentNotices(session.messages ?? []),
            ),
          );
        } catch (error) {
          if (handleAuthError(error)) return;
          console.warn('Failed to refresh mobile subagent notices', error);
        }
      })();
    },
    [accessToken, canApplySessionMutation, handleAuthError, sessionsClient],
  );

  useEffect(() => {
    if (!accessToken) {
      return;
    }

    let cancelled = false;
    const sync = async (): Promise<void> => {
      if (cancelled) {
        return;
      }
      await syncTaskActivities(sessionId);
    };

    void sync();
    const timer = setInterval(() => {
      void sync();
    }, taskSyncIntervalMs);

    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [accessToken, sessionId, syncTaskActivities, taskSyncIntervalMs]);

  // 同步 session status（todo + pending permission 计数）
  //
  // 门控：`isRuntimeActive` 为假时退到低频保底，而不是停轮询。停轮询会在
  // WebSocket 断线重连、或用户从别的入口（cron / 团队页）改过 todo 后再也学不到
  // 真实状态——挂件上的两个数字会一直停在旧值。
  useEffect(() => {
    if (!accessToken) {
      setTodoCount(0);
      setPendingPermissionCount(0);
      setServerRuntimeActive(false);
      return;
    }
    let cancelled = false;
    const syncStatus = async () => {
      if (cancelled) return;
      try {
        const status = await sessionsClient.getStatus(accessToken, sessionId);
        if (cancelled) return;
        const pendingTodos = (status.todoLanes?.main ?? []).filter(
          (t) => t.status === 'pending' || t.status === 'in_progress',
        ).length;
        const pendingPermissions = status.pendingPermissions ?? [];
        const pendingQuestions = status.pendingQuestions ?? [];
        setTodoCount(pendingTodos);
        setPendingPermissionCount(pendingPermissions.length);
        setPendingPermissions(pendingPermissions);
        setPendingQuestions(pendingQuestions);
        // 用响应自持地更新活跃判定：服务端自己都没有活跃流、也没有待处理项时，
        // 下一次轮询就可以退到低频，不必继续按运行中的节奏打网关。
        setServerRuntimeActive(
          isMobileSessionRuntimeActive({
            activeStream: status.activeStream,
            // 读 ref 而非闭包值：effect 不依赖 sending / hasRunningSubagents，
            // 闭包里的副本会停在上一轮（见上方 ref 的注释）。
            hasRunningLocalWork: hasRunningSubagentsRef.current,
            pendingPermissionCount: pendingPermissions.length,
            pendingQuestionCount: pendingQuestions.length,
            pendingTodoCount: pendingTodos,
            sending: sendingRef.current,
            taskStatuses: (status.tasks ?? []).map((task) => task.status),
          }),
        );
      } catch {
        // 静默处理——状态同步失败不应阻塞聊天
      }
    };
    void syncStatus();
    const timer = setInterval(() => void syncStatus(), statusSyncIntervalMs);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
    // 有意不依赖 `sending` / `hasRunningSubagents`：进依赖会让每次流状态翻转都重建
    // 定时器并立即补拉一次。它们通过 `statusSyncIntervalMs` 表达档位，回调内读
    // `sendingRef` / `hasRunningSubagentsRef` 拿最新值（见上方 ref 注释）。
  }, [accessToken, sessionId, sessionsClient, statusRefreshNonce, statusSyncIntervalMs]);

  /**
   * 移动端待处理交互：权限审批 / 提问回答。
   *
   * 回复成功后先从本地列表移除（即时反馈），网关的 `/status` 轮询会再对齐一次。
   * 失败不乐观删除——否则用户会以为已经批准，而会话仍停在 `paused`。
   */
  const replyPendingPermission = useCallback(
    async (
      request: PendingPermissionRequest,
      decision: 'once' | 'session' | 'reject',
    ): Promise<void> => {
      if (!accessToken) {
        return;
      }
      setPendingInteractionBusyId(request.requestId);
      try {
        await permissionsClient.reply(accessToken, sessionId, {
          decision,
          requestId: request.requestId,
        });
        setPendingPermissions((previous) =>
          previous.filter((item) => item.requestId !== request.requestId),
        );
        setPendingPermissionCount((previous) => Math.max(0, previous - 1));
      } catch (error) {
        Alert.alert('审批失败', error instanceof Error ? error.message : '请稍后重试。');
      } finally {
        setPendingInteractionBusyId(null);
      }
    },
    [accessToken, permissionsClient, sessionId],
  );

  /**
   * 提问回复结果的统一收口。
   *
   * 普通成功：移除卡片并按需同步对话模式。`alreadyResolved`（另一端已回答 / 跳过）：
   * 移除过期卡片、显式提示用户，并立即重拉 `/status` 对齐状态——绝不能按本端提交
   * 成功静默处理。响应缺少 `alreadyResolved` 时保持旧行为（向后兼容）。
   */
  const applyQuestionReplyOutcome = useCallback(
    (requestId: string, result: QuestionReplyResult): void => {
      const outcome = resolvePendingQuestionReplyOutcome(result);
      if (outcome.dialogueMode) {
        setDialogueMode(outcome.dialogueMode);
      }
      if (outcome.removePendingCard) {
        setPendingQuestions((previous) => previous.filter((item) => item.requestId !== requestId));
      }
      if (outcome.notice) {
        Alert.alert(outcome.notice.title, outcome.notice.message);
      }
      if (outcome.refreshSessionStatus) {
        setStatusRefreshNonce((previous) => previous + 1);
      }
    },
    [],
  );

  const replyPendingQuestion = useCallback(
    async (request: PendingQuestionRequest, answers: string[][]): Promise<void> => {
      if (!accessToken) {
        return;
      }
      setPendingInteractionBusyId(request.requestId);
      try {
        const result = await questionsClient.reply(accessToken, sessionId, {
          answers,
          requestId: request.requestId,
          status: 'answered',
        });
        applyQuestionReplyOutcome(request.requestId, result);
      } catch (error) {
        Alert.alert('提交回答失败', error instanceof Error ? error.message : '请稍后重试。');
      } finally {
        setPendingInteractionBusyId(null);
      }
    },
    [accessToken, applyQuestionReplyOutcome, questionsClient, sessionId],
  );

  const dismissPendingQuestion = useCallback(
    async (request: PendingQuestionRequest): Promise<void> => {
      if (!accessToken) {
        return;
      }
      setPendingInteractionBusyId(request.requestId);
      try {
        const result = await questionsClient.reply(accessToken, sessionId, {
          requestId: request.requestId,
          status: 'dismissed',
        });
        applyQuestionReplyOutcome(request.requestId, result);
      } catch (error) {
        Alert.alert('跳过提问失败', error instanceof Error ? error.message : '请稍后重试。');
      } finally {
        setPendingInteractionBusyId(null);
      }
    },
    [accessToken, applyQuestionReplyOutcome, questionsClient, sessionId],
  );

  /**
   * 接入「已在网关运行」的回合（后台切回 / 断线重连 / 重新进入会话）。
   *
   * 移动端原先只有「自己发起的 WS」（`stream`），没有 attach 通道：用户切到后台再回来、
   * 或网络断一下，界面就停在「什么都没在发生」——而网关那边回合仍在跑，内容要等整页
   * 刷新才看得到。判定 / 游标 / SSE 解析全在 `./chat-screen/stream-attach`（纯函数）。
   *
   * 这里只负责「何时试一次」：挂载、切会话、App 回到前台。没有活跃流就什么都不做
   * （盲目 attach 只会拿到 409）。
   */
  useEffect(() => {
    if (!accessToken) {
      return;
    }

    let cancelled = false;
    const requestSessionId = sessionId;

    const tryAttach = async (): Promise<void> => {
      // 本端已有活跃流（刚发的消息 / 已建立的 attach）时不再接：两套回调会把同一批
      // 事件各消费一遍（正文整段翻倍）。这个判据需要读「此刻」的 ref，而 ref 不该
      // 进纯函数，所以守在调用侧。
      if (activeStreamTokenRef.current !== null) {
        return;
      }

      let active: Awaited<ReturnType<typeof sessionsClient.getActiveStream>> = null;
      try {
        active = await sessionsClient.getActiveStream(accessToken, requestSessionId);
      } catch (error) {
        if (handleAuthError(error)) return;
        // 查不到就当作没有活跃流：attach 是增强能力，不该因此弹错、也不该重试。
        return;
      }
      if (cancelled || !active || !canApplySessionMutation(requestSessionId)) {
        return;
      }
      if (
        !shouldAttachToActiveStream({
          activeStream: active,
          hasLocalStream: sendingRef.current,
          isPageActive: AppState.currentState === 'active',
          sessionId: requestSessionId,
        })
      ) {
        return;
      }

      const requestVersion = streamRequestVersionRef.current + 1;
      streamRequestVersionRef.current = requestVersion;
      const requestToken = buildChatStreamToken(requestSessionId, requestVersion);
      activeStreamTokenRef.current = requestToken;
      // 占位气泡的 id 在接入尝试期间固定：分派层按它追加正文，重入时也靠它去重。
      const assistantId = `a-attach-${requestVersion}`;
      const baseHandlers = createChatScreenGuardedStreamHandlers<Message>({
        assistantId,
        canApplyMutation: () =>
          shouldApplyChatStreamMutation({
            activeToken: activeStreamTokenRef.current,
            callbackToken: requestToken,
            currentSessionId: latestSessionIdRef.current,
            mounted: isMountedRef.current,
            requestSessionId,
          }),
        clearActiveStreamToken: () => {
          activeStreamTokenRef.current = null;
        },
        refreshSubagentNotices,
        requestSessionId,
        scheduleScrollToBottom: () => {
          setTimeout(() => listRef.current?.scrollToEnd({ animated: true }), 100);
        },
        setActivities,
        setMessages,
        setSending,
        setStreamError,
        syncTaskActivities,
      });

      attach(
        requestSessionId,
        {
          ...baseHandlers,
          // 连接真正建立后才建占位气泡 / 置忙态：接入失败（没有活跃流、409）时不会
          // 留下一个永远空转的助手气泡，也不会把输入框锁住。
          onConnected: () => {
            baseHandlers.onConnected?.();
            setMessages((previous) =>
              previous.some((message) => message.id === assistantId)
                ? previous
                : [
                    ...previous,
                    { id: assistantId, role: 'assistant' as const, content: '', streaming: true },
                  ],
            );
            setStreamError(null);
            setSending(true);
          },
        },
        { activeStream: active },
      );
    };

    // 回前台时重试一次：后台期间 RN 会掉连接，而回到前台的那一刻正是最该接回来的时刻。
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active' && !cancelled) {
        void tryAttach();
      }
    });
    void tryAttach();

    return () => {
      cancelled = true;
      subscription.remove();
      // 切会话 / 卸载时掐掉读取器：否则旧会话的事件会继续写进新会话的转录。
      detach();
    };
  }, [
    accessToken,
    attach,
    canApplySessionMutation,
    detach,
    handleAuthError,
    refreshSubagentNotices,
    sessionId,
    sessionsClient,
    syncTaskActivities,
  ]);
  const { generateImageForSession, loadArtifactHistory, uploadSelectedAttachments } =
    useChatArtifacts({
      accessToken,
      canApplySessionMutation,
      gatewayUrl,
      handleAuthError,
      imageDefaults,
      sessionId,
      setArtifactHistory,
    });
  useEffect(() => {
    applySessionResetState();
    if (!accessToken) {
      setHistoryLoading(false);
      // 无凭据不会再有「来源答案」：放开模式栏（fail-open），不要永久隐藏控件。
      setSessionOriginResolved(true);
      return;
    }

    const requestSessionId = sessionId;
    void (async () => {
      try {
        const session = await createSessionsClient(gatewayUrl).get(accessToken, requestSessionId);
        if (!canApplySessionMutation(requestSessionId)) {
          return;
        }
        const msgs: Message[] = normalizeMobileChatMessages(session.messages ?? []);
        setMessages((previous) => reconcileMobileChatMessages(previous, msgs));
        setSubagentNotices(collectMobileSubagentNotices(session.messages ?? []));
        // 来源随历史一起拿到：渠道 / 定时任务会话据此把模式栏切成只读。
        setSessionOrigin(readSessionOrigin(session.metadata_json));
        setSessionHostBadge(readSessionHostBadge(session.metadata_json));
      } catch (error) {
        if (handleAuthError(error)) return;
        console.warn('Failed to load mobile chat history', error);
      } finally {
        // 就绪标记放在 finally 且带时效守卫：成功、失败、抛错都要**放开**模式栏。
        // 只认成功路径会让一次网络失败把控件永久隐藏（比短暂显示假模式更糟）；
        // 与本仓 Web 端 recovery 失败路径置「已就绪」的既有做法一致。
        if (canApplySessionMutation(requestSessionId)) {
          setHistoryLoading(false);
          setSessionOriginResolved(true);
        }
      }
    })();
    void loadArtifactHistory(requestSessionId);
  }, [
    accessToken,
    applySessionResetState,
    canApplySessionMutation,
    gatewayUrl,
    loadArtifactHistory,
    sessionId,
  ]);

  const [rollbackNotice, setRollbackNotice] = useState<string | null>(null);

  // 回退 / 重新生成的文件变更必选交互：检测到变更时先让用户选择处理方式。
  const rollbackFileChoice = useRollbackFileChoice({
    accessToken,
    gatewayUrl,
    messages,
    sessionId,
  });

  useEffect(() => {
    if (!rollbackNotice) return;
    const timer = setTimeout(() => setRollbackNotice(null), 6000);
    return () => clearTimeout(timer);
  }, [rollbackNotice]);

  /** 截断到指定消息（inclusive），同步本地列表并给出回退提示。 */
  const truncateToMessage = useCallback(
    async (messageId: string) => {
      if (!accessToken) {
        // 不得静默降级：无凭据时截断会被跳过，若继续重发就会产生重复回答。
        throw new Error('缺少登录凭据，无法回退消息。');
      }
      const { messages: remaining, rollback } = await createSessionsClient(
        gatewayUrl,
      ).truncateMessages(accessToken, sessionId, messageId, { inclusive: true });
      setMessages(normalizeMobileChatMessages(remaining));
      // 回执为空操作时一条都没删：不能宣称「后续内容已清除」，否则旧回复仍在而
      // 用户会以为它已被回退（重发后看到重复回答也无从解释）。
      setRollbackNotice(
        isNoopRollbackReceipt(rollback)
          ? '没有可回退的内容，旧回复仍保留'
          : '已回退到所选消息，后续内容已清除',
      );
    },
    [accessToken, gatewayUrl, sessionId, setMessages],
  );

  const startTextStream = useCallback(
    async (draft: RetryableTextRequest, options: { appendUserMessage: boolean }) => {
      if (sending || imageGenerationBusy) {
        return;
      }

      const requestSessionId = sessionId;
      const assistantId = `a-${Date.now()}`;
      const assistantMsg: Message = {
        id: assistantId,
        role: 'assistant',
        content: '',
        streaming: true,
      };

      setMessages((prev) => {
        if (!options.appendUserMessage) {
          return [...prev, assistantMsg];
        }

        const userMsg: Message = {
          id: `u-${Date.now()}`,
          role: 'user',
          content: draft.userContent,
          ...(draft.userInputImages && draft.userInputImages.length > 0
            ? { inputImages: draft.userInputImages }
            : {}),
        };

        return [...prev, userMsg, assistantMsg];
      });
      setActivities([]);
      setStreamError(null);
      setSending(true);
      lastTextRequestRef.current = draft;

      await loadArtifactHistory(requestSessionId);
      if (!canApplySessionMutation(requestSessionId)) {
        clearSendingAfterStaleAbort();
        return;
      }

      const requestVersion = streamRequestVersionRef.current + 1;
      streamRequestVersionRef.current = requestVersion;
      const requestToken = buildChatStreamToken(requestSessionId, requestVersion);
      activeStreamTokenRef.current = requestToken;

      const canApplyMutation = () =>
        shouldApplyChatStreamMutation({
          activeToken: activeStreamTokenRef.current,
          callbackToken: requestToken,
          currentSessionId: latestSessionIdRef.current,
          mounted: isMountedRef.current,
          requestSessionId,
        });

      const handlers = createChatScreenGuardedStreamHandlers<Message>({
        assistantId,
        canApplyMutation,
        clearActiveStreamToken: () => {
          activeStreamTokenRef.current = null;
        },
        refreshSubagentNotices,
        requestSessionId,
        scheduleScrollToBottom: () => {
          setTimeout(() => listRef.current?.scrollToEnd({ animated: true }), 100);
        },
        setActivities,
        setMessages,
        setSending,
        setStreamError,
        syncTaskActivities,
      });

      stream(requestSessionId, draft.requestMessage, handlers, {
        ...streamOptions,
        displayMessage: draft.displayMessage,
        ...(draft.inputParts && draft.inputParts.length > 0
          ? { inputParts: draft.inputParts }
          : {}),
        ...(draft.maxTokens !== undefined ? { maxTokens: draft.maxTokens } : {}),
        ...(draft.model ? { model: draft.model } : {}),
        ...(draft.temperature !== undefined ? { temperature: draft.temperature } : {}),
      });
    },
    [
      canApplySessionMutation,
      clearSendingAfterStaleAbort,
      imageGenerationBusy,
      loadArtifactHistory,
      refreshSubagentNotices,
      sending,
      sessionId,
      stream,
      streamOptions,
      syncTaskActivities,
    ],
  );

  // 回答重试页截断后把「立即重试」请求交给这里执行：等历史加载完成再起流，
  // 避免历史快照回来时把刚建的占位气泡冲掉，也避免与其它正在进行的轮次抢单飞锁。
  useEffect(() => {
    if (historyLoading || sending || imageGenerationBusy) {
      return;
    }
    const pendingRetry = takePendingAnswerRetry(sessionId);
    if (!pendingRetry) {
      return;
    }
    void startTextStream(
      {
        displayMessage: pendingRetry.displayMessage,
        ...(pendingRetry.inputParts && pendingRetry.inputParts.length > 0
          ? { inputParts: pendingRetry.inputParts }
          : {}),
        ...(pendingRetry.maxTokens !== undefined ? { maxTokens: pendingRetry.maxTokens } : {}),
        ...(pendingRetry.model ? { model: pendingRetry.model } : {}),
        requestMessage: pendingRetry.requestMessage,
        ...(pendingRetry.temperature !== undefined
          ? { temperature: pendingRetry.temperature }
          : {}),
        userContent: pendingRetry.userContent,
        ...(pendingRetry.userInputImages && pendingRetry.userInputImages.length > 0
          ? { userInputImages: pendingRetry.userInputImages }
          : {}),
      },
      { appendUserMessage: false },
    );
  }, [historyLoading, imageGenerationBusy, sending, sessionId, startTextStream]);

  const handleSend = useCallback(() => {
    void (async () => {
      const text = input.trim();
      if ((!text && attachments.length === 0) || sending || imageGenerationBusy) return;
      const requestSessionId = sessionId;
      if (imageGenerationMode) {
        if (!hasConfiguredImageModel) {
          Alert.alert('图片模式未配置', '请先在设置中配置 OpenAI / GPT Image 2。');
          return;
        }

        const sizeValidation = validateImageGenerationSize(imageDefaults.size);
        if (!sizeValidation.valid) {
          Alert.alert('图片尺寸无效', sizeValidation.message ?? '请输入合法的自定义尺寸');
          return;
        }

        if (!text) {
          Alert.alert('缺少提示词', '请输入图片描述后再生成。');
          return;
        }

        const invalidAttachment = attachments.find((attachment) => attachment.type !== 'image');
        if (invalidAttachment) {
          Alert.alert('参考图格式不支持', '图片模式只支持图片作为参考图，请移除非图片附件。');
          return;
        }

        setImageGenerationBusy(true);
        try {
          const uploadedAttachments = await uploadSelectedAttachments(
            requestSessionId,
            attachments,
          );
          if (!canApplySessionMutation(requestSessionId)) {
            return;
          }

          const userMsg: Message = {
            id: `u-${Date.now()}`,
            role: 'user',
            content: text,
            ...(uploadedAttachments.length > 0
              ? {
                  inputImages: uploadedAttachments
                    .filter((attachment) => attachment.type === 'image')
                    .map((attachment) => ({
                      artifactId: attachment.artifactId,
                      ...(attachment.fileName ? { fileName: attachment.fileName } : {}),
                      ...(attachment.localUri ? { imageUrl: attachment.localUri } : {}),
                      ...(attachment.mimeType ? { mimeType: attachment.mimeType } : {}),
                    })),
                }
              : {}),
          };
          setMessages((prev) => [...prev, userMsg]);
          setAttachments([]);
          setInput('');

          const payload = await generateImageForSession({
            ...(uploadedAttachments.length > 0
              ? {
                  inputArtifacts: uploadedAttachments
                    .filter((attachment) => attachment.type === 'image')
                    .map((attachment) => ({
                      artifactId: attachment.artifactId,
                      ...(attachment.fileName ? { fileName: attachment.fileName } : {}),
                      ...(attachment.mimeType ? { mimeType: attachment.mimeType } : {}),
                    })),
                }
              : {}),
            prompt: text,
            requestSessionId,
          });

          if (!canApplySessionMutation(requestSessionId)) {
            return;
          }

          // `n>1` 时 `artifact` 只是首张：只报首张标题会让用户以为只生成了一张，
          // 故补齐张数（全部图片在下方附件历史里）。
          const generatedCount = payload.artifacts?.length ?? (payload.artifact ? 1 : 0);
          const resultLine =
            generatedCount > 1
              ? `结果：${payload.artifact?.title ?? '图片结果'} 等 ${generatedCount} 张`
              : `结果：${payload.artifact?.title ?? '图片结果'}`;
          const summary =
            payload.revisedPrompt?.trim() && payload.revisedPrompt !== text
              ? `${payload.messageSummary}\n${resultLine}\n提示词改写：${payload.revisedPrompt}\n已写入附件历史。`
              : `${payload.messageSummary}\n${resultLine}\n已写入附件历史。`;
          setMessages((prev) => [
            ...prev,
            {
              id: `a-${Date.now()}`,
              role: 'assistant',
              content: summary,
            },
          ]);
          await loadArtifactHistory(requestSessionId);
          Alert.alert('已生成', '图片已生成，可在下方附件历史中查看。');
        } catch (error) {
          if (canApplySessionMutation(requestSessionId)) {
            Alert.alert('图片生成失败', error instanceof Error ? error.message : '请稍后重试');
          }
        } finally {
          if (canApplySessionMutation(requestSessionId)) {
            setImageGenerationBusy(false);
          }
        }
        return;
      }

      const uploadedAttachments = await uploadSelectedAttachments(requestSessionId, attachments);
      if (!canApplySessionMutation(requestSessionId)) {
        return;
      }

      const imageInputParts: InputImageContent[] = uploadedAttachments
        .filter((attachment) => attachment.type === 'image')
        .map((attachment) => ({
          type: 'input_image',
          artifactId: attachment.artifactId,
          ...(attachment.fileName ? { fileName: attachment.fileName } : {}),
          ...(attachment.mimeType ? { mimeType: attachment.mimeType } : {}),
        }));
      const attachmentSummary = uploadedAttachments
        .filter((attachment) => attachment.type !== 'image')
        .map((attachment) => `- ${attachment.fileName}（已附加文件）`);
      const requestMessage =
        attachmentSummary.length > 0 ? `${text}\n\n[附件]\n${attachmentSummary.join('\n')}` : text;
      const displayMessage =
        text.length > 0
          ? text
          : imageInputParts.length > 0
            ? `上传了 ${imageInputParts.length} 张图片`
            : requestMessage;

      const userInputImages = uploadedAttachments
        .filter((attachment) => attachment.type === 'image')
        .map((attachment) => ({
          artifactId: attachment.artifactId,
          ...(attachment.fileName ? { fileName: attachment.fileName } : {}),
          ...(attachment.localUri ? { imageUrl: attachment.localUri } : {}),
          ...(attachment.mimeType ? { mimeType: attachment.mimeType } : {}),
        }));
      setAttachments([]);
      setInput('');
      await startTextStream(
        {
          displayMessage,
          ...(imageInputParts.length > 0 ? { inputParts: imageInputParts } : {}),
          requestMessage,
          userContent: text,
          ...(userInputImages.length > 0 ? { userInputImages } : {}),
        },
        { appendUserMessage: true },
      );
    })();
  }, [
    accessToken,
    attachments,
    canApplySessionMutation,
    generateImageForSession,
    gatewayUrl,
    hasConfiguredImageModel,
    imageDefaults,
    imageGenerationBusy,
    imageGenerationMode,
    input,
    loadArtifactHistory,
    sending,
    sessionId,
    startTextStream,
    streamOptions,
    syncTaskActivities,
    uploadSelectedAttachments,
  ]);

  const handleStop = useCallback(() => {
    activeStreamTokenRef.current = null;
    streamRequestVersionRef.current += 1;
    disconnect();
    void syncTaskActivities();
    setSending(false);
    setStreamError(null);
    setMessages((prev) =>
      prev.map((message) =>
        message.streaming
          ? { ...message, streaming: false, content: `${message.content}\n[已停止]` }
          : message,
      ),
    );
    setActivities((prev) =>
      prev.map((activity) =>
        activity.kind !== 'subagent' && activity.status === 'running'
          ? { ...activity, status: 'error', output: '用户已停止' }
          : activity,
      ),
    );
  }, [disconnect, syncTaskActivities]);

  /**
   * 待发队列（运行中按「发送」改为排队）。
   *
   * 为什么需要它：会话在跑 / 等审批时网关会拒绝新请求（`SESSION_ALREADY_RUNNING` /
   * `SESSION_PENDING_INTERACTION`），移动端此前只能报错丢掉用户刚输入的那句话。
   * 纯判定与状态机在 `chat-screen/composer-queue.ts`，这里只负责把发送函数接进去。
   */
  const sendQueuedMessage = useCallback(
    async (queued: QueuedComposerMessage): Promise<boolean> => {
      // 没发出去必须返回 false：队列据此保留条目。发送前再校一次守卫——`startTextStream`
      // 内部对 `sending` / 图片生成中会静默 return，那样「发成功」会把消息从队列里删掉。
      if (sending || imageGenerationBusy || !canApplySessionMutation(sessionId)) {
        return false;
      }
      const text = queued.text;
      const imageAttachments = queued.attachmentItems.filter(
        (attachment) => attachment.type === 'image' && Boolean(attachment.artifactId),
      );
      const imageInputParts: InputImageContent[] = imageAttachments.map((attachment) => {
        const mimeType = resolveAttachmentMimeType({ name: attachment.name });
        return {
          type: 'input_image',
          artifactId: attachment.artifactId ?? '',
          ...(attachment.name ? { fileName: attachment.name } : {}),
          ...(mimeType ? { mimeType } : {}),
        };
      });
      const attachmentSummary = queued.attachmentItems
        .filter((attachment) => attachment.type !== 'image')
        .map((attachment) => `- ${attachment.name}（已附加文件）`);
      const requestMessage =
        attachmentSummary.length > 0 ? `${text}\n\n[附件]\n${attachmentSummary.join('\n')}` : text;
      const displayMessage =
        text.length > 0
          ? text
          : imageInputParts.length > 0
            ? `上传了 ${imageInputParts.length} 张图片`
            : requestMessage;
      const userInputImages = imageAttachments.map((attachment) => {
        const mimeType = resolveAttachmentMimeType({ name: attachment.name });
        return {
          artifactId: attachment.artifactId ?? '',
          ...(attachment.name ? { fileName: attachment.name } : {}),
          ...(mimeType ? { mimeType } : {}),
        };
      });

      await startTextStream(
        {
          displayMessage,
          ...(imageInputParts.length > 0 ? { inputParts: imageInputParts } : {}),
          requestMessage,
          userContent: text,
          ...(userInputImages.length > 0 ? { userInputImages } : {}),
        },
        { appendUserMessage: true },
      );
      return true;
    },
    [canApplySessionMutation, imageGenerationBusy, sending, sessionId, startTextStream],
  );

  const composerQueue = useComposerQueue({
    accessToken,
    canApplySessionMutation,
    gatewayUrl,
    // 图片生成期间同样不能 flush：它与对话轮次互斥，硬发会被 `startTextStream` 丢掉。
    isStreaming: sending || imageGenerationBusy,
    pendingPermissionCount,
    pendingQuestionCount: pendingQuestions.length,
    sendQueuedMessage,
    sessionId,
  });

  /**
   * 「现在按发送应该排队而不是真发」的唯一判据。
   *
   * 比 `sending` 更宽：会话 `paused`（等审批 / 等回答）时 `sending` 已经是 false，但网关
   * 此刻会拒新请求（`SESSION_PENDING_INTERACTION`），按钮必须切到排队，否则用户按下去只
   * 会拿到一个错误。判据本身在 `composer-queue.ts`，与 flush 门槛同源、可单测。
   */
  const queueInsteadOfSend = shouldQueueInsteadOfSend({
    isStreaming: sending || imageGenerationBusy,
    sessionBusyState: resolveMobileSessionBusyState({
      isStreaming: sending,
      pendingPermissionCount,
      pendingQuestionCount: pendingQuestions.length,
    }),
  });

  /**
   * 运行中按「发送」= 排队而不是硬发。
   *
   * 附件会先上传为会话产物，再把元数据随条目落网关；空闲后凭 artifactId 还原成
   * inputParts / 附件摘要。上传或入队失败时保留输入与附件，绝不静默丢内容。
   */
  const handleQueueMessage = useCallback(() => {
    void (async () => {
      const text = input.trim();
      if (!text && attachments.length === 0) {
        return;
      }
      if (!accessToken || !gatewayUrl) {
        Alert.alert('错误', '请先登录并连接网关');
        return;
      }
      const requestSessionId = sessionId;
      let queueAttachments: ComposerQueueAttachment[] = [];
      if (attachments.length > 0) {
        const uploadedAttachments = await uploadSelectedAttachments(requestSessionId, attachments);
        if (!canApplySessionMutation(requestSessionId)) {
          return;
        }
        if (uploadedAttachments.length !== attachments.length) {
          Alert.alert('附件上传失败', '部分附件未能上传，请重试后再加入待发队列。');
          return;
        }
        queueAttachments = uploadedAttachments.map((attachment) => ({
          artifactId: attachment.artifactId,
          id: attachment.artifactId,
          name: attachment.fileName,
          sizeBytes: attachment.sizeBytes,
          type: attachment.type,
        }));
      }

      const queued = await composerQueue.enqueue(text, queueAttachments);
      if (queued) {
        setInput('');
        setAttachments([]);
        return;
      }
      if (attachments.length > 0) {
        Alert.alert('加入队列失败', '消息未加入待发队列，输入与附件已保留。');
        return;
      }
      setInput((current) => (current.trim().length > 0 ? current : text));
    })();
  }, [
    accessToken,
    attachments,
    canApplySessionMutation,
    composerQueue,
    gatewayUrl,
    input,
    sessionId,
    uploadSelectedAttachments,
  ]);

  const handleAddAttachment = useCallback(async () => {
    try {
      const result = await DocumentPicker.getDocumentAsync({
        multiple: true,
        copyToCacheDirectory: true,
      });
      if (result.canceled) return;
      setAttachments((prev) => [
        ...prev,
        ...result.assets.map((asset) => {
          const mimeType = resolveAttachmentMimeType({
            mimeType: asset.mimeType ?? undefined,
            name: asset.name,
          });
          return {
            id: `att-${asset.uri}-${asset.name}`,
            name: asset.name,
            uri: asset.uri,
            ...(mimeType ? { mimeType } : {}),
            type: inferAttachmentType({ mimeType, name: asset.name }),
            sizeBytes: asset.size ?? 0,
          };
        }),
      ]);
    } catch (error) {
      console.warn('Failed to pick mobile attachment', error);
    }
  }, []);

  const clearComposerDraft = useCallback(() => {
    setInput('');
    setAttachments([]);
  }, []);

  const applyPromptTemplate = useCallback((templatePrompt: string) => {
    setInput((current) => insertMobilePromptTemplate(current, templatePrompt));
  }, []);

  const shareMessageText = useCallback(async (message: Message) => {
    const text = message.content.trim();
    if (!text) {
      Alert.alert('暂无可分享内容', '这条消息没有文本内容。');
      return;
    }

    try {
      await Share.share({ message: text });
    } catch (error) {
      Alert.alert('分享失败', error instanceof Error ? error.message : '无法打开系统分享面板');
    }
  }, []);

  const resendUserMessage = useCallback(
    async (message: Message) => {
      const text = message.content.trim();
      const inputParts = toInputImageParts(message);
      if (!text && inputParts.length === 0) {
        Alert.alert('无法重新发送', '这条消息没有可重新发送的内容。');
        return;
      }

      // 有文件变更时先让用户选择；截断落在本条用户消息（inclusive）后重发，
      // 避免原消息与新消息在列表里重复出现。
      await rollbackFileChoice.requestRollbackWithFileChoice(message.id, async () => {
        await truncateToMessage(message.id);
        await startTextStream(
          {
            displayMessage: text || `上传了 ${inputParts.length} 张图片`,
            ...(inputParts.length > 0 ? { inputParts } : {}),
            requestMessage: text,
            userContent: text,
            ...(message.inputImages && message.inputImages.length > 0
              ? { userInputImages: message.inputImages }
              : {}),
          },
          { appendUserMessage: true },
        );
      });
    },
    [rollbackFileChoice, startTextStream, truncateToMessage],
  );

  const regenerateAssistantMessage = useCallback(
    async (message: Message) => {
      const previousUserMessage = findPreviousUserMessage(messages, message.id);

      if (!previousUserMessage) {
        Alert.alert('无法重新生成', '没有找到这条回复对应的上一条用户消息。');
        return;
      }

      const inputParts = toInputImageParts(previousUserMessage);
      const text = previousUserMessage.content.trim();
      // 有文件变更时先让用户选择（保留 / 恢复 / 取消）；无变更直接继续。
      // 检测以「上一条用户消息」为源（覆盖其后所有回合），截断落在本条 assistant 消息
      // （inclusive）——保留用户气泡，只清掉这轮回答，避免追加出重复回答。
      await rollbackFileChoice.requestRollbackWithFileChoice(previousUserMessage.id, async () => {
        await truncateToMessage(message.id);
        await startTextStream(
          {
            displayMessage: text || `上传了 ${inputParts.length} 张图片`,
            ...(inputParts.length > 0 ? { inputParts } : {}),
            requestMessage: text,
            userContent: text,
            ...(previousUserMessage.inputImages && previousUserMessage.inputImages.length > 0
              ? { userInputImages: previousUserMessage.inputImages }
              : {}),
          },
          { appendUserMessage: false },
        );
      });
    },
    [messages, rollbackFileChoice, startTextStream, truncateToMessage],
  );

  const retryLastTextRequest = useCallback(async () => {
    const draft = lastTextRequestRef.current;
    if (!draft) {
      Alert.alert('暂无可重试内容', '当前会话还没有可重试的文本请求。');
      return;
    }

    await startTextStream(draft, { appendUserMessage: false });
  }, [startTextStream]);

  /**
   * 错误条上的「继续对话」：发一条固定文本「继续」的新用户轮次，让 agent 接着往下做。
   *
   * 与 `retryLastTextRequest` 的区别是**不重放失败的那一轮**——失败轮次通常已经产出了
   * 部分内容，用户想要的多半是「继续」而不是「从头再跑」。因此它也不需要
   * `lastTextRequestRef` 里的草稿：首轮就失败（还没有草稿）时同样可用。
   *
   * 守卫交给 `startTextStream`（它在 `sending || imageGenerationBusy` 时静默 return），
   * 错误条据此把按钮置灰（见 `resolveStreamErrorBarActions`）。
   */
  const continueConversation = useCallback(async () => {
    await startTextStream(
      { displayMessage: '继续', requestMessage: '继续', userContent: '继续' },
      { appendUserMessage: true },
    );
  }, [startTextStream]);

  const moveSearchResult = useCallback(
    (direction: 'next' | 'previous') => {
      setActiveSearchResultIndex((current) =>
        moveChatSearchCursor(current, searchMatches.length, direction),
      );
    },
    [searchMatches.length],
  );

  const scrollToLatestMessage = useCallback((animated = true) => {
    isNearBottomRef.current = true;
    setShowRestoreFocus(false);
    listRef.current?.scrollToEnd({ animated });
  }, []);

  const handleChatScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const nearBottom = isNearChatBottom({
      contentHeight: event.nativeEvent.contentSize.height,
      offsetY: event.nativeEvent.contentOffset.y,
      viewportHeight: event.nativeEvent.layoutMeasurement.height,
    });
    isNearBottomRef.current = nearBottom;
    if (nearBottom) {
      setShowRestoreFocus(false);
    }
  }, []);

  const handleChatContentSizeChange = useCallback(
    (_width: number, height: number) => {
      const previousHeight = lastContentHeightRef.current;
      const contentGrew = height > previousHeight;
      lastContentHeightRef.current = height;

      if (previousHeight === 0 || isNearBottomRef.current) {
        scrollToLatestMessage(false);
        return;
      }

      if (contentGrew && messages.length > 0) {
        setShowRestoreFocus(true);
      }
    },
    [messages.length, scrollToLatestMessage],
  );

  const selectedMessageActions: ActionSheetButton[] = useMemo(() => {
    if (!selectedMessage) {
      return [];
    }

    const actions: ActionSheetButton[] = [
      {
        label: '分享文本',
        onPress: () => {
          const message = selectedMessage;
          setSelectedMessage(null);
          void shareMessageText(message);
        },
        disabled: selectedMessage.content.trim().length === 0,
      },
    ];

    if (selectedMessage.role === 'user') {
      actions.push(
        {
          label: '编辑并重新发送',
          onPress: () => {
            setInput(selectedMessage.content);
            setSelectedMessage(null);
          },
          disabled: selectedMessage.content.trim().length === 0,
        },
        {
          label: '再次发送',
          onPress: () => {
            const message = selectedMessage;
            setSelectedMessage(null);
            void resendUserMessage(message);
          },
          disabled: sending || imageGenerationBusy,
        },
      );
    } else {
      actions.push({
        label: '重新生成',
        onPress: () => {
          const message = selectedMessage;
          setSelectedMessage(null);
          void regenerateAssistantMessage(message);
        },
        disabled: sending || imageGenerationBusy,
      });
    }

    actions.push({ label: '取消', variant: 'cancel', onPress: () => setSelectedMessage(null) });
    return actions;
  }, [
    imageGenerationBusy,
    regenerateAssistantMessage,
    resendUserMessage,
    selectedMessage,
    sending,
    shareMessageText,
  ]);

  return (
    <Screen edges={['top', 'left', 'right']}>
      <View style={styles.container}>
        <ChatHeader
          hostLabel={sessionHostBadge}
          onBack={() => router.back()}
          onOpenAnswerRetry={() => {
            const latestAssistant = [...messages]
              .reverse()
              .find((message) => message.role === 'assistant');
            router.push({
              pathname: '/answer-retry',
              params: {
                sessionId,
                ...(latestAssistant ? { messageId: latestAssistant.id } : {}),
              },
            });
          }}
          onOpenAttachments={() => router.push({ pathname: '/attachments', params: { sessionId } })}
          onOpenInputContext={() =>
            router.push({ pathname: '/input-context', params: { sessionId, from: 'chat' } })
          }
          onOpenSessionReview={() =>
            router.push({ pathname: '/session-review', params: { sessionId } })
          }
          onToggleSearch={() => setSearchOpen((prev) => !prev)}
          searchOpen={searchOpen}
        />

        <ChatModeBar
          dialogueMode={dialogueMode}
          imageGenerationBusy={imageGenerationBusy}
          imageGenerationMode={imageGenerationMode}
          imageModelConfigured={hasConfiguredImageModel}
          modeLabel={draftSummary.modeLabel}
          sourceBadgeLabel={buildSessionOriginBadgeLabel(sessionOrigin)}
          dialogueModeReady={sessionOriginResolved}
          onChangeDialogueMode={setDialogueMode}
          onToggleImageGenerationMode={() => setImageGenerationMode((prev) => !prev)}
          sending={sending}
        />

        {searchOpen ? (
          <MobileChatSearchBar
            activePosition={activeSearchResultIndex}
            matchCount={searchMatches.length}
            query={searchQuery}
            onChangeQuery={setSearchQuery}
            onClose={() => {
              setSearchOpen(false);
              setSearchQuery('');
            }}
            onNext={() => moveSearchResult('next')}
            onPrevious={() => moveSearchResult('previous')}
          />
        ) : null}

        {rollbackNotice ? (
          <RollbackNotice
            text={rollbackNotice}
            onDismiss={() => setRollbackNotice(null)}
            onOpenSnapshots={() => {
              setRollbackNotice(null);
              router.push({ pathname: '/snapshot-recovery', params: { sessionId } });
            }}
          />
        ) : null}

        <FlatList
          ref={listRef}
          style={styles.messageList}
          data={messages}
          keyExtractor={(m) => m.id}
          contentContainerStyle={styles.list}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="interactive"
          onContentSizeChange={handleChatContentSizeChange}
          onScroll={handleChatScroll}
          onScrollToIndexFailed={({ index }) => {
            listRef.current?.scrollToOffset({ animated: true, offset: Math.max(0, index * 96) });
          }}
          scrollEventThrottle={80}
          ListEmptyComponent={
            historyLoading ? (
              <ActivityIndicator color={colors.accent} style={{ marginTop: 40 }} />
            ) : (
              <Text style={styles.empty}>开始对话…</Text>
            )
          }
          ListFooterComponent={
            <SubagentNoticeList
              notices={subagentNotices}
              onOpenChild={(childSessionId) => router.push(`/chat/${childSessionId}`)}
            />
          }
          renderItem={({ item }) => (
            <ChatMessageBubble
              highlighted={activeSearchMatch?.messageId === item.id}
              isStreaming={item.streaming}
              message={item}
              onLongPress={() => setSelectedMessage(item)}
              onPressImage={(image) => handlePressMessageImage(item, image)}
              sessionId={sessionId}
            />
          )}
        />

        {showRestoreFocus ? (
          <TouchableOpacity
            accessibilityRole="button"
            accessibilityLabel="恢复到最新对话"
            style={styles.restoreFocusButton}
            onPress={() => scrollToLatestMessage(true)}
          >
            <Text style={styles.restoreFocusText}>{getChatRestoreFocusLabel(sending)}</Text>
          </TouchableOpacity>
        ) : null}

        {activities.length > 0 ? (
          <AgentActivityPanel activities={activities} onIntervene={handleSubagentIntervention} />
        ) : null}

        {streamError ? (
          <ChatStreamErrorBar
            hasRetryDraft={Boolean(lastTextRequestRef.current)}
            imageGenerationBusy={imageGenerationBusy}
            message={streamError}
            onContinue={() => {
              void continueConversation();
            }}
            onDismiss={() => setStreamError(null)}
            onRetry={() => {
              void retryLastTextRequest();
            }}
            sending={sending}
          />
        ) : null}

        {showVoice ? (
          <MobileVoiceRecorder
            onTranscript={(text) => {
              setInput((prev) => (prev.trim() ? `${prev.trimEnd()}\n${text}` : text));
              setShowVoice(false);
            }}
            onClose={() => setShowVoice(false)}
          />
        ) : null}

        {imageGenerationMode ? (
          <ChatImageGenerationPanel
            hasConfiguredImageModel={hasConfiguredImageModel}
            imageDefaults={imageDefaults}
            imageGenerationBusy={imageGenerationBusy}
            imageModelLabel={imageModelLabel}
            setImageDefaults={setImageDefaults}
          />
        ) : null}

        {artifactHistory.length > 0 ? (
          <View style={styles.historySection}>
            <Text style={styles.historyTitle}>已上传附件</Text>
            <MobileAttachmentBar attachments={artifactHistory} />
          </View>
        ) : null}

        {input.trim().length > 0 || attachments.length > 0 || imageGenerationMode ? (
          <ChatComposerMetaBar
            attachments={attachments}
            clearComposerDraft={clearComposerDraft}
            draftSummary={draftSummary}
            imageGenerationBusy={imageGenerationBusy}
            input={input}
            sending={sending}
          />
        ) : null}

        {!imageGenerationMode ? (
          <ChatPromptTemplateBar
            applyPromptTemplate={applyPromptTemplate}
            imageGenerationBusy={imageGenerationBusy}
            sending={sending}
          />
        ) : null}

        <MobilePendingInteractions
          busyRequestId={pendingInteractionBusyId}
          onAnswerQuestion={(request, answers) => {
            void replyPendingQuestion(request, answers);
          }}
          onDismissQuestion={(request) => {
            void dismissPendingQuestion(request);
          }}
          onReplyPermission={(request, decision) => {
            void replyPendingPermission(request, decision);
          }}
          permissions={pendingPermissions}
          questions={pendingQuestions}
        />

        {/* Compact Composer — bottom inset tracks keyboard height */}
        <ChatComposer
          applyPromptTemplate={applyPromptTemplate}
          attachments={attachments}
          composerBottomInset={composerBottomInset}
          handleAddAttachment={handleAddAttachment}
          handleSend={handleSend}
          handleStop={handleStop}
          imageGenerationBusy={imageGenerationBusy}
          imageGenerationMode={imageGenerationMode}
          input={input}
          sending={sending}
          setAttachments={setAttachments}
          setInput={setInput}
          setShowVoice={setShowVoice}
          handleQueueMessage={handleQueueMessage}
          queueInsteadOfSend={queueInsteadOfSend}
          queuedMessages={composerQueue.items}
          removeQueuedMessage={composerQueue.remove}
          moveQueuedMessage={composerQueue.move}
        />

        <MobileCompanionStage
          input={input}
          sessionId={sessionId}
          streaming={sending}
          pendingPermissionCount={pendingPermissionCount + pendingQuestions.length}
          attachedCount={attachments.length}
          todoCount={todoCount}
          sessionBusyState={sending ? 'running' : null}
          currentUserEmail={userEmail}
          showVoice={showVoice}
          queuedCount={composerQueue.items.length}
          rightOpen={false}
        />

        <ActionSheet
          visible={Boolean(selectedMessage)}
          title={selectedMessage?.role === 'user' ? '用户消息' : '助手回复'}
          message={selectedMessage?.content.trim().slice(0, 120)}
          actions={selectedMessageActions}
          onDismiss={() => setSelectedMessage(null)}
        />

        <ChatImageViewerLayer viewer={imageViewer} />
      </View>
    </Screen>
  );
}
