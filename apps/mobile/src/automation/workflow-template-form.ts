import type {
  CreateWorkflowTemplateInput,
  UpdateWorkflowTemplateInput,
  WorkflowEdgeRecord,
  WorkflowNodeRecord,
  WorkflowTemplateRecord,
} from '@openAwork/web-client';

export type WorkflowTemplateCategory = 'team-playbook' | 'general';

export const WORKFLOW_TEMPLATE_CATEGORY_OPTIONS: ReadonlyArray<{
  label: string;
  value: WorkflowTemplateCategory;
}> = [
  { label: '团队工作流', value: 'team-playbook' },
  { label: '通用工作流', value: 'general' },
];

export const WORKFLOW_TEMPLATE_LIMITS = {
  descriptionMax: 500,
  maxSteps: 20,
  nameMax: 80,
  nodeLabelMax: 120,
  stepLabelMax: 80,
} as const;

export interface WorkflowTemplateStepDraft {
  id: string;
  label: string;
}

export interface MobileWorkflowTemplateDraft {
  category: WorkflowTemplateCategory;
  description: string;
  name: string;
  steps: WorkflowTemplateStepDraft[];
}

export type WorkflowTemplateGraphIssue =
  | 'empty-graph'
  | 'duplicate-node-id'
  | 'invalid-edge'
  | 'duplicate-edge-id'
  | 'duplicate-edge'
  | 'self-loop'
  | 'branch'
  | 'merge'
  | 'cycle'
  | 'no-root'
  | 'multiple-roots'
  | 'no-terminal'
  | 'multiple-terminals'
  | 'isolated-node'
  | 'disconnected'
  | 'misplaced-start'
  | 'misplaced-end';

export interface WorkflowTemplateGraphSummary {
  linear: boolean;
  nodeCount: number;
  edgeCount: number;
  rootCount: number;
  terminalCount: number;
  branchCount: number;
  mergeCount: number;
  isolatedNodeCount: number;
  duplicateEdgeCount: number;
  invalidEdgeCount: number;
  hasCycle: boolean;
  issues: WorkflowTemplateGraphIssue[];
}

interface WorkflowTemplateGraphAnalysis {
  orderedNodes: WorkflowNodeRecord[] | null;
  summary: WorkflowTemplateGraphSummary;
}

/**
 * 检查模板图结构并给出线性/非线性判定与摘要。
 *
 * 只有「单个根节点 → 每个节点最多一条入边/出边 → 单个终止节点 → 一条路径覆盖全部节点」
 * 才算线性链；分支、汇合、多根、孤立节点、环路、自环、重复边与悬空端点都视为复杂图。
 */
