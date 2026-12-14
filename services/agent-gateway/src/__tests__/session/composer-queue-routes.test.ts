/**
 * `registerSessionComposerQueueRoutes` 的 HTTP 契约。
 *
 * 关注三条不可退让的线：
 * 1. **归属校验走 404 而非 403**——会话 id 不可被探测（与会话子域其余路由一致）；
 * 2. **入队按 itemId 幂等**——客户端重试 / 双标签页不得产生重复条目；
 * 3. **入队不触碰消息历史**——待发条目在真正发出前对模型不可见。
 */

import Fastify, { type FastifyInstance } from 'fastify';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearInFlightStreamRequest,
  registerInFlightStreamRequest,
} from '../../routes/stream-cancellation.js';
import type * as AuthModule from '../../infra/auth.js';
import type * as DbModule from '../../infra/db.js';
import type * as ErrorHandlerModule from '../../infra/error-handler.js';
import type * as RequestWorkflowModule from '../../runtime/request-workflow.js';
import type { ComposerQueueItem } from '../../session/composer-queue-store.js';
import type * as ComposerQueueRoutesModule from '../../routes/session-composer-queue.js';
import type * as ComposerQueueAutoRunModule from '../../session/composer-queue-auto-run.js';
import { getGatewayArtifactManager } from '../../infra/artifact-manager.js';

/**
 * 把 drain 隔离成可断言的替身。
 *
 * 入队路由现在会「入队即唤醒」（`scheduleComposerQueueAutoRun`）——它在下游会真的
 * claim + 出队 + 起轮，把本文件后续断言要读的条目消费掉，于是「入队后可列出」这类
 * 纯 HTTP 契约用例会读到空队列。路由层的职责只是「落库后唤醒一次」，是否真的发出由
 * `composer-queue-auto-run` 自己的用例负责，因此这里只观测调用、不执行副作用。
 *
 * 用 `importOriginal` 做**部分** mock：同一模块的 `syncComposerQueueBlockedNotification`
 * 仍要真实执行（清空 / 移出条目后重算阻塞提醒）。
 */
const autoRunMocks = vi.hoisted(() => ({ schedule: vi.fn() }));

vi.mock('../../session/composer-queue-auto-run.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ComposerQueueAutoRunModule>();
  return { ...actual, scheduleComposerQueueAutoRun: autoRunMocks.schedule };
});

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';
// 附件跨端副本的回收用例会经磁盘型产物走真实文件系统：把数据目录钉到临时目录，
// 绝不能落到开发者本机的 ~/.local/share/OpenAWork。
const dataDir = mkdtempSync(join(tmpdir(), 'openawork-composer-queue-routes-'));
process.env['OPENAWORK_DATA_DIR'] = dataDir;

let authPlugin: typeof AuthModule.default;
let requestWorkflowPlugin: typeof RequestWorkflowModule.default;
let dbModule: typeof DbModule;
let registerErrorHandler: typeof ErrorHandlerModule.registerErrorHandler;
let registerSessionComposerQueueRoutes: typeof ComposerQueueRoutesModule.registerSessionComposerQueueRoutes;

const USER_ID = 'u-composer-queue-route';
const OTHER_USER_ID = 'u-composer-queue-route-other';
const SESSION_ID = 'sess-composer-queue-route';
const OTHER_SESSION_ID = 'sess-composer-queue-route-other';

let app: FastifyInstance;

async function buildApp(): Promise<FastifyInstance> {
  const instance = Fastify();
  // 每个 handler 都会开一个 workflow step，缺插件会直接 500。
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

function queueUrl(sessionId = SESSION_ID, suffix = ''): string {
  return `/sessions/${sessionId}/composer-queue${suffix}`;
}

interface QueueListBody {
  items: ComposerQueueItem[];
  ok: boolean;
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
  authPlugin = (await import('../../infra/auth.js')).default;
  requestWorkflowPlugin = (await import('../../runtime/request-workflow.js')).default;
  registerErrorHandler = (await import('../../infra/error-handler.js')).registerErrorHandler;
  registerSessionComposerQueueRoutes = (await import('../../routes/session-composer-queue.js'))
    .registerSessionComposerQueueRoutes;
  app = await buildApp();
});

