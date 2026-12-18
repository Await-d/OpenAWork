import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkflowLogger, createRequestContext } from '@openAwork/logger';
import type { ToolCallRequest, ToolCallResult } from '@openAwork/agent-core';
import type { RunEvent, StreamChunk } from '@openAwork/shared';
import type * as ToolSandboxModule from '../../tools/tool-sandbox.js';
import { deriveRunEventBookend } from '../../session/run-event-envelope.js';
import { subscribeSessionRunEvents } from '../../session/session-run-events.js';
import { appendSessionMessageV2, listSessionMessagesV2 } from '../../message/message-v2-adapter.js';
import { runModelRound } from '../../routes/stream-model-round.js';
import {
  handleStreamRequest,
  loadSessionContext,
  streamRequestSchema,
  type StreamRequest,
} from '../../routes/stream.js';
import { resumeAnsweredQuestionRequest } from '../../routes/stream-runtime.js';
import type { ModelRouteConfig } from '../../provider/model-router.js';
import * as db from '../../infra/db.js';

type UpstreamFinish = {
  readonly usage: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly totalTokens: number;
  };
};

type StubStreamInput = {
  readonly messages: readonly unknown[];
  readonly onFinish?: (value: UpstreamFinish) => void;
  readonly signal?: AbortSignal;
  readonly system?: unknown;
};

type StubStreamCall = {
  readonly messages: string;
  readonly system: string;
};

const streamStub = vi.hoisted(() => {
  const calls: StubStreamCall[] = [];
  const noOpAbort = (): void => undefined;
  return {
    abort: noOpAbort,
    calls,
    emitContextLimitOnFirst: false,
    emitHighUsageOnFirst: false,
    firstChunks: undefined as StreamChunk[] | undefined,
  };
});

const compactionStub = vi.hoisted(() => ({
  overflow: vi.fn(),
  proactive: vi.fn(),
}));

const providerCatalogStub = vi.hoisted(() => ({
  getChatProvider: vi.fn(),
  getProviderForSelection: vi.fn(),
}));

vi.mock('../../compaction/auto-compaction-trigger.js', () => ({
  triggerOverflowCompaction: compactionStub.overflow,
  triggerProactiveCompaction: compactionStub.proactive,
}));

vi.mock('../../provider/provider-catalog.js', () => providerCatalogStub);

const executeTool = vi.hoisted(() =>
  vi.fn<(request: ToolCallRequest) => Promise<ToolCallResult>>(),
);

vi.mock('../../tools/tool-sandbox.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ToolSandboxModule>();
  return {
    ...actual,
    createDefaultSandbox: (...args: Parameters<typeof actual.createDefaultSandbox>) => {
      const sandbox = actual.createDefaultSandbox(...args);
      vi.spyOn(sandbox, 'execute').mockImplementation(executeTool);
      return sandbox;
    },
  };
});

vi.mock('../../v2-runtime/upstream/index.js', async () => {
  // eslint-disable-next-line @typescript-eslint/consistent-type-imports -- typeof import() 是 vitest mock 常见模式
  const actual = await vi.importActual<typeof import('../../v2-runtime/upstream/index.js')>(
    '../../v2-runtime/upstream/index.js',
  );
  const { Stream } = await import('effect');
  return {
    ...actual,
    runUpstreamStream(input: StubStreamInput) {
      const callIndex = streamStub.calls.length;
      streamStub.calls.push({
        messages: JSON.stringify(input.messages),
        system: JSON.stringify(input.system ?? null),
      });
      streamStub.abort();
      if (input.signal?.aborted) {
        const error = new Error('task-5 aborted upstream stream');
        error.name = 'AbortError';
        return Stream.fail(error);
      }
      if (streamStub.emitContextLimitOnFirst && callIndex === 0) {
        return Stream.fail(new Error('context length 1,000 maximum 100'));
      }
      const inputTokens = streamStub.emitHighUsageOnFirst && callIndex === 0 ? 1_000_000 : 2;
      input.onFinish?.({ usage: { inputTokens, outputTokens: 1, totalTokens: inputTokens + 1 } });
      return Stream.fromIterable<StreamChunk>(
        (callIndex === 0 ? streamStub.firstChunks : undefined) ?? [
          { type: 'text_delta', delta: 'ok' },
          { type: 'done', stopReason: 'end_turn' },
        ],
      );
    },
  };
});

