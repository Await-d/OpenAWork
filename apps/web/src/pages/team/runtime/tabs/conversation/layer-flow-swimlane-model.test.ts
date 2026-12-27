import { describe, expect, it } from 'vitest';
import type {
  HandoffEntry,
  LayerNode,
  TeamRoleLayer,
} from '../../../../../stores/team/team-events.js';
import {
  SWIMLANE_ACTIVE_CONTEXT_LIMIT,
  SWIMLANE_COLUMN_WIDTH,
  SWIMLANE_COMPACT_LANE_HEIGHT,
  SWIMLANE_LANE_HEIGHT,
  SWIMLANE_MAX_COLUMN_WIDTH,
  SWIMLANE_MAX_LANE_HEIGHT,
  SWIMLANE_MIN_COLUMN_WIDTH,
  SWIMLANE_MIN_LANE_HEIGHT,
  SWIMLANE_NODE_HEIGHT,
  SWIMLANE_NODE_MAX_HEIGHT,
  SWIMLANE_NODE_MAX_WIDTH,
  SWIMLANE_NODE_MIN_WIDTH,
  SWIMLANE_NODE_WIDTH,
  buildLayerSwimlaneModel,
  buildSwimlaneLinkPath,
  formatSwimlaneTimeLabel,
  measureSwimlane,
  resolveSwimlaneColumnWidth,
  resolveSwimlaneFocusHandoffIds,
  resolveSwimlaneLaneIndex,
  resolveSwimlaneLaneMetrics,
  resolveSwimlaneNodeHeight,
  resolveSwimlaneNodeWidth,
  swimlaneColumnCenterX,
  swimlaneLaneCenterY,
  swimlaneLaneTotalHeight,
  swimlaneNodeLeft,
  type SwimlaneLane,
} from './layer-flow-swimlane-model.js';
import { FLOW_LAYERS } from './layer-flow-state.js';

function makeHandoff(overrides: Partial<HandoffEntry> & { id: string }): HandoffEntry {
  return {
    state: 'completed',
    fromRoleLayer: 'reception',
    toRoleLayer: 'pm1',
    updatedAt: 1_000,
    ...overrides,
  };
}

function makeNode(sessionId: string, roleLayer: TeamRoleLayer): LayerNode {
  return {
    sessionId,
    roleLayer,
    parentSessionId: null,
    state: 'completed',
  };
}

/** 解析折线路径（M / L 指令）为坐标点数组。 */
function parsePathPoints(path: string): Array<{ x: number; y: number }> {
  const numbers = path
    .split(/[ML ]+/)
    .filter(Boolean)
    .map(Number);
  const points: Array<{ x: number; y: number }> = [];
  for (let index = 0; index + 1 < numbers.length; index += 2) {
    points.push({ x: numbers[index]!, y: numbers[index + 1]! });
  }
  return points;
}

/** reception → pm1 → pm2 的线性链。 */
function buildLinearChain(): HandoffEntry[] {
  return [
    makeHandoff({
      fromRoleLayer: 'reception',
      fromSessionId: 'S0',
      id: 'h1',
      toRoleLayer: 'pm1',
      toSessionId: 'S1',
      updatedAt: 1_000,
    }),
    makeHandoff({
      fromRoleLayer: 'pm1',
      fromSessionId: 'S1',
      id: 'h2',
      toRoleLayer: 'pm2',
      toSessionId: 'S2',
      updatedAt: 2_000,
    }),
    makeHandoff({
      fromRoleLayer: 'pm2',
      fromSessionId: 'S2',
      id: 'h3',
      toRoleLayer: 'reviewer',
      toSessionId: 'S3',
      updatedAt: 3_000,
    }),
  ];
}

