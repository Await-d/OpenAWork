import { describe, expect, it } from 'vitest';
import type { FileTreeNode } from '../../common/modal/WorkspacePickerModal.js';
import {
  EMPTY_FILE_TREE_SELECTION,
  pruneFileTreeSelection,
  resolveFileTreeContextSelection,
  remapFileTreeSelection,
  resolveFileTreeKeyAction,
  resolveFileTreeSelectionOnClick,
  selectAllVisibleFileTreeEntries,
  summarizeFileTreeSelection,
  type FileTreeSelectionState,
  pruneFileTreeSelectionByRemovedPaths,
} from './file-tree-selection.js';
import {
  filterFileTreeNodes,
  flattenVisibleFileTreeEntries,
  sortFileTreeNodes,
} from './file-tree-visible-order.js';

function file(path: string): FileTreeNode {
  return { path, name: path.slice(path.lastIndexOf('/') + 1), type: 'file' };
}

function dir(path: string, children: FileTreeNode[] = []): FileTreeNode {
  return { path, name: path.slice(path.lastIndexOf('/') + 1), type: 'directory', children };
}

/**
 * 固定夹具：
 *
 *   /ws
 *   ├── apps/            (展开)
 *   │   ├── web/         (折叠)
 *   │   │   └── main.ts
 *   │   └── a2.ts
 *   ├── docs/            (折叠)
 *   │   └── readme.md
 *   ├── a10.ts
 *   └── a2.ts
 */
const TREE: FileTreeNode[] = [
  dir('/ws/apps', [dir('/ws/apps/web', [file('/ws/apps/web/main.ts')]), file('/ws/apps/a2.ts')]),
  dir('/ws/docs', [file('/ws/docs/readme.md')]),
  file('/ws/a10.ts'),
  file('/ws/a2.ts'),
];

function visiblePathsOf(expandedDirs: string[], filter = ''): string[] {
  return flattenVisibleFileTreeEntries({
    nodes: TREE,
    expandedDirs: new Set(expandedDirs),
    filter,
  }).map((entry) => entry.path);
}

describe('文件树可见顺序', () => {
  it('目录在前、同类按名称升序且数字感知', () => {
    const sorted = sortFileTreeNodes([file('/ws/a10.ts'), file('/ws/a2.ts'), dir('/ws/apps')]);
    expect(sorted.map((node) => node.name)).toEqual(['apps', 'a2.ts', 'a10.ts']);
  });

  it('过滤只作用于传入的那一层，逐层过滤由 flatten 递归保证', () => {
    // 顶层只剩命中项（`main` 命中 apps 的后代），但 children 仍是原始节点——
    // 逐层过滤发生在 flattenVisibleFileTreeEntries 的递归里（与渲染路径一致）。
    const filtered = filterFileTreeNodes(TREE, 'main');
    expect(filtered.map((node) => node.name)).toEqual(['apps']);
    expect(filtered[0]?.children?.map((node) => node.name)).toEqual(['web', 'a2.ts']);

    // 展开 apps 后，子层同样被过滤：只剩通往 main.ts 的 web。
    expect(visiblePathsOf(['/ws/apps'], 'main')).toEqual(['/ws/apps', '/ws/apps/web']);
  });

  it('折叠目录的子项不出现在可见序列里', () => {
    // 数字感知排序：`a2.ts` 在 `a10.ts` 之前（不是字典序）。
    expect(visiblePathsOf([])).toEqual(['/ws/apps', '/ws/docs', '/ws/a2.ts', '/ws/a10.ts']);
    expect(visiblePathsOf(['/ws/apps'])).toEqual([
      '/ws/apps',
      '/ws/apps/web',
      '/ws/apps/a2.ts',
      '/ws/docs',
      '/ws/a2.ts',
      '/ws/a10.ts',
    ]);
  });

  it('展开的条目带 parentPath 与 expanded 标记（← / → 键依赖）', () => {
    const entries = flattenVisibleFileTreeEntries({
      nodes: TREE,
      expandedDirs: new Set(['/ws/apps']),
    });
    const web = entries.find((entry) => entry.path === '/ws/apps/web');
    expect(web?.parentPath).toBe('/ws/apps');
    expect(web?.expanded).toBe(false);
    const apps = entries.find((entry) => entry.path === '/ws/apps');
    expect(apps?.expanded).toBe(true);
    expect(apps?.parentPath).toBeNull();
  });

  it('过滤后的可见序列同样可作区间基准', () => {
    // 目录优先：命中的 `apps` 排在其子项 `a2.ts` 之前。
    expect(visiblePathsOf([], 'a2')).toEqual(['/ws/apps', '/ws/a2.ts']);
  });
});

