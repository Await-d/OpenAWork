import React, { useState } from 'react';
import type { FileTreeNode } from '../../common/modal/WorkspacePickerModal.js';
import type { FileTreeSelectionBinding } from './FileTreeRow.js';
import type { FileTreeContextTarget } from './file-tree-types.js';
import {
  EMPTY_FILE_TREE_SELECTION,
  pruneFileTreeSelection,
  pruneFileTreeSelectionByRemovedPaths,
  remapFileTreeSelection,
  resolveFileTreeKeyAction,
  resolveFileTreeSelectionOnClick,
  selectAllVisibleFileTreeEntries,
  type FileTreePathMove,
  type FileTreeSelectionModifiers,
  type FileTreeSelectionState,
} from './file-tree-selection.js';
import { flattenVisibleFileTreeEntries } from './file-tree-visible-order.js';
import { fileTreeRowElementId } from './file-tree-path.js';

/**
 * 文件树的多选 / 键盘 / 拖拽编排。
 *
 * 两套树（经典侧栏与 team 侧栏）共用这一个 hook —— 逻辑写进任一个 panel 都会
 * 分叉，而分叉的表现是「team 布局方向键走错行 / Shift 选不中」，人工点击极难
 * 复现。纯计算在 `file-tree-selection.ts`，这里只负责 state 与副作用接线。
 */

/** 目标目录是否可以接收这批拖拽项（不能拖进自己、也不能拖进自己的子树）。 */
export function canDropFileTreePathsIntoDirectory(input: {
  sourcePaths: ReadonlySet<string>;
  targetDirectoryPath: string;
}): boolean {
  const { sourcePaths, targetDirectoryPath } = input;
  if (sourcePaths.size === 0) return false;
  for (const sourcePath of sourcePaths) {
    if (sourcePath === targetDirectoryPath) return false;
    // 拖进自己的子树会把目录搬进它自己内部，文件系统层必然失败。
    if (targetDirectoryPath.startsWith(`${sourcePath}/`)) return false;
  }
  return true;
}

export interface UseFileTreeSelectionOptions {
  nodes: FileTreeNode[];
  expandedDirs: Set<string>;
  filter: string;
  /** 是否允许变更类操作（删除 / 重命名 / 移动）。只读宿主传 false。 */
  allowMutations: boolean;
  onToggleDir: (path: string) => void;
  onOpenFile: (path: string) => void;
  onOpenContextMenu: (target: FileTreeContextTarget) => void;
  /** 请求删除（panel 负责二次确认与实际请求）。 */
  onRequestDelete: (paths: string[]) => void;
  /** 请求重命名（单选时按 F2）。 */
  onRequestRename: (path: string) => void;
  /** 请求移动到目录（拖拽落点）。 */
  onRequestMove: (paths: string[], targetDirectoryPath: string) => void;
}

export interface UseFileTreeSelectionResult {
  binding: FileTreeSelectionBinding;
  selectedPaths: ReadonlySet<string>;
  focusedPath: string | null;
  clearSelection: () => void;
  /** 批量操作完成后把已消失的路径从选中集合里剔掉。 */
  /**
   * 裁剪选中集合。
   *
   * 传 `removedPaths` 时按「刚被删 / 搬走的路径」剔除（不依赖树的新旧）；
   * 不传时按当前树里还剩什么剔除（适合外部刷新后的对账）。
   */
  pruneSelection: (removedPaths?: Iterable<string>) => void;
  /**
   * 让选中集合跟随被搬走的路径（拖拽移动 / 重命名后调用）。
   *
   * 与 `pruneSelection` 的差别是「跟着走」而不是「剔掉」：整理文件时经常
   * 需要连续移动几项，如果每次移动完选中就清空，用户得重新框选一遍。
   */
  remapSelection: (moves: Iterable<FileTreePathMove>) => void;
  containerProps: {
    tabIndex: number;
    onKeyDown: (event: React.KeyboardEvent<HTMLElement>) => void;
    'aria-activedescendant': string | undefined;
  };
}

