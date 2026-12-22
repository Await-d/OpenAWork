import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as BotStoreModule from '../../bot/bot-store.js';
import type * as BotGroupStoreModule from '../../bot/bot-group-store.js';
import type * as MessageV2AdapterModule from '../../message/message-v2-adapter.js';

const dataDir = mkdtempSync(join(tmpdir(), 'openawork-bot-groups-'));
const workspaceRoot = mkdtempSync(join(tmpdir(), 'openawork-bot-groups-ws-'));

process.env['AI_API_BASE_URL'] = '';
process.env['AI_API_KEY'] = '';
process.env['AI_DEFAULT_MODEL'] = '';
process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'bot-groups-test-secret-1234567890';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';
process.env['OPENAWORK_DATA_DIR'] = dataDir;
process.env['WORKSPACE_ACCESS_MODE'] = 'restricted';
process.env['WORKSPACE_ROOT'] = workspaceRoot;

const USER_ID = 'u-bot-group';
const OTHER_USER_ID = 'u-bot-group-other';

let dbModule: typeof DbModule;
let botStore: typeof BotStoreModule;
let groupStore: typeof BotGroupStoreModule;
let messageAdapter: typeof MessageV2AdapterModule;

function seedUser(id: string): void {
  dbModule.sqliteRun("INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    id,
    `${id}@example.com`,
  ]);
}

function seedBot(ownerUserId: string, name: string): BotStoreModule.BotRecord {
  return botStore.createBot(ownerUserId, {
    name,
    purpose: `${name} 职责`,
    workspaceRoot,
  });
}

function expectBotGroupError(fn: () => unknown, code: BotGroupStoreModule.BotGroupErrorCode): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(groupStore.BotGroupError);
  expect(caught).toMatchObject({ code });
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  throw new Error('waitFor timeout');
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
  botStore = await import('../../bot/bot-store.js');
  groupStore = await import('../../bot/bot-group-store.js');
  messageAdapter = await import('../../message/message-v2-adapter.js');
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
  seedUser(USER_ID);
  seedUser(OTHER_USER_ID);
});

afterAll(async () => {
  groupStore.setBotGroupBotRunner(null);
  await dbModule.closeDb();
});

