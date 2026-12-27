import { describe, expect, it } from 'vitest';
import type { HandoffEntry, LayerNode } from '../../../../../stores/team/team-events.js';
import type { LayerConversationRow } from './layered-conversation-model.js';
import {
  TRACE_BAR_LABEL_PADDING_PX,
  TRACE_TRACK_INSET_RATIO,
  buildLayerTraceModel,
  buildTraceEdgePath,
  estimateTraceTextWidthPx,
  formatTraceClock,
  formatTraceDuration,
  resolveTraceBarPlacement,
  resolveTraceLaneIndex,
  resolveTraceLaneLayouts,
  resolveTraceTickLeftRatio,
} from './layer-trace-model.js';

function makeRow(
  overrides: Partial<LayerConversationRow> & { sessionId: string },
): LayerConversationRow {
  return {
    childCount: 0,
    depth: 0,
    detail: '详情',
    displayName: null,
    fromRoleLayer: null,
    handoffCount: 0,
    id: `session-${overrides.sessionId}`,
    parentSessionId: null,
    personaKey: null,
    roleLayer: 'reception',
    source: 'session',
    state: 'completed',
    timestampMs: 10_000,
    title: overrides.sessionId,
    toRoleLayer: 'reception',
    ...overrides,
  };
}

function makeHandoff(overrides: Partial<HandoffEntry> & { id: string }): HandoffEntry {
  return {
    fromRoleLayer: 'reception',
    state: 'completed',
    toRoleLayer: 'pm1',
    updatedAt: 10_000,
    ...overrides,
  };
}

function makeNode(sessionId: string, roleLayer: LayerNode['roleLayer']): LayerNode {
  return {
    parentSessionId: null,
    roleLayer,
    sessionId,
    state: 'completed',
  };
}

describe('buildLayerTraceModel', () => {
  it('按 handoff 的 startedAt/endedAt 聚合 bar 区间并生成跨轨边', () => {
    const model = buildLayerTraceModel({
      handoffs: [
        makeHandoff({
          endedAt: 20_000,
          id: 'h1',
          startedAt: 5_000,
          toRoleLayer: 'pm1',
          toSessionId: 's-pm1',
          updatedAt: 20_000,
        }),
      ],
      nodes: [makeNode('s-reception', 'reception'), makeNode('s-pm1', 'pm1')],
      rows: [
        makeRow({ roleLayer: 'reception', sessionId: 's-reception', timestampMs: 4_000 }),
        makeRow({
          fromRoleLayer: 'reception',
          parentSessionId: 's-reception',
          roleLayer: 'pm1',
          sessionId: 's-pm1',
          timestampMs: 20_000,
        }),
      ],
    });

    const bar = model.bars.find((item) => item.sessionId === 's-pm1');
    expect(bar).toMatchObject({ startMs: 5_000, endMs: 20_000, durationMs: 15_000 });
    expect(model.lanes.map((lane) => lane.layer)).toEqual(['reception', 'pm1']);
    expect(model.edges).toEqual([
      {
        active: false,
        fromSessionId: 's-reception',
        state: 'completed',
        toSessionId: 's-pm1',
      },
    ]);
    expect(model.sequential).toBe(false);
    expect(model.spanMs).toBeGreaterThan(0);
    expect(model.ticks).toHaveLength(3);
  });

  it('无 handoff 的会话退化为瞬时点；无有效时间时切换等宽轴', () => {
    const model = buildLayerTraceModel({
      handoffs: [],
      nodes: [],
      rows: [
        makeRow({ sessionId: 's-a', timestampMs: 0 }),
        makeRow({ roleLayer: 'pm1', sessionId: 's-b', timestampMs: 0 }),
      ],
    });

    expect(model.sequential).toBe(true);
    expect(model.bars.every((bar) => bar.durationMs === 0)).toBe(true);
    expect(model.lanes).toHaveLength(2);
  });

  it('聚合 substate 与活跃态', () => {
    const model = buildLayerTraceModel({
      handoffs: [],
      nodes: [
        {
          parentSessionId: null,
          roleLayer: 'pm1',
          sessionId: 's-running',
          state: 'running',
          substate: 'drafting_spec',
        },
      ],
      rows: [makeRow({ roleLayer: 'pm1', sessionId: 's-running', state: 'running' })],
    });

    expect(model.bars[0]).toMatchObject({ active: true, substate: 'drafting_spec' });
  });
});

