/**
 * 共置测试：`streaming-message-merge.ts`。
 *
 * `replaceOrAppendStreamedAssistantMessage` 决定流结束时的最终消息是
 * 替换某个本地占位消息还是追加。匹配优先级：
 *
 * 1. 消息 ID 完全相同；
 * 2. 分片 ID 重叠（确定性，无启发式）；
 * 3. 本轮流见过的 toolCallId 与本地 trace 重叠；
 * 4. 正文本 / 推理块前缀匹配；
 * 5. 快照等价兜底。
 *
 * 回溯遇到用户消息立即停止，且最多检查 5 条 trace 消息。后者保证多轮
 * 工具回合中，最终消息不会错误覆盖更早一轮的完整消息。
 *
 * `placeAtTurnTail: true` 是**收尾专用**开关：回合内可能残留事件卡（权限 / 工具结果 /
 * 压缩），定稿消息必须落到回合末尾，否则不再是最新消息（被折叠 + 滚动跟随挂起）。
 * 轮次提交（`commitStreamingRound`）不传该开关，保持原位替换语义。
 */
import { describe, expect, it } from 'vitest';
import { replaceOrAppendStreamedAssistantMessage } from './streaming-message-merge.js';
import { createAssistantEventCardContent } from './card-codec.js';
import type { ChatMessage, ChatToolPart } from './message-model.js';
import { createAssistantTraceContent } from './trace-codec.js';

function toolPart(toolCallId: string, status: 'running' | 'completed'): ChatToolPart {
  return {
    id: toolCallId,
    type: 'tool',
    toolCallId,
    toolName: 'Bash',
    input: {},
    status,
  };
}

