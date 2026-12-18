import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, connectDb, migrate, sqliteRun } from '../../infra/db.js';
import { listMessagesWithParts } from '../../message/message-store-v2.js';
import { toModelMessages, type UnifiedMessage } from '../../message/message-to-model-messages.js';
import { appendSessionMessageV2 } from '../../message/message-v2-adapter.js';
import type { MessageID, MessageWithParts, PartID } from '../../message/message-v2-schema.js';
import { boundSubagentNotices } from '../../message/subagent-notice-budget.js';
import { injectSyntheticSessionMessage } from '../../message/synthetic-message-injection.js';
import {
  buildBudgetedModelRequest,
  estimateProviderRequestTokens,
  estimateProviderRequestTokensForBudget,
} from '../../routes/stream-model-request.js';
import { deliverTaskCompletion } from '../../task/task-job-delivery.js';
import { syncParentTaskToolResult } from '../../tools/sandbox/child-session.js';
import { buildGatewayToolDefinitions } from '../../tools/tool-definitions.js';
import { buildToolResultContent } from '../../tools/tool-result-contract.js';
import { createDefaultSandbox } from '../../tools/tool-sandbox.js';
import { extractNativeSystemFromUnifiedMessages } from '../../v2-runtime/upstream/native-message-bridge.js';

function notice(
  id: string,
  text: string,
  state = 'completed',
  sourceToolCallId?: string,
): UnifiedMessage {
  return {
    ...(sourceToolCallId ? { sourceToolCallId } : {}),
    role: 'synthetic',
    syntheticKind: 'subagent-notice',
    content: `<subagent sessionID="${id}" state="${state}" description="Review">\n${text}\n</subagent>`,
  };
}

