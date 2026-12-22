import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as AuthModule from '../../infra/auth.js';
import type * as DbModule from '../../infra/db.js';
import type * as ErrorHandlerModule from '../../infra/error-handler.js';
import type * as RequestWorkflowModule from '../../runtime/request-workflow.js';
import type * as BotGroupsRouteModule from '../../routes/bot-groups.js';
import type * as BotStoreModule from '../../bot/bot-store.js';
import type * as BotGroupStoreModule from '../../bot/bot-group-store.js';
import type * as MessageV2AdapterModule from '../../message/message-v2-adapter.js';

const dataDir = mkdtempSync(join(tmpdir(), 'openawork-bot-groups-routes-'));
const workspaceRoot = mkdtempSync(join(tmpdir(), 'openawork-bot-groups-routes-ws-'));

process.env['AI_API_BASE_URL'] = '';
process.env['AI_API_KEY'] = '';
process.env['AI_DEFAULT_MODEL'] = '';
process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'bot-groups-routes-test-secret-1234567890';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';
process.env['OPENAWORK_DATA_DIR'] = dataDir;
process.env['WORKSPACE_ACCESS_MODE'] = 'restricted';
process.env['WORKSPACE_ROOT'] = workspaceRoot;

const USER_ID = 'u-bot-groups-routes';
const OTHER_USER_ID = 'u-bot-groups-routes-other';

let authPlugin: typeof AuthModule.default;
let requestWorkflowPlugin: typeof RequestWorkflowModule.default;
let dbModule: typeof DbModule;
let registerErrorHandler: typeof ErrorHandlerModule.registerErrorHandler;
let registerBotGroupRoutes: typeof BotGroupsRouteModule.registerBotGroupRoutes;
let botStore: typeof BotStoreModule;
let groupStore: typeof BotGroupStoreModule;
let messageAdapter: typeof MessageV2AdapterModule;
let app: FastifyInstance;

interface GroupPayload {
  id: string;
  ownerUserId: string;
  name: string;
  avatar: string | null;
  sessionId: string;
  revision: number;
  members: Array<{ botId: string; botName: string }>;
}

interface GroupResponse {
  ok: boolean;
  group: GroupPayload;
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
  authPlugin = (await import('../../infra/auth.js')).default;
  requestWorkflowPlugin = (await import('../../runtime/request-workflow.js')).default;
  registerErrorHandler = (await import('../../infra/error-handler.js')).registerErrorHandler;
  registerBotGroupRoutes = (await import('../../routes/bot-groups.js')).registerBotGroupRoutes;
  botStore = await import('../../bot/bot-store.js');
  groupStore = await import('../../bot/bot-group-store.js');
  messageAdapter = await import('../../message/message-v2-adapter.js');
  app = Fastify();
  await app.register(requestWorkflowPlugin);
  await app.register(authPlugin);
  registerErrorHandler(app);
  await app.register(registerBotGroupRoutes);
  await app.ready();
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM bot_group_members');
  dbModule.sqliteRun('DELETE FROM bot_groups');
  dbModule.sqliteRun('DELETE FROM bot_who_can_ask');
  dbModule.sqliteRun('DELETE FROM bot_triggers');
  dbModule.sqliteRun('DELETE FROM bots');
  dbModule.sqliteRun('DELETE FROM sessions');
  dbModule.sqliteRun('DELETE FROM team_audit_logs');
  dbModule.sqliteRun('DELETE FROM users');
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    'bot-groups-routes@example.com',
  ]);
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    OTHER_USER_ID,
    'bot-groups-routes-other@example.com',
  ]);
  groupStore.setBotGroupBotRunner(async (input) => `${input.bot.name} 收到：${input.text}`);
});

