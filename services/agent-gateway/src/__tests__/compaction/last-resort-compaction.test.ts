import { describe, expect, it } from 'vitest';
import type { Message } from '@openAwork/shared';
import {
  LAST_RESORT_TARGET_RATIO,
  buildLastResortProjection,
  estimateHistoryTokens,
} from '../../compaction/last-resort-compaction.js';
import { isReactiveCompactSyntheticId } from '../../compaction/reactive-compact.js';

/** 约 4 字符 = 1 token，2000 字符 = 500 tokens。 */
const message = (id: string, role: Message['role'], chars = 2000): Message => ({
  id,
  role,
  content: [{ type: 'text', text: 'x'.repeat(chars) }],
  createdAt: 1,
});

const realIds = (messages: readonly Message[]): string[] =>
  messages.filter((item) => !isReactiveCompactSyntheticId(item.id)).map((item) => item.id);

describe('终局兜底投影', () => {
  it('按窗口 50% 丢掉最老轮次，但保留最后一条 user 及其之后的消息', () => {
    const messages = [
      message('u1', 'user'),
      message('a1', 'assistant'),
      message('u2', 'user'),
      message('a2', 'assistant'),
    ];
    // 分组：[u1] / [a1,u2] / [a2] = 3 组，各 500 / 1000 / 500 tokens。
    // 最后一条 user 是 u2（在第 2 组），因此最多只能丢第 1 组。
    const result = buildLastResortProjection({
      messages,
      currentTokens: 2000,
      effectiveContextWindow: 1000,
    });

    expect(result).not.toBeNull();
    expect(result?.targetTokens).toBe(500);
    expect(result?.tokensBefore).toBe(2000);
    expect(realIds(result?.droppedMessages ?? [])).toEqual(['u1']);
    expect(realIds(result?.projectedMessages ?? [])).toEqual(['a1', 'u2', 'a2']);
    // 投影首条必须是 user，否则上游直接拒绝；补的是只存在于内存的合成占位。
    expect(result?.projectedMessages[0]?.role).toBe('user');
    expect(isReactiveCompactSyntheticId(result?.projectedMessages[0]?.id ?? '')).toBe(true);
  });

  it('丢弃清单不得包含合成占位 id（它从未落库）', () => {
    const messages = [
      message('u1', 'user'),
      message('a1', 'assistant'),
      message('u2', 'user'),
      message('a2', 'assistant'),
    ];
    const result = buildLastResortProjection({
      messages,
      currentTokens: 2000,
      effectiveContextWindow: 1000,
    });

    expect(result?.droppedMessages.every((item) => !isReactiveCompactSyntheticId(item.id))).toBe(
      true,
    );
  });

  it('最后一条 user 位于首组时不兜底（空历史只剩本轮请求）', () => {
    const result = buildLastResortProjection({
      messages: [message('u1', 'user'), message('a1', 'assistant')],
      currentTokens: 5000,
      effectiveContextWindow: 1000,
    });

    expect(result).toBeNull();
  });

  it('只有一组可丢时返回 null，保留调用方原有报错路径', () => {
    const result = buildLastResortProjection({
      messages: [message('u1', 'user'), message('u2', 'user')],
      currentTokens: 5000,
      effectiveContextWindow: 1000,
    });

    expect(result).toBeNull();
  });

  it('上游上报值高于本地估算时按上报值计算要释放的 token', () => {
    // 五组（最后一组含 u5，作为当前请求）：本地估算只有 500，远低于上报的 2000。
    const messages = [
      message('u1', 'user', 400),
      message('a1', 'assistant', 400),
      message('a2', 'assistant', 400),
      message('a3', 'assistant', 400),
      message('a4', 'assistant', 400),
      message('u5', 'user', 400),
    ];
    const result = buildLastResortProjection({
      messages,
      currentTokens: 2000,
      effectiveContextWindow: 1000,
    });

    // target 500、需释放 1500：可丢的 4 组累计只有 400，丢到上限即停。
    expect(result?.tokensBefore).toBe(2000);
    expect(realIds(result?.droppedMessages ?? [])).toEqual(['u1', 'a1', 'a2', 'a3']);
    expect(realIds(result?.projectedMessages ?? [])).toEqual(['a4', 'u5']);
  });

  it('保留最后一条 user 之后全部的消息（含 assistant 尾巴）', () => {
    const messages = [
      message('u1', 'user'),
      message('a1', 'assistant'),
      message('u2', 'user'),
      message('a2', 'assistant'),
      message('a3', 'assistant'),
    ];
    const result = buildLastResortProjection({
      messages,
      currentTokens: 5000,
      effectiveContextWindow: 1000,
    });

    expect(realIds(result?.droppedMessages ?? [])).toEqual(['u1']);
    expect(realIds(result?.projectedMessages ?? [])).toEqual(['a1', 'u2', 'a2', 'a3']);
  });

  it('模型目标比例合法时覆盖默认 50%', () => {
    const messages = [
      message('u1', 'user'),
      message('a1', 'assistant'),
      message('u2', 'user'),
      message('a2', 'assistant'),
    ];
    const result = buildLastResortProjection({
      messages,
      currentTokens: 2000,
      effectiveContextWindow: 1000,
      targetRatio: 0.25,
    });

    expect(result?.targetTokens).toBe(250);
  });

  it.each([2, 0, -0.5, Number.NaN])('非法目标比例 %s 回落到 50%%', (ratio) => {
    const messages = [
      message('u1', 'user'),
      message('a1', 'assistant'),
      message('u2', 'user'),
      message('a2', 'assistant'),
    ];
    const result = buildLastResortProjection({
      messages,
      currentTokens: 2000,
      effectiveContextWindow: 1000,
      targetRatio: ratio,
    });

    expect(result?.targetTokens).toBe(Math.floor(1000 * LAST_RESORT_TARGET_RATIO));
  });

  it('窗口未知或历史为空时不做兜底', () => {
    const messages = [message('u1', 'user'), message('a1', 'assistant')];
    expect(
      buildLastResortProjection({ messages, currentTokens: 2000, effectiveContextWindow: 0 }),
    ).toBeNull();
    expect(
      buildLastResortProjection({
        messages: [],
        currentTokens: 2000,
        effectiveContextWindow: 1000,
      }),
    ).toBeNull();
  });

  it('估算口径与压缩尾部预算一致（4 字符 / token）', () => {
    expect(estimateHistoryTokens([message('u1', 'user', 400)])).toBe(100);
  });
});
