/**
 * 回归：提问（`AskUserQuestion`）暂停轮的本地副本必须能与快照中间轮对齐。
 *
 * 现场缺陷（提交答案后纯文本消失 / 错位，四五秒后才恢复）：
 *
 * 1. 网关按**轮**落库助手消息，带 `tool_use` 的中间轮 `clientRequestId` 是
 *    `<req>:assistant:<n>`；客户端 `finalizeStreamMessage` / `commitStreamingRound`
 *    落出来的本地副本一律带 base id `<req>`。
 * 2. 提交回答会触发一次快照重载（`replyInlineQuestion` → `requestCurrentSessionRefresh`），
 *    进入 `reconcileSnapshotChatMessages`。旧实现把「两侧都有 clientRequestId 且不相等」
 *    当成不同请求**硬跳过**，于是本地副本永远对不上快照：被追加到转录末尾（文本跑到
 *    工具卡之后 = 错位）或按 `status: 'streaming'` 直接丢弃（文本消失）。
 * 3. 分片 `id` 两侧也不同源，而且**不止 tool**：
 *    - `text` / `reasoning` 的 id 是 `${messageId}:text` / `${messageId}:reasoning:<n>`
 *      （`partsFromAssistantTrace`、`appendStreamingTextDelta`），而本地消息 id 与快照
 *      消息 id 必然不同 → 这两类分片无法按 id 对齐；
 *    - `tool` 的 id 是上游 `toolCallId`，两侧稳定。
 *
 * 真实落库形态（取自 deploy 数据副本，会话 `e5601ce2`）：
 *
 *     user        | 980b0d25-...             | text, text
 *     assistant:1 | 980b0d25-...:assistant:1 | reasoning, text(927字), tool:AskUserQuestion
 *     tool        | ...:tool:call_00_woto... |
 *     assistant   | 980b0d25-...             | reasoning, text(1153字)
 *
 * 判据收口在 `request-id.ts` 的 `canAdoptSnapshotRound`（只允许「本地 base → 快照
 * 中间轮」这一个方向）。
 */
import { describe, expect, it } from 'vitest';
import { reconcileSnapshotChatMessages } from './snapshot-reconciliation.js';
import type { ChatMessage, ChatMessagePart } from './message-model.js';

const ANSWER_TEXT = '我已经把现状摸清了。关键发现改变了任务的设计前提。';
const REASONING_TEXT = '先读一遍现状，再决定问什么。';
const TOOL_CALL_ID = 'call_00_woto0md2272gn6sxvwh5apri';

const LOCAL_MESSAGE_ID = 'msg_local000001';
const SNAPSHOT_MESSAGE_ID = 'msg_19af6f18a001Uglhel57WpBHCV';

/** 本地提交副本：id 前缀是本地消息 id（`commitStreamingRound` 的产物）。 */
function localAssistant(requestId = 'req-1'): ChatMessage {
  const parts: ChatMessagePart[] = [
    { id: `${LOCAL_MESSAGE_ID}:reasoning:0`, type: 'reasoning', text: REASONING_TEXT },
    { id: `${LOCAL_MESSAGE_ID}:text`, type: 'text', text: ANSWER_TEXT },
    {
      id: TOOL_CALL_ID,
      type: 'tool',
      toolName: 'AskUserQuestion',
      toolCallId: TOOL_CALL_ID,
      status: 'paused',
      input: { questions: [] },
    },
  ];
  return {
    id: LOCAL_MESSAGE_ID,
    role: 'assistant',
    status: 'completed',
    clientRequestId: requestId,
    content: ANSWER_TEXT,
    parts,
  } as ChatMessage;
}

/** 快照副本：id 前缀是网关消息 id（`partsFromAssistantTrace` 的产物）。 */
function snapshotAssistant(requestId = 'req-1:assistant:1'): ChatMessage {
  const parts: ChatMessagePart[] = [
    { id: `${SNAPSHOT_MESSAGE_ID}:reasoning:0`, type: 'reasoning', text: REASONING_TEXT },
    { id: `${SNAPSHOT_MESSAGE_ID}:text`, type: 'text', text: ANSWER_TEXT },
    {
      id: TOOL_CALL_ID,
      type: 'tool',
      toolName: 'AskUserQuestion',
      toolCallId: TOOL_CALL_ID,
      status: 'completed',
      input: { questions: [] },
    },
  ];
  return {
    id: SNAPSHOT_MESSAGE_ID,
    role: 'assistant',
    status: 'completed',
    clientRequestId: requestId,
    content: ANSWER_TEXT,
    parts,
  } as ChatMessage;
}

const USER: ChatMessage = {
  id: 'msg_user000001',
  role: 'user',
  content: '继续',
  clientRequestId: 'req-1',
};

