import { useCallback, useEffect, useRef, useState } from 'react';
import type { RunEvent, UpstreamStreamSummary } from '@openAwork/shared';
import {
  createQuestionsClient,
  createTeamInboundClient,
  type InboundPayloadByType,
  type PendingPermissionRequest,
  type PendingQuestionRequest,
  type UserInputPayload,
} from '@openAwork/web-client';
import type {
  ChatMessage,
  ChatMessagePart,
  ReasoningEffort,
} from '../../../components/conversation-runtime/messages/support.js';
import type { SessionStateStatus } from '../../../components/conversation-runtime/session/session-runtime.js';
import type { ChatBackendUsageSnapshot } from '../../../components/conversation-runtime/stream/stream-usage.js';
import type { StreamingThinkingBlock } from '../../../components/conversation-runtime/stream/streaming-thinking.js';
import type { ChatSettingsProvider } from '../../../utils/chat/chat-session-defaults.js';
import { replyPermissionRequest } from '../../../utils/permission/permission-reply.js';
import { writeRefCurrent } from '../../../utils/ref/ref-current.js';
import { useLayerStore } from '../../../stores/team/team-events.js';
import { useMultiAttachStore } from '../../../stores/team/multi-attach-store.js';
import {
  formatGatewayStreamErrorMessage,
  useGatewayClient,
} from '../../../hooks/gateway/useGatewayClient.js';
import { isNonTerminalStreamErrorCode } from '../../../hooks/gateway/stream-error-classification.js';
import { resolveChatThinkingRequest } from '../../../utils/chat/resolve-chat-thinking-request.js';
import { useConversationStream } from '../../../components/conversation-runtime/stream/use-conversation-stream.js';
import { makeOrderedMessageId } from '../../../components/conversation-runtime/messages/ordered-id.js';
import { estimateTokenCount } from '../../../components/conversation-runtime/messages/support.js';
import {
  TEAM_CHILD_SESSION_REFRESH_DEBOUNCE_MS,
  toTeamRoleLayer,
} from './team-conversation-load-policy.js';
import type { TeamConversationState } from './team-conversation-state-contract.js';

export interface UseTeamConversationStreamingOptions {
  sessionId: string | null;
  token: string | null;
  gatewayUrl: string;
  enabled: boolean;
  enableWriters: boolean;
  effectiveAgentId?: string;
  roleLayer: string | null;
  providers: ChatSettingsProvider[];
  activeProviderId: string;
  activeModelId: string;
  thinkingEnabled: boolean;
  reasoningEffort: ReasoningEffort;
  multiAttachActive: boolean;
  sessionStateStatus: SessionStateStatus | null;
  /**
   * `/recovery` 是否回报了活跃流（`activeStream`）。
   *
   * 与 chat 的 attach 准入同口径：会话状态可能短暂读成 `paused` / `idle`（审批暂停、
   * 页面刷新后快照与运行线程的时序差），只要活跃流还在就应尝试 attach 重放当前轮。
   */
  recoveryActiveStreamPresent: boolean;
  childSessions: Array<{ id: string; role_layer?: string | null; messages: ChatMessage[] }>;
  setChildSessions: React.Dispatch<
    React.SetStateAction<Array<{ id: string; role_layer?: string | null; messages: ChatMessage[] }>>
  >;
  setMessages: React.Dispatch<React.SetStateAction<ChatMessage[]>>;
  setSessionStateStatus: React.Dispatch<React.SetStateAction<SessionStateStatus | null>>;
  setPendingPermissions: React.Dispatch<React.SetStateAction<PendingPermissionRequest[]>>;
  setPendingQuestions: React.Dispatch<React.SetStateAction<PendingQuestionRequest[]>>;
  setMultiAttachActive: React.Dispatch<React.SetStateAction<boolean>>;
  setStreaming: React.Dispatch<React.SetStateAction<boolean>>;
  setStoppingStream: React.Dispatch<React.SetStateAction<boolean>>;
  setStreamBuffer: React.Dispatch<React.SetStateAction<string>>;
  setStreamThinkingBuffer: React.Dispatch<React.SetStateAction<string>>;
  setStreamThinkingBlocks: React.Dispatch<React.SetStateAction<StreamingThinkingBlock[]>>;
  setStreamingSegments: React.Dispatch<React.SetStateAction<ChatMessagePart[]>>;
  setReportedStreamUsage: React.Dispatch<React.SetStateAction<ChatBackendUsageSnapshot | null>>;
  setStreamError: React.Dispatch<React.SetStateAction<string | null>>;
  setActiveStreamStartedAt: React.Dispatch<React.SetStateAction<number | null>>;
  setActiveStreamFirstTokenLatencyMs: React.Dispatch<React.SetStateAction<number | null>>;
  setLatestUpstreamSummary: React.Dispatch<React.SetStateAction<UpstreamStreamSummary | null>>;
  streamingRef: React.MutableRefObject<boolean>;
  stoppingStreamRef: React.MutableRefObject<boolean>;
  currentAssistantStreamMessageIdRef: React.MutableRefObject<string | null>;
  /**
   * 已提交消息的读取器（读 ref，不是渲染期闭包）。
   *
   * 流层用它做两件事：① `tool_result` 判断该 `toolCallId` 是否已随某轮提交
   * （避免续跑时插占位段）；② attach 时反推「已提交到第几轮」，抑制重放。
   * 未提供时两条能力都退回既有行为（不抑制、插占位）。
   */
  getMessages?: () => ChatMessage[];
  reload: () => Promise<void>;
}

export interface UseTeamConversationStreamingResult {
  activeStreamClientRequestId: string | null;
  startStream: TeamConversationState['startStream'];
  stopStream: TeamConversationState['stopStream'];
  attachToSessionStream: TeamConversationState['attachToSessionStream'];
  submitInbound: TeamConversationState['submitInbound'];
  replyPermission: TeamConversationState['replyPermission'];
  replyQuestion: TeamConversationState['replyQuestion'];
}

