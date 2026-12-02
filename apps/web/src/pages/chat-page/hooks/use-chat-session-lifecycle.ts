/**
 * ChatPage 会话生命周期域 hook（域 A · Phase A）
 *
 * 聚合"会话本身"的状态与视图守卫：
 * - `currentSessionId` 与会话切换重置相关 state
 * - `messages` / `messageRatings` 及其 ref 镜像
 * - 分页状态（`visibleMessageCount` / `serverTotalTurnCount`）
 * - 加载态（`isSessionLoading` / `sessionReloadNonce`）
 * - 快照同步态（`isSnapshotSyncPending`）与快照并入后的新消息计数
 *   （`pendingSnapshotNewMessageCount`）
 * - 流式追随状态（`hasPendingFollowContent`）
 * - 8 个 ref（active/loaded/epoch/view/route bookkeeping）
 * - 嵌入式依赖：`useWorkspace`、`useSessionViewCache`、`useSessionViewGuard`
 * - 派生回调：`handleToggleMessageRating`
 * - 兼容性 effect：会话路由 ↔ ref 镜像 + sessionListEvents 订阅
 *
 * 设计原则：
 *   1. 本 hook 只提供"状态容器 + 视图守卫 + 派生回调"。
 *      跨域协调（snapshot loader、session-switch 大 effect、
 *      attach-stream 大 effect）继续留在父组件 ChatPage。
 *   2. `messagesRef` 采用 effect 期镜像（在 effect 内写入 `messagesRef.current`）：
 *      让流式回调能在不订阅 messages 的前提下读到最新值，同时避免"渲染期写
 *      ref"导致 React Compiler 跳过整个 hook 的 memoization。唯一读取点
 *      （会话切换 effect）注册在本 hook 的 effect 之后，故读到的仍是同一次
 *      提交的 messages，语义不变。
 *   3. `previousRouteSessionIdRef` 这一个 ref 虽属于会话生命周期,
 *      但唯一消费方是父组件清空 `manualAgentId` 的 effect（属设置域）,
 *      因此对应 effect 留在父组件,这里只暴露 ref。
 *
 * @see docs/architecture/chat-page-split-plan.md 域 A
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  createSessionsClient,
  type SessionMessageRatingRecord,
  type SessionMessageRatingValue,
} from '@openAwork/web-client';
import type { ChatMessage } from '../../../components/conversation-runtime/messages/support.js';
import { useWorkspace } from '../../../hooks/workspace/useWorkspace.js';
import { logger } from '../../../utils/log/logger.js';
import { subscribeCurrentSessionRefresh } from '../../../utils/session/session-list-events.js';
import { useSessionViewCache } from '../conversation/snapshot/use-session-view-cache.js';
import {
  useSessionViewGuard,
  type SessionViewGuardReturn,
} from '../conversation/snapshot/use-session-view-guard.js';

export interface UseChatSessionLifecycleOptions {
  /** 路由参数中的 sessionId（来自 react-router）。 */
  routeSessionId: string | undefined;
  /** 网关地址（用于 sessions client）。 */
  gatewayUrl: string;
  /** 当前用户访问令牌；为 null 时跳过远程调用。 */
  token: string | null;
  /** 单页可见消息条数的初始值。 */
  defaultVisibleMessageCount: number;
}

/**
 * 内容归属未确认时对外返回的空数组（模块级常量，保证引用稳定）。
 *
 * 必须是常量而不是每次 `[]`：`messages` 是几十个 `useMemo` / `useEffect` 的依赖，
 * 每次渲染都换新引用会把整条渲染链的 memo 全部击穿。
 */
const EMPTY_MESSAGES: ChatMessage[] = [];