beforeEach(async () => {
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
  dbModule.sqliteRun('INSERT INTO sessions (id, user_id) VALUES (?, ?)', [
    OTHER_SESSION_ID,
    USER_ID,
  ]);
  autoRunMocks.schedule.mockClear();
});

afterAll(async () => {
  await app.close();
  await dbModule.closeDb();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('POST /sessions/:sessionId/composer-queue', () => {
  it('入队后可列出，且按入队顺序返回', async () => {
    const first = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      payload: { itemId: 'item-1', text: '第一条' },
      url: queueUrl(),
    });
    expect(first.statusCode).toBe(200);
    expect(first.json<{ created: boolean }>().created).toBe(true);

    await app.inject({
      headers: authHeaders(),
      method: 'POST',
      payload: { itemId: 'item-2', text: '第二条' },
      url: queueUrl(),
    });

    const listed = await app.inject({
      headers: authHeaders(),
      method: 'GET',
      url: queueUrl(),
    });
    expect(listed.statusCode).toBe(200);
    const body = listed.json<QueueListBody>();
    expect(body.ok).toBe(true);
    expect(body.items.map((item) => item.text)).toEqual(['第一条', '第二条']);
    // 入队即唤醒：落库之后必须尝试消费一次，否则「收尾后才落库」的条目会永远
    // 等不到触发源（用户切走后要重新进入会话才会发出）。
    expect(autoRunMocks.schedule).toHaveBeenCalledWith({ sessionId: SESSION_ID, userId: USER_ID });
  });

  it('同一 itemId 重复入队返回 created=false 且不产生第二条', async () => {
    const payload = { itemId: 'same-id', text: '只应存在一条' };
    await app.inject({ headers: authHeaders(), method: 'POST', payload, url: queueUrl() });
    const second = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      payload: { ...payload, text: '重试内容' },
      url: queueUrl(),
    });

    expect(second.statusCode).toBe(200);
    expect(second.json<{ created: boolean }>().created).toBe(false);

    const listed = await app.inject({ headers: authHeaders(), method: 'GET', url: queueUrl() });
    const items = listed.json<QueueListBody>().items;
    expect(items).toHaveLength(1);
    expect(items[0]?.text).toBe('只应存在一条');
  });

  it('入队不会写入会话历史（待发条目对模型不可见）', async () => {
    const before = dbModule.sqliteGet<{ count: number }>(
      'SELECT COUNT(*) AS count FROM message_v2 WHERE session_id = ?',
      [SESSION_ID],
    );

    await app.inject({
      headers: authHeaders(),
      method: 'POST',
      payload: { itemId: 'ghost', text: '不该出现在历史里' },
      url: queueUrl(),
    });

    const after = dbModule.sqliteGet<{ count: number }>(
      'SELECT COUNT(*) AS count FROM message_v2 WHERE session_id = ?',
      [SESSION_ID],
    );
    expect(after?.count ?? 0).toBe(before?.count ?? 0);
  });

  it('缺少 itemId 时返回 400', async () => {
    const response = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      payload: { text: '没有 id' },
      url: queueUrl(),
    });
    expect(response.statusCode).toBe(400);
  });

  it('未鉴权时返回 401', async () => {
    const response = await app.inject({
      method: 'POST',
      payload: { itemId: 'x', text: '无 token' },
      url: queueUrl(),
    });
    expect(response.statusCode).toBe(401);
  });
});

describe('归属校验', () => {
  it('对不存在的会话返回 404（不泄露会话是否存在）', async () => {
    const response = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      payload: { itemId: 'x', text: '打到不存在的会话' },
      url: queueUrl('sess-does-not-exist'),
    });
    expect(response.statusCode).toBe(404);
  });

  it('访问他人会话返回 404', async () => {
    // OTHER_SESSION_ID 属于同一用户，但下面这条用另一个用户去读，验证越权被挡。
    dbModule.sqliteRun('UPDATE sessions SET user_id = ? WHERE id = ?', [OTHER_USER_ID, SESSION_ID]);

    const response = await app.inject({
      headers: authHeaders(USER_ID),
      method: 'GET',
      url: queueUrl(),
    });
    expect(response.statusCode).toBe(404);
  });
});

