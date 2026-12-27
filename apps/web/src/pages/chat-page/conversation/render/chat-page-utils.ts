import type { InputImageContent, SessionPermissionMode } from '@openAwork/shared';
import type {
  SessionMessageRatingRecord,
  SessionRecoveryReadModel,
  Session,
  PendingPermissionRequest,
  PendingQuestionRequest,
} from '@openAwork/web-client';
import type {
  ChatMessage,
  ReasoningEffort,
} from '../../../../components/conversation-runtime/messages/support.js';
import type { DialogueMode } from '../../../../utils/chat/dialogue-mode.js';
import type { ModelSelectionSource } from '../settings/model-selection-source.js';
import type {
  SessionStateStatus,
  SessionTodoItem,
} from '../../../../components/conversation-runtime/session/session-runtime.js';
import { parseSessionModeMetadata } from '../../../../components/conversation-runtime/messages/support.js';
import {
  getRecoveryPendingInteractions,
  getRecoveryTranscriptMessages,
} from '../../../../components/conversation-runtime/session/recovery-read-model.js';
import { flattenSessionTodoLanes } from '../../../../components/conversation-runtime/session/session-runtime.js';
import { createSessionsClient } from '@openAwork/web-client';
import { buildChatRightPanelStateFromRunEvents } from '../../state/chat-stream-state.js';
import type {
  ChatRenderEntry,
  ChatRenderGroup,
} from '../../../../components/chat/message/chat-message-group-list.js';

export interface PreparedSessionRecoveryState {
  messageRatings: Record<string, SessionMessageRatingRecord>;
  metadata: ReturnType<typeof parseSessionModeMetadata>;
  normalizedMessages: ChatMessage[];
  pendingPermissions: PendingPermissionRequest[];
  pendingQuestions: PendingQuestionRequest[];
  session: Session;
  sessionStateStatus: SessionStateStatus | null;
  sessionTodos: SessionTodoItem[];
}

export interface LiveToolCallState {
  createdAt: number;
  completedAt?: number;
  inputText: string;
  isError?: boolean;
  output?: unknown;
  pendingPermissionRequestId?: string;
  resumedAfterApproval?: boolean;
  /**
   * tool result 的图片附件（`StreamToolResultChunk.attachments`）。
   * `computer_use` 的最终截图只走这里；其它工具保持 undefined。
   */
  attachments?: InputImageContent[];
  status: 'streaming' | 'paused' | 'completed' | 'error';
  toolCallId: string;
  toolName: string;
  batchProgress?: {
    subTools: import('@openAwork/shared').BatchSubToolProgress[];
    completedCount: number;
    totalCount: number;
  };
}

export type SessionsClientWithActiveStop = ReturnType<typeof createSessionsClient> & {
  stopActiveStream: (
    token: string,
    sessionId: string,
  ) => Promise<{
    stopped: boolean;
    stoppedVia: 'in_flight' | 'runtime_handle' | null;
    staleRuntimeThread: boolean;
  }>;
};

export const SESSION_SWITCH_DEFER_THRESHOLD = 32;
export const REMOTE_STREAM_RECOVERY_POLL_MS = 1000;

// 滚动相关常量 SSOT 已抽到 ./scroll-constants.ts。
// 此处仅 re-export 保持向后兼容，避免一次性改动所有外部引用。
// 后续 §6.2 协议层迁移时，外部直接从 scroll-constants 引入。
export {
  CHAT_SCROLL_BOTTOM_PADDING,
  CHAT_SCROLL_BOTTOM_SPACER_HEIGHT,
  CHAT_LATEST_FOCUS_THRESHOLD_PX,
} from '../../../../components/conversation-runtime/scroll/scroll-constants.js';

export function normalizeModelLookupKey(value: string | undefined): string {
  return (value ?? '').trim().toLowerCase();
}

export function buildQueuedComposerScopeKey(email: string, sessionId: string): string {
  const normalizedEmail = email.trim().toLowerCase() || 'anonymous';
  return `${normalizedEmail}:${sessionId}`;
}

export function createSessionMetadataSnapshot(metadata: {
  agentId?: string;
  contextWindowOverride?: number | null;
  dialogueMode?: DialogueMode;
  modelId?: string;
  modelSelectionSource?: ModelSelectionSource | null;
  permissionMode?: SessionPermissionMode;
  providerId?: string;
  reasoningEffort?: ReasoningEffort;
  thinkingEnabled?: boolean;
  webSearchEnabled?: boolean;
  workingDirectory?: string | null;
  yoloMode?: boolean;
}): string {
  const snapshot: Record<string, unknown> = {
    dialogueMode: metadata.dialogueMode ?? null,
    // 档位必须进快照：否则 ask → auto-edit 会得到完全相同的快照，
    // dirty 检查短路后中档切换永远不会 PATCH 到服务端。
    permissionMode: metadata.permissionMode ?? (metadata.yoloMode === true ? 'yolo' : 'ask'),
    yoloMode: metadata.yoloMode === true,
    webSearchEnabled: metadata.webSearchEnabled !== false,
    thinkingEnabled: metadata.thinkingEnabled === true,
    reasoningEffort: metadata.reasoningEffort ?? 'medium',
    // 会话级上下文挡位必须进快照：否则「本会话未覆盖 → 设为 400K」会得到
    // 完全相同的快照，dirty 检查短路后永远不会 PATCH 到服务端。
    contextWindowOverride: metadata.contextWindowOverride ?? null,
  };
  const providerId = metadata.providerId?.trim();
  if (providerId) snapshot['providerId'] = providerId;
  const modelId = metadata.modelId?.trim();
  if (modelId) snapshot['modelId'] = modelId;
  const modelSelectionSource = metadata.modelSelectionSource?.trim();
  if (providerId && modelId && modelSelectionSource) {
    snapshot['modelSelectionSource'] = modelSelectionSource;
  }
  const workingDirectory = metadata.workingDirectory?.trim();
  if (workingDirectory) snapshot['workingDirectory'] = workingDirectory;
  const agentId = metadata.agentId?.trim();
  if (agentId) snapshot['agentId'] = agentId;
  return JSON.stringify(snapshot);
}

