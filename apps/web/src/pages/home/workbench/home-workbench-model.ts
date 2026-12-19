import { parseServerTimestamp } from '@openAwork/shared';
import {
  getEffectiveReviewDisposition,
  isHandledReviewDispositionPayload,
} from '@openAwork/web-client';
import { UNBOUND_WORKSPACE_PATH_LABEL } from '../../../utils/session/session-grouping.js';
import { buildTeamSessionRoute } from '../../../utils/session/team-session-route.js';
import { getSessionTitle, getWorkspaceName } from '../utils/session-grouping.js';
import type {
  BuildWorkbenchDataInput,
  FilteredWorkbenchData,
  WorkbenchChatSessionInput,
  WorkbenchColumn,
  WorkbenchData,
  WorkbenchFilter,
  WorkbenchFilterCounts,
  WorkbenchFilters,
  WorkbenchGroup,
  WorkbenchNeeds,
  WorkbenchProjectOption,
  WorkbenchRuntimeInput,
  WorkbenchTask,
  WorkbenchTeamSessionInput,
  WorkbenchTone,
} from './home-workbench.types.js';

const PROJECT_TONES: readonly WorkbenchTone[] = [
  'sky',
  'mint',
  'amber',
  'lilac',
  'slate',
  'yellow',
];

const UNBOUND_CHAT_PROJECT_KEY = 'chat:__unbound__';
const UNBOUND_TEAM_PROJECT_KEY = 'team:__unbound__';

export const DEFAULT_UNBOUND_PROJECT: WorkbenchProjectOption = {
  key: UNBOUND_CHAT_PROJECT_KEY,
  label: UNBOUND_WORKSPACE_PATH_LABEL,
  kind: 'chat',
  path: null,
  teamWorkspaceId: null,
  tone: 'slate',
};

interface PendingSignal {
  clarificationCount: number;
  firstQuestion: string | null;
  pausedHandoffCount: number;
  reviewCount: number;
  firstReviewReason: string | null;
  failedHandoffCount: number;
}

interface PendingSignalAccumulator {
  clarificationCount: number;
  firstQuestion: string | null;
  pausedHandoffCount: number;
  reviewCount: number;
  firstReviewReason: string | null;
  failedHandoffCount: number;
}

export function buildWorkbenchData(input: BuildWorkbenchDataInput): WorkbenchData {
  const pinnedIds = new Set(input.pinnedSessionIds);
  const workspacesById = new Map(
    input.workspaces.map((workspace) => [workspace.id, workspace] as const),
  );
  const rootBySessionId = buildRootSessionMap(input.runtime);
  const pendingSignals = collectPendingSignals(input.runtime, rootBySessionId);
  const projectMap = new Map<string, WorkbenchProjectOption>();
  const tasks: WorkbenchTask[] = [];

  const registerProject = (
    project: Omit<WorkbenchProjectOption, 'tone'>,
  ): WorkbenchProjectOption => {
    const existing = projectMap.get(project.key);
    if (existing) {
      return existing;
    }
    const tone = PROJECT_TONES[projectMap.size % PROJECT_TONES.length] ?? 'slate';
    const next: WorkbenchProjectOption = { ...project, tone };
    projectMap.set(project.key, next);
    return next;
  };

  for (const session of input.sessions) {
    const workspacePath = readWorkingDirectory(session.metadata_json);
    const projectKey = `chat:${workspacePath ?? '__unbound__'}`;
    const project = registerProject({
      key: projectKey,
      label: workspacePath ? getWorkspaceName(workspacePath) : UNBOUND_WORKSPACE_PATH_LABEL,
      kind: 'chat',
      path: workspacePath,
      teamWorkspaceId: null,
    });
    const needs = resolveChatNeeds(session);
    const status = resolveChatStatus(session, needs);
    const statusLabel = resolveStatusLabel(status, needs);
    const snippet = resolveChatSnippet(session, needs, workspacePath);
    const title = getSessionTitle(session);
    const route = `/chat/${encodeURIComponent(session.id)}`;
    tasks.push({
      id: `chat:${session.id}`,
      kind: 'chat',
      title,
      projectKey,
      projectLabel: project.label,
      projectTone: project.tone,
      updatedAt: session.updated_at,
      status,
      statusLabel,
      snippet,
      route,
      needs,
      pinned: pinnedIds.has(session.id),
      workspacePath,
      teamWorkspaceId: null,
      searchText: buildSearchText({
        title,
        projectLabel: project.label,
        kindLabel: '对话',
        statusLabel,
        snippet,
        needs,
        workspacePath,
        teamWorkspaceId: null,
      }),
    });
  }

  for (const session of input.teamSessions) {
    const teamWorkspaceId = session.teamWorkspaceId;
    const workspace = teamWorkspaceId ? workspacesById.get(teamWorkspaceId) : undefined;
    const projectKey = teamWorkspaceId ? `team:${teamWorkspaceId}` : UNBOUND_TEAM_PROJECT_KEY;
    const projectLabel =
      workspace?.name ??
      (session.workspacePath
        ? getWorkspaceName(session.workspacePath)
        : UNBOUND_WORKSPACE_PATH_LABEL);
    const project = registerProject({
      key: projectKey,
      label: projectLabel,
      kind: 'team',
      path: session.workspacePath ?? workspace?.defaultWorkingRoot ?? null,
      teamWorkspaceId,
    });
    const needs = resolveTeamNeeds(session, pendingSignals.get(session.id));
    const status = resolveTeamStatus(session, needs);
    const statusLabel = resolveStatusLabel(status, needs);
    const snippet = resolveTeamSnippet(session, needs, projectLabel);
    const title = session.title.trim() || '未命名团队会话';
    const route = teamWorkspaceId
      ? buildTeamSessionRoute(teamWorkspaceId, session.id, {
          tab: resolveTeamEntryTab(needs),
        })
      : '/team';
    tasks.push({
      id: `team:${session.id}`,
      kind: 'team',
      title,
      projectKey,
      projectLabel: project.label,
      projectTone: project.tone,
      updatedAt: session.updatedAt,
      status,
      statusLabel,
      snippet,
      route,
      needs,
      pinned: false,
      workspacePath: session.workspacePath,
      teamWorkspaceId,
      searchText: buildSearchText({
        title,
        projectLabel: project.label,
        kindLabel: '团队任务',
        statusLabel,
        snippet,
        needs,
        workspacePath: session.workspacePath,
        teamWorkspaceId,
      }),
    });
  }

  const projects = [...projectMap.values()];
  const groups = buildGroups(tasks, projectMap);
  const counts = countTasks(tasks);

  return { tasks, projects, groups, counts };
}

