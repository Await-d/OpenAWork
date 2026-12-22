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
import type * as BotGroupStoreModule from '../../bot/bot-group-store.js';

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
let botGroupStore: typeof BotGroupStoreModule;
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
  botGroupStore = await import('../../bot/bot-group-store.js');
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
    expect(metadata['botPersona']).toMatchObject({ title: '值班助手' });
    expect(metadata['channelPersona']).toMatchObject({ title: '值班助手' });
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

describe('Bot 生命周期与 schedule 触发器联动', () => {
  async function createScheduleTrigger(
    botId: string,
    prompt: string,
    options: { enabled?: boolean } = {},
  ): Promise<{ triggerId: string; cronJobId: string }> {
    const response = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/bots/${botId}/triggers`,
      payload: {
        type: 'schedule',
        config: {
          prompt,
          scheduleKind: 'every',
          scheduleEvery: 60_000,
          ...(options.enabled !== undefined ? { enabled: options.enabled } : {}),
        },
        ...(options.enabled !== undefined ? { enabled: options.enabled } : {}),
      },
    });
    expect(response.statusCode).toBe(201);
    const body = response.json<{ trigger: { id: string }; cronJobId: string }>();
    return { triggerId: body.trigger.id, cronJobId: body.cronJobId };
  }

  it('暂停 / 归档停用名下 cron 任务，恢复仅重新启用触发器 enabled 的任务并重建 prompt', async () => {
    const bot = await createBotViaApi({ memory: '旧记忆', persona: '旧人格' });
    const active = await createScheduleTrigger(bot.id, '巡检 A');
    const disabled = await createScheduleTrigger(bot.id, '巡检 B', { enabled: false });
    expect(cronRouter.cronScheduler.getJob(active.cronJobId)?.enabled).toBe(true);
    expect(cronRouter.cronScheduler.getJob(disabled.cronJobId)?.enabled).toBe(false);

    // 暂停 → 两任务都必须停
    const pause = await app.inject({
      headers: authHeaders(),
      method: 'PATCH',
      url: `/bots/${bot.id}`,
      payload: { status: 'paused' },
    });
    expect(pause.statusCode).toBe(200);
    expect(cronRouter.cronScheduler.getJob(active.cronJobId)?.enabled).toBe(false);
    expect(cronRouter.cronScheduler.getJob(disabled.cronJobId)?.enabled).toBe(false);

    // 暂停期间改记忆人格，再恢复 → prompt 重建，只恢复 enabled=1 的触发器
    await app.inject({
      headers: authHeaders(),
      method: 'PUT',
      url: `/bots/${bot.id}/memory`,
      payload: { memory: '新记忆' },
    });
    await app.inject({
      headers: authHeaders(),
      method: 'PATCH',
      url: `/bots/${bot.id}`,
      payload: { persona: '新人格' },
    });
    const resume = await app.inject({
      headers: authHeaders(),
      method: 'PATCH',
      url: `/bots/${bot.id}`,
      payload: { status: 'active' },
    });
    expect(resume.statusCode).toBe(200);
    const resumed = cronRouter.cronScheduler.getJob(active.cronJobId);
    expect(resumed?.enabled).toBe(true);
    expect(resumed?.prompt).toContain('新人格');
    expect(resumed?.prompt).toContain('新记忆');
    expect(cronRouter.cronScheduler.getJob(disabled.cronJobId)?.enabled).toBe(false);

    // 归档 → 再次全部停用
    const archive = await app.inject({
      headers: authHeaders(),
      method: 'PATCH',
      url: `/bots/${bot.id}`,
      payload: { status: 'archived' },
    });
    expect(archive.statusCode).toBe(200);
    expect(cronRouter.cronScheduler.getJob(active.cronJobId)?.enabled).toBe(false);
  });

  it('Bot Home 能看到带 botId 的 cron 执行会话', async () => {
    const bot = await createBotViaApi();
    const { cronJobId } = await createScheduleTrigger(bot.id, '巡检');
    // 模拟 cron 运行链路写入的执行会话（metadata 带 botId）
    dbModule.sqliteRun(
      `INSERT INTO sessions (id, user_id, title, metadata_json, state_status)
       VALUES ('sess-cron-bot', ?, 'cron:巡检', ?, 'idle')`,
      [USER_ID, JSON.stringify({ source: 'cron', cronJobId, botId: bot.id })],
    );
    expect(botStore.getBotHome(USER_ID, botStore.getBotById(USER_ID, bot.id)!)).toBeTruthy();
    const home = await app.inject({
      headers: authHeaders(),
      method: 'GET',
      url: `/bots/${bot.id}/home`,
    });
    expect(home.statusCode).toBe(200);
    const body = home.json<{ home: { closed: Array<{ kind: string; id: string }> } }>();
    expect(body.home.closed).toContainEqual(
      expect.objectContaining({ kind: 'session', id: 'sess-cron-bot' }),
    );
  });
});

describe('Bot Home Chat 会话创建（P0）', () => {
  it('POST /bots/:botId/chat 创建绑定 Bot 的会话并写审计', async () => {
    const bot = await createBotViaApi({
      memory: '记住巡检清单',
      agentId: 'agent-chat',
      providerId: 'provider-chat',
    });
    const response = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/bots/${bot.id}/chat`,
    });
    expect(response.statusCode).toBe(201);
    const body = response.json<{ ok: boolean; sessionId: string }>();
    expect(body.ok).toBe(true);
    expect(body.sessionId).toBeTruthy();

    const row = dbModule.sqliteGet<{
      user_id: string;
      title: string;
      metadata_json: string;
    }>('SELECT user_id, title, metadata_json FROM sessions WHERE id = ?', [body.sessionId]);
    expect(row?.user_id).toBe(USER_ID);
    expect(row?.title).toBe('与 值班助手 的对话');
    const metadata = JSON.parse(row?.metadata_json ?? '{}') as Record<string, unknown>;
    expect(metadata['botId']).toBe(bot.id);
    expect(metadata['botName']).toBe('值班助手');
    expect(metadata['agentId']).toBe('agent-chat');
    expect(metadata['providerId']).toBe('provider-chat');
    expect(metadata['workingDirectory']).toBe(workspaceRoot);
    expect(metadata['botPersona']).toMatchObject({
      resourceId: `bot:${bot.id}`,
      title: '值班助手',
    });
    expect((metadata['botPersona'] as { content?: string }).content ?? '').toContain(
      '记住巡检清单',
    );

    const personaPrompt = channelPersonaPrompt.resolveChannelPersonaSystemPrompt(
      row?.metadata_json ?? '',
    );
    expect(personaPrompt).toContain('<bot-persona>');
    expect(personaPrompt).toContain('当前数字同事：值班助手');
    expect(personaPrompt).toContain('记住巡检清单');

    const audit = await app.inject({
      headers: authHeaders(),
      method: 'GET',
      url: `/bots/${bot.id}/audit`,
    });
    expect(audit.statusCode).toBe(200);
    expect(
      audit.json<{ logs: Array<{ action: string; detail: string | null }> }>().logs,
    ).toContainEqual(expect.objectContaining({ action: 'bot_ask', detail: 'source=web-home' }));
  });

  it('POST /bots/:botId/chat 非归属 404、非 active 409', async () => {
    const bot = await createBotViaApi();
    const other = await app.inject({
      headers: authHeaders(OTHER_USER_ID),
      method: 'POST',
      url: `/bots/${bot.id}/chat`,
    });
    expect(other.statusCode).toBe(404);
    expect(other.json<{ code: string }>().code).toBe('bot_not_found');

    await app.inject({
      headers: authHeaders(),
      method: 'PATCH',
      url: `/bots/${bot.id}`,
      payload: { status: 'paused' },
    });
    const paused = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/bots/${bot.id}/chat`,
    });
    expect(paused.statusCode).toBe(409);
    expect(paused.json<{ code: string }>().code).toBe('bot_not_active');
  });
});

describe('Bot 路由补强：校验 / 脱敏 / 暂停期 schedule / 删除清理群聊室', () => {
  it('POST /bots 拒绝非法 whoCanAsk 规则；github / webhook 触发器配置校验', async () => {
    const invalidWho = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: '/bots',
      payload: {
        name: '非法规则',
        whoCanAsk: [{ subjectType: 'user' }],
      },
    });
    expect(invalidWho.statusCode).toBe(400);
    expect(invalidWho.json<{ code: string }>().code).toBe('invalid_who_can_ask_rule');

    const bot = await createBotViaApi();
    const badGithub = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/bots/${bot.id}/triggers`,
      payload: {
        type: 'github',
        config: { repo: 'not a repo', events: [] },
      },
    });
    expect(badGithub.statusCode).toBe(400);

    const badWebhook = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/bots/${bot.id}/triggers`,
      payload: {
        type: 'webhook',
        config: {},
      },
    });
    expect(badWebhook.statusCode).toBe(400);
  });

  it('webhook 触发器响应脱敏 secret，数据库仍保留原文', async () => {
    const bot = await createBotViaApi();
    const created = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/bots/${bot.id}/triggers`,
      payload: {
        type: 'webhook',
        config: { secret: 'top-secret-value', promptTemplate: '处理 {{payload}}' },
      },
    });
    expect(created.statusCode).toBe(201);
    const createdTrigger = created.json<{
      trigger: { id: string; config: Record<string, unknown> };
    }>().trigger;
    expect(createdTrigger.config['secret']).toBeTruthy();
    expect(createdTrigger.config['secret']).not.toBe('top-secret-value');

    const listed = await app.inject({
      headers: authHeaders(),
      method: 'GET',
      url: `/bots/${bot.id}/triggers`,
    });
    expect(listed.statusCode).toBe(200);
    const triggers = listed.json<{ triggers: Array<{ config: Record<string, unknown> }> }>()
      .triggers;
    expect(triggers[0]?.config['secret']).not.toBe('top-secret-value');

    const stored = dbModule.sqliteGet<{ config_json: string }>(
      'SELECT config_json FROM bot_triggers WHERE id = ?',
      [createdTrigger.id],
    );
    expect(JSON.parse(stored?.config_json ?? '{}')).toMatchObject({
      secret: 'top-secret-value',
    });
  });

  it('paused Bot 创建 schedule 触发器时 cron 保持停用，恢复后按 trigger.enabled 启用', async () => {
    const bot = await createBotViaApi();
    await app.inject({
      headers: authHeaders(),
      method: 'PATCH',
      url: `/bots/${bot.id}`,
      payload: { status: 'paused' },
    });
    const created = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/bots/${bot.id}/triggers`,
      payload: {
        type: 'schedule',
        config: {
          prompt: '暂停期创建的任务',
          scheduleKind: 'every',
          scheduleEvery: 60_000,
        },
      },
    });
    expect(created.statusCode).toBe(201);
    const body = created.json<{ trigger: { enabled: boolean }; cronJobId: string }>();
    expect(body.trigger.enabled).toBe(true);
    expect(cronRouter.cronScheduler.getJob(body.cronJobId)?.enabled).toBe(false);

    await app.inject({
      headers: authHeaders(),
      method: 'PATCH',
      url: `/bots/${bot.id}`,
      payload: { status: 'active' },
    });
    expect(cronRouter.cronScheduler.getJob(body.cronJobId)?.enabled).toBe(true);
  });

  it('DELETE /bots/:botId 同步清理群聊室成员关系（空群删除）', async () => {
    const first = await createBotViaApi({ name: '甲助手' });
    const second = await createBotViaApi({ name: '乙助手' });
    const mixed = botGroupStore.createBotGroup({
      ownerUserId: USER_ID,
      name: '清理群',
      botIds: [first.id, second.id],
    });
    const solo = botGroupStore.createBotGroup({
      ownerUserId: USER_ID,
      name: '单人群',
      botIds: [first.id],
    });

    const removed = await app.inject({
      headers: authHeaders(),
      method: 'DELETE',
      url: `/bots/${first.id}`,
    });
    expect(removed.statusCode).toBe(200);
    expect(botGroupStore.getBotGroup(USER_ID, mixed.id)?.members.map((m) => m.botId)).toEqual([
      second.id,
    ]);
    expect(botGroupStore.getBotGroup(USER_ID, solo.id)).toBeNull();
  });
});