describe('DELETE /sessions/:sessionId/composer-queue/:itemId', () => {
  it('删除命中返回 removed=true，重复删除仍返回 ok', async () => {
    await app.inject({
      headers: authHeaders(),
      method: 'POST',
      payload: { itemId: 'doomed', text: '待删除' },
      url: queueUrl(),
    });

    const first = await app.inject({
      headers: authHeaders(),
      method: 'DELETE',
      url: queueUrl(SESSION_ID, '/doomed'),
    });
    expect(first.statusCode).toBe(200);
    expect(first.json<{ removed: boolean }>().removed).toBe(true);

    // 幂等：可能刚被另一个标签页消费掉了，删除不应报错。
    const second = await app.inject({
      headers: authHeaders(),
      method: 'DELETE',
      url: queueUrl(SESSION_ID, '/doomed'),
    });
    expect(second.statusCode).toBe(200);
    expect(second.json<{ ok: boolean }>().ok).toBe(true);
  });

  it('无法删除其他会话的条目', async () => {
    await app.inject({
      headers: authHeaders(),
      method: 'POST',
      payload: { itemId: 'protected', text: 'A 的条目' },
      url: queueUrl(),
    });

    const response = await app.inject({
      headers: authHeaders(),
      method: 'DELETE',
      url: queueUrl(OTHER_SESSION_ID, '/protected'),
    });
    expect(response.json<{ removed: boolean }>().removed).toBe(false);

    const listed = await app.inject({ headers: authHeaders(), method: 'GET', url: queueUrl() });
    expect(listed.json<QueueListBody>().items).toHaveLength(1);
  });
});

