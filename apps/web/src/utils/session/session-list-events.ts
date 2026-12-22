import type {
  PendingQuestionRequest,
  SessionCheckpointFrameValue,
  SessionTurnOutcomeFrameValue,
} from '@openAwork/web-client';
import { logger } from '../log/logger.js';
import type { SessionPendingPermissionState } from '../permission/pending-permission-state.js';
export type { SessionPendingPermissionState } from '../permission/pending-permission-state.js';

const SESSION_LIST_REFRESH_EVENT = 'openAwork:sessions-refresh';
const SESSION_CREATED_EVENT = 'openAwork:session-created';
const CURRENT_SESSION_REFRESH_EVENT = 'openAwork:current-session-refresh';
const SESSION_PENDING_PERMISSION_EVENT = 'openAwork:session-pending-permission';
const SESSION_PENDING_QUESTION_EVENT = 'openAwork:session-pending-question';
const SESSION_RUN_STATE_EVENT = 'openAwork:session-run-state';
const SESSION_CHECKPOINT_EVENT = 'openAwork:session-checkpoint';

let refreshScheduled = false;
let pendingPermissionDispatchScheduled = false;
let pendingQuestionDispatchScheduled = false;
let runStateDispatchScheduled = false;
const pendingPermissionStateBySession = new Map<string, SessionPendingPermissionState[]>();
const pendingQuestionStateBySession = new Map<string, PendingQuestionRequest | null>();
const runStateBySession = new Map<string, SessionRunStateUpdate>();
const pendingInteractionSnapshotListeners = new Set<() => void>();

export type SessionRunState = 'idle' | 'running' | 'paused';

/** `sessions.last_turn_status` 的取值域（与网关同源，经 web-client 帧类型透出）。 */
export type SessionTurnOutcome = SessionTurnOutcomeFrameValue;

/**
 * 一次运行态更新。
 *
 * `lastTurnStatus` 的 `undefined` 与 `null` **语义不同**：
 * - `undefined`：本次没带这一列（快照 / 旧网关），消费端必须**保留**本地值；
 * - `null`：明确「没有终态结果」，消费端清空。
 *
 * 两者混用会让「重试成功后红点闪回」或「红点被静默抹掉」二选一，所以这个区别必须
 * 一路带到消费端，不要在中间层用 `?? null` 归一。
 */
export interface SessionRunStateUpdate {
  lastTurnStatus?: SessionTurnOutcome | null;
  state: SessionRunState;
}

export interface SessionPendingInteractionSnapshot {
  /**
   * 每个会话当前待审批权限的首条（兼容只关心「有没有待审批」的旧消费者）。
   *
   * 批量工具（`batch` / `run_code`）或一轮多个工具调用会同时产生多条待审批
   * 权限请求；完整列表见 `pendingPermissionsBySession`。
   */
  pendingPermissionBySession: ReadonlyMap<string, SessionPendingPermissionState>;
  /** 每个会话当前**全部**待审批权限请求（按创建顺序）。 */
  pendingPermissionsBySession: ReadonlyMap<string, SessionPendingPermissionState[]>;
  pendingQuestionBySession: ReadonlyMap<string, PendingQuestionRequest>;
}

let pendingInteractionSnapshot: SessionPendingInteractionSnapshot = {
  pendingPermissionBySession: new Map(),
  pendingPermissionsBySession: new Map(),
  pendingQuestionBySession: new Map(),
};

function publishPendingInteractionSnapshot(next: SessionPendingInteractionSnapshot): void {
  pendingInteractionSnapshot = next;
  for (const listener of pendingInteractionSnapshotListeners) {
    listener();
  }
}

/**
 * 刷新请求的上下文。
 *
 * `requestedAtMs` 是**刷新被发起的时刻**（`performance.now()`，同页面内单调），
 * 取数方必须保证拿到的快照不早于它 —— 否则「写完立刻刷新」会命中一条在写入之前
 * 就发出的在途请求，把旧快照当成刷新结果（典型现象：新建会话后侧栏迟迟不出现
 * 该会话，要等下一拍兜底刷新）。
 */
export interface SessionListRefreshContext {
  requestedAtMs: number;
}

