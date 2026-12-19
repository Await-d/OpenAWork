import { describe, expect, it } from 'vitest';
import type { SessionTask } from '@openAwork/web-client';
import {
  buildAgentTaskForest,
  describeAgentTaskArtifactKind,
  describeAgentTaskPriority,
  filterAgentTaskForest,
  flattenAgentTaskDescendants,
  flattenAgentTaskForest,
  formatAgentTaskBytes,
  formatAgentTaskRelativeTime,
  isAgentTaskCancellable,
  matchesAgentTaskFilter,
  resolveAgentTaskProgress,
  summarizeAgentTaskForest,
  type AgentTaskItem,
} from './agent-task-model';

function task(overrides: Partial<SessionTask> & { id: string }): SessionTask {
  return {
    blockedBy: [],
    completedSubtaskCount: 0,
    createdAt: 1_000,
    depth: 0,
    priority: 'medium',
    readySubtaskCount: 0,
    status: 'pending',
    subtaskCount: 0,
    tags: [],
    title: overrides.id,
    unmetDependencyCount: 0,
    updatedAt: 1_000,
    ...overrides,
  };
}

function item(overrides: Partial<AgentTaskItem> & { id: string }): AgentTaskItem {
  return {
    assignedAgent: null,
    blockedBy: [],
    children: [],
    completedAt: null,
    completedSubtaskCount: 0,
    createdAt: 1_000,
    depth: 0,
    description: '',
    errorMessage: null,
    parentTaskId: null,
    priority: 'medium',
    readySubtaskCount: 0,
    result: null,
    sourceSessionId: 's-1',
    startedAt: null,
    status: 'pending',
    subtaskCount: 0,
    tags: [],
    taskSessionId: null,
    terminalReason: null,
    timeoutSource: null,
    title: overrides.id,
    unmetDependencyCount: 0,
    updatedAt: 1_000,
    ...overrides,
  };
}

describe('buildAgentTaskForest', () => {
  it('按 parentTaskId 建立层级并按运行态优先排序', () => {
    const forest = buildAgentTaskForest([
      {
        sourceSessionId: 's-parent',
        tasks: [
          task({ id: 'root-done', status: 'completed', updatedAt: 100 }),
          task({
            id: 'root-active',
            status: 'running',
            updatedAt: 200,
            subtaskCount: 2,
            completedSubtaskCount: 1,
          }),
          task({
            id: 'child-a',
            parentTaskId: 'root-active',
            status: 'completed',
            assignedAgent: 'coder',
            sessionId: 's-child-a',
          }),
          task({
            id: 'child-b',
            parentTaskId: 'root-active',
            status: 'running',
          }),
        ],
      },
    ]);

    expect(forest.map((node) => node.id)).toEqual(['root-active', 'root-done']);
    expect(forest[0]?.children.map((child) => child.id)).toEqual(['child-a', 'child-b']);
    expect(forest[0]?.children[0]).toMatchObject({
      depth: 1,
      assignedAgent: 'coder',
      taskSessionId: 's-child-a',
    });
  });

  it('同一任务跨多个会话重复返回时只保留一份', () => {
    const forest = buildAgentTaskForest([
      {
        sourceSessionId: 's-1',
        tasks: [task({ id: 'shared', title: '共享任务' })],
      },
      {
        sourceSessionId: 's-2',
        tasks: [task({ id: 'shared', title: '重复任务' }), task({ id: 'other' })],
      },
    ]);

    const flat = flattenAgentTaskForest(forest);
    expect(flat.map((node) => node.id)).toEqual(['shared', 'other']);
    expect(flat.find((node) => node.id === 'shared')?.sourceSessionId).toBe('s-1');
    expect(flat.find((node) => node.id === 'shared')?.title).toBe('共享任务');
  });

  it('父节点缺失或形成环时仍把节点提升为根且不死循环', () => {
    const orphan = buildAgentTaskForest([
      {
        sourceSessionId: 's-1',
        tasks: [task({ id: 'orphan', parentTaskId: 'missing-parent' })],
      },
    ]);
    expect(orphan.map((node) => node.id)).toEqual(['orphan']);
    expect(orphan[0]?.depth).toBe(0);

    const cyclic = buildAgentTaskForest([
      {
        sourceSessionId: 's-1',
        tasks: [
          task({ id: 'a', parentTaskId: 'b', status: 'running' }),
          task({ id: 'b', parentTaskId: 'a', status: 'running', updatedAt: 900 }),
        ],
      },
    ]);
    expect(
      flattenAgentTaskForest(cyclic)
        .map((node) => node.id)
        .sort(),
    ).toEqual(['a', 'b']);
  });

  it('跳过缺少 id 的条目并归一化缺省字段', () => {
    const forest = buildAgentTaskForest([
      {
        sourceSessionId: 's-1',
        tasks: [
          task({ id: '   ', title: '无效' }),
          task({
            id: 'valid',
            title: '  ',
            status: 'running',
            blockedBy: ['dep-1', '', 2 as never],
            tags: ['task-tool'],
            priority: 'high',
          }),
        ],
      },
    ]);
    expect(forest).toHaveLength(1);
    expect(forest[0]).toMatchObject({
      id: 'valid',
      title: '未命名任务',
      blockedBy: ['dep-1'],
      tags: ['task-tool'],
      priority: 'high',
    });
  });
});

