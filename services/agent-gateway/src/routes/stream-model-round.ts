import { isNonTerminalStreamErrorCode } from '@openAwork/shared';
import type {
  DialogueMode,
  FileDiffContent,
  MessageContent,
  RunEvent,
  StreamChunk,
  UpstreamStreamSummary,
} from '@openAwork/shared';
import { Effect, Layer, Stream } from 'effect';
import * as OpenCodeLLM from '@openAwork/opencode-llm';
import { normalizeTokenCount } from '@openAwork/agent-core';
import type { WorkflowLogger, createRequestContext } from '@openAwork/logger';
import { validateThinkingBlocks } from '../session/thinking-block-validator.js';
import {
  resolveEffectiveContextWindow,
  parseContextLimitError,
} from '../compaction/context-window-resolver.js';

/**
 * 单次请求内允许的**最大续写轮次**（溢出续写 / todo 续跑共用同一上限）。
 *
 * 前身是已退役的 auto-resume 机制的 `MAX_CONSECUTIVE_TASK_PARENT_AUTO_RESUMES`；
 * 该机制随单通道交付退役后，这个上限仍被 `routes/stream.ts` 与 `routes/stream-runtime.ts`
 * 的续写判定使用——**数值保持 10 不变**，语义收敛为「续写轮次上限」。
 */
export const MAX_CONTINUATION_ROUNDS = 10;
import {
  isCompactionThresholdReached,
  parsePercentageOverride,
  type CompactionBufferSetting,
} from '../compaction/compaction-parity-contract.js';
import { isMicrocompactEnabled, microcompactMessages } from '../compaction/microcompact.js';
import {
  createCompactionRequestPrefix,
  rememberCompactionRequestPrefix,
  type CompactionRequestPrefix,
} from '../compaction/compaction-request-prefix.js';
import { boundInlineImages } from '../message/image-request-budget.js';
import {
  buildBudgetedModelRequest,
  estimateModelMessagesTokens,
  estimateProviderRequestTokens,
  estimateTokensFromText,
  createRequestShapeFingerprint,
  createMessagePrefixFingerprints,
  estimateRequestTokensFromMeasuredAnchor,
} from './stream-model-request.js';
export {
  estimateModelMessagesTokens,
  estimateProviderRequestTokens,
  estimateTokensFromText,
  estimateTokensWithCjkWeight,
  createRequestShapeFingerprint,
  createMessagePrefixFingerprints,
  estimateRequestTokensFromMeasuredAnchor,
} from './stream-model-request.js';
import { classifyUpstreamError, describeUpstreamErrorForUser } from '../provider/retry-classify.js';
import {
  toModelMessages,
  filterCompacted,
  type UnifiedMessage,
} from '../message/message-to-model-messages.js';
import { appendSessionMessageV2, markToolPartsCompactedV2 } from '../message/message-v2-adapter.js';
import { streamMessagesWithParts } from '../message/message-store-v2.js';
import { buildModifiedFilesSummaryContent } from '../tools/modified-files-summary.js';
import {
  persistSessionSnapshot,
  createRequestSnapshotRef,
} from '../session/session-snapshot-store.js';
import { appendSnapshotPart, appendPatchPart } from '../message/message-v2-adapter.js';
import type { MessageID, MessageWithParts } from '../message/message-v2-schema.js';
import { upsertArtifactsFromAssistantMessage } from '../session/assistant-content-artifacts.js';
import { touchSessionHeartbeat } from '../handoff/bus/heartbeat.js';
import { resolveSnapshotWorkspaceRoot } from '../workspace/workspace-safety.js';
import { validateWorkspacePath } from '../workspace/workspace-paths.js';
import { buildChannelRuntimePromptFromMetadata } from '../channels/channel-persona-prompt.js';
import { getSnapshotEngine } from '../snapshot/snapshot-engine.js';
import {
  getLatestSnapshotTreeForSession,
  persistSnapshotTree,
} from '../snapshot/snapshot-tree-store.js';
import type { StreamUsageSummary } from './stream-usage.js';
import type { StreamStopReason } from './stream-types.js';

export function resolveModelRoundOverflow(input: {
  readonly usage?: StreamUsageSummary;
  readonly effectiveContextWindow?: number;
  readonly modelMaxOutputTokens?: number;
  readonly autoCompactPercentOverride?: number;
  readonly autoCompactThresholdRatio?: number;
  readonly contextLimitError: ReturnType<typeof parseContextLimitError>;
  /** 自动压缩前预留的余量（`"20%"` 或 token 数）。 */
  readonly compactionBuffer?: CompactionBufferSetting;
}): boolean {
  if (input.contextLimitError !== null) {
    return true;
  }
  if (input.usage === undefined || input.effectiveContextWindow === undefined) {
    return false;
  }
  return isCompactionThresholdReached(input.usage, {
    modelContextWindow: input.effectiveContextWindow,
    ...(input.modelMaxOutputTokens !== undefined
      ? { modelMaxOutputTokens: input.modelMaxOutputTokens }
      : {}),
    ...(input.autoCompactPercentOverride !== undefined
      ? { autoCompactPercentOverride: input.autoCompactPercentOverride }
      : {}),
    ...(input.autoCompactThresholdRatio !== undefined
      ? { autoCompactThresholdRatio: input.autoCompactThresholdRatio }
      : {}),
    ...(input.compactionBuffer !== undefined ? { autoCompactBuffer: input.compactionBuffer } : {}),
  });
}

/**
 * 轮末 overflow 使用完整请求估算补齐缺失的 provider 输入用量。
 *
 * anchor 已包含其匹配历史中的 input/cache tokens，后缀也按完整请求估算；
 * 因此该数值本身就是含缓存的总输入估算。标记为 estimated 且关闭额外 cache
 * 累加，避免把 anchor 内的缓存用量重复计算或误报为 provider measured usage。
 */
export function resolveModelRoundOverflowUsage(
  usage: StreamUsageSummary | undefined,
  measuredAnchorTokens: number | undefined,
): StreamUsageSummary | undefined {
  if (measuredAnchorTokens === undefined || !Number.isFinite(measuredAnchorTokens)) {
    return usage;
  }
  if (usage?.source === 'provider' && usage.inputTokens > 0) {
    return usage;
  }
  const outputTokens = usage?.outputTokens ?? 0;
  const reasoningTokens = usage?.reasoningTokens;
  return {
    inputTokens: measuredAnchorTokens,
    outputTokens,
    totalTokens: measuredAnchorTokens + outputTokens + (reasoningTokens ?? 0),
    source: 'estimated',
    cacheTokensAreSeparate: false,
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
  };
}

import {
  THINKING_LANGUAGE_HINT_MARKERS,
  buildSyntheticRequestContextBlock,
  buildTwoPartSystemPrompts,
  detectThinkingLanguageHintFromText,
  isRunCodePromptEnabled,
  type SyntheticRequestContext,
} from './stream-system-prompts.js';
import type { resolveModelRoute } from '../provider/model-router.js';
import type { SessionStreamContext } from './stream.js';
// 运行时不再回边 `./stream.js`：`createRunEventMeta` / `createStreamErrorChunk` 的真身都在叶子
// `stream-sse-encoder.ts`。此前从 `stream.ts` value 导入会构成 stream.ts ⇄ stream-model-round.ts 运行时环。
import { createRunEventMeta, createStreamErrorChunk } from './stream-sse-encoder.js';
import type { getEnabledTools } from './stream.js';
import { writeAuditLog } from '../infra/audit-log.js';
import {
  appendReasoningChunk,
  buildReasoningBlockKey,
  closeAllOpenReasoningBlocks,
  extractReasoningEntries,
  extractReasoningTexts,
  markReasoningBlockEnded,
  type ReasoningBlock,
} from '../session/reasoning-blocks.js';
import {
  appendSessionEvent,
  createStreamSessionEventState,
  persistStreamChunkAsSessionEvents,
} from '../session/session-entry-store.js';
import { makeSessionEventId } from '../session/session-event.js';
import {
  buildNativeModel,
  runUpstreamStream,
  wrapGatewayToolsForNativeDeclarationsOnly,
} from '../v2-runtime/upstream/index.js';
import type {
  ExtendedThinkingConfig,
  ThinkingConfig,
} from '../v2-runtime/upstream/provider-options.js';
import { resolveThinkingConfig } from './thinking-request-config.js';
import { matchesRequestScope } from '../runtime/request-lineage.js';

const nativeLLMLayer = OpenCodeLLM.LLMClient.layer.pipe(
  Layer.provide(OpenCodeLLM.RequestExecutor.fetchLayer),
);

const pendingSnapshotTreeCaptures = new Set<Promise<void>>();

export async function waitForPendingSnapshotTreeCaptures(): Promise<void> {
  while (pendingSnapshotTreeCaptures.size > 0) {
    await Promise.all(Array.from(pendingSnapshotTreeCaptures));
  }
}

// `UpstreamErrorDescriptor` is preserved as a structural type so the
// `RunResult.upstreamError` field stays stable for downstream recovery
// detection in `routes/stream.ts`. The legacy `routes/upstream-error.ts`
// runtime helper that classified upstream HTTP responses is no longer
// reachable from the v2-only path; on v2-side errors we surface a plain
// `{ code, message }` shape.
type UpstreamErrorDescriptor = {
  code: string;
  message: string;
  /**
   * 中文「原因 / 上游返回 / 建议」说明（`describeUpstreamErrorForUser`）。
   * 上层的失败摘要优先用它 —— `message` 是分类短句（可能是英文占位），
   * 用户与排障面板都无法据此定位问题。
   */
  userMessage?: string;
  technicalDetail?: string;
  /**
   * Suggested wait time before the next attempt, in ms. Populated
   * from `retry-after` / `retry-after-ms` headers when the upstream
   * provider returned them. See `retry-classify.ts`.
   */
  retryAfterMs?: number;
};

export function filterMessagesByTeamTaskThread(
  messages: Iterable<MessageWithParts>,
  teamTaskThreadId?: string,
): Iterable<MessageWithParts> {
  if (!teamTaskThreadId) {
    return messages;
  }

  return (function* filterByRequestScope() {
    for (const message of messages) {
      if (matchesRequestScope(teamTaskThreadId, message.info.clientRequestId)) {
        yield message;
      }
    }
  })();
}

export function findLastAssistantTimestamp(
  messages: readonly MessageWithParts[],
): number | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.info.role === 'assistant') {
      return message.info.time.created;
    }
  }
  return undefined;
}

export function getMicrocompactTimeContext(
  messages: readonly MessageWithParts[],
  teamTaskThreadId?: string,
): { lastAssistantTimestamp?: number } | undefined {
  if (teamTaskThreadId) return undefined;
  return { lastAssistantTimestamp: findLastAssistantTimestamp(messages) };
}

const STREAM_RUNTIME_ERROR_MESSAGES = {
  genericStreamError: '流式响应处理中断，请稍后重试。',
} as const;

export interface UpstreamStreamDiagnosticsSummary {
  textDeltaCount: number;
  reasoningDeltaCount: number;
  toolCallDeltaCount: number;
  sawDone: boolean;
  sawError: boolean;
  stalled: boolean;
  openaiServiceTier?: string;
}

interface UpstreamSummaryRouteMeta {
  model: string;
  providerId?: string;
  providerType?: string;
}

function createEmptyStreamDiagnosticsSummary(): UpstreamStreamDiagnosticsSummary {
  return {
    textDeltaCount: 0,
    reasoningDeltaCount: 0,
    toolCallDeltaCount: 0,
    sawDone: false,
    sawError: false,
    stalled: false,
  };
}

function resolveRouteProviderId(route: UpstreamSummaryRouteMeta): string | undefined {
  return route.providerId ?? route.providerType;
}

export function buildUpstreamStreamSummaryLog(input: {
  model: string;
  round: number;
  upstreamProtocol: string;
  stopReason: StreamStopReason;
  diagnostics: UpstreamStreamDiagnosticsSummary;
}): {
  input: { model: string; round: number; upstreamProtocol: string };
  output: {
    stopReason: StreamStopReason;
    textDeltaCount: number;
    reasoningDeltaCount: number;
    toolCallDeltaCount: number;
    sawDone: boolean;
    sawError: boolean;
    stalled: boolean;
    openaiServiceTier?: string;
  };
  isError: boolean;
} {
  return {
    input: {
      model: input.model,
      round: input.round,
      upstreamProtocol: input.upstreamProtocol,
    },
    output: {
      stopReason: input.stopReason,
      textDeltaCount: input.diagnostics.textDeltaCount,
      reasoningDeltaCount: input.diagnostics.reasoningDeltaCount,
      toolCallDeltaCount: input.diagnostics.toolCallDeltaCount,
      sawDone: input.diagnostics.sawDone,
      sawError: input.diagnostics.sawError,
      stalled: input.diagnostics.stalled,
      ...(input.diagnostics.openaiServiceTier === undefined
        ? {}
        : { openaiServiceTier: input.diagnostics.openaiServiceTier }),
    },
    isError: false,
  };
}

