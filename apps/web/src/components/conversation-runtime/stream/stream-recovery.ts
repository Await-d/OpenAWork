import type {
  ModifiedFilesSummaryContent,
  RunEvent,
  UpstreamRouteDescriptor,
  UpstreamStreamSummary,
} from '@openAwork/shared';
import type { SessionStateStatus } from '../session/session-runtime.js';
import {
  hasActivePendingPermissionRequest,
  parseToolCallInputText,
  readAssistantTracePayload,
  type AssistantTraceToolCall,
  type ChatMessage,
  type ChatMessagePart,
} from '../messages/support.js';
import { mergeChatBackendUsageSnapshot, type ChatBackendUsageSnapshot } from './stream-usage.js';
import {
  appendStreamingThinkingChunk,
  markStreamingThinkingChunkEnded,
  type StreamingThinkingBlock,
} from './streaming-thinking.js';
import {
  appendStreamingTextDelta,
  appendStreamingThinkingDelta,
  applyToolResultToStreamingSegment,
  markStreamingReasoningSegmentEnded,
  upsertStreamingToolSegment,
} from './streaming-segments.js';
import { collectCommittedToolCallIds } from './committed-tool-call-ids.js';

export interface RecoveredActiveAssistantStream {
  /**
   * 这份快照的正文/思考/工具**覆盖到的最大 run event seq**（排他游标）。
   *
   * 用途只有一个：attach 时告诉网关「本端已经拥有到哪个 seq 的内容」。缺了它，
   * 客户端只能在「从最新 seq 接」（接入前内容全丢）与「从 0 重放」（内容重复两遍）
   * 之间二选一 —— 正是多端同看一条会话时「另一端从回复中段开始显示」的成因。
   *
   * null 表示**无法确定**（没有活跃 scope，或本次 recovery 没带回游标）：调用方此时
   * 必须退回 0 重放，不得把它当成「内容已到末尾」。
   */
  lastSeq: number | null;
  messageId: string | null;
  modifiedFilesSummary?: ModifiedFilesSummaryContent;
  parts: ChatMessagePart[];
  startedAt: number | null;
  text: string;
  thinkingBlocks: StreamingThinkingBlock[];
  toolCalls: AssistantTraceToolCall[];
  upstreamRoute?: UpstreamRouteDescriptor;
  usage: ChatBackendUsageSnapshot | null;
  upstreamSummary?: UpstreamStreamSummary;
}

interface RecoverActiveAssistantStreamInput {
  activeStreamStartedAt?: number | null;
  hasActiveStream?: boolean;
  messages: ChatMessage[];
  runEvents: RunEvent[];
  /**
   * 本次 /recovery 带回的活跃 scope 高水位 seq（runEventCursor）。
   *
   * 重建出的内容覆盖的正是 0 到 runEventCursor 这一段，因此它同时就是这份快照的
   * 排他游标。没有它，快照只能声明「我不知道覆盖到哪」，attach 就只能整轮重放。
   */
  runEventCursor?: number | null;
  sessionStateStatus: SessionStateStatus | null;
}

function isRecoverableSessionStatus(
  status: SessionStateStatus | null,
): status is Extract<SessionStateStatus, 'paused' | 'running'> {
  return status === 'running' || status === 'paused';
}

function isTerminalRunEvent(event: RunEvent): boolean {
  return event.type === 'done' || event.type === 'error';
}

/**
 * 快照里是否有**可见的进行中内容**。
 *
 * `recoverActiveAssistantStream` 在「最后一轮已落库、下一轮还没开始」时会返回一个
 * 只带 `usage` / `upstreamSummary` 的空快照（见该函数内 `pendingRoundBoundary`）。
 * 这种快照不能撑起「流式中」：
 *
 * - 渲染层会据此构造一条 `status: 'streaming'` 的实时气泡；
 * - `mergeStreamingEntryIntoHistoricalEntries` 又会按 `clientRequestId` 精确匹配到
 *   历史上刚结束的那一轮，用这条**空 entry** 把它替换掉 —— 用户看到的是内容消失。
 *
 * 因此「是否在流式中」必须以内容为准，而不是「快照是否存在」。
 */
