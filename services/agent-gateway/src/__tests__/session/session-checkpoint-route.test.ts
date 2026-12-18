import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as AuthModule from '../../infra/auth.js';
import type * as DbModule from '../../infra/db.js';
import type * as ErrorHandlerModule from '../../infra/error-handler.js';
import type * as RequestWorkflowModule from '../../runtime/request-workflow.js';
import type * as CheckpointRouteModule from '../../routes/session-checkpoint.js';

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

const USER_ID = 'u-checkpoint-route';
const OTHER_USER_ID = 'u-checkpoint-route-other';
const SESSION_ID = 'sess-checkpoint-route';

interface CheckpointResponse {
  checkpoint: { note: string; phase: string; updatedBy: string } | null;
  ok: boolean;
}

let authPlugin: typeof AuthModule.default;
let requestWorkflowPlugin: typeof RequestWorkflowModule.default;
let dbModule: typeof DbModule;
let registerErrorHandler: typeof ErrorHandlerModule.registerErrorHandler;
let registerSessionCheckpointRoutes: typeof CheckpointRouteModule.registerSessionCheckpointRoutes;
let app: FastifyInstance;

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
  authPlugin = (await import('../../infra/auth.js')).default;
  requestWorkflowPlugin = (await import('../../runtime/request-workflow.js')).default;
  registerErrorHandler = (await import('../../infra/error-handler.js')).registerErrorHandler;
  registerSessionCheckpointRoutes = (await import('../../routes/session-checkpoint.js'))
    .registerSessionCheckpointRoutes;
  app = Fastify();
  await app.register(requestWorkflowPlugin);
  await app.register(authPlugin);
  registerErrorHandler(app);
  await app.register(registerSessionCheckpointRoutes);
  await app.ready();
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM sessions');
  dbModule.sqliteRun('DELETE FROM users');
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    'checkpoint-route@example.com',
  ]);
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    OTHER_USER_ID,
    'checkpoint-route-other@example.com',
  ]);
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

describe('GET /sessions/:sessionId/checkpoint', () => {
  it('返回会话当前 checkpoint', async () => {
    dbModule.sqliteRun(
      'INSERT INTO sessions (id, user_id, title, metadata_json, state_status) VALUES (?, ?, ?, ?, ?)',
      [
        SESSION_ID,
        USER_ID,
        's',
        JSON.stringify({
          checkpoint: {
            note: '卡在鉴权',
            phase: 'blocked',
            updatedAt: 1,
            updatedBy: 'agent',
          },
        }),
        'idle',
      ],
    );

    const response = await app.inject({
      headers: authHeaders(),
      method: 'GET',
      url: `/sessions/${SESSION_ID}/checkpoint`,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json<CheckpointResponse>().checkpoint).toMatchObject({
      note: '卡在鉴权',
      phase: 'blocked',
      updatedBy: 'agent',
    });
  });

  it('未设置 checkpoint 时返回 null', async () => {
    dbModule.sqliteRun(
      'INSERT INTO sessions (id, user_id, title, metadata_json, state_status) VALUES (?, ?, ?, ?, ?)',
      [SESSION_ID, USER_ID, 's', '{}', 'idle'],
    );

    const response = await app.inject({
      headers: authHeaders(),
      method: 'GET',
      url: `/sessions/${SESSION_ID}/checkpoint`,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json<CheckpointResponse>().checkpoint).toBeNull();
  });

  it('未拥有会话返回 404', async () => {
    dbModule.sqliteRun(
      'INSERT INTO sessions (id, user_id, title, metadata_json, state_status) VALUES (?, ?, ?, ?, ?)',
      [SESSION_ID, USER_ID, 's', '{}', 'idle'],
    );

    const response = await app.inject({
      headers: authHeaders(OTHER_USER_ID),
      method: 'GET',
      url: `/sessions/${SESSION_ID}/checkpoint`,
    });
    expect(response.statusCode).toBe(404);
  });

  it('未认证返回 401', async () => {
    const response = await app.inject({
      method: 'GET',
      url: `/sessions/${SESSION_ID}/checkpoint`,
    });
    expect(response.statusCode).toBe(401);
  });
});
