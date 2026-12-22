/**
 * Batch tool permission pause: collecting blocked calls and parsing the resume.
 *
 * Guards the fix for "a permission pause only remembers a single tool": one pause
 * can block several calls (the one awaiting approval plus the siblings held back
 * to preserve `tool_use` order). They must all be persisted on the pending payload
 * and resumed in order, otherwise the next upstream request carries an incomplete
 * `tool_result` set.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as BlockedResumeModule from '../../routes/blocked-tool-call-resume.js';
import type * as DbModule from '../../infra/db.js';
import type * as MessageV2Module from '../../message/message-v2-adapter.js';
import type * as PermissionContractModule from '../../permission/permission-contract.js';
import type * as StreamRuntimeModule from '../../routes/stream-runtime.js';
import type * as ToolSandboxModule from '../../tools/tool-sandbox.js';

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

let blockedResume: typeof BlockedResumeModule;
let dbModule: typeof DbModule;
let contract: typeof PermissionContractModule;
let sandbox: typeof ToolSandboxModule;
let streamRuntime: typeof StreamRuntimeModule;
let messageV2: typeof MessageV2Module;

const USER_ID = 'u-blocked-calls';
const SESSION_ID = 'sess-blocked-calls';

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.connectDb();
  await dbModule.migrate();
  blockedResume = await import('../../routes/blocked-tool-call-resume.js');
  contract = await import('../../permission/permission-contract.js');
  sandbox = await import('../../tools/tool-sandbox.js');
  streamRuntime = await import('../../routes/stream-runtime.js');
  messageV2 = await import('../../message/message-v2-adapter.js');
}, 60000);

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM message_v2', []);
  dbModule.sqliteRun('DELETE FROM permission_requests', []);
  dbModule.sqliteRun('DELETE FROM sessions', []);
  dbModule.sqliteRun('DELETE FROM users', []);
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    `${USER_ID}@example.com`,
  ]);
  dbModule.sqliteRun(
    `INSERT INTO sessions (id, user_id, title, metadata_json, state_status)
     VALUES (?, ?, 'blocked calls', '{}', 'paused')`,
    [SESSION_ID, USER_ID],
  );
});

afterAll(async () => {
  await dbModule.closeDb();
});

const BASE_PAYLOAD = {
  clientRequestId: 'turn-1',
  nextRound: 2,
  requestData: { clientRequestId: 'turn-1', message: '继续' },
};

function insertPendingRequest(payload: Record<string, unknown> | null): void {
  dbModule.sqliteRun(
    `INSERT INTO permission_requests
       (id, session_id, tool_name, scope, reason, risk_level, status, request_payload_json)
     VALUES ('req-blocked', ?, 'write', 'a.txt', 'r', 'medium', 'pending', ?)`,
    [SESSION_ID, payload ? JSON.stringify(payload) : null],
  );
}

function readPayload(): Record<string, unknown> {
  const row = dbModule.sqliteGet<{ request_payload_json: string | null }>(
    `SELECT request_payload_json FROM permission_requests WHERE id = 'req-blocked'`,
  );
  return JSON.parse(row?.request_payload_json ?? '{}') as Record<string, unknown>;
}

describe('isPermissionSafeSiblingTool', () => {
  it('lets side-effect-free read tools keep running after a pause', () => {
    for (const tool of [
      'read',
      'list',
      'glob',
      'grep',
      'webfetch',
      'websearch',
      'look_at',
      // 这里原先是裸 `'lsp'` —— 它从来不是真实工具名（`TOOL_WHITELIST` 里只有
      // `lsp_diagnostics` / `lsp_touch` 等具体工具，`normalizeToolNameAlias` 也不产出
      // 这个名字），断言一个死条目等于在测「一个永远不会被调用的名字」。
      // 清单已收口到 `SIDE_EFFECT_FREE_TOOL_NAMES`，改用真实名字。
      'lsp_diagnostics',
      'lsp_goto_definition',
      // 收口后覆盖范围变大：只读的会话 / 任务 / 索引查询同样可以继续执行。
      'session_read',
      'codegraph_search',
    ]) {
      expect(sandbox.isPermissionSafeSiblingTool(tool)).toBe(true);
    }
  });

  it('does not keep a bare "lsp" entry alive', () => {
    // 死条目的回归守卫：它不会命中任何真实调用，只会让清单看起来「已覆盖 LSP」。
    expect(sandbox.isPermissionSafeSiblingTool('lsp')).toBe(false);
  });

  it('holds back state-mutating tools so tool_use order is preserved', () => {
    for (const tool of ['write', 'edit', 'bash', 'task', 'delegate_task', 'todowrite']) {
      expect(sandbox.isPermissionSafeSiblingTool(tool)).toBe(false);
    }
  });
});

describe('recordBlockedToolCallsForPendingRequest', () => {
  it('stores the whole blocked batch and mirrors the first call onto legacy fields', () => {
    insertPendingRequest({ ...BASE_PAYLOAD, toolCallId: 'call-b', rawInput: { path: 'a.txt' } });

    sandbox.recordBlockedToolCallsForPendingRequest('req-blocked', [
      { toolCallId: 'call-b', toolName: 'write', rawInput: { path: 'a.txt' } },
      { toolCallId: 'call-c', toolName: 'bash', rawInput: { command: 'rm a.txt' } },
    ]);

    const payload = readPayload();
    expect(payload['blockedToolCalls']).toEqual([
      { toolCallId: 'call-b', toolName: 'write', rawInput: { path: 'a.txt' } },
      { toolCallId: 'call-c', toolName: 'bash', rawInput: { command: 'rm a.txt' } },
    ]);
    expect(payload['toolCallId']).toBe('call-b');
    expect(payload['toolName']).toBe('write');
    expect(payload['rawInput']).toEqual({ path: 'a.txt' });
  });

  it('dedupes by toolCallId so a re-pause does not duplicate entries', () => {
    insertPendingRequest({ ...BASE_PAYLOAD, toolCallId: 'call-b', rawInput: {} });

    sandbox.recordBlockedToolCallsForPendingRequest('req-blocked', [
      { toolCallId: 'call-b', toolName: 'write', rawInput: {} },
    ]);
    sandbox.recordBlockedToolCallsForPendingRequest('req-blocked', [
      { toolCallId: 'call-b', toolName: 'write', rawInput: {} },
      { toolCallId: 'call-c', toolName: 'bash', rawInput: {} },
    ]);

    expect(readPayload()['blockedToolCalls']).toHaveLength(2);
  });

  it('is a no-op for already-resolved requests so a late write cannot resurrect a payload', () => {
    insertPendingRequest({ ...BASE_PAYLOAD, toolCallId: 'call-b', rawInput: {} });
    dbModule.sqliteRun(
      `UPDATE permission_requests SET status = 'approved' WHERE id = 'req-blocked'`,
    );

    sandbox.recordBlockedToolCallsForPendingRequest('req-blocked', [
      { toolCallId: 'call-c', toolName: 'bash', rawInput: {} },
    ]);

    expect(readPayload()['blockedToolCalls']).toBeUndefined();
  });
});

describe('resolveBlockedCalls', () => {
  it('prefers the real tool name from the blocked batch over the permission category', () => {
    const calls = streamRuntime.resolveBlockedCalls({
      clientRequestId: 'turn-1',
      nextRound: 2,
      requestData: {},
      toolCallId: 'call-1',
      toolName: 'edit',
      rawInput: { path: 'a.ts' },
      blockedToolCalls: [{ toolCallId: 'call-1', toolName: 'patch', rawInput: { path: 'a.ts' } }],
    });

    expect(calls).toEqual([
      { toolCallId: 'call-1', toolName: 'patch', rawInput: { path: 'a.ts' } },
    ]);
  });

  it('falls back to the legacy single-call payload when no batch is present', () => {
    const calls = streamRuntime.resolveBlockedCalls({
      clientRequestId: 'turn-1',
      nextRound: 2,
      requestData: {},
      toolCallId: 'call-1',
      toolName: 'edit',
      rawInput: { path: 'a.ts' },
    });

    expect(calls).toEqual([{ toolCallId: 'call-1', toolName: 'edit', rawInput: { path: 'a.ts' } }]);
  });
});

describe('deriveResumeRound', () => {
  it('derives the next round from the persisted transcript, ignoring the payload round', () => {
    messageV2.appendSessionMessageV2({
      sessionId: SESSION_ID,
      userId: USER_ID,
      role: 'assistant',
      clientRequestId: 'turn-1:assistant:3',
      content: [{ type: 'text', text: '第 3 轮' }],
    });

    expect(
      streamRuntime.deriveResumeRound({
        clientRequestId: 'turn-1',
        fallbackRound: 2,
        sessionId: SESSION_ID,
        userId: USER_ID,
      }),
    ).toBe(4);
  });

  it('falls back to the payload round when no intermediate round is recoverable', () => {
    expect(
      streamRuntime.deriveResumeRound({
        clientRequestId: 'turn-unknown',
        fallbackRound: 2,
        sessionId: SESSION_ID,
        userId: USER_ID,
      }),
    ).toBe(2);
  });
});

describe('deferBlockedToolCalls', () => {
  it('drops nested child entries when the parent call is in the deferred batch', () => {
    insertPendingRequest({
      ...BASE_PAYLOAD,
      toolCallId: 'call-batch-defer',
      toolName: 'batch',
      rawInput: { tool_calls: [] },
    });

    blockedResume.deferBlockedToolCalls({
      calls: [
        { toolCallId: 'call-batch-defer:1', toolName: 'bash', rawInput: { command: 'ls' } },
        { toolCallId: 'call-batch-defer', toolName: 'batch', rawInput: { tool_calls: [] } },
      ],
      sessionId: SESSION_ID,
    });

    const payload = readPayload();
    expect(payload['blockedToolCalls']).toEqual([
      { toolCallId: 'call-batch-defer', toolName: 'batch', rawInput: { tool_calls: [] } },
    ]);
    expect(payload['toolCallId']).toBe('call-batch-defer');
  });

  it('collapses a child-only pending payload onto its parent when the parent is deferred', () => {
    insertPendingRequest({
      ...BASE_PAYLOAD,
      toolCallId: 'call-batch-child-only:1',
      toolName: 'bash',
      rawInput: { command: 'ls' },
    });

    blockedResume.deferBlockedToolCalls({
      calls: [
        {
          toolCallId: 'call-batch-child-only',
          toolName: 'batch',
          rawInput: { tool_calls: [] },
        },
      ],
      sessionId: SESSION_ID,
    });

    const payload = readPayload();
    expect(payload['blockedToolCalls']).toEqual([
      { toolCallId: 'call-batch-child-only', toolName: 'batch', rawInput: { tool_calls: [] } },
    ]);
    expect(payload['toolCallId']).toBe('call-batch-child-only');
    expect(payload['toolName']).toBe('batch');
  });
});

describe('resolveBlockedCallsToTopLevel', () => {
  it('resolves a nested child id to its top-level tool_call definition and dedupes', () => {
    messageV2.appendSessionMessageV2({
      sessionId: SESSION_ID,
      userId: USER_ID,
      role: 'assistant',
      clientRequestId: 'turn-resolve:assistant:1',
      content: [
        {
          type: 'tool_call',
          toolCallId: 'call-batch-resolve',
          toolName: 'batch',
          input: { tool_calls: [{ tool: 'bash' }] },
        },
      ],
    });

    const resolved = blockedResume.resolveBlockedCallsToTopLevel({
      calls: [
        { toolCallId: 'call-batch-resolve:1', toolName: 'bash', rawInput: { command: 'ls' } },
        { toolCallId: 'call-batch-resolve', toolName: 'batch', rawInput: { tool_calls: [] } },
      ],
      sessionId: SESSION_ID,
      userId: USER_ID,
    });

    expect(resolved).toEqual([
      {
        toolCallId: 'call-batch-resolve',
        toolName: 'batch',
        rawInput: { tool_calls: [{ tool: 'bash' }] },
      },
    ]);
  });

  it('skips child calls whose top-level parent already settled', () => {
    messageV2.appendSessionMessageV2({
      sessionId: SESSION_ID,
      userId: USER_ID,
      role: 'assistant',
      clientRequestId: 'turn-resolve-settled:assistant:1',
      content: [
        {
          type: 'tool_call',
          toolCallId: 'call-batch-settled',
          toolName: 'batch',
          input: { tool_calls: [] },
        },
      ],
    });
    messageV2.appendSessionMessageV2({
      sessionId: SESSION_ID,
      userId: USER_ID,
      role: 'tool',
      clientRequestId: 'tool-result-settled',
      content: [
        {
          type: 'tool_result',
          toolCallId: 'call-batch-settled',
          toolName: 'batch',
          output: 'done',
          isError: false,
        },
      ],
    });

    const resolved = blockedResume.resolveBlockedCallsToTopLevel({
      calls: [
        { toolCallId: 'call-batch-settled:0', toolName: 'bash', rawInput: { command: 'ls' } },
      ],
      sessionId: SESSION_ID,
      userId: USER_ID,
    });

    expect(resolved).toEqual([]);
  });
});

describe('parseApprovedPermissionResumePayload blockedToolCalls', () => {
  it('parses the batch in order', () => {
    const parsed = contract.parseApprovedPermissionResumePayload(
      JSON.stringify({
        ...BASE_PAYLOAD,
        toolCallId: 'call-b',
        toolName: 'write',
        rawInput: { path: 'a.txt' },
        blockedToolCalls: [
          { toolCallId: 'call-b', toolName: 'write', rawInput: { path: 'a.txt' } },
          { toolCallId: 'call-c', toolName: 'bash', rawInput: { command: 'rm a.txt' } },
        ],
      }),
    );
    expect(parsed?.blockedToolCalls).toHaveLength(2);
    expect(parsed?.blockedToolCalls?.[1]).toEqual({
      toolCallId: 'call-c',
      toolName: 'bash',
      rawInput: { command: 'rm a.txt' },
    });
  });

  it('omits blockedToolCalls for legacy single-call payloads', () => {
    const parsed = contract.parseApprovedPermissionResumePayload(
      JSON.stringify({ ...BASE_PAYLOAD, toolCallId: 'call-b', rawInput: {} }),
    );
    expect(parsed?.toolCallId).toBe('call-b');
    expect(parsed?.blockedToolCalls).toBeUndefined();
  });

  it('drops malformed batch entries instead of failing the whole resume', () => {
    const parsed = contract.parseApprovedPermissionResumePayload(
      JSON.stringify({
        ...BASE_PAYLOAD,
        toolCallId: 'call-b',
        rawInput: {},
        blockedToolCalls: [
          { toolCallId: 'call-b', toolName: 'write', rawInput: {} },
          { toolCallId: 'call-x' },
          null,
          { toolCallId: 'call-y', toolName: 'bash', rawInput: 'not-an-object' },
        ],
      }),
    );
    expect(parsed?.blockedToolCalls).toEqual([
      { toolCallId: 'call-b', toolName: 'write', rawInput: {} },
    ]);
  });
});