describe('发送权认领（多端互斥）', () => {
  async function enqueueOne(itemId: string): Promise<void> {
    await app.inject({
      headers: authHeaders(),
      method: 'POST',
      payload: { itemId, text: '待认领' },
      url: queueUrl(),
    });
  }

  it('先到者认领成功，后来者被拒且仍返回 200', async () => {
    await enqueueOne('claim-1');

    const first = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      payload: { clientId: 'client-a' },
      url: queueUrl(SESSION_ID, '/claim-1/claim'),
    });
    expect(first.statusCode).toBe(200);
    expect(first.json<{ claimed: boolean }>().claimed).toBe(true);

    const second = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      payload: { clientId: 'client-b' },
      url: queueUrl(SESSION_ID, '/claim-1/claim'),
    });
    // 「别人正在处理」不是错误，回 200 + claimed:false，避免客户端把它当失败去重试。
    expect(second.statusCode).toBe(200);
    expect(second.json<{ claimed: boolean }>().claimed).toBe(false);
  });

  it('批量认领一次返回逐条结果，并在会话运行时保留 session_running 原因', async () => {
    await enqueueOne('batch-route-1');
    await enqueueOne('batch-route-2');

    const first = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      payload: { clientId: 'batch-client-a', itemIds: ['batch-route-1', 'batch-route-2'] },
      url: queueUrl(SESSION_ID, '/claim'),
    });
    expect(first.statusCode).toBe(200);
    expect(first.json<{ claims: Array<{ claimed: boolean; itemId: string }> }>().claims).toEqual([
      { claimed: true, itemId: 'batch-route-1' },
      { claimed: true, itemId: 'batch-route-2' },
    ]);

    const second = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      payload: { clientId: 'batch-client-b', itemIds: ['batch-route-1', 'batch-route-2'] },
      url: queueUrl(SESSION_ID, '/claim'),
    });
    expect(
      second.json<{ claims: Array<{ claimed: boolean; itemId: string; reason?: string }> }>()
        .claims,
    ).toEqual([
      { claimed: false, itemId: 'batch-route-1', reason: 'held_by_other' },
      { claimed: false, itemId: 'batch-route-2', reason: 'held_by_other' },
    ]);

    const execution = new Promise<{ statusCode: number }>(() => undefined);
    registerInFlightStreamRequest({
      abortController: new AbortController(),
      clientRequestId: 'batch-in-flight',
      execution,
      sessionId: SESSION_ID,
      userId: USER_ID,
    });
    try {
      const busy = await app.inject({
        headers: authHeaders(),
        method: 'POST',
        payload: { clientId: 'batch-client-c', itemIds: ['batch-route-1', 'batch-route-2'] },
        url: queueUrl(SESSION_ID, '/claim'),
      });
      expect(busy.json<{ claims: Array<{ claimed: boolean; reason?: string }> }>().claims).toEqual([
        { claimed: false, itemId: 'batch-route-1', reason: 'session_running' },
        { claimed: false, itemId: 'batch-route-2', reason: 'session_running' },
      ]);
    } finally {
      clearInFlightStreamRequest({
        clientRequestId: 'batch-in-flight',
        execution,
        sessionId: SESSION_ID,
      });
    }
  });

  it('批量认领未拥有的会话返回 404', async () => {
    dbModule.sqliteRun('UPDATE sessions SET user_id = ? WHERE id = ?', [
      OTHER_USER_ID,
      OTHER_SESSION_ID,
    ]);
    const response = await app.inject({
      headers: authHeaders(USER_ID),
      method: 'POST',
      payload: { clientId: 'batch-client', itemIds: ['missing'] },
      url: queueUrl(OTHER_SESSION_ID, '/claim'),
    });
    expect(response.statusCode).toBe(404);
  });

  it('会话仍被单飞锁占用时返回 session_running 且不发放租约', async () => {
    await enqueueOne('claim-busy');
    // 模拟该会话有一条在途流：与 stream.ts 的 409 SESSION_ALREADY_RUNNING 判定
    // 共用同一张注册表，claim 的空闲校验必须与之同源。
    const execution = new Promise<{ statusCode: number }>(() => undefined);
    registerInFlightStreamRequest({
      abortController: new AbortController(),
      clientRequestId: 'in-flight-1',
      execution,
      sessionId: SESSION_ID,
      userId: USER_ID,
    });

    try {
      const response = await app.inject({
        headers: authHeaders(),
        method: 'POST',
        payload: { clientId: 'client-a' },
        url: queueUrl(SESSION_ID, '/claim-busy/claim'),
      });
      expect(response.statusCode).toBe(200);
      const body = response.json<{ claimed: boolean; reason?: string }>();
      expect(body.claimed).toBe(false);
      expect(body.reason).toBe('session_running');
    } finally {
      clearInFlightStreamRequest({
        clientRequestId: 'in-flight-1',
        execution,
        sessionId: SESSION_ID,
      });
    }

    // 未发放租约：单飞锁释放后，同一端可以直接认领成功。
    const afterRelease = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      payload: { clientId: 'client-a' },
      url: queueUrl(SESSION_ID, '/claim-busy/claim'),
    });
    expect(afterRelease.json<{ claimed: boolean }>().claimed).toBe(true);
  });

  it('交还发送权后其他端可以接手', async () => {
    await enqueueOne('claim-2');

    await app.inject({
      headers: authHeaders(),
      method: 'POST',
      payload: { clientId: 'client-a' },
      url: queueUrl(SESSION_ID, '/claim-2/claim'),
    });
    const released = await app.inject({
      headers: authHeaders(),
      method: 'DELETE',
      payload: { clientId: 'client-a' },
      url: queueUrl(SESSION_ID, '/claim-2/claim'),
    });
    expect(released.statusCode).toBe(200);
    expect(released.json<{ released: boolean }>().released).toBe(true);

    const handover = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      payload: { clientId: 'client-b' },
      url: queueUrl(SESSION_ID, '/claim-2/claim'),
    });
    expect(handover.json<{ claimed: boolean }>().claimed).toBe(true);
  });

  it('缺少 clientId 时返回 400', async () => {
    await enqueueOne('claim-3');
    const response = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      payload: {},
      url: queueUrl(SESSION_ID, '/claim-3/claim'),
    });
    expect(response.statusCode).toBe(400);
  });

  it('认领他人会话的条目返回 404', async () => {
    await enqueueOne('claim-4');
    dbModule.sqliteRun('UPDATE sessions SET user_id = ? WHERE id = ?', [OTHER_USER_ID, SESSION_ID]);

    const response = await app.inject({
      headers: authHeaders(USER_ID),
      method: 'POST',
      payload: { clientId: 'client-a' },
      url: queueUrl(SESSION_ID, '/claim-4/claim'),
    });
    expect(response.statusCode).toBe(404);
  });

  it('未鉴权时返回 401', async () => {
    await enqueueOne('claim-5');
    const response = await app.inject({
      method: 'POST',
      payload: { clientId: 'client-a' },
      url: queueUrl(SESSION_ID, '/claim-5/claim'),
    });
    expect(response.statusCode).toBe(401);
  });
});

