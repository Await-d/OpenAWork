/**
 * Single conversion entry point: MessageWithParts[] → UnifiedMessage[]
 *
 * Replaces the multi-layer manual conversion chain:
 *   DB → NormalizedConversationMessage → UpstreamChatMessage → sanitize → normalize(回转) → RequestBody
 *
 * With a 2-layer pipeline:
 *   DB → MessageWithParts → UnifiedMessage → ProviderAdapter.render → RequestBody
 *
 * Modeled after opencode's toModelMessagesEffect() which uses a single
 * convertToModelMessages() call as the standardization entry point.
 */

import type {
  MessageWithParts,
  MessagePart,
  TextPart,
  ReasoningPart,
  ToolPart,
  AssistantMessage,
  CompactionPart,
  FilePart,
} from './message-v2-schema.js';
import {
  COMPACTION_BOUNDARY_USER_TEXT,
  buildCompactionBoundaryPair,
  buildConversationCheckpoint,
  parseCompactionMarkerText,
  type CompactionMarkerRecord,
} from '../compaction/compaction-marker.js';
import { buildMicrocompactedToolOutputReference } from './tool-output-reference.js';
import { projectToolOutput } from './tool-output-model-view.js';
import { buildUserInputFileIndexText, readUserInputFileMeta } from '@openAwork/shared';
import { DEFAULT_TOOL_CONTEXT_POLICY } from '../compaction/tool-context-policy.js';
import { readStoredToolResultContent } from '../tools/tool-result-contract.js';
import { truncateToolOutput } from '../tools/tool-output-truncator.js';

// ─── Unified Message Type ───
// Single intermediate representation for all native upstream model messages.
// All upstream protocol rendering reads from this type only.

export interface SystemMessage {
  role: 'system';
  content: string;
}

/**
 * Gateway-injected notice (e.g. subagent completion delivery). Mirrors
 * opencode's first-class synthetic message: the upstream model must see the
 * text, while clients render it as a non-user notice row (D-1).
 *
 * This stays a distinct member of `UnifiedMessage` instead of collapsing
 * into `UserMessageUnified` here, so every renderer switch is forced by the
 * exhaustiveness check and a new role can never be dropped silently.
 * The upstream protocols only know user/assistant/tool turns, so
 * `native-message-bridge.ts` downgrades this to a `user` turn.
 */
export interface SyntheticMessageUnified {
  role: 'synthetic';
  content: string;
  /** Origin tag, mirroring `UserMessageUnified.syntheticKind`. */
  syntheticKind?: 'subagent-notice';
  /** Parent tool call that produced this delivery, when known. */
  sourceToolCallId?: string;
  /** Exact persisted parent notice, for request-local references. */
  noticeLocation?: { sessionId: string; messageId: string };
}

export interface UserMessageUnified {
  role: 'user';
  content: string;
  syntheticKind?: 'tool-attachments';
  sourceToolCallId?: string;
  images?: Array<{
    artifactId?: string;
    detail?: 'auto' | 'high' | 'low' | 'original';
    fileId?: string;
    fileName?: string;
    filePath?: string;
    imageUrl?: string;
    mimeType?: string;
  }>;
}

export interface AssistantToolCall {
  id: string;
  name: string;
  arguments: string;
  /**
   * Provider-attached metadata round-tripped from the originating
   * `tool-call.providerMetadata` payload. The OpenAI Responses API
   * surfaces an `openai.itemId` (`fc_xxx`) here that is *separate*
   * from the call_id surfaced as `id`; replaying it on subsequent
   * rounds via `providerOptions.openai.itemId` is what keeps the
   * upstream prompt-cache prefix byte-stable across turns.
   *
   * Different-model replay still drops this (mirroring how reasoning
   * metadata is dropped) since `fc_xxx` is provider-scoped — see the
   * `differentModel` guard in the renderer.
   */
  providerMetadata?: Record<string, Record<string, unknown>>;
}

/**
 * Per-block reasoning entry. Carries the verbatim text and any
 * provider-specific opaque payload (e.g. Anthropic extended-thinking
 * `signature`) needed to replay the block on subsequent turns.
 */
export interface AssistantReasoningBlock {
  text: string;
  /** Anthropic extended-thinking signature for this block. */
  signature?: string;
}

export interface AssistantReasoning {
  text?: string;
  itemId?: string;
  encryptedContent?: string;
  summary?: string;
  /** Response ID from Responses API, used as previous_response_id for caching. */
  responseId?: string;
  /**
   * OpenAI Chat 家族：上游思维链字段名（`reasoning_content` / `reasoning` /
   * `reasoning_text`），回传时按同名写回，避免网关丢弃思维链上下文。
   */
  reasoningField?: string;
  /** OpenAI Chat 家族：结构化思维链条目（上游 `reasoning_details`）。 */
  reasoningDetails?: ReadonlyArray<unknown>;
  /**
   * `reasoningField` / `reasoningDetails` 的元数据命名空间（路由
   * `providerMetadataKey`，缺省按 `openai` 处理）。
   */
  providerMetadataKey?: string;
  /**
   * Per-block reasoning entries — used when the upstream produced
   * multiple reasoning blocks (e.g. Anthropic adaptive thinking) and we
   * need to preserve per-block metadata (notably `signature`) instead of
   * collapsing into a single aggregated `text`. When present, renderers
   * that care about per-block fidelity should use `blocks`; renderers
   * that only need the aggregated transcript can fall back to `text`.
   */
  blocks?: AssistantReasoningBlock[];
}

export interface AssistantMessageUnified {
  role: 'assistant';
  content: string | null;
  toolCalls?: AssistantToolCall[];
  reasoning?: AssistantReasoning;
}

export interface ToolResultMessage {
  role: 'tool';
  toolCallId: string;
  toolName?: string;
  isError?: boolean;
  content: string;
}

export type UnifiedMessage =
  | SystemMessage
  | UserMessageUnified
  | SyntheticMessageUnified
  | AssistantMessageUnified
  | ToolResultMessage;

