import type { NotificationRecord } from './notifications.js';

/**
 * `/notification-events` 通道的客户端封装。
 *
 * 协议极简：服务端只推「脏标记 + 权威红点数」，不推完整通知结构；列表内容由调用方
 * 自行走 `createNotificationsClient().list()` 拉一次。这样 WS 侧不必复刻 HTTP 的序列化，
 * 也就不会出现「WS 与 REST 字段漂移」这类双维护陷阱。
 *
 * 一致性由握手快照兜底：每次连接建立（含每次重连）自动发 `sync` 换一份全量快照。
 * 总线不重放事件，所以断线期间的变更靠这一步补齐——这也是这套机制**不需要任何定时
 * 轮询**的原因。
 */

const RECONNECT_BASE_DELAY_MS = 2_000;
const RECONNECT_MAX_DELAY_MS = 30_000;
const CLIENT_PING_INTERVAL_MS = 15_000;
const LIVENESS_TIMEOUT_MS = 40_000;

export type NotificationChangeReason =
  'acted' | 'archived' | 'created' | 'expired' | 'read' | 'updated';

export type NotificationEventsStatus = 'closed' | 'connected' | 'connecting' | 'reconnecting';

/**
 * 握手快照里的单条会话运行态。
 *
 * 只含 `running` / `paused`（`idle` 是客户端初值，下发无意义）。
 */
export interface SessionStateSnapshotEntry {
  sessionId: string;
  stateStatus: 'idle' | 'running' | 'paused';
}

export interface NotificationEventsSnapshot {
  browserBroadcasts: NotificationRecord[];
  notifications: NotificationRecord[];
  pendingActionableCount: number;
  /**
   * 当前存活的会话运行态（可选：老网关不带这个字段，客户端按空数组处理）。
   *
   * 为什么需要：`session.state.changed` 总线不重放，WS 断线窗口内的起轮事件会
   * 永久丢失。把存活态附在快照里，任何一次重连都能**立刻**对齐，而不必等
   * 15s 级别的兜底轮询。
   */
  sessionStates: SessionStateSnapshotEntry[];
}

export interface NotificationChangedEvent {
  pendingActionableCount: number;
  reason: NotificationChangeReason;
  timestamp: number;
  type: 'notification.changed';
}

/**
 * 会话运行态变化（网关侧起轮时推送）。
 *
 * 与 `notification.changed` 共用同一条连接：客户端已经有一条带鉴权、心跳、
 * 退避重连与引用计数的长连接，另起一条就要把那套全部重写一遍。
 */
export interface SessionStateChangedFrame {
  sessionId: string;
  /**
   * 广播这一拍该会话的 `last_turn_status`。
   *
   * 客户端列表的失败标识判据是「`state_status === 'idle'` 且
   * `last_turn_status === 'error'`」，所以这一列必须随帧到达：只推状态时，
   * 重试成功后收尾回落 `idle` 的那一刻本地仍是旧 `error`，红点会闪回来。
   *
   * **`undefined` 与 `null` 语义不同**：`undefined` = 旧网关不发这个字段
   * （「不知道」，消费端必须保留本地值）；`null` = 明确没有终态结果（清空）。
   */
  lastTurnStatus?: SessionTurnOutcomeFrameValue | null;
  stateStatus: 'idle' | 'running' | 'paused';
  timestamp: number;
  type: 'session.state.changed';
}

/** `sessions.last_turn_status` 的取值域（与网关 `SessionTurnOutcomeValue` 一致）。 */
export type SessionTurnOutcomeFrameValue = 'completed' | 'cancelled' | 'error';

/** 会话检查点的阶段词表（与网关 `SESSION_CHECKPOINT_PHASES` 同口径）。 */
export type SessionCheckpointFramePhase =
  'todo' | 'in-progress' | 'in-review' | 'completed' | 'blocked';

export interface SessionCheckpointFrameValue {
  phase: SessionCheckpointFramePhase;
  note: string;
  nextStep?: string;
  blockedReason?: string;
  updatedAt: number;
  updatedBy: 'agent' | 'user';
}

