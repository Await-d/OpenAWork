/**
 * parked-run 的**影子探针**（不改任何执行行为）。
 *
 * 背景见 `docs/architecture/ptc-no-replay-plan.md`：D1（审批重放重复副作用）的正确修法
 * 是「保住执行、不重放」，而它成立的前提是**恢复请求能稳定拿到同一个 `toolCallId`**。
 * 这个前提没法靠读代码确认——`blocked-tool-call-resume` 的派发路径可能改写 id，
 * 也可能换一个 id 重新发起。
 *
 * 所以先只做两件事，零行为改动：
 *   1. 撞审批时把 `toolCallId` 记下来（带时间戳）；
 *   2. 下一次进入 `run_code` 时查一次，命中就打一条 info 日志。
 *
 * 判据是**存在性证明**而不是比率：只有命中才打日志，所以日志里「出现过命中」本身
 * 就证明 id 在恢复派发中是稳定的，停放机制可以按计划实现。
 * 一条命中都没有 ⇒ 要么从没发生过「撞审批后恢复」，要么 id 不稳定 —— 两种情况下
 * 都不该动手实现注册表（前者说明没有需求，后者说明前提不成立）。
 *
 * 刻意用「标记」而不是真的停放执行：真停放会占住执行资源与内存，而在拿到命中率
 * 之前，那些开销换不来任何收益。
 */

/** 标记存活时间。与设计文档里 parked-run 的建议 TTL 对齐，避免两套口径。 */
export const PARKED_RUN_MARKER_TTL_MS = 10 * 60 * 1000;

const markers = new Map<string, number>();

/** 惰性清理：不建定时器（探针不该在网关里留定时器），访问时顺带淘汰。 */
function pruneExpired(nowMs: number): void {
  for (const [toolCallId, recordedAt] of markers) {
    if (nowMs - recordedAt >= PARKED_RUN_MARKER_TTL_MS) {
      markers.delete(toolCallId);
    }
  }
}

/** 记录「这个 toolCallId 因审批挂起过」。 */
export function recordPendingCodeRun(toolCallId: string, nowMs: number = Date.now()): void {
  pruneExpired(nowMs);
  markers.set(toolCallId, nowMs);
}

/**
 * 消费标记：命中即移除。
 *
 * **必须一次性消费**：同一 `toolCallId` 只可能有一次恢复请求，留着会让重复进入
 * （例如用户刷新后重放）也「命中」，把命中率虚高。
 */
export function consumePendingCodeRun(toolCallId: string, nowMs: number = Date.now()): boolean {
  pruneExpired(nowMs);
  if (!markers.has(toolCallId)) return false;
  markers.delete(toolCallId);
  return true;
}

/** 当前存活的标记数（测试与诊断用）。 */
export function readShadowMarkerCount(nowMs: number = Date.now()): number {
  pruneExpired(nowMs);
  return markers.size;
}

/** 清空。测试的 `afterEach` 必须调用，否则标记会跨用例泄漏成假命中。 */
export function resetShadowMarkers(): void {
  markers.clear();
}