/**
 * Conversion options. Intentionally narrow — this matches opencode's
 * `toModelMessagesEffect(input, model, options?)` shape and *deliberately*
 * does NOT include any wall-clock-based stripping toggle.
 *
 * The previous OpenAWork-only `stripOldToolResults` flag rewrote any tool
 * output older than 10 minutes (computed against `Date.now()` at the moment
 * of upstream send) into a placeholder. That mutation was non-deterministic
 * across rounds: the same DB row produced different bytes on round N vs
 * round N+1 just because the wall clock advanced past the 10-minute
 * boundary, which silently invalidated Anthropic / OpenAI prompt-cache
 * prefixes mid-conversation. opencode never strips on render; instead it
 * mutates `part.state.time.compacted` once during `SessionCompaction.prune`
 * and lets `resolveToolOutput` consult that persistent flag on every
 * subsequent render. We follow the same model: every render of the same DB
 * state returns byte-identical bytes, period.
 */
export interface ToModelMessagesOptions {
  /**
   * Current upstream `(providerID, modelID)`. When supplied, assistant
   * turns produced by a *different* provider/model have their reasoning
   * metadata (signature / encryptedContent / summary) dropped, mirroring
   * opencode `toModelMessagesEffect`'s `differentModel` branch
   * (message-v2.ts:840). Without this, signed Anthropic thinking blocks
   * from a previous Claude model would be replayed against e.g. an
   * OpenAI model and the upstream would reject the unknown signature.
   */
  readonly currentModel?: { providerID: string; modelID: string };
  /**
   * 全局最新用户消息 id（完整历史视角）。
   *
   * 缺省时按传入的 `input` 找最后一条 user 消息并保留其 synthetic part
   * （companion 提醒 / 思考语言提示等）。压缩前缀重建传入的是**子集**，
   * 如果仍按子集找「最后一条 user」，会把本该在主请求里被剔除的 synthetic
   * part 保留下来，字节与主请求不一致，prompt cache 从此处起全部失效。
   * 传 `null` 表示完整历史里没有用户消息（所有 synthetic part 都剔除）。
   */
  readonly latestUserMessageId?: string | null;
  /**
   * 全局失败请求基 id 集合（由完整历史计算）。
   *
   * 与 `latestUserMessageId` 同理：错误终轮可能落在子集之外，重建前缀必须
   * 沿用完整历史的判定，否则主请求跳过的失败轮中间消息会被子集重新带回。
   */
  readonly failedRequestBaseIds?: ReadonlySet<string>;
}

/**
 * 从**完整**活跃历史提前计算 `toModelMessages` 的全局判定输入。
 *
 * 压缩前缀重建只传待摘要子集：若让 `toModelMessages` 自己扫描子集，两处全局
 * 判定（最新用户消息的 synthetic part 过滤 / 失败请求剔除）都可能与主请求分叉，
 * 造成压缩请求的字节前缀与主请求在早期位置就不一致（缓存命中归零）。
 */
export function readModelHistoryContext(messages: readonly MessageWithParts[]): {
  readonly latestUserMessageId: string | null;
  readonly failedRequestBaseIds: ReadonlySet<string>;
} {
  // 按 base 请求 id 记录该请求族「最后一条」assistant 消息是否 error：
  // 只有终轮是 error 的请求才整请求失败。若 error 消息之后同一请求又产生了
  // 新的 assistant 轮次（请求仍在继续，例如传输层错误被中途上报），不能把
  // 整族中间轮与工具结果从模型上下文剔除——否则模型每轮只剩用户消息，
  // 会重复第一次工具调用直到无限循环。
  const lastAssistantIsErrorByBase = new Map<string, boolean>();
  for (const msg of messages) {
    if (msg.info.role !== 'assistant') continue;
    const base = toBaseRequestId(msg.info.clientRequestId);
    if (base.length === 0) continue;
    lastAssistantIsErrorByBase.set(base, msg.info.status === 'error');
  }
  const failedRequestBaseIds = new Set<string>();
  for (const [base, isError] of lastAssistantIsErrorByBase) {
    if (isError) failedRequestBaseIds.add(base);
  }
  let latestUserMessageId: string | null = null;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const msg = messages[index];
    if (msg?.info.role === 'user') {
      latestUserMessageId = msg.info.id;
      break;
    }
  }
  return { latestUserMessageId, failedRequestBaseIds };
}

const LEGACY_COMPACTION_MARKER_SOURCES = ['openAwork', 'openawork_internal'] as const;
const LEGACY_COMPACTION_MARKER_TYPE = 'compaction_marker';

type LegacyCompactionMarker = CompactionMarkerRecord;

function parseLegacyCompactionMarkerText(value: string) {
  for (const source of LEGACY_COMPACTION_MARKER_SOURCES) {
    const parsed = parseCompactionMarkerText(value, {
      source,
      markerType: LEGACY_COMPACTION_MARKER_TYPE,
    });
    if (parsed) {
      return parsed;
    }
  }
  return null;
}

function readLegacyCompactionMarker(message: MessageWithParts): LegacyCompactionMarker | null {
  if (message.info.role !== 'assistant' || message.parts.length === 0) {
    return null;
  }

  const textParts = message.parts.filter((part): part is TextPart => part.type === 'text');
  if (textParts.length !== message.parts.length || textParts.length === 0) {
    return null;
  }

  let marker: LegacyCompactionMarker | null = null;
  for (const part of textParts) {
    const parsed = parseLegacyCompactionMarkerText(part.text);
    if (!parsed) {
      return null;
    }

    marker = parsed;
  }

  return marker;
}

function isModelContextArtifactMessage(message: MessageWithParts): boolean {
  if (message.info.role !== 'assistant') {
    return false;
  }

  const clientRequestId = message.info.clientRequestId;
  return (
    typeof clientRequestId === 'string' &&
    (clientRequestId.startsWith('assistant_event:') || clientRequestId.startsWith('command-card:'))
  );
}

const MAX_TOOL_ARGUMENT_CHARS = 50_000;

const TOOL_ARGUMENT_TRUNCATION_NOTICE = '\n\n[工具调用参数已截断 — 参数过大，已省略后续内容。]';