describe('subagent notice request budget', () => {
  it('replays the sent budget on a shorter prefix without expanding tools or borrowing retained messages', () => {
    const budgetDecisions = new Map<string, 'reference' | 'drop'>();
    const history: UnifiedMessage[] = [
      { role: 'user', content: 'original task' },
      {
        role: 'assistant',
        content: null,
        toolCalls: [{ id: 'tool-1', name: 'read', arguments: '{}' }],
      },
      {
        role: 'tool',
        toolCallId: 'tool-1',
        toolName: 'read',
        content: 'large output '.repeat(5_000),
      },
      ...Array.from({ length: 20 }, () => notice('same-child', '任务结果'.repeat(1_000))),
      { role: 'assistant', content: 'last selected reply' },
    ];
    const main = buildBudgetedModelRequest({
      messages: [
        { role: 'system', content: 'sent system' },
        ...history,
        { role: 'user', content: 'retained' },
      ],
      tools: [],
      userId: 'test-user',
      route: { model: 'test-model', contextWindow: 2_048, maxOutputTokens: 512 },
      budgetDecisions,
    });
    const replay: UnifiedMessage[] = [];
    buildBudgetedModelRequest({
      messages: history,
      tools: [],
      userId: 'test-user',
      route: { model: 'test-model', contextWindow: 128_000 },
      replayBudget: budgetDecisions,
      onConverted: (message) => replay.push(message),
    });
    expect(replay.length).toBeLessThan(history.length);
    expect(replay[2]?.content).toContain('read_tool_output');
    expect(replay.at(-1)?.content).toBe('last selected reply');
    expect(extractNativeSystemFromUnifiedMessages(replay).messages).toEqual(
      main.messages.slice(0, -1),
    );
    expect(JSON.stringify([...budgetDecisions])).not.toContain('任务结果');
  });

  it('preserves messages and references when all notices fit', () => {
    const messages = [
      { role: 'user', content: 'Continue' },
      notice('child', 'Done'),
    ] satisfies UnifiedMessage[];
    expect(boundSubagentNotices(messages, () => 1_000)).toBe(messages);
  });

  it('replaces long notices with status and a child-session reference without mutating the history', () => {
    const user = { role: 'user', content: 'Continue the original task' } as const;
    const cron = {
      role: 'synthetic',
      content: 'Scheduled run completed',
      syntheticKind: 'subagent-notice',
    } as const;
    const old = notice('child-1', '输出'.repeat(2_000), 'error');
    const recent = notice('child-2', 'Done');
    const messages = [old, cron, user, recent];
    const bounded = boundSubagentNotices(messages, () => 300);

    expect(bounded[0]?.content).toContain('sessionID="child-1" state="error"');
    expect(bounded[0]?.content).toContain('session_read');
    expect(bounded[0]?.content).not.toContain('输出');
    expect(bounded.slice(1)).toEqual([cron, user, recent]);
    expect(old.content).toContain('输出'.repeat(2_000));
  });

  it('locates oversized notice-only errors and cancellations in the persisted parent history', () => {
    const sessionID = 'parent-session';
    const history = (['error', 'cancelled'] as const).map((state, index): MessageWithParts => {
      const messageID = `notice-${state}` as MessageID;
      return {
        info: {
          id: messageID,
          sessionID,
          role: 'synthetic',
          time: { created: index },
          metadata: { source: 'subagent', childID: 'resumed-child' },
        },
        parts: [
          {
            id: `part-${state}` as PartID,
            messageID,
            sessionID,
            type: 'text',
            text: `<subagent sessionID="resumed-child" state="${state}">\n${'详细原因'.repeat(600)}\n</subagent>`,
          },
        ],
      };
    });
    const bounded = buildBudgetedModelRequest({
      messages: toModelMessages(history),
      tools: [{ name: 'session_read' }],
      userId: 'test-user',
      route: { model: 'test-model', contextWindow: 2_048, maxOutputTokens: 512 },
    });

    expect(bounded.messages).toHaveLength(2);
    for (const [index, state] of (['error', 'cancelled'] as const).entries()) {
      const part = bounded.messages[index]?.content[0];
      expect(part).toMatchObject({
        type: 'text',
        text: expect.stringContaining(`state="${state}"`),
      });
      expect(part).toMatchObject({
        text: expect.stringContaining(
          `session_read({"session_id":"parent-session","message_id":"notice-${state}","full":true})`,
        ),
      });
      expect(part).toMatchObject({ text: expect.not.stringContaining('详细原因') });
    }
  });

  it('bounds a burst of long completions and keeps the newest references first', () => {
    const messages = Array.from({ length: 30 }, (_, i) => notice(`child-${i}`, 'x'.repeat(4_000)));
    const bounded = boundSubagentNotices(messages, () => 220);

    expect(bounded.length).toBeLessThan(messages.length);
    expect(bounded.at(-1)?.content).toContain('sessionID="child-29"');
    expect(bounded.some((message) => message.content === messages[29]?.content)).toBe(false);
  });

  it('leaves no notice payload when ordinary messages already use the request budget', () => {
    const user = { role: 'user', content: 'Continue' } as const;
    expect(boundSubagentNotices([user, notice('child', 'Done')], () => 0)).toEqual([user]);
  });

  it('bounds cron results that share the same synthetic kind', () => {
    const cronNotice: UnifiedMessage = {
      role: 'synthetic',
      syntheticKind: 'subagent-notice',
      content: `<cron sessionID="exec-1" job="nightly">\n${'输出'.repeat(2_000)}\n</cron>`,
    };
    const user = { role: 'user', content: 'Continue' } as const;
    const bounded = boundSubagentNotices([cronNotice, user], () => 200);

    expect(bounded).toHaveLength(2);
    expect(bounded[0]?.content).toContain('<cron sessionID="exec-1" job="nightly">');
    expect(bounded[0]?.content).toContain('session_read');
    expect(bounded[0]?.content).not.toContain('输出');
    expect(cronNotice.content).toContain('输出');
  });
});