function analyzeWorkflowTemplateGraph(
  nodes: readonly WorkflowNodeRecord[],
  edges: readonly WorkflowEdgeRecord[],
): WorkflowTemplateGraphAnalysis {
  const nodeById = new Map<string, WorkflowNodeRecord>();
  let hasDuplicateNodeId = false;
  for (const node of nodes) {
    if (nodeById.has(node.id)) {
      hasDuplicateNodeId = true;
    } else {
      nodeById.set(node.id, node);
    }
  }

  const inDegree = new Map<string, number>();
  const outDegree = new Map<string, number>();
  const outgoing = new Map<string, WorkflowEdgeRecord[]>();
  for (const id of nodeById.keys()) {
    inDegree.set(id, 0);
    outDegree.set(id, 0);
    outgoing.set(id, []);
  }

  const edgeIds = new Set<string>();
  const edgePairs = new Set<string>();
  let duplicateEdgeIdCount = 0;
  let duplicateEdgeCount = 0;
  let selfLoopCount = 0;
  let invalidEdgeCount = 0;

  for (const edge of edges) {
    if (edgeIds.has(edge.id)) {
      duplicateEdgeIdCount += 1;
    } else {
      edgeIds.add(edge.id);
    }
    if (!nodeById.has(edge.source) || !nodeById.has(edge.target)) {
      invalidEdgeCount += 1;
      continue;
    }
    const pairKey = `${edge.source}\u0000${edge.target}`;
    if (edgePairs.has(pairKey)) {
      duplicateEdgeCount += 1;
    } else {
      edgePairs.add(pairKey);
    }
    if (edge.source === edge.target) {
      selfLoopCount += 1;
    }
    outgoing.get(edge.source)?.push(edge);
    outDegree.set(edge.source, (outDegree.get(edge.source) ?? 0) + 1);
    inDegree.set(edge.target, (inDegree.get(edge.target) ?? 0) + 1);
  }

  const nodeIds = [...nodeById.keys()];
  const rootIds = nodeIds.filter((id) => (inDegree.get(id) ?? 0) === 0);
  const terminalIds = nodeIds.filter((id) => (outDegree.get(id) ?? 0) === 0);
  const branchCount = nodeIds.filter((id) => (outDegree.get(id) ?? 0) > 1).length;
  const mergeCount = nodeIds.filter((id) => (inDegree.get(id) ?? 0) > 1).length;
  const isolatedNodeCount =
    nodes.length > 1
      ? nodeIds.filter((id) => (inDegree.get(id) ?? 0) === 0 && (outDegree.get(id) ?? 0) === 0)
          .length
      : 0;

  // Kahn 拓扑排序检测环路：剩余未处理节点即位于环上或依赖环。
  const remainingInDegree = new Map(inDegree);
  const queue = [...rootIds];
  let processedCount = 0;
  while (queue.length > 0) {
    const id = queue.pop();
    if (id === undefined) break;
    processedCount += 1;
    for (const edge of outgoing.get(id) ?? []) {
      const nextInDegree = (remainingInDegree.get(edge.target) ?? 0) - 1;
      remainingInDegree.set(edge.target, nextInDegree);
      if (nextInDegree === 0) {
        queue.push(edge.target);
      }
    }
  }
  const hasCycle = nodeIds.length > 0 && processedCount < nodeIds.length;

  let unreachableNodeCount = 0;
  if (rootIds.length === 1) {
    const rootId = rootIds[0];
    if (rootId !== undefined) {
      const reached = new Set<string>();
      const stack = [rootId];
      while (stack.length > 0) {
        const id = stack.pop();
        if (id === undefined || reached.has(id)) continue;
        reached.add(id);
        for (const edge of outgoing.get(id) ?? []) {
          stack.push(edge.target);
        }
      }
      unreachableNodeCount = nodeIds.length - reached.size;
    }
  }

  const startTypedNodes = nodes.filter((node) => node.type === 'start');
  const endTypedNodes = nodes.filter((node) => node.type === 'end');
  const misplacedStart =
    startTypedNodes.length > 1 ||
    (startTypedNodes.length === 1 &&
      (rootIds.length !== 1 || rootIds[0] !== startTypedNodes[0]?.id));
  const misplacedEnd =
    endTypedNodes.length > 1 ||
    (endTypedNodes.length === 1 &&
      (terminalIds.length !== 1 || terminalIds[0] !== endTypedNodes[0]?.id));

  const issues: WorkflowTemplateGraphIssue[] = [];
  if (nodes.length === 0) issues.push('empty-graph');
  if (hasDuplicateNodeId) issues.push('duplicate-node-id');
  if (invalidEdgeCount > 0) issues.push('invalid-edge');
  if (duplicateEdgeIdCount > 0) issues.push('duplicate-edge-id');
  if (duplicateEdgeCount > 0) issues.push('duplicate-edge');
  if (selfLoopCount > 0) issues.push('self-loop');
  if (hasCycle) issues.push('cycle');
  if (branchCount > 0) issues.push('branch');
  if (mergeCount > 0) issues.push('merge');
  if (isolatedNodeCount > 0) issues.push('isolated-node');
  if (nodes.length > 0 && rootIds.length === 0) issues.push('no-root');
  if (rootIds.length > 1) issues.push('multiple-roots');
  if (nodes.length > 0 && terminalIds.length === 0) issues.push('no-terminal');
  if (terminalIds.length > 1) issues.push('multiple-terminals');
  if (unreachableNodeCount > 0) issues.push('disconnected');
  if (misplacedStart) issues.push('misplaced-start');
  if (misplacedEnd) issues.push('misplaced-end');

  let linear =
    nodes.length > 0 &&
    issues.length === 0 &&
    rootIds.length === 1 &&
    terminalIds.length === 1 &&
    !hasCycle;
  let orderedNodes: WorkflowNodeRecord[] | null = null;
  if (linear) {
    const ordered: WorkflowNodeRecord[] = [];
    const visited = new Set<string>();
    let currentId = rootIds[0];
    while (currentId !== undefined && !visited.has(currentId)) {
      visited.add(currentId);
      const node = nodeById.get(currentId);
      if (!node) break;
      ordered.push(node);
      const nextEdges = outgoing.get(currentId) ?? [];
      if (nextEdges.length !== 1) break;
      currentId = nextEdges[0]?.target;
    }
    if (ordered.length === nodeIds.length) {
      orderedNodes = ordered;
    } else {
      linear = false;
    }
  }

  return {
    orderedNodes,
    summary: {
      linear,
      nodeCount: nodes.length,
      edgeCount: edges.length,
      rootCount: rootIds.length,
      terminalCount: terminalIds.length,
      branchCount,
      mergeCount,
      isolatedNodeCount,
      duplicateEdgeCount,
      invalidEdgeCount,
      hasCycle,
      issues,
    },
  };
}

