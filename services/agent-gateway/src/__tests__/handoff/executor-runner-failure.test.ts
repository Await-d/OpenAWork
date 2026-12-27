/**
 * 端到端健壮性加固 · 🔴#1
 *
 * runExecutionLayer（executor/reviewer 层）此前无脑把 stream 标成 completed：
 *   - 只 catch runSessionInBackground 抛出的异常；
 *   - 但 provider 报错（上游 5xx / 模型内部错误）通常**不抛异常**，而是返回
 *     `{ stopReason: 'error', statusCode, errorSummary }`；
 *   - 旧实现把这种"失败"误判成"成功"，setSubstate('completed') + 写成功
 *     result_json，让 handoff 假完成、上层链路继续派发错误产物。
 *
 * 修复后：抛异常 或 stopReason==='error' 都让 runner 抛出，由 watcher 统一走
 * failHandoff（incident + setSubstate('failed') + publish handoff.failed）。
 *
 * 本测试直接通过 createPhaseCAwareRunner 调用 executor runner，mock
 * runSessionInBackground 的两种失败形态，断言 runner 抛错且 substate 不被标
 * 'completed'。
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as HandoffStoreModule from '../../handoff/store/handoff-store.js';
import type * as Pm1RunnerModule from '../../handoff/runner/pm1-runner.js';

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

// stream-runtime 在被测路径里通过动态 import 引入；用 vi.mock 注入可控的
// runSessionInBackground，避免真正发起 LLM 流式请求。
const runSessionInBackgroundMock = vi.fn();
vi.mock('../../routes/stream-runtime.js', () => ({
  runSessionInBackground: (...args: unknown[]) => runSessionInBackgroundMock(...args),
}));

let dbModule: typeof DbModule;
let store: typeof HandoffStoreModule;
let pm1RunnerModule: typeof Pm1RunnerModule;

const USER_ID = 'u-exec-fail';
const PM2_SESSION_ID = 's-exec-fail-pm2';
const EXECUTOR_SESSION_ID = 's-exec-fail-exec';

function seedUser(id: string, email: string): void {
  dbModule.sqliteRun("INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    id,
    email,
  ]);
}

function seedSession(sessionId: string, userId: string, roleLayer: string): void {
  dbModule.sqliteRun(
    `INSERT OR IGNORE INTO sessions (id, user_id, title, metadata_json, role_layer)
     VALUES (?, ?, 'demo', '{}', ?)`,
    [sessionId, userId, roleLayer],
  );
}

function readSubstate(sessionId: string): string | null {
  const row = dbModule.sqliteGet<{ substate: string | null }>(
    `SELECT substate FROM sessions WHERE id = ? LIMIT 1`,
    [sessionId],
  );
  return row?.substate ?? null;
}

function speedUpExecutorRetryDelay(): void {
  const originalSetTimeout = globalThis.setTimeout;
  vi.spyOn(globalThis, 'setTimeout').mockImplementation((handler, timeout, ...args) =>
    originalSetTimeout(handler, timeout === 5_000 ? 0 : timeout, ...args),
  );
}

function attachExecutionEvidence(handoffId: string): void {
  dbModule.sqliteRun('UPDATE handoff_records SET to_session_id = ?, result_json = ? WHERE id = ?', [
    EXECUTOR_SESSION_ID,
    JSON.stringify({
      protocol: 'submit_execution_result',
      status: 'completed',
      summary: '已完成登录接口实现，并补充 JWT 校验。',
      checklist: [
        {
          id: 'check',
          status: 'pass',
          evidence: '运行检查',
          verificationRefs: [{ terminalId: `term-${handoffId}`, command: 'bun test' }],
        },
      ],
    }),
    handoffId,
  ]);
  dbModule.sqliteRun(
    `INSERT INTO session_terminals (terminal_id, session_id, user_id, client_request_id, tool_name, kind, command, cwd, status, exit_code, started_at_ms, ended_at_ms, last_activity_ms) VALUES (?, ?, ?, ?, 'bash', 'foreground', 'bun test', '/workspace', 'exited', 0, 1, 2, 2)`,
    [`term-${handoffId}`, EXECUTOR_SESSION_ID, USER_ID, `handoff:${handoffId}`],
  );
}

function makeExecutorHandoff(): HandoffStoreModule.HandoffRecord {
  // 直接构造一个 toRoleLayer='executor' 的 handoff 记录（claimed/running 态），
  // 让 createPhaseCAwareRunner 走 runExecutionLayer 分支。
  return store.createHandoff({
    userId: USER_ID,
    fromSessionId: PM2_SESSION_ID,
    fromRoleLayer: 'pm2',
    toRoleLayer: 'executor',
    payload: { title: '实现登录接口', context: '需要 JWT', taskProfile: {} },
  });
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
  store = await import('../../handoff/store/handoff-store.js');
  pm1RunnerModule = await import('../../handoff/runner/pm1-runner.js');
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM handoff_records', []);
  dbModule.sqliteRun('DELETE FROM users', []);
  seedUser(USER_ID, 'exec-fail@example.com');
  seedSession(PM2_SESSION_ID, USER_ID, 'pm2');
  seedSession(EXECUTOR_SESSION_ID, USER_ID, 'executor');
  runSessionInBackgroundMock.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

afterAll(async () => {
  await dbModule.closeDb();
});

describe('runExecutionLayer 失败语义（🔴#1）', () => {
  it('即使提交completed协议但只有自报verified，runner不能完成', async () => {
    runSessionInBackgroundMock.mockResolvedValue({ stopReason: 'end_turn', statusCode: 200 });
    const handoff = makeExecutorHandoff();
    dbModule.sqliteRun('UPDATE handoff_records SET result_json = ? WHERE id = ?', [
      JSON.stringify({
        protocol: 'submit_execution_result',
        status: 'completed',
        summary: '已完成',
        checklist: [{ id: 'AC1', status: 'pass', evidence: '通过', verified: true }],
      }),
      handoff.id,
    ]);
    await expect(
      pm1RunnerModule.createPhaseCAwareRunner()({
        handoff,
        toSessionId: EXECUTOR_SESSION_ID,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('可核验执行证据');
    expect(readSubstate(EXECUTOR_SESSION_ID)).not.toBe('completed');
  });

  it('失败重试使用新请求键，不能重放旧回合', async () => {
    runSessionInBackgroundMock.mockResolvedValue({ stopReason: 'end_turn', statusCode: 200 });
    const handoff = makeExecutorHandoff();
    dbModule.sqliteRun('UPDATE handoff_records SET failed_retry_count = 1 WHERE id = ?', [
      handoff.id,
    ]);
    await expect(
      pm1RunnerModule.createPhaseCAwareRunner()({
        handoff,
        toSessionId: EXECUTOR_SESSION_ID,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow();
    expect(runSessionInBackgroundMock).toHaveBeenCalledWith(
      expect.objectContaining({
        requestData: expect.objectContaining({ clientRequestId: `handoff:${handoff.id}:f1` }),
      }),
    );
  });

  it('stream 返回 stopReason==="error" 时 runner 抛错，substate 不被标 completed', async () => {
    speedUpExecutorRetryDelay();
    runSessionInBackgroundMock.mockResolvedValue({
      stopReason: 'error',
      statusCode: 502,
      errorSummary: '上游模型服务 502',
    });

    const runner = pm1RunnerModule.createPhaseCAwareRunner();
    const handoff = makeExecutorHandoff();
    const signal = new AbortController().signal;

    await expect(runner({ handoff, toSessionId: EXECUTOR_SESSION_ID, signal })).rejects.toThrow(
      /executor 层执行失败/,
    );

    // substate 推进到 implementing（开工）但绝不能是 completed。
    expect(readSubstate(EXECUTOR_SESSION_ID)).not.toBe('completed');

    // 不应写入成功 result_json。
    const row = dbModule.sqliteGet<{ result_json: string | null }>(
      `SELECT result_json FROM handoff_records WHERE id = ? LIMIT 1`,
      [handoff.id],
    );
    expect(row?.result_json ?? null).toBeNull();
  });

  it('runSessionInBackground 抛异常时 runner 同样抛错', async () => {
    speedUpExecutorRetryDelay();
    runSessionInBackgroundMock.mockRejectedValue(new Error('socket hang up'));

    const runner = pm1RunnerModule.createPhaseCAwareRunner();
    const handoff = makeExecutorHandoff();
    const signal = new AbortController().signal;

    await expect(runner({ handoff, toSessionId: EXECUTOR_SESSION_ID, signal })).rejects.toThrow(
      /executor 层执行失败[\s\S]*socket hang up/,
    );

    expect(readSubstate(EXECUTOR_SESSION_ID)).not.toBe('completed');
  });

  it('stream 正常结束（stopReason==="end_turn"）时标 completed 并写 result_json', async () => {
    runSessionInBackgroundMock.mockResolvedValue({
      stopReason: 'end_turn',
      statusCode: 200,
    });

    const runner = pm1RunnerModule.createPhaseCAwareRunner();
    const handoff = makeExecutorHandoff();
    const signal = new AbortController().signal;

    const { appendSessionMessageV2 } = await import('../../message/message-v2-adapter.js');
    appendSessionMessageV2({
      sessionId: EXECUTOR_SESSION_ID,
      userId: USER_ID,
      role: 'assistant',
      clientRequestId: `handoff:${handoff.id}`,
      content: [{ type: 'text', text: '已完成登录接口实现，并补充 JWT 校验。' }],
    });

    attachExecutionEvidence(handoff.id);
    await runner({ handoff, toSessionId: EXECUTOR_SESSION_ID, signal });

    expect(runSessionInBackgroundMock).toHaveBeenCalledWith(
      expect.objectContaining({
        requestData: expect.objectContaining({
          clientRequestId: `handoff:${handoff.id}`,
          message: expect.stringContaining('**任务**：实现登录接口'),
          model: 'default',
          teamTaskThreadId: `handoff:${handoff.id}`,
        }),
        sessionId: EXECUTOR_SESSION_ID,
        userId: USER_ID,
      }),
    );
    expect(readSubstate(EXECUTOR_SESSION_ID)).toBe('completed');
    const row = dbModule.sqliteGet<{ result_json: string | null }>(
      `SELECT result_json FROM handoff_records WHERE id = ? LIMIT 1`,
      [handoff.id],
    );
    expect(row?.result_json).toBeTruthy();
    expect(JSON.parse(row!.result_json!)).toMatchObject({
      role: 'executor',
      protocol: 'submit_execution_result',
      summary: '已完成登录接口实现，并补充 JWT 校验。',
    });
  });

  it('user message 显式给出本任务 taskId，避免模型从恢复上下文抄 workspace: 前缀 ID', async () => {
    // 2026-12-27 排障包：9 条 submit_execution_result / submit_review 被
    // `taskId 不匹配` 打回（6 条是 workspace:T005 之类、2 条 T001-T008、1 条 UUID）。
    // 根因是派发 user message 没有给出本任务 taskId，模型只能从团队恢复上下文里抄。
    runSessionInBackgroundMock.mockResolvedValue({
      stopReason: 'end_turn',
      statusCode: 200,
    });

    const runner = pm1RunnerModule.createPhaseCAwareRunner();
    const handoff = store.createHandoff({
      userId: USER_ID,
      fromSessionId: PM2_SESSION_ID,
      fromRoleLayer: 'pm2',
      toRoleLayer: 'executor',
      payload: {
        goal: '实现登录接口',
        context: '需要 JWT',
        taskProfile: {},
        taskMarkers: { taskId: 'T005', parallel: false, priority: 'medium' },
      },
    });
    const signal = new AbortController().signal;

    const { appendSessionMessageV2 } = await import('../../message/message-v2-adapter.js');
    appendSessionMessageV2({
      sessionId: EXECUTOR_SESSION_ID,
      userId: USER_ID,
      role: 'assistant',
      clientRequestId: `handoff:${handoff.id}`,
      content: [{ type: 'text', text: '已完成登录接口实现，并补充 JWT 校验。' }],
    });
    attachExecutionEvidence(handoff.id);
    await runner({ handoff, toSessionId: EXECUTOR_SESSION_ID, signal });

    const firstCall = runSessionInBackgroundMock.mock.calls[0]?.[0] as
      { requestData?: { message?: string } } | undefined;
    expect(firstCall?.requestData?.message).toContain('**任务 ID**：T005');
    expect(firstCall?.requestData?.message).toContain('submit_execution_result');
  });

  it('dispatch package 只提供 goal 字段时也会把真实任务标题传给执行层', async () => {
    runSessionInBackgroundMock.mockResolvedValue({
      stopReason: 'end_turn',
      statusCode: 200,
    });

    const runner = pm1RunnerModule.createPhaseCAwareRunner();
    const handoff = store.createHandoff({
      userId: USER_ID,
      fromSessionId: PM2_SESSION_ID,
      fromRoleLayer: 'pm2',
      toRoleLayer: 'executor',
      payload: { goal: '修复 Team 页面任务概览', context: '需要引用真实任务树', taskProfile: {} },
    });
    const signal = new AbortController().signal;

    const { appendSessionMessageV2 } = await import('../../message/message-v2-adapter.js');
    appendSessionMessageV2({
      sessionId: EXECUTOR_SESSION_ID,
      userId: USER_ID,
      role: 'assistant',
      clientRequestId: `handoff:${handoff.id}`,
      content: [{ type: 'text', text: '已修复 Team 页面任务概览。' }],
    });

    attachExecutionEvidence(handoff.id);
    await runner({ handoff, toSessionId: EXECUTOR_SESSION_ID, signal });

    expect(runSessionInBackgroundMock).toHaveBeenCalledWith(
      expect.objectContaining({
        requestData: expect.objectContaining({
          message: expect.stringContaining('**任务**：修复 Team 页面任务概览'),
        }),
      }),
    );
  });

  it('正常结束但没有 artifact 和 summary 时，不允许标 completed', async () => {
    runSessionInBackgroundMock.mockResolvedValue({
      stopReason: 'end_turn',
      statusCode: 200,
    });

    const runner = pm1RunnerModule.createPhaseCAwareRunner();
    const handoff = makeExecutorHandoff();

    await expect(
      runner({ handoff, toSessionId: EXECUTOR_SESSION_ID, signal: new AbortController().signal }),
    ).rejects.toThrow(/未产出可评审结果/);

    expect(readSubstate(EXECUTOR_SESSION_ID)).not.toBe('completed');
    const row = dbModule.sqliteGet<{ result_json: string | null }>(
      `SELECT result_json FROM handoff_records WHERE id = ? LIMIT 1`,
      [handoff.id],
    );
    expect(row?.result_json ?? null).toBeNull();
  });
});
