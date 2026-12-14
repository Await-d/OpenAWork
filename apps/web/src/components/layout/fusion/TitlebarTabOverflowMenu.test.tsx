// @vitest-environment jsdom
/**
 * TitlebarTabOverflowMenu —— 顶栏「全部标签」收纳菜单的行为测试。
 *
 * 重点不是样式，而是三条容易回归的交互契约：
 *  1. 默认收起（溢出不等于自动弹面板）；
 *  2. 点击某一项 → 切到该标签并收面板；
 *  3. 点关闭按钮 → 只关标签，不触发切换（否则会先跳过去再关掉）。
 */

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TitlebarTabOverflowMenu } from './TitlebarTabOverflowMenu.js';
import type { SessionTab } from '../../../stores/ui/uiState.js';

const tabs: SessionTab[] = [
  {
    id: 'tab-a',
    type: 'session',
    sessionId: 'session-a',
    title: '会话 A',
    createdAt: 1,
    lastActiveAt: 1,
  },
  {
    id: 'tab-b',
    type: 'session',
    sessionId: 'session-b',
    title: '会话 B',
    createdAt: 2,
    lastActiveAt: 2,
  },
  { id: 'tab-draft', type: 'draft', title: '新会话', createdAt: 3, lastActiveAt: 3 },
];

function renderMenu(overrides?: Partial<Parameters<typeof TitlebarTabOverflowMenu>[0]>) {
  const onSelectTab = vi.fn();
  const onCloseTab = vi.fn();
  render(
    <TitlebarTabOverflowMenu
      tabs={tabs}
      activeTabId="tab-b"
      pinnedSessionIds={new Set(['session-a'])}
      onSelectTab={onSelectTab}
      onCloseTab={onCloseTab}
      {...overrides}
    />,
  );
  return { onSelectTab, onCloseTab };
}

afterEach(() => {
  cleanup();
});

describe('TitlebarTabOverflowMenu', () => {
  it('默认收起：只有触发按钮，不渲染面板', () => {
    renderMenu();

    expect(screen.getByRole('button', { name: '全部标签' })).toBeTruthy();
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('展开后按渲染顺序列出全部标签', () => {
    renderMenu();
    fireEvent.click(screen.getByRole('button', { name: '全部标签' }));

    const items = screen.getAllByRole('menuitem');
    expect(items.map((item) => item.textContent)).toEqual(['会话 A', '会话 B', '新会话']);
    // 激活项有可读标记（样式之外的可访问性线索）。
    expect(items[1]?.getAttribute('data-active')).toBe('true');
  });

  it('点击某一项切换标签并收起面板', () => {
    const { onSelectTab } = renderMenu();
    fireEvent.click(screen.getByRole('button', { name: '全部标签' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /会话 A/ }));

    expect(onSelectTab).toHaveBeenCalledWith('tab-a');
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('点关闭按钮只关标签，不会顺带切换', () => {
    const { onSelectTab, onCloseTab } = renderMenu();
    fireEvent.click(screen.getByRole('button', { name: '全部标签' }));
    fireEvent.click(screen.getByRole('button', { name: '关闭标签 会话 A' }));

    expect(onCloseTab).toHaveBeenCalledWith('tab-a');
    expect(onSelectTab).not.toHaveBeenCalled();
  });

  it('Esc 收起面板', () => {
    renderMenu();
    fireEvent.click(screen.getByRole('button', { name: '全部标签' }));
    expect(screen.queryByRole('menu')).not.toBeNull();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('标签被全部关闭后不会留下空面板', () => {
    const { rerender } = render(
      <TitlebarTabOverflowMenu
        tabs={tabs}
        activeTabId="tab-b"
        pinnedSessionIds={new Set()}
        onSelectTab={vi.fn()}
        onCloseTab={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '全部标签' }));

    rerender(
      <TitlebarTabOverflowMenu
        tabs={[]}
        activeTabId={null}
        pinnedSessionIds={new Set()}
        onSelectTab={vi.fn()}
        onCloseTab={vi.fn()}
      />,
    );

    expect(screen.queryByRole('menu')).toBeNull();
  });
});