export function inspectWorkflowTemplateGraph(
  nodes: readonly WorkflowNodeRecord[],
  edges: readonly WorkflowEdgeRecord[],
): WorkflowTemplateGraphSummary {
  return analyzeWorkflowTemplateGraph(nodes, edges).summary;
}

export function isWorkflowTemplateGraphLinear(
  nodes: readonly WorkflowNodeRecord[],
  edges: readonly WorkflowEdgeRecord[],
): boolean {
  return analyzeWorkflowTemplateGraph(nodes, edges).summary.linear;
}

/** 线性模板按链路顺序返回步骤节点（跳过 start / end）；非线性模板返回 null。 */
export function extractLinearWorkflowTemplateStepNodes(
  nodes: readonly WorkflowNodeRecord[],
  edges: readonly WorkflowEdgeRecord[],
): WorkflowNodeRecord[] | null {
  const analysis = analyzeWorkflowTemplateGraph(nodes, edges);
  if (!analysis.summary.linear || analysis.orderedNodes === null) {
    return null;
  }
  return analysis.orderedNodes.filter((node) => node.type !== 'start' && node.type !== 'end');
}

export function createEmptyWorkflowTemplateDraft(): MobileWorkflowTemplateDraft {
  return {
    category: 'team-playbook',
    description: '',
    name: '',
    steps: [{ id: 'step-1', label: '' }],
  };
}

/** 把工作流模板记录回填成移动端编辑草稿。非线性模板不回填/压平步骤，只保留基本信息。 */
export function workflowTemplateDraftFromRecord(
  record: WorkflowTemplateRecord,
): MobileWorkflowTemplateDraft {
  const analysis = analyzeWorkflowTemplateGraph(record.nodes, record.edges);
  let steps: WorkflowTemplateStepDraft[];
  if (!analysis.summary.linear || analysis.orderedNodes === null) {
    steps = [];
  } else {
    const labels = analysis.orderedNodes
      .filter((node) => node.type !== 'start' && node.type !== 'end')
      .map((node) => node.label ?? '');
    steps =
      labels.length === 0
        ? [{ id: 'step-1', label: '' }]
        : labels.map((label, index) => ({ id: `step-${index + 1}`, label }));
  }
  return {
    category: record.category === 'team-playbook' ? 'team-playbook' : 'general',
    description: record.description ?? '',
    name: record.name,
    steps,
  };
}

function nextStepId(steps: WorkflowTemplateStepDraft[]): string {
  let max = 0;
  for (const step of steps) {
    const matched = /^step-(\d+)$/.exec(step.id);
    if (matched) {
      max = Math.max(max, Number(matched[1]));
    }
  }
  return `step-${max + 1}`;
}

export function addWorkflowTemplateStep(
  draft: MobileWorkflowTemplateDraft,
): MobileWorkflowTemplateDraft {
  if (draft.steps.length >= WORKFLOW_TEMPLATE_LIMITS.maxSteps) {
    return draft;
  }
  return {
    ...draft,
    steps: [...draft.steps, { id: nextStepId(draft.steps), label: '' }],
  };
}

export function removeWorkflowTemplateStep(
  draft: MobileWorkflowTemplateDraft,
  stepId: string,
): MobileWorkflowTemplateDraft {
  if (draft.steps.length <= 1) {
    return draft;
  }
  return {
    ...draft,
    steps: draft.steps.filter((step) => step.id !== stepId),
  };
}

export function updateWorkflowTemplateStep(
  draft: MobileWorkflowTemplateDraft,
  stepId: string,
  label: string,
): MobileWorkflowTemplateDraft {
  return {
    ...draft,
    steps: draft.steps.map((step) => (step.id === stepId ? { ...step, label } : step)),
  };
}

