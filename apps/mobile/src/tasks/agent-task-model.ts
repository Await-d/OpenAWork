import type { SessionTask } from '@openAwork/web-client';

export type AgentTaskStatus = SessionTask['status'];
export type AgentTaskFilterKey = 'all' | 'active' | 'done' | 'failed';

export interface AgentTaskItem {
  id: string;
  sourceSessionId: string;
  taskSessionId: string | null;
  title: string;
  description: string;
  status: AgentTaskStatus;
  assignedAgent: string | null;
  priority: SessionTask['priority'];
  tags: string[];
  blockedBy: string[];
  unmetDependencyCount: number;
  readySubtaskCount: number;
  completedSubtaskCount: number;
  subtaskCount: number;
  parentTaskId: string | null;
  depth: number;
  createdAt: number;
  updatedAt: number;
  startedAt: number | null;
  completedAt: number | null;
  result: string | null;
  errorMessage: string | null;
  terminalReason: string | null;
  timeoutSource: SessionTask['timeoutSource'] | null;
  children: AgentTaskItem[];
}

export interface AgentTaskSourceGroup {
  sourceSessionId: string;
  tasks: SessionTask[];
}

export interface AgentTaskProgress {
  completed: number;
  total: number;
  percent: number;
  label: string;
}

function cleanString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function normalizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry) => cleanString(entry))
    .filter((entry): entry is string => entry !== null);
}

function normalizeAgentTask(task: SessionTask, sourceSessionId: string): AgentTaskItem | null {
  const id = cleanString(task.id);
  if (!id) return null;
  const createdAt = finiteNumber(task.createdAt) ?? 0;
  const updatedAt = finiteNumber(task.updatedAt) ?? createdAt;
  const status: AgentTaskStatus =
    task.status === 'pending' ||
    task.status === 'running' ||
    task.status === 'completed' ||
    task.status === 'failed' ||
    task.status === 'cancelled'
      ? task.status
      : 'pending';
  return {
    id,
    sourceSessionId,
    taskSessionId: cleanString(task.sessionId),
    title: cleanString(task.title) ?? '未命名任务',
    description: cleanString(task.description) ?? '',
    status,
    assignedAgent: cleanString(task.assignedAgent),
    priority:
      task.priority === 'high' || task.priority === 'medium' || task.priority === 'low'
        ? task.priority
        : 'medium',
    tags: normalizeStringArray(task.tags),
    blockedBy: normalizeStringArray(task.blockedBy),
    unmetDependencyCount: Math.max(0, Math.floor(finiteNumber(task.unmetDependencyCount) ?? 0)),
    readySubtaskCount: Math.max(0, Math.floor(finiteNumber(task.readySubtaskCount) ?? 0)),
    completedSubtaskCount: Math.max(0, Math.floor(finiteNumber(task.completedSubtaskCount) ?? 0)),
    subtaskCount: Math.max(0, Math.floor(finiteNumber(task.subtaskCount) ?? 0)),
    parentTaskId: cleanString(task.parentTaskId),
    depth: Math.max(0, Math.floor(finiteNumber(task.depth) ?? 0)),
    createdAt,
    updatedAt,
    startedAt: finiteNumber(task.startedAt),
    completedAt: finiteNumber(task.completedAt),
    result: cleanString(task.result),
    errorMessage: cleanString(task.errorMessage),
    terminalReason: cleanString(task.terminalReason),
    timeoutSource: task.timeoutSource ?? null,
    children: [],
  };
}

function statusRank(status: AgentTaskStatus): number {
  switch (status) {
    case 'running':
      return 0;
    case 'pending':
      return 1;
    case 'failed':
      return 2;
    case 'completed':
      return 3;
    case 'cancelled':
      return 4;
  }
}

export function compareAgentTaskItems(left: AgentTaskItem, right: AgentTaskItem): number {
  const statusOrder = statusRank(left.status) - statusRank(right.status);
  if (statusOrder !== 0) return statusOrder;
  return right.updatedAt - left.updatedAt;
}

/**
 * 把多次 `getTasks` 返回的扁平任务投影成按父子关系嵌套的任务森林。
 *
 * 同一任务可能因为遍历多个会话（父会话与子会话）而重复出现，按 task id 去重；
 * 父节点缺失或存在环时仍会把节点提升为根，避免整条任务链路被吞掉。
 */
