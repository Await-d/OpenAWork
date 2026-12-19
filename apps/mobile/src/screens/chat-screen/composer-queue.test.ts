import { describe, expect, it } from 'vitest';
import {
  appendQueuedMessage,
  headOfQueue,
  moveQueuedMessage,
  QUEUE_FLUSH_RETRY_MS,
  removeQueuedMessage,
  resolveMobileSessionBusyState,
  resolveQueueClaimOutcome,
  resolveQueueFlushAction,
  shouldFlushQueue,
  shouldQueueInsteadOfSend,
  toQueuedComposerMessage,
  type QueuedComposerMessage,
} from './composer-queue';

function item(id: string, text = `text-${id}`, enqueuedAt = 1): QueuedComposerMessage {
  return {
    attachmentItems: [],
    enqueuedAt,
    id,
    requiresAttachmentRebind: false,
    text,
  };
}

function queueOf(...ids: string[]): QueuedComposerMessage[] {
  return ids.map((id, index) => item(id, `text-${id}`, index));
}

describe('resolveMobileSessionBusyState', () => {
  it('本端在跑时是 running（优先级最高）', () => {
    expect(resolveMobileSessionBusyState({ isStreaming: true, pendingPermissionCount: 2 })).toBe(
      'running',
    );
  });

  it('本端空闲但有待审批时是 paused', () => {
    expect(resolveMobileSessionBusyState({ isStreaming: false, pendingPermissionCount: 1 })).toBe(
      'paused',
    );
  });

  it('本端空闲但有待回答提问时同样是 paused', () => {
    expect(
      resolveMobileSessionBusyState({
        isStreaming: false,
        pendingPermissionCount: 0,
        pendingQuestionCount: 1,
      }),
    ).toBe('paused');
  });

  it('既没在跑也没待审批时是 idle', () => {
    expect(resolveMobileSessionBusyState({ isStreaming: false, pendingPermissionCount: 0 })).toBe(
      'idle',
    );
  });
});

describe('shouldQueueInsteadOfSend', () => {
  it('本端流式中要排队', () => {
    expect(shouldQueueInsteadOfSend({ isStreaming: true, sessionBusyState: 'idle' })).toBe(true);
  });

  it('另一端跑着（服务端 running）也要排队', () => {
    expect(shouldQueueInsteadOfSend({ isStreaming: false, sessionBusyState: 'running' })).toBe(
      true,
    );
  });

  it('等审批 / 等回答时也要排队（硬发必被拒）', () => {
    expect(shouldQueueInsteadOfSend({ isStreaming: false, sessionBusyState: 'paused' })).toBe(true);
  });

  it('完全空闲时直接发', () => {
    expect(shouldQueueInsteadOfSend({ isStreaming: false, sessionBusyState: 'idle' })).toBe(false);
  });
});

describe('shouldFlushQueue', () => {
  it('空闲 + 队列非空才放行', () => {
    expect(shouldFlushQueue({ isStreaming: false, queueLength: 1, sessionBusyState: 'idle' })).toBe(
      true,
    );
  });

  it('队列为空不放行', () => {
    expect(shouldFlushQueue({ isStreaming: false, queueLength: 0, sessionBusyState: 'idle' })).toBe(
      false,
    );
  });

  it('本端流式中不放行', () => {
    expect(shouldFlushQueue({ isStreaming: true, queueLength: 3, sessionBusyState: 'idle' })).toBe(
      false,
    );
  });

  it('会话 running / paused 都不放行', () => {
    expect(
      shouldFlushQueue({ isStreaming: false, queueLength: 3, sessionBusyState: 'running' }),
    ).toBe(false);
    expect(
      shouldFlushQueue({ isStreaming: false, queueLength: 3, sessionBusyState: 'paused' }),
    ).toBe(false);
  });
});

describe('appendQueuedMessage', () => {
  it('追加到末尾，保持 FIFO 顺序', () => {
    const queue = appendQueuedMessage(queueOf('a'), item('b', 'text-b', 2));
    expect(queue.map((entry) => entry.id)).toEqual(['a', 'b']);
  });

  it('同 id 重复追加是空操作（入队重试不会产生两条）', () => {
    const original = queueOf('a');
    const next = appendQueuedMessage(original, item('a', 'text-a', 9));
    expect(next).toBe(original);
    expect(next).toHaveLength(1);
  });

  it('不修改入参数组', () => {
    const original = queueOf('a');
    appendQueuedMessage(original, item('b'));
    expect(original.map((entry) => entry.id)).toEqual(['a']);
  });
});

describe('removeQueuedMessage', () => {
  it('按 id 移除且保持其余顺序', () => {
    const next = removeQueuedMessage(queueOf('a', 'b', 'c'), 'b');
    expect(next.map((entry) => entry.id)).toEqual(['a', 'c']);
  });

  it('id 不存在时返回原引用（避免无意义重渲染触发 flush 重入）', () => {
    const original = queueOf('a', 'b');
    expect(removeQueuedMessage(original, 'zzz')).toBe(original);
  });

  it('可以移除队首，剩下的仍然是 FIFO', () => {
    const next = removeQueuedMessage(queueOf('a', 'b', 'c'), 'a');
    expect(headOfQueue(next)?.id).toBe('b');
  });
});

