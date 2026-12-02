import type {
  BatchSubToolProgress,
  InputImageContent,
  RunEvent,
  StreamChunk,
  TaskTimeoutSource,
  ToolSearchStatus,
  UpstreamStreamSummary,
} from '@openAwork/shared';
import { hasActivePendingPermissionRequest } from '../../../components/conversation-runtime/messages/support.js';
import { isNonTerminalStreamErrorCode } from '../../../hooks/gateway/stream-error-classification.js';
import type { CompactionItem } from '../panels/chat-overview-model.js';
import type {
  AgentVizEvent,
  DAGNodeInfo,
  DAGEdgeInfo,
  HistoricalPlan,
  PlanTask,
  StepRowProps,
} from '@openAwork/shared-ui';

type ChatPlanTask = PlanTask & {
  parentTaskId?: string;
  assignedAgent?: string;
  category?: string;
  requestedSkills?: string[];
  result?: string;
  errorMessage?: string;
  terminalReason?: string;
  timeoutSource?: Extract<RunEvent, { type: 'task_update' }>['timeoutSource'];
};

type ChatTaskUpdateEvent = Extract<RunEvent, { type: 'task_update' }> & {
  parentTaskId?: string;
};

type ChatRunEvent = Exclude<RunEvent, { type: 'task_update' }> | ChatTaskUpdateEvent;

export interface ChatToolCallEntry {
  toolCallId: string;
  toolName: string;
  inputText: string;
  input: Record<string, unknown>;
  requestId?: string;
  output?: unknown;
  isError?: boolean;
  /**
   * tool result 的图片附件（`StreamToolResultChunk.attachments`）。
   * 目前只有 `computer_use` 的最终截图走这条通道；其余工具保持 undefined。
   */
  attachments?: InputImageContent[];
  pendingPermissionRequestId?: string;
  resumedAfterApproval?: boolean;
  status: 'running' | 'paused' | 'completed' | 'failed';
  batchProgress?: {
    subTools: BatchSubToolProgress[];
    completedCount: number;
    totalCount: number;
  };
}

export interface ChatRightPanelState {
  planTasks: ChatPlanTask[];
  agentEvents: AgentVizEvent[];
  planHistory: HistoricalPlan[];
  dagNodes: DAGNodeInfo[];
  dagEdges: DAGEdgeInfo[];
  toolCalls: ChatToolCallEntry[];
  upstreamSummaries: Array<{
    id: string;
    occurredAt: number;
    requestId?: string;
    runId?: string;
    summary: UpstreamStreamSummary;
  }>;
  compactions: CompactionItem[];
  currentGoal: string;
}

export interface ToolCallCardModel {
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
  output?: unknown;
  isError: boolean;
  /** tool result 的图片附件（`computer_use` 最终截图）。 */
  attachments?: InputImageContent[];
  pendingPermissionRequestId?: string;
  resumedAfterApproval?: boolean;
  status: ChatToolCallEntry['status'];
}

type ChatPlanTaskStatus = 'pending' | 'in_progress' | 'done' | 'failed' | 'cancelled';

const ORCHESTRATOR_ID = 'assistant-orchestrator';
const AGENT_ID = 'assistant';
const AGENT_NAME = 'Assistant';

export function createInitialChatRightPanelState(): ChatRightPanelState {
  return {
    planTasks: [],
    agentEvents: [],
    planHistory: [],
    dagNodes: [],
    dagEdges: [],
    toolCalls: [],
    upstreamSummaries: [],
    compactions: [],
    currentGoal: '',
  };
}

export function startChatRightPanelRun(
  state: ChatRightPanelState,
  goal: string,
): ChatRightPanelState {
  return {
    ...state,
    currentGoal: goal,
    planTasks: [],
    toolCalls: [],
    upstreamSummaries: [],
    dagEdges: [],
    dagNodes: [
      {
        id: ORCHESTRATOR_ID,
        label: '当前对话',
        type: 'orchestrator',
        status: 'running',
      },
    ],
    agentEvents: [...state.agentEvents, createEvent('agent_started', '开始处理用户请求')],
  };
}

