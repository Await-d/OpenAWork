import { useCallback, useEffect, useRef, useState } from 'react';
import { createTeamClient } from '@openAwork/web-client';
import type {
  TeamRuntimeReadModel,
  TeamRuntimeSessionRecord,
  TeamWorkspaceSummary,
} from '@openAwork/web-client';
import { useAuthStore } from '../../stores/auth/auth.js';
import {
  subscribeSessionListRefresh,
  subscribeSessionRunState,
} from '../../utils/session/session-list-events.js';

export interface TeamSidebarSession {
  id: string;
  title: string;
  updatedAt: string;
  stateStatus: string;
  workspacePath: string | null;
  teamWorkspaceId: string | null;
  paused?: boolean;
}

export interface TeamWorkspaceGroup {
  id: string;
  label: string;
  sessions: TeamSidebarSession[];
}

export interface UseTeamSidebarSessionsResult {
  sessions: TeamSidebarSession[];
  workspaceGroups: TeamWorkspaceGroup[];
  workspaces: TeamWorkspaceSummary[];
  /** 完整团队运行时快照（含澄清、handoff、任务组），供首页等总览视图复用。 */
  runtime: TeamRuntimeReadModel | null;
  loading: boolean;
  error: string | null;
  refresh: () => void;
}

const UNBOUND_GROUP_ID = '__unbound__';
const UNBOUND_GROUP_LABEL = '未绑定工作区';

export function parseTeamWorkspaceIdFromMetadata(metadataJson?: string | null): string | null {
  if (!metadataJson?.trim()) {
    return null;
  }

  try {
    const meta: unknown = JSON.parse(metadataJson);
    if (typeof meta !== 'object' || meta === null || !('teamWorkspaceId' in meta)) {
      return null;
    }
    const rawTeamWorkspaceId = meta.teamWorkspaceId;
    return typeof rawTeamWorkspaceId === 'string' && rawTeamWorkspaceId.trim()
      ? rawTeamWorkspaceId.trim()
      : null;
  } catch (caught: unknown) {
    if (caught instanceof SyntaxError) {
      return null;
    }
    throw caught;
  }
}

function buildWorkspaceGroups(
  sessions: readonly TeamSidebarSession[],
  workspaces: readonly TeamWorkspaceSummary[],
): TeamWorkspaceGroup[] {
  const groupsById = new Map<string, TeamSidebarSession[]>();
  for (const session of sessions) {
    const groupId = session.teamWorkspaceId ?? UNBOUND_GROUP_ID;
    groupsById.set(groupId, [...(groupsById.get(groupId) ?? []), session]);
  }

  const groups: TeamWorkspaceGroup[] = workspaces.map((workspace) => ({
    id: workspace.id,
    label: workspace.name,
    sessions: groupsById.get(workspace.id) ?? [],
  }));

  for (const workspace of workspaces) {
    groupsById.delete(workspace.id);
  }

  const unboundSessions = groupsById.get(UNBOUND_GROUP_ID);
  if (unboundSessions?.length) {
    groups.push({ id: UNBOUND_GROUP_ID, label: UNBOUND_GROUP_LABEL, sessions: unboundSessions });
    groupsById.delete(UNBOUND_GROUP_ID);
  }

  for (const [groupId, groupSessions] of groupsById) {
    groups.push({
      id: groupId,
      label: `工作区 ${groupId.slice(0, 8)}`,
      sessions: groupSessions,
    });
  }

  return groups;
}

function buildTeamSidebarSignature(
  sessions: readonly TeamSidebarSession[],
  workspaces: readonly TeamWorkspaceSummary[],
): string {
  const sessionParts = sessions.map((session) =>
    [
      session.id,
      session.title,
      session.updatedAt,
      session.stateStatus,
      session.workspacePath ?? '',
      session.teamWorkspaceId ?? '',
      session.paused ? '1' : '0',
    ].join('\u0001'),
  );
  const workspaceParts = workspaces.map((workspace) =>
    [
      workspace.id,
      workspace.name,
      workspace.description ?? '',
      workspace.visibility,
      workspace.defaultWorkingRoot ?? '',
      workspace.updatedAt,
    ].join('\u0001'),
  );
  return `${sessionParts.join('\u0002')}\u0003${workspaceParts.join('\u0002')}`;
}