/**
 * 会话检查点变化（agent 主动汇报 / 用户手动修正）。
 *
 * 与 `session.state.changed` 分开：checkpoint 不影响 attach / 忙态判定，
 * 混用会让客户端把「只是进度更新」误读成「会话起轮」。
 */
export interface SessionCheckpointChangedFrame {
  checkpoint: SessionCheckpointFrameValue | null;
  sessionId: string;
  timestamp: number;
  type: 'session.checkpoint.changed';
}

/**
 * 归一化帧里的 `last_turn_status`。
 *
 * 三档之一 → 原样；`null` → 清空；其余（含字段缺失、未来新增的终态）→ `undefined`
 * （「不知道」）。**不能**把未知值当成 `null` 下发：那会把本地一个真实的 `error`
 * 静默抹掉，而旧网关本来就没这个字段。
 */
function parseTurnOutcome(value: unknown): SessionTurnOutcomeFrameValue | null | undefined {
  if (value === 'completed' || value === 'cancelled' || value === 'error' || value === null) {
    return value;
  }
  return undefined;
}

/**
 * 待发队列变化（网关写路由提交后推送）。
 *
 * 只带 `sessionId` + `reason`，**不带队列内容**：服务端是唯一真相源，收到后走既有的
 * `GET /sessions/:id/composer-queue` 重读全量即可。刻意不做增量协议——否则要多维护
 * 一套「WS 序列化与 REST 漂移」以及「增量与全量谁的顺序权威」。
 */
export type ComposerQueueChangeReason =
  'attachments_bound' | 'claimed' | 'cleared' | 'enqueued' | 'removed';

export interface ComposerQueueChangedFrame {
  reason: ComposerQueueChangeReason;
  sessionId: string;
  timestamp: number;
  type: 'composer_queue.changed';
}

/**
 * 工作区文件变化（脏标记）。
 *
 * 两个来源共用这一帧：`/workspace/git/*` 写路由（用户在面板里暂存 / 丢弃 / 提交）与
 * agent 在会话里直接写盘。后者不经过任何 git 路由，是「面板列表陈旧 → 点丢弃连带丢掉
 * agent 刚写的改动」那条数据损失路径的根源。
 *
 * 只带 `workspaceRoot` + `reason`，**不带 entries**：服务端是唯一真相源，客户端重读
 * `GET /workspace/git/status`（ETag 未变时是 304 空体，成本接近零）。
 */
export type WorkspaceFilesChangeReason = 'git_write' | 'tool_write' | 'http_write';

export interface WorkspaceFilesChangedFrame {
  reason: WorkspaceFilesChangeReason;
  /** 变化涉及的工作区根；消费方按它过滤，别的会话的工作区与当前面板无关。 */
  workspaceRoot: string;
  /** 触发变化的会话；后台 / 无会话来源时为 `null`。 */
  sessionId: string | null;
  timestamp: number;
  type: 'workspace.files.changed';
}

/**
 * 文件审查状态变化（审查决定 / 块级回滚）。
 *
 * 只带 `sessionId` + `reason`，**不带 diff 内容**：服务端是唯一真相源，客户端收到后
 * 重读 file-changes。共享会话里 owner 与协作者各收到一帧（总线按接收者扇出）。
 */
export type SessionReviewChangeReason = 'review_decided' | 'block_reverted';

export interface SessionReviewChangedFrame {
  reason: SessionReviewChangeReason;
  sessionId: string;
  timestamp: number;
  type: 'session.review.changed';
}