describe('resolveTraceBarPlacement', () => {
  it('时间模式下按比例布局，且保证最小宽度', () => {
    const model = buildLayerTraceModel({
      handoffs: [
        makeHandoff({
          endedAt: 10_000,
          id: 'h1',
          startedAt: 0,
          toSessionId: 's-pm1',
          updatedAt: 10_000,
        }),
        makeHandoff({
          endedAt: 60_000,
          id: 'h2',
          startedAt: 50_000,
          toRoleLayer: 'pm2',
          toSessionId: 's-pm2',
          updatedAt: 60_000,
        }),
      ],
      nodes: [],
      rows: [
        makeRow({ roleLayer: 'pm1', sessionId: 's-pm1', timestampMs: 10_000 }),
        makeRow({ roleLayer: 'pm2', sessionId: 's-pm2', timestampMs: 60_000 }),
      ],
    });

    const first = model.bars[0];
    const second = model.bars[1];
    expect(first && second).toBeTruthy();
    const firstPlacement = resolveTraceBarPlacement(first!, model);
    const secondPlacement = resolveTraceBarPlacement(second!, model);
    expect(firstPlacement.leftRatio).toBeLessThanOrEqual(secondPlacement.leftRatio);
    expect(secondPlacement.leftRatio + secondPlacement.widthRatio).toBeLessThanOrEqual(1.0001);
  });

  it('时间条与时间刻度都收在轨道左右留白内，不贴边被裁切', () => {
    const model = buildLayerTraceModel({
      handoffs: [
        makeHandoff({
          endedAt: 10_000,
          id: 'h1',
          startedAt: 0,
          toSessionId: 's-pm1',
          updatedAt: 10_000,
        }),
        makeHandoff({
          endedAt: 60_000,
          id: 'h2',
          startedAt: 50_000,
          toRoleLayer: 'pm2',
          toSessionId: 's-pm2',
          updatedAt: 60_000,
        }),
      ],
      nodes: [],
      rows: [
        makeRow({ roleLayer: 'pm1', sessionId: 's-pm1', timestampMs: 10_000 }),
        makeRow({ roleLayer: 'pm2', sessionId: 's-pm2', timestampMs: 60_000 }),
      ],
    });

    for (const bar of model.bars) {
      const placement = resolveTraceBarPlacement(bar, model);
      expect(placement.leftRatio).toBeGreaterThanOrEqual(TRACE_TRACK_INSET_RATIO - 1e-9);
      expect(placement.leftRatio + placement.widthRatio).toBeLessThanOrEqual(
        1 - TRACE_TRACK_INSET_RATIO + 1e-9,
      );
    }
    expect(resolveTraceTickLeftRatio(0)).toBeCloseTo(TRACE_TRACK_INSET_RATIO);
    expect(resolveTraceTickLeftRatio(0.5)).toBeCloseTo(0.5);
    expect(resolveTraceTickLeftRatio(1)).toBeCloseTo(1 - TRACE_TRACK_INSET_RATIO);
  });

  it('等宽模式下按序号铺开', () => {
    const rows = Array.from({ length: 4 }, (_, index) =>
      makeRow({ roleLayer: 'pm1', sessionId: `s-${index}`, timestampMs: 0 }),
    );
    const model = buildLayerTraceModel({ handoffs: [], nodes: [], rows });

    const placements = model.bars.map((bar) => resolveTraceBarPlacement(bar, model));
    for (let index = 1; index < placements.length; index += 1) {
      const previous = placements[index - 1];
      const current = placements[index];
      expect(previous && current).toBeTruthy();
      expect(current!.leftRatio).toBeGreaterThan(previous!.leftRatio);
    }
  });
});

