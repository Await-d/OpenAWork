import type { FileTreeNode } from '../../common/modal/WorkspacePickerModal.js';
import type { VisibleFileTreeEntry } from './file-tree-visible-order.js';

/**
 * 文件树的**选中模型**（VSCode Explorer 语义）。
 *
 * 全部是纯函数：输入「当前选中 + 这次点击/按键 + 可见序列」，输出「新的选中」。
 * 这样做的原因不是洁癖——选中逻辑同时被两套树（经典侧栏 `WorkspaceFileTreePanel`
 * 与 team 侧 `TeamSidebarWithFileTree`）使用，一旦写进组件就会分叉；而分叉的
 * 表现是「team 布局 Shift 选不中 / 键盘方向键位置不对」，且极难在人工点击里复现。
 */

export interface FileTreeSelectionState {
  selectedPaths: ReadonlySet<string>;
  /**
   * Shift 区间的锚点。
   *
   * 语义与 VSCode 一致：普通点击 / Ctrl 点击都会把锚点移到该行，Shift 点击
   * **不移动**锚点（否则连续 Shift 点击会退化成「只选最后两项」）。
   */
  anchorPath: string | null;
}

export const EMPTY_FILE_TREE_SELECTION: FileTreeSelectionState = {
  selectedPaths: new Set<string>(),
  anchorPath: null,
};

export interface FileTreeSelectionModifiers {
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
}

function isMultiSelectModifier(modifiers: FileTreeSelectionModifiers): boolean {
  return modifiers.metaKey === true || modifiers.ctrlKey === true;
}

/** 取闭区间 `[anchor, clicked]` 在可见序列上的下标范围（与点击顺序无关）。 */
function resolveRangeIndexes(
  visiblePaths: readonly string[],
  anchorPath: string,
  clickedPath: string,
): { start: number; end: number } | null {
  const anchorIndex = visiblePaths.indexOf(anchorPath);
  const clickedIndex = visiblePaths.indexOf(clickedPath);
  if (anchorIndex === -1 || clickedIndex === -1) return null;
  return {
    start: Math.min(anchorIndex, clickedIndex),
    end: Math.max(anchorIndex, clickedIndex),
  };
}

/**
 * 一次点击后的新选中态。
 *
 * - 无修饰键：单选，锚点移到该行
 * - Ctrl / ⌘：切换该行，锚点移到该行
 * - Shift：锚点到该行的区间**替换**选中（与 VSCode 一致，不累加），锚点不动
 * - Shift 但锚点缺失 / 不在可见序列里（折叠、刷新掉了）：退化为单选
 */
export function resolveFileTreeSelectionOnClick(input: {
  state: FileTreeSelectionState;
  clickedPath: string;
  modifiers: FileTreeSelectionModifiers;
  visiblePaths: readonly string[];
}): FileTreeSelectionState {
  const { state, clickedPath, modifiers, visiblePaths } = input;

  if (modifiers.shiftKey === true) {
    const anchorPath = state.anchorPath;
    if (anchorPath !== null) {
      const range = resolveRangeIndexes(visiblePaths, anchorPath, clickedPath);
      if (range) {
        return {
          selectedPaths: new Set(visiblePaths.slice(range.start, range.end + 1)),
          anchorPath,
        };
      }
    }
    return { selectedPaths: new Set([clickedPath]), anchorPath: clickedPath };
  }

  if (isMultiSelectModifier(modifiers)) {
    const next = new Set(state.selectedPaths);
    if (next.has(clickedPath)) next.delete(clickedPath);
    else next.add(clickedPath);
    return { selectedPaths: next, anchorPath: clickedPath };
  }

  return { selectedPaths: new Set([clickedPath]), anchorPath: clickedPath };
}

/** Ctrl/⌘+A：全选**当前可见**的条目（折叠目录的子项不在其中，与 VSCode 一致）。 */
export function selectAllVisibleFileTreeEntries(
  visiblePaths: readonly string[],
  anchorPath: string | null,
): FileTreeSelectionState {
  return {
    selectedPaths: new Set(visiblePaths),
    anchorPath: anchorPath ?? visiblePaths[0] ?? null,
  };
}

