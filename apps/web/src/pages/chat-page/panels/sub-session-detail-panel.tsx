import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createSessionsClient } from '@openAwork/web-client';
import { isImeComposingKeyboardEvent } from '@openAwork/shared-ui';
import {
  ChatMessageGroupList,
  type ChatProviderDescriptor,
  type ChatRenderEntry,
  type ChatRenderGroup,
} from '../../../components/chat/message/chat-message-group-list.js';
import { formatReasoningEffortLabel } from '../../../components/chat/composer/reasoning-effort-label.js';
import { useScrollManager } from '../../../components/conversation-runtime/scroll/use-scroll-manager.js';
import {
  formatGatewayStreamErrorMessage,
  useGatewayClient,
} from '../../../hooks/gateway/useGatewayClient.js';
import {
  renderChatMessageContentWithOptions,
  renderStreamingChatMessageContentWithOptions,
} from '../../../components/chat/session/ChatPageSections.js';
import {
  createAssistantTraceContent,
  estimateTokenCount,
  hasActivePendingPermissionRequest,
  type AssistantTraceToolCall,
  type ChatMessage,
  type ReasoningEffort,
} from '../../../components/conversation-runtime/messages/support.js';
import { useSubSessionDetail } from '../hooks/use-sub-session-detail.js';
import { mergeOptimisticUserMessage } from './sub-session-message-state.js';
import { SubSessionFailureBanner } from './SubSessionFailureBanner.js';
import { aggregateSubAgentTask, resolveSubAgentRunStatus } from './sub-agent-status.js';
import type { TaskToolRuntimeLookup } from '../conversation/render/task-tool-runtime.js';
import {
  requestCurrentSessionRefresh,
  requestSessionListRefresh,
} from '../../../utils/session/session-list-events.js';

type CancelableSessionsClient = ReturnType<typeof createSessionsClient> & {
  cancelTask: (
    token: string,
    sessionId: string,
    taskId: string,
  ) => Promise<{ cancelled: boolean; stopped: boolean }>;
};

function formatTaskStatus(status: string | undefined): string {
  if (status === 'running') return '运行中';
  if (status === 'completed') return '已完成';
  if (status === 'failed') return '失败';
  if (status === 'cancelled') return '已取消';
  if (status === 'ended') return '已结束';
  return '待执行';
}

function getTaskStatusStyle(status: string | undefined): React.CSSProperties {
  if (status === 'running') {
    return {
      background: 'color-mix(in oklch, var(--accent) 16%, var(--bg-overlay))',
      border: '1px solid color-mix(in oklch, var(--accent) 40%, var(--border-subtle))',
      color: 'var(--accent)',
    };
  }

  if (status === 'completed') {
    return {
      background: 'color-mix(in srgb, var(--success) 12%, var(--bg-overlay))',
      border: '1px solid color-mix(in srgb, var(--success) 34%, var(--border-subtle))',
      color: 'var(--success)',
    };
  }

  if (status === 'failed' || status === 'cancelled') {
    return {
      background: 'color-mix(in srgb, var(--danger) 10%, var(--bg-overlay))',
      border: '1px solid color-mix(in srgb, var(--danger) 30%, var(--border-subtle))',
      color: 'var(--danger)',
    };
  }

  if (status === 'ended') {
    return {
      background: 'var(--bg-overlay)',
      border: '1px solid var(--border-subtle)',
      color: 'var(--fg-muted)',
    };
  }

  return {
    background: 'color-mix(in srgb, var(--warning) 10%, var(--bg-overlay))',
    border: '1px solid color-mix(in srgb, var(--warning) 28%, var(--border-subtle))',
    color: 'var(--warning)',
  };
}

function compactSessionId(sessionId: string): string {
  return `${sessionId.slice(0, 8)}…${sessionId.slice(-4)}`;
}

const REASONING_EFFORT_SET: ReadonlySet<string> = new Set<ReasoningEffort>([
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);

function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return typeof value === 'string' && REASONING_EFFORT_SET.has(value);
}

function parseModelSelectionFromMetadataJson(metadataJson: string | undefined): {
  modelId: string;
  providerId: string;
  modelLabel: string;
  thinkingEnabled?: boolean;
  reasoningEffort?: ReasoningEffort;
  parentSessionId: string | null;
} {
  if (!metadataJson) {
    return {
      modelId: '',
      providerId: '',
      modelLabel: '',
      thinkingEnabled: undefined,
      reasoningEffort: undefined,
      parentSessionId: null,
    };
  }

  try {
    const metadata = JSON.parse(metadataJson) as Record<string, unknown>;
    const reasoningEffort = metadata['reasoningEffort'];
    return {
      modelId: typeof metadata['modelId'] === 'string' ? metadata['modelId'] : '',
      providerId: typeof metadata['providerId'] === 'string' ? metadata['providerId'] : '',
      modelLabel: typeof metadata['modelLabel'] === 'string' ? metadata['modelLabel'] : '',
      thinkingEnabled:
        typeof metadata['thinkingEnabled'] === 'boolean' ? metadata['thinkingEnabled'] : undefined,
      reasoningEffort: isReasoningEffort(reasoningEffort) ? reasoningEffort : undefined,
      parentSessionId:
        typeof metadata['parentSessionId'] === 'string' ? metadata['parentSessionId'] : null,
    };
  } catch {
    return {
      modelId: '',
      providerId: '',
      modelLabel: '',
      thinkingEnabled: undefined,
      reasoningEffort: undefined,
      parentSessionId: null,
    };
  }
}

