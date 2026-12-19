import type { TaskPoolItemView } from '@openAwork/web-client';
import { describe, expect, it } from 'vitest';
import {
  filterTaskPoolItems,
  taskPoolItemKey,
  taskPoolKindLabel,
  taskPoolStatusLabel,
} from './task-pool-model.js';

function makeItem(overrides: Partial<TaskPoolItemView> = {}): TaskPoolItemView {
  return {
    dependsOn: [],
    id: 'h-1',
    kind: 'handoff',
    ownedPaths: [],
    parentSessionId: null,
    rawStatus: 'running',
    sessionId: null,
    status: 'running',
    title: '实现任务池',
    updatedAt: '2026-12-15T10:00:00.000Z',
    updatedAtMs: 1_797_000_000_000,
    ...overrides,
  };
}

describe('task-pool-model', () => {
  it('标签映射', () => {
    expect(taskPoolKindLabel('handoff')).toBe('交接');
    expect(taskPoolKindLabel('dispatch')).toBe('派工单');
    expect(taskPoolStatusLabel('blocked')).toBe('受阻');
    expect(taskPoolItemKey(makeItem())).toBe('handoff:h-1');
    expect(taskPoolItemKey({ id: 'h-1', kind: 'dispatch' })).toBe('dispatch:h-1');
  });

  it('按标题 / ID / 路径过滤，忽略大小写', () => {
    const items = [
      makeItem(),
      makeItem({ id: 'd-1', kind: 'dispatch', ownedPaths: ['src/TaskPool.ts'], title: '文档分析' }),
    ];
    expect(filterTaskPoolItems(items, '').map((item) => item.id)).toEqual(['h-1', 'd-1']);
    expect(filterTaskPoolItems(items, '任务池').map((item) => item.id)).toEqual(['h-1']);
    expect(filterTaskPoolItems(items, 'D-1').map((item) => item.id)).toEqual(['d-1']);
    expect(filterTaskPoolItems(items, 'taskpool').map((item) => item.id)).toEqual(['d-1']);
    expect(filterTaskPoolItems(items, 'missing')).toEqual([]);
  });
});
