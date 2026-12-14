import React, { useEffect, useRef } from 'react';
import { FileTypeIcon, FolderTypeIcon } from '@openAwork/shared-ui';
import type { FileTreeNode } from '../../common/modal/WorkspacePickerModal.js';
import type { FileTreeContextTarget } from './file-tree-types.js';
import { fileTreeRowElementId, getParentDirectory } from './file-tree-path.js';
import type { FileTreeSelectionModifiers } from './file-tree-selection.js';

/**
 * 文件树的行渲染（VSCode Explorer 交互）。
 *
 * 从 `SidebarHelpers.FileTreeView` 抽出来的原因：多选 / 双击 / 拖拽 / 焦点四件事
 * 让单行渲染从 ~90 行涨到 ~200 行，塞在 `FileTreeView` 里会同时越过
 * 「单块 >80 行」与「组件 3 层以上嵌套」两条拆分线。
 *
 * **交互语义（与 VSCode 一致）**：
 * - 单击 = 选中（带 Ctrl/⌘/Shift 时按选中模型处理），**不**展开、**不**打开
 * - 双击 = 目录展开/折叠、文件打开
 * - 点左侧 chevron = 只展开/折叠（不改变选中）
 * - 右键 = 先确保该行在选中集合内（否则单选它），再弹菜单
 * - 拖拽 = 把当前选中项拖到目录行上
 */

export interface FileTreeSelectionBinding {
  selectedPaths: ReadonlySet<string>;
  focusedPath: string | null;
  /** 正在被拖拽的路径集合（拖拽源高亮用）。 */
  draggingPaths: ReadonlySet<string>;
  /** 当前悬停的目录路径（拖拽目标高亮用）。 */
  dropTargetPath: string | null;
  onSelect: (path: string, modifiers: FileTreeSelectionModifiers) => void;
  onActivate: (path: string, entryType: 'file' | 'directory') => void;
  onContextMenuOpen: (target: FileTreeContextTarget) => void;
  onDragStartPaths: (paths: ReadonlySet<string>) => void;
  onDragHoverDirectory: (path: string | null) => void;
  onDropIntoDirectory: (targetDirectoryPath: string) => void;
  onDragEnd: () => void;
  /**
   * 该目录能否接收当前拖拽项。
   *
   * 必须在这里也判一次，而不只在 drop 时判：拖到自己 / 自己的子目录时如果
   * 仍然显示虚线高亮与 move 光标，用户会以为「松手就会成功」，松手后静默
   * 无事发生，读起来就是功能坏了。
   */
  canDropIntoDirectory: (targetDirectoryPath: string) => boolean;
}

const INDENT_PX = 16;

/**
 * 拖拽悬停多久后自动展开折叠目录（VSCode 的默认手感是 500ms 左右）。
 *
 * 太短会让「拖过一排折叠目录」时一路展开，太长则用户以为放不进去而松手。
 */
const DRAG_EXPAND_DELAY_MS = 550;

function highlightMatch(text: string, query: string): React.ReactNode {
  if (!query.trim()) return text;
  const lowerText = text.toLowerCase();
  const lowerQuery = query.toLowerCase();
  const index = lowerText.indexOf(lowerQuery);
  if (index === -1) return text;

  return (
    <>
      {text.slice(0, index)}
      <span
        style={{
          background: 'color-mix(in oklch, var(--accent) 25%, transparent)',
          borderRadius: 2,
        }}
      >
        {text.slice(index, index + query.length)}
      </span>
      {text.slice(index + query.length)}
    </>
  );
}

export interface FileTreeRowProps {
  node: FileTreeNode;
  depth: number;
  expanded: boolean;
  filter: string;
  highlightedPath?: string | null;
  activeFilePath?: string | null;
  selection?: FileTreeSelectionBinding | undefined;
  onToggleDir: (path: string) => void;
  onOpenFile?: ((path: string) => void) | undefined;
  onNodeContextMenu?: ((target: FileTreeContextTarget) => void) | undefined;
}

