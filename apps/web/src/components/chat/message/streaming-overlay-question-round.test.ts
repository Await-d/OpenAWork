/**
 * 回归：提问暂停轮在「提交回答 → 续跑」窗口里不得渲染成两条。
 *
 * 现场缺陷（「提交回答后助手回复整条重复，流一结束又自动纠正」）：
 *
 * 1. `question_asked` 到达时 `onQuestionAsked` 把当前累积轮落成历史消息，
 *    身份是 `<req>:assistant:<n>`（`closeCurrentStreamingRoundIntoMessage` 用
 *    `createRoundAssistantRequestId` 写入）。
 * 2. 提交回答后会话转 `running`，attach 重新附着，`recoveredStreamSnapshot`
 *    重建同一轮内容，其身份是 **base** 请求 id `<req>`。
 * 3. 旧实现的 `matchesTraceIdentity` 带一条硬否定：`clientRequestId` 字面不相等
 *    就整条拒绝。`:assistant:n` 与 `<req>` 因此永远对不上 —— 哪怕 part /
 *    `toolCallId` 完全重叠。
 * 4. 于是落到 `lastDerivedRoundIndex` 分支，那条分支**只插入、不比对内容**，
 *    语义假设是「该请求已有中间轮，气泡必是下一轮」。暂停窗口里这个假设不成立，
 *    同一条回复就在历史与气泡里各渲染一次。`done` 之后气泡消失，看起来像自愈。
 *
 * 修法：渲染层认「同请求」（任一侧是另一侧的中间轮派生即同请求），但保留
 * `part` / `toolCallId` 重叠作为强身份证据；并且**放宽路径不得让已定稿的更完整
 * 历史消息退化**。
 */
import { describe, expect, it } from 'vitest';
import type { ChatRenderEntry } from './chat-message-group-list.js';
import type { ChatMessage } from '../../conversation-runtime/messages/support.js';
import { mergeStreamingEntryIntoHistoricalEntries } from '../../../pages/chat-page/conversation/render/chat-render-merge.js';

const REQ = 'req-abc';
const TOOL_ID = 'call_00_question';
const ROUND_TEXT = '先确认一下重启条件再继续。';

function entry(message: ChatMessage): ChatRenderEntry {
  return { message, renderContent: () => null } as unknown as ChatRenderEntry;
}

/**
 * 暂停那一轮的已提交副本（`onQuestionAsked` 的产物）。
 *
 * 注意 tool part 的 `id` 就是 `toolCallId` —— 两侧同源，是跨轮次唯一可靠的
 * 强身份信号（text / reasoning 分片的 id 各自以本地 / 服务端 message id 为前缀）。
 */
function committedQuestionRound(overrides?: {
  text?: string;
  withTool?: boolean;
}): ChatRenderEntry {
  const text = overrides?.text ?? ROUND_TEXT;
  const withTool = overrides?.withTool ?? true;
  return entry({
    id: 'msg_local_round',
    role: 'assistant',
    status: 'completed',
    content: text,
    clientRequestId: `${REQ}:assistant:1`,
    parts: [
      { id: 'msg_local_round:text', type: 'text', text },
      ...(withTool
        ? [
            {
              id: TOOL_ID,
              type: 'tool' as const,
              toolName: 'AskUserQuestion',
              toolCallId: TOOL_ID,
              status: 'completed' as const,
              input: {},
              output: '用户已回答',
            },
          ]
        : []),
    ],
  } as ChatMessage);
}

const USER_TURN = entry({
  id: 'msg_user',
  role: 'user',
  content: '帮我确认重启条件',
  clientRequestId: REQ,
});

