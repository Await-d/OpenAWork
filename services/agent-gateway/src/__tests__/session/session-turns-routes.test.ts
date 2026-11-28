/**
 * `GET /sessions/:sessionId/turns`（轮次台账）的 HTTP 与查询契约。
 *
 * 四条不可退让的线：
 * 1. **只含 user 消息**：assistant / tool 行不参与轮次；
 * 2. **真实轮次号**：`ordinal` 按会话内全部 user 消息编号，翻页时不能从 total 重新开始；
 * 3. **分页是「从新到旧」取、返回「旧到新」**：客户端直接按返回顺序当轮次列表；
 * 4. **归属校验走 404**：会话 id 不可被探测。
 */

import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as AuthModule from '../../infra/auth.js';
import type * as DbModule from '../../infra/db.js';
import type * as ErrorHandlerModule from '../../infra/error-handler.js';
import type * as RequestWorkflowModule from '../../runtime/request-workflow.js';
import type * as SessionTurnRoutesModule from '../../routes/session-turns.js';
import type * as SessionTurnIndexStoreModule from '../../session/session-turn-index-store.js';

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

let authPlugin: typeof AuthModule.default;
let requestWorkflowPlugin: typeof RequestWorkflowModule.default;
let dbModule: typeof DbModule;
let registerErrorHandler: typeof ErrorHandlerModule.registerErrorHandler;
let registerSessionTurnRoutes: typeof SessionTurnRoutesModule.registerSessionTurnRoutes;
let listSessionTurnSummaries: typeof SessionTurnIndexStoreModule.listSessionTurnSummaries;

const USER_ID = 'u-session-turns-route';
const OTHER_USER_ID = 'u-session-turns-route-other';
const SESSION_ID = 'sess-session-turns-route';
const OTHER_SESSION_ID = 'sess-session-turns-route-other';

let app: FastifyInstance;
let seq = 0;

async function buildApp(): Promise<FastifyInstance> {
  const instance = Fastify();
  await instance.register(requestWorkflowPlugin);
  await instance.register(authPlugin);
  registerErrorHandler(instance);
  await instance.register(registerSessionTurnRoutes);
  await instance.ready();
  return instance;
}

function authHeaders(userId = USER_ID): { authorization: string } {
  return {
    authorization: `Bearer ${app.jwt.sign({ sub: userId, email: `${userId}@example.com` })}`,
  };
}

interface TurnsBody {
  ok: boolean;
  turns: Array<{ messageId: string; ordinal: number; preview: string; createdAt: number }>;
  total: number;
  more: boolean;
  cursor?: string;
}

/** 插入一条消息；`role` 为 user 时才带 text part。 */
function insertMessage(input: {
  id: string;
  role?: 'user' | 'assistant';
  text?: string;
  createdAt: number;
  sessionId?: string;
}): void {
  const sessionId = input.sessionId ?? SESSION_ID;
  const role = input.role ?? 'user';
  seq += 1;
  dbModule.sqliteRun(
    `INSERT INTO message_v2 (id, session_id, user_id, time_created, role, data, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))`,
    [
      input.id,
      sessionId,
      USER_ID,
      input.createdAt,
      role,
      JSON.stringify({ role, time: { created: input.createdAt } }),
    ],
  );
  if (input.text !== undefined) {
    dbModule.sqliteRun(
      `INSERT INTO part_v2 (id, message_id, session_id, user_id, time_created, data, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))`,
      [
        `part-${input.id}-${seq}`,
        input.id,
        sessionId,
        USER_ID,
        input.createdAt,
        JSON.stringify({ type: 'text', text: input.text }),
      ],
    );
  }
}

async function listTurns(
  query = '',
  sessionId = SESSION_ID,
  userId = USER_ID,
): Promise<{ statusCode: number; body: TurnsBody }> {
  const response = await app.inject({
    headers: authHeaders(userId),
    method: 'GET',
    url: `/sessions/${sessionId}/turns${query}`,
  });
  return { statusCode: response.statusCode, body: response.json<TurnsBody>() };
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
  authPlugin = (await import('../../infra/auth.js')).default;
  requestWorkflowPlugin = (await import('../../runtime/request-workflow.js')).default;
  registerErrorHandler = (await import('../../infra/error-handler.js')).registerErrorHandler;
  listSessionTurnSummaries = (await import('../../session/session-turn-index-store.js'))
    .listSessionTurnSummaries;
  registerSessionTurnRoutes = (await import('../../routes/session-turns.js'))
    .registerSessionTurnRoutes;
  app = await buildApp();
});

