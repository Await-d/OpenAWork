import { useEffect, type RefObject } from 'react';

/**
 * 模态弹窗的焦点管理：初始焦点 / Tab 焦点陷阱 / 关闭后归还触发元素。
 *
 * 原生 `<dialog>`（`showModal()`）自带这三件事；自定义 `role="dialog"` 弹窗必须
 * 自己补齐：
 *
 * - **初始焦点**：激活时若焦点还不在弹窗内，落到第一个可聚焦元素；没有可聚焦
 *   元素时落到弹窗容器本身（容器需 `tabIndex={-1}`）。
 * - **Tab 陷阱**：焦点在弹窗内首尾循环；因外部原因跑出弹窗时，下一次 Tab 拉回。
 * - **关闭归还**：失活 / 卸载时把焦点还给激活前的元素（仍 connected 时）。
 *
 * 叠层时只有最上层响应 Tab（模块级栈，与 `ModalShell` 的 Esc 栈同构）；
 * 调用方自己已把焦点移进弹窗（如自动聚焦「取消」）时不会被覆盖。
 *
 * `active` 用于「始终挂载、关闭时 return null」的弹窗：只有 `active` 为真时
 * 才安装焦点管理。
 */

const focusTrapStack: symbol[] = [];

/** 弹窗内可 Tab 聚焦的元素选择器（与原生 dialog 的初始焦点口径一致）。 */
const FOCUSABLE_SELECTOR = [
  'a[href]',
  'area[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'iframe',
  'object',
  'embed',
  '[contenteditable="true"]',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

function collectFocusableElements(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (element) => element.closest('[hidden]') === null,
  );
}

export function useModalFocusManagement(
  dialogRef: RefObject<HTMLElement | null>,
  active = true,
): void {
  // 初始焦点 + 关闭归还。
  useEffect(() => {
    if (!active) return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!dialog.contains(document.activeElement)) {
      const first = collectFocusableElements(dialog)[0];
      if (first) first.focus();
      else dialog.focus();
    }
    return () => {
      if (previous && previous.isConnected) previous.focus();
    };
  }, [active, dialogRef]);

  // Tab 焦点陷阱：焦点在弹窗内循环；因外部原因跑出弹窗时，下一次 Tab 拉回。
  useEffect(() => {
    if (!active) return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    const id = Symbol('modal-focus-trap');
    focusTrapStack.push(id);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Tab') return;
      if (focusTrapStack[focusTrapStack.length - 1] !== id) return;
      const focusables = collectFocusableElements(dialog);
      if (focusables.length === 0) {
        event.preventDefault();
        dialog.focus();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (!first || !last) return;
      const activeElement = document.activeElement;
      if (!dialog.contains(activeElement)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
        return;
      }
      if (event.shiftKey && (activeElement === first || activeElement === dialog)) {
        event.preventDefault();
        last.focus();
        return;
      }
      if (!event.shiftKey && activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      const index = focusTrapStack.lastIndexOf(id);
      if (index !== -1) focusTrapStack.splice(index, 1);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [active, dialogRef]);
}
