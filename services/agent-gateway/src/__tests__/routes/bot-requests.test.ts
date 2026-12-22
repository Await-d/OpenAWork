import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as AuthModule from '../../infra/auth.js';
import type * as DbModule from '../../infra/db.js';
import type * as ErrorHandlerModule from '../../infra/error-handler.js';
import type * as RequestWorkflowModule from '../../runtime/request-workflow.js';
import type * as BotRequestsRouteModule from '../../routes/bot-requests.js';
import type * as BotRequestStoreModule from '../../bot/bot-request-store.js';
import type * as BotStoreModule from '../../bot/bot-store.js';

const dataDir = mkdtempSync(join(tmpdir(), 'openawork-bot-requests-route-'));
const workspaceRoot = mkdtempSync(join(tmpdir(), 'openawork-bot-requests-route-ws-'));

process.env['AI_API_BASE_URL'] = '';
process.env['AI_API_KEY'] = '';
process.env['AI_DEFAULT_MODEL'] = '';
process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'bot-requests-route-test-secret-1234567890';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';
process.env['OPENAWORK_DATA_DIR'] = dataDir;
process.env['WORKSPACE_ACCESS_MODE'] = 'restricted';
process.env['WORKSPACE_ROOT'] = workspaceRoot;

const USER_ID = 'u-bot-requests-route';
const OTHER_USER_ID = 'u-bot-requests-route-other';

let authPlugin: typeof AuthModule.default;
let requestWorkflowPlugin: typeof RequestWorkflowModule.default;
let dbModule: typeof DbModule;
let registerErrorHandler: typeof ErrorHandlerModule.registerErrorHandler;
let registerBotRequestRoutes: typeof BotRequestsRouteModule.registerBotRequestRoutes;
let botStore: typeof BotStoreModule;
let store: typeof BotRequestStoreModule;
let app: FastifyInstance;

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
  authPlugin = (await import('../../infra/auth.js')).default;
  requestWorkflowPlugin = (await import('../../runtime/request-workflow.js')).default;
  registerErrorHandler = (await import('../../infra/error-handler.js')).registerErrorHandler;
  registerBotRequestRoutes = (await import('../../routes/bot-requests.js'))
    .registerBotRequestRoutes;
  botStore = await import('../../bot/bot-store.js');
  store = await import('../../bot/bot-request-store.js');
  app = Fastify();
  await app.register(requestWorkflowPlugin);
  await app.register(authPlugin);
  registerErrorHandler(app);
  await app.register(registerBotRequestRoutes);
  await app.ready();
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM bot_requests');
  dbModule.sqliteRun('DELETE FROM bot_who_can_ask');
  dbModule.sqliteRun('DELETE FROM bot_triggers');
  dbModule.sqliteRun('DELETE FROM bots');
  dbModule.sqliteRun('DELETE FROM notifications');
  dbModule.sqliteRun('DELETE FROM sessions');
  dbModule.sqliteRun('DELETE FROM team_members');
  dbModule.sqliteRun('DELETE FROM team_audit_logs');
  dbModule.sqliteRun('DELETE FROM users');
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    'bot-requests-route@example.com',
  ]);
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    OTHER_USER_ID,
    'bot-requests-route-other@example.com',
  ]);
  // 路由测试不触发真实 LLM：后台运行器替换为 no-op。
  store.setBotRequestRunnerForTesting(async () => undefined);
});

afterEach(() => {
  store.setBotRequestRunnerForTesting(null);
});

afterAll(async () => {
  await app.close();
  await dbModule.closeDb();
});

function authHeaders(userId = USER_ID): { authorization: string } {
  return {
    authorization: `Bearer ${app.jwt.sign({ sub: userId, email: `${userId}@example.com` })}`,
  };
}

function createTestBot(ownerUserId: string, name: string) {
  return botStore.createBot(ownerUserId, { name });
}

