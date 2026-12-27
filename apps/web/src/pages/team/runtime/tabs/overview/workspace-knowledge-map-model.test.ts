import { describe, expect, it } from 'vitest';
import type { GraphEdge, GraphNode, KnowledgeGraph } from '../../data/build-knowledge-graph.js';
import {
  buildKnowledgeMapModel,
  filterGraphByPersisted,
  KNOWLEDGE_MAP_CATEGORY_ORDER,
} from './workspace-knowledge-map-model.js';

interface NodeOverrides {
  id: string;
  kind: GraphNode['kind'];
  label: string;
  group: GraphNode['group'];
  detail?: string | null;
  persistedMemoryId?: string | null;
  state?: string | null;
}

function createNode(overrides: NodeOverrides): GraphNode {
  return {
    id: overrides.id,
    kind: overrides.kind,
    label: overrides.label,
    group: overrides.group,
    content: null,
    detail: overrides.detail ?? null,
    memoryType: null,
    persistedMemoryId: overrides.persistedMemoryId ?? null,
    roleLayers: null,
    searchText: null,
    sourceRef: null,
    state: overrides.state ?? null,
  };
}

function derives(from: string, to: string): GraphEdge {
  return { id: `derives:${from}->${to}`, from, to, kind: 'derives', state: null };
}

function contains(from: string, to: string): GraphEdge {
  return { id: `contains:${from}->${to}`, from, to, kind: 'contains', state: null };
}

/**
 * workspace
 *  ├─ category:knowledge
 *  │   ├─ artifact:spec（规格）
 *  │   │   ├─ artifact:plan（计划）
 *  │   │   │   └─ artifact:tasks（任务）
 *  │   │   └─ artifact:review（评审）
 *  │   └─ artifact:loose（实现，无父级）
 *  └─ category:memory
 *      └─ knowledge:mem（项目记忆，已入库）
 */
function createFixture(): KnowledgeGraph {
  return {
    nodes: [
      createNode({ id: 'workspace:w', kind: 'workspace', label: '工作区', group: 'workspace' }),
      createNode({
        id: 'category:knowledge',
        kind: 'category',
        label: '知识产物',
        group: 'knowledge',
        detail: '规格、计划、任务、实现和评审产物',
        state: 'knowledge',
      }),
      createNode({
        id: 'category:memory',
        kind: 'category',
        label: '记忆与经验',
        group: 'memory',
        detail: '项目记忆、个人记忆和经验沉淀',
        state: 'memory',
      }),
      createNode({
        id: 'artifact:spec',
        kind: 'artifact',
        label: '登录改造规格',
        group: 'knowledge',
        state: 'spec',
      }),
      createNode({
        id: 'artifact:plan',
        kind: 'artifact',
        label: '登录改造计划',
        group: 'knowledge',
        state: 'plan',
      }),
      createNode({
        id: 'artifact:tasks',
        kind: 'artifact',
        label: '登录改造任务',
        group: 'knowledge',
        state: 'tasks',
      }),
      createNode({
        id: 'artifact:review',
        kind: 'artifact',
        label: '登录改造评审',
        group: 'knowledge',
        state: 'review',
      }),
      createNode({
        id: 'artifact:loose',
        kind: 'artifact',
        label: '独立实现产物',
        group: 'knowledge',
        state: 'implementation',
      }),
      createNode({
        id: 'knowledge:mem',
        kind: 'memory',
        label: '项目记忆',
        group: 'memory',
        persistedMemoryId: 'mem-1',
        state: 'project-memory',
      }),
    ],
    edges: [
      contains('workspace:w', 'category:knowledge'),
      contains('workspace:w', 'category:memory'),
      contains('category:knowledge', 'artifact:spec'),
      contains('category:knowledge', 'artifact:plan'),
      contains('category:knowledge', 'artifact:tasks'),
      contains('category:knowledge', 'artifact:review'),
      contains('category:knowledge', 'artifact:loose'),
      contains('category:memory', 'knowledge:mem'),
      derives('artifact:spec', 'artifact:plan'),
      derives('artifact:plan', 'artifact:tasks'),
      derives('artifact:spec', 'artifact:review'),
    ],
  };
}