describe('PATCH /sessions/:sessionId/composer-queue/:itemId/attachments', () => {
  it('回填 artifactId 并清除 rebind 标记', async () => {
    await app.inject({
      headers: authHeaders(),
      method: 'POST',
      payload: {
        attachmentItems: [{ id: 'att-1', name: '截图.png', sizeBytes: 3, type: 'image' }],
        itemId: 'fill',
        requiresAttachmentRebind: true,
        text: '带附件',
      },
      url: queueUrl(),
    });

    const response = await app.inject({
      headers: authHeaders(),
      method: 'PATCH',
      payload: {
        attachmentItems: [
          {
            artifactId: 'artifact-cross-1',
            id: 'att-1',
            name: '截图.png',
            sizeBytes: 3,
            type: 'image',
          },
        ],
        requiresAttachmentRebind: false,
      },
      url: queueUrl(SESSION_ID, '/fill/attachments'),
    });
    expect(response.statusCode).toBe(200);
    expect(response.json<{ updated: boolean }>().updated).toBe(true);

    const listed = await app.inject({ headers: authHeaders(), method: 'GET', url: queueUrl() });
    const items = listed.json<QueueListBody>().items;
    expect(items[0]?.attachmentItems).toEqual([
      {
        artifactId: 'artifact-cross-1',
        id: 'att-1',
        name: '截图.png',
        sizeBytes: 3,
        type: 'image',
      },
    ]);
    // 副本就绪后「需重新选择附件」不再成立。
    expect(items[0]?.requiresAttachmentRebind).toBe(false);
  });

  it('条目已不存在（已被消费 / 移出）时返回 404，上传方据此回收孤儿副本', async () => {
    const response = await app.inject({
      headers: authHeaders(),
      method: 'PATCH',
      payload: { attachmentItems: [] },
      url: queueUrl(SESSION_ID, '/missing/attachments'),
    });
    expect(response.statusCode).toBe(404);
    expect(response.json<{ ok: boolean }>().ok).toBe(false);
  });

  it('无法回填其他会话的条目', async () => {
    await app.inject({
      headers: authHeaders(),
      method: 'POST',
      payload: { itemId: 'scoped', text: '本会话条目' },
      url: queueUrl(),
    });

    const response = await app.inject({
      headers: authHeaders(),
      method: 'PATCH',
      payload: { attachmentItems: [] },
      url: queueUrl(OTHER_SESSION_ID, '/scoped/attachments'),
    });
    expect(response.statusCode).toBe(404);

    // 原条目未被改动。
    const listed = await app.inject({ headers: authHeaders(), method: 'GET', url: queueUrl() });
    expect(listed.json<QueueListBody>().items[0]?.attachmentItems).toEqual([]);
  });
});

