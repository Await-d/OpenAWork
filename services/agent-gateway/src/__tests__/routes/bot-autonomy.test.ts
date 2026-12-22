import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as AuthModule from '../../infra/auth.js';
import type * as DbModule from '../../infra/db.js';
import type * as ErrorHandlerModule from '../../infra/error-handler.js';
import type * as RequestWorkflowModule from '../../runtime/request-workflow.js';
import type * as BotAutonomyRouteModule from '../../routes/bot-autonomy.js';
import type * as BotStoreModule from '../../bot/bot-store.js';
import type * as BotMemoryStoreModule from '../../bot/bot-memory-store.js';
import type * as BotAutonomyModule from '../../bot/bot-autonomy.js';
import type * as NotificationStoreModule from '../../session/notification-store.js';
import type * as MessageV2AdapterModule from '../../message/message-v2-adapter.js';

const dataDir = mkdtempSync(join(tmpdir(), 'openawork-bot-autonomy-'));

process.env['AI_API_BASE_URL'] = '';
process.env['AI_API_KEY'] = '';
process.env['AI_DEFAULT_MODEL'] = '';
process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'bot-autonomy-test-secret-1234567890';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';
process.env['OPENAWORK_DATA_DIR'] = dataDir;

const USER_ID = 'u-bot-autonomy';
const OTHER_USER_ID = 'u-bot-autonomy-other';

let authPlugin: typeof AuthModule.default;
let requestWorkflowPlugin: typeof RequestWorkflowModule.default;
let dbModule: typeof DbModule;
let registerErrorHandler: typeof ErrorHandlerModule.registerErrorHandler;
let registerBotAutonomyRoutes: typeof BotAutonomyRouteModule.registerBotAutonomyRoutes;
let botStore: typeof BotStoreModule;
let memoryStore: typeof BotMemoryStoreModule;
let autonomy: typeof BotAutonomyModule;
let notificationStore: typeof NotificationStoreModule;
let messageAdapter: typeof MessageV2AdapterModule;
let app: FastifyInstance;

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
  authPlugin = (await import('../../infra/auth.js')).default;
  requestWorkflowPlugin = (await import('../../runtime/request-workflow.js')).default;
  registerErrorHandler = (await import('../../infra/error-handler.js')).registerErrorHandler;
  registerBotAutonomyRoutes = (await import('../../routes/bot-autonomy.js'))
    .registerBotAutonomyRoutes;
  botStore = await import('../../bot/bot-store.js');
  memoryStore = await import('../../bot/bot-memory-store.js');
  autonomy = await import('../../bot/bot-autonomy.js');
  notificationStore = await import('../../session/notification-store.js');
  messageAdapter = await import('../../message/message-v2-adapter.js');
  app = Fastify();
  await app.register(requestWorkflowPlugin);
  await app.register(authPlugin);
  registerErrorHandler(app);
  await app.register(registerBotAutonomyRoutes);
  await app.ready();
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM bot_autonomy_settings');
  dbModule.sqliteRun('DELETE FROM bot_memory_revisions');
  dbModule.sqliteRun('DELETE FROM bot_who_can_ask');
  dbModule.sqliteRun('DELETE FROM bot_triggers');
  dbModule.sqliteRun('DELETE FROM bots');
  dbModule.sqliteRun('DELETE FROM notifications');
  dbModule.sqliteRun('DELETE FROM handoff_records');
  dbModule.sqliteRun('DELETE FROM task_jobs');
  dbModule.sqliteRun('DELETE FROM sessions');
  dbModule.sqliteRun('DELETE FROM team_audit_logs');
  dbModule.sqliteRun('DELETE FROM users');
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    'bot-autonomy@example.com',
  ]);
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    OTHER_USER_ID,
    'bot-autonomy-other@example.com',
  ]);
  autonomy.__setBotAutonomyRunnerForTesting(null);
  autonomy.__resetBotAutonomyInFlightForTesting();
});

