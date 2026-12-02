// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BaseSessionRow,
  DeleteIcon,
  type BaseSessionRowAction,
  type BaseSessionRowProps,
} from './BaseSessionRow.js';

afterEach(() => {
  cleanup();
});

function renderRow(overrides: Partial<BaseSessionRowProps> = {}) {
  return render(
    <BaseSessionRow
      sessionId="session-1"
      title="示例会话"
      density="compact"
      timeLabel="12:30"
      {...overrides}
    />,
  );
}

describe('BaseSessionRow 置顶标识', () => {
  it('置顶时在标题前渲染图钉并标记 data-pinned', () => {
    const { container, getByLabelText } = renderRow({ pinned: true });

    const row = container.querySelector('[data-session-id="session-1"]');
    expect(row?.getAttribute('data-pinned')).toBe('true');
    // 行本身是 role=button，置顶信息必须并进行名才能被读屏播报
    expect(row?.getAttribute('aria-label')).toBe('示例会话（已置顶）');
    expect(getByLabelText('已置顶')).toBeTruthy();
  });

  it('未置顶时不渲染图钉', () => {
    const { container, queryByLabelText } = renderRow();

    const row = container.querySelector('[data-session-id="session-1"]');
    expect(row?.hasAttribute('data-pinned')).toBe(false);
    expect(queryByLabelText('已置顶')).toBeNull();
  });
});

describe('BaseSessionRow 忙碌态与删除 loading', () => {
  const deleteAction = (loading: boolean): BaseSessionRowAction => ({
    key: 'delete',
    title: loading ? '删除中…' : '删除',
    icon: DeleteIcon,
    onClick: () => {},
    disabled: loading,
    loading,
    danger: true,
  });

  it('删除操作进行中时按钮显示 spinner 并标记 aria-busy', () => {
    const { container } = renderRow({ hovered: true, actions: [deleteAction(true)] });

    const buttons = Array.from(container.querySelectorAll('button.base-session-action-btn'));
    const deleteButton = buttons[buttons.length - 1];

    expect(deleteButton?.getAttribute('aria-busy')).toBe('true');
    expect(deleteButton?.querySelector('.session-row-spinner')).not.toBeNull();
    // 图标被 spinner 顶替：不应再渲染删除图标
    expect(deleteButton?.querySelector('svg')).toBeNull();
  });

  it('未删除时按钮渲染原有图标而不是 spinner', () => {
    const { container } = renderRow({ hovered: true, actions: [deleteAction(false)] });

    const buttons = Array.from(container.querySelectorAll('button.base-session-action-btn'));
    const deleteButton = buttons[buttons.length - 1];

    expect(deleteButton?.hasAttribute('aria-busy')).toBe(false);
    expect(deleteButton?.querySelector('.session-row-spinner')).toBeNull();
    expect(deleteButton?.querySelector('svg')).not.toBeNull();
  });

  it('行级忙碌态：降级标记 data-busy 且时间被 spinner 顶替', () => {
    const { container, queryByText } = renderRow({ busy: true });

    const row = container.querySelector('[data-session-id="session-1"]');
    expect(row?.getAttribute('data-busy')).toBe('true');
    expect(row?.getAttribute('aria-busy')).toBe('true');
    expect(container.querySelector('.session-row-spinner')).not.toBeNull();
    expect(queryByText('12:30')).toBeNull();
  });
});

describe('BaseSessionRow 时间文案', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('timeValue：相对文案随本地时钟推进，而不是冻结在「刚刚」', () => {
    const base = new Date(2026, 0, 5, 12, 0, 0, 0).getTime();
    vi.useFakeTimers();
    vi.setSystemTime(base);

    const { queryByText } = renderRow({ timeValue: base - 5_000 });
    expect(queryByText('刚刚')).not.toBeNull();

    // 这一行的数据一整天都不会变（列表刷新在语义相等时保留旧引用 ⇒ 不重渲染），
    // 时间文案必须自己推进，否则会永远停在「刚刚」。
    act(() => {
      vi.advanceTimersByTime(60_000);
    });

    expect(queryByText('1分钟前')).not.toBeNull();
    expect(queryByText('刚刚')).toBeNull();
  });

  it('timeValue 优先于外部传入的 timeLabel', () => {
    const base = new Date(2026, 0, 5, 12, 0, 0, 0).getTime();
    vi.useFakeTimers();
    vi.setSystemTime(base);

    const { queryByText } = renderRow({ timeValue: base - 45_000, timeLabel: '99:99' });

    expect(queryByText('99:99')).toBeNull();
    expect(queryByText('刚刚')).not.toBeNull();
  });

  it('运行中的行显示「进行中」，不随时间变旧（长回合里 updated_at 可能几分钟不推进）', () => {
    const base = new Date(2026, 0, 5, 12, 0, 0, 0).getTime();
    vi.useFakeTimers();
    vi.setSystemTime(base);

    const { queryByText, container } = renderRow({
      timeValue: base - 5_000,
      running: true,
    });

    expect(queryByText('进行中')).not.toBeNull();
    expect(queryByText('刚刚')).toBeNull();

    // 会话确实在跑（例如长时间流式输出），但这段时间没有任何状态 / 元数据写入，
    // 服务端 updated_at 不会推进。此时绝不能退化成「5分钟前」——那与「正在跑」矛盾。
    act(() => {
      vi.advanceTimersByTime(5 * 60_000);
    });

    expect(queryByText('进行中')).not.toBeNull();
    expect(queryByText('5分钟前')).toBeNull();
    // 真实时间仍可从 tooltip 读到
    expect(container.innerHTML).toContain('进行中 · 最后活动');
  });

  it('未提供 timeValue 时沿用外部已格式化的 timeLabel', () => {
    const { container } = renderRow({ timeLabel: '10:00' });

    expect(container.textContent).toContain('10:00');
  });
});
