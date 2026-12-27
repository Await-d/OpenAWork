/**
 * 知识全景 · 分组与派生树模型（纯函数）。
 *
 * 力导向图在节点较多时会挤成一团、标签不可读；全景视图改用「分类总览 + 派生目录」：
 *   - 四个知识分类各自成段，段内节点按 artifact 派生关系（derives）展开为树；
 *   - 搜索 / 仅已入库过滤后，若父节点被滤掉，子节点回到根级并用 `parentLabel` 保留来源；
 *   - 关联节点只统计当前可见图内的 derives 边，保证点击一定能定位到可见节点。
 */

import type {
  GraphNode,
  GraphNodeGroup,
  GraphNodeKind,
  KnowledgeGraph,
} from '../../data/build-knowledge-graph.js';

export type KnowledgeMapCategory = Exclude<GraphNodeGroup, 'workspace'>;

export const KNOWLEDGE_MAP_CATEGORY_ORDER: readonly KnowledgeMapCategory[] = [
  'architecture',
  'governance',
  'memory',
  'knowledge',
];

const CATEGORY_FALLBACK_META: Record<
  KnowledgeMapCategory,
  { readonly label: string; readonly description: string }
> = {
  architecture: { label: '架构上下文', description: '项目架构、边界和长期设计约束' },
  governance: { label: '团队规则', description: '团队宪法和执行约束' },
  memory: { label: '记忆与经验', description: '项目记忆、个人记忆和经验沉淀' },
  knowledge: { label: '知识产物', description: '规格、计划、任务、实现和评审产物' },
};

const PHASE_ORDER = [
  'spec',
  'plan',
  'tasks',
  'implementation',
  'patch',
  'review',
  'review_report',
] as const;

export function knowledgeMapCategoryLabel(category: KnowledgeMapCategory): string {
  return CATEGORY_FALLBACK_META[category].label;
}

export interface KnowledgeMapRelatedNode {
  readonly id: string;
  readonly label: string;
  readonly kind: GraphNodeKind;
  readonly phase: string | null;
  readonly persisted: boolean;
}

export interface KnowledgeMapRelations {
  readonly parents: readonly KnowledgeMapRelatedNode[];
  readonly children: readonly KnowledgeMapRelatedNode[];
}

export interface KnowledgeMapRow {
  readonly node: GraphNode;
  /** 在派生树中的缩进层级；根节点为 0。 */
  readonly depth: number;
  /** 可见父节点 id；父节点被过滤时为 null。 */
  readonly parentId: string | null;
  /** 完整图里的父节点名称，用于父节点被过滤后仍能说明「源自哪里」。 */
  readonly parentLabel: string | null;
  /** 当前可见图内的直接派生子节点数。 */
  readonly visibleChildCount: number;
}

export interface KnowledgeMapSection {
  readonly group: KnowledgeMapCategory;
  readonly label: string;
  readonly description: string;
  readonly categoryNodeId: string | null;
  readonly totalCount: number;
  readonly persistedCount: number;
  readonly rows: readonly KnowledgeMapRow[];
}

export interface KnowledgeMapModel {
  readonly workspace: GraphNode | null;
  readonly sections: readonly KnowledgeMapSection[];
  readonly totalContentCount: number;
  readonly totalPersistedCount: number;
  readonly totalEdgeCount: number;
  readonly relationsByNode: ReadonlyMap<string, KnowledgeMapRelations>;
}

function phaseRank(node: GraphNode): number {
  if (!node.state) {
    return PHASE_ORDER.length;
  }
  const index = PHASE_ORDER.indexOf(node.state as (typeof PHASE_ORDER)[number]);
  return index === -1 ? PHASE_ORDER.length : index;
}

function compareNodes(left: GraphNode, right: GraphNode): number {
  const phaseDiff = phaseRank(left) - phaseRank(right);
  if (phaseDiff !== 0) {
    return phaseDiff;
  }
  const labelDiff = left.label.localeCompare(right.label, 'zh-CN');
  if (labelDiff !== 0) {
    return labelDiff;
  }
  return left.id.localeCompare(right.id, 'zh-CN');
}

function toRelatedNode(node: GraphNode): KnowledgeMapRelatedNode {
  return {
    id: node.id,
    label: node.label,
    kind: node.kind,
    phase: node.kind === 'artifact' ? node.state : null,
    persisted: Boolean(node.persistedMemoryId),
  };
}

function addRelation(
  map: Map<string, { parents: KnowledgeMapRelatedNode[]; children: KnowledgeMapRelatedNode[] }>,
  nodeId: string,
): { parents: KnowledgeMapRelatedNode[]; children: KnowledgeMapRelatedNode[] } {
  const existing = map.get(nodeId);
  if (existing) {
    return existing;
  }
  const created = { parents: [], children: [] };
  map.set(nodeId, created);
  return created;
}

/** 完整图里的 derives 父节点索引：用于在父节点被过滤后仍给出「源自 X」。 */
function collectFullGraphParents(fullGraph: KnowledgeGraph): ReadonlyMap<string, GraphNode> {
  const fullNodeById = new Map(fullGraph.nodes.map((node) => [node.id, node]));
  const parentByChild = new Map<string, GraphNode>();
  for (const edge of fullGraph.edges) {
    if (edge.kind !== 'derives' || parentByChild.has(edge.to)) {
      continue;
    }
    const parent = fullNodeById.get(edge.from);
    if (parent) {
      parentByChild.set(edge.to, parent);
    }
  }
  return parentByChild;
}

