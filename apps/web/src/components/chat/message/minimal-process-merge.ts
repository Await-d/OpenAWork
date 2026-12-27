/**
 * 「简洁」档的**跨消息**过程段合并 —— 把同一回合里连续的「纯过程轮」并成一个段。
 *
 * ## 为什么需要它
 *
 * 网关按**轮**持久化助手消息（`clientRequestId = <req>:assistant:<n>`）：模型每
 * 输出一批 `tool_use` 就结束一轮，落成一条独立消息（见
 * `services/agent-gateway/src/routes/stream-model-round.ts` 的
 * `createIntermediateAssistantRequestId`）。
 *
 * 而 `groupExecutionSegments` 的作用域是**单条消息的 parts**。于是一个跑了 12 轮
 * 工具的回合会渲染出 12 行一模一样的折叠头（截图现场：12 行「调用了 1 次工具」），
 * 每行只覆盖自己那一轮，既没有汇总、也看不出整轮到底做了什么。opencode compact
 * 档的 `groupContent` 是**按回合**铺平所有 assistant 消息后再分组（`context` 组），
 * 所以同样的 12 轮只有一行「使用了 …」——本模块补的就是这条**跨消息**边界。
 *
 * ## 判据（全部满足才是候选，缺一即成为段边界）
 *
 * - 只处理 `assistant` 消息，且非 `cancelled`（半截内容交给它自己的渲染路径）；
 *   **流式消息可以参与**（永远是段尾）——列表层改用它的 `renderContent` 闭包
 *   渲染合并段（`streaming: true`），并把它的 `actions` / `usageDetails` /
 *   `isLatestMessage` 挂到段首行上（见 `MinimalProcessRun.streamingIndex`）；
 * - 没有 `modifiedFilesSummary`（合并只取 `parts`，会吞掉尾条的文件变更卡）；
 * - **没有可见正文**（每个 text part `trim()` 后为空）——正文过渡语必须各自成行，
 *   跨过它合并就等于把「边想边说」的那句话并进过程里；
 * - 至少有 1 个过程项（思考 / 工具 / 事件）——没有任何过程项的空白消息不算候选，
 *   但也不会打断段（见下）；
 * - 提问工具按 `shouldSuppressQuestionToolCall` 预过滤，与 `AssistantPartsContent`
 *   同源（等待回答的提问在流内本就不渲染）。
 *
 * ## 空白消息不打断段
 *
 * 整条空白（`isBlankAssistantContentInMinimalMode`）的消息在渲染层是零高度锚点，
 * 屏幕上不存在。把它当成边界会让「本该合并的 12 轮」被一条看不见的消息切成两段，
 * 且没有任何视觉线索能解释为什么没合并。与 `group-cross-message-tools` 的
 * 「空白不算内容」是同一条口径。
 *
 * ## 只读契约
 *
 * 纯函数：不修改入参、不写回 `message.parts` / `message.content`。合并后的
 * `mergedMessage` 是**渲染用派生对象**（新 `parts` 数组），供段首那一条消息的
 * `renderContent` 消费；它不得被持久化、导出或写回数据层。
 */

import type { ChatMessage, ChatMessagePart } from '../../conversation-runtime/messages/support.js';
import { readAssistantTracePayload } from '../../conversation-runtime/messages/support.js';
import { partsFromAssistantTrace } from '../../conversation-runtime/messages/trace-codec.js';
import { shouldSuppressQuestionToolCall } from '../tool-call/shared/question-tool-suppression.js';
import { groupMessageParts } from '../session/parts-grouping-helper.js';
import {
  hasForcedVisibleProcessItem,
  type ExecutionProcessItem,
} from '../execution-trace/group-execution-segments.js';
import { isBlankAssistantContentInMinimalMode } from './blank-assistant-content.js';