describe('filterAgentTaskForest', () => {
  it('筛选进行中时保留有命中后代的分支并裁掉不相关子节点', () => {
    const forest = [
      item({
        id: 'done-root',
        status: 'completed',
        children: [
          item({ id: 'active-child', status: 'running', parentTaskId: 'done-root' }),
          item({ id: 'done-child', status: 'completed', parentTaskId: 'done-root' }),
        ],
      }),
      item({ id: 'done-leaf', status: 'completed' }),
    ];

    const filtered = filterAgentTaskForest(forest, 'active');
    expect(filtered.map((node) => node.id)).toEqual(['done-root']);
    expect(filtered[0]?.children.map((child) => child.id)).toEqual(['active-child']);
    expect(filterAgentTaskForest(forest, 'all')).toBe(forest);
  });

  it('失败筛选包含失败与取消，完成筛选只匹配 completed', () => {
    expect(matchesAgentTaskFilter('failed', 'failed')).toBe(true);
    expect(matchesAgentTaskFilter('cancelled', 'failed')).toBe(true);
    expect(matchesAgentTaskFilter('completed', 'done')).toBe(true);
    expect(matchesAgentTaskFilter('pending', 'active')).toBe(true);
    expect(matchesAgentTaskFilter('running', 'done')).toBe(false);
  });
});

describe('task progress and helpers', () => {
  it('计算子任务进度并夹在 0..total 之间', () => {
    expect(resolveAgentTaskProgress({ completedSubtaskCount: 2, subtaskCount: 3 })).toEqual({
      completed: 2,
      total: 3,
      percent: 67,
      label: '2 / 3',
    });
    expect(resolveAgentTaskProgress({ completedSubtaskCount: 9, subtaskCount: 3 })?.completed).toBe(
      3,
    );
    expect(resolveAgentTaskProgress({ completedSubtaskCount: 0, subtaskCount: 0 })).toBeNull();
  });

  it('汇总与展平包含所有后代', () => {
    const root = item({
      id: 'root',
      status: 'running',
      children: [
        item({ id: 'c1', status: 'completed', parentTaskId: 'root' }),
        item({ id: 'c2', status: 'failed', parentTaskId: 'root' }),
      ],
    });
    expect(flattenAgentTaskDescendants(root).map((node) => node.id)).toEqual(['c1', 'c2']);
    expect(summarizeAgentTaskForest([root])).toEqual({
      active: 1,
      completed: 1,
      failed: 1,
      total: 3,
    });
  });

  it('只允许 pending / running 任务被停止', () => {
    expect(isAgentTaskCancellable('pending')).toBe(true);
    expect(isAgentTaskCancellable('running')).toBe(true);
    expect(isAgentTaskCancellable('completed')).toBe(false);
    expect(isAgentTaskCancellable('failed')).toBe(false);
    expect(isAgentTaskCancellable('cancelled')).toBe(false);
  });

  it('格式化时间、字节、优先级与产物类型', () => {
    const now = 10_000_000;
    expect(formatAgentTaskRelativeTime(0, now)).toBe('');
    expect(formatAgentTaskRelativeTime(now - 5_000, now)).toBe('刚刚');
    expect(formatAgentTaskRelativeTime(now - 30_000, now)).toBe('30 秒前');
    expect(formatAgentTaskRelativeTime(now - 120_000, now)).toBe('2 分钟前');
    expect(formatAgentTaskRelativeTime(now - 7_200_000, now)).toBe('2 小时前');
    expect(formatAgentTaskBytes(0)).toBe('—');
    expect(formatAgentTaskBytes(2048)).toBe('2.0 KB');
    expect(describeAgentTaskPriority('high')).toBe('高优先级');
    expect(describeAgentTaskPriority('medium')).toBe('中优先级');
    expect(describeAgentTaskArtifactKind('image')).toBe('图片');
    expect(describeAgentTaskArtifactKind('code')).toBe('代码');
    expect(describeAgentTaskArtifactKind('file_created')).toBe('文件');
  });
});