/**
 * Filter out messages before the most recent compaction boundary.
 * Modeled after opencode's filterCompacted(): scan from newest to oldest,
 * stop at the first completed compaction marker, and discard everything
 * before it. This prevents sending stale pre-compaction messages that
 * would duplicate the compaction summary and waste tokens.
 *
 * Tail retention (opencode message-v2.ts:1058-1083):
 *   When the matched CompactionPart carries `tailStartID`, instead of
 *   cutting strictly at the compaction user message, keep collecting
 *   messages backwards until we reach the message whose id equals
 *   `tailStartID`. The compaction summary itself is still retained in
 *   the result, but the verbatim tail context (since `tailStartID`)
 *   survives, mirroring opencode's "keep recent messages" behavior.
 *
 * opencode logic outline:
 *   - Iterate messages in reverse (newest first)
 *   - Track "completed" compaction parents (assistant with summary+finish+no error)
 *   - On a user message that has a compaction part and is completed:
 *       * If the part has tailStartID, set retain=tailStartID and keep
 *         iterating until the message with that id is included, then break.
 *       * Otherwise break immediately.
 *   - Reverse result back to chronological order
 *
 * Input forms:
 *   - `MessageWithParts[]` (chronological / time-ascending): the function
 *     iterates the array in reverse internally.
 *   - `Iterable<MessageWithParts>` (newest-first generator): the function
 *     consumes it directly. Designed for streaming readers like
 *     `streamMessagesWithParts()` so we can short-circuit before pulling
 *     the entire history out of SQLite.
 */
function* iterateNewestFirst(
  input: MessageWithParts[] | Iterable<MessageWithParts>,
): Generator<MessageWithParts, void, unknown> {
  if (Array.isArray(input)) {
    for (let i = input.length - 1; i >= 0; i--) {
      yield input[i]!;
    }
    return;
  }
  yield* input;
}

/** 物理追加的旧摘要可能夹在保留区内。只有显式作为锚点的旧摘要才属于保留原文。 */
function retainedHistory(
  history: MessageWithParts[],
  start: number,
  end: number,
): MessageWithParts[] {
  const tail = history.slice(start, end);
  const parents = new Set<string>();
  const superseded = new Set<string>();
  for (const { info, parts } of tail) {
    if (info.id === tail[0]?.info.id) continue;
    if (info.role === 'user' && parts.some((part) => part.type === 'compaction'))
      parents.add(info.id);
    if (
      info.role === 'assistant' &&
      info.summary &&
      info.finish !== undefined &&
      !info.error &&
      info.parentID &&
      parents.has(info.parentID)
    ) {
      superseded.add(info.parentID);
      superseded.add(info.id);
    }
  }
  return tail.filter(
    (message, index) =>
      index === 0 || (!superseded.has(message.info.id) && !readLegacyCompactionMarker(message)),
  );
}

export function filterCompacted(
  input: MessageWithParts[] | Iterable<MessageWithParts>,
): MessageWithParts[] {
  const result: MessageWithParts[] = [];
  const completedCompactionParentIds = new Set<string>();
  let retain: string | undefined;
  let boundaryKind: 'legacy' | 'v2' | undefined;
  let boundaryMessageId: string | undefined;

  for (const msg of iterateNewestFirst(input)) {
    result.push(msg);

    // Once tail retention has been requested, keep walking backwards
    // until we include the message whose id matches `retain`, then stop.
    if (retain) {
      if (msg.info.id === retain) break;
      continue;
    }

    // Backward compatibility: manual /compact currently persists a legacy
    // assistant text marker instead of a V2 CompactionPart. Treat it as the
    // latest boundary and retain the explicit recent tail when present.
    const legacyMarker = readLegacyCompactionMarker(msg);
    if (legacyMarker) {
      boundaryKind = 'legacy';
      boundaryMessageId = msg.info.id;
      if (legacyMarker.tailStartMessageId) {
        retain = legacyMarker.tailStartMessageId;
        if (msg.info.id === retain) break;
        continue;
      }
      break;
    }

    // Detect completed compaction boundary:
    // An assistant message with summary=true, finish defined, and no error
    // marks its parentID as a completed compaction point.
    if (
      msg.info.role === 'assistant' &&
      'summary' in msg.info &&
      msg.info.summary === true &&
      'finish' in msg.info &&
      msg.info.finish !== undefined &&
      !msg.info.error
    ) {
      const parentId = 'parentID' in msg.info ? msg.info.parentID : undefined;
      if (parentId) {
        completedCompactionParentIds.add(parentId);
      }
      continue;
    }

    // If this is a user message with a compaction part and its parent
    // has a completed summary, we've found the boundary.
    if (msg.info.role === 'user' && completedCompactionParentIds.has(msg.info.id)) {
      const compactionPart = msg.parts.find((p): p is CompactionPart => p.type === 'compaction');
      if (!compactionPart) continue;
      boundaryKind = 'v2';
      boundaryMessageId = msg.info.id;
      if (compactionPart.tailStartID) {
        retain = compactionPart.tailStartID;
        // If the boundary message itself is already the tail start, stop now.
        if (msg.info.id === retain) break;
        continue;
      }
      break;
    }
  }

  // Reverse back to chronological (time-ascending) order
  result.reverse();

  // Legacy markers are appended after the messages they summarize. Move the
  // marker before its retained tail so toModelMessages emits summary first,
  // then the verbatim recent context, matching the V2 compaction ordering.
  if (boundaryKind === 'legacy') {
    let legacyMarkerIndex = boundaryMessageId
      ? result.findIndex((message) => message.info.id === boundaryMessageId)
      : -1;
    if (legacyMarkerIndex < 0) {
      for (let i = result.length - 1; i >= 0; i -= 1) {
        if (readLegacyCompactionMarker(result[i]!)) {
          legacyMarkerIndex = i;
          break;
        }
      }
    }

    if (legacyMarkerIndex >= 0) {
      const legacyMarker = readLegacyCompactionMarker(result[legacyMarkerIndex]!);
      if (legacyMarker?.tailStartMessageId) {
        const tailIndex = result.findIndex(
          (message) => message.info.id === legacyMarker.tailStartMessageId,
        );
        if (tailIndex >= 0 && tailIndex <= legacyMarkerIndex) {
          return [
            ...result.slice(legacyMarkerIndex, legacyMarkerIndex + 1),
            ...retainedHistory(result, tailIndex, legacyMarkerIndex),
            ...result.slice(legacyMarkerIndex + 1),
          ];
        }
        // 锚点存在但匹配不到任何消息（历史遗留的合成 id，如
        // `reactive-compact-marker-*` 那种只存在于投影内存、从未落库的消息）。
        //
        // 这里**不能**退回 `slice(legacyMarkerIndex)`：marker 是追加在历史末尾的，
        // 「之后」本来就是空的，结果只剩一份摘要。模型读到「有人问我们做了什么 /
        // 我已答完」的完成式上下文，会以为任务已收尾并开始总结，而真正的用户请求
        // 与进行中的工具链全部丢失——这是静默失败，比溢出更糟。
        // 宁可回放全历史：最坏是重新撞一次溢出，而溢出会被显式检测并再次压缩。
        return result.filter((_, index) => index !== legacyMarkerIndex);
      }
      // 没有 tail 锚点：marker 自身即边界，按原语义截断。
      return result.slice(legacyMarkerIndex);
    }
  }

  let compactionIndex = -1;
  for (let i = result.length - 1; i >= 0; i--) {
    const msg = result[i]!;
    if (
      msg.info.role === 'user' &&
      msg.parts.some(
        (p): p is CompactionPart => p.type === 'compaction' && p.tailStartID !== undefined,
      )
    ) {
      compactionIndex = i;
      break;
    }
  }
  const compaction = compactionIndex >= 0 ? result[compactionIndex] : undefined;
  const part = compaction?.parts.find(
    (p): p is CompactionPart => p.type === 'compaction' && p.tailStartID !== undefined,
  );
  const summaryIndex = compaction
    ? result.findIndex(
        (msg, index) =>
          index > compactionIndex &&
          msg.info.role === 'assistant' &&
          msg.info.summary === true &&
          msg.info.parentID === compaction.info.id,
      )
    : -1;
  const tailIndex = part?.tailStartID
    ? result.findIndex((msg) => msg.info.id === part.tailStartID)
    : -1;
  if (tailIndex >= 0 && tailIndex < compactionIndex && summaryIndex > compactionIndex) {
    return [
      ...result.slice(compactionIndex, summaryIndex + 1),
      ...retainedHistory(result, tailIndex, compactionIndex),
      ...result.slice(summaryIndex + 1),
    ];
  }
  return result;
}

