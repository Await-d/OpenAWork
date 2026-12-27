import { toServerIsoString } from '@openAwork/shared';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  createTeamClient,
  type CreateTeamMemberInput,
  type CreateTeamMessageInput,
  type CreateTeamSessionShareInput,
  type CreateTeamTaskInput,
  type SharedSessionDetailRecord,
  type SharedSessionSummaryRecord,
  type SessionTask,
  type TeamAuditLogRecord,
  type TeamMemberRecord,
  type TeamMessageRecord,
  type TeamRuntimeLoadResult,
  type TeamRuntimeReadModel,
  type TeamRuntimeSessionRecord,
  type TeamSessionShareRecord,
  type TeamTaskRecord,
  type UpdateTeamTaskInput,
} from '@openAwork/web-client';
import { useAuthStore } from '../../../stores/auth/auth.js';
import {
  hydrateClarificationStore,
  hydrateNotificationStore,
  hydrateTeamPlanningProgressStore,
  hydrateTeamRuntimeStores,
  useTeamNotificationStore,
  useTeamEventsConnectionStore,
} from '../../../stores/team/team-events.js';
import {
  hydrateTeamToolCallStore,
  hydrateTeamUsageStore,
  useTeamUsageStore,
} from '../../../stores/team/team-usage.js';
import {
  appendSharedSessionCommentPreview,
  applySharedSessionPermissionReplyPreview,
  applySharedSessionQuestionReplyPreview,
} from './shared-session-local-detail.js';
import {
  computeExponentialRetryDelay,
  formatRecoverableLoadError,
} from './recoverable-read-model.js';
import { useRecoverableRetryController } from './use-recoverable-retry.js';

const TEAM_RUNTIME_SNAPSHOT_RETRY_BASE_MS = 2_000;
const TEAM_RUNTIME_SNAPSHOT_RETRY_MAX_MS = 30_000;
const TEAM_RUNTIME_BACKGROUND_REFRESH_MS = 20_000;
const SHARED_SESSION_DETAIL_RETRY_BASE_MS = 2_000;
const SHARED_SESSION_DETAIL_RETRY_MAX_MS = 15_000;
const SHARED_SESSION_PRESENCE_RETRY_BASE_MS = 5_000;
const SHARED_SESSION_PRESENCE_RETRY_MAX_MS = 30_000;

export interface TeamActionFeedback {
  message: string;
  tone: 'error' | 'success';
}

export function computeTeamRuntimeSnapshotRetryDelay(attempt: number): number {
  return computeExponentialRetryDelay({
    attempt,
    baseMs: TEAM_RUNTIME_SNAPSHOT_RETRY_BASE_MS,
    maxMs: TEAM_RUNTIME_SNAPSHOT_RETRY_MAX_MS,
  });
}

export function formatTeamRuntimeLoadError(input: {
  hasCachedSnapshot: boolean;
  nextRetryAtMs?: number | null;
  result: Pick<TeamRuntimeLoadResult, 'errorMessage' | 'retryable'>;
}): string {
  return formatRecoverableLoadError({
    baseMessage: input.result.errorMessage ?? '加载团队运行时快照失败。',
    hasRetainedData: input.hasCachedSnapshot,
    nextRetryAtMs: input.nextRetryAtMs,
    retainedDataLabel: '快照',
    retryable: input.result.retryable,
  });
}

export function computeSharedSessionDetailRetryDelay(attempt: number): number {
  return computeExponentialRetryDelay({
    attempt,
    baseMs: SHARED_SESSION_DETAIL_RETRY_BASE_MS,
    maxMs: SHARED_SESSION_DETAIL_RETRY_MAX_MS,
  });
}

export function formatSharedSessionDetailLoadError(input: {
  hasCachedDetail: boolean;
  nextRetryAtMs?: number | null;
  result: { errorMessage?: string; retryable: boolean };
}): string {
  return formatRecoverableLoadError({
    baseMessage: input.result.errorMessage ?? '加载共享会话详情失败。',
    hasRetainedData: input.hasCachedDetail,
    nextRetryAtMs: input.nextRetryAtMs,
    retainedDataLabel: '详情',
    retryable: input.result.retryable,
  });
}

export function computeSharedSessionPresenceRetryDelay(attempt: number): number {
  return computeExponentialRetryDelay({
    attempt,
    baseMs: SHARED_SESSION_PRESENCE_RETRY_BASE_MS,
    maxMs: SHARED_SESSION_PRESENCE_RETRY_MAX_MS,
  });
}

export function formatSharedSessionPresenceLoadError(input: {
  errorMessage?: string | null;
  retryable: boolean;
}): string {
  return input.errorMessage?.trim() || '共享会话在线状态暂时无法刷新。';
}

function sortMembers(members: TeamMemberRecord[]): TeamMemberRecord[] {
  return members.toSorted((left, right) => left.createdAt.localeCompare(right.createdAt, 'zh-CN'));
}

