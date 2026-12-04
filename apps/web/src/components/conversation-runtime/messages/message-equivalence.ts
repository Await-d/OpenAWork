import type { ChatInputImageItem, ChatMessage, ChatMessagePart } from './message-model.js';
import { getComparableCreatedAt, joinReasoningBlocks } from './message-coercion.js';
import { extractDisplayText, extractInputImages } from './message-content.js';
import { parseAssistantEventContent } from './card-codec.js';
import { resolveBaseRequestId } from './request-id.js';
import { readAssistantTracePayload } from './trace-codec.js';

const SNAPSHOT_RECONCILE_TIME_TOLERANCE_MS = 15_000;

type TraceReader = typeof readAssistantTracePayload;

/** 仅在一次快照对账内复用解析结果，避免跨调用缓存可变消息。 */
export function createSnapshotMessageComparator(): (
  left: ChatMessage,
  right: ChatMessage,
) => boolean {
  const traces = new WeakMap<Parameters<TraceReader>[0], ReturnType<TraceReader>>();
  const readTrace: TraceReader = (message) => {
    if (traces.has(message)) return traces.get(message)!;
    const trace = readAssistantTracePayload(message);
    traces.set(message, trace);
    return trace;
  };
  return (left, right) => compareSnapshotMessages(left, right, readTrace);
}

export function hasUserMessageBetween(
  messages: ChatMessage[],
  candidateIndex: number,
  snapshotIndex: number,
): boolean {
  if (candidateIndex >= snapshotIndex) {
    return false;
  }
  return messages
    .slice(candidateIndex + 1, snapshotIndex + 1)
    .some((message) => message.role === 'user');
}

export function areMessagesSeparatedByUserTurn(
  left: ChatMessage,
  right: ChatMessage,
  messages: ChatMessage[],
): boolean {
  const leftCreatedAt = getComparableCreatedAt(left.createdAt);
  const rightCreatedAt = getComparableCreatedAt(right.createdAt);
  if (leftCreatedAt === null || rightCreatedAt === null || leftCreatedAt === rightCreatedAt) {
    return false;
  }
  const lower = Math.min(leftCreatedAt, rightCreatedAt);
  const upper = Math.max(leftCreatedAt, rightCreatedAt);
  return messages.some((entry) => {
    const createdAt = getComparableCreatedAt(entry.createdAt);
    return entry.role === 'user' && createdAt !== null && createdAt > lower && createdAt < upper;
  });
}

export function areStronglyIdenticalMessages(left: ChatMessage, right: ChatMessage): boolean {
  if (left.id === right.id) return true;
  if (left.role !== right.role) return false;
  if (
    left.clientRequestId &&
    right.clientRequestId &&
    left.clientRequestId !== right.clientRequestId
  )
    return false;
  if (
    left.clientRequestId &&
    right.clientRequestId &&
    left.clientRequestId === right.clientRequestId
  ) {
    return true;
  }
  if (left.role !== 'assistant') return false;

  const leftParts = left.parts ?? [];
  const rightParts = right.parts ?? [];
  const rightPartIds = new Set(rightParts.map((part) => part.id));
  if (leftParts.some((part) => rightPartIds.has(part.id))) return true;

  const leftToolIds = new Set(
    leftParts.filter((part) => part.type === 'tool').map((part) => part.toolCallId),
  );
  const rightToolIds = new Set(
    rightParts.filter((part) => part.type === 'tool').map((part) => part.toolCallId),
  );
  if (
    leftToolIds.size > 0 &&
    rightToolIds.size > 0 &&
    [...leftToolIds].some((toolCallId) => rightToolIds.has(toolCallId))
  ) {
    return true;
  }
  return false;
}