describe('buildLayerSwimlaneModel', () => {
  it('按 updatedAt 升序切列，节点落在 toRoleLayer 泳道', () => {
    const model = buildLayerSwimlaneModel({
      densityMode: 'all',
      handoffs: [
        makeHandoff({
          id: 'h2',
          fromRoleLayer: 'pm1',
          toRoleLayer: 'pm2',
          updatedAt: 2_000,
        }),
        makeHandoff({
          id: 'h1',
          fromRoleLayer: 'reception',
          toRoleLayer: 'pm1',
          updatedAt: 1_000,
        }),
      ],
      nodes: [],
    });

    expect(model.columns.map((column) => column.index)).toEqual([0, 1]);
    expect(model.nodes.map((node) => [node.handoffId, node.columnIndex, node.layer])).toEqual([
      ['h1', 0, 'pm1'],
      ['h2', 1, 'pm2'],
    ]);
  });

  it('连线溯源到真实源节点列：链式交接逐跳相接，缺失源会话回退左侧引入', () => {
    const model = buildLayerSwimlaneModel({
      densityMode: 'all',
      handoffs: [
        ...buildLinearChain(),
        makeHandoff({
          fromRoleLayer: 'reviewer',
          fromSessionId: 'S-unknown',
          id: 'h-orphan',
          toRoleLayer: 'executor',
          toSessionId: 'S4',
          updatedAt: 4_000,
        }),
      ],
      nodes: [],
    });

    expect(
      model.links.map((link) => [link.handoffId, link.fromColumnIndex, link.toColumnIndex]),
    ).toEqual([
      ['h1', -1, 0],
      ['h2', 0, 1],
      ['h3', 1, 2],
      ['h-orphan', -1, 3],
    ]);
  });

  it('打回（评审 → 执行）连线从前序源节点回折，保留 fromLayer', () => {
    const model = buildLayerSwimlaneModel({
      densityMode: 'all',
      handoffs: [
        ...buildLinearChain(),
        makeHandoff({
          fromRoleLayer: 'reviewer',
          fromSessionId: 'S3',
          id: 'h-rework',
          state: 'running',
          toRoleLayer: 'executor',
          toSessionId: 'S2',
          updatedAt: 4_000,
        }),
      ],
      nodes: [],
    });

    const rework = model.links.find((link) => link.handoffId === 'h-rework');
    expect(rework).toMatchObject({
      active: true,
      fromColumnIndex: 2,
      fromLayer: 'reviewer',
      toColumnIndex: 3,
      toLayer: 'executor',
    });
  });

  it('复用会话取更早的那次节点作为连线源', () => {
    const model = buildLayerSwimlaneModel({
      densityMode: 'all',
      handoffs: [
        makeHandoff({
          fromSessionId: 'S0',
          id: 'round-1',
          toSessionId: 'S1',
          updatedAt: 1_000,
        }),
        makeHandoff({
          fromRoleLayer: 'pm1',
          fromSessionId: 'S1',
          id: 'round-2',
          toRoleLayer: 'pm2',
          toSessionId: 'S2',
          updatedAt: 2_000,
        }),
        makeHandoff({
          fromRoleLayer: 'pm2',
          fromSessionId: 'S2',
          id: 'round-3',
          toRoleLayer: 'pm1',
          toSessionId: 'S1',
          updatedAt: 3_000,
        }),
      ],
      nodes: [],
    });

    const reuse = model.links.find((link) => link.handoffId === 'round-3');
    expect(reuse?.fromColumnIndex).toBe(1);
    expect(reuse?.toColumnIndex).toBe(2);
  });

  it('active 密度保留活跃项 + 最近上下文 + 选中项', () => {
    const finished = Array.from({ length: 12 }, (_, index) =>
      makeHandoff({
        id: `done-${index}`,
        toRoleLayer: 'pm1',
        updatedAt: 1_000 + index * 100,
      }),
    );
    const running = makeHandoff({
      id: 'running-entry',
      toRoleLayer: 'pm2',
      fromRoleLayer: 'pm1',
      state: 'running',
      updatedAt: 900,
    });
    const pinned = makeHandoff({
      id: 'pinned-entry',
      toRoleLayer: 'reception',
      updatedAt: 1,
    });

    const model = buildLayerSwimlaneModel({
      densityMode: 'active',
      handoffs: [...finished, running, pinned],
      nodes: [],
      selectedHandoffId: 'pinned-entry',
    });

    const ids = model.nodes.map((node) => node.handoffId);
    expect(ids).toContain('running-entry');
    expect(ids).toContain('pinned-entry');
    expect(ids).toContain('done-11');
    expect(ids).toContain(`done-${12 - SWIMLANE_ACTIVE_CONTEXT_LIMIT}`);
    expect(ids).not.toContain('done-0');
  });

  it('active 密度补齐上游交接链，上下级连线从父节点出发', () => {
    const handoffs = [
      makeHandoff({
        id: 'root',
        toRoleLayer: 'pm1',
        toSessionId: 'S1',
        updatedAt: 1_000,
      }),
      makeHandoff({
        fromRoleLayer: 'pm1',
        fromSessionId: 'S1',
        id: 'mid',
        toRoleLayer: 'pm2',
        toSessionId: 'S2',
        updatedAt: 2_000,
      }),
      ...Array.from({ length: 12 }, (_, index) =>
        makeHandoff({
          fromRoleLayer: 'pm2',
          fromSessionId: 'S2',
          id: `leaf-${index}`,
          toRoleLayer: 'executor',
          toSessionId: `E${index}`,
          updatedAt: 3_000 + index * 100,
        }),
      ),
    ];

    const model = buildLayerSwimlaneModel({ densityMode: 'active', handoffs, nodes: [] });
    const ids = model.nodes.map((node) => node.handoffId);
    expect(ids).toContain('root');
    expect(ids).toContain('mid');
    expect(ids).toContain('leaf-11');
    expect(ids).not.toContain('leaf-0');

    const columnOf = (id: string) => model.nodes.find((node) => node.handoffId === id)?.columnIndex;
    expect(model.links.find((link) => link.handoffId === 'mid')?.fromColumnIndex).toBe(
      columnOf('root'),
    );
    expect(model.links.find((link) => link.handoffId === 'leaf-11')?.fromColumnIndex).toBe(
      columnOf('mid'),
    );
  });

  it('父交接 toSessionId 为空时按会话树兜底连线，执行层节点不再空指向', () => {
    const model = buildLayerSwimlaneModel({
      densityMode: 'active',
      handoffs: [
        makeHandoff({
          id: 'h-plan',
          toRoleLayer: 'pm1',
          toSessionId: 'S-pm1',
          updatedAt: 1_000,
        }),
        // 快照/重试中的父交接：toSessionId 为空，sessionId 回落成来源会话 S-pm1
        makeHandoff({
          fromRoleLayer: 'pm1',
          fromSessionId: 'S-pm1',
          id: 'h-dispatch',
          sessionId: 'S-pm1',
          state: 'running',
          toRoleLayer: 'pm2',
          toSessionId: null,
          updatedAt: 2_000,
        }),
        makeHandoff({
          fromRoleLayer: 'pm2',
          fromSessionId: 'S-pm2',
          id: 'h-exec-1',
          state: 'pending',
          toRoleLayer: 'executor',
          toSessionId: null,
          updatedAt: 3_000,
        }),
        makeHandoff({
          fromRoleLayer: 'pm2',
          fromSessionId: 'S-pm2',
          id: 'h-exec-2',
          state: 'pending',
          toRoleLayer: 'executor',
          toSessionId: null,
          updatedAt: 3_001,
        }),
      ],
      nodes: [
        { parentSessionId: 'S-root', roleLayer: 'pm1', sessionId: 'S-pm1', state: 'running' },
        { parentSessionId: 'S-pm1', roleLayer: 'pm2', sessionId: 'S-pm2', state: 'running' },
      ],
    });

    const dispatchCol = model.nodes.find((node) => node.handoffId === 'h-dispatch')?.columnIndex;
    expect(dispatchCol).toBeGreaterThanOrEqual(0);
    expect(model.links.find((link) => link.handoffId === 'h-exec-1')?.fromColumnIndex).toBe(
      dispatchCol,
    );
    expect(model.links.find((link) => link.handoffId === 'h-exec-2')?.fromColumnIndex).toBe(
      dispatchCol,
    );
    // 只有最上游的根交接没有父节点
    expect(model.links.filter((link) => link.fromColumnIndex < 0)).toHaveLength(1);
  });

  it('active 密度按会话树补齐 toSessionId 为空的父交接', () => {
    const execs = Array.from({ length: 12 }, (_, index) =>
      makeHandoff({
        fromRoleLayer: 'pm2',
        fromSessionId: 'S-pm2',
        id: `ex-${index}`,
        state: 'completed',
        toRoleLayer: 'executor',
        toSessionId: null,
        updatedAt: 3_000 + index,
      }),
    );
    const model = buildLayerSwimlaneModel({
      densityMode: 'active',
      handoffs: [
        makeHandoff({
          fromRoleLayer: 'pm1',
          fromSessionId: 'S-pm1',
          id: 'h-dispatch',
          sessionId: 'S-pm1',
          state: 'completed',
          toRoleLayer: 'pm2',
          toSessionId: null,
          updatedAt: 2_000,
        }),
        ...execs,
      ],
      nodes: [{ parentSessionId: 'S-pm1', roleLayer: 'pm2', sessionId: 'S-pm2', state: 'running' }],
    });

    const ids = model.nodes.map((node) => node.handoffId);
    expect(ids).toContain('h-dispatch');
    expect(ids).toContain('ex-11');
    expect(ids).not.toContain('ex-0');
    expect(model.links.find((link) => link.handoffId === 'ex-11')?.fromColumnIndex).toBe(
      model.nodes.find((node) => node.handoffId === 'h-dispatch')?.columnIndex,
    );
  });

  it('同一时刻的父子交接按层级深度排序：父节点排在下级之前并正确连线', () => {
    const model = buildLayerSwimlaneModel({
      densityMode: 'all',
      handoffs: [
        makeHandoff({
          fromRoleLayer: 'pm2',
          fromSessionId: 'S2',
          id: 'a-child',
          toRoleLayer: 'executor',
          toSessionId: 'E1',
          updatedAt: 5_000,
        }),
        makeHandoff({
          fromRoleLayer: 'pm1',
          fromSessionId: 'S1',
          id: 'z-parent',
          toRoleLayer: 'pm2',
          toSessionId: 'S2',
          updatedAt: 5_000,
        }),
      ],
      nodes: [],
    });

    const parent = model.nodes.find((node) => node.handoffId === 'z-parent');
    const child = model.nodes.find((node) => node.handoffId === 'a-child');
    expect(parent?.columnIndex).toBeLessThan(child?.columnIndex ?? -1);
    expect(model.links.find((link) => link.handoffId === 'a-child')?.fromColumnIndex).toBe(
      parent?.columnIndex,
    );
  });

  it('父级交接因重试/失败 updatedAt 被推后时，仍按开始时间排在子级之前并正向连线', () => {
    const model = buildLayerSwimlaneModel({
      densityMode: 'all',
      handoffs: [
        makeHandoff({
          fromRoleLayer: 'pm1',
          fromSessionId: 'S1',
          id: 'parent-retried',
          startedAt: 1_000,
          toRoleLayer: 'pm2',
          toSessionId: 'S2',
          updatedAt: 9_000,
        }),
        makeHandoff({
          fromRoleLayer: 'pm2',
          fromSessionId: 'S2',
          id: 'child-a',
          toRoleLayer: 'executor',
          toSessionId: 'E1',
          updatedAt: 5_000,
        }),
        makeHandoff({
          fromRoleLayer: 'pm2',
          fromSessionId: 'S2',
          id: 'child-b',
          toRoleLayer: 'executor',
          toSessionId: 'E2',
          updatedAt: 6_000,
        }),
      ],
      nodes: [],
    });

    expect(model.nodes.map((node) => node.handoffId)).toEqual([
      'parent-retried',
      'child-a',
      'child-b',
    ]);
    expect(model.links.find((link) => link.handoffId === 'child-a')?.fromColumnIndex).toBe(0);
    expect(model.links.find((link) => link.handoffId === 'child-b')?.fromColumnIndex).toBe(0);
    expect(model.columns[0]?.timeMs).toBe(1_000);
  });

  it('源会话节点只在目标之后时退回最近后序列形成回折，而不是悬空', () => {
    const model = buildLayerSwimlaneModel({
      densityMode: 'all',
      handoffs: [
        makeHandoff({
          fromRoleLayer: 'pm2',
          fromSessionId: 'S2',
          id: 'early-child',
          toRoleLayer: 'executor',
          toSessionId: 'E1',
          updatedAt: 1_000,
        }),
        makeHandoff({
          fromRoleLayer: 'pm1',
          fromSessionId: 'S1',
          id: 'late-parent',
          toRoleLayer: 'pm2',
          toSessionId: 'S2',
          updatedAt: 2_000,
        }),
      ],
      nodes: [],
    });

    const parent = model.nodes.find((node) => node.handoffId === 'late-parent');
    expect(model.links.find((link) => link.handoffId === 'early-child')?.fromColumnIndex).toBe(
      parent?.columnIndex,
    );
  });

  it('tester / user 目标层不再被丢弃，分别归入测试泳道与接待泳道（计数与画布口径一致）', () => {
    const model = buildLayerSwimlaneModel({
      densityMode: 'all',
      handoffs: [
        makeHandoff({ id: 'to-tester', toRoleLayer: 'tester', updatedAt: 1_000 }),
        makeHandoff({ id: 'to-user', toRoleLayer: 'user', updatedAt: 2_000 }),
        makeHandoff({ id: 'ok', toRoleLayer: 'executor', updatedAt: 3_000 }),
      ],
      nodes: [],
    });

    expect(model.nodes.map((node) => [node.handoffId, node.laneIndex])).toEqual([
      ['to-tester', FLOW_LAYERS.indexOf('tester')],
      ['to-user', 0],
      ['ok', FLOW_LAYERS.indexOf('executor')],
    ]);
    // 测试层独立成泳道：tester 交接归测试泳道，reception 泳道包含 user 的交接
    expect(model.lanes.find((lane) => lane.layer === 'tester')?.inboundCount).toBe(1);
    expect(model.lanes.find((lane) => lane.layer === 'reviewer')?.inboundCount).toBe(0);
    expect(model.lanes.find((lane) => lane.layer === 'reception')?.inboundCount).toBe(1);
  });

  it('泳道聚合：计数、会话数、最新状态优先', () => {
    const model = buildLayerSwimlaneModel({
      densityMode: 'all',
      handoffs: [
        makeHandoff({ id: 'a', toRoleLayer: 'pm1', state: 'completed', updatedAt: 1_000 }),
        makeHandoff({ id: 'b', toRoleLayer: 'pm1', state: 'failed', updatedAt: 3_000 }),
      ],
      nodes: [makeNode('s-pm1', 'pm1'), makeNode('s-pm1-b', 'pm1')],
    });

    const pm1Lane = model.lanes.find((lane) => lane.layer === 'pm1');
    expect(pm1Lane).toMatchObject({
      inboundCount: 2,
      sessionCount: 2,
      state: 'failed',
      active: false,
      lastTimeMs: 3_000,
    });
    expect(model.lanes).toHaveLength(FLOW_LAYERS.length);
  });
});

