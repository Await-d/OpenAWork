/**
 * `field-sizing: content` 能力探测（Chrome 123+ / Safari 26.2+ / Firefox 152+）。
 *
 * 支持时由 CSS 原生按内容撑高 textarea；此时 JS 必须跳过内联 `height` 写入——
 * 显式 `height` 会覆盖 `field-sizing`。不支持的引擎继续走 scrollHeight 量取。
 */
export function supportsFieldSizingContent(): boolean {
  return (
    typeof CSS !== 'undefined' &&
    typeof CSS.supports === 'function' &&
    CSS.supports('field-sizing', 'content')
  );
}