export function areLogicalMessageDuplicates(left: ChatMessage, right: ChatMessage): boolean {
  if (areStronglyIdenticalMessages(left, right)) return true;
  if (left.role !== right.role) return false;
  // Two messages that both carry a request id but disagree on it are provably
  // different rounds: the id encodes `${requestId}:assistant:${round}`
  // (see round-request-id.ts). The fuzzy equivalence below exists only to pair a
  // local copy that predates identity stamping with its snapshot twin; it must
  // never fold two distinct rounds that happen to share their visible text.
  if (left.clientRequestId && right.clientRequestId) return false;
  return areSnapshotMessagesEquivalent(left, right);
}

/**
 * Check whether two parts arrays share at least one part ID (tool call ID,
 * text ID, reasoning ID). Used to detect equivalent messages across different
 * message IDs — e.g. the client and server may assign different message IDs
 * to the same logical turn.
 *
 * tool 分片这一项是可靠的：它的 `id` 两侧同源，都是上游 `toolCallId`
 * （实时 `upsertStreamingToolSegment`、快照 `partsFromAssistantTrace` /
 * `partsFromOrderedAssistantContent`）。`text` / `reasoning` 分片的 id 绑消息 id，
 * 跨消息必然不同，因此这里实际生效的只有 tool 分片。
 */
export function hasOverlappingPartIds(
  a: ChatMessagePart[] | undefined,
  b: ChatMessagePart[] | undefined,
): boolean {
  if (!a || !b || a.length === 0 || b.length === 0) return false;
  const aIds = new Set(a.map((p) => p.id));
  return b.some((p) => aIds.has(p.id));
}

export function areSnapshotMessagesEquivalent(left: ChatMessage, right: ChatMessage): boolean {
  return compareSnapshotMessages(left, right, readAssistantTracePayload);
}

/**
 * 同一请求内、**只有工具调用**的两条助手消息是否互为「轮次号错位副本」。
 *
 * ## 为什么需要它
 *
 * 轮次号算源不一致（见 `request-id.ts`）时，同一轮的副本会落成
 * `:assistant:2` 与 `:assistant:3`。纯工具轮没有正文，正文/时间启发式完全
 * 无从下手，而 `clientRequestId` 字面又不等 —— 三条判据全部落空，同一轮被渲染
 * 成两张相同的工具卡。
 *
 * ## 判据（必须全部成立）
 *
 * 1. 两侧助手消息，且**两侧都有** `clientRequestId`（调用方已在字面不等的分支里）；
 * 2. 两侧 base 请求相同 —— 跨请求永不认亲；
 * 3. 两侧可见正文都为空 —— 有正文就必须交给轮次号判定，不能靠工具集合猜；
 * 4. 两侧 `toolCallId` 集合**完全相等**且非空 —— `toolCallId` 由上游按轮生成，
 *    同一轮内唯一、跨轮必新，所以集合相等即同一轮。
 *
 * 第 4 条不能用「有交集」代替：续跑会重放暂停轮的兄弟调用，中间轮与续跑轮的
 * 工具集合会是子集关系（`{A}` vs `{A, B}`），按交集认亲会吞掉 B。
 *
 * 折叠这类副本不会丢任何可见内容：正文本就为空，工具集合又完全相同。
 */
function isToolOnlyMisnumberedTwin(
  left: ChatMessage,
  right: ChatMessage,
  readTrace: TraceReader,
): boolean {
  if (left.role !== 'assistant' || right.role !== 'assistant') {
    return false;
  }
  const leftBase = resolveBaseRequestId(left.clientRequestId);
  const rightBase = resolveBaseRequestId(right.clientRequestId);
  if (!leftBase || !rightBase || leftBase !== rightBase) {
    return false;
  }
  const leftTrace = readTrace(left);
  const rightTrace = readTrace(right);
  if (!leftTrace || !rightTrace) {
    return false;
  }
  if (leftTrace.text.trim().length > 0 || rightTrace.text.trim().length > 0) {
    return false;
  }
  const leftIds = new Set(
    leftTrace.toolCalls.map((call) => call.toolCallId).filter((id): id is string => Boolean(id)),
  );
  const rightIds = new Set(
    rightTrace.toolCalls.map((call) => call.toolCallId).filter((id): id is string => Boolean(id)),
  );
  if (leftIds.size === 0 || leftIds.size !== rightIds.size) {
    return false;
  }
  for (const id of leftIds) {
    if (!rightIds.has(id)) {
      return false;
    }
  }
  return true;
}

