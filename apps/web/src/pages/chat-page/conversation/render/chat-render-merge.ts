import type { ChatRenderEntry } from '../../../../components/chat/message/chat-message-group-list.js';
import { compareOrderedIds } from '../../../../components/conversation-runtime/messages/ordered-id.js';
import { isDerivedAssistantRequestId } from '../../../../components/conversation-runtime/messages/request-id.js';
import {
  parseAssistantEventContent,
  readAssistantTracePayload,
} from '../../../../components/conversation-runtime/messages/support.js';

/** Matches the `msg_` ordered-id prefix (mirrors `ordered-id.ts`). */
const ORDERED_MESSAGE_ID_PATTERN = /^msg_[0-9a-f]{12}/;

/**
 * Ordered ids (`msg_<12-hex-timestamp><14-random>` — see `ordered-id.ts`) sort
 * lexicographically by creation time, which makes them a *stronger* ordering
 * signal than `createdAt`.
 *
 * The live overlay's `createdAt` is the **request** start: neither the gateway
 * nor the client records a per-round start time, so the streaming bubble always
 * looks older than the rounds of that same request that were already committed.
 * Comparing timestamps directly therefore hoisted the streaming bubble above its
 * own earlier rounds mid-stream.
 *
 * Returns null when either side is not an ordered id (e.g. ids written by an
 * older gateway), so callers can fall back to timestamps.
 */
function compareOrderedMessageIds(left: string, right: string): number | null {
  if (!ORDERED_MESSAGE_ID_PATTERN.test(left) || !ORDERED_MESSAGE_ID_PATTERN.test(right)) {
    return null;
  }
  return compareOrderedIds(left, right);
}

function toComparableTimestamp(value: number | string | undefined): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function hasSameVisibleText(left: string, right: string): boolean {
  const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
  const a = normalize(left);
  const b = normalize(right);
  if (a.length === 0 || b.length === 0) return false;
  if (a === b) return true;
  if (a.length < 8 || b.length < 8) return false;
  return a.length < b.length ? b.startsWith(a) : a.startsWith(b);
}

/**
 * Index of the last user message, or -1 when the transcript has none. The live
 * assistant overlay must always render after it: the bubble answers that turn.
 */
function findLastUserEntryIndex(entries: ChatRenderEntry[]): number {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (entries[index]?.message.role === 'user') {
      return index;
    }
  }
  return -1;
}

function visibleAssistantText(message: ChatRenderEntry['message']): string {
  if (message.role !== 'assistant') return message.content;
  const trace = readAssistantTracePayload(message);
  return trace?.text ?? message.content;
}

