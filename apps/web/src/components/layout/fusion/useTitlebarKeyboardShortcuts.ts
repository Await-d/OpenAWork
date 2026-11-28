/**
 * 标题栏标签页快捷键（Ctrl/⌘+T / +W / +Tab / +1..9）。
 *
 * **拦截边界**（现场缺陷的正解，勿删）：
 *  ① 终端作用域内一律放行 —— `Ctrl+W` 是 readline 的「删上一个词」、`Ctrl+T` 是
 *     transpose、`Ctrl+1` 是数字参数。这些键位被这里吃掉，用户看到的就是「终端的
 *     组合键没反应」，而终端自己的按键矩阵（`terminal-key-handlers.ts`）根本收不到。
 *  ② 可编辑控件（input / textarea / contenteditable）内一律放行 —— 聊天输入框里
 *     `Ctrl+W` 是删词，劫持它等于直接关掉当前会话标签，属数据丢失级体验缺陷。
 *
 * 这两条与 `useChatKeyboardShortcuts` / `useLayoutShared` 的处理口径一致：它们都
 * 先判 `isWithinTerminalScope` 与 `isInput`，唯独本 hook 曾经是裸 `window` 监听。
 */

import { useEffect } from 'react';
import { isWithinTerminalScope } from '../../../utils/terminal-scope.js';

export interface TitlebarKeyboardShortcutsConfig {
  readonly activeTabId: string | null;
  readonly tabs: readonly { readonly id: string }[];
  readonly onClickTab: (tabId: string) => void;
  readonly onCloseTab: (tabId: string) => void;
  readonly onNewTab: () => void;
}

/**
 * 事件目标是否是一个**真正在接收文本输入**的控件。
 *
 * 用通用可编辑判定（而不是像面板级快捷键那样只认显式标记）是安全的：本 hook 的
 * 键位全带 Ctrl/⌘ 修饰，控件里没有任何场景需要它们切换标签页；反过来漏判一次就是
 * 「打字打着打着标签页没了」。xterm 的隐藏 `textarea.xterm-helper-textarea` 也会
 * 命中这里，但它同时落在终端作用域内，第一条判定已经先放行（顺序不影响结果）。
 */
function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tagName = target.tagName;
  return tagName === 'INPUT' || tagName === 'TEXTAREA' || tagName === 'SELECT';
}

export function useTitlebarKeyboardShortcuts({
  activeTabId,
  onClickTab,
  onCloseTab,
  onNewTab,
  tabs,
}: TitlebarKeyboardShortcutsConfig): void {
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      const ctrl = event.metaKey || event.ctrlKey;
      if (!ctrl) return;
      // 两条边界必须放在任何 preventDefault 之前：一旦先拦下再判断，按键已经
      // 送不进终端 / 输入框了（xterm 不理会 defaultPrevented，仍会把键送去 pty，
      // 但输入框的文本编辑语义会丢）。
      if (isWithinTerminalScope(event.target)) return;
      if (isEditableTarget(event.target)) return;

      if (event.key === 't' && !event.shiftKey) {
        event.preventDefault();
        onNewTab();
        return;
      }

      if (event.key === 'w' && !event.shiftKey) {
        event.preventDefault();
        if (activeTabId) {
          onCloseTab(activeTabId);
        }
        return;
      }

      if (event.key === 'Tab') {
        event.preventDefault();
        if (tabs.length < 2) {
          return;
        }
        const currentIndex = tabs.findIndex((tab) => tab.id === activeTabId);
        const offset = event.shiftKey ? -1 : 1;
        const nextIndex = (currentIndex + offset + tabs.length) % tabs.length;
        const nextTab = tabs[nextIndex];
        if (nextTab) {
          onClickTab(nextTab.id);
        }
        return;
      }

      if (/^[1-9]$/.test(event.key)) {
        // 不过滤 shift：Ctrl+Shift+1 在多数键盘布局上报的仍是 '!'，与 '1' 不冲突；
        // 但 Ctrl+Alt+1 之类系统组合键不该被吞掉。
        if (event.altKey) return;
        event.preventDefault();
        const index = parseInt(event.key, 10) - 1;
        const tab = tabs[index];
        if (tab) {
          onClickTab(tab.id);
        }
      }
    };

    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [activeTabId, onClickTab, onCloseTab, onNewTab, tabs]);
}