export function toUpstreamStreamSummary(
  stopReason: StreamStopReason,
  diagnostics: UpstreamStreamDiagnosticsSummary,
  route: UpstreamSummaryRouteMeta,
): UpstreamStreamSummary {
  const providerId = resolveRouteProviderId(route);
  return {
    stopReason,
    textDeltaCount: diagnostics.textDeltaCount,
    reasoningDeltaCount: diagnostics.reasoningDeltaCount,
    toolCallDeltaCount: diagnostics.toolCallDeltaCount,
    modelId: route.model,
    ...(providerId ? { providerId } : {}),
    sawDone: diagnostics.sawDone,
    sawError: diagnostics.sawError,
    stalled: diagnostics.stalled,
    ...(diagnostics.openaiServiceTier === undefined
      ? {}
      : { openaiServiceTier: diagnostics.openaiServiceTier }),
  };
}

type WorkflowStepHandle = ReturnType<WorkflowLogger['start']>;

interface StreamAccumulationState {
  assistantThinkingBlocks: ReasoningBlock[];
  assistantText: string;
  /**
   * Per-call accumulator. `providerMetadata` is attached when the
   * upstream `tool-call` event surfaces a `providerMetadata` payload —
   * the OpenAI Responses adapter sends `openai.itemId` (`fc_xxx`)
   * here, and replaying it on subsequent rounds is required for the
   * upstream prompt-cache prefix to stay byte-stable across turns
   * (without it, the native upstream rebuilds `function_call.id` from the call_id
   * fallback, OpenAI re-keys the item, and every subsequent round 2+
   * cache-prefix from this point on misses).
   */
  toolCalls: Map<
    string,
    {
      toolName: string;
      inputText: string;
      providerMetadata?: Record<string, Record<string, unknown>>;
    }
  >;
  /**
   * Ordered record of every reasoning / text / tool_call segment as it arrives
   * over the wire. `buildAssistantContent` uses this to persist messages in
   * the true event order so refreshed transcripts and live streams render the
   * same sequence (e.g. tool → text → tool → text rather than the legacy
   * `reasoning → text → tool` flattening which loses interleaving).
   * Tool segments hold a stable `toolCallId` reference so streamed
   * `tool_call_delta` chunks for the same call merge in place instead of
   * appending duplicate segments per delta.
   */
  contentSegments: OrderedContentSegment[];
  /** Timestamp of the first text_delta or thinking_delta chunk. */
  firstContentAt?: number;
  /** Encrypted reasoning content from Responses API, needed for multi-turn. */
  reasoningEncryptedContent?: string;
  /** Reasoning output item id from Responses API, needed for multi-turn replay. */
  reasoningItemId?: string;
  /** Reasoning summary from Responses API. */
  reasoningSummary?: string;
  /** Response ID from Responses API, used as previous_response_id for caching. */
  responseId?: string;
}

type OrderedContentSegment =
  | { kind: 'text'; text: string }
  | {
      kind: 'reasoning';
      /**
       * Stable identity of the reasoning block this segment mirrors,
       * derived via `buildReasoningBlockKey(chunk)` so we can match later
       * deltas back to the same segment regardless of intervening text /
       * tool segments. (Switching from `blockIndex: number` because the
       * "length-1" trick to find the just-touched block was wrong when
       * `appendReasoningChunk` extended a non-tail block, causing later
       * deltas of an earlier block to leak into a different segment and
       * scramble the rendered order.)
       */
      blockKey: string;
      text: string;
      startedAt?: number;
      endedAt?: number;
    }
  | { kind: 'tool_call'; toolCallId: string; toolName: string };

/**
 * UnifiedMessage version of applyThinkingLanguageHintToConversation.
 *
 * Legacy in-memory fallback for sessions whose user messages were stored
 * before persist-time thinking-hint injection landed. New user messages
 * carry the hint as a `synthetic: true` trailing text part written by
 * `persistStreamUserMessage` → `resolvePersistedUserContent`, which keeps
 * the prompt-cache prefix byte-stable across turns. When the latest user
 * message already contains a known hint marker (post-fix or already-
 * injected legacy session) we skip injection so we don't double-append
 * and re-introduce the byte-instability the caching fix was designed to
 * eliminate.
 */
function applyThinkingLanguageHintToUnifiedMessages(
  messages: UnifiedMessage[],
  hint: string | null,
): UnifiedMessage[] {
  if (!hint) return messages;
  const result: UnifiedMessage[] = messages.map((msg) => ({ ...msg }));
  for (let i = result.length - 1; i >= 0; i--) {
    const msg = result[i]!;
    if (msg.role === 'user') {
      const content = typeof msg.content === 'string' ? msg.content : '';
      // Skip injection when the persisted user content already carries a
      // recognised thinking-language hint (post-fix sessions write it as
      // a `synthetic: true` trailing text part in DB).
      const alreadyHasHint = THINKING_LANGUAGE_HINT_MARKERS.some((marker) =>
        content.includes(marker),
      );
      if (alreadyHasHint) {
        break;
      }
      msg.content = `${msg.content}\n\n[${hint}]`;
      break;
    }
  }
  return result;
}

/**
 * UnifiedMessage version of injectSyntheticRequestContext.
 *
 * Legacy in-memory fallback for sessions whose user messages were stored
 * before persist-time synthetic injection landed. New user messages get the
 * synthetic block stored as a `synthetic: true` text part by
 * `persistStreamUserMessage` → `resolvePersistedUserContent`, which keeps
 * the prompt-cache prefix byte-stable across turns (the websearch low-cache-
 * hit root cause). When the latest user message already starts with the
 * persisted `<system-reminder>` envelope we skip injection so we don't
 * double-prepend (and thus don't mutate the byte-identical prefix that the
 * upstream prompt cache is pointing at).
 */
// Exported for unit tests; production code should keep going through
// `runModelRound`. See `__tests__/inject-synthetic-request-context.test.ts`.
export function injectSyntheticRequestContextUnified(
  messages: UnifiedMessage[],
  context: SyntheticRequestContext,
  options: {
    /**
     * 把合成上下文作为**独立的末尾 user 消息**追加，而不是就地改写最后一条
     * user 消息。
     *
     * 唤醒轮（`continueFromHistory`）必须传 true：那一轮不落新用户消息，
     * 「最后一条 user 消息」属于**上一轮**。就地注入等于改写历史字节——
     * 那条消息之后的 prompt-cache 前缀失效，且下一轮用户再发言时注入的前缀又消失，
     * 于是每轮都要重算。追加一条新消息则只动尾部（本来就是缓存断点）。
     */
    appendAsMessage?: boolean;
  } = {},
): UnifiedMessage[] {
  const block = buildSyntheticRequestContextBlock(context);
  if (!block) return messages;

  if (options.appendAsMessage === true) {
    return [
      ...messages,
      { role: 'user', content: `<system-reminder>\n${block}\n</system-reminder>` },
    ];
  }

  const result: UnifiedMessage[] = messages.map((msg) => ({ ...msg }));
  for (let i = result.length - 1; i >= 0; i--) {
    const msg = result[i]!;
    if (msg.role === 'user') {
      // Skip injection when the persisted user content already carries the
      // `<system-reminder>` envelope (post-fix sessions). Mirrors the
      // marker emitted by `resolvePersistedUserContent`.
      const content = typeof msg.content === 'string' ? msg.content : '';
      if (content.startsWith('<system-reminder>\n')) {
        break;
      }
      msg.content = `<system-reminder>\n${block}\n</system-reminder>\n\n${msg.content}`;
      break;
    }
  }
  return result;
}

function createAccumulationState(): StreamAccumulationState {
  return {
    assistantThinkingBlocks: [],
    assistantText: '',
    toolCalls: new Map(),
    contentSegments: [],
    reasoningEncryptedContent: undefined,
    reasoningSummary: undefined,
  };
}

