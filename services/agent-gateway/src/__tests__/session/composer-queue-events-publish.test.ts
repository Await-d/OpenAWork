/**
 * 待发队列写路由的广播契约（T-12）。
 *
 * 不变量只有两条，但都极其容易漏：
 * 1. **每条写路由成功提交后必须发一次**（漏一个 = 另一台设备的队列永久停在旧值，且没有
 *    任何报错可循）；
 * 2. **失败 / 无实际改动一律不发**（404、`removed=false`、`claimed=false`、GET 读取）——
 *    否则客户端会被无变化的脏标记推着反复拉全量。
 *
 * 断言方式刻意选「订阅总线收事件」而不是 spy 模块导出：ESM 的命名导入是活绑定，spy 一个
 * 模块命名空间对象既脆弱又验不到真实链路（订阅方正是这样消费它的）。
 */

import Fastify, { type FastifyInstance } from 'fastify';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as AuthModule from '../../infra/auth.js';
import type * as DbModule from '../../infra/db.js';
import type * as ErrorHandlerModule from '../../infra/error-handler.js';
import type * as RequestWorkflowModule from '../../runtime/request-workflow.js';
import type * as ComposerQueueRoutesModule from '../../routes/session-composer-queue.js';
import type * as ComposerQueueEventsBusModule from '../../session/composer-queue-events-bus.js';
import type { ComposerQueueChangedEvent } from '../../session/composer-queue-events-bus.js';
import type * as ComposerQueueAutoRunModule from '../../session/composer-queue-auto-run.js';

/**
 * 把 drain 隔离成空替身。
 *
 * 入队路由现在会「入队即唤醒」（`scheduleComposerQueueAutoRun`）。真实实现会 claim +
 * 出队 + 起轮，把本文件后续用例要操作的条目消费掉（表现为 PATCH / DELETE 忽然 404）。
 * 本文件只验证**广播契约**，是否真的发出由 `composer-queue-auto-run` 自己的用例覆盖，
 * 所以这里只保留调用计数、不执行任何副作用。
 */
const autoRunMocks = vi.hoisted(() => ({ schedule: vi.fn() }));

vi.mock('../../session/composer-queue-auto-run.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ComposerQueueAutoRunModule>();
  return { ...actual, scheduleComposerQueueAutoRun: autoRunMocks.schedule };
});

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';
const dataDir = mkdtempSync(join(tmpdir(), 'openawork-composer-queue-publish-'));
process.env['OPENAWORK_DATA_DIR'] = dataDir;

let authPlugin: typeof AuthModule.default;
let requestWorkflowPlugin: typeof RequestWorkflowModule.default;
let dbModule: typeof DbModule;
let registerErrorHandler: typeof ErrorHandlerModule.registerErrorHandler;
let registerSessionComposerQueueRoutes: typeof ComposerQueueRoutesModule.registerSessionComposerQueueRoutes;
let busModule: typeof ComposerQueueEventsBusModule;

const USER_ID = 'u-queue-publish';
const OTHER_USER_ID = 'u-queue-publish-other';
const SESSION_ID = 'sess-queue-publish';

let app: FastifyInstance;
let received: ComposerQueueChangedEvent[] = [];
let unsubscribe: (() => void) | null = null;

async function buildApp(): Promise<FastifyInstance> {
  const instance = Fastify();
  await instance.register(requestWorkflowPlugin);
  await instance.register(authPlugin);
  registerErrorHandler(instance);
  await instance.register(registerSessionComposerQueueRoutes);
  await instance.ready();
  return instance;
}

function authHeaders(userId = USER_ID): { authorization: string } {
  return {
    authorization: `Bearer ${app.jwt.sign({ sub: userId, email: `${userId}@example.com` })}`,
  };
}

function queueUrl(suffix = ''): string {
  return `/sessions/${SESSION_ID}/composer-queue${suffix}`;
}

async function enqueue(itemId: string, text = '待发'): Promise<void> {
  const response = await app.inject({
    headers: authHeaders(),
    method: 'POST',
    payload: { itemId, text },
    url: queueUrl(),
  });
  expect(response.statusCode).toBe(200);
}

