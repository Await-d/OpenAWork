import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as AuthModule from '../../infra/auth.js';
import type * as DbModule from '../../infra/db.js';
import type * as ErrorHandlerModule from '../../infra/error-handler.js';
import type * as RequestWorkflowModule from '../../runtime/request-workflow.js';
import type * as TaskPoolRouteModule from '../../routes/task-pool.js';

const dataDir = mkdtempSync(join(tmpdir(), 'openawork-task-pool-route-'));
const workspaceRoot = mkdtempSync(join(tmpdir(), 'openawork-task-pool-route-ws-'));

process.env['AI_API_BASE_URL'] = '';
process.env['AI_API_KEY'] = '';
process.env['AI_DEFAULT_MODEL'] = '';
process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'task-pool-route-test-secret-1234567890';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';
process.env['OPENAWORK_DATA_DIR'] = dataDir;
process.env['WORKSPACE_ACCESS_MODE'] = 'restricted';
process.env['WORKSPACE_ROOT'] = workspaceRoot;

const USER_ID = 'u-task-pool-route';
const OTHER_USER_ID = 'u-task-pool-route-other';
const SESSION_ID = 'sess-task-pool-route';

let authPlugin: typeof AuthModule.default;
let requestWorkflowPlugin: typeof RequestWorkflowModule.default;
let dbModule: typeof DbModule;
let registerErrorHandler: typeof ErrorHandlerModule.registerErrorHandler;
let registerTaskPoolRoutes: typeof TaskPoolRouteModule.registerTaskPoolRoutes;
let app: FastifyInstance;

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
  authPlugin = (await import('../../infra/auth.js')).default;
  requestWorkflowPlugin = (await import('../../runtime/request-workflow.js')).default;
  registerErrorHandler = (await import('../../infra/error-handler.js')).registerErrorHandler;
  registerTaskPoolRoutes = (await import('../../routes/task-pool.js')).registerTaskPoolRoutes;
  app = Fastify();
  await app.register(requestWorkflowPlugin);
  await app.register(authPlugin);
  registerErrorHandler(app);
  await app.register(registerTaskPoolRoutes);
  await app.ready();
});

function seedUser(id: string): void {
  dbModule.sqliteRun("INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    id,
    `${id}@example.com`,
  ]);
}

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM handoff_records');
  dbModule.sqliteRun('DELETE FROM sessions');
  dbModule.sqliteRun('DELETE FROM users');
  seedUser(USER_ID);
  seedUser(OTHER_USER_ID);
  dbModule.sqliteRun(
    "INSERT INTO sessions (id, user_id, title, metadata_json, state_status) VALUES (?, ?, 's', '{}', 'idle')",
    [SESSION_ID, USER_ID],
  );
  dbModule.sqliteRun(
    `INSERT INTO handoff_records
       (id, user_id, from_session_id, from_role_layer, to_role_layer, payload_json, state)
     VALUES ('h-route', ?, ?, 'pm2', 'executor', '{"goal":"路由任务池"}', 'running')`,
    [USER_ID, SESSION_ID],
  );
  dbModule.sqliteRun(
    `INSERT INTO handoff_records
       (id, user_id, from_session_id, from_role_layer, to_role_layer, payload_json, state)
     VALUES ('h-other', ?, ?, 'pm2', 'executor', '{"goal":"别人的"}', 'pending')`,
    [OTHER_USER_ID, SESSION_ID],
  );
});

afterAll(async () => {
  await app.close();
  await dbModule.closeDb();
});

function authHeaders(userId = USER_ID): { authorization: string } {
  return {
    authorization: `Bearer ${app.jwt.sign({ sub: userId, email: `${userId}@example.com` })}`,
  };
}

describe('GET /tasks/pool', () => {
  it('返回当前用户的任务池与来源计数', async () => {
    const response = await app.inject({
      headers: authHeaders(),
      method: 'GET',
      url: '/tasks/pool',
    });
    expect(response.statusCode).toBe(200);
    const body = response.json<{
      counts: Record<string, number>;
      items: Array<{ id: string; title: string }>;
      nextCursor: string | null;
      ok: boolean;
    }>();
    expect(body.ok).toBe(true);
    expect(body.items.map((item) => item.id)).toEqual(['h-route']);
    expect(body.items[0]?.title).toBe('路由任务池');
    expect(body.counts).toEqual({ dispatch: 0, handoff: 1, subagent: 0 });
  });

  it('支持 kind / status 过滤；非法游标返回 400', async () => {
    const filtered = await app.inject({
      headers: authHeaders(),
      method: 'GET',
      url: '/tasks/pool?kind=dispatch',
    });
    expect(filtered.statusCode).toBe(200);
    expect(filtered.json<{ items: unknown[] }>().items).toEqual([]);

    const badCursor = await app.inject({
      headers: authHeaders(),
      method: 'GET',
      url: '/tasks/pool?cursor=not-a-cursor!!',
    });
    expect(badCursor.statusCode).toBe(400);
  });

  it('未认证返回 401', async () => {
    const response = await app.inject({ method: 'GET', url: '/tasks/pool' });
    expect(response.statusCode).toBe(401);
  });
});
