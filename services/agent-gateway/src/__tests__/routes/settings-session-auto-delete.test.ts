import Fastify, { type FastifyInstance } from 'fastify';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as DbModule from '../../infra/db.js';

let db: typeof DbModule;
let app: FastifyInstance;
let directory: string;
const adminEmail = 'admin@openAwork.local';

beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), 'session-auto-delete-routes-'));
  process.env['OPENAWORK_DATABASE_PATH'] = join(directory, 'test.sqlite');
  process.env['JWT_SECRET'] = 'session-auto-delete-routes-test-secret-at-least-32-chars';
  delete process.env['ADMIN_EMAIL'];
  delete process.env['OPENAWORK_SESSION_AUTO_DELETE_IDLE_DAYS'];
  delete process.env['OPENAWORK_DISABLE_SESSION_AUTO_DELETE'];
  db = await import('../../infra/db.js');
  await db.connectDb();
  await db.migrate();
  app = Fastify();
  const { registerErrorHandler } = await import('../../infra/error-handler.js');
  registerErrorHandler(app);
  await app.register((await import('../../runtime/request-workflow.js')).default);
  await app.register((await import('../../infra/auth.js')).default);
  await app.register(
    (await import('../../routes/settings-session-auto-delete.js'))
      .registerSettingsSessionAutoDeleteRoutes,
  );
  await app.ready();
});

beforeEach(() => {
  db.sqliteRun('DELETE FROM session_auto_delete_settings');
  db.sqliteRun('INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, ?, ?)', [
    'admin',
    adminEmail,
    'x',
  ]);
  db.sqliteRun('INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, ?, ?)', [
    'member',
    'member@test.local',
    'x',
  ]);
});

afterAll(async () => {
  await app?.close();
  await db?.closeDb();
  rmSync(directory, { recursive: true, force: true });
});

function headers(sub = 'admin', email = adminEmail) {
  return { authorization: `Bearer ${app.jwt.sign({ sub, email })}` };
}

describe('POST /settings/session-auto-delete/run', () => {
  it('带 application/json 头但无请求体时仍进入业务处理（不被空 JSON 体拦截）', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/settings/session-auto-delete/run',
      headers: { ...headers(), 'content-type': 'application/json' },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: '请先保存并启用会话自动清理，再执行。' });
  });

  it('不带 Content-Type 的无体请求同样进入业务处理', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/settings/session-auto-delete/run',
      headers: headers(),
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: '请先保存并启用会话自动清理，再执行。' });
  });

  it('非管理员仍被拒绝（空 JSON 体容错不绕过权限）', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/settings/session-auto-delete/run',
      headers: { ...headers('member', 'member@test.local'), 'content-type': 'application/json' },
    });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ error: '仅管理员可以修改或执行会话自动清理。' });
  });
});