describe('bot-group-store 配置与成员', () => {
  it('创建群聊室：校验成员归属 / 重名 / 空成员，写入群会话与审计', () => {
    const alpha = seedBot(USER_ID, 'Alpha');
    const beta = seedBot(USER_ID, 'Beta');
    const otherBot = seedBot(OTHER_USER_ID, 'Alpha');
    const group = groupStore.createBotGroup({
      ownerUserId: USER_ID,
      name: '研发群',
      avatar: 'https://example.com/group.png',
      botIds: [alpha.id, beta.id],
    });
    expect(group).toMatchObject({
      ownerUserId: USER_ID,
      name: '研发群',
      avatar: 'https://example.com/group.png',
      revision: 1,
    });
    expect(group.sessionId).toBeTruthy();
    expect(group.members.map((member) => member.botId)).toEqual([alpha.id, beta.id]);

    const session = dbModule.sqliteGet<{ title: string; metadata_json: string }>(
      'SELECT title, metadata_json FROM sessions WHERE id = ?',
      [group.sessionId],
    );
    expect(session?.title).toBe('群聊室：研发群');
    expect(JSON.parse(session?.metadata_json ?? '{}')).toMatchObject({
      botGroupId: group.id,
      botGroupName: '研发群',
      botIds: [alpha.id, beta.id],
    });

    const audit = dbModule.sqliteAll<{ action: string; entity_type: string; entity_id: string }>(
      "SELECT action, entity_type, entity_id FROM team_audit_logs WHERE entity_type = 'bot_group'",
    );
    expect(audit).toContainEqual({
      action: 'bot_group_config',
      entity_type: 'bot_group',
      entity_id: group.id,
    });

    expectBotGroupError(
      () => groupStore.createBotGroup({ ownerUserId: USER_ID, name: '空群', botIds: [] }),
      'bot_group_member_invalid',
    );
    expectBotGroupError(
      () =>
        groupStore.createBotGroup({
          ownerUserId: USER_ID,
          name: '越权',
          botIds: [otherBot.id],
        }),
      'bot_group_member_invalid',
    );
    expectBotGroupError(
      () =>
        groupStore.createBotGroup({
          ownerUserId: USER_ID,
          name: '缺失',
          botIds: ['missing-bot'],
        }),
      'bot_group_member_invalid',
    );
    const sameNameA = seedBot(USER_ID, 'SameName');
    const sameNameB = seedBot(USER_ID, 'samename');
    expectBotGroupError(
      () =>
        groupStore.createBotGroup({
          ownerUserId: USER_ID,
          name: '重名群',
          botIds: [sameNameA.id, sameNameB.id],
        }),
      'bot_group_name_conflict',
    );
  });

  it('更新 / 增删成员递增 revision 并同步群会话，删除群聊室级联成员与会话', () => {
    const alpha = seedBot(USER_ID, 'Alpha');
    const beta = seedBot(USER_ID, 'Beta');
    const gamma = seedBot(USER_ID, 'Gamma');
    const group = groupStore.createBotGroup({
      ownerUserId: USER_ID,
      name: '初始群',
      botIds: [alpha.id, beta.id],
    });

    const updated = groupStore.updateBotGroup(USER_ID, group.id, {
      name: '新群名',
      avatar: null,
    });
    expect(updated).toMatchObject({ name: '新群名', avatar: null, revision: 2 });
    const sessionAfterUpdate = dbModule.sqliteGet<{ title: string; metadata_json: string }>(
      'SELECT title, metadata_json FROM sessions WHERE id = ?',
      [group.sessionId],
    );
    expect(sessionAfterUpdate?.title).toBe('群聊室：新群名');
    expect(JSON.parse(sessionAfterUpdate?.metadata_json ?? '{}')).toMatchObject({
      botGroupName: '新群名',
      botIds: [alpha.id, beta.id],
    });

    const withGamma = groupStore.addBotGroupMember({
      ownerUserId: USER_ID,
      groupId: group.id,
      botId: gamma.id,
    });
    expect(withGamma.revision).toBe(3);
    expect(withGamma.members.map((member) => member.botId)).toEqual([alpha.id, beta.id, gamma.id]);

    // 重复添加同一 Bot 幂等，不递增 revision
    const duplicateAdd = groupStore.addBotGroupMember({
      ownerUserId: USER_ID,
      groupId: group.id,
      botId: gamma.id,
    });
    expect(duplicateAdd.revision).toBe(3);

    // 同名 Bot（大小写不敏感）加入冲突
    const sameName = seedBot(USER_ID, 'alpha');
    expectBotGroupError(
      () =>
        groupStore.addBotGroupMember({
          ownerUserId: USER_ID,
          groupId: group.id,
          botId: sameName.id,
        }),
      'bot_group_name_conflict',
    );

    // 非归属用户不可读写
    expect(groupStore.getBotGroup(OTHER_USER_ID, group.id)).toBeNull();
    expectBotGroupError(
      () => groupStore.updateBotGroup(OTHER_USER_ID, group.id, { name: '越权改名' }),
      'bot_group_not_found',
    );
    expect(groupStore.deleteBotGroup(OTHER_USER_ID, group.id)).toBe(false);

    // 移除成员递增 revision；只剩 1 个成员时拒绝继续移除
    const withoutBeta = groupStore.removeBotGroupMember({
      ownerUserId: USER_ID,
      groupId: group.id,
      botId: beta.id,
    });
    expect(withoutBeta.revision).toBe(4);
    expect(withoutBeta.members.map((member) => member.botId)).toEqual([alpha.id, gamma.id]);
    const withoutGamma = groupStore.removeBotGroupMember({
      ownerUserId: USER_ID,
      groupId: group.id,
      botId: gamma.id,
    });
    expect(withoutGamma.revision).toBe(5);
    expect(withoutGamma.members.map((member) => member.botId)).toEqual([alpha.id]);
    expectBotGroupError(
      () =>
        groupStore.removeBotGroupMember({
          ownerUserId: USER_ID,
          groupId: group.id,
          botId: alpha.id,
        }),
      'bot_group_member_invalid',
    );

    const sessionAfterMembers = dbModule.sqliteGet<{ metadata_json: string }>(
      'SELECT metadata_json FROM sessions WHERE id = ?',
      [group.sessionId],
    );
    expect(JSON.parse(sessionAfterMembers?.metadata_json ?? '{}')).toMatchObject({
      botIds: [alpha.id],
    });

    expect(groupStore.deleteBotGroup(USER_ID, group.id)).toBe(true);
    expect(groupStore.getBotGroup(USER_ID, group.id)).toBeNull();
    expect(
      dbModule.sqliteGet<{ group_id: string }>(
        'SELECT group_id FROM bot_group_members WHERE group_id = ?',
        [group.id],
      ),
    ).toBeUndefined();
    expect(
      dbModule.sqliteGet<{ id: string }>('SELECT id FROM sessions WHERE id = ?', [group.sessionId]),
    ).toBeUndefined();

    const audits = dbModule.sqliteAll<{ action: string }>(
      "SELECT action FROM team_audit_logs WHERE entity_type = 'bot_group' AND entity_id = ?",
      [group.id],
    );
    expect(audits.length).toBeGreaterThanOrEqual(5);
    expect(audits.every((row) => row.action === 'bot_group_config')).toBe(true);
  });

  it('listBotGroups 仅返回当前 owner 的群聊室（含成员）', () => {
    const alpha = seedBot(USER_ID, 'Alpha');
    const otherBot = seedBot(OTHER_USER_ID, 'OtherBot');
    const group = groupStore.createBotGroup({
      ownerUserId: USER_ID,
      name: '我的群',
      botIds: [alpha.id],
    });
    groupStore.createBotGroup({
      ownerUserId: OTHER_USER_ID,
      name: '别人的群',
      botIds: [otherBot.id],
    });

    const mine = groupStore.listBotGroups(USER_ID);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ id: group.id, name: '我的群' });
    expect(mine[0]?.members.map((member) => member.botId)).toEqual([alpha.id]);
    expect(groupStore.listBotGroups(OTHER_USER_ID).map((item) => item.name)).toEqual(['别人的群']);
  });
});

