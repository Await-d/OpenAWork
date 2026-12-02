/**
 * 文件树路径工具。
 *
 * `getParentDirectory` 原先只存在于 `SidebarHelpers.tsx`（右键菜单的
 * `directoryPath` 用它）。行渲染与拖拽目标判定也要用同一份，抽出来共用——
 * 两份实现漂移会让「在 A 文件上右键新建」建到隔壁目录。
 */

export function getParentDirectory(path: string): string {
  if (path === '/') return '/';

  const lastSlashIndex = path.lastIndexOf('/');
  if (lastSlashIndex <= 0) return '/';

  return path.slice(0, lastSlashIndex);
}

/** 取末段名字（同时认 `/` 与 `\`：网关在 Windows 上返回反斜杠路径）。 */
export function getEntryName(path: string): string {
  const segments = path.split(/[\\/]/);
  return segments[segments.length - 1] ?? path;
}

/**
 * 树行的 DOM id，供 `aria-activedescendant` 指过来。
 *
 * **必须两处共用同一函数**：hook 写 `aria-activedescendant`、`FileTreeRow` 写 `id`。
 * 两边各写一份模板字符串的话，改一处忘一处就会让活动项指向不存在的元素——
 * 屏幕阅读器静默失效，而视觉上完全正常，几乎不可能被发现。
 */
export function fileTreeRowElementId(path: string): string {
  return `file-tree-item-${encodeURIComponent(path)}`;
}
