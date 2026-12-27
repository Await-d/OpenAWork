/**
 * 260916-层级可视化重构 · 泳道轨迹模型（纯函数）
 *
 * 把 handoff 流投影成「泳道 × 时间槽」的二维轨迹：
 *   - 纵轴：角色层泳道（FLOW_LAYERS 全量保留，空层不下沉，避免连线断裂）；
 *   - 横轴：按首次开始时间（startedAt ?? updatedAt）升序切出的等宽时间槽（列）；
 *   - 节点：每条 handoff 落在其 toRoleLayer 泳道、对应时间槽上；
 *   - 连线：从**源会话在前序时间槽中的真实节点**指向目标节点（找不到源节点时
 *     退化为左侧引入），因此打回 / 重试 / 多轮复用会画成真实的回折链。
 *
 * 之所以用等宽时间槽而不是真实时间比例轴：handoff 的时间分布极不均匀
 * （可能一次任务里 90% 的交接挤在几秒内、另一次跨了几小时），比例轴会让
 * 小样本不可读。时间语义由列头标签承担。
 *
 * 本文件不依赖 React，全部为可测纯函数。
 */

import type {
  HandoffEntry,
  HandoffState,
  LayerNode,
  TeamRoleLayer,
} from '../../../../../stores/team/team-events.js';
import { getRoleLayerIdentity } from '../../data/role-layer-identity.js';
import { FLOW_LAYERS, isActiveHandoffState } from './layer-flow-state.js';
import type { LayerFlowDensityMode } from './layer-flow-view-model.js';

/** 列宽下限：低于该值节点文字将不可读（列多时横向滚动，而不是压窄）。 */
export const SWIMLANE_MIN_COLUMN_WIDTH = 144;
/**
 * 列宽上限：列极少（≤6）时才生效，避免节点在超宽列里漂得过远；
 * 7 列以上基本由可视宽度平摊（铺满）。
 */
export const SWIMLANE_MAX_COLUMN_WIDTH = 320;
/** 兼容旧默认：几何函数未显式传列宽时使用下限。 */
export const SWIMLANE_COLUMN_WIDTH = SWIMLANE_MIN_COLUMN_WIDTH;
export const SWIMLANE_NODE_WIDTH = 120;
/** 节点宽度下限：列宽被压到贴齐可视宽度时（如 15 列 / 2016px）节点可收窄到该值，仍保留两侧 16px 间隙。 */
export const SWIMLANE_NODE_MIN_WIDTH = 112;
/** 列宽贴齐可视宽度的下限（节点宽下限 + 两侧间隙）：低于该值则回落到 144px 并横向滚动。 */
const SWIMLANE_FIT_COLUMN_WIDTH_FLOOR = SWIMLANE_NODE_MIN_WIDTH + 16;
/** 节点宽度上限：列宽铺满时节点同步放大，避免卡片在宽列里显得孤立。 */
export const SWIMLANE_NODE_MAX_WIDTH = 220;
/**
 * 节点基准高度（渲染为 min-height）：需容纳「路由行 + 两行摘要 + 状态脚」+ 内边距，
 * 低于该值摘要会被裁切；同时用于节点在泳道内的垂直居中定位。
 */
export const SWIMLANE_NODE_HEIGHT = 76;
/** 节点高度上限：高泳道里节点同步增高，摘要可展示更多行。 */
export const SWIMLANE_NODE_MAX_HEIGHT = 150;
/** 泳道高度下限（节点 76 + 呼吸空间）；实际高度按可用高度自适应，见 resolveSwimlaneLaneMetrics。 */
export const SWIMLANE_MIN_LANE_HEIGHT = 96;
/** 泳道高度上限：再高节点就会在泳道里显得孤立。 */
export const SWIMLANE_MAX_LANE_HEIGHT = 220;
/** 空泳道 / 当前密度下无可见节点的泳道折叠后的高度：只容纳层名，不占用整条泳道空间。 */
export const SWIMLANE_COMPACT_LANE_HEIGHT = 56;
/** 兼容旧默认：几何函数未显式传泳道高时使用下限。 */
export const SWIMLANE_LANE_HEIGHT = SWIMLANE_MIN_LANE_HEIGHT;
export const SWIMLANE_AXIS_HEIGHT = 30;
/** 活跃密度下额外携带的最近历史条数（保证视图不为空、有上下文）。 */
export const SWIMLANE_ACTIVE_CONTEXT_LIMIT = 8;

