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

  it('非 2xx 抛带服务端文案的 HttpError', async () => {
    stubFetch(() => makeResponse({ code: 'bot_not_found', error: '目标 Bot 不存在。' }, 404));
    const client = createBotsClient(BASE_URL);
    const error = await client.get('token-1', 'missing').catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).status).toBe(404);
    expect((error as Error).message).toBe('目标 Bot 不存在。');
  });
});