describe('bot-group-store 受众解析与消息投递', () => {
  it('受众解析：@all / @<botName>（大小写不敏感）/ 无 mention 默认全部', () => {
    const alpha = seedBot(USER_ID, 'Alpha');
    const beta = seedBot(USER_ID, 'Beta');
    const group = groupStore.createBotGroup({
      ownerUserId: USER_ID,
      name: '受众群',
      botIds: [alpha.id, beta.id],
    });
    const members = group.members;

    expect(groupStore.parseBotGroupAudience('大家好', members).map((m) => m.botId)).toEqual([
      alpha.id,
      beta.id,
    ]);
    expect(groupStore.parseBotGroupAudience('@all 大家好', members).map((m) => m.botId)).toEqual([
      alpha.id,
      beta.id,
    ]);
    expect(groupStore.parseBotGroupAudience('@beta 帮我看下', members).map((m) => m.botId)).toEqual(
      [beta.id],
    );
    expect(groupStore.parseBotGroupAudience('@BETA 帮我看下', members).map((m) => m.botId)).toEqual(
      [beta.id],
    );
    expect(
      groupStore.parseBotGroupAudience('@Alpha @Beta 都看看', members).map((m) => m.botId),
    ).toEqual([alpha.id, beta.id]);
    // 未命中的 @mention 不视作有效受众，回落到默认全部成员（D-05）
    expect(groupStore.parseBotGroupAudience('@unknown 你好', members).map((m) => m.botId)).toEqual([
      alpha.id,
      beta.id,
    ]);
  });

  it('投递：只执行命中的 Bot、用户消息与回复落库并带 sender 元数据、messageId 幂等、revision 冲突', async () => {
    const alpha = seedBot(USER_ID, 'Alpha');
    const beta = seedBot(USER_ID, 'Beta');
    const group = groupStore.createBotGroup({
      ownerUserId: USER_ID,
      name: '投递群',
      botIds: [alpha.id, beta.id],
    });
    const calls: BotGroupStoreModule.BotGroupBotRunInput[] = [];
    const fakeRunner: BotGroupStoreModule.BotGroupBotRunner = async (input) => {
      calls.push(input);
      return `来自 ${input.bot.name} 的回复`;
    };

    const result = await groupStore.sendBotGroupMessage({
      ownerUserId: USER_ID,
      groupId: group.id,
      messageId: 'm-1',
      expectedRevision: group.revision,
      text: '@Beta 请回答',
      runBot: fakeRunner,
    });
    expect(result.audienceBotIds).toEqual([beta.id]);
    expect(result.replies).toEqual([{ botId: beta.id, botName: 'Beta', text: '来自 Beta 的回复' }]);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      bot: { id: beta.id },
      messageId: 'm-1',
      text: '@Beta 请回答',
      clientRequestId: `bot-group:${group.id}:m-1:${beta.id}`,
    });

    const messages = messageAdapter.listSessionMessagesV2({
      sessionId: group.sessionId,
      userId: USER_ID,
    });
    expect(messages.map((message) => message.role)).toEqual(['user', 'assistant']);
    expect(messages[0]?.content[0]).toMatchObject({
      type: 'text',
      text: '@Beta 请回答',
    });
    expect(messages[1]?.content[0]).toMatchObject({
      type: 'text',
      text: '来自 Beta 的回复',
      metadata: { senderBotId: beta.id, botName: 'Beta' },
    });

    // 重复 messageId 被拒绝，且不重复触发 runner
    await expect(
      groupStore.sendBotGroupMessage({
        ownerUserId: USER_ID,
        groupId: group.id,
        messageId: 'm-1',
        text: '@Beta 再回答一次',
        runBot: fakeRunner,
      }),
    ).rejects.toMatchObject({ code: 'group_message_id_reused' });
    expect(calls).toHaveLength(1);

    // expectedRevision 过期 → group_changed_before_send，且不落用户消息
    await expect(
      groupStore.sendBotGroupMessage({
        ownerUserId: USER_ID,
        groupId: group.id,
        messageId: 'm-2',
        expectedRevision: group.revision + 1,
        text: '你好',
        runBot: fakeRunner,
      }),
    ).rejects.toMatchObject({ code: 'group_changed_before_send' });
    expect(calls).toHaveLength(1);
    expect(
      messageAdapter.listSessionMessagesV2({ sessionId: group.sessionId, userId: USER_ID }),
    ).toHaveLength(2);

    // 修正 revision 后同一 messageId 可正常发送
    const retried = await groupStore.sendBotGroupMessage({
      ownerUserId: USER_ID,
      groupId: group.id,
      messageId: 'm-2',
      expectedRevision: group.revision,
      text: '你好',
      runBot: fakeRunner,
    });
    expect(retried.audienceBotIds).toEqual([alpha.id, beta.id]);
    expect(retried.replies).toHaveLength(2);
  });

  it('同一群并发发送按 groupId 串行执行，不同群互不阻塞', async () => {
    const alpha = seedBot(USER_ID, 'Alpha');
    const beta = seedBot(USER_ID, 'Beta');
    const groupA = groupStore.createBotGroup({
      ownerUserId: USER_ID,
      name: '群 A',
      botIds: [alpha.id, beta.id],
    });
    const groupB = groupStore.createBotGroup({
      ownerUserId: USER_ID,
      name: '群 B',
      botIds: [alpha.id],
    });

    let active = 0;
    let maxActive = 0;
    const order: string[] = [];
    const gates: Array<() => void> = [];
    const fakeRunner: BotGroupStoreModule.BotGroupBotRunner = async (input) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      order.push(`${input.group.id === groupA.id ? 'A' : 'B'}:${input.messageId}`);
      await new Promise<void>((resolve) => {
        gates.push(resolve);
      });
      active -= 1;
      return `reply:${input.messageId}:${input.bot.name}`;
    };

    const first = groupStore.sendBotGroupMessage({
      ownerUserId: USER_ID,
      groupId: groupA.id,
      messageId: 'm-a',
      text: '第一条',
      runBot: fakeRunner,
    });
    const second = groupStore.sendBotGroupMessage({
      ownerUserId: USER_ID,
      groupId: groupA.id,
      messageId: 'm-b',
      text: '第二条',
      runBot: fakeRunner,
    });
    // 不同群不共享队列：群 B 可在群 A 阻塞时独立完成
    const otherGroup = await groupStore.sendBotGroupMessage({
      ownerUserId: USER_ID,
      groupId: groupB.id,
      messageId: 'm-other',
      text: '另一个群',
      runBot: async (input) => `reply:${input.bot.name}`,
    });
    expect(otherGroup.replies).toHaveLength(1);

    await waitFor(() => gates.length === 1);
    expect(order).toEqual(['A:m-a']);
    gates.shift()?.();
    await waitFor(() => gates.length === 1);
    expect(order).toEqual(['A:m-a', 'A:m-a']);
    gates.shift()?.();

    // 群 A 的第一条消息全部完成后，第二条消息才开始
    await waitFor(() => gates.length === 1);
    expect(order).toEqual(['A:m-a', 'A:m-a', 'A:m-b']);
    gates.shift()?.();
    await waitFor(() => gates.length === 1);
    expect(order).toEqual(['A:m-a', 'A:m-a', 'A:m-b', 'A:m-b']);
    gates.shift()?.();

    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult.replies).toHaveLength(2);
    expect(secondResult.replies).toHaveLength(2);
    expect(maxActive).toBe(1);
  });

  it('单个 Bot 回复失败不影响后续 Bot，失败不写入 assistant 消息', async () => {
    const alpha = seedBot(USER_ID, 'Alpha');
    const beta = seedBot(USER_ID, 'Beta');
    const group = groupStore.createBotGroup({
      ownerUserId: USER_ID,
      name: '容错群',
      botIds: [alpha.id, beta.id],
    });
    const result = await groupStore.sendBotGroupMessage({
      ownerUserId: USER_ID,
      groupId: group.id,
      messageId: 'm-fail',
      text: '都说说',
      runBot: async (input) => {
        if (input.bot.id === alpha.id) {
          throw new Error('模型不可用');
        }
        return 'Beta 正常回复';
      },
    });
    expect(result.replies).toEqual([
      { botId: alpha.id, botName: 'Alpha', text: '', error: '模型不可用' },
      { botId: beta.id, botName: 'Beta', text: 'Beta 正常回复' },
    ]);
    const messages = messageAdapter.listSessionMessagesV2({
      sessionId: group.sessionId,
      userId: USER_ID,
    });
    expect(messages.map((message) => message.role)).toEqual(['user', 'assistant']);
    expect(messages[1]?.content[0]).toMatchObject({
      type: 'text',
      text: 'Beta 正常回复',
      metadata: { senderBotId: beta.id, botName: 'Beta' },
    });
  });
});

