import { describe, expect, it } from 'vitest';
import type { SessionEvent } from '../../session/session-event.js';
import { aggregateSessionEntries } from '../../session/session-entry.js';
import { mergeAdjacentSessionEntryDeltas } from '../../session/session-entry-delta-merge.js';

function event<T extends SessionEvent['type']>(
  id: string,
  type: T,
  timestamp: number,
  extra: Record<string, unknown>,
): Extract<SessionEvent, { type: T }> {
  return { id, type, timestamp, ...extra } as Extract<SessionEvent, { type: T }>;
}

describe('mergeAdjacentSessionEntryDeltas', () => {
  it('空数组与单条输入原样返回', () => {
    expect(mergeAdjacentSessionEntryDeltas([])).toEqual([]);
    const single = [event('e1', 'text.delta', 1, { delta: 'a' })];
    const merged = mergeAdjacentSessionEntryDeltas(single);
    expect(merged).toEqual(single);
    expect(merged).not.toBe(single);
  });

  it('合并相邻 text.delta，沿用第一条 id/timestamp 并累加 delta', () => {
    const merged = mergeAdjacentSessionEntryDeltas([
      event('e1', 'text.delta', 100, { delta: '你' }),
      event('e2', 'text.delta', 200, { delta: '好' }),
      event('e3', 'text.delta', 300, { delta: '！' }),
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({
      id: 'e1',
      type: 'text.delta',
      timestamp: 100,
      delta: '你好！',
    });
  });

  it('合并相邻 reasoning.delta', () => {
    const merged = mergeAdjacentSessionEntryDeltas([
      event('e1', 'reasoning.delta', 100, { delta: '先看' }),
      event('e2', 'reasoning.delta', 200, { delta: '日志' }),
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({ type: 'reasoning.delta', delta: '先看日志' });
  });

  it('只合并 callID 相同的相邻 tool.input.delta', () => {
    const merged = mergeAdjacentSessionEntryDeltas([
      event('e1', 'tool.input.delta', 1, { callID: 'call-a', delta: '{"a":' }),
      event('e2', 'tool.input.delta', 2, { callID: 'call-a', delta: '1}' }),
      event('e3', 'tool.input.delta', 3, { callID: 'call-b', delta: '{}' }),
    ]);
    expect(merged).toHaveLength(2);
    expect(merged[0]).toMatchObject({ callID: 'call-a', delta: '{"a":1}' });
    expect(merged[1]).toMatchObject({ callID: 'call-b', delta: '{}' });
  });

  it('不跨边界事件或不同类型 delta 合并', () => {
    const events: SessionEvent[] = [
      event('e1', 'text.started', 1, {}),
      event('e2', 'text.delta', 2, { delta: 'a' }),
      event('e3', 'reasoning.delta', 3, { delta: 'b' }),
      event('e4', 'text.delta', 4, { delta: 'c' }),
      event('e5', 'text.ended', 5, { text: 'ac' }),
    ];
    expect(mergeAdjacentSessionEntryDeltas(events)).toEqual(events);
  });

  it('不修改入参对象', () => {
    const first = event('e1', 'reasoning.delta', 1, { delta: 'a' });
    const second = event('e2', 'reasoning.delta', 2, { delta: 'b' });
    mergeAdjacentSessionEntryDeltas([first, second]);
    expect(first.delta).toBe('a');
    expect(second.delta).toBe('b');
  });

  it('合并前后 aggregateSessionEntries 聚合结果逐字段一致', () => {
    const events: SessionEvent[] = [
      event('s0', 'step.started', 100, {
        model: { id: 'm', providerID: 'p' },
      }),
      event('s1', 'reasoning.started', 110, {}),
      event('s2', 'reasoning.delta', 120, { delta: '思考' }),
      event('s3', 'reasoning.delta', 130, { delta: '过程' }),
      event('s4', 'text.started', 140, {}),
      event('s5', 'text.delta', 150, { delta: '正' }),
      event('s6', 'text.delta', 160, { delta: '文' }),
      event('s7', 'step.ended', 170, {
        reason: 'stop',
        cost: 0,
        tokens: { input: 1, output: 2, reasoning: 3, cache: { read: 0, write: 0 } },
      }),
    ];

    const mergedEvents = mergeAdjacentSessionEntryDeltas(events);
    expect(mergedEvents).toHaveLength(6);
    expect(aggregateSessionEntries(mergedEvents)).toEqual(aggregateSessionEntries(events));
  });
});
