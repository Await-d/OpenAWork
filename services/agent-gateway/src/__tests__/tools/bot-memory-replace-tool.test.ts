import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolvePermissionCategory, type ToolCallRequest } from '@openAwork/agent-core';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as BotStoreModule from '../../bot/bot-store.js';
import type * as BotMemoryStoreModule from '../../bot/bot-memory-store.js';
import type * as BotHandlerModule from '../../tools/sandbox/handlers/bot.js';
import type * as PermissionModule from '../../permission/tool-permission-derivers.js';
import type * as SandboxContextModule from '../../tools/sandbox/context.js';
import type * as ToolParametersModule from '../../tools/tool-parameters/index.js';

const dataDir = mkdtempSync(join(tmpdir(), 'openawork-bot-memory-tool-'));

process.env['AI_API_BASE_URL'] = '';
process.env['AI_API_KEY'] = '';
process.env['AI_DEFAULT_MODEL'] = '';
process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'bot-memory-tool-test-secret-1234567890';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';
process.env['OPENAWORK_DATA_DIR'] = dataDir;

const USER_ID = 'u-bot-memory-tool';
const SESSION_ID = 'sess-bot-memory-tool';

let dbModule: typeof DbModule;
let botStore: typeof BotStoreModule;
let memoryStore: typeof BotMemoryStoreModule;
let botHandler: typeof BotHandlerModule;
let permission: typeof PermissionModule;
let toolParameters: typeof ToolParametersModule;
let botId = '';

function makeContext(
  rawInput: Record<string, unknown>,
): SandboxContextModule.SandboxHandlerContext {
  const request: ToolCallRequest = {
    rawInput,
    toolCallId: 'tc-bot-memory',
    toolName: 'bot_memory_replace',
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
  botStore = await import('../../bot/bot-store.js');
  memoryStore = await import('../../bot/bot-memory-store.js');
  botHandler = await import('../../tools/sandbox/handlers/bot.js');
  permission = await import('../../permission/tool-permission-derivers.js');
  toolParameters = await import('../../tools/tool-parameters/index.js');
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM bot_autonomy_settings');
  dbModule.sqliteRun('DELETE FROM bot_memory_revisions');
  dbModule.sqliteRun('DELETE FROM bot_who_can_ask');
  dbModule.sqliteRun('DELETE FROM bot_triggers');
  dbModule.sqliteRun('DELETE FROM bots');
  dbModule.sqliteRun('DELETE FROM sessions');
  dbModule.sqliteRun('DELETE FROM team_audit_logs');
  dbModule.sqliteRun('DELETE FROM users');
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    'bot-memory-tool@example.com',
  ]);
  const bot = botStore.createBot(USER_ID, { name: '记忆助手', memory: '旧记忆' });
  botId = bot.id;
  dbModule.sqliteRun(
    "INSERT INTO sessions (id, user_id, title, metadata_json, state_status) VALUES (?, ?, 'bot', ?, 'idle')",
    [SESSION_ID, USER_ID, JSON.stringify({ botId })],
  );
});

afterAll(async () => {
  await dbModule.closeDb();
});

describe('bot_memory_replace 工具', () => {
  it('Bot 会话中写回记忆并自动留存旧版本历史', async () => {
    const result = await botHandler.handleBotMemoryReplaceTool(
      makeContext({ memory: '新记忆', reason: '整理会话要点' }),
    );

    expect(result?.isError).toBe(false);
    const payload = JSON.parse(String(result?.output)) as { ok: boolean; memory: string };
    expect(payload).toEqual({ ok: true, memory: '新记忆' });
    expect(botStore.getBotById(USER_ID, botId)?.memory).toBe('新记忆');

    const revisions = memoryStore.listBotMemoryRevisions({ ownerUserId: USER_ID, botId });
    expect(revisions).toHaveLength(1);
    expect(revisions[0]?.memory).toBe('旧记忆');
    expect(revisions[0]?.reason).toContain('整理会话要点');
  });

  it('非 Bot 会话调用返回明确错误', async () => {
    dbModule.sqliteRun('UPDATE sessions SET metadata_json = ? WHERE id = ?', ['{}', SESSION_ID]);
    const result = await botHandler.handleBotMemoryReplaceTool(makeContext({ memory: '新记忆' }));
    expect(result?.isError).toBe(true);
    expect(String(result?.output)).toContain('不是 Bot 会话');
    expect(botStore.getBotById(USER_ID, botId)?.memory).toBe('旧记忆');
  });

  it('参数不合法（空 memory）返回校验错误且不写记忆', async () => {
    const result = await botHandler.handleBotMemoryReplaceTool(makeContext({ memory: '   ' }));
    expect(result?.isError).toBe(true);
    expect(String(result?.output)).toContain('bot_memory_replace');
    expect(botStore.getBotById(USER_ID, botId)?.memory).toBe('旧记忆');
  });

  it('权限归入 session 类（默认 ask），派生 scope 为 bot:<session>:memory', () => {
    expect(resolvePermissionCategory('bot_memory_replace')).toBe('session');
    const context = permission.buildToolPermissionRequestContext({
      rawInput: { memory: '新记忆' },
      sessionId: SESSION_ID,
      sshManaged: false,
      toolName: 'bot_memory_replace',
    });
    expect(context).toMatchObject({
      riskLevel: 'medium',
      scope: `bot:${SESSION_ID}:memory`,
    });
    expect(context?.approvalDefault).toBeUndefined();
  });

  it('工具参数 schema 登记了必填 memory 与长度上限', () => {
    const parameters = toolParameters.buildToolParameters('bot_memory_replace');
    expect(parameters).toMatchObject({
      required: ['memory'],
      additionalProperties: false,
    });
    expect(parameters?.properties['memory']).toMatchObject({
      type: 'string',
      minLength: 1,
      maxLength: 100_000,
    });
  });
});
