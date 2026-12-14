// @vitest-environment jsdom
/**
 * TerminalTabOverflowMenu —— 终端 tab 条的「全部终端」收纳菜单。
 *
 * 只测行为契约，不测样式：菜单存在的理由是「溢出的 tab 还能找到」，所以断言集中在
 * 「按调好的顺序列出全部」「点选会切换并收起」「关闭不误触发切换」「Esc / 空列表收起」。
 */

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TerminalTabOverflowMenu } from './TerminalTabOverflowMenu.js';
import type { SessionTerminalView } from '../../conversation-runtime/terminals/terminals-api.js';

function makeTerminal(
  terminalId: string,
  overrides: Partial<SessionTerminalView> = {},
): SessionTerminalView {
  return {
    terminalId,
    sessionId: 'session-1',
    toolName: 'bash',
    kind: 'foreground',
    command: `run ${terminalId}`,
    cwd: '/repo',
    status: 'idle',
    startedAtMs: 1_000,
    lastActivityMs: 1_000,
    outputBytesTotal: 0,
    outputTail: '',
    ...overrides,
  };
}

function openMenu(): void {
  fireEvent.click(screen.getByTestId('terminal-tab-overflow-trigger'));
}

afterEach(() => {
  cleanup();
});

describe('TerminalTabOverflowMenu', () => {
  it('默认收起：只渲染触发器，不渲染面板', () => {
    render(
      <TerminalTabOverflowMenu
        terminals={[makeTerminal('t1')]}
        activeId="t1"
        onSelect={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByTestId('terminal-tab-overflow-trigger')).toBeTruthy();
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('展开后按传入顺序列出全部终端（含固定标记）', () => {
    render(
      <TerminalTabOverflowMenu
        terminals={[
          makeTerminal('t1', { name: '我的终端', source: 'user', toolName: 'quick_terminal' }),
          makeTerminal('t2', { pinned: true }),
          makeTerminal('t3', { status: 'exited', command: 'crashed' }),
        ]}
        activeId="t1"
        onSelect={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    openMenu();

    const items = screen.getAllByRole('menuitem');
    expect(items.map((item) => item.getAttribute('data-testid'))).toEqual([
      'terminal-tab-overflow-item-t1',
      'terminal-tab-overflow-item-t2',
      'terminal-tab-overflow-item-t3',
    ]);
    // 自定义名优先于命令，与 tab 条同一口径。
    expect(items[0]?.textContent).toContain('我的终端');
    // 固定项带图钉（视觉层，不重复进读屏）。
    expect(screen.getByTestId('terminal-tab-overflow-item-t2').querySelector('svg')).toBeTruthy();
  });

  it('点选菜单项：上报 terminalId 并收起面板', () => {
    const onSelect = vi.fn();
    render(
      <TerminalTabOverflowMenu
        terminals={[makeTerminal('t1'), makeTerminal('t2')]}
        activeId="t1"
        onSelect={onSelect}
        onClose={vi.fn()}
      />,
    );

    openMenu();
    fireEvent.click(screen.getByTestId('terminal-tab-overflow-item-t2'));

    expect(onSelect).toHaveBeenCalledWith('t2');
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('行内关闭按钮只关闭、不触发切换', () => {
    const onSelect = vi.fn();
    const onClose = vi.fn();
    render(
      <TerminalTabOverflowMenu
        terminals={[makeTerminal('t1'), makeTerminal('t2')]}
        activeId="t1"
        onSelect={onSelect}
        onClose={onClose}
      />,
    );

    openMenu();
    fireEvent.click(screen.getByLabelText('关闭终端 run t2'));

    expect(onClose).toHaveBeenCalledWith('t2');
    expect(onSelect).not.toHaveBeenCalled();
    // 关闭单个终端时菜单保持打开：用户可能还要连续清理几个。
    expect(screen.queryByRole('menu')).not.toBeNull();
  });

  it('按 Escape 收起面板', () => {
    render(
      <TerminalTabOverflowMenu
        terminals={[makeTerminal('t1')]}
        activeId="t1"
        onSelect={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    openMenu();
    expect(screen.queryByRole('menu')).not.toBeNull();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('终端被全部关掉时自动收起，不留空面板', () => {
    const props = {
      activeId: null,
      onSelect: vi.fn(),
      onClose: vi.fn(),
    };
    const { rerender } = render(
      <TerminalTabOverflowMenu terminals={[makeTerminal('t1')]} {...props} />,
    );

    openMenu();
    expect(screen.queryByRole('menu')).not.toBeNull();

    rerender(<TerminalTabOverflowMenu terminals={[]} {...props} />);
    expect(screen.queryByRole('menu')).toBeNull();
  });
});