describe('文件树选中模型', () => {
  const visiblePaths = visiblePathsOf(['/ws/apps']);

  it('无修饰键点击是单选，锚点移到该行', () => {
    const next = resolveFileTreeSelectionOnClick({
      state: { selectedPaths: new Set(['/ws/docs', '/ws/a10.ts']), anchorPath: '/ws/docs' },
      clickedPath: '/ws/a2.ts',
      modifiers: {},
      visiblePaths,
    });
    expect([...next.selectedPaths]).toEqual(['/ws/a2.ts']);
    expect(next.anchorPath).toBe('/ws/a2.ts');
  });

  it('Ctrl 点击切换该行，锚点跟着移动', () => {
    const added = resolveFileTreeSelectionOnClick({
      state: { selectedPaths: new Set(['/ws/docs']), anchorPath: '/ws/docs' },
      clickedPath: '/ws/a10.ts',
      modifiers: { ctrlKey: true },
      visiblePaths,
    });
    expect([...added.selectedPaths].sort()).toEqual(['/ws/a10.ts', '/ws/docs']);
    expect(added.anchorPath).toBe('/ws/a10.ts');

    const removed = resolveFileTreeSelectionOnClick({
      state: added,
      clickedPath: '/ws/a10.ts',
      modifiers: { ctrlKey: true },
      visiblePaths,
    });
    expect([...removed.selectedPaths]).toEqual(['/ws/docs']);
  });

  it('⌘ 点击与 Ctrl 点击等价', () => {
    const next = resolveFileTreeSelectionOnClick({
      state: EMPTY_FILE_TREE_SELECTION,
      clickedPath: '/ws/docs',
      modifiers: { metaKey: true },
      visiblePaths,
    });
    expect([...next.selectedPaths]).toEqual(['/ws/docs']);
  });

  it('Shift 点击选中区间，且不移动锚点（连续 Shift 不会退化成两项）', () => {
    const first = resolveFileTreeSelectionOnClick({
      state: { selectedPaths: new Set(['/ws/apps']), anchorPath: '/ws/apps' },
      clickedPath: '/ws/docs',
      modifiers: { shiftKey: true },
      visiblePaths,
    });
    expect([...first.selectedPaths]).toEqual([
      '/ws/apps',
      '/ws/apps/web',
      '/ws/apps/a2.ts',
      '/ws/docs',
    ]);
    expect(first.anchorPath).toBe('/ws/apps');

    const second = resolveFileTreeSelectionOnClick({
      state: first,
      clickedPath: '/ws/a10.ts',
      modifiers: { shiftKey: true },
      visiblePaths,
    });
    expect([...second.selectedPaths]).toEqual(visiblePaths);
    expect(second.anchorPath).toBe('/ws/apps');
  });

  it('Shift 反向区间与正向结果一致', () => {
    const forward = resolveFileTreeSelectionOnClick({
      state: { selectedPaths: new Set<string>(), anchorPath: '/ws/apps' },
      clickedPath: '/ws/a10.ts',
      modifiers: { shiftKey: true },
      visiblePaths,
    });
    const backward = resolveFileTreeSelectionOnClick({
      state: { selectedPaths: new Set<string>(), anchorPath: '/ws/a10.ts' },
      clickedPath: '/ws/apps',
      modifiers: { shiftKey: true },
      visiblePaths,
    });
    expect([...backward.selectedPaths]).toEqual([...forward.selectedPaths]);
  });

  it('Shift 但锚点已不可见（折叠/刷新掉了）时退化为单选', () => {
    const next = resolveFileTreeSelectionOnClick({
      state: { selectedPaths: new Set(['/ws/docs']), anchorPath: '/ws/apps/web/main.ts' },
      clickedPath: '/ws/docs',
      modifiers: { shiftKey: true },
      visiblePaths,
    });
    expect([...next.selectedPaths]).toEqual(['/ws/docs']);
    expect(next.anchorPath).toBe('/ws/docs');
  });

  it('全选只覆盖可见条目', () => {
    const next = selectAllVisibleFileTreeEntries(visiblePaths, null);
    expect(next.selectedPaths.size).toBe(visiblePaths.length);
    expect(next.selectedPaths.has('/ws/apps/web/main.ts')).toBe(false);
    expect(next.anchorPath).toBe(visiblePaths[0]);
  });

  it('清理选中时保留仍存在于树里的折叠子项', () => {
    const existing = new Set(visiblePathsOf([]).concat('/ws/apps/web/main.ts'));
    const state: FileTreeSelectionState = {
      selectedPaths: new Set(['/ws/apps/web/main.ts', '/ws/docs', '/ws/gone.ts']),
      anchorPath: '/ws/gone.ts',
    };
    const pruned = pruneFileTreeSelection(state, existing);
    expect([...pruned.selectedPaths].sort()).toEqual(['/ws/apps/web/main.ts', '/ws/docs']);
    expect(pruned.anchorPath).toBeNull();
  });

  it('没有变化时返回同一对象引用（避免无谓重渲染）', () => {
    const state: FileTreeSelectionState = {
      selectedPaths: new Set(['/ws/docs']),
      anchorPath: '/ws/docs',
    };
    expect(pruneFileTreeSelection(state, new Set(['/ws/docs']))).toBe(state);
  });
});

