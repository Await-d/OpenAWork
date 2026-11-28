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
  type NotificationChangedEvent,
  type NotificationEventsConnection,
  type NotificationEventsSnapshot,
} from '@openAwork/web-client';
import { publishSessionRunState } from '../utils/session/session-list-events.js';

export interface NotificationEventsSubscription {
  /** 落库事件（脏标记）。红点用事件里的权威值即时更新，列表由订阅方拉一次 HTTP。 */
  onChange?(event: NotificationChangedEvent): void;
  /** 握手 / 每次重连成功后由服务端下发的全量快照。 */
  onSnapshot?(snapshot: NotificationEventsSnapshot): void;
}

let activeKey = '';
let connection: NotificationEventsConnection | null = null;
let refCount = 0;
let snapshotRequestScheduled = false;
const subscribers = new Set<NotificationEventsSubscription>();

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
      onSnapshot: (snapshot) => {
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
        publishSessionRunState(event.sessionId, event.stateStatus);
      },
      onStatusChange: (status) => {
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
