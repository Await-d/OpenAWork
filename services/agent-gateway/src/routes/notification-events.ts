/**
 * `GET /notification-events` — user-scoped 通知变更 WS 通道。
 *
 * 它取代的旧机制：铃铛与权限浮窗各挂一条 15s `setInterval` 轮询 `GET /notifications`。
 * 那是每客户端每分钟 4 次全量查询，而 `listNotifications` 会顺手执行惰性过期的 `UPDATE`，
 * 于是「读」顺带变成写事务去抢 SQLite 写锁。现在通知落库即发事件（见
 * `session/notification-events-bus.ts`），空闲时零请求。
 *
 * 协议（极简，刻意不复刻 HTTP 的数据结构）：
 *
 *   ← { type: 'sync' }            客户端握手 / 每次重连成功后发
 *   → { type: 'notification.snapshot', notifications, browserBroadcasts,
 *       pendingActionableCount, sessionStates }  服务端回当前权威快照
 *                                 其中 `sessionStates` 是该用户当前 running / paused
 *                                 的会话清单（见下方「快照必须带会话运行态」）
 *   → { type: 'notification.changed', reason, pendingActionableCount, timestamp }
 *                                   脏标记：红点用权威值即时更新，列表由客户端拉一次 HTTP
 *   → { type: 'session.state.changed', sessionId, stateStatus, lastTurnStatus, timestamp }
 *                                   会话运行态脏标记：侧栏那一行按它改
 *   → { type: 'composer_queue.changed', sessionId, reason, timestamp }
 *                                   待发队列脏标记：客户端收到后重读该会话的队列全量
 *   ← { type: 'ping' } / → { type: 'pong' }  应用层保活
 *
 * **为什么三种脏标记共用一条连接**：每页面已经常驻 2 条长连接（本通道 + 会话 attach），
 * 而 HTTP/1.1 下浏览器对同一 origin 只给 6 条——每多开一条独立通道，可同时打开的页面
 * 数就少一页（而且 EventSource 排队时永不 `onopen`，表现为无限退避重连）。所以新事件
 * 一律作为**新帧**挂在这里，而不是新连接。
 *
 * **`composer_queue.changed` 只带 sessionId + reason，不带队列内容**：服务端是唯一
 * 真相源，客户端收到后走既有的 `GET /sessions/:id/composer-queue` 重读全量。这样就不
 * 存在「WS 与 REST 两套序列化漂移」以及「增量与全量谁的顺序权威」两个问题（与
 * `notification.changed` 完全同构）。
 *
 * 为什么需要 `sync`：总线明确「不持久化、不重放」，断线期间的事件必然丢失。因此
 * 一致性由握手快照兜底——重连后补一次全量即可，无需任何定时轮询。
 *
 * 鉴权沿用 `?token=` / `Authorization: Bearer` 双通道（浏览器 WebSocket 无法自定义
 * header），语义与 `/team-events`、`/sessions/:id/stream` 一致。
 */

import type { WebSocket } from '@fastify/websocket';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { JwtPayload } from '../infra/auth.js';
import {
  subscribeToNotificationEvents,
  type NotificationChangedEvent,
} from '../session/notification-events-bus.js';
import {
  subscribeToComposerQueueEvents,
  type ComposerQueueChangedEvent,
} from '../session/composer-queue-events-bus.js';
import {
  subscribeToSessionStateEvents,
  type SessionStateChangedEvent,
} from '../session/session-state-events-bus.js';
import {
  subscribeToSessionCheckpointEvents,
  type SessionCheckpointChangedEvent,
} from '../session/session-checkpoint-events-bus.js';
import {
  buildPendingNotificationSnapshot,
  reconcileActionableNotifications,
} from '../session/notification-store.js';
import { listActiveSessionStates } from '../session/session-active-states.js';
import { logGatewayWarn } from '../infra/gateway-logger.js';
import {
  subscribeToWorkspaceFilesEvents,
  type WorkspaceFilesChangedEvent,
} from '../workspace/workspace-files-events-bus.js';
import {
  subscribeToSessionReviewEvents,
  type SessionReviewChangedEvent,
} from '../session/session-review-events-bus.js';

const HEARTBEAT_INTERVAL_MS = 10_000;
const IDLE_TIMEOUT_MS = 45_000;