describe('replaceOrAppendStreamedAssistantMessage', () => {
  it('相同消息 ID 时原位替换，并落到回合末尾（事件卡之后）', () => {
    const user: ChatMessage = { id: 'u-1', role: 'user', content: '问题' };
    const placeholder: ChatMessage = {
      id: 'stream-1',
      role: 'assistant',
      content: '',
      status: 'streaming',
    };
    const eventCard: ChatMessage = {
      id: 'card-1',
      role: 'assistant',
      content: createAssistantEventCardContent({
        kind: 'tool',
        title: '工具执行',
        message: '完成',
        status: 'success',
      }),
      status: 'completed',
    };
    const completed: ChatMessage = {
      id: 'stream-1',
      role: 'assistant',
      content: '完成',
      status: 'completed',
    };

    const next = replaceOrAppendStreamedAssistantMessage(
      [user, placeholder, eventCard],
      completed,
      new Set(),
      { placeAtTurnTail: true },
    );

    // 定稿回复必须留在回合末尾：否则它不再是「最新消息」，会被当成历史折叠、
    // 视口也会跟着事件卡走（「结束后跳到历史」）。
    expect(next.map((message) => message.id)).toEqual(['u-1', 'card-1', 'stream-1']);
    expect(next[2]).toBe(completed);
    expect(next[0]).toBe(user);
    expect(next[1]).toBe(eventCard);
  });

  it('未开启 placeAtTurnTail（轮次提交）时保持原位替换，不搬动轮次', () => {
    const user: ChatMessage = { id: 'u-1', role: 'user', content: '问题' };
    const round: ChatMessage = {
      id: 'round-1',
      role: 'assistant',
      content: '第一轮',
      status: 'completed',
    };
    const eventCard: ChatMessage = {
      id: 'card-1',
      role: 'assistant',
      content: createAssistantEventCardContent({
        kind: 'tool',
        title: '工具执行',
        message: '完成',
        status: 'success',
      }),
      status: 'completed',
    };
    const recommittedRound: ChatMessage = {
      id: 'round-1',
      role: 'assistant',
      content: '第一轮（含工具输出）',
      status: 'completed',
    };

    const next = replaceOrAppendStreamedAssistantMessage(
      [user, round, eventCard],
      recommittedRound,
      new Set(),
    );

    // 轮提交必须原位替换：搬到回合末尾会打乱已提交轮次的时间顺序。
    expect(next.map((message) => message.id)).toEqual(['u-1', 'round-1', 'card-1']);
    expect(next[1]).toBe(recommittedRound);
  });

  it('分片 ID 重叠时只替换当前轮，不覆盖更早的独立轮次', () => {
    const firstRound: ChatMessage = {
      id: 'round-1',
      role: 'assistant',
      content: createAssistantTraceContent({
        text: '第一轮',
        toolCalls: [{ toolCallId: 'tc-1', toolName: 'Read', input: {} }],
      }),
      parts: [toolPart('tc-1', 'completed')],
      status: 'completed',
    };
    const secondRoundPlaceholder: ChatMessage = {
      id: 'round-2-placeholder',
      role: 'assistant',
      content: '',
      parts: [toolPart('tc-2', 'running')],
      status: 'streaming',
    };
    const onDone: ChatMessage = {
      id: 'round-2-final',
      role: 'assistant',
      content: createAssistantTraceContent({
        text: '第二轮完成',
        toolCalls: [{ toolCallId: 'tc-2', toolName: 'Bash', input: {}, output: 'ok' }],
      }),
      parts: [toolPart('tc-2', 'completed')],
      status: 'completed',
    };

    const next = replaceOrAppendStreamedAssistantMessage(
      [firstRound, secondRoundPlaceholder],
      onDone,
      new Set(),
    );

    expect(next.map((message) => message.id)).toEqual(['round-1', 'round-2-final']);
    expect(next[0]).toBe(firstRound);
  });

  it('本轮 toolCallId 与本地无分片 trace 重叠时替换', () => {
    const local: ChatMessage = {
      id: 'local-earlier',
      role: 'assistant',
      content: createAssistantTraceContent({
        text: '',
        toolCalls: [{ toolCallId: 'tc-9', toolName: 'Bash', input: {} }],
      }),
      status: 'streaming',
    };
    const onDone: ChatMessage = {
      id: 'final',
      role: 'assistant',
      content: '完成',
      status: 'completed',
    };

    const next = replaceOrAppendStreamedAssistantMessage([local], onDone, new Set(['tc-9']));

    expect(next.map((message) => message.id)).toEqual(['final']);
  });

  it('正文本前缀匹配时替换本地 trace 消息', () => {
    const local: ChatMessage = {
      id: 'local',
      role: 'assistant',
      content: createAssistantTraceContent({ text: '这是', toolCalls: [] }),
      status: 'streaming',
    };
    const onDone: ChatMessage = {
      id: 'final',
      role: 'assistant',
      content: createAssistantTraceContent({ text: '这是最终回答', toolCalls: [] }),
      status: 'completed',
    };

    const next = replaceOrAppendStreamedAssistantMessage([local], onDone, new Set());

    expect(next.map((message) => message.id)).toEqual(['final']);
  });

  it('onDone 文本比本地短时前缀匹配失败，改为追加', () => {
    const local: ChatMessage = {
      id: 'local',
      role: 'assistant',
      content: createAssistantTraceContent({ text: '这是最终回答', toolCalls: [] }),
      status: 'streaming',
    };
    const onDone: ChatMessage = {
      id: 'final',
      role: 'assistant',
      content: createAssistantTraceContent({ text: '这是', toolCalls: [] }),
      status: 'completed',
    };

    const next = replaceOrAppendStreamedAssistantMessage([local], onDone, new Set());

    expect(next.map((message) => message.id)).toEqual(['local', 'final']);
  });

  it('推理块前缀匹配时替换本地 trace 消息', () => {
    const local: ChatMessage = {
      id: 'local',
      role: 'assistant',
      content: createAssistantTraceContent({
        text: '',
        toolCalls: [],
        reasoningBlocks: ['先分析'],
      }),
      status: 'streaming',
    };
    const onDone: ChatMessage = {
      id: 'final',
      role: 'assistant',
      content: createAssistantTraceContent({
        text: '',
        toolCalls: [],
        reasoningBlocks: ['先分析，再执行'],
      }),
      status: 'completed',
    };

    const next = replaceOrAppendStreamedAssistantMessage([local], onDone, new Set());

    expect(next.map((message) => message.id)).toEqual(['final']);
  });

  it('无 trace 的纯文本正文一致时替换', () => {
    const local: ChatMessage = {
      id: 'local',
      role: 'assistant',
      content: '完成',
      status: 'streaming',
    };
    const onDone: ChatMessage = {
      id: 'final',
      role: 'assistant',
      content: '完成',
      status: 'completed',
    };

    const next = replaceOrAppendStreamedAssistantMessage([local], onDone, new Set());

    expect(next.map((message) => message.id)).toEqual(['final']);
  });

  it('未命中任何启发式时追加到列表末尾', () => {
    const messages: ChatMessage[] = [
      { id: 'u-1', role: 'user', content: '问题' },
      { id: 'round-1', role: 'assistant', content: '第一轮' },
    ];
    const onDone: ChatMessage = {
      id: 'round-2',
      role: 'assistant',
      content: '第二轮',
      status: 'completed',
    };

    const next = replaceOrAppendStreamedAssistantMessage(messages, onDone, new Set());

    expect(next.map((message) => message.id)).toEqual(['u-1', 'round-1', 'round-2']);
    expect(next[0]).toBe(messages[0]);
    expect(next[1]).toBe(messages[1]);
  });

  it('回溯遇到用户消息时停止，不替换更早的助手消息', () => {
    const earlier: ChatMessage = {
      id: 'round-0',
      role: 'assistant',
      content: createAssistantTraceContent({ text: '前缀', toolCalls: [] }),
      status: 'completed',
    };
    const user: ChatMessage = { id: 'u-1', role: 'user', content: '问题' };
    const onDone: ChatMessage = {
      id: 'final',
      role: 'assistant',
      content: createAssistantTraceContent({ text: '前缀更多', toolCalls: [] }),
      status: 'completed',
    };

    const next = replaceOrAppendStreamedAssistantMessage([earlier, user], onDone, new Set());

    expect(next.map((message) => message.id)).toEqual(['round-0', 'u-1', 'final']);
    expect(next[0]).toBe(earlier);
  });

  it('超过 5 条 trace 消息的检查预算后不再回溯', () => {
    const target: ChatMessage = {
      id: 'target',
      role: 'assistant',
      content: createAssistantTraceContent({ text: '目标前缀', toolCalls: [] }),
      status: 'completed',
    };
    const fillers: ChatMessage[] = Array.from({ length: 6 }, (_, index) => ({
      id: `filler-${index}`,
      role: 'assistant',
      content: createAssistantTraceContent({ text: `填充内容 ${index}`, toolCalls: [] }),
      status: 'completed' as const,
    }));
    const onDone: ChatMessage = {
      id: 'final',
      role: 'assistant',
      content: createAssistantTraceContent({ text: '目标前缀已完成', toolCalls: [] }),
      status: 'completed',
    };

    const next = replaceOrAppendStreamedAssistantMessage([target, ...fillers], onDone, new Set());

    expect(next.map((message) => message.id)).toEqual([
      'target',
      ...fillers.map((filler) => filler.id),
      'final',
    ]);
  });

  it('追加时按消息 ID 去重已有的重复项', () => {
    const duplicateA: ChatMessage = { id: 'dup', role: 'assistant', content: 'A' };
    const duplicateB: ChatMessage = { id: 'dup', role: 'assistant', content: 'B' };
    const onDone: ChatMessage = {
      id: 'final',
      role: 'assistant',
      content: 'C',
      status: 'completed',
    };

    const next = replaceOrAppendStreamedAssistantMessage(
      [duplicateA, duplicateB],
      onDone,
      new Set(),
    );

    expect(next.map((message) => message.id)).toEqual(['dup', 'final']);
    expect(next[0]).toBe(duplicateA);
  });

  it('同一消息重复提交时保持幂等', () => {
    const placeholder: ChatMessage = {
      id: 'stream-1',
      role: 'assistant',
      content: '',
      status: 'streaming',
    };
    const onDone: ChatMessage = {
      id: 'stream-1',
      role: 'assistant',
      content: '完成',
      status: 'completed',
    };

    const first = replaceOrAppendStreamedAssistantMessage([placeholder], onDone, new Set());
    const second = replaceOrAppendStreamedAssistantMessage(first, onDone, new Set());

    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(second[0]).toBe(onDone);
  });

  it('回合内事件卡排在末尾时，定稿消息仍必须是当前回合最后一条', () => {
    const user: ChatMessage = { id: 'u-1', role: 'user', content: '问题' };
    const toolRound: ChatMessage = {
      id: 'round-1',
      role: 'assistant',
      content: createAssistantTraceContent({
        text: '',
        toolCalls: [{ toolCallId: 'tc-1', toolName: 'Bash', input: {} }],
      }),
      parts: [toolPart('tc-1', 'completed')],
      status: 'completed',
    };
    // 权限 / 工具结果等事件卡以 assistant 消息形式插在回合内，且排在工具轮之后。
    const eventCard: ChatMessage = {
      id: 'card-1',
      role: 'assistant',
      content: createAssistantEventCardContent({
        kind: 'tool',
        title: '工具执行',
        message: '完成',
        status: 'success',
      }),
      status: 'completed',
    };
    const onDone: ChatMessage = {
      id: 'final',
      role: 'assistant',
      content: createAssistantTraceContent({ text: '最终回答', toolCalls: [] }),
      parts: [{ id: 'final:text', type: 'text', text: '最终回答' }],
      status: 'completed',
    };

    const next = replaceOrAppendStreamedAssistantMessage(
      [user, toolRound, eventCard],
      onDone,
      new Set(['tc-1']),
      { placeAtTurnTail: true },
    );

    // 定稿内容被替换到工具轮位置后，事件卡仍排在它后面——「最新回复」不再是最后一条。
    expect(next[next.length - 1]!.id).toBe('final');
    expect(next.map((message) => message.id)).toEqual(['u-1', 'card-1', 'final']);
  });
});