describe('resolveSwimlaneFocusHandoffIds', () => {
  it('沿交接链双向展开：选中中游节点时上下游都命中，无关链不命中', () => {
    const model = buildLayerSwimlaneModel({
      densityMode: 'all',
      handoffs: [
        ...buildLinearChain(),
        makeHandoff({
          fromRoleLayer: 'reception',
          fromSessionId: 'X0',
          id: 'other-1',
          toRoleLayer: 'pm1',
          toSessionId: 'X1',
          updatedAt: 4_000,
        }),
        makeHandoff({
          fromRoleLayer: 'pm1',
          fromSessionId: 'X1',
          id: 'other-2',
          toRoleLayer: 'pm2',
          toSessionId: 'X2',
          updatedAt: 5_000,
        }),
      ],
      nodes: [],
    });

    const focus = resolveSwimlaneFocusHandoffIds(model, 'h2');
    expect(focus).not.toBeNull();
    expect([...(focus ?? [])].sort()).toEqual(['h1', 'h2', 'h3']);
  });

  it('未选中或选中节点无会话时返回 null（不做淡化）', () => {
    const model = buildLayerSwimlaneModel({
      densityMode: 'all',
      handoffs: [makeHandoff({ id: 'h1', toSessionId: 'S1' })],
      nodes: [],
    });

    expect(resolveSwimlaneFocusHandoffIds(model, null)).toBeNull();

    const orphanModel = buildLayerSwimlaneModel({
      densityMode: 'all',
      handoffs: [makeHandoff({ id: 'orphan' })],
      nodes: [],
    });
    expect(resolveSwimlaneFocusHandoffIds(orphanModel, 'orphan')).toBeNull();
  });
});