const userId = 'task-5-preflight-user';
const sessionId = 'task-5-preflight-session';
const route: ModelRouteConfig = {
  model: 'stub-model',
  apiBaseUrl: 'http://127.0.0.1:1',
  apiKey: 'stub',
  contextWindow: 2_000,
  maxTokens: 100,
  temperature: 0,
  upstreamProtocol: 'chat_completions',
  requestOverrides: {},
  providerType: 'custom',
  supportsThinking: false,
};

let previousDatabasePath: string | undefined;
let previousAllowInsecureLocalhost: string | undefined;
let temporaryDatabaseDirectory = '';

function configureProvider(): void {
  const provider = {
    baseUrl: 'http://127.0.0.1:1',
    createdAt: '2026-08-16T00:00:00.000Z',
    defaultModels: [{ enabled: true, id: 'stub-model', label: 'stub-model' }],
    enabled: true,
    id: 'task-5-provider',
    name: 'Task 5 stream provider',
    type: 'custom',
    updatedAt: '2026-08-16T00:00:00.000Z',
  };
  providerCatalogStub.getChatProvider.mockResolvedValue({ modelId: 'stub-model', provider });
  providerCatalogStub.getProviderForSelection.mockResolvedValue({
    modelId: 'stub-model',
    provider,
  });
}

function seedSession(): void {
  db.sqliteRun('DELETE FROM sessions WHERE id = ?', [sessionId]);
  db.sqliteRun('DELETE FROM users WHERE id = ?', [userId]);
  db.sqliteRun('INSERT INTO users (id, email, password_hash) VALUES (?, ?, ?)', [
    userId,
    `${userId}@test`,
    'x',
  ]);
  db.sqliteRun('INSERT INTO sessions (id, user_id, title, metadata_json) VALUES (?, ?, ?, ?)', [
    sessionId,
    userId,
    'preflight',
    '{}',
  ]);
}

function appendUserMessage(input: { clientRequestId: string; text: string }): void {
  appendSessionMessageV2({
    sessionId,
    userId,
    role: 'user',
    content: [{ type: 'text', text: input.text }],
    clientRequestId: input.clientRequestId,
  });
}

function requestData(clientRequestId = 'task-5-request'): StreamRequest {
  return streamRequestSchema.parse({
    clientRequestId,
    message: 'hello',
    model: 'stub-model',
    providerId: 'task-5-provider',
  });
}

function sessionContext() {
  const context = loadSessionContext(sessionId, userId);
  if (!context) {
    throw new Error('任务 5 测试会话未能从 SQLite 重载');
  }
  return context;
}

async function runRound(
  input: {
    readonly beforeUpstreamCall?: (renderedMessageTokens: number) => Promise<boolean>;
    readonly injectedPrompt?: string;
    readonly startWorkContext?: string;
    readonly syntheticContinuationPrompt?: string;
    readonly workspaceCtx?: string | null;
  } = {},
) {
  const chunks: unknown[] = [];
  const result = await runModelRound({
    beforeUpstreamCall: input.beforeUpstreamCall,
    clientRequestId: 'task-5-request',
    ctx: createRequestContext('POST', '/stream', {}, '127.0.0.1'),
    enabledTools: [],
    eventSequence: { value: 0 },
    injectedPrompt: input.injectedPrompt,
    requestData: requestData(),
    round: 1,
    route,
    runId: 'task-5-run',
    sessionContext: sessionContext(),
    sessionId,
    signal: new AbortController().signal,
    startWorkContext: input.startWorkContext,
    syntheticContinuationPrompt: input.syntheticContinuationPrompt,
    transport: 'SSE',
    userId,
    wl: new WorkflowLogger(),
    workspaceCtx: input.workspaceCtx ?? null,
    writeChunk: (chunk) => chunks.push(chunk),
  });
  return { chunks, result };
}

