// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const createTaskMock = vi.fn(async () => true);
const moveTaskMock = vi.fn(async () => true);
const runRuntimeAlertRemediationMock = vi.fn(async () => true);
const state = vi.hoisted(() => ({
  canManageSessionEntries: true,
  emptyLanes: false,
}));

vi.mock('../../data/team-runtime-reference-data.js', () => ({
  useTeamRuntimeReferenceViewData: () => ({
    busy: false,
    canManageSessionEntries: state.canManageSessionEntries,
    createTask: createTaskMock,
    moveTask: moveTaskMock,
    runRuntimeAlertRemediation: runRuntimeAlertRemediationMock,
    taskLanes: state.emptyLanes
      ? [
          { id: 'todo', title: '待办', cards: [] },
          { id: 'doing', title: '进行中', cards: [] },
          { id: 'review', title: '待评审', cards: [] },
        ]
      : [
          {
            id: 'todo',
            title: '待办',
            cards: [
              {
                id: 'task-1',
                title: '梳理需求',
                description: '确认边界',
                assignee: 'PM1',
                assigneeAccent: 'var(--accent)',
                priority: 'medium' as const,
                tags: ['待认领'],
                mutable: true,
              },
            ],
          },
          { id: 'doing', title: '进行中', cards: [] },
          { id: 'review', title: '待评审', cards: [] },
        ],
  }),
}));

import { TasksTab } from './TasksTab.js';
import type { AgentTeamsSidebarTeam } from '../../data/team-runtime-types.js';

const SELECTED_TEAM: AgentTeamsSidebarTeam = {
  id: 'session-1',
  title: '测试会话',
  subtitle: 'PM1',
  status: 'running',
};

beforeEach(() => {
  cleanup();
  vi.clearAllMocks();
  state.canManageSessionEntries = true;
  state.emptyLanes = false;
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('TasksTab', () => {
  it('推进按钮会把任务向右移动，而不是伪装成删除', async () => {
    render(<TasksTab selectedTeam={SELECTED_TEAM} />);

    fireEvent.click(screen.getByTitle('开始处理'));

    await waitFor(() => {
      expect(moveTaskMock).toHaveBeenCalledWith('task-1', 'right');
    });

    expect(screen.queryByTitle('删除')).toBeNull();
  });

  it('没有写入权限时禁用新增和推进任务入口', () => {
    state.canManageSessionEntries = false;

    render(<TasksTab selectedTeam={SELECTED_TEAM} />);

    expect(screen.getByText('当前工作区只读，无法新增或推进任务。')).toBeTruthy();
    expect(screen.getByText('只读')).toBeTruthy();
    expect(screen.getByTitle('开始处理').hasAttribute('disabled')).toBe(true);

    const addButtons = screen.getAllByRole('button', { name: /添加任务/i });
    expect(addButtons.length).toBeGreaterThan(0);
    expect(addButtons.every((button) => button.hasAttribute('disabled'))).toBe(true);

    fireEvent.click(screen.getByTitle('开始处理'));
    fireEvent.click(addButtons[0]!);

    expect(moveTaskMock).not.toHaveBeenCalled();
    expect(createTaskMock).not.toHaveBeenCalled();
    expect(screen.queryByPlaceholderText('输入任务标题...')).toBeNull();
  });

  it('未选择会话时展示空状态', () => {
    render(<TasksTab />);

    expect(screen.getByText('先选择一个团队会话')).toBeTruthy();
  });

  it('展示统计概览和进度条', () => {
    render(<TasksTab selectedTeam={SELECTED_TEAM} />);

    expect(screen.getByRole('region', { name: '任务工作台摘要' })).toBeTruthy();
    expect(screen.getByText('任务编排面板')).toBeTruthy();
    expect(screen.getByText('完成/总数')).toBeTruthy();
    expect(screen.getByText('0/1')).toBeTruthy();
    expect(screen.getByLabelText('任务完成度 0%')).toBeTruthy();
  });

  it('没有任务但存在失败 handoff 时，看板展示失败原因与重试入口', async () => {
    state.emptyLanes = true;
    render(
      <TasksTab
        selectedTeam={{ ...SELECTED_TEAM, status: 'failed' }}
        failedHandoffs={[
          {
            id: 'handoff-failed',
            state: 'failed',
            fromRoleLayer: 'reception',
            toRoleLayer: 'pm1',
            failureReason: 'planning-generation-failed: 生成超时；需要用户介入',
            recoverableFailure: true,
            retryCount: 1,
            updatedAt: 1_000,
            toSessionId: 'session-pm1',
          },
        ]}
      />,
    );

    expect(screen.getByTestId('team-tab-failure-summary')).toBeTruthy();
    expect(screen.getByText('生成超时')).toBeTruthy();
    expect(screen.getByText('接待层 → 规划层')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '重试失败任务 handoff-failed' }));

    await waitFor(() => {
      expect(runRuntimeAlertRemediationMock).toHaveBeenCalledWith('handoff-failure', {
        handoffId: 'handoff-failed',
        sessionId: 'session-1',
      });
    });
  });

  it('没有失败 handoff 时不渲染失败摘要', () => {
    render(<TasksTab selectedTeam={SELECTED_TEAM} />);

    expect(screen.queryByTestId('team-tab-failure-summary')).toBeNull();
  });

  it('任务卡片标题折叠时限制两行，展开后展示完整标题与描述', () => {
    render(<TasksTab selectedTeam={SELECTED_TEAM} />);

    const title = screen.getByText('梳理需求');
    expect(title.getAttribute('title')).toBe('梳理需求');
    expect(title.style.webkitLineClamp).toBe('2');
    expect(title.style.overflowWrap).toBe('anywhere');

    fireEvent.click(screen.getByRole('button', { name: '展开任务详情' }));

    expect(title.style.webkitLineClamp).toBe('');
    expect(screen.getByText('确认边界')).toBeTruthy();
  });

  it('看板与列卡片区使用独立滚动容器类，避免长标题把卡片撑出列宽', () => {
    const { container } = render(<TasksTab selectedTeam={SELECTED_TEAM} />);

    expect(container.querySelector('.team-task-board')).toBeTruthy();
    expect(container.querySelectorAll('.team-task-lane-cards')).toHaveLength(3);
  });
});
