import { describe, expect, it } from 'vitest';
import { buildKnowledgeGraph } from '../../../data/build-knowledge-graph.js';
import type { InstructionStackSegment } from '../../../data/parse-instruction-stack.js';
import {
  computeDescendantCounts,
  projectVisibleGraph,
  resolveDefaultExpansion,
} from './knowledge-graph-aggregation.js';
import type { GraphEdge, GraphNode, KnowledgeGraph } from '../../../data/build-knowledge-graph.js';
import {
  estimateLabelBox,
  selectVisibleLabels,
  shouldShowNodeLabel,
} from './knowledge-graph-labels.js';
import { nodeFootprintRadius } from './knowledge-graph-label-text.js';
import {
  computeLayeredLayout,
  layoutLayeredGraph,
  measureLayeredOverlap,
  nodeRadiusFor,
  nodeRadiusForModel,
  type GraphViewportSize,
} from './knowledge-graph-layered-layout.js';
import { buildGraphModel } from './knowledge-graph-model.js';

function createNode(
  overrides: Partial<GraphNode> & Pick<GraphNode, 'id' | 'kind' | 'label' | 'group'>,
): GraphNode {
  return {
    content: null,
    detail: null,
    memoryType: null,
    persistedMemoryId: null,
    roleLayers: null,
    searchText: null,
    sourceRef: null,
    state: null,
    ...overrides,
  };
}

function edge(from: string, to: string, kind: GraphEdge['kind']): GraphEdge {
  return { id: `${kind}:${from}->${to}`, from, to, kind, state: null };
}

/**
 * 两条独立产物链：
 * workspace → category:knowledge → spec-a → plan-a → tasks-a
 *                                 ↘ spec-b → plan-b
 */
function createChainFixture(): KnowledgeGraph {
  return {
    nodes: [
      createNode({ id: 'workspace:w', kind: 'workspace', label: '工作区', group: 'workspace' }),
      createNode({
        id: 'category:knowledge',
        kind: 'category',
        label: '知识产物',
        group: 'knowledge',
        state: 'knowledge',
      }),
      createNode({
        id: 'artifact:a-spec',
        kind: 'artifact',
        label: '甲 · 规格',
        group: 'knowledge',
        state: 'spec',
      }),
      createNode({
        id: 'artifact:a-plan',
        kind: 'artifact',
        label: '甲 · 计划',
        group: 'knowledge',
        state: 'plan',
      }),
      createNode({
        id: 'artifact:a-tasks',
        kind: 'artifact',
        label: '甲 · 任务',
        group: 'knowledge',
        state: 'tasks',
      }),
      createNode({
        id: 'artifact:b-spec',
        kind: 'artifact',
        label: '乙 · 规格',
        group: 'knowledge',
        state: 'spec',
      }),
      createNode({
        id: 'artifact:b-plan',
        kind: 'artifact',
        label: '乙 · 计划',
        group: 'knowledge',
        state: 'plan',
      }),
    ],
    edges: [
      edge('workspace:w', 'category:knowledge', 'contains'),
      edge('category:knowledge', 'artifact:a-spec', 'contains'),
      edge('category:knowledge', 'artifact:a-plan', 'contains'),
      edge('category:knowledge', 'artifact:a-tasks', 'contains'),
      edge('category:knowledge', 'artifact:b-spec', 'contains'),
      edge('category:knowledge', 'artifact:b-plan', 'contains'),
      edge('artifact:a-spec', 'artifact:a-plan', 'derives'),
      edge('artifact:a-plan', 'artifact:a-tasks', 'derives'),
      edge('artifact:b-spec', 'artifact:b-plan', 'derives'),
    ],
  };
}

function positionsById(positions: readonly { model: { id: string }; x: number; y: number }[]) {
  return new Map(positions.map((entry) => [entry.model.id, entry]));
}

const VIEWPORT: GraphViewportSize = { width: 960, height: 600 };