/** 一段可合并的连续纯过程消息。 */
export interface MinimalProcessRun {
  /** 段首 entry 索引（承载合并段的渲染）。 */
  headIndex: number;
  /** 段内全部 entry 索引（升序；段长 >= 2）。 */
  indices: readonly number[];
  /** 合并后的渲染用消息（`parts` 为段内各消息 parts 的顺序拼接）。 */
  mergedMessage: ChatMessage;
  /**
   * 段内含**流式消息**（`status === 'streaming'`）时，它在整组 entries 里的下标。
   *
   * 流式消息是段尾（永远是最后一条）。渲染合并段时必须改用它的 `renderContent`
   * 闭包（`streaming: true`），否则思考块的「进行中」/ 未结束状态会丢；它带的
   * `actions`（停止生成）/ `usageDetails` / `isLatestMessage` 也要挂到段首行上
   * ——尾条是零高度锚点，它自己的 `MessageRow` 不再渲染。
   */
  streamingIndex?: number;
}

/** 跨消息过程合并计划：`runs` 供段首渲染，`headByTail` 供尾条换零高度锚点。 */
export interface MinimalProcessPlan {
  runs: ReadonlyMap<number, MinimalProcessRun>;
  headByTail: ReadonlyMap<number, number>;
}

export const EMPTY_MINIMAL_PROCESS_PLAN: MinimalProcessPlan = {
  runs: new Map(),
  headByTail: new Map(),
};

/**
 * 读取一条消息可供合并的 parts。
 *
 * `parts` 为空 / 缺失的老消息回退到 trace 载荷（`partsFromAssistantTrace` 会把
 * 思考块与工具调用补成 parts，id 带 `messageId` 前缀——跨消息拼接不会撞 key）。
 */
function readRawParts(message: ChatMessage): ChatMessagePart[] | null {
  if (Array.isArray(message.parts) && message.parts.length > 0) return message.parts;
  const payload = readAssistantTracePayload(message);
  if (!payload) return null;
  return partsFromAssistantTrace(message.id, payload);
}

/**
 * 该消息能否参与跨消息合并；返回可用于合并的 parts（已剔除流内不渲染的提问）。
 *
 * 返回 `null` 表示它是**段边界**（正文消息 / 流式消息 / 带文件变更卡 / 无过程项）。
 */
function readProcessOnlyParts(message: ChatMessage): ChatMessagePart[] | null {
  if (message.role !== 'assistant') return null;
  // `cancelled` 交给它自己的渲染路径（半截内容不该被并进别的轮次）。
  //
  // `streaming` 消息**可以**参与合并（作为段尾）：它只要没有可见正文、也没有
  // 必须可见项（下面两条判据），并进段首后由列表层改用它的 `renderContent`
  // 闭包渲染（`streaming: true`），「进行中」/ 未结束状态不会丢（见
  // `MinimalProcessRun.streamingIndex`）。
  if (message.status === 'cancelled') return null;
  if (message.modifiedFilesSummary) return null;

  const rawParts = readRawParts(message);
  if (!rawParts || rawParts.length === 0) return null;

  const parts = rawParts.filter(
    (part) =>
      part.type !== 'tool' ||
      !shouldSuppressQuestionToolCall({
        toolName: part.toolName,
        isError: part.isError,
        output: part.output,
        status: part.status,
      }),
  );
  if (parts.length === 0) return null;

  // 可见正文是段边界：过渡语 / 最终回答必须各自成行（见文件头）。
  if (parts.some((part) => part.type === 'text' && part.text.trim().length > 0)) return null;

  // 一个过程项都没有：交给「整条空白」判定，不参与合并（但也不打断段）。
  if (!parts.some((part) => part.type !== 'text')) return null;

  // 含「必须可见项」的消息**不能并进合并段**：合并段里只要有一条这种项，整段就
  // 会被强制展开且折叠头置灰（`hasForcedVisible`，见 `useExecutionTraceCollapse`）
  // ——现场就是「有些会话一直是展开的、点不动」。把它当段边界：这条消息保持自己
  // 原本的强制展开语义（与合并前一致），两侧轮次照常合并。
  //
  // 口径与「简洁」档一致（`includeFailures: false, includeRunning: false`）：
  // **工具执行错误与普通运行中都不算必须可见**——失败轮次照常合并、照常可折叠
  // （折叠头红字标「N 失败」）；运行中的纯过程轮也能并进段尾（折叠头显示「进行中」，
  // 不再运行中撑开、结算后折回一行导致页面跳动）；仍算强制可见的是待审批 / 等待回答
  // （paused / pendingPermissionRequestId）、已结算提问、compaction（这些不并进段，
  // 否则用户点不到批准）。
  const processItems = groupMessageParts(parts).filter(
    (item): item is ExecutionProcessItem => item.type !== 'text',
  );
  if (
    hasForcedVisibleProcessItem(processItems, {
      includeFailures: false,
      includeRunning: false,
    })
  )
    return null;

  return parts;
}

