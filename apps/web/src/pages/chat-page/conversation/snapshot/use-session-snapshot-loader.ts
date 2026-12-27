import { startTransition, useCallback, useRef } from 'react';
import type { UpstreamStreamSummary } from '@openAwork/shared';
import type {
  Session,
  SessionActiveStream,
  SessionMessageRatingRecord,
  SessionRunQueueState,
  SessionStatusReadModel,
  SessionTask,
  PendingPermissionRequest,
  PendingQuestionRequest,
} from '@openAwork/web-client';
import type { ChatMessage } from '../../../../components/conversation-runtime/messages/support.js';
import type {
  SessionStateStatus,
  SessionTodoItem,
} from '../../../../components/conversation-runtime/session/session-runtime.js';
import type { RecoveredActiveAssistantStream } from '../../../../components/conversation-runtime/stream/stream-recovery.js';
import { createSessionsClient } from '@openAwork/web-client';
import { SESSION_RECOVERY_CHILD_TURN_LIMIT } from '../../../../utils/session/session-recovery-flight.js';
import type { ChatRightPanelState } from '../../state/chat-stream-state.js';
import { reconcileSnapshotChatMessages } from '../../../../components/conversation-runtime/messages/support.js';
import { collectSubagentNotices } from '../../../../components/conversation-runtime/messages/subagent-notices.js';
import { collectDispatchAnchorGroups } from '../../../../components/conversation-runtime/messages/dispatch-anchor-groups.js';
import type { ChatRenderDispatchGroup } from '../../../../components/chat/message/chat-message-group-list.js';
import type { SubagentNotice } from '@openAwork/shared';
import {
  prepareSessionRecoveryState,
  buildRightPanelStateFromSessionSnapshot,
} from '../render/chat-page-utils.js';
import { getRecoveryPendingInteractions } from '../../../../components/conversation-runtime/session/recovery-read-model.js';
import {
  mergeChildSessions,
  mergeSessionTasks,
  mergeSessionTodoLanes,
  preserveEqualList,
  preserveEqualValue,
} from '../../../../components/conversation-runtime/session/session-runtime.js';
import { recoverActiveAssistantStream } from '../../../../components/conversation-runtime/stream/stream-recovery.js';
import {
  planRunEventRequest,
  settleRunEventBuffer,
  type RunEventPrefixBuffer,
} from '../../../../utils/session/recovery-run-event-buffer.js';
import { traceSnapshotMessageUpdate } from '../../../../utils/perf/chat-message-update-trace.js';
import { reconcilePendingPermissionsSnapshot } from '../../../../utils/permission/pending-permission-state.js';

export interface SessionSnapshotLoaderRefs {
  currentSessionViewRef: React.MutableRefObject<{ epoch: number; sessionId: string | null }>;
  streamingRef: React.MutableRefObject<boolean>;
  /**
   * 当前会话的待审批权限列表 ref（由 ChatPage 维护）。
   *
   * 用来在快照请求发出时记录「当时已有哪些 requestId」：/status 与 /recovery 都是
   * 异步请求，响应可能在一条实时 `permission_asked` 到达之后才回来。若直接拿响应
   * 替换 pendingPermissions，旧快照里的空列表会把刚弹出的审批清掉（下一拍又补回来
   * → 浮窗一闪而过）。有了发起时的 id 集合，就能只移除「发起时就存在、响应里已
   * 消失」的条目，保留请求期间新到达的 pending。
   */
  pendingPermissionsRef?: React.MutableRefObject<PendingPermissionRequest[]>;
}