beforeEach(() => {
  seq = 0;
  dbModule.sqliteRun('DELETE FROM part_v2', []);
  dbModule.sqliteRun('DELETE FROM message_v2', []);
  dbModule.sqliteRun('DELETE FROM sessions', []);
  dbModule.sqliteRun('DELETE FROM users', []);
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    'turns-owner@example.com',
  ]);
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    OTHER_USER_ID,
    'turns-other@example.com',
  ]);
  dbModule.sqliteRun('INSERT INTO sessions (id, user_id) VALUES (?, ?)', [SESSION_ID, USER_ID]);
  dbModule.sqliteRun('INSERT INTO sessions (id, user_id) VALUES (?, ?)', [
    OTHER_SESSION_ID,
    USER_ID,
  ]);
});

afterAll(async () => {
  await app.close();
  await dbModule.closeDb();
});

describe('轮次台账路由', () => {
  it('只返回 user 消息，按旧 → 新，ordinal 是真实轮次号', async () => {
    insertMessage({ id: 'm1', text: '第一问', createdAt: 1000 });
    insertMessage({ id: 'a1', role: 'assistant', createdAt: 1100 });
    insertMessage({ id: 'm2', text: '第二问', createdAt: 2000 });

    const { statusCode, body } = await listTurns();

    expect(statusCode).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.total).toBe(2);
    expect(body.more).toBe(false);
    expect(body.turns.map((turn) => turn.messageId)).toEqual(['m1', 'm2']);
    expect(body.turns.map((turn) => turn.ordinal)).toEqual([1, 2]);
    expect(body.turns.map((turn) => turn.preview)).toEqual(['第一问', '第二问']);
  });

  it('纯附件提问（无 text part）的摘要为空字符串，由客户端补占位', async () => {
    insertMessage({ id: 'm-attachment', createdAt: 1000 });

    const { body } = await listTurns();

    expect(body.turns).toHaveLength(1);
    expect(body.turns[0]?.preview).toBe('');
  });

  it('分页：每页 ordinal 连续且游标不重叠', async () => {
    for (let index = 1; index <= 5; index += 1) {
      insertMessage({ id: `m${index}`, text: `第 ${index} 问`, createdAt: index * 1000 });
    }

    const first = await listTurns('?limit=2');
    expect(first.body.total).toBe(5);
    expect(first.body.more).toBe(true);
    expect(first.body.turns.map((turn) => turn.ordinal)).toEqual([4, 5]);
    expect(first.body.cursor).toBeTruthy();

    const second = await listTurns(
      `?limit=2&before=${encodeURIComponent(first.body.cursor ?? '')}`,
    );
    expect(second.body.turns.map((turn) => turn.ordinal)).toEqual([2, 3]);
    expect(second.body.more).toBe(true);

    const third = await listTurns(
      `?limit=2&before=${encodeURIComponent(second.body.cursor ?? '')}`,
    );
    expect(third.body.turns.map((turn) => turn.ordinal)).toEqual([1]);
    expect(third.body.more).toBe(false);
  });

  it('多段 text part 会拼接成一条摘要', async () => {
    insertMessage({ id: 'm-multi', text: '第一段', createdAt: 1000 });
    dbModule.sqliteRun(
      `INSERT INTO part_v2 (id, message_id, session_id, user_id, time_created, data, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))`,
      [
        'part-m-multi-extra',
        'm-multi',
        SESSION_ID,
        USER_ID,
        1000,
        JSON.stringify({ type: 'text', text: '第二段' }),
      ],
    );

    const { body } = await listTurns();

    expect(body.turns[0]?.preview).toBe('第一段 第二段');
  });

  it('未拥有会话一律 404（不暴露会话是否存在）', async () => {
    const { statusCode } = await listTurns('', SESSION_ID, OTHER_USER_ID);
    expect(statusCode).toBe(404);
  });

  it('同一用户的其他会话互相隔离', async () => {
    insertMessage({ id: 'm-own', text: '本体', createdAt: 1000 });
    insertMessage({
      id: 'm-other',
      text: '别的会话',
      createdAt: 1000,
      sessionId: OTHER_SESSION_ID,
    });

    const own = await listTurns('', SESSION_ID);
    const other = await listTurns('', OTHER_SESSION_ID);

    expect(own.body.turns.map((turn) => turn.messageId)).toEqual(['m-own']);
    expect(other.body.turns.map((turn) => turn.messageId)).toEqual(['m-other']);
  });

  it('store：会话为空时返回空页而不是抛错', () => {
    expect(listSessionTurnSummaries({ sessionId: SESSION_ID, userId: USER_ID, limit: 10 })).toEqual(
      { turns: [], total: 0, more: false },
    );
  });
});
