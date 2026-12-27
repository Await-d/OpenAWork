/**
 * 知识图谱 · 分层关系图布局（纯函数，无 DOM / G6 / React）。
 *
 * 旧力导向布局把「同一父节点下的几十个产物」都按短连杆吸到父节点表面，再靠斥力撑开，
 * 结果稳定收敛成一团密不透风的圆饼：画布大片留白、标签被碰撞过滤删光、关系也读不出来。
 * 本模块改用**确定性的左→右分层布局**，让关系图直接表达结构：
 *
 *   - 列：工作区 → 分类 → 上下文（架构/规则/记忆）→ 规格 → 计划 → 任务 → 实现/补丁 → 评审；
 *   - 行：每条产物派生链占一行，规格→计划→任务→实现→评审在同一水平线上依次向右流动；
 *   - 分支：一个父产物派生出多个子产物时，按叶子数分配行，父节点垂直居中于子节点之间；
 *   - 折叠聚合：大图默认只露出工作区 + 分类，分类按行均匀铺开，保留计数徽标与标签。
 *
 * 全部坐标由输入确定（无随机源 / 无时间依赖）；拖拽 pin 只覆盖被拖节点自身的位置，
 * 不会牵动其它节点。同 `model` / 视口 / pins 只解算一次并缓存。
 */

import type { GraphNodeGroup } from '../../../data/build-knowledge-graph.js';
import { countDiscRadius, nodeDrawnRadius } from './knowledge-graph-label-text.js';
import type { GraphModel, GraphNodeModel } from './knowledge-graph-model.js';
import type { GraphPinMap } from './knowledge-graph-pins.js';
import { aggregateRadiusFor } from './knowledge-graph-radius.js';

/** 布局使用的实时视口尺寸（容器测量值）。 */
export interface GraphViewportSize {
  readonly width: number;
  readonly height: number;
}

export interface PositionedNode {
  readonly model: GraphNodeModel;
  readonly x: number;
  readonly y: number;
  readonly radius: number;
}

export interface LayeredLayoutResult {
  readonly positions: readonly PositionedNode[];
  /** 解算耗时（ms）；缓存命中时为 0。 */
  readonly settleMs: number;
  /** 最终任意两绘制盘的最大重叠量（px，≥0）。 */
  readonly worstOverlap: number;
}

/** 视口尚未测量（0×0）时的回退尺寸。 */
export const LAYERED_FALLBACK_VIEWPORT: GraphViewportSize = { width: 960, height: 560 };

const HORIZONTAL_MARGIN = 40;
const TOP_MARGIN = 28;
const BOTTOM_MARGIN = 48;
const MIN_COLUMN_GAP = 80;
const MAX_COLUMN_GAP = 180;
const MIN_ROW_GAP = 56;
const MAX_ROW_GAP = 112;
/** 标签绘制在节点下方：估算视觉包围盒时给底部多留的高度（px）。 */
const LABEL_BOTTOM_ALLOWANCE = 20;
const LABEL_HALF_WIDTH = 40;
const FOOTPRINT_RATIO = 1.36;

const GROUP_ORDER: readonly GraphNodeGroup[] = [
  'architecture',
  'governance',
  'memory',
  'knowledge',
];
const GROUP_RANK = new Map<GraphNodeGroup, number>(
  GROUP_ORDER.map((group, index) => [group, index]),
);

/**
 * 产物阶段 → 列偏移。implementation / patch 合并为同一列（补丁是实现的轻量变体），
 * review / review_report 合并为评审列；若某条链里评审后又派生了评审报告，
 * 由列分配算法自动把它推到下一列，保证「子列恒在父列右侧」。
 */
