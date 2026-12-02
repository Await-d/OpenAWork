/**
 * Last-Resort Compaction — 溢出恢复的最后一档（零 LLM）。
 *
 * 前置瀑布（reactive → 工具输出截断 → session memory → LLM 摘要）的每一级都按
 * 「刚好拉回窗口内」计算。一旦某级估算偏乐观，或上游真实窗口远小于模型预设，
 * 就会出现「每一级都试过、每一级都差一点」的结局：`runOverflow` 返回
 * `recovered: false`，本轮直接以 error 收尾，用户只能新开会话或手动 `/compact`。
 *
 * 这一档刻意更狠：目标不是「回到窗口内」，而是压到窗口的 50%。它走的仍是零 LLM
 * 的 `persistCompactionProjection` —— 前面那级 LLM 摘要往往正是失败的一级，指望
 * 它再来一次只会再超时一次。
 *
 * 四条边界（缺一条都会变成新的缺陷）：
 * 1. 只有 `compaction_policy_v1.auto` 打开时才会被调用（编排层保证）：用户显式
 *    关闭自动压缩时不得偷偷丢历史。
 * 2. 同一请求最多一次（编排层用 metadata 标记）：否则每轮溢出都再吃掉一半历史，
 *    一个回合就能把上下文清空。
 * 3. **绝不丢弃最后一条 user 消息及其之后的内容**。那是本轮用户请求（stream 在
 *    起流前就已落库）与模型正在执行的尾部；把它丢掉再重发，模型会收到一份
 *    「只有助手历史、没有用户提问」的上下文，等于凭空把请求删了。空历史会话
 *    （只有本轮请求）因此**不会**触发兜底 —— 此时没有可压缩的「较早轮次」，
 *    正确的行为是保留原有报错路径（回归：`task-5-recovery-http.test.ts` 的
 *    「无历史可压缩时在首次 413 后停止」）。
 * 4. 至少保留一组消息：没丢出任何东西、或剩余为空时返回 null。
 */

import type { Message } from '@openAwork/shared';
import { estimateMessageTokens } from './compaction-tail-budget.js';
import { estimateGroupTokens, groupMessagesByApiRound } from './message-grouping.js';
import {
  REACTIVE_COMPACT_SYNTHETIC_ID_PREFIX,
  isReactiveCompactSyntheticId,
} from './reactive-compact.js';

/** 兜底目标：压到有效窗口的 50%，与工具输出激进截断的目标口径一致。 */
export const LAST_RESORT_TARGET_RATIO = 0.5;

export interface LastResortProjectionInput {
  readonly messages: readonly Message[];
  /**
   * 本轮的真实输入规模：优先用上游上报的 token 数，缺省时传历史估算值。
   * 它决定要释放多少 token —— 用「上报值」而不是「估算值」是因为溢出的判定
   * 本来就是按上报值算的。
   */
  readonly currentTokens: number;
  readonly effectiveContextWindow: number;
  /** 模型级 `autoCompactTargetRatio`，非法值一律回落到 0.5。 */
  readonly targetRatio?: number;
}

export interface LastResortProjectionResult {
  readonly droppedMessages: Message[];
  readonly droppedGroups: number;
  readonly projectedMessages: Message[];
  /** 本次兜底的目标 token 数（窗口 × 比例）。 */
  readonly targetTokens: number;
  readonly tokensBefore: number;
  readonly tokensAfter: number;
}

export function estimateHistoryTokens(messages: readonly Message[]): number {
  return messages.reduce((total, message) => total + estimateMessageTokens(message), 0);
}

function resolveTargetRatio(ratio: number | undefined): number {
  if (ratio === undefined || !Number.isFinite(ratio) || ratio <= 0 || ratio >= 1) {
    return LAST_RESORT_TARGET_RATIO;
  }
  return ratio;
}

/** 与 `reactiveCompactByTokenGap` 同形态的合成占位：只存在于内存，永不落库。 */
function buildSyntheticUserMarker(): Message {
  return {
    id: `${REACTIVE_COMPACT_SYNTHETIC_ID_PREFIX}${Date.now()}`,
    role: 'user',
    content: [{ type: 'text', text: '[earlier conversation truncated for context recovery]' }],
    createdAt: Date.now(),
  };
}

/**
 * 计算「更狠」的丢弃投影。
 *
 * 返回的 `droppedMessages` 只含**真实落库**的消息（不含合成 user 占位），因为落库的
 * 压缩标记要拿它们生成摘要，而合成 id 在库里不存在 —— 把它写进摘要会把一段不存在
 * 的历史当成事实。
 */
export function buildLastResortProjection(
  input: LastResortProjectionInput,
): LastResortProjectionResult | null {
  const window = input.effectiveContextWindow;
  if (!Number.isFinite(window) || window <= 0) return null;
  if (input.messages.length === 0) return null;

  const groups = groupMessagesByApiRound([...input.messages]);
  if (groups.length < 2) return null;

  // 最后一条真实 user 消息 = 本轮请求；它所在的组与它之后的组都必须保留。
  // 合成占位不参与判定：它不是用户说过的话。
  const lastUserIndex = input.messages.reduce(
    (found, message, index) =>
      message.role === 'user' && !isReactiveCompactSyntheticId(message.id) ? index : found,
    -1,
  );
  if (lastUserIndex < 0) return null;
  const lastUserMessageId = input.messages[lastUserIndex]?.id;
  if (!lastUserMessageId) return null;

  const maxDropGroups = groups.findIndex((group) =>
    group.some((message) => message.id === lastUserMessageId),
  );
  if (maxDropGroups <= 0) return null;

  const targetTokens = Math.max(1, Math.floor(window * resolveTargetRatio(input.targetRatio)));
  const tokensBefore = Math.max(input.currentTokens, estimateHistoryTokens(input.messages));
  const tokensToRelease = tokensBefore > targetTokens ? tokensBefore - targetTokens : 0;

  let droppedGroups = 0;
  let releasedTokens = 0;
  while (droppedGroups < maxDropGroups) {
    if (tokensToRelease > 0 && releasedTokens >= tokensToRelease) break;
    const group = groups[droppedGroups];
    if (!group) break;
    releasedTokens += estimateGroupTokens(group);
    droppedGroups += 1;
  }
  if (droppedGroups <= 0) return null;

  const droppedMessages = groups.slice(0, droppedGroups).flat();
  const projectedMessages = groups.slice(droppedGroups).flat();
  if (projectedMessages.length === 0) return null;
  // 上游要求首条是 user：丢到某个 assistant 开头时补一条只存在于内存的占位。
  if (projectedMessages[0]?.role !== 'user') {
    projectedMessages.unshift(buildSyntheticUserMarker());
  }

  return {
    droppedMessages,
    droppedGroups,
    projectedMessages,
    targetTokens,
    tokensBefore,
    tokensAfter: estimateHistoryTokens(projectedMessages),
  };
}