function sortTasks(tasks: TeamTaskRecord[]): TeamTaskRecord[] {
  const statusRank: Record<TeamTaskRecord['status'], number> = {
    in_progress: 0,
    pending: 1,
    failed: 2,
    completed: 3,
  };

  return tasks.toSorted((left, right) => {
    const rankDelta = statusRank[left.status] - statusRank[right.status];
    if (rankDelta !== 0) {
      return rankDelta;
    }
    return (right.updatedAt ?? right.createdAt ?? '').localeCompare(
      left.updatedAt ?? left.createdAt ?? '',
      'zh-CN',
    );
  });
}

function mapRuntimeTasksToTeamTasks(tasks: SessionTask[]): TeamTaskRecord[] {
  return tasks
    .filter((task) => task.status !== 'cancelled')
    .map((task) => ({
      id: task.id,
      title: task.title,
      assigneeId: null,
      status:
        task.status === 'running'
          ? 'in_progress'
          : task.status === 'completed'
            ? 'completed'
            : task.status === 'failed'
              ? 'failed'
              : 'pending',
      priority: task.priority,
      result: task.result ?? task.errorMessage ?? null,
      createdAt: toServerIsoString(task.createdAt) ?? String(task.createdAt ?? ''),
      updatedAt: toServerIsoString(task.updatedAt) ?? String(task.updatedAt ?? ''),
    }));
}

function sortMessages(messages: TeamMessageRecord[]): TeamMessageRecord[] {
  return messages.toSorted((left, right) => left.timestamp - right.timestamp);
}

function sortSessionShares(shares: TeamSessionShareRecord[]): TeamSessionShareRecord[] {
  return shares.toSorted((left, right) => right.createdAt.localeCompare(left.createdAt, 'zh-CN'));
}

function sortAuditLogs(logs: TeamAuditLogRecord[]): TeamAuditLogRecord[] {
  return logs.toSorted((left, right) => right.createdAt.localeCompare(left.createdAt, 'zh-CN'));
}

function sortSharedSessions(sessions: SharedSessionSummaryRecord[]): SharedSessionSummaryRecord[] {
  return sessions.toSorted((left, right) =>
    right.shareUpdatedAt.localeCompare(left.shareUpdatedAt, 'zh-CN'),
  );
}

/**
 * 团队共享动作的统一包装：「置 busy / 清 error、feedback → try → catch 归一文案
 * → finally 清 busy」，成功返回 `refreshAndResolveFeedback` 的结果、失败返回 false。
 *
 * 必须留在模块级：React Compiler 1.0.0 不支持 `try/catch` 的 finally 子句、也不支持
 * try 内的值块（catch 里的 `reason instanceof Error ? … : …` 同样触发），本 hook 有 5 处
 * 这类 try，会让整个 hook 脱靶（实测）。语义逐字照搬：`run` 的全流程仍在 try 内，
 * catch 只做文案归一 + 写 error/feedback，finally 无条件清 busy。
 */
async function runTeamSharedActionOnce(ctx: {
  setBusy: (busy: boolean) => void;
  setError: (message: string | null) => void;
  setFeedback: (feedback: TeamActionFeedback | null) => void;
  /** catch 的兜底文案（`reason.message` 优先）。 */
  fallbackMessage: string;
  run: () => Promise<boolean>;
}): Promise<boolean> {
  ctx.setBusy(true);
  ctx.setError(null);
  ctx.setFeedback(null);
  try {
    return await ctx.run();
  } catch (reason) {
    const message = reason instanceof Error ? reason.message : ctx.fallbackMessage;
    ctx.setError(message);
    ctx.setFeedback({ message, tone: 'error' });
    return false;
  } finally {
    ctx.setBusy(false);
  }
}

/**
 * 等待共享的刷新 Promise，并在结束后回收 `refreshPromiseRef`。
 *
 * 同 `runTeamSharedActionOnce`：try/finally 必须留在模块级。语义逐字照搬——先登记
 * Promise，再 await，finally 里仅在「登记的还是这一个」时清空（避免清掉后来者）。
 */
async function awaitRefreshPromiseOnce(
  refreshPromise: Promise<boolean>,
  refreshPromiseRef: { current: Promise<boolean> | null },
): Promise<boolean> {
  refreshPromiseRef.current = refreshPromise;
  try {
    return await refreshPromise;
  } finally {
    if (refreshPromiseRef.current === refreshPromise) {
      refreshPromiseRef.current = null;
    }
  }
}