function buildSectionRows(
  contentNodes: readonly GraphNode[],
  parentByChild: ReadonlyMap<string, GraphNode>,
  childrenByParent: ReadonlyMap<string, readonly GraphNode[]>,
  fullParentByChild: ReadonlyMap<string, GraphNode>,
): KnowledgeMapRow[] {
  const visibleIds = new Set(contentNodes.map((node) => node.id));
  const rows: KnowledgeMapRow[] = [];
  const visited = new Set<string>();

  const visit = (node: GraphNode, depth: number): void => {
    if (visited.has(node.id)) {
      return;
    }
    visited.add(node.id);
    const visibleParent = parentByChild.get(node.id) ?? null;
    const fullParent = visibleParent ?? fullParentByChild.get(node.id) ?? null;
    const visibleChildren = (childrenByParent.get(node.id) ?? []).filter((child) =>
      visibleIds.has(child.id),
    );
    rows.push({
      node,
      depth,
      parentId: visibleParent ? visibleParent.id : null,
      parentLabel: fullParent && fullParent.id !== node.id ? fullParent.label : null,
      visibleChildCount: visibleChildren.length,
    });
    for (const child of visibleChildren) {
      visit(child, depth + 1);
    }
  };

  const roots = contentNodes
    .filter((node) => {
      const parent = parentByChild.get(node.id);
      return !parent || !visibleIds.has(parent.id);
    })
    .toSorted(compareNodes);

  for (const root of roots) {
    visit(root, 0);
  }
  // 理论上的环会没有根：兜底把剩余节点按根级输出，避免静默丢节点。
  for (const node of contentNodes.toSorted(compareNodes)) {
    visit(node, 0);
  }

  return rows;
}

export function buildKnowledgeMapModel(
  graph: KnowledgeGraph,
  fullGraph: KnowledgeGraph = graph,
): KnowledgeMapModel {
  const nodeById = new Map(graph.nodes.map((node) => [node.id, node]));
  const fullParentByChild = collectFullGraphParents(fullGraph);
  const parentByChild = new Map<string, GraphNode>();
  const childrenByParent = new Map<string, GraphNode[]>();
  const relationsByNode = new Map<
    string,
    { parents: KnowledgeMapRelatedNode[]; children: KnowledgeMapRelatedNode[] }
  >();

  for (const edge of graph.edges) {
    if (edge.kind !== 'derives') {
      continue;
    }
    const from = nodeById.get(edge.from);
    const to = nodeById.get(edge.to);
    if (!from || !to) {
      continue;
    }
    if (!parentByChild.has(to.id)) {
      parentByChild.set(to.id, from);
    }
    const children = childrenByParent.get(from.id) ?? [];
    if (!children.some((child) => child.id === to.id)) {
      children.push(to);
      childrenByParent.set(from.id, children);
    }
    addRelation(relationsByNode, from.id).children.push(toRelatedNode(to));
    addRelation(relationsByNode, to.id).parents.push(toRelatedNode(from));
  }
  for (const children of childrenByParent.values()) {
    children.sort(compareNodes);
  }
  for (const relations of relationsByNode.values()) {
    relations.parents.sort((left, right) => left.label.localeCompare(right.label, 'zh-CN'));
    relations.children.sort((left, right) => left.label.localeCompare(right.label, 'zh-CN'));
  }

  const workspace = graph.nodes.find((node) => node.kind === 'workspace') ?? null;
  const sections: KnowledgeMapSection[] = [];

  for (const group of KNOWLEDGE_MAP_CATEGORY_ORDER) {
    const categoryNode =
      graph.nodes.find((node) => node.kind === 'category' && node.group === group) ?? null;
    const contentNodes = graph.nodes.filter(
      (node) => node.group === group && node.kind !== 'category' && node.kind !== 'workspace',
    );
    if (contentNodes.length === 0) {
      continue;
    }
    const fallback = CATEGORY_FALLBACK_META[group];
    sections.push({
      group,
      label: categoryNode?.label ?? fallback.label,
      description: categoryNode?.detail ?? fallback.description,
      categoryNodeId: categoryNode?.id ?? null,
      totalCount: contentNodes.length,
      persistedCount: contentNodes.filter((node) => Boolean(node.persistedMemoryId)).length,
      rows: buildSectionRows(contentNodes, parentByChild, childrenByParent, fullParentByChild),
    });
  }

  const totalContentCount = sections.reduce((sum, section) => sum + section.totalCount, 0);
  const totalPersistedCount = sections.reduce((sum, section) => sum + section.persistedCount, 0);

  return {
    workspace,
    sections,
    totalContentCount,
    totalPersistedCount,
    totalEdgeCount: graph.edges.length,
    relationsByNode,
  };
}

/** 仅已入库：保留工作区 / 分类骨架与已入库节点，以及两端都保留的边；无命中时返回空图。 */
export function filterGraphByPersisted(graph: KnowledgeGraph): KnowledgeGraph {
  const keepIds = new Set<string>();
  let hasPersistedContent = false;
  for (const node of graph.nodes) {
    if (node.kind === 'workspace' || node.kind === 'category') {
      keepIds.add(node.id);
      continue;
    }
    if (node.persistedMemoryId) {
      keepIds.add(node.id);
      hasPersistedContent = true;
    }
  }
  if (!hasPersistedContent) {
    return { nodes: [], edges: [] };
  }
  return {
    nodes: graph.nodes.filter((node) => keepIds.has(node.id)),
    edges: graph.edges.filter((edge) => keepIds.has(edge.from) && keepIds.has(edge.to)),
  };
}