/** attach 重建出来的实时气泡：同一轮内容，身份是 base 请求 id。 */
function recoveredOverlay(overrides?: {
  text?: string;
  withTool?: boolean;
  clientRequestId?: string;
}): ChatRenderEntry {
  const text = overrides?.text ?? ROUND_TEXT;
  const withTool = overrides?.withTool ?? true;
  const clientRequestId = overrides?.clientRequestId ?? REQ;
  return entry({
    id: '__recovery__',
    role: 'assistant',
    status: 'streaming',
    content: text,
    clientRequestId,
    parts: [
      { id: '__recovery__:text', type: 'text', text },
      ...(withTool
        ? [
            {
              id: TOOL_ID,
              type: 'tool' as const,
              toolName: 'AskUserQuestion',
              toolCallId: TOOL_ID,
              status: 'running' as const,
              input: {},
            },
          ]
        : []),
    ],
  } as ChatMessage);
}

function assistantCount(entries: ChatRenderEntry[]): number {
  return entries.filter((item) => item.message.role === 'assistant').length;
}

describe('提问暂停轮的实时气泡不得与已提交轮重复', () => {
  it('同一轮重建（toolCallId 重叠、正文相同）：只渲染一条', () => {
    const merged = mergeStreamingEntryIntoHistoricalEntries(
      [USER_TURN, committedQuestionRound()],
      recoveredOverlay(),
      '__recovery__',
      REQ,
    );

    expect(assistantCount(merged)).toBe(1);
  });

  it('丢弃气泡时保留已定稿那份（含工具结果），不让转录退化', () => {
    const merged = mergeStreamingEntryIntoHistoricalEntries(
      [USER_TURN, committedQuestionRound()],
      recoveredOverlay(),
      '__recovery__',
      REQ,
    );

    const assistant = merged.find((item) => item.message.role === 'assistant');
    expect(assistant?.message.id).toBe('msg_local_round');
    expect(assistant?.message.status).toBe('completed');
    const toolPart = assistant?.message.parts?.find((part) => part.type === 'tool');
    expect(toolPart && toolPart.type === 'tool' ? toolPart.output : undefined).toBe('用户已回答');
  });

  it('气泡比已提交轮更完整时替换而不是并存', () => {
    const longer = `${ROUND_TEXT}补充：还需要确认端口占用。`;
    const merged = mergeStreamingEntryIntoHistoricalEntries(
      [USER_TURN, committedQuestionRound()],
      recoveredOverlay({ text: longer }),
      '__recovery__',
      REQ,
    );

    expect(assistantCount(merged)).toBe(1);
    expect(merged.find((item) => item.message.role === 'assistant')?.message.content).toBe(longer);
  });

  it('真正的下一轮（无 part / tool 重叠）仍然插入，不被吞掉', () => {
    const nextRoundText = '第三轮完成：结果与观察如下。';
    const merged = mergeStreamingEntryIntoHistoricalEntries(
      [USER_TURN, committedQuestionRound()],
      recoveredOverlay({ text: nextRoundText, withTool: false }),
      '__recovery__',
      REQ,
    );

    expect(assistantCount(merged)).toBe(2);
  });

  it('跨请求的气泡不得因「都是 assistant」而被折叠', () => {
    const otherReqOverlay = recoveredOverlay({
      text: '另一个会话的回复',
      withTool: false,
      clientRequestId: 'req-other',
    });
    const merged = mergeStreamingEntryIntoHistoricalEntries(
      [USER_TURN, committedQuestionRound()],
      otherReqOverlay,
      '__recovery__',
      'req-other',
    );

    expect(assistantCount(merged)).toBe(2);
  });

  it('折叠后气泡不会跑到提问的用户消息之前', () => {
    const merged = mergeStreamingEntryIntoHistoricalEntries(
      [USER_TURN, committedQuestionRound()],
      recoveredOverlay({ text: '第三轮完成：结果与观察如下。', withTool: false }),
      '__recovery__',
      REQ,
    );

    const userIndex = merged.findIndex((item) => item.message.role === 'user');
    const lastAssistantIndex = merged.reduce(
      (last, item, index) => (item.message.role === 'assistant' ? index : last),
      -1,
    );
    expect(lastAssistantIndex).toBeGreaterThan(userIndex);
  });
});