function appendUpstreamSummaryEvent(
  state: ChatRightPanelState,
  event: Extract<RunEvent, { type: 'done' | 'error' }>,
): ChatRightPanelState {
  const summary = event.upstreamSummary;
  if (!summary) {
    return state;
  }
  const stopReasonPart = event.type === 'done' ? event.stopReason : 'error';
  const id =
    event.eventId ??
    `${event.type}:${event.runId ?? 'no-run'}:${event.occurredAt ?? Date.now()}:${stopReasonPart}`;
  const requestId =
    typeof (event as { requestId?: unknown }).requestId === 'string'
      ? ((event as { requestId?: string }).requestId ?? undefined)
      : undefined;
  if (state.upstreamSummaries.some((item) => item.id === id)) {
    return state;
  }
  return {
    ...state,
    upstreamSummaries: [
      {
        id,
        occurredAt: event.occurredAt ?? Date.now(),
        ...(requestId ? { requestId } : {}),
        ...(event.runId ? { runId: event.runId } : {}),
        summary,
      },
      ...state.upstreamSummaries,
    ].slice(0, 12),
  };
}

export function buildChatRightPanelStateFromRunEvents(input: {
  events: RunEvent[];
  goal: string;
}): ChatRightPanelState {
  if (input.events.length === 0) {
    return createInitialChatRightPanelState();
  }

  return input.events.reduce<ChatRightPanelState>(
    (state, event) => applyChatRightPanelEvent(state, event as ChatRunEvent),
    startChatRightPanelRun(createInitialChatRightPanelState(), input.goal),
  );
}

export function getToolCallCards(state: ChatRightPanelState): ToolCallCardModel[] {
  return state.toolCalls.map((toolCall) => ({
    toolCallId: toolCall.toolCallId,
    toolName: toolCall.toolName,
    input: toolCall.input,
    ...(toolCall.requestId ? { requestId: toolCall.requestId } : {}),
    output: toolCall.output,
    isError: toolCall.isError === true || toolCall.status === 'failed',
    ...(toolCall.attachments && toolCall.attachments.length > 0
      ? { attachments: toolCall.attachments }
      : {}),
    ...(toolCall.pendingPermissionRequestId
      ? { pendingPermissionRequestId: toolCall.pendingPermissionRequestId }
      : {}),
    ...(toolCall.resumedAfterApproval ? { resumedAfterApproval: true } : {}),
    status: toolCall.status,
  }));
}

export function clearResolvedPendingPermissionToolCalls(
  state: ChatRightPanelState,
  requestId: string,
  decision: Extract<RunEvent, { type: 'permission_replied' }>['decision'],
): ChatRightPanelState {
  const resumedToolCallIds = new Set(
    state.toolCalls
      .filter((toolCall) => toolCall.pendingPermissionRequestId === requestId)
      .map((toolCall) => toolCall.toolCallId),
  );

  if (resumedToolCallIds.size === 0) {
    return state;
  }

  return {
    ...state,
    toolCalls: state.toolCalls.map((toolCall) => {
      if (!resumedToolCallIds.has(toolCall.toolCallId)) {
        return toolCall;
      }

      const {
        pendingPermissionRequestId: _resolvedPendingPermissionRequestId,
        output: _waitingOutput,
        ...baseToolCall
      } = toolCall;

      return {
        ...baseToolCall,
        isError: decision === 'reject',
        ...(decision === 'reject' ? { output: '权限已拒绝，工具未执行。' } : {}),
        status: decision === 'reject' ? ('failed' as const) : ('running' as const),
      };
    }),
    planTasks: state.planTasks.map((task) =>
      resumedToolCallIds.has(task.id)
        ? {
            ...task,
            status: decision === 'reject' ? ('cancelled' as const) : ('in_progress' as const),
            errorMessage: undefined,
            terminalReason: decision === 'reject' ? 'permission_rejected' : undefined,
          }
        : task,
    ),
    dagNodes: state.dagNodes.map((node) =>
      resumedToolCallIds.has(node.id)
        ? {
            ...node,
            status: decision === 'reject' ? ('skipped' as const) : ('running' as const),
          }
        : node,
    ),
  };
}