describe('swimlane geometry', () => {
  it('列宽 / 泳道高 / 节点高与内容需求一致', () => {
    expect(measureSwimlane(3)).toEqual({
      laneCount: FLOW_LAYERS.length,
      width: 3 * SWIMLANE_COLUMN_WIDTH,
      height: FLOW_LAYERS.length * SWIMLANE_LANE_HEIGHT,
    });
    expect(measureSwimlane(0).width).toBe(SWIMLANE_COLUMN_WIDTH);
    // 节点高度必须容得下「路由行 + 两行摘要 + 状态脚 + 内边距」，否则摘要被裁切
    expect(SWIMLANE_NODE_HEIGHT).toBeGreaterThanOrEqual(70);
    expect(SWIMLANE_NODE_HEIGHT).toBeLessThan(SWIMLANE_LANE_HEIGHT);
    expect(swimlaneColumnCenterX(1)).toBe(SWIMLANE_COLUMN_WIDTH * 1.5);
    expect(swimlaneLaneCenterY(0)).toBe(SWIMLANE_LANE_HEIGHT / 2);
    expect(swimlaneNodeLeft(0)).toBeLessThan(swimlaneColumnCenterX(0));
  });

  it('连线路径：有源节点时走正交折线，无源时在目标列左侧画短箭头', () => {
    const linked = buildSwimlaneLinkPath({
      active: false,
      fromColumnIndex: 1,
      fromLayer: 'pm1',
      handoffId: 'h2',
      state: 'completed',
      toColumnIndex: 2,
      toLayer: 'pm2',
    });
    const external = buildSwimlaneLinkPath({
      active: false,
      fromColumnIndex: -1,
      fromLayer: 'reception',
      handoffId: 'h1',
      state: 'completed',
      toColumnIndex: 0,
      toLayer: 'pm1',
    });

    expect(linked.startsWith(`M ${swimlaneColumnCenterX(1)}`)).toBe(true);
    expect(linked).toContain(' L ');
    expect(linked).not.toContain('C ');
    expect(linked.endsWith(`${swimlaneColumnCenterX(2)} 0`)).toBe(true);
    expect(external.startsWith('M ')).toBe(true);
    expect(external).not.toContain('C ');
    expect(linked).not.toBe(external);
  });

  it('连线端点落在节点卡片边缘，并沿来源泳道留白走廊走线', () => {
    const path = buildSwimlaneLinkPath(
      {
        active: false,
        fromColumnIndex: 0,
        fromLayer: 'reception',
        handoffId: 'h-edge',
        state: 'completed',
        toColumnIndex: 2,
        toLayer: 'pm2',
      },
      200,
      [50, 150, 250],
      120,
      [220, 220, 220],
    );
    const points = parsePathPoints(path);

    // 端点：源卡右缘 → 目标卡左缘
    expect(path.startsWith(`M ${swimlaneColumnCenterX(0, 200) + 60} 50`)).toBe(true);
    expect(path.endsWith(`${swimlaneColumnCenterX(2, 200) - 60} 250`)).toBe(true);
    expect(points).toHaveLength(6);
    // 走廊在来源泳道底部留白带内（低于卡片底边 50+75，高于泳道底边 50+110）
    const corridorY = points[2]!.y;
    expect(corridorY).toBeGreaterThan(50 + 75);
    expect(corridorY).toBeLessThan(50 + 110);
    expect(points[3]!.y).toBe(corridorY);
    // 竖段落在源列与下一列卡片之间的间隙里，不压住卡片
    expect(points[2]!.x).toBeGreaterThan(swimlaneColumnCenterX(0, 200) + 60);
    expect(points[2]!.x).toBeLessThan(swimlaneColumnCenterX(1, 200) - 60);
  });

  it('长距离连线走泳道留白走廊，不从中间无关卡片背后横穿', () => {
    const path = buildSwimlaneLinkPath(
      {
        active: false,
        fromColumnIndex: 1,
        fromLayer: 'pm2',
        handoffId: 'h-far',
        state: 'failed',
        toColumnIndex: 6,
        toLayer: 'executor',
      },
      144,
      [28, 166, 386, 606, 744],
      120,
      [56, 220, 220, 220, 56],
    );
    const points = parsePathPoints(path);

    // 管控层（lane 2）中心 386，卡片高 150 → 留白走廊应在 461..496 之间
    const corridorY = points[2]!.y;
    expect(corridorY).toBeGreaterThan(386 + 75);
    expect(corridorY).toBeLessThan(386 + 110);
    // 不在来源泳道中心线上长距离横穿（否则会从同泳道其他卡片背后经过）
    const longAtSourceCenter = points.some(
      (point, index) =>
        index > 0 &&
        point.y === 386 &&
        points[index - 1]!.y === 386 &&
        Math.abs(point.x - points[index - 1]!.x) > 14,
    );
    expect(longAtSourceCenter).toBe(false);
  });

  it('层索引映射：user → 接待泳道，tester → 测试泳道', () => {
    expect(resolveSwimlaneLaneIndex('reception')).toBe(0);
    expect(resolveSwimlaneLaneIndex('user')).toBe(0);
    expect(resolveSwimlaneLaneIndex('tester')).toBe(FLOW_LAYERS.indexOf('tester'));
    expect(resolveSwimlaneLaneIndex('executor')).toBe(FLOW_LAYERS.indexOf('executor'));
  });
});

