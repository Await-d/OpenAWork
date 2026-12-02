/**
 * `GET /sessions/:sessionId/recovery` 的子会话消息预算（`childTurnLimit`）。
 *
 * 背景（现场实测）：一个 22 个子代理的会话，`messageLimit=10` 已经把主会话收敛到
 * 10 轮 / 212 条 / 1.25 MiB，但响应体仍有 **25.59 MiB** —— 其中 **24.18 MiB（94.5%）**
 * 是 22 个子会话各自的完整转录。而 chat 页对这些子会话只读 `title` / `state_status` /
 * 时间 / 消息条数（`buildSubAgentRunItems`、`buildTaskToolRuntimeLookup`），一个字节的
 * 正文都不消费；公网单次 `/recovery` 因此要 8.5 秒（gzip 后仍有 4.15 MiB）。
 *
 * 契约：
 * - **不传** `childTurnLimit` → 跟随 `messageLimit`（改动前行为，旧客户端不受影响）
 * - `0` → 只回元数据：`messages: []` + `messageCount`（真实条数由 SQL COUNT 给出，
 *   UI 不能靠 `messages.length`，那时恒为 0）
 * - `N` → 每子会话最近 N **轮**（与 `messageLimit` 同口径）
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
import type * as SessionsRoutesModule from '../../routes/sessions.js';

const workspaceRoot = mkdtempSync(join(tmpdir(), 'openawork-recovery-child-ws-'));
const dataDir = mkdtempSync(join(tmpdir(), 'openawork-recovery-child-data-'));
const SESSION_ID = 'sess-recovery-child';
const CHILD_ID = 'sess-recovery-child-a';
const USER_ID = 'u-recovery-child';

process.env['AI_API_BASE_URL'] = '';
process.env['AI_API_KEY'] = '';
process.env['AI_DEFAULT_MODEL'] = '';
process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'recovery-child-turn-test-secret-1234567890';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';
process.env['OPENAWORK_DATA_DIR'] = dataDir;
process.env['WORKSPACE_ACCESS_MODE'] = 'restricted';
process.env['WORKSPACE_ROOT'] = workspaceRoot;

let dbModule: typeof DbModule;
let adapter: typeof MessageV2AdapterModule;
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
  return `Bearer ${app.jwt.sign({ sub: USER_ID, email: 'recovery-child@example.com' })}`;
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  adapter = await import('../../message/message-v2-adapter.js');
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
  dbModule.sqliteRun('DELETE FROM session_snapshots');
  dbModule.sqliteRun('DELETE FROM session_file_diffs');
  dbModule.sqliteRun('DELETE FROM part_v2');
  dbModule.sqliteRun('DELETE FROM message_v2');
  dbModule.sqliteRun('DELETE FROM session_messages');
  dbModule.sqliteRun('DELETE FROM sessions');
  dbModule.sqliteRun('DELETE FROM users');
  dbModule.sqliteRun(
    "INSERT INTO users (id, email, password_hash) VALUES (?, 'recovery-child@example.com', 'x')",
    [USER_ID],
  );
  dbModule.sqliteRun(
    `INSERT INTO sessions (id, user_id, title, metadata_json, state_status)
     VALUES (?, ?, '主会话', '{}', 'idle')`,
    [SESSION_ID, USER_ID],
  );
  // 子会话的父关联只认 metadata.parentSessionId 或 team_parent_session_id 列。
  dbModule.sqliteRun(
    `INSERT INTO sessions (id, user_id, title, metadata_json, state_status)
     VALUES (?, ?, '子代理会话', ?, 'idle')`,
    [CHILD_ID, USER_ID, JSON.stringify({ parentSessionId: SESSION_ID })],
  );
});

/** 给子会话塞 3 轮问答（每轮 user + assistant），共 6 条消息。 */
function seedChildTurns(): void {
  for (let turn = 1; turn <= 3; turn += 1) {
    adapter.appendSessionMessageV2({
      sessionId: CHILD_ID,
      userId: USER_ID,
      role: 'user',
      clientRequestId: `child-req-${turn}`,
      createdAt: turn * 10,
      content: [{ type: 'text', text: `子提问${turn}` }],
    });
    adapter.appendSessionMessageV2({
      sessionId: CHILD_ID,
      userId: USER_ID,
      role: 'assistant',
      clientRequestId: `child-req-${turn}`,
      createdAt: turn * 10 + 1,
      content: [{ type: 'text', text: `子回答${turn}` }],
    });
  }
}

interface ChildRecoveryBody {
  recovery: {
    children: Array<{
      id: string;
      messageCount?: number;
      messages: Array<{ content: Array<{ text?: string; type: string }> }>;
    }>;
    session: {
      id: string;
      messages: Array<{ content: Array<{ text?: string; type: string }> }>;
    };
  };
}