/** 会话列表刷新监听器：允许返回 Promise，调用方（轮询控制器）可据此等待本轮落定。 */
export type SessionListRefreshListener = (
  context: SessionListRefreshContext,
) => void | Promise<void>;

const refreshListeners = new Set<SessionListRefreshListener>();

let refreshInFlight: Promise<void> | null = null;

export function requestSessionListRefresh(): void {
  if (typeof window === 'undefined' || refreshScheduled) {
    return;
  }

  refreshScheduled = true;
  const requestedAtMs = performance.now();
  queueMicrotask(() => {
    refreshScheduled = false;
    window.dispatchEvent(
      new CustomEvent<SessionListRefreshContext>(SESSION_LIST_REFRESH_EVENT, {
        detail: { requestedAtMs },
      }),
    );
  });
}

/**
 * 完成感知的刷新入口：调用所有已注册 listener 并等待它们全部落定。
 * 并发调用会被合并为同一个在途 Promise（单飞），因此调用方可以
 * 「上一次刷新完成后」再排下一拍，而不是固定 interval 叠请求。
 */
export function refreshSessionListsNow(): Promise<void> {
  if (typeof window === 'undefined') {
    return Promise.resolve();
  }
  if (refreshInFlight) {
    return refreshInFlight;
  }
  const context: SessionListRefreshContext = { requestedAtMs: performance.now() };
  const pending = Array.from(refreshListeners, (listener) => {
    try {
      return Promise.resolve(listener(context));
    } catch (error) {
      logger.warn('Session list refresh listener threw synchronously', error);
      return Promise.resolve();
    }
  });
  refreshInFlight = Promise.allSettled(pending)
    .then(() => undefined)
    .finally(() => {
      refreshInFlight = null;
    });
  return refreshInFlight;
}

export function subscribeSessionListRefresh(onRefresh: SessionListRefreshListener): () => void {
  if (typeof window === 'undefined') {
    return () => undefined;
  }

  refreshListeners.add(onRefresh);

  const handleRefresh = (event: Event) => {
    const detail = (event as CustomEvent<Partial<SessionListRefreshContext>> | undefined)?.detail;
    // 手写派发的旧事件（或测试里的裸 Event）不带 detail：退回「此刻」最保守，
    // 等于禁止复用任何已发出的在途请求。
    const requestedAtMs =
      typeof detail?.requestedAtMs === 'number' ? detail.requestedAtMs : performance.now();
    void onRefresh({ requestedAtMs });
  };

  window.addEventListener(SESSION_LIST_REFRESH_EVENT, handleRefresh);
  return () => {
    refreshListeners.delete(onRefresh);
    window.removeEventListener(SESSION_LIST_REFRESH_EVENT, handleRefresh);
  };
}

/**
 * 会话创建的本地通告（乐观插入）。
 *
 * 为什么要它：会话创建成功后侧栏只靠 `requestSessionListRefresh()` 拉一次
 * `GET /sessions` 才看见新会话。该往返在会话多的库上可能要数秒（列表要对每条
 * 会话做 runtime reconcile），「发出首条消息后列表里没有这个会话」正是这段时间。
 * 创建接口已经返回了会话 id 与最终 metadata，本地据此先插一条摘要，界面零延迟；
 * 随后的刷新仍然照常进行，回来的是权威快照，会覆盖这条本地条目。
 */
export interface SessionCreatedSummary {
  id: string;
  metadata_json?: string;
  state_status?: SessionRunState;
  title?: string | null;
  /** 服务端同款 UTC ISO（带 `Z`）；缺省时由取数方补「此刻」。 */
  updated_at?: string;
}

export function publishSessionCreated(summary: SessionCreatedSummary): void {
  // 本函数在发送路径上：契约被破坏（id 非字符串）时只能静默跳过，
  // 绝不能把「列表没刷新」升级成「发消息失败」。
  if (
    typeof window === 'undefined' ||
    typeof summary.id !== 'string' ||
    summary.id.trim().length === 0
  ) {
    return;
  }

  window.dispatchEvent(
    new CustomEvent<SessionCreatedSummary>(SESSION_CREATED_EVENT, { detail: summary }),
  );
}