/**
 * 流操作（停止流）的统一包装：成功 / 失败都返回 `T`（`onError` 的返回值即本函数返回值，
 * 用来保留原 catch 里的 `return false`），finally 跑清理。
 *
 * 必须留在模块级：React Compiler 1.0.0 不支持 `try/catch` 的 finally 子句，本 hook 这处 try
 * 会让整个 hook 脱靶（实测）。语义逐字照搬。
 */
async function runStreamActionOnce<T>(ctx: {
  onError: (error: unknown) => T;
  onFinally: () => void;
  run: () => Promise<T>;
}): Promise<T> {
  try {
    return await ctx.run();
  } catch (error) {
    return ctx.onError(error);
  } finally {
    ctx.onFinally();
  }
}

/**
 * 多路 SSE 上「会开启 / 推进流式渲染」的事件类型。
 *
 * `usage` / `done` / `error` / 权限与提问类事件都不算：它们不产生新的可见内容，
 * 却会把 UI 拖进「生成中」。只有真正携带 token 或工具分片的事件才把 streaming
 * 置为 true。
 */
const MULTI_ATTACH_CONTENT_EVENT_TYPES: ReadonlySet<string> = new Set([
  'text_delta',
  'thinking_start',
  'thinking_delta',
  'thinking_end',
  'tool_call_delta',
  'tool_progress',
  'tool_result',
]);

export function isMultiAttachContentEvent(event: RunEvent): boolean {
  return MULTI_ATTACH_CONTENT_EVENT_TYPES.has(event.type);
}

/**
 * 多路 SSE 上的「本轮已结束」事件。
 *
 * `error` 只有终态错误才算结束——流内非终态错误（名单见
 * `isNonTerminalStreamErrorCode`）表示这条流仍在继续，不能据此退出流式。
 */
export function isMultiAttachTerminalEvent(event: RunEvent): boolean {
  if (event.type === 'done') return true;
  return event.type === 'error' && !isNonTerminalStreamErrorCode(event.code);
}

