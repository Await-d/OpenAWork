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

export function createEmptyWorkflowTemplateDraft(): MobileWorkflowTemplateDraft {
  return {
    category: 'team-playbook',
    description: '',
    name: '',
    steps: [{ id: 'step-1', label: '' }],
  };
}

/**
 * 从模板记录提取线性步骤：按边从 start 节点沿链路遍历，跳过 start / end；
 * 没有可遍历链路时回退到节点声明顺序。
 */
function extractWorkflowTemplateSteps(
  nodes: readonly WorkflowNodeRecord[],
  edges: readonly WorkflowEdgeRecord[],
): WorkflowTemplateStepDraft[] {
  const byId = new Map(nodes.map((node) => [node.id, node] as const));
  const outgoing = new Map<string, WorkflowEdgeRecord[]>();
  for (const edge of edges) {
    const list = outgoing.get(edge.source) ?? [];
    list.push(edge);
    outgoing.set(edge.source, list);
  }

  const targets = new Set(edges.map((edge) => edge.target));
  const startNode =
    nodes.find((node) => node.type === 'start') ??
    nodes.find((node) => node.id === 'node-start') ??
    nodes.find((node) => !targets.has(node.id));
  const labels: string[] = [];
  const visited = new Set<string>();
  let currentId: string | undefined = startNode?.id;
  let guard = 0;
  const guardLimit = nodes.length + edges.length + 4;
  while (currentId !== undefined && guard < guardLimit) {
    guard += 1;
    if (visited.has(currentId)) break;
    visited.add(currentId);
    const node = byId.get(currentId);
    if (node && node.type !== 'start' && node.type !== 'end') {
      labels.push(node.label ?? '');
    }
    const nextEdge = (outgoing.get(currentId) ?? []).find((edge) => !visited.has(edge.target));
    if (!nextEdge) break;
    currentId = nextEdge.target;
  }

  if (labels.length === 0) {
    for (const node of nodes) {
      if (node.type !== 'start' && node.type !== 'end') {
        labels.push(node.label ?? '');
      }
    }
  }

  if (labels.length === 0) {
    return [{ id: 'step-1', label: '' }];
  }
  return labels.map((label, index) => ({ id: `step-${index + 1}`, label }));
}

/** 把工作流模板记录回填成移动端线性编辑草稿。分类无法通过 PATCH 修改，仅用于回显。 */
export function workflowTemplateDraftFromRecord(
  record: WorkflowTemplateRecord,
): MobileWorkflowTemplateDraft {
  return {
    category: record.category === 'team-playbook' ? 'team-playbook' : 'general',
    description: record.description ?? '',
    name: record.name,
    steps: extractWorkflowTemplateSteps(record.nodes, record.edges),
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

export function validateWorkflowTemplateDraft(draft: MobileWorkflowTemplateDraft): string | null {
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
 * 构建 `PATCH /workflows/templates/:id` 的更新载荷。
 *
 * - 重新生成线性节点与边（移动端只支持线性步骤编辑）
 * - 保留原模板 metadata（团队分配 / 角色绑定等桌面端配置）
 * - 分类不在 PATCH 契约中，由网关保持原值
 */
export function buildUpdateWorkflowTemplateInput(
  draft: MobileWorkflowTemplateDraft,
  record: Pick<WorkflowTemplateRecord, 'metadata'>,
): UpdateWorkflowTemplateInput {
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