afterEach(() => {
  autonomy.__setBotAutonomyRunnerForTesting(null);
  autonomy.__resetBotAutonomyInFlightForTesting();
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

function createBot(overrides: { memory?: string; status?: 'active' | 'paused' | 'archived' } = {}) {
  return botStore.createBot(USER_ID, {
    name: '自治助手',
    purpose: '巡检构建与告警',
    memory: overrides.memory ?? '初始记忆',
    ...(overrides.status ? { status: overrides.status } : {}),
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('Bot 自治路由：归属与状态校验', () => {
  it('非归属 Bot 全部 404 bot_not_found', async () => {
    const bot = createBot();
    const headers = authHeaders(OTHER_USER_ID);
    const cases: Array<{ method: 'GET' | 'POST'; url: string; payload?: Record<string, unknown> }> =
      [
        { method: 'POST', url: `/bots/${bot.id}/memory/upkeep`, payload: {} },
        { method: 'GET', url: `/bots/${bot.id}/memory/revisions` },
        { method: 'POST', url: `/bots/${bot.id}/memory/restore/rev-x` },
        { method: 'POST', url: `/bots/${bot.id}/look-around` },
        {
          method: 'POST',
          url: `/bots/${bot.id}/assign`,
          payload: { kind: 'notification', id: 'n-1' },
        },
      ];
    for (const item of cases) {
      const response = await app.inject({
        headers,
        method: item.method,
        url: item.url,
        ...(item.payload ? { payload: item.payload } : {}),
      });
      expect(response.statusCode).toBe(404);
      expect(response.json<{ code: string }>().code).toBe('bot_not_found');
    }
  });

  it('paused Bot 触发 upkeep / look-around / assign 返回 409 bot_not_active', async () => {
    const bot = createBot({ status: 'paused' });
    for (const item of [
      { url: `/bots/${bot.id}/memory/upkeep`, payload: {} },
      { url: `/bots/${bot.id}/look-around`, payload: {} },
      { url: `/bots/${bot.id}/assign`, payload: { kind: 'notification', id: 'n-1' } },
    ]) {
      const response = await app.inject({
        headers: authHeaders(),
        method: 'POST',
        url: item.url,
        payload: item.payload,
      });
      expect(response.statusCode).toBe(409);
      expect(response.json<{ code: string }>().code).toBe('bot_not_active');
    }
  });
});

describe('Bot 记忆整理与历史', () => {
  it('POST memory/upkeep 使用注入 runner 启动后台会话，单飞生效', async () => {
    const bot = createBot({ memory: '记住用户偏好中文' });
    const gate = deferred<void>();
    const calls: Array<{
      sessionId: string;
      userId: string;
      requestData: { clientRequestId: string; message: string };
    }> = [];
    autonomy.__setBotAutonomyRunnerForTesting(async (input) => {
      calls.push(input);
      await gate.promise;
    });

    const first = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/bots/${bot.id}/memory/upkeep`,
      payload: { reason: '每晚整理' },
    });
    expect(first.statusCode).toBe(202);
    const firstBody = first.json<{ ok: boolean; sessionId: string }>();
    expect(firstBody.ok).toBe(true);
    expect(firstBody.sessionId).toBeTruthy();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.sessionId).toBe(firstBody.sessionId);
    expect(calls[0]?.userId).toBe(USER_ID);
    expect(calls[0]?.requestData.clientRequestId).toBe(
      `bot-memory-upkeep:${bot.id}:${firstBody.sessionId}`,
    );
    expect(calls[0]?.requestData.message).toContain('Memory Upkeep');
    expect(calls[0]?.requestData.message).toContain('记住用户偏好中文');
    // 记忆整理必须通过 bot_memory_replace 工具写回，而不是只在回复正文里输出记忆。
    expect(calls[0]?.requestData.message).toContain('bot_memory_replace');

    // 手动触发也要记「上次整理」：否则页面一直显示「从未」。
    const autonomyAfter = await app.inject({
      headers: authHeaders(),
      method: 'GET',
      url: `/bots/${bot.id}/autonomy`,
    });
    expect(
      autonomyAfter.json<{ settings: { lastMemoryUpkeepAt: string | null } }>().settings
        .lastMemoryUpkeepAt,
    ).toBeTruthy();

    const sessionRow = dbModule.sqliteGet<{ metadata_json: string }>(
      'SELECT metadata_json FROM sessions WHERE id = ? AND user_id = ?',
      [firstBody.sessionId, USER_ID],
    );
    expect(JSON.parse(sessionRow?.metadata_json ?? '{}')).toMatchObject({ botId: bot.id });

    const auditRow = dbModule.sqliteGet<{ action: string }>(
      `SELECT action FROM team_audit_logs
        WHERE user_id = ? AND entity_type = 'bot' AND entity_id = ? AND action = 'bot_memory_upkeep'
        LIMIT 1`,
      [USER_ID, bot.id],
    );
    expect(auditRow?.action).toBe('bot_memory_upkeep');

    const second = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/bots/${bot.id}/memory/upkeep`,
      payload: {},
    });
    expect(second.statusCode).toBe(409);
    expect(second.json<{ code: string }>().code).toBe('bot_memory_upkeep_already_running');

    gate.resolve();
    await flushMicrotasks();
  });

  it('记忆历史列表与恢复；不存在版本 404；limit 超上限 400', async () => {
    const bot = createBot({ memory: 'v3' });
    const first = memoryStore.saveBotMemoryRevision({
      ownerUserId: USER_ID,
      botId: bot.id,
      memory: 'v1',
      reason: '第一次',
    });
    memoryStore.saveBotMemoryRevision({
      ownerUserId: USER_ID,
      botId: bot.id,
      memory: 'v2',
      reason: '第二次',
    });

    const listed = await app.inject({
      headers: authHeaders(),
      method: 'GET',
      url: `/bots/${bot.id}/memory/revisions?limit=10`,
    });
    expect(listed.statusCode).toBe(200);
    const revisions = listed.json<{ revisions: Array<{ id: string; memory: string }> }>().revisions;
    expect(revisions.map((item) => item.memory)).toEqual(['v2', 'v1']);

    const restore = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/bots/${bot.id}/memory/restore/${first!.id}`,
    });
    expect(restore.statusCode).toBe(200);
    expect(restore.json<{ memory: string }>().memory).toBe('v1');
    expect(botStore.getBotById(USER_ID, bot.id)?.memory).toBe('v1');

    const missing = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/bots/${bot.id}/memory/restore/missing-revision`,
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json<{ code: string }>().code).toBe('bot_memory_revision_not_found');

    const tooLarge = await app.inject({
      headers: authHeaders(),
      method: 'GET',
      url: `/bots/${bot.id}/memory/revisions?limit=101`,
    });
    expect(tooLarge.statusCode).toBe(400);
  });

  it('applyMemoryUpkeepResult 覆盖前保存旧记忆并写 bot_memory_upkeep 审计', () => {
    const bot = createBot({ memory: '旧内容' });
    const updated = autonomy.applyMemoryUpkeepResult({
      ownerUserId: USER_ID,
      botId: bot.id,
      memory: '整理后的内容',
      reason: '每晚整理',
    });
    expect(updated.memory).toBe('整理后的内容');
    const revisions = memoryStore.listBotMemoryRevisions({ ownerUserId: USER_ID, botId: bot.id });
    expect(revisions).toHaveLength(1);
    expect(revisions[0]?.memory).toBe('旧内容');
    expect(revisions[0]?.reason).toContain('每晚整理');

    const audit = dbModule.sqliteGet<{ count: number }>(
      `SELECT COUNT(*) AS count FROM team_audit_logs
        WHERE user_id = ? AND entity_type = 'bot' AND entity_id = ? AND action = 'bot_memory_upkeep'`,
      [USER_ID, bot.id],
    );
    expect(Number(audit?.count ?? 0)).toBe(1);

    expect(() =>
      autonomy.applyMemoryUpkeepResult({
        ownerUserId: USER_ID,
        botId: bot.id,
        memory: 'x'.repeat(100_001),
        reason: '过长',
      }),
    ).toThrowError(expect.objectContaining({ code: 'bot_memory_too_long' }));
  });
});

describe('Look around 与 Assign', () => {
  it('POST look-around 启动只读会话；巡检建议写成 informational 通知', async () => {
    const bot = createBot();
    const calls: Array<{
      sessionId: string;
      requestData: { clientRequestId: string; message: string };
    }> = [];
    autonomy.__setBotAutonomyRunnerForTesting((input) => {
      calls.push(input);
    });

    const response = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/bots/${bot.id}/look-around`,
    });
    expect(response.statusCode).toBe(202);
    const body = response.json<{ ok: boolean; sessionId: string }>();
    expect(body.ok).toBe(true);
    expect(calls[0]?.requestData.clientRequestId).toBe(
      `bot-look-around:${bot.id}:${body.sessionId}`,
    );
    expect(calls[0]?.requestData.message).toContain('只读');
    expect(calls[0]?.requestData.message).toContain('Look around');
    // 手动触发也要记「上次巡检」，与自动调度同口径。
    const autonomyAfter = await app.inject({
      headers: authHeaders(),
      method: 'GET',
      url: `/bots/${bot.id}/autonomy`,
    });
    expect(
      autonomyAfter.json<{ settings: { lastLookAroundAt: string | null } }>().settings
        .lastLookAroundAt,
    ).toBeTruthy();
    await flushMicrotasks();

    const suggestion = autonomy.createBotLookAroundSuggestion({
      ownerUserId: USER_ID,
      botId: bot.id,
      title: '有 2 个阻塞任务',
      body: '建议先处理构建失败的任务。',
    });
    const row = dbModule.sqliteGet<{
      event_type: string;
      kind: string;
      title: string;
      session_id: string | null;
    }>(
      'SELECT event_type, kind, title, session_id FROM notifications WHERE id = ? AND user_id = ?',
      [suggestion.id, USER_ID],
    );
    expect(row).toMatchObject({
      event_type: 'bot_look_around',
      kind: 'informational',
      title: '有 2 个阻塞任务',
      session_id: null,
    });
  });

  it('POST assign 支持通知与任务，写 bot_assign 审计；目标不存在 404', async () => {
    const bot = createBot();
    const calls: Array<{
      sessionId: string;
      requestData: { clientRequestId: string; message: string };
    }> = [];
    autonomy.__setBotAutonomyRunnerForTesting((input) => {
      calls.push(input);
    });

    notificationStore.createNotification({
      id: 'notif-assign-1',
      userId: USER_ID,
      sessionId: null,
      eventType: 'task_update',
      kind: 'informational',
      title: '构建失败待跟进',
      body: '主分支构建失败，请排查。',
    });

    const assignedNotification = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/bots/${bot.id}/assign`,
      payload: { kind: 'notification', id: 'notif-assign-1' },
    });
    expect(assignedNotification.statusCode).toBe(202);
    const notificationBody = assignedNotification.json<{ ok: boolean; sessionId: string }>();
    expect(notificationBody.ok).toBe(true);
    expect(calls[0]?.requestData.clientRequestId).toBe(
      `bot-assign:${bot.id}:${notificationBody.sessionId}`,
    );
    expect(calls[0]?.requestData.message).toContain('构建失败待跟进');
    expect(calls[0]?.requestData.message).toContain('主分支构建失败');

    const audit = dbModule.sqliteGet<{ count: number }>(
      `SELECT COUNT(*) AS count FROM team_audit_logs
        WHERE user_id = ? AND entity_type = 'bot' AND entity_id = ? AND action = 'bot_assign'`,
      [USER_ID, bot.id],
    );
    expect(Number(audit?.count ?? 0)).toBe(1);

    // 任务池 handoff 条目（支持复合 id）
    dbModule.sqliteRun(
      `INSERT INTO sessions (id, user_id, title, metadata_json, state_status)
       VALUES ('sess-handoff-from', ?, '来源会话', '{}', 'idle')`,
      [USER_ID],
    );
    dbModule.sqliteRun(
      `INSERT INTO handoff_records
         (id, user_id, from_session_id, from_role_layer, to_role_layer, payload_json, state)
       VALUES ('handoff-1', ?, 'sess-handoff-from', 'c', 'd', ?, 'pending')`,
      [USER_ID, JSON.stringify({ goal: '修复主分支构建' })],
    );
    const assignedTask = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/bots/${bot.id}/assign`,
      payload: { kind: 'task', id: 'handoff:handoff-1' },
    });
    expect(assignedTask.statusCode).toBe(202);
    expect(calls[1]?.requestData.message).toContain('修复主分支构建');

    const missing = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/bots/${bot.id}/assign`,
      payload: { kind: 'notification', id: 'not-exist' },
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json<{ code: string }>().code).toBe('bot_assign_target_not_found');
    await flushMicrotasks();
  });
});

