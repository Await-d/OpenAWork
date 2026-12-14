/**
 * `/v1` 兼容出口的契约测试。
 *
 * 覆盖四件事，每一件都是「线上真会踩」的形态：
 * 1. 未配置 `OPENAWORK_CLI_API_KEY` → 503（不能默认放行）；
 * 2. 密钥不匹配 → 401；
 * 3. `/v1/models` 把 provider × model 投影成带 `api_backend` 的条目；
 * 4. `/v1/chat/completions` 真的透传到上游：路径、鉴权头、model 改写、SSE 原样回传，
 *    并且连接**真的结束**（oaw 在 `[DONE]` 之后还等 EOF）。
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as OpenAiCompatModule from '../../routes/openai-compat.js';

process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'openai-compat-test-secret-1234567890';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

const USER_ID = 'u-openai-compat';
const CLI_TOKEN = 'cli-token-for-tests';
const UPSTREAM_KEY = 'upstream-key-for-tests';

let dbModule: typeof DbModule;
let routesModule: typeof OpenAiCompatModule;
let app: FastifyInstance;
let upstreamServer: Server;
let upstreamBaseUrl = '';

interface CapturedRequest {
  readonly url: string | undefined;
  readonly authorization: string | undefined;
  readonly body: Record<string, unknown>;
}

let captured: CapturedRequest | null = null;

const startUpstream = async (): Promise<{ server: Server; baseUrl: string }> => {
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      captured = {
        url: request.url,
        authorization:
          typeof request.headers.authorization === 'string'
            ? request.headers.authorization
            : undefined,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
      };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write('data: {"choices":[{"delta":{"content":"pong"}}]}\n\n');
      response.write('data: [DONE]\n\n');
      response.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${port}` };
};

const seedUserAndProvider = (baseUrl: string): void => {
  dbModule.sqliteRun("INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    `${USER_ID}@example.com`,
  ]);
  dbModule.sqliteRun(`INSERT INTO user_settings (user_id, key, value) VALUES (?, 'providers', ?)`, [
    USER_ID,
    JSON.stringify([
      {
        id: 'test-openai',
        type: 'custom',
        name: 'Test OpenAI',
        enabled: true,
        baseUrl: `${baseUrl}/v1`,
        apiKey: UPSTREAM_KEY,
        upstreamProtocol: 'chat_completions',
        defaultModels: [
          { id: 'test-model', label: 'Test Model', enabled: true, contextWindow: 128000 },
        ],
      },
    ]),
  ]);
};

const appBaseUrl = (): string => {
  const address = app.server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
};

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.connectDb();
  await dbModule.migrate();
  routesModule = await import('../../routes/openai-compat.js');

  const upstream = await startUpstream();
  upstreamServer = upstream.server;
  upstreamBaseUrl = upstream.baseUrl;

  app = Fastify({ logger: false });
  await app.register(routesModule.openaiCompatRoutes);
  await app.listen({ port: 0, host: '127.0.0.1' });
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM user_settings', []);
  dbModule.sqliteRun('DELETE FROM users', []);
  seedUserAndProvider(upstreamBaseUrl);
  captured = null;
  process.env['OPENAWORK_CLI_API_KEY'] = CLI_TOKEN;
});

afterAll(async () => {
  await app.close();
  await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
  await dbModule.closeDb();
});

describe('pure helpers', () => {
  const provider = {
    id: 'p1',
    type: 'custom' as const,
    name: 'P1',
    enabled: true,
    baseUrl: 'https://example.test/v1',
    upstreamProtocol: 'chat_completions' as const,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    defaultModels: [
      { id: 'm1', label: 'M1', enabled: true, contextWindow: 8000 },
      { id: 'm2', label: 'M2', enabled: true },
    ],
  };

  it('模型键带 provider 前缀，并声明 api_backend', () => {
    const entries = routesModule.__testing.listModelEntries([provider]);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      id: 'p1::m1',
      model: 'p1::m1',
      api_backend: 'chat_completions',
      context_window: 8000,
    });
  });

  it('裸 modelId 只在唯一命中时解析，重名则拒绝', () => {
    const other = { ...provider, id: 'p2' };
    expect(routesModule.__testing.resolveModelTarget([provider], 'm1')?.provider.id).toBe('p1');
    expect(routesModule.__testing.resolveModelTarget([provider, other], 'm1')).toBeNull();
    expect(
      routesModule.__testing.resolveModelTarget([provider, other], 'p2::m1')?.provider.id,
    ).toBe('p2');
  });

  it('base URL 已带 /v1 时不重复拼接', () => {
    expect(routesModule.__testing.buildUpstreamUrl('https://a.test/v1', 'chat_completions')).toBe(
      'https://a.test/v1/chat/completions',
    );
    expect(routesModule.__testing.buildUpstreamUrl('https://a.test', 'responses')).toBe(
      'https://a.test/v1/responses',
    );
  });
});

describe('/v1 egress auth', () => {
  it('未配置 OPENAWORK_CLI_API_KEY → 503', async () => {
    delete process.env['OPENAWORK_CLI_API_KEY'];
    const response = await fetch(`${appBaseUrl()}/v1/models`, {
      headers: { authorization: `Bearer ${CLI_TOKEN}` },
    });
    expect(response.status).toBe(503);
  });

  it('密钥不匹配 → 401', async () => {
    const response = await fetch(`${appBaseUrl()}/v1/models`, {
      headers: { authorization: 'Bearer wrong-token' },
    });
    expect(response.status).toBe(401);
  });
});

describe('/v1/models', () => {
  it('列出已启用 provider 的模型', async () => {
    const response = await fetch(`${appBaseUrl()}/v1/models`, {
      headers: { authorization: `Bearer ${CLI_TOKEN}` },
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      data: Array<{ id: string; model: string; api_backend: string }>;
    };
    expect(body.data).toHaveLength(1);
    expect(body.data[0]).toMatchObject({
      id: 'test-openai::test-model',
      model: 'test-openai::test-model',
      api_backend: 'chat_completions',
    });
  });
});

describe('/v1/chat/completions', () => {
  it('透传到上游：路径、鉴权、model 改写、SSE 与连接关闭', async () => {
    const response = await fetch(`${appBaseUrl()}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${CLI_TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'test-openai::test-model',
        stream: true,
        messages: [{ role: 'user', content: 'ping' }],
      }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    // oaw 的 chat_completions 客户端在 [DONE] 之后仍会等 EOF，keep-alive 会挂死。
    expect(response.headers.get('connection')).toBe('close');

    const text = await response.text();
    expect(text).toContain('[DONE]');
    // mock 上游故意不发 created / object：出口必须补上，否则 oaw 会在收到正文之后
    // 抛 "missing field `created`"（表现为内容打印了、退出码却是 1）。
    const firstDataLine = text
      .split('\n')
      .find((line) => line.startsWith('data:') && !line.includes('[DONE]'));
    expect(firstDataLine).toBeDefined();
    const chunk = JSON.parse(firstDataLine!.slice('data:'.length).trim()) as Record<
      string,
      unknown
    >;
    expect(typeof chunk['created']).toBe('number');
    expect(chunk['object']).toBe('chat.completion.chunk');

    expect(captured).not.toBeNull();
    expect(captured?.url).toBe('/v1/chat/completions');
    expect(captured?.authorization).toBe(`Bearer ${UPSTREAM_KEY}`);
    // 上游拿到的是真实模型名，不是目录键。
    expect(captured?.body.model).toBe('test-model');
    expect(captured?.body.stream).toBe(true);
  });

  it('协议不匹配 → 400，不发上游请求', async () => {
    const response = await fetch(`${appBaseUrl()}/v1/responses`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${CLI_TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'test-openai::test-model', input: 'ping' }),
    });

    expect(response.status).toBe(400);
    expect(captured).toBeNull();
  });

  it('未知模型 → 404', async () => {
    const response = await fetch(`${appBaseUrl()}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${CLI_TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'nope::nope', messages: [] }),
    });

    expect(response.status).toBe(404);
  });
});