export function applyChatRightPanelChunk(
  state: ChatRightPanelState,
  chunk: StreamChunk,
): ChatRightPanelState {
  switch (chunk.type) {
    case 'text_delta':
    case 'thinking_delta':
    case 'thinking_end':
      return state;
    case 'tool_call_delta':
      return applyToolCallDelta(state, chunk);
    case 'tool_search':
      return applyToolSearchEvent(state, chunk);
    case 'done':
      return finalizeRun(
        appendUpstreamSummaryEvent(state, chunk),
        chunk.stopReason === 'error'
          ? 'failed'
          : chunk.stopReason === 'tool_permission'
            ? 'paused'
            : 'completed',
        undefined,
      );
    case 'error':
      // 流内非终态错误（如单次工具调用被上游丢弃）不得结算：整条流仍在继续，
      // 此刻标记失败会残留假的「流式响应失败」事件与 failed 任务——`finalizeRun`
      // 的 completed 分支只保留已标 failed 的条目，后续 done 也擦不掉。
      // 上游摘要仍照常记录（TOOL_ERROR 当前不带 summary，`appendUpstreamSummaryEvent`
      // 会原样返回入参 state；此处保留是为防将来网关补上摘要时被丢弃）。
      if (isNonTerminalStreamErrorCode(chunk.code)) {
        return appendUpstreamSummaryEvent(state, chunk);
      }
      return finalizeRun(appendUpstreamSummaryEvent(state, chunk), 'failed', chunk.message);
  }

  return state;
}