describe('budgeted subagent references in persisted parent history', () => {
  const userId = 'user-notice-budget';
  const sessionId = 'parent-notice-budget';

  beforeAll(async () => {
    await connectDb();
    await migrate();
    sqliteRun('INSERT INTO users (id, email, password_hash) VALUES (?, ?, ?)', [
      userId,
      `${userId}@example.test`,
      'unused',
    ]);
    sqliteRun(
      `INSERT INTO sessions (id, user_id, messages_json, state_status, metadata_json, title)
       VALUES (?, ?, '[]', 'idle', '{}', ?)`,
      [sessionId, userId, 'Subagent parent'],
    );
  });

  afterAll(async () => {
    await closeDb();
  });

  beforeEach(() => {
    sqliteRun('DELETE FROM part_v2 WHERE session_id = ?', [sessionId]);
    sqliteRun('DELETE FROM message_v2 WHERE session_id = ?', [sessionId]);
    sqliteRun("UPDATE sessions SET metadata_json = '{}' WHERE id = ?", [sessionId]);
  });

  it('reads only the original notice designated by a budget reference', async () => {
    const target = `<subagent sessionID="child" state="error">\n${'详细原因'.repeat(600)}\n</subagent>`;
    const other = '<subagent sessionID="child" state="error">\nA different dispatch\n</subagent>';
    for (const [notificationId, text] of [
      ['notice-original', target],
      ['notice-other', other],
    ] as const) {
      injectSyntheticSessionMessage({
        sessionId,
        userId,
        notificationId,
        text,
        metadata: { source: 'subagent', childID: 'child', agent: 'explore', state: 'failed' },
      });
    }
    const { messages } = buildBudgetedModelRequest({
      messages: toModelMessages(listMessagesWithParts({ sessionId, userId })),
      tools: [{ name: 'session_read' }],
      userId,
      route: { model: 'test-model', contextWindow: 2_048, maxOutputTokens: 512 },
    });
    const textParts = messages.flatMap((message) =>
      message.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])),
    );
    const reference = textParts.join('\n').match(/session_read\((\{[^\n]+\})\)/u)?.[1];
    expect(reference).toBeDefined();
    const result = await createDefaultSandbox().execute(
      { toolCallId: 'read-notice', toolName: 'session_read', rawInput: JSON.parse(reference!) },
      new AbortController().signal,
      sessionId,
      { userId },
    );

    expect(result.isError).toBe(false);
    expect(result.output).toContain(target);
    expect(result.output).not.toContain(other);
  });

  it('reads a long notice page by page through the public tool wrapper and model view', async () => {
    const messageId = 'notice-long';
    const text = `<subagent sessionID="child" state="completed">\n${'中🙂'.repeat(9_000)}\n${' 后续\n'.repeat(2_200)}</subagent>`;
    injectSyntheticSessionMessage({
      sessionId,
      userId,
      notificationId: messageId,
      text,
      metadata: { source: 'subagent', childID: 'child', state: 'done' },
    });
    sqliteRun('UPDATE sessions SET metadata_json = ? WHERE id = ?', [
      JSON.stringify({ toolInvokeAllowlist: ['session_read'] }),
      sessionId,
    ]);
    const definition = buildGatewayToolDefinitions().find(
      ({ function: tool }) => tool.name === 'session_read',
    );
    expect(definition?.function.parameters).toMatchObject({
      properties: { message_id: { type: 'string' }, offset: { type: 'integer', minimum: 0 } },
      required: ['session_id'],
    });

    const sandbox = createDefaultSandbox();
    let args = { session_id: sessionId, message_id: messageId, full: true, offset: 0 };
    let reconstructed = '';
    let done = false;
    for (let index = 0; index < 5; index += 1) {
      const toolCallId = `read-long-notice-${index}`;
      const toolName = 'tool_invoke';
      const input = { tool: 'session_read', arguments: args };
      appendSessionMessageV2({
        sessionId,
        userId,
        role: 'assistant',
        content: [{ type: 'tool_call', toolCallId, toolName, input }],
      });
      const result = await sandbox.execute(
        { toolCallId, toolName, rawInput: input },
        new AbortController().signal,
        sessionId,
        { userId },
      );
      expect(result.isError).toBe(false);
      appendSessionMessageV2({
        sessionId,
        userId,
        role: 'tool',
        content: [
          buildToolResultContent({ toolCallId, toolName, output: result.output, isError: false }),
        ],
      });
      const page = toModelMessages(listMessagesWithParts({ sessionId, userId })).find(
        (message) => message.role === 'tool' && message.toolCallId === toolCallId,
      )?.content;
      expect(page).toBe(result.output);
      const match = page?.match(/^\[Message 1\/1\][^\n]*\n([\s\S]*)$/m);
      if (!match || !page) throw new Error('Expected an exact session_read page');
      reconstructed += match[1];
      const reference = page.match(/session_read\((\{[^\n]+\})\)/u)?.[1];
      if (!reference) {
        done = true;
        break;
      }
      args = JSON.parse(reference);
      expect(args).toEqual({
        session_id: sessionId,
        message_id: messageId,
        full: true,
        offset: reconstructed.length,
      });
    }
    expect(done).toBe(true);
    expect(reconstructed).toBe(text);
  });

  it('deduplicates a notification delivered after terminal writeback by its persisted call identity', async () => {
    const toolCallId = 'first-dispatch';
    const clientRequestId = 'dispatch-request';
    const childSessionId = 'same-child';
    const body = 'The same conclusion was reported by both dispatches.';
    appendSessionMessageV2({
      sessionId,
      userId,
      role: 'assistant',
      clientRequestId,
      content: [{ type: 'tool_call', toolCallId, toolName: 'subagent', input: {} }],
    });
    syncParentTaskToolResult({
      assignedAgent: 'explore',
      parentSessionId: sessionId,
      parentToolReference: { clientRequestId, toolCallId },
      result: body,
      sessionId: childSessionId,
      status: 'done',
      taskId: 'internal-task',
      userId,
    });
    for (const [notificationId, sourceToolCallId] of [
      ['first-notification', toolCallId],
      ['second-notification', 'second-dispatch'],
    ] as const) {
      await deliverTaskCompletion({
        agent: 'explore',
        childSessionId,
        notificationId,
        parentSessionId: sessionId,
        resume: false,
        sourceToolCallId,
        state: 'done',
        text: body,
        userId,
      });
    }
    const history = listMessagesWithParts({ sessionId, userId });
    const request = buildBudgetedModelRequest({
      messages: toModelMessages(history),
      tools: [],
      userId,
      route: { model: 'test-model', contextWindow: 16_000, maxOutputTokens: 512 },
    });
    const noticeTexts = request.messages.flatMap((message) =>
      message.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])),
    );

    expect(noticeTexts).toHaveLength(2);
    expect(noticeTexts[0]).not.toContain(body);
    expect(noticeTexts[1]).toContain(body);
    expect(JSON.stringify(request.messages).split(body)).toHaveLength(3);
    // V2 工具结果有兼容副本，直接验证两条持久化通知的身份与原始正文。
    const notice = `<subagent sessionID="${childSessionId}" state="completed">\n${body}\n</subagent>`;
    expect(history.filter(({ info }) => info.role === 'synthetic')).toMatchObject([
      {
        info: { id: 'first-notification', metadata: { sourceToolCallId: toolCallId } },
        parts: [{ type: 'text', text: notice }],
      },
      {
        info: { id: 'second-notification', metadata: { sourceToolCallId: 'second-dispatch' } },
        parts: [{ type: 'text', text: notice }],
      },
    ]);
  });

  it.each(['call-tool-output', 'long-tool-output-'.repeat(25)])(
    'reads the original persisted output through its generated tool reference (ID length varies)',
    async (toolCallId) => {
      const resultText = '完整结论'.repeat(400);
      const clientRequestId = `request-${toolCallId.length}`;
      appendSessionMessageV2({
        sessionId,
        userId,
        role: 'assistant',
        clientRequestId,
        content: [{ type: 'tool_call', toolCallId, toolName: 'subagent', input: {} }],
      });
      syncParentTaskToolResult({
        assignedAgent: 'explore',
        parentSessionId: sessionId,
        parentToolReference: { clientRequestId, toolCallId },
        result: resultText,
        sessionId: 'child-output',
        status: 'done',
        taskId: 'task-output',
        userId,
      });
      const { messages } = buildBudgetedModelRequest({
        messages: toModelMessages(listMessagesWithParts({ sessionId, userId })),
        tools: [{ name: 'read_tool_output' }],
        userId,
        route: { model: 'test-model', contextWindow: 2_048, maxOutputTokens: 512 },
      });
      const output = messages
        .flatMap((message) => message.content)
        .find((part) => part.type === 'tool-result' && part.id === toolCallId);
      if (output?.type !== 'tool-result' || typeof output.result.value !== 'string') {
        throw new Error('Expected a textual tool result');
      }
      const reference = JSON.parse(output.result.value).message.match(
        /read_tool_output\((\{[^\n]+\})\)/u,
      )?.[1];
      expect(reference).toBeDefined();
      const readback = await createDefaultSandbox().execute(
        {
          toolCallId: 'read-terminal-output',
          toolName: 'read_tool_output',
          rawInput: { ...JSON.parse(reference), jsonPath: 'result' },
        },
        new AbortController().signal,
        sessionId,
        { userId },
      );

      expect(readback.isError).toBe(false);
      expect(readback.output).toMatchObject({ output: resultText });
    },
  );
});

