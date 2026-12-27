import type { HandoffEntry } from '../../../../stores/team/team-events.js';

function readCreatedOrder(entry: HandoffEntry): number {
  return entry.createdAt ?? entry.startedAt ?? entry.updatedAt ?? 0;
}

function readClientRequestId(entry: HandoffEntry): string | null {
  const value = entry.clientRequestId;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * 只保留最新一回合（clientRequestId）的 handoff。
 *
 * 背景：`/team/runtime` 快照最多返回最新 200 条 handoff；历史回合失败记录在
 * 新一轮清理时会被回写 `updated_at` 并涌入快照，若顶部横幅直接对全部快照计数，
 * 会把历史 cancelled/failed 误报成「本轮 120 个已取消」。
 *
 * 取值口径：
 *   - 以 `createdAt`（缺失时退回 startedAt/updatedAt）最大的 handoff 所属
 *     clientRequestId 作为「当前回合」；不能用 updatedAt，因为取消清理会改写旧记录时间。
 *   - 没有任何记录携带 clientRequestId（旧数据 / 单元测试）时退回全量，保持兼容。
 */
export function selectCurrentRoundHandoffs(entries: readonly HandoffEntry[]): HandoffEntry[] {
  let latestRequestId: string | null = null;
  let latestOrder = Number.NEGATIVE_INFINITY;

  for (const entry of entries) {
    const requestId = readClientRequestId(entry);
    if (!requestId) continue;
    const order = readCreatedOrder(entry);
    if (order > latestOrder) {
      latestOrder = order;
      latestRequestId = requestId;
    }
  }

  if (!latestRequestId) {
    return [...entries];
  }

  // 当前回合仍可能混有无回合键的记录（例如 POST /team/handoffs 手动创建、
  // 旧数据）；只保留在当前回合最早记录之后创建的，避免历史无键记录污染统计，
  // 又不让当前回合里的无键记录被静默丢掉。
  let roundStart = Number.POSITIVE_INFINITY;
  for (const entry of entries) {
    if (readClientRequestId(entry) !== latestRequestId) continue;
    const order = readCreatedOrder(entry);
    if (order < roundStart) roundStart = order;
  }

  return entries.filter((entry) => {
    const requestId = readClientRequestId(entry);
    if (requestId === latestRequestId) return true;
    if (requestId !== null) return false;
    return entry.createdAt !== undefined && entry.createdAt >= roundStart;
  });
}
