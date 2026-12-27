/**
 * 260916-层级可视化重构 · T-04 · 追踪瀑布模型（纯函数）
 *
 * 把「历史层级」会话行投影成分布式追踪（Trace）视角的瀑布：
 *   - 每个角色层一条轨道（lane）；
 *   - 每个层级会话一条时间条（bar），区间由该会话关联 handoffs 的
 *     startedAt / endedAt / updatedAt 聚合而来（无 handoff 时退化为瞬时点）；
 *   - 会话之间的交接（row.parentSessionId → row.sessionId）连成跨轨道边，
 *     打回 / 重试在图中表现为回折；
 *   - 全局时间范围做比例轴；范围退化（span ≤ 0 或有效时间点不足）时切换等宽轴，
 *     保证任何数据形态都能渲染出可点的条。
 *
 * 本文件不依赖 React，全部为可测纯函数。
 */

import type {
  HandoffEntry,
  LayerNode,
  TeamRoleLayer,
} from '../../../../../stores/team/team-events.js';
import {
  TEAM_LAYER_ORDER,
  type LayerConversationRow,
  type LayerConversationState,
} from './layered-conversation-model.js';
import { resolveFlowHandoffSessionId } from './layer-flow-state.js';

/** 时间条最小宽度占比（保证零时长交接仍可点击）。 */
export const TRACE_MIN_BAR_RATIO = 0.014;
/** 轨道左右留白占比：时间条 / 刻度 / 选中描边不贴边，避免被面板边框裁切。 */
export const TRACE_TRACK_INSET_RATIO = 0.012;
/** 判定时间范围是否退化所需的最小有效时间点数。 */
const MIN_VALID_TIMESTAMPS = 2;
/** 同层时间条堆叠上限：超出后复用最早结束的行，避免瀑布无限增高。 */
const MAX_TRACE_LANE_ROWS = 12;
/** 同层相邻时间条之间的最小间隔（比例），避免贴边重叠难以点击。 */
const TRACE_BAR_ROW_GAP_RATIO = 0.005;
/** 时间条内嵌标签所需的额外留白（左右内边距 + 边框）。 */
export const TRACE_BAR_LABEL_PADDING_PX = 20;
/** 参与最小宽度计算的标题宽度上限（超长标题在条内省略，不无限撑宽时间条）。 */
const TRACE_BAR_LABEL_MAX_PX = 220;

const ACTIVE_TRACE_STATES = new Set<LayerConversationState>([
  'pending',
  'claimed',
  'running',
  'paused',
]);

export interface TraceBar {
  active: boolean;
  childCount: number;
  detail: string;
  durationMs: number;
  endMs: number;
  handoffCount: number;
  layer: TeamRoleLayer;
  /** 同轨道内的堆叠行号（0 起）：时间重叠的条分行摆放，避免互相遮挡。 */
  laneRow: number;
  row: LayerConversationRow;
  sessionId: string;
  startMs: number;
  state: LayerConversationState;
  substate: string | null;
  title: string;
}

export interface TraceLane {
  bars: TraceBar[];
  layer: TeamRoleLayer;
  /** 轨道内堆叠行数（至少 1），决定该轨道高度。 */
  rowCount: number;
  sessionCount: number;
  totalDurationMs: number;
}

export interface TraceEdge {
  active: boolean;
  fromSessionId: string;
  state: LayerConversationState;
  toSessionId: string;
}

export interface TraceTick {
  label: string;
  ratio: number;
}

export interface TraceModel {
  bars: TraceBar[];
  edges: TraceEdge[];
  lanes: TraceLane[];
  /** 无法按真实时间比例布局时（时间缺失或跨度过小）为 true。 */
  sequential: boolean;
  spanMs: number;
  rangeEndMs: number;
  rangeStartMs: number;
  ticks: TraceTick[];
  totalDurationMs: number;
}

export interface BuildLayerTraceModelInput {
  handoffs: Iterable<HandoffEntry>;
  nodes: Iterable<LayerNode>;
  rows: readonly LayerConversationRow[];
}

