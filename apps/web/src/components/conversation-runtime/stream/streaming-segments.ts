/**
 * Helpers for accumulating ordered chat-message parts during streaming.
 *
 * Background
 * ----------
 * Live streaming events arrive in three flavours: `text_delta`,
 * `thinking_delta`, and `tool_call_delta`. The legacy live-render code paths
 * appended each kind into a *separate* React state slot (string buffer, block
 * array, tool-call map) and only re-assembled them at render time using
 * `partsFromAssistantTrace`, which forced a fixed `reasoning → text → tool`
 * ordering. That made interleaved sequences (e.g. `tool → text → tool`)
 * collapse into a non-faithful render, and produced a visible mismatch with
 * the gateway's persisted ordering after a refresh.
 *
 * The helpers here let us mirror the wire-arrival ordering directly:
 * each delta extends the trailing same-kind segment when possible, otherwise
 * it opens a new segment positioned at the current end of the list. The
 * resulting `ChatMessagePart[]` is consumed by the live renderer (so the UI
 * matches the wire order) and by `closeCurrentStreamingRoundIntoMessage`
 * (so committed round messages also reflect that order before the gateway
 * refresh replaces them with persisted truth).
 */
import type {
  BatchSubToolProgress,
  InputImageContent,
  StreamThinkingChunk,
} from '@openAwork/shared';
import type { ChatMessagePart, ChatToolPart } from '../messages/support.js';
import type { StreamingThinkingBlock } from './streaming-thinking.js';

/**
 * Build a stable identity key for a reasoning chunk so subsequent deltas of
 * the *same* reasoning block extend a single segment. Mirrors the keying
 * logic in `streaming-thinking.ts` and the gateway's
 * `buildReasoningBlockKey` so wire-key shapes line up across the boundary.
 */
function streamingThinkingBlockKey(
  chunk: Pick<StreamThinkingChunk, 'itemId' | 'outputIndex' | 'summaryIndex'>,
): string {
  if (typeof chunk.itemId === 'string' && chunk.itemId.trim().length > 0) {
    return `item:${chunk.itemId}:output:${chunk.outputIndex ?? -1}:summary:${chunk.summaryIndex ?? -1}`;
  }
  if (typeof chunk.outputIndex === 'number' || typeof chunk.summaryIndex === 'number') {
    return `indexed:${chunk.outputIndex ?? -1}:summary:${chunk.summaryIndex ?? -1}`;
  }
  return 'legacy:0';
}

interface ReasoningSegmentMeta {
  /** Stable key derived from the chunk's identity fields. */
  blockKey: string;
}

/**
 * Append a `text_delta` to the ordered segment list, extending the trailing
 * text segment if present (so chained text deltas coalesce into one part).
 */
export function appendStreamingTextDelta(
  segments: ChatMessagePart[],
  delta: string,
  messageId: string,
): ChatMessagePart[] {
  if (delta.length === 0) return segments;
  const next = segments.slice();
  const last = next[next.length - 1];
  if (last && last.type === 'text') {
    next[next.length - 1] = { ...last, text: last.text + delta };
    return next;
  }
  const textIndex = countByType(next, 'text');
  next.push({
    id: textIndex === 0 ? `${messageId}:text` : `${messageId}:text:${textIndex}`,
    type: 'text',
    text: delta,
  });
  return next;
}

/**
 * Append a `thinking_delta` chunk to the ordered segment list.
 *
 * Ordering rule (must match the gateway's persistence ordering): only the
 * *trailing* segment is considered for in-place extension. If the last
 * segment is a reasoning segment with the same `blockKey`, we extend it;
 * otherwise a new reasoning segment is opened at the current end of the
 * list, even if an *earlier* segment shares the same `blockKey`. This
 * preserves the wire-arrival ordering when the LLM interleaves reasoning,
 * text, and tool calls (e.g. reasoning_A → text → reasoning_A continues
 * → tool: rendered as [reasoning_A_part1, text, reasoning_A_part2, tool],
 * not [reasoning_A_combined, text, tool]).
 *
 * `metaByPartId` carries the `blockKey` per reasoning part so we can match
 * later deltas without leaking it into the public `ChatMessagePart` shape.
 */
