import { afterEach, describe, expect, it, vi } from 'vitest';
import { HttpError } from '../gateway/http.js';
import { createTaskPoolClient } from './task-pool.js';

const BASE_URL = 'http://localhost:3000';
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

interface RecordedRequest {
  url: string;
  init: RequestInit | undefined;
}

function makeResponse(payload: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  } as unknown as Response;
}

function stubFetch(responder: (url: string) => Response): RecordedRequest[] {
  const requests: RecordedRequest[] = [];
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    requests.push({ url, init });
    return Promise.resolve(responder(url));
  }) as typeof fetch;
  return requests;
}

const ITEM = {
  dependsOn: ['h-dep'],
  id: 'h-1',
  kind: 'handoff',
  ownedPaths: ['src/a.ts'],
  parentSessionId: 'sess-parent',
  rawStatus: 'running',
  resultPreview: '进行中',
  sessionId: 'sess-child',
  status: 'running',
  title: '实现任务池',
  updatedAt: '2026-12-15T10:00:00.000Z',
  updatedAtMs: 1_797_000_000_000,
} as const;

const PAGE = {
  counts: { dispatch: 1, handoff: 2, subagent: 3 },
  items: [ITEM],
  nextCursor: 'cursor-1',
  ok: true,
} as const;

describe('createTaskPoolClient.list', () => {
  it('带上过滤/分页参数与鉴权头，并归一化响应', async () => {
    const requests = stubFetch(() => makeResponse(PAGE));
    const client = createTaskPoolClient(BASE_URL);

    const page = await client.list('token-1', {
      cursor: 'cursor-0',
      kind: 'handoff',
      limit: 30,
      status: 'running',
    });

    expect(page).toMatchObject({
      counts: { dispatch: 1, handoff: 2, subagent: 3 },
      nextCursor: 'cursor-1',
    });
    expect(page.items[0]).toMatchObject({
      dependsOn: ['h-dep'],
      id: 'h-1',
      kind: 'handoff',
      status: 'running',
      title: '实现任务池',
    });
    const request = requests[0];
    expect(request?.url).toBe(
      `${BASE_URL}/tasks/pool?cursor=cursor-0&kind=handoff&limit=30&status=running`,
    );
    expect((request?.init?.headers as Record<string, string>)['Authorization']).toBe(
      'Bearer token-1',
    );
  });

  it('非 2xx 抛带服务端文案的 HttpError', async () => {
    stubFetch(() => makeResponse({ data: { message: '分页游标无效。' } }, 400));
    const client = createTaskPoolClient(BASE_URL);

    const error = await client.list('token-1').catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).status).toBe(400);
    expect((error as Error).message).toBe('分页游标无效。');
  });

  it('响应形状不符时抛格式错误', async () => {
    stubFetch(() => makeResponse({ ok: true, items: 'bad' }));
    const client = createTaskPoolClient(BASE_URL);
    await expect(client.list('token-1')).rejects.toThrow('任务池网关响应格式异常');
  });

  it('条目缺必填字段时抛格式错误', async () => {
    stubFetch(() => makeResponse({ ...PAGE, items: [{ id: 'h-1' }] }));
    const client = createTaskPoolClient(BASE_URL);
    await expect(client.list('token-1')).rejects.toThrow('任务池网关响应格式异常');
  });

  it('网络错误折叠成中文提示', async () => {
    globalThis.fetch = (() => Promise.reject(new TypeError('Failed to fetch'))) as typeof fetch;
    const client = createTaskPoolClient(BASE_URL);
    await expect(client.list('token-1')).rejects.toThrow('网络异常，读取任务池失败。');
  });
});
