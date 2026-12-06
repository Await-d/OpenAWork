/**
 * Turn-based, token-budget-aware tail selection for compaction.
 *
 * Mirrors opencode's `session/compaction.ts` `select` + `splitTurn`
 * helpers. The intent is: when picking which recent messages to
 * preserve verbatim across a compaction round, walk turns (each
 * starting with a `user` message) from the most recent backwards
 * until adding the next turn would exceed `preserveRecentTokens`.
 * If a single turn already exceeds the budget, split inside it on
 * the latest message that still fits.
 *
 * The function returns a boundary index compatible with
 * `calculateKeepBoundary`: messages[:boundary] are summarized,
 * messages[boundary:] are kept verbatim.
 */

import type { Message } from '@openAwork/shared';
import { MEDIA_PAYLOAD_CHARS } from './media-payload-estimate.js';
import { estimateTokensWithCjkWeight } from '../routes/stream-model-request.js';

/** Default token preserve budget when caller does not supply one.
 * Increased from 2K/8K to 10K/40K to align with Claude Code's
 * session-memory-compact config (minTokens=10K, maxTokens=40K).
 * Preserving more recent context improves task continuity across
 * compaction rounds, especially for long multi-step tasks. */
export const MIN_PRESERVE_RECENT_TOKENS = 10_000;
export const MAX_PRESERVE_RECENT_TOKENS = 40_000;
export const DEFAULT_AUTOMATIC_PRESERVE_RECENT_TOKENS = 13_000;
export const DEFAULT_AUTOMATIC_TAIL_TURNS = 4;

type ToolResultContent = Extract<Message['content'][number], { type: 'tool_result' }>;

/**
 * 单条 `tool_result` content 的 token 估算（toolCallId + 输出正文 + 附件固定开销）。
 *
 * 与 {@link estimateMessageTokens} 共用同一公式：`estimateToolRatio` 这类
 * **分项统计**必须与总量口径一致，否则两处公式漂移会让占比算错。
 */
export function estimateToolResultTokens(content: ToolResultContent): number {
  let estimated = estimateTokensWithCjkWeight(
    content.toolCallId + (typeof content.output === 'string' ? content.output : ''),
  );
  for (const _attachment of content.attachments ?? []) {
    estimated += Math.ceil(MEDIA_PAYLOAD_CHARS / 4);
  }
  return estimated;
}

/**
 * 工具结果 token 占整个窗口的比例 [0,1]，窗口为空时返回 `undefined`。
 *
 * 供自适应压缩的 `tool-density` 判定使用：工具密集会话（单条 tool_result
 * 数十 K）比纯文本会话更容易「一轮就涨满」，值得提前压。
 *
 * 返回 `undefined`（而不是 0）表示「无从判断」—— 与「确实是 0%」区分开，
 * 调用方据此决定是否设门槛。
 */
export function estimateToolRatio(messages: readonly Message[]): number | undefined {
  let totalTokens = 0;
  let toolResultTokens = 0;
  for (const message of messages) {
    totalTokens += estimateMessageTokens(message);
    for (const content of message.content) {
      if (content.type === 'tool_result') {
        toolResultTokens += estimateToolResultTokens(content);
      }
    }
  }
  return totalTokens > 0 ? Math.min(1, toolResultTokens / totalTokens) : undefined;
}

/**
 * Estimate tail tokens using the same CJK weighting as request budgeting.
 * Inline media uses the protocol-normalized fixed payload estimate.
 */
export function estimateMessageTokens(message: Message): number {
  let estimated = 0;
  for (const content of message.content) {
    switch (content.type) {
      case 'text':
        estimated += estimateTokensWithCjkWeight(content.text);
        break;
      case 'reasoning':
        estimated += estimateTokensWithCjkWeight(content.text ?? '');
        break;
      case 'tool_call':
        estimated += estimateTokensWithCjkWeight(
          content.toolCallId + (content.toolName ?? '') + JSON.stringify(content.input ?? {}),
        );
        break;
      case 'tool_result': {
        estimated += estimateToolResultTokens(content);
        break;
      }
      case 'input_image':
      case 'input_audio':
      case 'input_video':
        estimated += Math.ceil(MEDIA_PAYLOAD_CHARS / 4);
        break;
      default:
        try {
          estimated += estimateTokensWithCjkWeight(JSON.stringify(content));
        } catch {
          // ignore
        }
    }
  }
  return estimated;
}