export interface SwimlaneColumn {
  index: number;
  label: string;
  timeMs: number;
}

export interface SwimlaneNode {
  active: boolean;
  columnIndex: number;
  fromLayer: TeamRoleLayer;
  /** 交接来源会话；用于连线溯源与聚焦链计算。 */
  fromSessionId: string | null;
  handoffId: string;
  /** 原始目标层（可能为 tester / user，界面上仍显示真实层名）。 */
  layer: TeamRoleLayer;
  /** 归属泳道序号（tester → 评审泳道、user → 接待泳道），决定节点 y 坐标。 */
  laneIndex: number;
  retryCount: number;
  sessionId: string | null;
  state: HandoffState;
  summary: string | null;
  timeMs: number;
}

export interface SwimlaneLink {
  active: boolean;
  /** 源节点所在时间槽；-1 表示找不到源节点（如用户直接发起），改走左侧引入。 */
  fromColumnIndex: number;
  fromLayer: TeamRoleLayer;
  handoffId: string;
  state: HandoffState;
  /** 目标节点所在时间槽（= 本条 handoff 的列）。 */
  toColumnIndex: number;
  toLayer: TeamRoleLayer;
}

export interface SwimlaneLane {
  active: boolean;
  /** 无会话且无交接：渲染为折叠窄条，不占用整条泳道高度。 */
  empty: boolean;
  /** 当前密度下是否存在可见节点；false 时折叠为窄条（保留标签与计数，不撑满空画布）。 */
  hasVisibleNodes?: boolean;
  inboundCount: number;
  label: string;
  layer: TeamRoleLayer;
  lastTimeMs: number | null;
  sessionCount: number;
  state: HandoffState | 'idle';
}

export interface SwimlaneModel {
  columns: SwimlaneColumn[];
  lanes: SwimlaneLane[];
  links: SwimlaneLink[];
  nodes: SwimlaneNode[];
}

export interface BuildLayerSwimlaneModelInput {
  densityMode: LayerFlowDensityMode;
  handoffs: Iterable<HandoffEntry>;
  nodes: Iterable<LayerNode>;
  selectedHandoffId?: string | null;
}

/**
 * 自适应列宽：列少时把可用宽度平摊铺满（消除右侧大片空白），
 * 列多时保持下限宽度并交由横向滚动。
 */
export function resolveSwimlaneColumnWidth(columnCount: number, viewportWidth: number): number {
  if (columnCount <= 0 || viewportWidth <= 0) {
    return SWIMLANE_MIN_COLUMN_WIDTH;
  }
  const fittingWidth = viewportWidth / columnCount;
  // 列数刚好卡在下限附近（如 14 列 / 2011px ≈ 143.6px）：直接贴齐可视宽度，
  // 否则 144px 下限会让画布溢出几像素、常驻一条几乎拉满的横向滚动条。
  if (fittingWidth >= SWIMLANE_FIT_COLUMN_WIDTH_FLOOR && fittingWidth < SWIMLANE_MIN_COLUMN_WIDTH) {
    return fittingWidth;
  }
  return Math.min(Math.max(fittingWidth, SWIMLANE_MIN_COLUMN_WIDTH), SWIMLANE_MAX_COLUMN_WIDTH);
}

/** 时间槽 → 画布 x（列左边缘）。 */
export function swimlaneColumnLeft(index: number, columnWidth = SWIMLANE_COLUMN_WIDTH): number {
  return index * columnWidth;
}

/** 时间槽 → 画布 x（列中心，也是节点中心）。 */
export function swimlaneColumnCenterX(index: number, columnWidth = SWIMLANE_COLUMN_WIDTH): number {
  return swimlaneColumnLeft(index, columnWidth) + columnWidth / 2;
}

/** 节点 → 画布 x（节点左边缘，列内居中）。 */
export function swimlaneNodeLeft(
  index: number,
  columnWidth = SWIMLANE_COLUMN_WIDTH,
  nodeWidth = SWIMLANE_NODE_WIDTH,
): number {
  return swimlaneColumnLeft(index, columnWidth) + (columnWidth - nodeWidth) / 2;
}