export function appendStreamingThinkingDelta(
  segments: ChatMessagePart[],
  metaByPartId: Map<string, ReasoningSegmentMeta>,
  chunk: Pick<
    StreamThinkingChunk,
    'delta' | 'itemId' | 'outputIndex' | 'summaryIndex' | 'occurredAt'
  >,
  messageId: string,
): ChatMessagePart[] {
  if (chunk.delta.length === 0) return segments;
  const blockKey = streamingThinkingBlockKey(chunk);
  const last = segments[segments.length - 1];
  const lastMeta = last && last.type === 'reasoning' ? metaByPartId.get(last.id) : undefined;
  if (last && last.type === 'reasoning' && lastMeta?.blockKey === blockKey) {
    const next = segments.slice();
    next[next.length - 1] = {
      ...last,
      text: last.text + chunk.delta,
      ...(last.startedAt === undefined && typeof chunk.occurredAt === 'number'
        ? { startedAt: chunk.occurredAt }
        : {}),
    };
    return next;
  }
  const next = segments.slice();
  const newPartId = `${messageId}:reasoning:${countByType(next, 'reasoning')}`;
  metaByPartId.set(newPartId, { blockKey });
  next.push({
    id: newPartId,
    type: 'reasoning',
    text: chunk.delta,
    ...(typeof chunk.occurredAt === 'number' ? { startedAt: chunk.occurredAt } : {}),
  });
  return next;
}

/**
 * Mark every reasoning segment that shares the chunk's `blockKey` as ended,
 * recording `endedAt` so the UI can render duration. Marking *all* matching
 * segments matters now that a single reasoning block may be split across
 * multiple non-contiguous segments (when text/tool segments interleave) —
 * otherwise the earlier slices would render as "still thinking" forever.
 * No-op if no segment matches.
 */
export function markStreamingReasoningSegmentEnded(
  segments: ChatMessagePart[],
  metaByPartId: Map<string, ReasoningSegmentMeta>,
  chunk: { itemId?: string; outputIndex?: number; summaryIndex?: number; occurredAt?: number },
): ChatMessagePart[] {
  const endedAt = chunk.occurredAt ?? Date.now();
  const hasIdentity =
    (typeof chunk.itemId === 'string' && chunk.itemId.trim().length > 0) ||
    typeof chunk.outputIndex === 'number' ||
    typeof chunk.summaryIndex === 'number';
  let mutated = false;
  const next = segments.map((segment) => {
    if (!segment || segment.type !== 'reasoning') return segment;
    const meta = metaByPartId.get(segment.id);
    if (hasIdentity && meta?.blockKey !== streamingThinkingBlockKey(chunk)) return segment;
    if (segment.endedAt !== undefined) return segment;
    mutated = true;
    return { ...segment, endedAt };
  });
  return mutated ? next : segments;
}

/**
 * Append or update a tool segment for a `tool_call_delta`. Each `toolCallId`
 * gets exactly one segment, positioned where it first appeared in the wire
 * stream. Subsequent argument deltas update the tool's `input` (parsed) on
 * that same segment.
 */
