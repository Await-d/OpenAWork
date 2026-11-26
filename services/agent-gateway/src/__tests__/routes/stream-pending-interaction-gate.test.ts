import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as RuntimeModule from '../../routes/stream-runtime.js';
import type { runModelRound } from '../../routes/stream-model-round.js';

/**
 * 「待交互未消解时不得开新轮」的回归。
 *
 * 修复前的现场（会话 c5e4aedd，2026-11-25）：
 *   04:19:17.764 `question_asked` → 04:19:17.775 `done: tool_permission`（暂停本身生效）
 *   04:19:26.653 用户发新消息 → 新请求直接开跑，模型 reasoning 里写着
 *                「刚才的 AskUserQuestion 没有得到回答，用户直接说『修复』」
 *   06:07:12     两小时前的旧提问才被回答，陈旧的 tool_result 被追加到会话末尾
 *
 * 用户看到的就是「提问卡还挂着（界面说在等我回答），助手已经继续往下执行」。
 * 这里锁住那条不变量：**未回答 = 不执行**，且拒绝时不写用户消息。
 */

const mocks = vi.hoisted(() => ({
  modelRound: vi.fn<typeof runModelRound>(),
}));

vi.mock('../../routes/stream-model-round.js', () => ({
  runModelRound: mocks.modelRound,
  MAX_CONTINUATION_ROUNDS: 10,
}));

// 能力目录与团队入站调度不属于本门禁，避免扫描安装资源或启动后台任务。
vi.mock('../../routes/capabilities.js', () => ({
  buildCapabilityContext: () => null,
}));
vi.mock('../../handoff/workflow/inbound-delivery-dispatcher.js', () => ({
  dispatchInboundDeliveries: vi.fn(async () => undefined),
}));

let db: typeof DbModule;
let runtime: typeof RuntimeModule;

const USER_ID = 'pending-interaction-gate-user';
const SESSION_ID = 'pending-interaction-gate-session';
const NEW_TURN_REQUEST_ID = 'pending-interaction-gate-new-turn';

function insertPendingQuestion(): void {
  db.sqliteRun(
    `INSERT INTO question_requests
       (id, session_id, user_id, tool_name, title, questions_json, answer_json,
        request_payload_json, status)
     VALUES ('pending-question', ?, ?, 'question', '下一步', ?, NULL, NULL, 'pending')`,
    [
      SESSION_ID,
      USER_ID,
      JSON.stringify([{ question: '先做哪一项？', options: [{ label: 'A' }, { label: 'B' }] }]),
    ],
  );
}

function insertPendingPermission(): void {
  db.sqliteRun(
    `INSERT INTO permission_requests
       (id, session_id, tool_name, scope, reason, risk_level, status, request_payload_json)
     VALUES ('pending-permission', ?, 'bash', '*', '需要批准', 'medium', 'pending', NULL)`,
    [SESSION_ID],
  );
}

function countNewTurnUserMessages(): number {
  return (
    db.sqliteGet<{ count: number }>(
      'SELECT COUNT(*) AS count FROM session_messages WHERE session_id = ? AND client_request_id = ?',
      [SESSION_ID, NEW_TURN_REQUEST_ID],
    )?.count ?? 0
  );
}

function readState(): string | undefined {
  return db.sqliteGet<{ state_status: string }>('SELECT state_status FROM sessions WHERE id = ?', [
    SESSION_ID,
  ])?.state_status;
}

async function runNewUserTurn() {
  return runtime.runSessionInBackground({
    requestData: {
      clientRequestId: NEW_TURN_REQUEST_ID,
      message: '先回答我的问题再继续',
    },
    sessionId: SESSION_ID,
    userId: USER_ID,
  });
}

beforeAll(async () => {
  vi.stubEnv('DATABASE_URL', ':memory:');
  vi.stubEnv('OPENAWORK_DATABASE_PATH', ':memory:');
  vi.stubEnv('OPENAWORK_ENABLE_SESSION_MEMORY_EXTRACTION', '0');
  db = await import('../../infra/db.js');
  await db.connectDb();
  await db.migrate();
  runtime = await import('../../routes/stream-runtime.js');
}, 60_000);

afterAll(async () => {
  await db.closeDb();
});

beforeEach(() => {
  vi.restoreAllMocks();
  void mocks.modelRound.mockReset().mockResolvedValue({
    overflow: false,
    shouldContinue: false,
    shouldStop: true,
    stopReason: 'end_turn',
    statusCode: 200,
    state: {
      assistantThinkingBlocks: [],
      assistantText: '已继续',
      toolCalls: new Map(),
      contentSegments: [],
    },
  });
  db.sqliteRun('DELETE FROM question_requests WHERE session_id = ?', [SESSION_ID]);
  db.sqliteRun('DELETE FROM permission_requests WHERE session_id = ?', [SESSION_ID]);
  db.sqliteRun('DELETE FROM session_messages WHERE session_id = ?', [SESSION_ID]);
  db.sqliteRun('DELETE FROM sessions WHERE id = ?', [SESSION_ID]);
  db.sqliteRun('DELETE FROM users WHERE id = ?', [USER_ID]);
  db.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'test-hash')", [
    USER_ID,
    `${USER_ID}@example.com`,
  ]);
  db.sqliteRun(
    `INSERT INTO sessions (id, user_id, title, metadata_json, state_status)
     VALUES (?, ?, '待交互门禁回归', '{}', 'paused')`,
    [SESSION_ID, USER_ID],
  );
  db.sqliteRun("INSERT INTO user_settings (user_id, key, value) VALUES (?, 'providers', ?)", [
    USER_ID,
    JSON.stringify([
      {
        id: 'openai',
        type: 'openai',
        name: '离线测试',
        enabled: true,
        baseUrl: 'https://unit-test.invalid/v1',
        apiKey: 'test-key',
        upstreamProtocol: 'chat_completions',
        defaultModels: [{ id: 'gpt-4o', label: 'GPT-4o', enabled: true }],
      },
    ]),
  ]);
});

describe('待交互未消解时拒绝开新轮', () => {
  it('挂着待回答提问时，新用户轮被拒绝且不写用户消息', async () => {
    insertPendingQuestion();

    const result = await runNewUserTurn();

    expect(result.statusCode).toBe(409);
    expect(result.stopReason).toBe('tool_permission');
    // 模型绝不能被执行：这才是「等用户回答」的实际含义。
    expect(mocks.modelRound).not.toHaveBeenCalled();
    // 用户消息也不能先落库——落库就变成「说过了但没跑」，刷新后同样误导。
    expect(countNewTurnUserMessages()).toBe(0);
    // 会话保持在 paused，前端据此继续显示提问面板。
    expect(readState()).toBe('paused');
  }, 60_000);

  it('挂着待审批权限时同样拒绝', async () => {
    insertPendingPermission();

    const result = await runNewUserTurn();

    expect(result.statusCode).toBe(409);
    expect(result.stopReason).toBe('tool_permission');
    expect(mocks.modelRound).not.toHaveBeenCalled();
    expect(countNewTurnUserMessages()).toBe(0);
    expect(readState()).toBe('paused');
  }, 60_000);

  it('交互全部消解后正常开跑（不得误伤正常轮）', async () => {
    insertPendingQuestion();
    db.sqliteRun("UPDATE question_requests SET status = 'answered' WHERE session_id = ?", [
      SESSION_ID,
    ]);

    const result = await runNewUserTurn();

    expect(result.statusCode).toBe(200);
    expect(mocks.modelRound).toHaveBeenCalledTimes(1);
    expect(countNewTurnUserMessages()).toBe(1);
  }, 60_000);
});
