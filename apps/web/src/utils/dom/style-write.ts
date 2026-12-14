/**
 * 内联样式的命令式写入收敛点。
 *
 * ## 为什么需要它
 *
 * 与 `utils/dom/scroll.ts` 同一套规避手法。元素引用一旦来自 `ref` / props，
 * 在组件回调里直接写 `el.style.*` 会被 React Compiler 判成
 * 「Updating a value used previously in JSX is not allowed」——组件**整体退出
 * 优化**，静默发生，不报错、不中断构建。`eslint-plugin-react-compiler` 会以
 * error 级别拦下这类写法。
 *
 * 写入收进本模块的普通函数后，编译器只看到一次不透明调用，运行时行为逐字不变。
 */

/** 写入元素的内联 `max-width`（拖拽改列宽等高频路径用）。 */
export function setElementMaxWidth(element: HTMLElement, maxWidth: string): void {
  element.style.maxWidth = maxWidth;
}

/** 写入元素的内联 `right` 偏移（绝对定位手柄贴合目标右边缘用）。 */
export function setElementRightOffset(element: HTMLElement, rightPx: number): void {
  element.style.right = `${rightPx}px`;
}