/**
 * Clamp `value` between `min` and `max`. Used to bound the
 * automatically-derived preserve budget.
 */
export function boundPreserveTokens(value: number): number {
  return Math.max(MIN_PRESERVE_RECENT_TOKENS, Math.min(MAX_PRESERVE_RECENT_TOKENS, value));
}

interface Turn {
  /** Start index (inclusive) — points at a `user` message. */
  start: number;
  /** End index (exclusive) — equals `messages.length` for the last turn. */
  end: number;
}

function buildTurns(messages: Message[]): Turn[] {
  const turns: Turn[] = [];
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (
      message?.role === 'user' &&
      !message.content.every((content) => content.type === 'tool_result')
    ) {
      turns.push({ start: i, end: messages.length });
    }
  }
  for (let i = 0; i < turns.length - 1; i++) {
    turns[i]!.end = turns[i + 1]!.start;
  }
  return turns;
}

function alignBoundaryForToolPairing(messages: Message[], boundary: number): number {
  let aligned = boundary;
  const callsBeforeBoundary = new Map<string, number>();
  for (let index = 0; index < boundary; index += 1) {
    const message = messages[index];
    if (message?.role !== 'assistant') continue;
    for (const content of message.content) {
      if (content.type === 'tool_call') callsBeforeBoundary.set(content.toolCallId, index);
    }
  }
  for (let index = boundary; index < messages.length; index += 1) {
    const message = messages[index];
    if (!message) continue;
    for (const content of message.content) {
      if (content.type !== 'tool_result') continue;
      const callIndex = callsBeforeBoundary.get(content.toolCallId);
      if (callIndex !== undefined) aligned = Math.min(aligned, callIndex);
    }
  }
  return aligned;
}

function estimateTailTokens(
  messages: Message[],
  boundary: number,
  estimate: (message: Message) => number,
): number {
  let total = 0;
  for (let index = boundary; index < messages.length; index += 1) {
    const message = messages[index];
    if (message) total += estimate(message);
  }
  return total;
}

function reapplyTailBudgetAfterToolPairAlignment(
  messages: Message[],
  boundary: number,
  budget: number,
  estimate: (message: Message) => number,
): number {
  let cappedBoundary = boundary;
  while (
    cappedBoundary < messages.length &&
    (estimateTailTokens(messages, cappedBoundary, estimate) > budget ||
      alignBoundaryForToolPairing(messages, cappedBoundary) !== cappedBoundary)
  ) {
    cappedBoundary += 1;
  }
  return cappedBoundary;
}

function turnTokens(messages: Message[], turn: Turn, estimate: (m: Message) => number): number {
  let total = 0;
  for (let i = turn.start; i < turn.end; i++) {
    const m = messages[i];
    if (m) total += estimate(m);
  }
  return total;
}

/**
 * Within a single oversized turn, find the latest message index whose
 * tail fits inside `budget`. Returns the index, or `undefined` when no
 * sub-window fits — in that case the caller should fall back to
 * dropping the turn entirely (matches opencode's behavior).
 */
function splitTurn(input: {
  messages: Message[];
  turn: Turn;
  budget: number;
  estimate: (m: Message) => number;
}): number | undefined {
  if (input.budget <= 0) return undefined;
  if (input.turn.end - input.turn.start <= 1) return undefined;
  for (let start = input.turn.start + 1; start < input.turn.end; start++) {
    let size = 0;
    for (let i = start; i < input.turn.end; i++) {
      const m = input.messages[i];
      if (m) size += input.estimate(m);
    }
    if (size <= input.budget) return start;
  }
  return undefined;
}

export interface TailBudgetSelection {
  /** Boundary index. `messages[:boundary]` should be summarized. */
  boundary: number;
  /** ID of the first message in the kept tail (if any). */
  tailStartMessageId: string | undefined;
  /** Estimated tokens used by the kept tail. */
  tailTokenEstimate: number;
}