/** 节点宽度：随列宽放大（列宽 207 → 183），列宽收窄时保底 112，让卡片填满列而不是在宽列里漂着。 */
export function resolveSwimlaneNodeWidth(columnWidth = SWIMLANE_COLUMN_WIDTH): number {
  return Math.min(Math.max(columnWidth - 24, SWIMLANE_NODE_MIN_WIDTH), SWIMLANE_NODE_MAX_WIDTH);
}

/** 节点高度：随泳道高度增高（泳道 220 → 150），减少泳道里的空白并容纳更多摘要行。 */
export function resolveSwimlaneNodeHeight(laneHeight = SWIMLANE_LANE_HEIGHT): number {
  return Math.min(Math.max(laneHeight - 32, SWIMLANE_NODE_HEIGHT), SWIMLANE_NODE_MAX_HEIGHT);
}

/** 泳道是否折叠：完全空泳道，或当前密度下没有可见节点的泳道。 */
export function isSwimlaneLaneCollapsed(lane: SwimlaneLane): boolean {
  return lane.empty || lane.hasVisibleNodes === false;
}

/** 泳道 → 画布 y（泳道中心线）。 */
export function swimlaneLaneCenterY(index: number, laneHeight = SWIMLANE_LANE_HEIGHT): number {
  return index * laneHeight + laneHeight / 2;
}

/**
 * 泳道布局：空泳道与当前密度下无可见节点的泳道折叠为窄条，
 * 把高度让给有内容的泳道；有内容的泳道按剩余可用高度平摊，并夹在 [下限, 上限] 之间。
 *
 * 固定等分高度会带来两个问题：高屏上留白、内容少时空泳道占用等量高度。
 */
export function resolveSwimlaneLaneMetrics(
  lanes: readonly SwimlaneLane[],
  availableHeight: number,
): SwimlaneLaneMetrics[] {
  if (lanes.length === 0) {
    return [];
  }
  const collapsedFlags = lanes.map(isSwimlaneLaneCollapsed);
  const collapsedCount = collapsedFlags.filter(Boolean).length;
  const activeCount = lanes.length - collapsedCount;
  const budget = Math.max(
    availableHeight - SWIMLANE_AXIS_HEIGHT - collapsedCount * SWIMLANE_COMPACT_LANE_HEIGHT,
    0,
  );
  const activeHeight =
    activeCount > 0
      ? Math.min(Math.max(budget / activeCount, SWIMLANE_MIN_LANE_HEIGHT), SWIMLANE_MAX_LANE_HEIGHT)
      : SWIMLANE_MIN_LANE_HEIGHT;

  let top = 0;
  return lanes.map((lane, index) => {
    const height = collapsedFlags[index] ? SWIMLANE_COMPACT_LANE_HEIGHT : activeHeight;
    const metrics: SwimlaneLaneMetrics = { centerY: top + height / 2, height, top };
    top += height;
    return metrics;
  });
}

/** 各泳道中心 y（按泳道序号），供连线路径与节点定位使用。 */
export function resolveSwimlaneLaneCenters(metrics: readonly SwimlaneLaneMetrics[]): number[] {
  return metrics.map((item) => item.centerY);
}

export function swimlaneLaneTotalHeight(metrics: readonly SwimlaneLaneMetrics[]): number {
  return metrics.reduce((sum, item) => sum + item.height, 0);
}

/**
 * 把任意 TeamRoleLayer 映射到泳道序号；非 flow 层（user / tester）折叠到最近的
 * 权威层，未知层回落到接待泳道。
 */
export function resolveSwimlaneLaneIndex(layer: TeamRoleLayer): number {
  const direct = FLOW_LAYERS.indexOf(layer);
  if (direct >= 0) {
    return direct;
  }
  if (layer === 'user') {
    return 0;
  }
  if (layer === 'tester') {
    return FLOW_LAYERS.length - 1;
  }
  return 0;
}

export interface SwimlaneGeometry {
  height: number;
  laneCount: number;
  width: number;
}

/** 单条泳道的布局结果（空泳道会被折叠）。 */
export interface SwimlaneLaneMetrics {
  centerY: number;
  height: number;
  top: number;
}

export function measureSwimlane(
  columnCount: number,
  columnWidth = SWIMLANE_COLUMN_WIDTH,
  laneHeight = SWIMLANE_LANE_HEIGHT,
): SwimlaneGeometry {
  const safeColumnCount = Math.max(columnCount, 1);
  return {
    height: FLOW_LAYERS.length * laneHeight,
    laneCount: FLOW_LAYERS.length,
    width: safeColumnCount * columnWidth,
  };
}