export function upsertStreamingToolSegment(
  segments: ChatMessagePart[],
  toolCall: {
    toolCallId: string;
    toolName: string;
    input: Record<string, unknown>;
    status?: 'running' | 'paused' | 'completed' | 'failed';
    output?: unknown;
    isError?: boolean;
    pendingPermissionRequestId?: string;
    resumedAfterApproval?: boolean;
    kind?: 'agent' | 'mcp' | 'skill' | 'tool';
    /** tool result 的图片附件（`computer_use` 最终截图）；无附件时保持 undefined。 */
    attachments?: InputImageContent[];
  },
): ChatMessagePart[] {
  const next = segments.slice();
  const matchIndex = next.findIndex(
    (segment) => segment.type === 'tool' && segment.toolCallId === toolCall.toolCallId,
  );
  if (matchIndex >= 0) {
    const existing = next[matchIndex];
    if (existing && existing.type === 'tool') {
      // 占位段可能因先到的 tool_result 已进入终态；后续 tool_call_delta
      // 只携带 'running'，不得把它降级回运行中，否则先到结果的 status
      // 会被覆盖。
      const existingIsTerminal = existing.status !== undefined && existing.status !== 'running';
      const nextStatus =
        toolCall.status === 'running' && existingIsTerminal ? existing.status : toolCall.status;
      next[matchIndex] = {
        ...existing,
        toolName: toolCall.toolName || existing.toolName,
        input: toolCall.input,
        ...(nextStatus ? { status: nextStatus } : {}),
        ...(toolCall.output !== undefined ? { output: toolCall.output } : {}),
        ...(toolCall.isError !== undefined ? { isError: toolCall.isError } : {}),
        ...(toolCall.kind ? { kind: toolCall.kind } : {}),
        ...(toolCall.attachments && toolCall.attachments.length > 0
          ? { attachments: toolCall.attachments }
          : {}),
        ...(toolCall.pendingPermissionRequestId
          ? { pendingPermissionRequestId: toolCall.pendingPermissionRequestId }
          : {}),
        ...(toolCall.resumedAfterApproval ? { resumedAfterApproval: true } : {}),
      };
    }
    return next;
  }
  next.push({
    id: toolCall.toolCallId,
    type: 'tool',
    toolCallId: toolCall.toolCallId,
    toolName: toolCall.toolName,
    input: toolCall.input,
    status: toolCall.status ?? 'running',
    ...(toolCall.kind ? { kind: toolCall.kind } : {}),
    ...(toolCall.output !== undefined ? { output: toolCall.output } : {}),
    ...(toolCall.isError !== undefined ? { isError: toolCall.isError } : {}),
    ...(toolCall.attachments && toolCall.attachments.length > 0
      ? { attachments: toolCall.attachments }
      : {}),
    ...(toolCall.pendingPermissionRequestId
      ? { pendingPermissionRequestId: toolCall.pendingPermissionRequestId }
      : {}),
    ...(toolCall.resumedAfterApproval ? { resumedAfterApproval: true } : {}),
  });
  return next;
}

/**
 * 把 `tool_progress` 的实时快照写回对应工具段的 `input._batchProgress`。
 *
 * 运行中的 bash / batch / computer_use / run_code 卡片都从 `input._batchProgress`
 * 读取实时输出；只更新 `liveToolCalls` 不会触发渲染（streamingSegments 才是当前
 * 流的渲染源），长命令因此会一直停在“等待输出”而看起来卡死。
 *
 * 找不到对应工具段（例如 replay 先到 progress）时原样返回，等 `tool_result`
 * 或后续 `tool_call_delta` 建段后自然恢复。
 */
export function applyToolProgressToStreamingSegment(
  segments: ChatMessagePart[],
  progress: {
    completedCount: number;
    subTools: BatchSubToolProgress[];
    toolCallId: string;
    totalCount: number;
  },
): ChatMessagePart[] {
  const index = segments.findIndex(
    (segment) => segment.type === 'tool' && segment.toolCallId === progress.toolCallId,
  );
  if (index < 0) return segments;
  const existing = segments[index];
  if (!existing || existing.type !== 'tool') return segments;
  // 已结算的工具段不再接受迟到的 progress，否则会把终态卡片重新盖回
  // 运行中的半成品输出。paused 是待审批态，批准后的 progress 应恢复运行中。
  if (existing.status === 'completed' || existing.status === 'failed') {
    return segments;
  }

  const next = segments.slice();
  const resumedFromPause = existing.status === 'paused';
  const nextTool: ChatToolPart = {
    ...existing,
    ...(resumedFromPause ? { status: 'running' as const } : {}),
    input: {
      ...existing.input,
      _batchProgress: {
        subTools: progress.subTools,
        completedCount: progress.completedCount,
        totalCount: progress.totalCount,
      },
    },
  };
  // 审批已通过并恢复执行：不能再让卡片挂着旧的审批按钮。
  if (resumedFromPause) {
    delete nextTool.pendingPermissionRequestId;
  }
  next[index] = nextTool;
  return next;
}