function _buildAssistantTextWithThinking(text: string, thinking: string): string {
  const normalizedThinking = thinking.trim();
  const normalizedText = text.trim();

  if (normalizedThinking.length === 0) {
    return text;
  }

  const fenceMatches = normalizedThinking.match(/`{3,}/g);
  const longestFence = fenceMatches?.reduce((max, value) => Math.max(max, value.length), 2) ?? 2;
  const fence = '`'.repeat(longestFence + 1);
  const thinkingBlock = `${fence}thinking\n${normalizedThinking}\n${fence}`;
  return normalizedText.length > 0 ? `${thinkingBlock}\n\n${text}` : thinkingBlock;
}

function accumulateChunk(state: StreamAccumulationState, chunk: StreamChunk): void {
  if (chunk.type === 'text_delta') {
    if (state.firstContentAt === undefined) state.firstContentAt = Date.now();
    state.assistantText += chunk.delta;
    // Order-preserving mirror: extend the trailing text segment if the most
    // recent segment is also text, otherwise open a new one. This way the
    // segment list keeps the original interleaving with reasoning / tool
    // segments instead of being collapsed into a single tail-text block.
    const last = state.contentSegments.at(-1);
    if (last?.kind === 'text') {
      last.text += chunk.delta;
    } else {
      state.contentSegments.push({ kind: 'text', text: chunk.delta });
    }
    return;
  }

  if (chunk.type === 'thinking_start') {
    // Pure UI hint — gateway accumulator has nothing to do because reasoning
    // blocks are created lazily on first delta. Forwarded to clients via
    // `writeChunk` upstream of this accumulator.
    return;
  }

  if (chunk.type === 'thinking_delta') {
    if (state.firstContentAt === undefined) state.firstContentAt = Date.now();
    state.assistantThinkingBlocks = appendReasoningChunk(state.assistantThinkingBlocks, chunk);
    // Trailing-segment extension only: if the wire stream interleaves
    // reasoning with text/tool deltas (e.g. reasoning_A → text →
    // reasoning_A → tool), each reasoning run produces its own segment so
    // the persisted ordering matches the true wire arrival. Segments share
    // a `blockKey` for identity (and metadata mirroring), but the `text`
    // captured here is the *delta* for this contiguous run, not the
    // block's combined full text.
    const blockKey = buildReasoningBlockKey(chunk);
    const block = state.assistantThinkingBlocks.find((entry) => entry.key === blockKey);
    const last = state.contentSegments.at(-1);
    if (last?.kind === 'reasoning' && last.blockKey === blockKey) {
      last.text += chunk.delta;
      if (last.startedAt === undefined && typeof block?.startedAt === 'number') {
        last.startedAt = block.startedAt;
      }
      if (typeof block?.endedAt === 'number') last.endedAt = block.endedAt;
    } else {
      state.contentSegments.push({
        kind: 'reasoning',
        blockKey,
        text: chunk.delta,
        ...(typeof block?.startedAt === 'number' ? { startedAt: block.startedAt } : {}),
        ...(typeof block?.endedAt === 'number' ? { endedAt: block.endedAt } : {}),
      });
    }
    return;
  }

  if (chunk.type === 'thinking_end') {
    state.assistantThinkingBlocks = markReasoningBlockEnded(state.assistantThinkingBlocks, chunk);
    // Capture Responses-API encrypted reasoning payload (forwarded by
    // the v2 stream-runner via thinking_end.providerMetadata) so the
    // round-2 input replay includes the same encrypted reasoning item
    // the upstream produced. Without this, OpenAI rejects round 2 as
    // "missing reasoning replay".
    const pmd = chunk.providerMetadata;
    if (pmd && typeof pmd.encryptedContent === 'string' && pmd.encryptedContent.length > 0) {
      state.reasoningEncryptedContent = pmd.encryptedContent;
    }
    if (pmd && typeof pmd.summary === 'string' && pmd.summary.length > 0) {
      state.reasoningSummary = pmd.summary;
    }
    if (pmd && typeof pmd.responseId === 'string' && pmd.responseId.length > 0) {
      state.responseId = pmd.responseId;
    }
    if (typeof chunk.itemId === 'string' && chunk.itemId.trim().length > 0) {
      state.reasoningItemId = chunk.itemId;
    }
    // Mark every matching segment's endedAt. With the trailing-segment
    // accumulation strategy, a single reasoning block may have produced
    // multiple non-contiguous segments; closing all of them prevents the
    // earlier slices from rendering as "still thinking" forever. Legacy
    // chunks without identity close all open reasoning segments, mirroring
    // `markReasoningBlockEnded`'s fallback. We do *not* overwrite
    // `segment.text` from `block.text` — segments carry per-run deltas
    // now, while `block.text` is the merged full reasoning.
    const hasIdentity =
      (typeof chunk.itemId === 'string' && chunk.itemId.trim().length > 0) ||
      typeof chunk.outputIndex === 'number' ||
      typeof chunk.summaryIndex === 'number';
    const endedAt = chunk.occurredAt ?? Date.now();
    if (hasIdentity) {
      const targetKey = buildReasoningBlockKey(chunk);
      for (const segment of state.contentSegments) {
        if (segment.kind !== 'reasoning' || segment.blockKey !== targetKey) continue;
        if (segment.endedAt === undefined) segment.endedAt = endedAt;
      }
    } else {
      for (const segment of state.contentSegments) {
        if (segment.kind !== 'reasoning') continue;
        if (segment.endedAt === undefined) segment.endedAt = endedAt;
      }
    }
    return;
  }

  if (chunk.type !== 'tool_call_delta') return;
  const existing = state.toolCalls.get(chunk.toolCallId);
  // Merge provider metadata across deltas. The streaming opener and
  // per-input deltas leave it undefined; the *closer* delta emitted at
  // tool-call resolution is what ferries `openai.itemId` (`fc_xxx`)
  // and any sibling provider keys. Earlier metadata (if any) wins for
  // a given (provider, key) tuple — we only fill empty slots so a
  // closer that re-affirms `openai.itemId` does not clobber it.
  const incomingMetadata = chunk.providerMetadata;
  const mergedMetadata = mergeToolCallProviderMetadata(
    existing?.providerMetadata,
    incomingMetadata,
  );
  state.toolCalls.set(chunk.toolCallId, {
    toolName: chunk.toolName,
    inputText: `${existing?.inputText ?? ''}${chunk.inputDelta}`,
    ...(mergedMetadata ? { providerMetadata: mergedMetadata } : {}),
  });
  // Order-preserving mirror: ensure exactly one tool_call segment per
  // toolCallId, positioned where it first appeared in the wire stream.
  // Subsequent argument deltas update toolCalls map only — segment carries
  // just the identity reference and buildAssistantContent reads the latest
  // input from the map at finalize time.
  if (
    !state.contentSegments.some(
      (segment) => segment.kind === 'tool_call' && segment.toolCallId === chunk.toolCallId,
    )
  ) {
    state.contentSegments.push({
      kind: 'tool_call',
      toolCallId: chunk.toolCallId,
      toolName: chunk.toolName,
    });
  }
}

/**
 * Merge two `tool-call.providerMetadata` records, preferring values
 * that already exist on the in-flight accumulator. Both arguments are
 * allowed to be undefined; the result is undefined when neither side
 * supplied a non-empty payload, so callers can spread the return into
 * `{ ...(merged ? { providerMetadata: merged } : {}) }` without
 * persisting an empty object.
 *
 * Why "earlier-wins": the OpenAI Responses protocol emits `openai.itemId`
 * on the first `tool-call` event for a
 * given call_id. A late re-emit (e.g. after a retry) carrying the
 * same id is harmless, but a closer that arrives with an empty
 * payload must NOT overwrite the previously-captured itemId.
 */
function mergeToolCallProviderMetadata(
  existing: Record<string, Record<string, unknown>> | undefined,
  incoming: Record<string, Record<string, unknown>> | undefined,
): Record<string, Record<string, unknown>> | undefined {
  if (!existing && !incoming) return undefined;
  if (!existing) return incoming;
  if (!incoming) return existing;
  const merged: Record<string, Record<string, unknown>> = { ...existing };
  for (const [providerKey, providerValue] of Object.entries(incoming)) {
    const previous = merged[providerKey];
    if (!previous) {
      merged[providerKey] = providerValue;
      continue;
    }
    merged[providerKey] = { ...providerValue, ...previous };
  }
  return merged;
}

/**
 * 把流式累积的 tool_call arguments 文本解析为对象。
 *
 * 上游在流式中途断掉时(内网兼容网关丢 delta、stall、max_tokens 截断),累积文本会
 * 停在半截 JSON 上。此时若直接退化成 `{ raw }`,所有必填字段都会校验失败(例如
 * bash 的 `command: Required`),模型拿不到任何可自纠的反馈。因此先做 partial-JSON
 * 恢复(与 opencode-llm `tool-stream` 的既有策略一致),恢复结果仍非对象时才落
 * `{ raw }` 兜底。
 */
function parseToolInput(raw: string): Record<string, unknown> {
  const normalized = raw.trim();
  if (normalized.length === 0) {
    return {};
  }

  const direct = tryParseJsonObject(normalized);
  if (direct) return direct;

  const recovered = tryParsePartialJsonObject(normalized);
  if (recovered) return recovered;

  return { raw: normalized };
}

/** 严格 JSON 解析;非对象(数组 / 标量)或解析失败时返回 null。 */
function tryParseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    return isJsonObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** partial-JSON 恢复:尽力从半截文本里取回已完成的键。 */
function tryParsePartialJsonObject(text: string): Record<string, unknown> | null {
  try {
    const recovered = OpenCodeLLM.parsePartialJSON(text);
    return isJsonObject(recovered) ? recovered : null;
  } catch {
    return null;
  }
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function buildAssistantContent(
  state: StreamAccumulationState,
  turnFileDiffs?: Map<string, FileDiffContent>,
): MessageContent[] {
  // Preferred path: emit MessageContent[] in the same wire order the chunks
  // arrived in. This drives both persistence and `partsFromAssistantTrace`
  // so refreshed transcripts mirror what the live stream rendered, and
  // tool / text / reasoning interleaving (round-internal sequence) is
  // preserved instead of being flattened to reasoning → text → tool.
  if (state.contentSegments.length > 0) {
    return buildOrderedAssistantContent(state, turnFileDiffs);
  }

  // Fallback path (legacy): kept for safety in case a code path bypasses
  // accumulateChunk and writes directly to the flat fields. Mirrors the
  // historical reasoning → text → tool ordering. Once we are confident the
  // segment-based path covers every accumulator entry point, this branch
  // can be removed.
  const content: MessageContent[] = [];
  const reasoningItemId =
    state.reasoningItemId ??
    state.assistantThinkingBlocks
      .map((block) => /^item:(.*):output:-?\d+:summary:-?\d+$/.exec(block.key)?.[1])
      .find((itemId): itemId is string => typeof itemId === 'string' && itemId.length > 0);

  // Store reasoning as a separate part so it can be reconstructed
  // as a reasoning item for the Responses API in multi-turn conversations.
  const reasoningEntries = extractReasoningEntries(state.assistantThinkingBlocks);
  // OpenAI Chat 家族的占位块（text 为空）会被 `extractReasoningEntries`
  // 过滤掉，这里单独取回，保证元数据仍然落库。
  const openAIReasoningMetaBlock = state.assistantThinkingBlocks.find(
    (block) =>
      (typeof block.reasoningField === 'string' && block.reasoningField.length > 0) ||
      Array.isArray(block.reasoningDetails),
  );
  if (
    reasoningEntries.length > 0 ||
    openAIReasoningMetaBlock !== undefined ||
    Boolean(reasoningItemId) ||
    Boolean(state.reasoningEncryptedContent) ||
    Boolean(state.reasoningSummary) ||
    Boolean(state.responseId)
  ) {
    if (reasoningEntries.length === 0) {
      content.push({
        type: 'reasoning',
        text: '',
        ...(reasoningItemId ? { itemId: reasoningItemId } : {}),
        ...(state.reasoningEncryptedContent
          ? { encryptedContent: state.reasoningEncryptedContent }
          : {}),
        ...(state.reasoningSummary ? { summary: state.reasoningSummary } : {}),
        ...(state.responseId ? { responseId: state.responseId } : {}),
        ...(openAIReasoningMetaBlock === undefined
          ? {}
          : {
              ...(typeof openAIReasoningMetaBlock.reasoningField === 'string' &&
              openAIReasoningMetaBlock.reasoningField.length > 0
                ? { reasoningField: openAIReasoningMetaBlock.reasoningField }
                : {}),
              ...(Array.isArray(openAIReasoningMetaBlock.reasoningDetails)
                ? { reasoningDetails: openAIReasoningMetaBlock.reasoningDetails }
                : {}),
              ...(typeof openAIReasoningMetaBlock.providerMetadataKey === 'string' &&
              openAIReasoningMetaBlock.providerMetadataKey.length > 0
                ? { providerMetadataKey: openAIReasoningMetaBlock.providerMetadataKey }
                : {}),
            }),
      });
    } else {
      reasoningEntries.forEach((entry, index) => {
        content.push({
          type: 'reasoning',
          text: entry.text,
          ...(typeof entry.startedAt === 'number' ? { startedAt: entry.startedAt } : {}),
          ...(typeof entry.endedAt === 'number' ? { endedAt: entry.endedAt } : {}),
          ...(typeof entry.signature === 'string' && entry.signature.length > 0
            ? { signature: entry.signature }
            : {}),
          ...(typeof entry.reasoningField === 'string' && entry.reasoningField.length > 0
            ? { reasoningField: entry.reasoningField }
            : {}),
          ...(Array.isArray(entry.reasoningDetails)
            ? { reasoningDetails: entry.reasoningDetails }
            : {}),
          ...(typeof entry.providerMetadataKey === 'string' && entry.providerMetadataKey.length > 0
            ? { providerMetadataKey: entry.providerMetadataKey }
            : {}),
          ...(index === 0 && reasoningItemId ? { itemId: reasoningItemId } : {}),
          ...(index === 0 && state.reasoningEncryptedContent
            ? { encryptedContent: state.reasoningEncryptedContent }
            : {}),
          ...(index === 0 && state.reasoningSummary ? { summary: state.reasoningSummary } : {}),
          ...(index === 0 && state.responseId ? { responseId: state.responseId } : {}),
        });
      });
    }
  }

  if (state.assistantText.trim().length > 0) {
    content.push({ type: 'text', text: state.assistantText.trim() });
  }

  state.toolCalls.forEach((toolCall, toolCallId) => {
    const inputText = toolCall.inputText.trim();
    content.push({
      type: 'tool_call',
      toolCallId,
      toolName: toolCall.toolName,
      input: parseToolInput(inputText),
      ...(inputText.length > 0 ? { rawArguments: inputText } : {}),
      ...(toolCall.providerMetadata && Object.keys(toolCall.providerMetadata).length > 0
        ? { providerMetadata: toolCall.providerMetadata }
        : {}),
    });
  });

  const summary = turnFileDiffs ? buildModifiedFilesSummaryContent(turnFileDiffs) : null;
  if (summary) {
    content.push(summary);
  }

  return content.length > 0 ? content : [{ type: 'text', text: '' }];
}

function buildOrderedAssistantContent(
  state: StreamAccumulationState,
  turnFileDiffs?: Map<string, FileDiffContent>,
): MessageContent[] {
  const content: MessageContent[] = [];
  const reasoningItemId =
    state.reasoningItemId ??
    state.assistantThinkingBlocks
      .map((block) => /^item:(.*):output:-?\d+:summary:-?\d+$/.exec(block.key)?.[1])
      .find((itemId): itemId is string => typeof itemId === 'string' && itemId.length > 0);
  // Some Responses-API metadata only attaches once per assistant message, so
  // we apply it to the first reasoning segment we emit (matching the legacy
  // path's `index === 0` semantics).
  let reasoningMetadataAttached = false;
  // If reasoning text is empty but Responses-API metadata is present, the
  // legacy path still emitted a synthetic reasoning placeholder so multi-turn
  // calls can replay encrypted reasoning. Mirror that behaviour by injecting
  // a placeholder ahead of any other content when no reasoning segment will
  // otherwise carry the metadata.
  const hasResponsesMeta =
    Boolean(reasoningItemId) ||
    Boolean(state.reasoningEncryptedContent) ||
    Boolean(state.reasoningSummary) ||
    Boolean(state.responseId);
  // OpenAI Chat 家族：只有结构化条目、没有 delta 的思维链会落成占位块
  // （见 markReasoningBlockEnded），这里必须补一个内容条目，否则元数据
  // 在持久化时丢失。
  const openAIReasoningMetaBlock = state.assistantThinkingBlocks.find(
    (block) =>
      (typeof block.reasoningField === 'string' && block.reasoningField.length > 0) ||
      Array.isArray(block.reasoningDetails),
  );
  const hasReasoningSegment = state.contentSegments.some((segment) => segment.kind === 'reasoning');
  if ((hasResponsesMeta || openAIReasoningMetaBlock !== undefined) && !hasReasoningSegment) {
    content.push({
      type: 'reasoning',
      text: '',
      ...(reasoningItemId ? { itemId: reasoningItemId } : {}),
      ...(state.reasoningEncryptedContent
        ? { encryptedContent: state.reasoningEncryptedContent }
        : {}),
      ...(state.reasoningSummary ? { summary: state.reasoningSummary } : {}),
      ...(state.responseId ? { responseId: state.responseId } : {}),
      ...(openAIReasoningMetaBlock === undefined
        ? {}
        : {
            ...(typeof openAIReasoningMetaBlock.reasoningField === 'string' &&
            openAIReasoningMetaBlock.reasoningField.length > 0
              ? { reasoningField: openAIReasoningMetaBlock.reasoningField }
              : {}),
            ...(Array.isArray(openAIReasoningMetaBlock.reasoningDetails)
              ? { reasoningDetails: openAIReasoningMetaBlock.reasoningDetails }
              : {}),
            ...(typeof openAIReasoningMetaBlock.providerMetadataKey === 'string' &&
            openAIReasoningMetaBlock.providerMetadataKey.length > 0
              ? { providerMetadataKey: openAIReasoningMetaBlock.providerMetadataKey }
              : {}),
          }),
    });
    reasoningMetadataAttached = true;
  }

  for (const segment of state.contentSegments) {
    if (segment.kind === 'text') {
      const trimmed = segment.text.trim();
      if (trimmed.length === 0) continue;
      content.push({ type: 'text', text: trimmed });
      continue;
    }

    if (segment.kind === 'reasoning') {
      // Segments now carry per-run deltas (not the merged block full text)
      // so the persisted MessageContent[] reflects the true wire ordering
      // when reasoning is interleaved with text/tool segments. The
      // ReasoningBlock is consulted only as a fallback for missing
      // timestamps (e.g. block.startedAt/endedAt may be set by upstream
      // but the chunk lacked occurredAt).
      const block = state.assistantThinkingBlocks.find((entry) => entry.key === segment.blockKey);
      const text = segment.text;
      const startedAt = segment.startedAt ?? block?.startedAt;
      const endedAt = segment.endedAt ?? block?.endedAt;
      const shouldAttachMeta = !reasoningMetadataAttached && hasResponsesMeta;
      // OpenAI Chat 家族：字段名 / 结构化条目是响应级元数据，挂在第一个
      // 思维链内容条目上（与 `markReasoningBlockEnded` 的约定一致）。
      const openAIReasoningField =
        typeof block?.reasoningField === 'string' && block.reasoningField.length > 0
          ? block.reasoningField
          : undefined;
      const openAIReasoningDetails = Array.isArray(block?.reasoningDetails)
        ? block.reasoningDetails
        : undefined;
      const openAIReasoningKey =
        typeof block?.providerMetadataKey === 'string' && block.providerMetadataKey.length > 0
          ? block.providerMetadataKey
          : undefined;
      const hasOpenAIReasoningMeta =
        openAIReasoningField !== undefined ||
        openAIReasoningDetails !== undefined ||
        openAIReasoningKey !== undefined;
      // Skip orphan reasoning segments — i.e. a `thinking_start` was emitted
      // but the wire stream got cut to a tool_use (or finished early)
      // before any `thinking_delta` arrived AND no Responses-API metadata
      // (encryptedContent / summary / responseId) needs to ride along.
      // Persisting these segments serves no purpose: the model can't
      // consume them on the next turn (no encrypted payload), and the
      // client renders them as a stray "Thinking:" header with no body.
      // Real content (text non-empty) and the metadata-carrying placeholder
      // both still emit below.
      if (text.trim().length === 0 && !shouldAttachMeta && !hasOpenAIReasoningMeta) {
        continue;
      }
      const signature = block?.signature;
      content.push({
        type: 'reasoning',
        text,
        ...(typeof startedAt === 'number' ? { startedAt } : {}),
        ...(typeof endedAt === 'number' ? { endedAt } : {}),
        ...(typeof signature === 'string' && signature.length > 0 ? { signature } : {}),
        ...(openAIReasoningField === undefined ? {} : { reasoningField: openAIReasoningField }),
        ...(openAIReasoningDetails === undefined
          ? {}
          : { reasoningDetails: openAIReasoningDetails }),
        ...(openAIReasoningKey === undefined ? {} : { providerMetadataKey: openAIReasoningKey }),
        ...(shouldAttachMeta && reasoningItemId ? { itemId: reasoningItemId } : {}),
        ...(shouldAttachMeta && state.reasoningEncryptedContent
          ? { encryptedContent: state.reasoningEncryptedContent }
          : {}),
        ...(shouldAttachMeta && state.reasoningSummary ? { summary: state.reasoningSummary } : {}),
        ...(shouldAttachMeta && state.responseId ? { responseId: state.responseId } : {}),
      });
      if (shouldAttachMeta) reasoningMetadataAttached = true;
      continue;
    }

    // tool_call segment: read the latest accumulated arguments from
    // state.toolCalls so streamed deltas land in the right call.
    const toolCallEntry = state.toolCalls.get(segment.toolCallId);
    if (!toolCallEntry) continue;
    const inputText = toolCallEntry.inputText.trim();
    content.push({
      type: 'tool_call',
      toolCallId: segment.toolCallId,
      toolName: toolCallEntry.toolName,
      input: parseToolInput(inputText),
      ...(inputText.length > 0 ? { rawArguments: inputText } : {}),
      ...(toolCallEntry.providerMetadata && Object.keys(toolCallEntry.providerMetadata).length > 0
        ? { providerMetadata: toolCallEntry.providerMetadata }
        : {}),
    });
  }

  const summary = turnFileDiffs ? buildModifiedFilesSummaryContent(turnFileDiffs) : null;
  if (summary) {
    content.push(summary);
  }

  return content.length > 0 ? content : [{ type: 'text', text: '' }];
}

// 错误正文构造的**唯一真相源**在 `stream-error-handler.ts`（含可选 `\n\n技术详情：` 后缀）。
// 此处改为转发同一实现，消除「轮次路径带技术详情、顶层路径不带」的落库内容不一致。
import { buildErrorContent } from './stream-error-handler.js';

export function buildUserFacingStreamErrorMessage(input: {
  classificationMessage?: string;
  fallbackMessage: string;
}): string {
  const message = input.classificationMessage?.trim();
  if (message && message.length > 0) {
    switch (message) {
      case 'Provider is overloaded':
        return '模型服务当前负载过高，请稍后重试。';
      case 'Rate Limited':
      case 'Too Many Requests':
        return '请求过于频繁，请稍后重试。';
      default:
        return message;
    }
  }
  return STREAM_RUNTIME_ERROR_MESSAGES.genericStreamError;
}

function isToolUseStopReason(reason: StreamStopReason): boolean {
  return reason === 'tool_use';
}

function isTeamSession(sessionContext: SessionStreamContext): boolean {
  return sessionContext.roleLayer !== null;
}

import type { StreamRequest } from './stream.js';
import { logGatewayWarn } from '../infra/gateway-logger.js';

function createIntermediateAssistantRequestId(clientRequestId: string, round: number): string {
  return `${clientRequestId}:assistant:${round}`;
}

/**
 * 把上游 chunk 收口成「下发给客户端」的形态。
 *
 * ## 正文 / 思考增量必须带轮次号
 *
 * 客户端靠 `round` 区分「重放已提交轮」（丢弃）与「新一轮内容」（接受）——
 * `run-session-attach-effect.ts` 的 `isReplayedCommittedRound` 与
 * `use-conversation-stream.ts` 的 `event.round <= committedRoundIndex` 都以它为判据。
 * 缺失时只能退回「`accumulated` 是否已落库」这类启发式，而启发式一旦误判就是
 * **丢内容**（现场：回答提问后的续跑正文整段不进本地缓冲，界面只剩旧内容）。
 *
 * ## 为什么收口在这里，而不是各个调用方
 *
 * 这条包装原先写在 `stream.ts` 的轮次循环里（只覆盖**普通发送**）。回答续跑走的是
 * `stream-runtime.ts` 的 `continueFromApprovedToolResult`，它的 `writeChunk` 直接
 * `publishSessionRunEvent`，于是「回答提问后的续跑」整段没有轮次号；而
 * `withReplayRound` 也补不出来 —— `session_run_events.client_request_id` 存的是
 * 请求 base，没有 `:assistant:<n>` 后缀（`replay-round.ts` 有实测记录）。
 *
 * 放在 `runModelRound` 的唯一出口后，**所有**调用方（普通发送 / 回答续跑 / 审批
 * 续跑 / 未来新增路径）自动获得轮次号，不需要各自记得包一层。
 *
 * `error` 分支保持原有行为：`message` 是给用户看的短句，真正的上游原因只在
 * `technicalDetail` 里，缺失时用 `message` 兜底。
 */
// 导出给单测直接驱动（生产路径只经 `runModelRound` 的唯一出口调用）。
export function buildClientChunk(chunk: StreamChunk, round: number): StreamChunk {
  if (chunk.type === 'error') {
    return {
      ...chunk,
      technicalDetail: chunk.technicalDetail ?? chunk.message,
    };
  }
  if (chunk.type === 'text_delta' || chunk.type === 'thinking_delta') {
    return { ...chunk, round };
  }
  return chunk;
}

/**
 * 请求失败时落一条 `status: 'error'` 的终轮消息。
 *
 * 失败轮的部分输出使用独立的轮次 ID。这里仅写请求级错误消息，
 * 绝不能回溯改写本请求下的中间轮与工具结果：
 * 那些轮次是成功的，改写只会让用户看到「每条工具卡片下面都挂着错误」，而工具其实
 * 全都成功了（2026-11-26 现场：上游 `502: Proxy error` 让 15 个成功的工具轮全部
 * 变成 error，真正的错误原因反而因为没落库而在刷新后消失）。
 *
 * 历史实现 `markFailedRequestScopeMessages()` 走的正是
 * `updateSessionMessagesStatusByRequestScope({ roles: ['assistant', 'tool'] })`
 * —— 按 `clientRequestId` 前缀把整族消息改写成 error，已删除。
 *
 * `replaceExisting` 只精确命中同一 `clientRequestId` + `role` 的行（adapter 侧
 * `deleteSessionMessagesByExactRequestRole`），因此重试同一请求不会堆出两条错误消息。
 */
export function persistFailedRoundMessage(input: {
  agentId?: string | null;
  clientRequestId: string;
  code: string;
  message: string;
  modelID?: string;
  providerID?: string;
  sessionId: string;
  technicalDetail?: string;
  userId: string;
}): void {
  try {
    appendSessionMessageV2({
      sessionId: input.sessionId,
      userId: input.userId,
      role: 'assistant',
      content: buildErrorContent(input.code, input.message, input.technicalDetail),
      clientRequestId: input.clientRequestId,
      status: 'error',
      replaceExisting: true,
      ...(input.modelID ? { modelID: input.modelID } : {}),
      ...(input.providerID ? { providerID: input.providerID } : {}),
      ...(input.agentId ? { agentId: input.agentId } : {}),
    });
  } catch (error) {
    // 错误处理路径**不允许再抛**：本函数全部调用点都在 `catch (err)` 块内
    // （`stream-model-round.ts` 的三处失败分支）。在这里抛出等于用「落库失败」
    // 覆盖调用方正在处理的原始错误——2026-11-27 现场就是这个形状：网关关闭流程
    // 已 `closeDb()`，落库抛 `Database has closed`，用户看到的是它，
    // 真正的上游原因永久丢失。
    //
    // 降级口径：只记 warn。调用方仍持有原始错误，照常推送 / 收尾 / 写审计，
    // 因此「失败轮没落库」的代价仅限「刷新后看不到这条错误气泡」，远小于
    // 「错误原因被替换」。
    logGatewayWarn('失败轮消息落库失败（已跳过，原始错误仍在调用方）', {
      sessionId: input.sessionId,
      clientRequestId: input.clientRequestId,
      code: input.code,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function mergeStreamUsageSummary(
  previous: StreamUsageSummary | undefined,
  next: StreamUsageSummary,
): StreamUsageSummary {
  if (!previous) {
    return next;
  }

  const primary = next.totalTokens >= previous.totalTokens ? next : previous;
  const fallback = primary === next ? previous : next;
  const reasoningTokens = primary.reasoningTokens ?? fallback.reasoningTokens;
  const cacheReadTokens = primary.cacheReadTokens ?? fallback.cacheReadTokens;
  const cacheWriteTokens = primary.cacheWriteTokens ?? fallback.cacheWriteTokens;
  return {
    inputTokens: primary.inputTokens,
    outputTokens: primary.outputTokens,
    totalTokens: primary.totalTokens,
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(primary.source !== undefined ? { source: primary.source } : {}),
    ...(primary.inputMessageCount !== undefined
      ? { inputMessageCount: primary.inputMessageCount }
      : {}),
    ...(primary.requestShape !== undefined ? { requestShape: primary.requestShape } : {}),
    ...(primary.messagePrefixShape !== undefined
      ? { messagePrefixShape: primary.messagePrefixShape }
      : {}),
  };
}

/**
 * Capture a shadow-git tree snapshot for the just-finalized round and
 * persist a row in `snapshot_trees`. Best-effort: any failure is logged
 * but never propagated since the legacy snapshotRef path already covered
 * persistence. Runs after `finalizeAssistant` returns so it never blocks
 * the streaming response.
 */
async function captureSnapshotTreeBestEffort(input: {
  clientRequestId: string;
  round: number;
  reason: StreamStopReason;
  sessionContext: SessionStreamContext;
  sessionId: string;
  userId: string;
  diffFiles: FileDiffContent[];
}): Promise<void> {
  try {
    // 解析快照采集根（统一口径，见 resolveSnapshotWorkspaceRoot）：
    //   1. 会话绑定工作目录（含 team / task 子会话的父链继承）；
    //   2. 未绑定的 chat 会话 → 回退到默认工作区（`~/Documents/OpenAWork`），
    //      与工具执行根一致，使默认会话也能采集快照 / 恢复文件；
    //   3. team 会话不回退（未绑定即不采集）。
    const rawWorkspace = resolveSnapshotWorkspaceRoot({
      metadataJson: input.sessionContext.metadataJson,
      sessionId: input.sessionId,
      userId: input.userId,
    });
    if (!rawWorkspace) return;

    // Defense in depth: only capture when the workspace path passes the
    // gateway's allowlist. This prevents a malicious or stale session
    // metadata payload from steering the shadow-git engine at an
    // unintended directory.
    const workspaceRoot = validateWorkspacePath(rawWorkspace);
    if (!workspaceRoot) return;

    const engine = getSnapshotEngine();
    if (!(await engine.isShadowGitEnabled())) return;

    const captureResult = await engine.capture({ workspaceRoot });
    if (captureResult.ref.kind !== 'git') return;

    // Link the new tree to the previous one so traceSnapshotTreeChain can
    // walk back to baseline. We pick the latest persisted tree for this
    // session as the parent — turn-finalize is the natural sequencing
    // boundary for the chain, so picking by created_at DESC is safe.
    const previous = getLatestSnapshotTreeForSession({
      sessionId: input.sessionId,
      userId: input.userId,
    });
    const parentTreeHash =
      previous && previous.treeHash !== captureResult.ref.hash ? previous.treeHash : null;

    persistSnapshotTree({
      sessionId: input.sessionId,
      userId: input.userId,
      clientRequestId: input.clientRequestId,
      treeHash: captureResult.ref.hash,
      parentTreeHash,
      scopeKind: input.reason === 'tool_use' ? 'step' : 'turn',
      sourceKind: 'session_snapshot',
      guaranteeLevel: captureResult.guaranteeLevel,
      fileDiffs: input.diffFiles,
    });
  } catch (error) {
    // Don't fail the response on snapshot capture errors.
    logGatewayWarn(
      '[stream-model-round] shadow-git capture failed:',
      error instanceof Error ? error.message : String(error),
    );
  }
}

export async function runModelRound(input: {
  clientRequestId: string;
  enabledTools: ReturnType<typeof getEnabledTools>;
  eventSequence: { value: number };
  requestData: StreamRequest;
  round: number;
  route: ReturnType<typeof resolveModelRoute>;
  runId: string;
  signal: AbortSignal;
  sessionContext: SessionStreamContext;
  sessionId: string;
  transport: 'SSE' | 'WS';
  turnFileDiffs?: Map<string, FileDiffContent>;
  userId: string;
  wl: WorkflowLogger;
  ctx: ReturnType<typeof createRequestContext>;
  compactionAutoEnabled?: boolean;
  compactionBuffer?: CompactionBufferSetting;
  workspaceCtx: string | null;
  injectedPrompt?: string | null;
  /**
   * 能力目录（instructions 式）：注入 stable system 段，不再挂到最新用户消息。
   * 字节在会话内稳定（缓存友好）；能力变化时下一轮整段刷新。
   */
  capabilityCatalogPrompt?: string | null;
  lspGuidance?: string | null;
  dialogueModePrompt?: string | null;
  /**
   * 本轮**实际生效**的对话模式（请求优先、元数据兜底），与工具面同源。
   *
   * 供 `isRunCodePromptEnabled` 判定是否注入 PTC 指导：澄清模式的工具面白名单
   * 不含 `run_code`，只按元数据判断会在「元数据已切 coding、客户端仍带 clarify」
   * 这类过渡请求上分叉（提示注入了、工具却被剔除）。
   */
  dialogueMode?: DialogueMode;
  yoloModePrompt?: string | null;
  flatMcpToolsEnabled?: boolean;
  companionPrompt?: string | null;
  dynamicAgentPrompt?: string | null;
  startWorkContext?: string | null;
  commandContext?: string | null;
  /**
   * Optional pinned skills section (PR3). Captured per-session at first turn
   * and rendered into the stable system prompt prefix. See
   * `pinned-skills-prompt.ts`.
   */
  pinnedSkillsPrompt?: string | null;
  /**
   * 260515-team-phase-a · 7 层团队指令栈（含 cache breaker tag）。
   * 由调用方在 round 起始前 await `buildTeamInstructionStack(...)` 取得。
   */
  teamInstructionStack?: string | null;
  /**
   * 工具折叠目录（仅折叠启用时非空）：注入 stable system 段，对齐参考库把
   * Code Mode 目录放进 instructions 的做法。目录字节在会话内稳定，便于缓存。
   */
  toolCatalogPrompt?: string | null;
  teamResumePrompt?: string | null;
  teamStatusPrompt?: string | null;
  syntheticContinuationPrompt?: string;
  memoryBlock?: string | null;
  /**
   * 把合成上下文作为末尾独立消息追加（唤醒轮专用）。
   *
   * 见 `injectSyntheticRequestContextUnified` 的同名选项：唤醒轮没有本轮用户消息，
   * 就地注入会改写上一轮的历史字节，让该消息之后的 prompt-cache 前缀失效。
   */
  appendSyntheticContextAsMessage?: boolean;
  /** Agent ID for the current stream round (for per-agent color rendering). */
  agentId?: string;
  writeChunk: (chunk: RunEvent) => void;
  beforeUpstreamCall?: (
    renderedMessageTokens: number,
    requestPrefix?: CompactionRequestPrefix,
  ) => Promise<boolean>;
}): Promise<{
  overflow: boolean;
  shouldContinue: boolean;
  shouldStop: boolean;
  stopReason: StreamStopReason;
  statusCode: number;
  state: StreamAccumulationState;
  upstreamError?: UpstreamErrorDescriptor;
  usage?: StreamUsageSummary;
  usageOccurredAt?: number;
  /** Publish the final event and persist any terminal failure once the caller decides to stop. */
  publishTerminal?: () => void;
}> {
  const compactionAutoEnabled = input.compactionAutoEnabled ?? true;
  let streamDiagnostics = createEmptyStreamDiagnosticsSummary();

  // ── 构建 ThinkingConfig（支持新版 + 旧版参数）──
  // 判据收敛在 `resolveThinkingConfig`：`routes/stream.ts` 落用户消息时的
  // `thinkingLanguageHint` 快照读同一个函数，两处不得各写一份。
  const thinkingConfig: ThinkingConfig | undefined = resolveThinkingConfig(input.requestData);

  const shouldApplyThinkingConfig = thinkingConfig !== undefined;
  const isThinkingEnabled =
    thinkingConfig?.type === 'adaptive' || thinkingConfig?.type === 'enabled';

  const thinkingLanguagePrompt =
    shouldApplyThinkingConfig && isThinkingEnabled
      ? '面向用户的回复、提问和进度说明默认沿用其当前语言；如有明确语言要求，以该要求为准。'
      : null;

  // ── New 2-layer pipeline (opencode pattern) ──
  // Layer 0: Filter messages after the most recent compaction boundary
  // (opencode's filterCompacted — discard pre-compaction messages to avoid
  // sending stale data that duplicates the compaction summary).
  //
  // We feed `filterCompacted` the newest-first streaming iterator so it can
  // short-circuit at the latest compaction marker / tailStartID without
  // ever materialising the full pre-compaction history in memory.
  const messagesV2 = filterCompacted(
    filterMessagesByTeamTaskThread(
      streamMessagesWithParts({ sessionId: input.sessionId, userId: input.userId }),
      input.requestData.teamTaskThreadId,
    ),
  );
  // Layer 1: MessageWithParts[] → UnifiedMessage[] (single conversion entry point).
  // Intentionally no `stripOldToolResults` here. The previous wall-clock-based
  // 10-minute strip rewrote tool outputs differently across rounds within the
  // same session, which silently invalidated the Anthropic / OpenAI prompt
  // cache prefix mid-conversation. opencode-parity: rendering is pure w.r.t.
  // DB state; bounded context size is enforced by `filterCompacted` + the
  // compaction summary path, plus (future) opencode-style prune that sets
  // `part.state.time.compacted` persistently.
  // opencode parity (message-v2.ts:840): assistant turns produced by a
  // different (providerID, modelID) than the current call have their
  // reasoning metadata (signature/encryptedContent/summary) stripped so
  // we never replay an opaque payload an unrelated model cannot consume.
  const routeProviderId = resolveRouteProviderId(input.route);
  const unifiedMessagesRaw = toModelMessages(messagesV2, {
    currentModel: {
      providerID: routeProviderId ?? 'unknown',
      modelID: input.route.model,
    },
  });

  // ── Layer 0.5: Microcompact（默认关闭；`OPENAWORK_ENABLE_MICROCOMPACT=1` 开启）──
  // 每轮剪枝会改写历史靠前的工具结果字节，打断 prompt-cache 前缀（子代理等
  // 工具密集场景实测命中率 10%~90% 抖动、甚至连续 0 命中）。参考库没有该机制
  // （写时截断 + 只追加历史 + 接近上限才压缩），故生产默认关闭。
  const microcompactResult = microcompactMessages(
    unifiedMessagesRaw,
    { enabled: isMicrocompactEnabled() },
    {
      ...getMicrocompactTimeContext(messagesV2, input.requestData.teamTaskThreadId),
      ...(input.route.contextWindow ? { contextWindowTokens: input.route.contextWindow } : {}),
      ...(input.route.contextWindowOverride
        ? { contextWindowOverrideTokens: input.route.contextWindowOverride }
        : {}),
    },
  );
  if (microcompactResult.prunedToolCallIds.length > 0) {
    markToolPartsCompactedV2({
      sessionId: input.sessionId,
      userId: input.userId,
      toolCallIds: microcompactResult.prunedToolCallIds,
    });
  }
  const contextBudgetStep = input.wl.start('context.tool-budget');
  input.wl.succeed(contextBudgetStep, undefined, {
    toolContextCharsBefore: microcompactResult.metrics.beforeChars,
    toolContextCharsAfter: microcompactResult.metrics.afterChars,
    toolContextEstimatedTokens: microcompactResult.metrics.estimatedAfterTokens,
    toolResultsCompacted: microcompactResult.clearedCount,
    toolImagesOmitted: microcompactResult.metrics.imagesOmitted,
    largestToolResultChars: microcompactResult.metrics.largestResultChars,
    microcompactTrigger: microcompactResult.trigger,
  });

  // ── Layer 0.6: Request-level inline image budget (opencode parity) ──
  // 参考库 `boundImages`：请求内联图片超过 25 MiB 时，从最早开始淘汰到
  // 15 MiB，防止单次历史回放把请求体撑爆（也避免图片相关的用量突刺）。
  const imageBudgetResult = boundInlineImages(microcompactResult.messages);
  if (imageBudgetResult.removedCount > 0) {
    input.wl.succeed(input.wl.start('context.image-budget'), undefined, {
      imagesRemoved: imageBudgetResult.removedCount,
      imageBytesRemoved: imageBudgetResult.removedBytes,
    });
  }
  const unifiedMessages = imageBudgetResult.messages;

  // Legacy fallback: use only the current user message, never an earlier language.
  const latestUserMessage = unifiedMessages.findLast((message) => message.role === 'user');
  const thinkingUserHint =
    isThinkingEnabled && typeof latestUserMessage?.content === 'string'
      ? detectThinkingLanguageHintFromText(latestUserMessage.content)
      : null;
  const messagesWithHint = thinkingUserHint
    ? applyThinkingLanguageHintToUnifiedMessages(unifiedMessages, thinkingUserHint)
    : unifiedMessages;

  // Apply synthetic request context（injectedPrompt / 用户记忆 / companionPrompt）
  // 能力目录走 stable system 槽位（instructions 式）；用户记忆挂在最后一条
  // 用户消息上（记忆更新只影响新增后缀，不会让 system + 全部历史的缓存失效）。
  const syntheticContext: SyntheticRequestContext = {
    injectedPrompt: input.injectedPrompt,
    memoryBlock: input.memoryBlock,
    companionPrompt: input.companionPrompt,
  };
  // Apply synthetic context using UnifiedMessage-aware helper
  const messagesWithSynthetic = injectSyntheticRequestContextUnified(
    messagesWithHint,
    syntheticContext,
    {
      appendAsMessage: input.appendSyntheticContextAsMessage === true,
    },
  );

  // Layer 2: 2-segment system prompt (opencode `[header, rest]` pattern)
  // + UnifiedMessage[] → ProviderAdapter.render.
  //
  // The system list is intentionally kept at exactly 2 messages so both
  // segments line up with the 2 system-block cache breakpoints used by
  // Anthropic / OpenRouter / Bedrock renderers and the v2 runtime
  // applyCaching helper. Mixing dynamic content (orchestrator
  // delegation tables, start-work boulder, slash-command instruction)
  // into the stable prefix would invalidate the prefix hash on every
  // round and tank cache hit rate.
  const { stable: stableSystemContent, dynamic: dynamicSystemContent } = buildTwoPartSystemPrompts({
    workspaceCtx: input.workspaceCtx,
    routeSystemPrompt: input.route.systemPrompt,
    lspGuidance: input.lspGuidance,
    dialogueModePrompt: input.dialogueModePrompt,
    yoloModePrompt: input.yoloModePrompt,
    flatMcpToolsEnabled: input.flatMcpToolsEnabled,
    runCodeEnabled: isRunCodePromptEnabled(input.sessionContext.metadataJson, input.dialogueMode),
    thinkingLanguagePrompt,
    dynamicAgentPrompt: input.dynamicAgentPrompt,
    startWorkContext: input.startWorkContext,
    commandContext: input.commandContext,
    pinnedSkillsPrompt: input.pinnedSkillsPrompt,
    teamInstructionStack: input.teamInstructionStack,
    toolCatalogPrompt: input.toolCatalogPrompt,
    capabilityCatalogPrompt: input.capabilityCatalogPrompt,
  });

  // 渠道人设正文已由 `resolveStreamModelRoute` 放进 stable 段（route-system-prompt
  // 槽位），此处只补回复策略与命令入口，避免同一段 SOUL 出现两次。
  const channelRuntimePrompt = buildChannelRuntimePromptFromMetadata(
    input.sessionContext.metadataJson,
  );
  const dynamicSystemTail = [
    dynamicSystemContent,
    channelRuntimePrompt,
    input.teamResumePrompt ?? null,
  ]
    .filter((s): s is string => typeof s === 'string' && s.length > 0)
    .join('\n\n');

  /**
   * 会话末尾的合成 user 消息（每轮重算的活状态）。
   *
   * `teamStatusPrompt` 是任务树快照（完成数 / 完成率 / 活动交接 / 最近完成任务），
   * 团队运行时每推进一个任务就会变。它此前挂在 `system[1]`：system 段位于**所有**
   * 对话历史之前，于是任务图每变一次，从这条 system 消息往后的全部历史缓存都失效
   *（Anthropic 上等于丢掉整个对话前缀；OpenAI Chat / Responses 上 `system` 会被
   * `joinText` 合并成单条，连 `system[0]` 的后半段一起失效）。
   *
   * 挂到末尾则只影响这一条：尾部本来就是每轮重写的缓存断点，前缀完全不动。
   */
  const trailingSyntheticMessages: UnifiedMessage[] = [
    ...(input.teamStatusPrompt && input.teamStatusPrompt.trim().length > 0
      ? [{ role: 'user' as const, content: input.teamStatusPrompt } satisfies UnifiedMessage]
      : []),
    ...(input.syntheticContinuationPrompt
      ? [
          {
            role: 'user' as const,
            content: input.syntheticContinuationPrompt,
          } satisfies UnifiedMessage,
        ]
      : []),
  ];

  // Compose final message list: system prompts + conversation + trailing synthetic state
  const allUnifiedMessages: UnifiedMessage[] = [
    ...(stableSystemContent.length > 0
      ? [{ role: 'system' as const, content: stableSystemContent } satisfies UnifiedMessage]
      : []),
    ...(dynamicSystemTail.length > 0
      ? [{ role: 'system' as const, content: dynamicSystemTail } satisfies UnifiedMessage]
      : []),
    ...messagesWithSynthetic,
    ...trailingSyntheticMessages,
  ];

  // Thinking block validator (oh-my-opencode thinking-block-validator pattern):
  // Proactively validate and fix message structure BEFORE sending to Anthropic API.
  const modelId = input.route.model ?? '';
  validateThinkingBlocks(
    allUnifiedMessages as Array<{
      role: string;
      content?: string | unknown[];
      [k: string]: unknown;
    }>,
    modelId,
  );

  // Audit-log the outbound transformation summary. The legacy v1 path
  // serialised a fully-rendered upstream body here; with v2 the native client
  // owns serialisation, so we only record the conversation-shape inputs
  // that drove the call (sufficient for compliance/debug). The actual
  // wire payload is reconstructable from the v2 stream events.
  writeAuditLog({
    sessionId: input.sessionId,
    category: 'llm',
    sourceName: 'UPSTREAM_TRANSFORM',
    requestId: input.clientRequestId,
    input: {
      model: input.route.model,
      round: input.round,
      protocol: input.route.upstreamProtocol,
      messageCount: allUnifiedMessages.length,
      injectedPromptActive: !!input.injectedPrompt,
      capabilityContextActive: !!input.capabilityCatalogPrompt,
      lspGuidanceActive: !!input.lspGuidance,
      dialogueModeActive: !!input.dialogueModePrompt,
      yoloModeActive: !!input.yoloModePrompt,
      companionPromptActive: !!input.companionPrompt,
      memoryBlockInjected: !!input.memoryBlock,
      syntheticContinuationInjected: !!input.syntheticContinuationPrompt,
      teamResumePromptInjected: !!input.teamResumePrompt,
      teamStatusPromptInjected: !!input.teamStatusPrompt,
      thinkingConfigApplied: shouldApplyThinkingConfig,
      requestOverrideBodyKeys: Object.keys(input.route.requestOverrides.body ?? {}),
      omittedBodyKeys: input.route.requestOverrides.omitBodyKeys ?? [],
    },
    output: {
      message: 'upstream transformation report (v2 path)',
      protocol: input.route.upstreamProtocol,
    },
    isError: false,
  });

  const stepUpstream = input.wl.start(`upstream.fetch.${input.round}`, undefined, {
    maxRetries: input.requestData.upstreamRetryMaxRetries ?? 3,
    model: input.route.model,
    upstreamProtocol: input.route.upstreamProtocol,
    round: input.round,
    stream: true,
  });
  const state = createAccumulationState();

  // Phase 2.2 — stream-time SessionEvent persistence:
  //   - emit `step.started` at round start so replaySessionEntries can
  //     open a fresh assistant aggregate;
  //   - translate each StreamChunk into typed SessionEvents via the
  //     stateful translator (text.delta, reasoning.*, tool.input.*);
  //   - emit `step.ended` once the round resolves (regardless of stop reason).
  // Persistence is best-effort and never blocks the SSE writer.
  const streamSessionEventState = createStreamSessionEventState();
  const stepStartedAt = Date.now();
  let stepStartedEmitted = false;
  const ensureStepStarted = (): void => {
    if (stepStartedEmitted) return;
    stepStartedEmitted = true;
    try {
      appendSessionEvent({
        sessionId: input.sessionId,
        userId: input.userId,
        clientRequestId: input.clientRequestId,
        event: {
          id: makeSessionEventId(stepStartedAt),
          type: 'step.started',
          timestamp: stepStartedAt,
          model: {
            id: input.route.model,
            providerID: routeProviderId ?? 'unknown',
            ...(input.route.variant ? { variant: input.route.variant } : {}),
          },
        },
      });
    } catch {
      // Swallow — best-effort persistence.
    }
  };
  let stepEndedEmitted = false;
  const emitStepEnded = (
    reason: string,
    usageSummary?: {
      input?: number;
      output?: number;
      reasoning?: number;
      cache?: { read?: number; write?: number };
    },
    cost = 0,
  ): void => {
    if (stepEndedEmitted) return;
    stepEndedEmitted = true;
    try {
      appendSessionEvent({
        sessionId: input.sessionId,
        userId: input.userId,
        clientRequestId: input.clientRequestId,
        event: {
          id: makeSessionEventId(),
          type: 'step.ended',
          timestamp: Date.now(),
          reason,
          cost,
          tokens: {
            input: usageSummary?.input ?? 0,
            output: usageSummary?.output ?? 0,
            reasoning: usageSummary?.reasoning ?? 0,
            cache: {
              read: usageSummary?.cache?.read ?? 0,
              write: usageSummary?.cache?.write ?? 0,
            },
          },
        },
      });
    } catch {
      // Swallow — best-effort persistence.
    }
  };
  const publishFailedRound = (
    chunk: Extract<StreamChunk, { type: 'error' }>,
    failure: { code: string; message: string; technicalDetail?: string },
  ): void => {
    persistFailedRoundMessage({
      ...failure,
      sessionId: input.sessionId,
      userId: input.userId,
      clientRequestId: input.clientRequestId,
      modelID: input.route.model,
      ...(routeProviderId ? { providerID: routeProviderId } : {}),
      ...(input.agentId ? { agentId: input.agentId } : {}),
    });
    input.writeChunk(chunk);
  };
  let stepStream: WorkflowStepHandle | undefined;
  const finalizeAssistant = (reason: StreamStopReason, usage?: StreamUsageSummary) => {
    const hasAssistantContent =
      extractReasoningTexts(state.assistantThinkingBlocks).length > 0 ||
      state.assistantText.trim().length > 0 ||
      state.toolCalls.size > 0 ||
      !!state.reasoningEncryptedContent ||
      !!state.reasoningSummary;
    if ((reason === 'cancelled' || reason === 'error') && !hasAssistantContent) {
      return;
    }
    // Fail-safe: if the upstream stream ended (normally or abruptly) before
    // emitting `thinking_end` for every active reasoning block, close them now
    // so persisted history reflects the true end state.
    state.assistantThinkingBlocks = closeAllOpenReasoningBlocks(state.assistantThinkingBlocks);
    const isIntermediate = reason === 'tool_use' || reason === 'error';
    const assistantRequestId = isIntermediate
      ? createIntermediateAssistantRequestId(input.clientRequestId, input.round)
      : input.clientRequestId;
    let assistantContent = buildAssistantContent(
      state,
      isIntermediate ? undefined : input.turnFileDiffs,
    );
    if (reason === 'error') {
      assistantContent = assistantContent.filter((part) => part.type !== 'tool_call');
      if (assistantContent.length === 0) return;
    }
    const assistantMessage = appendSessionMessageV2({
      sessionId: input.sessionId,
      userId: input.userId,
      role: 'assistant',
      content: assistantContent,
      clientRequestId: assistantRequestId,
      createdAt: stepStartedAt,
      completedAt: Date.now(),
      firstContentAt: state.firstContentAt,
      modelID: input.route.model,
      variant: input.route.variant,
      status: reason === 'error' || reason === 'cancelled' ? 'error' : 'final',
      replaceExisting: true,
      ...(routeProviderId ? { providerID: routeProviderId } : {}),
      ...(input.agentId ? { agentId: input.agentId } : {}),
      ...(usage ? { usage } : {}),
    });
    if (reason === 'end_turn') {
      upsertArtifactsFromAssistantMessage({
        clientRequestId: input.clientRequestId,
        content: assistantContent,
        sessionId: input.sessionId,
        userId: input.userId,
      });
    }
    if (reason !== 'error' && input.turnFileDiffs && input.turnFileDiffs.size > 0) {
      const snapshotRef = createRequestSnapshotRef(assistantRequestId);

      // Persist snapshot summary to DB (end_turn only, for backward compat)
      if (reason !== 'tool_use') {
        persistSessionSnapshot({
          sessionId: input.sessionId,
          userId: input.userId,
          snapshotRef,
          fileDiffs: Array.from(input.turnFileDiffs.values()),
        });
      }

      // V2 step-level snapshot/patch (opencode pattern)
      // Every round with file diffs gets SnapshotPart + PatchPart,
      // enabling per-step revert instead of only per-turn.
      const diffFiles = Array.from(input.turnFileDiffs.values());
      if (assistantMessage.id) {
        appendSnapshotPart({
          sessionId: input.sessionId,
          messageId: assistantMessage.id as MessageID,
          snapshotRef,
        });
        appendPatchPart({
          sessionId: input.sessionId,
          messageId: assistantMessage.id as MessageID,
          hash: snapshotRef,
          files: diffFiles.map((d) => d.file),
        });
      }

      // Phase 2: shadow-git tree capture (best-effort, non-blocking).
      // This produces a real git tree hash that supplements the legacy
      // request-scope snapshotRef. When shadow git is unavailable the
      // engine returns a noop and we silently skip (legacy backup path
      // already handled the diffs above).
      const capturePromise = captureSnapshotTreeBestEffort({
        clientRequestId: input.clientRequestId,
        round: input.round,
        reason,
        sessionContext: input.sessionContext,
        sessionId: input.sessionId,
        userId: input.userId,
        diffFiles,
      });
      pendingSnapshotTreeCaptures.add(capturePromise);
      void capturePromise.then(
        () => pendingSnapshotTreeCaptures.delete(capturePromise),
        () => pendingSnapshotTreeCaptures.delete(capturePromise),
      );
    }
  };

  // ── v2-only upstream pipeline ─────────────────────────────────────
  //
  // The legacy v1 fetch + manual SSE parser was removed in the v2
  // cutover. Every round now goes through the native provider factory
  // (`runUpstreamStream`) which handles cache breakpoints, message
  // normalisation, provider-specific thinking options, and protocol
  // decoding uniformly across `chat_completions`, `anthropic_messages`,
  // and Responses once the user opts in via
  // `upstreamProtocol: 'responses'` in provider settings.
  void compactionAutoEnabled;

  try {
    if (input.signal.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    const modelHandle = buildNativeModel({
      providerType: input.route.providerType,
      upstreamProtocol: input.route.upstreamProtocol,
      ...(input.route.apiKey ? { apiKey: input.route.apiKey } : {}),
      ...(input.route.apiBaseUrl ? { baseURL: input.route.apiBaseUrl } : {}),
      ...(input.route.requestOverrides.headers &&
      Object.keys(input.route.requestOverrides.headers).length > 0
        ? { headers: input.route.requestOverrides.headers }
        : {}),
      model: input.route.model,
    });

    // Declarations-only ToolSet — the gateway's `enabledTools` are
    // already JSON-schema'd, so we wrap them without an `execute` and
    // let the existing OpenAWork agent loop in `routes/stream.ts`
    // pick up `tool_call_delta` chunks and drive sandboxed execution
    // out-of-band.
    const v2Tools =
      input.enabledTools.length > 0
        ? wrapGatewayToolsForNativeDeclarationsOnly(input.enabledTools)
        : undefined;
    const { system: systemMessages, messages: modelMessages } = buildBudgetedModelRequest({
      hasCompactionPreflight: !!input.beforeUpstreamCall,
      messages: allUnifiedMessages,
      tools: v2Tools ?? [],
      userId: input.userId,
      route: input.route,
      compactionBuffer: input.compactionBuffer,
    });

    const requestShape = createRequestShapeFingerprint({
      system: systemMessages,
      tools: v2Tools ?? [],
    });
    const messagePrefixShapes = createMessagePrefixFingerprints(modelMessages);
    const measuredAnchorTokens = estimateRequestTokensFromMeasuredAnchor({
      anchors: messagesV2.flatMap((message) =>
        message.info.role === 'assistant'
          ? [
              {
                source: message.info.tokens.usageSource,
                status: message.info.status,
                providerId: message.info.providerID,
                modelId: message.info.modelID,
                variant: message.info.variant,
                agentId: message.info.agent,
                inputTokens:
                  message.info.tokens.input +
                  message.info.tokens.cache.read +
                  message.info.tokens.cache.write,
                inputMessageCount: message.info.tokens.usageInputMessageCount,
                requestShape: message.info.tokens.usageRequestShape,
                messagePrefixShape: message.info.tokens.usageMessagePrefixShape,
              },
            ]
          : [],
      ),
      current: {
        providerId: routeProviderId ?? 'unknown',
        modelId: input.route.model,
        ...(input.route.variant ? { variant: input.route.variant } : {}),
        ...(input.agentId ? { agentId: input.agentId } : {}),
        requestShape,
        messagePrefixShapes,
      },
      system: systemMessages,
      messages: modelMessages,
      tools: v2Tools ?? [],
    });
    const requestInputTokens =
      measuredAnchorTokens ??
      estimateProviderRequestTokens({
        system: systemMessages,
        messages: modelMessages,
        tools: v2Tools ?? [],
      });

    const upstreamThinking =
      shouldApplyThinkingConfig && input.route.providerType && thinkingConfig
        ? ({
            config: thinkingConfig,
            effort: input.requestData.reasoningEffort,
            providerType: input.route.providerType,
            supportsThinking: input.route.supportsThinking ?? true,
          } satisfies ExtendedThinkingConfig)
        : undefined;
    // A task thread only sees a subset of the session; don't use it for whole-session compaction.
    const requestPrefix = input.requestData.teamTaskThreadId
      ? undefined
      : createCompactionRequestPrefix({
          system: systemMessages,
          tools: v2Tools,
          thinking: upstreamThinking,
          messageFingerprints: messagePrefixShapes,
          firstHistoryMessageId: messagesV2[0]?.info.id,
          route: input.route,
        });
    if (input.beforeUpstreamCall) {
      const compacted = await input.beforeUpstreamCall(requestInputTokens, requestPrefix);
      if (compacted) {
        return runModelRound({ ...input, beforeUpstreamCall: undefined });
      }
    }

    input.wl.succeed(stepUpstream, undefined, {
      toolCount: input.enabledTools.length,
    });
    stepStream = input.wl.start('upstream.stream', undefined, {
      protocol: input.transport,
      upstreamProtocol: input.route.upstreamProtocol,
      round: input.round,
    });

    let upstreamStopReason: StreamStopReason | undefined;
    let roundErrorChunk: Extract<StreamChunk, { type: 'error' }> | undefined;
    let v2Usage: StreamUsageSummary | undefined;
    let v2UsageOccurredAt: number | undefined;
    let streamedUpstreamError: UpstreamErrorDescriptor | undefined;
    let streamedContextLimitError: ReturnType<typeof parseContextLimitError> = null;
    try {
      if (isTeamSession(input.sessionContext)) {
        touchSessionHeartbeat(input.sessionId);
      }

      const streamProgram = runUpstreamStream({
        model: modelHandle,
        modelId: input.route.model,
        messages: modelMessages,
        // Pass system prompts via the dedicated `system` parameter to avoid
        // the client's security warning about system messages in `messages`.
        // The multi-segment design (stable prefix + dynamic suffix) is
        // preserved because `system` accepts `SystemModelMessage[]`.
        ...(systemMessages.length > 0 ? { system: systemMessages } : {}),
        signal: input.signal,
        runId: input.runId,
        ...(input.agentId ? { agentId: input.agentId } : {}),
        sessionId: input.sessionId,
        providerType: input.route.providerType,
        ...(input.route.openaiFastMode ? { openaiFastMode: true } : {}),
        ...(input.route.upstreamProtocol ? { upstreamProtocol: input.route.upstreamProtocol } : {}),
        ...(input.route.apiKey ? { apiKey: input.route.apiKey } : {}),
        ...(input.route.apiBaseUrl ? { baseURL: input.route.apiBaseUrl } : {}),
        temperature: input.route.temperature,
        maxOutputTokens: input.route.maxTokens,
        ...(input.route.contextWindow ? { contextWindowTokens: input.route.contextWindow } : {}),
        ...(input.route.contextWindowOverride
          ? { contextWindowOverrideTokens: input.route.contextWindowOverride }
          : {}),
        requestOverrides: input.route.requestOverrides,
        ...(v2Tools ? { tools: v2Tools } : {}),
        ...(typeof input.requestData.upstreamRetryMaxRetries === 'number'
          ? { maxRetries: input.requestData.upstreamRetryMaxRetries }
          : {}),
        ...(upstreamThinking ? { thinking: upstreamThinking } : {}),
        onDiagnostics: (info) => {
          streamDiagnostics = info;
        },
        onFinish: ({ usage }) => {
          const reasoningTokens = normalizeTokenCount(
            usage.outputTokenDetails?.reasoningTokens ?? usage.reasoningTokens,
          );
          const cacheReadTokens = normalizeTokenCount(
            usage.inputTokenDetails?.cacheReadTokens ?? usage.cachedInputTokens,
          );
          const cacheWriteTokens = normalizeTokenCount(usage.inputTokenDetails?.cacheWriteTokens);
          let rawInputTokens = normalizeTokenCount(usage.inputTokens);
          let rawOutputTokens = normalizeTokenCount(usage.outputTokens);
          let usageSource: StreamUsageSummary['source'] = 'provider';
          let usageInputMessageCount = modelMessages.length;
          let usageRequestShape = requestShape;
          // 兜底：部分 provider 流式响应不回 usage（token 全 0）。为了让团队度量
          // 面板与月度用量统计不至于「用了却归零」，按 ~4 字符/token 的粗略口径，
          // 从本轮入参消息 / 已累积的助手文本估算。仅在 provider 完全没给时启用，
          // 有真实 usage 时绝不覆盖。
          if (
            rawInputTokens === 0 &&
            rawOutputTokens === 0 &&
            cacheReadTokens === 0 &&
            cacheWriteTokens === 0
          ) {
            // measured anchor 只用于补足“当前请求”的输入估算；它仍是估算值，不能
            // 伪装成 provider usage。anchor 估值已包含 system/tools 与匹配历史前缀，
            // 因而此分支的 cache 计数仍为 0，不能再把历史缓存 token 加第二次。
            const estimatedInput =
              measuredAnchorTokens ?? estimateModelMessagesTokens(modelMessages);
            const estimatedOutput = estimateTokensFromText(state.assistantText);
            if (estimatedInput > 0 || estimatedOutput > 0) {
              rawInputTokens = estimatedInput;
              rawOutputTokens = estimatedOutput;
              usageSource = 'estimated';
              usageInputMessageCount = modelMessages.length;
              usageRequestShape = requestShape;
            }
          }
          const nextUsage: StreamUsageSummary = {
            inputTokens: Math.max(0, rawInputTokens - cacheReadTokens - cacheWriteTokens),
            outputTokens: Math.max(0, rawOutputTokens - reasoningTokens),
            totalTokens: normalizeTokenCount(usage.totalTokens ?? rawInputTokens + rawOutputTokens),
            source: usageSource,
            inputMessageCount: usageInputMessageCount,
            requestShape: usageRequestShape,
            ...(messagePrefixShapes[usageInputMessageCount - 1]
              ? { messagePrefixShape: messagePrefixShapes[usageInputMessageCount - 1] }
              : {}),
            ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
            ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
            ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
          };
          v2Usage = mergeStreamUsageSummary(v2Usage, nextUsage);
          v2UsageOccurredAt = Date.now();
        },
      });
      await Effect.runPromise(
        Stream.runForEach(streamProgram, (chunk) => {
          // ABORTED is emitted by the runner when the run's own signal fires.
          // Reuse the cancellation handler before persisting a model error.
          if (chunk.type === 'error' && chunk.code === 'ABORTED' && input.signal.aborted) {
            return Effect.fail(new DOMException('Aborted', 'AbortError'));
          }
          return Effect.sync(() => {
            input.eventSequence.value += 1;
            const meta = createRunEventMeta(input.runId, input.eventSequence);
            const chunkWithMeta = {
              ...chunk,
              requestId: input.clientRequestId,
              ...meta,
            } as StreamChunk;
            /**
             * 唯一出口：正文 / 思考增量在这里注入 `round`（见 `buildClientChunk`）。
             *
             * **不要**把这条注入挪回调用方的轮次循环。普通发送的循环里包一层只能覆盖
             * 它自己；回答续跑（`stream-runtime.ts` 的 `continueFromApprovedToolResult`）
             * 与审批续跑的 `writeChunk` 直接 `publishSessionRunEvent`，挪回去它们就整段
             * 没有轮次号 —— 客户端只能退回启发式抑制，误判即丢内容。
             */
            const clientChunk: StreamChunk = buildClientChunk(chunkWithMeta, input.round);

            if (chunkWithMeta.type === 'done') {
              upstreamStopReason = chunkWithMeta.stopReason;
              return;
            }

            if (clientChunk.type === 'error' && !isNonTerminalStreamErrorCode(clientChunk.code)) {
              roundErrorChunk = clientChunk;
              const technicalDetail = clientChunk.technicalDetail ?? clientChunk.message;
              streamedUpstreamError = {
                code: `V2_${clientChunk.code}`,
                message: clientChunk.message,
                userMessage: technicalDetail,
                technicalDetail,
              };
              streamedContextLimitError = parseContextLimitError(streamedUpstreamError);
              return;
            }

            accumulateChunk(state, clientChunk);
            input.writeChunk(clientChunk);
            ensureStepStarted();
            persistStreamChunkAsSessionEvents({
              sessionId: input.sessionId,
              userId: input.userId,
              clientRequestId: input.clientRequestId,
              chunk: clientChunk,
              state: streamSessionEventState,
            });
          });
        }).pipe(Effect.provide(nativeLLMLayer)),
      );
    } catch (err) {
      // Re-throw cancellation so the outer try/catch handles it
      // uniformly with the AbortSignal path.
      if (input.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      // Classify rate-limit / overload / free-usage / 5xx so the
      // recovery layer (`routes/stream.ts`) and the wire-level
      // `upstreamError` surface keep the retry-after hint and a
      // stable category — the native client collapses these into opaque
      // strings otherwise.
      const classification = classifyUpstreamError(err);
      const contextLimitError = parseContextLimitError(err);
      if (stepStream && stepStream.status === 'pending') {
        input.wl.fail(stepStream, message, { round: input.round });
      }
      writeAuditLog({
        sessionId: input.sessionId,
        category: 'stream',
        sourceName: 'V2_UPSTREAM_ERROR',
        requestId: input.clientRequestId,
        input: { model: input.route.model, round: input.round },
        output: {
          message,
          category: classification.category,
          retryable: classification.retryable,
          ...(classification.retryAfterMs !== undefined
            ? { retryAfterMs: classification.retryAfterMs }
            : {}),
        },
        isError: true,
      });
      const userFacingMessage = buildUserFacingStreamErrorMessage({
        classificationMessage: classification.message,
        fallbackMessage: message,
      });
      const publishTerminal = () =>
        publishFailedRound(
          createStreamErrorChunk(
            'V2_UPSTREAM_ERROR',
            userFacingMessage,
            input.runId,
            toUpstreamStreamSummary('error', streamDiagnostics, input.route),
            input.clientRequestId,
            message,
          ),
          { code: 'V2_UPSTREAM_ERROR', message: userFacingMessage, technicalDetail: message },
        );
      finalizeAssistant('error', v2Usage);
      emitStepEnded('error');
      return {
        overflow: contextLimitError !== null,
        shouldContinue: false,
        shouldStop: true,
        stopReason: 'error',
        statusCode: 502,
        state,
        upstreamError: {
          code: `V2_${classification.category.toUpperCase()}`,
          message: classification.message ?? message,
          userMessage: describeUpstreamErrorForUser(err).message,
          technicalDetail: message,
          ...(classification.retryAfterMs !== undefined
            ? { retryAfterMs: classification.retryAfterMs }
            : {}),
        },
        publishTerminal,
      };
    }

    input.signal.throwIfAborted();

    const roundStopReason = roundErrorChunk ? 'error' : (upstreamStopReason ?? 'end_turn');
    if (stepStream && stepStream.status === 'pending') {
      input.wl.succeed(stepStream, undefined, {
        round: input.round,
        stopReason: roundStopReason,
        textDeltaCount: streamDiagnostics.textDeltaCount,
        reasoningDeltaCount: streamDiagnostics.reasoningDeltaCount,
        toolCallDeltaCount: streamDiagnostics.toolCallDeltaCount,
        sawDone: streamDiagnostics.sawDone,
        sawError: streamDiagnostics.sawError,
        stalled: streamDiagnostics.stalled,
      });
    }
    const streamSummaryLog = buildUpstreamStreamSummaryLog({
      model: input.route.model,
      round: input.round,
      upstreamProtocol: input.route.upstreamProtocol,
      stopReason: roundStopReason,
      diagnostics: streamDiagnostics,
    });
    writeAuditLog({
      sessionId: input.sessionId,
      category: 'stream',
      sourceName: 'V2_UPSTREAM_STREAM_SUMMARY',
      requestId: input.clientRequestId,
      input: streamSummaryLog.input,
      output: streamSummaryLog.output,
      isError: streamSummaryLog.isError,
    });
    if (
      requestPrefix &&
      v2Usage?.source === 'provider' &&
      !streamDiagnostics.sawError &&
      !input.signal.aborted
    ) {
      rememberCompactionRequestPrefix(input.userId, input.sessionId, requestPrefix);
    }
    const shouldContinue = isToolUseStopReason(roundStopReason) && state.toolCalls.size > 0;
    const stopReason =
      roundStopReason === 'tool_use' && !shouldContinue ? 'end_turn' : roundStopReason;
    finalizeAssistant(stopReason, v2Usage);
    emitStepEnded(stopReason, {
      input: v2Usage?.inputTokens ?? 0,
      output: v2Usage?.outputTokens ?? 0,
    });
    const effectiveCtxWindow = resolveEffectiveContextWindow(
      input.userId,
      input.route.model,
      input.route.contextWindow,
      input.route.contextWindowOverride,
    );
    const overflow = resolveModelRoundOverflow({
      usage: resolveModelRoundOverflowUsage(v2Usage, measuredAnchorTokens),
      effectiveContextWindow: effectiveCtxWindow,
      modelMaxOutputTokens: input.route.maxOutputTokens,
      autoCompactPercentOverride: parsePercentageOverride(
        process.env['CLAUDE_AUTOCOMPACT_PCT_OVERRIDE'],
      ),
      autoCompactThresholdRatio: input.route.autoCompactThresholdRatio,
      contextLimitError: streamedContextLimitError,
      compactionBuffer: input.compactionBuffer,
    });
    return {
      overflow,
      shouldContinue,
      shouldStop: !shouldContinue,
      stopReason,
      statusCode: 200,
      state,
      ...(streamedUpstreamError ? { upstreamError: streamedUpstreamError } : {}),
      ...(v2Usage ? { usage: v2Usage } : {}),
      ...(v2UsageOccurredAt !== undefined ? { usageOccurredAt: v2UsageOccurredAt } : {}),
      publishTerminal: () => {
        if (roundErrorChunk && streamedUpstreamError) {
          publishFailedRound(roundErrorChunk, {
            code: streamedUpstreamError.code,
            message: streamedUpstreamError.userMessage ?? streamedUpstreamError.message,
            technicalDetail: streamedUpstreamError.technicalDetail,
          });
        } else {
          input.writeChunk({
            type: 'done',
            stopReason,
            requestId: input.clientRequestId,
            upstreamSummary: toUpstreamStreamSummary(stopReason, streamDiagnostics, input.route),
            ...createRunEventMeta(input.runId, input.eventSequence),
          });
        }
      },
    };
  } catch (err) {
    if (input.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
      finalizeAssistant('cancelled');
      input.writeChunk({
        type: 'done',
        stopReason: 'cancelled',
        requestId: input.clientRequestId,
        upstreamSummary: toUpstreamStreamSummary('cancelled', streamDiagnostics, input.route),
        ...createRunEventMeta(input.runId, input.eventSequence),
      });
      const streamSummaryLog = buildUpstreamStreamSummaryLog({
        model: input.route.model,
        round: input.round,
        upstreamProtocol: input.route.upstreamProtocol,
        stopReason: 'cancelled',
        diagnostics: streamDiagnostics,
      });
      writeAuditLog({
        sessionId: input.sessionId,
        category: 'stream',
        sourceName: 'V2_UPSTREAM_STREAM_SUMMARY',
        requestId: input.clientRequestId,
        input: streamSummaryLog.input,
        output: streamSummaryLog.output,
        isError: streamSummaryLog.isError,
      });
      emitStepEnded('cancelled');
      return {
        overflow: false,
        shouldContinue: false,
        shouldStop: true,
        stopReason: 'cancelled',
        statusCode: 200,
        state,
        usage: undefined,
        usageOccurredAt: undefined,
      };
    }
    const message = err instanceof Error ? err.message : String(err);
    const classification = classifyUpstreamError(err);
    const contextLimitError = parseContextLimitError(err);
    if (stepStream && stepStream.status === 'pending') {
      input.wl.fail(stepStream, message, { round: input.round });
    }
    if (stepUpstream.status === 'pending') {
      input.wl.fail(stepUpstream, message);
    }
    writeAuditLog({
      sessionId: input.sessionId,
      category: 'stream',
      sourceName: 'STREAM_ERROR',
      requestId: input.clientRequestId,
      input: { model: input.route.model, round: input.round },
      output: { message, code: 'STREAM_ERROR' },
    });
    const userFacingMessage = buildUserFacingStreamErrorMessage({
      classificationMessage: classification.message,
      fallbackMessage: message,
    });
    const streamSummaryLog = buildUpstreamStreamSummaryLog({
      model: input.route.model,
      round: input.round,
      upstreamProtocol: input.route.upstreamProtocol,
      stopReason: 'error',
      diagnostics: streamDiagnostics,
    });
    writeAuditLog({
      sessionId: input.sessionId,
      category: 'stream',
      sourceName: 'V2_UPSTREAM_STREAM_SUMMARY',
      requestId: input.clientRequestId,
      input: streamSummaryLog.input,
      output: streamSummaryLog.output,
      isError: streamSummaryLog.isError,
    });
    persistFailedRoundMessage({
      sessionId: input.sessionId,
      userId: input.userId,
      clientRequestId: input.clientRequestId,
      code: 'STREAM_ERROR',
      message: userFacingMessage,
      technicalDetail: message,
      modelID: input.route.model,
      ...(routeProviderId ? { providerID: routeProviderId } : {}),
      ...(input.agentId ? { agentId: input.agentId } : {}),
    });
    input.writeChunk(
      createStreamErrorChunk(
        'STREAM_ERROR',
        userFacingMessage,
        input.runId,
        toUpstreamStreamSummary('error', streamDiagnostics, input.route),
        input.clientRequestId,
        message,
      ),
    );
    input.wl.flush(input.ctx, 500);
    emitStepEnded('error');
    return {
      overflow: contextLimitError !== null,
      shouldContinue: false,
      shouldStop: true,
      stopReason: 'error',
      statusCode: 500,
      state,
      upstreamError: {
        code: `STREAM_${classification.category.toUpperCase()}`,
        message: classification.message ?? message,
        userMessage: describeUpstreamErrorForUser(err).message,
        technicalDetail: message,
        ...(classification.retryAfterMs !== undefined
          ? { retryAfterMs: classification.retryAfterMs }
          : {}),
      },
      usage: undefined,
      usageOccurredAt: undefined,
    };
  }
}
