import { describe, expect, test } from 'vitest';
import type { ChatMessage, ChatMessagePart } from '../../conversation-runtime/messages/support.js';
import { isBlankAssistantContentInMinimalMode } from './blank-assistant-content.js';
import { detectMinimalProcessRuns } from './minimal-process-merge.js';

/** 一轮纯过程消息：空思考块 + 一个工具调用（网关按轮持久化的典型形态）。 */
function processRound(id: string, toolName = 'run_code'): ChatMessage {
  const parts: ChatMessagePart[] = [
    { id: `${id}-reasoning`, type: 'reasoning', text: '' },
    {
      id: `${id}-tool`,
      type: 'tool',
      toolCallId: `${id}-tool`,
      toolName,
      input: {},
      status: 'completed',
    },
  ];
  return { id, role: 'assistant', content: '', status: 'completed', parts };
}

function textMessage(id: string, text: string): ChatMessage {
  return {
    id,
    role: 'assistant',
    content: '',
    status: 'completed',
    parts: [{ id: `${id}-text`, type: 'text', text }],
  };
}

function blankMessage(id: string): ChatMessage {
  return { id, role: 'assistant', content: '', status: 'completed' };
}

/**
 * 压缩提示卡（「正在自动压缩上下文」/「已自动压缩上下文」）：
 * role 仍是 `assistant`，content 是压缩卡 JSON（`{ type: 'compaction', payload }`）。
 */
function compactionMessage(
  id: string,
  options: { phase?: 'started' | 'completed'; withParts?: boolean } = {},
): ChatMessage {
  const content = JSON.stringify({
    type: 'compaction',
    payload: {
      title: 'compact',
      summary: '系统已压缩较早的对话内容。',
      trigger: 'automatic',
      phase: options.phase ?? 'started',
    },
  });
  return {
    id,
    role: 'assistant',
    content,
    status: 'completed',
    // 服务端持久化后归一化的形态：content 数组 → text part；本地流式插入的那条没有 parts。
    ...(options.withParts
      ? { parts: [{ id: `${id}-text`, type: 'text' as const, text: content }] }
      : {}),
  };
}