describe('提问暂停轮的快照对账', () => {
  it('本地 base 请求 id 与快照中间轮对齐：只保留一条消息', () => {
    const result = reconcileSnapshotChatMessages(
      [USER, localAssistant()],
      [{ ...USER }, snapshotAssistant()],
    );

    const assistants = result.filter((message) => message.role === 'assistant');
    expect(assistants).toHaveLength(1);
    // 快照身份胜出（服务端是权威 id）。
    expect(assistants[0]?.id).toBe(SNAPSHOT_MESSAGE_ID);
    expect(result.map((message) => message.role)).toEqual(['user', 'assistant']);
  });

  it('正文与思考分片不因消息 id 不同源而重复，且顺序保持 reasoning → text → tool', () => {
    const result = reconcileSnapshotChatMessages(
      [USER, localAssistant()],
      [{ ...USER }, snapshotAssistant()],
    );

    const parts = result.find((message) => message.role === 'assistant')?.parts ?? [];
    expect(parts.map((part) => part.type)).toEqual(['reasoning', 'text', 'tool']);
  });

  it('快照落定后的工具状态覆盖本地 paused 态', () => {
    const result = reconcileSnapshotChatMessages(
      [USER, localAssistant()],
      [{ ...USER }, snapshotAssistant()],
    );

    const toolPart = result
      .find((message) => message.role === 'assistant')
      ?.parts?.find((part) => part.type === 'tool');
    expect(toolPart && toolPart.type === 'tool' ? toolPart.status : null).toBe('completed');
  });

  it('快照仍是 streaming 时保留本地最新正文，不被更早的一拍抹掉', () => {
    const longerLocal = {
      ...localAssistant(),
      parts: [
        { id: `${LOCAL_MESSAGE_ID}:reasoning:0`, type: 'reasoning', text: REASONING_TEXT },
        { id: `${LOCAL_MESSAGE_ID}:text`, type: 'text', text: `${ANSWER_TEXT}（后续还在写）` },
        {
          id: TOOL_CALL_ID,
          type: 'tool',
          toolName: 'AskUserQuestion',
          toolCallId: TOOL_CALL_ID,
          status: 'paused',
          input: { questions: [] },
        },
      ] as ChatMessagePart[],
    } satisfies ChatMessage;

    const result = reconcileSnapshotChatMessages(
      [USER, longerLocal],
      [{ ...USER }, { ...snapshotAssistant(), status: 'streaming' }],
    );

    const textParts = (result.find((message) => message.role === 'assistant')?.parts ?? []).filter(
      (part) => part.type === 'text',
    );
    expect(textParts.map((part) => (part.type === 'text' ? part.text : ''))).toContain(
      `${ANSWER_TEXT}（后续还在写）`,
    );
  });

  it('同一请求的不同轮次（:assistant:4 / :assistant:5）绝不折叠', () => {
    const round4 = snapshotAssistant('req-1:assistant:4');
    const round5 = {
      ...snapshotAssistant('req-1:assistant:5'),
      id: 'msg_19af6f18a002SecondRound',
    };

    const result = reconcileSnapshotChatMessages([USER, round4], [{ ...USER }, round4, round5]);

    expect(result.filter((message) => message.role === 'assistant')).toHaveLength(2);
  });

  it('跨请求（不同 base id）的助手消息不被当成同一条', () => {
    const result = reconcileSnapshotChatMessages(
      [USER, localAssistant('req-A')],
      [{ ...USER }, snapshotAssistant('req-B:assistant:1')],
    );

    expect(result.filter((message) => message.role === 'assistant')).toHaveLength(2);
  });

  it('未匹配的本地消息不会因「快照是同一请求的中间轮」而被追加到末尾', () => {
    // 本地有一条与快照 part 完全不重叠的孤儿助手消息（模拟本地乐观副本），
    // 快照只带回同一请求的中间轮。旧判定把 `req-1` 与 `req-1:assistant:1`
    // 当成「不同请求」，于是这条孤儿被无条件 push 到转录末尾 —— 正文因此
    // 跑到它本该在的那一轮之后。
    const orphan: ChatMessage = {
      id: 'msg_orphan000001',
      role: 'assistant',
      status: 'completed',
      clientRequestId: 'req-1',
      content: '孤儿正文',
      createdAt: 1_000,
      parts: [{ id: 'msg_orphan000001:text', type: 'text', text: '孤儿正文' }],
    };
    const snapshot = { ...snapshotAssistant(), createdAt: 2_000 };
    // 必须有一条更晚的本地消息垫在后面，孤儿才不是「尾项」——尾项按设计一律
    // 追加到末尾（快照尾部才是权威顺序），那样就测不到本判据了。
    const later: ChatMessage = {
      id: 'msg_later0000001',
      role: 'assistant',
      status: 'completed',
      clientRequestId: 'req-2',
      content: '后来的正文',
      createdAt: 3_000,
      parts: [{ id: 'msg_later0000001:text', type: 'text', text: '后来的正文' }],
    };

    const result = reconcileSnapshotChatMessages([USER, orphan, later], [{ ...USER }, snapshot]);

    // 断言**确切位置**，而不是「孤儿排在谁前面」——后者在「全部追加到末尾」的
    // 旧行为下同样成立，锁不住任何东西。孤儿有可比时间戳且不是尾项时按 createdAt
    // 落位，即排在时间更晚的快照中间轮之前。
    expect(result.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'assistant',
      'assistant',
    ]);
    expect(result[1]?.content).toBe('孤儿正文');
    expect(result[2]?.id).toBe(SNAPSHOT_MESSAGE_ID);
    expect(result[3]?.content).toBe('后来的正文');
  });
});
