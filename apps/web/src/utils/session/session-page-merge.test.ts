import { describe, expect, it } from 'vitest';
import { mergeSessionPages } from './session-page-merge.js';

interface Row {
  id: string;
  marker?: string;
}

describe('mergeSessionPages', () => {
  it('没有历史页时返回第一页原引用（下游 memo 靠引用相等 bail out）', () => {
    const primary: Row[] = [{ id: 'a' }];

    expect(mergeSessionPages(primary, [])).toBe(primary);
  });

  it('追加历史页，保持第一页顺序在前', () => {
    const primary: Row[] = [{ id: 'a' }, { id: 'b' }];
    const extra: Row[] = [{ id: 'c' }, { id: 'd' }];

    expect(mergeSessionPages(primary, extra).map((row) => row.id)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('同一 id 出现在两页时保留第一页那份（续页是更早的快照）', () => {
    const primary: Row[] = [{ id: 'a', marker: 'fresh' }];
    const extra: Row[] = [{ id: 'a', marker: 'stale' }, { id: 'b' }];

    const merged = mergeSessionPages(primary, extra);

    expect(merged.map((row) => row.id)).toEqual(['a', 'b']);
    expect(merged[0]?.marker).toBe('fresh');
  });

  it('历史页全部被第一页覆盖时也返回原引用', () => {
    const primary: Row[] = [{ id: 'a' }, { id: 'b' }];
    const extra: Row[] = [{ id: 'a' }, { id: 'b' }];

    expect(mergeSessionPages(primary, extra)).toBe(primary);
  });

  it('历史页内部重复 id 只保留第一条', () => {
    const primary: Row[] = [{ id: 'a' }];
    const extra: Row[] = [
      { id: 'b', marker: 'first' },
      { id: 'b', marker: 'second' },
    ];

    const merged = mergeSessionPages(primary, extra);

    expect(merged.map((row) => row.id)).toEqual(['a', 'b']);
    expect(merged[1]?.marker).toBe('first');
  });
});