export interface ChatSessionLifecycle {
  // ─── 主要 state ───────────────────────────────────────────────────────
  currentSessionId: string | null;
  setCurrentSessionId: React.Dispatch<React.SetStateAction<string | null>>;
  /**
   * 当前会话**可渲染**的消息。
   *
   * 与 `messagesRef` 的区别：这里的值受「内容归属」约束 —— `messages` state 里
   * 装的还是上一个会话的内容时（切换用的 `startTransition` 尚未提交）返回空数组。
   *
   * 为什么需要这层：会话切换把「身份」与「内容」分派到了两条 lane ——
   * `setCurrentSessionId` 是紧急更新（立刻提交），`setMessages` 在
   * `useTransition` 里（可延迟、可被高优先级更新反复打断）。两者之间的窗口里
   * `currentSessionId` 已是新会话而 `messages` 还是旧会话的，直接渲染就会
   * 「切到 B 却显示 A 的转录」。归属标记把这段窗口显式表达出来，由渲染层挡住。
   */
  messages: ChatMessage[];
  setMessages: React.Dispatch<React.SetStateAction<ChatMessage[]>>;
  /**
   * `messages` state（**原始**值）当前实际归属的会话 id。
   *
   * 必须与写入消息的那次提交**同批**更新（放进同一个 transition），否则又会
   * 出现「身份先到、内容后到」的同款错配。`null` 表示没有归属会话（欢迎页）。
   */
  messagesOwnerSessionId: string | null;
  setMessagesOwnerSessionId: React.Dispatch<React.SetStateAction<string | null>>;
  /**
   * `messages` 的内容是否已确认属于 `currentSessionId`。
   *
   * 消费方：渲染层据此隐藏「非本会话」的转录与实时气泡；切换骨架屏据此提前显形，
   * 让这段窗口看起来是「正在加载」而不是「切了但没反应」。
   */
  isMessagesOwnerResolved: boolean;
  /**
   * 归属的 ref 镜像（**只在 state 提交后**同步）。
   *
   * `runChatSessionSwitchEffect` 用它回答「我手上这份 messages 到底属于谁」，
   * 从而拒绝把 A 的内容写进 B 的视图缓存槽。刻意不做成立即写入的 ref：那样它会
   * 比 state 早一拍，恰好把要拦的错配又放行。
   */
  messagesOwnerSessionIdRef: React.MutableRefObject<string | null>;
  messageRatings: Record<string, SessionMessageRatingRecord>;
  setMessageRatings: React.Dispatch<
    React.SetStateAction<Record<string, SessionMessageRatingRecord>>
  >;
  sessionReloadNonce: number;
  setSessionReloadNonce: React.Dispatch<React.SetStateAction<number>>;
  hasPendingFollowContent: boolean;
  setHasPendingFollowContent: React.Dispatch<React.SetStateAction<boolean>>;
  isSessionLoading: boolean;
  setIsSessionLoading: React.Dispatch<React.SetStateAction<boolean>>;
  /**
   * 会话切换命中视图缓存后、「最新快照尚未返回」的窗口。
   *
   * 与 `isSessionLoading` 严格区分：此期间缓存消息已经渲染（不是加载中），只是内容
   * 可能已过期。UI 用它显式告知「正在获取最新内容」，而不是留白或骨架屏。
   */
  isSnapshotSyncPending: boolean;
  setIsSnapshotSyncPending: React.Dispatch<React.SetStateAction<boolean>>;
  /**
   * 快照并入后新增、但当时不在底部而未被看到的消息条数。
   *
   * 0 表示无待看新内容。用户滚回底部（或点击底部的「N 条新消息」入口）后清零。
   */
  pendingSnapshotNewMessageCount: number;
  setPendingSnapshotNewMessageCount: React.Dispatch<React.SetStateAction<number>>;
  visibleMessageCount: number;
  setVisibleMessageCount: React.Dispatch<React.SetStateAction<number>>;
  serverTotalTurnCount: number | null;
  setServerTotalTurnCount: React.Dispatch<React.SetStateAction<number | null>>;