/** 只保留最后一次操作产生的事件（每个用例都从空数组开始，这里是显式兜底）。 */
function reasons(): string[] {
  return received.map((event) => event.reason);
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
  authPlugin = (await import('../../infra/auth.js')).default;
  requestWorkflowPlugin = (await import('../../runtime/request-workflow.js')).default;
  registerErrorHandler = (await import('../../infra/error-handler.js')).registerErrorHandler;
  registerSessionComposerQueueRoutes = (await import('../../routes/session-composer-queue.js'))
    .registerSessionComposerQueueRoutes;
  busModule = await import('../../session/composer-queue-events-bus.js');
  app = await buildApp();
});

beforeEach(() => {
  busModule.__clearComposerQueueEventsBusForTesting();
  autoRunMocks.schedule.mockClear();
  received = [];
  unsubscribe = busModule.subscribeToComposerQueueEvents((event) => {
    received.push(event);
  });
  dbModule.sqliteRun('DELETE FROM session_composer_queue', []);
  dbModule.sqliteRun('DELETE FROM sessions', []);
  dbModule.sqliteRun('DELETE FROM users', []);
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    'owner@example.com',
  ]);
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    OTHER_USER_ID,
    'other@example.com',
  ]);
  dbModule.sqliteRun('INSERT INTO sessions (id, user_id) VALUES (?, ?)', [SESSION_ID, USER_ID]);
});

afterEach(() => {
  unsubscribe?.();
  unsubscribe = null;
});

