import { describe, expect, it } from 'vitest';
import { applyLineWindow } from '../../tools/workspace-tools.js';
import { DEFAULT_READ_LINE_LIMIT, MAX_READ_LINE_CHARS } from '../../tools/read-limits.js';

/**
 * `applyLineWindow` 的三条独立限制。
 *
 * 它们必须能被分别控制 —— 这正是「读后写回丢内容」的修复要点：
 *   - 行数窗口（`limit` / `DEFAULT_READ_LINE_LIMIT`）
 *   - 单行字符上限（`MAX_READ_LINE_CHARS`）
 *   - 文件字节上限（`byteLimitReached`，由调用方传入）
 *
 * `full: true` 关掉前两条、保留第三条。只关行数不关单行，得到的是「行数全了、
 * 但某一行被切成两半」—— 调用方（run_code）拿它写回，文件看起来完整而实际已损坏，
 * 比整段缺失更难发现。
 */

/** 造一个指定行数的文本，每行内容可辨认。 */
function buildLines(count: number, prefix = 'line'): string {
  return Array.from({ length: count }, (_unused, index) => `${prefix}-${index + 1}`).join('\n');
}

describe('applyLineWindow：默认窗口', () => {
  it('只返回前 DEFAULT_READ_LINE_LIMIT 行，并标 truncated', () => {
    const window = applyLineWindow(buildLines(DEFAULT_READ_LINE_LIMIT + 10), false, {});

    expect(window.totalLines).toBe(DEFAULT_READ_LINE_LIMIT + 10);
    expect(window.lineStart).toBe(1);
    expect(window.lineEnd).toBe(DEFAULT_READ_LINE_LIMIT);
    expect(window.truncated).toBe(true);
    expect(window.content.split('\n')).toHaveLength(DEFAULT_READ_LINE_LIMIT);
  });

  it('行数在窗口内时 truncated 为 false（不是「只要读过就 true」）', () => {
    const window = applyLineWindow(buildLines(10), false, {});

    expect(window.lineEnd).toBe(10);
    expect(window.truncated).toBe(false);
  });

  it('offset 分页时 truncated 仍为 true（后面可能还有）', () => {
    const window = applyLineWindow(buildLines(10), false, { offset: 5 });

    expect(window.lineStart).toBe(5);
    expect(window.lineEnd).toBe(10);
    // 前面还有内容 —— 调用方据此知道这不是文件开头。
    expect(window.truncated).toBe(true);
  });

  it('超长单行被截断并追加标记', () => {
    const longLine = 'x'.repeat(MAX_READ_LINE_CHARS + 100);
    const window = applyLineWindow(longLine, false, {});

    expect(window.content).toContain('...[line truncated]');
    expect(window.content.length).toBeLessThan(longLine.length);
  });
});

describe('applyLineWindow：full（整篇读回）', () => {
  it('返回全部行，不再受行数窗口限制', () => {
    const total = DEFAULT_READ_LINE_LIMIT + 1019;
    const window = applyLineWindow(buildLines(total), false, { full: true });

    expect(window.totalLines).toBe(total);
    expect(window.lineStart).toBe(1);
    expect(window.lineEnd).toBe(total);
    expect(window.content.split('\n')).toHaveLength(total);
  });

  it('整篇读回且文件未超字节上限时 truncated 为 false（这是「可以安全写回」的判据）', () => {
    const window = applyLineWindow(buildLines(DEFAULT_READ_LINE_LIMIT + 1), false, { full: true });

    expect(window.truncated).toBe(false);
  });

  it('单行不再被截断（只关行数不关单行 = 静默损坏）', () => {
    const longLine = 'y'.repeat(MAX_READ_LINE_CHARS * 3);
    const window = applyLineWindow(`head\n${longLine}\ntail`, false, { full: true });

    expect(window.content).toContain(longLine);
    expect(window.content).not.toContain('...[line truncated]');
  });

  it('忽略 offset / limit（full 的语义就是整篇）', () => {
    const window = applyLineWindow(buildLines(10), false, {
      full: true,
      offset: 5,
      limit: 2,
    });

    expect(window.lineStart).toBe(1);
    expect(window.lineEnd).toBe(10);
    expect(window.content.split('\n')).toHaveLength(10);
  });

  it('文件超字节上限时仍然 truncated（full 不能突破 2 MiB）', () => {
    const window = applyLineWindow(buildLines(5), true, { full: true });

    expect(window.byteLimitReached).toBe(true);
    expect(window.truncated).toBe(true);
  });
});