afterEach(() => {
  groupStore.setBotGroupBotRunner(null);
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

function seedBot(ownerUserId: string, name: string): BotStoreModule.BotRecord {
  return botStore.createBot(ownerUserId, {
    name,
    purpose: `${name} 职责`,
    workspaceRoot,
  });
}

async function createGroupViaApi(
  botIds: string[],
  overrides: Record<string, unknown> = {},
): Promise<GroupPayload> {
  const response = await app.inject({
    headers: authHeaders(),
    method: 'POST',
    url: '/bot-groups',
    payload: {
      name: '项目群',
      botIds,
      ...overrides,
    },
  });
  expect(response.statusCode).toBe(201);
  return response.json<GroupResponse>().group;
}

describe('Bot Group 路由：CRUD 与归属隔离', () => {
  it('创建、列表、详情、更新、删除；非归属统一 404', async () => {
    const alpha = seedBot(USER_ID, '助手A');
    const beta = seedBot(USER_ID, '助手B');
    const group = await createGroupViaApi([alpha.id, beta.id], {
      avatar: 'https://example.com/group.png',
    });
    expect(group).toMatchObject({
      ownerUserId: USER_ID,
      name: '项目群',
      avatar: 'https://example.com/group.png',
      revision: 1,
    });
    expect(group.sessionId).toBeTruthy();
    expect(group.members.map((member) => member.botId)).toEqual([alpha.id, beta.id]);

    const list = await app.inject({
      headers: authHeaders(),
      method: 'GET',
      url: '/bot-groups',
    });
    expect(list.statusCode).toBe(200);
    const listed = list.json<{ ok: boolean; groups: GroupPayload[] }>();
    expect(listed.ok).toBe(true);
    expect(listed.groups.map((item) => item.id)).toEqual([group.id]);
    expect(listed.groups[0]?.members).toHaveLength(2);

    const detail = await app.inject({
      headers: authHeaders(),
      method: 'GET',
      url: `/bot-groups/${group.id}`,
    });
    expect(detail.statusCode).toBe(200);
    expect(detail.json<GroupResponse>().group).toMatchObject({
      id: group.id,
      name: '项目群',
    });

    const patched = await app.inject({
      headers: authHeaders(),
      method: 'PATCH',
      url: `/bot-groups/${group.id}`,
      payload: { name: '新群名', avatar: null },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json<GroupResponse>().group).toMatchObject({
      name: '新群名',
      avatar: null,
      revision: 2,
    });

    // 非归属用户：列表为空，单资源操作统一 404
    const otherList = await app.inject({
      headers: authHeaders(OTHER_USER_ID),
      method: 'GET',
      url: '/bot-groups',
    });
    expect(otherList.statusCode).toBe(200);
    expect(otherList.json<{ groups: GroupPayload[] }>().groups).toEqual([]);

    const otherDetail = await app.inject({
      headers: authHeaders(OTHER_USER_ID),
      method: 'GET',
      url: `/bot-groups/${group.id}`,
    });
    expect(otherDetail.statusCode).toBe(404);
    expect(otherDetail.json()).toEqual({
      code: 'bot_group_not_found',
      error: '目标群聊室不存在。',
    });

    const otherPatch = await app.inject({
      headers: authHeaders(OTHER_USER_ID),
      method: 'PATCH',
      url: `/bot-groups/${group.id}`,
      payload: { name: '越权改名' },
    });
    expect(otherPatch.statusCode).toBe(404);
    expect(otherPatch.json<{ code: string }>().code).toBe('bot_group_not_found');

    const otherAddMember = await app.inject({
      headers: authHeaders(OTHER_USER_ID),
      method: 'POST',
      url: `/bot-groups/${group.id}/members`,
      payload: { botId: alpha.id },
    });
    expect(otherAddMember.statusCode).toBe(404);
    expect(otherAddMember.json<{ code: string }>().code).toBe('bot_group_not_found');

    const otherRemoveMember = await app.inject({
      headers: authHeaders(OTHER_USER_ID),
      method: 'DELETE',
      url: `/bot-groups/${group.id}/members/${alpha.id}`,
    });
    expect(otherRemoveMember.statusCode).toBe(404);
    expect(otherRemoveMember.json<{ code: string }>().code).toBe('bot_group_not_found');

    const otherMessage = await app.inject({
      headers: authHeaders(OTHER_USER_ID),
      method: 'POST',
      url: `/bot-groups/${group.id}/messages`,
      payload: { messageId: 'm-other-owner', text: '你好' },
    });
    expect(otherMessage.statusCode).toBe(404);
    expect(otherMessage.json<{ code: string }>().code).toBe('bot_group_not_found');

    const otherDelete = await app.inject({
      headers: authHeaders(OTHER_USER_ID),
      method: 'DELETE',
      url: `/bot-groups/${group.id}`,
    });
    expect(otherDelete.statusCode).toBe(404);
    expect(otherDelete.json()).toEqual({
      code: 'bot_group_not_found',
      error: '目标群聊室不存在。',
    });

    const deleted = await app.inject({
      headers: authHeaders(),
      method: 'DELETE',
      url: `/bot-groups/${group.id}`,
    });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json()).toEqual({ ok: true });

    const afterDelete = await app.inject({
      headers: authHeaders(),
      method: 'GET',
      url: `/bot-groups/${group.id}`,
    });
    expect(afterDelete.statusCode).toBe(404);
  });

  it('创建校验：重名 Bot 400、非本人 Bot 400、空成员 400', async () => {
    const alpha = seedBot(USER_ID, '助手A');
    const sameName = seedBot(USER_ID, '助手a');
    const otherBot = seedBot(OTHER_USER_ID, '别人的助手');

    const duplicateName = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: '/bot-groups',
      payload: { name: '重名群', botIds: [alpha.id, sameName.id] },
    });
    expect(duplicateName.statusCode).toBe(400);
    expect(duplicateName.json()).toMatchObject({ code: 'bot_group_name_conflict' });

    const foreignBot = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: '/bot-groups',
      payload: { name: '越权群', botIds: [otherBot.id] },
    });
    expect(foreignBot.statusCode).toBe(400);
    expect(foreignBot.json()).toMatchObject({ code: 'bot_group_member_invalid' });

    const emptyMembers = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: '/bot-groups',
      payload: { name: '空群', botIds: [] },
    });
    expect(emptyMembers.statusCode).toBe(400);
  });
});

