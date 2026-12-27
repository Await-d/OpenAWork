// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { GraphNode, KnowledgeGraph } from '../../data/build-knowledge-graph.js';
import { WorkspaceKnowledgeMap } from './workspace-knowledge-map.js';
import { buildKnowledgeMapModel } from './workspace-knowledge-map-model.js';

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

function createGraph(): KnowledgeGraph {
  return {
    nodes: [
      createNode({
        id: 'workspace:w',
        kind: 'workspace',
        label: '博客工作区',
        group: 'workspace',
        detail: '团队长期上下文',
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
        id: 'category:knowledge',
        kind: 'category',
        label: '知识产物',
        group: 'knowledge',
        detail: '规格、计划、任务、实现和评审产物',
        state: 'knowledge',
      }),
      createNode({
        id: 'knowledge:mem',
        kind: 'memory',
        label: '项目记忆',
        group: 'memory',
        detail: '记录项目长期约定',
        memoryType: 'project_context',
        persistedMemoryId: 'mem-1',
        state: 'project-memory',
      }),
      createNode({
        id: 'artifact:spec',
        kind: 'artifact',
        label: '登录改造规格',
        group: 'knowledge',
        detail: '梳理登录链路与令牌刷新策略。',
        state: 'spec',
      }),
      createNode({
        id: 'artifact:plan',
        kind: 'artifact',
        label: '登录改造计划',
        group: 'knowledge',
        detail: '拆分前后端改造任务。',
        state: 'plan',
      }),
      createNode({
        id: 'artifact:impl',
        kind: 'artifact',
        label: '登录改造实现',
        group: 'knowledge',
        detail: '实现令牌刷新与登录态恢复。',
        persistedMemoryId: 'mem-2',
        state: 'implementation',
      }),
    ],
    edges: [
      {
        id: 'contains:w->memory',
        from: 'workspace:w',
        to: 'category:memory',
        kind: 'contains',
        state: null,
      },
      {
        id: 'contains:w->knowledge',
        from: 'workspace:w',
        to: 'category:knowledge',
        kind: 'contains',
        state: null,
      },
      {
        id: 'contains:memory->mem',
        from: 'category:memory',
        to: 'knowledge:mem',
        kind: 'contains',
        state: null,
      },
      {
        id: 'contains:knowledge->spec',
        from: 'category:knowledge',
        to: 'artifact:spec',
        kind: 'contains',
        state: null,
      },
      {
        id: 'contains:knowledge->plan',
        from: 'category:knowledge',
        to: 'artifact:plan',
        kind: 'contains',
        state: null,
      },
      {
        id: 'contains:knowledge->impl',
        from: 'category:knowledge',
        to: 'artifact:impl',
        kind: 'contains',
        state: null,
      },
      {
        id: 'derives:spec->plan',
        from: 'artifact:spec',
        to: 'artifact:plan',
        kind: 'derives',
        state: 'plan',
      },
      {
        id: 'derives:plan->impl',
        from: 'artifact:plan',
        to: 'artifact:impl',
        kind: 'derives',
        state: 'implementation',
      },
    ],
  };
}

afterEach(() => {
  cleanup();
});

describe('WorkspaceKnowledgeMap', () => {
  it('按分类渲染总览卡、工作区统计与派生缩进目录', () => {
    const model = buildKnowledgeMapModel(createGraph());
    render(
      <WorkspaceKnowledgeMap
        activeCategory={null}
        inspector={<div data-testid="inspector" />}
        model={model}
        selectedNodeId={null}
        onSelectCategory={vi.fn()}
        onSelectNode={vi.fn()}
      />,
    );

    expect(screen.getByRole('heading', { name: '博客工作区' })).toBeTruthy();
    expect(screen.getByText('4')).toBeTruthy();
    expect(screen.getByText('8')).toBeTruthy();
    expect(screen.getByRole('button', { name: /记忆与经验/ })).toBeTruthy();
    expect(within(screen.getByRole('button', { name: /知识产物/ })).getByText('3')).toBeTruthy();
    expect(screen.getByText('登录改造规格')).toBeTruthy();
    expect(screen.getByText('登录改造计划')).toBeTruthy();
    expect(screen.getByText('登录改造实现')).toBeTruthy();
    expect(screen.getByText('源自 登录改造计划')).toBeTruthy();
    expect(screen.getAllByText('派生 1 项')).toHaveLength(2);
    expect(screen.getByTestId('inspector')).toBeTruthy();
  });

  it('点击节点行与分类卡会回调选择', () => {
    const model = buildKnowledgeMapModel(createGraph());
    const onSelectNode = vi.fn();
    const onSelectCategory = vi.fn();
    render(
      <WorkspaceKnowledgeMap
        activeCategory={null}
        inspector={null}
        model={model}
        selectedNodeId={null}
        onSelectCategory={onSelectCategory}
        onSelectNode={onSelectNode}
      />,
    );

    fireEvent.click(screen.getByTitle('登录改造计划'));
    expect(onSelectNode).toHaveBeenCalledWith('artifact:plan');

    fireEvent.click(screen.getByRole('button', { name: /记忆与经验/ }));
    expect(onSelectCategory).toHaveBeenCalledWith('memory');
  });

  it('选中分类后只展示该分类，选中节点带按下态', () => {
    const model = buildKnowledgeMapModel(createGraph());
    render(
      <WorkspaceKnowledgeMap
        activeCategory="knowledge"
        inspector={null}
        model={model}
        selectedNodeId="artifact:spec"
        onSelectCategory={vi.fn()}
        onSelectNode={vi.fn()}
      />,
    );

    expect(screen.getByText('当前分类：知识产物')).toBeTruthy();
    expect(screen.queryByText('项目记忆')).toBeNull();
    expect(screen.getByTitle('登录改造规格').getAttribute('aria-pressed')).toBe('true');
  });

  it('分类下没有节点时展示可清除筛选的内联空态', () => {
    const model = buildKnowledgeMapModel(createGraph());
    const onSelectCategory = vi.fn();
    render(
      <WorkspaceKnowledgeMap
        activeCategory="governance"
        inspector={null}
        model={model}
        selectedNodeId={null}
        onSelectCategory={onSelectCategory}
        onSelectNode={vi.fn()}
      />,
    );

    expect(screen.getByText('当前分类下暂无匹配节点')).toBeTruthy();
    fireEvent.click(
      within(screen.getByRole('status')).getByRole('button', { name: '查看全部分类' }),
    );
    expect(onSelectCategory).toHaveBeenCalledWith(null);
  });
});
