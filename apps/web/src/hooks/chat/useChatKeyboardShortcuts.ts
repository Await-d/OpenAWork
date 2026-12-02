import { useCallback, useEffect } from 'react';
import { isWithinTerminalScope } from '../../utils/terminal-scope.js';

export interface ChatKeyboardShortcutHandlers {
  onCommandPalette?: () => void;
  onSearch?: () => void;
  onToggleDialogueMode?: () => void;
  onCopyLastAssistant?: () => void;
  onToggleMultiSelect?: () => void;
  onOpenTemplates?: () => void;
  onScrollToNextUser?: () => void;
  onScrollToPrevUser?: () => void;
  onToggleSidebar?: () => void;
  onToggleRightPanel?: () => void;
  onToggleTerminalPanel?: () => void;
  onCycleTheme?: () => void;
  onNewSession?: () => void;
}

/**
 * Global keyboard shortcut handler for the chat page.
 * Registers shortcuts that work regardless of focus state.
 *
 * **终端作用域整片放行**（`isWithinTerminalScope`，见 `utils/terminal-scope.ts`）：
 * 焦点落在终端面板内任意元素上时，除 `Ctrl+``（切换终端面板，VS Code 同款）之外的
 * 全部快捷键都不接管，按键归终端子系统（xterm 按键矩阵 / 终端右键菜单自己的键盘
 * 导航）。判据必须放在所有分支之前 —— 面板内的非输入焦点（tab 标签 / 关闭按钮 /
 * portal 到 body 的终端右键菜单）不会被 `isInput` 命中，逐条判断必然漏。
 *
 * Shortcuts:
 * - Cmd+K / Ctrl+K: Command palette
 * - Cmd+F / Ctrl+F: Search in conversation
 * - Cmd+/ / Ctrl+/: Toggle dialogue mode
 * - Cmd+Shift+C: Copy last assistant message
 * - Cmd+Shift+M: Toggle multi-select mode
 * - Cmd+Shift+T: Open prompt templates
 * - Cmd+↑ / Ctrl+↑: Scroll to previous user message
 * - Cmd+↓ / Ctrl+↓: Scroll to next user message
 * - Cmd+B / Ctrl+B: Toggle sidebar
 * - Cmd+\\ / Ctrl+\\: Toggle right panel
 * - Ctrl+` / Cmd+`: Toggle terminal panel
 * - Cmd+Shift+T: Open prompt templates (theme.cycle is Ctrl+Alt+T to avoid conflict)
 * - Ctrl+Alt+T: Cycle theme
 * - Cmd+N / Ctrl+N: New session
 */
export function useChatKeyboardShortcuts(
  handlers: ChatKeyboardShortcutHandlers,
  enabled = true,
): void {
  const handleKeyDown = useCallback(
    (e: KeyboardEvent) => {
      if (!enabled) return;

      // Don't intercept when typing in inputs (except for Cmd+K which is universal)
      const target = e.target as HTMLElement;
      const isInput =
        target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable;

      const mod = e.metaKey || e.ctrlKey;
      // 终端作用域是**整片**放行，不是逐条判：作用域内的按键归终端子系统管
      // （xterm 的按键矩阵 / 终端右键菜单自己的键盘导航）。
      const inTerminalScope = isWithinTerminalScope(e.target);

      // Ctrl+` — 切换终端面板。终端面板内也要生效（VS Code 同款）：xterm 的隐藏
      // textarea 会让通用 `isInput` 判定把这条全局快捷键挡掉，且 xterm 不理会
      // `defaultPrevented`（仍会把按键送去 pty），所以在捕获阶段显式接管
      // （preventDefault + stopPropagation），只在终端作用域内放开 `isInput` 限制。
      if (mod && e.key === '`') {
        if (!isInput || inTerminalScope) {
          e.preventDefault();
          e.stopPropagation();
          handlers.onToggleTerminalPanel?.();
          return;
        }
      }

      /**
       * 终端作用域内的其余快捷键一律放行。
       *
       * 判据必须在这里（`isInput` 之前）而不是逐条分支里：`isInput` 只认
       * INPUT / TEXTAREA / contenteditable，而终端面板里还有**大量非输入焦点** ——
       * tab 条上的标签 / 关闭按钮、pane 边框、以及 portal 到 body 的终端右键菜单。
       * 旧实现只给 `Ctrl+K` 单独判了一次作用域，其余分支全部只看 `isInput`，于是
       * 焦点在 tab 按钮或右键菜单上时按 `Ctrl+F` / `Ctrl+B` / `Ctrl+N` 会直接命中
       * 页面级动作（搜索浮层 / 侧栏开合 / 新建会话）——用户观感就是「终端里的
       * 快捷键把整个会话切走了」。
       */
      if (inTerminalScope) return;

      // Cmd+K — always works, even in inputs
      if (mod && e.key === 'k') {
        e.preventDefault();
        handlers.onCommandPalette?.();
        return;
      }

      // Skip other shortcuts when in input fields
      if (isInput) return;

      // Cmd+F — search
      if (mod && e.key === 'f') {
        e.preventDefault();
        handlers.onSearch?.();
        return;
      }

      // Cmd+/ — toggle dialogue mode
      if (mod && e.key === '/') {
        e.preventDefault();
        handlers.onToggleDialogueMode?.();
        return;
      }

      // Cmd+Shift+C — copy last assistant message
      if (mod && e.shiftKey && e.key === 'C') {
        e.preventDefault();
        handlers.onCopyLastAssistant?.();
        return;
      }

      // Cmd+Shift+M — toggle multi-select
      if (mod && e.shiftKey && e.key === 'M') {
        e.preventDefault();
        handlers.onToggleMultiSelect?.();
        return;
      }

      // Cmd+Shift+T — open templates
      if (mod && e.shiftKey && e.key === 'T') {
        e.preventDefault();
        handlers.onOpenTemplates?.();
        return;
      }

      // Cmd+↑ — scroll to previous user message
      if (mod && e.key === 'ArrowUp') {
        e.preventDefault();
        handlers.onScrollToPrevUser?.();
        return;
      }

      // Cmd+↓ — scroll to next user message
      if (mod && e.key === 'ArrowDown') {
        e.preventDefault();
        handlers.onScrollToNextUser?.();
        return;
      }

      // Cmd+B — toggle sidebar
      if (mod && e.key === 'b') {
        e.preventDefault();
        handlers.onToggleSidebar?.();
        return;
      }

      // Cmd+\ — toggle right panel
      if (mod && e.key === '\\') {
        e.preventDefault();
        handlers.onToggleRightPanel?.();
        return;
      }

      // Ctrl+Alt+T — cycle theme (Ctrl+Shift+T is taken by templates)
      if (mod && e.altKey && e.key === 't') {
        e.preventDefault();
        handlers.onCycleTheme?.();
        return;
      }

      // Cmd+N — new session
      if (mod && e.key === 'n') {
        e.preventDefault();
        handlers.onNewSession?.();
        return;
      }
    },
    [enabled, handlers],
  );

  useEffect(() => {
    window.addEventListener('keydown', handleKeyDown, { capture: true });
    return () => window.removeEventListener('keydown', handleKeyDown, { capture: true });
  }, [handleKeyDown]);
}
