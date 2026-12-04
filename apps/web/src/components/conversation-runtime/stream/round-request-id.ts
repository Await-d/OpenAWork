/**
 * Request id the gateway persists for a NON-final model round.
 *
 * Mirrors `createIntermediateAssistantRequestId` in
 * `services/agent-gateway/src/routes/stream-model-round.ts`: the gateway stamps
 * `${requestId}:assistant:${round}` on every assistant message produced by a
 * round that ended with `tool_use`, and keeps the raw request id for the final
 * (`end_turn`) round. Stamping the same value on the client's locally committed
 * round lets snapshot reconciliation match the two by strong identity instead
 * of heuristic text comparison.
 */
export function createRoundAssistantRequestId(clientRequestId: string, roundIndex: number): string {
  return `${clientRequestId}:assistant:${roundIndex}`;
}

/** Whether every tool call in a non-empty set already exists in committed history. */
export function hasMatchingPersistedToolCallIds(
  persistedToolCallIds: ReadonlySet<string>,
  toolCallIds: ReadonlySet<string>,
): boolean {
  if (toolCallIds.size === 0) return false;
  return Array.from(toolCallIds).every((toolCallId) => persistedToolCallIds.has(toolCallId));
}

/**
 * 从已落库的助手消息反推「下一轮该用哪个轮次号」。
 *
 * 为什么不能只看恢复快照的 `usage.round`：AskUserQuestion / 审批暂停时网关的
 * runtime thread 已被 `clearSessionRuntimeThread` 清掉，`/recovery` 返回的
 * `runEvents` 是空数组，`recoverActiveAssistantStream` 因此拿不到任何 `usage`，
 * 上层会沿用**上一拍的旧快照**（可能是若干轮之前）。按旧快照 `usage.round + 1`
 * 铸出的 `clientRequestId` 会与历史里已存在的某一轮**同键**，本地提交的那条就会
 * 在 `deduplicateOverlappingMessages` 里被当成同一回合，顶掉旧槽位 —— 表现为
 * 「同一批消息 id 的相对顺序变化」。
 *
 * 网关侧续跑用 `deriveResumeRound`（`stream-runtime.ts`）从 transcript 取
 * `max(n) + 1`，本地必须用同一套推导才不会比网关小。
 *
 * `fallbackRound`（通常是 `usage.round + 1`）只作为下界兜底：历史里一条中间轮都
 * 找不到时（首轮即暂停）沿用它。
 */
export function resolveNextAssistantRoundIndex(input: {
  clientRequestId: string;
  messages: readonly { clientRequestId?: string | undefined }[] | null;
  fallbackRound: number;
}): number {
  const prefix = `${input.clientRequestId}:assistant:`;
  let maxHistoryRound = 0;
  for (const message of input.messages ?? []) {
    const value = message.clientRequestId;
    if (typeof value !== 'string' || !value.startsWith(prefix)) continue;
    const parsed = Number.parseInt(value.slice(prefix.length), 10);
    if (Number.isFinite(parsed) && parsed > maxHistoryRound) {
      maxHistoryRound = parsed;
    }
  }
  const fromHistory = maxHistoryRound > 0 ? maxHistoryRound + 1 : 0;
  return Math.max(fromHistory, input.fallbackRound, 1);
}