export function subscribeSessionCreated(
  onCreated: (summary: SessionCreatedSummary) => void,
): () => void {
  if (typeof window === 'undefined') {
    return () => undefined;
  }

  const handleCreated = (event: Event) => {
    const detail = (event as CustomEvent<Partial<SessionCreatedSummary>> | undefined)?.detail;
    const id = typeof detail?.id === 'string' ? detail.id : '';
    if (id.trim().length === 0) {
      return;
    }

    onCreated({ ...detail, id });
  };

  window.addEventListener(SESSION_CREATED_EVENT, handleCreated);
  return () => window.removeEventListener(SESSION_CREATED_EVENT, handleCreated);
}

export function requestCurrentSessionRefresh(sessionId: string): void {
  if (typeof window === 'undefined' || sessionId.trim().length === 0) {
    return;
  }

  window.dispatchEvent(
    new CustomEvent<{ sessionId: string }>(CURRENT_SESSION_REFRESH_EVENT, {
      detail: { sessionId },
    }),
  );
}

export function subscribeCurrentSessionRefresh(onRefresh: (sessionId: string) => void): () => void {
  if (typeof window === 'undefined') {
    return () => undefined;
  }

  const handleRefresh = (event: Event) => {
    const detail = (event as CustomEvent<{ sessionId?: string }>).detail;
    const sessionId = typeof detail?.sessionId === 'string' ? detail.sessionId : '';
    if (sessionId.trim().length > 0) {
      onRefresh(sessionId);
    }
  };

  window.addEventListener(CURRENT_SESSION_REFRESH_EVENT, handleRefresh);
  return () => window.removeEventListener(CURRENT_SESSION_REFRESH_EVENT, handleRefresh);
}

function publishSessionPendingPermissionsInternal(
  sessionId: string,
  permissions: SessionPendingPermissionState[],
): void {
  if (typeof window === 'undefined' || sessionId.trim().length === 0) {
    return;
  }

  // 同一拍内多次发布时取最后一次（与单条时代的合并语义一致）。
  pendingPermissionStateBySession.set(sessionId, permissions);
  const firstPermission = permissions[0] ?? null;
  const nextPendingPermissionBySession = new Map(
    pendingInteractionSnapshot.pendingPermissionBySession,
  );
  const nextPendingPermissionsBySession = new Map(
    pendingInteractionSnapshot.pendingPermissionsBySession,
  );
  if (firstPermission) {
    nextPendingPermissionBySession.set(sessionId, firstPermission);
  } else {
    nextPendingPermissionBySession.delete(sessionId);
  }
  if (permissions.length > 0) {
    nextPendingPermissionsBySession.set(sessionId, permissions);
  } else {
    nextPendingPermissionsBySession.delete(sessionId);
  }
  publishPendingInteractionSnapshot({
    pendingPermissionBySession: nextPendingPermissionBySession,
    pendingPermissionsBySession: nextPendingPermissionsBySession,
    pendingQuestionBySession: pendingInteractionSnapshot.pendingQuestionBySession,
  });
  if (pendingPermissionDispatchScheduled) {
    return;
  }

  pendingPermissionDispatchScheduled = true;
  queueMicrotask(() => {
    pendingPermissionDispatchScheduled = false;
    const pendingEntries = Array.from(pendingPermissionStateBySession.entries());
    pendingPermissionStateBySession.clear();

    for (const [pendingSessionId, pendingPermissions] of pendingEntries) {
      window.dispatchEvent(
        new CustomEvent<{
          permission: SessionPendingPermissionState | null;
          permissions: SessionPendingPermissionState[];
          sessionId: string;
        }>(SESSION_PENDING_PERMISSION_EVENT, {
          detail: {
            permission: pendingPermissions[0] ?? null,
            permissions: pendingPermissions,
            sessionId: pendingSessionId,
          },
        }),
      );
    }
  });
}

/**
 * 发布会话的待审批权限（单条语义，兼容既有调用方）。
 *
 * 多条并发待审批（批量工具 / 同轮多工具调用）请用 `publishSessionPendingPermissions`，
 * 否则弹窗只能看到第一条、批准后逐个重复弹出。
 */
export function publishSessionPendingPermission(
  sessionId: string,
  permission: SessionPendingPermissionState | null,
): void {
  publishSessionPendingPermissionsInternal(sessionId, permission ? [permission] : []);
}