export function applyChatRightPanelEvent(
  state: ChatRightPanelState,
  event: ChatRunEvent,
): ChatRightPanelState {
  // `user_message` 是「另一端（或待发队列立刻发送）插进来的用户轮」，它不带任何助手
  // 正文 / 思考 / 工具状态。这里**显式**跳过而不是依赖末尾的 `return state`：
  //
  // - 右侧面板是累加型 reduce，任何「看起来能塞进某个累加器」的事件都会被吞进
  //   `agentEvents` / `planTasks` / `toolCalls` 里；用户的话一旦被当成助手事件渲染，
  //   侧栏会凭空多出一条「助手说了用户的话」，而且它会随快照重建一直留着。
  // - 用户气泡的渲染归属是 `applyStreamUserMessage`（主转录），不是这个 reducer。
  // - 将来给面板新增字段时，若没有这条显式分支，`user_message` 会静默落进新字段。
  if (event.type === 'user_message') {
    return state;
  }

  if (event.type === 'task_update') {
    return applyTaskUpdateEvent(state, event);
  }

  if (event.type === 'compaction') {
    const compactionId = resolveCompactionPanelId(event);
    const existingIndex = state.compactions.findIndex((item) => item.id === compactionId);
    const existing = existingIndex >= 0 ? state.compactions[existingIndex] : undefined;

    const phaseLabel =
      event.phase === 'started'
        ? '开始压缩会话上下文'
        : event.phase === 'failed'
          ? '压缩未完成'
          : '已记录会话压缩结果';
    const nextCompaction = {
      id: compactionId,
      summary: event.summary,
      trigger: event.trigger,
      phase: event.phase,
      occurredAt: event.occurredAt ?? existing?.occurredAt ?? Date.now(),
      ...(event.compactedMessages !== undefined
        ? { compactedMessages: event.compactedMessages }
        : existing?.compactedMessages !== undefined
          ? { compactedMessages: existing.compactedMessages }
          : {}),
      ...(event.representedMessages !== undefined
        ? { representedMessages: event.representedMessages }
        : existing?.representedMessages !== undefined
          ? { representedMessages: existing.representedMessages }
          : {}),
      ...(event.cause ? { cause: event.cause } : existing?.cause ? { cause: existing.cause } : {}),
      ...(event.historyTokenEstimate ? { historyTokenEstimate: event.historyTokenEstimate } : {}),
      ...(event.strategy
        ? { strategy: event.strategy }
        : existing?.strategy
          ? { strategy: existing.strategy }
          : {}),
      // 失败原因由网关分类下发（`StreamCompactionChunk.failureReason`），客户端只透传：
      // 在这里重新对 summary 做正则等于把分类规则实现两份。
      ...(event.failureReason !== undefined
        ? { failureReason: event.failureReason }
        : existing?.failureReason !== undefined
          ? { failureReason: existing.failureReason }
          : {}),
    };

    if (existing && existing.phase === event.phase) {
      return state;
    }

    const nextCompactions =
      existingIndex >= 0
        ? state.compactions.map((item, index) => (index === existingIndex ? nextCompaction : item))
        : [nextCompaction, ...state.compactions];

    return {
      ...state,
      compactions: nextCompactions,
      agentEvents: [
        ...state.agentEvents,
        createEvent(
          event.phase === 'failed'
            ? 'agent_error'
            : event.phase === 'started'
              ? 'agent_thinking'
              : 'agent_done',
          phaseLabel,
          event.phase === 'failed' ? event.summary : undefined,
        ),
      ],
    };
  }

  if (event.type === 'tool_progress') {
    return applyToolProgressEvent(state, event);
  }

  if (event.type === 'tool_result') {
    return applyToolResultEvent(state, event);
  }

  if (event.type === 'permission_asked') {
    return {
      ...state,
      agentEvents: [
        ...state.agentEvents,
        createRequestScopedEvent(
          'agent_thinking',
          `等待权限：${event.toolName}${event.previewAction ? ` · ${event.previewAction}` : ''}`,
          event.requestId,
        ),
      ],
    };
  }

  if (event.type === 'permission_replied') {
    const clearedState = clearResolvedPendingPermissionToolCalls(
      state,
      event.requestId,
      event.decision,
    );
    return {
      ...clearedState,
      agentEvents: [
        ...clearedState.agentEvents,
        createRequestScopedEvent(
          'agent_done',
          `权限已响应：${formatPermissionDecision(event.decision)}`,
          event.requestId,
        ),
      ],
    };
  }

  if (event.type === 'question_asked') {
    return {
      ...state,
      agentEvents: [
        ...state.agentEvents,
        createRequestScopedEvent('agent_thinking', `等待回答：${event.title}`, event.requestId),
      ],
    };
  }

  if (event.type === 'question_replied') {
    return {
      ...state,
      agentEvents: [
        ...state.agentEvents,
        createRequestScopedEvent(
          'agent_done',
          `问题已响应：${event.status === 'answered' ? '已回答' : '已忽略'}`,
          event.requestId,
        ),
      ],
    };
  }

  if (event.type === 'session_child') {
    return {
      ...state,
      agentEvents: [
        ...state.agentEvents,
        createEvent('agent_done', `已创建子会话：${event.title ?? event.sessionId}`),
      ],
    };
  }

  if (event.type === 'audit_ref') {
    return {
      ...state,
      agentEvents: [...state.agentEvents, createEvent('agent_thinking', '已记录审计引用')],
    };
  }

  if (
    event.type === 'text_delta' ||
    event.type === 'tool_call_delta' ||
    event.type === 'done' ||
    event.type === 'error'
  ) {
    return applyChatRightPanelChunk(state, event);
  }

  return state;
}

function resolveCompactionPanelId(event: Extract<RunEvent, { type: 'compaction' }>): string {
  const eventId = typeof event.eventId === 'string' ? event.eventId.trim() : '';
  const automaticRound = eventId.match(
    /^(.*:auto-compact:\d+)(?::[^:]+)?:(?:started|completed|failed)$/,
  )?.[1];
  if (event.trigger === 'automatic' && automaticRound) return `compaction:${automaticRound}`;

  const runId = typeof event.runId === 'string' ? event.runId.trim() : '';
  if (runId.length > 0) {
    return `compaction:${runId}`;
  }

  if (eventId.length > 0) {
    return `compaction:${eventId.replace(/:compaction:(?:started|completed|failed|request-failed)$/, ':compaction')}`;
  }

  return createId('compaction');
}