export function filterWorkbenchData(
  data: WorkbenchData,
  filters: WorkbenchFilters,
): FilteredWorkbenchData {
  const query = filters.search.trim().toLowerCase();
  const scopedTasks = data.tasks.filter((task) => {
    if (filters.projectKey !== 'all' && task.projectKey !== filters.projectKey) {
      return false;
    }
    if (query.length > 0 && !task.searchText.includes(query)) {
      return false;
    }
    return true;
  });
  const counts = countTasks(scopedTasks);
  const visibleTasks = scopedTasks.filter((task) => matchesFilter(task, filters.filter));
  const projectMap = new Map(data.projects.map((project) => [project.key, project] as const));
  const groups = buildGroups(visibleTasks, projectMap);

  return {
    groups,
    counts,
    scopedTaskCount: scopedTasks.length,
    visibleTaskCount: visibleTasks.length,
  };
}

export function buildWorkbenchColumns(groups: readonly WorkbenchGroup[]): WorkbenchColumn[] {
  const pending = groups.find((group) => group.kind === 'pending') ?? null;
  const pinned = groups.find((group) => group.kind === 'pinned') ?? null;
  const projects = groups.filter((group) => group.kind === 'project');
  const buckets: Record<'left' | 'center' | 'right', WorkbenchGroup[]> = {
    left: [],
    center: [],
    right: [],
  };

  if (pinned) {
    buckets.left.push(pinned);
  }
  if (pending) {
    buckets.center.push(pending);
  }

  const scores = {
    left: countColumnTasks(buckets.left),
    center: countColumnTasks(buckets.center),
    right: countColumnTasks(buckets.right),
  };
  const tieOrder: ReadonlyArray<'left' | 'center' | 'right'> = pending
    ? ['right', 'left', 'center']
    : ['center', 'left', 'right'];

  for (const group of projects) {
    let target = tieOrder[0] ?? 'left';
    for (const candidate of tieOrder) {
      if (scores[candidate] < scores[target]) {
        target = candidate;
      }
    }
    buckets[target].push(group);
    scores[target] += group.tasks.length;
  }

  const columns: WorkbenchColumn[] = [
    { key: 'left', groups: buckets.left },
    { key: 'center', groups: buckets.center },
    { key: 'right', groups: buckets.right },
  ];
  return columns.filter((column) => column.groups.length > 0);
}

