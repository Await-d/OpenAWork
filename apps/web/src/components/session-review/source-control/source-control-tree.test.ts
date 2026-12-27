import type { GitChangeEntryView } from '@openAwork/web-client';
import { describe, expect, it } from 'vitest';

import { buildEntryTree, buildEntryTreeNodes } from './source-control-model.js';

/**
 * 树折叠的纯函数回归。
 *
 * 三条规则都是**产品决定**，不是实现细节：
 *  1. 单链目录压平（否则 `src/utils/format/date/index.ts` 独占四行）；
 *  2. 目录在前、同级按名称排序；
 *  3. 目录行数是子树求和，**有子项算不出来时整行为 null**（不显示偏小的和）。
 */

function file(path: string, extra: Partial<GitChangeEntryView> = {}): GitChangeEntryView {
  return { index: null, path, worktree: 'modified', ...extra };
}

function outline(rows: ReturnType<typeof buildEntryTree>): string[] {
  return rows.map((row) =>
    row.kind === 'dir'
      ? `${'  '.repeat(row.depth)}${row.name}/ (${row.fileCount})`
      : `${'  '.repeat(row.depth)}${row.name}`,
  );
}

describe('buildEntryTree', () => {
  it('单链目录名合并成一段，但目录行与文件行都保留', () => {
    const rows = buildEntryTree([file('src/utils/format/date/index.ts')], new Set());

    // 不该出现 `src/`、`utils/`、`format/` 三个只含一个子项的空壳目录；
    // 但目录层本身必须可见 —— 只改一个文件时，用户要知道它属于哪个目录。
    expect(outline(rows)).toEqual(['src/utils/format/date/ (1)', '  index.ts']);
  });

  it('有兄弟文件时展开目录，目录在前、文件在后', () => {
    const rows = buildEntryTree(
      [file('src/b.ts'), file('src/a.ts'), file('other/c.ts'), file('root.ts')],
      new Set(),
    );

    expect(outline(rows)).toEqual([
      'other/ (1)',
      '  c.ts',
      'src/ (2)',
      '  a.ts',
      '  b.ts',
      'root.ts',
    ]);
  });

  it('折叠的目录不产出子行，但目录行本身还在', () => {
    const rows = buildEntryTree([file('src/a.ts'), file('src/b.ts')], new Set(['src']));

    expect(outline(rows)).toEqual(['src/ (2)']);
  });

  it('目录行数是子树求和', () => {
    const rows = buildEntryTree(
      [
        file('src/a.ts', { additions: 10, deletions: 2 }),
        file('src/b.ts', { additions: 5, deletions: 1 }),
      ],
      new Set(),
    );

    const dir = rows.find((row) => row.kind === 'dir');
    if (dir?.kind !== 'dir') throw new Error('应当产出目录行');
    expect(dir.additions).toBe(15);
    expect(dir.deletions).toBe(3);
    expect(dir.fileCount).toBe(2);
  });

  it('有子项算不出行数时整行汇总为 null（不显示偏小的和）', () => {
    const rows = buildEntryTree(
      [
        file('src/a.ts', { additions: 10, deletions: 2 }),
        // 二进制 / 超大文件：没有 additions / deletions。
        file('src/logo.png', { binary: true }),
      ],
      new Set(),
    );

    const dir = rows.find((row) => row.kind === 'dir');
    if (dir?.kind !== 'dir') throw new Error('应当产出目录行');
    expect(dir.additions).toBeNull();
    expect(dir.deletions).toBeNull();
    // 文件数仍然准确 —— 它与行数无关。
    expect(dir.fileCount).toBe(2);
  });

  it('未跟踪目录条目（带尾斜杠）当叶子处理，不当成分隔符', () => {
    const rows = buildEntryTree([file('node_modules/', { worktree: 'untracked' })], new Set());

    expect(rows).toHaveLength(1);
    const first = rows[0];
    if (first?.kind !== 'file') throw new Error('应当产出文件行');
    expect(first.name).toBe('node_modules');
  });

  it('顶层文件与目录混排时，目录仍在前', () => {
    const rows = buildEntryTree([file('z.ts'), file('a/x.ts'), file('m.ts')], new Set());

    expect(outline(rows)).toEqual(['a/ (1)', '  x.ts', 'm.ts', 'z.ts']);
  });
});

describe('buildEntryTreeNodes（喂给 FileTreeView 的形态）', () => {
  it('产出嵌套的 FileTreeNode，目录在前、文件在后', () => {
    const nodes = buildEntryTreeNodes([file('src/b.ts'), file('src/a.ts'), file('root.ts')]);

    expect(nodes.map((node) => `${node.type}:${node.name}`)).toEqual([
      'directory:src/',
      'file:root.ts',
    ]);
    const dir = nodes[0];
    expect(dir?.children?.map((child) => child.name)).toEqual(['a.ts', 'b.ts']);
  });

  it('目录节点的 path 不带尾斜杠，与文件行的完整路径同坐标系', () => {
    const nodes = buildEntryTreeNodes([file('src/a.ts')]);

    // name 带尾斜杠（显示用），path 不带（查折叠态 / 拼 diff 用）。
    expect(nodes[0]?.name).toBe('src/');
    expect(nodes[0]?.path).toBe('src');
    expect(nodes[0]?.children?.[0]?.path).toBe('src/a.ts');
  });

  it('trailing 只挂在文件节点上（目录没有 git 状态）', () => {
    const nodes = buildEntryTreeNodes([file('src/a.ts')], () => 'TRAILING');

    expect(nodes[0]?.trailing).toBeUndefined();
    expect(nodes[0]?.children?.[0]?.trailing).toBe('TRAILING');
  });

  it('不传 renderTrailing 时不产出 trailing 字段（渲染与文件目录完全一致）', () => {
    const nodes = buildEntryTreeNodes([file('src/a.ts')]);

    expect(Object.keys(nodes[0]?.children?.[0] ?? {})).not.toContain('trailing');
  });

  it('多层嵌套的父子关系正确（depth 回退不串层）', () => {
    const nodes = buildEntryTreeNodes([file('a/b/c.ts'), file('a/d.ts')]);

    const a = nodes[0];
    expect(a?.name).toBe('a/');
    const b = a?.children?.find((child) => child.type === 'directory');
    expect(b?.name).toBe('b/');
    expect(b?.children?.[0]?.name).toBe('c.ts');
    // d.ts 必须挂在 a 下，不能因为 c.ts 的深度而错挂到 b 下。
    expect(a?.children?.some((child) => child.name === 'd.ts')).toBe(true);
  });
});
