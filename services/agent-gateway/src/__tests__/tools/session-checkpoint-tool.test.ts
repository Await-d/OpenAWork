import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolvePermissionCategory, type ToolCallRequest } from '@openAwork/agent-core';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as PermissionModule from '../../permission/tool-permission-derivers.js';
import type * as SessionHandlerModule from '../../tools/sandbox/handlers/session.js';
import type * as SandboxContextModule from '../../tools/sandbox/context.js';
import type * as CheckpointStoreModule from '../../session/session-checkpoint-store.js';
import type * as ToolParametersModule from '../../tools/tool-parameters/index.js';

const dataDir = mkdtempSync(join(tmpdir(), 'openawork-checkpoint-tool-'));
const workspaceRoot = mkdtempSync(join(tmpdir(), 'openawork-checkpoint-tool-ws-'));

process.env['AI_API_BASE_URL'] = '';
process.env['AI_API_KEY'] = '';
process.env['AI_DEFAULT_MODEL'] = '';
process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'checkpoint-tool-test-secret-1234567890';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';
process.env['OPENAWORK_DATA_DIR'] = dataDir;
process.env['WORKSPACE_ACCESS_MODE'] = 'restricted';
process.env['WORKSPACE_ROOT'] = workspaceRoot;

const SESSION_ID = 'sess-checkpoint-tool';
const USER_ID = 'u-checkpoint-tool';

let dbModule: typeof DbModule;
let handler: typeof SessionHandlerModule;
let checkpointStore: typeof CheckpointStoreModule;
let permission: typeof PermissionModule;
let toolParameters: typeof ToolParametersModule;

function makeContext(
  rawInput: Record<string, unknown>,
): SandboxContextModule.SandboxHandlerContext {
  const request: ToolCallRequest = {
    rawInput,
    toolCallId: 'tc-checkpoint',
    toolName: 'session_checkpoint',
  };
  return {
    executionContext: undefined,
    executeGatewayManagedTool: async () => null,
    executeNestedTool: async () => ({
      durationMs: 0,
      isError: false,
      output: null,
      toolCallId: 'nested',
      toolName: 'nested',
    }),
    observability: undefined,
    rawInput,
    request,
    sessionId: SESSION_ID,
    signal: new AbortController().signal,
    sshResolution: undefined,
  };
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
  handler = await import('../../tools/sandbox/handlers/session.js');
  checkpointStore = await import('../../session/session-checkpoint-store.js');
  permission = await import('../../permission/tool-permission-derivers.js');
  toolParameters = await import('../../tools/tool-parameters/index.js');
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM sessions');
  dbModule.sqliteRun('DELETE FROM users');
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    'checkpoint-tool@example.com',
  ]);
  dbModule.sqliteRun(
    "INSERT INTO sessions (id, user_id, title, metadata_json, state_status) VALUES (?, ?, 's', '{}', 'idle')",
    [SESSION_ID, USER_ID],
  );
});

describe('session_checkpoint tool', () => {
  it('写入当前会话并返回结构化 checkpoint', async () => {
    const ctx = makeContext({
      nextStep: '补集成测试',
      note: '实现已完成',
      phase: 'in-progress',
    });

    const result = await handler.handleSessionCheckpointTool(ctx);

    expect(result?.isError).toBe(false);
    const payload = JSON.parse(String(result?.output)) as {
      checkpoint: { note: string; phase: string; updatedBy: string };
      ok: boolean;
    };
    expect(payload.ok).toBe(true);
    expect(payload.checkpoint).toMatchObject({
      note: '实现已完成',
      phase: 'in-progress',
      updatedBy: 'agent',
    });

    const stored = checkpointStore.readSessionCheckpointForSession({
      sessionId: SESSION_ID,
      userId: USER_ID,
    });
    expect(stored?.nextStep).toBe('补集成测试');
  });

  it('参数不合法时返回校验错误，不写 metadata', async () => {
    const result = await handler.handleSessionCheckpointTool(
      makeContext({ note: '   ', phase: 'in-progress' }),
    );

    expect(result?.isError).toBe(true);
    expect(String(result?.output)).toContain('session_checkpoint');
    expect(
      checkpointStore.readSessionCheckpointForSession({
        sessionId: SESSION_ID,
        userId: USER_ID,
      }),
    ).toBeNull();
  });

  it('权限派生为低风险但需审批：归入 session 类，不默认放行', async () => {
    const context = permission.buildToolPermissionRequestContext({
      rawInput: { note: '进展', phase: 'todo' },
      sessionId: SESSION_ID,
      sshManaged: false,
      toolName: 'session_checkpoint',
    });

    expect(context).toMatchObject({
      riskLevel: 'low',
      scope: `session:${SESSION_ID}:checkpoint`,
    });
    // 写会话状态 → 与 session_rename / session_move 同档（默认 ask）。
    // 派生器不得给 `approvalDefault: 'allow'`：权限阶梯里它在类别规则**之后**直接放行，
    // 会把 session 类别的默认 ask 与用户的 deny 规则一并架空。
    expect(context?.approvalDefault).toBeUndefined();
    expect(resolvePermissionCategory('session_checkpoint')).toBe('session');
  });

  it('工具参数登记了 phase 枚举与必填 note', () => {
    const parameters = toolParameters.buildToolParameters('session_checkpoint');
    expect(parameters).toMatchObject({
      required: ['phase', 'note'],
    });
    expect(parameters?.properties['phase']).toMatchObject({
      enum: ['todo', 'in-progress', 'in-review', 'completed', 'blocked'],
    });
  });
});
