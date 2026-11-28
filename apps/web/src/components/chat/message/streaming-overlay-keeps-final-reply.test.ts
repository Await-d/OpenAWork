/**
 * 回归：实时气泡（overlay）不得顶掉已定稿的终轮正文。
 *
 * 现场缺陷（「跑过工具的一轮结束后，最后一条回复不见了，刷新页面才正常」）：
 *
 * 1. 网关按**轮**落库助手消息，终轮沿用 base 请求 id `<req>`，中间轮是
 *    `<req>:assistant:<n>`。
 * 2. `done` 早于网关 `finalizeAssistant` 落库（见 `final-round-confirmation.ts`
 *    的说明），收尾瞬间会话状态仍是 `running`，attach 准入因此通过并**重新附着**，
 *    `streaming` 又被置为 true。
 * 3. 此时实时气泡的 `activeStreamClientRequestId` 仍是 `<req>`，而**终轮的
 *    `clientRequestId` 也是 `<req>`** —— `clientRequestId` 是「请求」级身份，
 *    不是「轮」级身份。
 * 4. 旧实现的 `matchesRequestId` 只比这一项，于是**内容为空的**气泡把已经定稿的
 *    终轮正文从渲染列表里换成了空串：
 *
 *        [ '做一下', '先看一眼现状。', '' ]   ← 终轮正文被顶掉
 *
 * 数据层是好的（`messages` 里那条终轮完整），所以切换会话 / 刷新（重建列表、不再
 * 有 overlay）立刻恢复 —— 这正是「只有盯着看跑到完成才出现」的原因。
 *
 * 两条不变量：
 * - 空壳气泡不得替换已定稿（`status !== 'streaming'`）的历史消息；
 * - 本请求已有定稿消息时，空壳气泡根本不该渲染（它的正当用途只有「首个 token 未到」
 *   的占位）。
 */
import { describe, expect, it } from 'vitest';
import type { ChatRenderEntry } from './chat-message-group-list.js';
import type { ChatMessage } from '../../conversation-runtime/messages/support.js';
import { mergeStreamingEntryIntoHistoricalEntries } from '../../../pages/chat-page/conversation/render/chat-render-merge.js';

const REQ = 'req-abc';
const TOOL_ID = 'call_00_tool';
const FINAL_TEXT = '结论：终轮正文必须可见。';
const ROUND1_TEXT = '先看一眼现状。';

function entry(message: ChatMessage): ChatRenderEntry {
  return { message, renderContent: () => null } as unknown as ChatRenderEntry;
}

/** 工具轮 + 终轮：`messages` 里应有的形态（与网关落库一致）。 */
function historical(): ChatRenderEntry[] {
  return [
    entry({ id: 'msg_user', role: 'user', content: '做一下', clientRequestId: REQ }),
    entry({
      id: 'msg_r1',
      role: 'assistant',
      status: 'completed',
      content: ROUND1_TEXT,
      clientRequestId: `${REQ}:assistant:1`,
      parts: [
        { id: 'msg_r1:text', type: 'text', text: ROUND1_TEXT },
        {
          id: TOOL_ID,
          type: 'tool',
          toolName: 'bash',
          toolCallId: TOOL_ID,
          status: 'completed',
          input: {},
        },
      ],
    } as ChatMessage),
    entry({
      id: 'msg_final',
      role: 'assistant',
      status: 'completed',
      content: FINAL_TEXT,
      clientRequestId: REQ,
      parts: [{ id: 'msg_final:text', type: 'text', text: FINAL_TEXT }],
    } as ChatMessage),
  ];
}

/** 收尾瞬间重新附着出来的「有壳没内容」气泡。 */
function emptyStreamingEntry(): ChatRenderEntry {
  return entry({
    id: '__streaming__',
    role: 'assistant',
    status: 'streaming',
    content: '',
    clientRequestId: REQ,
    parts: [],
  } as ChatMessage);
}

function contents(entries: ChatRenderEntry[]): string[] {
  return entries.map((item) => item.message.content);
}

describe('实时气泡不得顶掉已定稿的终轮', () => {
  it('没有实时气泡时终轮在列表里', () => {
    const merged = mergeStreamingEntryIntoHistoricalEntries(historical(), null, null, null);
    expect(contents(merged)).toContain(FINAL_TEXT);
  });

  it('内容为空的实时气泡（同请求 id）不得把终轮正文换掉', () => {
    const merged = mergeStreamingEntryIntoHistoricalEntries(
      historical(),
      emptyStreamingEntry(),
      '__streaming__',
      REQ,
    );
    expect(contents(merged)).toContain(FINAL_TEXT);
  });

  it('本请求已有定稿轮时，空壳气泡整体不渲染（不留假的「正在对话」）', () => {
    const merged = mergeStreamingEntryIntoHistoricalEntries(
      historical(),
      emptyStreamingEntry(),
      '__streaming__',
      REQ,
    );
    expect(merged).toHaveLength(3);
    expect(contents(merged)).not.toContain('');
  });

  it('实时气泡有内容时仍应正常接管（同一轮的重放）', () => {
    const withContent = entry({
      id: '__streaming__',
      role: 'assistant',
      status: 'streaming',
      content: FINAL_TEXT,
      clientRequestId: REQ,
      parts: [{ id: '__streaming__:text', type: 'text', text: FINAL_TEXT }],
    } as ChatMessage);
    const merged = mergeStreamingEntryIntoHistoricalEntries(
      historical(),
      withContent,
      '__streaming__',
      REQ,
    );
    expect(contents(merged).filter((content) => content === FINAL_TEXT)).toHaveLength(1);
  });

  it('首个 token 未到（本请求尚无定稿轮）时，空壳气泡仍要渲染占位', () => {
    const onlyUser = [historical()[0]!];
    const merged = mergeStreamingEntryIntoHistoricalEntries(
      onlyUser,
      emptyStreamingEntry(),
      '__streaming__',
      REQ,
    );
    expect(merged).toHaveLength(2);
    expect(merged[1]?.message.status).toBe('streaming');
  });
});
