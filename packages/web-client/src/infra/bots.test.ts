import { afterEach, describe, expect, it, vi } from 'vitest';
import { HttpError } from '../gateway/http.js';
import { createBotsClient } from './bots.js';

const BASE_URL = 'http://localhost:3000';
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

function makeResponse(payload: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  } as unknown as Response;
}

function stubFetch(responder: (url: string, init?: RequestInit) => Response) {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    requests.push({ url, ...(init ? { init } : {}) });
    return Promise.resolve(responder(url, init));
  }) as typeof fetch;
  return requests;
}

const BOT = {
  id: 'bot-1',
  ownerUserId: 'u-1',
  name: '值班助手',
  avatar: null,
  purpose: '巡检',
  persona: '简洁',
  memory: 'MEMORY',
  agentId: null,
  providerId: null,
  workspaceRoot: null,
  status: 'active',
  createdAt: '2026-12-15 00:00:00',
  updatedAt: '2026-12-15 00:00:00',
};

describe('createBotsClient', () => {
  it('CRUD / memory / home / triggers / who-can-ask 走对应端点', async () => {
    const requests = stubFetch((url) => {
      if (url.endsWith('/bots') && !url.includes('/bots/')) {
        return makeResponse({ ok: true, bot: BOT, bots: [BOT] });
      }
      if (url.endsWith('/memory')) {
        return makeResponse({ ok: true, memory: 'MEMORY' });
      }
      if (url.endsWith('/home')) {
        return makeResponse({
          ok: true,
          bot: BOT,
          triggers: [],
          whoCanAsk: [],
          home: { needsYou: [], inProgress: [], planned: [], closed: [] },
        });
      }
      if (url.endsWith('/triggers')) {
        const trigger = {
          id: 'tr-1',
          botId: 'bot-1',
          type: 'channel',
          config: { channelId: 'ch' },
          enabled: true,
          createdAt: '',
          updatedAt: '',
        };
        return makeResponse({ ok: true, trigger, triggers: [trigger] });
      }
      if (url.endsWith('/who-can-ask')) {
        return makeResponse({
          ok: true,
          rules: [{ id: 1, botId: 'bot-1', subjectType: 'owner', subjectId: '' }],
        });
      }
      if (url.endsWith('/audit')) {
        return makeResponse({ ok: true, logs: [] });
      }
      return makeResponse({ ok: true, bot: BOT });
    });
    const client = createBotsClient(BASE_URL);
    const bots = await client.list('token-1');
    expect(bots[0]?.id).toBe('bot-1');
    expect((await client.create('token-1', { name: '值班助手' })).id).toBe('bot-1');
    expect(await client.getMemory('token-1', 'bot-1')).toBe('MEMORY');
    expect(await client.putMemory('token-1', 'bot-1', 'NEW')).toBe('MEMORY');
    expect((await client.getHome('token-1', 'bot-1')).home.inProgress).toEqual([]);
    expect((await client.listTriggers('token-1', 'bot-1')).length).toBeGreaterThan(0);
    expect(
      (
        await client.createTrigger('token-1', 'bot-1', {
          type: 'channel',
          config: { channelId: 'ch' },
        })
      ).trigger.id,
    ).toBe('tr-1');
    expect((await client.getWhoCanAsk('token-1', 'bot-1'))[0]?.subjectType).toBe('owner');
    expect(await client.getAudit('token-1', 'bot-1')).toEqual([]);
    expect(requests.some((r) => r.url === `${BASE_URL}/bots/bot-1/memory`)).toBe(true);
  });

  it('startChat 走 POST /bots/:botId/chat 并返回 sessionId', async () => {
    const requests = stubFetch(() => makeResponse({ ok: true, sessionId: 'session-9' }, 201));
    const client = createBotsClient(BASE_URL);

    const result = await client.startChat('token-1', 'bot-1');

    expect(result).toEqual({ sessionId: 'session-9' });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe(`${BASE_URL}/bots/bot-1/chat`);
    expect(requests[0]?.init?.method).toBe('POST');
    expect(requests[0]?.init?.headers).toMatchObject({
      Authorization: 'Bearer token-1',
      'Content-Type': 'application/json',
    });
  });

  it('startChat 响应缺少 sessionId 时抛出可读错误', async () => {
    stubFetch(() => makeResponse({ ok: true }, 201));
    const client = createBotsClient(BASE_URL);

    await expect(client.startChat('token-1', 'bot-1')).rejects.toThrow('网关未返回会话 ID');
  });

  it('非 2xx 抛带服务端文案的 HttpError', async () => {
    stubFetch(() => makeResponse({ code: 'bot_not_found', error: '目标 Bot 不存在。' }, 404));
    const client = createBotsClient(BASE_URL);
    const error = await client.get('token-1', 'missing').catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).status).toBe(404);
    expect((error as Error).message).toBe('目标 Bot 不存在。');
  });

  it('Bot 请求端点：列表查询参数、创建与回复请求体', async () => {
    const request = {
      id: 'req-1',
      ownerUserId: 'u-1',
      fromBotId: 'bot-1',
      toBotId: 'bot-2',
      fromBotName: '值班助手',
      toBotName: 'Ops',
      kind: 'question',
      subject: '需要帮助',
      body: '请协助排查',
      chainDepth: 1,
      parentRequestId: null,
      dedupeKey: 'dedupe',
      status: 'pending',
      answer: null,
      answerSessionId: null,
      fromSessionId: null,
      createdAt: '2026-12-21 00:00:00',
      answeredAt: null,
    };
    const requests = stubFetch((url, init) => {
      if (url.includes('/requests?') || (url.endsWith('/requests') && !init?.method)) {
        return makeResponse({ ok: true, requests: [request] });
      }
      if (url.endsWith('/requests/req-1/reply')) {
        return makeResponse({
          ok: true,
          request: { ...request, status: 'answered', answer: '收到' },
          alreadyAnswered: false,
        });
      }
      if (url.endsWith('/requests') && init?.method === 'POST') {
        return makeResponse({ ok: true, request, duplicate: false }, 201);
      }
      return makeResponse({ ok: true });
    });
    const client = createBotsClient(BASE_URL);

    const listed = await client.listRequests('token-1', 'bot-1', {
      direction: 'inbox',
      status: 'pending',
      limit: 10,
    });
    expect(listed[0]?.id).toBe('req-1');

    const created = await client.createRequest('token-1', 'bot-1', {
      toBotName: 'Ops',
      kind: 'question',
      subject: '需要帮助',
      body: '请协助排查',
    });
    expect(created).toEqual({ request, duplicate: false });

    const replied = await client.replyRequest('token-1', 'bot-1', 'req-1', '收到');
    expect(replied.alreadyAnswered).toBe(false);
    expect(replied.request.answer).toBe('收到');

    expect(requests[0]?.url).toBe(
      `${BASE_URL}/bots/bot-1/requests?direction=inbox&status=pending&limit=10`,
    );
    expect(requests[0]?.init?.method).toBeUndefined();
    const createCall = requests.find(
      (item) => item.url.endsWith('/bots/bot-1/requests') && item.init?.method === 'POST',
    );
    expect(createCall?.init?.body).toBe(
      JSON.stringify({
        toBotName: 'Ops',
        kind: 'question',
        subject: '需要帮助',
        body: '请协助排查',
      }),
    );
    const replyCall = requests.find((item) => item.url.endsWith('/requests/req-1/reply'));
    expect(replyCall?.init?.method).toBe('POST');
    expect(replyCall?.init?.body).toBe(JSON.stringify({ body: '收到' }));
  });

  it('群聊室端点：CRUD / 成员 / 发送消息', async () => {
    const group = {
      id: 'group-1',
      ownerUserId: 'u-1',
      name: '值班室',
      avatar: null,
      sessionId: 'session-1',
      revision: 1,
      createdAt: '2026-12-21 00:00:00',
      updatedAt: '2026-12-21 00:00:00',
      members: [
        {
          groupId: 'group-1',
          botId: 'bot-1',
          botName: '值班助手',
          botAvatar: null,
          botStatus: 'active',
          joinedAt: '2026-12-21 00:00:00',
        },
      ],
    };
    const requests = stubFetch((url, init) => {
      const method = init?.method ?? 'GET';
      if (url.endsWith('/bot-groups') && method === 'GET') {
        return makeResponse({ ok: true, groups: [group] });
      }
      if (url.endsWith('/bot-groups') && method === 'POST') {
        return makeResponse({ ok: true, group }, 201);
      }
      if (url.endsWith('/members') && method === 'POST') {
        return makeResponse({ ok: true, group: { ...group, revision: 2 } }, 201);
      }
      if (url.includes('/members/') && method === 'DELETE') {
        return makeResponse({ ok: true, group: { ...group, revision: 3 } });
      }
      if (url.endsWith('/messages') && method === 'POST') {
        return makeResponse({
          ok: true,
          groupId: 'group-1',
          messageId: 'msg-1',
          revision: 1,
          audienceBotIds: ['bot-1'],
          replies: [{ botId: 'bot-1', botName: '值班助手', text: '收到' }],
        });
      }
      if (url.endsWith('/bot-groups/group-1') && method === 'PATCH') {
        return makeResponse({ ok: true, group: { ...group, name: '新名字', revision: 2 } });
      }
      if (url.endsWith('/bot-groups/group-1') && method === 'DELETE') {
        return makeResponse({ ok: true });
      }
      if (url.endsWith('/bot-groups/group-1') && method === 'GET') {
        return makeResponse({ ok: true, group });
      }
      return makeResponse({ ok: true });
    });
    const client = createBotsClient(BASE_URL);

    expect((await client.listGroups('token-1'))[0]?.id).toBe('group-1');
    expect((await client.createGroup('token-1', { name: '值班室', botIds: ['bot-1'] })).id).toBe(
      'group-1',
    );
    expect((await client.getGroup('token-1', 'group-1')).name).toBe('值班室');
    expect((await client.updateGroup('token-1', 'group-1', { name: '新名字' })).revision).toBe(2);
    expect((await client.addGroupMember('token-1', 'group-1', 'bot-2')).revision).toBe(2);
    expect((await client.removeGroupMember('token-1', 'group-1', 'bot-1')).revision).toBe(3);
    const sent = await client.sendGroupMessage('token-1', 'group-1', {
      messageId: 'msg-1',
      expectedRevision: 1,
      text: '@all 你好',
    });
    expect(sent.replies[0]?.text).toBe('收到');
    await client.removeGroup('token-1', 'group-1');

    const createCall = requests.find(
      (item) => item.url === `${BASE_URL}/bot-groups` && item.init?.method === 'POST',
    );
    expect(createCall?.init?.body).toBe(JSON.stringify({ name: '值班室', botIds: ['bot-1'] }));
    const patchCall = requests.find((item) => item.init?.method === 'PATCH');
    expect(patchCall?.url).toBe(`${BASE_URL}/bot-groups/group-1`);
    expect(patchCall?.init?.body).toBe(JSON.stringify({ name: '新名字' }));
    const addMemberCall = requests.find((item) => item.url.endsWith('/members'));
    expect(addMemberCall?.init?.body).toBe(JSON.stringify({ botId: 'bot-2' }));
    const removeMemberCall = requests.find(
      (item) => item.url.endsWith('/members/bot-1') && item.init?.method === 'DELETE',
    );
    expect(removeMemberCall).toBeTruthy();
    const sendCall = requests.find((item) => item.url.endsWith('/messages'));
    expect(sendCall?.init?.body).toBe(
      JSON.stringify({ messageId: 'msg-1', expectedRevision: 1, text: '@all 你好' }),
    );
    const deleteCall = requests.find(
      (item) => item.url === `${BASE_URL}/bot-groups/group-1` && item.init?.method === 'DELETE',
    );
    expect(deleteCall).toBeTruthy();
  });

  it('记忆与自治端点：历史 / 恢复 / 整理 / 巡检 / 分配', async () => {
    const revision = {
      id: 'rev-1',
      botId: 'bot-1',
      ownerUserId: 'u-1',
      memory: '旧记忆',
      reason: '整理前快照',
      createdAt: '2026-12-21 00:00:00',
    };
    const requests = stubFetch((url) => {
      if (url.includes('/memory/revisions')) {
        return makeResponse({ ok: true, revisions: [revision] });
      }
      if (url.endsWith('/memory/restore/rev-1')) {
        return makeResponse({ ok: true, bot: BOT, memory: '旧记忆' });
      }
      if (url.endsWith('/memory/upkeep')) {
        return makeResponse({ ok: true, sessionId: 's-upkeep' }, 202);
      }
      if (url.endsWith('/look-around')) {
        return makeResponse({ ok: true, sessionId: 's-look' }, 202);
      }
      if (url.endsWith('/assign')) {
        return makeResponse({ ok: true, sessionId: 's-assign' }, 202);
      }
      return makeResponse({ ok: true });
    });
    const client = createBotsClient(BASE_URL);

    expect((await client.listMemoryRevisions('token-1', 'bot-1', 5))[0]?.id).toBe('rev-1');
    expect((await client.restoreMemoryRevision('token-1', 'bot-1', 'rev-1')).memory).toBe('旧记忆');
    expect(await client.triggerMemoryUpkeep('token-1', 'bot-1')).toEqual({
      sessionId: 's-upkeep',
    });
    expect(await client.triggerLookAround('token-1', 'bot-1')).toEqual({
      sessionId: 's-look',
    });
    expect(
      await client.assignToBot('token-1', 'bot-1', { kind: 'notification', id: 'n-1' }),
    ).toEqual({ sessionId: 's-assign' });

    expect(requests[0]?.url).toBe(`${BASE_URL}/bots/bot-1/memory/revisions?limit=5`);
    expect(requests.find((item) => item.url.endsWith('/memory/restore/rev-1'))?.init?.method).toBe(
      'POST',
    );
    expect(requests.find((item) => item.url.endsWith('/memory/upkeep'))?.init?.method).toBe('POST');
    expect(requests.find((item) => item.url.endsWith('/look-around'))?.init?.method).toBe('POST');
    const assignCall = requests.find((item) => item.url.endsWith('/assign'));
    expect(assignCall?.init?.body).toBe(JSON.stringify({ kind: 'notification', id: 'n-1' }));
  });

  it('群聊室错误与网络异常归一化为 HttpError', async () => {
    stubFetch(() =>
      makeResponse(
        { code: 'group_changed_before_send', error: '群聊室成员或配置已变更，请刷新后重试。' },
        409,
      ),
    );
    const client = createBotsClient(BASE_URL);
    const conflict = await client
      .sendGroupMessage('token-1', 'group-1', { messageId: 'm-1', text: '你好' })
      .catch((caught: unknown) => caught);
    expect(conflict).toBeInstanceOf(HttpError);
    expect((conflict as HttpError).status).toBe(409);
    expect((conflict as Error).message).toBe('群聊室成员或配置已变更，请刷新后重试。');

    globalThis.fetch = (() => Promise.reject(new Error('Failed to fetch'))) as typeof fetch;
    const network = await client
      .triggerLookAround('token-1', 'bot-1')
      .catch((caught: unknown) => caught);
    expect(network).toBeInstanceOf(HttpError);
    expect((network as HttpError).status).toBe(0);
    expect((network as Error).message).toBe('触发巡检失败：网络异常，请检查网关连接。');
  });

  it('自治配置端点：GET / PUT /bots/:id/autonomy', async () => {
    const settings = {
      botId: 'bot-1',
      ownerUserId: 'u-1',
      memoryUpkeepEnabled: true,
      memoryUpkeepIntervalMs: 60_000,
      lookAroundEnabled: false,
      lookAroundIntervalMs: 14_400_000,
      lastMemoryUpkeepAt: null,
      lastLookAroundAt: null,
      updatedAt: '2026-12-21 00:00:00',
    };
    const requests = stubFetch((url) => {
      if (url.endsWith('/bots/bot-1/autonomy')) {
        return makeResponse({ ok: true, settings });
      }
      return makeResponse({ ok: true });
    });
    const client = createBotsClient(BASE_URL);

    expect(await client.getAutonomy('token-1', 'bot-1')).toMatchObject({
      memoryUpkeepEnabled: true,
      memoryUpkeepIntervalMs: 60_000,
    });
    expect(
      await client.updateAutonomy('token-1', 'bot-1', {
        memoryUpkeepEnabled: true,
        memoryUpkeepIntervalMs: 60_000,
      }),
    ).toMatchObject({ memoryUpkeepEnabled: true });
    expect(requests[0]?.init?.method ?? 'GET').toBe('GET');
    const putCall = requests.find((item) => item.init?.method === 'PUT');
    expect(putCall?.init?.body).toBe(
      JSON.stringify({ memoryUpkeepEnabled: true, memoryUpkeepIntervalMs: 60_000 }),
    );
  });
});
