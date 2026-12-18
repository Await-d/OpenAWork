import { afterEach, describe, expect, it, vi } from 'vitest';

import { HttpError } from '../gateway/http.js';
import { createReviewCommentsClient } from './review-comments.js';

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

function stubFetch(responder: (url: string, init?: RequestInit) => Response): RecordedRequest[] {
  const requests: RecordedRequest[] = [];
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    requests.push({ url, init });
    return Promise.resolve(responder(url, init));
  }) as typeof fetch;
  return requests;
}

function firstRequest(requests: readonly RecordedRequest[]): RecordedRequest {
  const request = requests[0];
  if (!request) {
    throw new Error('预期 fetch 至少被调用一次。');
  }
  return request;
}

function readJsonBody(init: RequestInit | undefined): unknown {
  const body = init?.body;
  if (typeof body !== 'string') {
    throw new Error('预期 JSON 字符串请求体。');
  }
  return JSON.parse(body) as unknown;
}

function readHeaders(init: RequestInit | undefined): Record<string, string> {
  return (init?.headers ?? {}) as Record<string, string>;
}

const COMMENT = {
  id: 'comment-1',
  sessionId: 'session-1',
  userId: 'user-1',
  requestId: 'req-1',
  filePath: 'src/a.ts',
  side: 'new',
  lineStart: 3,
  lineEnd: 4,
  anchorHash: 'a'.repeat(64),
  anchorText: 'const a = 1;',
  body: '这里应该判空。',
  status: 'open',
  anchorStatus: 'ok',
  authorUserId: 'user-1',
  createdAt: '2026-12-14 10:00:00',
  updatedAt: '2026-12-14 10:00:00',
  resolvedAt: null,
  resolvedBy: null,
  sentAt: null,
} as const;

describe('createReviewCommentsClient.list', () => {
  it('带上查询参数与鉴权头，并归一化评论列表', async () => {
    const requests = stubFetch(() => makeResponse({ ok: true, comments: [COMMENT] }));
    const client = createReviewCommentsClient(BASE_URL);

    const result = await client.list('token-1', 'session/1', {
      filePath: 'src/a.ts',
      limit: 20,
      status: 'open',
    });

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      id: 'comment-1',
      anchorStatus: 'ok',
      body: '这里应该判空。',
      lineEnd: 4,
      lineStart: 3,
      resolvedAt: null,
      status: 'open',
    });

    const request = firstRequest(requests);
    expect(request.url).toBe(
      `${BASE_URL}/sessions/session%2F1/review-comments?filePath=src%2Fa.ts&status=open&limit=20`,
    );
    expect(request.init?.method).toBeUndefined();
    expect(readHeaders(request.init)['Authorization']).toBe('Bearer token-1');
  });

  it('没有 options 时不带查询串', async () => {
    const requests = stubFetch(() => makeResponse({ ok: true, comments: [] }));
    const client = createReviewCommentsClient(BASE_URL);

    await expect(client.list('token-1', 'session-1')).resolves.toEqual([]);
    expect(firstRequest(requests).url).toBe(`${BASE_URL}/sessions/session-1/review-comments`);
  });
});

describe('createReviewCommentsClient.create', () => {
  it('POST JSON 请求体并返回归一化评论', async () => {
    const requests = stubFetch(() => makeResponse({ ok: true, comment: COMMENT }, 201));
    const client = createReviewCommentsClient(BASE_URL);
    const input = {
      anchorHash: 'a'.repeat(64),
      anchorText: 'const a = 1;',
      body: '这里应该判空。',
      filePath: 'src/a.ts',
      lineEnd: 4,
      lineStart: 3,
      requestId: 'req-1',
      side: 'new' as const,
    };

    const created = await client.create('token-1', 'session-1', input);

    expect(created.id).toBe('comment-1');
    const request = firstRequest(requests);
    expect(request.url).toBe(`${BASE_URL}/sessions/session-1/review-comments`);
    expect(request.init?.method).toBe('POST');
    expect(readJsonBody(request.init)).toEqual(input);
    const headers = readHeaders(request.init);
    expect(headers['Authorization']).toBe('Bearer token-1');
    expect(headers['Content-Type']).toBe('application/json');
  });
});

