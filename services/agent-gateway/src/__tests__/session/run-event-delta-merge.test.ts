import { describe, expect, it } from 'vitest';
import type { RunEvent } from '@openAwork/shared';
import {
  accumulateDeltaText,
  mergeAdjacentRunEventDeltas,
  type MergeableRunEventEntry,
} from '../../session/run-event-delta-merge.js';

let seqCounter = 0;

function entry(event: RunEvent): MergeableRunEventEntry {
  seqCounter += 1;
  return {
    event,
    meta: { clientRequestId: 'req-1', seq: seqCounter },
    sessionId: 'sess-1',
    seq: seqCounter,
  };
}

function toolDelta(toolCallId: string, inputDelta: string): MergeableRunEventEntry {
  return entry({ type: 'tool_call_delta', toolCallId, toolName: 'bash', inputDelta });
}

function thinkDelta(delta: string, itemId?: string): MergeableRunEventEntry {
  return entry({ type: 'thinking_delta', delta, ...(itemId === undefined ? {} : { itemId }) });
}

function textDelta(delta: string): MergeableRunEventEntry {
  return entry({ type: 'text_delta', delta });
}

function deltaOf(item: MergeableRunEventEntry): string {
  if (item.event.type === 'tool_call_delta') return item.event.inputDelta;
  if (item.event.type === 'thinking_delta') return item.event.delta;
  if (item.event.type === 'text_delta') return item.event.delta;
  return '';
}

