import { describe, expect, it } from 'vitest';

import {
  FULL_OUTPUT_MAX_CHARS,
  FULL_OUTPUT_MAX_LINES,
  canLoadSubCallOutput,
  formatFullOutputForMobile,
  shouldOfferRetry,
  toSubCallOutputState,
} from '../chat/sub-call-output-state';

/**
 * 全文取回的判据。
 *
 * 这些判断决定「按钮出不出现」「失败该不该给重试」，都是纯函数 ——
 * 移动端没有组件测试设施，把它们留在纯函数里是唯一能被真的验证的选择。
 */
describe('子调用全文取回判据', () => {
  it('会话 id、调用 id、下标三者齐备才发请求', () => {
    expect(canLoadSubCallOutput({ sessionId: 's1', toolCallId: 'c1', index: 0 })).toBe(true);
  });

  it('缺任一要素都不发（否则只会得到一个注定 404 的请求）', () => {
    expect(canLoadSubCallOutput({ toolCallId: 'c1', index: 0 })).toBe(false);
    expect(canLoadSubCallOutput({ sessionId: '', toolCallId: 'c1', index: 0 })).toBe(false);
    expect(canLoadSubCallOutput({ sessionId: 's1', index: 0 })).toBe(false);
    expect(canLoadSubCallOutput({ sessionId: 's1', toolCallId: 'c1', index: -1 })).toBe(false);
    // 小数下标会被服务端 parseInt 静默截断成另一条记录，必须挡在客户端。
    expect(canLoadSubCallOutput({ sessionId: 's1', toolCallId: 'c1', index: 1.5 })).toBe(false);
  });

  it('null 表示「这份全文不存在」，不是失败', () => {
    expect(toSubCallOutputState(null)).toEqual({ status: 'missing' });
  });

  it('有内容则进入 ready 并带上正文', () => {
    expect(toSubCallOutputState({ text: '全文' })).toEqual({ status: 'ready', text: '全文' });
  });

  it('只有失败才给重试；「不存在」是事实，重试没有意义', () => {
    expect(shouldOfferRetry({ status: 'error' })).toBe(true);
    expect(shouldOfferRetry({ status: 'missing' })).toBe(false);
    expect(shouldOfferRetry({ status: 'idle' })).toBe(false);
    expect(shouldOfferRetry({ status: 'ready', text: 'x' })).toBe(false);
  });
});

describe('全文展示长度保护', () => {
  it('短文本原样返回，不标截断', () => {
    const preview = formatFullOutputForMobile('hello');
    expect(preview).toEqual({ visible: 'hello', truncated: false, totalChars: 5 });
  });

  it('空文本不炸也不标截断', () => {
    expect(formatFullOutputForMobile('')).toEqual({ visible: '', truncated: false, totalChars: 0 });
  });

  it('超过 200 行时按行截断，并保留原文总字符数', () => {
    const text = Array.from({ length: 500 }, (_unused, index) => `line-${index}`).join('\n');
    const preview = formatFullOutputForMobile(text);

    expect(preview.truncated).toBe(true);
    expect(preview.visible.split('\n')).toHaveLength(FULL_OUTPUT_MAX_LINES);
    // 提示要用它告诉用户「原文还有多长」，所以必须是原文长度而非可见长度。
    expect(preview.totalChars).toBe(text.length);
    expect(preview.visible.length).toBeLessThan(preview.totalChars);
  });

  it('单行超长时按字符截断（行数没超也可能超字符上限）', () => {
    const text = 'x'.repeat(FULL_OUTPUT_MAX_CHARS + 500);
    const preview = formatFullOutputForMobile(text);

    expect(preview.truncated).toBe(true);
    expect(preview.visible).toHaveLength(FULL_OUTPUT_MAX_CHARS);
  });

  it('恰好等于行数上限时不算截断（边界不能误报）', () => {
    const text = Array.from({ length: FULL_OUTPUT_MAX_LINES }, () => 'a').join('\n');
    expect(formatFullOutputForMobile(text).truncated).toBe(false);
  });
});