/**
 * 把仍在 `running` 的工具分片收口为 `completed`。
 *
 * 调用时机：网关已推进到下一轮（或本轮正常收尾）—— 这两个时刻网关**不可能**
 * 还留着上一轮的工具在跑（新模型轮只在工具全部返回后才开始）。此时若某个工具
 * 分片仍是 `running`，只能说明它的 `tool_result` 在传输 / 合并中丢了。
 * 若不收口，这条卡会带着 `_batchProgress` 永久转圈（用户看到「子调用 4/4 完成
 * 但运行代码一直运行中」），只能等整轮请求结束后的对账或刷新才恢复。
 *
 * 保留 `input._batchProgress`：收口后卡片仍能显示已完成的子调用明细；
 * `paused`（待审批）不动 —— 它是合法的等待态，不是丢失的结果。
 */
export function settleRunningToolSegments(segments: ChatMessagePart[]): ChatMessagePart[] {
  let changed = false;
  const next = segments.map((segment) => {
    if (segment.type !== 'tool' || segment.status !== 'running') return segment;
    if (segment.pendingPermissionRequestId !== undefined) return segment;
    changed = true;
    return { ...segment, status: 'completed' as const };
  });
  return changed ? next : segments;
}

/**
 * Update an existing tool segment with a tool_result payload.
 *
 * 当同一 `toolCallId` 尚无对应工具段时（attach / 断线重连时 `tool_result`
 * 先于 `tool_call_delta` 到达），在 segments 末尾插入一个占位工具段：此刻的
 * 末尾正是该结果在 wire 上的到达位置，因此不会再像旧实现那样把工具卡片推迟
 * 到后面由 upsert 追加——那会把它插到更晚到达的文本 / 推理之后。占位段的
 * `toolName` 沿用本仓库对未知工具名的回退约定 `'tool'`，真实名称会在匹配的
 * `tool_call_delta` 到达时由 `upsertStreamingToolSegment` 原地补齐。
 */
export function applyToolResultToStreamingSegment(
  segments: ChatMessagePart[],
  toolResult: {
    toolCallId: string;
    /**
     * 真实工具名。占位段靠它显示正确名称。
     *
     * 占位段原本硬编码 `tool` 并依赖「匹配的 `tool_call_delta` 到达时补齐」，
     * 该假设只在 attach / 断线重连（result 先于 delta）成立。**续跑场景下该
     * `toolCallId` 的 tool_call 属于上一轮，永远不会再有 delta**，于是占位段
     * 会永久显示成「工具调用」而不是真实工具名（如 `AskUserQuestion`）。
     */
    toolName?: string;
    output?: unknown;
    isError?: boolean;
    status?: 'running' | 'paused' | 'completed' | 'failed';
    pendingPermissionRequestId?: string;
    resumedAfterApproval?: boolean;
    /** tool result 的图片附件（`computer_use` 最终截图）；无附件时保持 undefined。 */
    attachments?: InputImageContent[];
  },
): ChatMessagePart[] {
  const next = segments.slice();
  const matchIndex = next.findIndex(
    (segment) => segment.type === 'tool' && segment.toolCallId === toolResult.toolCallId,
  );
  if (matchIndex < 0) {
    next.push({
      id: toolResult.toolCallId,
      type: 'tool',
      toolCallId: toolResult.toolCallId,
      toolName: toolResult.toolName ?? 'tool',
      input: {},
      ...(toolResult.output !== undefined ? { output: toolResult.output } : {}),
      ...(toolResult.isError !== undefined ? { isError: toolResult.isError } : {}),
      ...(toolResult.status ? { status: toolResult.status } : {}),
      ...(toolResult.attachments && toolResult.attachments.length > 0
        ? { attachments: toolResult.attachments }
        : {}),
      ...(toolResult.pendingPermissionRequestId !== undefined
        ? { pendingPermissionRequestId: toolResult.pendingPermissionRequestId }
        : {}),
      ...(toolResult.resumedAfterApproval ? { resumedAfterApproval: true } : {}),
    });
    return next;
  }
  const existing = next[matchIndex];
  if (existing && existing.type === 'tool') {
    // 最终输出已经到达，实时进度快照必须清掉；否则 batch 卡片会继续
    // 优先渲染旧的 `_batchProgress`，而不是 tool_result 的权威结果。
    const nextInput = { ...existing.input };
    delete nextInput['_batchProgress'];
    next[matchIndex] = {
      ...existing,
      input: nextInput,
      ...(toolResult.output !== undefined ? { output: toolResult.output } : {}),
      ...(toolResult.isError !== undefined ? { isError: toolResult.isError } : {}),
      ...(toolResult.status ? { status: toolResult.status } : {}),
      ...(toolResult.attachments && toolResult.attachments.length > 0
        ? { attachments: toolResult.attachments }
        : {}),
      // 审批标记必须**随结果一起收口**：上一拍（撞审批）写下的
      // `pendingPermissionRequestId` 若在新结果里被省略后仍原样保留（旧实现只在
      // 「新结果带了」时才写），批准后续跑的终态分片就会永久带着它 ——
      // `requiresVisibleToolPart` 因此恒为真，折叠段永远显示「进行中」且无法折叠
      // （「执行完了但界面一直卡在正在执行」）。不带 = 不再等待审批，与
      // `hasActivePendingPermissionRequest` 的判据同口径。
      ...(toolResult.pendingPermissionRequestId !== undefined
        ? { pendingPermissionRequestId: toolResult.pendingPermissionRequestId }
        : { pendingPermissionRequestId: undefined }),
      ...(toolResult.resumedAfterApproval ? { resumedAfterApproval: true } : {}),
    };
  }
  return next;
}