/**
 * Pick a verbatim-tail boundary that fits within `preserveRecentTokens`.
 *
 * Walks turns from the back: includes whole turns until the next one
 * would push the running total over budget; if a turn is itself larger
 * than the remaining budget, falls back to `splitTurn` which keeps
 * only the suffix of that turn that fits. When no tail can fit — or
 * the result would land at index 0 — returns `boundary === messages.length`
 * so the caller summarizes the entire history (no verbatim tail).
 *
 * Mirrors opencode's `select` in `session/compaction.ts`.
 */
/**
 * full-replace 的边界选择（对齐 grok 的 `assemble_compacted_history` 形态）。
 *
 * **重要更正**：grok 的 full-replace 并不是「丢弃一切」。它的产出结构是
 * `[SP, UP', AGENTS_MD?, UQ_last?, recent…, summary, reminder?]` ——
 * system / 项目指令 / **最后一条真实用户提问** / 该提问之后的 recent 消息都保留，
 * 只把「中间的历史」换成一份摘要。
 *
 * OpenAWork 的 marker 机制**已经能表达这个形态**（`filterCompactedMessages` 按
 * `tailStartMessageId` 切分、投影成 user+assistant 对），所以 full-replace 与现行
 * tail-keep 的唯一差别是**边界选择**：
 *
 *   - tail-keep：边界由 preserve 预算决定（13K~40K，可能保留多轮）
 *   - full-replace：边界 = 最后一条真实 user 消息（只保留当前这一轮）
 *
 * 无 user 消息时返回 `{ boundary: 0 }`（不压）：那时没有「当前任务」可锚定，
 * 全压只剩摘要，模型会丢失正在做什么。
 */
export function selectFullReplaceBoundary(messages: readonly Message[]): {
  readonly boundary: number;
  readonly lastUserMessageId: string | null;
} {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === 'user') {
      return { boundary: index, lastUserMessageId: message.id };
    }
  }
  return { boundary: 0, lastUserMessageId: null };
}

export function selectTailByTokenBudget(input: {
  messages: Message[];
  preserveRecentTokens: number;
  /** Maximum number of recent turns to consider — defaults to 4 (increased
   * from opencode's 2 to preserve more context across compaction rounds). */
  maxTurns?: number;
  estimate?: (m: Message) => number;
}): TailBudgetSelection {
  const estimate = input.estimate ?? estimateMessageTokens;
  const limit = input.maxTurns ?? 4;
  if (input.messages.length === 0 || limit <= 0 || input.preserveRecentTokens <= 0) {
    return { boundary: input.messages.length, tailStartMessageId: undefined, tailTokenEstimate: 0 };
  }

  const turns = buildTurns(input.messages);
  if (turns.length === 0) {
    return { boundary: input.messages.length, tailStartMessageId: undefined, tailTokenEstimate: 0 };
  }

  const recent = turns.slice(-limit);
  const sizes = recent.map((turn) => turnTokens(input.messages, turn, estimate));

  let total = 0;
  let keepStart: number | undefined;
  for (let i = recent.length - 1; i >= 0; i--) {
    const turn = recent[i]!;
    const size = sizes[i]!;
    if (total + size <= input.preserveRecentTokens) {
      total += size;
      keepStart = turn.start;
      continue;
    }
    const remaining = input.preserveRecentTokens - total;
    const split = splitTurn({
      messages: input.messages,
      turn,
      budget: remaining,
      estimate,
    });
    if (split !== undefined) keepStart = split;
    break;
  }

  if (keepStart === undefined || keepStart === 0) {
    return { boundary: input.messages.length, tailStartMessageId: undefined, tailTokenEstimate: 0 };
  }

  const alignedBoundary = alignBoundaryForToolPairing(input.messages, keepStart);
  const budgetBoundary = reapplyTailBudgetAfterToolPairAlignment(
    input.messages,
    alignedBoundary,
    input.preserveRecentTokens,
    estimate,
  );
  return {
    boundary: budgetBoundary,
    tailStartMessageId: input.messages[budgetBoundary]?.id,
    tailTokenEstimate: estimateTailTokens(input.messages, budgetBoundary, estimate),
  };
}