  // ─── refs (会话视图簿记) ─────────────────────────────────────────────
  /** effect 期同步镜像 messages,供流式回调零订阅读取最新值。 */
  messagesRef: React.MutableRefObject<ChatMessage[]>;
  /** 当前活跃会话 id 的 ref 镜像（被流式回调用作"是否是我的请求"判断）。 */
  activeSessionRef: React.MutableRefObject<string | null>;
  /** 已加载快照对应的会话 id（用于检测软重载分支）。 */
  currentLoadedSessionIdRef: React.MutableRefObject<string | null>;
  /** 单调递增的会话视图 epoch — 切换会话或重激活时 +1。 */
  sessionViewEpochRef: React.MutableRefObject<number>;
  /** 当前会话视图（{ epoch, sessionId }）的 ref 视图。 */
  currentSessionViewRef: React.MutableRefObject<{
    epoch: number;
    sessionId: string | null;
  }>;
  /** 等待 bootstrap 完成的会话 id（ensureSession / branch import 创建后置位）。 */
  pendingBootstrapSessionRef: React.MutableRefObject<string | null>;
  /** 上一轮路由 sessionId,用于检测路由切换并清空设置域状态。 */
  previousRouteSessionIdRef: React.MutableRefObject<string | null>;
  /** 会话切换时延迟 normalize 大快照的定时器 handle。 */
  pendingSessionNormalizeTimeoutRef: React.MutableRefObject<number | null>;

  // ─── 嵌入依赖 hook 的返回 ───────────────────────────────────────────
  /** workspace 信息（按当前会话派生）。 */
  workspace: ReturnType<typeof useWorkspace>;
  /** 会话视图缓存（切换会话时保留消息 + scrollTop + 流式快照）。 */
  sessionViewCache: ReturnType<typeof useSessionViewCache>;
  /** 视图守卫：activate / isCurrent* 系列回调。 */
  activateSessionView: SessionViewGuardReturn['activateSessionView'];
  isCurrentSessionView: SessionViewGuardReturn['isCurrentSessionView'];
  isCurrentSessionRequest: SessionViewGuardReturn['isCurrentSessionRequest'];

  // ─── 派生回调 ──────────────────────────────────────────────────────
  /**
   * 切换 / 取消助手消息的评分。重复同 rating → 删除；不同 rating → 覆盖。
   * 仅在 `currentSessionId` 与 `token` 都存在且消息为 assistant 时生效。
   */
  handleToggleMessageRating: (
    message: ChatMessage,
    rating: SessionMessageRatingValue,
  ) => Promise<void>;
}