// Exact language-hint envelopes written by older gateways as synthetic text parts.
// The per-message hint feature has been removed; drop both its legacy
// thinking-language form and the later response-language form from every
// replayed user message so old conversations stop sending them upstream.
const LEGACY_THINKING_LANGUAGE_PARTS = new Set([
  '[请用中文进行思考。你必须全程使用中文思考，绝对不要切换到英文。]',
  '[日本語で思考してください。必ず日本語のみで思考してください。]',
  '[한국어로 생각하세요. 한국어로만 사고하세요.]',
  '[如无其他语言要求，请用中文回复。]',
  '[別の指定がなければ、日本語で回答してください。]',
  '[별도 요청이 없으면 사용자에게 한국어로 답변하세요.]',
]);

function checkpointExcerpt(text: string): string {
  const characters = Array.from(text).slice(0, 1251);
  return characters.length > 1250 ? `${characters.slice(0, 1250).join('')}\n[truncated]` : text;
}

function checkpointRecentText(messages: UnifiedMessage[]): string {
  return messages
    .flatMap((message) => {
      switch (message.role) {
        case 'system':
          return [];
        case 'user':
          return [
            ...(message.content ? [`[User]: ${message.content}`] : []),
            ...(message.images ?? []).map(
              (image) =>
                `[Attached ${image.mimeType ?? 'image'}: ${image.fileName ?? 'inline attachment'}]`,
            ),
          ];
        case 'assistant':
          return [
            ...(message.content ? [`[Assistant]: ${message.content}`] : []),
            ...(message.toolCalls ?? []).map(
              (call) => `[Assistant tool call]: ${call.name}(${checkpointExcerpt(call.arguments)})`,
            ),
          ];
        case 'tool':
          return [
            `[${message.isError ? 'Tool error' : 'Tool result'}]: ${checkpointExcerpt(message.content)}`,
          ];
        case 'synthetic':
          return [`[Synthetic context]: ${message.content}`];
      }
    })
    .join('\n\n');
}

/**
 * Convert MessageWithParts[] to UnifiedMessage[].
 * This is the single standardization entry point — all upstream rendering
 * should consume UnifiedMessage[], never the raw DB types.
 */
