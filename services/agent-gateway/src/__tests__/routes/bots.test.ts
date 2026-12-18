import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as AuthModule from '../../infra/auth.js';
import type * as DbModule from '../../infra/db.js';
import type * as ErrorHandlerModule from '../../infra/error-handler.js';
import type * as RequestWorkflowModule from '../../runtime/request-workflow.js';
import type * as BotsRouteModule from '../../routes/bots.js';
import type * as BotStoreModule from '../../bot/bot-store.js';
import type * as CronRouterModule from '../../cron/router.js';
import type * as ChannelPersonaPromptModule from '../../channels/channel-persona-prompt.js';
import type * as NotificationStoreModule from '../../session/notification-store.js';

const dataDir = mkdtempSync(join(tmpdir(), 'openawork-bots-'));
const workspaceRoot = mkdtempSync(join(tmpdir(), 'openawork-bots-ws-'));

process.env['AI_API_BASE_URL'] = '';
process.env['AI_API_KEY'] = '';
process.env['AI_DEFAULT_MODEL'] = '';
process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'bots-test-secret-1234567890';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';
process.env['OPENAWORK_DATA_DIR'] = dataDir;
process.env['WORKSPACE_ACCESS_MODE'] = 'restricted';
process.env['WORKSPACE_ROOT'] = workspaceRoot;

const USER_ID = 'u-bots';
const OTHER_USER_ID = 'u-bots-other';
const SESSION_ID = 'sess-bots';

let authPlugin: typeof AuthModule.default;
let requestWorkflowPlugin: typeof RequestWorkflowModule.default;
let dbModule: typeof DbModule;
let registerErrorHandler: typeof ErrorHandlerModule.registerErrorHandler;
let registerBotsRoutes: typeof BotsRouteModule.registerBotsRoutes;
let botStore: typeof BotStoreModule;
let cronRouter: typeof CronRouterModule;
let channelPersonaPrompt: typeof ChannelPersonaPromptModule;
let notificationStore: typeof NotificationStoreModule;
let app: FastifyInstance;

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
  authPlugin = (await import('../../infra/auth.js')).default;
  requestWorkflowPlugin = (await import('../../runtime/request-workflow.js')).default;
  registerErrorHandler = (await import('../../infra/error-handler.js')).registerErrorHandler;
  registerBotsRoutes = (await import('../../routes/bots.js')).registerBotsRoutes;
  botStore = await import('../../bot/bot-store.js');
  cronRouter = await import('../../cron/router.js');
  channelPersonaPrompt = await import('../../channels/channel-persona-prompt.js');
  notificationStore = await import('../../session/notification-store.js');
  app = Fastify();
  await app.register(requestWorkflowPlugin);
  await app.register(authPlugin);
  registerErrorHandler(app);
  await app.register(registerBotsRoutes);
  await app.ready();
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM bot_who_can_ask');
  dbModule.sqliteRun('DELETE FROM bot_triggers');
  dbModule.sqliteRun('DELETE FROM bots');
  dbModule.sqliteRun('DELETE FROM notifications');
  dbModule.sqliteRun('DELETE FROM handoff_records');
  dbModule.sqliteRun('DELETE FROM sessions');
  dbModule.sqliteRun('DELETE FROM team_members');
  dbModule.sqliteRun('DELETE FROM team_audit_logs');
  dbModule.sqliteRun('DELETE FROM cron_jobs');
  dbModule.sqliteRun('DELETE FROM cron_job_executions');
  dbModule.sqliteRun('DELETE FROM users');
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    'bots@example.com',
  ]);
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    OTHER_USER_ID,
    'bots-other@example.com',
  ]);
  dbModule.sqliteRun(
    `INSERT INTO sessions (id, user_id, title, metadata_json, state_status)
     VALUES (?, ?, 'bot 会话', ?, 'running')`,
    [SESSION_ID, USER_ID, JSON.stringify({ botId: 'placeholder' })],
  );
});

