import type { InputImageContent } from '@openAwork/shared';
import type { ChatMessagePart } from '../../../../components/conversation-runtime/messages/support.js';
import { applyToolResultToStreamingSegment } from '../../../../components/conversation-runtime/stream/streaming-segments.js';
import type { LiveToolCallState } from './chat-page-utils.js';

export interface ApplyStreamToolProgressInput {
  event: {
    completedCount: number;
    occurredAt?: number;
    subTools: import('@openAwork/shared').BatchSubToolProgress[];
    toolCallId: string;
    toolName: string;
    totalCount: number;
  };
  liveToolCalls: Map<string, LiveToolCallState>;
}

export function applyStreamToolProgress(input: ApplyStreamToolProgressInput): void {
  const { event, liveToolCalls } = input;
  const previous = liveToolCalls.get(event.toolCallId);
  // 迟到的 progress 不能把已结算的工具重新标回 streaming（断线重连 / 事件乱序）。
  // paused 是待审批态，批准后的 progress 仍应恢复为 streaming。
  if (previous?.status === 'completed' || previous?.status === 'error') {
    return;
  }
  liveToolCalls.set(event.toolCallId, {
    createdAt: previous?.createdAt ?? event.occurredAt ?? Date.now(),
    inputText: previous?.inputText ?? '',
    output: previous?.output,
    isError: previous?.isError,
    ...(previous?.attachments ? { attachments: previous.attachments } : {}),
    ...(previous?.resumedAfterApproval ? { resumedAfterApproval: true } : {}),
    toolCallId: event.toolCallId,
    status: 'streaming',
    toolName: event.toolName,
    batchProgress: {
      subTools: event.subTools,
      completedCount: event.completedCount,
      totalCount: event.totalCount,
    },
  });
}

export interface ApplyStreamToolResultInput {
  accumulatedSegments: ChatMessagePart[];
  /**
   * 已随某轮提交进 messages 的 `toolCallId`（**同步真相**，由调用方在每次
   * 轮次提交时写入，不能读 React state —— 提交是异步的，同一事件回调里读不到）。
   */
  committedToolCallIds: ReadonlySet<string>;
  event: {
    isError?: boolean;
    occurredAt?: number;
    output?: unknown;
    pendingPermissionRequestId?: string;
    resumedAfterApproval?: boolean;
    toolCallId: string;
    toolName: string;
    /** tool result 的图片附件（`computer_use` 最终截图）；其它工具为空。 */
    attachments?: InputImageContent[];
  };
  hasPendingPermission: boolean;
  liveToolCalls: Map<string, LiveToolCallState>;
}

export interface AppliedStreamToolResult {
  accumulatedSegments: ChatMessagePart[];
  rawPendingPermissionRequestId?: string;
}

export function applyStreamToolResult(input: ApplyStreamToolResultInput): AppliedStreamToolResult {
  const { accumulatedSegments, committedToolCallIds, event, hasPendingPermission, liveToolCalls } =
    input;
  const rawPendingPermissionRequestId = event.pendingPermissionRequestId;

  /**
   * 该 `toolCallId` 已经随某轮提交进历史了（审批通过后的续跑、`done` 之后迟到的
   * 结果都属于这一类）：它的归属是那条**已提交消息**，由调用方的
   * `applyToolResultToLocalAssistantMessages` 就地覆盖成结果。
   *
   * 此处若继续往下走，`applyToolResultToStreamingSegment` 在当前 `segments` 里
   * 匹配不到它（该轮提交时已清空），就会 push 一个 `toolName='tool'` 的占位段 ——
   * 而当前 `segments` 属于**下一轮**，于是界面上多出一条只有工具卡、服务端并不
   * 存在的幽灵消息，位置还落在后续正文之后。刷新走服务端快照所以看不到它，
   * 这正是「只有盯着看才出现、刷新就正常」的成因。
   *
   * 但「已提交」不等于「当前实时视图里没有它」：attach / 重连会把恢复快照的
   * `parts` 直接播种成 `segments`（同一 `toolCallId` 已在历史消息里、又在当前
   * 渲染分段里），审批续跑的 `tool_progress` 也会为已提交工具重建 `liveToolCalls`
   * 条目。这些场景下若一并跳过，实时卡片会永远停在 `running` + 旧的
   * `_batchProgress`（历史消息虽被更新，却被同一 `toolCallId` 的实时气泡顶掉），
   * 表现为 `run_code` 等长耗时工具「子调用全部完成但状态一直卡在运行中」。
   * 因此只在**实时状态里也没有它**时才跳过；已有分段就更新分段，已有
   * `liveToolCalls` 条目就收口该条目（但仍不往空 segments 里插占位段）。
   */
  const hasLiveSegment = accumulatedSegments.some(
    (part) => part.type === 'tool' && part.toolCallId === event.toolCallId,
  );
  const hasLiveToolCall = liveToolCalls.has(event.toolCallId);
  const alreadyCommitted = committedToolCallIds.has(event.toolCallId);
  if (alreadyCommitted && !hasLiveSegment && !hasLiveToolCall) {
    return {
      accumulatedSegments,
      ...(rawPendingPermissionRequestId ? { rawPendingPermissionRequestId } : {}),
    };
  }

  const previous = liveToolCalls.get(event.toolCallId);

  liveToolCalls.set(event.toolCallId, {
    createdAt: previous?.createdAt ?? event.occurredAt ?? Date.now(),
    completedAt: event.occurredAt ?? Date.now(),
    inputText: previous?.inputText ?? '',
    output: event.output,
    isError: hasPendingPermission ? false : event.isError,
    pendingPermissionRequestId: hasPendingPermission ? event.pendingPermissionRequestId : undefined,
    resumedAfterApproval: event.resumedAfterApproval,
    // 附件只在本次 result 携带时覆盖；否则沿用上一次的（避免后续事件把它抹掉）。
    ...(event.attachments && event.attachments.length > 0
      ? { attachments: event.attachments }
      : previous?.attachments
        ? { attachments: previous.attachments }
        : {}),
    toolCallId: event.toolCallId,
    status: hasPendingPermission ? 'paused' : event.isError ? 'error' : 'completed',
    toolName: event.toolName,
  });

  return {
    accumulatedSegments:
      alreadyCommitted && !hasLiveSegment
        ? accumulatedSegments
        : applyToolResultToStreamingSegment(accumulatedSegments, {
            toolCallId: event.toolCallId,
            /**
             * 必须带上真实工具名：占位段（匹配不到 `tool_call` 时新建）靠它显示，
             * 漏传就会永久渲染成「工具调用」。`use-conversation-stream.ts` 的同名
             * 调用点是传的，这里曾经漏掉——表现为界面上冒出一条名字是 `tool` 的
             * 工具卡，且不会再有 `tool_call_delta` 来补齐它。
             */
            toolName: event.toolName,
            output: event.output,
            isError: hasPendingPermission ? false : event.isError,
            status: hasPendingPermission ? 'paused' : event.isError ? 'failed' : 'completed',
            ...(event.attachments && event.attachments.length > 0
              ? { attachments: event.attachments }
              : {}),
            ...(hasPendingPermission && rawPendingPermissionRequestId
              ? { pendingPermissionRequestId: rawPendingPermissionRequestId }
              : {}),
            ...(event.resumedAfterApproval ? { resumedAfterApproval: true } : {}),
          }),
    ...(rawPendingPermissionRequestId ? { rawPendingPermissionRequestId } : {}),
  };
}
