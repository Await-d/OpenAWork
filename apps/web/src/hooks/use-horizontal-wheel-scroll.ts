/**
 * useHorizontalWheelScroll —— 把鼠标滚轮的纵向增量（`deltaY`）翻译为容器的横向滚动。
 *
 * 顶部会话标签栏、编辑器标签栏这类「单行横向排布」的容器溢出后只会出现横向滚动条，
 * 但普通鼠标滚轮只产生 `deltaY`，用户滚不动横向内容。这里在容器上挂一个非 passive 的
 * `wheel` 监听，把纵向增量加到 `scrollLeft` 上。
 *
 * 三种情况放行原生行为，避免抢走滚动：
 * - 容器没有横向溢出（`scrollWidth <= clientWidth`）：没有可搬运的横向空间。
 * - 触控板横向滑动（`|deltaX| >= |deltaY|`）：浏览器已原生支持，不该二次搬运。
 * - `deltaY` 为 0：无纵向增量。
 *
 * 双轴容器（`overflow: auto`，例如端口表 / 会话终端列表）另有 `respectVerticalScroll`：
 * 纵向还能滚时让位给原生纵向滚动，只有纵向滚到头才把增量搬去横向 —— 否则列表会「只能
 * 横着滚、竖着滚不动」。
 *
 * 返回的 `attachRef` 是 callback ref 而不是 `useEffect + useRef`，因为容器会随路由 /
 * 空态条件卸载重挂。callback ref 在每次挂载 / 卸载时都精确地挂上、摘掉监听，不必把
 * 「元素是否还在」编码进依赖数组。`ref` 同时指回同一个元素，供调用方读取 `scrollLeft`、
 * `clientWidth` 等度量。
 */
import { useCallback, useRef, type RefObject } from 'react';

/** 行模式下一行折算的像素高度（浏览器默认行高量级，用于把「行数」变成可见位移）。 */
const WHEEL_LINE_HEIGHT_PX = 16;

/**
 * 把滚轮增量折算成像素。
 *
 * `deltaMode` 为行（1）/ 页（2）时浏览器给的 `deltaY` 是「行数」「页数」而不是像素 ——
 * Firefox 的鼠标滚轮就是行模式（一格 ≈ 3 行），直接把它加到 `scrollLeft` 上只会挪 3px，
 * 用户看到的是「滚了但几乎没动」。页模式按一屏可视宽度折算。
 */
function resolveWheelPixels(event: WheelEvent, viewportWidth: number): number {
  if (event.deltaMode === 1) return event.deltaY * WHEEL_LINE_HEIGHT_PX;
  if (event.deltaMode === 2) return event.deltaY * viewportWidth;
  return event.deltaY;
}

export interface HorizontalWheelScrollOptions {
  /**
   * 双轴滚动容器（`overflow: auto`）专用：纵向**还有内容可滚**时放行原生纵向滚动，
   * 只有纵向已经无处可滚（`scrollHeight <= clientHeight`）才把纵向增量搬去横向。
   *
   * 单行横向条（`overflow-y: hidden` 的 tab 条）不要开启 —— 它们本来就没有纵向滚动
   * 空间，开了只是多一次度量。
   */
  readonly respectVerticalScroll?: boolean;
}

export interface HorizontalWheelScrollRefs<T extends HTMLElement> {
  /** 指向被接管的滚动容器，供调用方读取滚动度量。 */
  readonly ref: RefObject<T | null>;
  /** 挂到容器 `ref` 上；由它负责监听器的生命周期。 */
  readonly attachRef: (node: T | null) => void;
}

export function useHorizontalWheelScroll<T extends HTMLElement>(
  options: HorizontalWheelScrollOptions = {},
): HorizontalWheelScrollRefs<T> {
  // 布尔化后作为依赖：调用方传的是字面量对象，直接依赖对象会让每次渲染都重建监听器。
  const respectVerticalScroll = options.respectVerticalScroll === true;
  const elementRef = useRef<T | null>(null);
  /** 当前已挂上监听器对应的摘除动作；重挂 / 卸载时先执行它，避免重复绑定。 */
  const detachRef = useRef<(() => void) | null>(null);

  const attachRef = useCallback(
    (node: T | null) => {
      detachRef.current?.();
      detachRef.current = null;
      elementRef.current = node;

      if (!node) {
        return;
      }

      const handler = (event: WheelEvent) => {
        const element = elementRef.current;
        if (!element) {
          return;
        }

        if (element.scrollWidth <= element.clientWidth) {
          return;
        }

        // 双轴容器：纵向还有得滚就让给原生滚动，用户不会因为「横向溢出一点点」
        // 而失去纵向翻列表的能力。
        if (respectVerticalScroll && element.scrollHeight > element.clientHeight) {
          return;
        }

        if (event.deltaY === 0 || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) {
          return;
        }

        event.preventDefault();
        element.scrollLeft += resolveWheelPixels(event, element.clientWidth);
      };

      node.addEventListener('wheel', handler, { passive: false });
      detachRef.current = () => {
        node.removeEventListener('wheel', handler);
      };
    },
    [respectVerticalScroll],
  );

  return { ref: elementRef, attachRef };
}