afterEach(() => {
  for (const job of cronRouter.cronScheduler.listJobs()) {
    if (job.user_id === USER_ID || job.user_id === OTHER_USER_ID) {
      try {
        cronRouter.cronScheduler.removeJob(job.id);
      } catch {
        // ignore cleanup failures
      }
    }
  }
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

async function createBotViaApi(overrides: Record<string, unknown> = {}) {
  const response = await app.inject({
    headers: authHeaders(),
    method: 'POST',
    url: '/bots',
    payload: {
      name: '值班助手',
      purpose: '巡检构建与告警',
      persona: '简洁、可靠',
      workspaceRoot,
      ...overrides,
    },
  });
  expect(response.statusCode).toBe(201);
  return response.json<{ bot: { id: string; name: string; memory: string } }>().bot;
}

describe('Bot CRUD / memory / who-can-ask', () => {
  it('创建 Bot（默认 owner 规则）、列表、更新、记忆读写；非归属 404', async () => {
    const bot = await createBotViaApi({ memory: '初始记忆' });
    const list = await app.inject({ headers: authHeaders(), method: 'GET', url: '/bots' });
    expect(list.statusCode).toBe(200);
    expect(list.json<{ bots: Array<{ id: string }> }>().bots.map((b) => b.id)).toEqual([bot.id]);

    const detail = await app.inject({
      headers: authHeaders(),
      method: 'GET',
      url: `/bots/${bot.id}`,
    });
    expect(detail.statusCode).toBe(200);
    expect(detail.json<{ whoCanAsk: Array<{ subjectType: string }> }>().whoCanAsk).toEqual([
      expect.objectContaining({ subjectType: 'owner' }),
    ]);

    const memory = await app.inject({
      headers: authHeaders(),
      method: 'GET',
      url: `/bots/${bot.id}/memory`,
    });
    expect(memory.json()).toEqual({ ok: true, memory: '初始记忆' });

    const putMemory = await app.inject({
      headers: authHeaders(),
      method: 'PUT',
      url: `/bots/${bot.id}/memory`,
      payload: { memory: '# MEMORY\n- 偏好中文回复' },
    });
    expect(putMemory.statusCode).toBe(200);
    expect(putMemory.json().memory).toContain('偏好中文回复');

    const patched = await app.inject({
      headers: authHeaders(),
      method: 'PATCH',
      url: `/bots/${bot.id}`,
      payload: { name: '新名字', status: 'paused' },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json<{ bot: { name: string; status: string } }>().bot).toMatchObject({
      name: '新名字',
      status: 'paused',
    });

    const other = await app.inject({
      headers: authHeaders(OTHER_USER_ID),
      method: 'GET',
      url: `/bots/${bot.id}`,
    });
    expect(other.statusCode).toBe(404);
  });

  it('who-can-ask 规则校验与匹配（owner/user/role/team/anyone）', async () => {
    const bot = await createBotViaApi({
      whoCanAsk: [
        { subjectType: 'owner' },
        { subjectType: 'user', subjectId: 'member-platform-id' },
        { subjectType: 'role', subjectId: 'admin' },
        { subjectType: 'team', subjectId: 'team-1' },
      ],
    });
    const stored = botStore.getBotById(USER_ID, bot.id);
    expect(stored).toBeTruthy();
    dbModule.sqliteRun(
      "INSERT INTO team_members (id, user_id, name, email, role) VALUES ('tm-1', ?, 'Admin', 'admin@example.com', 'admin')",
      [USER_ID],
    );
    expect(
      botStore.authorizeBotAsk({
        bot: stored!,
        actor: { platformUserId: 'x', senderName: 'Owner', userId: USER_ID },
      }),
    ).toMatchObject({ allowed: true, reason: 'owner' });
    expect(
      botStore.authorizeBotAsk({
        bot: stored!,
        actor: { platformUserId: 'member-platform-id', senderName: 'M' },
      }),
    ).toMatchObject({ allowed: true, reason: 'user:member-platform-id' });
    expect(
      botStore.authorizeBotAsk({
        bot: stored!,
        actor: { platformUserId: 'x', senderName: 'A', userId: 'admin@example.com' },
      }),
    ).toMatchObject({ allowed: true, reason: 'role:admin' });
    expect(
      botStore.authorizeBotAsk({
        bot: stored!,
        actor: { platformUserId: 'x', senderName: 'T', workspaceId: 'team-1' },
      }),
    ).toMatchObject({ allowed: true, reason: 'team:team-1' });
    expect(
      botStore.authorizeBotAsk({
        bot: stored!,
        actor: { platformUserId: 'stranger', senderName: 'S' },
      }),
    ).toMatchObject({ allowed: false });

    const invalid = await app.inject({
      headers: authHeaders(),
      method: 'PUT',
      url: `/bots/${bot.id}/who-can-ask`,
      payload: { rules: [{ subjectType: 'user' }] },
    });
    expect(invalid.statusCode).toBe(400);

    const updated = await app.inject({
      headers: authHeaders(),
      method: 'PUT',
      url: `/bots/${bot.id}/who-can-ask`,
      payload: { rules: [{ subjectType: 'anyone' }] },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json<{ rules: unknown[] }>().rules).toHaveLength(1);
  });

  it('渠道触发匹配 + 绑定会话后注入 bot 人设 / 记忆与审计', async () => {
    const bot = await createBotViaApi({
      memory: '记住用户偏好中文',
      agentId: 'agent-1',
    });
    const triggerResp = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/bots/${bot.id}/triggers`,
      payload: {
        type: 'channel',
        config: { channelId: 'ch-1', chatId: 'chat-1', requireMention: true },
      },
    });
    expect(triggerResp.statusCode).toBe(201);

    expect(
      botStore.findBotForChannelInbound({
        ownerUserId: USER_ID,
        channelId: 'ch-1',
        chatId: 'chat-1',
        message: '普通消息',
      }),
    ).toBeNull();
    const matched = botStore.findBotForChannelInbound({
      ownerUserId: USER_ID,
      channelId: 'ch-1',
      chatId: 'chat-1',
      message: '@值班助手 帮我巡检',
    });
    expect(matched?.bot.id).toBe(bot.id);

    const storedBot = botStore.getBotById(USER_ID, bot.id)!;
    dbModule.sqliteRun('UPDATE sessions SET metadata_json = ? WHERE id = ?', [
      JSON.stringify({ source: 'channel' }),
      SESSION_ID,
    ]);
    botStore.bindBotToSession({ bot: storedBot, sessionId: SESSION_ID, userId: USER_ID });
    const row = dbModule.sqliteGet<{ metadata_json: string }>(
      'SELECT metadata_json FROM sessions WHERE id = ?',
      [SESSION_ID],
    );
    const metadata = JSON.parse(row?.metadata_json ?? '{}') as Record<string, unknown>;
    expect(metadata['botId']).toBe(bot.id);
    expect(metadata['agentId']).toBe('agent-1');
    expect(metadata['workingDirectory']).toBe(workspaceRoot);
    expect(
      channelPersonaPrompt.resolveChannelPersonaSystemPrompt(row?.metadata_json ?? ''),
    ).toContain('记住用户偏好中文');

    botStore.logBotAudit({
      action: 'bot_denied',
      botId: bot.id,
      ownerUserId: USER_ID,
      summary: '拒绝陌生人',
      actorEmail: 'stranger',
    });
    const audit = await app.inject({
      headers: authHeaders(),
      method: 'GET',
      url: `/bots/${bot.id}/audit`,
    });
    expect(audit.statusCode).toBe(200);
    expect(audit.json<{ logs: Array<{ action: string; summary: string }> }>().logs).toContainEqual(
      expect.objectContaining({ action: 'bot_denied', summary: '拒绝陌生人' }),
    );
  });

  it('定时触发绑定 cron：创建任务、删除触发器同步移除任务', async () => {
    const bot = await createBotViaApi({ agentId: 'agent-cron' });
    const response = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/bots/${bot.id}/triggers`,
      payload: {
        type: 'schedule',
        config: {
          name: '每日巡检',
          scheduleKind: 'every',
          scheduleEvery: 600_000,
          prompt: '检查构建状态',
        },
      },
    });
    expect(response.statusCode).toBe(201);
    const body = response.json<{ trigger: { id: string }; cronJobId: string }>();
    expect(body.cronJobId).toBeTruthy();
    const job = cronRouter.cronScheduler.getJob(body.cronJobId);
    expect(job).toMatchObject({
      name: '每日巡检',
      agent_id: 'agent-cron',
      working_folder: workspaceRoot,
      schedule_kind: 'every',
    });
    expect(job?.prompt).toContain('值班助手');
    expect(job?.prompt).toContain('检查构建状态');

    const removed = await app.inject({
      headers: authHeaders(),
      method: 'DELETE',
      url: `/bots/${bot.id}/triggers/${body.trigger.id}`,
    });
    expect(removed.statusCode).toBe(200);
    expect(cronRouter.cronScheduler.getJob(body.cronJobId)).toBeUndefined();
  });

  it('Bot Home 复用通知 actionable 与 bot 会话/任务列', async () => {
    const bot = await createBotViaApi();
    dbModule.sqliteRun('UPDATE sessions SET metadata_json = ? WHERE id = ?', [
      JSON.stringify({ botId: bot.id }),
      SESSION_ID,
    ]);
    notificationStore.createNotification({
      id: 'notif-bot-1',
      userId: USER_ID,
      sessionId: SESSION_ID,
      eventType: 'permission_asked',
      kind: 'actionable',
      title: '需要批准 bash',
      body: '等待批准',
    });
    dbModule.sqliteRun(
      `INSERT INTO sessions (id, user_id, title, metadata_json, state_status)
       VALUES ('sess-bot-idle', ?, '已完成会话', ?, 'idle')`,
      [USER_ID, JSON.stringify({ botId: bot.id })],
    );

    const home = await app.inject({
      headers: authHeaders(),
      method: 'GET',
      url: `/bots/${bot.id}/home`,
    });
    expect(home.statusCode).toBe(200);
    const body = home.json<{
      home: {
        needsYou: Array<{ kind: string; title: string }>;
        inProgress: Array<{ kind: string; id: string }>;
        planned: unknown[];
        closed: Array<{ kind: string; id: string }>;
      };
    }>();
    expect(body.home.needsYou).toContainEqual(
      expect.objectContaining({ kind: 'notification', title: '需要批准 bash' }),
    );
    expect(body.home.inProgress).toContainEqual(
      expect.objectContaining({ kind: 'session', id: SESSION_ID }),
    );
    expect(body.home.closed).toContainEqual(
      expect.objectContaining({ kind: 'session', id: 'sess-bot-idle' }),
    );
    expect(Array.isArray(body.home.planned)).toBe(true);
  });
});