describe('文件树键盘语义', () => {
  const entries = flattenVisibleFileTreeEntries({
    nodes: TREE,
    expandedDirs: new Set(['/ws/apps']),
  });

  it('方向键在可见序列上移动，越界不动作', () => {
    expect(
      resolveFileTreeKeyAction({
        key: 'ArrowDown',
        modifiers: {},
        focusedPath: '/ws/apps',
        entries,
      }),
    ).toEqual({ kind: 'move', path: '/ws/apps/web', extend: false });
    expect(
      resolveFileTreeKeyAction({
        key: 'ArrowUp',
        modifiers: {},
        focusedPath: '/ws/apps',
        entries,
      }),
    ).toEqual({ kind: 'none' });
    expect(
      resolveFileTreeKeyAction({
        key: 'ArrowDown',
        modifiers: {},
        focusedPath: null,
        entries,
      }),
    ).toEqual({ kind: 'move', path: '/ws/apps', extend: false });
    expect(
      resolveFileTreeKeyAction({
        key: 'ArrowUp',
        modifiers: { shiftKey: true },
        focusedPath: '/ws/docs',
        entries,
      }),
    ).toEqual({ kind: 'move', path: '/ws/apps/a2.ts', extend: true });
  });

  it('→ 在未展开目录上是展开，在已展开目录上进入第一个子项', () => {
    expect(
      resolveFileTreeKeyAction({
        key: 'ArrowRight',
        modifiers: {},
        focusedPath: '/ws/docs',
        entries,
      }),
    ).toEqual({ kind: 'toggle-expand', path: '/ws/docs', expand: true });
    expect(
      resolveFileTreeKeyAction({
        key: 'ArrowRight',
        modifiers: {},
        focusedPath: '/ws/apps',
        entries,
      }),
    ).toEqual({ kind: 'move', path: '/ws/apps/web', extend: false });
    expect(
      resolveFileTreeKeyAction({
        key: 'ArrowRight',
        modifiers: {},
        focusedPath: '/ws/a2.ts',
        entries,
      }),
    ).toEqual({ kind: 'none' });
  });

  it('← 在已展开目录上是折叠，否则回到父目录', () => {
    expect(
      resolveFileTreeKeyAction({
        key: 'ArrowLeft',
        modifiers: {},
        focusedPath: '/ws/apps',
        entries,
      }),
    ).toEqual({ kind: 'toggle-expand', path: '/ws/apps', expand: false });
    expect(
      resolveFileTreeKeyAction({
        key: 'ArrowLeft',
        modifiers: {},
        focusedPath: '/ws/apps/web',
        entries,
      }),
    ).toEqual({ kind: 'move', path: '/ws/apps', extend: false });
    expect(
      resolveFileTreeKeyAction({
        key: 'ArrowLeft',
        modifiers: {},
        focusedPath: '/ws/apps',
        entries: flattenVisibleFileTreeEntries({ nodes: TREE, expandedDirs: new Set() }),
      }),
    ).toEqual({ kind: 'none' });
  });

  it('Enter 打开文件 / 目录，Esc 清空，Delete 删除，F2 重命名，Ctrl+A 全选', () => {
    expect(
      resolveFileTreeKeyAction({
        key: 'Enter',
        modifiers: {},
        focusedPath: '/ws/a2.ts',
        entries,
      }),
    ).toEqual({ kind: 'open', path: '/ws/a2.ts', entryType: 'file' });
    expect(
      resolveFileTreeKeyAction({
        key: 'Escape',
        modifiers: {},
        focusedPath: '/ws/a2.ts',
        entries,
      }),
    ).toEqual({ kind: 'clear' });
    expect(
      resolveFileTreeKeyAction({
        key: 'Delete',
        modifiers: {},
        focusedPath: '/ws/a2.ts',
        entries,
      }),
    ).toEqual({ kind: 'delete' });
    expect(
      resolveFileTreeKeyAction({
        key: 'F2',
        modifiers: {},
        focusedPath: '/ws/a2.ts',
        entries,
      }),
    ).toEqual({ kind: 'rename' });
    expect(
      resolveFileTreeKeyAction({
        key: 'a',
        modifiers: { ctrlKey: true },
        focusedPath: '/ws/a2.ts',
        entries,
      }),
    ).toEqual({ kind: 'select-all' });
  });

  it('未识别的按键不产生动作', () => {
    expect(
      resolveFileTreeKeyAction({
        key: 'x',
        modifiers: {},
        focusedPath: '/ws/a2.ts',
        entries,
      }),
    ).toEqual({ kind: 'none' });
  });
});