describe('resolveSwimlaneLaneMetrics', () => {
  function makeLane(layer: TeamRoleLayer, overrides: Partial<SwimlaneLane> = {}): SwimlaneLane {
    return {
      active: false,
      empty: true,
      inboundCount: 0,
      label: layer,
      layer,
      lastTimeMs: null,
      sessionCount: 0,
      state: 'idle',
      ...overrides,
    };
  }

  it('空泳道折叠为窄条，剩余高度平摊给有内容的泳道', () => {
    const lanes: SwimlaneLane[] = [
      makeLane('reception'),
      makeLane('pm1', { empty: false }),
      makeLane('pm2', { empty: false }),
      makeLane('executor'),
      makeLane('reviewer', { empty: false }),
    ];

    const metrics = resolveSwimlaneLaneMetrics(lanes, 900);

    // 2 条空泳道 × 56；3 条有内容可分 (900 - 30 - 112) = 758 → 252.7 → 收束到上限 220
    expect(metrics[0]?.height).toBe(SWIMLANE_COMPACT_LANE_HEIGHT);
    expect(metrics[1]?.height).toBe(SWIMLANE_MAX_LANE_HEIGHT);
    expect(metrics.map((item) => item.top)).toEqual([0, 56, 276, 496, 552]);
    expect(swimlaneLaneTotalHeight(metrics)).toBe(56 + 220 + 220 + 56 + 220);
  });

  it('当前密度下没有可见节点的泳道折叠，把高度让给有轨迹的泳道', () => {
    const lanes: SwimlaneLane[] = [
      makeLane('reception', { empty: false, hasVisibleNodes: false }),
      makeLane('pm1', { empty: false, hasVisibleNodes: false }),
      makeLane('pm2', { empty: false, hasVisibleNodes: true }),
      makeLane('executor', { empty: false, hasVisibleNodes: true }),
      makeLane('reviewer', { empty: false, hasVisibleNodes: false }),
    ];

    const metrics = resolveSwimlaneLaneMetrics(lanes, 800);

    expect(metrics.map((item) => item.height)).toEqual([
      SWIMLANE_COMPACT_LANE_HEIGHT,
      SWIMLANE_COMPACT_LANE_HEIGHT,
      SWIMLANE_MAX_LANE_HEIGHT,
      SWIMLANE_MAX_LANE_HEIGHT,
      SWIMLANE_COMPACT_LANE_HEIGHT,
    ]);
    expect(metrics[2]?.top).toBe(112);
  });

  it('活跃密度下被过滤掉的泳道标记为无可见节点，全部密度下恢复', () => {
    const handoffs = Array.from({ length: 12 }, (_, index) =>
      makeHandoff({
        id: `h-${index}`,
        state: 'completed',
        toRoleLayer: index === 0 ? 'pm1' : 'executor',
        updatedAt: 1_000 + index * 1_000,
      }),
    );

    const active = buildLayerSwimlaneModel({ densityMode: 'active', handoffs, nodes: [] });
    const all = buildLayerSwimlaneModel({ densityMode: 'all', handoffs, nodes: [] });

    const activePm1 = active.lanes.find((lane) => lane.layer === 'pm1');
    const allPm1 = all.lanes.find((lane) => lane.layer === 'pm1');
    expect(activePm1?.inboundCount).toBe(1);
    expect(activePm1?.hasVisibleNodes).toBe(false);
    expect(allPm1?.hasVisibleNodes).toBe(true);
  });

  it('全部为空时保持窄条布局，不因无内容而塌陷', () => {
    const metrics = resolveSwimlaneLaneMetrics(
      FLOW_LAYERS.map((layer) => makeLane(layer)),
      800,
    );

    expect(metrics).toHaveLength(FLOW_LAYERS.length);
    expect(metrics.every((item) => item.height === SWIMLANE_COMPACT_LANE_HEIGHT)).toBe(true);
  });

  it('可用高度不足时保持下限，交由外层滚动', () => {
    const metrics = resolveSwimlaneLaneMetrics(
      FLOW_LAYERS.map((layer) => makeLane(layer, { empty: false })),
      400,
    );

    expect(metrics.every((item) => item.height === SWIMLANE_MIN_LANE_HEIGHT)).toBe(true);
  });

  it('无泳道时返回空布局', () => {
    expect(resolveSwimlaneLaneMetrics([], 800)).toEqual([]);
  });
});

