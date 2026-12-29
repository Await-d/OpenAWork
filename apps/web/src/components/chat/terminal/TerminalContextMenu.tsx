/**
 * 终端右键菜单（自绘浮层，无第三方依赖）。
 *
 * 为什么要自己写：浏览器原生右键菜单在终端里体验很差（没有复制/粘贴/搜索
 * 这类终端语义），而 xterm 不提供菜单能力。
 *
 * 可访问性与可用性约束：
 *  - `role="menu"` + `role="menuitem"` / `menuitemcheckbox`；
 *  - ↑/↓ 在可用项之间循环（跳过 disabled），Home/End 跳首尾，Enter/Space 触发；
 *  - Esc / Tab 关闭，且**把焦点交还给打开前的元素**（见下）；
 *  - 点击菜单外部、滚动、缩放窗口都会关闭（浮层是 fixed 定位，不跟滚）；
 *  - 坐标做视口内夹取，375px 宽下也不会溢出屏幕右侧。
 *
 * 用 portal 挂到 `document.body`：宿主链上存在 `contain: content`（fusion 布局的
 * 内容容器），CSS containment 会把 `position: fixed` 的包含块从视口改成该祖先，
 * 于是菜单会按祖先偏移出现在鼠标右侧（实测 1280px 下右移 353px），而 JS 的
 * `window.innerWidth` 夹取仍按视口计算 → 菜单溢出屏幕右侧。挂到 body 后
 * fixed 重新相对视口，位置与夹取同时成立。
 *
 * **必须自带 `data-terminal-scope`**（`utils/terminal-scope.ts` 的判据）：portal 到
 * body 之后菜单已经脱离终端面板子树，而菜单打开期间焦点停在菜单容器上（既不是
 * INPUT/TEXTAREA，也不是 xterm 的隐藏 textarea）。少了这个标记，全局快捷键会把
 * 菜单当成「页面背景」：`Ctrl+W` 直接关掉当前会话标签页、`Ctrl+F` 弹出搜索浮层、
 * `Ctrl+B` 收起侧栏 —— 用户按的是终端菜单上的键，丢的是整个会话。
 */

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CheckIcon } from './TerminalIcons.js';

export interface TerminalContextMenuItem {
  id: string;
  label: string;
  hint?: string;
  disabled?: boolean;
  /** 原生 title 提示；disabled 项用它解释为什么不可用。 */
  title?: string;
  /** 存在时按 `menuitemcheckbox` 渲染（如「选中即复制」开关）。 */
  checked?: boolean;
  /** 与前一项之间加分隔线。 */
  separatorBefore?: boolean;
  icon?: React.ReactNode;
  onSelect: () => void;
}

export interface TerminalContextMenuProps {
  x: number;
  y: number;
  items: TerminalContextMenuItem[];
  onClose: () => void;
}

const VIEWPORT_MARGIN = 8;

/**
 * 打开后的「滚动关闭」静默窗口。
 *
 * 为什么需要：xterm 的 `rightClickHandler` 会把 helper textarea 移到鼠标位置
 * 并 focus，浏览器随之对终端的可滚动容器触发一次 `scroll`。如果立刻响应
 * `scroll` 关闭，菜单会在弹出后 ~5ms 被自己关掉 —— 实测右键菜单完全无法
 * 停留，用户看到的只是闪一下。窗口内的 scroll 视为打开噪声；真正的用户
 * 滚动（滚轮 / 触控板 / 滚动条）都在其后发生，仍会关闭菜单。
 */
const SCROLL_DISMISS_GRACE_MS = 200;

function firstEnabledId(items: readonly TerminalContextMenuItem[]): string | null {
  return items.find((item) => !item.disabled)?.id ?? null;
}