export function useTeamConversationStreaming(
  options: UseTeamConversationStreamingOptions,
): UseTeamConversationStreamingResult {
  const {
    sessionId,
    token,
    gatewayUrl,
    enabled,
    enableWriters,
    effectiveAgentId,
    roleLayer,
    providers,
    activeProviderId,
    activeModelId,
    thinkingEnabled,
    reasoningEffort,
    multiAttachActive,
    sessionStateStatus,
    recoveryActiveStreamPresent,
    childSessions,
    setChildSessions,
    setMessages,
    getMessages,
    setSessionStateStatus,
    setPendingPermissions,
    setPendingQuestions,
    setMultiAttachActive,
    setStreaming,
    setStoppingStream,
    setStreamBuffer,
    setStreamThinkingBuffer,
    setStreamThinkingBlocks,
    setStreamingSegments,
    setReportedStreamUsage,
    setStreamError,
    setActiveStreamStartedAt,
    setActiveStreamFirstTokenLatencyMs,
    setLatestUpstreamSummary,
    streamingRef,
    stoppingStreamRef,
    currentAssistantStreamMessageIdRef,
    reload,
  } = options;

  const submitInbound = useCallback<TeamConversationState['submitInbound']>(
    async (messageType, payload, opts) => {
      if (!sessionId) {
        throw new Error('当前团队会话不存在，无法提交团队消息。');
      }
      if (!token) {
        throw new Error('未登录，无法提交团队消息。');
      }
      let resolvedPayload = payload;
      if (messageType === 'user_input' && roleLayer === 'reception') {
        const inboundPayload = payload as UserInputPayload;
        const activeProvider = providers.find((provider) => provider.id === activeProviderId);
        const activeModel = activeProvider?.defaultModels.find(
          (model) => model.id === activeModelId,
        );
        const resolvedThinkingRequest = resolveChatThinkingRequest({
          providerType: activeProvider?.type,
          modelId: activeModel?.id ?? activeModelId,
          declaredSupportsThinking: activeModel?.supportsThinking === true,
          thinkingEnabled,
          reasoningEffort,
        });
        resolvedPayload = {
          ...inboundPayload,
          ...(activeModelId ? { modelId: activeModelId } : {}),
          ...(activeProviderId ? { providerId: activeProviderId } : {}),
          ...(resolvedThinkingRequest.thinkingEnabled !== undefined
            ? { thinkingEnabled: resolvedThinkingRequest.thinkingEnabled }
            : {}),
          ...(resolvedThinkingRequest.reasoningEffort
            ? { reasoningEffort: resolvedThinkingRequest.reasoningEffort }
            : {}),
        } as InboundPayloadByType[typeof messageType];
      }
      const inboundClient = createTeamInboundClient(gatewayUrl);
      return inboundClient.submit(token, sessionId, {
        messageType,
        payload: resolvedPayload,
        clientIdempotencyKey: opts?.clientIdempotencyKey,
        expiresAt: opts?.expiresAt,
      });
    },
    [
      sessionId,
      token,
      gatewayUrl,
      roleLayer,
      providers,
      activeProviderId,
      activeModelId,
      thinkingEnabled,
      reasoningEffort,
    ],
  );

  // ─── v0.3 writers / stream consumer ───────────────────────────────
  const gatewayClient = useGatewayClient(token);
  // multiAttachActiveRef 是 ref 版本，供 callback 中同步读取。
  const multiAttachActiveRef = useRef(false);
  /**
   * `reload` 的 ref 镜像：multi-attach 的事件回调需要「终态后补一次快照合流」，
   * 而把 `reload` 放进那段 effect 的依赖数组会让 reload 每次换身份都重建 effect
   * （反注册 + 重注册 handler，中途的事件会被丢进 pending 队列）。ref 只被异步
   * 回调读取，effect 时序足够。
   */
  const reloadRef = useRef(reload);
  useEffect(() => {
    reloadRef.current = reload;
  }, [reload]);
  // 本轮请求开始时间：用 state 而非 ref —— 渲染期读 `ref.current` 会被编译器判为
  // "Cannot access refs during render" 并放弃优化整个 hook（实测）。startStream 里
  // 本来就会 setActiveStreamStartedAt 触发重渲染，因此 state 不会多一次提交。
  const [requestStartedAt, setRequestStartedAt] = useState(() => Date.now());
  const onChatOnlyEventRef = useRef<((event: RunEvent) => void) | undefined>(undefined);
  const requestModelLabelRef = useRef<string | undefined>(undefined);
  const requestProviderIdRef = useRef<string | undefined>(undefined);
  const requestAgentIdRef = useRef<string | undefined>(undefined);
  // Rid the gateway persists against for the current stream; stamped on each
  // locally committed round so snapshot reconciliation can match by identity.
  const streamClientRequestIdRef = useRef<string | null>(null);
  /**
   * 同一份 rid 的渲染态镜像：历史消息的过程段展开（`turnActive`）必须按「这条
   * 消息是否属于当前活跃请求」判定，不能拿全局 `visibleStreaming` 近似——那会把
   * 全部历史回合的过程段在发送瞬间一起展开，刷新回快照后又全部折回。
   */
  const [activeStreamClientRequestId, setActiveStreamClientRequestId] = useState<string | null>(
    null,
  );
  const setStreamRequestId = useCallback((requestId: string | null) => {
    writeRefCurrent(streamClientRequestIdRef, requestId);
    setActiveStreamClientRequestId(requestId);
  }, []);

  useEffect(() => {
    setStreamRequestId(null);
  }, [sessionId, setStreamRequestId]);

  const stream = useConversationStream(
    {
      currentAssistantStreamMessageIdRef,
      streamingRef,
      stoppingStreamRef,
      // 请求元信息按 ref 传入（惰性取最新值，避免在渲染期构造读 ref 的 getter）。
      streamClientRequestIdRef,
      requestProviderIdRef,
      requestModelLabelRef,
      requestAgentIdRef,
    },
    {
      setMessages,
      setStreaming,
      setStoppingStream,
      setStreamBuffer,
      setStreamThinkingBuffer,
      setStreamThinkingBlocks,
      setStreamingSegments,
      setReportedStreamUsage,
      setStreamError,
      setActiveStreamStartedAt,
      setActiveStreamFirstTokenLatencyMs,
      setLatestUpstreamSummary,
      setSessionStateStatus,
      setPendingPermissions,
    },
    {
      sessionId,
      requestStartedAt,
      // 已接线：`use-team-conversation-state` 把 messages 的 ref 读取器传进来。
      // 流层用它做两件事：① `tool_result` 判断该 `toolCallId` 是否已随某轮提交
      // （避免续跑时插占位段）；② attach 时反推「已提交到第几轮」，抑制重放。
      getMessages,
      onChatOnlyEvent: (event) => onChatOnlyEventRef.current?.(event),
      onStreamDone: () => {
        // 本轮已结算：清掉活跃请求 id，让历史消息的过程段按显示偏好重新折叠。
        setStreamRequestId(null);
        // Mirror finalized assistant message back through reload so the
        // gateway-persisted id replaces the locally generated message id
        // (keeps subsequent rounds aligned with backend state).
        void reload();
      },
      onStreamError: () => {
        setStreamRequestId(null);
        // streamError state is already set by the consumer; no-op here.
      },
    },
  );

  // multiAttachActiveRef 和 multiAttachActive 已在会话状态区域声明（使用前定义）。

  /**
   * `stream` 的 ref 镜像。
   *
   * `useConversationStream` 返回的是一组新的函数/对象字面量（该 hook 刻意不做手写
   * memo），因此把它放进「多路 SSE 注册」effect 的依赖数组会让 effect **每次渲染**
   * 都反注册再注册一次，而 cleanup 会把 `multiAttachActiveRef` 置回 false —— 一旦
   * 同一时刻 `streamingRef` 已为 true，重跑时的 `checkAndRegister` 就不会再把它置
   * 回 true，于是后续所有 multi-attach 事件都被「本地流式」守卫吞掉：终态事件永远
   * 到不了处理分支，streaming 卡死、composer 拒绝发送、消息只能刷新页面才出现。
   * 改用 ref 持有后，该 effect 只随会话 / 启用状态重建，事件处理点始终取最新实例。
   */
  const streamRef = useRef(stream);
  useEffect(() => {
    streamRef.current = stream;
  }, [stream]);

  // 去 useCallback 包装：编译器会对函数表达式自动 memoize（引用稳定性与手写等价），
  // 而这处手写 memo 的依赖与推断依赖不一致（多个 setter 被漏列），编译器会判
  // 「Existing memoization could not be preserved」放弃优化整个 hook（实测）。
  const startStream: TeamConversationState['startStream'] = async (text, opts) => {
    if (!enableWriters) {
      throw new Error('当前会话为只读模式，无法发送消息。');
    }
    if (!sessionId || !token) {
      throw new Error('当前团队会话或登录状态无效，无法开始对话。');
    }
    if (streamingRef.current) {
      // 已在流式生成中：明确抛错而非静默 return。早期实现这里直接 return，
      // 上层 handleComposerSubmit 已先清空输入框，导致这条消息被静默丢弃且
      // 无任何反馈。改为抛错让调用方据此保留输入框内容并提示用户。
      throw new Error('正在生成回复，请等待当前回复完成或点击停止后再发送。');
    }

    const trimmed = text.trim();
    if (!trimmed) return;

    onChatOnlyEventRef.current = opts?.onChatOnlyEvent;
    writeRefCurrent(requestProviderIdRef, activeProviderId || undefined);
    const activeProvider = providers.find((provider) => provider.id === activeProviderId);
    const activeModel = activeProvider?.defaultModels.find((model) => model.id === activeModelId);
    const resolvedThinkingRequest = resolveChatThinkingRequest({
      providerType: activeProvider?.type,
      modelId: activeModel?.id ?? activeModelId,
      declaredSupportsThinking: activeModel?.supportsThinking === true,
      thinkingEnabled,
      reasoningEffort,
    });
    const activeModelLabel = activeModel?.label;
    writeRefCurrent(requestModelLabelRef, activeModelLabel ?? activeModelId ?? undefined);
    writeRefCurrent(requestAgentIdRef, opts?.agentId || effectiveAgentId || undefined);
    setRequestStartedAt(Date.now());

    // Push the user message into the local list immediately for snappy UX.
    const userMessageId = makeOrderedMessageId();
    const userMessage: ChatMessage = {
      id: userMessageId,
      role: 'user',
      content: trimmed,
      createdAt: Date.now(),
      tokenEstimate: estimateTokenCount(trimmed),
    };
    setMessages((prev) => [...prev, userMessage]);
    // Pre-allocate the assistant streaming message id so the consumer can
    // accumulate segments under it before the gateway emits any event.
    writeRefCurrent(currentAssistantStreamMessageIdRef, makeOrderedMessageId());
    stream.resetRoundAccumulators();
    // Disable multi-attach handling during user-initiated stream — the
    // WS/SSE stream from startStream provides events directly.
    writeRefCurrent(multiAttachActiveRef, false);
    setMultiAttachActive(false);
    setStreaming(true);
    writeRefCurrent(streamingRef, true);
    setActiveStreamStartedAt(Date.now());
    setActiveStreamFirstTokenLatencyMs(null);
    setSessionStateStatus('running');

    gatewayClient.stream(sessionId, trimmed, {
      agentId: requestAgentIdRef.current,
      displayMessage: opts?.displayMessage,
      ...(opts?.inputParts ? { inputParts: opts.inputParts } : {}),
      model: activeModelId || 'default',
      providerId: activeProviderId || undefined,
      thinkingEnabled: resolvedThinkingRequest.thinkingEnabled,
      reasoningEffort: resolvedThinkingRequest.reasoningEffort,
      // team 端不传 dialogueMode / webSearchEnabled / yoloMode：这些是
      // chat-only 偏好，与 team 数据流无关。
      onDelta: () => {
        // useConversationStream consumes `text_delta` via onEvent; this
        // legacy hook is unused but required by the StreamCallbacks shape.
      },
      onEvent: (event) => {
        // GatewayStreamEvent === RunEvent for our purposes; cast through.
        stream.handleEvent(event as RunEvent);
      },
      onDone: () => {
        writeRefCurrent(streamingRef, false);
        setStreaming(false);
        setStoppingStream(false);
        setActiveStreamStartedAt(null);
        setStreamRequestId(null);
        // Re-enable multi-attach if it's still connected.
        // We do this synchronously in onDone (rather than relying on
        // checkAndRegister) to avoid a window where streamingRef is false
        // but multiAttachActiveRef is also false, which could let multi-attach
        // events leak into the old round's accumulator.
        if (sessionId) {
          const maStatus = useMultiAttachStore.getState().sessions.get(sessionId);
          if (maStatus?.state === 'connected') {
            writeRefCurrent(multiAttachActiveRef, true);
            setMultiAttachActive(true);
            writeRefCurrent(currentAssistantStreamMessageIdRef, makeOrderedMessageId());
            stream.resetRoundAccumulators();
            // **不置 streaming**：多路 SSE 连接是常驻的，连接本身不代表正在输出。
            // 置 true 会让快照 reload 被流式守卫丢弃、composer 一直拒绝发送；真正的
            // 流式由后续内容事件重新驱动（见 handleMultiAttachEvent 的注释）。
            writeRefCurrent(streamingRef, false);
            setStreaming(false);
          }
        }
        // Trigger reload (also called inside the consumer's onStreamDone).
      },
      onError: (code, message, technicalDetail) => {
        writeRefCurrent(streamingRef, false);
        setStreaming(false);
        setStoppingStream(false);
        setStreamRequestId(null);
        setStreamError(formatGatewayStreamErrorMessage(code, message, technicalDetail));
        // Re-enable multi-attach on error too, if still connected.
        if (sessionId) {
          const maStatus = useMultiAttachStore.getState().sessions.get(sessionId);
          if (maStatus?.state === 'connected') {
            writeRefCurrent(multiAttachActiveRef, true);
            setMultiAttachActive(true);
            writeRefCurrent(currentAssistantStreamMessageIdRef, makeOrderedMessageId());
            stream.resetRoundAccumulators();
            // **不置 streaming**：多路 SSE 连接是常驻的，连接本身不代表正在输出。
            // 置 true 会让快照 reload 被流式守卫丢弃、composer 一直拒绝发送；真正的
            // 流式由后续内容事件重新驱动（见 handleMultiAttachEvent 的注释）。
            writeRefCurrent(streamingRef, false);
            setStreaming(false);
          }
        }
      },
    });
    // `stream()` mints the rid synchronously; capture it before any event
    // arrives so both the intermediate and final commits carry it.
    setStreamRequestId(gatewayClient.getActiveStreamClientRequestId());
  };

  // 同上：去手写 memo 包装，交给编译器自动 memoize。
  const stopStream: TeamConversationState['stopStream'] = async () => {
    if (!enableWriters) return false;
    setStoppingStream(true);
    writeRefCurrent(stoppingStreamRef, true);
    // try/catch/finally 下沉到模块级 `runStreamActionOnce`（见其注释）。
    return runStreamActionOnce<boolean>({
      onError: (err) => {
        setStreamError(err instanceof Error ? err.message : 'stopStream failed');
        return false;
      },
      onFinally: () => {
        setStoppingStream(false);
        writeRefCurrent(stoppingStreamRef, false);
      },
      run: async () => {
        const ok = await gatewayClient.stopStream();
        if (ok) {
          // The stream's `done` event will reset state shortly; meanwhile mark
          // streaming false eagerly so the UI reflects the user's intent.
          writeRefCurrent(streamingRef, false);
          setStreaming(false);
          setStreamRequestId(null);
        }
        return ok;
      },
    });
  };

  // ─── attach to background stream ────────────────────────────────
  // reception session 走 inbound 路径后，后端通过 `runSessionInBackground`
  // 启动 LLM stream（direct 路径）或派发到子 session（orchestrate 路径）。
  // 对于 direct 路径，流式 token 通过 `publishSessionRunEvent` 发布到
  // session 级别事件总线，前端可通过 `/sessions/:id/stream/attach` SSE
  // 端点实时消费。本方法封装 attach 连接，将收到的 RunEvent 转发给
  // `useConversationStream.handleEvent`，实现与 `startStream` 相同的
  // 逐 token 流式渲染效果。
  const attachAttemptedSessionRef = useRef<string | null>(null);
  const attachRetryCountRef = useRef(0);
  const ATTACH_MAX_RETRIES = 3;

  // 去 useCallback 包装：编译器自动 memoize；手写 memo 漏列了多个 setter 依赖，会被判
  // 「Existing memoization could not be preserved」放弃优化整个 hook（实测）。
  const attachToSessionStream: TeamConversationState['attachToSessionStream'] = async () => {
    if (!sessionId || !token) {
      return false;
    }
    // 已在流式中（startStream 路径）不需要 attach。
    if (streamingRef.current) {
      return false;
    }
    // 同一 session 只尝试一次 attach，避免循环重试。
    // 但如果上次 attach 失败（attachAttemptedSessionRef 被重置为 null），
    // 允许重试，最多 ATTACH_MAX_RETRIES 次。
    if (attachAttemptedSessionRef.current === sessionId) {
      return false;
    }
    if (attachRetryCountRef.current >= ATTACH_MAX_RETRIES) {
      return false;
    }
    attachAttemptedSessionRef.current = sessionId;
    attachRetryCountRef.current += 1;

    // 预分配 assistant 流式消息 id，供 useConversationStream 累积 segments。
    writeRefCurrent(currentAssistantStreamMessageIdRef, makeOrderedMessageId());
    // attach 前先清掉上一轮的 rid，避免连接建立期间（新 rid 尚未回填）把旧请求
    // 对应的历史回合误判为活跃回合而展开。
    setStreamRequestId(null);
    setRequestStartedAt(Date.now());
    // attach 路径下 provider/model 未知（后端使用 session 默认配置），
    // 仅设置 agentId 以便流式消息能显示正确的角色身份。
    writeRefCurrent(requestProviderIdRef, activeProviderId || undefined);
    writeRefCurrent(requestModelLabelRef, activeModelId || undefined);
    writeRefCurrent(requestAgentIdRef, effectiveAgentId || undefined);
    // attach 重放的是**同一个 run** 的事件，`eventId`（`${runId}:evt:${seq}`）与
    // 之前完全相同 —— 必须保留幂等闸记录，否则重放的每个 chunk 都会被当成全新
    // 内容再累加一遍，同一条气泡里的正文成倍变长。
    //
    // 其余调用点（startStream / onDone / onError）保持默认清空：那是真正的下一
    // 回合，`runId` 已换，留着旧集合只会白白占内存。
    stream.resetRoundAccumulators({ preserveDeliveredEventIds: true });
    setStreaming(true);
    writeRefCurrent(streamingRef, true);
    setActiveStreamStartedAt(Date.now());
    setActiveStreamFirstTokenLatencyMs(null);
    setSessionStateStatus('running');

    const attachResult = await gatewayClient.attachToActiveStream(sessionId, {
      onDelta: () => {
        // useConversationStream consumes `text_delta` via onEvent; this
        // legacy hook is unused but required by the StreamCallbacks shape.
      },
      onEvent: (event) => {
        stream.handleEvent(event as RunEvent);
      },
      onDone: () => {
        writeRefCurrent(streamingRef, false);
        setStreaming(false);
        setStoppingStream(false);
        setActiveStreamStartedAt(null);
        setStreamRequestId(null);
        // Re-enable multi-attach if it's still connected (same as startStream's onDone).
        if (sessionId) {
          const maStatus = useMultiAttachStore.getState().sessions.get(sessionId);
          if (maStatus?.state === 'connected') {
            writeRefCurrent(multiAttachActiveRef, true);
            setMultiAttachActive(true);
            writeRefCurrent(currentAssistantStreamMessageIdRef, makeOrderedMessageId());
            stream.resetRoundAccumulators();
            // **不置 streaming**：多路 SSE 连接是常驻的，连接本身不代表正在输出。
            // 置 true 会让快照 reload 被流式守卫丢弃、composer 一直拒绝发送；真正的
            // 流式由后续内容事件重新驱动（见 handleMultiAttachEvent 的注释）。
            writeRefCurrent(streamingRef, false);
            setStreaming(false);
          }
        }
        // reload 已由 useConversationStream 的 onStreamDone 回调触发，
        // 这里不重复调用，避免冗余请求。
      },
      onError: (code, message, technicalDetail) => {
        writeRefCurrent(streamingRef, false);
        setStreaming(false);
        setStoppingStream(false);
        setActiveStreamStartedAt(null);
        setStreamRequestId(null);
        // Attach 失败不一定是错误——可能后端 direct 路径已完成或走了
        // orchestrate 路径（无活跃流）。仅在非"无活跃流"错误时提示。
        if (code !== 'NO_ACTIVE_STREAM' && code !== 'ATTACH_NO_ACTIVE_STREAM') {
          setStreamError(formatGatewayStreamErrorMessage(code, message, technicalDetail));
        }
        // Re-enable multi-attach on error too, if still connected.
        if (sessionId) {
          const maStatus = useMultiAttachStore.getState().sessions.get(sessionId);
          if (maStatus?.state === 'connected') {
            writeRefCurrent(multiAttachActiveRef, true);
            setMultiAttachActive(true);
            writeRefCurrent(currentAssistantStreamMessageIdRef, makeOrderedMessageId());
            stream.resetRoundAccumulators();
            // **不置 streaming**：多路 SSE 连接是常驻的，连接本身不代表正在输出。
            // 置 true 会让快照 reload 被流式守卫丢弃、composer 一直拒绝发送；真正的
            // 流式由后续内容事件重新驱动（见 handleMultiAttachEvent 的注释）。
            writeRefCurrent(streamingRef, false);
            setStreaming(false);
          }
        }
      },
    });
    // attach 成功：重置重试计数。
    if (attachResult.status === 'attached') {
      attachRetryCountRef.current = 0;
      setStreamRequestId(gatewayClient.getActiveStreamClientRequestId());
    }
    // attach 未成功（无活跃流等）：回滚 streaming 状态，避免 UI 卡在
    // "streaming" 模式。onError 回调已处理错误场景的清理。
    // 不回滚 sessionStateStatus——后端可能在短时间内将状态从 running 切到
    // 其它值，下一次 reload() 会同步真实状态。
    if (attachResult.status !== 'attached') {
      writeRefCurrent(streamingRef, false);
      setStreaming(false);
      setActiveStreamStartedAt(null);
      setStreamRequestId(null);
      // 重置 attach 标记：attach 失败可能是时序问题（后端流尚未注册），
      // 允许自动 attach effect 在下一次 reload 检测到 running 时重试。
      attachAttemptedSessionRef.current = null;
      // 触发 reload 同步真实 session 状态，避免 attach 失败后状态不一致。
      void reload();
    }
    return attachResult.status === 'attached';
  };

  // 当 sessionId 变化时重置 attach 尝试标记，允许新 session 重新 attach。
  useEffect(() => {
    if (
      attachAttemptedSessionRef.current !== null &&
      attachAttemptedSessionRef.current !== sessionId
    ) {
      attachAttemptedSessionRef.current = null;
      attachRetryCountRef.current = 0;
    }
  }, [sessionId]);

  // 会话确认回到 idle（上一轮收尾）后重置 attach 尝试标记：否则一次重连失败把重试
  // 预算耗尽后，下一次后台起轮 / 其它端起轮会被「已尝试过」永久挡住，只能整页刷新。
  useEffect(() => {
    if (sessionStateStatus !== 'idle') return;
    if (streamingRef.current) return;
    attachAttemptedSessionRef.current = null;
    attachRetryCountRef.current = 0;
  }, [sessionStateStatus, streamingRef]);

  // 自动 attach：会话 running（或存在恢复快照回报的活跃流）且未在本地流式中、尚未
  // 尝试过 attach 时自动发起，覆盖刷新页面 / 其它端起轮 / inbound 后台流场景。
  // **多路 SSE 活跃时跳过**：multi-attach 已提供实时流式，不需要单路 attach。
  useEffect(() => {
    if (!sessionId || !enabled || !enableWriters) return;
    if (sessionStateStatus !== 'running' && !recoveryActiveStreamPresent) return;
    if (streamingRef.current) return;
    if (attachAttemptedSessionRef.current === sessionId) return;
    if (multiAttachActive) return; // 多路 SSE 已接管，跳过单路 attach
    // 延迟 500ms 再尝试 attach——后端 runSessionInBackground 是 fire-and-forget，
    // 需要一点时间让活跃流注册到 session_run_events 总线。
    const timer = setTimeout(() => {
      void attachToSessionStream();
    }, 500);
    return () => clearTimeout(timer);
  }, [
    sessionId,
    enabled,
    enableWriters,
    sessionStateStatus,
    recoveryActiveStreamPresent,
    attachToSessionStream,
    multiAttachActive,
  ]);

  // ─── 多路 SSE 注册：把 stream.handleEvent 注册到 multi-attach store ──
  // 当 useMultiSessionAttach 为此 session 建立了 SSE 连接时，收到的
  // RunEvent 会通过 dispatchEvent 转发到这里注册的 handleEvent，实现
  // 非聚焦 session 的逐 token 流式渲染。
  // 只在 session 处于 running 状态、且没有本地 stream / 单路 attach 活跃时
  // 注册——避免与 startStream / attachToSessionStream 产生重复事件。
  useEffect(() => {
    if (!sessionId || !enabled) return undefined;

    // Check if multi-attach is connected for this session
    const checkAndRegister = () => {
      const status = useMultiAttachStore.getState().sessions.get(sessionId);
      const isAttached = status?.state === 'connected';

      if (isAttached && !streamingRef.current && !multiAttachActiveRef.current) {
        // Multi-attach is active and we're not locally streaming — register
        writeRefCurrent(multiAttachActiveRef, true);
        setMultiAttachActive(true);
        // Pre-allocate assistant stream message id for accumulation
        if (!currentAssistantStreamMessageIdRef.current) {
          writeRefCurrent(currentAssistantStreamMessageIdRef, makeOrderedMessageId());
        }
        streamRef.current.resetRoundAccumulators();
        // **刻意不在这里 setStreaming(true)**：多路 SSE 连接是常驻的（服务端只在
        // 连接建立的那一刻判定一次「有无活跃流」，之后不会因为流结束而关闭连接），
        // 所以「连接存在」不等于「正在输出」。早前把 connected 直接当作流式，导致
        // streaming 永久为 true：composer 一直提示「正在生成回复」并拒绝发送，同时
        // 快照 reload 被流式守卫丢弃，最终回复只能靠刷新页面才出现。
        // 现在 streaming 由真实事件驱动，见 handleMultiAttachEvent。
      } else if (!isAttached && multiAttachActiveRef.current) {
        // Multi-attach disconnected — unregister
        writeRefCurrent(multiAttachActiveRef, false);
        setMultiAttachActive(false);
        if (streamingRef.current) {
          writeRefCurrent(streamingRef, false);
          setStreaming(false);
          setActiveStreamStartedAt(null);
        }
        setStreamRequestId(null);
      }
    };

    checkAndRegister();

    // Subscribe to multi-attach store changes
    const unsubMultiAttach = useMultiAttachStore.subscribe(checkAndRegister);

    // Register handleEvent callback
    const handleMultiAttachEvent = (
      event: RunEvent,
      meta: { rowId: number; clientRequestId?: string },
    ) => {
      // Skip if we're locally streaming via startStream (user-initiated)
      // but NOT if we're streaming via multi-attach itself.
      if (streamingRef.current && !multiAttachActiveRef.current) return;
      const multiAttachRid = meta.clientRequestId?.trim();
      if (multiAttachRid) {
        setStreamRequestId(multiAttachRid);
      }

      // 只有真实内容事件才把 UI 切进「流式生成中」（多路 SSE 的连接是常驻的，
      // 连接本身不代表正在输出，见 checkAndRegister 的注释）。
      if (!streamingRef.current && isMultiAttachContentEvent(event)) {
        writeRefCurrent(currentAssistantStreamMessageIdRef, makeOrderedMessageId());
        streamRef.current.resetRoundAccumulators();
        setStreaming(true);
        writeRefCurrent(streamingRef, true);
        setActiveStreamStartedAt(Date.now());
        setActiveStreamFirstTokenLatencyMs(null);
        setStreamRequestId(multiAttachRid ?? null);
      }

      streamRef.current.handleEvent(event);

      // 终态事件一到就退出流式：本轮已经结束（多路 SSE 连接不关闭，继续承接同一
      // 会话的下一轮）。退出后立刻补一次快照合流，把服务端持久化的最终消息拉回列表
      // ——否则「流结束但 streaming 仍为 true」会让这条回复永远不渲染、composer 也
      // 一直拒绝发送，用户只能刷新页面。
      if (isMultiAttachTerminalEvent(event)) {
        writeRefCurrent(streamingRef, false);
        setStreaming(false);
        setStoppingStream(false);
        setActiveStreamStartedAt(null);
        setStreamRequestId(null);
        void reloadRef.current();
      }
    };

    const unregisterHandler = useMultiAttachStore
      .getState()
      .registerHandler(sessionId, handleMultiAttachEvent);

    return () => {
      unsubMultiAttach();
      unregisterHandler();
      writeRefCurrent(multiAttachActiveRef, false);
      setMultiAttachActive(false);
    };
  }, [
    sessionId,
    enabled,
    streamingRef,
    currentAssistantStreamMessageIdRef,
    setStreaming,
    setStoppingStream,
    setActiveStreamStartedAt,
    setActiveStreamFirstTokenLatencyMs,
    setStreamRequestId,
  ]);

  // ─── 子 session 流式：为 childSessions 里的每个子 session 注册 handler ──
  // multi-attach SSE 会为所有 running session 建立连接并接收 RunEvent，
  // 但默认只有当前聚焦 session 注册了 handler。子 session 的流式 token 事件会被
  // multi-attach-store 接收但无 handler 消费，被丢弃。
  //
  // 三条口径（改这里之前先读完）：
  //   1. **不做层级白名单**。子会话的 role_layer 取值是 `user / reception / pm1 /
  //      pm2 / executor / tester / reviewer`，历史实现只放行 pm1/pm2/executor/reviewer，
  //      于是 tester 层与 user 层的实时输出会被静默丢弃。`childSessions` 本身已经
  //      只含子会话（不含当前会话），不需要再按层级筛一遍。
  //   2. **text_delta 逐 token 累积**（唯一在客户端本地合并的事件类型），
  //      其余事件不在这里拼装 —— 它们的正文只有快照里才有。
  //   3. **终态必须清理流式占位**。历史实现只处理 text_delta，`done` 被直接丢掉，
  //      于是流结束后那条 `streaming:<id>` 消息永远留在卡片里，卡片一直显示
  //      「正在生成」+ 半截文本，直到某次快照覆盖它。
  const childStreamBuffersRef = useRef<Map<string, string>>(new Map());
  const childRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** 最新一份 childSessions —— handler 注册只跟签名变，但遍历时要用最新数据。 */
  const childSessionsRef = useRef(childSessions);
  useEffect(() => {
    childSessionsRef.current = childSessions;
  }, [childSessions]);

  // id + 层级的签名：层级的首次快照可能是 null（metadata 晚于 sessions 行落库），
  // 只按 id 判定会让 handler 集合一直停在旧值上。
  const childSessionSignature = childSessions
    .map((child) => `${child.id}:${child.role_layer ?? ''}`)
    .join(',');

  useEffect(() => {
    const children = childSessionsRef.current;
    if (children.length === 0) return undefined;

    /**
     * 合并刷新：工具调用 / 工具结果 / 进度都不在客户端重建，只标脏。
     * 逐条 reload 会把 `/recovery` 打成热点，完全不刷新又会让卡片停在旧内容上 ——
     * 所以按 `TEAM_CHILD_SESSION_REFRESH_DEBOUNCE_MS` 窗口合并成一次快照拉取。
     */
    const scheduleChildRefresh = () => {
      if (childRefreshTimerRef.current) return;
      childRefreshTimerRef.current = setTimeout(() => {
        childRefreshTimerRef.current = null;
        void reloadRef.current();
      }, TEAM_CHILD_SESSION_REFRESH_DEBOUNCE_MS);
    };

    const unregisters: Array<() => void> = [];

    for (const child of children) {
      const childSessionId = child.id;
      const streamingMsgId = `streaming:${childSessionId}`;

      const handleChildEvent = (
        event: RunEvent,
        meta: { rowId: number; clientRequestId?: string },
      ) => {
        if (event.type === 'text_delta' && typeof event.delta === 'string') {
          // 累积流式文本到 per-child buffer
          const buffers = childStreamBuffersRef.current;
          const current = buffers.get(childSessionId) ?? '';
          buffers.set(childSessionId, current + event.delta);
          const buffer = buffers.get(childSessionId) ?? '';
          const childRequestId = meta.clientRequestId?.trim() || undefined;

          // 更新 childSessions：在对应子 session 的 messages 末尾
          // 追加或更新一条流式 assistant 消息
          setChildSessions((prev) =>
            prev.map((cs) => {
              if (cs.id !== childSessionId) return cs;
              const existingMessages = cs.messages ?? [];
              // 检查最后一条消息是否是我们的流式消息
              const lastMsg = existingMessages[existingMessages.length - 1];
              if (lastMsg && lastMsg.id === streamingMsgId) {
                // 更新已有的流式消息
                const updatedMessages = [...existingMessages];
                updatedMessages[updatedMessages.length - 1] = {
                  ...lastMsg,
                  content: buffer,
                  status: 'streaming',
                  ...(childRequestId ? { clientRequestId: childRequestId } : {}),
                };
                return { ...cs, messages: updatedMessages };
              }
              // 追加新的流式消息
              return {
                ...cs,
                messages: [
                  ...existingMessages,
                  {
                    id: streamingMsgId,
                    role: 'assistant' as const,
                    content: buffer,
                    ...(childRequestId ? { clientRequestId: childRequestId } : {}),
                    createdAt: Date.now(),
                    status: 'streaming',
                  } as ChatMessage,
                ],
              };
            }),
          );
          return;
        }

        // 本轮已结束：先本地摘掉流式占位（卡片立刻停止「正在生成」），
        // 再拉一次权威快照，让正式消息与终态标识补上来。
        // `isMultiAttachTerminalEvent` 已排除流内非终态错误，语义与主会话一致。
        if (isMultiAttachTerminalEvent(event)) {
          childStreamBuffersRef.current.delete(childSessionId);
          setChildSessions((prev) =>
            prev.map((cs) =>
              cs.id === childSessionId
                ? { ...cs, messages: cs.messages.filter((m) => m.id !== streamingMsgId) }
                : cs,
            ),
          );
          scheduleChildRefresh();
          return;
        }

        // 其他内容事件（工具调用 / 工具结果 / 进度）：卡片要跟着走。
        if (isMultiAttachContentEvent(event)) {
          scheduleChildRefresh();
        }
      };

      const unregister = useMultiAttachStore
        .getState()
        .registerHandler(childSessionId, handleChildEvent);
      unregisters.push(unregister);
    }

    return () => {
      for (const unregister of unregisters) {
        unregister();
      }
    };
    // `childSessions` 每次快照都是新数组，直接入依赖会不停重建 handler。这里只依赖
    // id + 层级的签名，遍历取 ref 里的最新值。
    //
    // ⚠️ 合并刷新的计时器**不在这里清**：子会话集合变化会重建本 effect，顺手清掉
    // 待触发的刷新等于把那一次（可能正是「子会话刚跑完」的那一次）丢掉。
    // 它的生命周期跟组件绑定，见下面的卸载清理。
  }, [childSessionSignature, setChildSessions]);

  // 卸载即收口：丢掉未触发的合并刷新与残留的流式缓冲。
  useEffect(
    () => () => {
      if (childRefreshTimerRef.current) {
        clearTimeout(childRefreshTimerRef.current);
        childRefreshTimerRef.current = null;
      }
      childStreamBuffersRef.current.clear();
    },
    [],
  );

  // 同上：去手写 memo 包装。
  const replyPermission: TeamConversationState['replyPermission'] = async (
    requestId,
    decision,
    options,
  ) => {
    if (!sessionId || !token) {
      throw new Error('当前团队会话或登录状态无效，无法处理权限请求。');
    }
    const targetSessionId = options?.targetSessionId ?? sessionId;
    await replyPermissionRequest({
      gatewayUrl,
      requestId,
      decision,
      ...(options?.alwaysOverride ? { alwaysOverride: options.alwaysOverride } : {}),
      ...(options?.feedback ? { feedback: options.feedback } : {}),
      sessionId: targetSessionId,
      token,
    });
    if (decision !== 'reject' && targetSessionId === sessionId) {
      attachAttemptedSessionRef.current = null;
      attachRetryCountRef.current = 0;
      setSessionStateStatus('running');
      void reload();
    } else if (decision !== 'reject') {
      const layerStore = useLayerStore.getState();
      const existingNode = layerStore.nodes.get(targetSessionId);
      if (existingNode) {
        layerStore.updateNodeState(targetSessionId, 'running');
      } else {
        const childSession = childSessions.find((child) => child.id === targetSessionId);
        const childRoleLayer = toTeamRoleLayer(childSession?.role_layer);
        if (childRoleLayer) {
          layerStore.addNode({
            sessionId: targetSessionId,
            roleLayer: childRoleLayer,
            parentSessionId: sessionId,
            state: 'running',
          });
        }
      }
      void reload();
    }
    // Optimistically remove from pending list; the permission_replied event
    // will also clear on receipt.
    setPendingPermissions((prev) => prev.filter((p) => p.requestId !== requestId));
  };

  // 同上：去手写 memo 包装。
  const replyQuestion: TeamConversationState['replyQuestion'] = async (
    requestId,
    status,
    answers,
    options,
  ) => {
    if (!sessionId || !token) {
      throw new Error('当前团队会话或登录状态无效，无法处理提问请求。');
    }
    await createQuestionsClient(gatewayUrl).reply(token, options?.targetSessionId ?? sessionId, {
      requestId,
      status,
      ...(answers ? { answers } : {}),
    });
    setPendingQuestions((prev) => prev.filter((q) => q.requestId !== requestId));
  };

  return {
    activeStreamClientRequestId,
    startStream,
    stopStream,
    attachToSessionStream,
    submitInbound,
    replyPermission,
    replyQuestion,
  };
}
