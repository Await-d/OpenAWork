import { act, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FileTreeNode } from '../../common/modal/WorkspacePickerModal.js';
import { FileTreeRow, type FileTreeSelectionBinding } from './FileTreeRow.js';

/**
 * 拖拽悬停自动展开：拖着一个文件停在折叠目录上，550ms 后该目录自己展开，
 * 省掉「先松手、再点箭头、再拖一次」。
 *
 * 用假定时器而不是真等 550ms：真等会让用例在 CI 上变成随机慢测，而且
 * 「恰好 500ms 时是否展开」这类边界只能靠假定时器精确表达。
 */

const NODE: FileTreeNode = {
  path: '/ws/src',
  name: 'src',
  type: 'directory',
  children: [{ path: '/ws/src/a.ts', name: 'a.ts', type: 'file' }],
};

function createBinding(
  overrides: Partial<FileTreeSelectionBinding> = {},
): FileTreeSelectionBinding {
  return {
    selectedPaths: new Set<string>(),
    focusedPath: null,
    // 必须非空：空的 draggingPaths 表示「没有拖拽在进行」，dragover 会直接返回。
    draggingPaths: new Set(['/ws/moving.ts']),
    dropTargetPath: null,
    onSelect: vi.fn(),
    onActivate: vi.fn(),
    onContextMenuOpen: vi.fn(),
    onDragStartPaths: vi.fn(),
    onDragHoverDirectory: vi.fn(),
    onDropIntoDirectory: vi.fn(),
    onDragEnd: vi.fn(),
    canDropIntoDirectory: () => true,
    ...overrides,
  };
}

function renderRow(options: { expanded?: boolean; binding?: FileTreeSelectionBinding } = {}) {
  const onToggleDir = vi.fn();
  const binding = options.binding ?? createBinding();
  const { container } = render(
    <FileTreeRow
      node={NODE}
      depth={0}
      expanded={options.expanded ?? false}
      filter=""
      selection={binding}
      onToggleDir={onToggleDir}
    />,
  );
  const row = container.querySelector('[data-tree-path="/ws/src"] > div');
  if (!row) throw new Error('row not found');
  return { row: row as HTMLElement, onToggleDir, binding };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('FileTreeRow 拖拽悬停自动展开', () => {
  it('停在折叠目录上够久就展开', () => {
    const { row, onToggleDir } = renderRow();

    fireEvent.dragOver(row, { dataTransfer: { dropEffect: '' } });
    expect(onToggleDir).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(onToggleDir).toHaveBeenCalledWith('/ws/src');
  });

  it('中途离开则取消，不会在别处松手后突然展开', () => {
    const { row, onToggleDir } = renderRow();

    fireEvent.dragOver(row, { dataTransfer: { dropEffect: '' } });
    fireEvent.dragLeave(row, { relatedTarget: null });
    act(() => {
      vi.advanceTimersByTime(600);
    });

    expect(onToggleDir).not.toHaveBeenCalled();
  });

  it('已经展开的目录不再触发（否则会自己折叠回去）', () => {
    const { row, onToggleDir } = renderRow({ expanded: true });

    fireEvent.dragOver(row, { dataTransfer: { dropEffect: '' } });
    act(() => {
      vi.advanceTimersByTime(600);
    });

    expect(onToggleDir).not.toHaveBeenCalled();
  });

  it('落点不可接收时既不展开也不点亮', () => {
    // 拖到自己 / 自己的子目录：既不能放，也不该展开（展开后还是放不进去）。
    const binding = createBinding({ canDropIntoDirectory: () => false });
    const { row, onToggleDir } = renderRow({ binding });

    fireEvent.dragOver(row, { dataTransfer: { dropEffect: '' } });
    act(() => {
      vi.advanceTimersByTime(600);
    });

    expect(onToggleDir).not.toHaveBeenCalled();
  });

  it('拖拽结束后清掉定时器', () => {
    const { row, onToggleDir } = renderRow();

    fireEvent.dragOver(row, { dataTransfer: { dropEffect: '' } });
    fireEvent.dragEnd(row);
    act(() => {
      vi.advanceTimersByTime(600);
    });

    expect(onToggleDir).not.toHaveBeenCalled();
  });
});
