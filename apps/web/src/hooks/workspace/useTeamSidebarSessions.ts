import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createTeamClient } from '@openAwork/web-client';
import type {
  TeamRuntimeReadModel,
  TeamRuntimeSessionRecord,
  TeamWorkspaceSummary,
} from '@openAwork/web-client';
import { useAuthStore } from '../../stores/auth/auth.js';
import { useHandoffStore, useTeamEventsConnectionStore } from '../../stores/team/team-events.js';
import type { HandoffEntry } from '../../stores/team/team-events.js';
import {
  subscribeSessionListRefresh,
  subscribeSessionRunState,
} from '../../utils/session/session-list-events.js';
import { resolveSessionTreeTeamRuntimeStatus } from '../../pages/team/runtime/data/team-runtime-status.js';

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

/**
 * 从团队运行时快照（叠加 team-events 实时状态）派生侧栏展示的团队会话。
 *
 * 对齐团队页 `/team` 的口径：团队会话是否「活跃」不能只看根会话自己的
 * `state_status`——角色实例是子会话、任务通过 handoff / runtimeTask 推进，
 * 根会话回合结束后仍可能有子会话在跑。团队页的 `buildRuntimeSessionStatuses`
 * 用 `resolveSessionTreeTeamRuntimeStatus` 聚合整棵树；侧栏此前直接用根会话的
 * 原始 `state_status`，于是团队在跑时侧栏仍显示空闲，和 chat 会话列表的
 * 活跃态表现脱节。
 */
function buildTeamSidebarSessions(
  runtime: TeamRuntimeReadModel | null,
  live: {
    handoffs: ReadonlyMap<string, HandoffEntry>;
    connected: boolean;
  },
): TeamSidebarSession[] {
  if (!runtime) {
    return [];
  }

  const runtimeTasks = (runtime.runtimeTaskGroups ?? []).flatMap((group) => group.tasks ?? []);
  // team-events 连接中时把实时 store 叠加到快照上（handoff 完成 / 暂停会先于 15s 轮询到达），
  // 按 id 合并而非整体替换——实时快照只覆盖当前工作区，其它工作区的 handoff 仍要保留。
  // 离开 team 路由后连接断开，store 里可能留着上一次的陈旧记录，此时只用快照。
  const handoffsById = new Map<string, (typeof runtime.handoffs)[number] | HandoffEntry>();
  for (const handoff of runtime.handoffs ?? []) {
    handoffsById.set(handoff.id, handoff);
  }
  if (live.connected) {
    for (const [handoffId, handoff] of live.handoffs) {
      handoffsById.set(handoffId, handoff);
    }
  }
  const handoffs = Array.from(handoffsById.values());

  return runtime.sessions
    .filter((session: TeamRuntimeSessionRecord) => session.parentSessionId === null)
    .map((session: TeamRuntimeSessionRecord) => ({
      id: session.id,
      title: session.title ?? '未命名团队会话',
      updatedAt: session.updatedAt,
      stateStatus: resolveSessionTreeTeamRuntimeStatus({
        rootSessionId: session.id,
        paused: session.paused ?? false,
        stateStatus: session.stateStatus,
        sessions: runtime.sessions,
        handoffs,
        runtimeTasks,
      }),
      workspacePath: session.workspacePath,
      teamWorkspaceId: parseTeamWorkspaceIdFromMetadata(session.metadataJson),
      paused: session.paused === true,
    }))
    .sort((left, right) => {
      const leftTime = new Date(left.updatedAt).getTime() || 0;
      const rightTime = new Date(right.updatedAt).getTime() || 0;
      return rightTime - leftTime;
    });
}

export function useTeamSidebarSessions(): UseTeamSidebarSessionsResult {
  const accessToken = useAuthStore((s) => s.accessToken);
  const gatewayUrl = useAuthStore((s) => s.gatewayUrl);
  const [workspaces, setWorkspaces] = useState<TeamWorkspaceSummary[]>([]);
  const [runtime, setRuntime] = useState<TeamRuntimeReadModel | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const mountedRef = useRef(false);
  const snapshotLoadedRef = useRef(false);
  const listScopeRef = useRef('');
  const liveHandoffs = useHandoffStore((s) => s.handoffs);
  const teamEventsConnected = useTeamEventsConnectionStore((s) => s.state === 'connected');

  const listScope = `${accessToken ?? ''}:${gatewayUrl}`;
  // 刻意放进 effect，而不是渲染期顶层直接写 ref：渲染期读写 ref 会被 React Compiler
  // 判定为 "Cannot access refs during render" 并放弃优化本 hook（实测 3 个函数脱靶）。
  // effect 按声明顺序执行，本 effect 排在下方取数 effect 之前，因此取数时读到的
  // scope / 已加载标记一定是重置后的值，行为与原写法等价。
  useEffect(() => {
    if (listScopeRef.current === listScope) return;
    listScopeRef.current = listScope;
    snapshotLoadedRef.current = false;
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
      snapshotLoadedRef.current = false;
      setWorkspaces([]);
      setRuntime(null);
      setLoading(false);
      setError(null);
      return;
    }

    let cancelled = false;
    const client = createTeamClient(gatewayUrl);
    if (!snapshotLoadedRef.current) {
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
          snapshotLoadedRef.current = false;
          setWorkspaces(nextWorkspaces);
          setRuntime(null);
          setError(runtimeResult.errorMessage ?? '加载团队会话失败');
          setLoading(false);
          return;
        }

        snapshotLoadedRef.current = true;
        setRuntime(runtimeResult.runtime);
        setWorkspaces(nextWorkspaces);
        setLoading(false);
      })
      .catch((caught: unknown) => {
        if (cancelled || !mountedRef.current) {
          return;
        }
        snapshotLoadedRef.current = false;
        setError(caught instanceof Error ? caught.message : '网络异常，加载团队会话失败。');
        setRuntime(null);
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
  // 这里更新的是整棵运行时快照里的会话（含角色子会话），根会话的展示状态由
  // `buildTeamSidebarSessions` 按会话树重新聚合——只匹配根会话会漏掉子会话起停。
  useEffect(() => {
    return subscribeSessionRunState((sessionId, state) => {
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

  const sessions = useMemo(
    () =>
      buildTeamSidebarSessions(runtime, {
        handoffs: liveHandoffs,
        connected: teamEventsConnected,
      }),
    [liveHandoffs, runtime, teamEventsConnected],
  );
  const workspaceGroups = useMemo(
    () => buildWorkspaceGroups(sessions, workspaces),
    [sessions, workspaces],
  );

  return { sessions, workspaceGroups, workspaces, runtime, loading, error, refresh };
}