export type WorkflowNodeLabelSanitizeResult =
  { ok: true; label: string } | { ok: false; error: string };

/** 校验并裁剪复杂模板节点标签；节点标签不能为空且不超过上限。 */
export function sanitizeWorkflowNodeLabelEdit(raw: string): WorkflowNodeLabelSanitizeResult {
  const label = raw.trim();
  if (label.length === 0) {
    return { ok: false, error: '请填写节点标签。' };
  }
  if (label.length > WORKFLOW_TEMPLATE_LIMITS.nodeLabelMax) {
    return {
      ok: false,
      error: `节点标签不能超过 ${WORKFLOW_TEMPLATE_LIMITS.nodeLabelMax} 个字符。`,
    };
  }
  return { ok: true, label };
}

/**
 * 把按节点 id 记录的标签修改应用到原始节点数组。
 *
 * - 只替换 `label`，其余字段（id / type / x / y 及桌面端附加字段）与节点顺序保持原样。
 * - 未命中修改的节点保持原对象引用；不修改传入的节点或 edits。
 * - 任一标签为空或超长时抛出与 `sanitizeWorkflowNodeLabelEdit` 一致的可读错误。
 */
export function applyWorkflowNodeLabelEdits(
  nodes: readonly WorkflowNodeRecord[],
  labelEdits: ReadonlyMap<string, string>,
): WorkflowNodeRecord[] {
  const sanitizedLabels = new Map<string, string>();
  for (const [nodeId, rawLabel] of labelEdits) {
    const result = sanitizeWorkflowNodeLabelEdit(rawLabel);
    if (!result.ok) {
      throw new Error(result.error);
    }
    sanitizedLabels.set(nodeId, result.label);
  }
  return nodes.map((node) => {
    const nextLabel = sanitizedLabels.get(node.id);
    if (nextLabel === undefined || nextLabel === node.label) {
      return node;
    }
    return { ...node, label: nextLabel };
  });
}

function validateWorkflowTemplateBasics(draft: MobileWorkflowTemplateDraft): string | null {
  const name = draft.name.trim();
  if (name.length === 0) {
    return '请填写模板名称。';
  }
  if (name.length > WORKFLOW_TEMPLATE_LIMITS.nameMax) {
    return `模板名称不能超过 ${WORKFLOW_TEMPLATE_LIMITS.nameMax} 个字符。`;
  }
  if (draft.description.trim().length > WORKFLOW_TEMPLATE_LIMITS.descriptionMax) {
    return `模板描述不能超过 ${WORKFLOW_TEMPLATE_LIMITS.descriptionMax} 个字符。`;
  }
  return null;
}

export function validateWorkflowTemplateDraft(draft: MobileWorkflowTemplateDraft): string | null {
  const basicError = validateWorkflowTemplateBasics(draft);
  if (basicError) {
    return basicError;
  }
  if (draft.steps.length === 0) {
    return '至少添加一个步骤。';
  }
  if (draft.steps.length > WORKFLOW_TEMPLATE_LIMITS.maxSteps) {
    return `步骤不能超过 ${WORKFLOW_TEMPLATE_LIMITS.maxSteps} 个。`;
  }
  for (const [index, step] of draft.steps.entries()) {
    const label = step.label.trim();
    if (label.length === 0) {
      return `请填写第 ${index + 1} 个步骤的名称。`;
    }
    if (label.length > WORKFLOW_TEMPLATE_LIMITS.stepLabelMax) {
      return `第 ${index + 1} 个步骤名称不能超过 ${WORKFLOW_TEMPLATE_LIMITS.stepLabelMax} 个字符。`;
    }
  }
  return null;
}

/**
 * 把移动端线性步骤转换成开始 → prompt 步骤 → 结束的节点与边。
 * 节点坐标沿用桌面工作流画布的横向布局，方便桌面端继续编辑。
 */
function buildWorkflowTemplateGraph(stepLabels: readonly string[]): {
  nodes: WorkflowNodeRecord[];
  edges: WorkflowEdgeRecord[];
} {
  const stepNodes: WorkflowNodeRecord[] = stepLabels.map((label, index) => ({
    id: `node-step-${index + 1}`,
    label,
    type: 'prompt',
    x: 220 + index * 180,
    y: 40,
  }));
  const nodes: WorkflowNodeRecord[] = [
    { id: 'node-start', label: '开始', type: 'start', x: 40, y: 40 },
    ...stepNodes,
    { id: 'node-end', label: '结束', type: 'end', x: 220 + stepLabels.length * 180, y: 40 },
  ];

  const chain = ['node-start', ...stepNodes.map((node) => node.id), 'node-end'];
  const edges: WorkflowEdgeRecord[] = chain.slice(0, -1).map((source, index) => {
    const target = chain[index + 1]!;
    return { id: `edge-${source}-${target}`, source, target };
  });
  return { nodes, edges };
}

