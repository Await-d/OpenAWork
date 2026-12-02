/**
 * `GET /sessions/:sessionId/recovery` 的 `runEventCursor` —— **所有模式**都返回高水位。
 *
 * 背景：`runEventCursor` 曾经只在增量续读（带 `runEventAfterSeq`）时算值，其余分支显式
 * 回 null。但它的语义是「这个活跃 scope 一共产到了哪个 seq」，与「这次是增量还是全量」
 * 无关 —— 多端场景下客户端拿它判断「本端已重建的内容覆盖到哪」，再作为 attach 的排他
 * 游标把「已持有内容」与「待补增量」精确切开。
 *
 * 缺了它只有两种坏选择：从最新 seq 接（另一端起轮时这一端从回复中段开始显示）或从 0
 * 重放（新标签页已经用 recovery 重建过内容，再重放一遍就重复两遍）。因此这里把三种
 * 非增量调用的返回口径都钉死。
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as AuthModule from '../../infra/auth.js';
import type * as DbModule from '../../infra/db.js';
import type * as MessageV2AdapterModule from '../../message/message-v2-adapter.js';
import type * as RequestWorkflowModule from '../../runtime/request-workflow.js';
import type * as SessionRunEventsModule from '../../session/session-run-events.js';
import type * as SessionRuntimeThreadStoreModule from '../../session/session-runtime-thread-store.js';
import type * as SessionsRoutesModule from '../../routes/sessions.js';

const workspaceRoot = mkdtempSync(join(tmpdir(), 'openawork-recovery-cursor-ws-'));
const dataDir = mkdtempSync(join(tmpdir(), 'openawork-recovery-cursor-data-'));
const SESSION_ID = 'sess-recovery-cursor';
const USER_ID = 'u-recovery-cursor';
const ACTIVE_REQUEST_ID = 'req-active';

process.env['AI_API_BASE_URL'] = '';
process.env['AI_API_KEY'] = '';
process.env['AI_DEFAULT_MODEL'] = '';
process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'recovery-cursor-test-secret-1234567890';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';
process.env['OPENAWORK_DATA_DIR'] = dataDir;
process.env['WORKSPACE_ACCESS_MODE'] = 'restricted';
process.env['WORKSPACE_ROOT'] = workspaceRoot;

let dbModule: typeof DbModule;
let adapter: typeof MessageV2AdapterModule;
let runEvents: typeof SessionRunEventsModule;
let threadStore: typeof SessionRuntimeThreadStoreModule;
let authPlugin: typeof AuthModule.default;
let requestWorkflowPlugin: typeof RequestWorkflowModule.default;
let sessionsRoutes: typeof SessionsRoutesModule.sessionsRoutes;

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify();
  const { registerErrorHandler } = await import('../../infra/error-handler.js');
  registerErrorHandler(app);
  await app.register(requestWorkflowPlugin);
  await app.register(authPlugin);
  await app.register(sessionsRoutes);
  await app.ready();
  return app;
}

function bearer(app: FastifyInstance): string {
  return `Bearer ${app.jwt.sign({ sub: USER_ID, email: 'recovery-cursor@example.com' })}`;
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  adapter = await import('../../message/message-v2-adapter.js');
  runEvents = await import('../../session/session-run-events.js');
  threadStore = await import('../../session/session-runtime-thread-store.js');
  authPlugin = (await import('../../infra/auth.js')).default;
  requestWorkflowPlugin = (await import('../../runtime/request-workflow.js')).default;
  sessionsRoutes = (await import('../../routes/sessions.js')).sessionsRoutes;
  await dbModule.connectDb();
  await dbModule.migrate();
});

afterAll(async () => {
  await dbModule.closeDb();
  rmSync(workspaceRoot, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

beforeEach(() => {
  vi.restoreAllMocks();
  dbModule.sqliteRun('DELETE FROM session_run_events');
  dbModule.sqliteRun('DELETE FROM session_runtime_threads');
  dbModule.sqliteRun('DELETE FROM part_v2');
  dbModule.sqliteRun('DELETE FROM message_v2');
  dbModule.sqliteRun('DELETE FROM session_messages');
  dbModule.sqliteRun('DELETE FROM sessions');
  dbModule.sqliteRun('DELETE FROM users');
  dbModule.sqliteRun(
    "INSERT INTO users (id, email, password_hash) VALUES (?, 'recovery-cursor@example.com', 'x')",
    [USER_ID],
  );
  dbModule.sqliteRun(
    `INSERT INTO sessions (id, user_id, title, metadata_json, state_status)
     VALUES (?, ?, '游标会话', '{}', 'idle')`,
    [SESSION_ID, USER_ID],
  );
});

interface RecoveryBody {
  recovery: {
    runEventCursor: number | null;
    session: {
      id: string;
      runEvents: Array<{ delta?: string; eventId?: string; type: string }>;
    };
  };
}

/** 建一个 running 会话：活跃线程 + N 条 delta（走同步落库路径，seq 由 1 起递增）。 */
function seedActiveStreamWithDeltas(count: number): void {
  adapter.appendSessionMessageV2({
    sessionId: SESSION_ID,
    userId: USER_ID,
    role: 'user',
    clientRequestId: ACTIVE_REQUEST_ID,
    createdAt: 1,
    content: [{ type: 'text', text: '提问' }],
  });
  for (let index = 0; index < count; index += 1) {
    runEvents.persistSessionRunEventForRequest(
      SESSION_ID,
      {
        type: 'text_delta',
        delta: `片段${index}`,
        eventId: `evt-${index}`,
        runId: 'run-active',
        occurredAt: 1_000 + index,
      },
      { clientRequestId: ACTIVE_REQUEST_ID },
    );
  }
  threadStore.upsertSessionRuntimeThread({
    clientRequestId: ACTIVE_REQUEST_ID,
    heartbeatAtMs: Date.now(),
    sessionId: SESSION_ID,
    startedAtMs: Date.now(),
    userId: USER_ID,
  });
}