/**
 * 连线路径：正交折线（源卡边缘 → 源列间隙 → 源泳道留白走廊 → 目标列间隙 → 目标卡边缘）。
 *
 * 走泳道留白走廊而不是大跨度贝塞尔：长距离连线不会从无关卡片背后穿过，
 * 避免看起来像是连到了中间的节点上。回折（目标在源左边）镜像走源卡左缘 → 目标卡右缘；
 * 找不到源节点时只在目标列左侧空隙画一条从来源层落下的短箭头，不横跨画布。
 */
export function buildSwimlaneLinkPath(
  link: SwimlaneLink,
  columnWidth = SWIMLANE_COLUMN_WIDTH,
  laneCenters: readonly number[] = [],
  nodeWidth = 0,
  laneHeights: readonly number[] = [],
): string {
  const fromLaneIndex = resolveSwimlaneLaneIndex(link.fromLayer);
  const toLaneIndex = resolveSwimlaneLaneIndex(link.toLayer);
  const targetCenterX = swimlaneColumnCenterX(link.toColumnIndex, columnWidth);
  const targetY = laneCenters[toLaneIndex] ?? 0;
  const sourceY = laneCenters[fromLaneIndex] ?? 0;
  const gap = Math.max(columnWidth - nodeWidth, 0);
  const stub = Math.min(14, Math.max(6, gap / 2));

  if (link.fromColumnIndex < 0) {
    const targetX = targetCenterX - nodeWidth / 2;
    const turnX = Math.max(2, targetX - stub);
    return [
      `M ${round(turnX)} ${round(sourceY)}`,
      `L ${round(turnX)} ${round(targetY)}`,
      `L ${round(targetX)} ${round(targetY)}`,
    ].join(' ');
  }

  const backward = link.fromColumnIndex > link.toColumnIndex;
  const sourceCenterX = swimlaneColumnCenterX(link.fromColumnIndex, columnWidth);
  const sourceX = backward ? sourceCenterX - nodeWidth / 2 : sourceCenterX + nodeWidth / 2;
  const targetX = backward ? targetCenterX + nodeWidth / 2 : targetCenterX - nodeWidth / 2;
  const sourceTurnX = backward ? sourceX - stub : sourceX + stub;
  const targetTurnX = backward ? targetX + stub : targetX - stub;
  const corridorY = resolveSwimlaneCorridorY({
    fromLaneIndex,
    laneHeights,
    sourceY,
    toLaneIndex,
    track: Math.max(link.fromColumnIndex, 0) % 3,
  });

  return [
    `M ${round(sourceX)} ${round(sourceY)}`,
    `L ${round(sourceTurnX)} ${round(sourceY)}`,
    `L ${round(sourceTurnX)} ${round(corridorY)}`,
    `L ${round(targetTurnX)} ${round(corridorY)}`,
    `L ${round(targetTurnX)} ${round(targetY)}`,
    `L ${round(targetX)} ${round(targetY)}`,
  ].join(' ');
}

/**
 * 走廊 Y：在来源泳道的卡片留白带里走横线（向下走底带、向上走顶带），
 * 不同来源列错开 3 条轨道，减少不同父节点的横线重叠；折叠泳道没有卡片，直接走泳道中心。
 */
function resolveSwimlaneCorridorY(input: {
  fromLaneIndex: number;
  laneHeights: readonly number[];
  sourceY: number;
  toLaneIndex: number;
  track: number;
}): number {
  const { fromLaneIndex, laneHeights, sourceY, toLaneIndex, track } = input;
  const laneHeight = laneHeights[fromLaneIndex] ?? 0;
  if (laneHeight <= 0 || laneHeight <= SWIMLANE_COMPACT_LANE_HEIGHT) {
    return sourceY;
  }
  const nodeHeight = resolveSwimlaneNodeHeight(laneHeight);
  const padding = Math.max((laneHeight - nodeHeight) / 2, 0);
  if (padding <= 0) {
    return sourceY;
  }
  const offset = nodeHeight / 2 + padding * (0.15 + 0.3 * track);
  return sourceY + (toLaneIndex < fromLaneIndex ? -offset : offset);
}