export function toModelMessages(
  input: MessageWithParts[],
  options?: ToModelMessagesOptions,
): UnifiedMessage[] {
  const result: UnifiedMessage[] = [];
  const emittedToolResultIds = new Set<string>();
  /**
   * 整请求失败的 base 请求 id 集合（终轮 `status: 'error'`）。
   *
   * 失败请求下的中间轮（`<req>:assistant:<n>`，带 tool_call）与工具结果**不得**
   * 回放：上游会把 `assistant(tool_calls) + tool(结果)` 当成「工具真的跑过」，
   * 而那一轮整体是失败的（典型形态：工具结果发回上游后上游 502）。恢复请求带着
   * 这段从未生效的工具历史，轻则让模型重复调用同一个工具、重则被上游判成非法
   * 历史直接 502 —— `verification/verify-openai-responses.ts` 的「工具错误后
   * 恢复」场景锁的就是这条契约。
   *
   * **只影响下发，不影响落库**：消息原样保留，界面照常显示工具卡与错误气泡。
   * 用户消息不在此列 —— 用户的输入永远保留。
   */
  const historyContext = readModelHistoryContext(input);
  const failedRequestIds =
    options?.failedRequestBaseIds !== undefined
      ? new Set(options.failedRequestBaseIds)
      : historyContext.failedRequestBaseIds;
  const latestUserMessageId =
    options?.latestUserMessageId !== undefined
      ? options.latestUserMessageId
      : historyContext.latestUserMessageId;
  const latestUserMessageIndex =
    latestUserMessageId === null
      ? -1
      : input.findIndex((msg) => msg.info.role === 'user' && msg.info.id === latestUserMessageId);

  const pushToolResult = (
    toolCallId: string,
    toolName: string,
    content: string,
    attachments?: FilePart[],
    isError?: boolean,
  ) => {
    if (emittedToolResultIds.has(toolCallId)) return;
    emittedToolResultIds.add(toolCallId);
    result.push({
      role: 'tool',
      toolCallId,
      toolName,
      content,
      ...(isError ? { isError: true } : {}),
    });

    // opencode parity: when a tool returns image attachments, follow the
    // tool result with a synthetic user message carrying the images.
    // opencode chooses inline-vs-synthetic based on provider capability,
    // but the synthetic-user-message form works for every provider that
    // accepts user-side images, so we emit it unconditionally.
    const images = collectAttachmentImages(attachments);
    if (images.length > 0) {
      result.push({
        role: 'user',
        content: '[Tool returned the following attachments]',
        syntheticKind: 'tool-attachments',
        sourceToolCallId: toolCallId,
        images,
      });
    }
  };

  let checkpointThrough = -1;
  for (const [messageIndex, msg] of input.entries()) {
    if (messageIndex <= checkpointThrough || msg.parts.length === 0) continue;

    if (msg.info.role === 'user') {
      const parts = msg.parts.filter(
        (part) =>
          part.type !== 'text' ||
          part.synthetic !== true ||
          (messageIndex === latestUserMessageIndex &&
            !LEGACY_THINKING_LANGUAGE_PARTS.has(part.text.trim())),
      );
      const { text, images } = buildUserInput(parts);
      if (text.length > 0 || images.length > 0) {
        result.push({ role: 'user', content: text, ...(images.length > 0 ? { images } : {}) });
      }
      continue;
    }

    if (msg.info.role === 'assistant') {
      const legacyMarker = readLegacyCompactionMarker(msg);
      if (legacyMarker) {
        if (!legacyMarker.summary.trim()) continue;
        if (!legacyMarker.checkpoint) {
          result.push(...buildCompactionBoundaryPair(legacyMarker.summary));
          continue;
        }
        const throughId = legacyMarker.checkpointThroughMessageId;
        if (throughId) {
          checkpointThrough = input.findIndex(
            (row, index) => index > messageIndex && row.info.id === throughId,
          );
        }
        const recent =
          checkpointThrough > messageIndex
            ? checkpointRecentText(
                toModelMessages(input.slice(messageIndex + 1, checkpointThrough + 1), {
                  ...options,
                  failedRequestBaseIds: failedRequestIds,
                  latestUserMessageId,
                }),
              )
            : '';
        result.push({
          role: 'synthetic',
          content: buildConversationCheckpoint(legacyMarker.summary, recent),
        });
        continue;
      }

      // Display-only assistant event cards and command result cards are
      // persisted for transcript recovery, but they are not conversation
      // context. Sending them upstream wastes tokens and can replay long
      // compaction summaries as ordinary assistant content.
      if (isModelContextArtifactMessage(msg)) {
        continue;
      }

      // Skip error-status messages (failed upstream responses should not replay in recovery)
      if (msg.info.status === 'error') {
        continue;
      }
      // 整请求失败：该请求下的中间轮（含 tool_call）与工具结果一并跳过。
      // 顺序必须在 error 状态判定之后：终轮自身已被上一条拦下，这里处理的是
      // 同一请求下 status 仍为 final 的中间轮。
      if (failedRequestIds.has(toBaseRequestId(msg.info.clientRequestId))) {
        continue;
      }
      // Skip messages with structured error field but no valid content
      if (msg.info.error && !hasValidAssistantParts(msg.parts)) {
        continue;
      }

      // opencode parity: when the assistant turn was produced by a
      // different provider/model than the one we are about to call,
      // drop the reasoning metadata (signature/encryptedContent/summary)
      // so we do not replay an opaque payload an unrelated model cannot
      // understand. Falsy currentModel disables the check.
      const differentModel = Boolean(
        options?.currentModel &&
        msg.info.providerID &&
        msg.info.modelID &&
        (options.currentModel.providerID !== msg.info.providerID ||
          options.currentModel.modelID !== msg.info.modelID),
      );
      /**
       * 「先调工具、后写总结」的那一轮：同一 message 的 parts 顺序是
       * `text? → tool… → text?`，而 `buildAssistantParts` 会把**所有** text 拼进
       * 这条 assistant 的 content。若直接下发，总结就与 toolCalls 同级、排在
       * **工具结果之前** —— 上游看到的是
       *
       *     assistant(content=总结, tool_calls) → tool(结果)
       *
       * 模型据此会认为「总结时工具还没跑完」，进而重复调用工具 / 重复总结。
       * 协议要求 `assistant(tool_calls)` 后紧跟对应 `tool`，所以把「最后一个有效
       * 工具之后的正文」切出来，单独落成一条 assistant，排在全部工具结果**之后**。
       * 工具之前的正文仍并进带 toolCalls 的那条 assistant —— 那是模型「边说要做
       * 什么、边调用工具」的自然形态，上游完全支持。
       */
      const lastToolPartIndex = findLastToolPartIndex(msg.parts);
      const headText = joinTextParts(
        lastToolPartIndex >= 0 ? msg.parts.slice(0, lastToolPartIndex + 1) : msg.parts,
      );
      const trailingText =
        lastToolPartIndex >= 0 ? joinTextParts(msg.parts.slice(lastToolPartIndex + 1)) : '';
      // 正文已按工具位置切分，这里的 `text` 不再使用（toolCalls / reasoning 仍是全量）。
      const { toolCalls, reasoning } = buildAssistantParts(msg.parts, msg.info, {
        differentModel,
      });
      if (headText.length > 0 || toolCalls.length > 0 || reasoning) {
        result.push({
          role: 'assistant',
          content: headText.length > 0 ? headText : null,
          ...(toolCalls.length > 0 ? { toolCalls } : {}),
          ...(reasoning ? { reasoning } : {}),
        });
      }

      // Emit tool results from this assistant message's tool parts
      for (const part of msg.parts) {
        if (part.type !== 'tool') continue;
        // Skip tool parts with empty names — they were also filtered
        // from the assistant's toolCalls array above, so emitting a
        // orphaned tool_result here would cause a mismatch.
        if (part.tool.length === 0) continue;
        if (part.state.status === 'completed') {
          const completedPart = part as ToolPart & {
            state: {
              status: 'completed';
              output: string;
              time: { start: number; end: number; compacted?: number };
              attachments?: FilePart[];
            };
          };
          const output = resolveToolOutput(completedPart);
          // Skip attachments when the tool result has been compacted to
          // a placeholder — replaying images alongside a stub provides no
          // value and only inflates the prompt.
          const attachments = completedPart.state.time.compacted
            ? undefined
            : completedPart.state.attachments;
          pushToolResult(part.callID, part.tool, output, attachments);
        } else if (part.state.status === 'error') {
          const errorPart = part as ToolPart & {
            state: { status: 'error'; error: string; metadata?: Record<string, unknown> };
          };
          const errorOutput = resolveToolErrorOutput(errorPart);
          if (errorOutput) {
            pushToolResult(part.callID, part.tool, errorOutput, undefined, true);
          }
        } else if (part.state.status === 'pending' || part.state.status === 'running') {
          // Pending/running tool calls need a synthetic error result
          // to prevent dangling tool_use blocks (Anthropic requires every
          // tool_use to have a corresponding tool_result)
          pushToolResult(
            part.callID,
            part.tool,
            '[Tool execution was interrupted]',
            undefined,
            true,
          );
        }
      }
      // 工具跑完之后才写的总结：单独成条，落在**全部工具结果之后**。
      if (trailingText.length > 0) {
        result.push({ role: 'assistant', content: trailingText });
      }
      continue;
    }

    if (msg.info.role === 'system') {
      const text = msg.parts
        .filter((p): p is TextPart => p.type === 'text')
        .map((p) => p.text)
        .join('\n')
        .trim();
      if (text.length > 0) {
        result.push({ role: 'system', content: text });
      }
    }

    if (msg.info.role === 'synthetic') {
      // Retain only the identity needed for request assembly. The native bridge
      // forwards the text and leaves this metadata out of the provider request.
      const text = msg.parts
        .filter((p): p is TextPart => p.type === 'text' && p.ignored !== true)
        .map((p) => p.text)
        .join('\n')
        .trim();
      if (text.length > 0) {
        const metadata = msg.info.metadata;
        const sourceToolCallId = metadata?.sourceToolCallId;
        result.push({
          role: 'synthetic',
          content: text,
          syntheticKind: 'subagent-notice',
          ...(metadata?.source === 'subagent' && text.startsWith('<subagent ')
            ? {
                noticeLocation: { sessionId: msg.info.sessionID, messageId: msg.info.id },
                ...(typeof sourceToolCallId === 'string' && sourceToolCallId
                  ? { sourceToolCallId }
                  : {}),
              }
            : {}),
        });
      }
    }
  }

  return result;
}

