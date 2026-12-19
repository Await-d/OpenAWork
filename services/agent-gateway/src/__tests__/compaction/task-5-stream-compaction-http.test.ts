import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkflowLogger, createRequestContext } from '@openAwork/logger';
import type { RunEvent } from '@openAwork/shared';
import {
  appendSessionMessageV2,
  listActiveSessionMessagesV2,
} from '../../message/message-v2-adapter.js';
import { runModelRound } from '../../routes/stream-model-round.js';
import { executeCompactCommand } from '../../routes/compact-command.js';
import * as streamModelRoute from '../../routes/stream-model-route.js';
import { getEnabledTools, streamRequestSchema } from '../../routes/stream.js';
import { executeSessionCompaction } from '../../session/session-compaction.js';
import { callCompactionLlm } from '../../compaction/compaction-llm.js';
import { triggerProactiveCompaction } from '../../compaction/auto-compaction-trigger.js';
import type { ModelRouteConfig } from '../../provider/model-router.js';
import * as db from '../../infra/db.js';
import {
  createAnthropicSseBody,
  createCompactionSummary,
  createResponsesSseBody,
  createSseBody,
  startHttpSseStub,
  type HttpSseStub,
} from './task-5-http-stub.fixture.js';

const USER_ID = 'task-5-http-user';
const SESSION_ID = 'task-5-http-session';
let upstream: HttpSseStub;
let directory: string;

function route(overrides: Partial<ModelRouteConfig> = {}): ModelRouteConfig {
  return {
    model: 'task-5-http-model',
    apiBaseUrl: upstream.baseUrl,
    apiKey: 'task-5-http-key',
    contextWindow: 2_000,
    maxTokens: 100,
    temperature: 0,
    upstreamProtocol: 'chat_completions',
    requestOverrides: {},
    providerType: 'custom',
    supportsThinking: false,
    ...overrides,
  };
}

function seedSession(): void {
  db.sqliteRun('DELETE FROM sessions WHERE id = ?', [SESSION_ID]);
  db.sqliteRun('DELETE FROM users WHERE id = ?', [USER_ID]);
  db.sqliteRun('INSERT INTO users (id, email, password_hash) VALUES (?, ?, ?)', [
    USER_ID,
    `${USER_ID}@test`,
    'x',
  ]);
  db.sqliteRun('INSERT INTO sessions (id, user_id, title, metadata_json) VALUES (?, ?, ?, ?)', [
    SESSION_ID,
    USER_ID,
    'task-5-http',
    '{}',
  ]);
  appendSessionMessageV2({
    sessionId: SESSION_ID,
    userId: USER_ID,
    role: 'user',
    content: [{ type: 'text', text: 'task 5 HTTP request' }],
    clientRequestId: 'task-5-http-request',
  });
}

function requestData() {
  return streamRequestSchema.parse({
    message: 'task 5 HTTP request',
    clientRequestId: 'task-5-http-request',
    model: 'task-5-http-model',
    maxTokens: 100,
  });
}

async function runRound(
  currentRoute: ModelRouteConfig,
  options: Partial<
    Pick<
      Parameters<typeof runModelRound>[0],
      | 'commandContext'
      | 'enabledTools'
      | 'requestData'
      | 'beforeUpstreamCall'
      | 'signal'
      | 'memoryBlock'
      | 'teamStatusPrompt'
    >
  > = {},
  onChunk?: (chunk: RunEvent) => void,
) {
  const chunks: RunEvent[] = [];
  const { requestData: data = requestData(), ...overrides } = options;
  return runModelRound({
    clientRequestId: data.clientRequestId,
    enabledTools: [],
    eventSequence: { value: 0 },
    requestData: data,
    round: 1,
    route: currentRoute,
    runId: `run-${data.clientRequestId}`,
    signal: new AbortController().signal,
    ...overrides,
    sessionContext: { metadataJson: '{}' },
    sessionId: SESSION_ID,
    transport: 'SSE',
    userId: USER_ID,
    wl: new WorkflowLogger(),
    ctx: createRequestContext('POST', '/stream', {}, '127.0.0.1'),
    workspaceCtx: null,
    writeChunk: (chunk) => {
      chunks.push(chunk);
      onChunk?.(chunk);
    },
  }).then((result) => ({ chunks, result }));
}

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'openawork-http-compaction-'));
  const path = join(directory, 'gateway.sqlite');
  vi.stubEnv('OPENAWORK_DATABASE_PATH', path);
  vi.stubEnv('OPENAWORK_ALLOW_INSECURE_LOCALHOST_PROVIDER', '1');
  await db.connectDb();
  expect(db.getCurrentDbPath()).toBe(path);
  await db.migrate();
  upstream = await startHttpSseStub();
});

beforeEach(() => {
  upstream.requests.length = 0;
  seedSession();
});

afterAll(async () => {
  await upstream.close();
  await db.closeDb();
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
  await db.connectDb();
});