export function useTeamCollaboration(
  teamWorkspaceId?: string,
  options: { enabled?: boolean; autoSelectSharedSession?: boolean } = {},
) {
  const enabled = options.enabled ?? true;
  const autoSelectSharedSession = options.autoSelectSharedSession ?? true;
  const accessToken = useAuthStore((state) => state.accessToken);
  const gatewayUrl = useAuthStore((state) => state.gatewayUrl);
  const [auditLogs, setAuditLogs] = useState<TeamAuditLogRecord[]>([]);
  const [diagnostics, setDiagnostics] = useState<TeamRuntimeReadModel['diagnostics']>(undefined);
  const [members, setMembers] = useState<TeamMemberRecord[]>([]);
  const [tasks, setTasks] = useState<TeamTaskRecord[]>([]);
  const [messages, setMessages] = useState<TeamMessageRecord[]>([]);
  const [sessionShares, setSessionShares] = useState<TeamSessionShareRecord[]>([]);
  const [sharedSessions, setSharedSessions] = useState<SharedSessionSummaryRecord[]>([]);
  const [sessions, setSessions] = useState<TeamRuntimeSessionRecord[]>([]);
  const [selectedSharedSessionId, setSelectedSharedSessionId] = useState<string | null>(null);
  const [selectedSharedSession, setSelectedSharedSession] =
    useState<SharedSessionDetailRecord | null>(null);
  const [runtimeTasks, setRuntimeTasks] = useState<SessionTask[]>([]);
  const [runtimeTaskGroups, setRuntimeTaskGroups] = useState<
    TeamRuntimeReadModel['runtimeTaskGroups']
  >([]);
  const [runtimeTasksLoading, setRuntimeTasksLoading] = useState(false);
  const [sharedCommentBusy, setSharedCommentBusy] = useState(false);
  const [sharedOperateBusy, setSharedOperateBusy] = useState(false);
  const [sharedActionError, setSharedActionError] = useState<string | null>(null);
  const [sharedDetailError, setSharedDetailError] = useState<string | null>(null);
  const [sharedPresenceError, setSharedPresenceError] = useState<string | null>(null);
  const [sharedPresenceLastSyncedAt, setSharedPresenceLastSyncedAt] = useState<number | null>(null);
  const [sharedSessionLoading, setSharedSessionLoading] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<TeamActionFeedback | null>(null);
  const selectedSharedSessionIdRef = useRef<string | null>(null);
  const selectedSharedSessionRef = useRef<SharedSessionDetailRecord | null>(null);
  const snapshotLoadedRef = useRef(false);
  const refreshPromiseRef = useRef<Promise<boolean> | null>(null);
  // 「重试时再跑一次刷新」需要 refresh 自引用，而把 `void refresh()` 写在 refresh 自己的
  // useCallback 体内会触发 React Compiler 的 "Cannot access variable before it is
  // declared"（会让整个 hook 脱靶——修掉 try 族后暴露出来的真实问题）。按仓库既有惯例
  // （use-page-readiness.ts 的 `onReadyRef`）改成「ref 持有最新实现 + effect 同步」：
  // 重试回调读的是最新一次渲染的 refresh，语义等价（重试至少发生在一个宏任务之后）。
  const refreshRef = useRef<(() => Promise<boolean>) | null>(null);
  const {
    clearRetry: clearRuntimeSnapshotRetry,
    resetRetry: resetRuntimeSnapshotRetry,
    scheduleRetry: scheduleRuntimeSnapshotRetry,
  } = useRecoverableRetryController();
  const {
    clearRetry: clearSharedDetailRetry,
    resetRetry: resetSharedDetailRetry,
    scheduleRetry: scheduleSharedDetailRetry,
  } = useRecoverableRetryController();
  const [sharedDetailReloadTick, setSharedDetailReloadTick] = useState(0);
  const [sharedPresenceReloadTick, setSharedPresenceReloadTick] = useState(0);
  const {
    clearRetry: clearSharedPresenceRetry,
    resetRetry: resetSharedPresenceRetry,
    scheduleRetry: scheduleSharedPresenceRetry,
    nextRetryAtMs: sharedPresenceNextRetryAt,
  } = useRecoverableRetryController();
  const teamEventsRecoveredAt = useTeamEventsConnectionStore((state) => state.lastRecoveredAt);

  const client = useMemo(() => createTeamClient(gatewayUrl), [gatewayUrl]);
  const selectedSharedSessionKey = selectedSharedSession?.share.sessionId ?? null;
  const triggerSharedPresenceReload = useCallback(() => {
    setSharedPresenceReloadTick((tick) => tick + 1);
  }, []);

  useEffect(() => {
    selectedSharedSessionIdRef.current = selectedSharedSessionId;
  }, [selectedSharedSessionId]);

  useEffect(() => {
    selectedSharedSessionRef.current = selectedSharedSession;
  }, [selectedSharedSession]);

  const commitSelectedSharedSessionIfCurrent = useCallback(
    (sessionId: string, detail: SharedSessionDetailRecord | null) => {
      if (selectedSharedSessionIdRef.current !== sessionId) {
        return;
      }
      setSelectedSharedSession(detail);
    },
    [],
  );

  const patchSelectedSharedSessionIfCurrent = useCallback(
    (
      sessionId: string,
      updater: (current: SharedSessionDetailRecord | null) => SharedSessionDetailRecord | null,
    ) => {
      if (selectedSharedSessionIdRef.current !== sessionId) {
        return;
      }
      setSelectedSharedSession((current) => updater(current));
    },
    [],
  );

  const loadSelectedSharedSessionDetail = useCallback(
    async (sessionId: string) => {
      if (!accessToken) {
        return { ok: false, retryable: false, errorMessage: '未登录，无法读取共享会话详情。' };
      }
      return client.getSharedSessionDetailResult(accessToken, sessionId);
    },
    [accessToken, client],
  );

  const normalizeSnapshot = useCallback((runtime: TeamRuntimeReadModel): TeamRuntimeReadModel => {
    return {
      auditLogs: sortAuditLogs(runtime.auditLogs),
      clarifications: runtime.clarifications,
      diagnostics: runtime.diagnostics,
      handoffs: runtime.handoffs,
      members: sortMembers(runtime.members),
      messages: sortMessages(runtime.messages),
      notifications: runtime.notifications,
      ...(runtime.planningProgress ? { planningProgress: runtime.planningProgress } : {}),
      runtimeTaskGroups: runtime.runtimeTaskGroups,
      sessionShares: sortSessionShares(runtime.sessionShares),
      sharedSessions: sortSharedSessions(runtime.sharedSessions),
      sessions: runtime.sessions,
      tasks: sortTasks(runtime.tasks),
      ...(runtime.toolCallRecords ? { toolCallRecords: runtime.toolCallRecords } : {}),
      ...(runtime.usageRecords ? { usageRecords: runtime.usageRecords } : {}),
    };
  }, []);

  /**
   * 上一拍已应用快照的指纹。`GET /team/runtime` 是 20s 一次的轮询，而
   * `normalizeSnapshot` 里的 `sort*` 全是 `x.toSorted()`，每拍必然产生新数组
   * —— 于是 15 个 setter 与 4 个 zustand store hydrate 每拍都无条件执行，团队
   * 运行时整页跟着重渲染，即使服务端数据一字未变。
   *
   * 这里在写入前先算一次覆盖**全部**字段的指纹：与上一拍一致就直接返回，什么都
   * 不写，让下游 React / zustand 全部跳过。指纹只序列化一次（而非逐字段比较），
   * `normalizeSnapshot` 返回的是字面量对象、字段顺序固定，故结果稳定可比。
   */
  const snapshotFingerprintRef = useRef<string | null>(null);

  const applySnapshot = useCallback(
    (runtime: TeamRuntimeReadModel) => {
      const snapshot = normalizeSnapshot(runtime);
      const fingerprint = JSON.stringify(snapshot);
      if (fingerprint === snapshotFingerprintRef.current) {
        return;
      }
      snapshotFingerprintRef.current = fingerprint;
      setAuditLogs(snapshot.auditLogs);
      setDiagnostics(snapshot.diagnostics);
      setMembers(snapshot.members);
      setTasks(snapshot.tasks);
      setMessages(snapshot.messages);
      setRuntimeTaskGroups(snapshot.runtimeTaskGroups);
      setSessionShares(snapshot.sessionShares);
      setSharedSessions(snapshot.sharedSessions);
      setSessions(snapshot.sessions);
      hydrateNotificationStore(snapshot.notifications);
      hydrateClarificationStore(snapshot.clarifications);
      hydrateTeamPlanningProgressStore(snapshot.planningProgress);
      hydrateTeamRuntimeStores({
        handoffs: snapshot.handoffs,
        sessions: snapshot.sessions,
      });
      // 用持久化用量回灌内存 store，让"度量"tab 刷新后仍有历史 token / 费用 / 工具调用。
      hydrateTeamUsageStore(snapshot.usageRecords ?? []);
      hydrateTeamToolCallStore(snapshot.usageRecords ?? [], snapshot.toolCallRecords);
      snapshotLoadedRef.current = true;
    },
    [normalizeSnapshot],
  );

  const refresh = useCallback(async () => {
    if (refreshPromiseRef.current) {
      return refreshPromiseRef.current;
    }

    const refreshPromise = (async () => {
      clearRuntimeSnapshotRetry();

      if (!accessToken || !enabled) {
        snapshotLoadedRef.current = false;
        resetRuntimeSnapshotRetry();
        // 清空后必须让 applySnapshot 的早退失效，否则下一拍快照若与清空前一致
        // 就会被判为「无变化」而跳过写入，state 永远回不来。
        snapshotFingerprintRef.current = null;
        setAuditLogs([]);
        setDiagnostics(undefined);
        setMembers([]);
        setTasks([]);
        setMessages([]);
        setRuntimeTaskGroups([]);
        setSessionShares([]);
        setSharedSessions([]);
        setSessions([]);
        setSelectedSharedSessionId(null);
        setSelectedSharedSession(null);
        setRuntimeTasks([]);
        useTeamNotificationStore.getState().clear();
        hydrateClarificationStore([]);
        hydrateTeamPlanningProgressStore(undefined);
        hydrateTeamRuntimeStores({ handoffs: [], sessions: [] });
        // 完整清空用量 store（含 recent 调用日志）——登出 / 无会话时归零。
        useTeamUsageStore.getState().clear();
        setLoading(false);
        setError(null);
        return true;
      }

      const hasCachedSnapshot = snapshotLoadedRef.current;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        resetRuntimeSnapshotRetry();
        setLoading(false);
        setError(
          formatTeamRuntimeLoadError({
            hasCachedSnapshot,
            result: {
              errorMessage: '当前网络离线，团队运行时快照暂时不可用。',
              retryable: true,
            },
          }),
        );
        return false;
      }

      setLoading(!hasCachedSnapshot);
      setError(null);
      const result = await client.getRuntimeResult(
        accessToken,
        teamWorkspaceId ? { teamWorkspaceId } : undefined,
      );

      if (result.ok && result.runtime) {
        resetRuntimeSnapshotRetry();
        applySnapshot(result.runtime);
        setLoading(false);
        setError(null);
        return true;
      }

      const nextRetryAtMs = scheduleRuntimeSnapshotRetry({
        computeDelay: computeTeamRuntimeSnapshotRetryDelay,
        onRetry: () => {
          // 自引用改走 ref（见 refreshRef 声明处说明）。
          void refreshRef.current?.();
        },
        retryable: result.retryable,
      });
      setLoading(false);
      setError(
        formatTeamRuntimeLoadError({
          hasCachedSnapshot,
          nextRetryAtMs,
          result,
        }),
      );
      return false;
    })();

    // try/finally 下沉到模块级 `awaitRefreshPromiseOnce`（见其注释）。
    return awaitRefreshPromiseOnce(refreshPromise, refreshPromiseRef);
  }, [
    accessToken,
    applySnapshot,
    client,
    enabled,
    clearRuntimeSnapshotRetry,
    resetRuntimeSnapshotRetry,
    scheduleRuntimeSnapshotRetry,
    teamWorkspaceId,
  ]);

  // 把最新实现同步进 refreshRef（刻意放在 effect 里，不在渲染期直接赋值）；
  // 读取点只有重试回调，见 refreshRef 声明处说明。
  useEffect(() => {
    refreshRef.current = refresh;
  }, [refresh]);

  useEffect(() => {
    return () => {
      clearRuntimeSnapshotRetry();
    };
  }, [clearRuntimeSnapshotRetry]);

  useEffect(() => {
    if (!enabled || typeof window === 'undefined') {
      return;
    }

    const handleOnline = () => {
      resetRuntimeSnapshotRetry();
      resetSharedDetailRetry();
      resetSharedPresenceRetry();
      setSharedDetailReloadTick((tick) => tick + 1);
      triggerSharedPresenceReload();
      void refresh();
    };
    const handleOffline = () => {
      setLoading(false);
      setError(
        formatTeamRuntimeLoadError({
          hasCachedSnapshot: snapshotLoadedRef.current,
          result: {
            errorMessage: '当前网络离线，团队运行时快照暂时不可用。',
            retryable: true,
          },
        }),
      );
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, [
    enabled,
    refresh,
    resetRuntimeSnapshotRetry,
    resetSharedDetailRetry,
    resetSharedPresenceRetry,
    triggerSharedPresenceReload,
  ]);

  const refreshAndResolveFeedback = useCallback(
    async (successMessage: string) => {
      const refreshed = await refresh();
      setFeedback({
        message: refreshed
          ? successMessage
          : `${successMessage}，但最新运行时快照暂未刷新，系统会自动重试。`,
        tone: 'success',
      });
      return true;
    },
    [refresh],
  );

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // 当 teamWorkspaceId 变化时（切换工作区），立即清空旧数据，
  // 避免在新工作区 snapshot 加载完成前右侧内容体残留旧工作区的
  // messages / tasks / auditLogs 等。
  useEffect(() => {
    // 切换工作区清空后必须让 applySnapshot 的早退失效（理由同 refresh 内清空分支）。
    snapshotFingerprintRef.current = null;
    setAuditLogs([]);
    setDiagnostics(undefined);
    setMessages([]);
    setRuntimeTaskGroups([]);
    setSessionShares([]);
    setSharedSessions([]);
    setSessions([]);
    setRuntimeTasks([]);
    hydrateClarificationStore([]);
    hydrateTeamPlanningProgressStore(undefined);
    hydrateTeamRuntimeStores({ handoffs: [], sessions: [] });
    // 注意：不调用 useTeamUsageStore.clear()——用量数据是跨工作区累积的，
    // 清空会导致度量 tab 闪烁。也不清 members / tasks——它们会在 refresh
    // 完成后由 applySnapshot 覆盖，清空反而导致 UI 闪烁。
  }, [teamWorkspaceId]);

  useEffect(() => {
    if (!enabled || !accessToken || typeof window === 'undefined') {
      return;
    }

    const intervalId = window.setInterval(() => {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        return;
      }
      // 页面不可见时跳过：`/team/runtime` 是全量快照（messages / usageRecords /
      // toolCallRecords / auditLogs 全量），另有一条 30s 轮询也在拉同一个接口。
      // 后台两者叠加纯属浪费，用户切回前台时会立刻对齐。
      if (typeof document !== 'undefined' && document.hidden) {
        return;
      }
      void refresh();
    }, TEAM_RUNTIME_BACKGROUND_REFRESH_MS);

    return () => {
      window.clearInterval(intervalId);
    };
  }, [accessToken, enabled, refresh]);

  useEffect(() => {
    if (!teamEventsRecoveredAt || !accessToken || !enabled) {
      return;
    }
    resetRuntimeSnapshotRetry();
    resetSharedDetailRetry();
    resetSharedPresenceRetry();
    setSharedDetailReloadTick((tick) => tick + 1);
    triggerSharedPresenceReload();
    void refresh();
  }, [
    accessToken,
    enabled,
    refresh,
    resetRuntimeSnapshotRetry,
    resetSharedDetailRetry,
    resetSharedPresenceRetry,
    teamEventsRecoveredAt,
    triggerSharedPresenceReload,
  ]);

  const runMutation = useCallback(
    async (action: () => Promise<void>, successMessage: string) => {
      // try/catch/finally 下沉到模块级 `runTeamSharedActionOnce`（见其注释）。
      return runTeamSharedActionOnce({
        setBusy,
        setError,
        setFeedback,
        fallbackMessage: '团队协作操作失败',
        run: async () => {
          await action();
          return refreshAndResolveFeedback(successMessage);
        },
      });
    },
    [refreshAndResolveFeedback],
  );

  useEffect(() => {
    if (sharedSessions.length === 0) {
      if (selectedSharedSessionId) {
        return;
      }
      setSelectedSharedSession(null);
      return;
    }

    if (
      selectedSharedSessionId &&
      sharedSessions.some((session) => session.sessionId === selectedSharedSessionId)
    ) {
      return;
    }

    if (!autoSelectSharedSession) {
      setSelectedSharedSessionId(null);
      setSelectedSharedSession(null);
      return;
    }

    setSelectedSharedSessionId(sharedSessions[0]?.sessionId ?? null);
  }, [autoSelectSharedSession, selectedSharedSessionId, sharedSessions]);

  useEffect(() => {
    if (!accessToken || !selectedSharedSessionId) {
      resetSharedDetailRetry();
      resetSharedPresenceRetry();
      setSelectedSharedSession(null);
      setSharedSessionLoading(false);
      setSharedActionError(null);
      setSharedDetailError(null);
      setSharedPresenceError(null);
      setSharedPresenceLastSyncedAt(null);
      setRuntimeTasks([]);
      setRuntimeTasksLoading(false);
      return;
    }

    let cancelled = false;
    clearSharedDetailRetry();
    clearSharedPresenceRetry();
    setSelectedSharedSession((current) =>
      current && current.share.sessionId === selectedSharedSessionId ? current : null,
    );
    const hasCachedDetail = Boolean(
      selectedSharedSessionRef.current &&
      selectedSharedSessionRef.current.share.sessionId === selectedSharedSessionId,
    );
    if (!hasCachedDetail) {
      setSharedPresenceError(null);
      setSharedPresenceLastSyncedAt(null);
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      setSharedSessionLoading(false);
      setSharedDetailError(
        formatSharedSessionDetailLoadError({
          hasCachedDetail,
          result: {
            errorMessage: '当前网络离线，共享会话详情暂时不可用。',
            retryable: true,
          },
        }),
      );
      return () => {
        cancelled = true;
      };
    }

    setSharedSessionLoading(!hasCachedDetail);
    setSharedDetailError(null);
    loadSelectedSharedSessionDetail(selectedSharedSessionId)
      .then(async (result) => {
        if (!result.ok || !result.detail) {
          const nextRetryAtMs = scheduleSharedDetailRetry({
            computeDelay: computeSharedSessionDetailRetryDelay,
            onRetry: () => {
              setSharedDetailReloadTick((tick) => tick + 1);
            },
            retryable: result.retryable,
          });
          if (!cancelled) {
            setSharedDetailError(
              formatSharedSessionDetailLoadError({
                hasCachedDetail,
                nextRetryAtMs,
                result,
              }),
            );
            setSharedSessionLoading(false);
          }
          return;
        }

        resetSharedDetailRetry();
        if (!cancelled) {
          commitSelectedSharedSessionIfCurrent(selectedSharedSessionId, result.detail);
          setSharedDetailError(null);
          triggerSharedPresenceReload();
        }
      })
      .catch((reason) => {
        if (!cancelled) {
          const message = reason instanceof Error ? reason.message : '加载共享会话失败';
          setSharedDetailError(message);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setSharedSessionLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [
    accessToken,
    commitSelectedSharedSessionIfCurrent,
    loadSelectedSharedSessionDetail,
    selectedSharedSessionId,
    sharedDetailReloadTick,
    clearSharedPresenceRetry,
    client,
    clearSharedDetailRetry,
    resetSharedDetailRetry,
    resetSharedPresenceRetry,
    scheduleSharedDetailRetry,
    triggerSharedPresenceReload,
  ]);

  useEffect(() => {
    if (!accessToken || !selectedSharedSessionId) {
      setRuntimeTasks([]);
      setRuntimeTasksLoading(false);
      return;
    }

    let cancelled = false;
    setRuntimeTasks([]);
    setRuntimeTasksLoading(true);

    const matchingGroup = runtimeTaskGroups.find((group) =>
      group.sessionIds.includes(selectedSharedSessionId),
    );
    if (matchingGroup) {
      setRuntimeTasks(matchingGroup.tasks);
    }
    setRuntimeTasksLoading(false);

    return () => {
      cancelled = true;
    };
  }, [accessToken, selectedSharedSessionId, runtimeTaskGroups]);

  useEffect(() => {
    if (!accessToken || !selectedSharedSessionKey) {
      resetSharedPresenceRetry();
      return;
    }

    let cancelled = false;
    const syncPresence = async () => {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        if (!cancelled) {
          setSharedPresenceError('共享会话在线状态暂时无法刷新。');
          resetSharedPresenceRetry();
        }
        return;
      }
      const result = await client.touchSharedSessionPresenceResult(
        accessToken,
        selectedSharedSessionKey,
      );
      if (!result.ok || !result.presence) {
        if (!cancelled) {
          setSharedPresenceError(
            formatSharedSessionPresenceLoadError({
              errorMessage: result.errorMessage,
              retryable: result.retryable,
            }),
          );
          scheduleSharedPresenceRetry({
            computeDelay: computeSharedSessionPresenceRetryDelay,
            onRetry: () => {
              void syncPresence();
            },
            retryable: result.retryable,
          });
        }
        return;
      }
      if (!cancelled) {
        resetSharedPresenceRetry();
        setSharedPresenceError(null);
        setSharedPresenceLastSyncedAt(Date.now());
        setSelectedSharedSession((current) =>
          current && current.share.sessionId === selectedSharedSessionKey
            ? { ...current, presence: result.presence ?? [] }
            : current,
        );
      }
    };

    void syncPresence();
    const intervalId = window.setInterval(() => {
      void syncPresence();
    }, 30_000);

    return () => {
      cancelled = true;
      clearSharedPresenceRetry();
      window.clearInterval(intervalId);
    };
  }, [
    accessToken,
    clearSharedPresenceRetry,
    client,
    resetSharedPresenceRetry,
    scheduleSharedPresenceRetry,
    selectedSharedSessionKey,
    sharedPresenceReloadTick,
  ]);

  const createSharedSessionComment = useCallback(
    async (sessionId: string, input: { content: string }) => {
      if (!accessToken) {
        return false;
      }

      // try/catch/finally 下沉到模块级 `runTeamSharedActionOnce`（见其注释）。
      return runTeamSharedActionOnce({
        setBusy: setSharedCommentBusy,
        setError: setSharedActionError,
        setFeedback,
        fallbackMessage: '发送共享评论失败',
        run: async () => {
          const result = await client.createSharedSessionComment(accessToken, sessionId, input);
          patchSelectedSharedSessionIfCurrent(sessionId, (current) =>
            appendSharedSessionCommentPreview(current, { comment: result.comment, sessionId }),
          );
          if (result.detail) {
            commitSelectedSharedSessionIfCurrent(sessionId, result.detail);
          }
          return refreshAndResolveFeedback('已发送共享评论');
        },
      });
    },
    [
      accessToken,
      commitSelectedSharedSessionIfCurrent,
      client,
      patchSelectedSharedSessionIfCurrent,
      refreshAndResolveFeedback,
    ],
  );

  const replySharedSessionPermission = useCallback(
    async (
      sessionId: string,
      input: {
        alwaysOverride?: string[];
        decision: 'once' | 'session' | 'permanent' | 'reject';
        requestId: string;
      },
    ) => {
      if (!accessToken) {
        return false;
      }

      // try/catch/finally 下沉到模块级 `runTeamSharedActionOnce`（见其注释）。
      return runTeamSharedActionOnce({
        setBusy: setSharedOperateBusy,
        setError: setSharedActionError,
        setFeedback,
        fallbackMessage: '处理共享权限请求失败',
        run: async () => {
          const result = await client.replySharedSessionPermission(accessToken, sessionId, input);
          patchSelectedSharedSessionIfCurrent(sessionId, (current) =>
            applySharedSessionPermissionReplyPreview(current, {
              requestId: input.requestId,
              sessionId,
            }),
          );
          if (result.detail) {
            commitSelectedSharedSessionIfCurrent(sessionId, result.detail);
          }
          return refreshAndResolveFeedback('已处理共享权限请求');
        },
      });
    },
    [
      accessToken,
      commitSelectedSharedSessionIfCurrent,
      client,
      patchSelectedSharedSessionIfCurrent,
      refreshAndResolveFeedback,
    ],
  );

  const replySharedQuestion = useCallback(
    async (
      sessionId: string,
      input: { answers?: string[][]; requestId: string; status: 'answered' | 'dismissed' },
    ) => {
      if (!accessToken) {
        return false;
      }

      // try/catch/finally 下沉到模块级 `runTeamSharedActionOnce`（见其注释）。
      return runTeamSharedActionOnce({
        setBusy: setSharedOperateBusy,
        setError: setSharedActionError,
        setFeedback,
        fallbackMessage: '处理共享提问失败',
        run: async () => {
          const result = await client.replySharedSessionQuestion(accessToken, sessionId, input);
          patchSelectedSharedSessionIfCurrent(sessionId, (current) =>
            applySharedSessionQuestionReplyPreview(current, {
              requestId: input.requestId,
              sessionId,
            }),
          );
          if (result.detail) {
            commitSelectedSharedSessionIfCurrent(sessionId, result.detail);
          }
          return refreshAndResolveFeedback('已处理共享提问');
        },
      });
    },
    [
      accessToken,
      commitSelectedSharedSessionIfCurrent,
      client,
      patchSelectedSharedSessionIfCurrent,
      refreshAndResolveFeedback,
    ],
  );

  const createMember = useCallback(
    async (input: CreateTeamMemberInput) => {
      if (!accessToken) {
        return false;
      }
      return runMutation(async () => {
        await client.createMember(accessToken, input);
      }, '已新增团队成员');
    },
    [accessToken, client, runMutation],
  );

  const createTask = useCallback(
    async (input: CreateTeamTaskInput) => {
      if (!accessToken) {
        return false;
      }
      return runMutation(async () => {
        await client.createTask(accessToken, input);
      }, '已创建协作任务');
    },
    [accessToken, client, runMutation],
  );

  const updateTask = useCallback(
    async (taskId: string, input: UpdateTeamTaskInput) => {
      if (!accessToken) {
        return false;
      }
      return runMutation(async () => {
        await client.updateTask(accessToken, taskId, input);
      }, '已更新任务状态');
    },
    [accessToken, client, runMutation],
  );

  const createMessage = useCallback(
    async (input: CreateTeamMessageInput) => {
      if (!accessToken) {
        return false;
      }
      return runMutation(async () => {
        await client.createMessage(accessToken, input);
      }, '团队留言已记录，不会触发成员执行');
    },
    [accessToken, client, runMutation],
  );

  const createSessionShare = useCallback(
    async (input: CreateTeamSessionShareInput) => {
      if (!accessToken) {
        return false;
      }
      return runMutation(async () => {
        await client.createSessionShare(accessToken, input);
      }, '已共享会话给团队成员');
    },
    [accessToken, client, runMutation],
  );

  const updateSessionShare = useCallback(
    async (shareId: string, input: { permission: TeamSessionShareRecord['permission'] }) => {
      if (!accessToken) {
        return false;
      }
      return runMutation(async () => {
        await client.updateSessionShare(accessToken, shareId, input);
      }, '已更新共享权限');
    },
    [accessToken, client, runMutation],
  );

  const deleteSessionShare = useCallback(
    async (shareId: string) => {
      if (!accessToken) {
        return false;
      }
      return runMutation(async () => {
        await client.deleteSessionShare(accessToken, shareId);
      }, '已取消共享会话');
    },
    [accessToken, client, runMutation],
  );

  const toggleSessionState = useCallback(
    async (sessionId: string, currentStatus: string) => {
      if (!accessToken) {
        return false;
      }
      const nextStatus: 'running' | 'paused' = currentStatus === 'running' ? 'paused' : 'running';
      return runMutation(
        async () => {
          await client.updateSessionState(accessToken, sessionId, {
            stateStatus: nextStatus,
          });
        },
        nextStatus === 'paused' ? '已暂停会话' : '已恢复会话',
      );
    },
    [accessToken, client, runMutation],
  );

  const renameSession = useCallback(
    async (sessionId: string, title: string) => {
      if (!accessToken) {
        return false;
      }
      const trimmed = title.trim();
      if (!trimmed) {
        return false;
      }
      return runMutation(async () => {
        await client.updateSessionState(accessToken, sessionId, {
          title: trimmed,
        });
      }, '已重命名会话');
    },
    [accessToken, client, runMutation],
  );

  const deleteSession = useCallback(
    async (sessionId: string) => {
      if (!accessToken) {
        return false;
      }
      return runMutation(async () => {
        await client.deleteSession(accessToken, sessionId);
      }, '已删除会话');
    },
    [accessToken, client, runMutation],
  );

  const applyRuntimeDiagnosticsPreview = useCallback(
    (diagnosticsPreview: TeamRuntimeReadModel['diagnostics']) => {
      setDiagnostics(diagnosticsPreview);
    },
    [],
  );

  const sharedOperateError = sharedActionError ?? sharedDetailError;

  return {
    applyRuntimeDiagnosticsPreview,
    auditLogs,
    busy,
    createMember,
    createMessage,
    createSharedSessionComment,
    createSessionShare,
    createTask,
    deleteSession,
    deleteSessionShare,
    diagnostics,
    error,
    feedback,
    loading,
    members,
    messages,
    replySharedSessionPermission,
    replySharedQuestion,
    runtimeTaskGroups,
    runtimeTasks,
    runtimeTaskRecords: sortTasks(mapRuntimeTasksToTeamTasks(runtimeTasks)),
    runtimeTasksLoading,
    selectedSharedSession,
    selectedSharedSessionId,
    refresh,
    sessionShares,
    sharedCommentBusy,
    sharedOperateBusy,
    sharedOperateError,
    sharedPresenceError,
    sharedPresenceLastSyncedAt,
    sharedPresenceNextRetryAt,
    sharedSessionLoading,
    sharedSessions,
    sessions,
    setSelectedSharedSessionId,
    tasks,
    renameSession,
    toggleSessionState,
    updateSessionShare,
    updateTask,
  };
}
