import type { RunEvent } from '@openAwork/shared';

/**
 * 把同一 flush 批次内「相邻且可合并」的 delta 条目合并为一条帧。
 *
 * 背景：`session_run_events` 每收到一个上游 chunk 就落一行，而 `tool_call_delta`
 * 与 `thinking_delta` 合计占参照库 94% 的行数。这两类的内容都是**纯字符串拼接**
 * 语义（客户端 `previous + delta`），因此把同一批次内的连续片段合成一条，语义等价。
 *
 * 三条不能破的约束：
 *
 * 1. **只合并相邻同键**。中间夹了任何别的条目（哪怕同类型的另一个 toolCallId）就断开。
 *    这保证累加顺序与原始序列逐字节一致。
 * 2. **帧占组内第一条的 seq**。客户端的 `runEventAfterSeq` 是按值比较的排他游标，
 *    不假设 seq 连续（`useGatewayClient.ts` 的去重键是 `run-seq:${requestId}:${seq}`），
 *    因此跳号安全。
 * 3. **不碰 `text_delta`**。它只占 4.7%，而合并会让「首个 token 时间」的观测推迟最多
 *    一个 flush 窗口；收益不抵风险。
 *
 * 合并后额外带上 `mergedCount`（原始条目数），用于审计与「合并率」观测。
 */

/** 可合并的条目形状（与 `SequencedRunEvent` 同构，抽出来是为了让纯函数可单测）。 */
export interface MergeableRunEventEntry {
  event: RunEvent;
  /**
   * 事件元数据。类型放宽为 `object`：调用方的 `PublishRunEventMeta` 是具名接口
   * （无 index signature），若这里要求 `Record<string, unknown>` 会与它不兼容。
   * 本模块只**原样透传** `meta`（合并时取第一条），从不读取其中任何字段。
   */
  meta: object;
  sessionId: string;
  seq: number;
}

/**
 * 哪些类型参与合并。
 *
 * `tool_progress` / `terminal_output` 不在此列：它们本身就是滚动快照，
 * 合并会改变 UI 语义（保留最后一条才是有意义的，但那是丢弃而非合并）。
 */
const MERGEABLE_DELTA_TYPES: ReadonlySet<RunEvent['type']> = new Set<RunEvent['type']>([
  'tool_call_delta',
  'thinking_delta',
]);

/**
 * 合并键：同键且相邻才合并。
 *
 * 判据来自协议定义（`packages/shared/src/index.ts`）：
 * - `tool_call_delta` 用 `toolCallId` 区分不同工具调用
 * - `thinking_delta` 用 `itemId` 区分不同 reasoning block（缺省视为同一个）
 *
 * 返回 `null` 表示「该类型不参与合并」。
 */
function resolveMergeKey(event: RunEvent): string | null {
  if (!MERGEABLE_DELTA_TYPES.has(event.type)) return null;
  if (event.type === 'tool_call_delta') {
    return `${event.type}\u0000${event.toolCallId}`;
  }
  if (event.type === 'thinking_delta') {
    return `${event.type}\u0000${event.itemId ?? ''}`;
  }
  return null;
}

/** 取一段 delta 文本（用于拼接）；取不到返回 null 表示不可合并。 */
function readDeltaText(event: RunEvent): string | null {
  if (event.type === 'tool_call_delta') return event.inputDelta;
  if (event.type === 'thinking_delta') return event.delta;
  return null;
}

/**
 * 合并两个相邻条目。调用方必须已确认二者 `resolveMergeKey` 相同且都非 null。
 *
 * 帧的取值规则（全部取**第一条**的，只把 delta 文本累加）：
 * - `seq` / `eventId` / `occurredAt` / 其余元数据 → 第一条
 * - delta 文本 → 拼接
 * - `mergedCount` → 两条的 `mergedCount` 之和（首条缺省为 1）
 */
function mergeTwo(
  base: MergeableRunEventEntry,
  incoming: MergeableRunEventEntry,
): MergeableRunEventEntry {
  const baseText = readDeltaText(base.event);
  const incomingText = readDeltaText(incoming.event);
  if (baseText === null || incomingText === null) {
    // 理论上不可达（调用方已过滤）；防御性返回原条目，绝不产生半合并结果。
    return base;
  }

  const mergedCount = readMergedCount(base.event) + readMergedCount(incoming.event);

  const mergedEvent: RunEvent =
    base.event.type === 'tool_call_delta'
      ? {
          ...base.event,
          inputDelta: baseText + incomingText,
          mergedCount,
        }
      : base.event.type === 'thinking_delta'
        ? {
            ...base.event,
            delta: baseText + incomingText,
            mergedCount,
          }
        : base.event;

  return { ...base, event: mergedEvent };
}

/** 读取已有的 `mergedCount`（首次合并的条目没有该字段，视为 1）。 */
function readMergedCount(event: RunEvent): number {
  const raw = Reflect.get(event, 'mergedCount');
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : 1;
}

/**
 * 合并一批条目。输入按**时间顺序**（seq 升序）排列，输出保持该顺序。
 *
 * 纯函数：不修改入参，不读写任何外部状态。
 */
export function mergeAdjacentRunEventDeltas<T extends MergeableRunEventEntry>(
  items: readonly T[],
): T[] {
  if (items.length < 2) return [...items];

  const merged: T[] = [];
  for (const item of items) {
    const previous = merged[merged.length - 1];
    if (previous) {
      const previousKey = resolveMergeKey(previous.event);
      const currentKey = resolveMergeKey(item.event);
      if (previousKey !== null && previousKey === currentKey) {
        merged[merged.length - 1] = mergeTwo(previous, item) as T;
        continue;
      }
    }
    merged.push(item);
  }
  return merged;
}

/**
 * 还原合并前的内容（仅用于测试与审计）。
 *
 * 不是「拆回原来的 N 条」（原始边界已不可恢复），而是证明**累加语义等价**：
 * 把合并后的序列逐条按消费side的方式累加，得到的文本必须与合并前相同。
 */
export function accumulateDeltaText(items: readonly MergeableRunEventEntry[]): Map<string, string> {
  const acc = new Map<string, string>();
  for (const item of items) {
    const key = resolveMergeKey(item.event);
    const text = readDeltaText(item.event);
    if (key === null || text === null) continue;
    acc.set(key, `${acc.get(key) ?? ''}${text}`);
  }
  return acc;
}