describe('createReviewCommentsClient.update', () => {
  it('PATCH 单条评论并返回更新后的评论', async () => {
    const requests = stubFetch(() =>
      makeResponse({
        ok: true,
        comment: {
          ...COMMENT,
          resolvedAt: '2026-12-14 10:05:00',
          resolvedBy: 'user-1',
          status: 'resolved',
        },
      }),
    );
    const client = createReviewCommentsClient(BASE_URL);

    const updated = await client.update('token-1', 'session-1', 'comment/1', {
      status: 'resolved',
    });

    expect(updated.status).toBe('resolved');
    expect(updated.resolvedAt).toBe('2026-12-14 10:05:00');
    const request = firstRequest(requests);
    expect(request.url).toBe(`${BASE_URL}/sessions/session-1/review-comments/comment%2F1`);
    expect(request.init?.method).toBe('PATCH');
    expect(readJsonBody(request.init)).toEqual({ status: 'resolved' });
  });
});

describe('createReviewCommentsClient.remove / markSent', () => {
  it('DELETE 评论', async () => {
    const requests = stubFetch(() => makeResponse({ ok: true }));
    const client = createReviewCommentsClient(BASE_URL);

    await expect(client.remove('token-1', 'session-1', 'comment-1')).resolves.toBeUndefined();
    const request = firstRequest(requests);
    expect(request.url).toBe(`${BASE_URL}/sessions/session-1/review-comments/comment-1`);
    expect(request.init?.method).toBe('DELETE');
    expect(readHeaders(request.init)['Authorization']).toBe('Bearer token-1');
  });

  it('批量标记已发送并返回 updated 数量', async () => {
    const requests = stubFetch(() => makeResponse({ ok: true, updated: 2 }));
    const client = createReviewCommentsClient(BASE_URL);

    await expect(client.markSent('token-1', 'session-1', ['c-1', 'c-2'])).resolves.toBe(2);
    const request = firstRequest(requests);
    expect(request.url).toBe(`${BASE_URL}/sessions/session-1/review-comments/mark-sent`);
    expect(request.init?.method).toBe('POST');
    expect(readJsonBody(request.init)).toEqual({ commentIds: ['c-1', 'c-2'] });
  });
});

describe('createReviewCommentsClient 错误处理', () => {
  it('非 2xx 抛带服务端文案的 HttpError', async () => {
    stubFetch(() =>
      makeResponse({ data: { message: '找不到该审查评论。' }, name: 'NotFound' }, 404),
    );
    const client = createReviewCommentsClient(BASE_URL);

    const error = await client
      .update('token-1', 'session-1', 'missing', { body: 'x' })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).status).toBe(404);
    expect((error as Error).message).toBe('找不到该审查评论。');
  });

  it('响应形状不符时抛格式错误，不做无校验强转', async () => {
    stubFetch(() => makeResponse({ ok: true, comments: 'not-an-array' }));
    const client = createReviewCommentsClient(BASE_URL);

    await expect(client.list('token-1', 'session-1')).rejects.toThrow('审查评论网关响应格式异常');
  });

  it('评论缺字段时抛格式错误', async () => {
    stubFetch(() => makeResponse({ ok: true, comment: { id: 'comment-1' } }));
    const client = createReviewCommentsClient(BASE_URL);

    await expect(
      client.create('token-1', 'session-1', {
        anchorHash: 'a'.repeat(64),
        anchorText: 'const a = 1;',
        body: '这里应该判空。',
        filePath: 'src/a.ts',
        lineEnd: 4,
        lineStart: 3,
        requestId: 'req-1',
        side: 'new',
      }),
    ).rejects.toThrow('审查评论网关响应格式异常');
  });

  it('网络错误折叠成中文提示', async () => {
    globalThis.fetch = (() => Promise.reject(new TypeError('Failed to fetch'))) as typeof fetch;
    const client = createReviewCommentsClient(BASE_URL);

    await expect(client.list('token-1', 'session-1')).rejects.toThrow(
      '网络异常，读取审查评论失败。',
    );
  });
});
