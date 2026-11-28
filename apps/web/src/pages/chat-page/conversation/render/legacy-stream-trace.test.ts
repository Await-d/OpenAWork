/**
 * 回归：流式气泡的 legacy 兜底 trace 不得携带**上一轮**的工具卡。
 *
 * 现场缺陷（「整块待办 / 工具卡片换到了别处」）：
 *
 * 1. 网关按**轮**持久化助手消息，客户端在轮次边界调用 `commitStreamingRound`，
 *    它会把 `streamingSegments` 与 thinking buffer 一起清空。
 * 2. 下一轮首个 delta 到达前的那一帧，`hasOrderedParts === false`，渲染层退回
 *    legacy 扁平 trace 兜底。
 * 3. 而 `toolCallCards` 来自 `rightPanelState`，作用域是**整个请求**
 *    （`startChatRightPanelRun` 只在请求开始时清空，轮次边界不清）。
 *    把它拼进这一帧的气泡，`partsFromAssistantTrace` 会按
 *    `reasoning → text → tool` 重建出「空正文 + 上一轮全部工具卡」，
 *    于是上一轮的待办卡片在新气泡的位置重新渲染一遍。
 *
 * 判据收口在 `buildLegacyStreamingTracePayload`：流式期间一律忽略 `toolCallCards`；
 * 恢复快照路径（非流式）仍需要它兜底，否则 attach 后工具卡会消失。
 */
import { describe, expect, it } from 'vitest';
import { buildLegacyStreamingTracePayload } from './legacy-stream-trace.js';
import type { ToolCallCardModel } from '../../state/chat-stream-state.js';

const TODO_CARD: ToolCallCardModel = {
  isError: false,
  toolCallId: 'call_todo_1',
  toolName: 'todowrite',
  input: { todos: [{ content: '排查渲染', status: 'in_progress' }] },
  status: 'completed',
};

function build(overrides: Partial<Parameters<typeof buildLegacyStreamingTracePayload>[0]>) {
  return buildLegacyStreamingTracePayload({
    resolveAssistantCapabilityKind: () => 'tool',
    toolCallCards: [],
    visibleStreamBuffer: '',
    visibleStreamThinkingBlocks: [],
    visibleStreaming: false,
    ...overrides,
  });
}

describe('buildLegacyStreamingTracePayload', () => {
  it('流式期间忽略整请求累积的工具卡（轮次边界那一帧不得复现上一轮卡片）', () => {
    const payload = build({
      visibleStreaming: true,
      toolCallCards: [TODO_CARD],
    });

    // 无正文、无思考、工具又被丢弃 ⇒ 完全没有可渲染内容，不能造出空壳 trace。
    expect(payload).toBeNull();
  });

  it('流式期间即使有正文也不把工具卡拼进来（正文走 content 字段，不走 trace）', () => {
    const payload = build({
      visibleStreaming: true,
      toolCallCards: [TODO_CARD],
      visibleStreamBuffer: '接下来我继续排查。',
    });

    // 正文由调用方的 `content: visibleStreamBuffer` 直接承载，legacy trace 只在
    // 「有工具 / 有思考」时才需要；工具被丢弃后已无可渲染的 trace 内容。
    expect(payload).toBeNull();
  });

  it('恢复快照路径（非流式）仍用工具卡兜底', () => {
    const payload = build({
      visibleStreaming: false,
      toolCallCards: [TODO_CARD],
    });

    expect(payload?.toolCalls).toHaveLength(1);
    expect(payload?.toolCalls[0]?.toolCallId).toBe('call_todo_1');
    expect(payload?.toolCalls[0]?.toolName).toBe('todowrite');
  });

  it('只有空思考块文本时不算「有思考」，不产生空推理块', () => {
    expect(build({ visibleStreamThinkingBlocks: ['', '   '] })).toBeNull();
  });

  it('非空思考块文本会带出 reasoningBlocks', () => {
    const payload = build({ visibleStreamThinkingBlocks: ['先读一遍现状。'] });

    expect(payload?.reasoningBlocks).toEqual(['先读一遍现状。']);
  });

  it('工具卡字段映射完整（kind / input / status 透传）', () => {
    const payload = build({ visibleStreaming: false, toolCallCards: [TODO_CARD] });

    expect(payload?.toolCalls[0]).toMatchObject({
      input: TODO_CARD.input,
      kind: 'tool',
      status: 'completed',
      toolCallId: TODO_CARD.toolCallId,
      toolName: TODO_CARD.toolName,
    });
  });
});
