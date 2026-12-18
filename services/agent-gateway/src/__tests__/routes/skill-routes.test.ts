import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as ErrorHandlerModule from '../../infra/error-handler.js';
import type * as RequestWorkflowModule from '../../runtime/request-workflow.js';
import type * as SkillRoutesModule from '../../routes/skill.js';
import type * as ComposerQueueStoreModule from '../../session/composer-queue-store.js';
import type * as MessageAdapterModule from '../../message/message-v2-adapter.js';

vi.mock('../../session/composer-queue-auto-run.js', () => ({
  scheduleComposerQueueAutoRun: vi.fn(),
}));

const execFileAsync = promisify(execFile);
const dataDir = mkdtempSync(join(tmpdir(), 'openawork-skill-routes-'));
const SCRIPT_PATH = fileURLToPath(
  new URL('../../../../../skills/openawork/scripts/openawork.mjs', import.meta.url),
);
const CLI_TOKEN = 'skill-test-cli-token';

process.env['AI_API_BASE_URL'] = '';
process.env['AI_API_KEY'] = '';
process.env['AI_DEFAULT_MODEL'] = '';
process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'skill-test-secret-1234567890';
process.env['OPENAWORK_APP_VERSION'] = '1.2.3-test';
process.env['OPENAWORK_DATA_DIR'] = dataDir;
process.env['OPENAWORK_CLI_API_KEY'] = CLI_TOKEN;
process.env['OPENAWORK_CLI_USER_EMAIL'] = 'skill@example.com';

const USER_ID = 'u-skill';
const OTHER_USER_ID = 'u-skill-other';
const SESSION_ID = 'sess-skill';
const OTHER_SESSION_ID = 'sess-skill-other';

let dbModule: typeof DbModule;
let registerErrorHandler: typeof ErrorHandlerModule.registerErrorHandler;
let registerSkillRoutes: typeof SkillRoutesModule.registerSkillRoutes;
let requestWorkflowPlugin: typeof RequestWorkflowModule.default;
let queueStore: typeof ComposerQueueStoreModule;
let messageAdapter: typeof MessageAdapterModule;
let app: FastifyInstance;

function cliHeaders(token = CLI_TOKEN): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
  registerErrorHandler = (await import('../../infra/error-handler.js')).registerErrorHandler;
  registerSkillRoutes = (await import('../../routes/skill.js')).registerSkillRoutes;
  requestWorkflowPlugin = (await import('../../runtime/request-workflow.js')).default;
  queueStore = await import('../../session/composer-queue-store.js');
  messageAdapter = await import('../../message/message-v2-adapter.js');
  app = Fastify();
  await app.register(requestWorkflowPlugin);
  registerErrorHandler(app);
  await app.register(registerSkillRoutes);
  await app.ready();
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM session_composer_queue');
  dbModule.sqliteRun('DELETE FROM handoff_records');
  dbModule.sqliteRun('DELETE FROM sessions');
  dbModule.sqliteRun('DELETE FROM users');
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    'skill@example.com',
  ]);
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    OTHER_USER_ID,
    'other@example.com',
  ]);
  dbModule.sqliteRun(
    `INSERT INTO sessions (id, user_id, title, metadata_json, state_status, updated_at)
     VALUES (?, ?, '技能会话', ?, 'idle', '2026-12-15 10:00:00')`,
    [SESSION_ID, USER_ID, JSON.stringify({ workingDirectory: '/ws/app' })],
  );
  dbModule.sqliteRun(
    `INSERT INTO sessions (id, user_id, title, metadata_json, state_status, updated_at)
     VALUES (?, ?, '别人的会话', '{}', 'idle', '2026-12-15 10:00:01')`,
    [OTHER_SESSION_ID, OTHER_USER_ID],
  );
});

afterAll(async () => {
  await app.close();
  await dbModule.closeDb();
});

