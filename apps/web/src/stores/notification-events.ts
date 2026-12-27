/**
 * 通知 WS 通道的单例连接层。
 *
 * 铃铛（`NotificationCenter`，挂在全局 `NavRail`）与权限浮窗
 * （`FloatingPermissionPrompt`）都需要同一条 `/notification-events` 连接。两处各自
 * 建连会白占一条连接、且退订语义互相打架，因此这里用**引用计数 + 共享连接**：
 * 第一个订阅者建连，最后一个退订者才真正断开。
 *
 * 取代的旧机制是两处各一条 15s `setInterval` 轮询 `GET /notifications`——每客户端
 * 每分钟 4 次全量查询，而那次「读」会顺手执行惰性过期的 `UPDATE`，等于每分钟 4 次
 * SQLite 写事务去抢写锁。
 *
 * 一致性由握手中的 `sync` 全量快照保证（总线不重放事件），因此**不需要任何定时轮询**：
 * 首屏数据由快照交付，之后每次落库事件触发一次列表拉取。
 */

import {
  createNotificationEventsConnection,
  type ComposerQueueChangedFrame,
  type NotificationChangedEvent,
  type NotificationEventsConnection,
  type NotificationEventsSnapshot,
  type NotificationEventsStatus,
  type SessionReviewChangedFrame,
  type WorkspaceFilesChangedFrame,
} from '@openAwork/web-client';
import {
  publishSessionCheckpoint,
  publishSessionRunState,
} from '../utils/session/session-list-events.js';
import { useSessionCheckpointsStore } from './session-checkpoints.js';

export interface NotificationEventsSubscription {
  /** 落库事件（脏标记）。红点用事件里的权威值即时更新，列表由订阅方拉一次 HTTP。 */
  onChange?(event: NotificationChangedEvent): void;
  /**
   * 待发队列脏标记。
   *
   * 订阅方必须**自己按 `sessionId` 过滤**：这条通道是 user 级的，同一用户可能同时开着
   * 多个会话页，别的会话的队列变更与当前页无关。
   */
  onComposerQueueChanged?(event: ComposerQueueChangedFrame): void;
  /**
   * 工作区文件脏标记（面板可见时重读 git status）。
   *
   * 订阅方必须**自己按 `workspaceRoot` 过滤**：这条通道是 user 级的，同一用户可能同时
   * 开着多个工作区的会话，别的工作区的写盘与当前面板无关。
   */
  onWorkspaceFilesChanged?(event: WorkspaceFilesChangedFrame): void;
  /**
   * 文件审查状态脏标记（审查决定 / 块级回滚）。
   *
   * 订阅方必须**自己按 `sessionId` 过滤**：这条通道是 user 级的，同一用户可能同时开着
   * 多个会话；共享会话里 owner 与协作者各收到一帧（网关按接收者扇出）。
   */
  onSessionReviewChanged?(event: SessionReviewChangedFrame): void;
  /** 握手 / 每次重连成功后由服务端下发的全量快照。 */
  onSnapshot?(snapshot: NotificationEventsSnapshot): void;
}

let activeKey = '';
let connection: NotificationEventsConnection | null = null;
let refCount = 0;
let snapshotRequestScheduled = false;
const subscribers = new Set<NotificationEventsSubscription>();

/**
 * 当前通道连接状态。
 *
 * 它只有一个消费方：空闲期运行态探测的节拍选择（`use-session-recovery-polling`）。
 * `session.state.changed` 是唯一能亚秒级告知「别的端起了一轮」的通道，一旦它断了，
 * 探测就必须从 15s 加密到 3s —— 否则跨机器 / 代理环境下（WS 更容易断）会退化成
 * 「另一端早就动了，这一端要等很久才跟上」。
 */
let connectionStatus: NotificationEventsStatus = 'closed';
const statusSubscribers = new Set<(status: NotificationEventsStatus) => void>();

/**
 * 本通道知道「当前是 busy 状态」的会话（`running` / `paused`），带时间戳。
 *
 * 为什么需要它：`sync` 快照**只下发 non-idle**（`idle` 是客户端初值，下发会让快照膨胀），
 * 因此「快照里没有这个会话」同时可能是「它已变 idle」与「它本来就 idle」。断线期间
 * 跑完的会话不会重发 `idle` 事件（总线不重放），只靠 15s 列表刷新剪除——中间那段
 * 时间侧栏会一直显示「进行中」，用户会以为它还在跑。
 *
 * 收口方式：把「本地记着 non-idle」且「快照里没出现」的会话发一次 `idle`。这是
 * **单向收敛**（只用于消除残留），不会凭空把会话变忙。
 */
const knownRunStates = new Map<string, { at: number; state: 'paused' | 'running' }>();