describe('Bot Group 路由：成员管理', () => {
  it('成员增删、同名冲突、非本人 Bot、至少保留 1 个成员', async () => {
    const alpha = seedBot(USER_ID, '助手A');
    const beta = seedBot(USER_ID, '助手B');
    const sameName = seedBot(USER_ID, '助手a');
    const otherBot = seedBot(OTHER_USER_ID, '外部助手');
    const group = await createGroupViaApi([alpha.id]);

    const added = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/bot-groups/${group.id}/members`,
      payload: { botId: beta.id },
    });
    expect(added.statusCode).toBe(201);
    const addedGroup = added.json<GroupResponse>().group;
    expect(addedGroup.revision).toBe(2);
    expect(addedGroup.members.map((member) => member.botId)).toEqual([alpha.id, beta.id]);

    const conflict = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/bot-groups/${group.id}/members`,
      payload: { botId: sameName.id },
    });
    expect(conflict.statusCode).toBe(400);
    expect(conflict.json()).toMatchObject({ code: 'bot_group_name_conflict' });

    const foreign = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/bot-groups/${group.id}/members`,
      payload: { botId: otherBot.id },
    });
    expect(foreign.statusCode).toBe(400);
    expect(foreign.json()).toMatchObject({ code: 'bot_group_member_invalid' });

    const removed = await app.inject({
      headers: authHeaders(),
      method: 'DELETE',
      url: `/bot-groups/${group.id}/members/${beta.id}`,
    });
    expect(removed.statusCode).toBe(200);
    const removedGroup = removed.json<GroupResponse>().group;
    expect(removedGroup.revision).toBe(3);
    expect(removedGroup.members.map((member) => member.botId)).toEqual([alpha.id]);

    const removeLast = await app.inject({
      headers: authHeaders(),
      method: 'DELETE',
      url: `/bot-groups/${group.id}/members/${alpha.id}`,
    });
    expect(removeLast.statusCode).toBe(400);
    expect(removeLast.json()).toMatchObject({ code: 'bot_group_member_invalid' });
  });
});

describe('Bot Group 路由：消息投递', () => {
  it('受众 mention、回复落库、messageId 幂等与 revision 冲突', async () => {
    const alpha = seedBot(USER_ID, '助手A');
    const beta = seedBot(USER_ID, '助手B');
    const group = await createGroupViaApi([alpha.id, beta.id]);

    const sent = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/bot-groups/${group.id}/messages`,
      payload: {
        messageId: 'msg-1',
        expectedRevision: group.revision,
        text: '@助手B 请回复',
      },
    });
    expect(sent.statusCode).toBe(200);
    const sentBody = sent.json<{
      ok: boolean;
      groupId: string;
      messageId: string;
      revision: number;
      audienceBotIds: string[];
      replies: Array<{ botId: string; botName: string; text: string }>;
    }>();
    expect(sentBody).toMatchObject({
      ok: true,
      groupId: group.id,
      messageId: 'msg-1',
      revision: group.revision,
      audienceBotIds: [beta.id],
    });
    expect(sentBody.replies).toEqual([
      { botId: beta.id, botName: '助手B', text: '助手B 收到：@助手B 请回复' },
    ]);

    const messages = messageAdapter.listSessionMessagesV2({
      sessionId: group.sessionId,
      userId: USER_ID,
    });
    expect(messages.map((message) => message.role)).toEqual(['user', 'assistant']);
    expect(messages[1]?.content[0]).toMatchObject({
      type: 'text',
      text: '助手B 收到：@助手B 请回复',
      metadata: { senderBotId: beta.id, botName: '助手B' },
    });

    const reused = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/bot-groups/${group.id}/messages`,
      payload: { messageId: 'msg-1', text: '重复消息' },
    });
    expect(reused.statusCode).toBe(409);
    expect(reused.json()).toMatchObject({ code: 'group_message_id_reused' });

    const staleRevision = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/bot-groups/${group.id}/messages`,
      payload: {
        messageId: 'msg-2',
        expectedRevision: group.revision + 1,
        text: '旧 revision',
      },
    });
    expect(staleRevision.statusCode).toBe(409);
    expect(staleRevision.json()).toMatchObject({ code: 'group_changed_before_send' });

    // 无 mention 默认发给全部成员
    const broadcast = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/bot-groups/${group.id}/messages`,
      payload: { messageId: 'msg-3', expectedRevision: group.revision, text: '大家好' },
    });
    expect(broadcast.statusCode).toBe(200);
    const broadcastBody = broadcast.json<{
      audienceBotIds: string[];
      replies: Array<{ botId: string; text: string }>;
    }>();
    expect(broadcastBody.audienceBotIds).toEqual([alpha.id, beta.id]);
    expect(broadcastBody.replies).toHaveLength(2);
  });
});