describe('moveQueuedMessage', () => {
  it('上移 / 下移交换相邻两条，其余顺序不变', () => {
    const up = moveQueuedMessage(queueOf('a', 'b', 'c'), 'b', 'up');
    expect(up.map((entry) => entry.id)).toEqual(['b', 'a', 'c']);

    const down = moveQueuedMessage(queueOf('a', 'b', 'c'), 'b', 'down');
    expect(down.map((entry) => entry.id)).toEqual(['a', 'c', 'b']);
  });

  it('移动到队首后它就是下一个被发出的条目', () => {
    const next = moveQueuedMessage(queueOf('a', 'b', 'c'), 'c', 'up');
    const head = moveQueuedMessage(next, 'c', 'up');
    expect(headOfQueue(head)?.id).toBe('c');
  });

  it('队首上移 / 队尾下移返回原引用（不触发重渲染与 flush 重入）', () => {
    const original = queueOf('a', 'b', 'c');
    expect(moveQueuedMessage(original, 'a', 'up')).toBe(original);
    expect(moveQueuedMessage(original, 'c', 'down')).toBe(original);
  });

  it('id 不存在 / 单条队列返回原引用', () => {
    const original = queueOf('a', 'b');
    expect(moveQueuedMessage(original, 'zzz', 'up')).toBe(original);
    const single = queueOf('only');
    expect(moveQueuedMessage(single, 'only', 'up')).toBe(single);
  });

  it('不修改入参数组', () => {
    const original = queueOf('a', 'b');
    moveQueuedMessage(original, 'b', 'up');
    expect(original.map((entry) => entry.id)).toEqual(['a', 'b']);
  });
});

describe('headOfQueue', () => {
  it('返回第一个条目', () => {
    expect(headOfQueue(queueOf('a', 'b'))?.id).toBe('a');
  });

  it('空队列返回 null（不要返回 undefined，调用方直接判空）', () => {
    expect(headOfQueue([])).toBeNull();
  });
});

describe('toQueuedComposerMessage', () => {
  it('保留附件元数据与投递所需标记，丢弃投递语义', () => {
    expect(
      toQueuedComposerMessage({
        attachmentItems: [
          { id: 'att-1', name: 'a.png', sizeBytes: 10, type: 'image', artifactId: 'art-1' },
        ],
        deliveryMode: 'steering',
        enqueuedAt: 123,
        id: 'q-1',
        requiresAttachmentRebind: false,
        text: '排队的一句话',
      }),
    ).toEqual({
      attachmentItems: [
        { id: 'att-1', name: 'a.png', sizeBytes: 10, type: 'image', artifactId: 'art-1' },
      ],
      enqueuedAt: 123,
      id: 'q-1',
      requiresAttachmentRebind: false,
      text: '排队的一句话',
    });
  });

  it('附件缺少 artifactId 时强制标记需重新选择附件', () => {
    expect(
      toQueuedComposerMessage({
        attachmentItems: [{ id: 'att-2', name: 'b.pdf', sizeBytes: 20, type: 'file' }],
        deliveryMode: 'queued',
        enqueuedAt: 1,
        id: 'q-3',
        requiresAttachmentRebind: false,
        text: '带附件',
      }),
    ).toEqual({
      attachmentItems: [{ id: 'att-2', name: 'b.pdf', sizeBytes: 20, type: 'file' }],
      enqueuedAt: 1,
      id: 'q-3',
      requiresAttachmentRebind: true,
      text: '带附件',
    });
  });

  it('文本为空也保留条目（纯附件消息的遗留项不能凭空消失）', () => {
    expect(
      toQueuedComposerMessage({
        attachmentItems: [],
        deliveryMode: 'queued',
        enqueuedAt: 1,
        id: 'q-2',
        requiresAttachmentRebind: false,
        text: '',
      }),
    ).toEqual({
      attachmentItems: [],
      enqueuedAt: 1,
      id: 'q-2',
      requiresAttachmentRebind: false,
      text: '',
    });
  });
});

describe('resolveQueueClaimOutcome（三态认领）', () => {
  it('claimed=true → claimed', () => {
    expect(resolveQueueClaimOutcome({ claimed: true })).toEqual({ kind: 'claimed' });
  });

  it('reason=held_by_other → held-by-other', () => {
    expect(resolveQueueClaimOutcome({ claimed: false, reason: 'held_by_other' })).toEqual({
      kind: 'held-by-other',
    });
  });

  it('reason=session_running → session-running（会话忙，不是条目被别人拿走）', () => {
    expect(resolveQueueClaimOutcome({ claimed: false, reason: 'session_running' })).toEqual({
      kind: 'session-running',
    });
  });

  it('旧网关不返回 reason 时按「他端持有」处理', () => {
    expect(resolveQueueClaimOutcome({ claimed: false })).toEqual({ kind: 'held-by-other' });
  });
});

describe('resolveQueueFlushAction', () => {
  it('拿到发送权才发送', () => {
    expect(resolveQueueFlushAction({ kind: 'claimed' })).toEqual({ kind: 'send' });
  });

  it('他端持有 → 丢本地副本（绝不重新水合，否则死循环）', () => {
    expect(resolveQueueFlushAction({ kind: 'held-by-other' })).toEqual({ kind: 'drop-local' });
  });

  it('会话仍被占用 → 保留条目并退避', () => {
    expect(resolveQueueFlushAction({ kind: 'session-running' })).toEqual({
      kind: 'backoff',
      retryAfterMs: QUEUE_FLUSH_RETRY_MS,
    });
  });

  it('没问成 → 保留条目并退避（状态未知不能硬发）', () => {
    expect(resolveQueueFlushAction({ kind: 'failed' })).toEqual({
      kind: 'backoff',
      retryAfterMs: QUEUE_FLUSH_RETRY_MS,
    });
  });
});