/**
 * attach 收尾提交该用的轮次号。
 *
 * ## 为什么不能直接「从历史反推下一个号」
 *
 * `resolveNextAssistantRoundIndex` 取的是**当前**历史里的最大轮次 +1。而 attach
 * 重连会把收尾再走一遍：历史里已经有上一次提交的那条，反推出的号就更大 ⇒ 两次
 * 提交的 `clientRequestId` 不同 ⇒ `replaceOrAppendStreamedAssistantMessage` 判定
 * 为不同消息 ⇒ **追加一条**。连接抖几次就重复几条（现场：提交一次交互后整段历史
 * 重复，刷新才正常）。
 *
 * 所以「从已开始的一轮接续」时（`resumedMidRound`）且是同一个请求（`base` 相同），
 * 直接复用上次提交的号：收尾会命中同身份替换分支，一条消息被更新而不是新增。
 *
 * ## 四个条件缺一不可
 *
 * - `resumedMidRound`：recovery 快照已带正文，说明这一轮在断开前就在生成，本次
 *   attach 是**继续它**。正常推进到下一轮时快照为空，沿用会把两轮压成同一个号。
 * - `base` 相同：不同请求的轮次号空间彼此独立，串用会把 A 请求的号写到 B 请求上。
 * - `!committedInThisAttach`：本次 attach **尚未**提交过。一次 attach 期间完全可能
 *   因工具调用推进多轮，第二轮的提交若看到上一轮刚写进游标的同 base 记录并复用，
 *   两轮会被压成同一个 `clientRequestId`，后一轮直接覆盖前一轮（**丢内容**，比重复
 *   更糟）。
 * - **本次正文必须与上次提交那条的正文完全相同**（`pendingText.trim() === previous`）。
 *   这一条挡的是「同一请求的下一轮」被误判成「同一轮的重复提交」：请求 X 的第 11 轮
 *   提交后（游标记 11），网关继续跑第 12 轮并断开重连时，`resumedMidRound` 同样为真、
 *   base 同样相同——但 recovery 带的是**第 12 轮**的正文，复用 11 会把第 12 轮写成
 *   `X:assistant:11` 并**覆盖第 11 轮**。
 *
 *   **判据必须是「完全相等」，不能放宽成「包含」**：助手正文常以上一轮的句子开头
 *   （第 11 轮「结论」、第 12 轮「结论：这是下一轮正文」），`includes` 在这种最常见
 *   的形态下恒为真，于是第 12 轮被当成第 11 轮的重复提交并**覆盖掉第 11 轮**。
 *   真正的重复提交发生在轮边界（正文此时已完整），一字不差；多出任何内容就说明是
 *   另一轮。`previousCommittedText` 为 `null`（历史里找不到那一条）时同样不复用——
 *   保守方向必须是「宁可重复，不可丢内容」。
 */
export function resolveAttachCommitRoundIndex(input: {
  /** 本次提交身份所属的 base 请求 id；解析不出时为 `null`。 */
  baseRequestId: string | null;
  /** 上一次 attach 提交时用的身份（跨 attach 持久，非本次 attach 的局部状态）。 */
  previousCommit: { base: string; round: number } | null;
  /** 本次 attach 是否从「已开始的一轮」接续（recovery 快照已带正文）。 */
  resumedMidRound: boolean;
  /** 本次 attach 是否已经提交过轮次。 */
  committedInThisAttach: boolean;
  /** `usage.round + 1` 与本地已推进轮次取大后的下界。 */
  fallbackRound: number;
  messages: readonly { clientRequestId?: string | undefined }[] | null;
  /** 本次要提交的正文（用于与上次提交那条比对，见「四个条件」最后一条）。 */
  pendingText: string;
  /**
   * 上次提交那条消息的正文；历史里找不到那一条时为 `null`（此时不复用）。
   *
   * 调用方按 `createRoundAssistantRequestId(previousCommit.base, previousCommit.round)`
   * 在历史里定位，并用 `readAssistantTracePayload(message)?.text` 取正文。
   */
  previousCommittedText: string | null;
}): number {
  if (!input.baseRequestId) {
    return input.fallbackRound;
  }
  if (
    !input.committedInThisAttach &&
    input.resumedMidRound &&
    input.previousCommit &&
    input.previousCommit.base === input.baseRequestId &&
    canReuseCommittedRoundText(input.previousCommittedText, input.pendingText)
  ) {
    return input.previousCommit.round;
  }
  return resolveNextAssistantRoundIndex({
    clientRequestId: input.baseRequestId,
    fallbackRound: input.fallbackRound,
    messages: input.messages,
  });
}

/**
 * 内容判据：本次正文是否与上次提交那条**完全一致**（同一轮的重复提交）。
 *
 * 三种「不复用」的形态，每一种都有明确的丢内容路径：
 *
 * - `previousCommittedText === null`（历史里找不到那一条）⇒ 无从校验，不复用；
 * - 上次正文为空（纯工具轮 / 只有思考）⇒ **同样不复用**。它的正文确实不会被覆盖，
 *   但那条消息**还带着工具分片**：复用轮次号会让本次提交命中「同身份替换」
 *   （`replaceOrAppendStreamedAssistantMessage`），把上一轮的工具卡整块换成本轮的
 *   正文 —— 丢内容，比多一条重复气泡严重得多；
 * - 本次正文比上次多出内容 ⇒ 是另一轮（见 `resolveAttachCommitRoundIndex` 的注释：
 *   助手正文常以上一轮的句子开头，`includes` 会被这种形态骗过）。
 *
 * 保守方向固定为「不复用」：不复用的代价是多一条重复气泡（刷新即恢复），
 * 而误复用的代价是**上一轮内容被静默覆盖**。
 */
function canReuseCommittedRoundText(
  previousCommittedText: string | null,
  pendingText: string,
): boolean {
  if (previousCommittedText === null) {
    return false;
  }
  const previous = previousCommittedText.trim();
  if (previous.length === 0) {
    return false;
  }
  return pendingText.trim() === previous;
}