describe('Bot 自治配置路由（GET/PUT autonomy）', () => {
  it('GET 默认关闭；PUT 局部更新并持久化', async () => {
    const bot = createBot();
    const initial = await app.inject({
      headers: authHeaders(),
      method: 'GET',
      url: `/bots/${bot.id}/autonomy`,
    });
    expect(initial.statusCode).toBe(200);
    expect(
      initial.json<{ ok: boolean; settings: Record<string, unknown> }>().settings,
    ).toMatchObject({
      botId: bot.id,
      memoryUpkeepEnabled: false,
      lookAroundEnabled: false,
      lastMemoryUpkeepAt: null,
      lastLookAroundAt: null,
    });

    const updated = await app.inject({
      headers: authHeaders(),
      method: 'PUT',
      url: `/bots/${bot.id}/autonomy`,
      payload: { memoryUpkeepEnabled: true, memoryUpkeepIntervalMs: 120_000 },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json<{ settings: Record<string, unknown> }>().settings).toMatchObject({
      memoryUpkeepEnabled: true,
      memoryUpkeepIntervalMs: 120_000,
      lookAroundEnabled: false,
    });

    const reread = await app.inject({
      headers: authHeaders(),
      method: 'GET',
      url: `/bots/${bot.id}/autonomy`,
    });
    expect(reread.json<{ settings: Record<string, unknown> }>().settings).toMatchObject({
      memoryUpkeepEnabled: true,
      memoryUpkeepIntervalMs: 120_000,
    });
  });

  it('PUT 参数非法 400；非归属 Bot 的 GET/PUT 返回 404', async () => {
    const bot = createBot();
    const invalid = await app.inject({
      headers: authHeaders(),
      method: 'PUT',
      url: `/bots/${bot.id}/autonomy`,
      payload: { memoryUpkeepIntervalMs: 1_000 },
    });
    expect(invalid.statusCode).toBe(400);

    const otherGet = await app.inject({
      headers: authHeaders(OTHER_USER_ID),
      method: 'GET',
      url: `/bots/${bot.id}/autonomy`,
    });
    expect(otherGet.statusCode).toBe(404);
    expect(otherGet.json<{ code: string }>().code).toBe('bot_not_found');

    const otherPut = await app.inject({
      headers: authHeaders(OTHER_USER_ID),
      method: 'PUT',
      url: `/bots/${bot.id}/autonomy`,
      payload: { lookAroundEnabled: true },
    });
    expect(otherPut.statusCode).toBe(404);
    expect(otherPut.json<{ code: string }>().code).toBe('bot_not_found');
  });
});

describe('Look around 自动通知', () => {
  it('巡检 runner 完成后把最后一条 assistant 文本写成 informational 通知；无建议时不写', async () => {
    const bot = createBot();
    autonomy.__setBotAutonomyRunnerForTesting(async (input) => {
      messageAdapter.appendSessionMessageV2({
        sessionId: input.sessionId,
        userId: USER_ID,
        role: 'assistant',
        clientRequestId: `look-reply:${input.sessionId}`,
        content: [{ type: 'text', text: '建议：检查阻塞任务\n依据：任务池有 2 个 blocked' }],
      });
    });

    const response = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/bots/${bot.id}/look-around`,
    });
    expect(response.statusCode).toBe(202);
    await flushMicrotasks();
    await flushMicrotasks();

    const row = dbModule.sqliteGet<{
      event_type: string;
      kind: string;
      title: string;
      body: string;
    }>(
      "SELECT event_type, kind, title, body FROM notifications WHERE event_type = 'bot_look_around' AND user_id = ? LIMIT 1",
      [USER_ID],
    );
    expect(row).toMatchObject({
      event_type: 'bot_look_around',
      kind: 'informational',
      title: '自治助手 巡检建议',
    });
    expect(row?.body).toContain('建议：检查阻塞任务');

    // 无建议时不再生成通知
    dbModule.sqliteRun('DELETE FROM notifications');
    autonomy.__resetBotAutonomyInFlightForTesting();
    autonomy.__setBotAutonomyRunnerForTesting(async (input) => {
      messageAdapter.appendSessionMessageV2({
        sessionId: input.sessionId,
        userId: USER_ID,
        role: 'assistant',
        clientRequestId: `look-empty:${input.sessionId}`,
        content: [{ type: 'text', text: '暂无需要关注的建议' }],
      });
    });
    const second = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/bots/${bot.id}/look-around`,
    });
    expect(second.statusCode).toBe(202);
    await flushMicrotasks();
    await flushMicrotasks();
    const count = dbModule.sqliteGet<{ count: number }>(
      "SELECT COUNT(*) AS count FROM notifications WHERE event_type = 'bot_look_around'",
    );
    expect(Number(count?.count ?? 0)).toBe(0);
  });
});
