import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type * as AuthModule from '../../infra/auth.js';
import type * as DbModule from '../../infra/db.js';
import type * as MetricsAccessModule from '../../infra/metrics-access.js';
import type * as RequestWorkflowModule from '../../runtime/request-workflow.js';

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

// 判定只在部署方显式设了 `OPENAWORK_TRUST_PROXY=1` 时才采信转发头。这里先锁死
// 默认值（宿主环境若带了这个变量，整组「伪造转发头」的断言会静默失效），
// 需要它的用例自己打开再还原。
delete process.env['OPENAWORK_TRUST_PROXY'];

let dbModule: typeof DbModule;
let authPlugin: typeof AuthModule.default;
let requestWorkflowPlugin: typeof RequestWorkflowModule.default;
let metricsAccess: typeof MetricsAccessModule;

const USER_ID = 'u-metrics-access';
const LOCAL_IP = '127.0.0.1';
const REMOTE_IP = '203.0.113.9';

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify();
  await app.register(requestWorkflowPlugin);
  await app.register(authPlugin);
  app.get('/metrics', { preHandler: metricsAccess.requireMetricsAccess }, async (_request, reply) =>
    reply.type('text/plain').send('metrics-body'),
  );
  await app.ready();
  return app;
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
  dbModule.sqliteRun("INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    `${USER_ID}@example.com`,
  ]);
  authPlugin = (await import('../../infra/auth.js')).default;
  requestWorkflowPlugin = (await import('../../runtime/request-workflow.js')).default;
  metricsAccess = await import('../../infra/metrics-access.js');
});

afterAll(async () => {
  await dbModule.closeDb();
});

describe('metrics access', () => {
  describe('resolveMetricsAccessDecision', () => {
    it('回环地址放行（本机 scrape / 桌面侧边栏不需要令牌）', () => {
      expect(metricsAccess.resolveMetricsAccessDecision({ ip: '127.0.0.1' })).toBe('local');
      expect(metricsAccess.resolveMetricsAccessDecision({ ip: '::1' })).toBe('local');
      expect(
        metricsAccess.resolveMetricsAccessDecision({ socket: { remoteAddress: '127.0.0.1' } }),
      ).toBe('local');
    });

    it('拿不到可信地址即判成远程（fail-closed）', () => {
      expect(metricsAccess.resolveMetricsAccessDecision({})).toBe('require-auth');
      expect(
        metricsAccess.resolveMetricsAccessDecision({ ip: null, socket: { remoteAddress: null } }),
      ).toBe('require-auth');
    });

    it('未开启 OPENAWORK_TRUST_PROXY 时不采信伪造的转发头', () => {
      expect(
        metricsAccess.resolveMetricsAccessDecision({
          ip: REMOTE_IP,
          headers: { 'x-forwarded-for': LOCAL_IP, 'x-real-ip': LOCAL_IP },
        }),
      ).toBe('require-auth');
    });
  });

  describe('GET /metrics', () => {
    it('本机请求无需令牌', async () => {
      const app = await buildApp();
      try {
        const response = await app.inject({
          method: 'GET',
          remoteAddress: LOCAL_IP,
          url: '/metrics',
        });
        expect(response.statusCode).toBe(200);
        expect(response.body).toBe('metrics-body');
      } finally {
        await app.close();
      }
    });

    it('远程匿名请求 401，不返回指标正文', async () => {
      const app = await buildApp();
      try {
        const response = await app.inject({
          method: 'GET',
          remoteAddress: REMOTE_IP,
          url: '/metrics',
        });
        expect(response.statusCode).toBe(401);
        expect(response.body).not.toContain('metrics-body');
      } finally {
        await app.close();
      }
    });

    it('伪造转发头冒充本机仍然 401', async () => {
      const app = await buildApp();
      try {
        const response = await app.inject({
          method: 'GET',
          headers: { 'x-forwarded-for': LOCAL_IP, 'x-real-ip': LOCAL_IP },
          remoteAddress: REMOTE_IP,
          url: '/metrics',
        });
        expect(response.statusCode).toBe(401);
      } finally {
        await app.close();
      }
    });

    it('远程带有效 JWT 时放行', async () => {
      const app = await buildApp();
      try {
        const token = app.jwt.sign({ sub: USER_ID, email: `${USER_ID}@example.com` });
        const response = await app.inject({
          headers: { authorization: `Bearer ${token}` },
          method: 'GET',
          remoteAddress: REMOTE_IP,
          url: '/metrics',
        });
        expect(response.statusCode).toBe(200);
        expect(response.body).toBe('metrics-body');
      } finally {
        await app.close();
      }
    });

    it('开启 OPENAWORK_TRUST_PROXY 后，代理后的本机地址被采信（Docker 部署路径）', async () => {
      const app = await buildApp();
      process.env['OPENAWORK_TRUST_PROXY'] = '1';
      try {
        const response = await app.inject({
          headers: { 'x-forwarded-for': LOCAL_IP },
          method: 'GET',
          // 直连对端是 nginx 容器的网桥地址，永远不是回环。
          remoteAddress: '172.18.0.2',
          url: '/metrics',
        });
        expect(response.statusCode).toBe(200);
      } finally {
        delete process.env['OPENAWORK_TRUST_PROXY'];
        await app.close();
      }
    });
  });
});