describe('条目离开队列时回收附件跨端副本', () => {
  /** 造一个「上传到会话的磁盘型附件」并把它塞进队列条目。 */
  function seedArtifact(name: string): string {
    const artifact = getGatewayArtifactManager().add({
      sessionId: SESSION_ID,
      type: 'document',
      name,
      path: join(dataDir, 'artifacts', SESSION_ID, name),
      mimeType: 'image/png',
      sizeBytes: 3,
    });
    return artifact.id;
  }

  async function enqueueWithArtifact(itemId: string, artifactId: string): Promise<void> {
    await app.inject({
      headers: authHeaders(),
      method: 'POST',
      payload: {
        attachmentItems: [
          { artifactId, id: `att-${itemId}`, name: '队列附件.png', sizeBytes: 3, type: 'image' },
        ],
        itemId,
        text: '带跨端副本的待发消息',
      },
      url: queueUrl(),
    });
  }

  it('移出条目时删除其 artifactId 指向的磁盘副本', async () => {
    const manager = getGatewayArtifactManager();
    const artifactId = seedArtifact('purge-single.png');
    await enqueueWithArtifact('purge-me', artifactId);
    expect(manager.get(artifactId)).toBeDefined();

    const response = await app.inject({
      headers: authHeaders(),
      method: 'DELETE',
      url: queueUrl(SESSION_ID, '/purge-me'),
    });
    expect(response.statusCode).toBe(200);
    expect(manager.get(artifactId)).toBeUndefined();
  });

  it('清空队列时回收全部条目的副本', async () => {
    const manager = getGatewayArtifactManager();
    const first = seedArtifact('purge-clear-1.png');
    const second = seedArtifact('purge-clear-2.png');
    await enqueueWithArtifact('clear-1', first);
    await enqueueWithArtifact('clear-2', second);

    await app.inject({ headers: authHeaders(), method: 'DELETE', url: queueUrl() });

    expect(manager.get(first)).toBeUndefined();
    expect(manager.get(second)).toBeUndefined();
  });

  it('没有 artifactId 的条目删除时不触碰产物索引', async () => {
    const manager = getGatewayArtifactManager();
    const unrelated = seedArtifact('untouched.png');
    await app.inject({
      headers: authHeaders(),
      method: 'POST',
      payload: { itemId: 'plain', text: '纯文本条目' },
      url: queueUrl(),
    });

    await app.inject({
      headers: authHeaders(),
      method: 'DELETE',
      url: queueUrl(SESSION_ID, '/plain'),
    });

    expect(manager.get(unrelated)).toBeDefined();
    // 收尾：清掉本用例的产物，避免影响后续用例对索引的假设。
    manager.remove(unrelated);
  });
});

describe('DELETE /sessions/:sessionId/composer-queue', () => {
  it('清空只影响目标会话并返回删除条数', async () => {
    await app.inject({
      headers: authHeaders(),
      method: 'POST',
      payload: { itemId: 'a', text: 'A1' },
      url: queueUrl(),
    });
    await app.inject({
      headers: authHeaders(),
      method: 'POST',
      payload: { itemId: 'b', text: 'A2' },
      url: queueUrl(),
    });
    await app.inject({
      headers: authHeaders(),
      method: 'POST',
      payload: { itemId: 'c', text: 'B1' },
      url: queueUrl(OTHER_SESSION_ID),
    });

    const response = await app.inject({
      headers: authHeaders(),
      method: 'DELETE',
      url: queueUrl(),
    });
    expect(response.statusCode).toBe(200);
    expect(response.json<{ removedCount: number }>().removedCount).toBe(2);

    const other = await app.inject({
      headers: authHeaders(),
      method: 'GET',
      url: queueUrl(OTHER_SESSION_ID),
    });
    expect(other.json<QueueListBody>().items).toHaveLength(1);
  });
});