export function buildComposerProjectOptions(
  data: WorkbenchData,
): readonly WorkbenchProjectOption[] {
  return data.projects.length > 0 ? data.projects : [DEFAULT_UNBOUND_PROJECT];
}

export function getWorkbenchGroupAnchorId(groupId: string): string {
  return `wb-group-${groupId.replace(/[^a-zA-Z0-9_-]/g, '-')}`;
}

function buildGroups(
  tasks: readonly WorkbenchTask[],
  projectMap: ReadonlyMap<string, WorkbenchProjectOption>,
): WorkbenchGroup[] {
  const pendingTasks = tasks.filter((task) => task.needs !== null);
  const pinnedTasks = tasks.filter((task) => task.pinned && task.needs === null);
  const projectTasks = new Map<string, WorkbenchTask[]>();

  for (const task of tasks) {
    if (task.needs !== null || task.pinned) {
      continue;
    }
    const existing = projectTasks.get(task.projectKey);
    if (existing) {
      existing.push(task);
    } else {
      projectTasks.set(task.projectKey, [task]);
    }
  }

  const groups: WorkbenchGroup[] = [];
  if (pendingTasks.length > 0) {
    groups.push({
      id: 'pending',
      kind: 'pending',
      title: '待处理',
      hint: '仅需你操作',
      tone: 'coral',
      tasks: sortTasks(pendingTasks),
      projectKey: null,
    });
  }
  if (pinnedTasks.length > 0) {
    groups.push({
      id: 'pinned',
      kind: 'pinned',
      title: '常驻',
      hint: '置顶任务',
      tone: 'slate',
      tasks: sortTasks(pinnedTasks),
      projectKey: null,
    });
  }

  const projectGroups = [...projectTasks.entries()].map(([projectKey, groupTasks]) => {
    const meta = projectMap.get(projectKey);
    const firstTask = groupTasks[0];
    return {
      id: `project:${projectKey}`,
      kind: 'project' as const,
      title: meta?.label ?? firstTask?.projectLabel ?? '项目',
      hint: (meta?.kind ?? firstTask?.kind) === 'team' ? '团队工作区' : '项目',
      tone: meta?.tone ?? firstTask?.projectTone ?? 'slate',
      tasks: sortTasks(groupTasks),
      projectKey,
    };
  });
  projectGroups.sort(compareGroupsByRecentActivity);
  groups.push(...projectGroups);
  return groups;
}

function buildRootSessionMap(runtime: WorkbenchRuntimeInput | null): Map<string, string> {
  const parentById = new Map<string, string | null>();
  for (const session of runtime?.sessions ?? []) {
    parentById.set(session.id, session.parentSessionId);
  }

  const rootBySessionId = new Map<string, string>();
  for (const session of runtime?.sessions ?? []) {
    let current = session.id;
    const visited = new Set<string>([current]);
    let parent = parentById.get(current) ?? null;
    while (parent && !visited.has(parent)) {
      visited.add(parent);
      current = parent;
      parent = parentById.get(current) ?? null;
    }
    rootBySessionId.set(session.id, current);
  }
  return rootBySessionId;
}

function collectPendingSignals(
  runtime: WorkbenchRuntimeInput | null,
  rootBySessionId: ReadonlyMap<string, string>,
): Map<string, PendingSignal> {
  const signals = new Map<string, PendingSignalAccumulator>();
  const ensureSignal = (sessionId: string): PendingSignalAccumulator => {
    const rootId = rootBySessionId.get(sessionId) ?? sessionId;
    const existing = signals.get(rootId);
    if (existing) {
      return existing;
    }
    const next: PendingSignalAccumulator = {
      clarificationCount: 0,
      firstQuestion: null,
      pausedHandoffCount: 0,
      reviewCount: 0,
      firstReviewReason: null,
      failedHandoffCount: 0,
    };
    signals.set(rootId, next);
    return next;
  };

  for (const clarification of runtime?.clarifications ?? []) {
    if (clarification.status !== 'pending') {
      continue;
    }
    const signal = ensureSignal(clarification.sessionId);
    signal.clarificationCount += 1;
    if (signal.firstQuestion === null && clarification.question.trim().length > 0) {
      signal.firstQuestion = clarification.question.trim();
    }
  }

  for (const handoff of runtime?.handoffs ?? []) {
    const signal = ensureSignal(handoff.fromSessionId);
    if (handoff.paused === true) {
      signal.pausedHandoffCount += 1;
    } else if (handoff.state === 'failed') {
      signal.failedHandoffCount += 1;
    }
    if (
      handoff.toRoleLayer === 'pm2' &&
      (handoff.state === 'completed' || handoff.state === 'failed') &&
      !isHandledReviewDispositionPayload(handoff.payload)
    ) {
      const disposition = getEffectiveReviewDisposition({
        failureReason: handoff.failureReason ?? null,
        payload: handoff.payload,
      });
      if (disposition?.status === 'pending') {
        signal.reviewCount += 1;
        if (signal.firstReviewReason === null && disposition.reason.trim().length > 0) {
          signal.firstReviewReason = disposition.reason.trim();
        }
      }
    }
  }

  return signals;
}

