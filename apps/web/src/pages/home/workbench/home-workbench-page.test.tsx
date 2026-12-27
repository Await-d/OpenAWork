// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSessions } from '../../../hooks/workspace/useSessions.js';
import { useTeamSidebarSessions } from '../../../hooks/workspace/useTeamSidebarSessions.js';
import HomeWorkbenchPage from './HomeWorkbenchPage.js';
import { useHomeWorkbenchActions } from './use-home-workbench-actions.js';

vi.mock('../../../hooks/workspace/useSessions.js', () => ({
  useSessions: vi.fn(),
}));

vi.mock('../../../hooks/workspace/useTeamSidebarSessions.js', () => ({
  useTeamSidebarSessions: vi.fn(),
}));

vi.mock('../../../stores/ui/uiState.js', () => ({
  useUIStateStore: (selector: (state: { pinnedSessions: string[] }) => unknown) =>
    selector({ pinnedSessions: [] }),
}));

vi.mock('./use-home-workbench-actions.js', () => ({
  useHomeWorkbenchActions: vi.fn(),
}));

const createTaskMock = vi.fn(async () => true);
const fetchSessionsMock = vi.fn(async () => undefined);
const refreshTeamMock = vi.fn();

function mockWorkbenchData(options?: { readonly empty?: boolean }): void {
  if (options?.empty) {
    vi.mocked(useSessions).mockReturnValue({
      sessions: [],
      isLoadingSessions: false,
      sessionsError: null,
      fetchSessions: fetchSessionsMock,
    } as unknown as ReturnType<typeof useSessions>);
    vi.mocked(useTeamSidebarSessions).mockReturnValue({
      sessions: [],
      workspaces: [],
      workspaceGroups: [],
      runtime: null,
      loading: false,
      error: null,
      refresh: refreshTeamMock,
    } as unknown as ReturnType<typeof useTeamSidebarSessions>);
    return;
  }

  vi.mocked(useSessions).mockReturnValue({
    sessions: [
      {
        id: 'chat-running',
        title: '实现画布首页',
        state_status: 'running',
        updated_at: '2026-12-19T10:00:00.000Z',
        metadata_json: JSON.stringify({ workingDirectory: '/work/acme' }),
      },
      {
        id: 'chat-paused',
        title: '权限回归修复',
        state_status: 'paused',
        updated_at: '2026-12-19T09:00:00.000Z',
        metadata_json: JSON.stringify({ workingDirectory: '/work/acme' }),
      },
    ],
    isLoadingSessions: false,
    sessionsError: null,
    fetchSessions: fetchSessionsMock,
  } as unknown as ReturnType<typeof useSessions>);

  vi.mocked(useTeamSidebarSessions).mockReturnValue({
    sessions: [
      {
        id: 'team-1',
        title: '确认视觉规范',
        stateStatus: 'idle',
        updatedAt: '2026-12-19T11:00:00.000Z',
        workspacePath: '/work/acme',
        teamWorkspaceId: 'ws-1',
      },
    ],
    workspaces: [
      {
        id: 'ws-1',
        name: 'Acme Studio',
        defaultWorkingRoot: '/work/acme',
      },
    ],
    workspaceGroups: [],
    runtime: {
      sessions: [{ id: 'team-1', parentSessionId: null }],
      clarifications: [
        {
          id: 'clarification-1',
          sessionId: 'team-1',
          status: 'pending',
          question: '是否保留旧入口？',
          createdAt: 1,
        },
      ],
      handoffs: [],
    },
    loading: false,
    error: null,
    refresh: refreshTeamMock,
  } as unknown as ReturnType<typeof useTeamSidebarSessions>);
}

function renderPage() {
  return render(
    <MemoryRouter>
      <HomeWorkbenchPage />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  createTaskMock.mockClear();
  createTaskMock.mockResolvedValue(true);
  fetchSessionsMock.mockClear();
  refreshTeamMock.mockClear();
  vi.mocked(useHomeWorkbenchActions).mockReturnValue({
    createTask: createTaskMock,
  });
  mockWorkbenchData();
});