/**
 * 兜底对账的节拍：每 N 次心跳（10s × 6 = 60s）对账一次。
 *
 * 为什么必须挂在心跳上：对账目前只在「读 pending 快照」时触发，而快照只在握手 /
 * 重连 / 收到 `notification.changed` 后请求。若某条处理路径漏了收口，就不会有事件，
 * 客户端也就永远不读快照——兜底形同虚设，用户开着页面时铃铛会一直亮到手动点开
 * 面板为止。心跳是唯一稳定存在的节拍，而对账是纯本地 SQL（零网络开销），
 * 只在真的收口时才推一次事件，不会刷屏。
 */
const RECONCILE_EVERY_N_HEARTBEATS = 6;

/** 与前端铃铛的 `limit: 30` 对齐，避免首屏快照比轮询首拉还短。 */
const SNAPSHOT_LIMIT = 30;

export async function notificationEventsRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/notification-events',
    { websocket: true },
    async (socket: WebSocket, request: FastifyRequest) => {
      const user = verifySubscriber(request);
      if (!user) {
        safeSend(socket, { type: 'error', code: 'UNAUTHORIZED' });
        safeClose(socket, 1008, 'UNAUTHORIZED');
        return;
      }

      const userId = user.sub;
      if (!safeSend(socket, { type: 'connected', userId })) {
        safeClose(socket, 1011, 'CONNECT_SEND_FAILED');
        return;
      }

      let closed = false;
      let lastActivityAt = Date.now();
      let heartbeat: NodeJS.Timeout | null = null;
      let heartbeatTicks = 0;
      let unsubscribe: (() => void) | null = null;

      const touchActivity = (): void => {
        lastActivityAt = Date.now();
      };

      /**
       * 幂等收口。`close` / `error` / 主动 close 三条路径都可能触发，必须收敛到一处——
       * 否则一条半开连接会同时漏掉退订和心跳清零，在进程存活期内一直挂着。
       */
      const cleanup = (): void => {
        if (closed) return;
        closed = true;
        unsubscribe?.();
        unsubscribe = null;
        if (heartbeat) {
          clearInterval(heartbeat);
          heartbeat = null;
        }
      };

      /**
       * 快照必须带会话运行态。
       *
       * `session.state.changed` 走的是**不持久化、不重放**的内存总线：WS 断线窗口
       * 内发生的「别的端起了一轮」不会在重连后补发。而客户端唯一的对齐手段过去是
       * 15s 级别的轮询（`GET /sessions` 与空闲期 `/status` 探测同节拍），跨机器访问
       * 时 WS 更容易断（代理 / NAT 空闲回收 / 网络抖动），于是现场表现就是
       * 「另一端早就动了，这一端过很久才跟上」。
       *
       * 把它附在握手快照里，任何一次重连都能**立刻**对齐：只要 WS 偶尔能连上，
       * 状态就不会滞后到轮询节拍。
       */
      const sendSnapshot = (): boolean => {
        const snapshot = buildPendingNotificationSnapshot(userId, SNAPSHOT_LIMIT);
        return safeSend(socket, {
          type: 'notification.snapshot',
          ...snapshot,
          sessionStates: listActiveSessionStates(userId),
        });
      };

      const closeSocket = (code: number, reason: string, errorCode?: string): void => {
        if (closed) return;
        if (errorCode) {
          safeSend(socket, { type: 'error', code: errorCode });
        }
        cleanup();
        safeClose(socket, code, reason);
      };

      const sendOrClose = (ok: boolean, errorCode: string): void => {
        if (ok) {
          touchActivity();
          return;
        }
        closeSocket(1011, 'NOTIFICATION_EVENTS_SEND_FAILED', errorCode);
      };

      // 按 userId 过滤：用户之间互不可见，即使信封带着 userId 也不外泄。
      const stopSubscribing = subscribeToNotificationEvents((event: NotificationChangedEvent) => {
        if (event.userId !== userId) return;
        sendOrClose(safeSend(socket, event), 'SEND_FAILED');
      });

      /**
       * 会话运行态变化，复用同一条连接。
       *
       * 为什么挂在这里而不是新开一条通道：客户端已经为 `Fuse` 维护了一条带鉴权、
       * 心跳、应用层 pong、退避重连与引用计数的长连接（`stores/notification-events`）。
       * 另起一条就要把这套全部重写一遍，而且两条连接的存活状态会互相分叉。
       *
       * 投递失败**不得**关掉整条通道：`notification.changed` 掉了会让铃铛不灵，
       * 而 `session.state.changed` 掉了只是退回 15s 轮询（`sendSnapshot` / 心跳
       * 对账仍会把它拉回来）。
       */
      const stopSessionStateSubscribing = subscribeToSessionStateEvents(
        (event: SessionStateChangedEvent) => {
          if (event.userId !== userId) return;
          if (!safeSend(socket, event)) {
            logGatewayWarn(`[notification-events] 会话状态事件投递失败（user=${userId}）`);
          }
        },
      );

      /**
       * 会话检查点变化，复用同一条连接。
       *
       * 投递失败不关通道：丢掉一帧只是「另一个端的进度晚一拍」，下一次
       * `GET /sessions` 快照会把它拉回来。
       */
      const stopSessionCheckpointSubscribing = subscribeToSessionCheckpointEvents(
        (event: SessionCheckpointChangedEvent) => {
          if (event.userId !== userId) return;
          if (!safeSend(socket, event)) {
            logGatewayWarn(`[notification-events] 会话检查点事件投递失败（user=${userId}）`);
          }
        },
      );

      /**
       * 待发队列变化（脏标记），同样复用这条连接。
       *
       * 为什么必须下发：队列落在服务端，而客户端过去只有「进会话时水合」这一条读取
       * 路径——A 端排队一条消息，B 端（同会话、已打开）看不到它，直到重进会话才刷新；
       * A 端移出，B 端面板仍挂着。
       *
       * 投递失败不关通道：丢掉一帧只是「另一个端的队列晚一拍才更新」，而重进会话 /
       * 下一次成功投递都会把它拉回来——与 `session.state.changed` 同一取舍。
       */
      const stopComposerQueueSubscribing = subscribeToComposerQueueEvents(
        (event: ComposerQueueChangedEvent) => {
          if (event.userId !== userId) return;
          if (!safeSend(socket, event)) {
            logGatewayWarn(`[notification-events] 待发队列事件投递失败（user=${userId}）`);
          }
        },
      );

      /**
       * 工作区文件变化（脏标记），复用同一条连接。
       *
       * 为什么必须下发：`/workspace/git/*` 之外还有一条改盘路径 —— agent 在会话里直接写文件。
       * 那条路径不经过任何 git 路由，面板只能靠 8s 轮询才知道「多了三个文件」，而这段
       * 陈旧窗口正是「点丢弃连带丢掉 agent 刚写的改动」的成因。
       *
       * 只按 userId 过滤、**不按 workspaceRoot 过滤**：一条连接对应用户，他的工作区数量
       * 是个位数，多发一帧的代价是客户端多一次 ETag 条件请求（未变化时 304 空体），
       * 而在网关侧维护「这个用户此刻开着哪几个工作区」需要额外的会话状态，得不偿失。
       * 客户端按 workspaceRoot 过滤是消费方语义（见 web 侧 store）。
       */
      const stopWorkspaceFilesSubscribing = subscribeToWorkspaceFilesEvents(
        (event: WorkspaceFilesChangedEvent) => {
          if (event.userId !== userId) return;
          if (!safeSend(socket, event)) {
            logGatewayWarn(`[notification-events] 工作区文件事件投递失败（user=${userId}）`);
          }
        },
      );

      /**
       * 文件审查状态变化（审查决定 / 块级回滚）：脏标记，客户端收到后重读 file-changes。
       *
       * 按 `userId` 定向（owner 与共享接收者各一帧，由总线扇出）。丢帧只退回 20s
       * 兜底轮询，不关通道——与上面几条脏标记同一取舍。
       */
      const stopSessionReviewSubscribing = subscribeToSessionReviewEvents(
        (event: SessionReviewChangedEvent) => {
          if (event.userId !== userId) return;
          if (!safeSend(socket, event)) {
            logGatewayWarn(`[notification-events] 审查变更事件投递失败（user=${userId}）`);
          }
        },
      );

      unsubscribe = () => {
        stopSubscribing();
        stopSessionStateSubscribing();
        stopSessionCheckpointSubscribing();
        stopComposerQueueSubscribing();
        stopWorkspaceFilesSubscribing();
        stopSessionReviewSubscribing();
      };

      heartbeat = setInterval(() => {
        if (closed) return;
        // 周期性兜底对账（见 RECONCILE_EVERY_N_HEARTBEATS 的注释）。失败只告警：
        // 它只是兜底，主路径收口仍在工作，绝不能因此断掉实时通道。
        heartbeatTicks += 1;
        if (heartbeatTicks % RECONCILE_EVERY_N_HEARTBEATS === 0) {
          try {
            reconcileActionableNotifications(userId);
          } catch (error) {
            logGatewayWarn(
              `[notification-events] 周期性对账失败（user=${userId}）：${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }
        }
        if (Date.now() - lastActivityAt > IDLE_TIMEOUT_MS) {
          // 空闲超时主动断开，让客户端走「重连即重拉快照」的既定恢复路径，
          // 而不是留一条半开连接假装还活着。
          closeSocket(1001, 'NOTIFICATION_EVENTS_IDLE_TIMEOUT', 'IDLE_TIMEOUT');
          return;
        }
        try {
          socket.ping();
        } catch {
          closeSocket(1011, 'NOTIFICATION_EVENTS_PING_FAILED', 'PING_FAILED');
          return;
        }
        // 协议层 ping 浏览器收不到，而客户端的空闲判定看的是**应用层**最后收包时间
        // （web-client `notification-events.ts` 的 livenessTimer）。只发 `socket.ping()`
        // 会让两端互等：客户端满 40s 没收到应用层帧就主动 close，服务端满 45s 也判定
        // 空闲——页面只要静默超过 40s 就必然互断，表现为控制台反复刷
        // 「实时通知通道断开，正在退避重连」。因此这里额外发一条**应用层** pong，
        // 同时刷新自己的活动基准（自身心跳即活动，不再依赖对端先开口）。
        sendOrClose(
          safeSend(socket, { type: 'pong', timestamp: Date.now() }),
          'HEARTBEAT_PONG_SEND_FAILED',
        );
      }, HEARTBEAT_INTERVAL_MS);

      socket.on('message', (data: Buffer) => {
        touchActivity();
        const text = data.toString().trim();
        if (text.length === 0) return;
        let parsed: { type?: string };
        try {
          parsed = JSON.parse(text) as { type?: string };
        } catch {
          safeSend(socket, { type: 'error', code: 'INVALID_JSON' });
          return;
        }
        if (parsed.type === 'ping') {
          sendOrClose(
            safeSend(socket, { type: 'pong', timestamp: Date.now() }),
            'PONG_SEND_FAILED',
          );
          return;
        }
        if (parsed.type === 'sync') {
          // 快照是「重新对账」的唯一手段，因此它绝不能因一次写失败就静默消失——
          // 失败必须让客户端看到错误并重连，否则红点会永久停在旧值且无人知晓。
          sendOrClose(sendSnapshot(), 'SNAPSHOT_SEND_FAILED');
          return;
        }
        if (parsed.type === 'pong') return;
        safeSend(socket, { type: 'error', code: 'UNSUPPORTED_MESSAGE' });
      });

      socket.on('pong', touchActivity);
      socket.on('close', cleanup);
      socket.on('error', cleanup);
    },
  );
}

function verifySubscriber(request: FastifyRequest): JwtPayload | null {
  const queryToken = (request.query as Record<string, string>)['token'];
  const authHeaderValue = request.headers['authorization'];
  const headerToken =
    typeof authHeaderValue === 'string' && authHeaderValue.startsWith('Bearer ')
      ? authHeaderValue.slice('Bearer '.length).trim()
      : undefined;
  const authToken = headerToken || queryToken;
  if (!authToken) {
    return null;
  }
  try {
    return request.server.jwt.verify<JwtPayload>(authToken);
  } catch {
    return null;
  }
}

function safeSend(socket: WebSocket, payload: unknown): boolean {
  try {
    socket.send(JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

function safeClose(socket: WebSocket, code: number, reason: string): void {
  try {
    socket.close(code, reason);
  } catch {
    // 已经断了就没什么可关的。
  }
}