/**
 * 聚焦集合：选中某条 handoff 时，沿会话交接链（父 → 子）双向展开，
 * 返回链上全部 handoff 的 id；返回 null 表示无聚焦（全部正常显示）。
 */
export function resolveSwimlaneFocusHandoffIds(
  model: SwimlaneModel,
  selectedHandoffId: string | null,
): Set<string> | null {
  if (!selectedHandoffId) {
    return null;
  }
  const selected = model.nodes.find((node) => node.handoffId === selectedHandoffId);
  if (!selected?.sessionId) {
    return null;
  }

  const childrenBySession = new Map<string, Set<string>>();
  const parentBySession = new Map<string, string>();
  for (const node of model.nodes) {
    const sessionId = node.sessionId;
    const parentSessionId = node.fromSessionId;
    if (!sessionId || !parentSessionId || parentSessionId === sessionId) {
      continue;
    }
    const children = childrenBySession.get(parentSessionId);
    if (children) {
      children.add(sessionId);
    } else {
      childrenBySession.set(parentSessionId, new Set([sessionId]));
    }
    if (!parentBySession.has(sessionId)) {
      parentBySession.set(sessionId, parentSessionId);
    }
  }

  const chain = new Set<string>([selected.sessionId]);

  const ascended = new Set<string>([selected.sessionId]);
  let cursor = parentBySession.get(selected.sessionId);
  while (cursor && !ascended.has(cursor)) {
    ascended.add(cursor);
    chain.add(cursor);
    cursor = parentBySession.get(cursor);
  }

  const visited = new Set<string>([selected.sessionId]);
  const queue: string[] = [selected.sessionId];
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) {
      break;
    }
    const children = childrenBySession.get(current);
    if (!children) {
      continue;
    }
    for (const child of children) {
      if (visited.has(child)) {
        continue;
      }
      visited.add(child);
      chain.add(child);
      queue.push(child);
    }
  }

  return new Set(
    model.nodes
      .filter((node) => node.sessionId !== null && chain.has(node.sessionId))
      .map((node) => node.handoffId),
  );
}

/**
 * 时间槽标签：与前一列同一分钟内（密集交接）显示相对增量「+12s / +2m」，
 * 否则显示绝对时间（同日 HH:MM，跨日补 MM-DD）；无效时间为 '—'。
 *
 * 之所以要做相对增量：一次任务链的交接常集中在几分钟内，逐列重复同一个 HH:MM
 * 会让时间轴失去节奏信息（用户无法判断"哪一跳拖了很久"）。
 */
export function formatSwimlaneTimeLabel(
  timeMs: number,
  firstTimeMs: number,
  previousTimeMs = 0,
): string {
  if (!Number.isFinite(timeMs) || timeMs <= 0) {
    return '—';
  }
  if (Number.isFinite(previousTimeMs) && previousTimeMs > 0 && previousTimeMs <= timeMs) {
    const deltaMs = timeMs - previousTimeMs;
    if (deltaMs > 0 && deltaMs < 60 * 60 * 1000) {
      return `+${formatSwimlaneDelta(deltaMs)}`;
    }
  }

  const date = new Date(timeMs);
  const reference = Number.isFinite(firstTimeMs) && firstTimeMs > 0 ? new Date(firstTimeMs) : null;
  const sameDay =
    reference !== null &&
    date.getFullYear() === reference.getFullYear() &&
    date.getMonth() === reference.getMonth() &&
    date.getDate() === reference.getDate();
  const time = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  return sameDay ? time : `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${time}`;
}

/** 紧凑增量：45s / 12m / 3h。 */
function formatSwimlaneDelta(deltaMs: number): string {
  const seconds = Math.max(1, Math.round(deltaMs / 1000));
  if (seconds < 60) {
    return `${seconds}s`;
  }
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    return `${minutes}m`;
  }
  return `${Math.floor(minutes / 60)}h`;
}