describe('任务5真实 HTTP/SSE stream seam', () => {
  it('手动 /compact 纠偏后仍无模板标题时不提交检查点或改写锚点', async () => {
    const session = { sessionId: SESSION_ID, userId: USER_ID };
    const metadataJson = JSON.stringify({ lastCompactionLlmSummary: 'existing anchor' });
    db.sqliteRun('UPDATE sessions SET metadata_json = ? WHERE id = ?', [metadataJson, SESSION_ID]);
    db.sqliteRun('INSERT INTO user_settings (user_id, key, value) VALUES (?, ?, ?)', [
      USER_ID,
      'compaction_policy_v1',
      JSON.stringify({ recentMessagesKept: 0 }),
    ]);
    const before = listActiveSessionMessagesV2(session);
    const resolveRoute = vi
      .spyOn(streamModelRoute, 'resolveSessionCompactionRoute')
      .mockResolvedValue(route());
    try {
      for (const text of ['first unstructured answer', 'second unstructured answer']) {
        upstream.enqueue({
          body: createSseBody(text),
          contentType: 'text/event-stream',
          status: 200,
        });
      }
      const result = await executeCompactCommand({
        ...session,
        commandId: 'compact',
        fallbackMessages: () => [],
      }).then(
        () => ({ succeeded: true }),
        (error: unknown) => ({ succeeded: false, error }),
      );
      expect(upstream.requests).toHaveLength(2);
      expect(upstream.requests[1]).toContain('缺少的章节');
      expect(result).toMatchObject({
        succeeded: false,
        error: { message: expect.stringContaining('required section template') },
      });
      const after = listActiveSessionMessagesV2(session);
      expect(
        after.filter(({ clientRequestId }) => !clientRequestId?.startsWith('assistant_event:')),
      ).toEqual(before);
      expect(db.sqliteGet('SELECT metadata_json FROM sessions WHERE id = ?', [SESSION_ID])).toEqual(
        {
          metadata_json: metadataJson,
        },
      );
    } finally {
      resolveRoute.mockRestore();
    }
  });
  it('首轮在真实上游调用前检查渲染消息 token，并通过 SSE 完成', async () => {
    upstream.enqueue({
      body: createSseBody('real HTTP response'),
      contentType: 'text/event-stream',
      status: 200,
    });
    let renderedTokens = 0;
    const result = await runModelRound({
      clientRequestId: 'task-5-http-request',
      enabledTools: [],
      eventSequence: { value: 0 },
      requestData: requestData(),
      round: 1,
      route: route(),
      runId: 'task-5-http-run',
      signal: new AbortController().signal,
      sessionContext: { metadataJson: '{}' },
      sessionId: SESSION_ID,
      transport: 'SSE',
      userId: USER_ID,
      wl: new WorkflowLogger(),
      ctx: createRequestContext('POST', '/stream', {}, '127.0.0.1'),
      workspaceCtx: null,
      beforeUpstreamCall: async (tokens) => {
        renderedTokens = tokens;
        return false;
      },
      writeChunk: () => undefined,
    });

    expect(result.stopReason).toBe('end_turn');
    expect(renderedTokens).toBeGreaterThan(0);
    expect(upstream.requests).toHaveLength(1);
    expect(upstream.requests[0]).toContain('task 5 HTTP request');
  });

  it.each(['chat_completions', 'responses'] as const)(
    '%s：新用户消息入库后，自动压缩仍复用最后一次实际发送的完整输入',
    async (protocol) => {
      const session = { sessionId: SESSION_ID, userId: USER_ID };
      const currentRoute = route({
        providerType: 'openai',
        upstreamProtocol: protocol,
        contextWindow: 128_000,
        maxTokens: 4_096,
      });
      const enqueue = (
        id: string,
        text: string,
        promptTokens: number,
        completionTokens: number,
      ) => {
        const usage = { promptTokens, completionTokens };
        const summaryText = id.startsWith('compact') ? createCompactionSummary(text) : text;
        upstream.enqueue({
          body:
            protocol === 'responses'
              ? createResponsesSseBody(id, summaryText, usage)
              : createSseBody(summaryText, usage),
          contentType: 'text/event-stream',
          status: 200,
        });
      };
      const enabledTools = getEnabledTools(false).filter((tool) => tool.function.name === 'read');
      // 预置 40 轮已完成历史，排在 seedSession 写入的本轮 user 之前。
      const historyCount = 80;
      for (let i = 0; i < historyCount; i++) {
        appendSessionMessageV2({
          ...session,
          role: i % 2 === 0 ? 'user' : 'assistant',
          content: [
            { type: 'text', text: `history-${i}: ${'project status update '.repeat(175)}` },
          ],
          createdAt: 100 + i,
          status: 'final',
        });
      }
      enqueue('main', 'retained assistant reply', 81_000, 4);
      const first = await runRound(currentRoute, { enabledTools, commandContext: 'sent-command' });
      expect(first.result.stopReason).toBe('end_turn');
      expect(first.result.usage).toMatchObject({ source: 'provider', inputTokens: 81_000 });

      await db.closeDb();
      await db.connectDb();
      await db.migrate();
      const next = { ...requestData(), message: 'next user turn', clientRequestId: 'task-5-next' };
      appendSessionMessageV2({
        ...session,
        role: 'user',
        content: [{ type: 'text', text: next.message }],
        clientRequestId: next.clientRequestId,
      });
      enqueue('compact', createCompactionSummary('completed history summary'), 82_000, 1_024);
      enqueue('resumed', 'resumed reply', 8_000, 4);
      let preflightHasPrefix = false;
      const second = await runRound(currentRoute, {
        enabledTools,
        commandContext: 'preflight-command',
        requestData: next,
        beforeUpstreamCall: async (_, requestPrefix) => {
          preflightHasPrefix = requestPrefix !== undefined;
          const result = await executeSessionCompaction({
            ...session,
            messages: listActiveSessionMessagesV2({ ...session, statuses: ['final'] }),
            metadataJson: '{}',
            recentMessagesKept: 3,
            requestPrefix,
            route: currentRoute,
            trigger: 'automatic',
          });
          return result.committed === true;
        },
      });
      expect(preflightHasPrefix).toBe(true);
      expect(second.result.stopReason).toBe('end_turn');
      expect(upstream.requests).toHaveLength(3);
      const [mainBody, compactBody, resumedBody] = upstream.requests;
      expect(resumedBody).toContain('completed history summary');
      expect(resumedBody).toContain('preflight-command');
      for (const text of ['retained assistant reply', next.message]) {
        expect(compactBody).not.toContain(text);
        expect(resumedBody).toContain(text);
      }
      expect(compactBody).toContain(requestData().message);
      expect(compactBody).toContain('仅供参考');
      expect(compactBody).not.toContain('preflight-command');

      type OpenAIRequest = {
        messages?: unknown[];
        input?: unknown[];
        tools: unknown[];
        prompt_cache_key: string;
      };
      const main = JSON.parse(mainBody ?? 'null') as OpenAIRequest;
      const compact = JSON.parse(compactBody ?? 'null') as OpenAIRequest;
      const resumed = JSON.parse(resumedBody ?? 'null') as OpenAIRequest;
      const resumedInput = protocol === 'responses' ? resumed.input : resumed.messages;
      const checkpoint = resumedInput?.find((item) =>
        JSON.stringify(item).includes('<conversation-checkpoint>'),
      );
      expect(checkpoint).toMatchObject({ role: 'user' });
      expect(JSON.stringify(checkpoint)).toContain('<summary>');
      expect(JSON.stringify(checkpoint)).toContain('<recent-context>');
      expect(JSON.stringify(checkpoint)).toContain('[Assistant]: retained assistant reply');
      expect(JSON.stringify(checkpoint)).not.toContain(next.message);
      expect(
        resumedInput?.filter((item) => JSON.stringify(item).includes('retained assistant reply')),
      ).toEqual([checkpoint]);
      expect(resumedInput?.at(-1)).toMatchObject({ role: 'user' });
      expect(JSON.stringify(resumedInput?.at(-1))).toContain(next.message);
      expect(resumedBody).not.toContain('What did we do so far?');
      expect(main.prompt_cache_key).toBe(SESSION_ID);
      expect(compact.prompt_cache_key).toBe(main.prompt_cache_key);
      expect(main.tools).toHaveLength(1);
      expect(compact.tools).toEqual(main.tools);
      const mainInput = protocol === 'responses' ? main.input : main.messages;
      const compactInput = protocol === 'responses' ? compact.input : compact.messages;
      expect(JSON.stringify(mainInput).length).toBeGreaterThan(300_000);
      expect(compactInput).toHaveLength(mainInput!.length + 1);
      expect(compactInput!.slice(0, -1)).toEqual(mainInput);
      expect(compactInput!.at(-1)).toMatchObject({ role: 'user' });
      expect(mainBody).toContain('sent-command');

      if (protocol !== 'responses') return;

      // Reopen the database before the next turn so both the checkpoint and the
      // last sent prefix have to survive a database reconnect.
      await db.closeDb();
      await db.connectDb();
      await db.migrate();
      const third = { ...next, message: 'third user turn', clientRequestId: 'task-5-third' };
      appendSessionMessageV2({
        ...session,
        role: 'user',
        content: [{ type: 'text', text: third.message }],
        clientRequestId: third.clientRequestId,
      });
      enqueue('compact-again', createCompactionSummary('replacement history summary'), 9_000, 128);
      enqueue('resumed-again', 'third assistant reply', 4_000, 4);
      const thirdRound = await runRound(currentRoute, {
        enabledTools,
        requestData: third,
        beforeUpstreamCall: async (_, requestPrefix) => {
          const row = db.sqliteGet<{ metadata_json: string }>(
            'SELECT metadata_json FROM sessions WHERE id = ? AND user_id = ?',
            [SESSION_ID, USER_ID],
          );
          expect(row).toBeDefined();
          const result = await executeSessionCompaction({
            ...session,
            messages: listActiveSessionMessagesV2({ ...session, statuses: ['final'] }),
            metadataJson: row!.metadata_json,
            recentMessagesKept: 3,
            requestPrefix,
            route: currentRoute,
            trigger: 'automatic',
          });
          expect(result.llmErrorMessage).toBeUndefined();
          expect(result.committed).toBe(true);
          return true;
        },
      });
      expect(thirdRound.result.stopReason).toBe('end_turn');
      expect(upstream.requests).toHaveLength(5);
      const compactAgain = JSON.parse(upstream.requests[3]!) as OpenAIRequest;
      const resumedAgain = JSON.parse(upstream.requests[4]!) as OpenAIRequest;
      expect(compactAgain.input?.slice(0, -1)).toEqual(resumed.input);
      expect(compactAgain.tools).toEqual(resumed.tools);
      expect(compactAgain.prompt_cache_key).toBe(resumed.prompt_cache_key);
      const checkpointItems = resumedAgain.input?.filter((item) =>
        JSON.stringify(item).includes('<conversation-checkpoint>'),
      );
      expect(checkpointItems).toHaveLength(1);
      expect(JSON.stringify(checkpointItems)).toContain('replacement history summary');
      for (const text of [next.message, 'resumed reply']) {
        expect(resumedAgain.input?.filter((item) => JSON.stringify(item).includes(text))).toEqual(
          checkpointItems,
        );
      }
      expect(JSON.stringify(resumedAgain.input)).not.toContain('completed history summary');
      expect(JSON.stringify(checkpointItems)).not.toContain(third.message);
      expect(resumedAgain.input?.at(-1)).toMatchObject({ role: 'user' });
      expect(JSON.stringify(resumedAgain.input?.at(-1))).toContain(third.message);
    },
  );

  it('Anthropic：已发送请求原生输入供压缩复用，首轮恢复保留尾部与工具配置', async () => {
    const session = { sessionId: SESSION_ID, userId: USER_ID };
    const currentRoute = route({
      providerType: 'anthropic',
      upstreamProtocol: 'anthropic_messages',
      contextWindow: 128_000,
      maxTokens: 4_096,
    });
    const enabledTools = getEnabledTools(false).filter((tool) => tool.function.name === 'read');
    for (let i = 0; i < 8; i++) {
      appendSessionMessageV2({
        ...session,
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: [{ type: 'text', text: `anthropic history ${i}: ${'design note '.repeat(35)}` }],
        createdAt: 100 + i,
        status: 'final',
      });
    }
    const enqueue = (id: string, text: string, promptTokens: number, completionTokens: number) => {
      upstream.enqueue({
        body: createAnthropicSseBody(id, text, { promptTokens, completionTokens }),
        contentType: 'text/event-stream',
        status: 200,
      });
    };
    enqueue('main', 'retained anthropic reply', 2_000, 8);
    const first = await runRound(currentRoute, { enabledTools });
    expect(first.result.stopReason).toBe('end_turn');
    const next = {
      ...requestData(),
      message: 'anthropic next turn',
      clientRequestId: 'task-5-anthropic-next',
    };
    appendSessionMessageV2({
      ...session,
      role: 'user',
      content: [{ type: 'text', text: next.message }],
      clientRequestId: next.clientRequestId,
    });
    enqueue('compact', createCompactionSummary('anthropic history summary'), 2_100, 64);
    enqueue('resumed', 'anthropic resumed reply', 1_500, 8);
    const second = await runRound(currentRoute, {
      enabledTools,
      requestData: next,
      beforeUpstreamCall: async (_, requestPrefix) => {
        const result = await executeSessionCompaction({
          ...session,
          messages: listActiveSessionMessagesV2({ ...session, statuses: ['final'] }),
          metadataJson: '{}',
          recentMessagesKept: 3,
          requestPrefix,
          route: currentRoute,
          trigger: 'automatic',
        });
        expect(result.llmErrorMessage).toBeUndefined();
        return result.committed === true;
      },
    });
    expect(second.result.stopReason).toBe('end_turn');
    expect(upstream.requests).toHaveLength(3);
    const [mainBody, compactBody, resumedBody] = upstream.requests.map(
      (body) =>
        JSON.parse(body) as {
          messages: Array<{ role: string; content: unknown }>;
          tools?: unknown[];
        },
    );
    expect(JSON.stringify(mainBody)).toContain('anthropic history 0:');
    expect(compactBody!.messages.slice(0, -1)).toEqual(mainBody!.messages);
    expect(compactBody!.tools).toEqual(mainBody!.tools);
    expect(JSON.stringify(compactBody)).not.toContain(next.message);
    expect(JSON.stringify(resumedBody)).toContain('anthropic history summary');
    expect(JSON.stringify(resumedBody)).toContain('retained anthropic reply');
    expect(JSON.stringify(resumedBody)).toContain(next.message);
    const mainRequest = JSON.parse(upstream.requests[0]!) as Record<string, unknown>;
    const compactRequest = JSON.parse(upstream.requests[1]!) as Record<string, unknown>;
    expect(mainRequest).toHaveProperty('max_tokens');
    expect(compactRequest).toHaveProperty('max_tokens');
    expect(mainRequest).not.toHaveProperty('prompt_cache_key');
    expect(compactRequest).not.toHaveProperty('prompt_cache_key');
  });

  it('Responses：完整快照被拒后缩窗保留待摘要历史，工具续跑仍发送调用和结果', async () => {
    const session = { sessionId: SESSION_ID, userId: USER_ID };
    const currentRoute = route({
      providerType: 'openai',
      upstreamProtocol: 'responses',
      contextWindow: 64_000,
      maxTokens: 4_096,
    });
    const enabledTools = getEnabledTools(false).filter((tool) => tool.function.name === 'read');
    for (const [index, role] of (['user', 'assistant', 'user', 'assistant'] as const).entries()) {
      appendSessionMessageV2({
        ...session,
        role,
        content: [{ type: 'text', text: `finished exchange row ${index}` }],
        createdAt: 100 + index,
        status: 'final',
      });
    }
    const enqueue = (id: string, text: string) =>
      upstream.enqueue({
        body: createResponsesSseBody(id, id === 'shorter' ? createCompactionSummary(text) : text, {
          promptTokens: 100,
          completionTokens: 10,
        }),
        contentType: 'text/event-stream',
        status: 200,
      });
    enqueue('previous', 'previous final reply');
    await runRound(currentRoute, { enabledTools });

    const active = {
      ...requestData(),
      message: 'current tool turn',
      clientRequestId: 'active-tool-turn',
    };
    const toolCallId = 'call_active_read';
    appendSessionMessageV2({
      ...session,
      role: 'user',
      clientRequestId: active.clientRequestId,
      content: [{ type: 'text', text: active.message }],
    });
    appendSessionMessageV2({
      ...session,
      role: 'assistant',
      clientRequestId: `${active.clientRequestId}:assistant:1`,
      content: [
        { type: 'tool_call', toolCallId, toolName: 'read', input: { filePath: 'fixture.txt' } },
      ],
    });
    appendSessionMessageV2({
      ...session,
      role: 'tool',
      clientRequestId: `${active.clientRequestId}:tool:1`,
      content: [{ type: 'tool_result', toolCallId, output: 'fixture read output', isError: false }],
    });

    upstream.enqueue({
      body: JSON.stringify({
        error: { message: 'context_length_exceeded', code: 'context_length_exceeded' },
      }),
      contentType: 'application/json',
      status: 400,
    });
    enqueue('shorter', 'summary after context rejection');
    enqueue('continued', 'reply after tool');
    const result = await runRound(currentRoute, {
      enabledTools,
      requestData: active,
      beforeUpstreamCall: async (_, requestPrefix) => {
        const outcome = await executeSessionCompaction({
          ...session,
          messages: listActiveSessionMessagesV2({ ...session, statuses: ['final'] }),
          metadataJson: '{}',
          recentMessagesKept: 5,
          requestPrefix,
          route: currentRoute,
          trigger: 'automatic',
        });
        expect(outcome.llmErrorMessage).toBeUndefined();
        expect(outcome.committed).toBe(true);
        return true;
      },
    });
    expect(result.result.stopReason).toBe('end_turn');
    expect(upstream.requests).toHaveLength(4);
    const [previous, rejected, shorter, continued] = upstream.requests.map(
      (body) => JSON.parse(body) as { input: Array<{ type?: string; call_id?: string }> },
    );
    expect(rejected!.input.slice(0, -1)).toEqual(previous!.input);
    expect(shorter!.input.length).toBeLessThan(rejected!.input.length);
    for (let index = 0; index < 4; index++) {
      expect(JSON.stringify(shorter!.input)).toContain(`finished exchange row ${index}`);
    }
    const checkpoint = continued!.input.find((item) =>
      JSON.stringify(item).includes('<conversation-checkpoint>'),
    );
    expect(JSON.stringify(checkpoint)).toContain('summary after context rejection');
    expect(JSON.stringify(checkpoint)).not.toContain(active.message);
    expect(JSON.stringify(continued!.input)).toContain(active.message);
    expect(continued!.input.filter((item) => item.call_id === toolCallId)).toEqual([
      expect.objectContaining({ type: 'function_call' }),
      expect.objectContaining({ type: 'function_call_output', output: 'fixture read output' }),
    ]);
  });

  it('Responses：实测锚点外推偏低时，完整请求估算仍可触发 100K 窗口的预检压缩', async () => {
    const session = { sessionId: SESSION_ID, userId: USER_ID };
    const currentRoute = route({
      providerType: 'openai',
      upstreamProtocol: 'responses',
      contextWindow: 100_000,
      maxTokens: 4_096,
      maxOutputTokens: 4_096,
    });
    for (let i = 0; i < 80; i++) {
      appendSessionMessageV2({
        ...session,
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: [{ type: 'text', text: `archive-${i}: ${' oak ash elm fir'.repeat(240)}` }],
        createdAt: 100 + i,
        status: 'final',
      });
    }
    for (const [stage, text, promptTokens, completionTokens] of [
      ['initial', 'initial acknowledgement', 57_523, 102],
      ['compact', createCompactionSummary('archived handoff code OAK-7419'), 64_714, 1_035],
      ['resumed', 'OAK-7419', 10_008, 79],
    ] as const) {
      upstream.enqueue({
        body: createResponsesSseBody(stage, text, { promptTokens, completionTokens }),
        contentType: 'text/event-stream',
        status: 200,
      });
    }
    const initial = await runRound(currentRoute);
    expect(initial.result.usage).toMatchObject({ source: 'provider', inputTokens: 57_523 });
    const next = {
      ...requestData(),
      clientRequestId: 'responses-100k-next',
      message: `Return the handoff code. Synthetic padding:${' oak ash elm fir'.repeat(2100)}`,
    };
    appendSessionMessageV2({
      ...session,
      role: 'user',
      clientRequestId: next.clientRequestId,
      content: [{ type: 'text', text: next.message }],
    });
    let preflight:
      { anchorStartTokens?: number; inputTokens: number; triggered: boolean } | undefined;
    const resumed = await runRound(currentRoute, {
      requestData: next,
      beforeUpstreamCall: async (inputTokens, requestPrefix) => {
        const outcome = await triggerProactiveCompaction({
          ...session,
          route: currentRoute,
          requestPrefix,
          metadataJson: '{}',
          compactionSettings: {
            auto: true,
            strategy: 'tail_keep',
            prune: true,
            recentMessagesKept: 6,
          },
          clientRequestId: next.clientRequestId,
          runId: 'responses-100k',
          round: 1,
          requestKind: 'conversation',
          signal: new AbortController().signal,
          lastRoundUsage: { inputTokens },
        });
        preflight = {
          anchorStartTokens: requestPrefix?.measuredContext?.cycleStartTokens,
          inputTokens,
          triggered: outcome.triggered,
        };
        return outcome.triggered;
      },
    });
    expect(preflight?.anchorStartTokens).toBe(57_523);
    expect(preflight?.inputTokens).toBeGreaterThanOrEqual(84_000);
    expect(
      preflight?.triggered,
      `Preflight sent ${preflight?.inputTokens} tokens to the compaction gate`,
    ).toBe(true);
    expect(resumed.result.stopReason).toBe('end_turn');
    expect(upstream.requests).toHaveLength(3);
    const [first, compact, continued] = upstream.requests.map((body) => JSON.parse(body).input);
    expect(compact.slice(0, -1)).toEqual(first);
    expect(JSON.stringify(continued)).toContain('<conversation-checkpoint>');
    expect(JSON.stringify(continued)).not.toContain('archive-0:');
    expect(JSON.stringify(continued)).toContain(next.message);
  });

  it('生产自动阈值触发后复用完整的已发送大历史，恢复时仅保留动态尾部', async () => {
    const session = { sessionId: SESSION_ID, userId: USER_ID };
    const currentRoute = route({
      providerType: 'openai',
      contextWindow: 96_000,
      maxTokens: 4096,
      autoCompactThresholdRatio: 0.7,
    });
    for (let i = 0; i < 80; i++) {
      appendSessionMessageV2({
        ...session,
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: [{ type: 'text', text: `turn-${i}: ${'project status update '.repeat(175)}` }],
        createdAt: 100 + i,
        status: 'final',
      });
    }
    for (const answer of ['reply not yet sent as input', 'auto threshold summary', 'resumed']) {
      const usage =
        answer === 'auto threshold summary'
          ? { promptTokens: 82_000, completionTokens: 1024 }
          : undefined;
      upstream.enqueue({
        body: createSseBody(
          answer === 'auto threshold summary' ? createCompactionSummary(answer) : answer,
          usage,
        ),
        contentType: 'text/event-stream',
        status: 200,
      });
    }
    await runRound(currentRoute, { commandContext: 'sent-command', memoryBlock: 'sent-memory' });
    let triggered = false;
    await runRound(currentRoute, {
      commandContext: 'new-command',
      beforeUpstreamCall: async (inputTokens, requestPrefix) => {
        const result = await triggerProactiveCompaction({
          ...session,
          requestPrefix,
          route: currentRoute,
          metadataJson: '{}',
          compactionSettings: {
            auto: true,
            strategy: 'tail_keep',
            prune: true,
            recentMessagesKept: 3,
          },
          clientRequestId: requestData().clientRequestId,
          runId: 'auto-threshold',
          round: 2,
          requestKind: 'conversation',
          signal: new AbortController().signal,
          lastRoundUsage: { inputTokens },
        });
        triggered = result.triggered;
        return triggered || result.historyChanged === true;
      },
    });
    expect(triggered).toBe(true);
    expect(upstream.requests).toHaveLength(3);
    const [main, compact, resumed] = upstream.requests.map(
      (body) => JSON.parse(body) as { messages: unknown[] },
    );
    expect(JSON.stringify(main!.messages).length).toBeGreaterThan(300_000);
    expect(JSON.stringify(compact!.messages.slice(0, -1)) === JSON.stringify(main!.messages)).toBe(
      true,
    );
    expect(JSON.stringify(compact)).not.toContain('reply not yet sent as input');
    expect(JSON.stringify(resumed)).toContain('auto threshold summary');
    expect(JSON.stringify(resumed)).not.toContain('turn-0:');
    expect(JSON.stringify(resumed)).toContain('turn-79:');
    expect(JSON.stringify(resumed)).toContain('reply not yet sent as input');
  });

  it.each([false, true])(
    '已发送的保留区仅在完整请求可验证时作为参考，动态尾部=%s',
    async (dynamicTail) => {
      const session = { userId: USER_ID, sessionId: SESSION_ID };
      const currentRoute = route({
        providerType: 'openai',
        contextWindow: 64_000,
        maxTokens: 4096,
      });
      for (const [index, role] of (['user', 'assistant'] as const).entries()) {
        appendSessionMessageV2({
          ...session,
          role,
          content: [{ type: 'text', text: `selected history ${index}` }],
          createdAt: 100 + index,
          status: 'final',
        });
      }
      for (const answer of ['unsent assistant', 'merged history summary', 'resumed assistant']) {
        upstream.enqueue({
          body: createSseBody(
            answer === 'merged history summary' ? createCompactionSummary(answer) : answer,
          ),
          contentType: 'text/event-stream',
          status: 200,
        });
      }
      await runRound(currentRoute, {
        commandContext: 'previous-command',
        memoryBlock: 'previous-memory',
        teamStatusPrompt: dynamicTail ? 'temporary team state' : undefined,
      });
      await runRound(currentRoute, {
        commandContext: 'new-command',
        memoryBlock: 'new-memory',
        beforeUpstreamCall: async (_, requestPrefix) => {
          const result = await executeSessionCompaction({
            ...session,
            requestPrefix,
            route: currentRoute,
            trigger: 'automatic',
            metadataJson: '{}',
            recentMessagesKept: 2,
            messages: listActiveSessionMessagesV2({ ...session, statuses: ['final'] }),
          });
          return result.committed === true;
        },
      });
      expect(upstream.requests).toHaveLength(3);
      const [main, compact, resumed] = upstream.requests.map(
        (body) => JSON.parse(body) as { messages: unknown[] },
      );
      expect(JSON.stringify(main)).toContain('previous-memory');
      expect(compact!.messages.slice(0, -1)).toEqual(
        dynamicTail ? main!.messages.slice(0, -2) : main!.messages,
      );
      expect(JSON.stringify(compact)).not.toContain('unsent assistant');
      expect(JSON.stringify(compact)).not.toContain('new-memory');
      expect(JSON.stringify(resumed)).toContain('merged history summary');
      expect(JSON.stringify(resumed)).toContain(requestData().message);
      expect(JSON.stringify(resumed)).toContain('new-memory');
    },
  );

  it('格式不合格摘要仅纠正一次，追加纠正消息并保留原始历史', async () => {
    upstream.enqueue({
      body: createSseBody('malformed summary without headings'),
      contentType: 'text/event-stream',
      status: 200,
    });
    upstream.enqueue({
      body: createSseBody(createCompactionSummary('corrected summary')),
      contentType: 'text/event-stream',
      status: 200,
    });

    const result = await callCompactionLlm({
      route: route(),
      conversationMessages: [{ role: 'user', content: 'preserve this original conversation' }],
      validateFormat: true,
    });

    expect(result.summary).toContain('corrected summary');
    expect(upstream.requests).toHaveLength(2);
    const first = JSON.parse(upstream.requests[0]!) as { messages: unknown[] };
    const correction = JSON.parse(upstream.requests[1]!) as { messages: unknown[] };
    expect(correction.messages.slice(0, -1)).toEqual(first.messages);
    expect(JSON.stringify(correction.messages.at(-1))).toContain('缺少的章节');
    expect(JSON.stringify(correction.messages)).toContain('preserve this original conversation');
    expect(JSON.stringify(correction.messages)).toContain('上一条回复没有填写必需的摘要结构');
  });

  it('压缩摘要通过普通流式上游入口聚合真实 SSE 分片', async () => {
    upstream.enqueue({
      body:
        [
          {
            choices: [
              {
                index: 0,
                delta: { role: 'assistant', content: 'summary part one' },
                finish_reason: null,
              },
            ],
          },
          { choices: [{ index: 0, delta: { content: 'summary part two' }, finish_reason: null }] },
          {
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
          },
        ]
          .map((frame) => `data: ${JSON.stringify(frame)}\n\n`)
          .join('') + 'data: [DONE]\n\n',
      contentType: 'text/event-stream',
      status: 200,
    });

    const result = await callCompactionLlm({
      route: route(),
      sessionId: SESSION_ID,
      conversationMessages: [{ role: 'user', content: 'long conversation to summarize' }],
    });

    expect(result).toEqual({
      summary: 'summary part onesummary part two',
      inputTokens: 10,
      outputTokens: 4,
    });
    expect(upstream.requests).toHaveLength(1);
    expect(upstream.requests[0]).toContain('"stream":true');
    expect(upstream.requests[0]).toContain('long conversation to summarize');
  });

  it.each([0, 76_800])(
    '压缩按 SSE 返回的 cached_tokens=%i 拆分普通输入和缓存读取',
    async (cached) => {
      const frame = {
        choices: [
          {
            index: 0,
            delta: { role: 'assistant', content: 'usage summary' },
            finish_reason: 'stop',
          },
        ],
        usage: {
          prompt_tokens: 82_000,
          prompt_tokens_details: { cached_tokens: cached },
          completion_tokens: 8,
          total_tokens: 82_008,
        },
      };
      upstream.enqueue({
        body: `data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`,
        contentType: 'text/event-stream',
        status: 200,
      });
      const result = await callCompactionLlm({
        route: route({ providerType: 'openai', contextWindow: 128_000 }),
        sessionId: SESSION_ID,
        conversationMessages: [{ role: 'user', content: 'test provider usage' }],
      });
      expect(result).toMatchObject({
        inputTokens: 82_000 - cached,
        cacheReadTokens: cached,
        outputTokens: 8,
      });
    },
  );

  it('压缩遇到真实 HTTP 413 时保留状态码，改用文本转录重试', async () => {
    upstream.enqueue({ body: 'Payload rejected', contentType: 'text/plain', status: 413 });
    upstream.enqueue({
      body: createSseBody('summary after 413'),
      contentType: 'text/event-stream',
      status: 200,
    });

    const result = await callCompactionLlm({
      route: route(),
      conversationMessages: [
        { role: 'user', content: `history for compaction ${'status '.repeat(500)} final detail` },
      ],
    });

    expect(result.summary).toBe('summary after 413');
    expect(upstream.requests).toHaveLength(2);
    expect(upstream.requests[1]).toContain('<conversation_transcript>');
    expect(upstream.requests[1]).toContain('final detail');
    expect(Buffer.byteLength(upstream.requests[1]!)).toBeLessThan(
      Buffer.byteLength(upstream.requests[0]!),
    );
  });

  it('停止压缩会关闭正在等待的上游 SSE，不会重试', async () => {
    const controller = new AbortController();
    const closed = new Promise<void>((resolve) => {
      upstream.enqueue({
        body: 'data: {"choices":[{"index":0,"delta":{"content":"partial summary"}}]}\n\n',
        contentType: 'text/event-stream',
        keepOpen: true,
        onResponseStarted: () => controller.abort(),
        onResponseClosed: resolve,
        status: 200,
      });
    });

    await expect(
      callCompactionLlm({
        route: route(),
        conversationMessages: [{ role: 'user', content: 'history for compaction' }],
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError', cancelReason: 'caller_aborted' });
    await closed;
    expect(upstream.requests).toHaveLength(1);
  });

  it('真实 SSE usage 会归一化并进入 overflow 判定', async () => {
    upstream.enqueue({
      body: createSseBody('usage overflow', { completionTokens: 150, promptTokens: 1_950 }),
      contentType: 'text/event-stream',
      status: 200,
    });

    const { result } = await runRound(route({ maxOutputTokens: 100 }));

    expect(result.stopReason).toBe('end_turn');
    expect(result.usage?.inputTokens).toBe(1_950);
    expect(result.usage?.outputTokens).toBe(150);
    expect(result.overflow).toBe(true);
  });

  it('真实 HTTP 413 且无 usage 会返回 overflow，交给统一恢复门', async () => {
    upstream.enqueue({
      body: JSON.stringify({
        error: { message: 'prompt is too long: 3,000 tokens > 2,000 maximum' },
      }),
      status: 413,
    });

    const { result } = await runRound(route());

    expect(result.stopReason).toBe('error');
    expect(result.statusCode).toBe(200);
    expect(result.overflow).toBe(true);
    expect(result.usage).toBeUndefined();
  });

  it('调用前已取消时保持 cancelled 状态且不发起上游请求', async () => {
    const controller = new AbortController();
    controller.abort();

    const { result } = await runRound(route(), { signal: controller.signal });

    expect(result.stopReason).toBe('cancelled');
    expect(result.shouldStop).toBe(true);
    expect(upstream.requests).toHaveLength(0);
  });

  it('收到部分输出后主动停止，只发送取消终态且不重试', async () => {
    upstream.enqueue({
      body: 'data: {"choices":[{"index":0,"delta":{"content":"partial answer"}}]}\n\n',
      contentType: 'text/event-stream',
      keepOpen: true,
      status: 200,
    });
    const controller = new AbortController();
    const { chunks, result } = await runRound(route(), { signal: controller.signal }, (chunk) => {
      if (chunk.type === 'text_delta') controller.abort();
    });

    expect(chunks).toContainEqual(expect.objectContaining({ type: 'text_delta' }));
    expect(result.stopReason).toBe('cancelled');
    expect(result.shouldStop).toBe(true);
    expect(chunks.filter((chunk) => chunk.type === 'done' || chunk.type === 'error')).toEqual([
      expect.objectContaining({ type: 'done', stopReason: 'cancelled' }),
    ]);
    expect(upstream.requests).toHaveLength(1);
  });
});