export function FileTreeRow({
  node,
  depth,
  expanded,
  filter,
  highlightedPath,
  activeFilePath,
  selection,
  onToggleDir,
  onOpenFile,
  onNodeContextMenu,
}: FileTreeRowProps) {
  const isDir = node.type === 'directory';
  const isHighlighted = highlightedPath === node.path;
  const isActive = activeFilePath === node.path;
  const isSelected = selection?.selectedPaths.has(node.path) === true;
  const isFocused = selection?.focusedPath === node.path;
  const isDragging = selection?.draggingPaths.has(node.path) === true;
  const isDropTarget = isDir && selection?.dropTargetPath === node.path;

  const childCount = isDir && node.children ? node.children.length : 0;

  // 拖拽悬停自动展开的定时器。用 ref 而不是 state：它只影响「要不要触发一次
  // onToggleDir」，触发与否不需要重渲染，放进 state 反而会让每个 dragover 都重画。
  const dragExpandTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearDragExpandTimer = () => {
    if (dragExpandTimerRef.current !== null) {
      clearTimeout(dragExpandTimerRef.current);
      dragExpandTimerRef.current = null;
    }
  };

  // 卸载时清掉：拖拽中途切会话 / 关侧栏，残留的 timer 会对着已卸载的节点调
  // onToggleDir，表现为「切回来时某个目录莫名其妙是展开的」。
  useEffect(() => clearDragExpandTimer, []);

  const openContextMenu = (event: React.MouseEvent<HTMLElement>) => {
    event.preventDefault();
    if (selection && !isSelected) {
      // VSCode 行为：在未选中的行上右键，先把它变成唯一选中项。
      selection.onSelect(node.path, {});
    }
    const target: FileTreeContextTarget = {
      path: node.path,
      name: node.name,
      type: node.type,
      directoryPath: isDir ? node.path : getParentDirectory(node.path),
      x: event.clientX,
      y: event.clientY,
    };
    if (selection) selection.onContextMenuOpen(target);
    else onNodeContextMenu?.(target);
  };

  const handleClick = (event: React.MouseEvent<HTMLElement>) => {
    if (selection) {
      selection.onSelect(node.path, {
        metaKey: event.metaKey,
        ctrlKey: event.ctrlKey,
        shiftKey: event.shiftKey,
      });
      return;
    }
    // 未接选中模型时保持旧行为（单击即打开 / 展开），供尚未迁移的宿主使用。
    if (isDir) onToggleDir(node.path);
    else onOpenFile?.(node.path);
  };

  const handleDoubleClick = () => {
    if (isDir) {
      onToggleDir(node.path);
      return;
    }
    onOpenFile?.(node.path);
  };

  const background = isSelected
    ? 'color-mix(in oklch, var(--accent) 14%, transparent)'
    : isActive
      ? 'color-mix(in oklch, var(--accent) 12%, var(--bg-overlay))'
      : isHighlighted
        ? 'color-mix(in oklch, var(--accent) 10%, transparent)'
        : expanded && isDir
          ? 'color-mix(in oklch, var(--accent) 4%, transparent)'
          : 'transparent';

  const outline = isDropTarget
    ? '2px dashed var(--accent)'
    : isFocused
      ? '2px solid var(--accent)'
      : isActive
        ? '1px solid color-mix(in oklch, var(--accent) 30%, var(--border-default))'
        : '1px solid transparent';

  return (
    <div
      id={fileTreeRowElementId(node.path)}
      role="treeitem"
      aria-expanded={isDir ? expanded : undefined}
      aria-selected={isSelected}
      data-tree-path={node.path}
      data-tree-type={node.type}
      data-selected={isSelected ? 'true' : undefined}
      data-focused={isFocused ? 'true' : undefined}
      data-dragging={isDragging ? 'true' : undefined}
      data-drop-target={isDropTarget ? 'true' : undefined}
      style={{ opacity: isDragging ? 0.45 : 1 }}
    >
      <div
        role="presentation"
        className={`file-tree-node ${isDir ? 'file-tree-dir' : 'file-tree-file'}`}
        data-highlighted={isHighlighted ? 'true' : undefined}
        data-active={isActive ? 'true' : undefined}
        data-expanded={isDir ? (expanded ? 'true' : undefined) : undefined}
        onClick={handleClick}
        onDoubleClick={handleDoubleClick}
        onContextMenu={openContextMenu}
        draggable={selection !== undefined}
        onDragStart={(event) => {
          if (!selection) return;
          const paths = isSelected ? selection.selectedPaths : new Set([node.path]);
          selection.onDragStartPaths(paths);
          // 必须写入数据：Firefox / 部分 Chromium 版本不设置就不触发 drag。
          event.dataTransfer.setData('text/plain', node.path);
          event.dataTransfer.effectAllowed = 'move';
        }}
        onDragEnd={() => {
          clearDragExpandTimer();
          selection?.onDragEnd();
        }}
        onDragOver={(event) => {
          if (!selection || !isDir) return;
          if (selection.draggingPaths.size === 0) return;
          // 不可接收时明确拒绝：不 preventDefault（浏览器会显示禁止光标），
          // 也不点亮虚线，否则用户以为能放。
          if (!selection.canDropIntoDirectory(node.path)) {
            event.dataTransfer.dropEffect = 'none';
            if (selection.dropTargetPath === node.path) selection.onDragHoverDirectory(null);
            return;
          }
          event.preventDefault();
          event.dataTransfer.dropEffect = 'move';
          selection.onDragHoverDirectory(node.path);
          // 悬停在折叠目录上停留一会儿就展开，省掉「先松手、再点箭头、再拖一次」。
          // dragover 是高频事件，只在没有待触发定时器时创建。
          if (!expanded && dragExpandTimerRef.current === null) {
            dragExpandTimerRef.current = setTimeout(() => {
              dragExpandTimerRef.current = null;
              onToggleDir(node.path);
            }, DRAG_EXPAND_DELAY_MS);
          }
        }}
        onDragLeave={(event) => {
          if (!selection || !isDir) return;
          clearDragExpandTimer();
          // dragleave 在指针移入**子元素**时同样触发（冒泡），而这一行内部有
          // chevron / 图标 / 文本三层子节点。不判 relatedTarget 的话，指针一挪到
          // 图标上就会先亮再灭，高亮持续抖动。
          const nextTarget = event.relatedTarget;
          if (nextTarget instanceof Node && event.currentTarget.contains(nextTarget)) return;
          if (selection.dropTargetPath === node.path) selection.onDragHoverDirectory(null);
        }}
        onDrop={(event) => {
          if (!selection || !isDir) return;
          clearDragExpandTimer();
          event.preventDefault();
          selection.onDropIntoDirectory(node.path);
        }}
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 4,
          width: '100%',
          padding: isDir
            ? `3px 8px 3px ${8 + depth * INDENT_PX}px`
            : `2px 8px 2px ${8 + depth * INDENT_PX}px`,
          borderRadius: 5,
          border: 'none',
          outline,
          outlineOffset: -2,
          background,
          cursor: onOpenFile || selection ? 'pointer' : 'default',
          fontSize: 12,
          fontWeight: isDir ? (expanded ? 500 : 400) : isActive ? 500 : 400,
          color: isSelected || isActive || expanded ? 'var(--fg-strong)' : 'var(--fg-default)',
          textAlign: 'left',
          transition: 'background 80ms ease, outline-color 80ms ease',
          userSelect: 'none',
        }}
      >
        {isDir ? (
          <button
            type="button"
            aria-label={expanded ? `折叠 ${node.name}` : `展开 ${node.name}`}
            tabIndex={-1}
            onClick={(event) => {
              // 阻止冒泡：点箭头只展开/折叠，不改变选中（VSCode 行为）。
              event.stopPropagation();
              onToggleDir(node.path);
            }}
            // 双击箭头会被行级 onDoubleClick 再折叠一次（净效果「双击没反应」）。
            onDoubleClick={(event) => event.stopPropagation()}
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: 12,
              height: 12,
              padding: 0,
              border: 'none',
              background: 'transparent',
              color: 'inherit',
              cursor: 'pointer',
              flexShrink: 0,
            }}
          >
            <svg
              width="9"
              height="9"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
              style={{
                transform: expanded ? 'rotate(90deg)' : 'none',
                transition: 'transform 120ms cubic-bezier(.4,0,.2,1)',
                opacity: 0.7,
              }}
            >
              <polyline points="9 18 15 12 9 6" />
            </svg>
          </button>
        ) : (
          // 与目录箭头同宽的空位，保证图标纵向对齐。
          <span style={{ width: 12, flexShrink: 0 }} />
        )}

        {isDir ? (
          <FolderTypeIcon open={expanded} size={15} name={node.name} />
        ) : (
          <FileTypeIcon path={node.path} size={15} />
        )}

        <span
          style={{
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            flex: 1,
          }}
        >
          {filter ? highlightMatch(node.name, filter) : node.name}
        </span>

        {node.trailing}

        {isDir && !expanded && childCount > 0 && (
          <span
            style={{
              fontSize: 9,
              fontWeight: 600,
              color: 'var(--text-4)',
              background: 'color-mix(in oklch, var(--text-4) 10%, transparent)',
              borderRadius: 6,
              padding: '0 4px',
              lineHeight: '14px',
              flexShrink: 0,
            }}
          >
            {childCount}
          </span>
        )}
      </div>
    </div>
  );
}
