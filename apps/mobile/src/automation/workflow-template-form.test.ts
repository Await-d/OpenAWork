import { describe, expect, it } from 'vitest';
import type {
  WorkflowEdgeRecord,
  WorkflowNodeRecord,
  WorkflowTemplateRecord,
} from '@openAwork/web-client';
import {
  addWorkflowTemplateStep,
  buildCreateWorkflowTemplateInput,
  buildUpdateWorkflowTemplateInput,
  createEmptyWorkflowTemplateDraft,
  extractLinearWorkflowTemplateStepNodes,
  inspectWorkflowTemplateGraph,
  isWorkflowTemplateGraphLinear,
  removeWorkflowTemplateStep,
  updateWorkflowTemplateStep,
  validateWorkflowTemplateDraft,
  workflowTemplateDraftFromRecord,
} from './workflow-template-form';

function node(
  id: string,
  type: WorkflowNodeRecord['type'] = 'prompt',
  label: string = id,
): WorkflowNodeRecord {
  return { id, label, type };
}

function edge(id: string, source: string, target: string): WorkflowEdgeRecord {
  return { id, source, target };
}

function branchingGraph(): { nodes: WorkflowNodeRecord[]; edges: WorkflowEdgeRecord[] } {
  return {
    nodes: [
      node('node-start', 'start', '开始'),
      node('a', 'prompt', '方案 A'),
      node('b', 'prompt', '方案 B'),
      node('node-end', 'end', '结束'),
    ],
    edges: [
      edge('e1', 'node-start', 'a'),
      edge('e2', 'node-start', 'b'),
      edge('e3', 'a', 'node-end'),
      edge('e4', 'b', 'node-end'),
    ],
  };
}

function templateRecord(overrides: Partial<WorkflowTemplateRecord> = {}): WorkflowTemplateRecord {
  return {
    id: 'tpl-1',
    name: '功能交付',
    description: '从调研到交付',
    category: 'team-playbook',
    metadata: {
      teamTemplate: {
        templateScale: 'medium',
        requiredRoles: ['leader', 'executor'],
      },
    },
    nodes: [
      { id: 'node-start', label: '开始', type: 'start', x: 0, y: 0 },
      { id: 'p2', label: '实现', type: 'prompt', x: 300, y: 0 },
      { id: 'p1', label: '调研', type: 'prompt', x: 150, y: 0 },
      { id: 'node-end', label: '结束', type: 'end', x: 450, y: 0 },
    ],
    edges: [
      { id: 'e1', source: 'node-start', target: 'p1' },
      { id: 'e2', source: 'p1', target: 'p2' },
      { id: 'e3', source: 'p2', target: 'node-end' },
    ],
    ...overrides,
  };
}

