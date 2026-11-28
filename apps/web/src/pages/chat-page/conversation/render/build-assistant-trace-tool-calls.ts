import type { AssistantTraceToolCall } from '../../../../components/conversation-runtime/messages/support.js';
import {
  hasActivePendingPermissionRequest,
  parseToolCallInputText,
} from '../../../../components/conversation-runtime/messages/support.js';
import type { LiveToolCallState } from './chat-page-utils.js';

export interface BuildAssistantTraceToolCallsInput {
  /** 实时累积的工具调用（每轮清空）。 */
  toolCalls: Map<string, LiveToolCallState>;
  resolveAssistantCapabilityKind: (toolName: string) => AssistantTraceToolCall['kind'];
  /**
   * 本轮终态。用于把仍停在 `streaming` 的工具归一到它真实的收尾状态
   * （错误 → `error`、正常结束 → `completed`、取消 / 暂停 → `paused`）。
   * 省略时保持原状态不变。
   */
  finalStatus?: 'completed' | 'error' | 'cancelled' | 'paused';
}

/**
 * 把实时工具调用 Map 投影成持久化用的 `AssistantTraceToolCall[]`。
 *
 * 两条链路都要这份投影：`buildStreamAssistantTrace`（每轮定稿时写进 trace）与
 * `runAttachReconnect`（重连时重建工具卡）。此前它们各写了一份，attach 侧那份
 * 缺少 `finalStatus` 归一化，于是同一次收尾在「正常路径」与「重连路径」下会得出
 * 不同的工具状态。收口到这里，两处行为必然一致。
 *
 * `status` 是**渲染态**四值（`running|paused|completed|failed`），与
 * `LiveToolCallState.status` 的五值（含 `error`）不是同一套词表——别把两者混用。
 */
export function buildAssistantTraceToolCalls(
  input: BuildAssistantTraceToolCallsInput,
): AssistantTraceToolCall[] {
  const { finalStatus, resolveAssistantCapabilityKind, toolCalls } = input;

  return Array.from(toolCalls.values()).map((toolCallState) => {
    const nextToolState =
      finalStatus === 'error' && toolCallState.status === 'streaming'
        ? { ...toolCallState, isError: true, status: 'error' as const }
        : finalStatus === 'completed' && toolCallState.status === 'streaming'
          ? { ...toolCallState, status: 'completed' as const }
          : (finalStatus === 'cancelled' || finalStatus === 'paused') &&
              toolCallState.status === 'streaming'
            ? { ...toolCallState, status: 'paused' as const }
            : toolCallState;

    const hasPendingPermission = hasActivePendingPermissionRequest({
      isError: nextToolState.isError,
      pendingPermissionRequestId: nextToolState.pendingPermissionRequestId,
      resumedAfterApproval: nextToolState.resumedAfterApproval,
      status: nextToolState.status,
    });

    const status: 'running' | 'paused' | 'completed' | 'failed' =
      nextToolState.status === 'error'
        ? 'failed'
        : nextToolState.status === 'paused'
          ? 'paused'
          : nextToolState.status === 'completed'
            ? 'completed'
            : 'running';

    const durationMs =
      nextToolState.completedAt && nextToolState.createdAt
        ? nextToolState.completedAt - nextToolState.createdAt
        : undefined;

    return {
      kind: resolveAssistantCapabilityKind(nextToolState.toolName),
      toolCallId: nextToolState.toolCallId,
      toolName: nextToolState.toolName,
      input: {
        ...parseToolCallInputText(nextToolState.inputText),
        ...(nextToolState.batchProgress ? { _batchProgress: nextToolState.batchProgress } : {}),
      },
      output: nextToolState.output,
      isError: nextToolState.isError,
      ...(hasPendingPermission
        ? {
            pendingPermissionRequestId: nextToolState.pendingPermissionRequestId,
          }
        : {}),
      resumedAfterApproval: nextToolState.resumedAfterApproval,
      status,
      ...(durationMs !== undefined ? { durationMs } : {}),
    } satisfies AssistantTraceToolCall;
  });
}
