import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from './message-model.js';
import { reconcileSnapshotChatMessages } from './snapshot-reconciliation.js';

/**
 * 快照对账诊断出口（`localStorage['openawork:debug:reconcile'] === '1'`）。
 *
 * 它是排查「整段历史被追加」时唯一的现场证据来源，因此必须钉住三件事：
 * 默认不输出、开启时字段齐全、存储不可用时不抛错。任一条失守，用户按文档开了
 * 开关却拿不到数据，排查就会再次退化成猜。
 */

const KEY = 'openawork:debug:reconcile';
const TAG = '[RECONCILE-DIAG]';

function user(id: string, clientRequestId: string, content: string): ChatMessage {
  return { id, role: 'user', content, status: 'completed', clientRequestId };
}

function assistant(id: string, clientRequestId: string, content: string): ChatMessage {
  return { id, role: 'assistant', content, status: 'completed', clientRequestId };
}

function findDiag(spy: { mock: { calls: unknown[][] } }): Record<string, unknown> | undefined {
  const hit = spy.mock.calls.find((call) => call[0] === TAG);
  return hit?.[1] as Record<string, unknown> | undefined;
}

describe('快照对账诊断出口', () => {
  afterEach(() => {
    localStorage.removeItem(KEY);
    vi.restoreAllMocks();
  });

  it('默认关闭时不输出任何诊断', () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    reconcileSnapshotChatMessages(
      [user('l-u', 'req-A', '问'), assistant('l-a', 'req-A', '答')],
      [user('s-u', 'req-A', '问'), assistant('s-a', 'req-A', '答')],
    );
    expect(findDiag(spy)).toBeUndefined();
  });

  it('开启后输出一条摘要：未匹配的本地消息与快照尾部都带请求 id', () => {
    localStorage.setItem(KEY, '1');
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});

    reconcileSnapshotChatMessages(
      [
        user('l-u', 'req-A', '问'),
        // 与快照同内容，但轮次号不同（已知限制形态）
        assistant('l-a', 'req-A:assistant:11', '答'),
      ],
      [user('s-u', 'req-A', '问'), assistant('s-a', 'req-A:assistant:1', '答')],
    );

    const payload = findDiag(spy);
    expect(payload).toBeDefined();
    expect(payload?.['previous']).toBe(2);
    expect(payload?.['snapshot']).toBe(2);

    const unmatched = payload?.['unmatchedLocal'] as Array<Record<string, unknown>>;
    expect(unmatched).toHaveLength(1);
    expect(unmatched[0]?.['rid']).toBe('req-A:assistant:11');
    expect(unmatched[0]?.['role']).toBe('assistant');

    const tail = payload?.['snapshotTail'] as Array<Record<string, unknown>>;
    expect(tail.at(-1)?.['rid']).toBe('req-A:assistant:1');
  });

  it('存储不可用（隐私模式 / 被禁用）时不影响对账，也不抛错', () => {
    const spy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage denied');
    });
    try {
      expect(() =>
        reconcileSnapshotChatMessages(
          [user('l-u', 'req-A', '问'), assistant('l-a', 'req-A', '答')],
          [user('s-u', 'req-A', '问'), assistant('s-a', 'req-A', '答')],
        ),
      ).not.toThrow();
    } finally {
      spy.mockRestore();
    }
  });
});