const PHASE_COLUMN: Readonly<Record<string, number>> = {
  spec: 0,
  plan: 1,
  tasks: 2,
  implementation: 3,
  patch: 3,
  review: 4,
  review_report: 4,
};

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function resolveDimension(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function compareByGroupThenLabel(left: GraphNodeModel, right: GraphNodeModel): number {
  const groupDiff = (GROUP_RANK.get(left.group) ?? 99) - (GROUP_RANK.get(right.group) ?? 99);
  if (groupDiff !== 0) {
    return groupDiff;
  }
  const labelDiff = left.label.localeCompare(right.label, 'zh-CN');
  if (labelDiff !== 0) {
    return labelDiff;
  }
  return left.id.localeCompare(right.id, 'zh-CN');
}

function compareArtifacts(left: GraphNodeModel, right: GraphNodeModel): number {
  const leftPhase = PHASE_COLUMN[left.phase ?? ''] ?? -1;
  const rightPhase = PHASE_COLUMN[right.phase ?? ''] ?? -1;
  if (leftPhase !== rightPhase) {
    return leftPhase - rightPhase;
  }
  const labelDiff = left.label.localeCompare(right.label, 'zh-CN');
  if (labelDiff !== 0) {
    return labelDiff;
  }
  return left.id.localeCompare(right.id, 'zh-CN');
}

export function nodeRadiusFor(kind: GraphNodeModel['kind'], persisted: boolean): number {
  if (kind === 'workspace') {
    return 30;
  }
  if (kind === 'category') {
    return 19;
  }
  if (kind === 'artifact') {
    return persisted ? 15 : 13;
  }
  return persisted ? 16 : 14;
}

/** 模型节点的最终布局半径：折叠聚合 / 工作区枢纽按计数半径托底，叶子按类型与入库状态。 */
export function nodeRadiusForModel(model: GraphNodeModel): number {
  const base = nodeRadiusFor(model.kind, model.persisted);
  const count = model.descendantCount ?? 0;
  if (count <= 0) {
    return base;
  }
  if (model.collapsed === true) {
    return Math.max(base, aggregateRadiusFor(count));
  }
  if (model.kind === 'workspace') {
    return countDiscRadius(count, base);
  }
  return base;
}

function evenlyDistributedRow(index: number, count: number, totalRows: number): number {
  if (count <= 1 || totalRows <= 1) {
    return (totalRows - 1) / 2;
  }
  return (index * (totalRows - 1)) / (count - 1);
}

interface LayoutSlot {
  readonly col: number;
  readonly row: number;
}

interface LayoutSlots {
  readonly slots: ReadonlyMap<string, LayoutSlot>;
  readonly maxCol: number;
  readonly totalRows: number;
}

function buildLayoutSlots(model: GraphModel): LayoutSlots {
  const workspaceNodes = model.nodes.filter((node) => node.kind === 'workspace');
  const categoryNodes = model.nodes
    .filter((node) => node.kind === 'category')
    .toSorted(compareByGroupThenLabel);
  const contextNodes = model.nodes
    .filter(
      (node) => node.kind !== 'workspace' && node.kind !== 'category' && node.kind !== 'artifact',
    )
    .toSorted(compareByGroupThenLabel);
  const artifactNodes = model.nodes.filter((node) => node.kind === 'artifact');

  let nextCol = 0;
  const workspaceCol = workspaceNodes.length > 0 ? nextCol++ : null;
  const categoryCol = categoryNodes.length > 0 ? nextCol++ : null;
  const contextCol = contextNodes.length > 0 ? nextCol++ : null;
  const artifactBaseCol = nextCol;

  const slots = new Map<string, LayoutSlot>();
  const rowsByNodeId = new Map<string, number>();

  // 产物派生森林：derives 边取首个父节点，防止重复父级把同一节点分到两行。
  const artifactIds = new Set(artifactNodes.map((node) => node.id));
  const parentByChild = new Map<string, string>();
  const childrenByParent = new Map<string, GraphNodeModel[]>();
  for (const edge of model.edges) {
    if (edge.kind !== 'derives' || edge.from === edge.to) {
      continue;
    }
    if (!artifactIds.has(edge.from) || !artifactIds.has(edge.to)) {
      continue;
    }
    if (parentByChild.has(edge.to)) {
      continue;
    }
    const child = model.byId.get(edge.to);
    if (!child) {
      continue;
    }
    parentByChild.set(edge.to, edge.from);
    const siblings = childrenByParent.get(edge.from) ?? [];
    siblings.push(child);
    childrenByParent.set(edge.from, siblings);
  }
  for (const siblings of childrenByParent.values()) {
    siblings.sort(compareArtifacts);
  }

  const artifactColumns = new Map<string, number>();
  const artifactRows = new Map<string, number>();
  const visited = new Set<string>();
  let leafRowCount = 0;

  const visitArtifact = (node: GraphNodeModel, parentCol: number): number => {
    if (visited.has(node.id)) {
      return artifactRows.get(node.id) ?? 0;
    }
    visited.add(node.id);
    const phaseCol = PHASE_COLUMN[node.phase ?? ''] ?? 0;
    const col = Math.max(artifactBaseCol + phaseCol, parentCol + 1);
    artifactColumns.set(node.id, col);
    const children = (childrenByParent.get(node.id) ?? []).filter(
      (child) => !visited.has(child.id),
    );
    if (children.length === 0) {
      const row = leafRowCount;
      leafRowCount += 1;
      artifactRows.set(node.id, row);
      return row;
    }
    const childRows = children.map((child) => visitArtifact(child, col));
    const row = (Math.min(...childRows) + Math.max(...childRows)) / 2;
    artifactRows.set(node.id, row);
    return row;
  };

  const roots = artifactNodes
    .filter((node) => !parentByChild.has(node.id))
    .toSorted(compareArtifacts);
  for (const root of roots) {
    visitArtifact(root, artifactBaseCol - 1);
  }
  // 环或异常数据兜底：未访问的产物按根级补齐，绝不丢节点。
  for (const node of artifactNodes.toSorted(compareArtifacts)) {
    if (!visited.has(node.id)) {
      visitArtifact(node, artifactBaseCol - 1);
    }
  }

  const contentRows = Math.max(leafRowCount, contextNodes.length);
  const artifactOffset = leafRowCount > 0 ? (contentRows - leafRowCount) / 2 : 0;

  for (const [id, row] of artifactRows) {
    rowsByNodeId.set(id, row + artifactOffset);
  }
  for (const [id, col] of artifactColumns) {
    slots.set(id, { col, row: rowsByNodeId.get(id) ?? 0 });
  }

  // 上下文节点均匀铺开，避免相邻行「上一行标签压住下一行节点圆」：
  // 同一列里上下文节点半径（14/16）比产物（13/15）更大，紧凑行距会让标签被消歧丢弃。
  contextNodes.forEach((node, index) => {
    const row =
      contextNodes.length <= 1 || contentRows <= 1
        ? (contentRows - 1) / 2
        : (index * (contentRows - 1)) / (contextNodes.length - 1);
    rowsByNodeId.set(node.id, row);
    slots.set(node.id, { col: contextCol ?? 0, row });
  });

  const totalRows = contentRows > 0 ? contentRows : Math.max(1, categoryNodes.length);

  // 分类行优先对齐到「可见子节点平均行」：分类与自己的上下文/产物带同高，关系一眼可读。
  // 若两个分类被对齐到相邻行，分类盘半径 19 + 下方标签约需 72px 行距，必须再做一次
  // 最小 2 行间距的推开（无子节点的折叠分类则沿总行数均匀铺开）。
  const categoryRows = categoryNodes.map((node, index) => {
    const childRows = (model.childrenOf.get(node.id) ?? [])
      .map((childId) => rowsByNodeId.get(childId))
      .filter((row): row is number => row !== undefined);
    if (childRows.length === 0) {
      return evenlyDistributedRow(index, categoryNodes.length, totalRows);
    }
    return childRows.reduce((sum, value) => sum + value, 0) / childRows.length;
  });
  const minCategoryGap = Math.min(
    2,
    totalRows > 1 ? (totalRows - 1) / Math.max(1, categoryNodes.length - 1) : 0,
  );
  const orderedCategoryRows = categoryRows
    .map((row, index) => ({ row, index }))
    .toSorted((left, right) => left.row - right.row || left.index - right.index);
  for (let index = 1; index < orderedCategoryRows.length; index += 1) {
    const previous = orderedCategoryRows[index - 1];
    const current = orderedCategoryRows[index];
    if (previous && current && current.row < previous.row + minCategoryGap) {
      current.row = previous.row + minCategoryGap;
    }
  }
  const lastCategory = orderedCategoryRows[orderedCategoryRows.length - 1];
  if (lastCategory && lastCategory.row > totalRows - 1) {
    const shift = lastCategory.row - (totalRows - 1);
    for (const item of orderedCategoryRows) {
      item.row -= shift;
    }
  }
  const firstCategory = orderedCategoryRows[0];
  if (firstCategory && firstCategory.row < 0) {
    const shift = -firstCategory.row;
    for (const item of orderedCategoryRows) {
      item.row += shift;
    }
  }
  for (const item of orderedCategoryRows) {
    const node = categoryNodes[item.index];
    if (!node) {
      continue;
    }
    rowsByNodeId.set(node.id, item.row);
    slots.set(node.id, { col: categoryCol ?? 0, row: item.row });
  }

  const workspaceRow = (totalRows - 1) / 2;
  for (const node of workspaceNodes) {
    rowsByNodeId.set(node.id, workspaceRow);
    slots.set(node.id, { col: workspaceCol ?? 0, row: workspaceRow });
  }

  let maxCol = 0;
  for (const slot of slots.values()) {
    maxCol = Math.max(maxCol, slot.col);
  }

  return { slots, maxCol, totalRows };
}

/** 纯布局入口：按视口把模型摆成左→右分层结构，返回与 `model.nodes` 同序的坐标。 */
export function layoutLayeredGraph(
  model: GraphModel,
  viewport: GraphViewportSize,
  pins: GraphPinMap = new Map(),
): readonly PositionedNode[] {
  if (model.nodes.length === 0) {
    return [];
  }
  const width = resolveDimension(viewport.width, LAYERED_FALLBACK_VIEWPORT.width);
  const height = resolveDimension(viewport.height, LAYERED_FALLBACK_VIEWPORT.height);
  const { slots, maxCol, totalRows } = buildLayoutSlots(model);

  const colGap =
    maxCol > 0
      ? clamp((width - 2 * HORIZONTAL_MARGIN) / maxCol, MIN_COLUMN_GAP, MAX_COLUMN_GAP)
      : 0;
  const rowGap =
    totalRows > 1
      ? clamp((height - TOP_MARGIN - BOTTOM_MARGIN) / (totalRows - 1), MIN_ROW_GAP, MAX_ROW_GAP)
      : 0;
  const columnCenter = maxCol / 2;
  const rowCenter = (totalRows - 1) / 2;

  const raw = model.nodes.map((node) => {
    const slot = slots.get(node.id) ?? { col: 0, row: rowCenter };
    const radius = nodeRadiusForModel(node);
    return {
      node,
      radius,
      relX: (slot.col - columnCenter) * colGap,
      relY: (slot.row - rowCenter) * rowGap,
    };
  });

  // 把「节点 + 下方标签」的视觉包围盒居中到视口，而不是只居中节点圆心：
  // 标签只在节点下方，按圆心居中会让最底一行标签贴边甚至被裁掉。
  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const item of raw) {
    const halfWidth = Math.max(item.radius, LABEL_HALF_WIDTH);
    const footprint = item.radius * FOOTPRINT_RATIO;
    minX = Math.min(minX, item.relX - halfWidth);
    maxX = Math.max(maxX, item.relX + halfWidth);
    minY = Math.min(minY, item.relY - footprint);
    maxY = Math.max(maxY, item.relY + footprint + LABEL_BOTTOM_ALLOWANCE);
  }
  const xShift = raw.length > 0 ? width / 2 - (minX + maxX) / 2 : 0;
  const yShift = raw.length > 0 ? height / 2 - (minY + maxY) / 2 : 0;

  return raw.map(({ node, radius, relX, relY }) => {
    const pin = pins.get(node.id);
    if (pin && Number.isFinite(pin.x) && Number.isFinite(pin.y)) {
      return { model: node, x: pin.x, y: pin.y, radius };
    }
    return { model: node, x: relX + xShift, y: relY + yShift, radius };
  });
}

