import { describe, expect, it } from 'vitest';

import {
  canLoadSubCallOutput,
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