function compareSnapshotMessages(
  left: ChatMessage,
  right: ChatMessage,
  readTrace: TraceReader,
): boolean {
  if (left.role !== right.role) {
    return false;
  }

  // 两侧都带请求 id 且字面不等 —— 通常是不同轮次，正文 / 时间启发式不得折叠。
  //
  // 唯一例外是**纯工具轮的错位副本**：网关按轮落库、客户端按本地推导的轮次号
  // 命名，暂停等待期间本地推导一旦失准，同一轮的纯工具副本就会落成
  // `:assistant:2` 与 `:assistant:3`。这类副本没有任何可见正文，工具调用集合
  // 又完全相等（`toolCallId` 由上游按轮生成，同一轮内唯一、跨轮必新），因此
  // 折叠不会丢掉任何可见内容。
  //
  // 这里**只**放行这一种形态：正文非空的同 base 副本仍按原逻辑拒绝，否则
  // 「中间轮 vs 终轮」会被附近匹配吞掉（回归
  // `不同轮次共享分片时不得由附近匹配吞掉本地轮次` 锁的就是这条）。
  if (left.clientRequestId && right.clientRequestId) {
    /**
     * **同轮强身份：字面相等即同一轮，不需要任何内容 / 时间证据。**
     *
     * 这里的时间容差恰恰是错的。本地副本可能在**用户回答之后**才提交
     * （`closeCurrentAttachRoundIntoMessage(Date.now())` —— attach 重放历史
     * `question_asked` 时就会这样），而快照里那条是**提问时刻**落库的：两者相差
     * 几分钟到几十分钟，`SNAPSHOT_RECONCILE_TIME_TOLERANCE_MS`（15s）必然失败，
     * 于是同一段回复被判成两条、各自留在列表里 —— 用户看到的就是「同一段正文
     * 出现两次」，且第二份落在续跑轮次之后。
     *
     * 与 `areStronglyIdenticalMessages` 同口径（那里同 id 直接返回 true），也与
     * 写入层 `replaceOrAppendStreamedAssistantMessage` 的同轮判据一致：三处必须
     * 对「同一轮」给出同一个答案，否则一处认亲、另一处不认，重复就会从缝隙里漏出来。
     *
     * ## 影响面：这条对 `user` 消息同样生效
     *
     * 原实现里同 `clientRequestId` 的 user 副本走 `areLikelySameNearbyUserMessage`
     * （逐项比较正文、显示文本与图片身份），现在直接返回 true —— 结果一致
     * （那条路径的 `sharesIdentity` 本来也认同一个 id），但**不再校验图片差异**。
     *
     * 这是可接受的取舍：同一次发送的本地副本与快照副本共用同一份附件，附件不同只可能
     * 是数据异常；而让异常数据把同一条提问渲染两遍，比「两张图被判成同一条」更糟。
     * 既有用例「真实数组保留合理身份配对：same-request」覆盖了这条路径。
     */
    if (left.clientRequestId === right.clientRequestId) {
      return true;
    }
    return isToolOnlyMisnumberedTwin(left, right, readTrace);
  }

  // Matching text cannot override different user attachments or display content.
  // The user comparator owns the time bound: image identity alone is not a turn identity.
  if (left.role === 'user') {
    return areLikelySameNearbyUserMessage(left, right);
  }

  // Fast path: exact content match.
  if (left.content === right.content) {
    const leftCreatedAt = getComparableCreatedAt(left.createdAt);
    const rightCreatedAt = getComparableCreatedAt(right.createdAt);
    if (leftCreatedAt === null || rightCreatedAt === null) {
      return true;
    }
    return Math.abs(leftCreatedAt - rightCreatedAt) <= SNAPSHOT_RECONCILE_TIME_TOLERANCE_MS;
  }

  // For assistant messages, the local version (from onDone) and the server snapshot may
  // have the same text but different tool call states serialized into the content JSON.
  // Compare by the displayable text portion to catch these cases.
  if (left.role === 'assistant') {
    const leftTrace = readTrace(left);
    const rightTrace = readTrace(right);
    if (leftTrace && rightTrace) {
      const leftText = leftTrace.text.trim();
      const rightText = rightTrace.text.trim();
      // Exact text match with time tolerance.
      if (leftText === rightText && leftText.length > 0) {
        const leftCreatedAt = getComparableCreatedAt(left.createdAt);
        const rightCreatedAt = getComparableCreatedAt(right.createdAt);
        if (leftCreatedAt === null || rightCreatedAt === null) {
          return true;
        }
        return Math.abs(leftCreatedAt - rightCreatedAt) <= SNAPSHOT_RECONCILE_TIME_TOLERANCE_MS;
      }
      // Prefix match — the local finalized version (from onDone) and the
      // server snapshot may share a text prefix when the server truncated
      // or reformatted the tail. Only apply this when the shorter text is
      // at least 50% of the longer text to avoid false positives between
      // different rounds with coincidentally similar prefixes.
      // Use a longer time tolerance because long tool-call sequences can
      // span well beyond 15s.
      const shorterLen = Math.min(leftText.length, rightText.length);
      const longerLen = Math.max(leftText.length, rightText.length);
      if (
        leftText.length > 0 &&
        rightText.length > 0 &&
        longerLen > 0 &&
        shorterLen / longerLen >= 0.5 &&
        (leftText.startsWith(rightText) || rightText.startsWith(leftText))
      ) {
        const leftCreatedAt = getComparableCreatedAt(left.createdAt);
        const rightCreatedAt = getComparableCreatedAt(right.createdAt);
        if (leftCreatedAt === null || rightCreatedAt === null) {
          return true;
        }
        return Math.abs(leftCreatedAt - rightCreatedAt) <= SNAPSHOT_RECONCILE_TIME_TOLERANCE_MS * 4;
      }

      // If text is empty on both sides, compare by tool call IDs as a proxy.
      if (leftText.length === 0 && rightText.length === 0) {
        const leftToolCallIds = new Set(
          leftTrace.toolCalls.map((tc) => tc.toolCallId).filter(Boolean),
        );
        const rightToolCallIds = new Set(
          rightTrace.toolCalls.map((tc) => tc.toolCallId).filter(Boolean),
        );
        if (
          leftToolCallIds.size > 0 &&
          leftToolCallIds.size === rightToolCallIds.size &&
          [...leftToolCallIds].every((id) => rightToolCallIds.has(id))
        ) {
          return true;
        }

        // If no tool calls either, compare by reasoning blocks content.
        if (leftToolCallIds.size === 0 && rightToolCallIds.size === 0) {
          const leftReasoning = joinReasoningBlocks(leftTrace.reasoningBlocks);
          const rightReasoning = joinReasoningBlocks(rightTrace.reasoningBlocks);
          if (leftReasoning.length > 0 && leftReasoning === rightReasoning) {
            return true;
          }
        }
      }
    }
  }

  return false;
}

