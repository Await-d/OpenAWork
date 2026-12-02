import type { ChatMessage } from './message-model.js';
import { joinReasoningBlocks } from './message-coercion.js';
import { areSnapshotMessagesEquivalent, hasOverlappingPartIds } from './message-equivalence.js';
import { readAssistantTracePayload } from './trace-codec.js';

/**
 * When a stream finishes (onDone), the finalized assistant message should replace
 * any pre-existing partial assistant message from the snapshot rather than being
 * appended as a duplicate.
 *
 * Primary: uses part IDs for matching (opencode pattern).
 * Fallback: uses tool-call overlap, text-prefix, or reasoning-prefix heuristics.
 *
 * **位置不变量（仅收尾路径，`placeAtTurnTail: true`）**：定稿消息必须是它所在回合的
 * 最后一条消息。回合内随时会插入 assistant 形式的事件卡（权限申请、工具结果、
 * 压缩标记等），它们排在被匹配的正文轮之后；若定稿消息原地替换在事件卡之前，
 * 它就不再是「最新消息」——
 *   - `latestAssistantMessageId` 会指向事件卡，最新回复被当成历史消息折叠
 *     （`CollapsibleAssistantContent`），高度骤降后浏览器把 `scrollTop` 钳上去，
 *     视口停在历史位置、自动跟随被挂起；
 *   - 「回到底部」只能回到那条事件卡（列表结尾停在更早的问答）。
 * 这正是「实时对话结束后跳到历史、刷新后又正常」的来源：服务端顺序里定稿回复
 * 本来就是回合最后一条。见 `placeMessageAtTurnTail`。
 *
 * **轮次提交（`commitStreamingRound`）不得传这个开关**：轮边界上把某一轮搬到回合
 * 末尾会打乱已提交轮次的时间顺序，那条路径必须保留「原位替换」语义。
 */
export interface ReplaceOrAppendStreamedMessageOptions {
  /**
   * 把结果消息落到它所在回合的末尾（下一条用户消息之前）。
   *
   * 只有收尾（`finalizeStreamMessage`）需要：回合内可能残留排在正文轮之后的
   * 事件卡，定稿消息留在卡片之前就不再是「最新消息」。
   */
  readonly placeAtTurnTail?: boolean;
}

