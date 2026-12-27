import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolCallRequest, ToolCallResult } from '@openAwork/agent-core';
import type * as DbModule from '../../infra/db.js';
import type * as StreamModule from '../../routes/stream.js';
import type * as ToolSandboxModule from '../../tools/tool-sandbox.js';
import type * as MessageModule from '../../message/message-v2-adapter.js';
import type * as MemoryModule from '../../memory/memory-runtime.js';
import type { ModelRouteConfig } from '../../provider/model-router.js';
import { resetDoomLoopHistory } from '../../session/doom-loop-detector.js';

const { execute, appendMessage, autoExtractMemories } = vi.hoisted(() => ({
  execute: vi.fn<(request: ToolCallRequest) => Promise<ToolCallResult>>(),
  appendMessage: vi.fn(),
  autoExtractMemories: vi.fn(),
}));

vi.mock('../../tools/tool-sandbox.js', async (importOriginal) => ({
  ...(await importOriginal<typeof ToolSandboxModule>()),
  createDefaultSandbox: () => ({ execute }),
  recordBlockedToolCallsForPendingRequest: vi.fn(),
}));

vi.mock('../../message/message-v2-adapter.js', async (importOriginal) => ({
  ...(await importOriginal<typeof MessageModule>()),
  appendSessionMessageV2: appendMessage,
}));

vi.mock('../../memory/memory-runtime.js', async (importOriginal) => ({
  ...(await importOriginal<typeof MemoryModule>()),
  autoExtractMemoriesForRequest: autoExtractMemories,
}));

// 显式隔离到内存库：即便开发 shell 继承了 OPENAWORK_DATABASE_PATH，也不能
// 让单测落到开发/线上真实库（新规则：禁止对真实 openAwork.db 做任何清理）。
delete process.env['OPENAWORK_DATABASE_PATH'];
process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

let db: typeof DbModule;
let stream: typeof StreamModule;
const USER_ID = 'terminal-instruction-user';
const SESSION_ID = 'terminal-instruction-session';

beforeAll(async () => {
  db = await import('../../infra/db.js');
  await db.connectDb();
  await db.migrate();
  await import('../../handoff/capability/builtin-instructions-impl.js');
  stream = await import('../../routes/stream.js');
  db.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    'terminal-instruction@example.com',
  ]);
  db.sqliteRun("INSERT INTO sessions (id, user_id, role_layer) VALUES (?, ?, 'reception')", [
    SESSION_ID,
    USER_ID,
  ]);
}, 60000);

afterAll(async () => {
  await db?.closeDb();
});

beforeEach(() => {
  vi.clearAllMocks();
  resetDoomLoopHistory(SESSION_ID);
});

async function runInstruction(toolName: string, result: Partial<ToolCallResult> = {}) {
  execute.mockResolvedValue({
    toolCallId: 'call-1',
    toolName,
    output: '已直接回复用户。',
    isError: false,
    durationMs: 0,
    ...result,
  });
  const events: unknown[] = [];
  const resultValue = await stream.executeToolCalls({
    clientRequestId: 'terminal-turn',
    enabledToolNames: new Set([toolName]),
    eventSequence: { value: 0 },
    runId: 'terminal-run',
    signal: new AbortController().signal,
    sessionContext: { metadataJson: '{}', roleLayer: 'reception' },
    sessionId: SESSION_ID,
    state: {
      toolCalls: new Map([['call-1', { toolName, inputText: '{}' }]]),
    },
    userId: USER_ID,
    writeChunk: (chunk) => events.push(chunk),
  });
  return { resultValue, events };
}

describe('executeToolCalls 的终结指令判定', () => {
  it('reception 的 reply_direct 成功执行 → terminalInstructionExecuted=true', async () => {
    const { resultValue, events } = await runInstruction('reply_direct');
    expect(resultValue.terminalInstructionExecuted).toBe(true);
    expect(events).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: 'tool_result' })]),
    );
    expect(appendMessage).toHaveBeenCalled();
  });

  it('终结指令失败（isError=true）不算终结，交给模型自纠', async () => {
    const { resultValue } = await runInstruction('reply_direct', {
      output: '❌ 参数无效',
      isError: true,
    });
    expect(resultValue.terminalInstructionExecuted).toBe(false);
  });

  it('reception 的非终结指令（cancel_downstream）不结束回合', async () => {
    const { resultValue } = await runInstruction('cancel_downstream');
    expect(resultValue.terminalInstructionExecuted).toBe(false);
  });
});

