import { describe, expect, it } from 'vitest';
import {
  DEFAULT_UNBOUND_PROJECT,
  buildComposerProjectOptions,
  buildWorkbenchColumns,
  buildWorkbenchData,
  filterWorkbenchData,
  getWorkbenchGroupAnchorId,
} from './home-workbench-model.js';
import type {
  BuildWorkbenchDataInput,
  WorkbenchChatSessionInput,
  WorkbenchGroup,
  WorkbenchRuntimeInput,
  WorkbenchTeamSessionInput,
} from './home-workbench.types.js';

function createChatSession(
  overrides: Partial<WorkbenchChatSessionInput> & Pick<WorkbenchChatSessionInput, 'id'>,
): WorkbenchChatSessionInput {
  return {
    title: overrides.id,
    updated_at: '2026-12-19T10:00:00.000Z',
    state_status: 'idle',
    metadata_json: JSON.stringify({ workingDirectory: '/work/acme' }),
    ...overrides,
  };
}

function createTeamSession(
  overrides: Partial<WorkbenchTeamSessionInput> & Pick<WorkbenchTeamSessionInput, 'id'>,
): WorkbenchTeamSessionInput {
  return {
    title: overrides.id,
    updatedAt: '2026-12-19T10:00:00.000Z',
    stateStatus: 'idle',
    workspacePath: '/work/acme',
    teamWorkspaceId: 'ws-1',
    ...overrides,
  };
}

function createRuntime(): WorkbenchRuntimeInput {
  return {
    sessions: [
      { id: 'team-1', parentSessionId: null },
      { id: 'team-1-child', parentSessionId: 'team-1' },
      { id: 'team-2', parentSessionId: null },
      { id: 'team-3', parentSessionId: null },
      { id: 'team-4', parentSessionId: null },
      { id: 'team-4-child', parentSessionId: 'team-4' },
    ],
    clarifications: [
      {
        id: 'clarification-1',
        sessionId: 'team-1-child',
        status: 'pending',
        question: '是否保留旧入口？',
      },
      {
        id: 'clarification-2',
        sessionId: 'team-1-child',
        status: 'answered',
        question: '已处理的问题',
      },
    ],
    handoffs: [
      {
        id: 'handoff-1',
        fromSessionId: 'team-1-child',
        state: 'running',
        paused: true,
      },
      {
        id: 'handoff-2',
        fromSessionId: 'team-4-child',
        state: 'failed',
        paused: false,
      },
    ],
  };
}

function createInput(): BuildWorkbenchDataInput {
  return {
    sessions: [
      createChatSession({ id: 'chat-running', state_status: 'running' }),
      createChatSession({ id: 'chat-paused', state_status: 'paused' }),
      createChatSession({
        id: 'chat-error',
        title: '权限回归',
        last_turn_status: 'error',
        metadata_json: JSON.stringify({ workingDirectory: '/work/design' }),
      }),
      createChatSession({
        id: 'chat-done',
        last_turn_status: 'completed',
        metadata_json: JSON.stringify({ workingDirectory: '/work/design' }),
      }),
      createChatSession({ id: 'chat-idle', title: '整理文档' }),
    ],
    teamSessions: [
      createTeamSession({ id: 'team-1', title: '重构团队会话页', teamWorkspaceId: 'ws-1' }),
      createTeamSession({
        id: 'team-2',
        title: '周报入口清理',
        stateStatus: 'paused',
        teamWorkspaceId: 'ws-2',
        workspacePath: '/work/design',
      }),
      createTeamSession({
        id: 'team-3',
        title: '发布回归',
        stateStatus: 'running',
        teamWorkspaceId: 'ws-1',
      }),
      createTeamSession({
        id: 'team-4',
        title: '设计系统验收',
        teamWorkspaceId: 'ws-2',
        workspacePath: '/work/design',
      }),
    ],
    workspaces: [
      { id: 'ws-1', name: 'Acme Studio', defaultWorkingRoot: '/work/acme' },
      { id: 'ws-2', name: '设计系统', defaultWorkingRoot: '/work/design' },
    ],
    runtime: createRuntime(),
    pinnedSessionIds: ['chat-idle'],
  };
}