export function buildLayerSwimlaneModel({
  densityMode,
  handoffs,
  nodes,
  selectedHandoffId = null,
}: BuildLayerSwimlaneModelInput): SwimlaneModel {
  const nodeList = Array.from(nodes);
  // 会话树：重试/快照里父交接的 toSessionId 可能为空，用「来源会话的父会话 + 层级」兜底找父交接。
  const sessionById = new Map(nodeList.map((node) => [node.sessionId, node] as const));
  // 不再丢弃 tester / user：它们按 resolveSwimlaneLaneIndex 归入最近的权威泳道，
  // 否则会出现「泳道计数显示有交接、画布却说没有交接」的自相矛盾。
  const allEntries = Array.from(handoffs).filter((entry) => isKnownLayer(entry.toRoleLayer));
  const depthById = resolveEntryDepths(allEntries, sessionById);
  allEntries.sort((left, right) => compareByTime(left, right, depthById));
  const visibleEntries = selectVisibleEntries(
    allEntries,
    densityMode,
    selectedHandoffId,
    sessionById,
  );

  const columns: SwimlaneColumn[] = [];
  const swimlaneNodes: SwimlaneNode[] = [];
  const firstTimeMs = visibleEntries[0] ? resolveEntryTime(visibleEntries[0]) : 0;

  visibleEntries.forEach((entry, index) => {
    const active = isActiveHandoffState(entry.state);
    const orderTimeMs = resolveEntryTime(entry);
    const previousTimeMs =
      index > 0 && visibleEntries[index - 1] ? resolveEntryTime(visibleEntries[index - 1]!) : 0;
    columns.push({
      index,
      label: formatSwimlaneTimeLabel(orderTimeMs, firstTimeMs, previousTimeMs),
      timeMs: orderTimeMs,
    });
    swimlaneNodes.push({
      active,
      columnIndex: index,
      fromLayer: entry.fromRoleLayer,
      fromSessionId: entry.fromSessionId ?? null,
      handoffId: entry.id,
      laneIndex: resolveSwimlaneLaneIndex(entry.toRoleLayer),
      layer: entry.toRoleLayer,
      retryCount: entry.retryCount ?? 0,
      sessionId: resolveEntryTargetSessionId(entry),
      state: entry.state,
      summary: entry.summary ?? null,
      timeMs: orderTimeMs,
    });
  });

  // 源列解析需要先拿到全部节点（源会话的节点可能出现在任意更早的列）
  const nodeColumnsBySession = new Map<string, number[]>();
  for (const node of swimlaneNodes) {
    if (!node.sessionId) {
      continue;
    }
    const columns = nodeColumnsBySession.get(node.sessionId);
    if (columns) {
      columns.push(node.columnIndex);
    } else {
      nodeColumnsBySession.set(node.sessionId, [node.columnIndex]);
    }
  }

  const links: SwimlaneLink[] = swimlaneNodes.map((node) => ({
    active: node.active,
    fromColumnIndex: resolveLinkSourceColumn(
      node,
      swimlaneNodes,
      nodeColumnsBySession,
      sessionById,
    ),
    fromLayer: node.fromLayer,
    handoffId: node.handoffId,
    state: node.state,
    toColumnIndex: node.columnIndex,
    toLayer: node.layer,
  }));

  return {
    columns,
    lanes: buildLanes(allEntries, nodeList, visibleEntries),
    links,
    nodes: swimlaneNodes,
  };
}

/**
 * 节点归属的目标会话：toSessionId 优先。
 * 快照/重试中的交接 toSessionId 可能为空，且 sessionId 会回落成 fromSessionId（来源会话），
 * 不能把来源会话当成目标会话，否则节点会被误当作其它交接的父节点。
 */
function resolveEntryTargetSessionId(entry: HandoffEntry): string | null {
  if (entry.toSessionId) {
    return entry.toSessionId;
  }
  if (entry.sessionId && entry.sessionId !== entry.fromSessionId) {
    return entry.sessionId;
  }
  return null;
}

/**
 * 源节点所在列：先按目标会话匹配（node.sessionId === fromSessionId）；
 * 若父交接的 toSessionId 为空导致匹配不到，再按会话树兜底：
 * 来源会话（fromSessionId）的父会话 + 层级 == 父交接的 fromSessionId + toRoleLayer。
 */
function resolveLinkSourceColumn(
  node: SwimlaneNode,
  nodes: readonly SwimlaneNode[],
  nodeColumnsBySession: ReadonlyMap<string, number[]>,
  sessionById: ReadonlyMap<string, LayerNode>,
): number {
  const fromSessionId = node.fromSessionId;
  if (!fromSessionId) {
    return -1;
  }
  const directColumns = nodeColumnsBySession.get(fromSessionId);
  if (directColumns) {
    return pickSourceColumn(directColumns, node.columnIndex);
  }
  const session = sessionById.get(fromSessionId);
  if (!session?.parentSessionId) {
    return -1;
  }
  const fallbackColumns: number[] = [];
  for (const candidate of nodes) {
    if (candidate.handoffId === node.handoffId) {
      continue;
    }
    if (
      candidate.fromSessionId === session.parentSessionId &&
      candidate.layer === session.roleLayer
    ) {
      fallbackColumns.push(candidate.columnIndex);
    }
  }
  return pickSourceColumn(fallbackColumns, node.columnIndex);
}