export function buildLayerTraceModel({
  handoffs,
  nodes,
  rows,
}: BuildLayerTraceModelInput): TraceModel {
  const nodeList = Array.from(nodes);
  const nodeBySession = new Map(nodeList.map((node) => [node.sessionId, node]));
  const handoffList = Array.from(handoffs);
  const handoffsByTargetSession = collectHandoffsByTargetSession(handoffList, nodeBySession);

  const bars: TraceBar[] = rows.map((row) => {
    const related = handoffsByTargetSession.get(row.sessionId) ?? [];
    const range = resolveBarRange(row, related);
    return {
      active: ACTIVE_TRACE_STATES.has(row.state),
      childCount: row.childCount,
      detail: row.detail,
      durationMs: Math.max(0, range.endMs - range.startMs),
      endMs: range.endMs,
      handoffCount: row.handoffCount,
      laneRow: 0,
      layer: row.roleLayer,
      row,
      sessionId: row.sessionId,
      startMs: range.startMs,
      state: row.state,
      substate: nodeBySession.get(row.sessionId)?.substate ?? null,
      title: row.title,
    };
  });

  bars.sort(compareBars);

  const lanes = buildLanes(bars);
  const edges = buildEdges(bars);
  const { rangeEndMs, rangeStartMs, sequential } = resolveRange(bars);
  const spanMs = rangeEndMs - rangeStartMs;
  const totalDurationMs = bars.reduce((sum, bar) => sum + bar.durationMs, 0);

  const model: TraceModel = {
    bars,
    edges,
    lanes,
    rangeEndMs,
    rangeStartMs,
    sequential,
    spanMs,
    ticks: buildTicks(rangeStartMs, rangeEndMs, sequential),
    totalDurationMs,
  };
  assignTraceLaneRows(model);
  return model;
}

/** 把一条区间贪心分配到不重叠的行，返回行号（必要时新开一行）。 */
function allocateTraceRow(rowEnds: number[], startRatio: number, endRatio: number): number {
  let row = rowEnds.findIndex((end) => end + TRACE_BAR_ROW_GAP_RATIO <= startRatio);
  if (row < 0) {
    if (rowEnds.length < MAX_TRACE_LANE_ROWS) {
      row = rowEnds.length;
      rowEnds.push(endRatio);
    } else {
      row = rowEnds.indexOf(Math.min(...rowEnds));
      rowEnds[row] = Math.max(rowEnds[row] ?? 0, endRatio);
    }
  } else {
    rowEnds[row] = endRatio;
  }
  return row;
}

/**
 * 同层并发/重叠的会话条按时间区间贪心分道（最多 MAX_TRACE_LANE_ROWS 行）：
 * 每条时间条都落在不与自己重叠的一行里，标签与点击热区不再互相覆盖。
 */
function assignTraceLaneRows(model: TraceModel): void {
  for (const lane of model.lanes) {
    const rowEnds: number[] = [];
    const sorted = lane.bars
      .map((bar) => ({ bar, placement: resolveTraceBarPlacement(bar, model) }))
      .sort((left, right) => {
        if (left.placement.leftRatio !== right.placement.leftRatio) {
          return left.placement.leftRatio - right.placement.leftRatio;
        }
        return right.placement.widthRatio - left.placement.widthRatio;
      });

    for (const { bar, placement } of sorted) {
      bar.laneRow = allocateTraceRow(
        rowEnds,
        placement.leftRatio,
        placement.leftRatio + placement.widthRatio,
      );
    }
    lane.rowCount = Math.max(rowEnds.length, 1);
  }
}

/** 估算标签文字宽度（像素）：全角字符按 1.04em、其余按 0.58em 计。 */
export function estimateTraceTextWidthPx(text: string, fontSizePx = 11): number {
  let units = 0;
  for (const char of text) {
    units += char.charCodeAt(0) > 0xff ? 1.04 : 0.58;
  }
  return Math.ceil(units * fontSizePx);
}