export function areSameAssistantMessageContent(left: ChatMessage, right: ChatMessage): boolean {
  if (left.role !== 'assistant' || right.role !== 'assistant') return false;
  /**
   * **两侧都有请求 id 且字面不等 ⇒ 判不同，不得靠正文折叠。**
   *
   * 这里**不能**换成 `canAdoptSnapshotRound`（那是快照对账的准入判据，方向性、
   * 非对称）：它放行「本地 base ↔ 快照派生」，而本条函数的作用是**折叠**。
   * 一旦放行，本地终轮（base）与快照里的中间轮（`:assistant:1`）只要正文恰好
   * 相同就会被当成同一条，**本地终轮被中间轮吞掉**（实测：对账后只剩中间轮）。
   *
   * 与 `areLogicalMessageDuplicates` / `compareSnapshotMessages` 同口径：正文相同
   * 不能证明是同一轮，轮次身份必须由 id 决定。放宽只允许发生在**调用方**（
   * `snapshot-reconciliation.ts` 的候选准入与未匹配项保留判断），那里方向是明确的。
   *
   * 回归：`不同轮次共享分片时不得由附近匹配吞掉本地轮次`、
   * `本地终轮不得被同文的快照中间轮吞掉`。
   */
  if (
    left.clientRequestId &&
    right.clientRequestId &&
    left.clientRequestId !== right.clientRequestId
  ) {
    return false;
  }
  if (parseAssistantEventContent(left.content) || parseAssistantEventContent(right.content)) {
    return false;
  }

  const leftTrace = readAssistantTracePayload(left);
  const rightTrace = readAssistantTracePayload(right);
  const leftText = (leftTrace?.text ?? left.content).replace(/\s+/g, ' ').trim();
  const rightText = (rightTrace?.text ?? right.content).replace(/\s+/g, ' ').trim();
  return leftText.length > 0 && leftText === rightText;
}

