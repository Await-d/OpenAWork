import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { canDropFileTreePathsIntoDirectory } from './use-file-tree-selection.js';
import { fileTreeRowElementId } from './file-tree-path.js';

/**
 * 这些用例锁两类「静默失效」：
 * 1. 拖拽落点的唯一安全校验（拖进自己的子树 = 把目录搬进它自己内部，必然失败）；
 * 2. `aria-activedescendant` 与行 `id` 的模板一致性——两处各写一份，改一处忘一处
 *    就会让活动项指向不存在的元素：屏幕阅读器静默失效，视觉上完全正常。
 */

describe('canDropFileTreePathsIntoDirectory', () => {
  it('普通目录可以接收', () => {
    expect(
      canDropFileTreePathsIntoDirectory({
        sourcePaths: new Set(['/ws/a.ts', '/ws/b.ts']),
        targetDirectoryPath: '/ws/target',
      }),
    ).toBe(true);
  });

  it('拖到自己身上被拒绝', () => {
    expect(
      canDropFileTreePathsIntoDirectory({
        sourcePaths: new Set(['/ws/target']),
        targetDirectoryPath: '/ws/target',
      }),
    ).toBe(false);
  });

  it('拖进自己的子树被拒绝', () => {
    // 这是唯一能防住「把目录搬进它自己内部」的校验；漏掉它，网关会报错，
    // 但用户看到的是「拖了没反应」。
    expect(
      canDropFileTreePathsIntoDirectory({
        sourcePaths: new Set(['/ws/src']),
        targetDirectoryPath: '/ws/src/lib',
      }),
    ).toBe(false);
  });

  it('前缀相同但不是子树时允许', () => {
    // `/ws/src` 是 `/ws/src2` 的字符串前缀，但两者不是父子关系。
    // 误判会让「拖到隔壁目录」被无声拒绝。
    expect(
      canDropFileTreePathsIntoDirectory({
        sourcePaths: new Set(['/ws/src']),
        targetDirectoryPath: '/ws/src2',
      }),
    ).toBe(true);
  });

  it('没有任何拖拽源时拒绝', () => {
    expect(
      canDropFileTreePathsIntoDirectory({
        sourcePaths: new Set<string>(),
        targetDirectoryPath: '/ws/target',
      }),
    ).toBe(false);
  });
});

describe('fileTreeRowElementId', () => {
  it('对含空格与斜杠的路径产出可用于 DOM id 的稳定串', () => {
    const id = fileTreeRowElementId('/ws/my dir/a b.ts');
    expect(id.startsWith('file-tree-item-')).toBe(true);
    // 不能含空格：`aria-activedescendant` 的值是 idref，空白会被当作分隔符。
    expect(id.includes(' ')).toBe(false);
  });

  it('不同路径产出不同 id', () => {
    expect(fileTreeRowElementId('/ws/a.ts')).not.toBe(fileTreeRowElementId('/ws/b.ts'));
  });
});

describe('aria-activedescendant 接线守卫', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const read = (name: string) => readFileSync(join(here, name), 'utf8');

  it('行的 id 与 hook 的 activedescendant 都走同一个生成函数', () => {
    // 源码扫描而不是渲染断言：这个缺陷的表现是「屏幕阅读器读不到活动项」，
    // 任何 DOM 断言都看不出来（元素都在、样式都对），只有「两处必须同源」
    // 这条约束能在改坏时立刻报错。
    expect(read('FileTreeRow.tsx')).toContain('id={fileTreeRowElementId(node.path)}');
    expect(read('use-file-tree-selection.ts')).toContain('fileTreeRowElementId(focusedPath)');
  });

  it('不存在各自手写的 id 模板（改一处忘一处的来源）', () => {
    for (const file of ['FileTreeRow.tsx', 'use-file-tree-selection.ts']) {
      const source = read(file);
      // 只允许出现在 `fileTreeRowElementId` 内部（即 file-tree-path.ts），
      // 这两个文件里出现裸模板就是已经分叉了。
      expect(source.includes('file-tree-item-${')).toBe(false);
    }
  });
});