describe('request budget estimate for CJK history', () => {
  it('weighs CJK characters as whole tokens so Chinese history is not underestimated', () => {
    const cjk = '中'.repeat(8_000);
    const latin = 'a'.repeat(8_000);
    const build = (text: string) => ({ system: [], messages: [{ content: text }], tools: [] });

    // `/4` 会把 8000 个中文字符读成 ~2000 token（低估约 4 倍）。压缩阈值与子代理
    // 预算现在共用 CJK 加权口径，两个入口都必须落在 8000 以上。
    expect(estimateProviderRequestTokens(build(cjk))).toBeGreaterThan(8_000);
    expect(estimateProviderRequestTokensForBudget(build(cjk))).toBeGreaterThan(8_000);
    // Latin 文本保持 `/4` 的既有比例：修 CJK 不能顺带把英文也放大。
    expect(estimateProviderRequestTokensForBudget(build(latin))).toBe(
      estimateProviderRequestTokens(build(latin)),
    );
    expect(estimateProviderRequestTokens(build(latin))).toBeLessThan(2_100);
  });

  it('reclaims notice budget when the history itself is Chinese-heavy', () => {
    const messages: UnifiedMessage[] = [
      { role: 'user', content: '中'.repeat(10_000) },
      notice('child-a', '输出'.repeat(400)),
    ];
    const route = {
      model: 'test-model',
      contextWindow: 12_000,
      maxOutputTokens: 512,
      maxTokens: 1_000,
    };

    const bounded = buildBudgetedModelRequest({ messages, tools: [], userId: 'test-user', route });
    const serialized = JSON.stringify(bounded.messages);

    expect(serialized).toContain('child-a');
    expect(serialized).not.toContain('输出');
  });

  it('replaces a 50k-token subagent summary when a near-full 200k parent request cannot fit it', () => {
    const parentHistory = { role: 'user', content: '中'.repeat(150_000) } as const;
    const summary = '结论'.repeat(25_000);
    const messages: UnifiedMessage[] = [parentHistory, notice('child-near-limit', summary)];
    const tools = [{ name: 'session_read', description: 'read the exact persisted notice' }];
    const route = {
      model: 'test-model',
      contextWindow: 200_000,
      maxOutputTokens: 8_000,
    };

    const bounded = buildBudgetedModelRequest({ messages, tools, userId: 'test-user', route });
    const request = { ...bounded, tools };
    const serialized = JSON.stringify(bounded.messages);

    expect(estimateProviderRequestTokens(request)).toBeLessThanOrEqual(192_000);
    expect(serialized).toContain('child-near-limit');
    expect(serialized).toContain('session_read');
    expect(serialized).not.toContain(summary);
    expect(messages[1]?.content).toContain(summary);
  });
});

