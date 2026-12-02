/**
 * 单脚本委派在权限阶梯上的行为回归。
 *
 * 这是 D2 的**唯一放行点**，所以必须直接测阶梯，而不是只测纯模块：
 * 纯模块单测能证明「决策函数算对了」，但证明不了「阶梯真的调了它、且只在
 * 该放行时放行」。
 *
 * 三条不变量：
 *   1. 没有委派 → 该问还是问（不改变既有行为）；
 *   2. 委派且工具在清单内 → 不再弹窗，且审计 reason 是专用的
 *      `code_run_subcall_delegation`（**不能**写成 `user_approved`，那会让审计
 *      谎称"用户逐条批准过"）；
 *   3. 委派但工具**不在**清单内 → 仍然弹窗。这是 fail-closed 的核心：
 *      静态扫描漏掉的调用只会多问一次，不会被静默放行。
 *
 * 桩组织与 `permission-decision-accounting.test.ts` 一致（共享模块级桩）。
 */

import { mkdirSync, rmSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as MessageStoreV2 from '../../message/message-store-v2.js';

vi.mock('../../infra/db.js', async () => {
  const { TEST_WORKSPACE, mocks } = await import('../tools/tool-sandbox-test-support.js');
  return {
    WORKSPACE_ACCESS_RESTRICTED: false,
    WORKSPACE_ROOT: TEST_WORKSPACE,
    WORKSPACE_ROOTS: [TEST_WORKSPACE],
    sqliteAll: mocks.sqliteAllMock,
    sqliteGet: mocks.sqliteGetMock,
    sqliteRun: mocks.sqliteRunMock,
    sqliteRunWithRowId: vi.fn(() => 1),
  };
});

vi.mock('../../message/message-store-v2.js', async () => {
  const { mocks } = await import('../tools/tool-sandbox-test-support.js');
  const actual = await vi.importActual<typeof MessageStoreV2>('../../message/message-store-v2.js');
  return {
    ...actual,
    transitionToolToRunning: mocks.transitionToolToRunningMock,
  };
});

vi.mock('../../session/session-run-events.js', () => ({
  publishSessionRunEvent: vi.fn(),
}));

vi.mock('../../mcp/mcp-runtime.js', async () => {
  const { mocks } = await import('../tools/tool-sandbox-test-support.js');
  return {
    callMcpToolForSession: mocks.callMcpToolForSessionMock,
    getConfiguredMcpServerForSession: mocks.getConfiguredMcpServerForSessionMock,
    getMcpServerFingerprint: mocks.getMcpServerFingerprintMock,
    listMcpToolsForSession: mocks.listMcpToolsForSessionMock,
  };
});

import { TEST_WORKSPACE, mocks } from '../tools/tool-sandbox-test-support.js';
import { ensurePermissionForTool } from '../../tools/sandbox/permission-ladder.js';
import { PERMISSION_DECISION_REASONS } from '../../session/permission-decision-log-store.js';
import {
  grantCodeRunDelegation,
  resetCodeRunDelegations,
} from '../../tools/sandbox/code-runtime/code-run-delegation.js';

const SESSION_ID = 'session-code-run-delegation';
const TOOL_CALL_ID = 'call-run-code';

/** 取最后一条决策日志的 reason（列顺序：request_id, session_id, tool_name, scope, decision, reason, workspace_root）。 */
function lastDecisionReason(): string | undefined {
  const inserts = mocks.sqliteRunMock.mock.calls.filter(
    ([query]) =>
      typeof query === 'string' && query.includes('INSERT INTO permission_decision_logs'),
  );
  const last = inserts[inserts.length - 1];
  if (!last) return undefined;
  const params = last[1] as readonly unknown[];
  return String(params[5]);
}

function askBash(executionContext?: { codeRunDelegation?: { toolCallId: string } }) {
  return ensurePermissionForTool(
    SESSION_ID,
    {
      toolCallId: `${TOOL_CALL_ID}:code:0`,
      toolName: 'bash',
      rawInput: { command: 'printf delegation-probe', description: '委派回归' },
    },
    undefined,
    {
      clientRequestId: 'req-delegation',
      nextRound: 1,
      requestData: { clientRequestId: 'req-delegation' },
      ...executionContext,
    },
  );
}

describe('run_code 单脚本委派（权限阶梯）', () => {
  beforeEach(() => {
    rmSync(TEST_WORKSPACE, { recursive: true, force: true });
    mkdirSync(TEST_WORKSPACE, { recursive: true });
    mocks.sqliteAllMock.mockReset();
    mocks.sqliteAllMock.mockImplementation(() => []);
    mocks.sqliteGetMock.mockClear();
    mocks.sqliteRunMock.mockReset();
    mocks.requireBoundWorkspace = false;
    mocks.roleLayer = 'executor';
    mocks.teamParentSessionId = null;
    mocks.handoffState = null;
    // 默认档位（ask）：没有委派时 bash 必须弹窗。
    mocks.metadataJson = JSON.stringify({ workingDirectory: TEST_WORKSPACE });
    resetCodeRunDelegations();
  });

  afterEach(() => {
    resetCodeRunDelegations();
    vi.clearAllMocks();
    rmSync(TEST_WORKSPACE, { recursive: true, force: true });
  });

  it('没有委派上下文时仍然进入 pending', async () => {
    const state = await askBash();

    expect(state.kind).toBe('pending');
  });

  it('委派且工具在清单内时不弹窗，审计 reason 专用', async () => {
    grantCodeRunDelegation({ toolCallId: TOOL_CALL_ID, tools: ['bash'] });

    const state = await askBash({ codeRunDelegation: { toolCallId: TOOL_CALL_ID } });

    expect(state.kind).not.toBe('pending');
    expect(state.kind).not.toBe('denied');
    // 审计不得冒充用户逐条批准。
    expect(lastDecisionReason()).toBe(PERMISSION_DECISION_REASONS.CODE_RUN_SUBCALL_DELEGATION);
    expect(lastDecisionReason()).not.toBe(PERMISSION_DECISION_REASONS.USER_APPROVED);
  });

  it('委派但工具不在清单内时仍然进入 pending（fail-closed）', async () => {
    // 只批准了 read：bash 不在清单里，必须落回逐次审批。
    grantCodeRunDelegation({ toolCallId: TOOL_CALL_ID, tools: ['read'] });

    const state = await askBash({ codeRunDelegation: { toolCallId: TOOL_CALL_ID } });

    expect(state.kind).toBe('pending');
  });

  it('委派登记过期后回到 pending（不依赖调用方清理）', async () => {
    grantCodeRunDelegation({ toolCallId: TOOL_CALL_ID, tools: ['bash'], nowMs: 0 });

    const state = await askBash({ codeRunDelegation: { toolCallId: TOOL_CALL_ID } });

    expect(state.kind).toBe('pending');
  });
});