/**
 * 思考等级的紧凑展示文案（与输入框工具条 `describeSettingsLabel` 同一套约定）：
 * 元数据缺失时返回空串——头部不渲染，避免对旧数据虚构档位。
 */
function formatThinkingLevelLabel(input: {
  thinkingEnabled?: boolean;
  reasoningEffort?: ReasoningEffort;
}): string {
  if (input.thinkingEnabled === false) return '思考关闭';
  if (input.thinkingEnabled !== true) return '';
  if (!input.reasoningEffort || input.reasoningEffort === 'none') return '思考已开启';
  return `思考 · ${formatReasoningEffortLabel(input.reasoningEffort)}`;
}

const VISIBLE_TASK_COUNT = 5;
const SUB_SESSION_SCROLL_BOTTOM_SPACER_HEIGHT = 'clamp(140px, 28vh, 240px)';

const SUB_SESSION_FLAT_SECTION_STYLE: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 4,
  padding: '6px 2px',
};

const SUB_SESSION_SECTION_LABEL_STYLE: React.CSSProperties = {
  fontSize: 9,
  fontWeight: 700,
  color: 'var(--fg-muted)',
};

const SUB_SESSION_SEPARATOR_STYLE: React.CSSProperties = {
  borderTop: '1px solid color-mix(in oklch, var(--border-default) 50%, transparent)',
  margin: '2px 0',
};

function buildGroupedMessages(
  messages: ChatMessage[],
  taskRuntimeLookup?: TaskToolRuntimeLookup,
  sessionId?: string,
): ChatRenderGroup[] {
  const entries: ChatRenderEntry[] = messages.map((message) => ({
    message,
    renderContent: (currentMessage) =>
      currentMessage.status === 'streaming'
        ? renderStreamingChatMessageContentWithOptions(currentMessage.content, {
            taskRuntimeLookup,
          })
        : // 子会话里的附件属于子会话：磁盘型取流必须带子会话 id，否则卡片下载会失败。
          renderChatMessageContentWithOptions(currentMessage, {
            taskRuntimeLookup,
            ...(sessionId ? { sessionId } : {}),
          }),
  }));

  const groups: ChatRenderGroup[] = [];
  for (const entry of entries) {
    const lastGroup = groups[groups.length - 1];
    if (lastGroup?.kind === 'messages' && lastGroup.role === entry.message.role) {
      lastGroup.entries.push(entry);
      continue;
    }

    groups.push({
      kind: 'messages',
      entries: [entry],
      key: entry.message.id,
      role: entry.message.role,
    });
  }

  return groups;
}

/**
 * 解析工具调用的 input 文本；失败时退回 raw 形式。
 *
 * 必须留在模块级：try 内的 `&&` / 三元都是值块，会让编译器报
 * "Support value blocks … within a try/catch statement" 并放弃优化整个组件（实测）。
 * 语义逐字照搬。
 */
function parseToolCallInput(inputText: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(inputText) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : { raw: inputText };
  } catch {
    return inputText.trim() ? { raw: inputText } : {};
  }
}

/**
 * 子会话详情动作（重命名 / 取消任务）的统一包装：置 busy / 清 error → try
 * → catch 归一文案 → finally 清 busy。
 *
 * 必须留在模块级：React Compiler 1.0.0 不支持 `try/catch` 的 finally 子句，本组件 2 处
 * 这类 try 会让整个组件脱靶（实测）。语义逐字照搬。
 */
async function runSubSessionActionOnce(ctx: {
  setBusy: (busy: boolean) => void;
  setError: (message: string | null) => void;
  failureMessage: string;
  /** finally 的附加清理（在清 busy 之后执行，与原 finally 的语句顺序一致）。 */
  onFinally?: () => void;
  run: () => Promise<void>;
}): Promise<void> {
  ctx.setBusy(true);
  ctx.setError(null);
  try {
    await ctx.run();
  } catch (error) {
    ctx.setError(error instanceof Error ? error.message : ctx.failureMessage);
  } finally {
    ctx.setBusy(false);
    ctx.onFinally?.();
  }
}