describe('resolveSwimlaneColumnWidth', () => {
  it('列少时平摊铺满，列多时保持下限，极端多列不压缩', () => {
    // 12 列 / 1800px → 150px（在上下限之间，直接铺满）
    expect(resolveSwimlaneColumnWidth(12, 1800)).toBe(150);
    // 18 列 / 2000px → 111px < 下限 → 保持下限，交由横向滚动
    expect(resolveSwimlaneColumnWidth(18, 2000)).toBe(SWIMLANE_MIN_COLUMN_WIDTH);
    // 4 列 / 1800px → 450px > 上限 → 收束到上限，避免节点在超宽列里漂得过远
    expect(resolveSwimlaneColumnWidth(4, 1800)).toBe(SWIMLANE_MAX_COLUMN_WIDTH);
    // 6 列 / 1800px → 300px 在上限内 → 直接铺满
    expect(resolveSwimlaneColumnWidth(6, 1800)).toBe(300);
    // 未测量到宽度 / 无列时回退下限
    expect(resolveSwimlaneColumnWidth(8, 0)).toBe(SWIMLANE_MIN_COLUMN_WIDTH);
    expect(resolveSwimlaneColumnWidth(0, 1200)).toBe(SWIMLANE_MIN_COLUMN_WIDTH);
    // 14 列 / 2011px ≈ 143.6px：略低于 144 下限但节点仍可读 → 贴齐可视宽度，不产生几像素横向滚动条
    expect(resolveSwimlaneColumnWidth(14, 2011)).toBeCloseTo(2011 / 14, 5);
    // 列宽低于节点可读下限（120 + 16）时仍回落到下限并交由横向滚动
    expect(resolveSwimlaneColumnWidth(20, 2000)).toBe(SWIMLANE_MIN_COLUMN_WIDTH);
  });
});