describe('Bot 间请求 REST 路由', () => {
  it('未认证 401；非归属 Bot 返回 404 bot_not_found', async () => {
    const foreignBot = createTestBot(OTHER_USER_ID, '外部助手');

    const unauthenticated = await app.inject({
      method: 'GET',
      url: `/bots/${foreignBot.id}/requests`,
    });
    expect(unauthenticated.statusCode).toBe(401);

    const getOwned = await app.inject({
      headers: authHeaders(),
      method: 'GET',
      url: `/bots/${foreignBot.id}/requests`,
    });
    expect(getOwned.statusCode).toBe(404);
    expect(getOwned.json()).toMatchObject({ code: 'bot_not_found' });

    const postCreate = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/bots/${foreignBot.id}/requests`,
      payload: { toBotId: foreignBot.id, kind: 'status', subject: 'x', body: 'y' },
    });
    expect(postCreate.statusCode).toBe(404);
    expect(postCreate.json()).toMatchObject({ code: 'bot_not_found' });

    const postReply = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/bots/${foreignBot.id}/requests/req-1/reply`,
      payload: { body: '回复' },
    });
    expect(postReply.statusCode).toBe(404);
    expect(postReply.json()).toMatchObject({ code: 'bot_not_found' });
  });

  it('创建请求（toBotId / toBotName）、inbox/outbox 列表与状态过滤', async () => {
    const fromBot = createTestBot(USER_ID, '值班助手');
    const toBot = createTestBot(USER_ID, '巡检助手');

    const created = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/bots/${fromBot.id}/requests`,
      payload: {
        toBotId: toBot.id,
        kind: 'question',
        subject: '检查构建',
        body: '请检查最新构建状态',
      },
    });
    expect(created.statusCode).toBe(201);
    const createdBody = created.json<{
      ok: boolean;
      duplicate: boolean;
      request: { id: string; fromBotId: string; toBotId: string; status: string };
    }>();
    expect(createdBody.ok).toBe(true);
    expect(createdBody.duplicate).toBe(false);
    expect(createdBody.request).toMatchObject({
      fromBotId: fromBot.id,
      toBotId: toBot.id,
      status: 'pending',
    });

    const inbox = await app.inject({
      headers: authHeaders(),
      method: 'GET',
      url: `/bots/${toBot.id}/requests?direction=inbox`,
    });
    expect(inbox.statusCode).toBe(200);
    const inboxBody = inbox.json<{ requests: Array<{ id: string }> }>();
    expect(inboxBody.requests.map((request) => request.id)).toEqual([createdBody.request.id]);

    const outbox = await app.inject({
      headers: authHeaders(),
      method: 'GET',
      url: `/bots/${fromBot.id}/requests?direction=outbox`,
    });
    expect(outbox.statusCode).toBe(200);
    expect(outbox.json<{ requests: Array<{ id: string }> }>().requests.map((r) => r.id)).toEqual([
      createdBody.request.id,
    ]);

    const byName = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/bots/${fromBot.id}/requests`,
      payload: {
        toBotName: '巡检助手',
        kind: 'status',
        subject: '进度同步',
        body: '已完成巡检',
      },
    });
    expect(byName.statusCode).toBe(201);
    expect(byName.json<{ request: { toBotId: string; kind: string } }>().request).toMatchObject({
      toBotId: toBot.id,
      kind: 'status',
    });

    const pendingOnly = await app.inject({
      headers: authHeaders(),
      method: 'GET',
      url: `/bots/${toBot.id}/requests?direction=inbox&status=pending&limit=1`,
    });
    expect(pendingOnly.statusCode).toBe(200);
    expect(pendingOnly.json<{ requests: unknown[] }>().requests).toHaveLength(1);

    const sentAuditCount = dbModule.sqliteGet<{ count: number }>(
      "SELECT COUNT(*) AS count FROM team_audit_logs WHERE action = 'bot_request_sent'",
    );
    expect(sentAuditCount?.count).toBeGreaterThanOrEqual(2);
  });

  it('创建请求错误映射：目标不存在 404、跨 owner 403、链深超限 400', async () => {
    const fromBot = createTestBot(USER_ID, '值班助手');
    const toBot = createTestBot(USER_ID, '巡检助手');
    const foreignBot = createTestBot(OTHER_USER_ID, '外部助手');

    const missing = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/bots/${fromBot.id}/requests`,
      payload: { toBotId: 'missing-bot', kind: 'status', subject: 'x', body: 'y' },
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ code: 'bot_request_not_found' });

    const crossOwner = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/bots/${fromBot.id}/requests`,
      payload: { toBotId: foreignBot.id, kind: 'status', subject: 'x', body: 'y' },
    });
    expect(crossOwner.statusCode).toBe(403);
    expect(crossOwner.json()).toMatchObject({ code: 'bot_request_denied' });

    let parentRequestId: string | undefined;
    let depth4Id = '';
    for (let depth = 1; depth <= 4; depth += 1) {
      // 真实调用链：每一层的发件方是上一层请求的接收方（A→B→A→B→A）。
      const layerFromBot = depth % 2 === 1 ? fromBot : toBot;
      const layerToBot = depth % 2 === 1 ? toBot : fromBot;
      const created = store.createBotRequest({
        ownerUserId: USER_ID,
        fromBotId: layerFromBot.id,
        toBotId: layerToBot.id,
        kind: 'question',
        subject: `链深 ${depth}`,
        body: `第 ${depth} 层`,
        skipWakeup: true,
        ...(parentRequestId ? { parentRequestId } : {}),
      });
      parentRequestId = created.request.id;
      if (depth === 4) depth4Id = created.request.id;
    }

    const tooDeep = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/bots/${fromBot.id}/requests`,
      payload: {
        toBotId: toBot.id,
        kind: 'question',
        subject: '链深 5',
        body: '第 5 层',
        parentRequestId: depth4Id,
      },
    });
    expect(tooDeep.statusCode).toBe(400);
    expect(tooDeep.json()).toMatchObject({ code: 'bot_request_depth_exceeded' });
  });

  it('回复：仅接收方可回复、只记录首次 outcome、参数与归属错误映射', async () => {
    const fromBot = createTestBot(USER_ID, '值班助手');
    const toBot = createTestBot(USER_ID, '巡检助手');

    const created = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/bots/${fromBot.id}/requests`,
      payload: {
        toBotId: toBot.id,
        kind: 'question',
        subject: '请回复',
        body: '请给出结论',
      },
    });
    expect(created.statusCode).toBe(201);
    const requestId = created.json<{ request: { id: string } }>().request.id;

    const firstReply = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/bots/${toBot.id}/requests/${requestId}/reply`,
      payload: { body: '第一次回复' },
    });
    expect(firstReply.statusCode).toBe(200);
    expect(firstReply.json()).toMatchObject({
      ok: true,
      alreadyAnswered: false,
      request: { id: requestId, status: 'answered', answer: '第一次回复' },
    });

    const secondReply = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/bots/${toBot.id}/requests/${requestId}/reply`,
      payload: { body: '第二次回复' },
    });
    expect(secondReply.statusCode).toBe(200);
    expect(secondReply.json()).toMatchObject({
      ok: true,
      alreadyAnswered: true,
      request: { id: requestId, status: 'answered', answer: '第一次回复' },
    });

    const wrongBotReply = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/bots/${fromBot.id}/requests/${requestId}/reply`,
      payload: { body: '非接收方' },
    });
    expect(wrongBotReply.statusCode).toBe(403);
    expect(wrongBotReply.json()).toMatchObject({ code: 'bot_request_denied' });

    const emptyReply = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/bots/${toBot.id}/requests/${requestId}/reply`,
      payload: { body: '   ' },
    });
    expect(emptyReply.statusCode).toBe(400);

    const missingReply = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/bots/${toBot.id}/requests/not-exist/reply`,
      payload: { body: '回复' },
    });
    expect(missingReply.statusCode).toBe(404);
    expect(missingReply.json()).toMatchObject({ code: 'bot_request_not_found' });

    const answeredAuditCount = dbModule.sqliteGet<{ count: number }>(
      "SELECT COUNT(*) AS count FROM team_audit_logs WHERE action = 'bot_request_answered' AND entity_id = ?",
      [requestId],
    );
    expect(answeredAuditCount?.count).toBe(1);
  });
});
