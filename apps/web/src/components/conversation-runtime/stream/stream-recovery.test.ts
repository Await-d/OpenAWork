import type { RunEvent } from '@openAwork/shared';
import { describe, expect, it } from 'vitest';

import {
  recoverActiveAssistantStream,
  recoveredStreamHasVisibleContent,
} from './stream-recovery.js';

describe('recoveredStreamHasVisibleContent', () => {
  const base = {
    lastSeq: null,
    messageId: null,
    parts: [],
    startedAt: null,
    text: '',
    thinkingBlocks: [],
    toolCalls: [],
    usage: null,
  } satisfies Parameters<typeof recoveredStreamHasVisibleContent>[0];

  it('只有 usage 的空快照不算可见内容（不能撑起流式气泡）', () => {
    expect(recoveredStreamHasVisibleContent(base)).toBe(false);
    expect(
      recoveredStreamHasVisibleContent({
        ...base,
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, round: 3 },
      }),
    ).toBe(false);
  });

  it('任一类进行中片段都算可见内容', () => {
    expect(recoveredStreamHasVisibleContent({ ...base, text: '输出中' })).toBe(true);
    expect(
      recoveredStreamHasVisibleContent({ ...base, parts: [{ id: 'p', type: 'text', text: 'x' }] }),
    ).toBe(true);
    expect(
      recoveredStreamHasVisibleContent({
        ...base,
        thinkingBlocks: [{ key: 'k', text: '思考', startedAt: 1 }],
      }),
    ).toBe(true);
    expect(
      recoveredStreamHasVisibleContent({
        ...base,
        toolCalls: [{ toolCallId: 'c', toolName: 'bash', input: {}, status: 'running' }],
      }),
    ).toBe(true);
  });
});

