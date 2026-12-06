import Fastify, { type FastifyInstance } from 'fastify';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as DbModule from '../../infra/db.js';

let db: typeof DbModule;
let app: FastifyInstance;
let directory: string;

beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), 'compaction-settings-'));
  process.env['OPENAWORK_DATABASE_PATH'] = join(directory, 'test.sqlite');
  process.env['JWT_SECRET'] = 'compaction-settings-secret-at-least-32-chars';
  delete process.env['ADMIN_EMAIL'];
  db = await import('../../infra/db.js');
  await db.connectDb();
  await db.migrate();
  app = Fastify();
  const { registerErrorHandler } = await import('../../infra/error-handler.js');
  registerErrorHandler(app);
  await app.register((await import('../../runtime/request-workflow.js')).default);
  await app.register((await import('../../infra/auth.js')).default);
  await app.register(
    (await import('../../routes/settings-model-routes.js')).registerSettingsModelRoutes,
  );
  await app.ready();
});

beforeEach(() => {
  db.sqliteRun("DELETE FROM user_settings WHERE key = 'compaction_policy_v1'");
  db.sqliteRun('INSERT OR REPLACE INTO users (id, email, password_hash) VALUES (?, ?, ?)', [
    'compaction-user',
    'compaction@test.local',
    'x',
  ]);
  db.sqliteRun('INSERT OR REPLACE INTO users (id, email, password_hash) VALUES (?, ?, ?)', [
    'other-user',
    'other-user@test.local',
    'x',
  ]);
});

afterAll(async () => {
  await app?.close();
  await db?.closeDb();
  rmSync(directory, { recursive: true, force: true });
});

function authHeaders(sub = 'compaction-user') {
  return { authorization: `Bearer ${app.jwt.sign({ sub, email: `${sub}@test.local` })}` };
}

describe('会话压缩设置路由', () => {
  it('需要认证并返回默认设置包络', async () => {
    expect((await app.inject({ url: '/settings/compaction' })).statusCode).toBe(401);
    const response = await app.inject({ url: '/settings/compaction', headers: authHeaders() });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      settings: { auto: true, strategy: 'full_replace', prune: true, recentMessagesKept: 6 },
    });
  });

  it('保存百分比余量并按用户身份隔离', async () => {
    const response = await app.inject({
      method: 'PUT',
      url: '/settings/compaction',
      headers: authHeaders(),
      payload: { auto: false, prune: false, recentMessagesKept: 4, buffer: '20%' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      settings: {
        auto: false,
        strategy: 'full_replace',
        prune: false,
        recentMessagesKept: 4,
        buffer: '20%',
      },
    });
    expect(
      (
        await app.inject({ url: '/settings/compaction', headers: authHeaders('other-user') })
      ).json(),
    ).toEqual({
      settings: { auto: true, strategy: 'full_replace', prune: true, recentMessagesKept: 6 },
    });
  });

  it.each([
    { auto: true, prune: true, recentMessagesKept: -1 },
    { auto: true, prune: true, recentMessagesKept: 6, buffer: '100%' },
    { auto: true, prune: true, recentMessagesKept: 6, buffer: 0 },
    { auto: true, prune: true, recentMessagesKept: 6, extra: true },
  ])('拒绝无效设置 %#', async (payload) => {
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: '/settings/compaction',
          headers: authHeaders(),
          payload,
        })
      ).statusCode,
    ).toBe(400);
  });

  it('读取旧 reserved 配置时映射为 buffer，并保持兼容', async () => {
    db.sqliteRun('INSERT INTO user_settings (user_id, key, value) VALUES (?, ?, ?)', [
      'compaction-user',
      'compaction_policy_v1',
      JSON.stringify({ auto: true, reserved: 24000 }),
    ]);
    const response = await app.inject({ url: '/settings/compaction', headers: authHeaders() });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      settings: {
        auto: true,
        strategy: 'full_replace',
        prune: true,
        recentMessagesKept: 6,
        reserved: 24000,
        buffer: 24000,
      },
    });
  });
});