// ─── Helpers ───

/**
 * `<req>:assistant:<n>` → `<req>`；其它形态原样返回。
 *
 * 中间轮的 id 由 `createIntermediateAssistantRequestId` 生成（`stream-model-round.ts`），
 * 两处必须同口径：这里只剥最后一个 `:assistant:` 后缀，避免把用户请求 id 里
 * 本身带冒号的形态误截断。
 */
function toBaseRequestId(clientRequestId: string | undefined): string {
  if (typeof clientRequestId !== 'string' || clientRequestId.length === 0) return '';
  const marker = ':assistant:';
  const index = clientRequestId.lastIndexOf(marker);
  return index > 0 ? clientRequestId.slice(0, index) : clientRequestId;
}

type UnifiedImageBlock = NonNullable<UserMessageUnified['images']>[number];

/**
 * 最后一个「有效」工具分片在 `parts` 里的下标（没有则 `-1`）。
 *
 * 只认 `tool.length > 0` 的分片：空名工具会被 `buildAssistantParts` 过滤掉、
 * 不产出 toolCalls，拿它当切分锚点会把正文切到一条并不存在的工具后面。
 */
function findLastToolPartIndex(parts: MessagePart[]): number {
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const part = parts[index];
    if (part?.type === 'tool' && part.tool.length > 0) return index;
  }
  return -1;
}

/** 把一段 parts 里的 text 拼成模型可读正文（与 `buildAssistantParts` 同口径）。 */
function joinTextParts(parts: MessagePart[]): string {
  return parts
    .filter((p): p is TextPart => p.type === 'text')
    .map((p) => p.text)
    .join('\n')
    .trim();
}

/**
 * Filter `ToolStateCompleted.attachments` down to the `input_image`
 * file parts and project them into the same image-block shape used by
 * `UserMessageUnified.images`. Non-image attachments are dropped here
 * because the renderers' user-image fast paths only know how to embed
 * images; richer mime types are surfaced through the textual tool
 * output instead.
 */
function collectAttachmentImages(attachments: FilePart[] | undefined): UnifiedImageBlock[] {
  const images: UnifiedImageBlock[] = [];
  if (!attachments || attachments.length === 0) {
    return images;
  }
  for (const att of attachments) {
    if (att.type !== 'file') continue;
    if (att.inputType && att.inputType !== 'input_image') continue;
    // Anthropic-side attachments may omit `inputType` and rely on mime;
    // accept image/* mime types as image attachments.
    if (!att.inputType && !(att.mime && att.mime.startsWith('image/'))) continue;
    if (
      att.url &&
      att.url.length > DEFAULT_TOOL_CONTEXT_POLICY.maxInlineImageUrlChars &&
      URL.canParse(att.url) &&
      new URL(att.url).protocol === 'data:'
    )
      continue;
    if (images.length >= DEFAULT_TOOL_CONTEXT_POLICY.maxImagesPerToolResult) break;
    images.push({
      ...(att.artifactId ? { artifactId: att.artifactId } : {}),
      ...(att.detail ? { detail: att.detail } : {}),
      ...(att.fileId ? { fileId: att.fileId } : {}),
      ...(att.filename ? { fileName: att.filename } : {}),
      ...(att.filePath ? { filePath: att.filePath } : {}),
      ...(att.url ? { imageUrl: att.url } : {}),
      ...(att.mime ? { mimeType: att.mime } : {}),
    });
  }
  return images;
}