/**
 * 从候选列里挑源列：优先目标列**之前**最近的一列；
 * 若只在目标列之后（同刻并发/排序靠后），退回最近的后序列并画成回折，
 * 避免连线从空白处发起、看不到上下级；都没有才返回 -1（左侧引入）。
 */
function pickSourceColumn(columns: readonly number[], toColumnIndex: number): number {
  let before = -1;
  let after = -1;
  for (const column of columns) {
    if (column < toColumnIndex && column > before) {
      before = column;
    }
    if (column > toColumnIndex && (after < 0 || column < after)) {
      after = column;
    }
  }
  return before >= 0 ? before : after;
}

function buildLanes(
  allEntries: readonly HandoffEntry[],
  nodeList: readonly LayerNode[],
  visibleEntries: readonly HandoffEntry[],
): SwimlaneLane[] {
  return FLOW_LAYERS.map((layer, laneIndex) => {
    // 按泳道序号聚合（而非精确层名），tester / user 的会话与交接才能计入对应泳道
    const inbound = allEntries.filter(
      (entry) => resolveSwimlaneLaneIndex(entry.toRoleLayer) === laneIndex,
    );
    const visibleInbound = visibleEntries.filter(
      (entry) => resolveSwimlaneLaneIndex(entry.toRoleLayer) === laneIndex,
    );
    const latest = inbound[inbound.length - 1] ?? null;
    const layerNodes = nodeList.filter(
      (node) => resolveSwimlaneLaneIndex(node.roleLayer) === laneIndex,
    );
    const state: HandoffState | 'idle' =
      latest?.state ?? layerNodes.find((node) => node.state !== 'idle')?.state ?? 'idle';
    return {
      active: latest ? isActiveHandoffState(latest.state) : false,
      empty: inbound.length === 0 && layerNodes.length === 0,
      hasVisibleNodes: visibleInbound.length > 0,
      inboundCount: inbound.length,
      label: getRoleLayerIdentity(layer).label,
      layer,
      lastTimeMs: latest?.updatedAt ?? null,
      sessionCount: layerNodes.length,
      state,
    };
  });
}

/**
 * 密度模式：
 *   - all：全部交接；
 *   - active：活跃交接 ∪ 最近 SWIMLANE_ACTIVE_CONTEXT_LIMIT 条历史（保留上下文，
 *     避免"没有活跃流动时整页空白"），并始终保留当前选中项；
 *     同时补齐每条可见交接的上游交接（创建其来源会话的那条），让上下级连线完整可循。
 */
function selectVisibleEntries(
  entries: readonly HandoffEntry[],
  densityMode: LayerFlowDensityMode,
  selectedHandoffId: string | null,
  sessionById: ReadonlyMap<string, LayerNode>,
): HandoffEntry[] {
  if (densityMode === 'all') {
    return [...entries];
  }

  const selected = new Set<string>();
  for (const entry of entries) {
    if (isActiveHandoffState(entry.state) || entry.id === selectedHandoffId) {
      selected.add(entry.id);
    }
  }
  for (const entry of entries.slice(-SWIMLANE_ACTIVE_CONTEXT_LIMIT)) {
    selected.add(entry.id);
  }

  // 上游闭包：把父级交接一并纳入可见集，连线才能从父节点出发而不是从空白处悬空。
  const queue = Array.from(selected);
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const entry = entries.find((item) => item.id === queue[cursor]);
    if (!entry) {
      continue;
    }
    const parent = resolveParentEntry(entry, entries, sessionById);
    if (parent && !selected.has(parent.id)) {
      selected.add(parent.id);
      queue.push(parent.id);
    }
  }

  return entries.filter((entry) => selected.has(entry.id));
}

