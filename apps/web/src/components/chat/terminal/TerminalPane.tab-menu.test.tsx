// @vitest-environment jsdom
/**
 * tab 右键菜单：右键任一 tab 打开共享 `TerminalContextMenu`，并且所有涉及终端的
 * 动作都绑定**被点击的 tab**（非 active tab 也要命中自己）；重命名走既有
 * `renameRequest` 通道；行内重命名期间把右键让回输入框的原生编辑菜单；
 * Shift+F10 / ContextMenu 键锚定 tab 矩形打开同一菜单。
 *
 * xterm 本体不在场（InteractiveTerminalView 被替换为占位），验证的是
 * tab 条 → pane 菜单状态 → 共享菜单 → pane 动作 / 重命名通道的接线语义。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import type { SessionTerminalView } from '../../conversation-runtime/terminals/terminals-api.js';
import { useChatKeyboardShortcuts } from '../../../hooks/chat/useChatKeyboardShortcuts.js';
import { useTitlebarKeyboardShortcuts } from '../../layout/fusion/useTitlebarKeyboardShortcuts.js';
import {
  TerminalLayoutContext,
  type TerminalLayoutContextValue,
  type TerminalPaneActions,
  type TerminalRenameRequest,
} from './TerminalLayoutContext.js';
import { TerminalPane } from './TerminalPane.js';

vi.mock('./InteractiveTerminalView.js', () => ({
  InteractiveTerminalView: ({ terminal }: { terminal: SessionTerminalView }) => (
    <div data-testid={`terminal-view-${terminal.terminalId}`} />
  ),
}));

function makeTerminal(overrides: Partial<SessionTerminalView> = {}): SessionTerminalView {
  return {
    terminalId: 't1',
    sessionId: 'session-1',
    toolName: 'quick_terminal',
    kind: 'foreground',
    command: 'bash',
    cwd: '/workspace',
    status: 'running',
    startedAtMs: 1_700_000_000_000,
    lastActivityMs: 1_700_000_000_500,
    outputBytesTotal: 0,
    outputTail: '',
    ...overrides,
  };
}

function makeActions(): TerminalPaneActions {
  return {
    createTerminal: vi.fn(),
    killTerminal: vi.fn(),
    splitPane: vi.fn(),
    mergeOthersIntoPane: vi.fn(),
    selectTerminal: vi.fn(),
    closeTerminal: vi.fn(),
    closeOtherTerminals: vi.fn(),
    setTerminalPinned: vi.fn(),
    closeAllTerminals: vi.fn(),
    renameTerminal: vi.fn(),
    clearTerminal: vi.fn(),
    setRatio: vi.fn(),
    moveTerminalByDrop: vi.fn(),
    restartTerminal: vi.fn(),
  };
}

function renderHarness() {
  const actions = makeActions();
  const requestRename = vi.fn();
  // t1 是 active，t2 是非 active —— 菜单必须命中被点击的 tab 而不是 active。
  const terminals = [
    makeTerminal({ terminalId: 't1' }),
    makeTerminal({ terminalId: 't2', name: '构建' }),
  ];

  function Harness() {
    const [renameRequest, setRenameRequest] = useState<TerminalRenameRequest | null>(null);
    const context: TerminalLayoutContextValue = {
      activePaneId: 'p1',
      setActivePaneId: vi.fn(),
      layout: null,
      paneCount: 1,
      maxPanes: 4,
      preferredSplitDirection: 'row',
      totalTerminalCount: terminals.length,
      shellProfiles: [],
      busyPaneId: null,
      tabDrag: null,
      setTabDrag: vi.fn(),
      renameRequest,
      requestRename: (paneId, terminalId) => {
        requestRename(paneId, terminalId);
        setRenameRequest({ paneId, terminalId });
      },
      clearRenameRequest: () => setRenameRequest(null),
      view: {
        gatewayUrl: 'https://gateway.test',
        token: 'token-1',
        sessionId: 'session-1',
        inputEnabled: () => true,
        onWriteError: vi.fn(),
        terminalTitles: new Map(),
        onTerminalTitleChange: vi.fn(),
        restartToken: () => 0,
      },
      actions,
    };
    return (
      <div className="terminal-panel__body">
        <TerminalLayoutContext value={context}>
          <TerminalPane paneId="p1" terminals={terminals} activeTerminalId="t1" />
        </TerminalLayoutContext>
      </div>
    );
  }

  render(<Harness />);
  return { actions, requestRename };
}

function openTabMenu(terminalId: string): HTMLElement {
  fireEvent.contextMenu(screen.getByTestId(`terminal-tab-${terminalId}`), {
    clientX: 40,
    clientY: 20,
  });
  return screen.getByTestId('terminal-context-menu');
}

function menuItemIds(menu: HTMLElement): (string | undefined)[] {
  return [...menu.querySelectorAll<HTMLElement>('[data-testid^="terminal-context-menu-"]')].map(
    (element) => element.dataset.testid,
  );
}

/** 键盘锚点来自 tab 矩形；jsdom 一律返回 0，这里给出非零值以便断言菜单位置。 */
function stubTabRect(tab: HTMLElement, rect: { left: number; bottom: number }): void {
  const domRect = {
    x: rect.left,
    y: rect.bottom,
    width: 96,
    height: 22,
    top: rect.bottom - 22,
    left: rect.left,
    right: rect.left + 96,
    bottom: rect.bottom,
    toJSON: () => ({}),
  } as DOMRect;
  tab.getBoundingClientRect = () => domRect;
}