export interface SessionSnapshotLoaderSetters {
  setMessages: (value: ChatMessage[] | ((prev: ChatMessage[]) => ChatMessage[])) => void;
  setMessageRatings: (
    value:
      | Record<string, SessionMessageRatingRecord>
      | ((
          prev: Record<string, SessionMessageRatingRecord>,
        ) => Record<string, SessionMessageRatingRecord>),
  ) => void;
  setRightPanelState: (
    value: ChatRightPanelState | ((prev: ChatRightPanelState) => ChatRightPanelState),
  ) => void;
  setSessionTodos: (
    value: SessionTodoItem[] | ((prev: SessionTodoItem[]) => SessionTodoItem[]),
  ) => void;
  setChildSessions: (value: Session[] | ((prev: Session[]) => Session[])) => void;
  setSessionTasks: (value: SessionTask[] | ((prev: SessionTask[]) => SessionTask[])) => void;
  setPendingPermissions: (
    value:
      | PendingPermissionRequest[]
      | ((prev: PendingPermissionRequest[]) => PendingPermissionRequest[]),
  ) => void;
  setPendingQuestions: (
    value:
      PendingQuestionRequest[] | ((prev: PendingQuestionRequest[]) => PendingQuestionRequest[]),
  ) => void;
  setSessionStateStatus: (value: SessionStateStatus | null) => void;
  /**
   * 执行槽位排队状态（`/status` 的 `runQueue`）。
   *
   * 与 `setRecoveryActiveStream` 同一套「值等则沿用旧引用」语义：本 loader 每 3s 跑一拍，
   * 无条件写新对象会让 ChatPage 每拍重渲染。
   */
  setSessionRunQueue: (
    value:
      | SessionRunQueueState
      | null
      | ((prev: SessionRunQueueState | null) => SessionRunQueueState | null),
  ) => void;
  setRecoveryActiveStream: (
    value:
      | SessionActiveStream
      | null
      | ((prev: SessionActiveStream | null) => SessionActiveStream | null),
  ) => void;
  setLatestUpstreamSummary: (value: UpstreamStreamSummary | null) => void;
  setRecoveredStreamSnapshot: (
    value:
      | RecoveredActiveAssistantStream
      | null
      | ((prev: RecoveredActiveAssistantStream | null) => RecoveredActiveAssistantStream | null),
  ) => void;
  setIsSessionSnapshotReady: (value: boolean) => void;
  /**
   * 子代理完成通知（`role: 'synthetic'`）。
   *
   * `messageLimit` 生效时 `recovery.session.messages` 只含最近 N 条，
   * 因此通知同样是**窗口内子集**——与转录可见范围一致，属预期。
   */
  setSubagentNotices: (value: SubagentNotice[]) => void;
  /**
   * 派工锚点卡群组。
   *
   * 必须在**首屏**这里就写入：`prepared.normalizedMessages` 是已归一化的
   * `ChatMessage[]`，`role: 'synthetic'` 的锚点行在这一步就被丢弃了；
   * 只在翻页路径收集会让卡片必须滚到历史页才出现。
   */
  setDispatchAnchors: (value: ChatRenderDispatchGroup[]) => void;
}

export interface SessionSnapshotLoaderReturn {
  loadSessionRuntimeSnapshot: (
    targetSessionId: string,
    signal?: AbortSignal,
    expectedSessionViewEpoch?: number,
  ) => Promise<void>;
  /**
   * 用 recovery 的 runEvents 重建「本轮进行中」快照。
   *
   * @param runEventCursor 本次 recovery 带回的活跃 scope 高水位 seq。重建内容覆盖的正是
   *   0 到它这一段，所以它同时是快照的排他游标（attach 用它判断「本端已拥有到哪」）。
   *   调用方拿不到游标（例如缓存视图 / 只取 metadata 的路径）时省略，快照的 lastSeq 为
   *   null，attach 会退回 0 重放 —— 这是保守但不会丢内容的方向。
   */
  syncRecoveredStreamSnapshot: (
    session: Session,
    nextSessionStateStatus: SessionStateStatus | null,
    activeStream: SessionActiveStream | null,
    messages: ChatMessage[],
    runEventCursor?: number | null,
  ) => void;
  loadCurrentSessionSnapshot: (
    targetSessionId: string,
    options?: {
      expectedSessionViewEpoch?: number;
      /**
       * 对 run event 走增量续读：只有持续轮询同一条活跃流的调用方
       * （远端运行中的 1s 快照轮询）才应开启，且必须传 `messageLimit`。
       * 详见实现内的注释。
       */
      incrementalRunEvents?: boolean;
      messageLimit?: number;
      /**
       * 观察**服务端视图**（归一化后、尚未与本地合流）的钩子。
       *
       * 存在的唯一理由：收尾后要判断「这一轮的终轮助手消息服务端是否已落库」。
       * 合流结果区分不了「服务端带来了」与「本地本来就有」——本地那条恰恰可能就是
       * 空壳（见 `final-round-confirmation`），所以必须看服务端那一份。
       *
       * 钩子只能观察，不得改写数组；抛错会中断本次加载（调用方自行保证不抛）。
       */
      onSnapshot?: (messages: ChatMessage[]) => void;
      replaceMessages?: boolean;
      signal?: AbortSignal;
      since?: number;
    },
  ) => Promise<void>;
}

