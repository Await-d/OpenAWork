import { useCallback, useEffect } from 'react';
import type { RefObject } from 'react';
import { supportsFieldSizingContent } from '../../../utils/dom/field-sizing.js';

/**
 * textarea 高度上限的**兜底值**，只在读不到 CSS 变量时使用。
 *
 * 真实上限来自 `.chat-composer__textarea` 上的 CSS 变量（见 `TEXTAREA_MAX_HEIGHT_VAR`），
 * 窄屏与矮视口断点会改它。**不要把断点里的数字再抄一份到这里**：两份值一旦分叉，
 * 断点把上限调低后 JS 仍按旧值判定 `overflowY`，超出部分被 CSS 的 `max-height`
 * 钳掉却拿不到滚动条 —— 内容被静默裁掉，且没有任何报错。
 */
export const TEXTAREA_MAX_HEIGHT_FALLBACK_PX = 280;

/** 高度上限的 CSS 变量名，必须与 `ChatComposer.css` 里的定义保持一致。 */
export const TEXTAREA_MAX_HEIGHT_VAR = '--composer-textarea-max-height';

/**
 * 读取当前生效的高度上限（像素）。
 *
 * 取 `getComputedStyle` 而不是常量：断点切换、窗口缩放后这个值会变，
 * 而 hook 只在 `value` 变化时重算，读常量就永远停在挂载那一刻的档位。
 */
export function resolveTextareaMaxHeight(textarea: HTMLTextAreaElement): number {
  if (typeof getComputedStyle !== 'function') return TEXTAREA_MAX_HEIGHT_FALLBACK_PX;
  const raw = getComputedStyle(textarea).getPropertyValue(TEXTAREA_MAX_HEIGHT_VAR);
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : TEXTAREA_MAX_HEIGHT_FALLBACK_PX;
}

/**
 * 把 textarea 高度重设为「贴合内容」。
 *
 * 必须留在模块级：`textareaRef` 是 hook 参数，在 hook 内直接写
 * `textarea.style.*` 会被 React Compiler 判为「修改 hook 参数」并放弃优化本 hook
 * （见 `utils/ref/ref-current.ts` 的说明）。行为逐字不变——同一个元素、同一时机。
 */
function applyTextareaAutosize(textarea: HTMLTextAreaElement): void {
  const maxHeight = resolveTextareaMaxHeight(textarea);
  // 支持 `field-sizing: content` 的引擎由 CSS 原生撑高（min/max-height 仍生效）；
  // 显式内联 height 会覆盖 field-sizing，必须跳过写入，只维护溢出时的滚动条开关。
  if (supportsFieldSizingContent()) {
    textarea.style.height = '';
    textarea.style.overflowY = textarea.scrollHeight > maxHeight ? 'auto' : 'hidden';
    return;
  }
  // 先归零再量取 scrollHeight，否则高度只增不减。
  textarea.style.height = 'auto';
  const contentHeight = textarea.scrollHeight;
  // 在 JS 里也 clamp 一次：`max-height` 只钳显示高度，不改变 scrollHeight，
  // 直接写 scrollHeight 会让内联高度与 CSS 上限打架（滚动条出现位置取决于谁生效）。
  textarea.style.height = `${Math.min(contentHeight, maxHeight)}px`;
  textarea.style.overflowY = contentHeight > maxHeight ? 'auto' : 'hidden';
}

/**
 * 让 textarea 随内容高度自适应。
 *
 * 高度**下限**仍由 CSS 的 `min-height` 提供（窄屏断点会改），JS 不参与 ——
 * 在这里再写一份就必然与断点脱节。上限则通过 CSS 变量读取，理由见
 * `resolveTextareaMaxHeight`。
 */
export function useComposerTextareaAutosize(
  textareaRef: RefObject<HTMLTextAreaElement | null>,
  value: string,
): void {
  const resize = useCallback(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    applyTextareaAutosize(textarea);
  }, [textareaRef]);

  useEffect(() => {
    resize();
  }, [resize, value]);

  /**
   * 断点变化（拖窗口 / 手机横竖屏切换）会改写 CSS 变量里的上限，
   * 而 `value` 没变就不会重算 —— 高度停在旧档时，超出新上限的部分会被
   * CSS 裁掉且拿不到滚动条（同一个静默丢内容的形状，只是触发路径从
   * 「首次渲染」换成「resize」）。rAF 合并拖拽期间的高频事件。
   */
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    let frame = 0;
    const onResize = (): void => {
      if (frame !== 0) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        resize();
      });
    };
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      if (frame !== 0) cancelAnimationFrame(frame);
    };
  }, [resize]);
}