export function useTeamSidebarSessions(): UseTeamSidebarSessionsResult {
  const accessToken = useAuthStore((s) => s.accessToken);
  const gatewayUrl = useAuthStore((s) => s.gatewayUrl);
  const [sessions, setSessions] = useState<TeamSidebarSession[]>([]);
  const [workspaceGroups, setWorkspaceGroups] = useState<TeamWorkspaceGroup[]>([]);
  const [workspaces, setWorkspaces] = useState<TeamWorkspaceSummary[]>([]);
  const [runtime, setRuntime] = useState<TeamRuntimeReadModel | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const mountedRef = useRef(false);
  const listSignatureRef = useRef('');
  const listScopeRef = useRef('');

  const listScope = `${accessToken ?? ''}:${gatewayUrl}`;
  // 刻意放进 effect，而不是渲染期顶层直接写 ref：渲染期读写 ref 会被 React Compiler
  // 判定为 "Cannot access refs during render" 并放弃优化本 hook（实测 3 个函数脱靶）。
  // effect 按声明顺序执行，本 effect 排在下方取数 effect 之前，因此取数时读到的
  // scope / 签名一定是重置后的值，行为与原写法等价。
  useEffect(() => {
    if (listScopeRef.current === listScope) return;
    listScopeRef.current = listScope;
    listSignatureRef.current = '';
  }, [listScope]);

  const refresh = useCallback(() => {
    setRefreshTick((value) => value + 1);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!accessToken || !gatewayUrl) {
      listSignatureRef.current = '';
      setSessions([]);
      setWorkspaceGroups([]);
      setWorkspaces([]);
      setRuntime(null);
      setLoading(false);
      setError(null);
      return;
    }

    let cancelled = false;
    const client = createTeamClient(gatewayUrl);
    if (listSignatureRef.current === '') {
      setLoading(true);
    }
    setError(null);

    void Promise.all([
      client.getRuntimeResult(accessToken),
      client.listWorkspacesResult(accessToken),
    ])
      .then(([runtimeResult, workspaceResult]) => {
        if (cancelled || !mountedRef.current) {
          return;
        }

        const nextWorkspaces =
          workspaceResult.ok && workspaceResult.workspaces ? workspaceResult.workspaces : [];

        if (!runtimeResult.ok || !runtimeResult.runtime) {
          listSignatureRef.current = '';
          setWorkspaces(nextWorkspaces);
          setRuntime(null);
          setError(runtimeResult.errorMessage ?? '加载团队会话失败');
          setSessions([]);
          setWorkspaceGroups(buildWorkspaceGroups([], nextWorkspaces));
          setLoading(false);
          return;
        }

        const nextSessions = runtimeResult.runtime.sessions
          .filter((session: TeamRuntimeSessionRecord) => session.parentSessionId === null)
          .map((session: TeamRuntimeSessionRecord) => ({
            id: session.id,
            title: session.title ?? '未命名团队会话',
            updatedAt: session.updatedAt,
            stateStatus: session.stateStatus,
            workspacePath: session.workspacePath,
            teamWorkspaceId: parseTeamWorkspaceIdFromMetadata(session.metadataJson),
            paused: session.paused === true,
          }))
          .sort((left, right) => {
            const leftTime = new Date(left.updatedAt).getTime() || 0;
            const rightTime = new Date(right.updatedAt).getTime() || 0;
            return rightTime - leftTime;
          });

        setRuntime(runtimeResult.runtime);
        const nextSignature = buildTeamSidebarSignature(nextSessions, nextWorkspaces);
        if (nextSignature !== listSignatureRef.current) {
          listSignatureRef.current = nextSignature;
          setWorkspaces(nextWorkspaces);
          setSessions(nextSessions);
          setWorkspaceGroups(buildWorkspaceGroups(nextSessions, nextWorkspaces));
        }
        setLoading(false);
      })
      .catch((caught: unknown) => {
        if (cancelled || !mountedRef.current) {
          return;
        }
        listSignatureRef.current = '';
        setError(caught instanceof Error ? caught.message : '网络异常，加载团队会话失败。');
        setRuntime(null);
        setSessions([]);
        setWorkspaceGroups([]);
        setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [accessToken, gatewayUrl, refreshTick]);

  useEffect(() => subscribeSessionListRefresh(refresh), [refresh]);

  // 与 chat 侧 `useSessions` 同口径：`session.state.changed` 到达时立即把这一条会话的
  // 运行态写回侧栏，而不是等下一拍 `/team/runtime` 刷新（15s 级）。否则团队会话实际
  // 已经停止、侧栏仍显示「进行中 / 运行中」。
  useEffect(() => {
    return subscribeSessionRunState((sessionId, state) => {
      setSessions((previous) => {
        let changed = false;
        const next = previous.map((session) => {
          if (session.id !== sessionId || session.stateStatus === state) return session;
          changed = true;
          return { ...session, stateStatus: state };
        });
        return changed ? next : previous;
      });
      setWorkspaceGroups((groups) => {
        let changed = false;
        const next = groups.map((group) => {
          let groupChanged = false;
          const nextSessions = group.sessions.map((session) => {
            if (session.id !== sessionId || session.stateStatus === state) return session;
            groupChanged = true;
            return { ...session, stateStatus: state };
          });
          if (!groupChanged) return group;
          changed = true;
          return { ...group, sessions: nextSessions };
        });
        return changed ? next : groups;
      });
      setRuntime((previous) => {
        if (!previous) return previous;
        let changed = false;
        const nextSessions = previous.sessions.map((session) => {
          if (session.id !== sessionId || session.stateStatus === state) return session;
          changed = true;
          return { ...session, stateStatus: state };
        });
        return changed ? { ...previous, sessions: nextSessions } : previous;
      });
    });
  }, []);

  return { sessions, workspaceGroups, workspaces, runtime, loading, error, refresh };
}