/**
 * 删除 / 刷新之后清理选中态。
 *
 * **只清理真的不存在的路径**：折叠目录的子项虽然不可见，但仍在树里，用户
 * 展开后应该还是选中状态（VSCode 行为）。因此判据是「树里还有没有这个节点」，
 * 不是「当前是否可见」。
 */
export function pruneFileTreeSelection(
  state: FileTreeSelectionState,
  existingPaths: ReadonlySet<string>,
): FileTreeSelectionState {
  let changed = false;
  const next = new Set<string>();
  for (const path of state.selectedPaths) {
    if (existingPaths.has(path)) next.add(path);
    else changed = true;
  }
  const anchorPath =
    state.anchorPath !== null && existingPaths.has(state.anchorPath) ? state.anchorPath : null;
  if (anchorPath !== state.anchorPath) changed = true;
  return changed ? { selectedPaths: next, anchorPath } : state;
}

export type FileTreeKeyAction =
  | { kind: 'none' }
  /** 移动焦点并（默认）把选中换成该行；`extend` 为真时按 Shift 区间扩展。 */
  | { kind: 'move'; path: string; extend: boolean }
  | { kind: 'toggle-expand'; path: string; expand: boolean }
  | { kind: 'open'; path: string; entryType: 'file' | 'directory' }
  | { kind: 'select-all' }
  | { kind: 'clear' }
  | { kind: 'delete' }
  | { kind: 'rename' };

const NO_ACTION: FileTreeKeyAction = { kind: 'none' };

/** PageUp / PageDown 的固定步长（见 resolveFileTreeKeyAction 里的说明）。 */
export const FILE_TREE_PAGE_STEP = 10;

/**
 * 按「刚刚被删掉 / 搬走的路径」裁剪选中集合。
 *
 * 与 {@link pruneFileTreeSelection} 的区别在于**数据来源**：那个函数要一份
 * 「树里还有哪些路径」的集合，而调用方（删除 / 移动）在 setState 之后同一 tick
 * 里拿到的 `nodes` 还是更新前的旧树 —— 用它判定会把刚删掉的路径继续留在选中
 * 集合里，表现为「侧栏显示选中 3 项，其中 2 个已经不存在」，再按 Delete 会报
 * 「目标路径不存在」。这里改从**操作结果**反推，不依赖树的新旧。
 *
 * 祖先被移除时其后代一并剔除：删除目录会带走整棵子树，而折叠状态下用户
 * 可能先选中过里面的文件。
 */
export function pruneFileTreeSelectionByRemovedPaths(
  state: FileTreeSelectionState,
  removedPaths: Iterable<string>,
): FileTreeSelectionState {
  const removed = new Set(removedPaths);
  if (removed.size === 0) return state;

  const isCovered = (path: string): boolean => {
    if (removed.has(path)) return true;
    // 逐级上溯父目录：`/a/b/c` 被删时，`/a` 与 `/a/b` 都要能命中。
    for (let index = path.length - 1; index > 0; index -= 1) {
      const char = path[index];
      if (char !== '/' && char !== '\\') continue;
      if (removed.has(path.slice(0, index))) return true;
    }
    return false;
  };

  let changed = false;
  const next = new Set<string>();
  for (const path of state.selectedPaths) {
    if (isCovered(path)) changed = true;
    else next.add(path);
  }
  const anchorPath =
    state.anchorPath !== null && isCovered(state.anchorPath) ? null : state.anchorPath;
  if (anchorPath !== state.anchorPath) changed = true;
  return changed ? { selectedPaths: next, anchorPath } : state;
}

/** 一次「路径搬家」（重命名 / 拖拽移动）。 */
export interface FileTreePathMove {
  oldPath: string;
  newPath: string;
}

/**
 * 让选中集合跟随被搬走的路径（VSCode 行为）。
 *
 * 为什么需要它：拖拽移动之后旧路径已不存在，如果只做「剔除」用户会看到选中
 * 集合整个清空——整理文件时想连续移动几项，每次都要重新框选一遍。
 *
 * 祖先被搬走时后代一起改前缀：移动目录会带走整棵子树，而折叠状态下用户可能
 * 先选中过里面的文件。
 */