export interface NotificationEventsHandlers {
  onChange?(event: NotificationChangedEvent): void;
  /** 待发队列脏标记：调用方按 `sessionId` 过滤后重读该会话的队列全量。 */
  onComposerQueueChanged?(event: ComposerQueueChangedFrame): void;
  onError?(error: Error): void;
  onSessionCheckpointChanged?(event: SessionCheckpointChangedFrame): void;
  /** 文件审查状态脏标记：调用方按 `sessionId` 过滤后重读 file-changes。 */
  onSessionReviewChanged?(event: SessionReviewChangedFrame): void;
  onSessionStateChanged?(event: SessionStateChangedFrame): void;
  onSnapshot?(snapshot: NotificationEventsSnapshot): void;
  /** 工作区文件脏标记：调用方按 `workspaceRoot` 过滤后重读 git status。 */
  onWorkspaceFilesChanged?(event: WorkspaceFilesChangedFrame): void;
  onStatusChange?(status: NotificationEventsStatus): void;
}

export interface NotificationEventsConnection {
  /** 主动断开并停止重连（登出、token 失效、组件卸载）。 */
  close(): void;
  /** 手动补一次全量快照。 */
  requestSnapshot(): void;
}

/** 服务端可能发出的帧。未识别的 type 一律忽略——协议向前兼容，不因新增事件类型而崩。 */
interface ConnectedFrame {
  type: 'connected';
  userId: string;
}

interface ErrorFrame {
  code: string;
  type: 'error';
}

interface PongFrame {
  timestamp: number;
  type: 'pong';
}

/**
 * 快照帧 = 权威数据 + 帧标签。数据部分与 HTTP 响应体同构，额外带会话运行态。
 *
 * 刻意**不**从 `NotificationEventsSnapshot` 派生：那份是「解析后」的类型（字段齐全、
 * `sessionStates` 一定存在），而网络帧的每个字段都可能缺失（老网关 / 未来裁剪）。
 * 派生会让 `sessionStates?: unknown` 与必填声明冲突，也会让「解析前」与「解析后」
 * 两个形态混成一个类型。
 */
interface SnapshotFrame {
  browserBroadcasts?: NotificationRecord[];
  notifications?: NotificationRecord[];
  pendingActionableCount?: number;
  /** 未校验的网络输入，由 `parseSessionStates` 收窄。 */
  sessionStates?: unknown;
  type: 'notification.snapshot';
}

type ServerFrame =
  ConnectedFrame | ErrorFrame | NotificationChangedEvent | PongFrame | SnapshotFrame;

