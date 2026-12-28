import type { SessionEvent } from './session-event.js';

/**
 * 把同一 flush 批次内「相邻且同类型」的流式 delta 合并成一条 `session_entry`。
 *
 * 背景：`persistStreamChunkAsSessionEvents` 对每个上游 chunk 都会落一到两行，
 * 其中 `reasoning.delta` / `text.delta` / `tool.input.delta` 占绝大多数。这些
 * 事件的消费语义都只是**纯字符串拼接**（`aggregateSessionEntries` 对同类 delta
 * 做 `+=`），所以把相邻片段合成一条与逐条写入**逐字节等价**。
 *
 * 四条约束：
 *
 * 1. 只合并**相邻**同语义条目：中间夹了任何其它事件（含 `started` / `ended`、
 *    另一种 delta 或另一个 toolCallId）就断开，确保拼接顺序与原序列一致。
 * 2. 合并帧沿用组内**第一条**的 `id` / `timestamp` / `metadata`，只累加 `delta`。
 * 3. 不修改入参对象（纯函数），调用方可以复用原数组。
 * 4. 合并后 `session_entry` 没有对外暴露的 seq 游标 —— `seq` 在落库时按新行数
 *    重排即可（见 `flushPendingSessionEntryQueue`），`replaySessionEntries` 只按
 *    顺序聚合，不依赖逐条 seq。
 */
export function mergeAdjacentSessionEntryDeltas(events: readonly SessionEvent[]): SessionEvent[] {
  if (events.length < 2) return [...events];

  const merged: SessionEvent[] = [];
  for (const event of events) {
    const previous = merged[merged.length - 1];
    const combined = previous ? mergeTwo(previous, event) : null;
    if (combined) {
      merged[merged.length - 1] = combined;
    } else {
      merged.push(event);
    }
  }
  return merged;
}

function mergeTwo(previous: SessionEvent, current: SessionEvent): SessionEvent | null {
  if (previous.type === 'text.delta' && current.type === 'text.delta') {
    return { ...previous, delta: previous.delta + current.delta };
  }
  if (previous.type === 'reasoning.delta' && current.type === 'reasoning.delta') {
    return { ...previous, delta: previous.delta + current.delta };
  }
  if (
    previous.type === 'tool.input.delta' &&
    current.type === 'tool.input.delta' &&
    previous.callID === current.callID
  ) {
    return { ...previous, delta: previous.delta + current.delta };
  }
  return null;
}