export interface TraceBarLayout {
  bar: TraceBar;
  laneRow: number;
  placement: TraceBarPlacement;
}

export interface TraceLaneLayout {
  bars: TraceBarLayout[];
  layer: TeamRoleLayer;
  rowCount: number;
}

/**
 * 结合实测轨道宽度的布局：
 * - 每条时间条都有最小宽度保证能放下标题（名称一律内嵌；超长标题按上限省略）；
 * - 贴近轨道右缘的时间条向左收拢，避免被面板裁切；
 * - 分道按放大后的区间计算，同层时间条互不重叠。
 * trackWidthPx ≤ 0（首帧尚未测量）时退回模型默认分道。
 */
export function resolveTraceLaneLayouts(
  model: TraceModel,
  trackWidthPx: number,
): TraceLaneLayout[] {
  const width = trackWidthPx > 0 ? trackWidthPx : 0;
  const inset = TRACE_TRACK_INSET_RATIO;
  const inner = 1 - inset * 2;
  const maxRight = 1 - inset;
  return model.lanes.map((lane) => {
    const entries = lane.bars.map((bar) => {
      const base = resolveTraceBarPlacement(bar, model);
      if (width <= 0) {
        return { bar, placement: base };
      }
      const titlePx = Math.min(estimateTraceTextWidthPx(bar.title), TRACE_BAR_LABEL_MAX_PX);
      const minWidthRatio = Math.min((titlePx + TRACE_BAR_LABEL_PADDING_PX) / width, inner);
      const widthRatio = Math.min(Math.max(base.widthRatio, minWidthRatio), inner);
      const leftRatio = Math.max(Math.min(base.leftRatio, maxRight - widthRatio), inset);
      return { bar, placement: { leftRatio, widthRatio } };
    });

    if (width <= 0) {
      return {
        bars: entries.map((entry) => ({
          bar: entry.bar,
          laneRow: entry.bar.laneRow,
          placement: entry.placement,
        })),
        layer: lane.layer,
        rowCount: lane.rowCount,
      };
    }

    const sorted = [...entries].sort((left, right) => {
      if (left.placement.leftRatio !== right.placement.leftRatio) {
        return left.placement.leftRatio - right.placement.leftRatio;
      }
      return right.placement.widthRatio - left.placement.widthRatio;
    });
    const rowEnds: number[] = [];
    const rowBySession = new Map<string, number>();
    for (const entry of sorted) {
      rowBySession.set(
        entry.bar.sessionId,
        allocateTraceRow(
          rowEnds,
          entry.placement.leftRatio,
          entry.placement.leftRatio + entry.placement.widthRatio,
        ),
      );
    }
    return {
      bars: entries.map((entry) => ({
        bar: entry.bar,
        laneRow: rowBySession.get(entry.bar.sessionId) ?? 0,
        placement: entry.placement,
      })),
      layer: lane.layer,
      rowCount: Math.max(rowEnds.length, 1),
    };
  });
}

export interface TraceBarPlacement {
  leftRatio: number;
  widthRatio: number;
}

/** 时间刻度在轨道内的水平位置（比例坐标，已避开左右留白）。 */
export function resolveTraceTickLeftRatio(ratio: number): number {
  return TRACE_TRACK_INSET_RATIO + clampRatio(ratio) * (1 - TRACE_TRACK_INSET_RATIO * 2);
}