describe('workflow-template-form', () => {
  it('默认草稿包含一个空步骤并默认团队工作流分类', () => {
    const draft = createEmptyWorkflowTemplateDraft();
    expect(draft.category).toBe('team-playbook');
    expect(draft.steps).toEqual([{ id: 'step-1', label: '' }]);
  });

  it('增删步骤会维护稳定 id，且不允许删掉最后一个步骤', () => {
    let draft = createEmptyWorkflowTemplateDraft();
    draft = addWorkflowTemplateStep(draft);
    draft = addWorkflowTemplateStep(draft);
    expect(draft.steps.map((step) => step.id)).toEqual(['step-1', 'step-2', 'step-3']);

    draft = updateWorkflowTemplateStep(draft, 'step-2', '调研方案');
    expect(draft.steps[1]?.label).toBe('调研方案');

    draft = removeWorkflowTemplateStep(draft, 'step-3');
    expect(draft.steps.map((step) => step.id)).toEqual(['step-1', 'step-2']);

    draft = addWorkflowTemplateStep(draft);
    expect(draft.steps.map((step) => step.id)).toEqual(['step-1', 'step-2', 'step-3']);

    draft = removeWorkflowTemplateStep(draft, 'step-1');
    draft = removeWorkflowTemplateStep(draft, 'step-3');
    const last = removeWorkflowTemplateStep(draft, 'step-2');
    expect(last.steps.map((step) => step.id)).toEqual(['step-2']);
  });

  it('校验名称、描述、步骤数量与步骤名称', () => {
    const base = createEmptyWorkflowTemplateDraft();
    expect(validateWorkflowTemplateDraft(base)).toBe('请填写模板名称。');

    expect(
      validateWorkflowTemplateDraft({
        ...base,
        name: 'x'.repeat(81),
      }),
    ).toBe('模板名称不能超过 80 个字符。');

    expect(
      validateWorkflowTemplateDraft({
        ...base,
        name: '模板',
        description: 'x'.repeat(501),
      }),
    ).toBe('模板描述不能超过 500 个字符。');

    expect(
      validateWorkflowTemplateDraft({
        ...base,
        name: '模板',
      }),
    ).toBe('请填写第 1 个步骤的名称。');

    expect(
      validateWorkflowTemplateDraft({
        ...base,
        name: '模板',
        steps: [],
      }),
    ).toBe('至少添加一个步骤。');

    expect(
      validateWorkflowTemplateDraft({
        ...base,
        name: '模板',
        steps: Array.from({ length: 21 }, (_, index) => ({
          id: `step-${index + 1}`,
          label: `步骤 ${index + 1}`,
        })),
      }),
    ).toBe('步骤不能超过 20 个。');

    expect(
      validateWorkflowTemplateDraft({
        ...base,
        name: '模板',
        steps: [
          { id: 'step-1', label: '分析' },
          { id: 'step-2', label: 'x'.repeat(81) },
        ],
      }),
    ).toBe('第 2 个步骤名称不能超过 80 个字符。');
  });

  it('把线性步骤构建为开始 → prompt 步骤 → 结束的节点与边', () => {
    const input = buildCreateWorkflowTemplateInput({
      category: 'team-playbook',
      description: '  从调研到实现  ',
      name: '  功能交付  ',
      steps: [
        { id: 'step-1', label: ' 调研 ' },
        { id: 'step-2', label: ' 实现 ' },
      ],
    });

    expect(input.name).toBe('功能交付');
    expect(input.description).toBe('从调研到实现');
    expect(input.category).toBe('team-playbook');
    expect(input.nodes).toEqual([
      { id: 'node-start', label: '开始', type: 'start', x: 40, y: 40 },
      { id: 'node-step-1', label: '调研', type: 'prompt', x: 220, y: 40 },
      { id: 'node-step-2', label: '实现', type: 'prompt', x: 400, y: 40 },
      { id: 'node-end', label: '结束', type: 'end', x: 580, y: 40 },
    ]);
    expect(input.edges).toEqual([
      { id: 'edge-node-start-node-step-1', source: 'node-start', target: 'node-step-1' },
      { id: 'edge-node-step-1-node-step-2', source: 'node-step-1', target: 'node-step-2' },
      { id: 'edge-node-step-2-node-end', source: 'node-step-2', target: 'node-end' },
    ]);
  });

  it('描述为空时不提交 description，并支持通用分类', () => {
    const input = buildCreateWorkflowTemplateInput({
      category: 'general',
      description: '   ',
      name: '通用流程',
      steps: [{ id: 'step-1', label: '执行' }],
    });
    expect(input.category).toBe('general');
    expect(input.description).toBeUndefined();
  });

  it('草稿非法时构建会抛出可读错误', () => {
    expect(() =>
      buildCreateWorkflowTemplateInput({
        category: 'team-playbook',
        description: '',
        name: '模板',
        steps: [{ id: 'step-1', label: '' }],
      }),
    ).toThrow('请填写第 1 个步骤的名称。');
  });
});

describe('workflowTemplateDraftFromRecord', () => {
  it('按边链顺序回填名称、描述、分类与步骤', () => {
    expect(workflowTemplateDraftFromRecord(templateRecord())).toEqual({
      category: 'team-playbook',
      description: '从调研到交付',
      name: '功能交付',
      steps: [
        { id: 'step-1', label: '调研' },
        { id: 'step-2', label: '实现' },
      ],
    });
  });

  it('描述为 null 时显示空串，非团队分类映射为 general', () => {
    const record = templateRecord({
      category: 'general',
      description: null,
      nodes: [
        { id: 'node-start', label: '开始', type: 'start' },
        { id: 'node-end', label: '结束', type: 'end' },
      ],
      edges: [{ id: 'edge', source: 'node-start', target: 'node-end' }],
    });
    expect(workflowTemplateDraftFromRecord(record)).toMatchObject({
      category: 'general',
      description: '',
      steps: [{ id: 'step-1', label: '' }],
    });
  });
});