describe('选中摘要', () => {
  it('分别统计文件与文件夹，并给出示例名', () => {
    const summary = summarizeFileTreeSelection(
      new Set(['/ws/apps', '/ws/a2.ts', '/ws/a10.ts', '/ws/apps/web/main.ts']),
      TREE,
    );
    expect(summary.total).toBe(4);
    expect(summary.directoryCount).toBe(1);
    expect(summary.fileCount).toBe(3);
    expect(summary.sampleNames).toHaveLength(3);
  });

  it('折叠目录下的子项仍能解析出类型', () => {
    const summary = summarizeFileTreeSelection(new Set(['/ws/apps/web/main.ts']), TREE);
    expect(summary.fileCount).toBe(1);
    expect(summary.directoryCount).toBe(0);
  });
});

describe('resolveFileTreeContextSelection', () => {
  it('右键落在已选中的项上时作用于整批', () => {
    // VSCode / Finder 的通行语义：右键「已经选中的那批」= 对整批操作。
    expect(
      resolveFileTreeContextSelection({
        targetPath: '/ws/b.ts',
        selectedPaths: new Set(['/ws/a.ts', '/ws/b.ts', '/ws/c.ts']),
      }),
    ).toEqual(['/ws/a.ts', '/ws/b.ts', '/ws/c.ts']);
  });

  it('右键落在未选中的项上时只作用于该项', () => {
    // 这一条是防误删的关键：少判一侧就会「右键一个没选中的文件，删掉另外 3 个」，
    // 而删除不可撤销。
    expect(
      resolveFileTreeContextSelection({
        targetPath: '/ws/z.ts',
        selectedPaths: new Set(['/ws/a.ts', '/ws/b.ts', '/ws/c.ts']),
      }),
    ).toEqual(['/ws/z.ts']);
  });

  it('只有一项被选中时始终只作用于该项', () => {
    expect(
      resolveFileTreeContextSelection({
        targetPath: '/ws/a.ts',
        selectedPaths: new Set(['/ws/a.ts']),
      }),
    ).toEqual(['/ws/a.ts']);
  });

  it('无选中时退化为只作用于右键项', () => {
    expect(
      resolveFileTreeContextSelection({ targetPath: '/ws/a.ts', selectedPaths: new Set<string>() }),
    ).toEqual(['/ws/a.ts']);
  });
});