describe('resolveTraceLaneLayouts · 名称内嵌与最小宽度分道', () => {
  it('窄条放大到能放下名称，分道按放大后的宽度避让', () => {
    const model = buildLayerTraceModel({
      handoffs: [
        makeHandoff({
          endedAt: 1_000,
          id: 'h1',
          startedAt: 0,
          toSessionId: 's-short-a',
          updatedAt: 1_000,
        }),
        makeHandoff({
          endedAt: 3_000,
          id: 'h2',
          startedAt: 2_000,
          toSessionId: 's-short-b',
          updatedAt: 3_000,
        }),
        makeHandoff({
          endedAt: 60_000,
          id: 'h3',
          startedAt: 20_000,
          toSessionId: 's-long',
          updatedAt: 60_000,
        }),
      ],
      nodes: [],
      rows: [
        makeRow({
          roleLayer: 'executor',
          sessionId: 's-short-a',
          timestampMs: 1_000,
          title: 'DevOps 工程师',
        }),
        makeRow({
          roleLayer: 'executor',
          sessionId: 's-short-b',
          timestampMs: 3_000,
          title: 'DevOps 工程师',
        }),
        makeRow({
          roleLayer: 'executor',
          sessionId: 's-long',
          timestampMs: 60_000,
          title: 'DevOps 工程师',
        }),
      ],
    });

    const [lane] = resolveTraceLaneLayouts(model, 800);
    expect(lane).toBeTruthy();
    const byId = new Map(lane!.bars.map((item) => [item.bar.sessionId, item]));
    const shortA = byId.get('s-short-a');
    const shortB = byId.get('s-short-b');
    const long = byId.get('s-long');
    expect(shortA && shortB && long).toBeTruthy();
    const needPx = estimateTraceTextWidthPx('DevOps 工程师') + TRACE_BAR_LABEL_PADDING_PX;
    expect(shortA!.placement.widthRatio * 800).toBeGreaterThanOrEqual(needPx - 1);
    expect(shortB!.placement.widthRatio * 800).toBeGreaterThanOrEqual(needPx - 1);
    // 足够宽的条保持原始时间比例，不额外撑宽
    expect(long!.placement.widthRatio).toBeCloseTo(
      resolveTraceBarPlacement(long!.bar, model).widthRatio,
    );
    // 放大后的两条短会话互相重叠 → 分到不同行
    expect(shortA!.laneRow).not.toBe(shortB!.laneRow);
    expect(lane!.rowCount).toBe(2);
  });

  it('贴近轨道右缘的窄条向左收拢，右缘不越出轨道留白', () => {
    const model = buildLayerTraceModel({
      handoffs: [
        makeHandoff({
          endedAt: 60_000,
          id: 'h1',
          startedAt: 0,
          toSessionId: 's-first',
          updatedAt: 60_000,
        }),
        makeHandoff({
          endedAt: 6_000_000,
          id: 'h2',
          startedAt: 5_940_000,
          toRoleLayer: 'pm2',
          toSessionId: 's-last',
          updatedAt: 6_000_000,
        }),
      ],
      nodes: [],
      rows: [
        makeRow({ roleLayer: 'pm1', sessionId: 's-first', timestampMs: 60_000, title: '规划会话' }),
        makeRow({
          roleLayer: 'pm2',
          sessionId: 's-last',
          timestampMs: 6_000_000,
          title: '管控会话',
        }),
      ],
    });

    const layouts = resolveTraceLaneLayouts(model, 800);
    const lastLayout = layouts
      .flatMap((lane) => lane.bars)
      .find((item) => item.bar.sessionId === 's-last');
    expect(lastLayout).toBeTruthy();
    const needPx = estimateTraceTextWidthPx('管控会话') + TRACE_BAR_LABEL_PADDING_PX;
    expect(lastLayout!.placement.widthRatio * 800).toBeGreaterThanOrEqual(needPx - 1);
    expect(lastLayout!.placement.leftRatio + lastLayout!.placement.widthRatio).toBeLessThanOrEqual(
      1 - TRACE_TRACK_INSET_RATIO + 1e-9,
    );
    expect(lastLayout!.placement.leftRatio).toBeGreaterThanOrEqual(TRACE_TRACK_INSET_RATIO - 1e-9);
  });

  it('轨道宽度未测量时退回模型默认分道与原始比例', () => {
    const model = buildLayerTraceModel({
      handoffs: [
        makeHandoff({
          endedAt: 10_000,
          id: 'h1',
          startedAt: 0,
          toSessionId: 's-a',
          updatedAt: 10_000,
        }),
      ],
      nodes: [],
      rows: [makeRow({ roleLayer: 'pm1', sessionId: 's-a', timestampMs: 10_000 })],
    });

    const [lane] = resolveTraceLaneLayouts(model, 0);
    const firstBar = lane?.bars[0];
    expect(firstBar).toBeTruthy();
    expect(firstBar?.placement).toEqual(resolveTraceBarPlacement(firstBar!.bar, model));
    expect(lane?.rowCount).toBe(model.lanes[0]?.rowCount);
  });

  it('标签宽度估算：全角字符宽于等量 ASCII 字符', () => {
    expect(estimateTraceTextWidthPx('规划会话')).toBeGreaterThan(estimateTraceTextWidthPx('abcd'));
    expect(estimateTraceTextWidthPx('规划会话', 10)).toBeLessThan(
      estimateTraceTextWidthPx('规划会话', 11),
    );
  });
});