describe('resolveSwimlaneNodeWidth / resolveSwimlaneNodeHeight', () => {
  it('节点宽度随列宽放大，并夹在上下限之间', () => {
    expect(resolveSwimlaneNodeWidth(SWIMLANE_MIN_COLUMN_WIDTH)).toBe(SWIMLANE_NODE_WIDTH);
    expect(resolveSwimlaneNodeWidth(134)).toBe(SWIMLANE_NODE_MIN_WIDTH);
    expect(resolveSwimlaneNodeWidth(208)).toBe(184);
    expect(resolveSwimlaneNodeWidth(SWIMLANE_MAX_COLUMN_WIDTH)).toBe(SWIMLANE_NODE_MAX_WIDTH);
    expect(swimlaneNodeLeft(0, 208, 184)).toBe(12);
  });

  it('节点高度随泳道高度放大，并夹在上下限之间', () => {
    expect(resolveSwimlaneNodeHeight(SWIMLANE_MIN_LANE_HEIGHT)).toBe(SWIMLANE_NODE_HEIGHT);
    expect(resolveSwimlaneNodeHeight(160)).toBe(128);
    expect(resolveSwimlaneNodeHeight(SWIMLANE_MAX_LANE_HEIGHT)).toBe(SWIMLANE_NODE_MAX_HEIGHT);
  });
});

describe('formatSwimlaneTimeLabel', () => {
  it('同日显示 HH:MM，跨日补 MM-DD，无效时间为 —', () => {
    const morning = new Date(2026, 8, 16, 9, 5, 0).getTime();
    const evening = new Date(2026, 8, 16, 21, 30, 0).getTime();
    const nextDay = new Date(2026, 8, 17, 1, 2, 0).getTime();

    expect(formatSwimlaneTimeLabel(morning, morning)).toBe('09:05');
    expect(formatSwimlaneTimeLabel(evening, morning)).toBe('21:30');
    expect(formatSwimlaneTimeLabel(nextDay, morning)).toBe('09-17 01:02');
    expect(formatSwimlaneTimeLabel(0, morning)).toBe('—');
  });

  it('与前一列同一分钟内显示相对增量，超过一小时回落到绝对时间', () => {
    const base = new Date(2026, 8, 16, 8, 41, 0).getTime();

    expect(formatSwimlaneTimeLabel(base + 12_000, base, base)).toBe('+12s');
    expect(formatSwimlaneTimeLabel(base + 180_000, base, base)).toBe('+3m');
    expect(formatSwimlaneTimeLabel(base + 2 * 60 * 60 * 1000, base, base)).toBe('10:41');
  });
});