describe('pruneFileTreeSelectionByRemovedPaths', () => {
  const base: FileTreeSelectionState = {
    selectedPaths: new Set(['/ws/a.ts', '/ws/src/b.ts', '/ws/src/lib/c.ts', '/ws/keep.ts']),
    anchorPath: '/ws/a.ts',
  };

  it('删掉单个文件时只剔除它自己', () => {
    const next = pruneFileTreeSelectionByRemovedPaths(base, ['/ws/a.ts']);
    expect([...next.selectedPaths]).toEqual(['/ws/src/b.ts', '/ws/src/lib/c.ts', '/ws/keep.ts']);
    expect(next.anchorPath).toBeNull();
  });

  it('删掉目录时连同后代一起剔除', () => {
    // 删除目录会带走整棵子树；折叠状态下用户可能先选中过里面的文件。
    const next = pruneFileTreeSelectionByRemovedPaths(base, ['/ws/src']);
    expect([...next.selectedPaths]).toEqual(['/ws/a.ts', '/ws/keep.ts']);
  });

  it('前缀相同但不是子树时保留', () => {
    // `/ws/src` 被删不影响 `/ws/src2`；误判会把没删的东西从选中里去掉。
    const state: FileTreeSelectionState = {
      selectedPaths: new Set(['/ws/src2/a.ts']),
      anchorPath: null,
    };
    expect(pruneFileTreeSelectionByRemovedPaths(state, ['/ws/src'])).toBe(state);
  });

  it('Windows 反斜杠路径同样识别祖先关系', () => {
    const state: FileTreeSelectionState = {
      selectedPaths: new Set(['C:\\ws\\src\\a.ts']),
      anchorPath: null,
    };
    const next = pruneFileTreeSelectionByRemovedPaths(state, ['C:\\ws\\src']);
    expect(next.selectedPaths.size).toBe(0);
  });

  it('没有命中时返回同一引用（避免无意义重渲染）', () => {
    expect(pruneFileTreeSelectionByRemovedPaths(base, ['/ws/other.ts'])).toBe(base);
    expect(pruneFileTreeSelectionByRemovedPaths(base, [])).toBe(base);
  });
});