export function areLikelySameNearbyUserMessage(left: ChatMessage, right: ChatMessage): boolean {
  if (left.role !== 'user' || right.role !== 'user') {
    return false;
  }

  if (
    left.clientRequestId &&
    right.clientRequestId &&
    left.clientRequestId !== right.clientRequestId
  ) {
    return false;
  }

  if (left.content !== right.content) {
    return false;
  }

  const sharesIdentity =
    left.id === right.id ||
    Boolean(left.clientRequestId && left.clientRequestId === right.clientRequestId);
  if (!sharesIdentity) {
    const leftCreatedAt = getComparableCreatedAt(left.createdAt);
    const rightCreatedAt = getComparableCreatedAt(right.createdAt);
    if (
      leftCreatedAt !== null &&
      rightCreatedAt !== null &&
      Math.abs(leftCreatedAt - rightCreatedAt) > SNAPSHOT_RECONCILE_TIME_TOLERANCE_MS
    ) {
      return false;
    }
  }

  const leftRawContent = Array.isArray(left.rawContent) ? left.rawContent : [];
  const rightRawContent = Array.isArray(right.rawContent) ? right.rawContent : [];
  const leftDisplayText =
    leftRawContent.length > 0 ? extractDisplayText(leftRawContent) : left.content.trim();
  const rightDisplayText =
    rightRawContent.length > 0 ? extractDisplayText(rightRawContent) : right.content.trim();
  if (leftDisplayText !== rightDisplayText) {
    return false;
  }

  return areInputImagesEquivalent(
    leftRawContent.length > 0 ? extractInputImages(leftRawContent) : [],
    rightRawContent.length > 0 ? extractInputImages(rightRawContent) : [],
  );
}

function areInputImagesEquivalent(
  left: ChatInputImageItem[],
  right: ChatInputImageItem[],
): boolean {
  if (left.length !== right.length) {
    return false;
  }

  return left.every((item, index) => {
    const candidate = right[index];
    // Preview URLs are local presentation data when a stable image ID exists.
    // Keep comparing both ID fields so a conflicting artifact cannot fall back
    // to a coincidentally matching file ID or URL.
    const hasStableIdentity = Boolean(item.artifactId || item.fileId);
    return (
      candidate?.artifactId === item.artifactId &&
      candidate?.detail === item.detail &&
      candidate?.fileId === item.fileId &&
      candidate?.fileName === item.fileName &&
      (hasStableIdentity || candidate?.imageUrl === item.imageUrl) &&
      candidate?.mimeType === item.mimeType
    );
  });
}