async function capturePreflightTokens(
  input: {
    readonly injectedPrompt?: string;
    readonly startWorkContext?: string;
    readonly syntheticContinuationPrompt?: string;
    readonly workspaceCtx?: string | null;
  } = {},
): Promise<number> {
  seedSession();
  appendUserMessage({ clientRequestId: 'task-5-request', text: 'hello' });
  streamStub.calls.length = 0;
  let renderedTokens = 0;
  const { result } = await runRound({
    ...input,
    beforeUpstreamCall: async (tokens) => {
      renderedTokens = tokens;
      return false;
    },
  });
  expect(result.stopReason).toBe('end_turn');
  return renderedTokens;
}

function isTerminal(event: RunEvent): boolean {
  return deriveRunEventBookend(event)?.terminal === true;
}

async function runHandleStreamRequest(signal?: AbortSignal) {
  const chunks: RunEvent[] = [];
  const result = await handleStreamRequest({
    headers: {},
    ip: '127.0.0.1',
    method: 'POST',
    path: '/sessions/task-5-preflight-session/stream',
    requestData: requestData(),
    sessionContext: sessionContext(),
    sessionId,
    signal,
    transport: 'SSE',
    user: { email: `${userId}@test`, sub: userId },
    writeChunk: (chunk) => chunks.push(chunk),
  });
  return { chunks, result };
}

async function runEntry(entry: 'stream' | 'resume'): Promise<RunEvent[]> {
  const events: RunEvent[] = [];
  const unsubscribe = subscribeSessionRunEvents(sessionId, (event) => events.push(event));
  try {
    if (entry === 'stream') {
      await runHandleStreamRequest();
    } else {
      await resumeAnsweredQuestionRequest({
        answerOutput: 'answer',
        payload: {
          clientRequestId: 'task-5-request',
          nextRound: 1,
          rawInput: {},
          requestData: requestData(),
          toolCallId: 'q',
          toolName: 'question',
        },
        sessionId,
        userId,
      });
    }
    return events;
  } finally {
    unsubscribe();
  }
}

function stubOverflowRecovery(): void {
  compactionStub.overflow.mockResolvedValue({
    metadataJson: '{}',
    syntheticContinuationPrompt: '<task5-overflow-continuation>',
    triggered: true,
    recovered: true,
  });
}

const toolCall: StreamChunk = {
  type: 'tool_call_delta',
  toolCallId: 'task5-file-call',
  toolName: 'read',
  inputDelta: '{"filePath":"task5-fixture.txt"}',
};

beforeAll(async () => {
  previousDatabasePath = process.env['OPENAWORK_DATABASE_PATH'];
  previousAllowInsecureLocalhost = process.env['OPENAWORK_ALLOW_INSECURE_LOCALHOST_PROVIDER'];
  process.env['OPENAWORK_ALLOW_INSECURE_LOCALHOST_PROVIDER'] = '1';
  temporaryDatabaseDirectory = await mkdtemp(join(tmpdir(), 'openawork-task-5-stream-'));
  await db.closeDb();
  process.env['OPENAWORK_DATABASE_PATH'] = join(temporaryDatabaseDirectory, 'gateway.sqlite');
  await db.connectDb();
  await db.migrate();
});

beforeEach(() => {
  compactionStub.overflow.mockReset();
  compactionStub.proactive.mockReset();
  compactionStub.overflow.mockResolvedValue({ metadataJson: '{}', triggered: false });
  compactionStub.proactive.mockResolvedValue({ metadataJson: '{}', triggered: false });
  providerCatalogStub.getChatProvider.mockReset();
  providerCatalogStub.getProviderForSelection.mockReset();
  configureProvider();
  streamStub.abort = () => undefined;
  streamStub.calls.length = 0;
  streamStub.emitContextLimitOnFirst = false;
  streamStub.emitHighUsageOnFirst = false;
  streamStub.firstChunks = undefined;
  executeTool.mockReset();
  executeTool.mockImplementation(async (request) => ({
    toolCallId: request.toolCallId,
    toolName: request.toolName,
    output: '<task5-tool-result>',
    isError: false,
    durationMs: 0,
  }));
  seedSession();
  appendUserMessage({ clientRequestId: 'task-5-request', text: 'hello' });
});