describe('remapFileTreeSelection（移动后选中跟随）', () => {
  const base: FileTreeSelectionState = {
    selectedPaths: new Set(['/ws/a.ts', '/ws/src/b.ts', '/ws/src/lib/c.ts']),
    anchorPath: '/ws/a.ts',
  };

  it('单个文件移动后选中跟到新路径', () => {
    const next = remapFileTreeSelection(base, [{ oldPath: '/ws/a.ts', newPath: '/ws/out/a.ts' }]);
    expect([...next.selectedPaths]).toEqual(['/ws/out/a.ts', '/ws/src/b.ts', '/ws/src/lib/c.ts']);
    expect(next.anchorPath).toBe('/ws/out/a.ts');
  });

  it('目录移动时后代一起改前缀', () => {
    // 折叠状态下用户可能先选中过目录里的文件；只改目录自身会让这些选中变成悬空路径。
    const next = remapFileTreeSelection(base, [{ oldPath: '/ws/src', newPath: '/ws/out/src' }]);
    expect([...next.selectedPaths]).toEqual([
      '/ws/a.ts',
      '/ws/out/src/b.ts',
      '/ws/out/src/lib/c.ts',
    ]);
  });

  it('前缀相同但不是子树时不动', () => {
    const state: FileTreeSelectionState = {
      selectedPaths: new Set(['/ws/src2/a.ts']),
      anchorPath: null,
    };
    expect(remapFileTreeSelection(state, [{ oldPath: '/ws/src', newPath: '/ws/x' }])).toBe(state);
  });

  it('Windows 反斜杠路径同样改前缀', () => {
    const state: FileTreeSelectionState = {
      selectedPaths: new Set(['C:\\ws\\src\\a.ts']),
      anchorPath: null,
    };
    const next = remapFileTreeSelection(state, [
      { oldPath: 'C:\\ws\\src', newPath: 'C:\\ws\\out' },
    ]);
    expect([...next.selectedPaths]).toEqual(['C:\\ws\\out\\a.ts']);
  });

  it('没有命中时返回同一引用（避免无意义重渲染）', () => {
    expect(remapFileTreeSelection(base, [])).toBe(base);
    expect(remapFileTreeSelection(base, [{ oldPath: '/ws/other', newPath: '/ws/x' }])).toBe(base);
  });
});

describe('文件树键盘语义（Home / End / 翻页 / type-ahead）', () => {
  const entries = flattenVisibleFileTreeEntries({
    nodes: TREE,
    expandedDirs: new Set(['/ws/apps']),
  });

  const key = (k: string, focusedPath: string | null = '/ws/apps', modifiers = {}) =>
    resolveFileTreeKeyAction({ key: k, modifiers, focusedPath, entries });

  it('Home / End 跳到首末项', () => {
    expect(key('Home')).toEqual({ kind: 'move', path: '/ws/apps', extend: false });
    expect(key('End')).toEqual({ kind: 'move', path: '/ws/a10.ts', extend: false });
  });

  it('Home / End 带 Shift 时按区间扩展', () => {
    expect(key('End', '/ws/apps', { shiftKey: true })).toEqual({
      kind: 'move',
      path: '/ws/a10.ts',
      extend: true,
    });
  });

  it('PageDown / PageUp 按固定步长跳，并在两端夹紧', () => {
    // 序列只有 6 项，步长 10 会越界；必须夹到首末项而不是「没反应」。
    expect(key('PageDown')).toEqual({ kind: 'move', path: '/ws/a10.ts', extend: false });
    expect(key('PageUp')).toEqual({ kind: 'move', path: '/ws/apps', extend: false });
  });

  it('type-ahead 跳到下一个以该字符开头的条目', () => {
    expect(key('a')).toEqual({ kind: 'move', path: '/ws/apps/a2.ts', extend: false });
    expect(key('d')).toEqual({ kind: 'move', path: '/ws/docs', extend: false });
  });

  it('type-ahead 不区分大小写，并在末尾环绕', () => {
    expect(key('A')).toEqual({ kind: 'move', path: '/ws/apps/a2.ts', extend: false });
    // 从最后一项继续找 'a' 会绕回第一项（`apps` 也以 a 开头），而不是「没反应」。
    expect(key('a', '/ws/a10.ts')).toEqual({ kind: 'move', path: '/ws/apps', extend: false });
  });

  it('type-ahead 找不到时不动，且不吞掉带修饰键的按键', () => {
    expect(key('z')).toEqual({ kind: 'none' });
    // Ctrl/Cmd/Alt + 字母是系统快捷键，不能当成 type-ahead（否则 Cmd+C 会跳行）。
    // 这里用 `d` 而不是 `a`：Ctrl/Cmd+A 是「全选」，会命中另一条分支。
    expect(key('d', '/ws/apps', { ctrlKey: true })).toEqual({ kind: 'none' });
    expect(key('d', '/ws/apps', { metaKey: true })).toEqual({ kind: 'none' });
    expect(key('d', '/ws/apps', { altKey: true })).toEqual({ kind: 'none' });
  });
});