function applyTaskUpdateEvent(
  state: ChatRightPanelState,
  event: ChatTaskUpdateEvent,
): ChatRightPanelState {
  const taskStatus = normalizeTaskStatus(event.status);
  const existingTask = state.planTasks.find((task) => task.id === event.taskId);
  const parentTaskId = event.parentTaskId ?? existingTask?.parentTaskId;
  const planTasks = upsertById(state.planTasks, event.taskId, {
    id: event.taskId,
    label: event.label,
    status: taskStatus,
    parentTaskId,
    assignedAgent: event.assignedAgent ?? existingTask?.assignedAgent,
    category: event.category ?? existingTask?.category,
    requestedSkills: event.requestedSkills ?? existingTask?.requestedSkills,
    result: event.result ?? existingTask?.result,
    errorMessage: event.errorMessage ?? existingTask?.errorMessage,
    terminalReason: event.reason ?? existingTask?.terminalReason,
    timeoutSource: event.timeoutSource ?? existingTask?.timeoutSource,
  });

  const dagNodes = upsertById(state.dagNodes, event.taskId, {
    id: event.taskId,
    label: event.label,
    type: 'tool' as const,
    status:
      taskStatus === 'in_progress'
        ? ('running' as const)
        : taskStatus === 'done'
          ? ('completed' as const)
          : taskStatus === 'pending'
            ? ('pending' as const)
            : taskStatus === 'cancelled'
              ? ('skipped' as const)
              : ('failed' as const),
  });
  const dagEdges = [
    ...state.dagEdges.filter((edge) => edge.target !== event.taskId),
    {
      id: `${parentTaskId ?? ORCHESTRATOR_ID}->${event.taskId}`,
      source: parentTaskId ?? ORCHESTRATOR_ID,
      target: event.taskId,
      label: parentTaskId ? '子任务' : '计划',
    },
  ];

  const label =
    event.status === 'cancelled' ? `任务已取消：${event.label}` : `任务状态更新：${event.label}`;

  const agentEventLabel = buildTaskEventLabel(
    label,
    event.assignedAgent,
    event.result,
    event.errorMessage,
    event.reason,
    event.timeoutSource,
  );

  return {
    ...state,
    planTasks,
    dagNodes,
    dagEdges,
    agentEvents: [...state.agentEvents, createEvent('agent_thinking', agentEventLabel)],
  };
}

function normalizeTaskStatus(status: ChatTaskUpdateEvent['status']): ChatPlanTaskStatus {
  return status;
}

function buildTaskEventLabel(
  base: string,
  assignedAgent?: string,
  result?: string,
  errorMessage?: string,
  reason?: string,
  timeoutSource?: TaskTimeoutSource | Extract<RunEvent, { type: 'task_update' }>['timeoutSource'],
): string {
  const parts: string[] = [base];
  if (assignedAgent) parts.push(`代理：${assignedAgent}`);
  if (reason === 'timeout') {
    const timeoutLabel = timeoutSource === 'first_response' ? '首响应未到' : '超时';
    parts.push(`原因：${timeoutLabel}`);
  } else if (reason) parts.push(`原因：${reason}`);
  if (errorMessage) parts.push(`错误：${truncate(errorMessage, 60)}`);
  else if (result) parts.push(`结果：${truncate(result, 60)}`);
  return parts.join(' · ');
}

const TOOL_SEARCH_LABEL: Record<ToolSearchStatus, string> = {
  in_progress: '正在准备工具搜索…',
  searching: '正在搜索可用工具…',
  completed: '工具搜索完成',
};

function applyToolSearchEvent(
  state: ChatRightPanelState,
  chunk: Extract<StreamChunk, { type: 'tool_search' }>,
): ChatRightPanelState {
  const label = TOOL_SEARCH_LABEL[chunk.status];
  const hasExistingSearchEvent = state.agentEvents.some(
    (event) => event.type === 'tool_search' && event.label === label,
  );
  if (hasExistingSearchEvent) {
    return state;
  }
  return {
    ...state,
    agentEvents: [...state.agentEvents, createEvent('tool_search', label)],
  };
}