function countByType(segments: ChatMessagePart[], type: ChatMessagePart['type']): number {
  let count = 0;
  for (const segment of segments) {
    if (segment.type === type) count += 1;
  }
  return count;
}

/**
 * Project the ordered segments back into a `StreamingThinkingBlock[]`
 * representation for code paths that still consume the legacy thinking
 * block array (e.g. duration extraction). Each reasoning segment maps to
 * one block with the same identity key.
 */
export function reasoningBlocksFromSegments(
  segments: ChatMessagePart[],
  metaByPartId: Map<string, ReasoningSegmentMeta>,
): StreamingThinkingBlock[] {
  const blocks: StreamingThinkingBlock[] = [];
  for (const segment of segments) {
    if (segment.type !== 'reasoning') continue;
    const meta = metaByPartId.get(segment.id);
    blocks.push({
      key: meta?.blockKey ?? `reasoning:${blocks.length}`,
      text: segment.text,
      ...(typeof segment.startedAt === 'number' ? { startedAt: segment.startedAt } : {}),
      ...(typeof segment.endedAt === 'number' ? { endedAt: segment.endedAt } : {}),
    });
  }
  return blocks;
}

/**
 * Build ordered segments from a recovery snapshot's thinking blocks and text.
 *
 * During a recovery phase (before the live attach completes) the ordered
 * segment list is empty because the snapshot only carries
 * `StreamingThinkingBlock[]` and a text string.  Without this helper the
 * live renderer falls back to `partsFromAssistantTrace` which strips
 * `startedAt` / `endedAt`, so reasoning blocks never appear "ended" — the
 * exact symptom the user observes (blinking cursor never stops).
 */
export function segmentsFromRecoverySnapshot(
  messageId: string,
  thinkingBlocks: StreamingThinkingBlock[],
  text: string,
): ChatMessagePart[] {
  const parts: ChatMessagePart[] = [];
  let reasoningCounter = 0;
  for (const block of thinkingBlocks) {
    if (block.text.trim().length === 0) continue;
    parts.push({
      id: `${messageId}:reasoning:${reasoningCounter}`,
      type: 'reasoning',
      text: block.text,
      ...(typeof block.startedAt === 'number' ? { startedAt: block.startedAt } : {}),
      ...(typeof block.endedAt === 'number' ? { endedAt: block.endedAt } : {}),
    });
    reasoningCounter += 1;
  }
  if (text.trim().length > 0) {
    parts.push({
      id: `${messageId}:text`,
      type: 'text',
      text,
    });
  }
  return parts;
}

/**
 * Extract the concatenated text content from text segments for legacy
 * consumers (e.g. token estimators, stream-reveal targets).
 */
export function textFromSegments(segments: ChatMessagePart[]): string {
  let combined = '';
  for (const segment of segments) {
    if (segment.type === 'text') combined += segment.text;
  }
  return combined;
}
