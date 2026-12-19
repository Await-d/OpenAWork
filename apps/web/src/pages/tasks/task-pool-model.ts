import type { TaskPoolItemView, TaskPoolKind, TaskPoolStatusBucket } from '@openAwork/web-client';

export const TASK_POOL_KIND_OPTIONS: readonly TaskPoolKind[] = ['handoff', 'dispatch', 'subagent'];

export const TASK_POOL_STATUS_OPTIONS: readonly TaskPoolStatusBucket[] = [
  'running',
  'pending',
  'blocked',
  'completed',
  'failed',
  'cancelled',
];

export const TASK_POOL_KIND_LABELS: Record<TaskPoolKind, string> = {
  dispatch: '派工单',
  handoff: '交接',
  subagent: '子代理',
};

export const TASK_POOL_STATUS_LABELS: Record<TaskPoolStatusBucket, string> = {
  blocked: '受阻',
  cancelled: '已取消',
  completed: '已完成',
  failed: '失败',
  pending: '待处理',
  running: '进行中',
};

export function taskPoolItemKey(item: Pick<TaskPoolItemView, 'id' | 'kind'>): string {
  return `${item.kind}:${item.id}`;
}

export function taskPoolKindLabel(kind: TaskPoolKind): string {
  return TASK_POOL_KIND_LABELS[kind];
}

export function taskPoolStatusLabel(status: TaskPoolStatusBucket): string {
  return TASK_POOL_STATUS_LABELS[status];
}

/**
 * 客户端搜索：按标题 / id / ownedPaths 做不区分大小写的子串匹配。
 *
 * 只过滤当前已加载的条目——搜索不是服务端分页语义的一部分，加在服务端会让
 * 游标与过滤互相干扰（过滤后短页、下一页游标指向被过滤掉的条目）。
 */
export function filterTaskPoolItems(
  items: readonly TaskPoolItemView[],
  search: string,
): TaskPoolItemView[] {
  const query = search.trim().toLowerCase();
  if (query.length === 0) {
    return [...items];
  }
  return items.filter((item) => {
    if (item.title.toLowerCase().includes(query)) return true;
    if (item.id.toLowerCase().includes(query)) return true;
    if (item.rawStatus.toLowerCase().includes(query)) return true;
    return item.ownedPaths.some((path) => path.toLowerCase().includes(query));
  });
}