describe('detectMinimalProcessRuns', () => {
  test('连续的纯过程轮并成一个段，parts 按消息顺序拼接', () => {
    const plan = detectMinimalProcessRuns([processRound('m1'), processRound('m2')]);

    const run = plan.runs.get(0);
    expect(run?.indices).toEqual([0, 1]);
    expect(run?.mergedMessage.id).toBe('m1');
    expect(run?.mergedMessage.parts?.map((part) => part.id)).toEqual([
      'm1-reasoning',
      'm1-tool',
      'm2-reasoning',
      'm2-tool',
    ]);
    // 尾条换成零高度锚点。
    expect(plan.headByTail.get(1)).toBe(0);
    expect(plan.headByTail.get(0)).toBeUndefined();
  });

  test('单条候选不构成段（≥2 才合并）', () => {
    const plan = detectMinimalProcessRuns([processRound('m1')]);
    expect(plan.runs.size).toBe(0);
    expect(plan.headByTail.size).toBe(0);
  });

  test('可见正文是段边界：正文两侧的过程段不跨它合并', () => {
    const plan = detectMinimalProcessRuns([
      processRound('m1'),
      textMessage('m2', '开始实施。先改网关的 manager.ts'),
      processRound('m3'),
    ]);

    // 两侧各只剩 1 条 → 都不成段。
    expect(plan.runs.size).toBe(0);
  });

  test('正文把长段切成两段（各自仍 >= 2 时分别成段）', () => {
    const plan = detectMinimalProcessRuns([
      processRound('m1'),
      processRound('m2'),
      textMessage('m3', '接下来跑测试'),
      processRound('m4'),
      processRound('m5'),
    ]);

    expect([...plan.runs.keys()]).toEqual([0, 3]);
    expect(plan.runs.get(0)?.indices).toEqual([0, 1]);
    expect(plan.runs.get(3)?.indices).toEqual([3, 4]);
    expect(plan.headByTail.get(4)).toBe(3);
  });

  test('整条空白消息不打断段（渲染层是零高度锚点，屏幕上不存在）', () => {
    const plan = detectMinimalProcessRuns([
      processRound('m1'),
      blankMessage('m2'),
      processRound('m3'),
    ]);

    const run = plan.runs.get(0);
    expect(run?.indices).toEqual([0, 2]);
    expect(plan.headByTail.get(2)).toBe(0);
  });

  test('流式消息作为段尾参与合并，并标出 streamingIndex（渲染层据此用流式闭包）', () => {
    const streaming = { ...processRound('m2'), status: 'streaming' as const };
    const plan = detectMinimalProcessRuns([processRound('m1'), streaming]);

    const run = plan.runs.get(0);
    expect(run?.indices).toEqual([0, 1]);
    expect(run?.streamingIndex).toBe(1);
    // 整段状态按「流式」呈现（meta 行显示「生成中」）。
    expect(run?.mergedMessage.status).toBe('streaming');
    expect(plan.headByTail.get(1)).toBe(0);
  });

  test('含运行中工具的流式消息仍参与合并（运行中不再算必须可见，避免撑开 → 折叠跳动）', () => {
    const streaming = {
      ...processRound('m2'),
      status: 'streaming' as const,
      parts: [
        { id: 'm2-r', type: 'reasoning' as const, text: '' },
        {
          id: 'm2-t',
          type: 'tool' as const,
          toolCallId: 'm2-t',
          toolName: 'bash',
          input: {},
          status: 'running' as const,
        },
      ],
    };
    const plan = detectMinimalProcessRuns([processRound('m1'), streaming]);
    const run = plan.runs.get(0);
    expect(run?.indices).toEqual([0, 1]);
    expect(run?.streamingIndex).toBe(1);
    expect(plan.headByTail.get(1)).toBe(0);
  });

  test('带文件变更卡的消息是边界（合并只取 parts，会吞掉尾条的卡）', () => {
    const withSummary: ChatMessage = {
      ...processRound('m2'),
      modifiedFilesSummary: {
        files: [{ path: 'src/a.ts', additions: 1, deletions: 0 }],
      } as unknown as ChatMessage['modifiedFilesSummary'],
    };
    const plan = detectMinimalProcessRuns([processRound('m1'), withSummary, processRound('m3')]);
    expect(plan.runs.size).toBe(0);
  });

  test('合并后的消息丢弃逐块思考标记（下标按单条消息对齐，拼接后会错位）', () => {
    const first: ChatMessage = {
      ...processRound('m1'),
      reasoningBlocksEndedFlags: [true],
      reasoningBlocksDurationsMs: [1200],
    };
    const plan = detectMinimalProcessRuns([first, processRound('m2')]);

    const merged = plan.runs.get(0)?.mergedMessage;
    expect(merged?.reasoningBlocksEndedFlags).toBeUndefined();
    expect(merged?.reasoningBlocksDurationsMs).toBeUndefined();
  });

  test('老消息（无 parts，content 是 trace 载荷）同样参与合并', () => {
    const legacy = (id: string): ChatMessage => ({
      id,
      role: 'assistant',
      content: JSON.stringify({
        type: 'assistant_trace',
        payload: {
          text: '',
          reasoningBlocks: ['想一想'],
          toolCalls: [{ toolCallId: `${id}-tool`, toolName: 'bash', input: {}, output: null }],
        },
      }),
      status: 'completed',
    });

    const plan = detectMinimalProcessRuns([legacy('m1'), legacy('m2')]);
    const merged = plan.runs.get(0)?.mergedMessage;
    // trace 载荷补成 parts：思考 + 工具 × 2 条消息。
    expect(merged?.parts?.length).toBe(4);
    expect(
      merged?.parts?.every((part) => part.id.startsWith('m1') || part.id.startsWith('m2')),
    ).toBe(true);
  });

  test('工具执行错误不打断合并（失败轮次与普通轮次一样并进段）', () => {
    const failed: ChatMessage = {
      id: 'm2',
      role: 'assistant',
      content: '',
      status: 'completed',
      parts: [
        { id: 'm2-reasoning', type: 'reasoning', text: '' },
        {
          id: 'm2-tool',
          type: 'tool',
          toolCallId: 'm2-tool',
          toolName: 'run_code',
          input: {},
          status: 'failed',
        },
      ],
    };

    const plan = detectMinimalProcessRuns([
      processRound('m1'),
      failed,
      processRound('m3'),
      processRound('m4'),
    ]);

    expect([...plan.runs.keys()]).toEqual([0]);
    expect(plan.runs.get(0)?.indices).toEqual([0, 1, 2, 3]);
    expect(plan.headByTail.get(1)).toBe(0);
  });

  test('已结算的提问工具是段边界（合并段不能把强制展开带进来）', () => {
    const question: ChatMessage = {
      id: 'm2',
      role: 'assistant',
      content: '',
      status: 'completed',
      parts: [
        {
          id: 'm2-tool',
          type: 'tool',
          toolCallId: 'm2-tool',
          toolName: 'question',
          input: {},
          output: { answers: [] },
          status: 'completed',
        },
      ],
    };

    const plan = detectMinimalProcessRuns([processRound('m1'), question, processRound('m3')]);
    expect(plan.runs.size).toBe(0);
  });

  test('运行中的纯过程轮参与合并（不再因运行中变成段边界）', () => {
    const running: ChatMessage = {
      id: 'm2',
      role: 'assistant',
      content: '',
      status: 'completed',
      parts: [
        {
          id: 'm2-tool',
          type: 'tool',
          toolCallId: 'm2-tool',
          toolName: 'bash',
          input: {},
          status: 'running',
        },
      ],
    };

    const plan = detectMinimalProcessRuns([processRound('m1'), running, processRound('m3')]);
    expect(plan.runs.get(0)?.indices).toEqual([0, 1, 2]);
    expect(plan.headByTail.get(1)).toBe(0);
    expect(plan.headByTail.get(2)).toBe(0);
  });

  test('待审批（paused）的工具仍是段边界（合并段不能把强制展开带进来）', () => {
    const paused: ChatMessage = {
      id: 'm2',
      role: 'assistant',
      content: '',
      status: 'completed',
      parts: [
        {
          id: 'm2-tool',
          type: 'tool',
          toolCallId: 'm2-tool',
          toolName: 'bash',
          input: {},
          status: 'paused',
        },
      ],
    };

    const plan = detectMinimalProcessRuns([processRound('m1'), paused, processRound('m3')]);
    expect(plan.runs.size).toBe(0);
  });

  test('等待回答的提问工具被剔除后不算过程项（该消息不参与合并）', () => {
    const pendingQuestion: ChatMessage = {
      id: 'm2',
      role: 'assistant',
      content: '',
      status: 'completed',
      parts: [
        {
          id: 'q1',
          type: 'tool',
          toolCallId: 'q1',
          toolName: 'question',
          input: {},
          status: 'running',
        },
      ],
    };

    const plan = detectMinimalProcessRuns([processRound('m1'), pendingQuestion]);
    // 提问消息在流内不渲染，按空白处理（不打断段）——两侧各 1 条，仍不成段。
    expect(plan.runs.size).toBe(0);

    const withMore = detectMinimalProcessRuns([
      processRound('m1'),
      pendingQuestion,
      processRound('m3'),
    ]);
    expect(withMore.runs.get(0)?.indices).toEqual([0, 2]);
  });

  test('压缩提示（正在自动压缩上下文）是段边界，不并进合并段', () => {
    const plan = detectMinimalProcessRuns([
      processRound('m1'),
      processRound('m2'),
      compactionMessage('assistant_event:compaction:run-1'),
      processRound('m3'),
      processRound('m4'),
    ]);

    expect([...plan.runs.keys()]).toEqual([0, 3]);
    expect(plan.runs.get(0)?.indices).toEqual([0, 1]);
    expect(plan.runs.get(3)?.indices).toEqual([3, 4]);
  });

  test('压缩提示带 parts（服务端归一化形态）同样是段边界', () => {
    const plan = detectMinimalProcessRuns([
      processRound('m1'),
      compactionMessage('assistant_event:compaction:run-1', { withParts: true }),
      processRound('m2'),
    ]);

    // 压缩卡把两侧切断，各剩 1 条 → 都不成段。
    expect(plan.runs.size).toBe(0);
  });

  test('压缩提示在简洁档不是空白消息（不得被换成零高度锚点）', () => {
    expect(isBlankAssistantContentInMinimalMode(compactionMessage('c1'))).toBe(false);
    expect(isBlankAssistantContentInMinimalMode(compactionMessage('c2', { withParts: true }))).toBe(
      false,
    );
  });
});
