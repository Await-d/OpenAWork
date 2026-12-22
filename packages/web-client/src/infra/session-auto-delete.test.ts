import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSessionAutoDeleteClient } from './session-auto-delete.js';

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

const OUTCOME = {
  running: false,
  result: {
    dryRun: false,
    scannedRoots: 2,
    deletedRoots: 1,
    deletedSessions: 3,
    skipped: {},
    exhausted: false,
    previewSessionIds: [],
  },
  trigger: 'manual' as const,
  idleDays: 30,
  finishedAt: '2026-12-22T10:00:00Z',
};

describe('createSessionAutoDeleteClient', () => {
  it('run 不发送 Content-Type，避免无请求体时被网关以空 JSON 体拒绝', async () => {
    const requests = stubFetch(() => makeResponse(OUTCOME));
    const client = createSessionAutoDeleteClient(BASE_URL);

    const outcome = await client.run('token-1');

    expect(outcome).toEqual(OUTCOME);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe(`${BASE_URL}/settings/session-auto-delete/run`);
    expect(requests[0]?.init?.method).toBe('POST');
    expect(requests[0]?.init?.headers).toEqual({ Authorization: 'Bearer token-1' });
    expect(requests[0]?.init?.body).toBeUndefined();
  });

  it('preview 带 JSON 请求体时保留 Content-Type', async () => {
    const requests = stubFetch((url) => {
      if (url.endsWith('/preview')) return makeResponse({ ...OUTCOME, trigger: 'manual' });
      return makeResponse({});
    });
    const client = createSessionAutoDeleteClient(BASE_URL);

    await client.preview('token-1', { idleDays: 7 });

    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe(`${BASE_URL}/settings/session-auto-delete/preview`);
    expect(requests[0]?.init?.headers).toEqual({
      Authorization: 'Bearer token-1',
      'Content-Type': 'application/json',
    });
    expect(requests[0]?.init?.body).toBe(JSON.stringify({ idleDays: 7 }));
  });
});
