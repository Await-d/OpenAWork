/**
 * 跨消息工具调用合并 —— 「连续纯工具轮」折叠成一颗 pill。
 *
 * ## 为什么需要它
 *
 * 网关按**轮**持久化助手消息：模型每输出一批 `tool_use` 就结束一轮，落成一条
 * 独立消息（`clientRequestId = <req>:assistant:<n>`，见
 * `services/agent-gateway/src/routes/stream-model-round.ts` 的
 * `createIntermediateAssistantRequestId`）。
 *
 * 而工具分组（`groupConsecutiveTools`）的作用域是**单条消息的 parts**，所以
 * 一个连续跑了 6 轮命令的 agent 循环会渲染出 6 个一模一样的「运行了 2 次命令」，
 * 即使它们之间没有任何可见内容。本模块负责把这类连续轮识别出来，交给渲染层
 * 折叠成一颗 pill。
 *
 * ## 判据（全部必须满足，缺一即断开）
 *
 * - 只处理 `assistant` 消息，且已定稿（非 `streaming` / `cancelled`）
 * - 至少 1 个工具调用，且**全部** stable（非 `running` / `paused` / 待审批）
 * - 整条消息**没有可见正文**（`text.trim()` 为空）
 * - 整条消息**没有可见思考块**（每个 `reasoningBlocks[i].trim()` 都为空）
 * - 段内每条消息的工具 `groupKey` 相同（`bash` 与 `bash` 同桶，`read` 与 `bash` 不同桶）
 * - 段内消息索引必须**连续**，段长 >= 2
 *
 * ## 两个容易写错的边界
 *
 * 1. **空白思考块不算「有思考」**。实测一个长会话里 30 个 reasoning 分片是纯空白
 *    字符——UI 上什么都不渲染，但 `reasoningBlocks.length > 0` 会为真。按长度判定
 *    会把本该合并的连续轮静默拆开，且没有任何视觉线索能解释为什么没合并。
 * 2. **每轮工具数 >= 1 而不是 == 1**。最常见的形态恰恰是「每轮并行 2 个 bash」，
 *    限制成恰好 1 个会让绝大多数真实会话永远命中不了。
 *
 * ## 只读契约
 *
 * 本模块是纯函数，只读取消息、不修改任何入参。合并结果仅用于渲染，**不得**写回
 * `message` / `parts` / `content` —— 那些会被导出、分支、快照对账等路径读取，
 * 写回等于污染数据层。
 */

import type { AssistantTraceToolCall } from '@openAwork/shared';
import type { ChatMessage } from './support.js';
import { readAssistantTracePayload } from './support.js';
import { resolveGroupKey } from '../../chat/tool-call/shared/group-consecutive-tools.js';

/** 一段可折叠的连续纯工具轮。 */
export interface CrossMessageToolGroup {
  /** 段内消息在输入数组中的索引（升序，连续）。 */
  indices: readonly number[];
  /** 段内所有工具调用，按消息顺序拼接。 */
  toolCalls: readonly AssistantTraceToolCall[];
  /** 整段共享的 groupKey（决定 pill 文案与图标桶）。 */
  groupKey: string;
  /** 段内第一个工具的 toolName（pill 图标取它）。 */
  toolName: string;
}

/** 单条消息的候选结果。`null` 表示这条消息打断了连续段。 */
interface ToolRunCandidate {
  messageIndex: number;
  toolCalls: AssistantTraceToolCall[];
  groupKey: string;
  toolName: string;
}

function isStableToolCall(call: AssistantTraceToolCall): boolean {
  const status = call.status ?? 'completed';
  if (status === 'running' || status === 'paused') return false;
  if (call.pendingPermissionRequestId) return false;
  return true;
}

/** 是否存在任何**可见**正文（纯空白不算）。 */
function hasVisibleText(text: string | undefined): boolean {
  return (text ?? '').trim().length > 0;
}