/**
 * 上游交接（父级）：创建本条交接来源会话（fromSessionId）的那条 handoff。
 * 优先按 toSessionId === fromSessionId 匹配；匹配不到（重试/快照里父交接 toSessionId 为空）时，
 * 用会话树兜底：来源会话的父会话 + 层级 == 父交接的 fromSessionId + toRoleLayer。
 * 复用会话有多条时，取不晚于当前交接的最近一次；没有则取最早一次（会话创建者）。
 */
function resolveParentEntry(
  entry: HandoffEntry,
  entries: readonly HandoffEntry[],
  sessionById: ReadonlyMap<string, LayerNode>,
): HandoffEntry | null {
  if (!entry.fromSessionId) {
    return null;
  }
  const direct = pickParentCandidate(
    entry,
    entries,
    (candidate) => candidate.toSessionId === entry.fromSessionId,
  );
  if (direct) {
    return direct;
  }
  const session = sessionById.get(entry.fromSessionId);
  if (!session?.parentSessionId) {
    return null;
  }
  return pickParentCandidate(
    entry,
    entries,
    (candidate) =>
      candidate.fromSessionId === session.parentSessionId &&
      candidate.toRoleLayer === session.roleLayer,
  );
}

function pickParentCandidate(
  entry: HandoffEntry,
  entries: readonly HandoffEntry[],
  matches: (candidate: HandoffEntry) => boolean,
): HandoffEntry | null {
  const entryTime = resolveEntryTime(entry);
  let earlier: HandoffEntry | null = null;
  let earliest: HandoffEntry | null = null;
  for (const candidate of entries) {
    if (candidate.id === entry.id || !matches(candidate)) {
      continue;
    }
    const candidateTime = resolveEntryTime(candidate);
    if (!earliest || candidateTime < resolveEntryTime(earliest)) {
      earliest = candidate;
    }
    if (candidateTime <= entryTime && (!earlier || candidateTime >= resolveEntryTime(earlier))) {
      earlier = candidate;
    }
  }
  return earlier ?? earliest;
}

/**
 * 时间轴 / 排序所用时间：优先取首次开始时间（startedAt）。
 * 重试或失败会把 updatedAt 推后，若按 updatedAt 排序，父级交接会落到子级右侧，
 * 连线只能倒着画回折（或悬空），上下级关系就看不出来了。
 */
function resolveEntryTime(entry: HandoffEntry): number {
  return entry.startedAt && entry.startedAt > 0 ? entry.startedAt : entry.updatedAt;
}

/** 每条交接在「父级 → 子级」链上的深度（根为 0），用于同刻交接的排序。 */
function resolveEntryDepths(
  entries: readonly HandoffEntry[],
  sessionById: ReadonlyMap<string, LayerNode>,
): Map<string, number> {
  const depthById = new Map<string, number>();
  const resolve = (entry: HandoffEntry, visiting: Set<string>): number => {
    const cached = depthById.get(entry.id);
    if (cached !== undefined) {
      return cached;
    }
    if (visiting.has(entry.id)) {
      return 0;
    }
    visiting.add(entry.id);
    const parent = resolveParentEntry(entry, entries, sessionById);
    const depth = parent ? 1 + resolve(parent, visiting) : 0;
    visiting.delete(entry.id);
    depthById.set(entry.id, depth);
    return depth;
  };
  for (const entry of entries) {
    resolve(entry, new Set());
  }
  return depthById;
}

/** 已知层：权威 5 层 + 前端事件层的 tester / user（后者归入最近泳道而不是被丢弃）。 */
const KNOWN_LAYERS = new Set<TeamRoleLayer>([...FLOW_LAYERS, 'tester', 'user']);

function isKnownLayer(layer: TeamRoleLayer): boolean {
  return KNOWN_LAYERS.has(layer);
}

function compareByTime(
  left: HandoffEntry,
  right: HandoffEntry,
  depthById: ReadonlyMap<string, number>,
): number {
  const leftTime = resolveEntryTime(left);
  const rightTime = resolveEntryTime(right);
  if (leftTime !== rightTime) {
    return leftTime - rightTime;
  }
  // 同一时刻的交接（如一次派生多条子任务）：上级排在下级之前，
  // 否则父节点会落在子节点右侧，连线只能反向回折甚至悬空。
  const leftDepth = depthById.get(left.id) ?? 0;
  const rightDepth = depthById.get(right.id) ?? 0;
  if (leftDepth !== rightDepth) {
    return leftDepth - rightDepth;
  }
  return left.id.localeCompare(right.id, 'zh-CN');
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}
