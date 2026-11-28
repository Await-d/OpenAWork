// @vitest-environment jsdom
/**
 * 标题栏标签页快捷键的**拦截边界**契约。
 *
 * 背景（现场缺陷）：这组快捷键原先只有一个裸 `window` 监听，任何位置按
 * Ctrl/⌘+T / +W / +Tab / +1..9 都会 `preventDefault` 并切换标签页。于是：
 *  - 终端里 `Ctrl+W`（readline 删词）、`Ctrl+T`（transpose）、`Ctrl+1`（数字参数）
 *    全部变成「开关标签页」，用户看到的是「终端的组合键没反应」；
 *  - 聊天输入框里 `Ctrl+W`（删上一个词）同样会关掉当前会话标签。
 *
 * 两条不变量：
 *  ① 终端作用域内一律放行（归 xterm 的按键矩阵管）；
 *  ② 可编辑控件（input / textarea / contenteditable）内一律放行——这些键位在
 *     浏览器里本来就有文本编辑语义，被标签页劫持属于数据丢失级体验缺陷。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, renderHook } from '@testing-library/react';
import { useTitlebarKeyboardShortcuts } from './useTitlebarKeyboardShortcuts.js';

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
});

const TABS = [{ id: 'tab-a' }, { id: 'tab-b' }, { id: 'tab-c' }];

function renderShortcuts() {
  const onClickTab = vi.fn();
  const onCloseTab = vi.fn();
  const onNewTab = vi.fn();
  renderHook(() =>
    useTitlebarKeyboardShortcuts({
      activeTabId: 'tab-a',
      tabs: TABS,
      onClickTab,
      onCloseTab,
      onNewTab,
    }),
  );
  return { onClickTab, onCloseTab, onNewTab };
}

function press(target: EventTarget, init: KeyboardEventInit): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

function append(child: HTMLElement): HTMLElement {
  document.body.appendChild(child);
  return child;
}

describe('useTitlebarKeyboardShortcuts · 正常路径', () => {
  it('Ctrl+T 新建标签页', () => {
    const { onNewTab } = renderShortcuts();
    const event = press(document.body, { key: 't', ctrlKey: true });

    expect(onNewTab).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
  });

  it('Ctrl+W 关闭当前标签页', () => {
    const { onCloseTab } = renderShortcuts();
    press(document.body, { key: 'w', ctrlKey: true });

    expect(onCloseTab).toHaveBeenCalledWith('tab-a');
  });

  it('Ctrl+Tab / Ctrl+Shift+Tab 在标签页之间循环', () => {
    const { onClickTab } = renderShortcuts();

    press(document.body, { key: 'Tab', ctrlKey: true });
    expect(onClickTab).toHaveBeenLastCalledWith('tab-b');

    press(document.body, { key: 'Tab', ctrlKey: true, shiftKey: true });
    expect(onClickTab).toHaveBeenLastCalledWith('tab-c');
  });

  it('Ctrl+2 跳到第二个标签页', () => {
    const { onClickTab } = renderShortcuts();
    press(document.body, { key: '2', ctrlKey: true });

    expect(onClickTab).toHaveBeenCalledWith('tab-b');
  });

  it('⌘ 与 Ctrl 等价', () => {
    const { onNewTab } = renderShortcuts();
    press(document.body, { key: 't', metaKey: true });

    expect(onNewTab).toHaveBeenCalledTimes(1);
  });
});

describe('useTitlebarKeyboardShortcuts · 终端作用域必须放行', () => {
  function createTerminalTextarea(): HTMLTextAreaElement {
    const scope = document.createElement('div');
    scope.setAttribute('data-terminal-scope', '');
    const textarea = document.createElement('textarea');
    textarea.className = 'xterm-helper-textarea';
    scope.appendChild(textarea);
    return append(scope).querySelector('textarea') as HTMLTextAreaElement;
  }

  it('Ctrl+W 交给终端（不被当成关闭标签页）', () => {
    const { onCloseTab } = renderShortcuts();
    const textarea = createTerminalTextarea();

    const event = press(textarea, { key: 'w', ctrlKey: true });

    expect(onCloseTab).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });

  it('Ctrl+T / Ctrl+Tab / Ctrl+1 同样放行', () => {
    const { onClickTab, onNewTab } = renderShortcuts();
    const textarea = createTerminalTextarea();

    press(textarea, { key: 't', ctrlKey: true });
    press(textarea, { key: 'Tab', ctrlKey: true });
    press(textarea, { key: '1', ctrlKey: true });

    expect(onNewTab).not.toHaveBeenCalled();
    expect(onClickTab).not.toHaveBeenCalled();
  });
});

describe('useTitlebarKeyboardShortcuts · 可编辑控件内必须放行', () => {
  it('聊天输入框（textarea）里的 Ctrl+W 不被劫持', () => {
    const { onCloseTab } = renderShortcuts();
    const textarea = append(document.createElement('textarea'));

    const event = press(textarea, { key: 'w', ctrlKey: true });

    expect(onCloseTab).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });

  it('单行输入框（input）里的 Ctrl+T 不被劫持', () => {
    const { onNewTab } = renderShortcuts();
    const input = append(document.createElement('input'));

    press(input, { key: 't', ctrlKey: true });

    expect(onNewTab).not.toHaveBeenCalled();
  });

  it('contenteditable 区域内的 Ctrl+2 不被劫持', () => {
    const { onClickTab } = renderShortcuts();
    const editable = append(document.createElement('div'));
    editable.setAttribute('contenteditable', 'true');
    Object.defineProperty(editable, 'isContentEditable', { value: true, configurable: true });

    press(editable, { key: '2', ctrlKey: true });

    expect(onClickTab).not.toHaveBeenCalled();
  });
});