export function recoveredStreamHasVisibleContent(
  snapshot: RecoveredActiveAssistantStream,
): boolean {
  return (
    snapshot.text.length > 0 ||
    snapshot.thinkingBlocks.length > 0 ||
    snapshot.parts.length > 0 ||
    snapshot.toolCalls.length > 0
  );
}

function hasTextOverlap(left: string, right: string): boolean {
  const normalizedLeft = left.trim();
  const normalizedRight = right.trim();
  if (normalizedLeft.length === 0 || normalizedRight.length === 0) {
    return false;
  }

  return (
    normalizedLeft === normalizedRight ||
    normalizedLeft.startsWith(normalizedRight) ||
    normalizedRight.startsWith(normalizedLeft)
  );
}

function findRecoveredAssistantAnchor(input: {
  activeToolCallIds: ReadonlySet<string>;
  messages: ChatMessage[];
  text: string;
  thinkingBlocks: StreamingThinkingBlock[];
}): {
  messageId: string;
  modifiedFilesSummary?: ModifiedFilesSummaryContent;
  toolCalls: AssistantTraceToolCall[];
} | null {
  const activeReasoningText = input.thinkingBlocks
    .map((block) => block.text)
    .join('\n')
    .trim();

  for (let index = input.messages.length - 1; index >= 0; index -= 1) {
    const message = input.messages[index];
    if (message?.role !== 'assistant') {
      continue;
    }

    const assistantTrace = readAssistantTracePayload(message);
    if (!assistantTrace) {
      continue;
    }

    const traceToolCallIds = new Set(
      assistantTrace.toolCalls.map((toolCall) => toolCall.toolCallId).filter(Boolean),
    );
    const hasToolOverlap =
      input.activeToolCallIds.size > 0 &&
      [...input.activeToolCallIds].some((toolCallId) => traceToolCallIds.has(toolCallId));
    const hasReasoningOverlap = hasTextOverlap(
      activeReasoningText,
      (assistantTrace.reasoningBlocks ?? []).join('\n'),
    );
    const matchesAnchor =
      hasToolOverlap || hasTextOverlap(input.text, assistantTrace.text) || hasReasoningOverlap;

    if (!matchesAnchor) {
      continue;
    }

    return {
      messageId: message.id,
      ...(assistantTrace.modifiedFilesSummary
        ? { modifiedFilesSummary: assistantTrace.modifiedFilesSummary }
        : {}),
      toolCalls: assistantTrace.toolCalls,
    };
  }

  return null;
}