afterEach(() => {
  cleanup();
});

describe('HomeWorkbenchPage', () => {
  it('渲染待处理中心、项目分组，并把卡片链接到真实会话路由', () => {
    renderPage();

    expect(screen.getByRole('heading', { name: '待处理' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'acme' })).toBeTruthy();
    expect(screen.getByText('是否保留旧入口？')).toBeTruthy();

    expect(screen.getByRole('link', { name: /实现画布首页/ }).getAttribute('href')).toBe(
      '/chat/chat-running',
    );
    expect(screen.getByRole('link', { name: /权限回归修复/ }).getAttribute('href')).toBe(
      '/chat/chat-paused',
    );
    expect(screen.getByRole('link', { name: /确认视觉规范/ }).getAttribute('href')).toBe(
      '/team/ws-1?sessionId=team-1&tab=artifacts',
    );
  });

  it('点击待处理筛选只保留待处理分组，点击顶部待处理按钮也切换到待处理', () => {
    renderPage();

    fireEvent.click(screen.getByRole('button', { name: '待处理 2' }));

    expect(screen.getByRole('heading', { name: '待处理' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'acme' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '全部 3' }));
    expect(screen.getByRole('heading', { name: 'acme' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /查看待处理任务，共 2 项/ }));
    expect(screen.queryByRole('heading', { name: 'acme' })).toBeNull();
  });

  it('搜索按标题和项目过滤任务，并展示无匹配空态', () => {
    renderPage();

    const search = screen.getByRole('searchbox', { name: '搜索任务、项目或 Agent' });
    fireEvent.change(search, { target: { value: '视觉' } });

    expect(screen.getByRole('link', { name: /确认视觉规范/ })).toBeTruthy();
    expect(screen.queryByRole('link', { name: /实现画布首页/ })).toBeNull();

    fireEvent.change(search, { target: { value: '不存在的任务' } });
    expect(screen.getByRole('heading', { name: '没有找到匹配的任务' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '清除筛选' }));
    expect(screen.getByRole('link', { name: /实现画布首页/ })).toBeTruthy();
  });

  it('在底部 composer 输入并提交后调用创建动作并清空输入', async () => {
    renderPage();

    const textarea = screen.getByRole('textbox', { name: '描述新任务' });
    fireEvent.change(textarea, { target: { value: '补一个首页空态' } });
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }));

    await waitFor(() => {
      expect(createTaskMock).toHaveBeenCalledWith({
        text: '补一个首页空态',
        project: expect.objectContaining({
          key: 'chat:/work/acme',
          kind: 'chat',
        }),
      });
    });
    await waitFor(() => {
      expect((textarea as HTMLTextAreaElement).value).toBe('');
    });
  });

  it('标题区必须渲染在 .wb-canvas 容器内，吸顶搜索条留在容器外', () => {
    const { container } = renderPage();

    const canvas = container.querySelector('.wb-canvas');
    expect(canvas).not.toBeNull();
    // 窄容器下「标题区纵向堆叠」的规则挂在 `@container wb-canvas (max-width: 1080px)` 上；
    // 标题区一旦挪到容器外，查询命不中，小屏下标题会被筛选控件挤成 0 宽、逐字竖排。
    expect(canvas?.querySelector('.wb-header')).not.toBeNull();
    expect(canvas?.querySelector('.wb-controls')).not.toBeNull();
    // 吸顶搜索条是 `.wb-scroll` 的直接子元素（全宽吸顶），不能塞进带 max-width 的容器里。
    const topbar = container.querySelector('.wb-topbar');
    expect(topbar).not.toBeNull();
    expect(canvas?.contains(topbar)).toBe(false);
  });

  it('没有任务时展示空态', () => {
    mockWorkbenchData({ empty: true });
    renderPage();

    expect(screen.getByRole('heading', { name: '还没有任务' })).toBeTruthy();
  });
});
