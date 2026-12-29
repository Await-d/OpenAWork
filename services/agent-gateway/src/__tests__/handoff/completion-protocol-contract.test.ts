/**
 * 完成硬契约：submit_execution_result / 升级 submit_review / soft|hard 模式
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as Builtin from '../../handoff/capability/builtin-instructions.js';
import type * as ReviewAggregator from '../../handoff/workflow/review-aggregator.js';
import type * as Contract from '../../handoff/capability/completion-protocol-contract.js';
import type * as HandoffStore from '../../handoff/store/handoff-store.js';

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

let dbModule: typeof DbModule;
let builtin: typeof Builtin;
let reviewAggregator: typeof ReviewAggregator;
let contract: typeof Contract;

const USER_ID = 'u-protocol';
const SESSION_ID = 's-protocol-exec';
const PM2_SESSION_ID = 's-protocol-pm2';

function seedBase(): void {
  dbModule.sqliteRun("INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    'protocol@example.com',
  ]);
  dbModule.sqliteRun(
    `INSERT OR IGNORE INTO sessions (id, user_id, title, metadata_json, role_layer)
     VALUES (?, ?, 'exec', '{}', 'executor')`,
    [SESSION_ID, USER_ID],
  );
  dbModule.sqliteRun(
    `INSERT OR IGNORE INTO sessions (id, user_id, title, metadata_json, role_layer)
     VALUES (?, ?, 'pm2', '{}', 'pm2')`,
    [PM2_SESSION_ID, USER_ID],
  );
}

function seedSession(sessionId: string, roleLayer: string): void {
  dbModule.sqliteRun(
    `INSERT OR IGNORE INTO sessions (id, user_id, title, metadata_json, role_layer)
     VALUES (?, ?, 'demo', '{}', ?)`,
    [sessionId, USER_ID, roleLayer],
  );
}

function seedRunningHandoff(input: {
  id: string;
  toSessionId: string;
  toRoleLayer: string;
  payload: Record<string, unknown>;
}): void {
  dbModule.sqliteRun(
    `INSERT INTO handoff_records
       (id, user_id, from_session_id, from_role_layer, to_role_layer, to_session_id,
        payload_json, result_json, state, failure_reason, retry_count, paused,
        idempotency_key, created_at, updated_at)
     VALUES (?, ?, ?, 'pm2', ?, ?, ?, NULL, 'running', NULL, 0, 0, NULL, datetime('now'), datetime('now'))`,
    [
      input.id,
      USER_ID,
      PM2_SESSION_ID,
      input.toRoleLayer,
      input.toSessionId,
      JSON.stringify(input.payload),
    ],
  );
}

function getHandoffAsRecord(id: string): HandoffStore.HandoffRecord {
  const row = dbModule.sqliteGet<{
    id: string;
    user_id: string;
    from_session_id: string;
    from_role_layer: string;
    to_role_layer: string;
    to_session_id: string | null;
    payload_json: string;
    result_json: string | null;
    state: string;
    claim_token: string | null;
    claimed_at: string | null;
    started_at: string | null;
    completed_at: string | null;
    failure_reason: string | null;
    retry_count: number;
    idempotency_key: string | null;
    client_request_id: string | null;
    paused: number;
    paused_at: string | null;
    paused_by_user_id: string | null;
    pause_reason: string | null;
    created_at: string;
    updated_at: string;
  }>(`SELECT * FROM handoff_records WHERE id = ?`, [id]);
  if (!row) throw new Error(`missing ${id}`);
  return {
    id: row.id,
    userId: row.user_id,
    fromSessionId: row.from_session_id,
    fromRoleLayer: row.from_role_layer as HandoffStore.HandoffRoleLayer,
    toRoleLayer: row.to_role_layer as HandoffStore.HandoffRoleLayer,
    toSessionId: row.to_session_id,
    payload: row.payload_json ? JSON.parse(row.payload_json) : null,
    resultJson: row.result_json ? JSON.parse(row.result_json) : null,
    state: row.state as HandoffStore.HandoffState,
    claimToken: row.claim_token,
    claimedAt: row.claimed_at,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    failureReason: row.failure_reason,
    retryCount: row.retry_count,
    idempotencyKey: row.idempotency_key,
    clientRequestId: row.client_request_id ?? null,
    paused: row.paused === 1,
    pausedAt: row.paused_at,
    pausedByUserId: row.paused_by_user_id,
    pauseReason: row.pause_reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
  builtin = await import('../../handoff/capability/builtin-instructions.js');
  await import('../../handoff/capability/builtin-instructions-impl.js');
  reviewAggregator = await import('../../handoff/workflow/review-aggregator.js');
  contract = await import('../../handoff/capability/completion-protocol-contract.js');
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM artifacts', []);
  dbModule.sqliteRun('DELETE FROM handoff_records', []);
  dbModule.sqliteRun('DELETE FROM sessions', []);
  dbModule.sqliteRun('DELETE FROM users', []);
  seedBase();
  delete process.env['OPENAWORK_TEAM_REQUIRE_SUBMIT_PROTOCOL'];
});

afterAll(async () => {
  await dbModule.closeDb();
});

describe('submit protocol mode', () => {
  it('默认 soft', () => {
    expect(contract.resolveSubmitProtocolMode({})).toBe('soft');
  });

  it('hard 开关', () => {
    expect(
      contract.resolveSubmitProtocolMode({ OPENAWORK_TEAM_REQUIRE_SUBMIT_PROTOCOL: 'hard' }),
    ).toBe('hard');
  });
});

describe('submit_execution_result', () => {
  it('写入 protocol + checklist 到 result_json', async () => {
    seedRunningHandoff({
      id: 'h-exec-1',
      toSessionId: SESSION_ID,
      toRoleLayer: 'executor',
      payload: {
        goal: '实现登录',
        taskMarkers: { taskId: 'T001' },
        ownedPaths: ['src/auth'],
      },
    });

    const result = await builtin.invokeInstruction({
      ctx: { callerLayer: 'executor', sessionId: SESSION_ID, userId: USER_ID },
      instructionName: 'submit_execution_result',
      rawArgs: {
        taskId: 'T001',
        status: 'completed',
        changedFiles: ['src/auth/login.ts'],
        checklist: [{ id: 'AC-001', status: 'pass', evidence: 'login endpoint returns 200' }],
        summary: '已实现登录',
        verification: ['curl /api/login'],
      },
    });

    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe('execution-evidence-required');
    expect(String(result.message)).toContain('引用真实terminalId和原命令');
    const row = dbModule.sqliteGet<{ result_json: string }>(
      `SELECT result_json FROM handoff_records WHERE id = ?`,
      ['h-exec-1'],
    );
    const parsed = JSON.parse(row?.result_json ?? '{}') as Record<string, unknown>;
    expect(parsed['protocol']).toBe('submit_execution_result');
    expect(parsed['taskId']).toBe('T001');
    expect(Array.isArray(parsed['checklist'])).toBe(true);
  });

  it('同一 handoff 重复提交执行结果时复用同一 artifact，不产生重复 execution-result 记录', async () => {
    seedRunningHandoff({
      id: 'h-exec-dedupe',
      toSessionId: SESSION_ID,
      toRoleLayer: 'executor',
      payload: {
        goal: '实现登录',
        taskMarkers: { taskId: 'T008' },
        ownedPaths: ['src/auth'],
      },
    });

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = await builtin.invokeInstruction({
        ctx: { callerLayer: 'executor', sessionId: SESSION_ID, userId: USER_ID },
        instructionName: 'submit_execution_result',
        rawArgs: {
          taskId: 'T008',
          status: 'completed',
          changedFiles: ['src/auth/login.ts'],
          checklist: [{ id: 'AC-001', status: 'pass', evidence: 'login endpoint returns 200' }],
          summary: '已实现登录',
          verification: ['curl /api/login'],
        },
      });
      expect(result.ok).toBe(false);
      expect(result.errorCode).toBe('execution-evidence-required');
    }

    const rows = dbModule.sqliteAll<{ id: string; version: number }>(
      `SELECT id, version FROM artifacts WHERE session_id = ? AND title = ?`,
      [SESSION_ID, 'execution-result:T008'],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.version).toBe(2);
    const handoffRow = dbModule.sqliteGet<{ result_json: string }>(
      `SELECT result_json FROM handoff_records WHERE id = ?`,
      ['h-exec-dedupe'],
    );
    expect(JSON.parse(handoffRow?.result_json ?? '{}').artifactId).toBe(rows[0]?.id);
  });

  it('docs 任务未核验时引导使用 read 证据而非强制运行测试/命令', async () => {
    seedRunningHandoff({
      id: 'h-exec-docs',
      toSessionId: SESSION_ID,
      toRoleLayer: 'executor',
      payload: {
        goal: '[docs/playtest-log.md] 整理复验记录',
        taskMarkers: { taskId: 'T002' },
        ownedPaths: ['docs/playtest-log.md'],
        taskProfile: { kind: 'docs', surface: 'data' },
      },
    });

    const result = await builtin.invokeInstruction({
      ctx: { callerLayer: 'executor', sessionId: SESSION_ID, userId: USER_ID },
      instructionName: 'submit_execution_result',
      rawArgs: {
        taskId: 'T002',
        status: 'completed',
        changedFiles: ['docs/playtest-log.md'],
        checklist: [{ id: 'AC-001', status: 'pass', evidence: '已核对文档结构' }],
        summary: '整理文档',
      },
    });

    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe('execution-evidence-required');
    expect(String(result.message)).toContain('文档任务无需运行测试/构建或启动服务');
    expect(String(result.message)).toContain('{toolCallId, path}');
    expect(String(result.message)).not.toContain('引用真实terminalId和原命令');
  });

  it('docs 任务本轮 read 的 {toolCallId, path} 可完成核验（part 挂在 assistant:N 消息上）', async () => {
    seedRunningHandoff({
      id: 'h-exec-docs-read',
      toSessionId: SESSION_ID,
      toRoleLayer: 'executor',
      payload: {
        goal: '[docs/playtest-log.md] 整理复验记录',
        taskMarkers: { taskId: 'T003' },
        ownedPaths: ['docs/playtest-log.md'],
        taskProfile: { kind: 'docs', surface: 'data' },
      },
    });
    const { appendSessionMessageV2 } = await import('../../message/message-v2-adapter.js');
    dbModule.sqliteRun(`UPDATE sessions SET metadata_json = ? WHERE id = ?`, [
      JSON.stringify({ workingDirectory: '/repo' }),
      SESSION_ID,
    ]);
    const requestId = 'handoff:h-exec-docs-read';
    const toolCallId = 'call_read_docs';
    appendSessionMessageV2({
      sessionId: SESSION_ID,
      userId: USER_ID,
      role: 'assistant',
      clientRequestId: `${requestId}:assistant:1`,
      content: [
        {
          type: 'tool_call',
          toolCallId,
          toolName: 'read',
          input: { path: 'docs/playtest-log.md' },
        },
      ],
    });
    appendSessionMessageV2({
      sessionId: SESSION_ID,
      userId: USER_ID,
      role: 'tool',
      clientRequestId: `${requestId}:tool:${toolCallId}`,
      replaceExisting: true,
      content: [
        {
          type: 'tool_result',
          toolCallId,
          toolName: 'read',
          output: {
            path: '/repo/docs/playtest-log.md',
            content: '# playtest log',
            truncated: false,
            byteLimitReached: false,
          },
          isError: false,
        },
      ],
    });

    const result = await builtin.invokeInstruction({
      ctx: { callerLayer: 'executor', sessionId: SESSION_ID, userId: USER_ID },
      instructionName: 'submit_execution_result',
      rawArgs: {
        taskId: 'T003',
        status: 'completed',
        changedFiles: ['docs/playtest-log.md'],
        checklist: [
          {
            id: 'AC-001',
            status: 'pass',
            evidence: '已核对文档结构',
            verificationRefs: [{ toolCallId, path: 'docs/playtest-log.md' }],
          },
        ],
        summary: '整理文档',
      },
    });

    expect(result.ok).toBe(true);
  });

  it('docs 任务不接受上一次 handoff 尝试的 read 证据', async () => {
    seedRunningHandoff({
      id: 'h-exec-docs-stale',
      toSessionId: SESSION_ID,
      toRoleLayer: 'executor',
      payload: {
        goal: '[docs/playtest-log.md] 整理复验记录',
        taskMarkers: { taskId: 'T004' },
        ownedPaths: ['docs/playtest-log.md'],
        taskProfile: { kind: 'docs', surface: 'data' },
      },
    });
    dbModule.sqliteRun(`UPDATE handoff_records SET retry_count = 1 WHERE id = ?`, [
      'h-exec-docs-stale',
    ]);
    const { appendSessionMessageV2 } = await import('../../message/message-v2-adapter.js');
    const toolCallId = 'call_read_stale';
    appendSessionMessageV2({
      sessionId: SESSION_ID,
      userId: USER_ID,
      role: 'assistant',
      clientRequestId: 'handoff:h-exec-docs-stale:assistant:1',
      content: [
        {
          type: 'tool_call',
          toolCallId,
          toolName: 'read',
          input: { path: 'docs/playtest-log.md' },
        },
      ],
    });
    appendSessionMessageV2({
      sessionId: SESSION_ID,
      userId: USER_ID,
      role: 'tool',
      clientRequestId: `handoff:h-exec-docs-stale:tool:${toolCallId}`,
      replaceExisting: true,
      content: [
        {
          type: 'tool_result',
          toolCallId,
          toolName: 'read',
          output: {
            path: 'docs/playtest-log.md',
            content: '# playtest log',
            truncated: false,
            byteLimitReached: false,
          },
          isError: false,
        },
      ],
    });

    const result = await builtin.invokeInstruction({
      ctx: { callerLayer: 'executor', sessionId: SESSION_ID, userId: USER_ID },
      instructionName: 'submit_execution_result',
      rawArgs: {
        taskId: 'T004',
        status: 'completed',
        changedFiles: ['docs/playtest-log.md'],
        checklist: [
          {
            id: 'AC-001',
            status: 'pass',
            evidence: '已核对文档结构',
            verificationRefs: [{ toolCallId, path: 'docs/playtest-log.md' }],
          },
        ],
        summary: '整理文档',
      },
    });

    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe('execution-evidence-required');
  });

  it('ownedPaths 越界时拒绝', async () => {
    seedRunningHandoff({
      id: 'h-exec-2',
      toSessionId: SESSION_ID,
      toRoleLayer: 'executor',
      payload: {
        goal: '实现登录',
        taskMarkers: { taskId: 'T001' },
        ownedPaths: ['src/auth'],
      },
    });

    const result = await builtin.invokeInstruction({
      ctx: { callerLayer: 'executor', sessionId: SESSION_ID, userId: USER_ID },
      instructionName: 'submit_execution_result',
      rawArgs: {
        taskId: 'T001',
        status: 'completed',
        changedFiles: ['src/billing/invoice.ts'],
        checklist: [{ id: 'AC-001', status: 'pass', evidence: 'x' }],
        summary: '越界修改',
      },
    });

    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe('owned-paths-violation');
    // 消息必须给出「允许的路径」清单与扩权指引：只说越界了哪几个时，模型往往会再猜一次。
    expect(String(result.message)).toContain('允许的路径：src/auth');
    expect(String(result.message)).toContain('请求 PM 扩大 ownedPaths');
  });

  it('ownedPaths 目录尾斜杠与反引号与写前守卫同口径，不误拒职责内文件', () => {
    expect(
      contract.findOutOfScopePaths({
        changedFiles: ['src/auth/login.ts'],
        ownedPaths: ['`src/auth/`'],
      }),
    ).toEqual([]);
    expect(
      contract.findOutOfScopePaths({
        changedFiles: ['/repo/src/auth/login.ts'],
        ownedPaths: ['src/auth'],
        workspaceRoot: '/repo',
      }),
    ).toEqual([]);
    expect(
      contract.findOutOfScopePaths({
        changedFiles: ['/other/src/auth/login.ts'],
        ownedPaths: ['src/auth'],
        workspaceRoot: '/repo',
      }),
    ).toEqual(['/other/src/auth/login.ts']);
    expect(
      contract.findOutOfScopePaths({
        changedFiles: ['src/billing/invoice.ts'],
        ownedPaths: ['/repo/src/auth'],
        workspaceRoot: '/repo',
      }),
    ).toEqual(['src/billing/invoice.ts']);
  });

  it('ownedPaths 不应因后缀碰撞误放行', async () => {
    seedRunningHandoff({
      id: 'h-exec-3',
      toSessionId: SESSION_ID,
      toRoleLayer: 'executor',
      payload: {
        goal: '实现登录',
        taskMarkers: { taskId: 'T001' },
        ownedPaths: ['src/auth/login.ts'],
      },
    });

    const result = await builtin.invokeInstruction({
      ctx: { callerLayer: 'executor', sessionId: SESSION_ID, userId: USER_ID },
      instructionName: 'submit_execution_result',
      rawArgs: {
        taskId: 'T001',
        status: 'completed',
        changedFiles: ['login.ts'],
        checklist: [{ id: 'AC-001', status: 'pass', evidence: 'x' }],
        summary: '后缀碰撞不应通过',
      },
    });

    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe('owned-paths-violation');
  });

  it('taskId 不匹配时消息带上当前任务目标并禁止沿用历史 ID', async () => {
    seedRunningHandoff({
      id: 'h-exec-taskid',
      toSessionId: SESSION_ID,
      toRoleLayer: 'executor',
      payload: {
        goal: '实现登录',
        taskMarkers: { taskId: 'T005' },
        ownedPaths: ['src/auth'],
      },
    });

    const result = await builtin.invokeInstruction({
      ctx: { callerLayer: 'executor', sessionId: SESSION_ID, userId: USER_ID },
      instructionName: 'submit_execution_result',
      rawArgs: {
        taskId: 'T001',
        status: 'completed',
        changedFiles: ['src/auth/login.ts'],
        checklist: [{ id: 'AC-001', status: 'pass', evidence: 'x' }],
        summary: '提交错任务',
      },
    });

    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe('task-id-mismatch');
    // 只报「期望 X 实际 Y」时模型经常再猜一次；goal 能直接暴露「提交的是另一个任务」。
    expect(String(result.message)).toContain('期望 T005');
    expect(String(result.message)).toContain('当前任务：实现登录');
    expect(String(result.message)).toContain('不要沿用历史任务的 ID');
  });

  it('status=blocked 时写入 failed 子状态并保留 blockedReason', async () => {
    seedRunningHandoff({
      id: 'h-exec-4',
      toSessionId: SESSION_ID,
      toRoleLayer: 'executor',
      payload: {
        goal: '实现登录',
        taskMarkers: { taskId: 'T001' },
        ownedPaths: ['src/auth'],
      },
    });

    const result = await builtin.invokeInstruction({
      ctx: { callerLayer: 'executor', sessionId: SESSION_ID, userId: USER_ID },
      instructionName: 'submit_execution_result',
      rawArgs: {
        taskId: 'T001',
        status: 'blocked',
        changedFiles: ['src/auth/login.ts'],
        checklist: [{ id: 'AC-001', status: 'blocked', evidence: '等待外部密钥' }],
        summary: '因外部依赖阻塞',
        blockedReason: '缺少第三方测试账号',
      },
    });

    expect(result.ok).toBe(true);
    const handoffRow = dbModule.sqliteGet<{ result_json: string }>(
      `SELECT result_json FROM handoff_records WHERE id = ?`,
      ['h-exec-4'],
    );
    const handoffResult = JSON.parse(handoffRow?.result_json ?? '{}') as Record<string, unknown>;
    expect(handoffResult['blockedReason']).toBe('缺少第三方测试账号');

    const sessionRow = dbModule.sqliteGet<{ substate: string | null }>(
      `SELECT substate FROM sessions WHERE id = ?`,
      [SESSION_ID],
    );
    expect(sessionRow?.substate).toBe('failed');
  });
});

describe('review aggregation + structured checklist', () => {
  it('结构化 checklist fail 时直接 implementation-failure，不依赖 LLM', async () => {
    seedRunningHandoff({
      id: 'h-child-structured',
      toSessionId: SESSION_ID,
      toRoleLayer: 'executor',
      payload: { goal: '实现登录', taskMarkers: { taskId: 'T001' } },
    });
    dbModule.sqliteRun(
      `UPDATE handoff_records
          SET state = 'completed',
              result_json = ?
        WHERE id = ?`,
      [
        JSON.stringify({
          protocol: 'submit_execution_result',
          role: 'executor',
          taskId: 'T001',
          status: 'failed',
          checklist: [{ id: 'AC-002', status: 'fail', evidence: '缺密码强度' }],
          failedItems: ['AC-002'],
          summary: '部分完成',
        }),
        'h-child-structured',
      ],
    );

    let llmCalled = 0;
    const report = await reviewAggregator.runReviewAggregation({
      userId: USER_ID,
      pm2HandoffId: 'pm2-h',
      pm2SessionId: PM2_SESSION_ID,
      childHandoffs: [getHandoffAsRecord('h-child-structured')],
      specContent: '# 规格',
      constitutionBody: '# 宪法',
      callLlm: async () => {
        llmCalled += 1;
        return 'PASS';
      },
    });

    expect(report.overallVerdict).toBe('implementation-failure');
    expect(report.qualityIssues.join('；')).toContain('AC-002');
    expect(llmCalled).toBe(0);
  });

  it('hard 模式下缺 protocol 归为 execution-protocol-failure', async () => {
    process.env['OPENAWORK_TEAM_REQUIRE_SUBMIT_PROTOCOL'] = 'hard';
    seedRunningHandoff({
      id: 'h-child-legacy',
      toSessionId: SESSION_ID,
      toRoleLayer: 'executor',
      payload: { goal: '实现登录', taskMarkers: { taskId: 'T001' } },
    });
    dbModule.sqliteRun(
      `UPDATE handoff_records
          SET state = 'completed',
              result_json = ?
        WHERE id = ?`,
      [
        JSON.stringify({
          role: 'executor',
          summary: '旧路径摘要',
          protocol: 'stream',
        }),
        'h-child-legacy',
      ],
    );

    const report = await reviewAggregator.runReviewAggregation({
      userId: USER_ID,
      pm2HandoffId: 'pm2-h-hard',
      pm2SessionId: PM2_SESSION_ID,
      childHandoffs: [getHandoffAsRecord('h-child-legacy')],
      specContent: '# 规格',
      constitutionBody: '# 宪法',
      callLlm: async () => 'PASS',
    });

    expect(report.overallVerdict).toBe('execution-protocol-failure');
    expect(report.qualityIssues.join('；')).toContain('submit_execution_result');
  });
});

describe('submit_review', () => {
  it('显式否决不会被通过摘要覆盖', () => {
    expect(
      contract.normalizeReviewVerdict({
        taskId: 'T-FAIL',
        verdict: 'fail',
        overallReason: '未发现问题，无需修改。',
      }),
    ).toBe('fail');
    expect(
      contract.normalizeReviewVerdict({
        taskId: 'T-REVISION',
        decision: 'needs_revision',
        overallReason: '未发现问题，无需修改。',
      }),
    ).toBe('needs_revision');
  });

  it('同时存在 checklist 与 items 时合并识别失败项', () => {
    expect(
      contract.extractFailedItemIds({
        checklist: [{ id: 'AC-PASS', status: 'pass' }],
        items: [{ id: 'AC-FAIL', status: 'fail' }],
      }),
    ).toEqual(['AC-FAIL']);
  });

  it('未显式传 teamWorkspaceId 时，artifact 继承 handoff payload 的 teamWorkspaceId', async () => {
    const reviewerSessionId = 's-protocol-reviewer';
    seedSession(reviewerSessionId, 'reviewer');
    seedRunningHandoff({
      id: 'h-review-1',
      toSessionId: reviewerSessionId,
      toRoleLayer: 'reviewer',
      payload: {
        goal: '评审登录实现',
        taskMarkers: { taskId: 'T001' },
        teamWorkspaceId: 'tw-review',
      },
    });

    const result = await builtin.invokeInstruction({
      ctx: { callerLayer: 'reviewer', sessionId: reviewerSessionId, userId: USER_ID },
      instructionName: 'submit_review',
      rawArgs: {
        taskId: 'T001',
        verdict: 'pass',
        items: [{ id: 'AC-001', status: 'pass', reason: '实现符合预期' }],
        overallReason: '通过',
      },
    });

    expect(result.ok).toBe(true);
    const artifactRow = dbModule.sqliteGet<{ team_workspace_id: string | null }>(
      `SELECT team_workspace_id FROM artifacts WHERE session_id = ? AND phase = 'review_report'`,
      [reviewerSessionId],
    );
    expect(artifactRow?.team_workspace_id).toBe('tw-review');
  });

  it('并行 reviewer 按 taskId 分别落盘 review-report-<taskId>.md，互不覆盖', async () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'oaw-review-workspace-'));
    try {
      const seedReviewer = (sessionId: string, handoffId: string, taskId: string): void => {
        dbModule.sqliteRun(
          `INSERT INTO sessions (id, user_id, title, metadata_json, role_layer)
           VALUES (?, ?, 'reviewer', ?, 'reviewer')`,
          [sessionId, USER_ID, JSON.stringify({ workingDirectory: workspaceRoot })],
        );
        seedRunningHandoff({
          id: handoffId,
          toSessionId: sessionId,
          toRoleLayer: 'reviewer',
          payload: { goal: `评审 ${taskId}`, taskMarkers: { taskId } },
        });
      };
      seedReviewer('s-review-t001', 'h-review-t001', 'T001');
      seedReviewer('s-review-t002', 'h-review-t002', 'T002');

      for (const [sessionId, taskId] of [
        ['s-review-t001', 'T001'],
        ['s-review-t002', 'T002'],
      ] as const) {
        const result = await builtin.invokeInstruction({
          ctx: { callerLayer: 'reviewer', sessionId, userId: USER_ID },
          instructionName: 'submit_review',
          rawArgs: { taskId, verdict: 'pass', overallReason: `通过 ${taskId}` },
        });
        expect(result.ok).toBe(true);
      }

      expect(
        readFileSync(join(workspaceRoot, '.agentdocs', 'review-report-T001.md'), 'utf8'),
      ).toContain('T001');
      expect(
        readFileSync(join(workspaceRoot, '.agentdocs', 'review-report-T002.md'), 'utf8'),
      ).toContain('T002');
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it('显式 pass 与失败摘要冲突时按失败结果提交', async () => {
    const reviewerSessionId = 's-protocol-reviewer-conflict';
    seedSession(reviewerSessionId, 'reviewer');
    seedRunningHandoff({
      id: 'h-review-conflict',
      toSessionId: reviewerSessionId,
      toRoleLayer: 'reviewer',
      payload: {
        goal: '评审鉴权实现',
        taskMarkers: { taskId: 'T-CONFLICT' },
      },
    });

    const result = await builtin.invokeInstruction({
      ctx: { callerLayer: 'reviewer', sessionId: reviewerSessionId, userId: USER_ID },
      instructionName: 'submit_review',
      rawArgs: {
        taskId: 'T-CONFLICT',
        verdict: 'pass',
        overallReason: '需要修改，缺少鉴权证据并存在 SQL 注入漏洞。',
      },
    });

    expect(result.ok).toBe(true);
    const row = dbModule.sqliteGet<{ result_json: string }>(
      `SELECT result_json FROM handoff_records WHERE id = ?`,
      ['h-review-conflict'],
    );
    const parsed = JSON.parse(row?.result_json ?? '{}') as {
      verdict?: unknown;
      items?: Array<{ status?: unknown }>;
    };
    expect(parsed.verdict).toBe('fail');
    expect(parsed.items?.[0]?.status).toBe('fail');
  });
});

describe('getResultProtocol', () => {
  it('历史协议名 submit_review_report 归一为当前 submit_review', () => {
    expect(contract.getResultProtocol({ protocol: 'submit_review_report' })).toBe('submit_review');
  });

  it('当前协议名与其它值保持原样', () => {
    expect(contract.getResultProtocol({ protocol: 'submit_review' })).toBe('submit_review');
    expect(contract.getResultProtocol({ protocol: 'submit_execution_result' })).toBe(
      'submit_execution_result',
    );
    expect(contract.getResultProtocol({ protocol: 42 })).toBeNull();
    expect(contract.getResultProtocol(null)).toBeNull();
  });
});

describe('toToolDefinition schema surface', () => {
  it('submit_execution_result / submit_review 对 LLM 暴露完整 properties', async () => {
    const exec = builtin.getInstruction('submit_execution_result', 'executor');
    const rev = builtin.getInstruction('submit_review', 'reviewer');
    expect(exec).toBeDefined();
    expect(rev).toBeDefined();
    const execDef = builtin.toToolDefinition(exec!);
    const revDef = builtin.toToolDefinition(rev!);
    expect(Object.keys(execDef.function.parameters.properties)).toEqual(
      expect.arrayContaining(['taskId', 'status', 'checklist', 'summary']),
    );
    expect(revDef.function.parameters.properties).toHaveProperty('verdict');
    expect(revDef.function.parameters.properties).toHaveProperty('items');
    const checklistSchema = execDef.function.parameters.properties['checklist'] as {
      items?: { properties?: Record<string, unknown> };
    };
    const reviewItemsSchema = revDef.function.parameters.properties['items'] as {
      items?: { properties?: Record<string, unknown> };
    };
    expect(Object.keys(checklistSchema.items?.properties ?? {})).toEqual(
      expect.arrayContaining(['id', 'status', 'evidence']),
    );
    expect(Object.keys(reviewItemsSchema.items?.properties ?? {})).toEqual(
      expect.arrayContaining(['id', 'status', 'reason', 'fileRefs']),
    );
    // default 字段不应被标为 required
    expect(execDef.function.parameters.required).not.toContain('changedFiles');
    expect(execDef.function.parameters.required).not.toContain('verification');
  });
});
