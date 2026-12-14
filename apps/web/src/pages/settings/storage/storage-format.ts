/**
 * 字节数的展示格式。
 *
 * 单独成文件而不是留在组件里，是因为「阈值」这件事有测试价值：`>100` 之后舍弃小数、
 * `0` 显示 `0 B`、超出 TB 也继续按 TB 计（宁可显示 1024 TB 也不要显示 `undefined`）。
 * 这些边界在 UI 里靠肉眼是看不出来的。
 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** exponent;
  return `${value >= 100 || exponent === 0 ? Math.round(value) : value.toFixed(1)} ${units[exponent]}`;
}