/** 任意两盘的最大重叠量（px，≥0）；绘制半径含折叠徽标托底。 */
export function measureLayeredOverlap(positions: readonly PositionedNode[]): number {
  let worst = 0;
  for (let left = 0; left < positions.length; left += 1) {
    const a = positions[left];
    if (!a) {
      continue;
    }
    const radiusA = nodeDrawnRadius(
      a.model.collapsed === true,
      a.model.descendantCount ?? 0,
      a.radius,
    );
    for (let right = left + 1; right < positions.length; right += 1) {
      const b = positions[right];
      if (!b) {
        continue;
      }
      const radiusB = nodeDrawnRadius(
        b.model.collapsed === true,
        b.model.descendantCount ?? 0,
        b.radius,
      );
      const overlap = radiusA + radiusB - Math.hypot(a.x - b.x, a.y - b.y);
      if (overlap > worst) {
        worst = overlap;
      }
    }
  }
  return worst;
}

interface CachedLayout {
  readonly viewport: string;
  readonly pins: GraphPinMap;
  readonly result: LayeredLayoutResult;
}

const layoutCache = new WeakMap<GraphModel, CachedLayout>();

function viewportKey(viewport: GraphViewportSize): string {
  return `${Math.round(viewport.width)}x${Math.round(viewport.height)}`;
}

/** 带缓存的布局入口：同一 `model` / 视口 / pins 只解算一次，焦点与配色变化不触发重排。 */
export function computeLayeredLayout(
  model: GraphModel,
  viewport: GraphViewportSize,
  pins: GraphPinMap,
): LayeredLayoutResult {
  const key = viewportKey(viewport);
  const cached = layoutCache.get(model);
  if (cached && cached.pins === pins && cached.viewport === key) {
    return cached.result;
  }
  const start = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const positions = layoutLayeredGraph(model, viewport, pins);
  const settleMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - start;
  const result: LayeredLayoutResult = {
    positions,
    settleMs,
    worstOverlap: measureLayeredOverlap(positions),
  };
  layoutCache.set(model, { viewport: key, pins, result });
  return result;
}
