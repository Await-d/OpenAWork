// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { TerminalContextMenu, type TerminalContextMenuItem } from './TerminalContextMenu.js';

function makeItems(): TerminalContextMenuItem[] {
  return [
    { id: 'one', label: '第一项', onSelect: vi.fn() },
    { id: 'two', label: '第二项', onSelect: vi.fn() },
  ];
}

describe('TerminalContextMenu', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('菜单内部滚动不关闭菜单，外部页面滚动仍关闭', () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(1_000);
    const onClose = vi.fn();
    render(<TerminalContextMenu x={10} y={10} items={makeItems()} onClose={onClose} />);
    now.mockReturnValue(5_000);

    fireEvent.scroll(screen.getByTestId('terminal-context-menu'));
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.scroll(document.body);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
