/**
 * 临时诊断：复现「跑过工具后，最后一轮文字回复不显示」。
 *
 * 结构（真实落库形态）：
 *   user        | req
 *   assistant:1 | req:assistant:1 | reasoning + tool
 *   assistant   | req             | text（最终回复）
 */
import { describe, expect, it } from 'vitest';
import { reconcileSnapshotChatMessages } from './snapshot-reconciliation.js';
import { readAssistantTracePayload } from './trace-codec.js';
import type { ChatMessage, ChatMessagePart } from './message-model.js';

const REQ = 'req-abc';
const TOOL_ID = 'call_00_tool';
const FINAL_TEXT = '结论：需要按轮提交，且终轮用 base 请求 id。';
const ROUND1_TEXT = '先看一眼现状。';

const LOCAL_USER = 'msg_local_user';
const LOCAL_R1 = 'msg_local_r1';
const LOCAL_FINAL = 'msg_local_final';

const SNAP_USER = 'msg_snap_user';
const SNAP_R1 = 'msg_snap_r1';
const SNAP_FINAL = 'msg_snap_final';

function toolPart(): ChatMessagePart {
  return {
    id: TOOL_ID,
    type: 'tool',
    toolName: 'bash',
    toolCallId: TOOL_ID,
    status: 'completed',
    input: { command: 'ls' },
  } as ChatMessagePart;
}

function localMessages(): ChatMessage[] {
  return [
    { id: LOCAL_USER, role: 'user', status: 'completed', clientRequestId: REQ, content: '做一下' },
    {
      id: LOCAL_R1,
      role: 'assistant',
      status: 'completed',
      clientRequestId: `${REQ}:assistant:1`,
      content: ROUND1_TEXT,
      parts: [{ id: `${LOCAL_R1}:text`, type: 'text', text: ROUND1_TEXT }, toolPart()],
    },
    {
      id: LOCAL_FINAL,
      role: 'assistant',
      status: 'completed',
      clientRequestId: REQ,
      content: FINAL_TEXT,
      parts: [{ id: `${LOCAL_FINAL}:text`, type: 'text', text: FINAL_TEXT }],
    },
  ] as ChatMessage[];
}

function snapshotMessages(options: { includeFinal: boolean }): ChatMessage[] {
  const rows: ChatMessage[] = [
    { id: SNAP_USER, role: 'user', status: 'completed', clientRequestId: REQ, content: '做一下' },
    {
      id: SNAP_R1,
      role: 'assistant',
      status: 'completed',
      clientRequestId: `${REQ}:assistant:1`,
      content: ROUND1_TEXT,
      parts: [{ id: `${SNAP_R1}:text`, type: 'text', text: ROUND1_TEXT }, toolPart()],
    },
  ];
  if (options.includeFinal) {
    rows.push({
      id: SNAP_FINAL,
      role: 'assistant',
      status: 'completed',
      clientRequestId: REQ,
      content: FINAL_TEXT,
      parts: [{ id: `${SNAP_FINAL}:text`, type: 'text', text: FINAL_TEXT }],
    } as ChatMessage);
  }
  return rows;
}

function finalTexts(messages: ChatMessage[]): string[] {
  return (
    messages
      .filter((message) => message.role === 'assistant')
      // 断言的是「终轮文字有没有丢/有没有重复」，不是 `content` 的编码形态：
      // 消息带 parts 时 `content` 是 parts 的 trace 序列化（`contentFromParts`），
      // 不带 parts 时才是纯文本。两种形态都要能取到同一段正文。
      .map((message) => readAssistantTracePayload(message)?.text ?? message.content)
      .filter((content) => content === FINAL_TEXT)
  );
}

describe('诊断：跑过工具后终轮文字是否存活', () => {
  it('快照已含终轮：终轮文字保留一次', () => {
    const merged = reconcileSnapshotChatMessages(
      localMessages(),
      snapshotMessages({ includeFinal: true }),
    );
    expect(finalTexts(merged)).toHaveLength(1);
  });

  it('快照尚未落库终轮：本地终轮文字必须保留', () => {
    const merged = reconcileSnapshotChatMessages(
      localMessages(),
      snapshotMessages({ includeFinal: false }),
    );
    expect(finalTexts(merged)).toHaveLength(1);
  });

  it('终轮之后还有事件卡：本地终轮文字仍必须保留', () => {
    const local = localMessages();
    local.push({
      id: 'msg_local_card',
      role: 'assistant',
      status: 'completed',
      content: '{"type":"event","name":"tool_result"}',
      createdAt: 9_999_999,
    } as ChatMessage);
    const merged = reconcileSnapshotChatMessages(local, snapshotMessages({ includeFinal: false }));
    expect(finalTexts(merged)).toHaveLength(1);
  });
});