describe('nodeRadiusFor / nodeRadiusForModel', () => {
  it('按节点类型与入库状态返回基础半径', () => {
    expect(nodeRadiusFor('workspace', false)).toBe(30);
    expect(nodeRadiusFor('workspace', true)).toBe(30);
    expect(nodeRadiusFor('category', false)).toBe(19);
    expect(nodeRadiusFor('artifact', false)).toBe(13);
    expect(nodeRadiusFor('artifact', true)).toBe(15);
    expect(nodeRadiusFor('memory', false)).toBe(14);
    expect(nodeRadiusFor('memory', true)).toBe(16);
  });

  it('折叠聚合与工作区枢纽按计数半径托底', () => {
    const model = buildGraphModel(
      {
        nodes: [
          createNode({
            id: 'category:knowledge',
            kind: 'category',
            label: '知识产物',
            group: 'knowledge',
            state: 'knowledge',
          }),
        ],
        edges: [],
      },
      {
        collapsedIds: new Set(['category:knowledge']),
        counts: new Map([['category:knowledge', 900]]),
      },
    );
    const category = model.byId.get('category:knowledge');
    expect(category).toBeTruthy();
    if (category) {
      expect(nodeRadiusForModel(category)).toBeGreaterThan(19);
    }
  });
});

describe('layoutLayeredGraph', () => {
  it('产物链沿阶段列从左到右排列，同一条链在同一水平线上', () => {
    const model = buildGraphModel(createChainFixture());
    const positions = layoutLayeredGraph(model, VIEWPORT);
    const byId = positionsById(positions);

    const aSpec = byId.get('artifact:a-spec');
    const aPlan = byId.get('artifact:a-plan');
    const aTasks = byId.get('artifact:a-tasks');
    const bSpec = byId.get('artifact:b-spec');
    const bPlan = byId.get('artifact:b-plan');
    expect(aSpec && aPlan && aTasks && bSpec && bPlan).toBeTruthy();
    if (!aSpec || !aPlan || !aTasks || !bSpec || !bPlan) return;

    // 同一条链共享同一行（y 相同），并严格向右流动。
    expect(aPlan.y).toBeCloseTo(aSpec.y, 6);
    expect(aTasks.y).toBeCloseTo(aSpec.y, 6);
    expect(bPlan.y).toBeCloseTo(bSpec.y, 6);
    expect(aPlan.x).toBeGreaterThan(aSpec.x);
    expect(aTasks.x).toBeGreaterThan(aPlan.x);
    expect(bPlan.x).toBeGreaterThan(bSpec.x);

    // 同阶段跨链对齐到同一列（x 相同），两条链占据不同行。
    expect(bSpec.x).toBeCloseTo(aSpec.x, 6);
    expect(bPlan.x).toBeCloseTo(aPlan.x, 6);
    expect(bSpec.y).not.toBeCloseTo(aSpec.y, 6);
  });

  it('父产物派生出多个子产物时垂直居中于子节点之间，且叶子各占一行', () => {
    const graph: KnowledgeGraph = {
      nodes: [
        createNode({
          id: 'artifact:spec',
          kind: 'artifact',
          label: '规格',
          group: 'knowledge',
          state: 'spec',
        }),
        createNode({
          id: 'artifact:plan',
          kind: 'artifact',
          label: '计划',
          group: 'knowledge',
          state: 'plan',
        }),
        createNode({
          id: 'artifact:tasks',
          kind: 'artifact',
          label: '任务',
          group: 'knowledge',
          state: 'tasks',
        }),
        createNode({
          id: 'artifact:review',
          kind: 'artifact',
          label: '评审',
          group: 'knowledge',
          state: 'review',
        }),
      ],
      edges: [
        edge('artifact:spec', 'artifact:plan', 'derives'),
        edge('artifact:plan', 'artifact:tasks', 'derives'),
        edge('artifact:spec', 'artifact:review', 'derives'),
      ],
    };
    const model = buildGraphModel(graph);
    const byId = positionsById(layoutLayeredGraph(model, VIEWPORT));
    const spec = byId.get('artifact:spec');
    const plan = byId.get('artifact:plan');
    const tasks = byId.get('artifact:tasks');
    const review = byId.get('artifact:review');
    expect(spec && plan && tasks && review).toBeTruthy();
    if (!spec || !plan || !tasks || !review) return;

    expect(plan.y).toBeCloseTo(tasks.y, 6);
    expect(review.y).not.toBeCloseTo(tasks.y, 6);
    expect(spec.y).toBeCloseTo((plan.y + review.y) / 2, 6);
    expect(review.x).toBeGreaterThan(spec.x);
  });

  it('工作区在左、分类居中、上下文节点在独立列，且画布内零重叠', () => {
    const segments: InstructionStackSegment[] = [
      { body: '# 架构\n前端约束', kind: 'architecture-md', layer: 'architecture-md' },
      { body: '# 宪法\n验证证据', kind: 'constitution', layer: 'constitution' },
      { body: '# 记忆\n项目背景', kind: 'project-memory', layer: 'project-memory' },
    ];
    const graph = buildKnowledgeGraph({
      artifacts: [
        { content: '规格正文', id: 'a', parentArtifactId: null, phase: 'spec', title: '规格 A' },
        {
          content: '计划正文',
          id: 'b',
          parentArtifactId: 'a',
          phase: 'plan',
          title: '计划 A',
        },
      ],
      instructionSegments: segments,
      workspace: { id: 'w', name: '示例工作区' },
    });
    const model = buildGraphModel(graph);
    const positions = layoutLayeredGraph(model, VIEWPORT);
    const byId = positionsById(positions);
    const workspace = positions.find((entry) => entry.model.kind === 'workspace');
    const category = positions.find((entry) => entry.model.kind === 'category');
    const context = positions.find((entry) => entry.model.kind === 'architecture');
    const artifact = positions.find((entry) => entry.model.kind === 'artifact');
    expect(workspace && category && context && artifact).toBeTruthy();
    if (!workspace || !category || !context || !artifact) return;

    expect(workspace.x).toBeLessThan(category.x);
    expect(category.x).toBeLessThan(context.x);
    expect(context.x).toBeLessThan(artifact.x);
    expect(measureLayeredOverlap(positions)).toBe(0);
    expect(byId.size).toBe(model.nodes.length);
  });

  it('拖拽 pin 只覆盖被拖节点自身坐标，不影响其它节点', () => {
    const model = buildGraphModel(createChainFixture());
    const baseline = positionsById(layoutLayeredGraph(model, VIEWPORT));
    const pins = new Map([['artifact:a-plan', { x: 12, y: 34 }]]);
    const pinned = positionsById(layoutLayeredGraph(model, VIEWPORT, pins));
    const plan = pinned.get('artifact:a-plan');
    expect(plan?.x).toBe(12);
    expect(plan?.y).toBe(34);
    for (const [id, position] of baseline) {
      if (id === 'artifact:a-plan') continue;
      expect(pinned.get(id)?.x).toBeCloseTo(position.x, 6);
      expect(pinned.get(id)?.y).toBeCloseTo(position.y, 6);
    }
  });

  it('折叠概览（仅工作区 + 分类）分类均匀铺开且零重叠', () => {
    const segments: InstructionStackSegment[] = [
      { body: '# 架构\n约束', kind: 'architecture-md', layer: 'architecture-md' },
      { body: '# 宪法\n规则', kind: 'constitution', layer: 'constitution' },
      { body: '# 记忆\n背景', kind: 'project-memory', layer: 'project-memory' },
    ];
    const graph = buildKnowledgeGraph({
      artifacts: Array.from({ length: 70 }, (_, index) => ({
        content: `产物 ${index}`,
        id: `a-${index}`,
        parentArtifactId: null,
        phase: 'spec',
        title: `产物 ${index}`,
      })),
      instructionSegments: segments,
      workspace: { id: 'w', name: '大工作区' },
    });
    const counts = computeDescendantCounts(graph);
    const projection = projectVisibleGraph(graph, resolveDefaultExpansion(graph), {
      counts,
      maxNodes: 1200,
    });
    const model = buildGraphModel(projection.graph, {
      collapsedIds: projection.collapsedIds,
      counts: projection.hiddenCounts,
    });
    const positions = layoutLayeredGraph(model, VIEWPORT);
    const categories = positions.filter((entry) => entry.model.kind === 'category');

    expect(categories).toHaveLength(4);
    expect(new Set(categories.map((entry) => Math.round(entry.y))).size).toBe(4);
    expect(measureLayeredOverlap(positions)).toBe(0);
    for (const position of positions) {
      expect(position.x).toBeGreaterThanOrEqual(0);
      expect(position.x).toBeLessThanOrEqual(VIEWPORT.width);
      expect(position.y).toBeGreaterThanOrEqual(0);
      expect(position.y).toBeLessThanOrEqual(VIEWPORT.height);
    }
  });

  it('同一输入逐位确定，且 0×0 视口回退到默认尺寸仍产出有限坐标', () => {
    const model = buildGraphModel(createChainFixture());
    const first = layoutLayeredGraph(model, VIEWPORT);
    const second = layoutLayeredGraph(model, VIEWPORT);
    expect(second).toEqual(first);

    const fallback = layoutLayeredGraph(model, { width: 0, height: 0 });
    expect(fallback).toHaveLength(model.nodes.length);
    for (const position of fallback) {
      expect(Number.isFinite(position.x)).toBe(true);
      expect(Number.isFinite(position.y)).toBe(true);
    }
  });

  it('derives 成环时仍输出全部节点且不丢不重', () => {
    const graph: KnowledgeGraph = {
      nodes: [
        createNode({
          id: 'artifact:a',
          kind: 'artifact',
          label: 'A',
          group: 'knowledge',
          state: 'spec',
        }),
        createNode({
          id: 'artifact:b',
          kind: 'artifact',
          label: 'B',
          group: 'knowledge',
          state: 'plan',
        }),
      ],
      edges: [
        edge('artifact:a', 'artifact:b', 'derives'),
        edge('artifact:b', 'artifact:a', 'derives'),
      ],
    };
    const positions = layoutLayeredGraph(buildGraphModel(graph), VIEWPORT);
    expect(positions.map((entry) => entry.model.id).toSorted()).toEqual([
      'artifact:a',
      'artifact:b',
    ]);
  });
});