/** 时间条在轨道内的水平位置（比例坐标 0..1，已避开左右留白）。 */
export function resolveTraceBarPlacement(bar: TraceBar, model: TraceModel): TraceBarPlacement {
  const inset = TRACE_TRACK_INSET_RATIO;
  const inner = 1 - inset * 2;
  const maxRight = 1 - inset;

  if (model.sequential) {
    const index = model.bars.indexOf(bar);
    const count = Math.max(model.bars.length, 1);
    const slot = 1 / count;
    const widthRatio = Math.min(Math.max(slot * 0.8 * inner, TRACE_MIN_BAR_RATIO), inner);
    const center = inset + (slot * index + slot / 2) * inner;
    return {
      leftRatio: Math.min(Math.max(center - widthRatio / 2, inset), maxRight - widthRatio),
      widthRatio,
    };
  }

  const ratio = (timeMs: number): number =>
    model.spanMs > 0 ? clampRatio((timeMs - model.rangeStartMs) / model.spanMs) : 0;
  const startRatio = ratio(bar.startMs);
  const rawWidth = ratio(bar.endMs) - startRatio;
  const widthRatio = Math.min(Math.max(rawWidth * inner, TRACE_MIN_BAR_RATIO), inner);
  const leftRatio = Math.min(inset + startRatio * inner, maxRight - widthRatio);
  return {
    leftRatio: Math.max(leftRatio, inset),
    widthRatio,
  };
}

/** 跨轨道连线路径：从源条右端到目标条左端；回折时形成 S 形弯。 */
export function buildTraceEdgePath(input: {
  fromLaneIndex: number;
  fromRatio: number;
  /** 源条中心的绝对 Y 坐标；缺省时按等高的 fromLaneIndex * laneHeight 居中。 */
  fromY?: number;
  laneHeight: number;
  toLaneIndex: number;
  toRatio: number;
  /** 目标条中心的绝对 Y 坐标；缺省时按等高的 toLaneIndex * laneHeight 居中。 */
  toY?: number;
  trackWidth: number;
}): string {
  const { fromLaneIndex, fromRatio, laneHeight, toLaneIndex, toRatio, trackWidth } = input;
  const x1 = fromRatio * trackWidth;
  const y1 = input.fromY ?? fromLaneIndex * laneHeight + laneHeight / 2;
  const x2 = toRatio * trackWidth;
  const y2 = input.toY ?? toLaneIndex * laneHeight + laneHeight / 2;
  const controlOffset = Math.max(24, Math.abs(x2 - x1) * 0.4);

  return [
    `M ${round(x1)} ${round(y1)}`,
    `C ${round(x1 + controlOffset)} ${round(y1)},`,
    `${round(x2 - controlOffset)} ${round(y2)},`,
    `${round(x2)} ${round(y2)}`,
  ].join(' ');
}

export function resolveTraceLaneIndex(model: TraceModel, layer: TeamRoleLayer): number {
  const index = model.lanes.findIndex((lane) => lane.layer === layer);
  return index >= 0 ? index : 0;
}

/** 时长展示：45s / 2m 30s / 1h 5m。 */
export function formatTraceDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) {
    return '0s';
  }
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) {
    return `${seconds}s`;
  }
  const minutes = Math.floor(seconds / 60);
  const restSeconds = seconds % 60;
  if (minutes < 60) {
    return restSeconds > 0 ? `${minutes}m ${restSeconds}s` : `${minutes}m`;
  }
  const hours = Math.floor(minutes / 60);
  const restMinutes = minutes % 60;
  return restMinutes > 0 ? `${hours}h ${restMinutes}m` : `${hours}h`;
}

