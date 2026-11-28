// @vitest-environment jsdom
/**
 * 通知项的时间文案：
 *  - 通知数据不变时，相对时间仍随本地时钟推进（不再冻在「刚刚」）；
 *  - 不可解析的 createdAt 显示占位符而不是乱算。
 */

import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NotificationRecord } from '@openAwork/web-client';
import { NotificationItem } from './NotificationItem.js';

const BASE = new Date(2026, 0, 5, 12, 0, 0, 0).getTime();

function makeNotification(overrides?: Partial<NotificationRecord>): NotificationRecord {
  return {
    id: 'notif-1',
    title: '任务已完成',
    body: '子代理已交付结果',
    eventType: 'task_completed',
    kind: 'informational',
    sessionId: 'session-1',
    createdAt: new Date(BASE - 5_000).toISOString(),
    readAt: null,
    actedAt: null,
    archivedAt: null,
    expiresAt: null,
    status: 'unread',
    ...(overrides ?? {}),
  };
}

function renderItem(notification: NotificationRecord) {
  return render(
    <NotificationItem
      notification={notification}
      permDetail={undefined}
      sessionTitle={undefined}
      replying={false}
      selectedScope={undefined}
      index={0}
      view="pending"
      onOpen={() => undefined}
      onDismiss={() => undefined}
      onArchive={() => undefined}
      onArchiveSession={() => undefined}
      onReply={() => undefined}
      onScopeChange={() => undefined}
    />,
  );
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('NotificationItem 时间文案', () => {
  it('通知数据不变时左上的相对时间自己推进', () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE);

    const { container } = renderItem(makeNotification());
    expect(container.textContent).toContain('刚刚');

    // 通知面板的心跳 60s 才同步一次快照，且相等时不换引用（不重渲染），
    // 时间文案必须自己走时钟。
    act(() => {
      vi.advanceTimersByTime(60_000);
    });

    expect(container.textContent).toContain('1 分钟前');
    expect(container.textContent).not.toContain('刚刚');
  });

  it('createdAt 不可解析时显示占位符', () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE);

    const { container } = renderItem(makeNotification({ createdAt: 'not-a-date' }));

    expect(container.textContent).toContain('—');
  });
});