export function remapFileTreeSelection(
  state: FileTreeSelectionState,
  moves: Iterable<FileTreePathMove>,
): FileTreeSelectionState {
  const list = [...moves];
  if (list.length === 0) return state;

  const remap = (path: string): string => {
    for (const move of list) {
      if (path === move.oldPath) return move.newPath;
      // 两种分隔符都认：网关在 Windows 上返回反斜杠路径。
      for (const separator of ['/', '\\']) {
        const prefix = `${move.oldPath}${separator}`;
        if (path.startsWith(prefix)) return `${move.newPath}${path.slice(move.oldPath.length)}`;
      }
    }
    return path;
  };

  let changed = false;
  const next = new Set<string>();
  for (const path of state.selectedPaths) {
    const mapped = remap(path);
    if (mapped !== path) changed = true;
    next.add(mapped);
  }
  const anchorPath = state.anchorPath === null ? null : remap(state.anchorPath);
  if (anchorPath !== state.anchorPath) changed = true;
  return changed ? { selectedPaths: next, anchorPath } : state;
}

export function resolveFileTreeKeyAction(input: {
  key: string;
  modifiers: FileTreeSelectionModifiers;
  focusedPath: string | null;
  entries: readonly VisibleFileTreeEntry[];
}): FileTreeKeyAction {
  const { key, modifiers, focusedPath, entries } = input;

  if (key === 'Escape') return { kind: 'clear' };
  if (key === 'Delete') return { kind: 'delete' };
  if (key === 'F2') return { kind: 'rename' };
  if ((modifiers.ctrlKey === true || modifiers.metaKey === true) && key.toLowerCase() === 'a') {
    return { kind: 'select-all' };
  }

  const focusedIndex =
    focusedPath === null ? -1 : entries.findIndex((entry) => entry.path === focusedPath);

  if (key === 'Enter') {
    if (focusedIndex === -1) return NO_ACTION;
    const focused = entries[focusedIndex];
    if (!focused) return NO_ACTION;
    return { kind: 'open', path: focused.path, entryType: focused.type };
  }

  if (key === 'ArrowDown' || key === 'ArrowUp') {
    const extend = modifiers.shiftKey === true;
    if (entries.length === 0) return NO_ACTION;
    if (focusedIndex === -1) {
      const first = entries[0];
      return first ? { kind: 'move', path: first.path, extend } : NO_ACTION;
    }
    const nextIndex = key === 'ArrowDown' ? focusedIndex + 1 : focusedIndex - 1;
    const next = entries[nextIndex];
    return next ? { kind: 'move', path: next.path, extend } : NO_ACTION;
  }

  if (key === 'ArrowRight') {
    if (focusedIndex === -1) return NO_ACTION;
    const focused = entries[focusedIndex];
    if (!focused || focused.type !== 'directory') return NO_ACTION;
    if (!focused.expanded) {
      return { kind: 'toggle-expand', path: focused.path, expand: true };
    }
    const next = entries[focusedIndex + 1];
    if (next && next.parentPath === focused.path) {
      return { kind: 'move', path: next.path, extend: modifiers.shiftKey === true };
    }
    return NO_ACTION;
  }

  if (key === 'ArrowLeft') {
    if (focusedIndex === -1) return NO_ACTION;
    const focused = entries[focusedIndex];
    if (!focused) return NO_ACTION;
    if (focused.type === 'directory' && focused.expanded) {
      return { kind: 'toggle-expand', path: focused.path, expand: false };
    }
    if (focused.parentPath !== null) {
      return { kind: 'move', path: focused.parentPath, extend: modifiers.shiftKey === true };
    }
    return NO_ACTION;
  }

  // Home / End：跳到首 / 末项。这里必须 preventDefault（调用方负责），否则
  // 浏览器会把这个键当成「滚动侧栏」，列表跟着跳一下再被选中修正，看着像抖动。
  if (key === 'Home' || key === 'End') {
    if (entries.length === 0) return NO_ACTION;
    const target = key === 'Home' ? entries[0] : entries[entries.length - 1];
    return target
      ? { kind: 'move', path: target.path, extend: modifiers.shiftKey === true }
      : NO_ACTION;
  }

  // PageUp / PageDown：按固定步长跳。VSCode 用「可视行数」，侧栏高度不固定，
  // 固定 10 项反而更可预期（也不会因为折叠状态变化而跳不同距离）。
  if (key === 'PageDown' || key === 'PageUp') {
    if (entries.length === 0) return NO_ACTION;
    const base = focusedIndex === -1 ? 0 : focusedIndex;
    const delta = key === 'PageDown' ? FILE_TREE_PAGE_STEP : -FILE_TREE_PAGE_STEP;
    const target = entries[Math.min(entries.length - 1, Math.max(0, base + delta))];
    return target
      ? { kind: 'move', path: target.path, extend: modifiers.shiftKey === true }
      : NO_ACTION;
  }

  // Type-ahead：输入可打印字符时跳到下一个以它开头的条目（不区分大小写）。
  // 只做单字符而不做多字符前缀累积：后者需要跨渲染的输入缓冲与超时复位，
  // 而这一条已经解决了「列表很长时用键盘定位」的核心诉求。
  if (
    key.length === 1 &&
    modifiers.ctrlKey !== true &&
    modifiers.metaKey !== true &&
    modifiers.altKey !== true
  ) {
    if (entries.length === 0) return NO_ACTION;
    const needle = key.toLowerCase();
    const start = focusedIndex === -1 ? 0 : focusedIndex + 1;
    for (let offset = 0; offset < entries.length; offset += 1) {
      const entry = entries[(start + offset) % entries.length];
      if (entry && entry.name.toLowerCase().startsWith(needle)) {
        return { kind: 'move', path: entry.path, extend: false };
      }
    }
    return NO_ACTION;
  }

  return NO_ACTION;
}

