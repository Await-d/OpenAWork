/**
 * 终端作用域标记与判定。
 *
 * 终端面板（QuickTerminalPanel）根元素带 `data-terminal-scope`，全局快捷键处理器
 * 据此判断事件目标是否落在终端面板内：是则直接放行，让按键抵达 xterm 自身的按键
 * 矩阵（见 `terminal-key-handlers.ts`，例如 Ctrl/⌘+K = clear-buffer），避免全局绑定
 * 把终端文档化的键位劫持走。
 *
 * **任何 portal 到 `document.body` 的终端浮层也必须自带这个标记**（当前是
 * `TerminalContextMenu`）：portal 之后它已脱离终端面板子树，而浮层打开期间焦点停在
 * 浮层容器上（既不是 INPUT/TEXTAREA，也不是 xterm 的隐藏 textarea），少一个标记
 * 就会让 `Ctrl+W` 关掉整个会话标签页、`Ctrl+F` 弹出搜索浮层 —— 用户按的是终端
 * 浮层上的键。判据本身是「按键归终端子系统管」，与具体是 xterm 还是它的菜单无关。
 */

/** 终端面板 / 终端浮层的显式标记。 */
export const TERMINAL_SCOPE_ATTR = 'data-terminal-scope';

/**
 * 事件目标是否位于终端作用域内（含面板内任意后代，如 xterm 的隐藏输入面、
 * 以及自带该标记的终端右键菜单）。
 * 非 Element 目标（null / window / document）一律视为不在作用域内。
 */
export function isWithinTerminalScope(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(`[${TERMINAL_SCOPE_ATTR}]`) !== null;
}