export function recoverActiveAssistantStream(
  input: RecoverActiveAssistantStreamInput,
): RecoveredActiveAssistantStream | null {
  const hasActiveStream = input.hasActiveStream === true;
  if (input.runEvents.length === 0) {
    return null;
  }

  if (!hasActiveStream && !isRecoverableSessionStatus(input.sessionStateStatus)) {
    return null;
  }

  if (input.sessionStateStatus === 'paused' && !hasActiveStream) {
    return null;
  }

  const activeStreamStartedAt = hasActiveStream ? (input.activeStreamStartedAt ?? null) : null;
  // 无论走哪个返回分支（含下面的「轮次边界空快照」）都必须带同一个游标：调用方用它
  // 判断「本地内容覆盖到哪」，缺失会被当成「没有任何内容」而从 0 重放。
  const lastSeq = typeof input.runEventCursor === 'number' ? input.runEventCursor : null;

  const activeRunId = input.runEvents.findLast((event) => {
    if (typeof event.runId !== 'string' || event.runId.length === 0) {
      return false;
    }

    return (
      typeof event.occurredAt !== 'number' ||
      activeStreamStartedAt === null ||
      event.occurredAt >= activeStreamStartedAt
    );
  })?.runId;
  if (!activeRunId) {
    return null;
  }

  const activeRunEvents = input.runEvents.filter((event) => {
    if (event.runId !== activeRunId) {
      return false;
    }

    return (
      typeof event.occurredAt !== 'number' ||
      activeStreamStartedAt === null ||
      event.occurredAt >= activeStreamStartedAt
    );
  });
  const latestActiveRunEvent = activeRunEvents.at(-1);
  if (!latestActiveRunEvent || isTerminalRunEvent(latestActiveRunEvent)) {
    return null;
  }

  let text = '';
  let thinkingBlocks: StreamingThinkingBlock[] = [];
  let usage: ChatBackendUsageSnapshot | null = null;
  let upstreamRoute: UpstreamRouteDescriptor | undefined;
  let upstreamSummary: UpstreamStreamSummary | undefined;
  let startedAt: number | null = null;
  let hasRenderableContent = false;
  const activeToolCallIds = new Set<string>();
  const toolInputTextByCallId = new Map<string, string>();
  const reasoningSegmentMeta = new Map<string, { blockKey: string }>();
  let parts: ChatMessagePart[] = [];
  const recoveryMessageId = '__recovery__';

  /**
   * 网关**每轮**落一条 assistant 消息、每轮发一次 `usage`，而 `runEvents` 是整个
   * run 的完整事件流（多轮全混在一起）。恢复快照只能代表**最后一个 `usage` 之后
   * 的进行中轮**：
   *
   * - 不切分时，恢复快照会把同一 run 里已落库的若干轮正文拼进一条虚拟消息。
   *   attach 随后把它当作「本轮已有片段」提交，于是同样的内容在历史上出现两次
   *   （一条来自落库消息、一条来自本地提交），`deduplicateOverlappingMessages`
   *   按 `clientRequestId` / `partId` 判重时会把后到者顶进旧槽位 —— 表现为同一批
   *   消息 id 的相对顺序发生变化。
   * - `usage` 只登记轮次、**不立刻切分**：本轮的工具结果在 `usage` 之后才到达，
   *   强行在 `usage` 处清空会把工具输出丢掉。
   * - 真正切分发生在**新一轮内容**到达时（文本 / 思考 / 工具调用），与实时链路
   *   `shouldStartNewRound` 的语义一致。
   */
  let pendingRoundBoundary = false;
  let highestCompletedRound: number | null = null;

  const startNewRoundIfAdvanced = (occurredAt: number | undefined): void => {
    if (!pendingRoundBoundary) {
      return;
    }
    pendingRoundBoundary = false;
    text = '';
    thinkingBlocks = [];
    parts = [];
    activeToolCallIds.clear();
    toolInputTextByCallId.clear();
    reasoningSegmentMeta.clear();
    hasRenderableContent = false;
    startedAt = typeof occurredAt === 'number' ? occurredAt : null;
  };

  /**
   * 本 run **声明过**的 toolCallId（全部来自 `tool_call_delta`）。
   *
   * 续跑（审批 / 提问回答后的 resume）会开一个**新 run**，并把上一轮已提交工具的
   * `tool_result` 再写一遍到新 run 的事件流里（网关回填审批 / 回答结果），而它的
   * `tool_call_delta` 留在旧 run 里。按 `activeRunEvents` 重建时这条 result 没有
   * 配对的 tool_call，会被「孤儿 tool_result 就地占位」规则插成一张**凭空多出来的
   * 工具卡** —— 历史消息里那张才是真的，于是同一张提问 / 工具卡在转录里出现两次
   * （现场反馈：「已回答的提问卡出现两次，刷新后仍在」，因为刷新后会话仍是 running、
   * attach 会再次按同一个 run 重建同一张幽灵卡）。
   *
   * 判据必须用**整段 run 的声明集合**，而不是「遍历到目前为止是否已见过该 id」：
   * wire 上 `tool_result` 合法地可以先于 `tool_call_delta` 到达（服务端快照从工具
   * 中段开始），那时仍必须就地占位、等后续 `tool_call_delta` 补齐 —— 那是既有不变量。
   */
  const declaredToolCallIds = new Set<string>();
  for (const event of activeRunEvents) {
    if (event.type === 'tool_call_delta') {
      declaredToolCallIds.add(event.toolCallId);
    }
  }

  /**
   * 历史消息里**已经渲染过**的 toolCallId。
   *
   * 只用来回答一个问题：「这条 result 属于已提交轮次吗？」本 run 没声明、但历史里
   * 已经有的，就是续跑回填 —— 必须跳过；本 run 没声明、历史里也没有的，是真正的
   * 孤儿结果（服务端快照从工具中段开始），仍要占位，否则工具输出在刷新后消失。
   *
   * 优先读 `parts`（normalize 后的消息都有，一次数组遍历即可）；只有旧格式消息
   * 缺 parts 时才回落到解析 trace —— 后者要 JSON.parse 整段正文，不能逐条无条件跑。
   */
  const committedToolCallIds = collectCommittedToolCallIds(input.messages);

  for (const event of activeRunEvents) {
    // 用户轮是**另一个方向**的消息（落库时 `role='user'`），不属于本轮助手输出的任何
    // 累加器：正文 / 思考 / 工具 / usage 都不该被它影响。
    //
    // 这里**显式**跳过，而不是依赖「没有匹配分支 → 自然落空」：后者是偶然正确，将来给
    // 本 reduce 增加分支时（比如按 `occurredAt` 分轮）会把它的字段静默吞进错误的累加器。
    //
    // 必须在 `startedAt` 赋值**之前**跳过：`startedAt` 取第一个事件的 `occurredAt`，
    // 而用户提问发生在助手开始输出之前——用它当起点会让「本轮开始时间」偏早一整段，
    // 首 token 延迟等观测值随之失真。
    if (event.type === 'user_message') {
      continue;
    }

    if (startedAt === null && typeof event.occurredAt === 'number') {
      startedAt = event.occurredAt;
    }

    if (event.type === 'text_delta') {
      startNewRoundIfAdvanced(event.occurredAt);
      text += event.delta;
      parts = appendStreamingTextDelta(parts, event.delta, recoveryMessageId);
      hasRenderableContent = true;
      continue;
    }

    if (event.type === 'thinking_delta') {
      startNewRoundIfAdvanced(event.occurredAt);
      thinkingBlocks = appendStreamingThinkingChunk(thinkingBlocks, event, {
        forceNewBlock: parts[parts.length - 1]?.type !== 'reasoning',
      });
      parts = appendStreamingThinkingDelta(parts, reasoningSegmentMeta, event, recoveryMessageId);
      hasRenderableContent = true;
      continue;
    }

    if (event.type === 'thinking_end') {
      thinkingBlocks = markStreamingThinkingChunkEnded(thinkingBlocks, event);
      parts = markStreamingReasoningSegmentEnded(parts, reasoningSegmentMeta, event);
      continue;
    }

    if (event.type === 'usage') {
      // 这里刻意**不传** `receivedAt`：重放的是历史事件，我们无法判断它与「当前轮
      // 开始时刻」的先后关系，据此叠加增量就可能重复计数。缺失该字段时上下文仪表会
      // 退回「只显示上报值」，等实时流的下一条 usage 到达即恢复正常。
      usage = mergeChatBackendUsageSnapshot(usage, event);
      // 迟到的重复 usage 不能把已经切过去的轮次再切一次。
      if (highestCompletedRound === null || event.round > highestCompletedRound) {
        highestCompletedRound = event.round;
        pendingRoundBoundary = true;
      }
      continue;
    }

    if (event.type === 'upstream_route') {
      upstreamRoute = {
        modelId: event.modelId,
        ...(event.providerId ? { providerId: event.providerId } : {}),
      };
      continue;
    }

    if ((event.type === 'done' || event.type === 'error') && event.upstreamSummary) {
      upstreamSummary = event.upstreamSummary;
      continue;
    }

    if (event.type === 'tool_call_delta') {
      startNewRoundIfAdvanced(event.occurredAt);
      activeToolCallIds.add(event.toolCallId);
      const inputText = `${toolInputTextByCallId.get(event.toolCallId) ?? ''}${event.inputDelta}`;
      toolInputTextByCallId.set(event.toolCallId, inputText);
      parts = upsertStreamingToolSegment(parts, {
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        input: parseToolCallInputText(inputText),
        status: 'running',
      });
      hasRenderableContent = true;
      continue;
    }

    if (event.type === 'tool_result') {
      // 见 `declaredToolCallIds` / `committedToolCallIds`：本 run 没声明过、而历史消息
      // 里**已经有**这个工具 ⇒ 这是续跑把上一轮结果回填进新 run，历史那张才是真的，
      // 在这里再插一张占位卡就是「同一张工具卡出现两次」（刷新后 attach 会按同一个 run
      // 再建一次，所以不会自愈）。
      //
      // 反过来，本 run 没声明、历史里也没有的是**真孤儿**（服务端快照从工具中段开始），
      // 仍必须占位，否则那份工具输出在刷新后消失。
      if (
        !declaredToolCallIds.has(event.toolCallId) &&
        committedToolCallIds.has(event.toolCallId)
      ) {
        continue;
      }
      activeToolCallIds.add(event.toolCallId);
      const hasPendingPermission = hasActivePendingPermissionRequest(event);
      parts = applyToolResultToStreamingSegment(parts, {
        toolCallId: event.toolCallId,
        output: event.output,
        isError: hasPendingPermission ? false : event.isError,
        status: hasPendingPermission ? 'paused' : event.isError ? 'failed' : 'completed',
        ...(event.attachments && event.attachments.length > 0
          ? { attachments: event.attachments }
          : {}),
        ...(hasPendingPermission && event.pendingPermissionRequestId
          ? { pendingPermissionRequestId: event.pendingPermissionRequestId }
          : {}),
        ...(event.resumedAfterApproval ? { resumedAfterApproval: true } : {}),
      });
      hasRenderableContent = true;
    }
  }

  if (pendingRoundBoundary) {
    // 最后一条 `usage` 之后没有任何新一轮内容：**当前没有进行中的轮**。
    //
    // 此刻留在缓冲区里的 `text` / `parts` 属于刚刚结束、并且已经由
    // `finalizeAssistant` 落库的那一轮（`usage` 是轮结束信号，先落库后发出）。
    // 把它当成「本轮已有片段」返回，attach 就会用 `usage.round + 1` 的键把同一批
    // 内容再提交一条，本地副本随即在判重里顶掉历史槽位 —— 正是要修的错位。
    //
    // 返回**空内容快照**而不是 null：null 会被上层当成「这一拍问不出结果」并继续
    // 沿用它自己的旧快照，旧内容照样会被播种。
    return {
      lastSeq,
      messageId: null,
      parts: [],
      startedAt: null,
      text: '',
      thinkingBlocks: [],
      toolCalls: [],
      ...(upstreamRoute ? { upstreamRoute } : {}),
      usage,
      ...(upstreamSummary ? { upstreamSummary } : {}),
    };
  }

  if (!hasRenderableContent) {
    return null;
  }

  const recoveredAssistantAnchor = findRecoveredAssistantAnchor({
    activeToolCallIds,
    messages: input.messages,
    text,
    thinkingBlocks,
  });
  const anchoredToolCallsById = new Map(
    (recoveredAssistantAnchor?.toolCalls ?? []).flatMap((toolCall) =>
      toolCall.toolCallId ? [[toolCall.toolCallId, toolCall] as const] : [],
    ),
  );
  const recoveredToolCalls = parts.flatMap((part): AssistantTraceToolCall[] => {
    if (part.type !== 'tool') {
      return [];
    }
    const anchored = anchoredToolCallsById.get(part.toolCallId);
    return [
      {
        ...anchored,
        toolCallId: part.toolCallId,
        toolName: part.toolName || anchored?.toolName || 'tool',
        input: part.input,
        ...(part.output !== undefined ? { output: part.output } : {}),
        ...(part.isError !== undefined ? { isError: part.isError } : {}),
        ...(part.pendingPermissionRequestId
          ? { pendingPermissionRequestId: part.pendingPermissionRequestId }
          : {}),
        ...(part.resumedAfterApproval ? { resumedAfterApproval: true } : {}),
        ...(part.status ? { status: part.status } : {}),
      },
    ];
  });

  return {
    lastSeq,
    messageId: recoveredAssistantAnchor?.messageId ?? null,
    ...(recoveredAssistantAnchor?.modifiedFilesSummary
      ? { modifiedFilesSummary: recoveredAssistantAnchor.modifiedFilesSummary }
      : {}),
    startedAt,
    parts,
    text,
    thinkingBlocks,
    toolCalls:
      recoveredToolCalls.length > 0
        ? recoveredToolCalls
        : (recoveredAssistantAnchor?.toolCalls ?? []),
    ...(upstreamRoute ? { upstreamRoute } : {}),
    usage,
    ...(upstreamSummary ? { upstreamSummary } : {}),
  };
}