/**
 * 回归：**同轮强身份（\`clientRequestId\` 字面相等）必须替换而不是追加**。
 *
 * 现场：提问暂停后，同一轮的副本以两个不同消息 id 存在 —— 一条来自快照、一条来自
 * 本地提交。\`text\` / \`reasoning\` 分片的 id 绑消息 id（跨副本必然不同源），
 * 工具分片又只对带工具的轮有效，于是纯正文轮的副本只能靠「文本前缀」这条启发式配对；
 * 一旦新提交的那份更短，前缀判据不命中 → 追加成第二条 → 同一段回复渲染两遍，
 * 旧那条的工具卡因为失去归属而永久停在「执行中」。
 */
describe('同轮强身份：clientRequestId 相等即替换', () => {
  function assistantWithText(id: string, clientRequestId: string, text: string): ChatMessage {
    return {
      id,
      role: 'assistant',
      clientRequestId,
      content: createAssistantTraceContent({ text, toolCalls: [] }),
    };
  }

  it('正文相同、分片 id 不同源时只保留一条', () => {
    const user: ChatMessage = { id: 'u-1', role: 'user', content: '问题' };
    const snapshotCopy = assistantWithText('msg_server', 'req-1:assistant:1', '同一段回复');

    const next = replaceOrAppendStreamedAssistantMessage(
      [user, snapshotCopy],
      assistantWithText('msg_local', 'req-1:assistant:1', '同一段回复'),
      new Set(),
    );

    expect(next.map((message) => message.id)).toEqual(['u-1', 'msg_local']);
  });

  it('新提交更短时仍替换（原实现的前缀判据在这里会失手）', () => {
    const user: ChatMessage = { id: 'u-1', role: 'user', content: '问题' };
    const snapshotCopy = assistantWithText(
      'msg_server',
      'req-1:assistant:1',
      '同一段回复的完整正文',
    );

    const next = replaceOrAppendStreamedAssistantMessage(
      [user, snapshotCopy],
      assistantWithText('msg_local', 'req-1:assistant:1', '同一段回复'),
      new Set(),
    );

    expect(next).toHaveLength(2);
    expect(next.map((message) => message.id)).toEqual(['u-1', 'msg_local']);
  });

  it('同轮但正文完全不同时仍替换：轮级身份优先于内容差异', () => {
    const user: ChatMessage = { id: 'u-1', role: 'user', content: '问题' };
    // 同一轮的两份副本可以拿到不同的正文快照：一份来自流式累积、一份来自
    // recovery 重建（分片重建后可能只剩后半段）。轮级身份相等就只能是同一轮，
    // 取最新那份 —— 否则同一段回复会以两个气泡并存。
    const snapshotCopy = assistantWithText('msg_server', 'req-1:assistant:1', '前半段正文');

    const next = replaceOrAppendStreamedAssistantMessage(
      [user, snapshotCopy],
      assistantWithText('msg_local', 'req-1:assistant:1', '完全不同的后半段'),
      new Set(),
    );

    expect(next.map((message) => message.id)).toEqual(['u-1', 'msg_local']);
  });

  it('placeAtTurnTail 时同轮替换后搬到回合末尾（收尾路径）', () => {
    const user: ChatMessage = { id: 'u-1', role: 'user', content: '问题' };
    const snapshotCopy = assistantWithText('msg_server', 'req-1:assistant:1', '同一段回复');
    const laterRound = assistantWithText('msg_later', 'req-1:assistant:2', '后续一轮');

    const next = replaceOrAppendStreamedAssistantMessage(
      [user, snapshotCopy, laterRound],
      assistantWithText('msg_local', 'req-1:assistant:1', '同一段回复'),
      new Set(),
      { placeAtTurnTail: true },
    );

    // 先在第 1 轮的位置替换掉快照副本，再按 placeAtTurnTail 搬到回合末尾。
    // 漏掉「搬到末尾」会让定稿消息排在后续轮之前，不再是「最新消息」而被折叠。
    expect(next.map((message) => message.id)).toEqual(['u-1', 'msg_later', 'msg_local']);
  });

  it('跨轮不认亲：clientRequestId 不同时仍追加为两条', () => {
    const user: ChatMessage = { id: 'u-1', role: 'user', content: '问题' };
    const roundOne = assistantWithText('msg_r1', 'req-1:assistant:1', '同一段回复');

    const next = replaceOrAppendStreamedAssistantMessage(
      [user, roundOne],
      assistantWithText('msg_r2', 'req-1:assistant:2', '另一段回复'),
      new Set(),
    );

    expect(next.map((message) => message.id)).toEqual(['u-1', 'msg_r1', 'msg_r2']);
  });

  it('任一侧缺 clientRequestId 时退回原有判据（不误伤旧数据）', () => {
    const user: ChatMessage = { id: 'u-1', role: 'user', content: '问题' };
    const legacy = assistantWithText('msg_old', '', '旧数据正文');

    const next = replaceOrAppendStreamedAssistantMessage(
      [user, legacy],
      assistantWithText('msg_new', 'req-1:assistant:1', '全新正文'),
      new Set(),
    );

    // 正文不同、无共享分片、无同轮身份 ⇒ 两条并存（保持既有语义）
    expect(next.map((message) => message.id)).toEqual(['u-1', 'msg_old', 'msg_new']);
  });

  it('遇到用户消息即停止回溯：不跨用户轮认亲', () => {
    const older = assistantWithText('msg_older', 'req-1:assistant:1', '上一轮回复');
    const user: ChatMessage = { id: 'u-2', role: 'user', content: '继续' };

    const next = replaceOrAppendStreamedAssistantMessage(
      [older, user],
      assistantWithText('msg_newer', 'req-1:assistant:1', '上一轮回复'),
      new Set(),
    );

    expect(next.map((message) => message.id)).toEqual(['msg_older', 'u-2', 'msg_newer']);
  });
});
