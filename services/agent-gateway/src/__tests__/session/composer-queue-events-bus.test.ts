/**
 * `session/composer-queue-events-bus.ts` 的单元契约。
 *
 * 这条总线是「跨端队列可见性」的唯一来源：写路由 publish、`/notification-events` 订阅。
 * 因此它必须满足三条硬性质——扇出到**所有**订阅者、单订阅者抛错**不得**中断其余投递、
 * 退订后不再收到。任何一条失效都会表现为「某个端的待发队列永久不同步」。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __clearComposerQueueEventsBusForTesting,
  getComposerQueueEventsBusStats,
  publishComposerQueueChanged,
  subscribeToComposerQueueEvents,
  type ComposerQueueChangedEvent,
} from '../../session/composer-queue-events-bus.js';

function makeEvent(overrides: Partial<ComposerQueueChangedEvent> = {}): ComposerQueueChangedEvent {
  return {
    reason: 'enqueued',
    sessionId: 'sess-1',
    timestamp: 1_700_000_000_000,
    type: 'composer_queue.changed',
    userId: 'u-1',
    ...overrides,
  };
}

beforeEach(() => {
  __clearComposerQueueEventsBusForTesting();
});

describe('composer queue events bus', () => {
  it('把同一事件扇出给所有订阅者', () => {
    const first = vi.fn();
    const second = vi.fn();
    subscribeToComposerQueueEvents(first);
    subscribeToComposerQueueEvents(second);

    const event = makeEvent();
    publishComposerQueueChanged(event);

    expect(first).toHaveBeenCalledWith(event);
    expect(second).toHaveBeenCalledWith(event);
    expect(getComposerQueueEventsBusStats()).toMatchObject({
      listenerCount: 2,
      publishedCount: 1,
    });
  });

  it('单个订阅者抛错被隔离，其余订阅者仍收到事件', () => {
    const broken = vi.fn(() => {
      throw new Error('boom');
    });
    const healthy = vi.fn();
    subscribeToComposerQueueEvents(broken);
    subscribeToComposerQueueEvents(healthy);

    expect(() => publishComposerQueueChanged(makeEvent())).not.toThrow();
    expect(healthy).toHaveBeenCalledTimes(1);
    expect(getComposerQueueEventsBusStats()).toMatchObject({
      listenerCount: 2,
      listenerErrorCount: 1,
      publishedCount: 1,
    });
  });

  it('退订后不再收到事件', () => {
    const listener = vi.fn();
    const unsubscribe = subscribeToComposerQueueEvents(listener);

    publishComposerQueueChanged(makeEvent());
    unsubscribe();
    publishComposerQueueChanged(makeEvent({ reason: 'removed' }));

    expect(listener).toHaveBeenCalledTimes(1);
    expect(getComposerQueueEventsBusStats().listenerCount).toBe(0);
  });

  it('清空测试状态后计数与订阅者归零', () => {
    subscribeToComposerQueueEvents(() => undefined);
    publishComposerQueueChanged(makeEvent());
    __clearComposerQueueEventsBusForTesting();

    expect(getComposerQueueEventsBusStats()).toEqual({
      listenerCount: 0,
      listenerErrorCount: 0,
      publishedCount: 0,
    });
  });
});
