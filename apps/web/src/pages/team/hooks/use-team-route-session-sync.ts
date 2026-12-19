import { useEffect, useRef } from 'react';
import {
  buildTeamSessionRoute,
  resolveTeamSessionFromRoute,
  resolveTeamSessionWorkspacePath,
  resolveTeamWorkspaceIdForWorkspacePath,
} from '../../../utils/session/team-session-route.js';

type TeamRouteGroup = Parameters<typeof resolveTeamSessionFromRoute>[0]['groups'][number];
type TeamRouteWorkspace = Parameters<
  typeof resolveTeamWorkspaceIdForWorkspacePath
>[0]['workspaces'][number];

export interface UseTeamRouteSessionSyncInput {
  readonly active: boolean;
  readonly defaultSessionId: string;
  readonly groups: readonly TeamRouteGroup[];
  readonly navigate: (to: string, options?: { readonly replace?: boolean }) => void;
  readonly onSessionSwitch?: () => void;
  readonly searchParams: URLSearchParams;
  readonly selectTeam: (id: string) => void;
  readonly selectedTeamId: string;
  readonly setSearchParams: (
    nextInit: URLSearchParams,
    navigateOptions?: { readonly replace?: boolean },
  ) => void;
  readonly setSelectedTeamId: (id: string) => void;
  readonly teamWorkspaceId: string | undefined;
  readonly userSelectedTeamRef: { current: boolean };
  readonly workspaces: readonly TeamRouteWorkspace[];
}

/**
 * 把团队页 URL 的 `sessionId` 同步到当前选中会话。
 *
 * 首次进入时沿用默认会话恢复逻辑；TeamPageV2 会被路由缓存复用，所以从首页等
 * 其他页面带着新的 `sessionId` 返回时（缓存重新激活）也必须重新对齐选中会话，
 * 否则页面仍停在离开前的那条会话，深链 tab 也无法落到目标会话上。
 *
 * 页面处于活跃状态时的普通 URL 变化不主动反向覆盖本地选中态，避免内部切会话的
 * 一帧（selectedTeamId 已更新、searchParams 尚未提交）被旧 URL 拉回去。
 */
export function useTeamRouteSessionSync(input: UseTeamRouteSessionSyncInput): void {
  const wasActiveRef = useRef(false);
  const pendingReactivationRef = useRef(false);
  const {
    active,
    defaultSessionId,
    groups,
    navigate,
    onSessionSwitch,
    searchParams,
    selectTeam,
    selectedTeamId,
    setSearchParams,
    setSelectedTeamId,
    teamWorkspaceId,
    userSelectedTeamRef,
    workspaces,
  } = input;

  useEffect(() => {
    const becameActive = active && !wasActiveRef.current;
    wasActiveRef.current = active;
    if (!active) {
      return;
    }
    if (becameActive) {
      pendingReactivationRef.current = true;
    }
    if (!groups.length) {
      return;
    }
    if (selectedTeamId && !pendingReactivationRef.current) {
      return;
    }

    const requestedSessionId = searchParams.get('sessionId');
    const routeSessionId = resolveTeamSessionFromRoute({
      defaultSessionId: teamWorkspaceId ? defaultSessionId : '',
      groups,
      requestedSessionId,
    });
    if (!routeSessionId) {
      return;
    }
    pendingReactivationRef.current = false;

    if (selectedTeamId !== routeSessionId) {
      // 该 ref 由调用方持有并显式传入，用于区分用户选择与路由同步触发的会话切换。
      // eslint-disable-next-line react-compiler/react-compiler
      userSelectedTeamRef.current = true;
      onSessionSwitch?.();
      setSelectedTeamId(routeSessionId);
      selectTeam(routeSessionId);
    }

    if (!teamWorkspaceId) {
      // `/team` 入口缺少工作区 id：反推会话归属的工作区并写入路径，
      // 否则刷新会退回到默认欢迎页。
      const derivedWorkspaceId = resolveTeamWorkspaceIdForWorkspacePath({
        workspacePath: resolveTeamSessionWorkspacePath({
          groups,
          sessionId: routeSessionId,
        }),
        workspaces,
      });
      if (derivedWorkspaceId) {
        navigate(buildTeamSessionRoute(derivedWorkspaceId, routeSessionId), { replace: true });
        return;
      }
    }

    if (requestedSessionId !== routeSessionId) {
      const nextSearchParams = new URLSearchParams(searchParams);
      nextSearchParams.set('sessionId', routeSessionId);
      setSearchParams(nextSearchParams, { replace: true });
    }
  }, [
    active,
    defaultSessionId,
    groups,
    navigate,
    onSessionSwitch,
    searchParams,
    selectTeam,
    selectedTeamId,
    setSearchParams,
    setSelectedTeamId,
    teamWorkspaceId,
    userSelectedTeamRef,
    workspaces,
  ]);
}