describe('recoverActiveAssistantStream', () => {
  it('最后一轮已落库（usage 是轮结束信号）时不把它的正文当成进行中轮', () => {
    const recovered = recoverActiveAssistantStream({
      hasActiveStream: true,
      activeStreamStartedAt: 100,
      sessionStateStatus: 'running',
      messages: [],
      runEvents: [
        {
          type: 'text_delta',
          delta: 'hello',
          runId: 'run-1',
          occurredAt: 120,
        },
        {
          type: 'usage',
          inputTokens: 10,
          outputTokens: 20,
          totalTokens: 30,
          round: 1,
          runId: 'run-1',
          occurredAt: 130,
        },
      ],
    });

    // `usage` 在 `finalizeAssistant` 落库之后发出，所以这轮内容已经由 transcript
    // 负责；快照再持有它，attach 就会用下一轮的键把同一批内容重复提交一次。
    expect(recovered).toMatchObject({
      text: '',
      parts: [],
      toolCalls: [],
      usage: {
        inputTokens: 10,
        outputTokens: 20,
        totalTokens: 30,
      },
    });
    expect(recovered?.upstreamSummary).toBeUndefined();
  });

  it('多轮 run 的恢复快照只保留最后一个 usage 之后的进行中轮', () => {
    const recovered = recoverActiveAssistantStream({
      hasActiveStream: true,
      activeStreamStartedAt: 100,
      sessionStateStatus: 'running',
      messages: [],
      runEvents: [
        {
          type: 'text_delta',
          delta: '第一轮输出',
          runId: 'run-multi',
          occurredAt: 110,
        },
        {
          type: 'tool_call_delta',
          toolCallId: 'call-1',
          toolName: 'bash',
          inputDelta: '{"command":"ls"}',
          runId: 'run-multi',
          occurredAt: 115,
        },
        {
          type: 'usage',
          inputTokens: 1,
          outputTokens: 2,
          totalTokens: 3,
          round: 1,
          runId: 'run-multi',
          occurredAt: 120,
        },
        {
          type: 'tool_result',
          toolCallId: 'call-1',
          toolName: 'bash',
          output: { ok: true },
          isError: false,
          runId: 'run-multi',
          occurredAt: 130,
        },
        {
          type: 'text_delta',
          delta: '第二轮输出',
          runId: 'run-multi',
          occurredAt: 140,
        },
      ],
    });

    expect(recovered?.text).toBe('第二轮输出');
    expect(recovered?.parts.map((part) => part.type)).toEqual(['text']);
    // usage 仍是本轮之前已完成的轮次（网关每轮只发一次），调用方据此推出当前轮。
    expect(recovered?.usage?.round).toBe(1);
  });

  it('run 已终态（最后事件是 done）时不产出恢复快照', () => {
    const recovered = recoverActiveAssistantStream({
      hasActiveStream: true,
      activeStreamStartedAt: 100,
      sessionStateStatus: 'paused',
      messages: [],
      runEvents: [
        {
          type: 'text_delta',
          delta: '我先确认一下',
          runId: 'run-question',
          occurredAt: 110,
        },
        {
          type: 'usage',
          inputTokens: 5,
          outputTokens: 6,
          totalTokens: 11,
          round: 11,
          runId: 'run-question',
          occurredAt: 120,
        },
        {
          type: 'done',
          stopReason: 'tool_permission',
          runId: 'run-question',
          occurredAt: 130,
        } as RunEvent,
      ],
    });

    // 提问 / 审批暂停后主 run 立刻 done，这轮内容已落库，快照不应再充当「进行中」。
    expect(recovered).toBeNull();
  });

  it('恢复活动流时保留最早解析到的上游路由信息', () => {
    const recovered = recoverActiveAssistantStream({
      hasActiveStream: true,
      activeStreamStartedAt: 100,
      sessionStateStatus: 'running',
      messages: [],
      runEvents: [
        {
          type: 'upstream_route',
          modelId: 'gpt-5.4',
          providerId: 'openai-fast',
          runId: 'run-1',
          occurredAt: 110,
        },
        {
          type: 'text_delta',
          delta: 'hello',
          runId: 'run-1',
          occurredAt: 120,
        },
      ],
    });

    expect(recovered?.upstreamRoute).toEqual({
      modelId: 'gpt-5.4',
      providerId: 'openai-fast',
    });
  });

  it('把 recovery 的 runEventCursor 记成快照的排他游标（lastSeq）', async () => {
    const recovered = recoverActiveAssistantStream({
      hasActiveStream: true,
      activeStreamStartedAt: 100,
      sessionStateStatus: 'running',
      messages: [],
      runEventCursor: 42,
      runEvents: [
        {
          type: 'text_delta',
          delta: '进行中',
          runId: 'run-1',
          occurredAt: 120,
        },
      ],
    });

    // attach 用它判断「本端已拥有到哪个 seq」；缺失就会退回 0 整轮重放。
    expect(recovered?.lastSeq).toBe(42);
  });

  it('轮次边界的空快照同样携带游标（它声明的是「本地内容覆盖到哪」，与可见内容无关）', async () => {
    const recovered = recoverActiveAssistantStream({
      hasActiveStream: true,
      activeStreamStartedAt: 100,
      sessionStateStatus: 'running',
      messages: [],
      runEventCursor: 7,
      runEvents: [
        {
          type: 'text_delta',
          delta: '已落库的上一轮',
          runId: 'run-1',
          occurredAt: 120,
        },
        {
          type: 'usage',
          inputTokens: 1,
          outputTokens: 2,
          totalTokens: 3,
          round: 1,
          runId: 'run-1',
          occurredAt: 130,
        },
      ],
    });

    expect(recovered).not.toBeNull();
    expect(recovered?.text).toBe('');
    expect(recovered?.lastSeq).toBe(7);
  });

  it('没有游标（缺省 / null）时 lastSeq 为 null，而不是伪造 0', async () => {
    const runEvents: RunEvent[] = [
      {
        type: 'text_delta',
        delta: '进行中',
        runId: 'run-1',
        occurredAt: 120,
      },
    ];

    const missing = recoverActiveAssistantStream({
      hasActiveStream: true,
      activeStreamStartedAt: 100,
      sessionStateStatus: 'running',
      messages: [],
      runEvents,
    });
    const explicitNull = recoverActiveAssistantStream({
      hasActiveStream: true,
      activeStreamStartedAt: 100,
      sessionStateStatus: 'running',
      messages: [],
      runEventCursor: null,
      runEvents,
    });

    // null 表示「无法确定覆盖到哪」，调用方据此退回 0 重放；写成 0 会被下游当成
    // 「已经确定是 0」，两者在后续拼接上语义不同。
    expect(missing?.lastSeq).toBeNull();
    expect(explicitNull?.lastSeq).toBeNull();
  });

  it('按事件到达顺序恢复文本和工具，并把工具结果合并到原位置', () => {
    const recovered = recoverActiveAssistantStream({
      hasActiveStream: true,
      activeStreamStartedAt: 100,
      sessionStateStatus: 'running',
      messages: [],
      runEvents: [
        {
          type: 'text_delta',
          delta: '先检查配置。',
          runId: 'run-ordered',
          occurredAt: 110,
        },
        {
          type: 'tool_call_delta',
          toolCallId: 'tool-read',
          toolName: 'read_file',
          inputDelta: '{"path":"config.json"}',
          runId: 'run-ordered',
          occurredAt: 120,
        },
        {
          type: 'tool_result',
          toolCallId: 'tool-read',
          toolName: 'read_file',
          output: { exists: true },
          isError: false,
          runId: 'run-ordered',
          occurredAt: 130,
        },
        {
          type: 'text_delta',
          delta: '配置正常，再检查入口。',
          runId: 'run-ordered',
          occurredAt: 140,
        },
        {
          type: 'tool_call_delta',
          toolCallId: 'tool-entry',
          toolName: 'read_file',
          inputDelta: '{"path":"index.ts"}',
          runId: 'run-ordered',
          occurredAt: 150,
        },
      ],
    });

    expect(recovered?.parts.map((part) => part.type)).toEqual(['text', 'tool', 'text', 'tool']);
    expect(recovered?.parts[1]).toMatchObject({
      type: 'tool',
      toolCallId: 'tool-read',
      output: { exists: true },
      status: 'completed',
    });
  });

  /**
   * 回归：续跑（提问回答 / 审批通过后的 resume）会开一个新 run，并把**上一轮已提交
   * 工具**的 `tool_result` 再写一遍到新 run 的事件流里，而它的 `tool_call_delta`
   * 留在旧 run。按新 run 重建 overlay 时，这条结果没有配对调用，会被「孤儿
   * tool_result 就地占位」规则插成一张凭空的工具卡 —— 历史消息里那张才是真的，
   * 于是同一张提问卡在转录里出现两次，且刷新后 attach 会再建一次（不会自愈）。
   */
  it('不把上一轮已提交工具的 tool_result 重新插成占位卡（否则同一张卡出现两次）', () => {
    const recovered = recoverActiveAssistantStream({
      hasActiveStream: true,
      activeStreamStartedAt: 100,
      sessionStateStatus: 'running',
      messages: [
        {
          id: 'assistant-committed',
          role: 'assistant',
          content: '',
          parts: [
            {
              id: 'committed-question',
              type: 'tool',
              toolCallId: 'committed-question',
              toolName: 'question',
              input: {},
            },
          ],
        },
      ],
      runEvents: [
        {
          type: 'tool_result',
          toolCallId: 'committed-question',
          toolName: 'question',
          output: '下一步怎么走？="先补视觉验收"',
          isError: false,
          runId: 'run-resumed',
          occurredAt: 110,
        },
        {
          type: 'text_delta',
          delta: '继续处理。',
          runId: 'run-resumed',
          occurredAt: 120,
        },
      ],
    });

    expect(recovered?.parts.map((part) => part.type)).toEqual(['text']);
    expect(recovered?.toolCalls).toEqual([]);
  });

  it('真孤儿结果（历史里也没有该工具）仍就地占位，不能把工具输出丢掉', () => {
    const recovered = recoverActiveAssistantStream({
      hasActiveStream: true,
      activeStreamStartedAt: 100,
      sessionStateStatus: 'running',
      // 服务端快照从工具中段开始：历史里没有任何 assistant 消息。
      messages: [],
      runEvents: [
        {
          type: 'tool_result',
          toolCallId: 'orphan-call',
          toolName: 'read_file',
          output: { exists: true },
          isError: false,
          runId: 'run-orphan',
          occurredAt: 110,
        },
      ],
    });

    expect(recovered?.parts.map((part) => part.type)).toEqual(['tool']);
    expect(recovered?.parts[0]).toMatchObject({ toolCallId: 'orphan-call', status: 'completed' });
  });

  it('tool_result 先于 tool_call 到达（本 run 声明过该 id）时仍就地占位并补齐', () => {
    const recovered = recoverActiveAssistantStream({
      hasActiveStream: true,
      activeStreamStartedAt: 100,
      sessionStateStatus: 'running',
      messages: [],
      runEvents: [
        {
          type: 'tool_result',
          toolCallId: 'late-call',
          toolName: 'read_file',
          output: { exists: true },
          isError: false,
          runId: 'run-late',
          occurredAt: 110,
        },
        {
          type: 'tool_call_delta',
          toolCallId: 'late-call',
          toolName: 'read_file',
          inputDelta: '{"path":"index.ts"}',
          runId: 'run-late',
          occurredAt: 120,
        },
      ],
    });

    expect(recovered?.parts.map((part) => part.type)).toEqual(['tool']);
    expect(recovered?.parts[0]).toMatchObject({
      type: 'tool',
      toolCallId: 'late-call',
      toolName: 'read_file',
      output: { exists: true },
      status: 'completed',
    });
  });
});