export function buildCreateWorkflowTemplateInput(
  draft: MobileWorkflowTemplateDraft,
): CreateWorkflowTemplateInput {
  const error = validateWorkflowTemplateDraft(draft);
  if (error) {
    throw new Error(error);
  }

  const name = draft.name.trim();
  const description = draft.description.trim();
  const stepLabels = draft.steps.map((step) => step.label.trim());
  const { nodes, edges } = buildWorkflowTemplateGraph(stepLabels);

  return {
    category: draft.category,
    ...(description.length > 0 ? { description } : {}),
    edges,
    name,
    nodes,
  };
}

/**
 * 构建复杂（非线性）模板的更新载荷。
 *
 * - 仅提交名称 / 描述与可选的节点标签修改。
 * - 没有实际标签变化时，不发送 nodes / edges / metadata：网关
 *   `PATCH /workflows/templates/:id` 对缺省字段保留原值，因此节点、连线、metadata
 *   与分类都会原样保留，不会把分支 / 合并 / 环路结构压平成链。
 * - 有标签变化时，发送按原顺序构造的 nodes（只替换被编辑的 label，保留 id / type / x / y
 *   等全部字段）与原始 edges；metadata 仍不发送，由网关原样保留（避免 PATCH schema 丢弃
 *   桌面端未知 metadata 字段）。
 */
export function buildComplexWorkflowTemplateUpdateInput(
  draft: MobileWorkflowTemplateDraft,
  record: Pick<WorkflowTemplateRecord, 'nodes' | 'edges'>,
  labelEdits?: ReadonlyMap<string, string>,
): UpdateWorkflowTemplateInput {
  const error = validateWorkflowTemplateBasics(draft);
  if (error) {
    throw new Error(error);
  }
  const name = draft.name.trim();
  const description = draft.description.trim();
  if (labelEdits === undefined || labelEdits.size === 0) {
    return { description, name };
  }
  const updatedNodes = applyWorkflowNodeLabelEdits(record.nodes, labelEdits);
  const labelsChanged = updatedNodes.some(
    (node, index) => node.label !== record.nodes[index]?.label,
  );
  if (!labelsChanged) {
    return { description, name };
  }
  return {
    description,
    edges: record.edges,
    name,
    nodes: updatedNodes,
  };
}

/**
 * 构建 `PATCH /workflows/templates/:id` 的更新载荷。
 *
 * - 线性模板：重新生成线性节点与边（移动端只支持线性步骤编辑），并保留原模板
 *   metadata（团队分配 / 角色绑定等桌面端配置）。
 * - 非线性 / 复杂模板：只提交可安全编辑的 name / description / 节点标签修改，不
 *   重建图结构。未修改标签时省略 nodes / edges / metadata；修改标签时发送原顺序的
 *   nodes 与原始 edges，metadata 仍省略由网关保留。
 * - 分类不在 PATCH 契约中，由网关保持原值。
 * - `labelEdits` 仅对复杂模板生效；线性模板仍按步骤重建节点与边。
 */
export function buildUpdateWorkflowTemplateInput(
  draft: MobileWorkflowTemplateDraft,
  record: Pick<WorkflowTemplateRecord, 'metadata' | 'nodes' | 'edges'>,
  labelEdits?: ReadonlyMap<string, string>,
): UpdateWorkflowTemplateInput {
  const summary = inspectWorkflowTemplateGraph(record.nodes, record.edges);
  if (!summary.linear) {
    return buildComplexWorkflowTemplateUpdateInput(draft, record, labelEdits);
  }

  const error = validateWorkflowTemplateDraft(draft);
  if (error) {
    throw new Error(error);
  }

  const name = draft.name.trim();
  const description = draft.description.trim();
  const stepLabels = draft.steps.map((step) => step.label.trim());
  const { nodes, edges } = buildWorkflowTemplateGraph(stepLabels);

  return {
    description,
    edges,
    ...(record.metadata !== undefined ? { metadata: record.metadata } : {}),
    name,
    nodes,
  };
}
