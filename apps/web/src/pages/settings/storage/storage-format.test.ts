import { describe, expect, it } from 'vitest';
import { formatBytes } from './storage-format.js';

describe('formatBytes', () => {
  it('零与非法值都收敛成 0 B', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(-1)).toBe('0 B');
    expect(formatBytes(Number.NaN)).toBe('0 B');
    expect(formatBytes(Number.POSITIVE_INFINITY)).toBe('0 B');
  });

  it('字节单位不加小数', () => {
    expect(formatBytes(1)).toBe('1 B');
    expect(formatBytes(999)).toBe('999 B');
  });

  it('超过 100 的数值舍弃小数，避免「1023.6 KB」这类读数', () => {
    expect(formatBytes(1024)).toBe('1.0 KB');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(120 * 1024)).toBe('120 KB');
  });

  it('按 1024 进制逐级换算', () => {
    expect(formatBytes(3 * 1024 ** 2)).toBe('3.0 MB');
    expect(formatBytes(10.2 * 1024 ** 3)).toBe('10.2 GB');
    expect(formatBytes(2 * 1024 ** 4)).toBe('2.0 TB');
  });

  it('超出 TB 仍以 TB 计，不会落到 undefined 单位', () => {
    expect(formatBytes(2048 * 1024 ** 4)).toBe('2048 TB');
  });
});