/**
 * 把段内各消息的 parts 顺序拼成一条渲染用消息。
 *
 * 段首的其余字段（id / model / createdAt …）原样保留：消息行壳、搜索锚点、
 * `isLatestMessage` 都按段首那条判定。
 *
 * `reasoningBlocksEndedFlags` / `reasoningBlocksDurationsMs` 必须丢弃：它们按
 * **单条消息**的思考块下标对齐，拼接后下标不再对应（错位会让 ended 标记打到别人
 * 头上）。定稿消息缺这两个字段时渲染层回退到 `!streaming || part.endedAt` 与
 * `part.startedAt/endedAt`，结论一致。
 */
function mergeRunMessages(
  parts: readonly ChatMessagePart[],
  head: ChatMessage,
  streaming: boolean,
): ChatMessage {
  const {
    reasoningBlocksEndedFlags: _endedFlags,
    reasoningBlocksDurationsMs: _durations,
    ...rest
  } = head;
  return {
    ...rest,
    parts: [...parts],
    // 段内含流式消息时整段按「流式」呈现：段首行的 meta 行要显示「生成中」
    // （`MessageRow` 读 `message.status === 'streaming'`）。
    ...(streaming ? { status: 'streaming' as const } : {}),
  };
}

/**
 * 识别可合并的连续纯过程消息。
 *
 * 返回的计划只包含**段长 >= 2** 的段：单条候选自己就是一行折叠头，包一层合并
 * 没有任何压缩收益（与 `groupExecutionSegments` 的 `collapsible` 同一条「≥2 才成组」）。
 */
export function detectMinimalProcessRuns(messages: readonly ChatMessage[]): MinimalProcessPlan {
  const runs = new Map<number, MinimalProcessRun>();
  const headByTail = new Map<number, number>();

  let pending: { index: number; message: ChatMessage; parts: ChatMessagePart[] }[] = [];

  const flush = (): void => {
    if (pending.length >= 2) {
      const head = pending[0]!;
      const mergedParts: ChatMessagePart[] = [];
      for (const item of pending) mergedParts.push(...item.parts);
      const indices = pending.map((item) => item.index);
      const streamingItem = pending.find((item) => item.message.status === 'streaming');
      runs.set(head.index, {
        headIndex: head.index,
        indices,
        mergedMessage: mergeRunMessages(mergedParts, head.message, streamingItem !== undefined),
        ...(streamingItem ? { streamingIndex: streamingItem.index } : {}),
      });
      for (const item of pending.slice(1)) headByTail.set(item.index, head.index);
    }
    pending = [];
  };

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    const parts = readProcessOnlyParts(message);
    if (parts !== null) {
      pending.push({ index, message, parts });
      continue;
    }
    // 整条空白消息在渲染层是零高度锚点（看不见），不该把段切断。
    if (isBlankAssistantContentInMinimalMode(message)) continue;
    flush();
  }
  flush();

  return { runs, headByTail };
}
