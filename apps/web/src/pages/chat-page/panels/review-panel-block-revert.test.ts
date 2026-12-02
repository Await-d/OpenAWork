import { describe, expect, it } from 'vitest';
import { buildRevertedFileContent } from './review-panel-block-revert.js';

/**
 * 块编号来自 `toUnifiedDisplayRows`：按变更块出现的顺序编号 `block:0` / `block:1`…
 * 因此这里的用例同时锁住了「合成用的块编号」与「diff 渲染用的块编号」是同一套口径。
 */
describe('buildRevertedFileContent 块级回滚', () => {
  it('单块改写：回滚后回到 before 内容', () => {
    expect(
      buildRevertedFileContent({
        afterText: 'a\nB\nc\n',
        beforeText: 'a\nb\nc\n',
        blockIds: ['block:0'],
      }),
    ).toBe('a\nb\nc\n');
  });

  it('只回滚选中的块，其它块原样保留', () => {
    // block:0 = two→TWO，block:1 = four→FOUR
    const next = buildRevertedFileContent({
      afterText: 'one\nTWO\nthree\nFOUR\n',
      beforeText: 'one\ntwo\nthree\nfour\n',
      blockIds: ['block:1'],
    });

    expect(next).toBe('one\nTWO\nthree\nfour\n');
  });

  it('回滚纯新增块 = 删除那几行', () => {
    expect(
      buildRevertedFileContent({
        afterText: 'a\nx\nb\n',
        beforeText: 'a\nb\n',
        blockIds: ['block:0'],
      }),
    ).toBe('a\nb\n');
  });

  it('回滚纯删除块 = 恢复那几行', () => {
    expect(
      buildRevertedFileContent({
        afterText: 'a\nb\n',
        beforeText: 'a\nx\nb\n',
        blockIds: ['block:0'],
      }),
    ).toBe('a\nx\nb\n');
  });

  it('全部块都回滚 ⇒ 内容等于 before（新建文件则回到空串）', () => {
    expect(
      buildRevertedFileContent({
        afterText: 'new\nfile\n',
        beforeText: '',
        blockIds: ['block:0'],
      }),
    ).toBe('');
  });

  it('没有可回滚的块时返回 null（调用方据此跳过请求）', () => {
    expect(
      buildRevertedFileContent({
        afterText: 'a\nB\n',
        beforeText: 'a\nb\n',
        blockIds: ['block:99'],
      }),
    ).toBeNull();
    expect(
      buildRevertedFileContent({
        afterText: 'a\nB\n',
        beforeText: 'a\nb\n',
        blockIds: [],
      }),
    ).toBeNull();
  });

  it('内容未变化时返回 null', () => {
    expect(
      buildRevertedFileContent({
        afterText: 'a\nb\n',
        beforeText: 'a\nb\n',
        blockIds: ['block:0'],
      }),
    ).toBeNull();
  });
});