function resolveChatNeeds(session: WorkbenchChatSessionInput): WorkbenchNeeds | null {
  if (session.state_status === 'paused') {
    return {
      type: 'resume',
      label: '等你恢复',
      detail: '会话已暂停，等待你继续',
      actionLabel: '继续会话',
      count: 1,
    };
  }
  if (session.last_turn_status === 'error') {
    return {
      type: 'failure',
      label: '上一轮失败',
      detail: '上一轮执行失败，查看详情后重试',
      actionLabel: '查看详情',
      count: 1,
    };
  }
  return null;
}

function resolveChatStatus(
  session: WorkbenchChatSessionInput,
  needs: WorkbenchNeeds | null,
): WorkbenchTask['status'] {
  if (needs) {
    return 'needs';
  }
  if (session.state_status === 'running') {
    return 'running';
  }
  if (session.last_turn_status === 'completed') {
    return 'completed';
  }
  return 'idle';
}

function resolveTeamNeeds(
  session: WorkbenchTeamSessionInput,
  signal: PendingSignal | undefined,
): WorkbenchNeeds | null {
  if (signal && signal.clarificationCount > 0) {
    const detail =
      signal.clarificationCount === 1 && signal.firstQuestion
        ? signal.firstQuestion
        : `有 ${signal.clarificationCount} 个问题等待确认`;
    return {
      type: 'question',
      label: '等你回答',
      detail,
      actionLabel: '去回答',
      count: signal.clarificationCount,
    };
  }
  if (signal && signal.pausedHandoffCount > 0) {
    return {
      type: 'resume',
      label: '等你恢复',
      detail: `有 ${signal.pausedHandoffCount} 个执行步骤已暂停`,
      actionLabel: '去恢复',
      count: signal.pausedHandoffCount,
    };
  }
  if (signal && signal.reviewCount > 0) {
    return {
      type: 'review',
      label: '等你评审',
      detail:
        signal.reviewCount === 1 && signal.firstReviewReason
          ? signal.firstReviewReason
          : `有 ${signal.reviewCount} 项评审等待你决策`,
      actionLabel: '去评审',
      count: signal.reviewCount,
    };
  }
  if (signal && signal.failedHandoffCount > 0) {
    return {
      type: 'failure',
      label: '需要处理',
      detail: `有 ${signal.failedHandoffCount} 个执行步骤失败`,
      actionLabel: '查看详情',
      count: signal.failedHandoffCount,
    };
  }
  if (session.paused === true || session.stateStatus === 'paused') {
    return {
      type: 'resume',
      label: '等你恢复',
      detail: '会话已暂停，等待你继续',
      actionLabel: '继续会话',
      count: 1,
    };
  }
  if (session.stateStatus === 'failed' || session.stateStatus === 'error') {
    return {
      type: 'failure',
      label: '需要处理',
      detail: '会话执行失败，查看详情后重试',
      actionLabel: '查看详情',
      count: 1,
    };
  }
  return null;
}

function resolveTeamStatus(
  session: WorkbenchTeamSessionInput,
  needs: WorkbenchNeeds | null,
): WorkbenchTask['status'] {
  if (needs) {
    return 'needs';
  }
  if (session.stateStatus === 'running') {
    return 'running';
  }
  if (session.stateStatus === 'completed') {
    return 'completed';
  }
  return 'idle';
}

/** 团队任务从首页进入时直接落到对应的处理子视图。 */
function resolveTeamEntryTab(needs: WorkbenchNeeds | null): string | null {
  if (!needs) return null;
  if (needs.type === 'question' || needs.type === 'failure') return 'artifacts';
  if (needs.type === 'review') return 'review';
  return 'conversation';
}