export function useChatSessionLifecycle(
  options: UseChatSessionLifecycleOptions,
): ChatSessionLifecycle {
  const { routeSessionId, gatewayUrl, token, defaultVisibleMessageCount } = options;

  // ── 主要 state ────────────────────────────────────────────────────────
  const [currentSessionId, setCurrentSessionId] = useState<string | null>(routeSessionId ?? null);
  const [rawMessages, setMessages] = useState<ChatMessage[]>([]);
  /**
   * `rawMessages` 当前实际归属的会话 id。
   *
   * 初始值与 `currentSessionId` 一致：首次挂载时没有任何内容，把归属直接认成
   * 目标会话是安全的（空数组对任何会话都成立），也让「刚打开 /chat/:id」这一帧
   * 不会被误判成「内容未就绪」而闪骨架。
   */
  const [messagesOwnerSessionId, setMessagesOwnerSessionId] = useState<string | null>(
    routeSessionId ?? null,
  );
  const [messageRatings, setMessageRatings] = useState<Record<string, SessionMessageRatingRecord>>(
    {},
  );
  const [sessionReloadNonce, setSessionReloadNonce] = useState(0);
  const [hasPendingFollowContent, setHasPendingFollowContent] = useState(false);
  const [isSessionLoading, setIsSessionLoading] = useState(false);
  const [isSnapshotSyncPending, setIsSnapshotSyncPending] = useState(false);
  const [pendingSnapshotNewMessageCount, setPendingSnapshotNewMessageCount] = useState(0);
  const [visibleMessageCount, setVisibleMessageCount] = useState(defaultVisibleMessageCount);
  const [serverTotalTurnCount, setServerTotalTurnCount] = useState<number | null>(null);

  // ── refs ──────────────────────────────────────────────────────────────
  const messagesRef = useRef<ChatMessage[]>([]);
  /**
   * 归属的 ref 镜像。
   *
   * **只在 `messagesOwnerSessionId` 提交后同步**（见下方 effect），绝不在 setter 里
   * 提前写：`runChatSessionSwitchEffect` 用它判断「我手上这份 messages 属于谁」，
   * 提前一拍会让它把「即将属于 B」误读成「已经属于 B」，恰好放过要拦的缓存污染。
   */
  const messagesOwnerSessionIdRef = useRef<string | null>(routeSessionId ?? null);

  const activeSessionRef = useRef<string | null>(routeSessionId ?? null);
  const currentLoadedSessionIdRef = useRef<string | null>(currentSessionId);
  const sessionViewEpochRef = useRef(0);
  const currentSessionViewRef = useRef<{
    epoch: number;
    sessionId: string | null;
  }>({
    epoch: 0,
    sessionId: routeSessionId ?? null,
  });
  const pendingBootstrapSessionRef = useRef<string | null>(null);
  const previousRouteSessionIdRef = useRef<string | null>(routeSessionId ?? null);
  const pendingSessionNormalizeTimeoutRef = useRef<number | null>(null);

  // ── 嵌入依赖 hook ─────────────────────────────────────────────────────
  const workspace = useWorkspace(currentSessionId);
  const sessionViewCache = useSessionViewCache();
  const { activateSessionView, isCurrentSessionView, isCurrentSessionRequest } =
    useSessionViewGuard({
      activeSessionRef,
      sessionViewEpochRef,
      currentSessionViewRef,
    });

  // ── 同步 ref 镜像 ─────────────────────────────────────────────────────
  // `messages` 的 ref 镜像下沉到 effect 期：原先的渲染期同步赋值属于
  // "渲染期写 ref"，会让 React Compiler 放弃本 hook 的全部 memoization。
  // 唯一读取点是父组件的会话切换 effect（`run-chat-session-switch-effect.ts`
  // 的 `messagesRef.current`）——它同样是 effect，且注册顺序在本 hook 之后，
  // 因此本 effect 先于它执行，两者读到的是同一次提交的 `messages`，行为等价。
  useEffect(() => {
    messagesRef.current = rawMessages;
  }, [rawMessages]);

  // 归属 ref 镜像：与 state 同一次提交后落地，因此永远落后或等于 state。
  useEffect(() => {
    messagesOwnerSessionIdRef.current = messagesOwnerSessionId;
  }, [messagesOwnerSessionId]);

  // 路由 / 当前 sessionId 变化时把 active/loaded ref 重新指向。
  // 父组件的会话切换大 effect 也会写这两个 ref,但那是切换流程的中间态;
  // 这里负责"提交后"的稳态镜像。`lastParentTaskSyncMarkerRef` 不在
  // 本 hook 范围（属任务同步域）,所以由父组件自行维护。
  //
  // **只跟 `currentSessionId`，绝不跟 `routeSessionId`**：路由先变、
  // `setCurrentSessionId` 后提交，中间那一个 commit 里若把 `activeSessionRef`
  // 提前指向新路由，`runChatSessionSwitchEffect` 里所有「还是不是同一个会话」的
  // 判据都会读到目标会话 id（`shouldPreserveActiveLocalStream` /
  // `shouldPreserveFreshBootstrapStream` 的 `loadedSessionId ?? activeSessionId`
  // 兜底），退化成「只要在流式中就保留」——真切到另一个会话时整段重置被跳过，
  // 页面停在旧会话且**不会自愈**（effect 依赖不变，不重跑）。
  // `activeSessionRef` 的语义是「本端正在接收事件的会话」，它只能跟随**已提交**的
  // `currentSessionId`。
  useEffect(() => {
    activeSessionRef.current = currentSessionId;
    currentLoadedSessionIdRef.current = currentSessionId;
  }, [currentSessionId]);

  // ── 监听外部触发的当前会话刷新 ──────────────────────────────────────
  // 当其他视图（侧栏 / 任务面板等）通过 sessionListEvents 触发刷新当前
  // 会话时,bump nonce 让 ChatPage 的 effect 链重新拉一次快照。
  useEffect(() => {
    return subscribeCurrentSessionRefresh((targetSessionId) => {
      if (targetSessionId === activeSessionRef.current) {
        setSessionReloadNonce((value) => value + 1);
      }
    });
  }, []);

  // ── 派生：内容归属 ───────────────────────────────────────────────────
  //
  // 归属未确认（切换的 transition 还没提交）时对外只暴露空数组：这段时间里
  // `rawMessages` 装的仍是上一个会话的转录，任何消费方（渲染、搜索、右栏）
  // 拿到的都必须是「新会话还没有内容」，而不是旧会话的内容。
  // `rawMessages` 与 `messagesRef` 保持原样，供缓存保存与流式回调使用。
  const isMessagesOwnerResolved = messagesOwnerSessionId === currentSessionId;
  const messages = isMessagesOwnerResolved ? rawMessages : EMPTY_MESSAGES;

  // ── 派生回调 ─────────────────────────────────────────────────────────
  const handleToggleMessageRating = useCallback(
    async (message: ChatMessage, rating: SessionMessageRatingValue) => {
      if (!token || !currentSessionId || message.role !== 'assistant' || !message.rawContent) {
        return;
      }

      const existingRating = messageRatings[message.id]?.rating;
      const sessionsClient = createSessionsClient(gatewayUrl);

      try {
        if (existingRating === rating) {
          await sessionsClient.deleteMessageRating(token, currentSessionId, message.id);
          setMessageRatings((previous) => {
            const next = { ...previous };
            delete next[message.id];
            return next;
          });
          return;
        }

        const nextRating = await sessionsClient.setMessageRating(
          token,
          currentSessionId,
          message.id,
          { rating },
        );
        setMessageRatings((previous) => ({
          ...previous,
          [message.id]: nextRating,
        }));
      } catch (error) {
        logger.error('message rating failed', error);
      }
    },
    [currentSessionId, gatewayUrl, messageRatings, token],
  );

  return {
    currentSessionId,
    setCurrentSessionId,
    messages,
    setMessages,
    messagesOwnerSessionId,
    setMessagesOwnerSessionId,
    isMessagesOwnerResolved,
    messagesOwnerSessionIdRef,
    messageRatings,
    setMessageRatings,
    sessionReloadNonce,
    setSessionReloadNonce,
    hasPendingFollowContent,
    setHasPendingFollowContent,
    isSessionLoading,
    setIsSessionLoading,
    isSnapshotSyncPending,
    setIsSnapshotSyncPending,
    pendingSnapshotNewMessageCount,
    setPendingSnapshotNewMessageCount,
    visibleMessageCount,
    setVisibleMessageCount,
    serverTotalTurnCount,
    setServerTotalTurnCount,

    messagesRef,
    activeSessionRef,
    currentLoadedSessionIdRef,
    sessionViewEpochRef,
    currentSessionViewRef,
    pendingBootstrapSessionRef,
    previousRouteSessionIdRef,
    pendingSessionNormalizeTimeoutRef,

    workspace,
    sessionViewCache,
    activateSessionView,
    isCurrentSessionView,
    isCurrentSessionRequest,

    handleToggleMessageRating,
  };
}