/** 时钟标签：HH:MM；无效时间为 '—'。 */
export function formatTraceClock(timeMs: number): string {
  if (!Number.isFinite(timeMs) || timeMs <= 0) {
    return '—';
  }
  const date = new Date(timeMs);
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function collectHandoffsByTargetSession(
  handoffs: readonly HandoffEntry[],
  nodeBySession: ReadonlyMap<string, LayerNode>,
): Map<string, HandoffEntry[]> {
  const result = new Map<string, HandoffEntry[]>();
  for (const handoff of handoffs) {
    const targetSessionId =
      handoff.toSessionId ?? resolveFlowHandoffSessionId(handoff, nodeBySession) ?? null;
    if (!targetSessionId) {
      continue;
    }
    const existing = result.get(targetSessionId);
    if (existing) {
      existing.push(handoff);
    } else {
      result.set(targetSessionId, [handoff]);
    }
  }
  return result;
}

function resolveBarRange(
  row: LayerConversationRow,
  related: readonly HandoffEntry[],
): { endMs: number; startMs: number } {
  if (related.length === 0) {
    return { endMs: row.timestampMs, startMs: row.timestampMs };
  }

  let startMs = Number.POSITIVE_INFINITY;
  let endMs = 0;
  for (const handoff of related) {
    const start = handoff.startedAt ?? handoff.updatedAt;
    if (start > 0 && start < startMs) {
      startMs = start;
    }
    const end = handoff.endedAt ?? handoff.updatedAt;
    if (end > endMs) {
      endMs = end;
    }
  }
  if (!Number.isFinite(startMs) || startMs === Number.POSITIVE_INFINITY) {
    startMs = endMs;
  }
  return { endMs, startMs: Math.min(startMs, endMs) };
}

function buildLanes(bars: readonly TraceBar[]): TraceLane[] {
  const lanes: TraceLane[] = [];
  for (const layer of TEAM_LAYER_ORDER) {
    const laneBars = bars.filter((bar) => bar.layer === layer);
    if (laneBars.length === 0) {
      continue;
    }
    lanes.push({
      bars: laneBars,
      layer,
      rowCount: 1,
      sessionCount: laneBars.length,
      totalDurationMs: laneBars.reduce((sum, bar) => sum + bar.durationMs, 0),
    });
  }
  return lanes;
}

function buildEdges(bars: readonly TraceBar[]): TraceEdge[] {
  const sessionIds = new Set(bars.map((bar) => bar.sessionId));
  const edges: TraceEdge[] = [];
  for (const bar of bars) {
    const parentSessionId = bar.row.parentSessionId;
    if (!parentSessionId || parentSessionId === bar.sessionId) {
      continue;
    }
    if (!sessionIds.has(parentSessionId)) {
      continue;
    }
    edges.push({
      active: bar.active,
      fromSessionId: parentSessionId,
      state: bar.state,
      toSessionId: bar.sessionId,
    });
  }
  return edges;
}

function resolveRange(bars: readonly TraceBar[]): {
  rangeEndMs: number;
  rangeStartMs: number;
  sequential: boolean;
} {
  const validStarts = bars.map((bar) => bar.startMs).filter((value) => value > 0);
  const validEnds = bars.map((bar) => bar.endMs).filter((value) => value > 0);
  if (validStarts.length < MIN_VALID_TIMESTAMPS || validEnds.length < MIN_VALID_TIMESTAMPS) {
    return { rangeEndMs: 0, rangeStartMs: 0, sequential: true };
  }

  const rangeStartMs = Math.min(...validStarts);
  const rangeEndMs = Math.max(...validEnds);
  if (rangeEndMs - rangeStartMs <= 0) {
    return { rangeEndMs: 0, rangeStartMs: 0, sequential: true };
  }
  return { rangeEndMs, rangeStartMs, sequential: false };
}

function buildTicks(rangeStartMs: number, rangeEndMs: number, sequential: boolean): TraceTick[] {
  if (sequential) {
    return [
      { label: '最早', ratio: 0 },
      { label: '→', ratio: 0.5 },
      { label: '最新', ratio: 1 },
    ];
  }
  const midMs = rangeStartMs + (rangeEndMs - rangeStartMs) / 2;
  return [
    { label: formatTraceClock(rangeStartMs), ratio: 0 },
    { label: formatTraceClock(midMs), ratio: 0.5 },
    { label: formatTraceClock(rangeEndMs), ratio: 1 },
  ];
}

function compareBars(left: TraceBar, right: TraceBar): number {
  if (left.startMs !== right.startMs) {
    return left.startMs - right.startMs;
  }
  if (left.endMs !== right.endMs) {
    return left.endMs - right.endMs;
  }
  return left.title.localeCompare(right.title, 'zh-CN');
}

function clampRatio(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.min(Math.max(value, 0), 1);
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}