describe('工作流图结构检查', () => {
  it('单节点图与线性链识别为线性', () => {
    expect(isWorkflowTemplateGraphLinear([node('only')], [])).toBe(true);
    const singleSummary = inspectWorkflowTemplateGraph([node('only')], []);
    expect(singleSummary).toMatchObject({
      linear: true,
      nodeCount: 1,
      edgeCount: 0,
      rootCount: 1,
      terminalCount: 1,
      branchCount: 0,
      mergeCount: 0,
      isolatedNodeCount: 0,
      hasCycle: false,
      issues: [],
    });

    const record = templateRecord();
    expect(isWorkflowTemplateGraphLinear(record.nodes, record.edges)).toBe(true);
    expect(inspectWorkflowTemplateGraph(record.nodes, record.edges)).toMatchObject({
      linear: true,
      nodeCount: 4,
      edgeCount: 3,
      rootCount: 1,
      terminalCount: 1,
      branchCount: 0,
      mergeCount: 0,
      hasCycle: false,
      issues: [],
    });
  });

  it('分支与汇合图识别为非线性，并给出结构摘要', () => {
    const { nodes, edges } = branchingGraph();
    expect(isWorkflowTemplateGraphLinear(nodes, edges)).toBe(false);
    const summary = inspectWorkflowTemplateGraph(nodes, edges);
    expect(summary).toMatchObject({
      linear: false,
      nodeCount: 4,
      edgeCount: 4,
      rootCount: 1,
      terminalCount: 1,
      branchCount: 1,
      mergeCount: 1,
      hasCycle: false,
    });
    expect(summary.issues).toEqual(expect.arrayContaining(['branch', 'merge']));
  });

  it('汇合（多入边）与多根图识别为非线性', () => {
    const nodes = [node('left'), node('right'), node('joined')];
    const edges = [edge('m1', 'left', 'joined'), edge('m2', 'right', 'joined')];
    const summary = inspectWorkflowTemplateGraph(nodes, edges);
    expect(summary.linear).toBe(false);
    expect(summary.mergeCount).toBe(1);
    expect(summary.rootCount).toBe(2);
    expect(summary.issues).toEqual(expect.arrayContaining(['merge', 'multiple-roots']));
  });

  it('环路与自环识别为非线性', () => {
    const cycleNodes = [node('a'), node('b'), node('c')];
    const cycleEdges = [edge('c1', 'a', 'b'), edge('c2', 'b', 'c'), edge('c3', 'c', 'a')];
    const cycleSummary = inspectWorkflowTemplateGraph(cycleNodes, cycleEdges);
    expect(cycleSummary.linear).toBe(false);
    expect(cycleSummary.hasCycle).toBe(true);
    expect(cycleSummary.issues).toEqual(expect.arrayContaining(['cycle', 'no-root']));

    const selfSummary = inspectWorkflowTemplateGraph(
      [node('loop')],
      [edge('self', 'loop', 'loop')],
    );
    expect(selfSummary.linear).toBe(false);
    expect(selfSummary.hasCycle).toBe(true);
    expect(selfSummary.issues).toEqual(expect.arrayContaining(['self-loop', 'cycle']));
  });

  it('孤立节点与多根图识别为非线性', () => {
    const isolated = inspectWorkflowTemplateGraph(
      [node('left'), node('right'), node('left-end'), node('right-end')],
      [edge('e1', 'left', 'left-end'), edge('e2', 'right', 'right-end')],
    );
    expect(isolated.linear).toBe(false);
    expect(isolated.rootCount).toBe(2);
    expect(isolated.terminalCount).toBe(2);
    expect(isolated.issues).toEqual(
      expect.arrayContaining(['multiple-roots', 'multiple-terminals']),
    );

    const record = templateRecord();
    const withIsolated = inspectWorkflowTemplateGraph(
      [...record.nodes, node('lonely', 'prompt', '孤立节点')],
      record.edges,
    );
    expect(withIsolated.linear).toBe(false);
    expect(withIsolated.isolatedNodeCount).toBe(1);
    expect(withIsolated.rootCount).toBe(2);
    expect(withIsolated.issues).toEqual(
      expect.arrayContaining(['isolated-node', 'multiple-roots']),
    );
  });

  it('重复边与悬空边识别为非线性', () => {
    const duplicateSummary = inspectWorkflowTemplateGraph(
      [node('node-start', 'start', '开始'), node('node-end', 'end', '结束')],
      [edge('e1', 'node-start', 'node-end'), edge('e2', 'node-start', 'node-end')],
    );
    expect(duplicateSummary.linear).toBe(false);
    expect(duplicateSummary.duplicateEdgeCount).toBe(1);
    expect(duplicateSummary.issues).toEqual(expect.arrayContaining(['duplicate-edge']));

    const invalidSummary = inspectWorkflowTemplateGraph(
      [node('node-start', 'start', '开始'), node('node-end', 'end', '结束')],
      [edge('e1', 'node-start', 'node-end'), edge('e2', 'node-end', 'missing-node')],
    );
    expect(invalidSummary.linear).toBe(false);
    expect(invalidSummary.invalidEdgeCount).toBe(1);
    expect(invalidSummary.issues).toEqual(expect.arrayContaining(['invalid-edge']));
  });

  it('只有线性图按链路顺序提取步骤节点', () => {
    const record = templateRecord();
    expect(
      extractLinearWorkflowTemplateStepNodes(record.nodes, record.edges)?.map((item) => item.id),
    ).toEqual(['p1', 'p2']);

    const { nodes, edges } = branchingGraph();
    expect(extractLinearWorkflowTemplateStepNodes(nodes, edges)).toBeNull();
  });
});