export function prepareSessionRecoveryState(
  recovery: SessionRecoveryReadModel,
): PreparedSessionRecoveryState {
  const session = recovery.session;
  const sessionWithRuntime = session as Session & { state_status?: SessionStateStatus };
  const pendingInteractions = getRecoveryPendingInteractions(recovery);
  return {
    messageRatings: Object.fromEntries(
      recovery.ratings.map((rating) => [rating.messageId, rating]),
    ),
    metadata: parseSessionModeMetadata(session.metadata_json),
    normalizedMessages: getRecoveryTranscriptMessages(recovery),
    pendingPermissions: pendingInteractions.pendingPermissions,
    pendingQuestions: pendingInteractions.pendingQuestions,
    session,
    sessionStateStatus: sessionWithRuntime.state_status ?? null,
    sessionTodos: flattenSessionTodoLanes(recovery.todoLanes),
  };
}

export function deriveLatestUserGoal(messages: ChatMessage[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === 'user' && message.content.trim().length > 0) return message.content;
  }
  return '';
}

export function buildRightPanelStateFromSessionSnapshot(session: Session, messages: ChatMessage[]) {
  return buildChatRightPanelStateFromRunEvents({
    events: Array.isArray(session.runEvents) ? session.runEvents : [],
    goal: deriveLatestUserGoal(messages),
  });
}

export function resolveModelPriceEntry(
  prices: ModelPriceEntry[],
  candidates: Array<string | undefined>,
): ModelPriceEntry | undefined {
  const normalizedCandidates = candidates.map(normalizeModelLookupKey).filter((c) => c.length > 0);
  if (normalizedCandidates.length === 0) return undefined;
  const qualifiedCandidates = normalizedCandidates.filter((candidate) => candidate.includes('/'));
  const qualifiedMatch = prices.find((entry) => {
    const normalizedProviderModel = entry.providerId
      ? normalizeModelLookupKey(`${entry.providerId}/${entry.modelName}`)
      : '';
    return qualifiedCandidates.some(
      (candidate) =>
        candidate === normalizedProviderModel || normalizedProviderModel.includes(candidate),
    );
  });
  if (qualifiedMatch) return qualifiedMatch;
  return prices.find((entry) => {
    const normalizedModelName = normalizeModelLookupKey(entry.modelName);
    return normalizedCandidates.some(
      (candidate) =>
        !candidate.includes('/') &&
        (candidate === normalizedModelName ||
          candidate.includes(normalizedModelName) ||
          normalizedModelName.includes(candidate)),
    );
  });
}

export interface ModelPriceEntry {
  modelName: string;
  providerId?: string;
  inputPer1m: number;
  outputPer1m: number;
  cacheReadPer1m?: number;
  cacheWritePer1m?: number;
}

const MAX_USAGE_TOKENS = 1_000_000_000;
const MAX_PRICE_PER_MILLION = 1_000_000;

function normalizeUsageTokens(value: number | undefined): number {
  return typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= MAX_USAGE_TOKENS
    ? value
    : 0;
}

function normalizeUsagePrice(value: number | undefined, fallback = 0): number {
  return typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= MAX_PRICE_PER_MILLION
    ? value
    : fallback;
}

export function estimateModelUsageCost(input: {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  price: ModelPriceEntry;
}): number {
  const inputPrice = normalizeUsagePrice(input.price.inputPer1m);
  const outputPrice = normalizeUsagePrice(input.price.outputPer1m);
  const cacheReadPrice = normalizeUsagePrice(input.price.cacheReadPer1m, inputPrice);
  const cacheWritePrice = normalizeUsagePrice(input.price.cacheWritePer1m, inputPrice);
  return (
    (normalizeUsageTokens(input.inputTokens) * inputPrice +
      normalizeUsageTokens(input.outputTokens) * outputPrice +
      normalizeUsageTokens(input.cacheReadTokens) * cacheReadPrice +
      normalizeUsageTokens(input.cacheWriteTokens) * cacheWritePrice) /
    1_000_000
  );
}

// 协议工具 SSOT 已抽到 conversation-runtime/messages/。
// 此处仅 re-export 保持向后兼容，方便 chat 装配里的旧 import 不必逐个改。
// 新代码请直接从 conversation-runtime/messages/group-render-entries.js 引入。
export { groupChatRenderEntries } from '../../../../components/conversation-runtime/messages/group-render-entries.js';

export function decorateAssistantGroupActions(
  group: ChatRenderGroup,
  handleCopyMessageGroup: (messages: ChatMessage[]) => void,
): ChatRenderGroup {
  // 通知群组没有可复制的助手消息。
  if (group.kind !== 'messages') return group;
  const firstEntry = group.entries[0];
  if (!firstEntry || group.role !== 'assistant' || group.entries.length <= 1) return group;
  return {
    ...group,
    actions: (firstEntry.actions ?? []).map((action) =>
      action.id === 'copy'
        ? {
            ...action,
            onClick: () => handleCopyMessageGroup(group.entries.map((e) => e.message)),
            title: '复制这次回答的完整内容',
          }
        : action,
    ),
  };
}

export function isImmediatelyRenderableStructuredContent(content: string): boolean {
  const normalized = content.trim();
  if (!normalized.startsWith('{') || !normalized.includes('"type"')) return false;
  try {
    JSON.parse(normalized);
    return true;
  } catch {
    return false;
  }
}