describe('run-event-delta-merge', () => {
  /**
   * 最重要的不变量：合并前后「按消费侧方式累加」得到的文本必须逐字节相同。
   *
   * 消费侧（`stream-recovery.ts` / `use-conversation-stream.ts`）都是
   * `previous + delta`，所以只要累加结果相同，客户端一行都不用改。
   */
  it('合并前后累加结果逐字节相同（随机 200 组）', () => {
    const alphabet = ['a', 'b', '中', '🙂', '"', '\\', '\n', '{"key":', '1}', ''];
    const pick = (): string => alphabet[Math.floor(Math.random() * alphabet.length)] ?? '';

    for (let round = 0; round < 200; round += 1) {
      const items: MergeableRunEventEntry[] = [];
      const kindCount = 1 + Math.floor(Math.random() * 5);
      for (let index = 0; index < kindCount; index += 1) {
        const roll = Math.random();
        const repeat = 1 + Math.floor(Math.random() * 6);
        for (let n = 0; n < repeat; n += 1) {
          if (roll < 0.45) {
            items.push(toolDelta(`call-${index}`, pick()));
          } else if (roll < 0.9) {
            items.push(thinkDelta(pick(), `item-${index}`));
          } else {
            items.push(textDelta(pick()));
          }
        }
      }

      const before = accumulateDeltaText(items);
      const merged = mergeAdjacentRunEventDeltas(items);
      const after = accumulateDeltaText(merged);

      expect([...after.entries()].sort()).toEqual([...before.entries()].sort());
      // 合并只会减少条目，不会增加
      expect(merged.length).toBeLessThanOrEqual(items.length);
    }
  });

  it('相邻同 toolCallId 的输入片段被合并为一条', () => {
    const merged = mergeAdjacentRunEventDeltas([
      toolDelta('call-a', '{"comm'),
      toolDelta('call-a', 'and":"ls"'),
      toolDelta('call-a', '}'),
    ]);

    expect(merged).toHaveLength(1);
    expect(deltaOf(merged[0]!)).toBe('{"command":"ls"}');
    expect((merged[0]!.event as { mergedCount?: number }).mergedCount).toBe(3);
  });

  it('不同 toolCallId 之间不合并', () => {
    const merged = mergeAdjacentRunEventDeltas([
      toolDelta('call-a', 'A1'),
      toolDelta('call-a', 'A2'),
      toolDelta('call-b', 'B1'),
      toolDelta('call-b', 'B2'),
    ]);

    expect(merged).toHaveLength(2);
    expect(deltaOf(merged[0]!)).toBe('A1A2');
    expect(deltaOf(merged[1]!)).toBe('B1B2');
  });

  it('不同 reasoning block（itemId）之间不合并', () => {
    const merged = mergeAdjacentRunEventDeltas([
      thinkDelta('x', 'item-1'),
      thinkDelta('y', 'item-1'),
      thinkDelta('z', 'item-2'),
    ]);

    expect(merged).toHaveLength(2);
    expect(deltaOf(merged[0]!)).toBe('xy');
    expect(deltaOf(merged[1]!)).toBe('z');
  });

  it('中间夹入其他事件类型时断开（保证累加顺序不变）', () => {
    const merged = mergeAdjacentRunEventDeltas([
      thinkDelta('前'),
      textDelta('正文'),
      thinkDelta('后'),
    ]);

    expect(merged).toHaveLength(3);
    expect(merged.map(deltaOf)).toEqual(['前', '正文', '后']);
  });

  it('text_delta 永不合并（保留首个 token 的时间观测点）', () => {
    const merged = mergeAdjacentRunEventDeltas([textDelta('a'), textDelta('b'), textDelta('c')]);
    expect(merged).toHaveLength(3);
  });

  it('tool_progress / terminal_output 永不合并（滚动快照语义）', () => {
    const progress = (output: string): MergeableRunEventEntry =>
      entry({
        type: 'tool_progress',
        toolCallId: 'call-p',
        toolName: 'bash',
        subTools: [{ index: 0, tool: 'bash', status: 'running', partialOutput: output }],
        completedCount: 0,
        totalCount: 1,
      });

    const merged = mergeAdjacentRunEventDeltas([progress('x'), progress('y')]);
    expect(merged).toHaveLength(2);
  });

  it('单条不合并，且返回新数组（不修改入参）', () => {
    const input = [toolDelta('call-a', 'solo')];
    const merged = mergeAdjacentRunEventDeltas(input);
    expect(merged).toHaveLength(1);
    expect(merged).not.toBe(input);
    expect(input[0]!.event).toEqual({
      type: 'tool_call_delta',
      toolCallId: 'call-a',
      toolName: 'bash',
      inputDelta: 'solo',
    });
  });

  it('帧的 seq / meta 取组内第一条', () => {
    const first = toolDelta('call-a', 'x');
    const second = toolDelta('call-a', 'y');
    const merged = mergeAdjacentRunEventDeltas([first, second]);

    expect(merged).toHaveLength(1);
    expect(merged[0]!.seq).toBe(first.seq);
    expect(merged[0]!.meta).toEqual(first.meta);
  });

  it('帧保留第一条的 eventId / occurredAt', () => {
    const first = entry({
      type: 'tool_call_delta',
      toolCallId: 'call-a',
      toolName: 'bash',
      inputDelta: 'x',
      eventId: 'evt-first',
      occurredAt: 1000,
    });
    const second = entry({
      type: 'tool_call_delta',
      toolCallId: 'call-a',
      toolName: 'bash',
      inputDelta: 'y',
      eventId: 'evt-second',
      occurredAt: 2000,
    });
    const merged = mergeAdjacentRunEventDeltas([first, second]);

    const event = merged[0]!.event as { eventId?: string; occurredAt?: number };
    expect(event.eventId).toBe('evt-first');
    expect(event.occurredAt).toBe(1000);
  });

  it('不修改入参的事件对象（纯函数）', () => {
    const first = toolDelta('call-a', 'x');
    const originalEvent = { ...first.event };
    mergeAdjacentRunEventDeltas([first, toolDelta('call-a', 'y')]);
    expect(first.event).toEqual(originalEvent);
  });

  it('空数组安全', () => {
    expect(mergeAdjacentRunEventDeltas([])).toEqual([]);
  });
});
