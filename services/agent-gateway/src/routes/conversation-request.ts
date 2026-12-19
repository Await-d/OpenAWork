import { createHash } from 'node:crypto';
import type { CompactionBufferSetting } from '../compaction/compaction-parity-contract.js';
import {
  countMatchingPrefixMessages,
  readCompactionRequestPrefix,
  type CompactionRequestPrefix,
  type RequestProjection,
} from '../compaction/compaction-request-prefix.js';
import { isMicrocompactEnabled, microcompactMessages } from '../compaction/microcompact.js';
import { logGatewayDebug } from '../infra/gateway-logger.js';
import { boundInlineImages } from '../message/image-request-budget.js';
import { streamMessagesWithParts } from '../message/message-store-v2.js';
import {
  filterCompacted,
  readModelHistoryContext,
  toModelMessages,
  type UnifiedMessage,
} from '../message/message-to-model-messages.js';
import type { MessageWithParts } from '../message/message-v2-schema.js';
import type { ModelRouteConfig } from '../provider/model-router.js';
import { validateThinkingBlocks } from '../session/thinking-block-validator.js';
import { buildBudgetedModelRequest } from './stream-model-request.js';
import {
  buildSyntheticRequestContextBlock,
  type SyntheticRequestContext,
} from './stream-system-prompts.js';

interface ConversationInput {
  history: MessageWithParts[];
  userId: string;
  route: ModelRouteConfig;
}

interface LiveRequest extends ConversationInput {
  mode: 'live';
  tools: CompactionRequestPrefix['tools'];
  system: string[];
  trailing: UnifiedMessage[];
  synthetic: SyntheticRequestContext;
  appendAsMessage: boolean;
  lastAssistantTimestamp?: number;
  hasCompactionPreflight: boolean;
  compactionBuffer?: CompactionBufferSetting;
}

interface ReplayRequest extends ConversationInput {
  mode: 'replay';
  prefix: CompactionRequestPrefix;
  context: ReturnType<typeof readModelHistoryContext>;
}

function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** Only the injected fragments belong to a request snapshot, never the user text. */
function planUserContext(
  messages: UnifiedMessage[],
  input: {
    synthetic: SyntheticRequestContext;
    appendAsMessage: boolean;
    historyLength: number;
    removedImages: number;
  },
): RequestProjection {
  const lastUserIndex = messages.findLastIndex((message) => message.role === 'user');
  const user = messages[lastUserIndex];
  const text = user?.role === 'user' ? user.content : '';
  const block = buildSyntheticRequestContextBlock(input.synthetic);
  return {
    lastUserIndex,
    historyLength: input.historyLength,
    removedImages: input.removedImages,
    userContentHash: user ? digest(text) : '',
    userPrefix:
      block && !text.startsWith('<system-reminder>\n') && !input.appendAsMessage
        ? `<system-reminder>\n${block}\n</system-reminder>\n\n`
        : '',
    // 历史快照的 schema 仍保留该字段；新的请求不再向用户消息尾部注入任何语言提示。
    userSuffix: '',
  };
}

/** A wake-up must append a fresh turn, not mutate the previous user's input. */
export function injectSyntheticRequestContextUnified(
  messages: UnifiedMessage[],
  context: SyntheticRequestContext,
  options: { appendAsMessage?: boolean; projection?: RequestProjection } = {},
): UnifiedMessage[] {
  const recipe =
    options.projection ??
    planUserContext(messages, {
      synthetic: context,
      appendAsMessage: options.appendAsMessage ?? false,
      historyLength: messages.length,
      removedImages: 0,
    });
  const { lastUserIndex, userPrefix, userContentHash } = recipe;
  const user = messages[lastUserIndex];
  if (user?.role === 'user' && userPrefix && digest(user.content) === userContentHash) {
    messages = messages.slice();
    messages[lastUserIndex] = { ...user, content: `${userPrefix}${user.content}` };
  }
  const block = options.appendAsMessage && buildSyntheticRequestContextBlock(context);
  return block
    ? [...messages, { role: 'user', content: `<system-reminder>\n${block}\n</system-reminder>` }]
    : messages;
}

