/**
 * `/notification-events` 上的 `session.review.changed` 帧。
 *
 * 三条不可退让的线：
 * 1. 审查状态变更**复用同一条连接**下发（不新增 WS）；
 * 2. **按 userId 过滤**：A 的审查变更绝不能出现在 B 的连接上（共享会话由总线按接收者扇出）；
 * 3. 连接关闭后**释放订阅**，否则每条断开的连接都会在进程存活期内留一个监听器。
 */

import Fastify, { type FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as AuthModule from '../../infra/auth.js';
import type * as DbModule from '../../infra/db.js';
import type * as RequestWorkflowModule from '../../runtime/request-workflow.js';
import type * as NotificationEventsBusModule from '../../session/notification-events-bus.js';
import type * as SessionReviewEventsBusModule from '../../session/session-review-events-bus.js';
import type * as NotificationEventsRoutesModule from '../../routes/notification-events.js';

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

let authPlugin: typeof AuthModule.default;
let requestWorkflowPlugin: typeof RequestWorkflowModule.default;
let dbModule: typeof DbModule;
let notificationEventsBus: typeof NotificationEventsBusModule;
let sessionReviewBus: typeof SessionReviewEventsBusModule;
let notificationEventsRoutes: typeof NotificationEventsRoutesModule.notificationEventsRoutes;

const USER_ID = 'u-review-frame';
const OTHER_USER_ID = 'u-review-frame-other';
const SESSION_ID = 'sess-review-frame';

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify();
  await app.register(websocket);
  await app.register(requestWorkflowPlugin);
  await app.register(authPlugin);
  await app.register(notificationEventsRoutes);
  await app.ready();
  return app;
}

function token(app: FastifyInstance, userId = USER_ID): string {
  return app.jwt.sign({ sub: userId, email: `${userId}@example.com` });
}

interface TestWebSocket {
  on: (event: 'message', listener: (data: { toString(): string }) => void) => void;
  send: (data: string) => void;
  terminate: () => void;
}

function assertIsTestWebSocket(value: unknown): asserts value is TestWebSocket {
  if (
    !value ||
    typeof value !== 'object' ||
    !('on' in value) ||
    typeof value.on !== 'function' ||
    !('send' in value) ||
    typeof value.send !== 'function' ||
    !('terminate' in value) ||
    typeof value.terminate !== 'function'
  ) {
    throw new Error('expected websocket test handle with on/send/terminate');
  }
}

async function openSocket(app: FastifyInstance, userId = USER_ID) {
  const queuedMessages: unknown[] = [];
  const pendingResolvers: Array<(value: unknown) => void> = [];
  let capturedWs: TestWebSocket | null = null;

  const ws = await app.injectWS(
    `/notification-events?token=${encodeURIComponent(token(app, userId))}`,
    {},
    {
      onInit: (clientWs) => {
        assertIsTestWebSocket(clientWs);
        capturedWs = clientWs;
        capturedWs.on('message', (data) => {
          const parsed = JSON.parse(data.toString()) as unknown;
          const resolve = pendingResolvers.shift();
          if (resolve) {
            resolve(parsed);
            return;
          }
          queuedMessages.push(parsed);
        });
      },
    },
  );
  assertIsTestWebSocket(ws);

  return {
    ws: capturedWs ?? ws,
    nextMessage: async <T = Record<string, unknown>>(): Promise<T> => {
      const queued = queuedMessages.shift();
      if (queued !== undefined) {
        return queued as T;
      }
      return new Promise<T>((resolve) => {
        pendingResolvers.push((value) => resolve(value as T));
      });
    },
  };
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
  authPlugin = (await import('../../infra/auth.js')).default;
  requestWorkflowPlugin = (await import('../../runtime/request-workflow.js')).default;
  notificationEventsBus = await import('../../session/notification-events-bus.js');
  sessionReviewBus = await import('../../session/session-review-events-bus.js');
  notificationEventsRoutes = (await import('../../routes/notification-events.js'))
    .notificationEventsRoutes;
});

beforeEach(() => {
  notificationEventsBus.__clearNotificationEventsBusForTesting();
  sessionReviewBus.__clearSessionReviewEventsBusForTesting();
  dbModule.sqliteRun('DELETE FROM notifications', []);
  dbModule.sqliteRun('DELETE FROM sessions', []);
  dbModule.sqliteRun('DELETE FROM users', []);
  for (const id of [USER_ID, OTHER_USER_ID]) {
    dbModule.sqliteRun('INSERT INTO users (id, email, password_hash) VALUES (?, ?, ?)', [
      id,
      `${id}@example.com`,
      'x',
    ]);
  }
});

afterAll(async () => {
  await dbModule.closeDb();
});

describe('session.review.changed 帧', () => {
  it('审查状态变更被推送到该用户的连接上', async () => {
    const app = await buildApp();
    try {
      const socket = await openSocket(app);
      await socket.nextMessage();
      expect(sessionReviewBus.getSessionReviewEventsBusStats().listenerCount).toBe(1);

      const pushed = socket.nextMessage<{
        reason: string;
        sessionId: string;
        type: string;
      }>();
      sessionReviewBus.publishSessionReviewChanged({
        ownerUserId: USER_ID,
        reason: 'review_decided',
        sessionId: SESSION_ID,
      });

      await expect(pushed).resolves.toMatchObject({
        reason: 'review_decided',
        sessionId: SESSION_ID,
        type: 'session.review.changed',
      });

      socket.ws.terminate();
    } finally {
      await app.close();
    }
  });

  it('别的用户的审查变更不会出现在这条连接上', async () => {
    const app = await buildApp();
    try {
      const socket = await openSocket(app);
      await socket.nextMessage();

      // 先发别人的（不该到），紧接着发自己的（该到）。若过滤失效，先到的会是别人的。
      sessionReviewBus.publishSessionReviewChanged({
        ownerUserId: OTHER_USER_ID,
        reason: 'block_reverted',
        sessionId: 'sess-of-other-user',
      });
      sessionReviewBus.publishSessionReviewChanged({
        ownerUserId: USER_ID,
        reason: 'block_reverted',
        sessionId: SESSION_ID,
      });

      await expect(socket.nextMessage<Record<string, unknown>>()).resolves.toMatchObject({
        reason: 'block_reverted',
        sessionId: SESSION_ID,
      });

      socket.ws.terminate();
    } finally {
      await app.close();
    }
  });

  it('关闭连接后释放订阅', async () => {
    const app = await buildApp();
    try {
      const socket = await openSocket(app);
      await socket.nextMessage();
      expect(sessionReviewBus.getSessionReviewEventsBusStats().listenerCount).toBe(1);

      socket.ws.terminate();
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(sessionReviewBus.getSessionReviewEventsBusStats().listenerCount).toBe(0);
      expect(notificationEventsBus.getNotificationEventsBusStats().listenerCount).toBe(0);
    } finally {
      await app.close();
    }
  });
});