function applyToolCallDelta(
  state: ChatRightPanelState,
  chunk: Extract<StreamChunk, { type: 'tool_call_delta' }>,
): ChatRightPanelState {
  const existingToolCall = state.toolCalls.find((item) => item.toolCallId === chunk.toolCallId);
  const nextInputText = (existingToolCall?.inputText ?? '') + chunk.inputDelta;
  const nextInput = parseToolInput(nextInputText);

  const toolCalls = upsertById(state.toolCalls, chunk.toolCallId, {
    toolCallId: chunk.toolCallId,
    toolName: chunk.toolName,
    inputText: nextInputText,
    input: nextInput,
    ...(typeof chunk.requestId === 'string'
      ? { requestId: chunk.requestId }
      : existingToolCall?.requestId
        ? { requestId: existingToolCall.requestId }
        : {}),
    status: 'running' as const,
  });

  const planTasks = upsertById(state.planTasks, chunk.toolCallId, {
    id: chunk.toolCallId,
    label: chunk.toolName,
    status: 'in_progress' as const,
  });

  const dagNodes = upsertById(state.dagNodes, chunk.toolCallId, {
    id: chunk.toolCallId,
    label: chunk.toolName,
    type: 'tool' as const,
    status: 'running' as const,
  });

  const dagEdges = state.dagEdges.some((edge) => edge.target === chunk.toolCallId)
    ? state.dagEdges
    : [
        ...state.dagEdges,
        {
          id: `${ORCHESTRATOR_ID}->${chunk.toolCallId}`,
          source: ORCHESTRATOR_ID,
          target: chunk.toolCallId,
          label: '调用',
        },
      ];

  const hasToolEvent = state.agentEvents.some(
    (event) => event.type === 'tool_call' && event.label === `调用 ${chunk.toolName}`,
  );
  const agentEvents = hasToolEvent
    ? state.agentEvents
    : [...state.agentEvents, createEvent('tool_call', `调用 ${chunk.toolName}`)];

  return {
    ...state,
    toolCalls,
    planTasks,
    dagNodes,
    dagEdges,
    agentEvents,
  };
}

function applyToolProgressEvent(
  state: ChatRightPanelState,
  event: Extract<RunEvent, { type: 'tool_progress' }>,
): ChatRightPanelState {
  const existing = state.toolCalls.find((item) => item.toolCallId === event.toolCallId);
  // 结果已结算后的迟到 progress 不得把工具降级回 running，也不能重新写回
  // 半成品 batchProgress。paused 是待审批态，批准后的 progress 应恢复 running。
  if (existing?.status === 'completed' || existing?.status === 'failed') {
    return state;
  }
  const resumedFromPause = existing?.status === 'paused';
  const toolCalls = upsertById(state.toolCalls, event.toolCallId, {
    toolCallId: event.toolCallId,
    toolName: event.toolName,
    inputText: existing?.inputText ?? '',
    input: existing?.input ?? {},
    ...(typeof event.clientRequestId === 'string'
      ? { requestId: event.clientRequestId }
      : existing?.requestId
        ? { requestId: existing.requestId }
        : {}),
    output: existing?.output,
    isError: existing?.isError,
    // tool_progress 可能晚于 tool_result 到达：必须保留已写入的截图附件。
    ...(existing?.attachments ? { attachments: existing.attachments } : {}),
    ...(existing?.resumedAfterApproval ? { resumedAfterApproval: true } : {}),
    ...(resumedFromPause
      ? {}
      : existing?.pendingPermissionRequestId
        ? { pendingPermissionRequestId: existing.pendingPermissionRequestId }
        : {}),
    status: 'running',
    batchProgress: {
      subTools: event.subTools,
      completedCount: event.completedCount,
      totalCount: event.totalCount,
    },
  });

  // 待审批 → 运行中：把右侧计划与 DAG 节点也同步回进行中，否则面板会停在
  // “待审批 / pending”，与工具卡片的实时输出矛盾。
  const planTasks = resumedFromPause
    ? upsertById(state.planTasks, event.toolCallId, {
        id: event.toolCallId,
        label: event.toolName,
        status: 'in_progress' as const,
      })
    : state.planTasks;
  const dagNodes = resumedFromPause
    ? upsertById(state.dagNodes, event.toolCallId, {
        id: event.toolCallId,
        label: event.toolName,
        type: 'tool' as const,
        status: 'running' as const,
      })
    : state.dagNodes;

  return {
    ...state,
    toolCalls,
    planTasks,
    dagNodes,
  };
}