describe('PATCH /sessions/:sessionId/composer-queue/order', () => {
  async function enqueue(itemId: string, text: string): Promise<void> {
    const response = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      payload: { itemId, text },
      url: queueUrl(),
    });
    expect(response.statusCode).toBe(200);
  }

  async function listIds(): Promise<string[]> {
    const listed = await app.inject({ headers: authHeaders(), method: 'GET', url: queueUrl() });
    return listed.json<QueueListBody>().items.map((item) => item.id);
  }

  it('按整队顺序重排，返回权威顺序并广播 reordered', async () => {
    await enqueue('a', '第一条');
    await enqueue('b', '第二条');
    await enqueue('c', '第三条');

    const bus = await import('../../session/composer-queue-events-bus.js');
    const reasons: string[] = [];
    const unsubscribe = bus.subscribeToComposerQueueEvents((event) => reasons.push(event.reason));

    const response = await app.inject({
      headers: authHeaders(),
      method: 'PATCH',
      payload: { itemIds: ['c', 'a', 'b'] },
      url: queueUrl(SESSION_ID, '/order'),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<QueueListBody>().items.map((item) => item.id)).toEqual(['c', 'a', 'b']);
    expect(await listIds()).toEqual(['c', 'a', 'b']);
    // 顺序变了就是队列状态变了：漏了这帧广播，另一端会按旧顺序展示，
    // 并在下一次「上移」时把已经错位的顺序再整队下发一次。
    expect(reasons).toContain('reordered');
    unsubscribe();
  });

  it('重排不改条目内容、投递语义与附件', async () => {
    await app.inject({
      headers: authHeaders(),
      method: 'POST',
      payload: {
        attachmentItems: [{ id: 'att-1', name: '截图.png', sizeBytes: 3, type: 'image' }],
        itemId: 'with-attachment',
        requiresAttachmentRebind: false,
        text: '带附件的那条',
      },
      url: queueUrl(),
    });
    await enqueue('plain', '纯文本');
    await app.inject({
      headers: authHeaders(),
      method: 'PATCH',
      payload: { deliveryMode: 'steering' },
      url: queueUrl(SESSION_ID, '/with-attachment/delivery'),
    });

    await app.inject({
      headers: authHeaders(),
      method: 'PATCH',
      payload: { itemIds: ['plain', 'with-attachment'] },
      url: queueUrl(SESSION_ID, '/order'),
    });

    const listed = await app.inject({ headers: authHeaders(), method: 'GET', url: queueUrl() });
    const items = listed.json<QueueListBody>().items;
    expect(items.map((item) => item.id)).toEqual(['plain', 'with-attachment']);
    expect(items[1]?.text).toBe('带附件的那条');
    expect(items[1]?.deliveryMode).toBe('steering');
    expect(items[1]?.attachmentItems).toHaveLength(1);
  });

  it('名单与当前队列不同集时返回 409（客户端快照过期）', async () => {
    await enqueue('a', '第一条');
    await enqueue('b', '第二条');

    const partial = await app.inject({
      headers: authHeaders(),
      method: 'PATCH',
      payload: { itemIds: ['b'] },
      url: queueUrl(SESSION_ID, '/order'),
    });
    const withGhost = await app.inject({
      headers: authHeaders(),
      method: 'PATCH',
      payload: { itemIds: ['ghost', 'a'] },
      url: queueUrl(SESSION_ID, '/order'),
    });

    expect(partial.statusCode).toBe(409);
    expect(withGhost.statusCode).toBe(409);
    expect(partial.json<{ code: string }>().code).toBe('COMPOSER_QUEUE_ORDER_STALE');
    // 409 之前不得写入任何顺序：残缺名单重排会把没列进去的条目甩到队尾。
    expect(await listIds()).toEqual(['a', 'b']);
  });

  it('空名单 / 超长名单被 schema 拒成 400', async () => {
    await enqueue('a', '第一条');

    const empty = await app.inject({
      headers: authHeaders(),
      method: 'PATCH',
      payload: { itemIds: [] },
      url: queueUrl(SESSION_ID, '/order'),
    });
    const tooMany = await app.inject({
      headers: authHeaders(),
      method: 'PATCH',
      payload: { itemIds: Array.from({ length: 201 }, (_, index) => `id-${index}`) },
      url: queueUrl(SESSION_ID, '/order'),
    });

    expect(empty.statusCode).toBe(400);
    expect(tooMany.statusCode).toBe(400);
  });

  it('越权：不拥有该会话一律 404，且不泄漏会话是否存在', async () => {
    await enqueue('a', '第一条');
    await enqueue('b', '第二条');

    const response = await app.inject({
      headers: authHeaders(OTHER_USER_ID),
      method: 'PATCH',
      payload: { itemIds: ['b', 'a'] },
      url: queueUrl(SESSION_ID, '/order'),
    });

    expect(response.statusCode).toBe(404);
    expect(await listIds()).toEqual(['a', 'b']);
  });

  it('只影响目标会话的顺序', async () => {
    await enqueue('a', 'A1');
    await enqueue('b', 'A2');
    await app.inject({
      headers: authHeaders(),
      method: 'POST',
      payload: { itemId: 'x', text: 'B1' },
      url: queueUrl(OTHER_SESSION_ID),
    });

    await app.inject({
      headers: authHeaders(),
      method: 'PATCH',
      payload: { itemIds: ['b', 'a'] },
      url: queueUrl(SESSION_ID, '/order'),
    });

    const other = await app.inject({
      headers: authHeaders(),
      method: 'GET',
      url: queueUrl(OTHER_SESSION_ID),
    });
    expect(other.json<QueueListBody>().items.map((item) => item.id)).toEqual(['x']);
  });
});