/**
 * 收敛宽限。
 *
 * 本端刚发起一轮时，服务端可能还没把 `running` 落库，而握手快照恰好在这时到达——
 * 直接收敛会把这个刚起的会话判成 idle，attach 准入随之失效（丢流）。5s 足够覆盖
 * 「客户端发请求 → 网关写 state_status」这段；超过还不出现的，才认为确实已结束。
 */
const SNAPSHOT_RECONCILE_GRACE_MS = 5_000;

/** 读取当前连接状态。尚未建连时为 `closed`。 */
export function getNotificationEventsStatus(): NotificationEventsStatus {
  return connectionStatus;
}

/** 订阅连接状态变化（立即不会回放当前值，调用方自行初始化）。 */
export function subscribeNotificationEventsStatus(
  listener: (status: NotificationEventsStatus) => void,
): () => void {
  statusSubscribers.add(listener);
  return () => {
    statusSubscribers.delete(listener);
  };
}

function setConnectionStatus(next: NotificationEventsStatus): void {
  if (connectionStatus === next) return;
  connectionStatus = next;
  for (const listener of [...statusSubscribers]) {
    try {
      listener(next);
    } catch (error) {
      console.error('[notification-events] 状态订阅回调抛出异常，已隔离', error);
    }
  }
}

/** 单个订阅者抛错不得影响其他订阅者，更不得让 socket 生命周期失控。 */
function dispatch(action: (subscription: NotificationEventsSubscription) => void): void {
  for (const subscription of [...subscribers]) {
    try {
      action(subscription);
    } catch (error) {
      console.error('[notification-events] 订阅回调抛出异常，已隔离', error);
    }
  }
}

function teardown(): void {
  connection?.close();
  connection = null;
  activeKey = '';
  knownRunStates.clear();
  setConnectionStatus('closed');
}

function ensureConnection(gatewayUrl: string, token: string): void {
  const key = `${gatewayUrl}\u0000${token}`;
  if (connection && activeKey === key) {
    return;
  }
  // 换了网关地址或 token（登出后换账号）：旧连接的凭据已失效，必须整体重建。
  teardown();
  activeKey = key;
  connection = createNotificationEventsConnection({
    gatewayUrl,
    token,
    handlers: {
      onChange: (event) => {
        dispatch((subscription) => subscription.onChange?.(event));
      },
      /**
       * 待发队列变化（另一个端排队 / 移出 / 回填附件 / 认领了发送权）。
       *
       * 这里只做转发、不做任何判断：过滤（按 `sessionId`）与去抖（一次发送会连发
       * enqueue→claim→remove 三帧）属于消费方语义，放在这里会让「谁该重读」变成隐式
       * 约定——多个消费方（chat / team / 侧栏）将来可能各有各的口径。
       */
      onComposerQueueChanged: (event) => {
        dispatch((subscription) => subscription.onComposerQueueChanged?.(event));
      },
      /**
       * 工作区文件变化（面板写操作 / agent 直接写盘）。
       *
       * 与待发队列同口径：这里只转发，过滤（按 `workspaceRoot`）与去抖属于消费方语义 ——
       * 一次 agent 回合可能连发十几个写工具，每个都重读 status 是纯浪费，节流策略应当由
       * 面板自己定。
       */
      onWorkspaceFilesChanged: (event) => {
        dispatch((subscription) => subscription.onWorkspaceFilesChanged?.(event));
      },
      /** 文件审查状态脏标记：同样只转发，按 `sessionId` 过滤属于消费方语义。 */
      onSessionReviewChanged: (event) => {
        dispatch((subscription) => subscription.onSessionReviewChanged?.(event));
      },
      onSnapshot: (snapshot) => {
        /**
         * 快照里的会话运行态必须**先于**订阅者应用。
         *
         * 这是「握手即对齐」的那一步：`session.state.changed` 不重放，WS 断线窗口内
         * 的起轮事件不会补发，而快照是每次重连都会拿到的最新真相。不在这里铺下去，
         * 客户端就只能等 15s 的空闲探测 —— 跨机器访问时那就是用户感知到的全部延迟。
         *
         * 只铺 `running` / `paused`（网关只发这两档）。
         */
        const snapshotIds = new Set(snapshot.sessionStates.map((entry) => entry.sessionId));
        for (const entry of snapshot.sessionStates) {
          if (entry.stateStatus !== 'idle') {
            knownRunStates.set(entry.sessionId, { at: Date.now(), state: entry.stateStatus });
          }
          publishSessionRunState(entry.sessionId, entry.stateStatus);
        }
        /**
         * 差集收敛：本地记着 busy、但快照里没有 → 它已经结束了。
         *
         * 必须带宽限（见 `SNAPSHOT_RECONCILE_GRACE_MS`）：没有宽限时，本端刚起流、
         * 服务端还没落库、快照恰好到达这三件事撞在一起，会把刚起的会话判成 idle。
         * 快照里**没出现的会话不主动写成 `idle`** 仍是主规则——这里只处理
         * 「本地本来就知道它是 busy」那一小撮，属于对主规则的补口，不是推翻。
         */
        const now = Date.now();
        for (const [sessionId, known] of [...knownRunStates]) {
          if (snapshotIds.has(sessionId)) continue;
          if (now - known.at < SNAPSHOT_RECONCILE_GRACE_MS) continue;
          knownRunStates.delete(sessionId);
          publishSessionRunState(sessionId, 'idle');
        }
        dispatch((subscription) => subscription.onSnapshot?.(snapshot));
      },
      /**
       * 网关侧起轮时的会话运行态推送。
       *
       * 为什么必须接它：待发队列 auto-run、定时任务、渠道消息、子代理唤醒**都在
       * 网关侧起轮**，客户端没有任何别的渠道能知道「这个会话又开始跑了」——
       * 在此之前只能等 `SESSION_LIST_REVALIDATE_INTERVAL_MS`（15s）的兜底轮询。
       *
       * 走 `publishSessionRunState` 而不是直接刷快照：它只把状态写到那一条
       * `Map<sessionId, state>` 上，`useSessions` 的订阅会用
       * `applyRunStateOverrideToSession` 只改那一行（不重放整张表）。
       */
      onSessionStateChanged: (event) => {
        if (event.stateStatus === 'idle') {
          knownRunStates.delete(event.sessionId);
        } else {
          knownRunStates.set(event.sessionId, { at: Date.now(), state: event.stateStatus });
        }
        // `lastTurnStatus` 必须一起透传：列表的失败标识判据是
        // 「`state_status === 'idle'` 且 `last_turn_status === 'error'`」。只推状态时，
        // 用户重试成功、收尾回落 idle 的那一刻本地仍是旧 `error`，红点会闪回来。
        // `undefined`（旧网关 / 快照）与 `null`（明确无终态）的区别由 `publishSessionRunState`
        // 保留，这里原样转发，不做归一。
        publishSessionRunState(event.sessionId, event.stateStatus, event.lastTurnStatus);
      },
      onSessionCheckpointChanged: (event) => {
        useSessionCheckpointsStore.getState().applyCheckpoint(event.sessionId, event.checkpoint);
        publishSessionCheckpoint(event.sessionId, event.checkpoint);
      },
      onStatusChange: (status) => {
        setConnectionStatus(status);
        // 这条通道没有定时轮询兜底，连不上就等于「铃铛不再实时」。必须留痕，
        // 否则「通知不更新」会退化成无从排查的静默失效。
        if (status === 'reconnecting') {
          console.warn('[notification-events] 实时通知通道断开，正在退避重连。');
        }
      },
    },
  });
}

