// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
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
