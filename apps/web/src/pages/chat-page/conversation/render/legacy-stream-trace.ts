import type { AssistantTracePayload } from '@openAwork/shared';
import type { ToolCallCardModel } from '../../state/chat-stream-state.js';

export interface LegacyStreamTraceInput {
  /** 本端是否正在流式（`visibleStreaming`）。 */
  visibleStreaming: boolean;
  /** 实时正文缓冲。 */
  visibleStreamBuffer: string;
  /** 实时思考块文本（`extractStreamingThinkingTexts` 的产物）。 */
  visibleStreamThinkingBlocks: string[];
  /**
   * 右侧面板累积的工具卡。
   *
   * **作用域是整个请求**：`startChatRightPanelRun` 只在请求开始时清空，
   * 轮次边界不清。因此它不能直接当作「当前气泡的工具」使用。
   */
  toolCallCards: ToolCallCardModel[];
  resolveAssistantCapabilityKind: (text: string | undefined) => string | undefined;
}

/**
 * 构造实时气泡的 legacy 扁平 trace（无有序 parts 时的兜底表示）。
 *
 * 为什么流式期间必须丢掉 `toolCallCards`
 * ----
 * 流式期间工具段**只**存在于有序 parts 里（`upsertStreamingToolSegment` 每轮都会写入），
 * 因此 `parts` 为空的流式窗口只有一处：**轮次边界刚提交、下一轮首个 delta 还没到**。
 * 那一帧 `streamingSegments` 与 thinking buffer 都被 `commitStreamingRound` 清空了，
 * 而 `toolCallCards` 仍留着**上一轮**的工具。
 *
 * 把它拼进这个窗口的气泡，`partsFromAssistantTrace` 会按
 * `reasoning → text → tool` 重建出一份「空正文 + 上一轮全部工具卡」的分片，
 * 于是上一轮的待办 / 工具卡片在新气泡的位置**重新渲染一遍** —— 用户看到的就是
 * 「整块卡片换到了别处」。
 *
 * 恢复快照路径（非流式）仍需要它兜底：那时 `streamingSegments` 还没被
 * `ensureAttachStateInitialized` 填充，工具卡只能靠这条 trace 带出来。
 *
 * @returns 无可用内容时返回 `null`（调用方据此不再序列化 trace JSON）。
 */
export function buildLegacyStreamingTracePayload(
  input: LegacyStreamTraceInput,
): AssistantTracePayload | null {
  const toolCallCards = input.visibleStreaming ? [] : input.toolCallCards;
  // 判空口径与调用方原实现一致：块存在但文本全空不算「有思考」（否则会留下
  // 一个只有 header 的空推理块）。`reasoningBlocks` 仍传原数组，过滤交给渲染层。
  const hasThinking = input.visibleStreamThinkingBlocks.some((text) => text.trim().length > 0);
  if (toolCallCards.length === 0 && !hasThinking) {
    return null;
  }
  return {
    ...(input.visibleStreamThinkingBlocks.length > 0
      ? { reasoningBlocks: input.visibleStreamThinkingBlocks }
      : {}),
    text: input.visibleStreamBuffer,
    toolCalls: toolCallCards.map((toolCall) => ({
      kind: input.resolveAssistantCapabilityKind(toolCall.toolName) as
        'tool' | 'agent' | 'skill' | 'mcp' | undefined,
      toolCallId: toolCall.toolCallId,
      toolName: toolCall.toolName,
      input: toolCall.input as Record<string, unknown>,
      output: toolCall.output,
      isError: toolCall.isError,
      pendingPermissionRequestId: toolCall.pendingPermissionRequestId,
      resumedAfterApproval: toolCall.resumedAfterApproval,
      status: toolCall.status,
    })),
  };
}
