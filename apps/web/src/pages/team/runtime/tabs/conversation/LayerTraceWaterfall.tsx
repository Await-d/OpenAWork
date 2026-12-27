/**
 * 260916-层级可视化重构 · T-05 · 追踪瀑布视图
 *
 * 每层一条轨道，每个层级会话一条时间条；条与条之间按交接关系连线，
 * 打回 / 重试在图中表现为向上回折。条位置按时间比例（范围退化时等宽），
 * 跨轨连线用 SVG 绘制（宽度经 ResizeObserver 实测，避免 stroke 拉伸变形）。
 *
 * 名称显示：每条时间条的最小宽度保证能放下自己的名称（名称一律内嵌），
 * 条宽按实测轨道宽度放大并在同层内重新分道，避免文字被隐藏或互相遮挡。
 */

import { useMemo, useRef, type CSSProperties } from 'react';
import type { TeamRoleLayer } from '../../../../../stores/team/team-events.js';
import { getRoleLayerIdentity } from '../../data/role-layer-identity.js';
import { substateLabelAny } from '../../data/substates.js';
import { useElementWidth } from './use-element-width.js';
import { STATE_COLOR } from './layer-flow-state.js';
import type { LayerConversationState } from './layered-conversation-model.js';
import {
  TRACE_BAR_LABEL_PADDING_PX,
  buildTraceEdgePath,
  estimateTraceTextWidthPx,
  formatTraceDuration,
  resolveTraceLaneLayouts,
  resolveTraceTickLeftRatio,
  type TraceBarLayout,
  type TraceLane,
  type TraceLaneLayout,
  type TraceModel,
} from './layer-trace-model.js';

const TRACE_BAR_HEIGHT = 20;
const TRACE_BAR_GAP = 4;
const TRACE_LANE_PADDING_Y = 6;
const TRACE_LANE_ROW_HEIGHT = TRACE_BAR_HEIGHT + TRACE_BAR_GAP;

/** 单条轨道高度随同层堆叠行数增长，单行时仍保持紧凑。 */
function resolveTraceLaneHeight(rowCount: number): number {
  const rows = Math.max(rowCount, 1);
  return rows * TRACE_BAR_HEIGHT + (rows - 1) * TRACE_BAR_GAP + TRACE_LANE_PADDING_Y * 2;
}

function resolveTraceBarTop(laneRow: number): number {
  return TRACE_LANE_PADDING_Y + laneRow * TRACE_LANE_ROW_HEIGHT;
}

type BarStyle = CSSProperties & {
  '--trace-bar-color': string;
  '--trace-layer-color': string;
};

type LaneLabelStyle = CSSProperties & {
  '--trace-layer-color': string;
};

export interface LayerTraceWaterfallProps {
  /** 聚焦层：非该层的条变暗而不是隐藏，保持时间轴完整。 */
  focusLayer: TeamRoleLayer | null;
  model: TraceModel;
  onSelectSession: (sessionId: string) => void;
  selectedSessionId: string | null;
}