/** 发布会话当前全部待审批权限请求；空数组表示该会话已无待审批项。 */
export function publishSessionPendingPermissions(
  sessionId: string,
  permissions: SessionPendingPermissionState[],
): void {
  publishSessionPendingPermissionsInternal(sessionId, permissions);
}

export function subscribeSessionPendingPermission(
  onChange: (
    sessionId: string,
    permission: SessionPendingPermissionState | null,
    permissions: SessionPendingPermissionState[],
  ) => void,
): () => void {
  if (typeof window === 'undefined') {
    return () => undefined;
  }

  const handleChange = (event: Event) => {
    const detail = (
      event as CustomEvent<{
        permission?: SessionPendingPermissionState | null;
        permissions?: SessionPendingPermissionState[];
        sessionId?: string;
      }>
    ).detail;
    const sessionId = typeof detail?.sessionId === 'string' ? detail.sessionId : '';
    if (sessionId.trim().length === 0) {
      return;
    }

    const permission = detail?.permission ?? null;
    const permissions = Array.isArray(detail?.permissions)
      ? detail.permissions
      : permission
        ? [permission]
        : [];
    onChange(sessionId, permission, permissions);
  };

  window.addEventListener(SESSION_PENDING_PERMISSION_EVENT, handleChange);
  return () => window.removeEventListener(SESSION_PENDING_PERMISSION_EVENT, handleChange);
}

export function publishSessionPendingQuestion(
  sessionId: string,
  question: PendingQuestionRequest | null,
): void {
  if (typeof window === 'undefined' || sessionId.trim().length === 0) {
    return;
  }

  pendingQuestionStateBySession.set(sessionId, question);
  const nextPendingQuestionBySession = new Map(pendingInteractionSnapshot.pendingQuestionBySession);
  if (question && question.status === 'pending') {
    nextPendingQuestionBySession.set(sessionId, question);
  } else {
    nextPendingQuestionBySession.delete(sessionId);
  }
  publishPendingInteractionSnapshot({
    pendingPermissionBySession: pendingInteractionSnapshot.pendingPermissionBySession,
    pendingPermissionsBySession: pendingInteractionSnapshot.pendingPermissionsBySession,
    pendingQuestionBySession: nextPendingQuestionBySession,
  });
  if (pendingQuestionDispatchScheduled) {
    return;
  }

  pendingQuestionDispatchScheduled = true;
  queueMicrotask(() => {
    pendingQuestionDispatchScheduled = false;
    const pendingEntries = Array.from(pendingQuestionStateBySession.entries());
    pendingQuestionStateBySession.clear();

    for (const [pendingSessionId, pendingQuestion] of pendingEntries) {
      window.dispatchEvent(
        new CustomEvent<{ question: PendingQuestionRequest | null; sessionId: string }>(
          SESSION_PENDING_QUESTION_EVENT,
          {
            detail: {
              question: pendingQuestion,
              sessionId: pendingSessionId,
            },
          },
        ),
      );
    }
  });
}

export function subscribeSessionPendingQuestion(
  onChange: (sessionId: string, question: PendingQuestionRequest | null) => void,
): () => void {
  if (typeof window === 'undefined') {
    return () => undefined;
  }

  const handleChange = (event: Event) => {
    const detail = (
      event as CustomEvent<{
        question?: PendingQuestionRequest | null;
        sessionId?: string;
      }>
    ).detail;
    const sessionId = typeof detail?.sessionId === 'string' ? detail.sessionId : '';
    if (sessionId.trim().length === 0) {
      return;
    }

    onChange(sessionId, detail?.question ?? null);
  };

  window.addEventListener(SESSION_PENDING_QUESTION_EVENT, handleChange);
  return () => window.removeEventListener(SESSION_PENDING_QUESTION_EVENT, handleChange);
}

export function getSessionPendingInteractionSnapshot(): SessionPendingInteractionSnapshot {
  return pendingInteractionSnapshot;
}

export function subscribeSessionPendingInteractionSnapshot(listener: () => void): () => void {
  pendingInteractionSnapshotListeners.add(listener);
  return () => {
    pendingInteractionSnapshotListeners.delete(listener);
  };
}