export function buildAgentTaskForest(groups: AgentTaskSourceGroup[]): AgentTaskItem[] {
  const byId = new Map<string, AgentTaskItem>();
  const ordered: AgentTaskItem[] = [];
  for (const group of groups) {
    const sourceSessionId = cleanString(group.sourceSessionId);
    if (!sourceSessionId) continue;
    for (const raw of group.tasks ?? []) {
      if (!raw || typeof raw !== 'object') continue;
      const normalized = normalizeAgentTask(raw, sourceSessionId);
      if (!normalized || byId.has(normalized.id)) continue;
      byId.set(normalized.id, normalized);
      ordered.push(normalized);
    }
  }

  const childrenByParent = new Map<string, AgentTaskItem[]>();
  for (const item of ordered) {
    const parentId = item.parentTaskId;
    if (!parentId || parentId === item.id || !byId.has(parentId)) continue;
    const siblings = childrenByParent.get(parentId) ?? [];
    siblings.push(item);
    childrenByParent.set(parentId, siblings);
  }

  const visited = new Set<string>();
  const visit = (
    item: AgentTaskItem,
    depth: number,
    ancestors: ReadonlySet<string>,
  ): AgentTaskItem => {
    visited.add(item.id);
    const nextAncestors = new Set(ancestors);
    nextAncestors.add(item.id);
    const children = (childrenByParent.get(item.id) ?? [])
      .filter((child) => !nextAncestors.has(child.id) && !visited.has(child.id))
      .map((child) => visit(child, depth + 1, nextAncestors));
    return { ...item, depth, children };
  };

  const rootCandidates = ordered.filter(
    (item) => !item.parentTaskId || item.parentTaskId === item.id || !byId.has(item.parentTaskId),
  );
  const roots: AgentTaskItem[] = [];
  for (const candidate of [...rootCandidates].sort(compareAgentTaskItems)) {
    if (visited.has(candidate.id)) continue;
    roots.push(visit(candidate, 0, new Set()));
  }
  for (const item of [...ordered].sort(compareAgentTaskItems)) {
    if (visited.has(item.id)) continue;
    roots.push(visit(item, 0, new Set()));
  }
  return roots.sort(compareAgentTaskItems);
}

export function flattenAgentTaskForest(forest: AgentTaskItem[]): AgentTaskItem[] {
  const flat: AgentTaskItem[] = [];
  const visit = (item: AgentTaskItem) => {
    flat.push(item);
    for (const child of item.children) visit(child);
  };
  for (const item of forest) visit(item);
  return flat;
}

export function flattenAgentTaskDescendants(task: AgentTaskItem): AgentTaskItem[] {
  const descendants: AgentTaskItem[] = [];
  const visit = (item: AgentTaskItem) => {
    for (const child of item.children) {
      descendants.push(child);
      visit(child);
    }
  };
  visit(task);
  return descendants;
}

export function matchesAgentTaskFilter(
  status: AgentTaskStatus,
  filter: AgentTaskFilterKey,
): boolean {
  switch (filter) {
    case 'active':
      return status === 'pending' || status === 'running';
    case 'done':
      return status === 'completed';
    case 'failed':
      return status === 'failed' || status === 'cancelled';
    case 'all':
      return true;
  }
}

/**
 * 过滤时保留「自身命中或后代命中」的祖先节点，并裁掉不相关的分支。
 * 例如筛选「进行中」时，已完成父任务下仍在运行中的子任务不会一起消失。
 */
export function filterAgentTaskForest(
  forest: AgentTaskItem[],
  filter: AgentTaskFilterKey,
): AgentTaskItem[] {
  if (filter === 'all') return forest;
  const prune = (node: AgentTaskItem): AgentTaskItem | null => {
    const children = node.children
      .map(prune)
      .filter((child): child is AgentTaskItem => child !== null);
    if (matchesAgentTaskFilter(node.status, filter) || children.length > 0) {
      return { ...node, children };
    }
    return null;
  };
  return forest.map(prune).filter((node): node is AgentTaskItem => node !== null);
}

export function resolveAgentTaskProgress(
  task: Pick<AgentTaskItem, 'completedSubtaskCount' | 'subtaskCount'>,
): AgentTaskProgress | null {
  const total = Math.max(0, Math.floor(task.subtaskCount));
  if (total <= 0) return null;
  const completed = Math.min(total, Math.max(0, Math.floor(task.completedSubtaskCount)));
  return {
    completed,
    total,
    percent: Math.round((completed / total) * 100),
    label: `${completed} / ${total}`,
  };
}

export function isAgentTaskCancellable(status: AgentTaskStatus): boolean {
  return status === 'pending' || status === 'running';
}

export function describeAgentTaskPriority(priority: SessionTask['priority']): string {
  if (priority === 'high') return '高优先级';
  if (priority === 'low') return '低优先级';
  return '中优先级';
}

export function formatAgentTaskRelativeTime(timestamp: number, now = Date.now()): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return '';
  const diff = Math.max(0, now - timestamp);
  if (diff < 10_000) return '刚刚';
  if (diff < 60_000) return `${Math.floor(diff / 1_000)} 秒前`;
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`;
  return new Date(timestamp).toISOString().slice(0, 10);
}

export function formatAgentTaskBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '—';
  if (bytes < 1024) return `${Math.floor(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function describeAgentTaskArtifactKind(type: string): string {
  const normalized = type.toLowerCase();
  if (normalized.includes('image')) return '图片';
  if (normalized.includes('html')) return '网页';
  if (normalized.includes('code') || normalized.includes('snippet')) return '代码';
  if (normalized.includes('markdown') || normalized.includes('document')) return '文档';
  if (normalized.includes('file_created') || normalized.includes('file_modified')) return '文件';
  return '产物';
}

export function summarizeAgentTaskForest(forest: AgentTaskItem[]): {
  total: number;
  active: number;
  completed: number;
  failed: number;
} {
  const flat = flattenAgentTaskForest(forest);
  return {
    total: flat.length,
    active: flat.filter((task) => task.status === 'pending' || task.status === 'running').length,
    completed: flat.filter((task) => task.status === 'completed').length,
    failed: flat.filter((task) => task.status === 'failed' || task.status === 'cancelled').length,
  };
}