/** 是否存在任何**可见**思考块（纯空白分片不算，见文件头注释第 1 条）。 */
function hasVisibleReasoning(blocks: readonly string[] | undefined): boolean {
  if (!blocks || blocks.length === 0) return false;
  return blocks.some((block) => block.trim().length > 0);
}

/**
 * 判定单条消息能否参与合并。返回 `null` 表示它是分隔符。
 *
 * 注意：这里刻意**不看** `parts` 里有没有空 text / 空 reasoning 分片——
 * 空分片在渲染层本来就不产出任何 DOM（`part.text.length === 0` 直接返回 null），
 * 把它们当作内容会让判定与视觉事实分叉。
 */
function extractCandidate(message: ChatMessage, messageIndex: number): ToolRunCandidate | null {
  if (message.role !== 'assistant') return null;
  if (message.status === 'streaming' || message.status === 'cancelled') return null;

  const payload = readAssistantTracePayload(message);
  if (!payload) return null;

  if (hasVisibleText(payload.text)) return null;
  if (hasVisibleReasoning(payload.reasoningBlocks)) return null;

  const toolCalls = payload.toolCalls;
  if (toolCalls.length < 1) return null;
  if (!toolCalls.every(isStableToolCall)) return null;

  const first = toolCalls[0];
  if (!first) return null;
  const groupKey = resolveGroupKey(first.toolName, first.kind);
  if (!groupKey) return null;

  // 段内必须同桶：`read` 后面跟 `bash` 不该被合成一颗 pill。
  const uniform = toolCalls.every((call) => resolveGroupKey(call.toolName, call.kind) === groupKey);
  if (!uniform) return null;

  return {
    messageIndex,
    toolCalls: [...toolCalls],
    groupKey,
    toolName: first.toolName,
  };
}

/**
 * 从消息序列中识别可折叠的连续纯工具轮。
 *
 * 返回 `Map<段首消息索引, 段>`；只有段长 >= 2 的才进入结果。未命中的消息保持
 * 原样渲染，调用方据此决定「哪条渲染合并 pill、哪些渲染零高度锚点」。
 */
export function detectCrossMessageToolGroups(
  messages: readonly ChatMessage[],
): ReadonlyMap<number, CrossMessageToolGroup> {
  const result = new Map<number, CrossMessageToolGroup>();

  let run: ToolRunCandidate[] = [];

  const flush = (): void => {
    if (run.length >= 2) {
      const head = run[0]!;
      const toolCalls: AssistantTraceToolCall[] = [];
      for (const candidate of run) {
        toolCalls.push(...candidate.toolCalls);
      }
      result.set(head.messageIndex, {
        indices: run.map((candidate) => candidate.messageIndex),
        toolCalls,
        groupKey: head.groupKey,
        toolName: head.toolName,
      });
    }
    run = [];
  };

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    const candidate = message ? extractCandidate(message, index) : null;

    if (!candidate) {
      flush();
      continue;
    }

    const previous = run[run.length - 1];
    // 索引连续性由循环保证，这里只需校验 groupKey 是否延续同一段。
    if (previous && previous.groupKey !== candidate.groupKey) {
      flush();
    }
    run.push(candidate);
  }

  flush();
  return result;
}

/**
 * 该消息索引是否属于某个合并段的**非首条**成员（渲染层据此换成零高度锚点）。
 *
 * 首条仍然走完整 `MessageRow`（承载合并 pill），因此这里返回 `false`。
 */
export function isMergedTailMember(
  messageIndex: number,
  groups: ReadonlyMap<number, CrossMessageToolGroup>,
): boolean {
  for (const group of groups.values()) {
    if (group.indices[0] === messageIndex) return false;
    if (group.indices.includes(messageIndex)) return true;
  }
  return false;
}

/** 取某条消息所属的合并段；不属于任何段时返回 `undefined`。 */
export function findCrossMessageToolGroup(
  messageIndex: number,
  groups: ReadonlyMap<number, CrossMessageToolGroup>,
): CrossMessageToolGroup | undefined {
  for (const group of groups.values()) {
    if (group.indices.includes(messageIndex)) return group;
  }
  return undefined;
}