afterAll(async () => {
  await app.close();
  await dbModule.closeDb();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('写路由的广播点', () => {
  it('POST 入队 → enqueued（带 sessionId / userId / 时间戳）', async () => {
    await enqueue('item-1');

    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      reason: 'enqueued',
      sessionId: SESSION_ID,
      type: 'composer_queue.changed',
      userId: USER_ID,
    });
    expect(typeof received[0]?.timestamp).toBe('number');
  });

  it('幂等重入队（created=false）仍广播一次，让别端有机会纠正自己的副本', async () => {
    await enqueue('item-1');
    await enqueue('item-1', '重试内容');

    expect(reasons()).toEqual(['enqueued', 'enqueued']);
  });

  it('GET 读取不广播（读不改变任何状态）', async () => {
    await app.inject({ headers: authHeaders(), method: 'GET', url: queueUrl() });

    expect(received).toEqual([]);
  });

  it('归属校验失败（404）不广播', async () => {
    const response = await app.inject({
      headers: authHeaders(OTHER_USER_ID),
      method: 'POST',
      payload: { itemId: 'nope', text: '越权' },
      url: queueUrl(),
    });

    expect(response.statusCode).toBe(404);
    expect(received).toEqual([]);
  });

  it('PATCH 附件回填成功 → attachments_bound；条目不存在（404）不广播', async () => {
    await enqueue('with-att');
    received = [];

    const ok = await app.inject({
      headers: authHeaders(),
      method: 'PATCH',
      payload: {
        attachmentItems: [
          { artifactId: 'artifact-1', id: 'att-1', name: 'a.png', sizeBytes: 3, type: 'image' },
        ],
        requiresAttachmentRebind: false,
      },
      url: queueUrl('/with-att/attachments'),
    });
    expect(ok.statusCode).toBe(200);
    expect(reasons()).toEqual(['attachments_bound']);

    received = [];
    const missing = await app.inject({
      headers: authHeaders(),
      method: 'PATCH',
      payload: { attachmentItems: [] },
      url: queueUrl('/gone/attachments'),
    });
    expect(missing.statusCode).toBe(404);
    expect(received).toEqual([]);
  });

  it('PATCH 投递语义成功 → 广播；条目不存在（404）不广播', async () => {
    await enqueue('delivery-1');
    received = [];

    const ok = await app.inject({
      headers: authHeaders(),
      method: 'PATCH',
      payload: { deliveryMode: 'queued' },
      url: queueUrl('/delivery-1/delivery'),
    });
    expect(ok.statusCode).toBe(200);
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ reason: 'enqueued', sessionId: SESSION_ID });

    received = [];
    const missing = await app.inject({
      headers: authHeaders(),
      method: 'PATCH',
      payload: { deliveryMode: 'queued' },
      url: queueUrl('/gone/delivery'),
    });
    expect(missing.statusCode).toBe(404);
    expect(received).toEqual([]);
  });

  it('DELETE 单条 → removed；重复删除（removed=false）不再广播', async () => {
    await enqueue('doomed');
    received = [];

    const first = await app.inject({
      headers: authHeaders(),
      method: 'DELETE',
      url: queueUrl('/doomed'),
    });
    expect(first.json<{ removed: boolean }>().removed).toBe(true);
    expect(reasons()).toEqual(['removed']);

    received = [];
    const second = await app.inject({
      headers: authHeaders(),
      method: 'DELETE',
      url: queueUrl('/doomed'),
    });
    expect(second.statusCode).toBe(200);
    expect(second.json<{ removed: boolean }>().removed).toBe(false);
    expect(received).toEqual([]);
  });

  it('DELETE 清空 → cleared；空队列清空不广播', async () => {
    await enqueue('a');
    await enqueue('b');
    received = [];

    const cleared = await app.inject({ headers: authHeaders(), method: 'DELETE', url: queueUrl() });
    expect(cleared.json<{ removedCount: number }>().removedCount).toBe(2);
    expect(reasons()).toEqual(['cleared']);

    received = [];
    const empty = await app.inject({ headers: authHeaders(), method: 'DELETE', url: queueUrl() });
    expect(empty.json<{ removedCount: number }>().removedCount).toBe(0);
    expect(received).toEqual([]);
  });

  it('POST 认领成功 → claimed；被别端持有（claimed=false）不广播', async () => {
    await enqueue('claim-1');
    received = [];

    const first = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      payload: { clientId: 'client-a' },
      url: queueUrl('/claim-1/claim'),
    });
    expect(first.json<{ claimed: boolean }>().claimed).toBe(true);
    expect(reasons()).toEqual(['claimed']);

    received = [];
    const second = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      payload: { clientId: 'client-b' },
      url: queueUrl('/claim-1/claim'),
    });
    expect(second.json<{ claimed: boolean }>().claimed).toBe(false);
    expect(received).toEqual([]);
  });

  it('DELETE 交还发送权成功 → claimed；没有持有权可交还时不广播', async () => {
    await enqueue('claim-2');
    await app.inject({
      headers: authHeaders(),
      method: 'POST',
      payload: { clientId: 'client-a' },
      url: queueUrl('/claim-2/claim'),
    });
    received = [];

    const released = await app.inject({
      headers: authHeaders(),
      method: 'DELETE',
      payload: { clientId: 'client-a' },
      url: queueUrl('/claim-2/claim'),
    });
    expect(released.json<{ released: boolean }>().released).toBe(true);
    expect(reasons()).toEqual(['claimed']);

    received = [];
    const again = await app.inject({
      headers: authHeaders(),
      method: 'DELETE',
      payload: { clientId: 'client-a' },
      url: queueUrl('/claim-2/claim'),
    });
    expect(again.json<{ released: boolean }>().released).toBe(false);
    expect(received).toEqual([]);
  });

  it('批量认领：至少一条成功才广播，全部失败不广播', async () => {
    await enqueue('batch-1');
    await enqueue('batch-2');
    received = [];

    const claimed = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      payload: { clientId: 'batch-a', itemIds: ['batch-1', 'batch-2'] },
      url: queueUrl('/claim'),
    });
    expect(claimed.statusCode).toBe(200);
    expect(reasons()).toEqual(['claimed']);

    received = [];
    const blocked = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      payload: { clientId: 'batch-b', itemIds: ['batch-1', 'batch-2'] },
      url: queueUrl('/claim'),
    });
    expect(blocked.statusCode).toBe(200);
    expect(received).toEqual([]);
  });

  it('广播按 user 隔离：事件里的 userId 恒为操作者本人', async () => {
    await enqueue('mine');

    expect(received).toHaveLength(1);
    expect(received[0]?.userId).toBe(USER_ID);
    expect(received[0]?.userId).not.toBe(OTHER_USER_ID);
  });
});