function findGroup(
  groups: readonly WorkbenchGroup[],
  kind: WorkbenchGroup['kind'],
): WorkbenchGroup | undefined {
  return groups.find((group) => group.kind === kind);
}

describe('home workbench model', () => {
  it('把需要用户操作的任务集中到待处理，并从项目分组中排除', () => {
    const data = buildWorkbenchData(createInput());
    const pending = findGroup(data.groups, 'pending');

    expect(data.tasks).toHaveLength(9);
    expect(data.counts).toEqual({ all: 9, needs: 5, running: 2, done: 2 });
    expect(pending?.tasks.map((task) => task.id).sort()).toEqual(
      ['chat:chat-error', 'chat:chat-paused', 'team:team-1', 'team:team-2', 'team:team-4'].sort(),
    );

    const projectTaskIds = data.groups
      .filter((group) => group.kind === 'project')
      .flatMap((group) => group.tasks.map((task) => task.id));
    expect(projectTaskIds).not.toContain('chat:chat-paused');
    expect(projectTaskIds).not.toContain('team:team-1');
  });

  it('把子会话上的澄清与失败 handoff 归并到根团队会话', () => {
    const data = buildWorkbenchData(createInput());
    const rootTask = data.tasks.find((task) => task.id === 'team:team-1');
    const failedTask = data.tasks.find((task) => task.id === 'team:team-4');

    expect(rootTask?.needs).toMatchObject({
      type: 'question',
      label: '等你回答',
      detail: '是否保留旧入口？',
      count: 1,
    });
    expect(failedTask?.needs).toMatchObject({
      type: 'failure',
      label: '需要处理',
      detail: '有 1 个执行步骤失败',
      count: 1,
    });
  });

  it('把置顶会话放进常驻分组，并从项目分组排除', () => {
    const data = buildWorkbenchData(createInput());
    const pinned = findGroup(data.groups, 'pinned');

    expect(pinned?.tasks.map((task) => task.id)).toEqual(['chat:chat-idle']);
    const acmeProject = data.groups.find(
      (group) => group.kind === 'project' && group.projectKey === 'chat:/work/acme',
    );
    expect(acmeProject?.tasks.map((task) => task.id)).toEqual(['chat:chat-running']);
  });

  it('团队会话路由带上工作区、sessionId 与入口子视图，聊天会话路由指向 /chat', () => {
    const data = buildWorkbenchData(createInput());
    const teamTask = data.tasks.find((task) => task.id === 'team:team-3');
    const chatTask = data.tasks.find((task) => task.id === 'chat:chat-running');
    const questionTask = data.tasks.find((task) => task.id === 'team:team-1');
    const resumeTask = data.tasks.find((task) => task.id === 'team:team-2');
    const failureTask = data.tasks.find((task) => task.id === 'team:team-4');

    expect(teamTask?.route).toBe('/team/ws-1?sessionId=team-3');
    expect(chatTask?.route).toBe('/chat/chat-running');
    expect(questionTask?.route).toBe('/team/ws-1?sessionId=team-1&tab=artifacts');
    expect(resumeTask?.route).toBe('/team/ws-2?sessionId=team-2&tab=conversation');
    expect(failureTask?.route).toBe('/team/ws-2?sessionId=team-4&tab=artifacts');
    expect(teamTask?.projectLabel).toBe('Acme Studio');
  });

  it('PM2 评审分流未处理时归入待处理并深链到评审子视图', () => {
    const base = createInput();
    const data = buildWorkbenchData({
      ...base,
      teamSessions: [
        ...base.teamSessions,
        createTeamSession({ id: 'team-5', title: '发布验收评审', teamWorkspaceId: 'ws-1' }),
      ],
      runtime: {
        ...base.runtime,
        handoffs: [
          ...(base.runtime?.handoffs ?? []),
          {
            id: 'handoff-review',
            fromSessionId: 'team-5',
            toRoleLayer: 'pm2',
            state: 'completed',
            payload: {
              reviewDisposition: {
                action: 'escalate-to-user',
                reason: '需要你确认验收结果',
                status: 'pending',
                updatedAtMs: 1,
              },
            },
          },
        ],
      },
    });
    const task = data.tasks.find((item) => item.id === 'team:team-5');
    const pending = findGroup(data.groups, 'pending');

    expect(task?.needs).toMatchObject({
      type: 'review',
      label: '等你评审',
      detail: '需要你确认验收结果',
      actionLabel: '去评审',
      count: 1,
    });
    expect(task?.route).toBe('/team/ws-1?sessionId=team-5&tab=review');
    expect(pending?.tasks.map((item) => item.id)).toContain('team:team-5');
  });

  it('已处理的 PM2 评审分流不再进入待处理', () => {
    const base = createInput();
    const data = buildWorkbenchData({
      ...base,
      teamSessions: [
        ...base.teamSessions,
        createTeamSession({ id: 'team-5', title: '已处理评审', teamWorkspaceId: 'ws-1' }),
      ],
      runtime: {
        ...base.runtime,
        handoffs: [
          ...(base.runtime?.handoffs ?? []),
          {
            id: 'handoff-review-handled',
            fromSessionId: 'team-5',
            toRoleLayer: 'pm2',
            state: 'completed',
            payload: {
              reviewDisposition: {
                action: 'escalate-to-user',
                reason: '已经处理',
                status: 'handled',
                updatedAtMs: 2,
              },
            },
          },
        ],
      },
    });
    const task = data.tasks.find((item) => item.id === 'team:team-5');

    expect(task?.needs).toBeNull();
    expect(task?.route).toBe('/team/ws-1?sessionId=team-5');
  });

  it('按状态、项目和搜索筛选，并保留筛选前的范围计数', () => {
    const data = buildWorkbenchData(createInput());

    const needsOnly = filterWorkbenchData(data, {
      filter: 'needs',
      projectKey: 'all',
      search: '',
    });
    expect(needsOnly.groups.map((group) => group.kind)).toEqual(['pending']);
    expect(needsOnly.visibleTaskCount).toBe(5);
    expect(needsOnly.counts).toEqual({ all: 9, needs: 5, running: 2, done: 2 });

    const designTeam = filterWorkbenchData(data, {
      filter: 'all',
      projectKey: 'team:ws-2',
      search: '',
    });
    expect(designTeam.visibleTaskCount).toBe(2);
    expect(designTeam.counts).toEqual({ all: 2, needs: 2, running: 0, done: 0 });

    const searchResult = filterWorkbenchData(data, {
      filter: 'all',
      projectKey: 'all',
      search: '周报',
    });
    expect(searchResult.visibleTaskCount).toBe(1);
    expect(searchResult.groups[0]?.tasks[0]?.id).toBe('team:team-2');

    const running = filterWorkbenchData(data, {
      filter: 'running',
      projectKey: 'all',
      search: '',
    });
    expect(running.visibleTaskCount).toBe(2);
    expect(running.groups.map((group) => group.kind)).not.toContain('pending');
  });

  it('三列布局把待处理固定在中间，窄到单组时只保留一列', () => {
    const data = buildWorkbenchData(createInput());
    const columns = buildWorkbenchColumns(data.groups);

    expect(columns).toHaveLength(3);
    expect(columns.find((column) => column.key === 'center')?.groups[0]?.kind).toBe('pending');

    const pendingOnly = buildWorkbenchColumns(
      data.groups.filter((group) => group.kind === 'pending'),
    );
    expect(pendingOnly).toEqual([
      expect.objectContaining({
        key: 'center',
        groups: [expect.objectContaining({ kind: 'pending' })],
      }),
    ]);
  });

  it('没有项目时给 composer 提供未指定路径的默认选项', () => {
    const data = buildWorkbenchData({
      sessions: [],
      teamSessions: [],
      workspaces: [],
      runtime: null,
      pinnedSessionIds: [],
    });

    expect(buildComposerProjectOptions(data)).toEqual([DEFAULT_UNBOUND_PROJECT]);
    expect(data.tasks).toEqual([]);
    expect(data.counts).toEqual({ all: 0, needs: 0, running: 0, done: 0 });
  });

  it('为分组生成安全的 DOM 锚点 id', () => {
    expect(getWorkbenchGroupAnchorId('project:chat:/work/acme')).toBe(
      'wb-group-project-chat--work-acme',
    );
  });
});
