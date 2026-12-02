import React from 'react';
import type { FileTreeNode } from '../../common/modal/WorkspacePickerModal.js';
import { FileTreeRow, type FileTreeSelectionBinding } from './FileTreeRow.js';
import type { FileTreeContextTarget } from './file-tree-types.js';
import { filterFileTreeNodes, sortFileTreeNodes } from './file-tree-visible-order.js';

/**
 * 文件树渲染（递归）。
 *
 * 与改造前相比只有两点变化：
 * 1. 排序 / 过滤改走 `file-tree-visible-order.ts`——选中模型的 Shift 区间与键盘
 *    导航依赖**完全相同的**顺序，两处各写一份会让「Shift 选中的区间与看到的顺序
 *    不一致」，且只在特定名称（大小写 / 数字 / 中文）下复现。
 * 2. 行渲染交给 `FileTreeRow`，多选 / 双击 / 拖拽 / 焦点都在那里。
 *
 * 未传 `selection` 时行为与改造前**逐字一致**（单击即展开或打开），因此尚未迁移
 * 的宿主（如果有）不会因为这次改造而改变手感。
 */

export interface FileTreeViewProps {
  nodes: FileTreeNode[];
  expandedDirs: Set<string>;
  onToggleDir: (path: string) => void;
  onOpenFile?: (path: string) => void;
  onNodeContextMenu?: (target: FileTreeContextTarget) => void;
  depth?: number;
  filter?: string;
  highlightedPath?: string | null;
  /** Path of the currently active/open file in the editor — shows selected state. */
  activeFilePath?: string | null;
  /** 多选 / 键盘 / 拖拽的绑定。缺省时退化为旧行为。 */
  selection?: FileTreeSelectionBinding | undefined;
}

const INDENT_PX = 16;
const GUIDE_OFFSET = 12; // offset from left edge where guide line starts

export function FileTreeView({
  nodes,
  expandedDirs,
  onToggleDir,
  onOpenFile,
  onNodeContextMenu,
  depth = 0,
  filter = '',
  highlightedPath,
  activeFilePath,
  selection,
}: FileTreeViewProps) {
  const ordered = filterFileTreeNodes(sortFileTreeNodes(nodes), filter);

  return (
    <div
      className="file-tree-level"
      role={depth === 0 ? 'tree' : 'group'}
      aria-multiselectable={selection ? true : undefined}
      style={{ position: 'relative' }}
    >
      {/* Tree guide line for nested levels */}
      {depth > 0 && (
        <div
          aria-hidden="true"
          className="file-tree-guide-line"
          style={{
            position: 'absolute',
            left: GUIDE_OFFSET + (depth - 1) * INDENT_PX,
            top: 0,
            bottom: 0,
            width: 1,
            background: 'var(--border-subtle)',
            opacity: 0.6,
            pointerEvents: 'none',
          }}
        />
      )}

      {ordered.map((node) => {
        const isExpanded = expandedDirs.has(node.path);
        return (
          <React.Fragment key={node.path}>
            <FileTreeRow
              node={node}
              depth={depth}
              expanded={isExpanded}
              filter={filter}
              highlightedPath={highlightedPath}
              activeFilePath={activeFilePath}
              selection={selection}
              onToggleDir={onToggleDir}
              onOpenFile={onOpenFile}
              onNodeContextMenu={onNodeContextMenu}
            />
            {node.type === 'directory' && isExpanded && node.children && (
              <FileTreeView
                nodes={node.children}
                expandedDirs={expandedDirs}
                onToggleDir={onToggleDir}
                onOpenFile={onOpenFile}
                onNodeContextMenu={onNodeContextMenu}
                depth={depth + 1}
                filter={filter}
                highlightedPath={highlightedPath}
                activeFilePath={activeFilePath}
                selection={selection}
              />
            )}
          </React.Fragment>
        );
      })}
    </div>
  );
}