describe('trace helpers', () => {
  it('连线路径形态稳定：正向为 S 形，回折也闭合', () => {
    const forward = buildTraceEdgePath({
      fromLaneIndex: 0,
      fromRatio: 0.2,
      laneHeight: 44,
      toLaneIndex: 2,
      toRatio: 0.5,
      trackWidth: 600,
    });
    const backward = buildTraceEdgePath({
      fromLaneIndex: 3,
      fromRatio: 0.8,
      laneHeight: 44,
      toLaneIndex: 1,
      toRatio: 0.3,
      trackWidth: 600,
    });

    expect(forward.startsWith('M ')).toBe(true);
    expect(forward).toContain('C ');
    expect(backward).not.toBe(forward);
  });

  it('时长与时钟格式化', () => {
    expect(formatTraceDuration(0)).toBe('0s');
    expect(formatTraceDuration(45_000)).toBe('45s');
    expect(formatTraceDuration(150_000)).toBe('2m 30s');
    expect(formatTraceDuration(3_900_000)).toBe('1h 5m');
    expect(formatTraceClock(0)).toBe('—');
    expect(formatTraceClock(new Date(2026, 8, 16, 9, 5).getTime())).toBe('09:05');
  });

  it('轨道序号解析：未命中回落 0', () => {
    const model = buildLayerTraceModel({
      handoffs: [],
      nodes: [],
      rows: [makeRow({ roleLayer: 'executor', sessionId: 's-exec' })],
    });

    expect(resolveTraceLaneIndex(model, 'executor')).toBe(0);
    expect(resolveTraceLaneIndex(model, 'reviewer')).toBe(0);
  });
});

describe('trace lane stacking', () => {
  it('同层时间重叠的会话条分行摆放，不互相遮挡', () => {
    const model = buildLayerTraceModel({
      handoffs: [
        makeHandoff({
          endedAt: 100_000,
          id: 'h-a',
          startedAt: 0,
          toSessionId: 's-a',
          updatedAt: 100_000,
        }),
        makeHandoff({
          endedAt: 90_000,
          id: 'h-b',
          startedAt: 10_000,
          toSessionId: 's-b',
          updatedAt: 90_000,
        }),
        makeHandoff({
          endedAt: 100_000,
          id: 'h-c',
          startedAt: 95_000,
          toSessionId: 's-c',
          updatedAt: 100_000,
        }),
      ],
      nodes: [],
      rows: [
        makeRow({ roleLayer: 'pm1', sessionId: 's-a', timestampMs: 100_000 }),
        makeRow({ roleLayer: 'pm1', sessionId: 's-b', timestampMs: 90_000 }),
        makeRow({ roleLayer: 'pm1', sessionId: 's-c', timestampMs: 100_000 }),
      ],
    });

    const lane = model.lanes[0]!;
    expect(lane.rowCount).toBe(2);

    const rowIntervals = new Map<number, Array<{ left: number; right: number }>>();
    for (const bar of lane.bars) {
      const placement = resolveTraceBarPlacement(bar, model);
      const intervals = rowIntervals.get(bar.laneRow) ?? [];
      intervals.push({
        left: placement.leftRatio,
        right: placement.leftRatio + placement.widthRatio,
      });
      rowIntervals.set(bar.laneRow, intervals);
    }
    for (const intervals of rowIntervals.values()) {
      intervals.sort((left, right) => left.left - right.left);
      for (let index = 1; index < intervals.length; index += 1) {
        expect(intervals[index]!.left).toBeGreaterThanOrEqual(intervals[index - 1]!.right);
      }
    }
  });

  it('连线支持传入堆叠后的条中心 Y 坐标', () => {
    const path = buildTraceEdgePath({
      fromLaneIndex: 0,
      fromRatio: 0.2,
      fromY: 10,
      laneHeight: 44,
      toLaneIndex: 2,
      toRatio: 0.5,
      toY: 120,
      trackWidth: 600,
    });

    expect(path.startsWith('M 120 10')).toBe(true);
    expect(path.endsWith('300 120')).toBe(true);
  });
});