describe('buildKnowledgeMapModel', () => {
  it('按固定分类顺序分组，并跳过没有内容节点的分类', () => {
    const model = buildKnowledgeMapModel(createFixture());

    expect(model.sections.map((section) => section.group)).toEqual(['memory', 'knowledge']);
    expect(model.sections.map((section) => section.group)).toEqual(
      KNOWLEDGE_MAP_CATEGORY_ORDER.filter((group) =>
        model.sections.some((section) => section.group === group),
      ),
    );
    expect(model.workspace?.label).toBe('工作区');
    expect(model.totalContentCount).toBe(6);
    expect(model.totalPersistedCount).toBe(1);
    expect(model.totalEdgeCount).toBe(11);
  });

  it('按 derives 关系展开产物派生树，并给出深度与可见子节点数', () => {
    const model = buildKnowledgeMapModel(createFixture());
    const knowledge = model.sections.find((section) => section.group === 'knowledge');

    expect(knowledge?.rows.map((row) => [row.node.id, row.depth])).toEqual([
      ['artifact:spec', 0],
      ['artifact:plan', 1],
      ['artifact:tasks', 2],
      ['artifact:review', 1],
      ['artifact:loose', 0],
    ]);
    expect(knowledge?.rows.map((row) => row.visibleChildCount)).toEqual([2, 1, 0, 0, 0]);
    expect(knowledge?.rows.find((row) => row.node.id === 'artifact:tasks')?.parentId).toBe(
      'artifact:plan',
    );
    expect(knowledge?.rows.find((row) => row.node.id === 'artifact:tasks')?.parentLabel).toBe(
      '登录改造计划',
    );
  });

  it('汇总节点级关联关系：父级来自上游，子级来自下游', () => {
    const model = buildKnowledgeMapModel(createFixture());

    expect(model.relationsByNode.get('artifact:spec')?.parents).toEqual([]);
    expect(model.relationsByNode.get('artifact:spec')?.children.map((node) => node.id)).toEqual([
      'artifact:plan',
      'artifact:review',
    ]);
    expect(model.relationsByNode.get('artifact:plan')?.parents.map((node) => node.id)).toEqual([
      'artifact:spec',
    ]);
    expect(model.relationsByNode.get('artifact:plan')?.children.map((node) => node.id)).toEqual([
      'artifact:tasks',
    ]);
    expect(model.relationsByNode.get('knowledge:mem')).toBeUndefined();
  });

  it('父节点被过滤时，子节点回到根级并保留完整图中的来源名称', () => {
    const full = createFixture();
    const filtered: KnowledgeGraph = {
      nodes: full.nodes.filter((node) =>
        ['workspace:w', 'category:knowledge', 'artifact:tasks'].includes(node.id),
      ),
      edges: full.edges.filter(
        (edge) =>
          ['workspace:w', 'category:knowledge', 'artifact:tasks'].includes(edge.from) &&
          ['workspace:w', 'category:knowledge', 'artifact:tasks'].includes(edge.to),
      ),
    };

    const model = buildKnowledgeMapModel(filtered, full);
    const knowledge = model.sections.find((section) => section.group === 'knowledge');

    expect(knowledge?.rows).toHaveLength(1);
    expect(knowledge?.rows[0]).toMatchObject({
      depth: 0,
      parentId: null,
      parentLabel: '登录改造计划',
      visibleChildCount: 0,
    });
    expect(model.relationsByNode.size).toBe(0);
  });

  it('存在环时不会死循环，剩余节点按根级兜底输出', () => {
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
      edges: [derives('artifact:a', 'artifact:b'), derives('artifact:b', 'artifact:a')],
    };

    const model = buildKnowledgeMapModel(graph);
    const knowledge = model.sections.find((section) => section.group === 'knowledge');

    expect(knowledge?.rows.map((row) => row.node.id)).toEqual(['artifact:a', 'artifact:b']);
    expect(knowledge?.rows.map((row) => row.depth)).toEqual([0, 1]);
  });
});

describe('filterGraphByPersisted', () => {
  it('只保留已入库内容节点及其分类骨架与两端都保留的边', () => {
    const filtered = filterGraphByPersisted(createFixture());

    expect(filtered.nodes.map((node) => node.id)).toEqual([
      'workspace:w',
      'category:knowledge',
      'category:memory',
      'knowledge:mem',
    ]);
    expect(filtered.edges.map((edge) => edge.id)).toEqual([
      'contains:workspace:w->category:knowledge',
      'contains:workspace:w->category:memory',
      'contains:category:memory->knowledge:mem',
    ]);
  });

  it('没有任何已入库节点时返回空图，交给无匹配视图提示', () => {
    const graph = createFixture();
    const withoutPersisted: KnowledgeGraph = {
      nodes: graph.nodes.map((node) => ({ ...node, persistedMemoryId: null })),
      edges: graph.edges,
    };

    expect(filterGraphByPersisted(withoutPersisted)).toEqual({ nodes: [], edges: [] });
  });
});