describe('buildUpdateWorkflowTemplateInput', () => {
  it('重建线性节点与边，并保留原模板 metadata', () => {
    const record = templateRecord();
    const input = buildUpdateWorkflowTemplateInput(
      {
        category: 'team-playbook',
        description: '  更新后的描述  ',
        name: '  功能交付 v2  ',
        steps: [
          { id: 'step-1', label: ' 设计 ' },
          { id: 'step-2', label: ' 验收 ' },
        ],
      },
      record,
    );

    expect(input).toEqual({
      description: '更新后的描述',
      edges: [
        { id: 'edge-node-start-node-step-1', source: 'node-start', target: 'node-step-1' },
        { id: 'edge-node-step-1-node-step-2', source: 'node-step-1', target: 'node-step-2' },
        { id: 'edge-node-step-2-node-end', source: 'node-step-2', target: 'node-end' },
      ],
      metadata: record.metadata,
      name: '功能交付 v2',
      nodes: [
        { id: 'node-start', label: '开始', type: 'start', x: 40, y: 40 },
        { id: 'node-step-1', label: '设计', type: 'prompt', x: 220, y: 40 },
        { id: 'node-step-2', label: '验收', type: 'prompt', x: 400, y: 40 },
        { id: 'node-end', label: '结束', type: 'end', x: 580, y: 40 },
      ],
    });
    expect(input).not.toHaveProperty('category');
  });

  it('非线性模板不回填/压平步骤，只保留基本信息', () => {
    const { nodes, edges } = branchingGraph();
    const record = templateRecord({
      name: '分支流程',
      nodes,
      edges,
    });
    expect(workflowTemplateDraftFromRecord(record)).toEqual({
      category: 'team-playbook',
      description: '从调研到交付',
      name: '分支流程',
      steps: [],
    });
  });

  it('非线性模板只提交名称与描述，不重建 nodes/edges，保留原图结构与 metadata', () => {
    const { nodes, edges } = branchingGraph();
    const record = templateRecord({
      nodes,
      edges,
    });
    const input = buildUpdateWorkflowTemplateInput(
      {
        category: 'team-playbook',
        description: '  仅修改描述  ',
        name: '  分支流程 v2  ',
        steps: [],
      },
      record,
    );

    expect(input).toEqual({
      description: '仅修改描述',
      name: '分支流程 v2',
    });
    expect(input).not.toHaveProperty('nodes');
    expect(input).not.toHaveProperty('edges');
    expect(input).not.toHaveProperty('metadata');
    expect(input).not.toHaveProperty('category');
    expect(record.nodes).toEqual(nodes);
    expect(record.edges).toEqual(edges);
  });

  it('非线性模板仍校验名称与描述', () => {
    const { nodes, edges } = branchingGraph();
    const record = templateRecord({ nodes, edges });
    expect(() =>
      buildUpdateWorkflowTemplateInput(
        {
          category: 'general',
          description: '',
          name: '   ',
          steps: [],
        },
        record,
      ),
    ).toThrow('请填写模板名称。');
  });

  it('metadata 不存在时不携带该键，非法草稿抛错', () => {
    const record = templateRecord({ metadata: undefined });
    const input = buildUpdateWorkflowTemplateInput(
      {
        category: 'general',
        description: '',
        name: '模板',
        steps: [{ id: 'step-1', label: '执行' }],
      },
      record,
    );
    expect(input).not.toHaveProperty('metadata');
    expect(input.description).toBe('');
    expect(() =>
      buildUpdateWorkflowTemplateInput(
        {
          category: 'general',
          description: '',
          name: '模板',
          steps: [{ id: 'step-1', label: ' ' }],
        },
        record,
      ),
    ).toThrow('请填写第 1 个步骤的名称。');
  });
});