async function getRecovery(query: string): Promise<RecoveryBody> {
  const app = await buildApp();
  try {
    const response = await app.inject({
      method: 'GET',
      url: `/sessions/${SESSION_ID}/recovery${query}`,
      headers: { authorization: bearer(app) },
    });
    expect(response.statusCode).toBe(200);
    return response.json() as RecoveryBody;
  } finally {
    await app.close();
  }
}

describe('GET /sessions/:sessionId/recovery — runEventCursor（非增量模式也返回）', () => {
  it('全量读取（只带 messageLimit）时返回该 scope 的最大 seq', async () => {
    seedActiveStreamWithDeltas(5);

    const body = await getRecovery('?messageLimit=10');

    expect(body.recovery.session.runEvents).toHaveLength(5);
    // 与交付集的最大 seq 一致：同一 tick 内两次同步读，写入方插不进来。
    expect(body.recovery.runEventCursor).toBe(5);
  });

  it('尾部窗口（runEventLimit）同样返回整个 scope 的高水位，而不是交付集的最大 seq', async () => {
    seedActiveStreamWithDeltas(5);

    const body = await getRecovery('?messageLimit=10&runEventLimit=2');

    expect(body.recovery.session.runEvents.map((event) => event.delta)).toEqual(['片段3', '片段4']);
    // 尾部截断只影响交付集；游标描述的是「本轮产到哪」，必须仍是 5。
    expect(body.recovery.runEventCursor).toBe(5);
  });

  it('游标与全量交付集严格对齐：用它作 afterSeq 切开后两侧首尾相接', async () => {
    seedActiveStreamWithDeltas(4);

    const full = await getRecovery('?messageLimit=10');
    const cursor = full.recovery.runEventCursor;
    expect(cursor).toBe(4);

    const increment = await getRecovery(`?messageLimit=10&runEventAfterSeq=${String(cursor)}`);

    // 排他游标：全量集里 seq <= cursor 的部分已由 full 覆盖，增量侧为空。
    expect(increment.recovery.session.runEvents).toEqual([]);
    expect(increment.recovery.runEventCursor).toBeNull();
  });

  it('没有活跃线程时游标为 null（不能回 0，否则客户端会以为「什么都没收到」）', async () => {
    seedActiveStreamWithDeltas(3);
    dbModule.sqliteRun('DELETE FROM session_runtime_threads');

    const body = await getRecovery('?messageLimit=10');

    expect(body.recovery.session.runEvents).toEqual([]);
    expect(body.recovery.runEventCursor).toBeNull();
  });

  it('未启用 turnLimit 时游标保持 null（该分支回的是整会话事件，不属于任何 scope）', async () => {
    seedActiveStreamWithDeltas(3);

    const body = await getRecovery('');

    expect(body.recovery.runEventCursor).toBeNull();
  });

  it('非法 runEventAfterSeq 退回全量，游标仍是该 scope 的高水位', async () => {
    seedActiveStreamWithDeltas(3);

    const body = await getRecovery('?messageLimit=10&runEventAfterSeq=abc');

    expect(body.recovery.session.runEvents).toHaveLength(3);
    expect(body.recovery.runEventCursor).toBe(3);
  });
});
