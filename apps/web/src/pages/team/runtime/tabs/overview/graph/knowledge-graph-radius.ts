/**
 * 知识图谱 · 折叠聚合节点半径契约（纯函数，无 DOM / G6 / React）。
 *
 * 布局层（计算聚合盘半径与行/列间距）、样式层（绘制节点与计数徽标）与标签层共用同一份
 * 计数半径：以对数缩放随后代数量增长并钳制在硬顶内，900 个后代的组也不会变成巨型圆盘。
 */

/** 折叠聚合半径的底数与对数增长系数（数量越大越接近上限）。 */
const AGGREGATE_RADIUS_BASE = 22;
const AGGREGATE_RADIUS_LOG_FACTOR = 6;

/** 折叠聚合半径上限：无论后代多少，盘面都不超过该值。 */
export const AGGREGATE_RADIUS_MAX = 46;

/** 拥挤场景下聚合半径收缩的地板；与最大叶子半径（已入库 artifact 15 / knowledge 16）同量级。 */
export const AGGREGATE_RADIUS_FLOOR = 16;

/**
 * 折叠聚合的**计数半径**：以对数缩放随后代数量增长并钳制在上限内；
 * 叶子仍沿用布局层的按类型尺寸。非正数 / 非法输入返回 0。
 */
export function aggregateRadiusFor(descendantCount: number): number {
  if (!Number.isFinite(descendantCount) || descendantCount <= 0) {
    return 0;
  }
  const scaled =
    AGGREGATE_RADIUS_BASE + AGGREGATE_RADIUS_LOG_FACTOR * Math.log10(1 + descendantCount);
  return Math.min(AGGREGATE_RADIUS_MAX, scaled);
}