describe('finishTerminalInstructionTurn 行为', () => {
  const route: ModelRouteConfig = {
    apiBaseUrl: 'http://localhost',
    apiKey: 'test',
    model: 'test-model',
    providerType: 'custom',
    requestOverrides: {},
    supportsThinking: false,
    temperature: 0,
    upstreamProtocol: 'chat_completions',
  };

  beforeEach(() => {
    db.sqliteRun(
      "UPDATE sessions SET state_status = 'running', last_turn_status = NULL WHERE id = ?",
      [SESSION_ID],
    );
  });

  it('正常轮：发送 end_turn done、记录 completed、收敛 idle 并触发记忆提取', () => {
    const done: Array<Record<string, unknown>> = [];
    const flush = vi.fn();
    stream.finishTerminalInstructionTurn({
      clientRequestId: 'terminal-request',
      eventSequence: { value: 3 },
      flush,
      logContext: 'stream',
      markCompletedOutcome: true,
      metadataJson: '{}',
      route,
      runId: 'terminal-run',
      sessionId: SESSION_ID,
      setSessionIdle: true,
      userId: USER_ID,
      writeDone: (chunk) => done.push(chunk as unknown as Record<string, unknown>),
    });

    expect(flush).toHaveBeenCalledTimes(1);
    expect(done).toHaveLength(1);
    expect(done[0]).toMatchObject({
      type: 'done',
      stopReason: 'end_turn',
      requestId: 'terminal-request',
      upstreamSummary: expect.objectContaining({ stopReason: 'end_turn' }),
    });
    expect(
      db.sqliteGet<{ state_status: string; last_turn_status: string | null }>(
        'SELECT state_status, last_turn_status FROM sessions WHERE id = ?',
        [SESSION_ID],
      ),
    ).toEqual({ state_status: 'idle', last_turn_status: 'completed' });
    expect(autoExtractMemories).toHaveBeenCalledWith(
      expect.objectContaining({
        clientRequestId: 'terminal-request',
        sessionId: SESSION_ID,
        userId: USER_ID,
      }),
    );
  });

  it('续跑轮：不覆写 last_turn_status；pending 交互时保持原状态', () => {
    db.sqliteRun(
      "UPDATE sessions SET state_status = 'paused', last_turn_status = 'error' WHERE id = ?",
      [SESSION_ID],
    );
    const flush = vi.fn();
    stream.finishTerminalInstructionTurn({
      clientRequestId: 'resume-request',
      eventSequence: { value: 1 },
      flush,
      logContext: 'resume',
      markCompletedOutcome: false,
      metadataJson: '{}',
      route,
      runId: 'resume-run',
      sessionId: SESSION_ID,
      setSessionIdle: false,
      userId: USER_ID,
      writeDone: vi.fn(),
    });

    expect(flush).toHaveBeenCalledTimes(1);
    expect(
      db.sqliteGet<{ state_status: string; last_turn_status: string | null }>(
        'SELECT state_status, last_turn_status FROM sessions WHERE id = ?',
        [SESSION_ID],
      ),
    ).toEqual({ state_status: 'paused', last_turn_status: 'error' });
  });
});

describe('终结指令收尾接线（源码守卫）', () => {
  const routesDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'routes');

  it.each(['stream.ts', 'stream-runtime.ts'])(
    '%s 在 executeToolCalls 后检查 terminalInstructionExecuted 并走统一收尾',
    (file) => {
      const source = readFileSync(join(routesDir, file), 'utf8');
      expect(source).toMatch(/if \(toolCallsResult\.terminalInstructionExecuted\) \{/);
      expect(source).toMatch(/finishTerminalInstructionTurn\(\{/);
    },
  );

  it('finishTerminalInstructionTurn 发送 end_turn 终态并收敛 idle', () => {
    const source = readFileSync(join(routesDir, 'stream.ts'), 'utf8');
    const helper = source.slice(
      source.indexOf('export function finishTerminalInstructionTurn'),
      source.indexOf('function buildMissingToolArgumentsMessage'),
    );
    expect(helper).toContain("stopReason: 'end_turn'");
    expect(helper).toContain("status: 'idle'");
    expect(helper).toContain('markSessionTurnOutcome');
    expect(helper).toContain('autoExtractMemoriesForRequest');
  });
});
