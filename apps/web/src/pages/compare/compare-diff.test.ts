import { describe, expect, it } from 'vitest';
import { compareCandidateKey, diffCompareTextLines } from './compare-diff.js';

describe('diffCompareTextLines', () => {
  it('标记相同 / 新增 / 删除行', () => {
    const diff = diffCompareTextLines('a\nb\nc', 'a\nx\nc\nd');
    expect(diff).not.toBeNull();
    expect(diff?.filter((line) => line.kind === 'same').map((line) => line.text)).toEqual([
      'a',
      'c',
    ]);
    expect(diff?.some((line) => line.kind === 'removed' && line.text === 'b')).toBe(true);
    expect(diff?.some((line) => line.kind === 'added' && line.text === 'x')).toBe(true);
    expect(diff?.some((line) => line.kind === 'added' && line.text === 'd')).toBe(true);
  });

  it('超过行数上限返回 null', () => {
    const big = Array.from({ length: 401 }, (_, index) => `line-${index}`).join('\n');
    expect(diffCompareTextLines(big, big)).toBeNull();
  });

  it('候选 key 由 provider 与 model 组合，避免跨 provider 撞名', () => {
    expect(compareCandidateKey({ providerId: 'p1', modelId: 'm' })).toBe('p1::m');
    expect(compareCandidateKey({ providerId: 'p2', modelId: 'm' })).not.toBe('p1::m');
  });
});