/** 引用计数 +1；计数从 0→1 时才真正建连。 */
export function connectNotificationEvents(gatewayUrl: string, token: string): void {
  refCount += 1;
  ensureConnection(gatewayUrl, token);
}

/** 引用计数 -1；归零后断开。计数被压到 0 以下时钳回 0，避免重复卸载把状态带歪。 */
export function disconnectNotificationEvents(): void {
  refCount = Math.max(0, refCount - 1);
  if (refCount > 0) {
    return;
  }
  teardown();
}

export function subscribeNotificationEvents(
  subscription: NotificationEventsSubscription,
): () => void {
  subscribers.add(subscription);
  return () => {
    subscribers.delete(subscription);
  };
}

/**
 * 主动向服务端索要一次全量快照(WS 发 `sync`)。
 *
 * 用途:`notification.changed` 只是脏标记,**不携带列表内容**。与其让每个订阅方各走一次
 * `GET /notifications?view=pending`,不如直接用 WS 的 `sync` 换回一份权威快照——它由与服务端
 * HTTP 响应同一个 `buildPendingNotificationSnapshot` 生成,口径完全一致,于是「列表数据全局走
 * WS」不会引入第二套序列化。这也让「切换会话」在无事发生时无需任何网络往返。
 *
 * 连接尚未 OPEN(建连中 / 已断开)时静默跳过:重连成功后握手快照会兜底补齐。
 */
export function requestNotificationEventsSnapshot(): void {
  // 同一拍内多个订阅方(铃铛 + 权限浮窗)各自感知到同一次落库事件是常态;合并为一次
  // `sync` 即可——快照是全量权威状态,重复索要只会换来内容相同的冗余帧。
  if (snapshotRequestScheduled) return;
  snapshotRequestScheduled = true;
  queueMicrotask(() => {
    snapshotRequestScheduled = false;
    connection?.requestSnapshot();
  });
}