/**
 * 用户 text part 的模型可见正文。
 *
 * 长输入自动落盘（`metadata.userInputFile`）后，模型看到的是文件索引而不是原文，
 * 由模型按需用 read 工具读取原文 —— 这是省 token 的落点。元数据缺失或损坏
 * 一律回落 `part.text`（原文），绝不把用户输入渲染成空白。
 */
function renderUserTextPartForModel(part: TextPart): string {
  const fileMeta = readUserInputFileMeta(part.metadata);
  return fileMeta ? buildUserInputFileIndexText(fileMeta) : part.text;
}

function buildUserInput(parts: MessagePart[]): {
  images: Array<{
    artifactId?: string;
    detail?: 'auto' | 'high' | 'low' | 'original';
    fileId?: string;
    fileName?: string;
    filePath?: string;
    imageUrl?: string;
    mimeType?: string;
  }>;
  text: string;
} {
  // Match opencode's toModelMessagesEffect: each part type maps to text.
  // compaction → "What did we do so far?" (opencode message-v2.ts:676-681)
  // subtask → "The following tool was executed by the user" (opencode message-v2.ts:682-686)
  // text → raw text (unless ignored)
  const segments: string[] = [];
  const images: Array<{
    artifactId?: string;
    detail?: 'auto' | 'high' | 'low' | 'original';
    fileId?: string;
    fileName?: string;
    filePath?: string;
    imageUrl?: string;
    mimeType?: string;
  }> = [];
  for (const p of parts) {
    if (p.type === 'text' && !p.ignored) {
      segments.push(renderUserTextPartForModel(p));
    } else if (p.type === 'file' && p.inputType === 'input_image') {
      images.push({
        ...(p.artifactId ? { artifactId: p.artifactId } : {}),
        ...(p.detail ? { detail: p.detail } : {}),
        ...(p.fileId ? { fileId: p.fileId } : {}),
        ...(p.filename ? { fileName: p.filename } : {}),
        ...(p.filePath ? { filePath: p.filePath } : {}),
        ...(p.url ? { imageUrl: p.url } : {}),
        ...(p.mime ? { mimeType: p.mime } : {}),
      });
    } else if (p.type === 'compaction') {
      segments.push(COMPACTION_BOUNDARY_USER_TEXT);
    } else if (p.type === 'subtask') {
      segments.push('The following tool was executed by the user');
    }
  }
  return { text: segments.join('\n').trim(), images };
}

function hasValidAssistantParts(parts: MessagePart[]): boolean {
  return parts.some((p) => {
    if (p.type === 'text' && p.text.trim().length > 0) return true;
    if (p.type === 'tool') return true;
    if (p.type === 'reasoning' && p.text.trim().length > 0) return true;
    return false;
  });
}

interface AssistantBuildResult {
  text: string;
  toolCalls: AssistantToolCall[];
  reasoning: AssistantReasoning | undefined;
}

