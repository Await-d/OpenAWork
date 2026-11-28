/**
 * 消息状态矩阵：实时气泡（overlay）与各状态历史消息的交互。
 *
 * 已修的缺陷只覆盖「终轮 + 空壳气泡」这一个格子。这里把其余状态组合钉住，
 * 确认它们不会踩同一个坑（气泡顶掉已定稿内容）或产生重复渲染。
 *
 * 状态取值见 `message-model.ts`：`streaming | completed | error | cancelled`。
 * 请求身份见 `request-id.ts`：中间轮 `req:assistant:<n>`、终轮 `req`。
 */
import { describe, expect, it } from 'vitest';
import type { ChatRenderEntry } from './chat-message-group-list.js';
import type { ChatMessage } from '../../conversation-runtime/messages/support.js';
import { mergeStreamingEntryIntoHistoricalEntries } from '../../../pages/chat-page/conversation/render/chat-render-merge.js';

const REQ = 'req-1';
const TOOL_ID = 'call_00_tool';

function entry(message: ChatMessage): ChatRenderEntry {
  return { message, renderContent: () => null } as unknown as ChatRenderEntry;
}

function userEntry(): ChatRenderEntry {
  return entry({ id: 'msg_user', role: 'user', content: '做一下', clientRequestId: REQ });
}

function toolRoundEntry(status: ChatMessage['status'] = 'completed'): ChatRenderEntry {
  return entry({
    id: 'msg_r1',
    role: 'assistant',
    status,
    content: '先看一眼现状。',
    clientRequestId: `${REQ}:assistant:1`,
    parts: [
      { id: 'msg_r1:text', type: 'text', text: '先看一眼现状。' },
      {
        id: TOOL_ID,
        type: 'tool',
        toolName: 'bash',
        toolCallId: TOOL_ID,
        status: 'completed',
        input: {},
      },
    ],
  } as ChatMessage);
}

function finalEntry(status: ChatMessage['status'] = 'completed'): ChatRenderEntry {
  return entry({
    id: 'msg_final',
    role: 'assistant',
    status,
    content: '结论：终轮正文。',
    clientRequestId: REQ,
    parts: [{ id: 'msg_final:text', type: 'text', text: '结论：终轮正文。' }],
  } as ChatMessage);
}

function overlay(options: { content?: string; requestId?: string } = {}): ChatRenderEntry {
  const content = options.content ?? '';
  return entry({
    id: '__streaming__',
    role: 'assistant',
    status: 'streaming',
    content,
    clientRequestId: options.requestId ?? REQ,
    parts: content.length > 0 ? [{ id: '__streaming__:text', type: 'text', text: content }] : [],
  } as ChatMessage);
}

function contents(entries: ChatRenderEntry[]): string[] {
  return entries.map((item) => item.message.content);
}

function ids(entries: ChatRenderEntry[]): string[] {
  return entries.map((item) => item.message.id);
}

describe('overlay × 历史消息状态矩阵', () => {
  it.each(['completed', 'error', 'cancelled'] as const)(
    '终轮为 %s 时，空壳气泡不得顶掉正文',
    (status) => {
      const merged = mergeStreamingEntryIntoHistoricalEntries(
        [userEntry(), toolRoundEntry(), finalEntry(status)],
        overlay(),
        '__streaming__',
        REQ,
      );
      expect(contents(merged)).toContain('结论：终轮正文。');
      expect(contents(merged)).not.toContain('');
    },
  );

  it.each(['completed', 'error', 'cancelled'] as const)(
    '终轮为 %s 时，空壳气泡整体不渲染（不留假的「正在对话」）',
    (status) => {
      const merged = mergeStreamingEntryIntoHistoricalEntries(
        [userEntry(), toolRoundEntry(), finalEntry(status)],
        overlay(),
        '__streaming__',
        REQ,
      );
      expect(merged).toHaveLength(3);
      expect(ids(merged)).not.toContain('__streaming__');
    },
  );

  it('历史占位（streaming）被空壳气泡幂等替换，不产生两条', () => {
    const placeholder = entry({
      id: 'msg_placeholder',
      role: 'assistant',
      status: 'streaming',
      content: '',
      clientRequestId: REQ,
      parts: [],
    } as ChatMessage);
    const merged = mergeStreamingEntryIntoHistoricalEntries(
      [userEntry(), placeholder],
      overlay(),
      'msg_placeholder',
      REQ,
    );
    expect(merged).toHaveLength(2);
    expect(ids(merged).filter((id) => id === '__streaming__')).toHaveLength(1);
  });

  it('审批暂停续跑：有内容的 overlay 不得替换已定稿的中间轮（派生 id）', () => {
    // 审批暂停那一轮以 tool_use 结束 → 落库 id 是 req:assistant:1，不是 base req。
    const merged = mergeStreamingEntryIntoHistoricalEntries(
      [userEntry(), toolRoundEntry()],
      overlay({ content: '续跑中的新内容' }),
      '__streaming__',
      REQ,
    );
    expect(contents(merged)).toContain('先看一眼现状。');
    expect(contents(merged)).toContain('续跑中的新内容');
    expect(ids(merged)).toContain('msg_r1');
    // overlay 必须排在派生轮之后
    expect(ids(merged).indexOf('__streaming__')).toBeGreaterThan(ids(merged).indexOf('msg_r1'));
  });

  it('终轮已定稿 + 同请求有内容 overlay：按「同一轮重放」替换，不产生两条正文', () => {
    const merged = mergeStreamingEntryIntoHistoricalEntries(
      [userEntry(), toolRoundEntry(), finalEntry()],
      overlay({ content: '结论：终轮正文。' }),
      '__streaming__',
      REQ,
    );
    expect(contents(merged).filter((text) => text === '结论：终轮正文。')).toHaveLength(1);
  });

  it('error 终轮之后 attach 重放：旧错误气泡与新内容并存，不互相顶掉', () => {
    const merged = mergeStreamingEntryIntoHistoricalEntries(
      [userEntry(), finalEntry('error')],
      overlay({ content: '重试后的正文' }),
      '__streaming__',
      REQ,
    );
    expect(contents(merged)).toContain('结论：终轮正文。');
    expect(contents(merged)).toContain('重试后的正文');
  });

  it('空历史（新会话首个 token 前）：空壳气泡仍渲染占位', () => {
    const merged = mergeStreamingEntryIntoHistoricalEntries(
      [userEntry()],
      overlay(),
      '__streaming__',
      REQ,
    );
    expect(merged).toHaveLength(2);
    expect(merged[1]?.message.status).toBe('streaming');
  });

  it('同一轮不会同时以「历史条目 + overlay」两份出现', () => {
    const merged = mergeStreamingEntryIntoHistoricalEntries(
      [userEntry(), toolRoundEntry(), finalEntry()],
      overlay({ content: '结论：终轮正文。' }),
      '__streaming__',
      REQ,
    );
    const finalIds = ids(merged).filter((id) => id === 'msg_final' || id === '__streaming__');
    expect(finalIds).toHaveLength(1);
  });
});