export function mergeStreamingEntryIntoHistoricalEntries(
  historicalRenderedMessageEntries: ChatRenderEntry[],
  streamingRenderedMessageEntry: ChatRenderEntry | null,
  activeStreamMessageId: string | null,
  activeStreamClientRequestId: string | null,
): ChatRenderEntry[] {
  if (!streamingRenderedMessageEntry) {
    return historicalRenderedMessageEntries;
  }

  const lastUserEntryIndex = findLastUserEntryIndex(historicalRenderedMessageEntries);
  const streamingMessage = streamingRenderedMessageEntry.message;
  const livePartIds = new Set<string>();
  const liveToolCallIds = new Set<string>();
  for (const part of streamingMessage.parts ?? []) {
    livePartIds.add(part.id);
    if (part.type === 'tool') liveToolCallIds.add(part.toolCallId);
  }

  /**
   * 实时气泡自己有没有可渲染内容。
   *
   * 「有内容」= 有任一分片，或正文非空。分片包含 `reasoning` / `text` / `tool`：
   * 只要气泡承载了其中任一种，它就不是空壳，替换历史消息是合理的（那是同一轮的
   * 重放，例如 attach 重新附着后从恢复快照重建）。
   */
  const streamingHasContent =
    (streamingMessage.parts?.length ?? 0) > 0 || streamingMessage.content.trim().length > 0;

  /**
   * 空壳气泡只在「本请求还没有任何定稿消息」时才渲染。
   *
   * 那一种情形正是它的正当用途：请求刚发出、首个 token 未到，气泡用来显示
   * 「正在对话」。一旦本请求已有定稿消息（终轮 `req`，或任一中间轮
   * `req:assistant:<n>`），再出现的空壳就只可能是 attach 重连窗口里的残留 ——
   * 渲染它既会盖住正文，也会在回合末尾多出一条假的「正在对话」。
   *
   * 判据用 `isDerivedAssistantRequestId` 覆盖中间轮：轮次边界刚提交、下一轮首个
   * delta 未到的那一帧也属于这个窗口（那里原本会闪一下空气泡）。
   */
  if (!streamingHasContent && activeStreamClientRequestId !== null) {
    const hasSettledRoundForRequest = historicalRenderedMessageEntries.some(
      (entry) =>
        entry.message.role === 'assistant' &&
        entry.message.status !== 'streaming' &&
        (entry.message.clientRequestId === activeStreamClientRequestId ||
          isDerivedAssistantRequestId(entry.message.clientRequestId, activeStreamClientRequestId)),
    );
    if (hasSettledRoundForRequest) {
      return historicalRenderedMessageEntries;
    }
  }

  // A persisted copy may only share part/tool IDs while another shares the
  // request/message ID. Collect all direct identities before replacing them.
  const strongMatchIndices = historicalRenderedMessageEntries.flatMap((entry, index) => {
    const existingMessage = entry.message;
    const matchesMessageId =
      activeStreamMessageId !== null && existingMessage.id === activeStreamMessageId;
    /**
     * 按请求 id 认亲：**空壳气泡不得顶掉已定稿的历史消息**。
     *
     * `clientRequestId` 是「请求」级身份，不是「轮」级身份 —— 而终轮的
     * `clientRequestId` 就是 base 请求 id，与实时气泡完全相同。于是收尾瞬间
     * 只要流式态又被置为 true（`done` 早于网关 `finalizeAssistant` 落库，attach
     * 在这一窗口里仍判定「有活跃流」并重新附着），一个**内容为空**的气泡就会把
     * 已经定稿的终轮正文从渲染里换成空串：
     *
     *     [ '做一下', '先看一眼现状。', '' ]   ← 终轮正文被顶掉
     *
     * 数据层是好的（`messages` 里那条终轮完整），所以切换会话 / 刷新（重建列表、
     * 不再有 overlay）立刻恢复正常 —— 现场表现就是「跑过工具的一轮结束后，最后
     * 一条回复不见了，刷新才有」。
     *
     * 因此这一路只在两种情形下成立：
     * - 气泡**有内容**（真实重放，替换是对的）；
     * - 历史那条本身就是**未定稿的空壳**（`status: 'streaming'`），替换是幂等的。
     */
    const matchesRequestId =
      streamingMessage.role === 'assistant' &&
      activeStreamClientRequestId !== null &&
      existingMessage.role === 'assistant' &&
      existingMessage.clientRequestId === activeStreamClientRequestId &&
      /**
       * **终态事实不得被覆盖**：`error` / `cancelled` 是「这次尝试失败了 / 被停止了」
       * 的记录，不是某一轮的未定稿副本。它们同样带 base 请求 id，若被后续 overlay
       * 替换掉，用户就再也看不到那条错误（`[ '做一下', '重试后的正文' ]`——错误消息
       * 整个消失），而失败原因恰恰是最需要留痕的信息。
       *
       * 只有这两类 status 可以被请求 id 认亲替换：
       * - `streaming`：同一轮的占位，替换幂等；
       * - `completed`：同一轮的重放（attach 重新附着后从恢复快照重建）。
       */
      existingMessage.status !== 'error' &&
      existingMessage.status !== 'cancelled' &&
      (streamingHasContent || existingMessage.status === 'streaming');
    const matchesTraceIdentity =
      streamingMessage.role === 'assistant' &&
      !(
        existingMessage.clientRequestId &&
        (activeStreamClientRequestId ?? streamingMessage.clientRequestId) &&
        existingMessage.clientRequestId !==
          (activeStreamClientRequestId ?? streamingMessage.clientRequestId)
      ) &&
      existingMessage.role === 'assistant' &&
      existingMessage.parts?.some(
        (part) =>
          livePartIds.has(part.id) ||
          (part.type === 'tool' && liveToolCallIds.has(part.toolCallId)),
      );
    return matchesMessageId || matchesRequestId || matchesTraceIdentity ? [index] : [];
  });

  if (strongMatchIndices.length > 0) {
    const firstMatchIndex = strongMatchIndices[0]!;
    const matchingIndices = new Set(strongMatchIndices);
    return historicalRenderedMessageEntries.flatMap((entry, index) => {
      if (index === firstMatchIndex) {
        return [streamingRenderedMessageEntry];
      }
      return matchingIndices.has(index) ? [] : [entry];
    });
  }

  // Some recovery snapshots omit clientRequestId and parts. In that shape,
  // an exact/prefix visible-text match on the most recent assistant entries
  // is the remaining identity signal. Limit it to the tail so two separate
  // historical turns with similar wording are never collapsed.
  //
  // Invariant: the live overlay answers the latest user turn, so this fallback
  // may only adopt an entry that sits AFTER the last user entry. Older entries
  // (e.g. a previous round whose reply happens to prefix the live text) must
  // never be replaced — otherwise the streaming bubble is hoisted above the
  // user message that triggered it and that older round is destroyed.
  if (streamingMessage.role === 'assistant') {
    let assistantCandidates = 0;
    for (let index = historicalRenderedMessageEntries.length - 1; index >= 0; index -= 1) {
      const existing = historicalRenderedMessageEntries[index]!.message;
      if (existing.role !== 'assistant') continue;
      const isEventCard = parseAssistantEventContent(existing.content) !== null;
      if (!isEventCard) assistantCandidates += 1;
      if (
        !isEventCard &&
        index > lastUserEntryIndex &&
        hasSameVisibleText(
          visibleAssistantText(existing),
          visibleAssistantText(streamingMessage),
        ) &&
        (!existing.clientRequestId || existing.clientRequestId === activeStreamClientRequestId) &&
        (activeStreamClientRequestId !== null || (!isEventCard && assistantCandidates === 1))
      ) {
        return historicalRenderedMessageEntries.map((entry, entryIndex) =>
          entryIndex === index ? streamingRenderedMessageEntry : entry,
        );
      }
      if (assistantCandidates >= 3) break;
    }
  }

  if (streamingMessage.role === 'assistant' && activeStreamClientRequestId) {
    let lastDerivedRoundIndex = -1;
    for (let index = 0; index < historicalRenderedMessageEntries.length; index += 1) {
      const existingMessage = historicalRenderedMessageEntries[index]!.message;
      if (
        existingMessage.role === 'assistant' &&
        isDerivedAssistantRequestId(existingMessage.clientRequestId, activeStreamClientRequestId)
      ) {
        lastDerivedRoundIndex = index;
      }
    }

    if (lastDerivedRoundIndex !== -1) {
      return [
        ...historicalRenderedMessageEntries.slice(0, lastDerivedRoundIndex + 1),
        streamingRenderedMessageEntry,
        ...historicalRenderedMessageEntries.slice(lastDerivedRoundIndex + 1),
      ];
    }
  }

  // Last resort: the live overlay is the newest round of the current request, so
  // it belongs *after* everything already in the transcript. Ordered ids give
  // the exact creation order; timestamps are only a fallback because the live
  // entry's `createdAt` is the request start (see `compareOrderedMessageIds`).
  const streamingTimestamp = toComparableTimestamp(streamingMessage.createdAt);
  // 位置判定**只用一种基准**，绝不混用：
  // 旧实现在一个 `findIndex` 里既用有序 id 比较、又对非有序 id 的条目退回时间戳，
  // 于是 UUID 形态的条目（例如权限事件卡片）会用时间戳提前截断扫描，而它的时间戳
  // 与相邻条目的 id 时间基准互相矛盾，插入位置变得不可预测。这里拆成两轮：
  // 先只看「双方都有序 id」的条目；一轮都没命中才用时间戳，且只作用于非有序 id 条目。
  const laterByOrderedIdIndex = historicalRenderedMessageEntries.findIndex((entry) => {
    const orderedComparison = compareOrderedMessageIds(entry.message.id, streamingMessage.id);
    return orderedComparison !== null && orderedComparison > 0;
  });
  const laterEntryIndex =
    laterByOrderedIdIndex !== -1
      ? laterByOrderedIdIndex
      : historicalRenderedMessageEntries.findIndex((entry) => {
          if (compareOrderedMessageIds(entry.message.id, streamingMessage.id) !== null) {
            return false;
          }
          const entryTimestamp = toComparableTimestamp(entry.message.createdAt);
          return (
            streamingTimestamp !== null &&
            entryTimestamp !== null &&
            entryTimestamp > streamingTimestamp
          );
        });
  const insertionIndex =
    laterEntryIndex === -1 ? historicalRenderedMessageEntries.length : laterEntryIndex;
  // The live bubble answers the latest user turn, so it can never be ordered
  // above it. This holds even when the placeholder's ordered id was minted
  // before the user message id (see `startStandardChatStream`) or when the
  // timestamps tie — otherwise "正在对话" would render above the question that
  // triggered it.
  const safeInsertionIndex = Math.max(insertionIndex, lastUserEntryIndex + 1);
  if (safeInsertionIndex < historicalRenderedMessageEntries.length) {
    return [
      ...historicalRenderedMessageEntries.slice(0, safeInsertionIndex),
      streamingRenderedMessageEntry,
      ...historicalRenderedMessageEntries.slice(safeInsertionIndex),
    ];
  }

  return [...historicalRenderedMessageEntries, streamingRenderedMessageEntry];
}
