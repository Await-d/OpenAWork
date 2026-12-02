import Fastify, { type FastifyInstance } from 'fastify';
import type * as AuthModule from '../../infra/auth.js';
import type * as DbModule from '../../infra/db.js';
import type * as RequestWorkflowModule from '../../runtime/request-workflow.js';
import type * as SystemRoutesModule from '../../routes/system.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'system-route-test-secret-1234567890';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

let dbModule: typeof DbModule;
let authPlugin: (typeof AuthModule)['default'];
let systemRoutes: (typeof SystemRoutesModule)['systemRoutes'];
let requestWorkflowPlugin: (typeof RequestWorkflowModule)['default'];

const USER_ID = 'u-system-route';

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify();
  await app.register(requestWorkflowPlugin);
  await app.register(authPlugin);
  await app.register(systemRoutes);
  await app.ready();
  return app;
}

function bearer(app: FastifyInstance): string {
  return `Bearer ${app.jwt.sign({ sub: USER_ID, email: 'system@example.com' })}`;
}

const ORIGINAL_DATA_DIR = process.env['OPENAWORK_DATA_DIR'];
const ORIGINAL_DATABASE_PATH = process.env['OPENAWORK_DATABASE_PATH'];

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.connectDb();
  await dbModule.migrate();
  authPlugin = (await import('../../infra/auth.js')).default;
  requestWorkflowPlugin = (await import('../../runtime/request-workflow.js')).default;
  systemRoutes = (await import('../../routes/system.js')).systemRoutes;
});

beforeEach(() => {
  dbModule.sqliteRun("INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    `${USER_ID}@example.com`,
  ]);
  if (ORIGINAL_DATA_DIR === undefined) {
    delete process.env['OPENAWORK_DATA_DIR'];
  } else {
    process.env['OPENAWORK_DATA_DIR'] = ORIGINAL_DATA_DIR;
  }
  if (ORIGINAL_DATABASE_PATH === undefined) {
    delete process.env['OPENAWORK_DATABASE_PATH'];
  } else {
    process.env['OPENAWORK_DATABASE_PATH'] = ORIGINAL_DATABASE_PATH;
  }
});

afterAll(async () => {
  if (ORIGINAL_DATA_DIR === undefined) {
    delete process.env['OPENAWORK_DATA_DIR'];
  } else {
    process.env['OPENAWORK_DATA_DIR'] = ORIGINAL_DATA_DIR;
  }
  if (ORIGINAL_DATABASE_PATH === undefined) {
    delete process.env['OPENAWORK_DATABASE_PATH'];
  } else {
    process.env['OPENAWORK_DATABASE_PATH'] = ORIGINAL_DATABASE_PATH;
  }
  await dbModule.closeDb();
});

describe('GET /sessions/system/storage', () => {
  it('未携带令牌时返回 401', async () => {
    const app = await buildApp();
    const response = await app.inject({ method: 'GET', url: '/sessions/system/storage' });
    expect(response.statusCode).toBe(401);
    await app.close();
  });

  it('返回环境变量指定的数据目录与实际数据库路径', async () => {
    process.env['OPENAWORK_DATA_DIR'] = '/srv/openawork-data';
    delete process.env['OPENAWORK_DATABASE_PATH'];
    const app = await buildApp();
    const response = await app.inject({
      method: 'GET',
      url: '/sessions/system/storage',
      headers: { authorization: bearer(app) },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      dataDir: string;
      dataDirSource: string;
      databasePath: string;
      databasePathSource: string;
      containerized: boolean;
      platform: string;
    };
    expect(body.dataDir).toBe('/srv/openawork-data');
    expect(body.dataDirSource).toBe('env');
    // 测试环境把 DATABASE_URL 设成 :memory:，它优先于数据目录下的默认文件名。
    expect(body.databasePath).toBe(':memory:');
    expect(body.databasePathSource).toBe('legacy');
    expect(typeof body.containerized).toBe('boolean');
    expect(body.platform).toBe(process.platform);
    await app.close();
  });

  it('数据目录未配置时标记为平台默认，数据库路径优先取 OPENAWORK_DATABASE_PATH', async () => {
    delete process.env['OPENAWORK_DATA_DIR'];
    process.env['OPENAWORK_DATABASE_PATH'] = '/srv/db/custom.sqlite';
    const app = await buildApp();
    const response = await app.inject({
      method: 'GET',
      url: '/sessions/system/storage',
      headers: { authorization: bearer(app) },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      dataDir: string;
      dataDirSource: string;
      databasePath: string;
      databasePathSource: string;
    };
    expect(body.dataDir.length).toBeGreaterThan(0);
    expect(body.dataDirSource).toBe('default');
    expect(body.databasePath).toBe('/srv/db/custom.sqlite');
    expect(body.databasePathSource).toBe('env');
    await app.close();
  });

  it('路径随环境变量变化实时解析，不在模块加载时缓存', async () => {
    process.env['OPENAWORK_DATA_DIR'] = '/srv/first';
    delete process.env['OPENAWORK_DATABASE_PATH'];
    const app = await buildApp();
    const first = await app.inject({
      method: 'GET',
      url: '/sessions/system/storage',
      headers: { authorization: bearer(app) },
    });
    expect((first.json() as { dataDir: string }).dataDir).toBe('/srv/first');

    process.env['OPENAWORK_DATA_DIR'] = '/srv/second';
    const second = await app.inject({
      method: 'GET',
      url: '/sessions/system/storage',
      headers: { authorization: bearer(app) },
    });
    expect((second.json() as { dataDir: string }).dataDir).toBe('/srv/second');
    await app.close();
  });
});