function buildAssistantParts(
  parts: MessagePart[],
  _info: AssistantMessage,
  options?: { differentModel?: boolean },
): AssistantBuildResult {
  // Text（**全量**拼接。调用方不要直接把它当 `assistant.content`：同一轮里
  // 「先工具、后总结」的正文必须按工具位置切成两段，否则总结会落到工具结果
  // 之前 —— 见 `toModelMessages` 的 assistant 分支。）
  const text = joinTextParts(parts);

  // Tool calls — filter out parts with empty tool names to prevent
  // API-level validation errors (some providers occasionally emit a
  // tool-input-start without a toolName, which cascades into an empty
  // `name` field in the serialized request).
  const differentModelForTools = Boolean(options?.differentModel);
  const toolCalls: AssistantToolCall[] = parts
    .filter((p): p is ToolPart => p.type === 'tool')
    .filter((part) => part.tool.length > 0)
    .map((part) => {
      // Round-trip provider-scoped metadata (most importantly
      // `openai.itemId`) when replaying against the same provider.
      // We strip it on `differentModel` for the same reason we drop
      // reasoning signatures: an opaque provider-issued id has no
      // meaning to a foreign model and would either be ignored or
      // rejected, while still bloating the prefix.
      const persisted =
        !differentModelForTools &&
        part.metadata &&
        typeof part.metadata['providerMetadata'] === 'object' &&
        part.metadata['providerMetadata'] !== null
          ? (part.metadata['providerMetadata'] as Record<string, Record<string, unknown>>)
          : undefined;
      return {
        id: part.callID,
        name: part.tool,
        arguments: resolveToolArguments(part),
        ...(persisted && Object.keys(persisted).length > 0 ? { providerMetadata: persisted } : {}),
      };
    });

  // Reasoning
  const reasoningParts = parts.filter((p): p is ReasoningPart => p.type === 'reasoning');
  const trimmedReasoningText = reasoningParts
    .map((p) => p.text.trim())
    .filter((t) => t.length > 0)
    .join('\n\n');

  // Extract responseId from the first reasoning part that has one
  const responseId = reasoningParts.find((p) => p.responseId)?.responseId;

  // Extract Responses API metadata (encryptedContent / summary) stored in part.metadata
  const encryptedContent = reasoningParts
    .map((p) => p.metadata?.['encryptedContent'])
    .find((v): v is string => typeof v === 'string' && v.length > 0);
  const summary = reasoningParts
    .map((p) => p.metadata?.['summary'])
    .find((v): v is string => typeof v === 'string' && v.length > 0);
  const itemId = reasoningParts
    .map((p) => p.itemId ?? p.metadata?.['itemId'])
    .find((v): v is string => typeof v === 'string' && v.length > 0);

  // OpenAI Chat 家族：字段名 / 结构化条目按路由 `providerMetadataKey`
  // （存量行缺省 `openai`）命名空间存放，回传时交给 bridge 还原成 providerMetadata。
  const openAIReasoningKey = reasoningParts
    .map((p) => p.metadata?.['providerMetadataKey'])
    .find((v): v is string => typeof v === 'string' && v.length > 0);
  const openAIReasoningNamespace = openAIReasoningKey ?? 'openai';
  const openAIReasoningField = reasoningParts
    .map(
      (p) =>
        (p.metadata?.[openAIReasoningNamespace] as { reasoningField?: unknown } | undefined)
          ?.reasoningField,
    )
    .find((v): v is string => typeof v === 'string' && v.length > 0);
  const openAIReasoningDetails = reasoningParts
    .map(
      (p) =>
        (p.metadata?.[openAIReasoningNamespace] as { reasoningDetails?: unknown } | undefined)
          ?.reasoningDetails,
    )
    .find((v): v is ReadonlyArray<unknown> => Array.isArray(v));

  // Per-block reasoning. Anthropic extended-thinking signatures are
  // attached per-block under `metadata.anthropic.signature` (or
  // `metadata.bedrock.signature` for Bedrock-hosted Claude); collapse
  // them into per-block entries so the bridge to ModelMessage can emit
  // distinct ReasoningPart entries each carrying their own provider
  // metadata. We only emit the `blocks` array when at least one signed
  // block is present, otherwise the existing aggregated `text` path is
  // sufficient and equivalent.
  const reasoningBlocks: AssistantReasoningBlock[] = [];
  let hasSignedBlock = false;
  for (const part of reasoningParts) {
    const trimmed = part.text.trim();
    if (trimmed.length === 0) continue;
    const sigDirect = part.metadata?.['signature'];
    const sigAnthropic = (part.metadata?.['anthropic'] as { signature?: unknown } | undefined)
      ?.signature;
    const sigBedrock = (part.metadata?.['bedrock'] as { signature?: unknown } | undefined)
      ?.signature;
    const signature =
      typeof sigDirect === 'string' && sigDirect.length > 0
        ? sigDirect
        : typeof sigAnthropic === 'string' && sigAnthropic.length > 0
          ? sigAnthropic
          : typeof sigBedrock === 'string' && sigBedrock.length > 0
            ? sigBedrock
            : undefined;
    if (signature) hasSignedBlock = true;
    reasoningBlocks.push({ text: trimmed, ...(signature ? { signature } : {}) });
  }

  // opencode parity (message-v2.ts:879, 959-966): when replaying a
  // reasoning turn against a *different* model, strip the opaque
  // metadata (signature / encryptedContent / summary / responseId) so
  // we do not send a Claude signature to GPT or vice-versa. The
  // reasoning text is still carried verbatim.
  const differentModel = Boolean(options?.differentModel);

  const reasoning: AssistantReasoning | undefined =
    trimmedReasoningText.length > 0 ||
    (!differentModel &&
      (itemId ||
        responseId ||
        encryptedContent ||
        summary ||
        openAIReasoningField ||
        openAIReasoningDetails))
      ? {
          ...(trimmedReasoningText.length > 0 ? { text: trimmedReasoningText } : {}),
          ...(!differentModel && itemId ? { itemId } : {}),
          ...(!differentModel && responseId ? { responseId } : {}),
          ...(!differentModel && encryptedContent ? { encryptedContent } : {}),
          ...(!differentModel && summary ? { summary } : {}),
          ...(!differentModel && openAIReasoningField
            ? { reasoningField: openAIReasoningField }
            : {}),
          ...(!differentModel && openAIReasoningDetails
            ? { reasoningDetails: openAIReasoningDetails }
            : {}),
          ...(!differentModel && openAIReasoningKey
            ? { providerMetadataKey: openAIReasoningKey }
            : {}),
          ...(!differentModel && hasSignedBlock && reasoningBlocks.length > 0
            ? { blocks: reasoningBlocks }
            : {}),
        }
      : undefined;

  return { text, toolCalls, reasoning };
}

function resolveToolArguments(part: ToolPart): string {
  const rawArguments =
    part.state.status === 'pending' ? part.state.raw : safeStringifyForModel(part.state.input);
  return capModelString(rawArguments, MAX_TOOL_ARGUMENT_CHARS, TOOL_ARGUMENT_TRUNCATION_NOTICE);
}

function safeStringifyForModel(value: unknown): string {
  const seen = new WeakSet<object>();
  try {
    const serialized = JSON.stringify(value, (_key: string, current: unknown) => {
      if (typeof current === 'bigint') return current.toString();
      if (current && typeof current === 'object') {
        if (seen.has(current)) return '[Circular]';
        seen.add(current);
      }
      return current;
    });
    return serialized ?? String(value);
  } catch {
    return String(value);
  }
}

function capModelString(value: string, maxChars: number, notice: string): string {
  if (value.length <= maxChars) return value;
  return value.slice(0, maxChars) + notice;
}

function resolveToolOutput(
  part: ToolPart & {
    state: {
      status: 'completed';
      output: string;
      time: { start: number; end: number; compacted?: number };
    };
  },
): string {
  // Persistent compaction flag (set when microcompact pruned this result).
  // Returns the **byte-identical** reference that the prune round produced —
  // both sides call `buildMicrocompactedToolOutputReference`, so the message
  // bytes never change twice (once at prune, once when the persisted flag
  // starts applying). Changing this string without changing microcompact's
  // would reintroduce a prompt-cache invalidation on every prune.
  if (part.state.time.compacted) {
    return buildMicrocompactedToolOutputReference(part.callID);
  }

  const stored = readStoredToolResultContent(part.state.metadata);
  if (stored?.outputSummary && stored.outputSummary.trim().length > 0) {
    return projectToolOutput(
      part.callID,
      truncateToolOutput(part.tool, `${stored.outputSummary.trim()}\n\n${part.state.output}`),
    );
  }
  const output = part.state.output;
  return projectToolOutput(part.callID, truncateToolOutput(part.tool, output));
}

function resolveToolErrorOutput(part: ToolPart & { state: { status: 'error' } }): string | null {
  const partialOutput = part.state.metadata?.output;
  const output =
    part.state.metadata?.interrupted === true && typeof partialOutput === 'string'
      ? partialOutput
      : part.state.error;
  if (output === undefined || output === '') return null;
  return truncateToolOutput(part.tool, projectToolOutput(part.callID, output), { isError: true });
}
