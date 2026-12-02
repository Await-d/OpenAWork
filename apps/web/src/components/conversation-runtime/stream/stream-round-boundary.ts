/**
 * Round-boundary detection shared by the chat and team stream consumers.
 *
 * The gateway persists **one assistant message per model round**
 * (`services/agent-gateway/src/routes/stream-model-round.ts` → `finalizeAssistant`)
 * and emits a `usage` chunk carrying that round's index as soon as the round is
 * over — before the round's tools run and before any chunk of the next round.
 *
 * That makes `usage.round` the authoritative boundary signal: once the highest
 * reported round is ≥ the round the client is currently accumulating, every
 * later text / reasoning chunk belongs to the next round.
 *
 * Two details matter for correctness:
 *
 * - the boundary is applied when *content* arrives, never on the `usage` chunk
 *   itself — the tool results of the round that just ended arrive after `usage`
 *   and must still land on that round's message;
 * - `usage` is only emitted when the upstream reported usage, so landed
 *   `tool_result` remains a fallback signal (tools only ever run once their
 *   round has been persisted) — but only once **every** tool of the round has
 *   landed, see {@link haveAllToolResultsLanded}.
 *
 * The previous heuristic ("any thinking after a tool_call starts a new round")
 * missed the common `tool_call → text` case and split single-round
 * interleavings such as `tool_call → reasoning`.
 */

/**
 * 兜底信号：本轮**全部**工具都已落定。
 *
 * 只有全落定才意味着「这一轮确实结束了」，此后到达的正文必然属于下一轮。
 * 按「任一工具落定」判定会在一轮内的多工具场景里提前切轮，后果是本地铸出
 * `req:assistant:2..N` 而网关那 N 个工具全属同一轮（只落 `req:assistant:1` +
 * 终轮 base）。轮次序列一旦错位，快照对账的方向性判据（`canAdoptSnapshotRound`）
 * 对整批都返回 false，本地那份被整组 append —— 现场就是「从当次提问开始整组
 * 消息重复一遍」，同时被切走那轮的工具结果匹配不到自己的 `tool_call`，卡片永久
 * 停在执行中（刷新走服务端快照才恢复）。
 *
 * 空集合返回 `false`：没有任何工具说明这一轮还在收 content，不构成边界证据。
 */
export function haveAllToolResultsLanded(toolCalls: Iterable<{ status?: string }>): boolean {
  let seen = 0;
  for (const toolCall of toolCalls) {
    seen += 1;
    const status = toolCall.status;
    if (status !== 'completed' && status !== 'paused' && status !== 'error') {
      return false;
    }
  }
  return seen > 0;
}

export interface RoundBoundaryInput {
  /** Round the client is currently accumulating (1-based, first round = 1). */
  currentRoundIndex: number;
  /** Highest round the gateway reported as finished (`usage.round`); null when unknown. */
  lastCompletedRound: number | null;
  /** Tool calls seen in the current round, used as the fallback signal. */
  toolCalls: Iterable<{ status?: string }>;
}

/**
 * Whether the gateway has already moved past the round being accumulated.
 *
 * This is the *primary*, authoritative signal: `usage.round` is emitted once the
 * round is over. It is safe for every kind of content — including a
 * `tool_call_delta`, because all tool calls of a round stream before that
 * round's `usage` chunk (parallel tool calls included).
 */
export function hasGatewayAdvancedRound(input: {
  currentRoundIndex: number;
  lastCompletedRound: number | null;
}): boolean {
  const { currentRoundIndex, lastCompletedRound } = input;
  return lastCompletedRound !== null && lastCompletedRound >= currentRoundIndex;
}

/**
 * Whether newly arriving content has to open a new round first.
 *
 * Call this *before* appending text / reasoning (and before closing the round
 * on `done`); it is idempotent within a round because committing the round
 * clears the tool calls and advances `currentRoundIndex`.
 *
 * Unlike {@link hasGatewayAdvancedRound} this also accepts the `tool_result`
 * fallback, which is what covers rounds whose `usage` chunk never arrived. It
 * must not be used for `tool_call_delta`: a resumed round re-streams tool calls
 * after its own tool result, and the fallback would split it.
 *
 * 兜底判据是「**全部**工具落定」（{@link haveAllToolResultsLanded}），不是「任一」：
 * 一轮里发多个 `tool_use` 时，第一个工具返回后剩下的还在跑，此刻到达的正文仍是
 * 同一轮的轮内说明。按「任一」判会把这一轮切开，本地轮次号随即与网关错位，
 * 快照对账整批失配 —— 整组消息重复 + 工具卡永久停在执行中。
 */
export function shouldStartNewRound(input: RoundBoundaryInput): boolean {
  if (hasGatewayAdvancedRound(input)) {
    return true;
  }
  return haveAllToolResultsLanded(input.toolCalls);
}

/** Round index the next content should be accumulated under. */
export function resolveNextRoundIndex(input: {
  currentRoundIndex: number;
  lastCompletedRound: number | null;
}): number {
  const { currentRoundIndex, lastCompletedRound } = input;
  return lastCompletedRound !== null && lastCompletedRound >= currentRoundIndex
    ? lastCompletedRound + 1
    : currentRoundIndex + 1;
}
