import { afterEach, describe, expect, it, vi } from 'vitest';
import { HttpError } from '../gateway/http.js';
import { createHostsClient } from './hosts.js';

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

const HOSTS = [
  {
    id: 'local',
    kind: 'local',
    label: '本机',
    status: 'online',
    workspaceRoots: ['/ws'],
    lastSeenAt: 100,
    capabilities: ['files.read', 'run_code'],
  },
  {
    id: 'ssh:c-1',
    kind: 'ssh',
    label: 'dev-box',
    status: 'offline',
    workspaceRoots: ['/srv/app'],
    lastSeenAt: null,
    capabilities: ['files.read'],
    sshConnectionId: 'c-1',
  },
  {
    id: 'remote-gateway:http://gw.test:3000',
    kind: 'remote-gateway',
    label: '远程网关 · gw.test:3000',
    status: 'configured',
    workspaceRoots: [],
    lastSeenAt: null,
    capabilities: ['files.read'],
    gatewayUrl: 'http://gw.test:3000',
  },
] as const;

describe('createHostsClient.list', () => {
  it('带 remoteGatewayUrl 与鉴权头，归一化 host 列表', async () => {
    const requests = stubFetch(() => makeResponse({ ok: true, hosts: HOSTS }));
    const client = createHostsClient(BASE_URL);
    const hosts = await client.list('token-1', {
      remoteGatewayUrl: 'http://gw.test:3000',
    });
    expect(hosts).toHaveLength(3);
    expect(hosts[0]).toMatchObject({ id: 'local', kind: 'local', status: 'online' });
    expect(hosts[1]).toMatchObject({ sshConnectionId: 'c-1', workspaceRoots: ['/srv/app'] });
    expect(hosts[2]).toMatchObject({ gatewayUrl: 'http://gw.test:3000' });
    expect(requests[0]?.url).toBe(`${BASE_URL}/hosts?remoteGatewayUrl=http%3A%2F%2Fgw.test%3A3000`);
    expect((requests[0]?.init?.headers as Record<string, string>)['Authorization']).toBe(
      'Bearer token-1',
    );
  });

  it('响应不是数组时抛格式错误', async () => {
    stubFetch(() => makeResponse({ ok: true, hosts: 'bad' }));
    const client = createHostsClient(BASE_URL);
    await expect(client.list('token-1')).rejects.toThrow('host 列表响应格式异常');
  });

  it('非 2xx 抛带服务端文案的 HttpError', async () => {
    stubFetch(() => makeResponse({ data: { message: '未授权' } }, 401));
    const client = createHostsClient(BASE_URL);
    const error = await client.list('token-1').catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).status).toBe(401);
    expect((error as Error).message).toBe('未授权');
  });
});

describe('createHostsClient.bindSession', () => {
  it('POST /sessions/:id/host 并传 workingDirectory', async () => {
    const requests = stubFetch(() =>
      makeResponse({
        ok: true,
        changed: true,
        hostId: 'ssh:c-1',
        workingDirectory: '/srv/app',
        sshConnectionId: 'c-1',
      }),
    );
    const client = createHostsClient(BASE_URL);
    const result = await client.bindSession('token-1', 'sess 1', {
      hostId: 'ssh:c-1',
      workingDirectory: '/srv/app',
    });
    expect(result).toMatchObject({ changed: true, sshConnectionId: 'c-1' });
    expect(requests[0]?.url).toBe(`${BASE_URL}/sessions/sess%201/host`);
    expect(requests[0]?.init?.method).toBe('POST');
    expect(JSON.parse(String(requests[0]?.init?.body))).toEqual({
      hostId: 'ssh:c-1',
      workingDirectory: '/srv/app',
    });
    expect((requests[0]?.init?.headers as Record<string, string>)['Authorization']).toBe(
      'Bearer token-1',
    );
  });

  it('409 冲突带服务端可操作文案', async () => {
    stubFetch(() => makeResponse({ code: 'session_busy', error: '会话正在运行，请先停止。' }, 409));
    const client = createHostsClient(BASE_URL);
    await expect(
      client.bindSession('token-1', 'sess-1', { hostId: 'local', workingDirectory: null }),
    ).rejects.toThrow('会话正在运行，请先停止。');
  });

  it('网络错误折叠成中文提示', async () => {
    globalThis.fetch = (() => Promise.reject(new TypeError('Failed to fetch'))) as typeof fetch;
    const client = createHostsClient(BASE_URL);
    await expect(client.list('token-1')).rejects.toThrow('网络异常');
  });
});
