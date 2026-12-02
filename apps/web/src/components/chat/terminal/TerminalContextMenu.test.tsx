// @vitest-environment jsdom
/**
 * 右键菜单：键盘可达（↑/↓ / Home / End + Enter）、Esc / Tab / 点击外部关闭、
 * disabled 项不可触发、视口内夹取、焦点归还、终端作用域标记（全局快捷键放行）。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { isWithinTerminalScope } from '../../../utils/terminal-scope.js';
import { TerminalContextMenu, type TerminalContextMenuItem } from './TerminalContextMenu.js';

afterEach(() => {
  cleanup();
});

function makeItems(overrides: Partial<TerminalContextMenuItem> = {}) {
  const onCopy = vi.fn();
  const onPaste = vi.fn();
  const onSelectAll = vi.fn();
  const items: TerminalContextMenuItem[] = [
    { id: 'copy', label: '复制', hint: 'Ctrl+Shift+C', onSelect: onCopy, ...overrides },
    { id: 'paste', label: '粘贴', onSelect: onPaste },
    { id: 'select-all', label: '全选', disabled: true, onSelect: onSelectAll },
  ];
  return { items, onCopy, onPaste, onSelectAll };
}

describe('TerminalContextMenu', () => {
  it('渲染全部菜单项并按 role 暴露', () => {
    const { items } = makeItems();
    render(<TerminalContextMenu x={10} y={10} items={items} onClose={vi.fn()} />);

    expect(screen.getAllByRole('menuitem').length).toBe(3);
    expect(screen.getByRole('menu')).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: /全选/ }).hasAttribute('disabled')).toBe(true);
  });

  it('点击菜单项触发动作并关闭', () => {
    const onClose = vi.fn();
    const { items, onPaste } = makeItems();
    render(<TerminalContextMenu x={10} y={10} items={items} onClose={onClose} />);

    fireEvent.click(screen.getByRole('menuitem', { name: /粘贴/ }));

    expect(onPaste).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('方向键移动高亮并跳过 disabled 项，Enter 触发当前项', () => {
    const onClose = vi.fn();
    const { items, onPaste } = makeItems();
    render(<TerminalContextMenu x={10} y={10} items={items} onClose={onClose} />);
    const menu = screen.getByRole('menu');

    // 初始高亮第一项；↓ 到粘贴；再 ↓ 应跳过 disabled 的全选回到复制。
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    fireEvent.keyDown(menu, { key: 'Enter' });
    expect(onPaste).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(menu.getAttribute('aria-activedescendant')).toContain('copy');
  });

  it('Esc 与点击外部都会关闭', () => {
    const onClose = vi.fn();
    const { items } = makeItems();
    render(<TerminalContextMenu x={10} y={10} items={items} onClose={onClose} />);

    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    fireEvent.mouseDown(document.body);

    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('打开瞬间的 scroll（xterm 右键聚焦引起）不关闭菜单，之后的用户滚动才关闭', () => {
    const nowSpy = vi.spyOn(performance, 'now').mockReturnValue(0);
    const onClose = vi.fn();
    const { items } = makeItems();
    try {
      render(<TerminalContextMenu x={10} y={10} items={items} onClose={onClose} />);

      // 打开瞬间：右击会让 xterm 移动并聚焦 helper textarea，浏览器随之触发一次 scroll
      fireEvent.scroll(window);
      expect(onClose).not.toHaveBeenCalled();

      // 静默窗口过后，真实滚动仍应关闭
      nowSpy.mockReturnValue(1000);
      fireEvent.scroll(window);
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('坐标越界时夹取到视口内（375px 窄屏不溢出右侧）', () => {
    const originalWidth = window.innerWidth;
    const originalHeight = window.innerHeight;
    Object.defineProperty(window, 'innerWidth', { value: 375, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 400, configurable: true });

    try {
      const { items } = makeItems();
      render(<TerminalContextMenu x={1000} y={1000} items={items} onClose={vi.fn()} />);
      const menu = screen.getByRole('menu');

      expect(Number.parseFloat(menu.style.left)).toBeLessThanOrEqual(375 - 8);
      expect(Number.parseFloat(menu.style.top)).toBeLessThanOrEqual(400 - 8);
    } finally {
      Object.defineProperty(window, 'innerWidth', { value: originalWidth, configurable: true });
      Object.defineProperty(window, 'innerHeight', { value: originalHeight, configurable: true });
    }
  });

  it('复选项按 menuitemcheckbox 渲染并暴露选中态', () => {
    const items: TerminalContextMenuItem[] = [
      { id: 'copy-on-select', label: '选中即复制', checked: true, onSelect: vi.fn() },
    ];
    render(<TerminalContextMenu x={0} y={0} items={items} onClose={vi.fn()} />);

    const checkboxItem = screen.getByRole('menuitemcheckbox', { name: /选中即复制/ });
    expect(checkboxItem.getAttribute('aria-checked')).toBe('true');
  });

  /**
   * 菜单是 portal 到 `document.body` 的浮层，打开期间焦点停在菜单容器上。
   * 少了 `data-terminal-scope`，全局快捷键会把菜单当成「页面背景」：Ctrl+W 直接
   * 关掉当前会话标签页、Ctrl+F 弹搜索浮层 —— 用户按的是终端菜单上的键。
   */
  it('菜单自带终端作用域标记（全局快捷键据此放行）', () => {
    const { items } = makeItems();
    render(<TerminalContextMenu x={0} y={0} items={items} onClose={vi.fn()} />);

    const menu = screen.getByRole('menu');
    expect(menu.hasAttribute('data-terminal-scope')).toBe(true);
    expect(isWithinTerminalScope(menu)).toBe(true);
    // 菜单内的按钮同样命中（`closest` 沿祖先链判定）。
    expect(isWithinTerminalScope(screen.getByRole('menuitem', { name: /复制/ }))).toBe(true);
  });

  it('菜单打开期间按 Ctrl+W / Ctrl+F 不会漏到全局快捷键', () => {
    const globalShortcut = vi.fn();
    const onGlobalKeyDown = (event: KeyboardEvent) => {
      if (isWithinTerminalScope(event.target)) return;
      if ((event.ctrlKey || event.metaKey) && (event.key === 'w' || event.key === 'f')) {
        globalShortcut(event.key);
      }
    };
    window.addEventListener('keydown', onGlobalKeyDown);
    const { items } = makeItems();
    try {
      render(<TerminalContextMenu x={0} y={0} items={items} onClose={vi.fn()} />);
      const menu = screen.getByRole('menu');

      fireEvent.keyDown(menu, { key: 'w', ctrlKey: true });
      fireEvent.keyDown(menu, { key: 'f', ctrlKey: true });

      expect(globalShortcut).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('keydown', onGlobalKeyDown);
    }
  });

  /**
   * 焦点必须能回来：Shift+F10 / ContextMenu 键那套快捷键挂在 tab 上，
   * 关闭后焦点掉到 body 就等于「用键盘打开、用键盘关不掉也再打不开」。
   */
  it('Esc / Tab 关闭后把焦点交还给打开前的元素', () => {
    const trigger = document.createElement('button');
    trigger.textContent = 'tab';
    document.body.appendChild(trigger);

    try {
      for (const key of ['Escape', 'Tab']) {
        trigger.focus();
        const onClose = vi.fn();
        const { items } = makeItems();
        render(<TerminalContextMenu x={0} y={0} items={items} onClose={onClose} />);
        const menu = screen.getByRole('menu');
        expect(document.activeElement).toBe(menu);

        fireEvent.keyDown(menu, { key });

        expect(onClose).toHaveBeenCalledTimes(1);
        expect(document.activeElement, `${key} 关闭后焦点应回到触发元素`).toBe(trigger);
        cleanup();
      }
    } finally {
      trigger.remove();
    }
  });

  it('键盘 Enter 激活菜单项后同样归还焦点', () => {
    const trigger = document.createElement('button');
    document.body.appendChild(trigger);
    try {
      trigger.focus();
      const onClose = vi.fn();
      const { items, onCopy } = makeItems();
      render(<TerminalContextMenu x={0} y={0} items={items} onClose={onClose} />);
      const menu = screen.getByRole('menu');

      fireEvent.keyDown(menu, { key: 'Enter' });

      expect(onCopy).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(document.activeElement).toBe(trigger);
    } finally {
      trigger.remove();
    }
  });

  it('鼠标点击菜单项不抢焦点（焦点跟随点击目标，不强行回填）', () => {
    const trigger = document.createElement('button');
    document.body.appendChild(trigger);
    try {
      trigger.focus();
      const onClose = vi.fn();
      const { items, onCopy } = makeItems();
      render(<TerminalContextMenu x={0} y={0} items={items} onClose={onClose} />);

      fireEvent.click(screen.getByRole('menuitem', { name: /复制/ }));

      expect(onCopy).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(document.activeElement).not.toBe(trigger);
    } finally {
      trigger.remove();
    }
  });

  it('Home / End 跳到首尾可用项', () => {
    const { items } = makeItems();
    render(<TerminalContextMenu x={0} y={0} items={items} onClose={vi.fn()} />);
    const menu = screen.getByRole('menu');

    fireEvent.keyDown(menu, { key: 'End' });
    expect(menu.getAttribute('aria-activedescendant')).toContain('paste');

    fireEvent.keyDown(menu, { key: 'Home' });
    expect(menu.getAttribute('aria-activedescendant')).toContain('copy');
  });

  it('首项不可用且尚无高亮时，↑ 落到最后一个可用项', () => {
    const items: TerminalContextMenuItem[] = [
      { id: 'disabled-first', label: '不可用', disabled: true, onSelect: vi.fn() },
      { id: 'b', label: 'B', onSelect: vi.fn() },
      { id: 'c', label: 'C', onSelect: vi.fn() },
    ];
    render(<TerminalContextMenu x={0} y={0} items={items} onClose={vi.fn()} />);
    const menu = screen.getByRole('menu');

    // 初始高亮 = 第一个可用项（b）。
    expect(menu.getAttribute('aria-activedescendant')).toContain('-b');
    fireEvent.keyDown(menu, { key: 'ArrowUp' });
    expect(menu.getAttribute('aria-activedescendant')).toContain('-c');
  });
});