/** Both modes render the same V2 history. Replay uses the sent decisions, not today's clock or budget. */
export function buildConversationRequest(input: LiveRequest | ReplayRequest) {
  const { history, route } = input;
  const live = input.mode === 'live';
  const raw = toModelMessages(history, {
    currentModel: {
      providerID: route.providerId ?? route.providerType ?? 'unknown',
      modelID: route.model,
    },
    ...(!live ? input.context : {}),
  });
  // Live microcompact decisions are persisted on the tool parts before preflight.
  const microcompactResult = microcompactMessages(
    raw,
    { enabled: live && isMicrocompactEnabled() },
    {
      ...(live && input.lastAssistantTimestamp !== undefined
        ? { lastAssistantTimestamp: input.lastAssistantTimestamp }
        : {}),
      contextWindowTokens: route.contextWindow,
      contextWindowOverrideTokens: route.contextWindowOverride,
    },
  );
  const imageBudgetResult = boundInlineImages(microcompactResult.messages, {
    replayRemovedCount: live ? undefined : input.prefix.projection?.removedImages,
  });
  const projection = live
    ? planUserContext(imageBudgetResult.messages, {
        synthetic: input.synthetic,
        appendAsMessage: input.appendAsMessage,
        historyLength: history.length,
        removedImages: imageBudgetResult.removedCount,
      })
    : input.prefix.projection;
  const conversation = injectSyntheticRequestContextUnified(
    imageBudgetResult.messages,
    live ? input.synthetic : {},
    { projection, appendAsMessage: live && input.appendAsMessage },
  );
  const system = live
    ? input.system.filter(Boolean).map((content) => ({ role: 'system' as const, content }))
    : [];
  const messages = [...system, ...conversation, ...(live ? input.trailing : [])];
  validateThinkingBlocks(messages as Parameters<typeof validateThinkingBlocks>[0], route.model);
  const budgetDecisions = new Map<string, 'reference' | 'drop'>();
  const unifiedMessages: UnifiedMessage[] = [];
  const native = buildBudgetedModelRequest({
    userId: input.userId,
    route,
    messages,
    tools: (live ? input.tools : input.prefix.tools) ?? [],
    hasCompactionPreflight: live && input.hasCompactionPreflight,
    compactionBuffer: live ? input.compactionBuffer : undefined,
    budgetDecisions,
    replayBudget: live ? undefined : (input.prefix.budgetDecisions ?? new Map()),
    onConverted: live ? undefined : (message) => unifiedMessages.push(message),
  });
  return {
    system: live ? native.system : input.prefix.system,
    messages: native.messages,
    unifiedMessages,
    projection,
    budgetDecisions,
    microcompactResult,
    imageBudgetResult,
    messageCount: messages.length,
  };
}

/** Select by durable row IDs before any conversion, never by counting native messages. */
export function buildCompactionRequest(input: {
  userId: string;
  sessionId: string;
  route: ModelRouteConfig;
  selectedIds: ReadonlySet<string>;
  preflight?: CompactionRequestPrefix;
  allowFull: boolean;
}) {
  const { userId, sessionId, route, selectedIds, preflight } = input;
  const sent = readCompactionRequestPrefix(userId, sessionId);
  if (!sent && !preflight) return undefined;
  const history = filterCompacted(streamMessagesWithParts({ userId, sessionId }));
  const selected = history.filter((row) => selectedIds.has(row.info.id));
  if (!selected.length || selected.length !== selectedIds.size) return undefined;
  const context = readModelHistoryContext(history);
  for (const prefix of [sent, preflight]) {
    if (!prefix || prefix.firstHistoryMessageId !== selected[0]?.info.id) continue;
    const sentLength = prefix.projection?.historyLength ?? 0;
    const sentRows = history.slice(0, sentLength);
    const sentUser = readModelHistoryContext(sentRows).latestUserMessageId;
    const replay = (rows: MessageWithParts[], latestUserMessageId: string | null) =>
      buildConversationRequest({
        mode: 'replay',
        userId,
        route,
        history: rows,
        prefix,
        context: { ...context, latestUserMessageId },
      });
    // Restore persisted synthetic parts belonging to the last user of the sent request,
    // but only when its original projection is proven by the cumulative fingerprints.
    const restoreUser =
      sentUser && selectedIds.has(sentUser) && sentUser !== context.latestUserMessageId;
    let rendered = replay(selected, restoreUser ? sentUser : context.latestUserMessageId);
    const matched = () =>
      countMatchingPrefixMessages(prefix, route, rendered.messages, selected[0]?.info.id);
    let count = matched();
    if (
      restoreUser &&
      count < Math.min(rendered.messages.length, prefix.messageFingerprints.length)
    ) {
      rendered = replay(selected, context.latestUserMessageId);
      count = matched();
    }
    if (!count) continue;
    const { messages, unifiedMessages } = rendered;
    const result = { ...prefix, messages, unifiedMessages };
    logGatewayDebug('压缩请求来源', {
      sessionId,
      source: prefix === sent ? 'sent' : 'preflight',
      matchedMessages: count,
      selectedMessages: messages.length,
    });
    // Replay only rows included in the sent snapshot; a newer user message may
    // already be in the database without having reached the provider yet.
    if (
      input.allowFull &&
      prefix === sent &&
      count === messages.length &&
      sentLength > selected.length &&
      sentLength <= history.length &&
      selected.every((row, index) => row === sentRows[index])
    ) {
      const full = replay(sentRows, sentUser).messages;
      if (
        full.length > messages.length &&
        full.length === prefix.messageFingerprints.length &&
        countMatchingPrefixMessages(prefix, route, full, selected[0]?.info.id) === full.length
      ) {
        return { ...result, fullMessages: full };
      }
    }
    return result;
  }
  return undefined;
}