const SubSessionDetailPanel = React.memo(function SubSessionDetailPanel({
  childSessionId,
  currentUserEmail,
  currentUserDisplayName,
  gatewayUrl,
  onOpenFullSession,
  parentTaskRuntimeLookup,
  providerCatalog,
  sequence,
  token,
}: {
  childSessionId: string | null;
  currentUserEmail: string;
  currentUserDisplayName?: string;
  gatewayUrl: string;
  onOpenFullSession: (sessionId: string) => void;
  parentTaskRuntimeLookup?: TaskToolRuntimeLookup;
  providerCatalog?: ReadonlyMap<string, ChatProviderDescriptor>;
  /** 子代理系统序号（由调用方从运行列表中查得）；用于无标题时的默认命名。 */
  sequence?: number;
  token: string | null;
}) {
  const { error, loading, messages, pendingPermissions, refresh, session, tasks } =
    useSubSessionDetail(childSessionId, gatewayUrl, token);
  const client = useGatewayClient(token);
  // 廉价构造（客户端工厂）交给编译器自动 memo：保留手写 useMemo 会被判为
  // "Existing memoization could not be preserved" 而放弃优化整个组件
  // （见 apps/web/AGENTS.md「手写 memo 阻挡编译器」一类）。
  const sessionsClient = createSessionsClient(gatewayUrl) as CancelableSessionsClient;
  const [input, setInput] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [cancellingTask, setCancellingTask] = useState(false);
  const [streamBuffer, setStreamBuffer] = useState('');
  const [optimisticUserMessage, setOptimisticUserMessage] = useState<ChatMessage | null>(null);
  const [liveToolCalls, setLiveToolCalls] = useState<AssistantTraceToolCall[]>([]);
  const [sendError, setSendError] = useState<string | null>(null);
  const [showScrollToLatest, setShowScrollToLatest] = useState(false);
  const [hasPendingFollowContent, setHasPendingFollowContent] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState('');
  const [renameBusy, setRenameBusy] = useState(false);
  const bottomRef = useRef<HTMLDivElement>(null);
  const scrollRegionRef = useRef<HTMLDivElement>(null);
  const contentColumnRef = useRef<HTMLDivElement>(null);
  const pendingScrollFrameRef = useRef<number | null>(null);
  // 协议层的回焦分支只在「编辑器面板内的元素持有焦点」时才动作
  // （`editorPaneRef.current?.contains(activeElement)` → 回焦 textarea）；
  // 本面板没有编辑器面板，编辑器相关 ref 传常量空 ref，不新增无用接线。
  const editorPaneRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    void childSessionId;
    setInput('');
    setStreaming(false);
    setStreamBuffer('');
    setOptimisticUserMessage(null);
    setLiveToolCalls([]);
    setSendError(null);
    setShowScrollToLatest(false);
    setHasPendingFollowContent(false);
    setRenaming(false);
    setRenameValue('');
  }, [childSessionId]);

  async function commitRename() {
    if (!token || !childSessionId || renameBusy) {
      return;
    }
    const trimmed = renameValue.trim();
    const currentTitle = session?.title?.trim() ?? '';
    setRenaming(false);
    if (!trimmed || trimmed === currentTitle) {
      return;
    }

    // 置 busy / 清 error 与 try/catch/finally 一起下沉到模块级
    // `runSubSessionActionOnce`（见其注释）。
    await runSubSessionActionOnce({
      setBusy: setRenameBusy,
      setError: setSendError,
      failureMessage: '重命名子代理失败',
      run: async () => {
        await sessionsClient.rename(token, childSessionId, trimmed);
        await refresh();
        // 子代理标题出现在父会话的运行列表 / 切换器里：同源刷新两处缓存。
        requestCurrentSessionRefresh(childSessionId);
        if (childSessionSelection.parentSessionId) {
          requestCurrentSessionRefresh(childSessionSelection.parentSessionId);
        }
        requestSessionListRefresh();
      },
    });
  }

  const renderedMessages = useMemo(() => {
    const baseMessages = mergeOptimisticUserMessage(messages, optimisticUserMessage);
    // 先拷贝再 push：原写法在 useMemo 里原地改数组，编译器判为
    // "Existing memoization could not be preserved"（memo 值无法在编译产物里复现）
    // 并放弃优化整个组件。改成非变更写法后语义完全一致。
    const withEphemeral = [...baseMessages];
    if (streaming && (streamBuffer.length > 0 || liveToolCalls.length > 0)) {
      withEphemeral.push({
        id: '__child_streaming__',
        role: 'assistant',
        content: createAssistantTraceContent({ text: streamBuffer, toolCalls: liveToolCalls }),
        createdAt: Date.now(),
        status: 'streaming',
        tokenEstimate: estimateTokenCount(streamBuffer),
        toolCallCount: liveToolCalls.length > 0 ? liveToolCalls.length : undefined,
      });
    }
    if (sendError) {
      withEphemeral.push({
        id: '__child_error__',
        role: 'assistant',
        content: `[错误] ${sendError}`,
        createdAt: Date.now(),
        status: 'error',
        tokenEstimate: estimateTokenCount(sendError),
      });
    }
    return buildGroupedMessages(
      withEphemeral,
      parentTaskRuntimeLookup,
      childSessionId ?? undefined,
    );
  }, [
    childSessionId,
    liveToolCalls,
    messages,
    optimisticUserMessage,
    parentTaskRuntimeLookup,
    sendError,
    streamBuffer,
    streaming,
  ]);

  const resolvedChildStatus = useMemo(
    () =>
      resolveSubAgentRunStatus({
        childStateStatus: session?.state_status,
        task: aggregateSubAgentTask(tasks.filter((task) => task.sessionId === childSessionId)),
        internalTasks: tasks.filter((task) => task.sessionId !== childSessionId),
      }),
    [childSessionId, session?.state_status, tasks],
  );
  const currentTaskSelection = useMemo(
    () =>
      tasks
        .filter((task) => task.sessionId === childSessionId && task.status === 'running')
        .sort((left, right) => right.updatedAt - left.updatedAt)[0] ?? null,
    [childSessionId, tasks],
  );
  // 廉价解析交给编译器自动 memo：工厂函数 `parseModelSelectionFromMetadataJson` 内含
  // try/catch，编译器无法内联复现手写 memo，会被判为
  // "Existing memoization could not be preserved" 并放弃优化整个组件（实测定位到此）。
  const childSessionSelection = parseModelSelectionFromMetadataJson(session?.metadata_json);
  // 子代理实际使用的模型与思考等级：优先落库的显示名，回退原始 modelId。
  const childModelName =
    childSessionSelection.modelLabel.trim() || childSessionSelection.modelId.trim();
  const childThinkingLabel = formatThinkingLevelLabel(childSessionSelection);
  const childModelTitle = childSessionSelection.providerId
    ? providerCatalog?.get(childSessionSelection.providerId)?.name
    : undefined;
  const childModelTooltip = childModelTitle
    ? `${childModelTitle} · ${childSessionSelection.modelId}`
    : childSessionSelection.modelId;
  const isChildSessionPaused = resolvedChildStatus === 'paused';
  const isChildSessionBusy = streaming || isChildSessionPaused || resolvedChildStatus === 'running';
  const runningTaskCount = useMemo(
    () => tasks.filter((task) => task.status === 'running').length,
    [tasks],
  );
  const completedTaskCount = useMemo(
    () => tasks.filter((task) => task.status === 'completed').length,
    [tasks],
  );
  const failedTasks = useMemo(
    () =>
      tasks
        .filter((task) => task.status === 'failed')
        .sort((left, right) => right.updatedAt - left.updatedAt),
    [tasks],
  );
  const failedTaskCount = failedTasks.length;

  // 滚动协议层（components/conversation-runtime/scroll）是唯一事实来源：
  // 跟随由「显式输入意图 + 非程序化外部滚动」挂起、由「位置回到最新边缘」恢复，
  // 程序化滚动只记录落点；全程没有「忽略 scroll 事件 N 毫秒」的时间窗口。
  const visibleStreaming = streaming || streamBuffer.length > 0 || liveToolCalls.length > 0;
  const { isFollowingRef, handleScroll, scrollToBottom, forceFollowToLatest } = useScrollManager(
    {
      scrollRegionRef,
      bottomRef,
      pendingScrollFrameRef,
      contentColumnRef,
      editorPaneRef,
      textareaRef,
    },
    {
      setShowScrollToBottom: setShowScrollToLatest,
      setHasPendingFollowContent,
    },
    {
      // 子会话身份：切换时协议层整体重置跟随 / 中断状态；流式 tick 不改变它。
      sessionKey: childSessionId,
      messagesLength: messages.length,
      visibleStreaming,
      visibleStreamBufferLength: streamBuffer.length,
      // 本面板没有 ChatPage 的编辑器面板（code editor）模式：协议层唯一的
      // editorMode 消费点是「编辑器面板抢焦点时回焦 textarea」，此处不存在。
      editorMode: false,
    },
  );

  // 打开子会话时「初始贴底」只发生一次：等该子会话自己的消息就位（messages 可用 ⇒
  // 内容已渲染）再强制贴底。刻意不与 `session.id === childSessionId` 严格比对——
  // 临时 / 乐观 id、切换中残留的旧会话都会让严格相等永不成立，贴底静默失效。
  // 就绪判断只依赖 `hasMessages` 布尔位（空 → 非空的翻转），配合 keyed ref 保证一次性：
  // 同一 childSessionId 只贴一次，消息提交 / 流式 tick 不重跑；切换子会话重新武装。
  // 后续提交的贴底由协议层在「跟随仍启用」时接管。
  //
  // 用 layout effect：`forceFollowToLatest` 的同步首帧会在本帧绘制前贴底，预览面板
  // 打开时不会先画一遍最旧的消息。
  const initialOpenSessionRef = useRef<string | null>(null);
  const hasMessages = messages.length > 0;

  useLayoutEffect(() => {
    if (childSessionId === null) {
      initialOpenSessionRef.current = null;
      return;
    }
    if (initialOpenSessionRef.current === childSessionId) return;
    if (!hasMessages) return;
    initialOpenSessionRef.current = childSessionId;
    return forceFollowToLatest('auto');
  }, [childSessionId, forceFollowToLatest, hasMessages]);

  // 跟随已挂起时，新的流式内容 / 工具卡 / 错误到达 → 标记「有待跟内容」，
  // 让回底按钮升级为强调态（与 ChatPage 的 setHasPendingFollowContent(prev => prev || true) 同构）；
  // 恢复跟随后由协议层清除该标记。
  useEffect(() => {
    if (isFollowingRef.current) return;
    if (!streaming && streamBuffer.length === 0 && liveToolCalls.length === 0 && !sendError) {
      return;
    }
    setHasPendingFollowContent((previous) => previous || true);
  }, [isFollowingRef, liveToolCalls.length, sendError, streamBuffer.length, streaming]);

  async function handleSend() {
    if (!childSessionId || !input.trim() || isChildSessionBusy || cancellingTask) {
      return;
    }

    const content = input.trim();
    const requestStartedAt = Date.now();
    const liveToolState = new Map<
      string,
      {
        inputText: string;
        output?: unknown;
        isError?: boolean;
        pendingPermissionRequestId?: string;
        toolCallId: string;
        toolName: string;
      }
    >();

    setInput('');
    setSendError(null);
    setStreaming(true);
    setStreamBuffer('');
    setLiveToolCalls([]);
    setOptimisticUserMessage({
      id: `child-user-${requestStartedAt}`,
      role: 'user',
      content,
      createdAt: requestStartedAt,
      status: 'completed',
      tokenEstimate: estimateTokenCount(content),
    });

    client.stream(childSessionId, content, {
      displayMessage: content,
      onDelta: (delta) => {
        setStreamBuffer((previous) => `${previous}${delta}`);
      },
      onDone: () => {
        setStreaming(false);
        void refresh().finally(() => {
          setOptimisticUserMessage(null);
          setStreamBuffer('');
          setLiveToolCalls([]);
        });
      },
      onError: (code, message, technicalDetail) => {
        setStreaming(false);
        setOptimisticUserMessage(null);
        setSendError(formatGatewayStreamErrorMessage(code, message, technicalDetail));
      },
      onEvent: (event) => {
        if (event.type !== 'tool_call_delta' && event.type !== 'tool_result') {
          return;
        }

        if (event.type === 'tool_call_delta') {
          const previous = liveToolState.get(event.toolCallId);
          liveToolState.set(event.toolCallId, {
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            inputText: `${previous?.inputText ?? ''}${event.inputDelta}`,
            output: previous?.output,
            isError: previous?.isError,
            pendingPermissionRequestId: previous?.pendingPermissionRequestId,
          });
        }

        if (event.type === 'tool_result') {
          const previous = liveToolState.get(event.toolCallId);
          const hasPendingPermission = hasActivePendingPermissionRequest(event);
          liveToolState.set(event.toolCallId, {
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            inputText: previous?.inputText ?? '',
            output: event.output,
            isError: hasPendingPermission ? false : event.isError,
            pendingPermissionRequestId: hasPendingPermission
              ? event.pendingPermissionRequestId
              : undefined,
          });
        }

        setLiveToolCalls(
          Array.from(liveToolState.values()).map((toolCall) => {
            const hasPendingPermission = hasActivePendingPermissionRequest(toolCall);

            return {
              toolCallId: toolCall.toolCallId,
              toolName: toolCall.toolName,
              // 解析（含 try/catch 与值块）已下沉到模块级 `parseToolCallInput`（见其注释）。
              input: parseToolCallInput(toolCall.inputText),
              output: toolCall.output,
              isError: toolCall.isError,
              ...(hasPendingPermission
                ? { pendingPermissionRequestId: toolCall.pendingPermissionRequestId }
                : {}),
              status: hasPendingPermission
                ? 'paused'
                : toolCall.output !== undefined
                  ? toolCall.isError
                    ? 'failed'
                    : 'completed'
                  : 'running',
            };
          }),
        );
      },
    });
  }

  async function handleCancelTask() {
    if (!token || !childSessionId || !currentTaskSelection || cancellingTask) {
      return;
    }

    // 同重命名：置 busy / 清 error 与 try/catch/finally 一起下沉到
    // `runSubSessionActionOnce`（见其注释）。
    await runSubSessionActionOnce({
      setBusy: setCancellingTask,
      setError: setSendError,
      failureMessage: '取消子任务失败',
      onFinally: () => {
        setStreaming(false);
      },
      run: async () => {
        await sessionsClient.cancelTask(token, childSessionId, currentTaskSelection.id);
        await refresh();
        requestCurrentSessionRefresh(childSessionId);
        if (childSessionSelection.parentSessionId) {
          requestCurrentSessionRefresh(childSessionSelection.parentSessionId);
        }
      },
    });
  }

  if (!childSessionId) {
    return (
      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 6,
          padding: '20px 14px',
        }}
      >
        <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--fg-muted)' }}>
          点击子代理卡片查看详情
        </div>
      </div>
    );
  }

  return (
    <div
      data-testid="sub-session-detail-panel"
      style={{
        display: 'flex',
        flex: 1,
        flexDirection: 'column',
        gap: 0,
        minHeight: 0,
        minWidth: 0,
      }}
    >
      <div style={SUB_SESSION_FLAT_SECTION_STYLE}>
        <div
          style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}
        >
          {renaming ? (
            <input
              autoFocus
              aria-label="重命名子代理"
              value={renameValue}
              disabled={renameBusy}
              onChange={(event) => setRenameValue(event.target.value)}
              onBlur={() => void commitRename()}
              onKeyDown={(event) => {
                if (isImeComposingKeyboardEvent(event)) return;
                if (event.key === 'Enter') {
                  event.preventDefault();
                  void commitRename();
                } else if (event.key === 'Escape') {
                  // 取消时把值复位为当前标题：卸载引发的 blur 提交会因「值相同」而 no-op，
                  // 避免用户改了字再按 Esc 仍被意外保存。
                  setRenameValue(session?.title?.trim() ?? '');
                  setRenaming(false);
                }
              }}
              placeholder={
                session?.title?.trim() || (sequence !== undefined ? `子代理 #${sequence}` : '')
              }
              style={{
                flex: 1,
                minWidth: 0,
                height: 24,
                border: '1px solid var(--accent-border)',
                borderRadius: 6,
                background: 'var(--bg-overlay)',
                color: 'var(--fg-strong)',
                fontSize: 11,
                fontWeight: 700,
                padding: '0 6px',
                outline: 'none',
              }}
            />
          ) : (
            <>
              <div
                style={{
                  fontSize: 12,
                  fontWeight: 800,
                  color: 'var(--fg-strong)',
                  lineHeight: 1.2,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  minWidth: 0,
                  flex: 1,
                }}
                title={session?.title?.trim() || childSessionId}
              >
                {session?.title?.trim() ||
                  (sequence !== undefined
                    ? `子代理 #${sequence}`
                    : `子代理 ${childSessionId.slice(0, 8)}`)}
              </div>
              <button
                type="button"
                aria-label="重命名子代理"
                title="重命名"
                onClick={() => {
                  setRenameValue(session?.title?.trim() ?? '');
                  setRenaming(true);
                }}
                style={{
                  border: 'none',
                  borderRadius: 5,
                  background: 'transparent',
                  color: 'var(--fg-muted)',
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  padding: 2,
                  flexShrink: 0,
                }}
              >
                <svg
                  aria-hidden="true"
                  width="11"
                  height="11"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
                </svg>
              </button>
            </>
          )}
          <span
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              padding: '1px 6px',
              borderRadius: 999,
              fontSize: 9,
              fontWeight: 700,
              flexShrink: 0,
              ...getTaskStatusStyle(resolvedChildStatus),
            }}
          >
            {formatTaskStatus(resolvedChildStatus)}
          </span>
        </div>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            fontSize: 10,
            color: 'var(--fg-muted)',
            flexWrap: 'wrap',
          }}
        >
          {childModelName && (
            <span
              style={{
                color: 'var(--fg-default)',
                fontWeight: 600,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                maxWidth: 180,
                minWidth: 0,
              }}
              title={childModelTooltip}
            >
              {childModelName}
            </span>
          )}
          {childThinkingLabel && <span title="思考等级">{childThinkingLabel}</span>}
          <span title={childSessionId}>{compactSessionId(childSessionId)}</span>
          <span>消息 {messages.length}</span>
          <span>任务 {tasks.length}</span>
          {runningTaskCount > 0 && (
            <span style={{ color: 'var(--accent)' }}>运行中 {runningTaskCount}</span>
          )}
          {completedTaskCount > 0 && (
            <span style={{ color: 'var(--success)' }}>完成 {completedTaskCount}</span>
          )}
          {failedTaskCount > 0 && (
            <span style={{ color: 'var(--danger)' }}>失败 {failedTaskCount}</span>
          )}
          <button
            type="button"
            onClick={() => onOpenFullSession(childSessionId)}
            style={{
              border: 'none',
              borderRadius: 6,
              background: 'transparent',
              color: 'var(--accent)',
              cursor: 'pointer',
              fontSize: 10,
              fontWeight: 700,
              padding: '1px 4px',
              marginLeft: 'auto',
              flexShrink: 0,
            }}
          >
            打开完整会话 →
          </button>
        </div>
      </div>

      <SubSessionFailureBanner
        childSessionId={childSessionId}
        failedTasks={failedTasks}
        onOpenFullSession={onOpenFullSession}
        sessionStateStatus={session?.state_status}
      />

      {pendingPermissions.some(
        (permission) => permission.status === 'pending' || permission.status === 'deciding',
      ) && (
        <div
          role="alert"
          aria-label="子代理正在等待权限审批"
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            padding: '4px 4px',
            fontSize: 9,
            color: 'var(--warning)',
          }}
        >
          <span
            aria-hidden="true"
            style={{
              width: 5,
              height: 5,
              borderRadius: '50%',
              background: 'var(--warning)',
              flexShrink: 0,
            }}
          />
          <div style={{ display: 'flex', flexDirection: 'column', gap: 1, flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 9, fontWeight: 700, color: 'var(--warning)' }}>
              等待权限审批
            </div>
            {pendingPermissions
              .filter(
                (permission) => permission.status === 'pending' || permission.status === 'deciding',
              )
              .slice(0, 2)
              .map((permission) => (
                <div
                  key={permission.requestId}
                  style={{
                    fontSize: 10,
                    color: 'var(--fg-default)',
                    lineHeight: 1.5,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                  title={`${permission.toolName}：${permission.reason}`}
                >
                  <span style={{ fontWeight: 600, color: 'var(--fg-strong)' }}>
                    {permission.toolName}
                  </span>
                  {permission.reason ? ` · ${permission.reason}` : ''}
                </div>
              ))}
          </div>
        </div>
      )}

      {tasks.length > 0 && (
        <>
          <div style={SUB_SESSION_SEPARATOR_STYLE} />
          <div style={SUB_SESSION_FLAT_SECTION_STYLE}>
            <div style={SUB_SESSION_SECTION_LABEL_STYLE}>任务轨迹</div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
              {tasks.slice(0, VISIBLE_TASK_COUNT).map((task) => (
                <div
                  key={task.id}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 6,
                    padding: '3px 4px',
                  }}
                >
                  <div
                    style={{
                      fontSize: 10,
                      color: 'var(--fg-strong)',
                      whiteSpace: 'nowrap',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      minWidth: 0,
                      flex: 1,
                    }}
                    title={task.title}
                  >
                    {task.title}
                  </div>
                  <span
                    style={{
                      flexShrink: 0,
                      fontSize: 9,
                      fontWeight: 700,
                      ...getTaskStatusStyle(task.status),
                      background: 'none',
                      border: 'none',
                    }}
                  >
                    {formatTaskStatus(task.status)}
                  </span>
                </div>
              ))}
            </div>
            {tasks.length > VISIBLE_TASK_COUNT && (
              <div style={{ fontSize: 9, color: 'var(--fg-muted)' }}>
                +{tasks.length - VISIBLE_TASK_COUNT} 条
              </div>
            )}
          </div>
        </>
      )}

      <div style={SUB_SESSION_SEPARATOR_STYLE} />
      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
          position: 'relative',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 6,
            padding: '4px 4px 3px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 5, minWidth: 0 }}>
            <div style={SUB_SESSION_SECTION_LABEL_STYLE}>对话</div>
            <div style={{ fontSize: 9, color: 'var(--fg-muted)' }}>
              {streaming ? '接收中…' : `${renderedMessages.length} 组`}
            </div>
          </div>
          <button
            type="button"
            onClick={() => void refresh()}
            style={{
              border: 'none',
              borderRadius: 6,
              background: 'transparent',
              color: 'var(--fg-muted)',
              cursor: 'pointer',
              fontSize: 9,
              fontWeight: 700,
              padding: '2px 6px',
              flexShrink: 0,
            }}
          >
            刷新
          </button>
        </div>
        <div
          ref={scrollRegionRef}
          onScroll={handleScroll}
          data-testid="sub-session-scroll-region"
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: 'auto',
            overflowX: 'hidden',
            overscrollBehavior: 'contain',
            padding: '10px 12px 12px',
            scrollPaddingBottom: SUB_SESSION_SCROLL_BOTTOM_SPACER_HEIGHT,
            scrollbarGutter: 'stable',
          }}
        >
          {loading && renderedMessages.length === 0 ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {['sub-session-skeleton-1', 'sub-session-skeleton-2', 'sub-session-skeleton-3'].map(
                (key) => (
                  <div
                    key={key}
                    style={{
                      height: 52,
                      borderRadius: 10,
                      background: 'var(--bg-overlay)',
                      border: '1px solid var(--border-default)',
                    }}
                  />
                ),
              )}
            </div>
          ) : error ? (
            <div
              style={{
                borderRadius: 12,
                border: '1px solid var(--danger-border)',
                background: 'var(--danger-muted)',
                color: 'var(--danger)',
                padding: '11px 12px',
                fontSize: 11,
                lineHeight: 1.6,
              }}
            >
              {error}
            </div>
          ) : renderedMessages.length > 0 ? (
            <div
              ref={contentColumnRef}
              style={{ display: 'flex', flexDirection: 'column', gap: 18 }}
            >
              <ChatMessageGroupList
                activeModelId={childSessionSelection.modelId}
                activeProviderId={childSessionSelection.providerId}
                bottomRef={bottomRef}
                currentUserDisplayName={currentUserDisplayName}
                currentUserEmail={currentUserEmail}
                groups={renderedMessages}
                providerCatalog={providerCatalog}
                scrollRegionRef={scrollRegionRef}
              />
            </div>
          ) : (
            <div
              style={{
                alignItems: 'center',
                display: 'flex',
                justifyContent: 'center',
                minHeight: '100%',
              }}
            >
              <div
                style={{
                  border: '1px dashed var(--border-subtle)',
                  borderRadius: 12,
                  background: 'var(--bg-overlay)',
                  padding: '14px 12px',
                  fontSize: 11,
                  color: 'var(--fg-muted)',
                  lineHeight: 1.7,
                  maxWidth: 400,
                  width: '100%',
                }}
              >
                这个子代理还没有生成对话内容。你可以在下方直接发送一条消息进行干预。
              </div>
            </div>
          )}
        </div>
        {showScrollToLatest && (
          <button
            type="button"
            data-testid="sub-session-scroll-bottom"
            onClick={() => scrollToBottom('smooth', 'latest-edge')}
            aria-label={
              streaming
                ? hasPendingFollowContent
                  ? '有新内容，恢复最新对话聚焦'
                  : '恢复最新对话聚焦'
                : '定位最新对话'
            }
            style={{
              position: 'absolute',
              left: '50%',
              bottom: 'calc(env(safe-area-inset-bottom, 0px) + 12px)',
              transform: 'translateX(-50%)',
              zIndex: 18,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              minHeight: 36,
              padding: '0 14px',
              maxWidth: 'calc(100% - 28px)',
              borderRadius: 999,
              border: hasPendingFollowContent
                ? '1px solid color-mix(in oklch, var(--accent) 55%, var(--border-default))'
                : '1px solid var(--border-default)',
              background: hasPendingFollowContent
                ? 'color-mix(in oklch, var(--bg-overlay) 82%, var(--accent) 18%)'
                : 'var(--bg-overlay)',
              color: hasPendingFollowContent ? 'var(--fg-strong)' : 'var(--fg-default)',
              boxShadow: 'var(--shadow-md)',
              backdropFilter: 'blur(10px)',
              cursor: 'pointer',
              fontSize: 11,
              fontWeight: 600,
              touchAction: 'manipulation',
            }}
          >
            <svg
              aria-hidden="true"
              width="12"
              height="12"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M12 5v14" />
              <path d="m19 12-7 7-7-7" />
            </svg>
            {streaming
              ? hasPendingFollowContent
                ? '有新内容 · 恢复聚焦'
                : '恢复最新对话'
              : '定位最新对话'}
          </button>
        )}
      </div>

      <div
        className="composer-shell"
        style={{
          flex: '0 0 auto',
          padding: 6,
          display: 'flex',
          flexDirection: 'column',
          gap: 7,
          borderRadius: 'var(--radius-xl)',
        }}
      >
        {currentTaskSelection && (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 6,
              padding: '2px 4px',
            }}
          >
            <div
              style={{
                fontSize: 10,
                color: 'var(--danger)',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                minWidth: 0,
                flex: 1,
              }}
              title={currentTaskSelection.title}
            >
              运行中 · {currentTaskSelection.title}
            </div>
            <button
              type="button"
              onClick={() => void handleCancelTask()}
              disabled={cancellingTask}
              className="btn-accent"
              style={{
                borderRadius: 8,
                height: 28,
                padding: '0 10px',
                gap: 6,
                fontSize: 11,
                background: 'var(--danger-muted)',
                color: 'rgb(252, 165, 165)',
                opacity: cancellingTask ? 0.55 : 1,
              }}
            >
              <span>{cancellingTask ? '停止中' : '停止子任务'}</span>
              <svg
                aria-hidden="true"
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor" />
              </svg>
            </button>
          </div>
        )}

        <div
          style={{
            border: 'none',
            background: 'transparent',
            borderRadius: 'var(--radius-lg)',
            padding: '6px 8px 6px',
            display: 'flex',
            flexDirection: 'column',
            gap: 7,
            boxShadow: 'none',
          }}
        >
          <textarea
            aria-label="向子代理追加消息"
            value={input}
            onChange={(event) => setInput(event.target.value)}
            onKeyDown={(event) => {
              if (isImeComposingKeyboardEvent(event)) return;
              if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault();
                void handleSend();
              }
            }}
            rows={1}
            placeholder={
              isChildSessionPaused
                ? '等待处理…'
                : isChildSessionBusy
                  ? '子代理运行中…'
                  : '发送消息…（Enter 发送，Shift+Enter 换行）'
            }
            style={{
              width: '100%',
              minHeight: 52,
              background: 'transparent',
              border: 'none',
              padding: 0,
              color: 'var(--fg-strong)',
              fontSize: 11.5,
              resize: 'none',
              outline: 'none',
              fontFamily: 'inherit',
              lineHeight: 1.6,
              maxHeight: 130,
              overflowY: 'auto',
            }}
          />

          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10,
              flexWrap: 'wrap',
            }}
          >
            <span
              style={{
                fontSize: 10,
                color: 'var(--fg-muted)',
                whiteSpace: 'nowrap',
                letterSpacing: '0.01em',
              }}
            >
              {cancellingTask
                ? '正在停止…'
                : isChildSessionPaused
                  ? '等待处理…'
                  : isChildSessionBusy
                    ? '子代理运行中 · 可先追加指令'
                    : 'Enter 发送'}
            </span>
            <button
              type="button"
              onClick={() => void handleSend()}
              disabled={!input.trim() || isChildSessionBusy || cancellingTask}
              className="btn-accent"
              style={{
                borderRadius: 8,
                height: 28,
                padding: '0 10px',
                gap: 6,
                fontSize: 11,
                opacity: !input.trim() || isChildSessionBusy || cancellingTask ? 0.5 : 1,
                transition: 'opacity 150ms ease',
              }}
            >
              <span>{cancellingTask ? '停止中' : isChildSessionBusy ? '追加' : '发送'}</span>
              <svg
                aria-hidden="true"
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <line x1="5" y1="12" x2="19" y2="12" />
                <polyline points="12 5 19 12 12 19" />
              </svg>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
});

export { SubSessionDetailPanel };