export function replaceOrAppendStreamedAssistantMessage(
  previousMessages: ChatMessage[],
  onDoneMessage: ChatMessage,
  streamToolCallIds: ReadonlySet<string>,
  options?: ReplaceOrAppendStreamedMessageOptions,
): ChatMessage[] {
  const placeAtTurnTail = (messages: ChatMessage[]): ChatMessage[] =>
    options?.placeAtTurnTail === true
      ? placeMessageAtTurnTail(messages, onDoneMessage.id)
      : messages;

  const exactIndex = previousMessages.findIndex((message) => message.id === onDoneMessage.id);
  if (exactIndex >= 0) {
    return placeAtTurnTail([
      ...previousMessages.slice(0, exactIndex),
      onDoneMessage,
      ...previousMessages.slice(exactIndex + 1),
    ]);
  }

  // Scan the most recent assistant messages (not just the very last one)
  // to handle cases where interleaved event cards (permission events,
  // compaction cards, etc.) sit between the streaming placeholder and
  // the final committed message. Only count trace-bearing messages
  // toward the limit so a burst of event cards doesn't exhaust the budget.
  let traceMessagesChecked = 0;
  const maxTraceMessagesToCheck = 5;

  for (let i = previousMessages.length - 1; i >= 0; i--) {
    const msg = previousMessages[i]!;
    if (msg.role === 'user') break;
    if (msg.role !== 'assistant') continue;

    /**
     * **同轮强身份优先**：`clientRequestId` 字面相等即明确是同一轮 —— 终轮沿用
     * base、中间轮用 `<base>:assistant:<n>`（见 `request-id.ts`），相等就只能是
     * 同一轮的两份副本。此时必须**替换**而不是追加。
     *
     * ## 为什么这条不能省
     *
     * 下面所有判据对「正文/思考分片」都是失效的：这类分片的 `id` 是
     * `${messageId}:text` / `${messageId}:reasoning:<n>`（`trace-codec.ts` 的
     * `partsFromAssistantTrace`、`appendStreamingTextDelta`），**绑的是消息 id**，
     * 而两份副本的消息 id 必然不同 → `hasOverlappingPartIds` 必然 false。
     * 工具分片靠 `toolCallId` 尚能对齐，但纯正文轮没有工具；此时只剩
     * 「文本前缀」这一条启发式，而它要求 `onDoneText.startsWith(existingText)` ——
     * 新提交的那份只要**比已存在的那条短**（截断、或分片重建后少了尾巴）就不命中，
     * 于是追加成第二条：同一段回复渲染两遍，且旧那条的工具卡因为没了归属而
     * 永久停在「执行中」。
     *
     * `areSnapshotMessagesEquivalent` 兜不住这一点：它在两侧 `clientRequestId`
     * **相等**时不会直接判等价，而是继续比正文；正文有差异就返回 false。
     *
     * ## 位置：放在所有启发式之前
     *
     * 这条是 O(1) 字符串比较，且是**唯一**对「正文 / 思考分片」有效的身份判据
     * （其余判据要么依赖分片 id，要么是正文启发式）。放在最前面既省掉后面的
     * trace 解析，也让「是不是同一轮」优先于任何内容相似度判断。
     *
     * ## 代价：它「取最新」，而不是报错
     *
     * 两条 `clientRequestId` 相同的消息按定义就是同一轮（`request-id.ts`：终轮用
     * base、中间轮用 `<base>:assistant:<n>`），所以替换是对的。但**若轮次号本身
     * 算错了**（`resolveCommitRoundIndex` 把两轮算成同一个号），这里就会用后一轮
     * 覆盖前一轮 —— 症状从「重复」变成「少了一轮内容」，反而更难排查。
     *
     * 判别方法：现场若是「内容丢失」而非「重复」，先查那两轮的 `clientRequestId`
     * 是否真的相等。相等即说明轮次号算源出了问题，应去修
     * `resolveCommitRoundIndex`（`run-session-attach-effect.ts`），**不要**放宽
     * 或删掉这里。
     */
    if (
      msg.clientRequestId &&
      onDoneMessage.clientRequestId &&
      msg.clientRequestId === onDoneMessage.clientRequestId
    ) {
      return placeMessageAtTurnTail(
        [...previousMessages.slice(0, i), onDoneMessage, ...previousMessages.slice(i + 1)],
        onDoneMessage.id,
      );
    }

    // Primary: check for overlapping part IDs (deterministic, no heuristics).
    if (hasOverlappingPartIds(msg.parts, onDoneMessage.parts)) {
      return placeMessageAtTurnTail(
        [...previousMessages.slice(0, i), onDoneMessage, ...previousMessages.slice(i + 1)],
        onDoneMessage.id,
      );
    }

    // Fallback: heuristic checks for messages without parts.
    const existingTrace = readAssistantTracePayload(msg);
    if (!existingTrace) {
      if (msg.content.trim() === onDoneMessage.content.trim() && onDoneMessage.content.trim()) {
        return placeMessageAtTurnTail(
          [...previousMessages.slice(0, i), onDoneMessage, ...previousMessages.slice(i + 1)],
          onDoneMessage.id,
        );
      }
      continue;
    }

    traceMessagesChecked++;
    if (streamToolCallIds.size > 0) {
      const existingIds = new Set(
        existingTrace.toolCalls.map((tc) => tc.toolCallId).filter(Boolean),
      );
      if ([...streamToolCallIds].some((id) => existingIds.has(id))) {
        return placeMessageAtTurnTail(
          [...previousMessages.slice(0, i), onDoneMessage, ...previousMessages.slice(i + 1)],
          onDoneMessage.id,
        );
      }
    }

    const onDoneTrace = readAssistantTracePayload(onDoneMessage);
    if (onDoneTrace) {
      // Text prefix match.
      const existingText = existingTrace.text.trim();
      const onDoneText = onDoneTrace.text.trim();
      if (
        existingText.length > 0 &&
        onDoneText.length >= existingText.length &&
        onDoneText.startsWith(existingText)
      ) {
        return placeMessageAtTurnTail(
          [...previousMessages.slice(0, i), onDoneMessage, ...previousMessages.slice(i + 1)],
          onDoneMessage.id,
        );
      }

      // Reasoning block prefix match.
      const existingReasoning = joinReasoningBlocks(existingTrace.reasoningBlocks);
      const onDoneReasoning = joinReasoningBlocks(onDoneTrace.reasoningBlocks);
      if (
        existingReasoning.length > 0 &&
        onDoneReasoning.length >= existingReasoning.length &&
        onDoneReasoning.startsWith(existingReasoning)
      ) {
        return placeMessageAtTurnTail(
          [...previousMessages.slice(0, i), onDoneMessage, ...previousMessages.slice(i + 1)],
          onDoneMessage.id,
        );
      }
    }

    // Also check snapshot equivalence as a last-resort fallback — handles
    // the race between finalizeStreamMessage (local ID) and a subsequent
    // reload that already replaced the message with the server version.
    if (areSnapshotMessagesEquivalent(msg, onDoneMessage)) {
      return placeMessageAtTurnTail(
        [...previousMessages.slice(0, i), onDoneMessage, ...previousMessages.slice(i + 1)],
        onDoneMessage.id,
      );
    }

    if (traceMessagesChecked >= maxTraceMessagesToCheck) break;
  }

  // 追加新消息，但先检查是否已经存在相同 ID
  const result = [...previousMessages, onDoneMessage];

  // 去重：如果 onDoneMessage.id 已经存在，移除旧的
  const seen = new Set<string>();
  const deduplicated: ChatMessage[] = [];
  for (const message of result) {
    if (!seen.has(message.id)) {
      seen.add(message.id);
      deduplicated.push(message);
    }
  }

  return placeMessageAtTurnTail(deduplicated, onDoneMessage.id);
}

/**
 * 把指定消息移到**它所在回合的末尾**（下一条用户消息之前；回合还没结束就是数组末尾）。
 *
 * 回合内可能有排在正文轮之后的事件卡（权限 / 工具结果 / 压缩标记），它们以
 * assistant 消息形式插入。定稿消息若原地留在这些卡片之前，就不再是「最新消息」，
 * 会连带触发折叠与滚动跟随挂起（见 `replaceOrAppendStreamedAssistantMessage` 的
 * 位置不变量）。已经在末尾时原样返回，保证重复调用幂等。
 */
function placeMessageAtTurnTail(messages: ChatMessage[], messageId: string): ChatMessage[] {
  const index = messages.findIndex((message) => message.id === messageId);
  if (index < 0) return messages;

  let turnEnd = messages.length;
  for (let cursor = index + 1; cursor < messages.length; cursor += 1) {
    if (messages[cursor]?.role === 'user') {
      turnEnd = cursor;
      break;
    }
  }
  if (index === turnEnd - 1) return messages;

  const next = [...messages];
  const [entry] = next.splice(index, 1);
  if (entry === undefined) return messages;
  next.splice(turnEnd - 1, 0, entry);
  return next;
}