function taskCompletion(
  toolCallId: string,
  childId: string,
  result: string,
  toolName = 'subagent',
  state: 'completed' | 'error' | 'cancelled' = 'completed',
): UnifiedMessage[] {
  return [
    {
      role: 'assistant',
      content: null,
      toolCalls: [{ id: toolCallId, name: toolName, arguments: '{}' }],
    },
    {
      role: 'tool',
      toolName,
      toolCallId,
      ...(state === 'error' ? { isError: true } : {}),
      content: JSON.stringify({
        sessionId: childId,
        status: state === 'completed' ? 'done' : state === 'error' ? 'failed' : 'cancelled',
        ...(state === 'completed' ? { result } : { errorMessage: result }),
        message: `task_id: ${childId}（如需继续本任务可用来 resume）\n\n<subagent sessionID="${childId}" state="${state}">\n${result}\n</subagent>`,
      }),
    },
  ];
}

describe('model request with subagent completions', () => {
  it('sends the terminal result once even before a completion notice is available', () => {
    const result = 'The build passed with 21 tests.';
    const messages = taskCompletion('call-before-notice', 'child-a', result, 'task');
    const bounded = buildBudgetedModelRequest({
      messages,
      tools: [],
      userId: 'test-user',
      route: { model: 'test-model', contextWindow: 16_000 },
    });

    expect(bounded.messages[0]?.content[0]).toMatchObject({
      type: 'tool-call',
      id: 'call-before-notice',
    });
    expect(bounded.messages[1]?.content[0]).toMatchObject({
      type: 'tool-result',
      id: 'call-before-notice',
    });
    expect(JSON.stringify(bounded.messages).split(result)).toHaveLength(2);
    expect(messages[1]?.content?.split(result)).toHaveLength(3);
  });

  it('deduplicates a paired notice by tool call without merging another delivery for the same child', () => {
    const result = 'The check passed for this dispatch.';
    const user: UnifiedMessage = { role: 'user', content: 'Run the check again' };
    const messages = [
      ...taskCompletion('call-first', 'child-a', result),
      notice('child-a', result, 'completed', 'call-first'),
      user,
      notice('child-a', result, 'completed', 'call-second'),
    ];
    const bounded = buildBudgetedModelRequest({
      messages,
      tools: [],
      userId: 'test-user',
      route: { model: 'test-model', contextWindow: 16_000, maxOutputTokens: 512 },
    });

    expect(bounded.messages).toHaveLength(5);
    expect(bounded.messages[1]?.content[0]).toMatchObject({
      type: 'tool-result',
      id: 'call-first',
    });
    expect(bounded.messages[2]?.content[0]).toMatchObject({
      type: 'text',
      text: expect.not.stringContaining(result),
    });
    expect(bounded.messages[3]?.content[0]).toEqual({ type: 'text', text: user.content });
    expect(bounded.messages[4]?.content[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining(result),
    });
    expect(messages[2]?.content).toContain(result);
  });

  it.each([
    ['child', 'child-b', 'completed', 'The check passed.'],
    ['state', 'child-a', 'error', 'The check passed.'],
    ['body', 'child-a', 'completed', 'A different conclusion.'],
  ])(
    'keeps the notice body when the %s differs despite a shared call ID',
    (_, child, state, body) => {
      const toolCallId = 'shared-call';
      const completion = taskCompletion(toolCallId, 'child-a', 'The check passed.');
      const notification = notice(child, body, state, toolCallId);
      const messages = [...completion, notification];
      const bounded = boundSubagentNotices(messages, () => 16_000);

      expect(bounded.at(-1)).toBe(notification);
    },
  );

  it('preserves a notice that precedes its terminal tool result in history', () => {
    const body = 'The child finished before the tool result was written.';
    const toolCallId = 'call-late-writeback';
    const [call, result] = taskCompletion(toolCallId, 'child-a', body);
    const messages = [call!, notice('child-a', body, 'completed', toolCallId), result!];
    const bounded = boundSubagentNotices(messages, () => 16_000);

    expect(bounded[1]).toEqual(messages[1]);
    expect(bounded[2]?.content?.split(body)).toHaveLength(2);
  });

  it('budgets a tool-only completion and keeps its exact readback and call/result pair', () => {
    const result = '输出'.repeat(8_000);
    const callId = 'call-tool-only';
    const messages = taskCompletion(callId, 'resumable-child', result);
    const tools = [{ name: 'read_tool_output' }];
    const bounded = buildBudgetedModelRequest({
      messages,
      tools,
      userId: 'test-user',
      route: { model: 'test-model', contextWindow: 2_048, maxOutputTokens: 512 },
    });

    expect(bounded.messages).toHaveLength(2);
    expect(bounded.messages[0]?.content[0]).toMatchObject({ type: 'tool-call', id: callId });
    expect(bounded.messages[1]?.content[0]).toMatchObject({ type: 'tool-result', id: callId });
    const serialized = JSON.stringify(bounded.messages);
    expect(serialized).toContain('resumable-child');
    expect(serialized).toContain('read_tool_output');
    expect(serialized).not.toContain('输出');
    expect(estimateProviderRequestTokens({ ...bounded, tools })).toBeLessThan(1_536);
    expect(messages[1]?.content).toContain(result);
  });

  it.each(['error', 'cancelled'] as const)(
    'keeps an exact short readback reference for an oversized %s with a long call ID',
    (state) => {
      const callId = 'long-call-id-'.repeat(30);
      const result = '详细终止原因'.repeat(900);
      const messages = taskCompletion(callId, 'child-stopped', result, 'task', state);
      const { messages: bounded } = buildBudgetedModelRequest({
        messages,
        tools: [{ name: 'read_tool_output' }],
        userId: 'test-user',
        route: { model: 'test-model', contextWindow: 2_048, maxOutputTokens: 512 },
      });
      const output = bounded[1]?.content[0];
      expect(output).toMatchObject({ type: 'tool-result', id: callId });
      if (output?.type !== 'tool-result' || typeof output.result.value !== 'string') {
        throw new Error('Expected a textual tool result');
      }
      const parsed = JSON.parse(output.result.value);
      expect(parsed.message).toContain(`state="${state}"`);
      expect(parsed.message).toMatch(/read_tool_output\(\{"toolCallRef":"[a-f0-9]{64}"\}\)/u);
      expect(parsed.message).not.toContain(callId);
      expect(parsed.message).not.toContain('详细终止原因');
      expect(messages[1]?.content).toContain(result);
    },
  );

  it('fits a burst of completions into the configured window without changing the system or user messages', () => {
    const ordinaryMessages: UnifiedMessage[] = [
      { role: 'system', content: 's'.repeat(4_000) },
      { role: 'user', content: 'u'.repeat(20_000) },
      { role: 'user', content: 'Can we continue?' },
    ];
    const notifications = Array.from({ length: 12 }, (_, i) =>
      notice(`child-${i}`, '输出'.repeat(2_000)),
    );
    const messages = [...ordinaryMessages.slice(0, -1), ...notifications, ordinaryMessages.at(-1)!];
    const tools = [{ name: 'session_read', description: 't'.repeat(3_000) }];
    const route = {
      model: 'test-model',
      contextWindow: 128_000,
      contextWindowOverride: 9_000,
      maxOutputTokens: 512,
      maxTokens: 1_500,
    };

    const original = extractNativeSystemFromUnifiedMessages(messages);
    expect(estimateProviderRequestTokens({ ...original, tools })).toBeGreaterThan(9_000);

    const bounded = buildBudgetedModelRequest({ messages, tools, userId: 'test-user', route });
    const expected = extractNativeSystemFromUnifiedMessages(ordinaryMessages);
    expect(estimateProviderRequestTokens({ ...bounded, tools })).toBeLessThan(7_500);
    expect(bounded.system).toEqual(expected.system);
    expect(bounded.messages[0]).toEqual(expected.messages[0]);
    expect(bounded.messages.at(-1)).toEqual(expected.messages.at(-1));
    expect(JSON.stringify(bounded.messages)).toContain('child-11');
    expect(JSON.stringify(bounded.messages)).not.toContain('输出');
    expect(notifications[0]?.content).toContain('输出');
  });
});