async function getRecovery(query: string): Promise<ChildRecoveryBody> {
  const app = await buildApp();
  try {
    const response = await app.inject({
      method: 'GET',
      url: `/sessions/${SESSION_ID}/recovery${query}`,
      headers: { authorization: bearer(app) },
    });
    expect(response.statusCode).toBe(200);
    return response.json() as ChildRecoveryBody;
  } finally {
    await app.close();
  }
}

function childTexts(body: ChildRecoveryBody): string[][] {
  const child = body.recovery.children.find((candidate) => candidate.id === CHILD_ID);
  expect(child).toBeDefined();
  return (child?.messages ?? []).map((message) =>
    message.content.flatMap((part) => (part.type === 'text' && part.text ? [part.text] : [])),
  );
}

describe('GET /sessions/:sessionId/recovery — childTurnLimit', () => {
  it('不传 childTurnLimit 时子会话跟随 messageLimit（改动前行为不变）', async () => {
    seedChildTurns();

    const body = await getRecovery('?messageLimit=10');

    // 3 轮全在 messageLimit=10 的窗口内 → 6 条消息全部返回。
    expect(childTexts(body)).toEqual([
      ['子提问1'],
      ['子回答1'],
      ['子提问2'],
      ['子回答2'],
      ['子提问3'],
      ['子回答3'],
    ]);
    const child = body.recovery.children.find((candidate) => candidate.id === CHILD_ID);
    // 条数字段在所有模式下都返回（chat 侧改读它，不再依赖 messages.length）。
    expect(child?.messageCount).toBe(6);
  });

  it('childTurnLimit=0 时子会话只回元数据，messageCount 仍给出真实条数', async () => {
    seedChildTurns();

    const body = await getRecovery('?messageLimit=10&childTurnLimit=0');

    const child = body.recovery.children.find((candidate) => candidate.id === CHILD_ID);
    expect(child).toBeDefined();
    expect(child?.messages).toEqual([]);
    // 关键：UI 依赖这个数字，「0 条消息」会让子代理卡片显示成刚创建。
    expect(child?.messageCount).toBe(6);
  });

  it('childTurnLimit=N 时每子会话只回最近 N 轮', async () => {
    seedChildTurns();

    const body = await getRecovery('?messageLimit=10&childTurnLimit=1');

    expect(childTexts(body)).toEqual([['子提问3'], ['子回答3']]);
    const child = body.recovery.children.find((candidate) => candidate.id === CHILD_ID);
    // messageCount 报的是**总数**，不随窗口收缩 —— 它表达「这个子会话做了多少事」。
    expect(child?.messageCount).toBe(6);
  });

  it('子会话消息与主会话同口径瘦身（超长 tool 输出被裁剪）', async () => {
    // 30000 字符的 tool 输出：slim 的单字段上限是 8000 字符，未瘦身时会原样返回。
    const hugeOutput = 'x'.repeat(30000);
    adapter.appendSessionMessageV2({
      sessionId: CHILD_ID,
      userId: USER_ID,
      role: 'assistant',
      clientRequestId: 'child-tool-req',
      createdAt: 1,
      content: [
        {
          type: 'tool_result',
          toolCallId: 'call-1',
          toolName: 'bash',
          output: hugeOutput,
          isError: false,
        },
      ],
    });

    const body = await getRecovery('?messageLimit=10&childTurnLimit=5');
    const child = body.recovery.children.find((candidate) => candidate.id === CHILD_ID);
    const toolPart = child?.messages
      .flatMap((message) => message.content)
      .find((part) => part.type === 'tool_result') as { output?: unknown } | undefined;
    expect(toolPart).toBeDefined();
    const serialized = JSON.stringify(toolPart?.output ?? '');
    // 裁剪后必然短于原始 30000 字符（含截断标记）。
    expect(serialized.length).toBeLessThan(hugeOutput.length);
  });

  it('主会话消息不受 childTurnLimit 影响', async () => {
    seedChildTurns();
    adapter.appendSessionMessageV2({
      sessionId: SESSION_ID,
      userId: USER_ID,
      role: 'user',
      clientRequestId: 'main-req-1',
      createdAt: 1,
      content: [{ type: 'text', text: '主提问' }],
    });

    const body = await getRecovery('?messageLimit=10&childTurnLimit=0');

    // 主会话的转录是「这一页要显示的东西」，绝不因为子会话预算而变空。
    expect(body.recovery.session.id).toBe(SESSION_ID);
    expect(body.recovery.session.messages).toHaveLength(1);
    expect(body.recovery.session.messages[0]?.content[0]?.text).toBe('主提问');
  });
});