afterEach(() => {
  cleanup();
});

describe('tab 右键菜单', () => {
  it('右键非 active tab：打开共享菜单（八项按既有顺序）且不隐式切换 active', () => {
    const { actions } = renderHarness();

    const menu = openTabMenu('t2');

    expect(menuItemIds(menu)).toEqual([
      'terminal-context-menu-terminal-new',
      'terminal-context-menu-terminal-split-row',
      'terminal-context-menu-terminal-split-column',
      'terminal-context-menu-terminal-kill',
      'terminal-context-menu-terminal-rename',
      'terminal-context-menu-terminal-pin',
      'terminal-context-menu-terminal-close-others',
      'terminal-context-menu-terminal-close-all',
    ]);
    // 目标感知的 title：全部指向被点击的 t2，而不是 active 的 t1。
    expect(screen.getByTestId('terminal-context-menu-terminal-kill').title).toBe('终止该终端');
    expect(screen.getByTestId('terminal-context-menu-terminal-rename').title).toBe('重命名该终端');
    expect(screen.getByTestId('terminal-context-menu-terminal-close-others').title).toBe(
      '关闭当前组内除该终端外的终端',
    );
    expect(actions.selectTerminal).not.toHaveBeenCalled();
  });

  it('终止 / 关闭其他 / 关闭全部绑定被点击的 tab 与该组，选中后菜单关闭', () => {
    const { actions } = renderHarness();

    openTabMenu('t2');
    fireEvent.click(screen.getByTestId('terminal-context-menu-terminal-kill'));
    expect(actions.killTerminal).toHaveBeenCalledWith('t2');
    expect(actions.closeTerminal).not.toHaveBeenCalled();
    expect(screen.queryByTestId('terminal-context-menu')).toBeNull();

    // 保留被点击的 t2，关闭本组其他终端（t1）。
    openTabMenu('t2');
    fireEvent.click(screen.getByTestId('terminal-context-menu-terminal-close-others'));
    expect(actions.closeOtherTerminals).toHaveBeenCalledWith('t2');

    // 换一个 tab：保留 t1、关闭 t2 —— 证明目标随点击变化。
    openTabMenu('t1');
    fireEvent.click(screen.getByTestId('terminal-context-menu-terminal-close-others'));
    expect(actions.closeOtherTerminals).toHaveBeenLastCalledWith('t1');

    openTabMenu('t2');
    fireEvent.click(screen.getByTestId('terminal-context-menu-terminal-close-all'));
    expect(actions.closeAllTerminals).toHaveBeenCalledTimes(1);
  });

  it('重命名走既有 requestRename 通道并落到被点击的 tab（预填其 label）', () => {
    const { requestRename } = renderHarness();

    openTabMenu('t2');
    fireEvent.click(screen.getByTestId('terminal-context-menu-terminal-rename'));

    expect(requestRename).toHaveBeenCalledWith('p1', 't2');
    const pane = screen.getByTestId('terminal-pane-p1');
    const input = within(pane).getByRole('textbox', { name: '重命名终端' });
    expect((input as HTMLInputElement).value).toBe('构建');
  });

  it('新建 / 拆分仍是组级动作，不带终端目标', () => {
    const { actions } = renderHarness();

    openTabMenu('t2');
    fireEvent.click(screen.getByTestId('terminal-context-menu-terminal-new'));
    expect(actions.createTerminal).toHaveBeenCalledWith('p1');

    openTabMenu('t2');
    fireEvent.click(screen.getByTestId('terminal-context-menu-terminal-split-row'));
    expect(actions.splitPane).toHaveBeenCalledWith('p1', 'row');
  });

  it('该 tab 行内重命名时：不弹菜单，右键留给输入框原生编辑菜单', () => {
    renderHarness();
    const tab = screen.getByTestId('terminal-tab-t2');
    fireEvent.doubleClick(tab);
    const input = within(tab).getByRole('textbox', { name: '重命名终端' });

    const notPrevented = fireEvent.contextMenu(input);

    expect(notPrevented).toBe(true);
    expect(screen.queryByTestId('terminal-context-menu')).toBeNull();
  });

  it('Shift+F10 / ContextMenu 键：锚定 tab 矩形打开同一菜单', () => {
    renderHarness();
    const tab = screen.getByTestId('terminal-tab-t2');
    stubTabRect(tab, { left: 120, bottom: 46 });

    fireEvent.keyDown(tab, { key: 'F10', shiftKey: true });
    const menu = screen.getByTestId('terminal-context-menu');
    expect(menu.style.left).toBe('120px');
    expect(menu.style.top).toBe('46px');

    // 换用专用 ContextMenu 键：同一入口。
    fireEvent.mouseDown(document.body);
    expect(screen.queryByTestId('terminal-context-menu')).toBeNull();
    fireEvent.keyDown(tab, { key: 'ContextMenu' });
    expect(screen.getByTestId('terminal-context-menu')).toBeTruthy();
  });

  /**
   * 键盘闭环：Shift+F10 打开 → Esc 关闭 → 焦点必须回到 tab。
   *
   * 那套唤出快捷键挂在 tab 上，关闭后焦点掉到 body 就等于「用键盘打开、关掉之后
   * 再也打不开」，只能先点一下 tab —— 现场就是「右键菜单用键盘操作一次之后就失灵」。
   */
  it('键盘打开 → Esc 关闭后焦点回到 tab，可再次用 Shift+F10 唤出', () => {
    renderHarness();
    const tab = screen.getByTestId('terminal-tab-t2');
    const label = within(tab).getByRole('button', { name: /^构建/ });
    label.focus();
    expect(document.activeElement).toBe(label);

    fireEvent.keyDown(label, { key: 'F10', shiftKey: true });
    const menu = screen.getByTestId('terminal-context-menu');
    expect(document.activeElement).toBe(menu);

    fireEvent.keyDown(menu, { key: 'Escape' });

    expect(screen.queryByTestId('terminal-context-menu')).toBeNull();
    expect(document.activeElement).toBe(label);

    // 焦点仍在 tab 上 ⇒ 快捷键闭环成立。
    fireEvent.keyDown(label, { key: 'ContextMenu' });
    expect(screen.getByTestId('terminal-context-menu')).toBeTruthy();
  });

  /**
   * 菜单打开期间按键归菜单：`Ctrl+W` 是标题栏的「关闭会话标签页」，
   * 在这里漏出去等于用户想操作终端、结果整个会话被关掉（数据丢失级）。
   */
  it('菜单打开时 Ctrl+W 不会漏到标题栏快捷键（不关闭会话标签）', () => {
    const onCloseTab = vi.fn();
    const onNewTab = vi.fn();
    function TitlebarShortcutHarness() {
      useTitlebarKeyboardShortcuts({
        activeTabId: 'session-1',
        tabs: [{ id: 'session-1' }, { id: 'session-2' }],
        onClickTab: vi.fn(),
        onCloseTab,
        onNewTab,
      });
      return null;
    }

    renderHarness();
    render(<TitlebarShortcutHarness />);
    const menu = openTabMenu('t2');

    fireEvent.keyDown(menu, { key: 'w', ctrlKey: true });
    fireEvent.keyDown(menu, { key: 't', ctrlKey: true });

    expect(onCloseTab).not.toHaveBeenCalled();
    expect(onNewTab).not.toHaveBeenCalled();
  });

  /**
   * 聊天页真正的全局快捷键 hook 同样必须放行（不只是标题栏那一个）。
   *
   * 这两个 hook 挂在不同的事件阶段：`useTitlebarKeyboardShortcuts` 在 window 冒泡，
   * `useChatKeyboardShortcuts` 在 window **捕获**。后者早于菜单自己的冒泡处理，
   * 只能靠菜单自带的 `data-terminal-scope` 让它主动 return —— 少了标记时 `Ctrl+F`
   * 会直接弹出搜索浮层，而菜单还挂着。
   */
  it('菜单打开时聊天页全局快捷键（Ctrl+F / Ctrl+B / Ctrl+N）同样不漏', () => {
    const onSearch = vi.fn();
    const onToggleSidebar = vi.fn();
    const onNewSession = vi.fn();
    function ChatShortcutHarness() {
      useChatKeyboardShortcuts({ onSearch, onToggleSidebar, onNewSession });
      return null;
    }

    renderHarness();
    render(<ChatShortcutHarness />);
    const menu = openTabMenu('t2');

    fireEvent.keyDown(menu, { key: 'f', ctrlKey: true });
    fireEvent.keyDown(menu, { key: 'b', ctrlKey: true });
    fireEvent.keyDown(menu, { key: 'n', ctrlKey: true });

    expect(onSearch).not.toHaveBeenCalled();
    expect(onToggleSidebar).not.toHaveBeenCalled();
    expect(onNewSession).not.toHaveBeenCalled();
  });

  /**
   * 键盘激活「重命名」：焦点归还不能把重命名输入框刚拿到的焦点抢回去。
   *
   * `closeWithFocusRestore` 是**同步**执行的（在 `onSelect()` 之后立刻 `previous.focus()`），
   * 而重命名输入框由 React 提交后的 effect 才 focus —— 顺序必须是「先归还、后输入框接管」。
   * 反过来就是「用键盘调出重命名，光标却没进去，直接打字打到了 tab 按钮上」。
   */
  it('键盘激活「重命名」后光标落在重命名输入框（不被焦点归还抢走）', () => {
    renderHarness();
    const tab = screen.getByTestId('terminal-tab-t2');
    const label = within(tab).getByRole('button', { name: /^构建/ });
    label.focus();

    fireEvent.keyDown(label, { key: 'F10', shiftKey: true });
    const menu = screen.getByTestId('terminal-context-menu');
    // 项序：新建 → 向右拆分 → 向下拆分 → 终止 → 重命名（初始高亮在第一项）。
    for (let step = 0; step < 4; step += 1) {
      fireEvent.keyDown(menu, { key: 'ArrowDown' });
    }
    // 先钉住高亮位置：菜单项顺序一变就立刻失败，而不是「Enter 触发了别的动作」。
    expect(menu.getAttribute('aria-activedescendant')).toContain('terminal-rename');

    fireEvent.keyDown(menu, { key: 'Enter' });

    expect(screen.queryByTestId('terminal-context-menu')).toBeNull();
    const input = within(tab).getByRole('textbox', { name: '重命名终端' });
    expect(document.activeElement).toBe(input);
  });
});