export function createNotificationEventsConnection(input: {
  gatewayUrl: string;
  handlers: NotificationEventsHandlers;
  token: string;
}): NotificationEventsConnection {
  const { gatewayUrl, handlers, token } = input;

  let manualClose = false;
  let reconnectAttempt = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let livenessTimer: ReturnType<typeof setInterval> | null = null;
  let status: NotificationEventsStatus = 'closed';
  let ws: WebSocket | null = null;
  let lastMessageAt = 0;

  const setStatus = (next: NotificationEventsStatus): void => {
    if (status === next) return;
    status = next;
    safeInvoke(() => handlers.onStatusChange?.(next));
  };

  const stopTimers = (): void => {
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    if (livenessTimer) {
      clearInterval(livenessTimer);
      livenessTimer = null;
    }
  };

  const scheduleReconnect = (): void => {
    if (manualClose || reconnectTimer) return;
    const delay = Math.min(RECONNECT_BASE_DELAY_MS * 2 ** reconnectAttempt, RECONNECT_MAX_DELAY_MS);
    reconnectAttempt += 1;
    setStatus('reconnecting');
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      open();
    }, delay);
  };

  const handleClose = (socket: WebSocket): void => {
    if (ws === socket) {
      ws = null;
    }
    stopTimers();
    if (manualClose) {
      setStatus('closed');
      return;
    }
    scheduleReconnect();
  };

  const requestSnapshot = (): void => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify({ type: 'sync' }));
    } catch (error) {
      safeInvoke(() => handlers.onError?.(toError(error)));
    }
  };

  function open(): void {
    if (manualClose) return;
    setStatus(reconnectAttempt > 0 ? 'reconnecting' : 'connecting');

    const protocol = gatewayUrl.startsWith('https') ? 'wss' : 'ws';
    const base = gatewayUrl.replace(/^https?/, protocol);
    const params = new URLSearchParams({ token });

    let socket: WebSocket;
    try {
      socket = new WebSocket(`${base}/notification-events?${params.toString()}`);
    } catch (error) {
      // 环境可能根本没有 WebSocket 实现（Node 测试、SSR）。它只是拿不到实时推送，
      // 不该把整个应用炸掉——退化成「没有实时性」而不是崩溃。
      safeInvoke(() => handlers.onError?.(toError(error)));
      scheduleReconnect();
      return;
    }

    // 闭包捕获：迟到的 onclose / onmessage 不得干扰后来建立的新连接。
    const current = socket;
    ws = current;
    reconnectAttempt = 0;
    lastMessageAt = Date.now();

    current.onopen = () => {
      if (ws !== current) return;
      setStatus('connected');
      // 握手即对账：漏掉的重连前事件在这一步被全量快照覆盖。
      requestSnapshot();
      startProbes(current);
    };

    current.onmessage = (event: MessageEvent) => {
      if (ws !== current) return;
      lastMessageAt = Date.now();
      let frame: ServerFrame;
      try {
        frame = JSON.parse(String(event.data)) as ServerFrame;
      } catch (error) {
        safeInvoke(() => handlers.onError?.(toError(error)));
        return;
      }
      if (frame.type === 'notification.changed') {
        safeInvoke(() => handlers.onChange?.(frame));
        return;
      }
      if (frame.type === 'notification.snapshot') {
        safeInvoke(() =>
          handlers.onSnapshot?.({
            browserBroadcasts: frame.browserBroadcasts ?? [],
            notifications: frame.notifications ?? [],
            pendingActionableCount: frame.pendingActionableCount ?? 0,
            sessionStates: parseSessionStates(frame.sessionStates),
          }),
        );
        return;
      }
      // 会话运行态变化：只改侧栏那一行，不是脏标记。
      //
      // 用 `as { type: string }` 宽化再比较，而不是把 `SessionStateChangedFrame`
      // 加进 `ServerFrame` 判别联合：那条联合的成员都会参与控制流收窄，加一个
      // 与 `notification.*` 无关的成员会让下面每个分支都得重新审视（编译器的
      // exhaustiveness 行为也会跟着变）。这里只需要「识别并转发」。
      if ((frame as { type: string }).type === 'session.state.changed') {
        const stateFrame = frame as unknown as SessionStateChangedFrame;
        if (
          typeof stateFrame.sessionId === 'string' &&
          (stateFrame.stateStatus === 'idle' ||
            stateFrame.stateStatus === 'running' ||
            stateFrame.stateStatus === 'paused')
        ) {
          safeInvoke(() =>
            handlers.onSessionStateChanged?.({
              ...stateFrame,
              lastTurnStatus: parseTurnOutcome(stateFrame.lastTurnStatus),
            }),
          );
        }
        return;
      }

      if ((frame as { type: string }).type === 'session.checkpoint.changed') {
        const checkpointFrame = frame as unknown as SessionCheckpointChangedFrame;
        if (typeof checkpointFrame.sessionId === 'string') {
          safeInvoke(() => handlers.onSessionCheckpointChanged?.(checkpointFrame));
        }
        return;
      }

      // 待发队列脏标记：同样与 `notification.*` 无关，用宽化比较而不是往判别联合里加成员
      // （理由同上）。只校验 `sessionId` —— `reason` 是诊断字段，未识别的取值也应当转发：
      // 网关将来新增 reason 时，老客户端仍应触发一次重读，而不是默默丢掉事件。
      // 工作区文件脏标记：同样用宽化比较（理由同上）。只校验 `workspaceRoot` ——
      // `reason` 是诊断字段，未识别的取值也应当转发：网关将来新增来源时，老客户端仍应
      // 触发一次重读，而不是默默丢掉事件。
      if ((frame as { type: string }).type === 'workspace.files.changed') {
        const filesFrame = frame as unknown as WorkspaceFilesChangedFrame;
        if (typeof filesFrame.workspaceRoot === 'string' && filesFrame.workspaceRoot.length > 0) {
          safeInvoke(() => handlers.onWorkspaceFilesChanged?.(filesFrame));
        }
        return;
      }

      if ((frame as { type: string }).type === 'composer_queue.changed') {
        const queueFrame = frame as unknown as ComposerQueueChangedFrame;
        if (typeof queueFrame.sessionId === 'string' && queueFrame.sessionId.length > 0) {
          safeInvoke(() => handlers.onComposerQueueChanged?.(queueFrame));
        }
        return;
      }

      // 文件审查状态脏标记：与上面几条同口径，用宽化比较而不是往判别联合里加成员。
      // 只校验 `sessionId` —— `reason` 是诊断字段，未识别的取值也应当转发。
      if ((frame as { type: string }).type === 'session.review.changed') {
        const reviewFrame = frame as unknown as SessionReviewChangedFrame;
        if (typeof reviewFrame.sessionId === 'string' && reviewFrame.sessionId.length > 0) {
          safeInvoke(() => handlers.onSessionReviewChanged?.(reviewFrame));
        }
        return;
      }

      if (frame.type === 'error') {
        safeInvoke(() => handlers.onError?.(new Error(`通知通道错误：${frame.code}`)));
        // 鉴权类错误重连无意义——token 失效只会让服务端继续拒连，白白空转退避。
        if (frame.code === 'UNAUTHORIZED') {
          manualClose = true;
          setStatus('closed');
          current.close();
        }
      }
    };

    current.onclose = () => {
      handleClose(current);
    };
    current.onerror = () => {
      // 真正的 close 事件会紧随其后，这里只保证半开 socket 也会走到 handleClose。
      if (ws === current) {
        current.close();
      }
    };
  }

  function startProbes(current: WebSocket): void {
    stopTimers();
    pingTimer = setInterval(() => {
      try {
        current.send(JSON.stringify({ type: 'ping' }));
      } catch {
        current.close();
      }
    }, CLIENT_PING_INTERVAL_MS);
    livenessTimer = setInterval(() => {
      if (Date.now() - lastMessageAt > LIVENESS_TIMEOUT_MS) {
        // 服务端每 10s ping 一次且对应用层 ping 必回 pong，40s 全静默只能是链路已死。
        current.close();
      }
    }, CLIENT_PING_INTERVAL_MS);
  }

  open();

  return {
    close(): void {
      manualClose = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      stopTimers();
      const current = ws;
      ws = null;
      setStatus('closed');
      if (current) {
        current.onclose = null;
        current.onmessage = null;
        current.onerror = null;
        current.close();
      }
    },
    requestSnapshot,
  };
}

/**
 * handler 抛错不得影响 socket 生命周期——它由外部订阅者（React effect）提供，
 * 一次异常不该把整条通知链带走。
 */
function safeInvoke(action: () => void): void {
  try {
    action();
  } catch (error) {
    console.error('[notification-events] handler threw, isolating', error);
  }
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * 解析快照里的会话运行态。
 *
 * 逐项校验而不是断言：这是网络输入，任何一条脏数据（缺 `sessionId`、状态值
 * 不在枚举内）都应当被跳过而不是把 `undefined` 当成 `running` 传下去——那会让
 * 客户端对不存在的会话发起 attach。老网关不带该字段时返回空数组。
 */
function parseSessionStates(value: unknown): SessionStateSnapshotEntry[] {
  if (!Array.isArray(value)) return [];
  const states: SessionStateSnapshotEntry[] = [];
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null) continue;
    const record = entry as { sessionId?: unknown; stateStatus?: unknown };
    if (typeof record.sessionId !== 'string' || record.sessionId.length === 0) continue;
    const status = record.stateStatus;
    if (status !== 'idle' && status !== 'running' && status !== 'paused') continue;
    states.push({ sessionId: record.sessionId, stateStatus: status });
  }
  return states;
}
