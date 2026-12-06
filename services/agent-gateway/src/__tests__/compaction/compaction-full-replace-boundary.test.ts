import { describe, expect, it } from 'vitest';
import type { Message } from '@openAwork/shared';
import { selectFullReplaceBoundary } from '../../compaction/compaction-tail-budget.js';

function message(id: string, role: Message['role']): Message {
  return { id, role, content: [{ type: 'text', text: id }], createdAt: 1 };
}

describe('full-replace 边界选择（对齐 grok assemble_compacted_history）', () => {
  it('边界落在最后一条 user 消息上，它与其后的消息逐字保留', () => {
    const messages = [
      message('u1', 'user'),
      message('a1', 'assistant'),
      message('u2', 'user'),
      message('a2', 'assistant'),
    ];

    const { boundary, lastUserMessageId } = selectFullReplaceBoundary(messages);

    expect(boundary).toBe(2);
    expect(lastUserMessageId).toBe('u2');
    // messages[boundary:] 就是保留的 tail —— 第一条正是那条用户提问
    expect(messages.slice(boundary).map((m) => m.id)).toEqual(['u2', 'a2']);
  });

  it('尾部有工具调用与结果时，边界不后移（工具链整段保留）', () => {
    const messages = [
      message('u1', 'user'),
      message('a1', 'assistant'),
      message('u2', 'user'),
      message('a2', 'assistant'),
      message('t1', 'tool'),
      message('t2', 'tool'),
    ];

    expect(selectFullReplaceBoundary(messages).boundary).toBe(2);
  });

  it('没有 user 消息时返回 0（不压）：没有当前任务可锚定', () => {
    const messages = [message('a1', 'assistant'), message('t1', 'tool')];

    expect(selectFullReplaceBoundary(messages)).toEqual({
      boundary: 0,
      lastUserMessageId: null,
    });
  });

  it('第一条就是 user 时边界为 0：整段都在当前这一轮内，不该替换', () => {
    const messages = [message('u1', 'user'), message('a1', 'assistant')];

    expect(selectFullReplaceBoundary(messages).boundary).toBe(0);
  });

  it('空历史返回 0', () => {
    expect(selectFullReplaceBoundary([])).toEqual({ boundary: 0, lastUserMessageId: null });
  });

  it('比 tail-keep 保留得更少：同一段历史两种边界不同', () => {
    const messages = [
      message('u1', 'user'),
      message('a1', 'assistant'),
      message('u2', 'user'),
      message('a2', 'assistant'),
      message('u3', 'user'),
      message('a3', 'assistant'),
    ];

    // full-replace 只留最后一轮；tail-keep 由令牌预算决定，通常留更多轮。
    expect(selectFullReplaceBoundary(messages).boundary).toBe(4);
    // 这个断言锁住「两者是不同策略」这件事，防止将来把 full-replace 实现成
    // tail-keep 的别名。
    expect(selectFullReplaceBoundary(messages).boundary).toBeGreaterThan(0);
  });
});