export function useSessionSnapshotLoader(
  gatewayUrl: string,
  token: string | null,
  isCurrentSessionView: (targetSessionId: string, expectedEpoch: number) => boolean,
  refs: SessionSnapshotLoaderRefs,
  setters: SessionSnapshotLoaderSetters,
): SessionSnapshotLoaderReturn {
  const { currentSessionViewRef, streamingRef, pendingPermissionsRef } = refs;
  const {
    setMessages,
    setMessageRatings,
    setRightPanelState,
    setSessionTodos,
    setChildSessions,
    setSessionTasks,
    setPendingPermissions,
    setPendingQuestions,
    setSessionStateStatus,
    setSessionRunQueue,
    setRecoveryActiveStream,
    setLatestUpstreamSummary,
    setSubagentNotices,
    setDispatchAnchors,
    setRecoveredStreamSnapshot,
    setIsSessionSnapshotReady,
  } = setters;

  /**
   * 活跃 scope 的 run event 前缀（增量续读的客户端状态）。
   *
   * 放 ref 不放 state：它只是「下一拍少读一点」的传输层优化，任何一次渲染都不需要它，
   * 也不该因为它的变化触发重渲染。
   */
  const runEventBufferRef = useRef<RunEventPrefixBuffer | null>(null);

  /**
   * 最近一次 `/status` 失败的时刻，仅供排障观测。
   *
   * 刻意放 ref 而非 state：它每次渲染都无人消费，进 state 会平白多触发一轮重渲染；
   * 日志侧走外层 `startSequentialPolling` 的 `recordClientError`，这里只留个时间戳
   * 供「会话状态多久没刷新成功」这类问题对齐时序。
   */
  const lastSessionStatusFailureRef = useRef<number | null>(null);

  const loadSessionRuntimeSnapshot = useCallback(
    async (targetSessionId: string, signal?: AbortSignal, expectedSessionViewEpoch?: number) => {
      if (!token) return;
      const sessionViewEpoch = expectedSessionViewEpoch ?? currentSessionViewRef.current.epoch;
      const pendingStartIds = pendingPermissionsRef
        ? new Set(pendingPermissionsRef.current.map((item) => item.requestId))
        : null;
      let status: SessionStatusReadModel;
      try {
        status = await createSessionsClient(gatewayUrl).getStatus(token, targetSessionId, {
          signal,
        });
      } catch (error) {
        // 「读不到」与「读到空」必须严格区分。此前这里没有 catch：一个接口失败会
        // 让下面 7 个 setter 全部不执行——待审批、待回答、子会话、任务、活跃流快照
        // 一起停在旧值。其中 `recoveryActiveStream` 是 attach 决策的依赖，陈旧值会让
        // attach 在「已结束」与「仍在跑」之间误判，表现为反复 attach / 反复重连。
        //
        // 失败时**整体不更新**：宁可让状态停在上一拍的真实值，也不要用空值覆盖成
        // 「没有待办、没有活跃流」——那会把用户正待处理的审批/提问从界面上抹掉。
        //
        // 此处刻意不打印日志：外层 `startSequentialPolling` 已经捕获异常、写
        // `recordClientError` 并按指数退避重试，再打一条只会每 3 秒重复刷屏。
        if (!signal?.aborted && isCurrentSessionView(targetSessionId, sessionViewEpoch)) {
          lastSessionStatusFailureRef.current = Date.now();
        }
        return;
      }
      if (signal?.aborted || !isCurrentSessionView(targetSessionId, sessionViewEpoch)) return;
      lastSessionStatusFailureRef.current = null;
      // 该会话已无活跃流：增量前缀随之释放。run 结束后 1s 快照轮询会停（前台条件
      // `remoteSessionBusyState` 转 false），这条 3s 轻量轮询是兜住「最后一次前缀」的
      // 地方——不清的话，一份完整事件序列会一直挂到下一次快照加载。只在会话对齐时清，
      // 避免把另一个会话的前缀误清。
      const runEventBuffer = runEventBufferRef.current;
      if (
        status.activeStream === null &&
        runEventBuffer !== null &&
        runEventBuffer.sessionId === targetSessionId
      ) {
        runEventBufferRef.current = null;
      }
      const pendingInteractions = getRecoveryPendingInteractions(status);
      // 全部走「值等则沿用旧引用」的 setter：本函数每 3s 跑一次，无条件写新对象
      // 会让 ChatPage 每拍重渲染，并把不稳定的对象引用喂进依赖它们的 effect
      // （attach effect 依赖 `recoveryActiveStream`；`taskToolRuntimeLookup` 依赖
      // `childSessions`/`sessionTasks`，换新引用会击穿消息列表的 React.memo）。
      setSessionTodos((previous) => mergeSessionTodoLanes(previous, status.todoLanes));
      setChildSessions((previous) => mergeChildSessions(previous, status.children));
      setSessionTasks((previous) => mergeSessionTasks(previous, status.tasks));
      setPendingPermissions((previous) =>
        preserveEqualList(
          previous,
          reconcilePendingPermissionsSnapshot({
            previous,
            incoming: pendingInteractions.pendingPermissions,
            startIds: pendingStartIds,
          }),
        ),
      );
      setPendingQuestions((previous) =>
        preserveEqualList(previous, pendingInteractions.pendingQuestions),
      );
      setRecoveryActiveStream((previous) => preserveEqualValue(previous, status.activeStream));
      setSessionRunQueue((previous) => preserveEqualValue(previous, status.runQueue ?? null));
      /**
       * 会话运行态：`/status` 是权威值，但**只在没有活跃流时**才用它修正。
       *
       * 为什么可以这么判：本端正在跑时服务端必然有 `activeStream`（起流即注册运行
       * 线程），所以 `activeStream === null` 就意味着本端也没在跑——不存在「打断
       * 刚起的流」的风险。反过来「没有活跃流」**不等于**「持久化值已更新」，因此
       * 这条只在没有流可订阅时才生效，不去和流抢状态。
       *
       * 补的是「客户端从未收到过 `running` 事件」那条路（页面刚打开、WS 一直不通）：
       * 那时 `stores/notification-events` 的 `knownRunStates` 差集是空的，只有这里
       * 能拿到真相。老网关不带该字段（`undefined`）时保持既有行为。
       */
      if (status.activeStream === null && status.stateStatus !== undefined) {
        // 值等时 React 会 bail out，不会多一次渲染。
        setSessionStateStatus(status.stateStatus);
      }
    },
    [
      gatewayUrl,
      isCurrentSessionView,
      token,
      currentSessionViewRef,
      setSessionTodos,
      setChildSessions,
      setSessionTasks,
      setPendingPermissions,
      setPendingQuestions,
      setRecoveryActiveStream,
      setSessionStateStatus,
    ],
  );

  const syncRecoveredStreamSnapshot = useCallback(
    (
      session: Session,
      nextSessionStateStatus: SessionStateStatus | null,
      activeStream: SessionActiveStream | null,
      messages: ChatMessage[],
      runEventCursor?: number | null,
    ) => {
      const next = recoverActiveAssistantStream({
        activeStreamStartedAt: activeStream?.startedAtMs ?? null,
        hasActiveStream: activeStream !== null,
        messages,
        runEvents: Array.isArray(session.runEvents) ? session.runEvents : [],
        runEventCursor: runEventCursor ?? null,
        sessionStateStatus: nextSessionStateStatus,
      });
      if (next !== null) {
        setLatestUpstreamSummary(next.upstreamSummary ?? null);
        setRecoveredStreamSnapshot(next);
        return;
      }
      // When recovery yields no renderable snapshot but the session is still
      // running (or paused), keep any previously cached snapshot — for example
      // one populated from useSessionViewCache when switching back into a
      // mid-flight session — until the attach pipeline overwrites it.
      const sessionStillStreaming =
        activeStream !== null ||
        nextSessionStateStatus === 'running' ||
        nextSessionStateStatus === 'paused';
      if (!sessionStillStreaming) {
        setLatestUpstreamSummary(null);
      }
      setRecoveredStreamSnapshot((previous) => (sessionStillStreaming ? previous : null));
    },
    [setLatestUpstreamSummary, setRecoveredStreamSnapshot],
  );

  const loadCurrentSessionSnapshot = useCallback(
    async (
      targetSessionId: string,
      options?: {
        expectedSessionViewEpoch?: number;
        /**
         * 对 run event 走增量续读（仅本 hook 维护了前缀缓冲的调用方可开启）。
         *
         * 远端运行中的 1s 轮询必须开启：活跃 scope 的行数随这一轮 run 只增不减，
         * 每拍全量读会把单拍成本绑在 O(本轮已产生事件数) 上，正是接口在对话期间卡住的
         * 直接原因。开启后冷启动仍取全量，其后每拍只取 `seq > cursor` 的增量，再由
         * `settleRunEventBuffer` 拼回完整序列 —— 下游（累加 reduce）看到的仍是全量。
         */
        incrementalRunEvents?: boolean;
        /**
         * **每个子会话**回多少条消息（0 = 只要元数据）。缺省 = 0。
         *
         * 本 loader 是 chat 页的主加载路径（首屏 + 远端运行中 1s 轮询 + attach 重连），
         * 而 chat 页对子会话只读标题 / 状态 / 条数 —— 子会话转录实测占整个响应体
         * 94%（22 个子代理 / 25.59 MiB / 公网 8.5 秒）。
         *
         * 默认值刻意放在**这里**而不是每个调用点：本 loader 有 12 个调用方（attach
         * 重连、停止、发送收尾、轮询……），逐个传必然漏掉某个冷门路径，而漏掉的代价
         * 就是那条路径悄悄退回 25 MiB。team 页不经过本 loader（它要渲染层级卡片
         * 正文，走自己的 `TEAM_CONVERSATION_CHILD_TURN_LIMIT`）。
         */
        childTurnLimit?: number;
        messageLimit?: number;
        onSnapshot?: (messages: ChatMessage[]) => void;
        replaceMessages?: boolean;
        signal?: AbortSignal;
        since?: number;
      },
    ) => {
      if (!token) return;
      const sessionViewEpoch =
        options?.expectedSessionViewEpoch ?? currentSessionViewRef.current.epoch;
      const pendingStartIds = pendingPermissionsRef
        ? new Set(pendingPermissionsRef.current.map((item) => item.requestId))
        : null;
      const sessionsClient = createSessionsClient(gatewayUrl);
      // 增量续读要求 messageLimit 生效（服务端只在活跃 scope 的 turnLimit 分支下认游标），
      // 否则退回全量，避免把「全 session 事件」和「单 scope 增量」拼在一起。
      const incrementalEnabled =
        options?.incrementalRunEvents === true && typeof options?.messageLimit === 'number';
      const requestedAfterSeq = incrementalEnabled
        ? planRunEventRequest({ buffer: runEventBufferRef.current, sessionId: targetSessionId })
        : undefined;
      let recovery = await sessionsClient.getRecovery(token, targetSessionId, {
        ...(requestedAfterSeq === undefined ? {} : { runEventAfterSeq: requestedAfterSeq }),
        messageLimit: options?.messageLimit,
        childTurnLimit: options?.childTurnLimit ?? SESSION_RECOVERY_CHILD_TURN_LIMIT,
        signal: options?.signal,
        since: options?.since,
      });
      if (options?.signal?.aborted || !isCurrentSessionView(targetSessionId, sessionViewEpoch))
        return;

      // 本地重建内容覆盖到的最大 seq（排他游标），随后存进 recoveredStreamSnapshot。
      // 全量模式下就是服务端高水位；增量模式下取**前缀缓冲的游标** —— 它等于本次交给
      // 下游的完整序列的最大 seq（缓冲里持有的是 0 到 cursor 的整段前缀），比
      // 本次响应单拍的 runEventCursor 更准：没有新事件时后者是 null，而本地内容其实
      // 已经覆盖到 cursor，用 null 会让 attach 从 0 重放、把内容拼成两份。
      let recoveredRunEventCursor: number | null = recovery.runEventCursor ?? null;

      if (incrementalEnabled) {
        let settlement = settleRunEventBuffer({
          activeStream: recovery.activeStream,
          buffer: runEventBufferRef.current,
          requestedAfterSeq,
          runEventCursor: recovery.runEventCursor,
          runEvents: recovery.session.runEvents,
          sessionId: targetSessionId,
        });
        if (settlement.needsFullReload) {
          // 换了 run / scope 被清掉重建：本地前缀已作废，重发一次不带游标的全量请求。
          // 只在这一拍发生，代价是一次额外往返，换来的是「绝不拿残缺序列重建流」。
          recovery = await sessionsClient.getRecovery(token, targetSessionId, {
            messageLimit: options?.messageLimit,
            childTurnLimit: options?.childTurnLimit ?? SESSION_RECOVERY_CHILD_TURN_LIMIT,
            signal: options?.signal,
            since: options?.since,
          });
          if (options?.signal?.aborted || !isCurrentSessionView(targetSessionId, sessionViewEpoch))
            return;
          settlement = settleRunEventBuffer({
            activeStream: recovery.activeStream,
            buffer: null,
            requestedAfterSeq: undefined,
            runEventCursor: recovery.runEventCursor,
            runEvents: recovery.session.runEvents,
            sessionId: targetSessionId,
          });
        }

        recoveredRunEventCursor = settlement.buffer?.cursor ?? recovery.runEventCursor ?? null;
        runEventBufferRef.current = settlement.buffer;
        // 下游（recoverActiveAssistantStream / buildRightPanelStateFromRunEvents）
        // 拿到的仍是完整序列，本函数之外没有任何调用方需要知道增量协议。
        recovery = {
          ...recovery,
          session: { ...recovery.session, runEvents: settlement.events },
        };
      } else {
        // 全量调用方：前缀缓冲与它无关，但要防止「它读了一轮新 scope 的全量，而缓冲还停在
        // 上一轮」——静默作废，下一拍增量会先走一次重载。
        runEventBufferRef.current = null;
      }

      const prepared = prepareSessionRecoveryState(recovery);
      // 服务端视图的观察钩子（见类型注释：收尾确认专用）。放在合流之前、transition
      // 之外：调用方要的是「服务端此刻到底有没有这一轮」，与本地状态和提交时机无关。
      options?.onSnapshot?.(prepared.normalizedMessages);
      // 锚点从**原始**快照行收集：`normalizedMessages` 不含 synthetic 行。
      // 放在 transition 外是故意的——它只是一次数组替换，不参与消息合并，
      // 跟着 transition 延迟反而会让卡片比消息晚一拍出现。
      setDispatchAnchors(collectDispatchAnchorGroups(recovery.session.messages));
      // Mark recovery-driven state syncs as a transition so React can split
      // the commit across frames and yield to higher-priority work (input,
      // SSE `message` handler). Without this, a fresh recovery payload of
      // ~10 messages with reasoning + tool cards lands as a single ~400ms
      // synchronous render — surfacing as `[Violation] 'message' handler`
      // because React's Scheduler dispatches commits via MessageChannel.
      startTransition(() => {
        if (options?.replaceMessages === true) {
          setMessages(prepared.normalizedMessages);
        } else if (streamingRef.current) {
          // skip reconciliation during streaming
        } else if (prepared.normalizedMessages.length === 0) {
          // skip — server returned empty snapshot, don't wipe local messages
        } else {
          setMessages((previous) => {
            const next = reconcileSnapshotChatMessages(previous, prepared.normalizedMessages);
            // 默认关闭的诊断（`localStorage['openawork:debug:chat-perf']='1'`）：
            // 直接回答「这一拍到底换掉了多少条消息、因为哪个字段变了」。
            traceSnapshotMessageUpdate({ next, previous, source: 'snapshot:reconcile' });
            return next;
          });
        }
        // 以下 setter 统一走「值等则沿用旧引用」，与上面 `loadSessionRuntimeSnapshot`
        // 的 3s 轻量轮询同构。此前这条 1s 路径上只有 setMessages / setChildSessions
        // / setSessionTasks 做了处理，其余每拍无条件换新对象——`rightPanelState` 尤其
        // 昂贵，它一变就击穿整个右侧面板（含终端卡片）的 memo。
        // 注意 setSessionTodos 不在此列：/status 返回的是 `SessionTodoLanes`（带
        // main/temp）而 /recovery 返回扁平 `SessionTodoItem[]`，两者不是同一条路径
        // 的两种写法，不能对齐成 merge——这里的直接替换是正确语义。
        setMessageRatings((previous) => preserveEqualValue(previous, prepared.messageRatings));
        setRightPanelState((previous) =>
          preserveEqualValue(
            previous,
            buildRightPanelStateFromSessionSnapshot(prepared.session, prepared.normalizedMessages),
          ),
        );
        setSessionTodos(prepared.sessionTodos);
        // 与轻量轮询同构：走 merge 让内容未变的子集复用引用。否则远端运行中
        // （本地未接管流）时，本函数每 REMOTE_STREAM_RECOVERY_POLL_MS 一次整体替换，
        // 换新的 `childSessions`/`sessionTasks` 会经 `taskToolRuntimeLookup` 击穿
        // 消息列表里所有 `ChatGroupBlock` 的 memo。
        // 语义变化：merge 是并集而非替换，因此「快照里已消失的子会话/任务」会保留在
        // state 中。子代理集合在同一会话内只增不减（删除走 rollback 的替换路径，
        // 会话切换前会先 `setChildSessions([])`），故实际不可观测。
        setChildSessions((previous) => mergeChildSessions(previous, recovery.children));
        setSessionTasks((previous) => mergeSessionTasks(previous, recovery.tasks));
        setPendingPermissions((previous) =>
          preserveEqualList(
            previous,
            reconcilePendingPermissionsSnapshot({
              previous,
              incoming: prepared.pendingPermissions,
              startIds: pendingStartIds,
            }),
          ),
        );
        setPendingQuestions((previous) => preserveEqualList(previous, prepared.pendingQuestions));
        // 标量，React 按 Object.is 自动跳过，无需 preserve。
        setSessionStateStatus(prepared.sessionStateStatus);
        setRecoveryActiveStream((previous) => preserveEqualValue(previous, recovery.activeStream));
        syncRecoveredStreamSnapshot(
          prepared.session,
          prepared.sessionStateStatus,
          recovery.activeStream,
          prepared.normalizedMessages,
          recoveredRunEventCursor,
        );
        setIsSessionSnapshotReady(true);
      });
    },
    [
      gatewayUrl,
      isCurrentSessionView,
      syncRecoveredStreamSnapshot,
      token,
      currentSessionViewRef,
      streamingRef,
      setMessages,
      setMessageRatings,
      setRightPanelState,
      setSessionTodos,
      setChildSessions,
      setSessionTasks,
      setPendingPermissions,
      setPendingQuestions,
      setSessionStateStatus,
      setRecoveryActiveStream,
      setIsSessionSnapshotReady,
    ],
  );

  return { loadSessionRuntimeSnapshot, syncRecoveredStreamSnapshot, loadCurrentSessionSnapshot };
}