describe('skill routes auth/status', () => {
  it('status 返回能力与归属；缺省/错误 token 被拒', async () => {
    const ok = await app.inject({
      headers: cliHeaders(),
      method: 'GET',
      url: '/skill/status',
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({
      ok: true,
      auth: 'cli_api_key',
      gateway: { ownerUserId: USER_ID, version: '1.2.3-test' },
    });
    expect(ok.json<{ capabilities: string[] }>().capabilities).toEqual([
      'status',
      'sessions',
      'tasks',
      'read',
      'send',
      'attach',
    ]);

    const missing = await app.inject({ method: 'GET', url: '/skill/status' });
    expect(missing.statusCode).toBe(401);
    expect(missing.json()).toMatchObject({ data: { code: 'unauthorized' } });

    const wrong = await app.inject({
      headers: cliHeaders('wrong'),
      method: 'GET',
      url: '/skill/status',
    });
    expect(wrong.statusCode).toBe(401);
  });
});

describe('skill sessions/tasks read', () => {
  it('sessions 分页、read 包含消息摘要，跨用户会话 404', async () => {
    dbModule.sqliteRun(
      `INSERT INTO sessions (id, user_id, title, metadata_json, state_status, updated_at)
       VALUES ('sess-skill-2', ?, '第二个会话', '{}', 'idle', '2026-12-15 10:00:02')`,
      [USER_ID],
    );
    const page1 = await app.inject({
      headers: cliHeaders(),
      method: 'GET',
      url: '/skill/sessions?limit=1',
    });
    expect(page1.statusCode).toBe(200);
    const page1Body = page1.json<{
      sessions: Array<{ id: string }>;
      nextCursor: string | null;
    }>();
    expect(page1Body.sessions).toHaveLength(1);
    expect(page1Body.sessions[0]?.id).toBe('sess-skill-2');
    expect(page1Body.nextCursor).toBeTruthy();

    const page2 = await app.inject({
      headers: cliHeaders(),
      method: 'GET',
      url: `/skill/sessions?limit=1&cursor=${encodeURIComponent(page1Body.nextCursor ?? '')}`,
    });
    expect(page2.statusCode).toBe(200);
    expect(page2.json<{ sessions: Array<{ id: string }> }>().sessions[0]?.id).toBe(SESSION_ID);

    const badCursor = await app.inject({
      headers: cliHeaders(),
      method: 'GET',
      url: '/skill/sessions?cursor=bad',
    });
    expect(badCursor.statusCode).toBe(400);

    messageAdapter.appendSessionMessageV2({
      sessionId: SESSION_ID,
      userId: USER_ID,
      role: 'user',
      content: [{ type: 'text', text: '你好，外部 agent' }],
      clientRequestId: 'req-skill-1',
    });
    const read = await app.inject({
      headers: cliHeaders(),
      method: 'GET',
      url: `/skill/sessions/${SESSION_ID}`,
    });
    expect(read.statusCode).toBe(200);
    const readBody = read.json<{
      session: { id: string; hostId: string; workingDirectory: string };
      messages: Array<{ role: string; text: string }>;
    }>();
    expect(readBody.session).toMatchObject({
      id: SESSION_ID,
      hostId: 'local',
      workingDirectory: '/ws/app',
    });
    expect(readBody.messages.some((message) => message.text.includes('外部 agent'))).toBe(true);

    const other = await app.inject({
      headers: cliHeaders(),
      method: 'GET',
      url: `/skill/sessions/${OTHER_SESSION_ID}`,
    });
    expect(other.statusCode).toBe(404);
    expect(other.json()).toMatchObject({ data: { code: 'session_not_found' } });
  });

  it('tasks 复用任务池 DTO 并按 CLI 归属过滤', async () => {
    dbModule.sqliteRun(
      `INSERT INTO handoff_records
         (id, user_id, from_session_id, from_role_layer, to_role_layer, payload_json, state)
       VALUES ('h-skill', ?, ?, 'pm2', 'executor', '{"goal":"技能任务"}', 'running')`,
      [USER_ID, SESSION_ID],
    );
    dbModule.sqliteRun(
      `INSERT INTO handoff_records
         (id, user_id, from_session_id, from_role_layer, to_role_layer, payload_json, state)
       VALUES ('h-other', ?, ?, 'pm2', 'executor', '{"goal":"别人任务"}', 'pending')`,
      [OTHER_USER_ID, SESSION_ID],
    );
    const response = await app.inject({
      headers: cliHeaders(),
      method: 'GET',
      url: '/skill/tasks?kind=handoff',
    });
    expect(response.statusCode).toBe(200);
    const body = response.json<{
      counts: { handoff: number };
      items: Array<{ id: string; title: string }>;
    }>();
    expect(body.items.map((item) => item.id)).toEqual(['h-skill']);
    expect(body.counts.handoff).toBe(1);
  });
});

describe('skill write operations', () => {
  it('send 需要 confirm，确认后入队并幂等', async () => {
    const denied = await app.inject({
      headers: cliHeaders(),
      method: 'POST',
      url: `/skill/sessions/${SESSION_ID}/messages`,
      payload: { text: '请处理这个任务' },
    });
    expect(denied.statusCode).toBe(400);
    expect(denied.json()).toMatchObject({ data: { code: 'confirmation_required' } });

    const accepted = await app.inject({
      headers: cliHeaders(),
      method: 'POST',
      url: `/skill/sessions/${SESSION_ID}/messages`,
      payload: { confirm: true, itemId: 'skill-item-1', text: '请处理这个任务' },
    });
    expect(accepted.statusCode).toBe(202);
    expect(accepted.json()).toMatchObject({
      ok: true,
      accepted: true,
      sessionId: SESSION_ID,
      itemId: 'skill-item-1',
      created: true,
    });
    expect(
      queueStore.listComposerQueueItems({ sessionId: SESSION_ID, userId: USER_ID }),
    ).toHaveLength(1);

    const replay = await app.inject({
      headers: cliHeaders(),
      method: 'POST',
      url: `/skill/sessions/${SESSION_ID}/messages`,
      payload: { confirm: true, itemId: 'skill-item-1', text: '请处理这个任务' },
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json<{ created: boolean }>().created).toBe(false);

    const other = await app.inject({
      headers: cliHeaders(),
      method: 'POST',
      url: `/skill/sessions/${OTHER_SESSION_ID}/messages`,
      payload: { confirm: true, text: '越权' },
    });
    expect(other.statusCode).toBe(404);
  });

  it('attach 需要 confirm，确认后落盘并可回读', async () => {
    const content = Buffer.from('attachment body').toString('base64');
    const denied = await app.inject({
      headers: cliHeaders(),
      method: 'POST',
      url: `/skill/sessions/${SESSION_ID}/attach`,
      payload: { contentBase64: content, name: 'note.txt' },
    });
    expect(denied.statusCode).toBe(400);
    expect(denied.json()).toMatchObject({ data: { code: 'confirmation_required' } });

    const uploaded = await app.inject({
      headers: cliHeaders(),
      method: 'POST',
      url: `/skill/sessions/${SESSION_ID}/attach`,
      payload: { confirm: true, contentBase64: content, name: 'note.txt', mimeType: 'text/plain' },
    });
    expect(uploaded.statusCode).toBe(201);
    const body = uploaded.json<{
      artifact: { id: string; name: string; sizeBytes: number; exists: boolean };
    }>();
    expect(body.artifact).toMatchObject({
      name: 'note.txt',
      sizeBytes: Buffer.byteLength('attachment body'),
      exists: true,
    });
    const artifactManager = await import('../../infra/artifact-manager.js');
    const stored = artifactManager.getGatewayArtifactManager().get(body.artifact.id);
    expect(stored?.path).toBeTruthy();
    expect(readFileSync(stored?.path ?? '', 'utf8')).toBe('attachment body');
  });
});

describe('openawork skill 脚本外部调用（SKL-04）', () => {
  it('真实调用 status/sessions/tasks/read，写操作必须 --yes', async () => {
    dbModule.sqliteRun(
      `INSERT INTO handoff_records
         (id, user_id, from_session_id, from_role_layer, to_role_layer, payload_json, state)
       VALUES ('h-script', ?, ?, 'pm2', 'executor', '{"goal":"脚本任务"}', 'running')`,
      [USER_ID, SESSION_ID],
    );
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const env = {
      ...process.env,
      OPENAWORK_GATEWAY_URL: address,
      OPENAWORK_CLI_API_KEY: CLI_TOKEN,
      OPENAWORK_CLI_USER_EMAIL: 'skill@example.com',
    };
    const runScript = async (args: string[]): Promise<string> => {
      const result = await execFileAsync(process.execPath, [SCRIPT_PATH, ...args], {
        encoding: 'utf8',
        env,
      });
      return result.stdout;
    };

    const status = JSON.parse(await runScript(['status'])) as {
      ok: boolean;
      capabilities: string[];
    };
    expect(status.ok).toBe(true);
    expect(status.capabilities).toContain('tasks');

    const sessions = JSON.parse(await runScript(['sessions', '--limit', '5'])) as {
      sessions: Array<{ id: string }>;
    };
    expect(sessions.sessions.some((session) => session.id === SESSION_ID)).toBe(true);

    const tasks = JSON.parse(await runScript(['tasks', '--kind', 'handoff'])) as {
      items: Array<{ id: string }>;
    };
    expect(tasks.items.map((item) => item.id)).toContain('h-script');

    const read = JSON.parse(await runScript(['read', SESSION_ID])) as {
      session: { id: string };
    };
    expect(read.session.id).toBe(SESSION_ID);

    const denied = (await runScript(['send', SESSION_ID, '需要确认的消息']).catch(
      (error: unknown) => error,
    )) as { code?: number; stderr?: string };
    expect(denied.code).toBe(2);
    expect(String(denied.stderr)).toContain('confirmation_required');
    expect(
      queueStore.listComposerQueueItems({ sessionId: SESSION_ID, userId: USER_ID }),
    ).toHaveLength(0);

    const sent = JSON.parse(
      await runScript([
        'send',
        SESSION_ID,
        '需要确认的消息',
        '--yes',
        '--item-id',
        'script-item-1',
      ]),
    ) as { accepted: boolean; itemId: string };
    expect(sent).toMatchObject({ accepted: true, itemId: 'script-item-1' });

    const filePath = join(dataDir, 'skill-attach.txt');
    writeFileSync(filePath, 'from skill script');
    const attached = JSON.parse(await runScript(['attach', SESSION_ID, filePath, '--yes'])) as {
      ok: boolean;
      artifact: { name: string; sizeBytes: number };
    };
    expect(attached.ok).toBe(true);
    expect(attached.artifact).toMatchObject({
      name: 'skill-attach.txt',
      sizeBytes: Buffer.byteLength('from skill script'),
    });
  });
});
