import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import {
  useTeamRouteSessionSync,
  type UseTeamRouteSessionSyncInput,
} from './use-team-route-session-sync.js';

const GROUPS = [
  {
    workspacePath: '/work/acme',
    sessions: [{ id: 'team-a' }, { id: 'team-b' }],
  },
];

function createInput(
  overrides: Partial<UseTeamRouteSessionSyncInput> = {},
): UseTeamRouteSessionSyncInput {
  const searchParams = new URLSearchParams('sessionId=team-b');
  return {
    active: true,
    defaultSessionId: 'team-a',
    groups: GROUPS,
    navigate: vi.fn(),
    searchParams,
    selectTeam: vi.fn(),
    selectedTeamId: '',
    setSearchParams: vi.fn(),
    setSelectedTeamId: vi.fn(),
    teamWorkspaceId: 'ws-1',
    userSelectedTeamRef: { current: false },
    workspaces: [{ id: 'ws-1', defaultWorkingRoot: '/work/acme' }],
    ...overrides,
  };
}

describe('useTeamRouteSessionSync', () => {
  it('首次进入时按 URL 里的 sessionId 选中目标会话', () => {
    const input = createInput();
    renderHook(() => useTeamRouteSessionSync(input));

    expect(input.setSelectedTeamId).toHaveBeenCalledWith('team-b');
    expect(input.selectTeam).toHaveBeenCalledWith('team-b');
    expect(input.userSelectedTeamRef.current).toBe(true);
    expect(input.setSearchParams).not.toHaveBeenCalled();
  });

  it('缓存页面重新激活时用新 URL 的 sessionId 对齐旧选中态', () => {
    const userSelectedTeamRef = { current: false };
    const setSelectedTeamId = vi.fn();
    const onSessionSwitch = vi.fn();
    const input = createInput({
      active: false,
      onSessionSwitch,
      selectedTeamId: 'team-a',
      setSelectedTeamId,
      userSelectedTeamRef,
    });
    const { rerender } = renderHook(
      (props: UseTeamRouteSessionSyncInput) => useTeamRouteSessionSync(props),
      { initialProps: input },
    );

    rerender({
      ...input,
      active: true,
      searchParams: new URLSearchParams('sessionId=team-b&tab=artifacts'),
    });

    expect(onSessionSwitch).toHaveBeenCalledTimes(1);
    expect(setSelectedTeamId).toHaveBeenCalledWith('team-b');
    expect(userSelectedTeamRef.current).toBe(true);
  });

  it('目标会话已是当前选中会话时不触发切换回调', () => {
    const onSessionSwitch = vi.fn();
    const input = createInput({
      active: false,
      onSessionSwitch,
      selectedTeamId: 'team-b',
    });
    const { rerender } = renderHook(
      (props: UseTeamRouteSessionSyncInput) => useTeamRouteSessionSync(props),
      { initialProps: input },
    );

    rerender({ ...input, active: true });

    expect(onSessionSwitch).not.toHaveBeenCalled();
  });

  it('活跃页面内部切会话的瞬时 URL 滞后不会把选中态拉回去', () => {
    const setSelectedTeamId = vi.fn();
    const input = createInput({
      active: true,
      selectedTeamId: 'team-a',
      setSelectedTeamId,
      searchParams: new URLSearchParams('sessionId=team-a'),
    });
    const { rerender } = renderHook(
      (props: UseTeamRouteSessionSyncInput) => useTeamRouteSessionSync(props),
      { initialProps: input },
    );

    rerender({
      ...input,
      selectedTeamId: 'team-b',
      searchParams: new URLSearchParams('sessionId=team-a'),
    });

    expect(setSelectedTeamId).not.toHaveBeenCalledWith('team-a');
  });

  it('缺少工作区路径时反推并写入团队工作区路由', () => {
    const navigate = vi.fn();
    const input = createInput({
      navigate,
      teamWorkspaceId: undefined,
    });
    renderHook(() => useTeamRouteSessionSync(input));

    expect(navigate).toHaveBeenCalledWith('/team/ws-1?sessionId=team-b', { replace: true });
  });

  it('群组数据尚未加载时等待，加载后再应用激活同步', () => {
    const setSelectedTeamId = vi.fn();
    const input = createInput({
      active: false,
      selectedTeamId: 'team-a',
      setSelectedTeamId,
      groups: [],
    });
    const { rerender } = renderHook(
      (props: UseTeamRouteSessionSyncInput) => useTeamRouteSessionSync(props),
      { initialProps: input },
    );

    rerender({ ...input, active: true, groups: [] });
    expect(setSelectedTeamId).not.toHaveBeenCalled();

    rerender({ ...input, active: true, groups: GROUPS });
    expect(setSelectedTeamId).toHaveBeenCalledWith('team-b');
  });

  it('切换团队工作区时清掉旧工作区选中态（新工作区没有默认会话）', () => {
    const setSelectedTeamId = vi.fn();
    const selectTeam = vi.fn();
    const input = createInput({
      defaultSessionId: 'team-a',
      searchParams: new URLSearchParams(),
      selectedTeamId: 'team-a',
      setSelectedTeamId,
      selectTeam,
      teamWorkspaceId: 'ws-1',
      workspaces: [
        { id: 'ws-1', defaultWorkingRoot: '/work/acme' },
        { id: 'ws-empty', defaultWorkingRoot: '/work/empty' },
      ],
    });
    const { rerender } = renderHook(
      (props: UseTeamRouteSessionSyncInput) => useTeamRouteSessionSync(props),
      { initialProps: input },
    );
    setSelectedTeamId.mockClear();
    selectTeam.mockClear();

    rerender({
      ...input,
      defaultSessionId: '',
      teamWorkspaceId: 'ws-empty',
    });

    expect(setSelectedTeamId).toHaveBeenCalledWith('');
    expect(selectTeam).toHaveBeenCalledWith('');
  });

  it('切换团队工作区时自动选中新工作区的默认会话', () => {
    const setSelectedTeamId = vi.fn();
    const selectTeam = vi.fn();
    const input = createInput({
      defaultSessionId: 'team-a',
      searchParams: new URLSearchParams(),
      selectedTeamId: 'team-a',
      setSelectedTeamId,
      selectTeam,
      teamWorkspaceId: 'ws-1',
      workspaces: [
        { id: 'ws-1', defaultWorkingRoot: '/work/acme' },
        { id: 'ws-2', defaultWorkingRoot: '/work/beta' },
      ],
    });
    const { rerender } = renderHook(
      (props: UseTeamRouteSessionSyncInput) => useTeamRouteSessionSync(props),
      { initialProps: input },
    );
    setSelectedTeamId.mockClear();
    selectTeam.mockClear();

    rerender({
      ...input,
      defaultSessionId: 'beta-root',
      groups: [...GROUPS, { workspacePath: '/work/beta', sessions: [{ id: 'beta-root' }] }],
      selectedTeamId: 'team-a',
      teamWorkspaceId: 'ws-2',
    });

    expect(setSelectedTeamId).toHaveBeenCalledWith('beta-root');
    expect(selectTeam).toHaveBeenCalledWith('beta-root');
  });

  it('URL 中残留的其他工作区 sessionId 不会被选中', () => {
    const setSelectedTeamId = vi.fn();
    const input = createInput({
      defaultSessionId: 'beta-root',
      groups: [...GROUPS, { workspacePath: '/work/beta', sessions: [{ id: 'beta-root' }] }],
      searchParams: new URLSearchParams('sessionId=team-b'),
      setSelectedTeamId,
      teamWorkspaceId: 'ws-2',
      workspaces: [
        { id: 'ws-1', defaultWorkingRoot: '/work/acme' },
        { id: 'ws-2', defaultWorkingRoot: '/work/beta' },
      ],
    });
    renderHook(() => useTeamRouteSessionSync(input));

    expect(setSelectedTeamId).toHaveBeenCalledWith('beta-root');
    expect(setSelectedTeamId).not.toHaveBeenCalledWith('team-b');
    expect(input.setSearchParams).toHaveBeenCalledWith(expect.any(URLSearchParams), {
      replace: true,
    });
    const params = (input.setSearchParams as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0] as
      URLSearchParams | undefined;
    expect(params?.get('sessionId')).toBe('beta-root');
  });

  it('共用根目录的工作区按 metadata 归属拒绝另一个工作区的 sessionId', () => {
    const setSelectedTeamId = vi.fn();
    const workspaces = [
      { id: 'ws-gm', defaultWorkingRoot: '/work/game' },
      { id: 'ws-game', defaultWorkingRoot: '/work/game' },
    ];
    const input = createInput({
      defaultSessionId: '',
      groups: [{ workspacePath: '/work/game', sessions: [{ id: 'game-root' }] }],
      searchParams: new URLSearchParams('sessionId=game-root'),
      sessionWorkspaceIds: new Map([['game-root', 'ws-game']]),
      setSelectedTeamId,
      teamWorkspaceId: 'ws-gm',
      workspaces,
    });
    renderHook(() => useTeamRouteSessionSync(input));

    expect(setSelectedTeamId).not.toHaveBeenCalledWith('game-root');
  });
});