/** 在整棵树里查某个路径的类型（不受折叠影响——用于删除确认框的统计）。 */
export function findFileTreeEntryType(
  nodes: readonly FileTreeNode[],
  path: string,
): 'file' | 'directory' | null {
  for (const node of nodes) {
    if (node.path === path) return node.type;
    if (node.type === 'directory' && node.children) {
      const found = findFileTreeEntryType(node.children, path);
      if (found) return found;
    }
  }
  return null;
}

export interface FileTreeSelectionSummary {
  total: number;
  fileCount: number;
  directoryCount: number;
  /** 前若干个名字，用于确认框正文（不铺全量，避免确认框被长列表撑爆）。 */
  sampleNames: string[];
}

/**
 * 确认框用的选中摘要。
 *
 * 目录数量必须单独统计并提示：批量删一个目录 = 递归删掉它下面的全部内容，
 * 只说「删除 3 项」会让用户以为只删 3 个文件。
 */
export function summarizeFileTreeSelection(
  selectedPaths: ReadonlySet<string>,
  nodes: readonly FileTreeNode[],
  sampleLimit = 3,
): FileTreeSelectionSummary {
  let fileCount = 0;
  let directoryCount = 0;
  const sampleNames: string[] = [];
  for (const path of selectedPaths) {
    const entryType = findFileTreeEntryType(nodes, path);
    if (entryType === 'directory') directoryCount += 1;
    else fileCount += 1;
    if (sampleNames.length < sampleLimit) {
      // 同时认 `/` 与 `\`：网关在 Windows 上返回的是反斜杠路径。
      sampleNames.push(path.split(/[\\/]/).pop() ?? path);
    }
  }
  return { total: selectedPaths.size, fileCount, directoryCount, sampleNames };
}

/**
 * 右键菜单要作用于哪些路径。
 *
 * 通行语义（VSCode / Finder / 资源管理器一致）：右键落在**已选中的项**上时，
 * 动作作用于整个选中集合；落在**未选中的项**上时只作用于该项。
 *
 * 这个分支不能省：少判一侧就会变成「右键一个没选中的文件，删掉了另外 5 个」，
 * 而这种误删不可撤销。
 */
export function resolveFileTreeContextSelection(input: {
  targetPath: string;
  selectedPaths: ReadonlySet<string>;
}): string[] {
  const { targetPath, selectedPaths } = input;
  if (selectedPaths.size > 1 && selectedPaths.has(targetPath)) {
    return [...selectedPaths];
  }
  return [targetPath];
}