export function LayerTraceWaterfall({
  focusLayer,
  model,
  onSelectSession,
  selectedSessionId,
}: LayerTraceWaterfallProps) {
  const tracksRef = useRef<HTMLDivElement | null>(null);
  const trackWidth = useElementWidth(tracksRef);
  const laneIndexByLayer = useMemo(
    () => new Map(model.lanes.map((lane, index) => [lane.layer, index] as const)),
    [model.lanes],
  );
  const laneLayouts = useMemo(
    () => resolveTraceLaneLayouts(model, trackWidth),
    [model, trackWidth],
  );
  const laneLayout = useMemo(() => {
    const byLayer = new Map<TeamRoleLayer, { height: number; top: number; rowCount: number }>();
    let totalHeight = 0;
    for (const lane of laneLayouts) {
      const height = resolveTraceLaneHeight(lane.rowCount);
      byLayer.set(lane.layer, { height, rowCount: lane.rowCount, top: totalHeight });
      totalHeight += height;
    }
    return { byLayer, totalHeight };
  }, [laneLayouts]);
  const barLayoutBySession = useMemo(
    () =>
      new Map(
        laneLayouts.flatMap((lane) =>
          lane.bars.map((barLayout) => [barLayout.bar.sessionId, barLayout] as const),
        ),
      ),
    [laneLayouts],
  );

  return (
    <div className="team-conv-trace">
      <div className="team-conv-trace__axis">
        <span className="team-conv-trace__axis-label">层 / 时间</span>
        <div className="team-conv-trace__axis-track">
          {model.ticks.map((tick) => (
            <span
              key={`${tick.ratio}-${tick.label}`}
              className="team-conv-trace__tick"
              style={{
                left: `${resolveTraceTickLeftRatio(tick.ratio) * 100}%`,
                transform: tick.ratio === 1 ? 'translateX(-100%)' : undefined,
              }}
            >
              {tick.label}
            </span>
          ))}
        </div>
      </div>

      <div className="team-conv-trace__body">
        <div className="team-conv-trace__labels">
          {model.lanes.map((lane) => (
            <TraceLaneLabel
              key={lane.layer}
              height={
                laneLayout.byLayer.get(lane.layer)?.height ?? resolveTraceLaneHeight(lane.rowCount)
              }
              lane={lane}
            />
          ))}
        </div>

        <div
          className="team-conv-trace__tracks"
          ref={tracksRef}
          style={{ height: laneLayout.totalHeight }}
        >
          {laneLayouts.map((laneLayoutItem) => (
            <TraceLaneRow
              key={laneLayoutItem.layer}
              focusLayer={focusLayer}
              laneLayout={laneLayoutItem}
              onSelect={onSelectSession}
              selectedSessionId={selectedSessionId}
              trackWidth={trackWidth}
            />
          ))}

          {trackWidth > 0 ? (
            <svg
              aria-hidden="true"
              className="team-conv-trace__edges"
              height={laneLayout.totalHeight}
              viewBox={`0 0 ${trackWidth} ${laneLayout.totalHeight}`}
              width={trackWidth}
            >
              {model.edges.map((edge) => {
                const from = barLayoutBySession.get(edge.fromSessionId);
                const to = barLayoutBySession.get(edge.toSessionId);
                if (!from || !to) {
                  return null;
                }
                const fromLane = laneLayout.byLayer.get(from.bar.layer);
                const toLane = laneLayout.byLayer.get(to.bar.layer);
                if (!fromLane || !toLane) {
                  return null;
                }
                const path = buildTraceEdgePath({
                  fromLaneIndex: laneIndexByLayer.get(from.bar.layer) ?? 0,
                  fromRatio: from.placement.leftRatio + from.placement.widthRatio,
                  fromY: fromLane.top + resolveTraceBarTop(from.laneRow) + TRACE_BAR_HEIGHT / 2,
                  laneHeight: fromLane.height,
                  toLaneIndex: laneIndexByLayer.get(to.bar.layer) ?? 0,
                  toRatio: to.placement.leftRatio,
                  toY: toLane.top + resolveTraceBarTop(to.laneRow) + TRACE_BAR_HEIGHT / 2,
                  trackWidth,
                });
                return (
                  <path
                    key={`${edge.fromSessionId}->${edge.toSessionId}`}
                    className="team-conv-trace__edge"
                    d={path}
                    data-active={edge.active ? 'true' : 'false'}
                    data-state={edge.state}
                    style={{ stroke: traceStateColor(edge.state) }}
                  />
                );
              })}
            </svg>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function TraceLaneRow({
  focusLayer,
  laneLayout,
  onSelect,
  selectedSessionId,
  trackWidth,
}: {
  focusLayer: TeamRoleLayer | null;
  laneLayout: TraceLaneLayout;
  onSelect: (sessionId: string) => void;
  selectedSessionId: string | null;
  trackWidth: number;
}) {
  return (
    <div
      className="team-conv-trace__lane"
      style={{ height: resolveTraceLaneHeight(laneLayout.rowCount) }}
    >
      {laneLayout.bars.map((barLayout) => (
        <TraceBarItem
          key={barLayout.bar.sessionId}
          barLayout={barLayout}
          dim={focusLayer !== null && barLayout.bar.layer !== focusLayer}
          onSelect={onSelect}
          selected={barLayout.bar.sessionId === selectedSessionId}
          trackWidth={trackWidth}
        />
      ))}
    </div>
  );
}

function TraceLaneLabel({ height, lane }: { height: number; lane: TraceLane }) {
  const identity = getRoleLayerIdentity(lane.layer);
  const style: LaneLabelStyle = {
    '--trace-layer-color': identity.color,
    height,
  };

  return (
    <div className="team-conv-trace__lane-label" style={style}>
      <span aria-hidden className="team-conv-trace__lane-icon">
        {identity.icon}
      </span>
      <span className="team-conv-trace__lane-body">
        <span className="team-conv-trace__lane-name">{identity.short}</span>
        <span className="team-conv-trace__lane-meta">
          {lane.sessionCount} 会话 · {formatTraceDuration(lane.totalDurationMs)}
        </span>
      </span>
    </div>
  );
}

function TraceBarItem({
  barLayout,
  dim,
  onSelect,
  selected,
  trackWidth,
}: {
  barLayout: TraceBarLayout;
  dim: boolean;
  onSelect: (sessionId: string) => void;
  selected: boolean;
  trackWidth: number;
}) {
  const { bar, laneRow, placement } = barLayout;
  const identity = getRoleLayerIdentity(bar.layer);
  const substateLabel = substateLabelAny(bar.substate);
  const style: BarStyle = {
    '--trace-bar-color': traceStateColor(bar.state),
    '--trace-layer-color': identity.color,
    height: TRACE_BAR_HEIGHT,
    top: resolveTraceBarTop(laneRow),
    left: `${placement.leftRatio * 100}%`,
    width: `${placement.widthRatio * 100}%`,
  };
  const title = [
    bar.title,
    `${identity.short} · ${bar.state}`,
    formatTraceDuration(bar.durationMs),
    substateLabel,
    bar.detail,
  ]
    .filter((item): item is string => typeof item === 'string' && item.length > 0)
    .join(' · ');
  const barPx = trackWidth > 0 ? placement.widthRatio * trackWidth : 0;
  const showSubstate =
    substateLabel !== null &&
    barPx >=
      estimateTraceTextWidthPx(bar.title) +
        estimateTraceTextWidthPx(substateLabel, 9) +
        6 +
        TRACE_BAR_LABEL_PADDING_PX;

  return (
    <button
      type="button"
      className="team-conv-trace__bar"
      data-active={bar.active ? 'true' : 'false'}
      data-dim={dim ? 'true' : 'false'}
      data-selected={selected ? 'true' : 'false'}
      data-state={bar.state}
      data-trace-session={bar.sessionId}
      onClick={() => onSelect(bar.sessionId)}
      style={style}
      title={title}
    >
      <span className="team-conv-trace__bar-title">{bar.title}</span>
      {showSubstate && substateLabel ? (
        <span className="team-conv-trace__bar-substate">{substateLabel}</span>
      ) : null}
    </button>
  );
}

function traceStateColor(state: LayerConversationState): string {
  if (state === 'paused') {
    return 'var(--warning)';
  }
  return STATE_COLOR[state] ?? 'var(--fg-muted)';
}