describe('bot-group-store 安全与自愈补强', () => {
  it('邮箱地址中的 @ 不当作 mention；@all 仍广播全部；名称为 all 的 Bot 禁止入群', () => {
    const alpha = seedBot(USER_ID, 'Alpha');
    const beta = seedBot(USER_ID, 'Beta');
    const group = groupStore.createBotGroup({
      ownerUserId: USER_ID,
      name: '邮箱群',
      botIds: [alpha.id, beta.id],
    });
    expect(
      groupStore
        .parseBotGroupAudience('请抄送 alice@beta.com 与 bob@all.com', group.members)
        .map((m) => m.botId),
    ).toEqual([alpha.id, beta.id]);
    expect(
      groupStore.parseBotGroupAudience('@all 开会', group.members).map((m) => m.botId),
    ).toEqual([alpha.id, beta.id]);
    expect(
      groupStore.parseBotGroupAudience('@Alpha 看下', group.members).map((m) => m.botId),
    ).toEqual([alpha.id]);

    const reserved = seedBot(USER_ID, 'all');
    expectBotGroupError(
      () =>
        groupStore.createBotGroup({
          ownerUserId: USER_ID,
          name: '保留词群',
          botIds: [reserved.id, alpha.id],
        }),
      'bot_group_member_invalid',
    );
  });

  it('paused 成员跳过回复并返回错误；长 messageId 的 clientRequestId 仍 ≤ 128', async () => {
    const alpha = seedBot(USER_ID, 'Alpha');
    const beta = seedBot(USER_ID, 'Beta');
    botStore.updateBot(USER_ID, beta.id, { status: 'paused' });
    const group = groupStore.createBotGroup({
      ownerUserId: USER_ID,
      name: '停用群',
      botIds: [alpha.id, beta.id],
    });
    const calls: string[] = [];
    const result = await groupStore.sendBotGroupMessage({
      ownerUserId: USER_ID,
      groupId: group.id,
      messageId: 'm'.repeat(40),
      text: '@all 请回答',
      runBot: async (input) => {
        calls.push(input.clientRequestId);
        return '好的';
      },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.length).toBeLessThanOrEqual(128);
    const replyAlpha = result.replies.find((reply) => reply.botId === alpha.id);
    const replyBeta = result.replies.find((reply) => reply.botId === beta.id);
    expect(replyAlpha?.text).toBe('好的');
    expect(replyBeta?.error).toContain('不可用');
    const storedReply = dbModule.sqliteGet<{ client_request_id: string }>(
      "SELECT client_request_id FROM message_v2 WHERE session_id = ? AND role = 'assistant' LIMIT 1",
      [group.sessionId],
    );
    expect(storedReply?.client_request_id.length).toBeLessThanOrEqual(128);
  });

  it('群会话被删除后发送自动重建；删除群聊室清理 per-bot 会话；Bot 删除时同步群成员', async () => {
    const alpha = seedBot(USER_ID, 'Alpha');
    const beta = seedBot(USER_ID, 'Beta');
    const group = groupStore.createBotGroup({
      ownerUserId: USER_ID,
      name: '自愈群',
      botIds: [alpha.id, beta.id],
    });
    const oldSessionId = group.sessionId;
    dbModule.sqliteRun('DELETE FROM sessions WHERE id = ?', [oldSessionId]);
    const result = await groupStore.sendBotGroupMessage({
      ownerUserId: USER_ID,
      groupId: group.id,
      messageId: 'm-heal',
      text: '@Alpha 还在吗',
      runBot: async () => '在的',
    });
    expect(result.replies[0]?.text).toBe('在的');
    const refreshed = groupStore.getBotGroup(USER_ID, group.id);
    expect(refreshed?.sessionId).toBeTruthy();
    expect(refreshed?.sessionId).not.toBe(oldSessionId);
    expect(refreshed?.revision).toBe(group.revision + 1);
    expect(
      messageAdapter.listSessionMessagesV2({
        sessionId: refreshed!.sessionId,
        userId: USER_ID,
      }).length,
    ).toBeGreaterThan(0);

    dbModule.sqliteRun(
      "INSERT INTO sessions (id, user_id, title, metadata_json, state_status) VALUES (?, ?, ?, ?, 'idle')",
      [
        'per-bot-session-1',
        USER_ID,
        '群 per-bot',
        JSON.stringify({ botId: alpha.id, botGroupId: group.id }),
      ],
    );
    expect(groupStore.deleteBotGroup(USER_ID, group.id)).toBe(true);
    const leftover = dbModule.sqliteGet<{ count: number }>(
      "SELECT COUNT(*) AS count FROM sessions WHERE user_id = ? AND json_valid(metadata_json) = 1 AND json_extract(metadata_json, '$.botGroupId') = ?",
      [USER_ID, group.id],
    );
    expect(Number(leftover?.count ?? 0)).toBe(0);

    const gamma = seedBot(USER_ID, 'Gamma');
    const mixed = groupStore.createBotGroup({
      ownerUserId: USER_ID,
      name: '混合群',
      botIds: [gamma.id, alpha.id],
    });
    expect(groupStore.removeBotFromBotGroups(USER_ID, gamma.id)).toBe(1);
    const afterRemove = groupStore.getBotGroup(USER_ID, mixed.id);
    expect(afterRemove?.members.map((member) => member.botId)).toEqual([alpha.id]);
    expect(afterRemove?.revision).toBe(mixed.revision + 1);
    const solo = groupStore.createBotGroup({
      ownerUserId: USER_ID,
      name: '单人群',
      botIds: [beta.id],
    });
    expect(groupStore.removeBotFromBotGroups(USER_ID, beta.id)).toBe(1);
    expect(groupStore.getBotGroup(USER_ID, solo.id)).toBeNull();
  });
});