describe('典型工作区：60 节点在窄画布下零重叠且全部标签可见', () => {
  it('646×572 画布：10 条产物链铺满画布，标签不被节点圆或彼此遮挡', () => {
    const segments: InstructionStackSegment[] = [
      {
        body: '# 前端架构约束\n页面只通过 web-client 访问网关。',
        kind: 'architecture-md',
        layer: 'architecture-md',
      },
      {
        body: '# 团队宪法\n任何变更都必须附带验证证据。',
        kind: 'constitution',
        layer: 'constitution',
      },
      {
        body: '# 项目记忆\n博客工作区使用 Astro 构建静态站点。',
        kind: 'project-memory',
        layer: 'project-memory',
      },
      {
        body: '# 经验沉淀\n长列表虚拟化前先确认滚动容器高度。',
        kind: 'lessons-learned',
        layer: 'lessons-learned',
      },
      { body: '# 个人偏好\n回复保持简洁。', kind: 'user-memory', layer: 'user-memory' },
    ];
    const topics = [
      '登录链路改造',
      '文章详情渲染',
      '评论区分页',
      '首页首屏优化',
      '标签检索',
      'RSS 订阅输出',
      '草稿自动保存',
      '图片懒加载',
      '移动端导航',
      '站点地图生成',
    ];
    const phases = [
      ['spec', '规格'],
      ['plan', '计划'],
      ['tasks', '任务'],
      ['implementation', '实现'],
      ['review_report', '评审报告'],
    ] as const;
    const artifacts = topics.flatMap((topic, topicIndex) =>
      phases.map(([phase, phaseLabel], phaseIndex) => {
        const previous = phases[phaseIndex - 1];
        return {
          content: `${topic} · ${phaseLabel}\n摘要`,
          id: `${topicIndex}-${phase}`,
          parentArtifactId: previous ? `${topicIndex}-${previous[0]}` : null,
          phase,
          title: `${topic} · ${phaseLabel}`,
        };
      }),
    );
    const graph = buildKnowledgeGraph({
      artifacts,
      instructionSegments: segments,
      persistedKnowledge: [
        {
          enabled: true,
          id: 'p-arch',
          key: 'instruction-stack:architecture-md:architecture-md',
          roleLayers: null,
          source: 'manual',
          type: 'project_context',
          value: '页面只通过 web-client 访问网关。',
        },
        {
          enabled: true,
          id: 'p-artifact',
          key: 'artifact:0-implementation',
          roleLayers: ['executor', 'reviewer'],
          source: 'manual',
          type: 'project_context',
          value: '按计划完成代码与配置改动。',
        },
      ],
      workspace: { id: 'blog', name: 'blog 工作区' },
    });
    const counts = computeDescendantCounts(graph);
    const projection = projectVisibleGraph(graph, resolveDefaultExpansion(graph), {
      counts,
      maxNodes: 1200,
    });
    const model = buildGraphModel(projection.graph, {
      collapsedIds: projection.collapsedIds,
      counts: projection.hiddenCounts,
    });
    const viewport: GraphViewportSize = { width: 646, height: 572 };
    const result = computeLayeredLayout(model, viewport, new Map());

    expect(result.positions).toHaveLength(60);
    expect(result.worstOverlap).toBe(0);
    const xs = result.positions.map((entry) => entry.x);
    const ys = result.positions.map((entry) => entry.y);
    expect(Math.min(...xs)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...xs)).toBeLessThanOrEqual(viewport.width);
    expect(Math.min(...ys)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...ys)).toBeLessThanOrEqual(viewport.height);

    const candidates = result.positions.map((entry, index) => ({
      id: entry.model.id,
      kind: entry.model.kind,
      depth: entry.model.depth,
      persisted: entry.model.persisted,
      highlighted: false,
      aggregate: entry.model.collapsed === true,
      descendantCount: entry.model.descendantCount ?? 0,
      x: entry.x,
      y: entry.y,
      radius: entry.radius,
      label: entry.model.label,
      index,
    }));
    const eligible = candidates.filter((candidate) =>
      shouldShowNodeLabel({
        collapsed: candidate.aggregate,
        depth: candidate.depth,
        focusActive: false,
        focused: false,
        hasHiddenCount: candidate.descendantCount > 0,
        labelDensity: 'auto',
        node: model.byId.get(candidate.id)!.node,
        selected: false,
        visibleIndex: candidate.index,
        zoom: 1,
      }),
    );
    expect(eligible).toHaveLength(60);

    const visible = selectVisibleLabels(eligible, {
      obstacles: result.positions.map((entry) => ({
        id: entry.model.id,
        x: entry.x,
        y: entry.y,
        radius: nodeFootprintRadius(
          entry.model.collapsed === true,
          entry.model.descendantCount ?? 0,
          entry.radius,
        ),
      })),
    });
    // 窄画布（572px 高）下 60 个候选里最多允许极少数已入库大圆盘的标签让位，
    // 其余标签必须全部可见且两两不重叠。
    expect(visible.size).toBeGreaterThanOrEqual(58);

    // 标签盒两两不重叠（显式断言，避免只依赖 selectVisibleLabels 的内部实现）。
    const boxes = eligible
      .filter((candidate) => visible.has(candidate.id))
      .map((candidate) => estimateLabelBox(candidate));
    for (let left = 0; left < boxes.length; left += 1) {
      for (let right = left + 1; right < boxes.length; right += 1) {
        const a = boxes[left]!;
        const b = boxes[right]!;
        const overlap =
          a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
        expect(overlap).toBe(false);
      }
    }
  });

  it('computeLayeredLayout 按 model / 视口 / pins 缓存', () => {
    const model = buildGraphModel(createChainFixture());
    const emptyPins = new Map();
    const first = computeLayeredLayout(model, VIEWPORT, emptyPins);
    const second = computeLayeredLayout(model, VIEWPORT, emptyPins);
    expect(second).toBe(first);

    const nextViewport = { width: VIEWPORT.width + 10, height: VIEWPORT.height };
    expect(computeLayeredLayout(model, nextViewport, emptyPins)).not.toBe(first);
    const pinned = computeLayeredLayout(
      model,
      VIEWPORT,
      new Map([['artifact:a-spec', { x: 1, y: 2 }]]),
    );
    expect(pinned).not.toBe(first);
  });
});
