/**
 * 子代理首条消息思考等级回退的回归覆盖：
 *   - 新建子代理的首条消息因上游不支持思考等级报错时，逐级降档并重试同一请求；
 *   - 已产生正文 / 工具进展后才报错，或续跑既有子代理，不触发回退；
 *   - 与思考等级无关的首条消息错误不触发回退；
 *   - 回退阶梯在最低档之后落到关闭思考。
 */
import { rmSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const runSessionInBackgroundMock = vi.hoisted(() => vi.fn());
const continueSessionFromHistoryMock = vi.hoisted(() => vi.fn());

vi.mock('../../routes/stream-runtime.js', () => ({
  continueSessionFromHistory: continueSessionFromHistoryMock,
  runSessionInBackground: runSessionInBackgroundMock,
}));

import { AgentTaskManagerImpl } from '@openAwork/agent-core';
import * as db from '../../infra/db.js';
import { appendSessionMessageV2, listSessionMessagesV2 } from '../../message/message-v2-adapter.js';
import { resolveTaskGraphProjectRoot } from '../../task/task-graph-root.js';
import {
  applyDelegatedTaskThinkingFallbackStep,
  buildDelegatedTaskThinkingFallbackSteps,
  isUnsupportedReasoningEffortError,
} from '../../task/task-thinking-effort.js';
import { runChildTaskSessionInBackground } from '../../tools/sandbox/task-background.js';

let tempDir = '';
let sequence = 0;

interface Scenario {
  childSessionId: string;
  childTaskId: string;
  parentSessionId: string;
  userId: string;
}

function seedUserAndParent(parentSessionId: string, userId: string): void {
  db.sqliteRun('INSERT INTO users (id, email, password_hash) VALUES (?, ?, ?)', [
    userId,
    `${userId}@example.com`,
    'hash',
  ]);
  db.sqliteRun(
    `INSERT INTO sessions (id, user_id, title, metadata_json, state_status)
     VALUES (?, ?, 'parent', ?, 'paused')`,
    [parentSessionId, userId, JSON.stringify({ workingDirectory: tempDir })],
  );
}

async function seedScenario(options: { existingChildMessage?: boolean } = {}): Promise<Scenario> {
  sequence += 1;
  const userId = `u-thinking-fallback-${sequence}`;
  const parentSessionId = `sess-thinking-fallback-parent-${sequence}`;
  const childSessionId = `sess-thinking-fallback-child-${sequence}`;
  const clientRequestId = `req-thinking-fallback-${sequence}`;

  seedUserAndParent(parentSessionId, userId);
  db.sqliteRun(
    `INSERT INTO sessions (id, user_id, title, metadata_json, state_status)
     VALUES (?, ?, 'child', ?, 'running')`,
    [
      childSessionId,
      userId,
      JSON.stringify({
        parentSessionId,
        createdByTool: 'task',
        taskChildRequestId: clientRequestId,
        taskCategory: 'ultrabrain',
        subagentType: 'explore',
      }),
    ],
  );
  if (options.existingChildMessage) {
    appendSessionMessageV2({
      sessionId: childSessionId,
      userId,
      role: 'user',
      content: [{ type: 'text', text: '既有子代理消息' }],
      clientRequestId: 'existing-child-request',
    });
  }

  const manager = new AgentTaskManagerImpl();
  const graphRoot = resolveTaskGraphProjectRoot(parentSessionId);
  const graph = await manager.loadOrCreate(graphRoot, parentSessionId);
  const task = manager.addTask(graph, {
    title: '思考等级回退',
    description: '测试子代理首条消息思考等级回退',
    status: 'pending',
    blockedBy: [],
    sessionId: childSessionId,
    assignedAgent: 'explore',
    priority: 'medium',
    tags: [],
  });
  manager.startTask(graph, task.id);
  await manager.save(graph);

  return { childSessionId, childTaskId: task.id, parentSessionId, userId };
}

function buildRequestData(clientRequestId: string): Record<string, unknown> {
  return {
    clientRequestId,
    message: '请执行任务',
    reasoningEffort: 'xhigh',
    thinkingEnabled: true,
    upstreamRetryMaxRetries: 1,
    webSearchEnabled: false,
  };
}

async function runChild(scenario: Scenario, requestData: Record<string, unknown>): Promise<void> {
  await runChildTaskSessionInBackground({
    assignedAgent: 'explore',
    childSessionId: scenario.childSessionId,
    childTaskId: scenario.childTaskId,
    parentSessionId: scenario.parentSessionId,
    requestData,
    taskCategory: 'ultrabrain',
    taskTitle: '思考等级回退',
    userId: scenario.userId,
  });
}

async function readTaskStatus(scenario: Scenario): Promise<string | undefined> {
  const manager = new AgentTaskManagerImpl();
  const graph = await manager.loadOrCreate(
    resolveTaskGraphProjectRoot(scenario.parentSessionId),
    scenario.parentSessionId,
  );
  return graph.tasks[scenario.childTaskId]?.status;
}

beforeAll(async () => {
  process.env['DATABASE_URL'] = ':memory:';
  tempDir = await mkdtemp(join(tmpdir(), 'openawork-subagent-thinking-fallback-'));
  await db.connectDb();
  await db.migrate();
}, 60_000);

beforeEach(() => {
  rmSync(join(tempDir, '.agentdocs'), { recursive: true, force: true });
  db.sqliteRun('DELETE FROM sessions', []);
  db.sqliteRun('DELETE FROM users', []);
  db.sqliteRun('DELETE FROM task_jobs', []);
  runSessionInBackgroundMock.mockReset();
  continueSessionFromHistoryMock.mockReset();
  continueSessionFromHistoryMock.mockResolvedValue({ statusCode: 200, stopReason: 'end_turn' });
});

afterAll(async () => {
  await db.closeDb();
  await rm(tempDir, { force: true, recursive: true });
});

describe('delegated task thinking fallback helpers', () => {
  it('按档位逐级下降，最低档之后关闭思考', () => {
    expect(buildDelegatedTaskThinkingFallbackSteps('xhigh')).toEqual([
      { thinkingEnabled: true, reasoningEffort: 'high' },
      { thinkingEnabled: true, reasoningEffort: 'medium' },
      { thinkingEnabled: true, reasoningEffort: 'low' },
      { thinkingEnabled: true, reasoningEffort: 'minimal' },
      { thinkingEnabled: false },
    ]);
    expect(buildDelegatedTaskThinkingFallbackSteps('minimal')).toEqual([
      { thinkingEnabled: false },
    ]);
    expect(buildDelegatedTaskThinkingFallbackSteps(undefined)).toEqual([]);
  });

  it('应用回退步骤时同时清掉旧版结构化 thinking 字段', () => {
    const next = applyDelegatedTaskThinkingFallbackStep(
      {
        thinking: { type: 'enabled', budgetTokens: 16384 },
        thinkingEnabled: true,
        reasoningEffort: 'xhigh',
      },
      { thinkingEnabled: true, reasoningEffort: 'high' },
    );
    expect(next).toMatchObject({ thinkingEnabled: true, reasoningEffort: 'high' });
    expect(next['thinking']).toBeUndefined();
  });

  it('识别常见上游思考等级不支持文案', () => {
    const messages = [
      "400: Unsupported parameter: 'reasoning_effort' is not supported with this model.",
      'Model does not support parameter reasoningEffort',
      "Invalid value for 'reasoning_effort': 'xhigh' is not supported with gpt-5.1.",
      "output_config.effort: Input should be 'low', 'medium', 'high' or 'max'",
      "Invalid value at 'generation_config.thinking_config.thinking_level'",
      "Invalid value: 'xhigh'. Supported values are 'low', 'medium', 'high'.",
      '思考等级不支持：xhigh',
      'invalid reasoning effort: "max"',
    ];
    for (const message of messages) {
      expect(isUnsupportedReasoningEffortError(message), message).toBe(true);
    }
    expect(isUnsupportedReasoningEffortError('upstream 502: proxy error')).toBe(false);
    expect(isUnsupportedReasoningEffortError('max_tokens must be greater than 0')).toBe(false);
    expect(isUnsupportedReasoningEffortError('')).toBe(false);
  });
});

describe('runChildTaskSessionInBackground — 新建子代理首条消息思考等级回退', () => {
  it('首条消息因思考等级不支持报错时降档重试并完成', async () => {
    const scenario = await seedScenario();
    const requestData = buildRequestData(`req-thinking-fallback-${sequence}`);
    const attempts: Array<{ reasoningEffort?: unknown; thinkingEnabled?: unknown }> = [];

    runSessionInBackgroundMock.mockImplementation(
      async (input: { requestData: Record<string, unknown> }) => {
        attempts.push({
          reasoningEffort: input.requestData['reasoningEffort'],
          thinkingEnabled: input.requestData['thinkingEnabled'],
        });
        if (attempts.length === 1) {
          return {
            statusCode: 500,
            stopReason: 'error',
            errorSummary: 'Model does not support parameter reasoningEffort',
            errorDetail: '400: Model does not support parameter reasoningEffort',
          };
        }
        return { statusCode: 200, stopReason: 'end_turn' };
      },
    );

    await runChild(scenario, requestData);

    expect(attempts).toEqual([
      { reasoningEffort: 'xhigh', thinkingEnabled: true },
      { reasoningEffort: 'high', thinkingEnabled: true },
    ]);
    expect(await readTaskStatus(scenario)).toBe('completed');
  });

  it('首条消息已产生正文进展后再报错时不回退', async () => {
    const scenario = await seedScenario();
    const requestData = buildRequestData(`req-thinking-fallback-${sequence}`);
    let callCount = 0;

    runSessionInBackgroundMock.mockImplementation(
      async (input: {
        requestData: Record<string, unknown>;
        writeChunk?: (chunk: { type: 'text_delta'; delta: string }) => void;
      }) => {
        callCount += 1;
        input.writeChunk?.({ type: 'text_delta', delta: '已有输出' });
        return {
          statusCode: 500,
          stopReason: 'error',
          errorSummary: 'Model does not support parameter reasoningEffort',
          errorDetail: '400: Model does not support parameter reasoningEffort',
        };
      },
    );

    await runChild(scenario, requestData);

    expect(callCount).toBe(1);
    expect(await readTaskStatus(scenario)).toBe('failed');
  });

  it('续跑既有子代理（已有历史消息）时不触发首条消息回退', async () => {
    const scenario = await seedScenario({ existingChildMessage: true });
    const requestData = buildRequestData(`req-thinking-fallback-${sequence}`);
    let callCount = 0;

    runSessionInBackgroundMock.mockImplementation(async () => {
      callCount += 1;
      return {
        statusCode: 500,
        stopReason: 'error',
        errorSummary: 'Model does not support parameter reasoningEffort',
        errorDetail: '400: Model does not support parameter reasoningEffort',
      };
    });

    await runChild(scenario, requestData);

    expect(callCount).toBe(1);
    expect(await readTaskStatus(scenario)).toBe('failed');
  });

  it('与思考等级无关的首条消息错误不回退', async () => {
    const scenario = await seedScenario();
    const requestData = buildRequestData(`req-thinking-fallback-${sequence}`);
    let callCount = 0;

    runSessionInBackgroundMock.mockImplementation(async () => {
      callCount += 1;
      return {
        statusCode: 500,
        stopReason: 'error',
        errorSummary: '上游服务内部错误',
        errorDetail: '502: proxy error',
      };
    });

    await runChild(scenario, requestData);

    expect(callCount).toBe(1);
    expect(await readTaskStatus(scenario)).toBe('failed');
  });

  it('抛出异常形式的思考等级错误同样回退', async () => {
    const scenario = await seedScenario();
    const requestData = buildRequestData(`req-thinking-fallback-${sequence}`);
    const attempts: unknown[] = [];

    runSessionInBackgroundMock.mockImplementation(
      async (input: { requestData: Record<string, unknown> }) => {
        attempts.push(input.requestData['reasoningEffort']);
        if (attempts.length === 1) {
          throw new Error('400: Unsupported reasoning_effort value');
        }
        return { statusCode: 200, stopReason: 'end_turn' };
      },
    );

    await runChild(scenario, requestData);

    expect(attempts).toEqual(['xhigh', 'high']);
    expect(await readTaskStatus(scenario)).toBe('completed');
  });

  it('所有档位都不支持时最终关闭思考并清理失败请求工件', async () => {
    const scenario = await seedScenario();
    const requestData = buildRequestData(`req-thinking-fallback-${sequence}`);
    const attempts: Array<{ reasoningEffort?: unknown; thinkingEnabled?: unknown }> = [];

    runSessionInBackgroundMock.mockImplementation(
      async (input: { requestData: Record<string, unknown> }) => {
        attempts.push({
          reasoningEffort: input.requestData['reasoningEffort'],
          thinkingEnabled: input.requestData['thinkingEnabled'],
        });
        if (input.requestData['thinkingEnabled'] === false) {
          appendSessionMessageV2({
            sessionId: scenario.childSessionId,
            userId: scenario.userId,
            role: 'assistant',
            content: [{ type: 'text', text: '关闭思考后完成' }],
            clientRequestId: String(input.requestData['clientRequestId']),
            status: 'final',
          });
          return { statusCode: 200, stopReason: 'end_turn' };
        }
        return {
          statusCode: 500,
          stopReason: 'error',
          errorSummary: 'Unsupported reasoning_effort',
          errorDetail: '400: Unsupported reasoning_effort',
        };
      },
    );

    await runChild(scenario, requestData);

    expect(attempts.map((attempt) => attempt.reasoningEffort)).toEqual([
      'xhigh',
      'high',
      'medium',
      'low',
      'minimal',
      undefined,
    ]);
    expect(attempts.at(-1)?.thinkingEnabled).toBe(false);
    expect(await readTaskStatus(scenario)).toBe('completed');
    expect(
      listSessionMessagesV2({
        sessionId: scenario.childSessionId,
        userId: scenario.userId,
        statuses: ['final'],
      }).some((message) => message.role === 'assistant'),
    ).toBe(true);
  });
});