export function publishSessionRunState(
  sessionId: string,
  state: SessionRunState,
  lastTurnStatus?: SessionTurnOutcome | null,
): void {
  if (typeof window === 'undefined' || sessionId.trim().length === 0) {
    return;
  }

  // 同一拍内同一会话多次发布时合并：`state` 取最新，`lastTurnStatus` **只在本次
  // 显式提供时**才覆盖（`undefined` = 这一拍没带这一列，保留先前记下的值）。
  // 反过来的话，同拍里「快照的纯状态更新」会把刚收到的 outcome 抹成未知。
  const previous = runStateBySession.get(sessionId);
  runStateBySession.set(sessionId, {
    ...(lastTurnStatus !== undefined
      ? { lastTurnStatus }
      : previous?.lastTurnStatus !== undefined
        ? { lastTurnStatus: previous.lastTurnStatus }
        : {}),
    state,
  });
  if (runStateDispatchScheduled) {
    return;
  }

  runStateDispatchScheduled = true;
  queueMicrotask(() => {
    runStateDispatchScheduled = false;
    const runStateEntries = Array.from(runStateBySession.entries());
    runStateBySession.clear();

    for (const [pendingSessionId, pendingUpdate] of runStateEntries) {
      window.dispatchEvent(
        new CustomEvent<{ sessionId: string; update: SessionRunStateUpdate }>(
          SESSION_RUN_STATE_EVENT,
          {
            detail: {
              sessionId: pendingSessionId,
              update: pendingUpdate,
            },
          },
        ),
      );
    }
  });
}

export function subscribeSessionRunState(
  onChange: (
    sessionId: string,
    state: SessionRunState,
    lastTurnStatus?: SessionTurnOutcome | null,
  ) => void,
): () => void {
  if (typeof window === 'undefined') {
    return () => undefined;
  }

  const handleChange = (event: Event) => {
    const detail = (event as CustomEvent<{ sessionId?: string; update?: SessionRunStateUpdate }>)
      .detail;
    const sessionId = typeof detail?.sessionId === 'string' ? detail.sessionId : '';
    const state = detail?.update?.state;
    if (
      sessionId.trim().length === 0 ||
      (state !== 'idle' && state !== 'running' && state !== 'paused')
    ) {
      return;
    }

    const lastTurnStatus = detail?.update?.lastTurnStatus;
    // 未识别的终态值一律当「不知道」处理：把未知值透给消费端只会让它写入一个自己
    // 也不认识的 `last_turn_status`，而网关侧新增终态时旧客户端本应保留原值。
    if (
      lastTurnStatus !== undefined &&
      lastTurnStatus !== null &&
      lastTurnStatus !== 'completed' &&
      lastTurnStatus !== 'cancelled' &&
      lastTurnStatus !== 'error'
    ) {
      onChange(sessionId, state);
      return;
    }

    onChange(sessionId, state, lastTurnStatus);
  };

  window.addEventListener(SESSION_RUN_STATE_EVENT, handleChange);
  return () => window.removeEventListener(SESSION_RUN_STATE_EVENT, handleChange);
}

/** 会话检查点更新（agent 主动汇报 / 用户手动修正）。 */
export interface SessionCheckpointUpdate {
  checkpoint: SessionCheckpointFrameValue | null;
  sessionId: string;
}

export function publishSessionCheckpoint(
  sessionId: string,
  checkpoint: SessionCheckpointFrameValue | null,
): void {
  if (typeof window === 'undefined' || sessionId.trim().length === 0) {
    return;
  }
  window.dispatchEvent(
    new CustomEvent<SessionCheckpointUpdate>(SESSION_CHECKPOINT_EVENT, {
      detail: { checkpoint, sessionId },
    }),
  );
}

export function subscribeSessionCheckpoint(
  onChange: (update: SessionCheckpointUpdate) => void,
): () => void {
  if (typeof window === 'undefined') {
    return () => undefined;
  }

  const handleChange = (event: Event) => {
    const detail = (event as CustomEvent<Partial<SessionCheckpointUpdate>>).detail;
    const sessionId = typeof detail?.sessionId === 'string' ? detail.sessionId : '';
    if (sessionId.trim().length === 0) {
      return;
    }
    onChange({ checkpoint: detail?.checkpoint ?? null, sessionId });
  };

  window.addEventListener(SESSION_CHECKPOINT_EVENT, handleChange);
  return () => window.removeEventListener(SESSION_CHECKPOINT_EVENT, handleChange);
}