function resolveStatusLabel(status: WorkbenchTask['status'], needs: WorkbenchNeeds | null): string {
  if (status === 'needs') {
    return needs?.label ?? '待处理';
  }
  if (status === 'running') {
    return '进行中';
  }
  if (status === 'completed') {
    return '已完成';
  }
  return '空闲';
}

function resolveChatSnippet(
  session: WorkbenchChatSessionInput,
  needs: WorkbenchNeeds | null,
  workspacePath: string | null,
): string {
  if (needs) {
    return needs.detail;
  }
  if (session.state_status === 'running') {
    return '正在执行中';
  }
  if (session.last_turn_status === 'completed') {
    return '上一轮已完成';
  }
  if (session.last_turn_status === 'cancelled') {
    return '上一轮已取消';
  }
  return workspacePath ? `工作区 · ${getWorkspaceName(workspacePath)}` : '未绑定工作区的会话';
}

function resolveTeamSnippet(
  session: WorkbenchTeamSessionInput,
  needs: WorkbenchNeeds | null,
  projectLabel: string,
): string {
  if (needs) {
    return needs.detail;
  }
  if (session.stateStatus === 'running') {
    return '团队正在执行中';
  }
  return `团队工作区 · ${projectLabel}`;
}

function buildSearchText(input: {
  readonly title: string;
  readonly projectLabel: string;
  readonly kindLabel: string;
  readonly statusLabel: string;
  readonly snippet: string;
  readonly needs: WorkbenchNeeds | null;
  readonly workspacePath: string | null;
  readonly teamWorkspaceId: string | null;
}): string {
  return [
    input.title,
    input.projectLabel,
    input.kindLabel,
    input.statusLabel,
    input.snippet,
    input.needs?.label ?? '',
    input.needs?.detail ?? '',
    input.workspacePath ?? '',
    input.teamWorkspaceId ?? '',
  ]
    .join(' ')
    .toLowerCase();
}

function countTasks(tasks: readonly WorkbenchTask[]): WorkbenchFilterCounts {
  let needs = 0;
  let running = 0;
  let done = 0;
  for (const task of tasks) {
    if (task.needs !== null) {
      needs += 1;
      continue;
    }
    if (task.status === 'running') {
      running += 1;
      continue;
    }
    done += 1;
  }
  return { all: tasks.length, needs, running, done };
}

function matchesFilter(task: WorkbenchTask, filter: WorkbenchFilter): boolean {
  if (filter === 'all') {
    return true;
  }
  if (filter === 'needs') {
    return task.needs !== null;
  }
  if (filter === 'running') {
    return task.needs === null && task.status === 'running';
  }
  return task.needs === null && task.status !== 'running';
}

function sortTasks(tasks: readonly WorkbenchTask[]): WorkbenchTask[] {
  return [...tasks].sort((left, right) => {
    const leftRunning = left.status === 'running' ? 1 : 0;
    const rightRunning = right.status === 'running' ? 1 : 0;
    if (leftRunning !== rightRunning) {
      return rightRunning - leftRunning;
    }
    return parseTimestamp(right.updatedAt) - parseTimestamp(left.updatedAt);
  });
}

function compareGroupsByRecentActivity(left: WorkbenchGroup, right: WorkbenchGroup): number {
  const leftUpdated = maxUpdatedAt(left.tasks);
  const rightUpdated = maxUpdatedAt(right.tasks);
  if (leftUpdated !== rightUpdated) {
    return rightUpdated - leftUpdated;
  }
  return left.title.localeCompare(right.title, 'zh-CN');
}

function maxUpdatedAt(tasks: readonly WorkbenchTask[]): number {
  let max = 0;
  for (const task of tasks) {
    const timestamp = parseTimestamp(task.updatedAt);
    if (timestamp > max) {
      max = timestamp;
    }
  }
  return max;
}

function parseTimestamp(value: string | null | undefined): number {
  return parseServerTimestamp(value) ?? 0;
}

function countColumnTasks(groups: readonly WorkbenchGroup[]): number {
  let count = 0;
  for (const group of groups) {
    count += group.tasks.length;
  }
  return count;
}

function readWorkingDirectory(metadataJson: string | undefined): string | null {
  if (!metadataJson) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(metadataJson);
    if (typeof parsed !== 'object' || parsed === null) {
      return null;
    }
    const workingDirectory = Reflect.get(parsed, 'workingDirectory');
    return typeof workingDirectory === 'string' && workingDirectory.trim().length > 0
      ? workingDirectory.trim()
      : null;
  } catch (caught: unknown) {
    if (caught instanceof SyntaxError) {
      return null;
    }
    throw caught;
  }
}
