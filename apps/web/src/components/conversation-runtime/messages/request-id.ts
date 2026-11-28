/**
 * 「本地助手消息能否对齐到快照中间轮」判定 —— 快照对账的唯一口径。
 *
 * 背景
 * ----
 * 网关按**轮**持久化助手消息：带 `tool_use` 的中间轮 `clientRequestId` 是
 * `${clientRequestId}:assistant:<round>`
 * （`services/agent-gateway/src/routes/stream-model-round.ts` 的
 * `createIntermediateAssistantRequestId`），只有**终轮**沿用客户端给的原始 id。
 * 客户端 `finalizeStreamMessage` 落出来的本地副本一律带原始 id —— 于是同一轮回复
 * 在两侧的身份不同：本地 `req`、快照 `req:assistant:4`。
 *
 * 旧实现把「两侧都有 clientRequestId 且不相等」直接当成不同请求**硬跳过**，本地
 * 副本永远对不上快照：提交回答触发快照重载后，它被追加到转录末尾（正文跑到工具卡
 * 之后 = 错位）或按 `status: 'streaming'` 直接丢弃（正文消失），等 4~5 秒后下一拍
 * 快照 / attach 用服务端身份重建才恢复。
 *
 * 为什么方向不可对称
 * ----
 * 派生 id 只出现在「带 tool_use 的中间轮」，终轮用 base id。于是：
 *
 * - **本地 base ↔ 快照派生**：本地是「当前这一轮」尚未落库的副本，快照是该轮的落库
 *   形态 → 同一条回复，**可对齐**；
 * - **本地派生 ↔ 快照 base**：本地是已落库的中间轮，快照是该请求的终轮 → **不同
 *   轮次**，绝不可折叠（回归 `不同轮次共享分片时不得由附近匹配吞掉本地轮次` 锁的
 *   就是这条，放宽会把终轮吞进中间轮）；
 * - 派生 ↔ 派生（`:assistant:4` / `:assistant:5`）：同请求的不同中间轮 → 不可对齐。
 *
 * 因此这里只接受「快照 id 是本地 id 的中间轮派生」这一种方向，且它只放宽「是否允许
 * 进入候选比较」，真正配对仍要靠 part id / toolCallId 重叠或内容等价来确认。
 */

const DERIVED_ASSISTANT_INFIX = ':assistant:';

/** `value` 是否是 `requestId` 的中间轮派生 id（`<requestId>:assistant:<n>`）。 */
export function isDerivedAssistantRequestId(value: string | undefined, requestId: string): boolean {
  if (!value || requestId.length === 0) {
    return false;
  }
  const prefix = `${requestId}${DERIVED_ASSISTANT_INFIX}`;
  if (!value.startsWith(prefix)) {
    return false;
  }
  const round = value.slice(prefix.length);
  if (round.length === 0) {
    return false;
  }
  for (const character of round) {
    if (character < '0' || character > '9') {
      return false;
    }
  }
  return true;
}

/**
 * 本地消息（`localRequestId`）能否与快照消息（`snapshotRequestId`）对齐。
 *
 * - 任一侧缺失：`true`（缺 id 不构成冲突证据，沿用既有语义）；
 * - 相等：`true`；
 * - 快照是「本地 id 的中间轮派生」：`true`（同一轮的两份副本）；
 * - 其余（含反方向的派生/base）：`false`。
 */
export function canAdoptSnapshotRound(
  localRequestId: string | undefined,
  snapshotRequestId: string | undefined,
): boolean {
  if (localRequestId === undefined || snapshotRequestId === undefined) {
    return true;
  }
  if (localRequestId === snapshotRequestId) {
    return true;
  }
  return isDerivedAssistantRequestId(snapshotRequestId, localRequestId);
}