function applyToolResultEvent(
  state: ChatRightPanelState,
  event: Extract<RunEvent, { type: 'tool_result' }>,
): ChatRightPanelState {
  const isPendingPermission = hasActivePendingPermissionRequest(event);
  const resumedAfterApproval = event.resumedAfterApproval === true;
  const status = isPendingPermission
    ? ('paused' as const)
    : event.isError
      ? ('failed' as const)
      : ('completed' as const);
  const existing = state.toolCalls.find((item) => item.toolCallId === event.toolCallId);
  const toolCalls = upsertById(state.toolCalls, event.toolCallId, {
    toolCallId: event.toolCallId,
    toolName: event.toolName,
    inputText: existing?.inputText ?? '',
    input: existing?.input ?? {},
    ...(typeof event.clientRequestId === 'string' ? { requestId: event.clientRequestId } : {}),
    output: event.output,
    isError: isPendingPermission ? false : event.isError,
    // 附件只在本次 result 携带时覆盖；否则沿用已有值，避免同一 toolCallId
    // 的后续事件（tool_progress / 重复 result）把截图抹掉。
    ...(event.attachments && event.attachments.length > 0
      ? { attachments: event.attachments }
      : existing?.attachments
        ? { attachments: existing.attachments }
        : {}),
    pendingPermissionRequestId: event.pendingPermissionRequestId,
    ...(resumedAfterApproval ? { resumedAfterApproval: true } : {}),
    status,
  });

  const planTasks = upsertById(state.planTasks, event.toolCallId, {
    id: event.toolCallId,
    label: event.toolName,
    status: isPendingPermission
      ? ('pending' as const)
      : event.isError
        ? ('failed' as const)
        : ('done' as const),
    terminalReason: event.reason,
  });

  const dagNodes = upsertById(state.dagNodes, event.toolCallId, {
    id: event.toolCallId,
    label: event.toolName,
    type: 'tool' as const,
    status: isPendingPermission
      ? ('pending' as const)
      : event.isError
        ? ('failed' as const)
        : ('completed' as const),
  });

  return {
    ...state,
    toolCalls,
    planTasks,
    dagNodes,
    agentEvents: [
      ...state.agentEvents,
      createRequestScopedEvent(
        isPendingPermission ? 'agent_thinking' : event.isError ? 'agent_error' : 'tool_done',
        isPendingPermission
          ? `等待权限：${event.toolName}`
          : event.isError
            ? event.reason === 'timeout'
              ? `工具超时：${event.toolName}`
              : resumedAfterApproval
                ? `审批后执行失败：${event.toolName}`
                : `工具失败：${event.toolName}`
            : `工具完成：${event.toolName}`,
        event.clientRequestId,
        isPendingPermission || event.isError
          ? event.reason === 'timeout'
            ? `原因：超时 · ${describeToolOutput(event.output)}`
            : resumedAfterApproval
              ? `审批已通过并恢复执行。
${describeToolOutput(event.output)}`
              : describeToolOutput(event.output)
          : undefined,
      ),
    ],
  };
}

function finalizeRun(
  state: ChatRightPanelState,
  status: 'completed' | 'failed' | 'paused',
  error?: string,
): ChatRightPanelState {
  const nextPlanStatus =
    status === 'completed'
      ? ('done' as const)
      : status === 'paused'
        ? ('pending' as const)
        : ('failed' as const);
  const nextToolStatus =
    status === 'completed'
      ? ('completed' as const)
      : status === 'paused'
        ? ('paused' as const)
        : ('failed' as const);
  const nextNodeStatus =
    status === 'completed'
      ? ('completed' as const)
      : status === 'paused'
        ? ('paused' as const)
        : ('failed' as const);

  const planTasks = state.planTasks.map((task) => ({
    ...task,
    status:
      status === 'completed' && task.status === 'failed'
        ? ('failed' as const)
        : status === 'completed' && task.status === 'cancelled'
          ? ('cancelled' as const)
          : nextPlanStatus,
  }));

  const toolCalls = state.toolCalls.map((item) => ({
    ...item,
    status:
      status === 'completed' && item.status === 'failed' ? ('failed' as const) : nextToolStatus,
  }));

  const dagNodes = state.dagNodes.map((node) => ({
    ...node,
    status:
      status === 'completed' && node.status === 'failed'
        ? ('failed' as const)
        : status === 'completed' && node.status === 'skipped'
          ? ('skipped' as const)
          : nextNodeStatus,
  }));

  const finalEvent =
    status === 'completed'
      ? createEvent('agent_done', '流式响应完成')
      : status === 'paused'
        ? createEvent('agent_thinking', '等待权限审批')
        : createEvent('agent_error', '流式响应失败', error);

  const historyEntry = planTasks.length
    ? {
        id: createId('plan'),
        title: state.currentGoal ? truncate(state.currentGoal, 24) : '最近一次工具计划',
        goal: state.currentGoal,
        status,
        createdAt: Date.now(),
        steps: planTasks.map((task, index) =>
          createStep(index, task.label, status === 'completed' ? 'completed' : 'failed'),
        ),
      }
    : null;

  return {
    ...state,
    planTasks,
    toolCalls,
    dagNodes,
    agentEvents: [...state.agentEvents, finalEvent],
    planHistory: historyEntry ? [historyEntry, ...state.planHistory] : state.planHistory,
  };
}

