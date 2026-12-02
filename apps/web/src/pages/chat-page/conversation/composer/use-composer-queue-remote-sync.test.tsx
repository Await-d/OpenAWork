// @vitest-environment jsdom
/**
 * `useComposerQueueBackend` 的跨端队列同步契约（T-14）。
 *
 * 三个必须成立的行为，任何一个错都会直接表现为「另一台设备的待发队列不同步」：
 * 1. **按 `sessionId` 过滤**：别的会话的脏标记与本页无关，照单全收会让每页白拉全量；
 * 2. **去抖**：一次发送会连发 enqueue → claim → remove 三帧，只能触发一次重读；
 * 3. **卸载取消待发定时器**：否则迟到的回调会去读一个已经不在前台的会话。
 */

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useComposerQueueBackend } from './use-composer-queue-backend.js';

interface QueueFrame {
  reason: string;
  sessionId: string;
  timestamp: number;
  type: 'composer_queue.changed';
}

interface CapturedSubscription {
  onComposerQueueChanged?: (event: QueueFrame) => void;
}

const harness = vi.hoisted(() => {
  const list = vi.fn();
  const subscriptions: CapturedSubscription[] = [];
  const unsubscribed: CapturedSubscription[] = [];
  return { list, subscriptions, unsubscribed };
});

vi.mock('@openAwork/web-client', () => ({
  createArtifactsClient: () => ({
    downloadFromSession: vi.fn(),
    removeFromSession: vi.fn(),
    uploadToSession: vi.fn(),
  }),
  createComposerQueueClient: () => ({ list: harness.list }),
  createRandomUuid: () => 'uuid-for-test',
}));

vi.mock('../../../../stores/notification-events.js', () => ({
  subscribeNotificationEvents: (subscription: CapturedSubscription) => {
    harness.subscriptions.push(subscription);
    return () => {
      harness.unsubscribed.push(subscription);
    };
  },
}));

const SESSION_ID = 'sess-current';
const OTHER_SESSION_ID = 'sess-other';
const DEBOUNCE_MS = 300;

function makeFrame(sessionId = SESSION_ID, reason = 'enqueued'): QueueFrame {
  return { reason, sessionId, timestamp: 1_700_000_000_000, type: 'composer_queue.changed' };
}

function emit(frame: QueueFrame): void {
  act(() => {
    for (const subscription of harness.subscriptions) {
      subscription.onComposerQueueChanged?.(frame);
    }
  });
}

function renderBackend(onRemoteQueueChanged?: (items: unknown[]) => void) {
  return renderHook(() =>
    useComposerQueueBackend({
      gatewayUrl: 'http://gateway.local',
      sessionId: SESSION_ID,
      token: 'token-1',
      ...(onRemoteQueueChanged ? { onRemoteQueueChanged } : {}),
    }),
  );
}

beforeEach(() => {
  harness.list.mockReset();
  harness.list.mockResolvedValue([]);
  harness.subscriptions.length = 0;
  harness.unsubscribed.length = 0;
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('跨端待发队列同步', () => {
  it('同会话的脏标记在 300ms 后触发一次全量重读，并把结果交给宿主', async () => {
    const onRemoteQueueChanged = vi.fn();
    renderBackend(onRemoteQueueChanged);
    harness.list.mockResolvedValue([
      {
        attachmentItems: [],
        deliveryMode: 'queued',
        enqueuedAt: 1,
        id: 'item-1',
        requiresAttachmentRebind: false,
        text: '来自另一端',
      },
    ]);

    emit(makeFrame());
    // 去抖窗口内不得发起请求。
    expect(harness.list).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    });

    expect(harness.list).toHaveBeenCalledTimes(1);
    expect(harness.list).toHaveBeenCalledWith('token-1', SESSION_ID);
    expect(onRemoteQueueChanged).toHaveBeenCalledTimes(1);
    expect(onRemoteQueueChanged.mock.calls[0]?.[0]).toEqual([
      expect.objectContaining({ id: 'item-1', text: '来自另一端' }),
    ]);
  });

  it('一次发送产生的 enqueue → claim → remove 连帧只触发一次重读', async () => {
    renderBackend(vi.fn());

    emit(makeFrame(SESSION_ID, 'enqueued'));
    emit(makeFrame(SESSION_ID, 'claimed'));
    emit(makeFrame(SESSION_ID, 'removed'));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    });

    expect(harness.list).toHaveBeenCalledTimes(1);
  });

  it('别的会话的脏标记被忽略（不会白拉全量）', async () => {
    renderBackend(vi.fn());

    emit(makeFrame(OTHER_SESSION_ID, 'enqueued'));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    });

    expect(harness.list).not.toHaveBeenCalled();
  });

  it('卸载时取消待发定时器，迟到的脏标记不再发起请求', async () => {
    const { unmount } = renderBackend(vi.fn());

    emit(makeFrame());
    unmount();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    });

    expect(harness.list).not.toHaveBeenCalled();
    // 退订也要真的交还，否则连接上的订阅会随会话切换不断堆积。
    expect(harness.unsubscribed).toHaveLength(1);
  });

  it('重读失败（返回 null）时不用空数组覆盖宿主状态', async () => {
    const onRemoteQueueChanged = vi.fn();
    renderBackend(onRemoteQueueChanged);
    harness.list.mockRejectedValue(new Error('gateway down'));

    emit(makeFrame());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    });

    expect(onRemoteQueueChanged).not.toHaveBeenCalled();
  });
});