afterAll(async () => {
  await db.closeDb();
  if (previousDatabasePath === undefined) {
    delete process.env['OPENAWORK_DATABASE_PATH'];
  } else {
    process.env['OPENAWORK_DATABASE_PATH'] = previousDatabasePath;
  }
  if (previousAllowInsecureLocalhost === undefined) {
    delete process.env['OPENAWORK_ALLOW_INSECURE_LOCALHOST_PROVIDER'];
  } else {
    process.env['OPENAWORK_ALLOW_INSECURE_LOCALHOST_PROVIDER'] = previousAllowInsecureLocalhost;
  }
  await rm(temporaryDatabaseDirectory, { force: true, recursive: true });
  await db.connectDb();
});

// 该 seam 直接跑真实的 `runModelRound` / `handleStreamRequest` 全链路（含 SQLite
// 与模块冷加载）：安静环境单例 3–7s，高负载下会被放大数倍——实测曾越过 30s 全局
// 上限而假红（单跑同一用例稳定通过）。这里单独放宽到 60s；真正的挂起类缺陷仍会在
// 60s 后失败，不会因此被掩盖。
describe('任务5 stream preflight seam', { timeout: 60_000 }, () => {
  it('在真实 runModelRound route seam 的上游调用前执行一次渲染消息检查', async () => {
    let renderedTokens = 0;
    const chunks: unknown[] = [];
    const result = await runModelRound({
      clientRequestId: 'task-5-request',
      enabledTools: [],
      eventSequence: { value: 0 },
      requestData: streamRequestSchema.parse({
        message: 'hello',
        clientRequestId: 'task-5-request',
        model: 'stub-model',
      }),
      round: 1,
      route,
      runId: 'task-5-run',
      signal: new AbortController().signal,
      sessionContext: { metadataJson: '{}' },
      sessionId,
      transport: 'SSE',
      userId,
      wl: new WorkflowLogger(),
      ctx: createRequestContext('POST', '/stream', {}, '127.0.0.1'),
      workspaceCtx: null,
      beforeUpstreamCall: async (tokens) => {
        renderedTokens = tokens;
        return false;
      },
      writeChunk: (chunk) => chunks.push(chunk),
    });
    expect(renderedTokens).toBeGreaterThan(0);
    expect(streamStub.calls).toHaveLength(1);
    expect(result.stopReason).toBe('end_turn');
    expect(result.statusCode).not.toBe(502);
    expect(chunks).not.toContainEqual(expect.objectContaining({ type: 'error' }));
  });

  it('stable system、dynamic system、synthetic context 和 synthetic continuation 均改变 preflight token 输入', async () => {
    const baseline = await capturePreflightTokens();
    const stableSystem = await capturePreflightTokens({
      workspaceCtx: '<task5-stable-system>'.repeat(1_000),
    });
    const dynamicSystem = await capturePreflightTokens({
      startWorkContext: '<task5-dynamic-system>'.repeat(1_000),
    });
    const syntheticContext = await capturePreflightTokens({
      injectedPrompt: '<task5-synthetic-context>'.repeat(1_000),
    });
    const syntheticContinuation = await capturePreflightTokens({
      syntheticContinuationPrompt: '<task5-synthetic-continuation>'.repeat(1_000),
    });

    expect(stableSystem).toBeGreaterThan(baseline);
    expect(dynamicSystem).toBeGreaterThan(baseline);
    expect(syntheticContext).toBeGreaterThan(baseline);
    expect(syntheticContinuation).toBeGreaterThan(baseline);
  });

  it('beforeUpstreamCall 返回 true 后从 SQLite 重载投影，且仅触发一次 hook 与一次主对话 upstream', async () => {
    const projectionMarker = '<task5-sqlite-projected-turn>'.repeat(400);
    let hookCalls = 0;

    const { chunks, result } = await runRound({
      beforeUpstreamCall: async () => {
        hookCalls += 1;
        appendUserMessage({
          clientRequestId: 'task-5-projection-request',
          text: projectionMarker,
        });
        return true;
      },
    });

    expect(hookCalls).toBe(1);
    expect(streamStub.calls).toHaveLength(1);
    expect(streamStub.calls[0]?.messages).toContain(projectionMarker);
    expect(result).toMatchObject({ statusCode: 200, stopReason: 'end_turn' });
    expect(chunks).not.toContainEqual(expect.objectContaining({ type: 'error' }));
    expect(result.statusCode).not.toBe(502);
  });

  it('压缩未提交但补投了子任务时，当前请求重读通知且只调用一次模型', async () => {
    const { deliverTaskCompletion } = await import('../../task/task-job-delivery.js');
    const { beginCompactionSnapshot } =
      await import('../../compaction/compaction-write-barrier.js');
    const text = 'child-result-before-upstream';
    compactionStub.proactive.mockImplementationOnce(async () => {
      const release = beginCompactionSnapshot({ sessionId, userId });
      let historyChanged: boolean;
      try {
        await deliverTaskCompletion({
          agent: 'explore',
          childSessionId: 'preflight-child',
          notificationId: 'task-job:preflight-child',
          parentSessionId: sessionId,
          state: 'done',
          text,
          userId,
        });
      } finally {
        historyChanged = release();
      }
      return { metadataJson: '{}', triggered: false, historyChanged };
    });
    const { result } = await runHandleStreamRequest();
    expect(result.statusCode).toBe(200);
    expect(compactionStub.proactive).toHaveBeenCalledTimes(1);
    expect(streamStub.calls).toHaveLength(1);
    expect(streamStub.calls[0]?.messages).toContain(text);
  });

  it('handleStreamRequest 的首轮 compaction replay 只启动一次主对话 stream 并以 end_turn 完成', async () => {
    compactionStub.proactive.mockResolvedValue({ metadataJson: '{}', triggered: true });

    const { chunks, result } = await runHandleStreamRequest();

    expect(compactionStub.proactive).toHaveBeenCalledTimes(1);
    expect(streamStub.calls).toHaveLength(1);
    expect(result).toMatchObject({ statusCode: 200, stopReason: 'end_turn' });
    expect(chunks).toContainEqual(
      expect.objectContaining({ type: 'done', stopReason: 'end_turn' }),
    );
  });

  it('handleStreamRequest 在 usage overflow compaction replay 中仅运行两次主对话，并将 continuation 投影到第二轮', async () => {
    const continuationMarker = '<task5-overflow-continuation>';
    streamStub.emitHighUsageOnFirst = true;
    compactionStub.overflow.mockResolvedValue({
      metadataJson: '{}',
      syntheticContinuationPrompt: continuationMarker,
      triggered: true,
    });

    const { chunks, result } = await runHandleStreamRequest();

    expect(compactionStub.overflow).toHaveBeenCalledTimes(1);
    expect(streamStub.calls).toHaveLength(2);
    expect(streamStub.calls[1]?.messages).toContain(continuationMarker);
    expect(result).toMatchObject({ statusCode: 200, stopReason: 'end_turn' });
    expect(chunks).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: 'text_delta', round: 2 })]),
    );
    expect(chunks.filter(isTerminal)).toEqual([
      expect.objectContaining({ type: 'done', stopReason: 'end_turn' }),
    ]);
    expect(chunks.at(-1)).toMatchObject({ type: 'done' });
  });

  it.each(['stream', 'resume'] as const)(
    '%s 溢出恢复后只执行一次已完成的工具调用，下一轮拿到调用和结果',
    async (entry) => {
      streamStub.emitHighUsageOnFirst = true;
      streamStub.firstChunks = [toolCall, { type: 'done', stopReason: 'tool_use' }];
      stubOverflowRecovery();

      const events = await runEntry(entry);

      expect(compactionStub.overflow).toHaveBeenCalledTimes(1);
      expect(executeTool).toHaveBeenCalledTimes(1);
      expect(events.filter((event) => event.type === 'tool_result')).toContainEqual(
        expect.objectContaining({ toolCallId: 'task5-file-call', isError: false }),
      );
      expect(streamStub.calls).toHaveLength(2);
      expect(streamStub.calls[1]?.messages).toContain('task5-fixture.txt');
      expect(streamStub.calls[1]?.messages).toContain('<task5-tool-result>');
      expect(events.filter(isTerminal)).toEqual([
        expect.objectContaining({ type: 'done', stopReason: 'end_turn' }),
      ]);
    },
  );

  it.each(['stream', 'resume'] as const)(
    '%s 溢出恢复后的工具需要审批时暂停，等待用户决定后才开下一轮',
    async (entry) => {
      streamStub.emitHighUsageOnFirst = true;
      streamStub.firstChunks = [toolCall, { type: 'done', stopReason: 'tool_use' }];
      stubOverflowRecovery();
      executeTool.mockResolvedValueOnce({
        toolCallId: 'task5-file-call',
        toolName: 'read',
        output: 'Approval required',
        isError: true,
        durationMs: 0,
        pendingPermissionRequestId: 'task5-pending-approval',
      });

      const events = await runEntry(entry);

      expect(compactionStub.overflow).toHaveBeenCalledTimes(1);
      expect(executeTool).toHaveBeenCalledTimes(1);
      expect(streamStub.calls).toHaveLength(1);
      expect(events.at(-1)).toMatchObject({ type: 'done', stopReason: 'tool_permission' });
      expect(events.filter(isTerminal)).toHaveLength(0);
    },
  );

  it.each([
    ['stream', true],
    ['stream', false],
    ['resume', true],
    ['resume', false],
  ] as const)(
    '%s 保留失败轮的部分正文且不执行未完成的工具调用（恢复成功：%s）',
    async (entry, recovered) => {
      const partialText = '<task5-partial-text>';
      const partialToolId = 'task5-incomplete-call';
      streamStub.firstChunks = [
        { type: 'text_delta', delta: partialText },
        {
          type: 'tool_call_delta',
          toolCallId: partialToolId,
          toolName: 'read',
          inputDelta: '{"filePath":"',
        },
        { type: 'error', code: 'MODEL_ERROR', message: 'context length 1,000 maximum 100' },
        { type: 'done', stopReason: 'tool_use' },
      ];
      if (recovered) stubOverflowRecovery();

      const events = await runEntry(entry);

      expect(compactionStub.overflow).toHaveBeenCalledTimes(1);
      expect(executeTool).not.toHaveBeenCalled();
      expect(streamStub.calls).toHaveLength(recovered ? 2 : 1);
      if (recovered) {
        expect(streamStub.calls[1]?.messages).not.toContain(partialToolId);
        expect(streamStub.calls[1]?.messages).not.toContain(partialText);
      }
      expect(events.filter(isTerminal)).toEqual([
        recovered
          ? expect.objectContaining({ type: 'done', stopReason: 'end_turn' })
          : expect.objectContaining({ type: 'error', code: 'MODEL_ERROR' }),
      ]);
      const content = listSessionMessagesV2({ sessionId, userId })
        .filter((message) => message.role === 'assistant')
        .flatMap((message) => message.content);
      expect(content).toContainEqual({ type: 'text', text: partialText });
      expect(content).not.toContainEqual(
        expect.objectContaining({ type: 'tool_call', toolCallId: partialToolId }),
      );
      expect(content).toContainEqual(
        recovered
          ? { type: 'text', text: 'ok' }
          : expect.objectContaining({
              type: 'text',
              text: expect.stringContaining('[错误: V2_MODEL_ERROR]'),
            }),
      );
    },
  );

  it.each(['stream', 'resume'] as const)(
    '%s 在上游拒绝上下文后恢复，第二轮输出之后才发布终态',
    async (entry) => {
      streamStub.emitContextLimitOnFirst = true;
      compactionStub.overflow.mockResolvedValue({
        metadataJson: '{}',
        triggered: true,
        recovered: true,
      });
      const events: RunEvent[] = [];
      const unsubscribe = subscribeSessionRunEvents(sessionId, (event) => events.push(event));
      try {
        if (entry === 'stream') {
          const { result } = await runHandleStreamRequest();
          expect(result).toMatchObject({ statusCode: 200, stopReason: 'end_turn' });
        } else {
          await resumeAnsweredQuestionRequest({
            answerOutput: 'answer',
            payload: {
              clientRequestId: 'task-5-request',
              nextRound: 1,
              rawInput: {},
              requestData: requestData(),
              toolCallId: 'q',
              toolName: 'question',
            },
            sessionId,
            userId,
          });
        }
      } finally {
        unsubscribe();
      }

      expect(compactionStub.overflow).toHaveBeenCalledTimes(1);
      expect(streamStub.calls).toHaveLength(2);
      expect(events).toContainEqual(expect.objectContaining({ type: 'text_delta', round: 2 }));
      expect(events.filter(isTerminal)).toEqual([
        expect.objectContaining({ type: 'done', stopReason: 'end_turn' }),
      ]);
      expect(events.at(-1)).toMatchObject({ type: 'done' });
    },
  );

  it.each(['stream', 'resume'] as const)(
    '%s overflow 失败不因 triggered 继续运行且采用最新 metadata',
    async (entry) => {
      streamStub.emitContextLimitOnFirst = true;
      compactionStub.overflow.mockResolvedValue({
        metadataJson: '{"cooldown":true}',
        triggered: true,
        recovered: false,
      });
      if (entry === 'stream') {
        await runHandleStreamRequest();
      } else {
        await resumeAnsweredQuestionRequest({
          answerOutput: 'answer',
          payload: {
            clientRequestId: 'task-5-request',
            nextRound: 1,
            rawInput: {},
            requestData: requestData(),
            toolCallId: 'q',
            toolName: 'question',
          },
          sessionId,
          userId,
        });
      }
      expect(compactionStub.overflow).toHaveBeenCalledTimes(1);
      expect(streamStub.calls).toHaveLength(1);
    },
  );

  it.each(['stream', 'resume'] as const)(
    '%s proactive 失败不递归且同轮 overflow 收到新冷却 metadata',
    async (entry) => {
      streamStub.emitContextLimitOnFirst = true;
      compactionStub.proactive.mockResolvedValue({
        metadataJson: '{"cooldown":true}',
        triggered: false,
      });
      compactionStub.overflow.mockResolvedValue({
        metadataJson: '{"cooldown":true}',
        triggered: false,
        recovered: false,
      });
      if (entry === 'stream') {
        await runHandleStreamRequest();
      } else {
        await resumeAnsweredQuestionRequest({
          answerOutput: 'answer',
          payload: {
            clientRequestId: 'task-5-request',
            nextRound: 1,
            rawInput: {},
            requestData: requestData(),
            toolCallId: 'q',
            toolName: 'question',
          },
          sessionId,
          userId,
        });
      }
      expect(compactionStub.proactive).toHaveBeenCalledTimes(1);
      expect(compactionStub.overflow).toHaveBeenCalledWith(
        expect.objectContaining({ metadataJson: '{"cooldown":true}' }),
      );
      expect(streamStub.calls).toHaveLength(1);
    },
  );

  it('permission answer resume 经 continueFromApprovedToolResult 只运行一次主对话并结束会话', async () => {
    const observedEvents: unknown[] = [];
    const { subscribeSessionRunEvents } = await import('../../session/session-run-events.js');
    const unsubscribe = subscribeSessionRunEvents(sessionId, (event) => observedEvents.push(event));
    try {
      await resumeAnsweredQuestionRequest({
        answerOutput: '<task5-permission-answer>',
        payload: {
          clientRequestId: 'task-5-request',
          nextRound: 1,
          rawInput: {},
          requestData: requestData(),
          toolCallId: 'task-5-permission-call',
          toolName: 'question',
        },
        sessionId,
        userId,
      });
    } finally {
      unsubscribe();
    }

    const persistedState = db.sqliteGet<{ state_status: string }>(
      'SELECT state_status FROM sessions WHERE id = ?',
      [sessionId],
    );
    expect(streamStub.calls).toHaveLength(1);
    expect(observedEvents).toContainEqual(
      expect.objectContaining({ type: 'done', stopReason: 'end_turn' }),
    );
    expect(persistedState?.state_status).toBe('idle');
  });

  it('handleStreamRequest 收到 abort 后只启动一次主对话并以 cancelled 终态清理', async () => {
    const abortController = new AbortController();
    streamStub.abort = () => abortController.abort();

    const { chunks, result } = await runHandleStreamRequest(abortController.signal);

    expect(streamStub.calls).toHaveLength(1);
    expect(result).toMatchObject({ statusCode: 200, stopReason: 'cancelled' });
    expect(chunks).toContainEqual(
      expect.objectContaining({ type: 'done', stopReason: 'cancelled' }),
    );
    expect(chunks).not.toContainEqual(expect.objectContaining({ type: 'error' }));
  });
});