function createEvent(type: AgentVizEvent['type'], label: string, error?: string): AgentVizEvent {
  return {
    id: createId('event'),
    ts: Date.now(),
    type,
    agentId: AGENT_ID,
    agentName: AGENT_NAME,
    label,
    ...(error ? { error } : {}),
  };
}

function createRequestScopedEvent(
  type: AgentVizEvent['type'],
  label: string,
  requestId?: string,
  error?: string,
): AgentVizEvent {
  return {
    ...createEvent(type, label, error),
    ...(requestId ? { requestId } : {}),
  };
}

function createStep(index: number, title: string, status: StepRowProps['status']): StepRowProps {
  return {
    id: createId('step'),
    index: index + 1,
    title,
    status,
  };
}

function parseToolInput(inputText: string): Record<string, unknown> {
  const normalized = inputText.trim();
  if (normalized.length === 0) {
    return {};
  }

  try {
    const parsed = JSON.parse(normalized) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return { raw: normalized };
  }
  return { raw: normalized };
}

function upsertById<T extends { id: string }>(items: T[], id: string, nextItem: T): T[];
function upsertById<T extends { toolCallId: string }>(items: T[], id: string, nextItem: T): T[];
function upsertById<T>(items: T[], id: string, nextItem: T): T[] {
  const index = items.findIndex((item) => {
    if (typeof item !== 'object' || item === null) return false;
    if ('id' in item && typeof item.id === 'string') return item.id === id;
    if ('toolCallId' in item && typeof item.toolCallId === 'string') return item.toolCallId === id;
    return false;
  });
  if (index === -1) return [...items, nextItem];
  return items.map((item, itemIndex) => (itemIndex === index ? nextItem : item));
}

function createId(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2, 10)}`;
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

function formatPermissionDecision(
  decision: Extract<RunEvent, { type: 'permission_replied' }>['decision'],
): string {
  switch (decision) {
    case 'once':
      return '本次允许';
    case 'session':
      return '本会话允许';
    case 'permanent':
      return '永久允许';
    case 'reject':
      return '已拒绝';
  }
}

const TOOL_OUTPUT_TEXT_KEYS = [
  'error',
  'errorMessage',
  'message',
  'stderr',
  'output',
  'stdout',
  'detail',
  'reason',
  'result',
] as const;

/**
 * 从工具输出中提取可读的失败/结果描述。此前直接 `JSON.stringify(output)`，
 * 会让右栏 Agent 活动把整个信封以原始 JSON 展示，而不是人能读的原因。
 */
function describeToolOutput(output: unknown): string {
  if (typeof output === 'string') return output;
  if (typeof output === 'number' || typeof output === 'boolean') return String(output);
  if (Array.isArray(output)) {
    return output.length > 0 ? `数组（${output.length} 项）` : '无输出';
  }
  if (!output || typeof output !== 'object') return '无输出';

  const record = output as Record<string, unknown>;
  for (const key of TOOL_OUTPUT_TEXT_KEYS) {
    const value = record[key];
    if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  }

  const keys = Object.keys(record);
  return keys.length > 0 ? `字段：${keys.slice(0, 4).join('、')}` : '无输出';
}
