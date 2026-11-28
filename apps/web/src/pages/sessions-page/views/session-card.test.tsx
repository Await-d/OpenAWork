// @vitest-environment jsdom
/**
 * 会话管理页卡片的时间文案：
 *  - 卡片数据不变时，文案仍随本地时钟推进（不再冻在「刚刚」）；
 *  - 1 小时以上按小时档位节拍重算。
 */

import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionCard, type SessionCardProps } from './session-card.js';

const BASE = new Date(2026, 0, 5, 12, 0, 0, 0).getTime();

function renderCard(overrides: Partial<SessionCardProps> = {}) {
  const props: SessionCardProps = {
    s: {
      id: 'session-1',
      title: '示例会话',
      state_status: 'idle',
      updated_at: new Date(BASE - 5_000).toISOString(),
    },
    isDeleting: false,
    isSelected: false,
    isHovered: false,
    isRenaming: false,
    renameValue: '',
    smallBtn: {},
    onHoverEnter: () => undefined,
    onHoverMove: () => undefined,
    onHoverLeave: () => undefined,
    onSelect: () => undefined,
    onRenameChange: () => undefined,
    onRenameCommit: () => undefined,
    onRenameCancel: () => undefined,
    onStartRename: () => undefined,
    onExport: () => undefined,
    onDelete: () => undefined,
    ...overrides,
  };

  return render(<SessionCard {...props} />);
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('SessionCard 时间文案', () => {
  it('数据不变时文案随本地时钟推进（不再冻在「刚刚」）', () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE);

    const { queryByText } = renderCard();
    expect(queryByText('刚刚')).not.toBeNull();

    // 列表的周期兜底刷新在快照语义相等时保留旧数组引用 ⇒ 不重渲染，
    // 卡片必须自己推进，否则「刚刚」会一直挂着。
    act(() => {
      vi.advanceTimersByTime(60_000);
    });

    expect(queryByText('1分钟前')).not.toBeNull();
    expect(queryByText('刚刚')).toBeNull();
  });

  it('1 小时以上同样推进（`N小时前` 不会停住）', () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE);

    const twoHoursAgo = new Date(BASE - 2 * 60 * 60 * 1000).toISOString();
    const { queryByText } = renderCard({
      s: {
        id: 'session-2',
        title: '旧会话',
        state_status: 'idle',
        updated_at: twoHoursAgo,
      },
    });
    expect(queryByText('2小时前')).not.toBeNull();

    act(() => {
      vi.advanceTimersByTime(60 * 60 * 1000);
    });

    // 同一份 updated_at，一小时之后应读作 3 小时前（档位节拍的端到端验证见
    // `hooks/session/use-session-time-clock.test.ts` 的 resolveSessionAdminClockDelayMs 用例）。
    expect(queryByText('3小时前')).not.toBeNull();
  });

  it('时间不可解析时显示占位符', () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE);

    const { queryByText } = renderCard({
      s: { id: 'session-3', title: '脏数据', state_status: 'idle', updated_at: 'not-a-date' },
    });

    expect(queryByText('—')).not.toBeNull();
  });
});