export function useFileTreeSelection(
  options: UseFileTreeSelectionOptions,
): UseFileTreeSelectionResult {
  const {
    nodes,
    expandedDirs,
    filter,
    allowMutations,
    onToggleDir,
    onOpenFile,
    onOpenContextMenu,
    onRequestDelete,
    onRequestRename,
    onRequestMove,
  } = options;

  const [selection, setSelection] = useState<FileTreeSelectionState>(EMPTY_FILE_TREE_SELECTION);
  const [focusedPath, setFocusedPath] = useState<string | null>(null);
  const [draggingPaths, setDraggingPaths] = useState<ReadonlySet<string>>(new Set<string>());
  const [dropTargetPath, setDropTargetPath] = useState<string | null>(null);

  // 不做手写 useMemo：React Compiler 会对该调用按输入自动缓存，手写反而会
  // 让它报「Existing memoization could not be preserved」并放弃优化整个组件。
  const visibleEntries = flattenVisibleFileTreeEntries({ nodes, expandedDirs, filter });
  const visiblePaths = visibleEntries.map((entry) => entry.path);
  const visiblePathSet = new Set(visiblePaths);

  const clearSelection = () => {
    setSelection(EMPTY_FILE_TREE_SELECTION);
    setFocusedPath(null);
  };

  const remapSelection = (moves: Iterable<FileTreePathMove>) => {
    const list = [...moves];
    if (list.length === 0) return;
    setSelection((current) => remapFileTreeSelection(current, list));
    setFocusedPath((current) => {
      if (current === null) return current;
      for (const move of list) {
        if (current === move.oldPath) return move.newPath;
        if (current.startsWith(`${move.oldPath}/`)) {
          return `${move.newPath}${current.slice(move.oldPath.length)}`;
        }
      }
      return current;
    });
  };

  const pruneSelection = (removedPaths?: Iterable<string>) => {
    if (removedPaths !== undefined) {
      setSelection((current) => pruneFileTreeSelectionByRemovedPaths(current, removedPaths));
      setFocusedPath((current) => {
        if (current === null) return current;
        for (const removed of removedPaths) {
          if (current === removed || current.startsWith(`${removed}/`)) return null;
          if (current.startsWith(`${removed}\\`)) return null;
        }
        return current;
      });
      return;
    }
    const existing = new Set<string>();
    const collect = (list: readonly FileTreeNode[]) => {
      for (const node of list) {
        existing.add(node.path);
        if (node.children) collect(node.children);
      }
    };
    collect(nodes);
    setSelection((previous) => pruneFileTreeSelection(previous, existing));
    setFocusedPath((previous) => (previous !== null && existing.has(previous) ? previous : null));
  };

  const handleSelect = (path: string, modifiers: FileTreeSelectionModifiers) => {
    setSelection((previous) =>
      resolveFileTreeSelectionOnClick({
        state: previous,
        clickedPath: path,
        modifiers,
        visiblePaths,
      }),
    );
    setFocusedPath(path);
  };

  const handleActivate = (path: string, entryType: 'file' | 'directory') => {
    if (entryType === 'directory') {
      onToggleDir(path);
      return;
    }
    onOpenFile(path);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    const action = resolveFileTreeKeyAction({
      key: event.key,
      modifiers: {
        metaKey: event.metaKey,
        ctrlKey: event.ctrlKey,
        shiftKey: event.shiftKey,
        altKey: event.altKey,
      },
      focusedPath,
      entries: visibleEntries,
    });

    if (action.kind === 'none') return;
    // 命中已知快捷键才阻止默认：方向键会滚动容器、Ctrl+A 会选中整页文本，
    // 未识别的键必须放行（例如 Ctrl+C 仍要能复制焦点里的文本）。
    event.preventDefault();

    switch (action.kind) {
      case 'clear':
        clearSelection();
        return;
      case 'select-all':
        setSelection(selectAllVisibleFileTreeEntries(visiblePaths, selection.anchorPath));
        return;
      case 'move':
        setFocusedPath(action.path);
        if (action.extend) {
          setSelection((previous) =>
            resolveFileTreeSelectionOnClick({
              state: previous,
              clickedPath: action.path,
              modifiers: { shiftKey: true },
              visiblePaths,
            }),
          );
        } else {
          setSelection({ selectedPaths: new Set([action.path]), anchorPath: action.path });
        }
        return;
      case 'toggle-expand':
        onToggleDir(action.path);
        setFocusedPath(action.path);
        return;
      case 'open':
        handleActivate(action.path, action.entryType);
        return;
      case 'delete': {
        if (!allowMutations) return;
        // 选中为空时退化为「删焦点行」：pruneSelection 可能清空了选中集合却
        // 留下了 focusedPath，此时按 Delete 什么都不发生，用户会以为快捷键失效。
        const targets =
          selection.selectedPaths.size > 0
            ? [...selection.selectedPaths]
            : focusedPath !== null
              ? [focusedPath]
              : [];
        if (targets.length === 0) return;
        onRequestDelete(targets);
        return;
      }
      case 'rename': {
        if (!allowMutations) return;
        const target = focusedPath ?? [...selection.selectedPaths][0] ?? null;
        if (target === null) return;
        onRequestRename(target);
        return;
      }
      default:
        return;
    }
  };

  const binding: FileTreeSelectionBinding = {
    selectedPaths: selection.selectedPaths,
    focusedPath,
    draggingPaths,
    dropTargetPath,
    onSelect: handleSelect,
    onActivate: handleActivate,
    onContextMenuOpen: onOpenContextMenu,
    onDragStartPaths: (paths) => {
      setDraggingPaths(paths);
      setDropTargetPath(null);
    },
    onDragHoverDirectory: (path) => setDropTargetPath(path),
    onDropIntoDirectory: (targetDirectoryPath) => {
      const sources = draggingPaths;
      setDraggingPaths(new Set<string>());
      setDropTargetPath(null);
      if (!allowMutations) return;
      if (!canDropFileTreePathsIntoDirectory({ sourcePaths: sources, targetDirectoryPath })) {
        return;
      }
      onRequestMove([...sources], targetDirectoryPath);
    },
    onDragEnd: () => {
      setDraggingPaths(new Set<string>());
      setDropTargetPath(null);
    },
    canDropIntoDirectory: (targetDirectoryPath) =>
      allowMutations &&
      canDropFileTreePathsIntoDirectory({ sourcePaths: draggingPaths, targetDirectoryPath }),
  };

  return {
    binding,
    selectedPaths: selection.selectedPaths,
    focusedPath,
    clearSelection,
    pruneSelection,
    remapSelection,
    containerProps: {
      tabIndex: 0,
      onKeyDown: handleKeyDown,
      // 只在焦点行**当前可见**时才指向它：折叠目录或过滤之后该行已不在 DOM 里，
      // 悬空的 aria-activedescendant 等于没有（屏幕阅读器读不到活动项）。
      'aria-activedescendant':
        focusedPath !== null && visiblePathSet.has(focusedPath)
          ? fileTreeRowElementId(focusedPath)
          : undefined,
    },
  };
}
