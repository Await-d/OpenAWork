import type { FileTreeNode } from '../../common/modal/WorkspacePickerModal.js';

/**
 * 文件树的**可见顺序**定义。
 *
 * 为什么单独抽出来：Shift 区间选择与键盘上下移动都依赖「第 N 个可见节点是谁」，
 * 而排序与过滤原先写在 `FileTreeView` 的渲染体里。两处各写一份必然漂移——
 * 漂移的后果是「Shift 选中的区间与眼睛看到的顺序不一致」，且只在特定名称
 * （大小写 / 数字 / 中文）下复现，极难排查。因此渲染与选择**共用本模块**。
 */

/** 目录在前，同类按名称升序（`zh-CN` + 数字感知：`a2` 排在 `a10` 之前）。 */
export function sortFileTreeNodes(nodes: readonly FileTreeNode[]): FileTreeNode[] {
  return nodes.toSorted((a, b) => {
    if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
    return a.name.localeCompare(b.name, 'zh-CN', { numeric: true });
  });
}

function hasMatchingDescendant(nodes: readonly FileTreeNode[], lowerFilter: string): boolean {
  for (const node of nodes) {
    if (node.name.toLowerCase().includes(lowerFilter)) return true;
    if (node.type === 'directory' && node.children) {
      if (hasMatchingDescendant(node.children, lowerFilter)) return true;
    }
  }
  return false;
}

/**
 * 过滤规则：名称命中，或（目录）有任一后代命中——父目录保留以便看到匹配项。
 *
 * **逐层过滤**：递归时每层都调用本函数，因此匹配目录下的非匹配子项也会被滤掉，
 * 与「只显示命中项」的预期一致。
 */
export function filterFileTreeNodes(
  nodes: readonly FileTreeNode[],
  filter: string,
): FileTreeNode[] {
  const trimmed = filter.trim();
  if (!trimmed) return [...nodes];
  const lowerFilter = trimmed.toLowerCase();
  return nodes.filter((node) => {
    if (node.name.toLowerCase().includes(lowerFilter)) return true;
    if (node.type === 'directory' && node.children) {
      return hasMatchingDescendant(node.children, lowerFilter);
    }
    return false;
  });
}

/** 一个在屏幕上真实可见的条目（折叠目录的子项不在其中）。 */
export interface VisibleFileTreeEntry {
  path: string;
  name: string;
  type: 'file' | 'directory';
  /** 父目录路径；顶层为 `null`。用于 ← 键回到父目录。 */
  parentPath: string | null;
  depth: number;
  /** 目录是否已展开（决定 → 键是「展开」还是「进入第一个子项」）。 */
  expanded: boolean;
}

/**
 * 按渲染顺序展开成线性序列。
 *
 * 顺序与 `FileTreeView` 的渲染逐条对应（同一个 `sortFileTreeNodes` +
 * `filterFileTreeNodes`），因此 `visiblePaths` 的下标区间就是用户看到的区间。
 */
export function flattenVisibleFileTreeEntries(input: {
  nodes: readonly FileTreeNode[];
  expandedDirs: ReadonlySet<string>;
  filter?: string;
  parentPath?: string | null;
  depth?: number;
}): VisibleFileTreeEntry[] {
  const filter = input.filter ?? '';
  const parentPath = input.parentPath ?? null;
  const depth = input.depth ?? 0;
  const result: VisibleFileTreeEntry[] = [];

  const ordered = filterFileTreeNodes(sortFileTreeNodes(input.nodes), filter);
  for (const node of ordered) {
    const expanded = node.type === 'directory' && input.expandedDirs.has(node.path);
    result.push({
      path: node.path,
      name: node.name,
      type: node.type,
      parentPath,
      depth,
      expanded,
    });
    if (expanded && node.children && node.children.length > 0) {
      result.push(
        ...flattenVisibleFileTreeEntries({
          nodes: node.children,
          expandedDirs: input.expandedDirs,
          filter,
          parentPath: node.path,
          depth: depth + 1,
        }),
      );
    }
  }

  return result;
}