export function TerminalContextMenu({ x, y, items, onClose }: TerminalContextMenuProps) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const menuId = useId();
  const [activeId, setActiveId] = useState<string | null>(() => firstEnabledId(items));
  const [position, setPosition] = useState({ left: x, top: y });
  // 挂载时刻只取一次：effect 会随父级重渲染重跑，若每次重算会不断续期静默窗口。
  const [openedAt] = useState(() => performance.now());
  /**
   * 打开前的焦点（键盘路径的「回程票」）。
   *
   * 为什么必须有：菜单是瞬态浮层，关闭后焦点如果掉到 `document.body`，用户再按
   * Shift+F10 / ContextMenu 键就没有落点（那套快捷键挂在 tab 上），只能先点一下
   * tab 才能重新唤出菜单 —— 「用键盘打开、用键盘关掉」这条链路就此断掉。
   * 只在**键盘**关闭时归还：鼠标点击外部 / 点菜单项时，焦点该跟着点击目标走。
   */
  const previousFocusRef = useRef<HTMLElement | null>(null);

  useLayoutEffect(() => {
    const element = menuRef.current;
    if (!element) return;
    const rect = element.getBoundingClientRect();
    const maxLeft = Math.max(VIEWPORT_MARGIN, window.innerWidth - rect.width - VIEWPORT_MARGIN);
    const maxTop = Math.max(VIEWPORT_MARGIN, window.innerHeight - rect.height - VIEWPORT_MARGIN);
    setPosition({
      left: Math.min(Math.max(x, VIEWPORT_MARGIN), maxLeft),
      top: Math.min(Math.max(y, VIEWPORT_MARGIN), maxTop),
    });
  }, [x, y]);

  /**
   * 关闭并把焦点交还给打开前的元素（键盘路径）。
   *
   * `isConnected` 检查不能省：菜单项可能把那个元素连同父级一起删掉（「关闭终端」
   * 会摘掉整个 tab），对着已卸载节点 `focus()` 是静默空操作，但 `previousFocusRef`
   * 留着会让下一次关闭把焦点还到一个更早的、无关的元素上。
   */
  const closeWithFocusRestore = useCallback((): void => {
    const previous = previousFocusRef.current;
    previousFocusRef.current = null;
    onClose();
    if (previous === null || !previous.isConnected) return;
    previous.focus({ preventScroll: true });
  }, [onClose]);

  useEffect(() => {
    const previous = document.activeElement;
    previousFocusRef.current = previous instanceof HTMLElement ? previous : null;
    menuRef.current?.focus();
  }, []);

  /**
   * 菜单自身是可滚动容器（矮视口下 max-height 截断）：键盘 / 鼠标把活动项移出
   * 可视区时手动翻滚菜单自身。用 rect 差值而不是 `scrollIntoView`，避免连带滚动
   * 祖先 / 页面。
   */
  useEffect(() => {
    const menu = menuRef.current;
    if (!menu || activeId === null) return;
    const activeItem = menu.querySelector<HTMLElement>(`[data-active="true"]`);
    if (!activeItem) return;
    const menuRect = menu.getBoundingClientRect();
    const itemRect = activeItem.getBoundingClientRect();
    if (itemRect.top < menuRect.top) {
      menu.scrollTop -= menuRect.top - itemRect.top;
    } else if (itemRect.bottom > menuRect.bottom) {
      menu.scrollTop += itemRect.bottom - menuRect.bottom;
    }
  }, [activeId]);

  useEffect(() => {
    const handlePointerDown = (event: MouseEvent) => {
      if (event.target instanceof Node && menuRef.current?.contains(event.target)) return;
      onClose();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      // Esc / Tab 是「关闭类」按键，必须在捕获阶段处理并阻断后续传播：
      //  - `useLayoutShared` 的全局 Escape 分支会 blur 当前焦点，刚归还给 tab 的
      //    焦点会被它抢走（再按 Shift+F10 就唤不出菜单）；
      //  - Tab 会把焦点移出菜单（菜单容器是 tabIndex=-1，不参与 Tab 序列），而浮层
      //    不会自己关闭 —— 屏幕上留着菜单、按键却已经落到别处。与标题栏 tab 菜单
      //    同口径：Tab 即关闭。
      if (event.key !== 'Escape' && event.key !== 'Tab') return;
      event.preventDefault();
      event.stopPropagation();
      closeWithFocusRestore();
    };
    const handleDismiss = () => onClose();
    const handleScroll = (event: Event) => {
      // 菜单内部的滚动（矮视口下翻找菜单项）不是「页面滚走了」——放行，
      // 否则给菜单加 overflow 后一滚就自我关闭。
      if (event.target instanceof Node && menuRef.current?.contains(event.target)) return;
      if (performance.now() - openedAt < SCROLL_DISMISS_GRACE_MS) return;
      onClose();
    };

    window.addEventListener('mousedown', handlePointerDown, true);
    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('resize', handleDismiss);
    window.addEventListener('scroll', handleScroll, true);
    return () => {
      window.removeEventListener('mousedown', handlePointerDown, true);
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('resize', handleDismiss);
      window.removeEventListener('scroll', handleScroll, true);
    };
  }, [closeWithFocusRestore, onClose, openedAt]);

  const enabledItems = items.filter((item) => !item.disabled);

  const moveActive = (delta: number) => {
    if (enabledItems.length === 0) return;
    const currentIndex = enabledItems.findIndex((item) => item.id === activeId);
    // 当前高亮不在可用项里（items 变化 / 初始为空）时，↓ 落到第一项、↑ 落到最后一项。
    const nextIndex =
      currentIndex === -1
        ? delta > 0
          ? 0
          : enabledItems.length - 1
        : (currentIndex + delta + enabledItems.length) % enabledItems.length;
    setActiveId(enabledItems[nextIndex]?.id ?? null);
  };

  const jumpActive = (edge: 'first' | 'last') => {
    const target = edge === 'first' ? enabledItems[0] : enabledItems[enabledItems.length - 1];
    setActiveId(target?.id ?? null);
  };

  const activate = (item: TerminalContextMenuItem, restoreFocus = false) => {
    if (item.disabled) return;
    item.onSelect();
    if (restoreFocus) closeWithFocusRestore();
    else onClose();
  };

  return createPortal(
    <div
      ref={menuRef}
      id={menuId}
      role="menu"
      aria-label="终端操作"
      aria-activedescendant={activeId ? `${menuId}-${activeId}` : undefined}
      tabIndex={-1}
      // 与 `TERMINAL_SCOPE_ATTR`（utils/terminal-scope.ts）同源：portal 到 body 后
      // 必须自带这个标记，否则全局快捷键会把菜单当成页面背景（见文件头注释）。
      data-terminal-scope=""
      data-testid="terminal-context-menu"
      className="terminal-context-menu"
      style={{ left: position.left, top: position.top }}
      onKeyDown={(event) => {
        if (event.key === 'ArrowDown') {
          event.preventDefault();
          moveActive(1);
          return;
        }
        if (event.key === 'ArrowUp') {
          event.preventDefault();
          moveActive(-1);
          return;
        }
        if (event.key === 'Home' || event.key === 'End') {
          event.preventDefault();
          jumpActive(event.key === 'Home' ? 'first' : 'last');
          return;
        }
        if (event.key === 'Enter' || event.key === ' ') {
          const item = items.find((candidate) => candidate.id === activeId);
          if (item) {
            event.preventDefault();
            // 键盘激活：焦点还给打开前的元素，用户可以继续用键盘操作 tab 条。
            activate(item, true);
          }
        }
      }}
    >
      {items.map((item) => (
        <div key={item.id}>
          {item.separatorBefore ? (
            <div className="terminal-context-menu__separator" role="separator" />
          ) : null}
          <button
            type="button"
            id={`${menuId}-${item.id}`}
            role={item.checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
            aria-checked={item.checked}
            aria-disabled={item.disabled}
            disabled={item.disabled}
            title={item.title}
            data-active={item.id === activeId}
            data-testid={`terminal-context-menu-${item.id}`}
            className="terminal-context-menu__item"
            onMouseEnter={() => setActiveId(item.id)}
            onClick={() => activate(item)}
          >
            <span className="terminal-context-menu__icon">
              {item.checked ? <CheckIcon size={12} /> : (item.icon ?? null)}
            </span>
            <span className="terminal-context-menu__label">{item.label}</span>
            {item.hint ? <span className="terminal-context-menu__hint">{item.hint}</span> : null}
          </button>
        </div>
      ))}
    </div>,
    document.body,
  );
}
