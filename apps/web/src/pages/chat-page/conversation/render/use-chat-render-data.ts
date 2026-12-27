import type { PendingPermissionRequest } from '@openAwork/web-client';
import { useMemo, useState } from 'react';
import {
  renderChatMessageContentWithOptions,
  renderStreamingChatMessageContentWithOptions,
} from '../../../../components/chat/session/ChatPageSections.js';
import type {
  ChatRenderAction,
  ChatRenderEntry,
  ChatRenderGroup,
} from '../../../../components/chat/message/chat-message-group-list.js';
import type { ToolCallCardModel } from '../../state/chat-stream-state.js';
import type { ModelPriceEntry } from './chat-page-utils.js';
import {
  decorateAssistantGroupActions,
  estimateModelUsageCost,
  resolveModelPriceEntry,
} from './chat-page-utils.js';
import { mergeStreamingEntryIntoHistoricalEntries } from './chat-render-merge.js';
import { isMessageInActiveTurn } from '../../../../components/conversation-runtime/messages/request-id.js';
import { buildLegacyStreamingTracePayload } from './legacy-stream-trace.js';
import { buildAssistantUsageDetails } from './assistant-usage-details.js';
import {
  groupChatRenderEntries,
  reconcileChatRenderGroups,
} from '../../../../components/conversation-runtime/messages/group-render-entries.js';
import {
  buildSubagentNoticeGroups,
  mergeNoticeGroupsIntoRenderGroups,
} from '../../../../components/conversation-runtime/messages/subagent-notice-groups.js';
import type { ChatRenderDispatchGroup } from '../../../../components/chat/message/chat-message-group-list.js';
import type { SubagentNotice } from '@openAwork/shared';
import {
  buildChatContextUsageSnapshot,
  resolveContextInflightTokens,
  resolveEffectiveContextWindow,
  type ChatContextUsageSnapshot,
} from '../../../../components/conversation-runtime/messages/context-usage.js';
import type { ChatBackendUsageSnapshot } from '../../../../components/conversation-runtime/stream/stream-usage.js';
import { hasUsableReportedUsageSnapshot } from '../../../../components/conversation-runtime/stream/stream-usage.js';
import type {
  ChatMessage,
  ChatMessagePart,
  ChatUsageDetails,
} from '../../../../components/conversation-runtime/messages/support.js';
import {
  clearResolvedPendingPermissionFromMessage,
  createAssistantTraceContent,
  deduplicateCompactionMessages,
  estimateContextMessageTokens,
  estimateTokenCount,
  filterChatMessagesForContext,
  partsFromAssistantTrace,
  readCompactionTranscriptState,
  readAssistantTracePayload,
} from '../../../../components/conversation-runtime/messages/support.js';
import type { TaskToolRuntimeLookup } from './task-tool-runtime.js';
import {
  isTranscriptCompactionMessage,
  shouldShowMessageInTranscript,
} from '../../../../components/conversation-runtime/messages/transcript-visibility.js';

/**
 * 这条消息是否可能渲染「内联审批按钮」。
 *
 * 只有带 `pendingPermissionRequestId` 的工具分段才会在渲染期调用
 * `resolveInlinePermissionActions`；其余消息对审批回调的引用即便过期也不会被使用，
 * 因此可以在回调变化时继续复用旧 entry。
 *
 * 无 `parts` 的旧格式消息（正文即 trace JSON）无法低成本判断，按「可能」处理——
 * 保守重建，行为与优化前一致。
 */
function messageCarriesLivePermissionRequest(message: ChatMessage): boolean {
  if (message.role !== 'assistant') {
    return false;
  }
  const parts = message.parts;
  if (!parts || parts.length === 0) {
    return true;
  }
  return parts.some(
    (part) => part.type === 'tool' && typeof part.pendingPermissionRequestId === 'string',
  );
}

/**
 * 合并「同一条助手回复在本地与快照中各有一份」的重叠消息。
 *
 * id / clientRequestId 相同，或在请求标识不冲突时任一 part id / toolCallId 相交，
 * 即视为同一条；命中时保留「已落定」或「parts 更完整」的那一份，并保持首次出现的
 * 位置（transcript 顺序不得因合并而跳动）。
 *
 * 性能：用四张倒排表避免「每条消息都与已输出的每条比较」的 O(n²) 扫描；
 * 仅遍历命中 part / tool 键的候选，无键冲突时为 O(n)。400 条
 * 消息上原实现约 5.8ms，而 `messages` 每次变化（权限申请插入事件卡片、工具结果
 * 落库、快照合并）都会整段重算，长会话下这是一次可感知的长任务。
 */
export function deduplicateOverlappingMessages(messages: ChatMessage[]): ChatMessage[] {
  const output: ChatMessage[] = [];
  const indexById = new Map<string, number>();
  const indexByClientRequestId = new Map<string, number>();
  const indexByPartId = new Map<string, Set<number>>();
  const indexByToolCallId = new Map<string, Set<number>>();

  const registerCandidate = (map: Map<string, Set<number>>, key: string, index: number): void => {
    const candidates = map.get(key);
    if (candidates) {
      candidates.add(index);
    } else {
      map.set(key, new Set([index]));
    }
  };

  const registerKeys = (index: number, message: ChatMessage): void => {
    indexById.set(message.id, index);
    if (message.role !== 'assistant') {
      return;
    }
    if (message.clientRequestId) {
      indexByClientRequestId.set(message.clientRequestId, index);
    }
    for (const part of message.parts ?? []) {
      registerCandidate(indexByPartId, part.id, index);
      if (part.type === 'tool') {
        registerCandidate(indexByToolCallId, part.toolCallId, index);
      }
    }
  };

  /**
   * 撤销某个位置旧消息登记过的键。
   *
   * 替换（更完整的快照顶掉本地版本）时必须调用：否则旧消息的 id / part id /
   * toolCallId 仍指向该位置，后续消息只要命中**已被丢弃**的那份键，就会被错误地
   * 合并到新消息上（表现为消息被吞掉、顺序错乱）。原 O(n²) 实现每轮都拿最新的
   * output 重新比较，天然没有这个问题。
   *
   * 只撤销本位置的登记：同一个 part / tool 键可能还属于其他请求的候选。
   */
  const unregisterKeys = (index: number, message: ChatMessage): void => {
    const dropKey = (map: Map<string, number>, key: string | undefined): void => {
      if (key !== undefined && map.get(key) === index) {
        map.delete(key);
      }
    };
    const dropCandidate = (map: Map<string, Set<number>>, key: string): void => {
      const candidates = map.get(key);
      candidates?.delete(index);
      if (candidates?.size === 0) {
        map.delete(key);
      }
    };

    dropKey(indexById, message.id);
    if (message.role !== 'assistant') {
      return;
    }
    dropKey(indexByClientRequestId, message.clientRequestId);
    for (const part of message.parts ?? []) {
      dropCandidate(indexByPartId, part.id);
      if (part.type === 'tool') {
        dropCandidate(indexByToolCallId, part.toolCallId);
      }
    }
  };

  const hasConflictingRequest = (index: number, message: ChatMessage): boolean => {
    const existingRequestId = output[index]!.clientRequestId;
    return Boolean(
      existingRequestId && message.clientRequestId && existingRequestId !== message.clientRequestId,
    );
  };

  const findExistingIndex = (message: ChatMessage): number => {
    const sameId = indexById.get(message.id);
    if (sameId !== undefined) {
      return sameId;
    }
    if (message.role !== 'assistant') {
      return -1;
    }
    if (message.clientRequestId) {
      const sameRequest = indexByClientRequestId.get(message.clientRequestId);
      if (sameRequest !== undefined) {
        return sameRequest;
      }
    }
    let earliestIndex = -1;
    const considerCandidates = (candidates: Set<number> | undefined): void => {
      for (const index of candidates ?? []) {
        if (
          (earliestIndex < 0 || index < earliestIndex) &&
          !hasConflictingRequest(index, message)
        ) {
          earliestIndex = index;
        }
      }
    };
    for (const part of message.parts ?? []) {
      considerCandidates(indexByPartId.get(part.id));
      if (part.type === 'tool') {
        considerCandidates(indexByToolCallId.get(part.toolCallId));
      }
    }
    return earliestIndex;
  };

  for (const message of messages) {
    const duplicateIndex = findExistingIndex(message);
    if (duplicateIndex < 0) {
      const nextIndex = output.length;
      output.push(message);
      registerKeys(nextIndex, message);
      continue;
    }
    const existing = output[duplicateIndex]!;
    // Preserve transcript position while accepting the more complete
    // snapshot (final status, longer parts, tool output).
    if (
      (message.status !== 'streaming' && existing.status === 'streaming') ||
      (message.parts?.length ?? 0) > (existing.parts?.length ?? 0)
    ) {
      unregisterKeys(duplicateIndex, existing);
      output[duplicateIndex] = message;
      registerKeys(duplicateIndex, message);
    }
  }

  return output;
}

interface SanitizedTranscriptCacheEntry {
  pendingKey: string;
  output: ChatMessage | null;
}

/**
 * 单条消息的「transcript 可见性 + stale 权限清理」结果缓存。
 *
 * `sanitizedHistoricalMessages` 依赖整个 `messages` 数组：工具完成一次（`tool_result`）、
 * 权限事件落一条、快照合并一次，都会让这个 useMemo 对**全部历史**重跑。而每条消息的
 * 判定都要 `readAssistantTracePayload`（parts 重建 / content 解析）与
 * `shouldShowMessageInTranscript`（内部还会解析压缩状态，可能是整段 `JSON.parse`）。
 *
 * 消息对象不可变（更新走新对象），stale 清理的唯一外部输入是「待审批 requestId 集合」，
 * 其内容签名不同才需重算。按 (message 引用, pendingKey) 缓存后，一次 `tool_result`
 * 的全表成本从「重解析每条」降为「n 次 WeakMap 查找 + 重算那一条」。
 */
const sanitizedTranscriptCache = new WeakMap<ChatMessage, SanitizedTranscriptCacheEntry>();

function sanitizeTranscriptMessage(
  message: ChatMessage,
  activePendingPermissionIds: ReadonlySet<string>,
  pendingKey: string,
): ChatMessage | null {
  if (message.role !== 'assistant') {
    return message;
  }

  const cached = sanitizedTranscriptCache.get(message);
  if (cached !== undefined && cached.pendingKey === pendingKey) {
    return cached.output;
  }

  let nextMessage: ChatMessage | null = message;
  const assistantTrace = readAssistantTracePayload(message);
  if (!assistantTrace) {
    const output = shouldShowMessageInTranscript(message) ? message : null;
    sanitizedTranscriptCache.set(message, { pendingKey, output });
    return output;
  }

  const stalePendingPermissionIds = assistantTrace.toolCalls.flatMap((toolCall) =>
    toolCall.pendingPermissionRequestId &&
    !activePendingPermissionIds.has(toolCall.pendingPermissionRequestId)
      ? [toolCall.pendingPermissionRequestId]
      : [],
  );

  for (const requestId of stalePendingPermissionIds) {
    if (!nextMessage) {
      break;
    }
    nextMessage = clearResolvedPendingPermissionFromMessage(nextMessage, requestId);
  }

  const output = nextMessage && shouldShowMessageInTranscript(nextMessage) ? nextMessage : null;
  sanitizedTranscriptCache.set(message, { pendingKey, output });
  return output;
}

/**
 * 开发期「渲染顺序漂移」诊断。
 *
 * 历史 entries 不排序，顺序就是 `messages` 数组顺序，因此「消息顺序错乱」一定
 * 表现为：**同一批消息 id 的相对位置发生了变化**（纯新增/删除只会改变长度，不会触发）。
 * 这里在检测到位置变化时打印前后序列，以及当时的权限态 / 流式态，用来区分
 * 「数据层写错顺序」与「合并层把流式气泡插错位置」两类原因。
 *
 * 只在 dev 生效。限流按**会话**计（`lastReportedSessionKey`），而不是页面终身——
 * 否则连续排查几个会话后计数耗尽，后续全部静默，恰好在最需要它的时候失灵。
 */
const ORDER_DRIFT_REPORT_LIMIT = 20;
let lastReportedEntryIds: string[] | null = null;
let lastReportedSessionKey: string | null = null;
let orderDriftReportCount = 0;

function hasRelativeOrderChange(previousIds: string[], currentIds: string[]): boolean {
  const currentIndexById = new Map<string, number>();
  for (let index = 0; index < currentIds.length; index += 1) {
    currentIndexById.set(currentIds[index]!, index);
  }
  let previousIndex = -1;
  for (let index = 0; index < previousIds.length; index += 1) {
    const currentIndex = currentIndexById.get(previousIds[index]!);
    // 已被移除的 id 不参与判定：删除本身不会造成错位。
    if (currentIndex === undefined) continue;
    if (currentIndex < previousIndex) return true;
    previousIndex = currentIndex;
  }
  return false;
}

function reportEntryOrderDrift(
  entries: ChatRenderEntry[],
  pendingPermissions: PendingPermissionRequest[],
  visibleStreaming: boolean,
  sessionKey: string,
): void {
  const currentIds = entries.map((entry) => entry.message.id);
  if (lastReportedSessionKey !== sessionKey) {
    // 换会话：重置基线与限流计数。
    lastReportedSessionKey = sessionKey;
    orderDriftReportCount = 0;
  }
  const previousIds = lastReportedEntryIds;
  lastReportedEntryIds = currentIds;
  if (previousIds === null || orderDriftReportCount >= ORDER_DRIFT_REPORT_LIMIT) return;
  if (!hasRelativeOrderChange(previousIds, currentIds)) return;

  orderDriftReportCount += 1;
  console.warn('[ChatRender] 历史消息相对顺序发生变化', {
    hasPendingPermission: pendingPermissions.some(
      (permission) => permission.status === 'pending' || permission.status === 'deciding',
    ),
    pendingRequestIds: pendingPermissions.map((permission) => permission.requestId),
    previous: previousIds,
    current: currentIds,
    visibleStreaming,
  });
}

export interface ChatRenderDataInput {
  messages: ChatMessage[];
  pendingPermissions: PendingPermissionRequest[];
  modelPrices: ModelPriceEntry[];
  activeProviderId: string;
  activeModelId: string;
  activeModelOption:
    | { id: string; label: string; contextWindow?: number; contextWindowOverride?: number }
    | undefined;
  visibleStreaming: boolean;
  visibleStreamBuffer: string;
  visibleStreamThinkingBuffer: string;
  visibleStreamThinkingBlocks: string[];
  visibleStreamStartedAt: number | null;
  /**
   * Start of the round currently being streamed. The virtual streaming message
   * uses this as its `createdAt` instead of the *request* start: the gateway
   * persists one assistant message per round, so a request-level timestamp makes
   * the live bubble look older than the rounds of the same request that were
   * already committed and it would be ordered above them. Elapsed-time displays
   * keep using `visibleStreamStartedAt`.
   */
  activeStreamRoundStartedAt?: number | null;
  visibleReportedStreamUsage: ChatBackendUsageSnapshot | null;
  /** Latest completed compaction's estimated post-compaction history token count. */
  compactionTokensAfter?: number;
  /** Completion time for the compaction estimate, used to expire it after newer usage reports. */
  compactionOccurredAt?: number;
  activeStreamClientRequestId: string | null;
  activeStreamFirstTokenLatencyMs: number | null;
  activeStreamMessageId: string | null;
  toolCallCards: ToolCallCardModel[];
  /**
   * Ordered live-stream parts in wire-arrival order. When present and
   * non-empty, the streaming virtual message uses this as its `parts` so
   * the live render mirrors the gateway's true event sequence (rather than
   * the legacy reasoning → text → tool flattening).
   */
  streamingOrderedParts?: ChatMessagePart[];
  resolveAssistantCapabilityKind: (text: string | undefined) => string | undefined;
  resolveInlinePermissionActions?: (requestId: string) =>
    | {
        errorMessage?: string;
        helperMessage?: string;
        items: Array<{
          danger?: boolean;
          disabled?: boolean;
          hint?: string;
          id: string;
          label: string;
          onClick: () => void;
          primary?: boolean;
        }>;
        pendingLabel?: string;
      }
    | undefined;
  buildMessageActions: (message: ChatMessage) => ChatRenderAction[];
  handleCopyMessageGroup: (messages: ChatMessage[]) => void;
  openChildSessionInspector: (sessionId: string) => void;
  selectedChildSessionId: string | null;
  /**
   * 当前会话 id，透传到消息渲染层。
   *
   * 必需的原因：消息里的非图片附件是**磁盘型产物**，读取面按会话寻址
   * （`GET /sessions/:id/artifacts/:artifactId/content`）；缺省会让文件卡片下载失败、
   * 音视频引用降级为文件卡片。
   */
  sessionId?: string | null;
  subagentNotices?: SubagentNotice[];
  /** 派工锚点卡群组（从原始消息行的 `metadata.source === 'dispatch'` 派生）。 */
  dispatchAnchors?: ChatRenderDispatchGroup[];
  taskToolRuntimeLookup: TaskToolRuntimeLookup | undefined;
  visibleMessageCount?: number;
  serverTotalTurnCount?: number | null;
  /**
   * Inline stop control surfaced on the live-streaming assistant
   * message. The button label / wiring live alongside the existing
   * composer-level stop affordance — duplicating it next to the
   * streaming bubble dramatically improves discoverability for users
   * who don't know about the Esc shortcut.
   */
  stopCapability?: 'none' | 'precise' | 'best_effort' | 'observe_only';
  stoppingStream?: boolean;
  onStopActiveMessage?: () => void;
}

export interface ChatRenderDataReturn {
  assistantUsageDetails: Map<string, ChatUsageDetails>;
  messageInputTokens: number;
  streamingOutputTokens: number;
  effectiveReportedStreamUsage: ChatBackendUsageSnapshot | undefined;
  streamingUsageDetails: ChatUsageDetails | undefined;
  contextUsageSnapshot: ChatContextUsageSnapshot | null;
  effectiveContextMessageCount: number;
  sanitizedHistoricalMessages: ChatMessage[];
  hiddenMessageCount: number;
  /**
   * 当前可见窗口（`slice(-visibleMessageCount)`）渲染后的**第一条**历史消息 id。
   * 头部插入旧消息（prepend load）的滚动锚点用它定位：加载前捕获该消息节点的
   * 位置，加载后恢复，避免视口跳到新加载旧消息的顶部。
   */
  firstVisibleMessageId: string | null;
  historicalRenderedMessageEntries: ChatRenderEntry[];
  streamingRenderedMessageEntry: ChatRenderEntry | null;
  historicalGroupedMessageEntries: ChatRenderGroup[];
  groupedMessageEntries: ChatRenderGroup[];
}

/** 流式路径的帧分组缓存槽（键为上一帧的 `mergedEntries`）。 */
interface ChatRenderFrameStreamingGroupCache {
  decorateKey: ChatRenderDataInput['handleCopyMessageGroup'];
  mergedEntries: ChatRenderEntry[];
  messageGroups: ChatRenderGroup[];
}

/** 历史路径的帧分组缓存槽（键为上一帧的 `historicalRenderedMessageEntries`）。 */
interface ChatRenderFrameHistoricalGroupCache {
  decorateKey: ChatRenderDataInput['handleCopyMessageGroup'];
  entries: ChatRenderEntry[];
  messageGroups: ChatRenderGroup[];
}

/** 历史 entry 引用回收缓存槽（键为上一帧的 entry 与其闭包依赖）。 */
interface ChatRenderFrameEntryCache {
  closureDeps: readonly unknown[];
  entries: ChatRenderEntry[];
  entriesById: Map<string, ChatRenderEntry>;
  streamingMessageId: string | undefined;
  /**
   * 上一帧的「内联审批按钮」回调。
   *
   * 它与 `closureDeps` 分开记录：其余依赖（消息操作、选中态等）变化时整表必须重建，
   * 但这一项随「待审批请求出现 / 消失」频繁变化——若一并计入全表依赖，每次权限
   * 弹窗都会把整段历史消息的 entry 全部换新，进而让所有分组重渲染（叠加每条消息的
   * trace 解析）。权限变化只会影响「确实带待审批工具」的那些消息，因此按消息粒度
   * 精确失效即可。
   */
  permissionResolve: ChatRenderDataInput['resolveInlinePermissionActions'];
  /**
   * 上一帧的「本轮活跃请求 id」（`activeStreamClientRequestId`）。
   *
   * 与 `permissionResolve` 同一套「按消息粒度失效」的理由：这个值每次提交（起流）
   * 与收流都会翻转，而它只影响 `turnActive` 的判定结果——也就是**只影响属于本轮**
   * 的那几条消息。放进 `closureDeps` 会让每次起流 / 收流都重建全表 entry（长会话
   * 下每次都是整段 Markdown 重新解析，叠加 4~5 次收尾对账就是反复闪屏）。
   */
  streamTurnScope: string | null;
}

/** 每个 hook 实例的渲染帧缓存集合（成对更新，见下）。 */
interface ChatRenderFrameCaches {
  assistantUsage: Map<string, ChatUsageDetails> | null;
  streamingGroup: ChatRenderFrameStreamingGroupCache | null;
  historicalEntry: ChatRenderFrameEntryCache | null;
  historicalGroup: ChatRenderFrameHistoricalGroupCache | null;
}

/**
 * 渲染帧缓存的载体：**模块级 `WeakMap` + 每个 hook 实例一份的 token**。
 *
 * 这三个缓存此前由 `useRef` 承载，但读写在 `useMemo` 回调里（即渲染期），
 * React Compiler 会判定为 `Cannot access refs during render` 并放弃优化整个
 * `useChatRenderData`（本文件此前 49 处脱靶、`useChatRenderData` 整函数未编译）。
 *
 * 换成「实例 token 作键的 `WeakMap`」后，读写的仍是**同一个**可变单元格，缓存
 * 语义逐字不变：
 * - token 来自 `useState` 惰性初始化，每个组件实例只创建一次且跨渲染恒定，
 *   其生命周期严格等价于原来的 `useRef` 对象（挂载时创建、卸载后回收）；
 * - 不同实例（另一次挂载 / 另一个会话页）拿到的 token 不同，因此缓存槽天然
 *   隔离，不存在跨实例读到陈旧帧的可能；`WeakMap` 弱持有 token，卸载后自动释放；
 * - 键与值一一对应：每个实例永远只命中自己那份槽，槽内数据仍由原有身份比较
 *   守卫（`message` 引用 / `decorateKey` / `reconcileChatRenderGroups` 的
 *   entry 前缀比较），跨会话或跨消息变更时与改前一样直接失效。
 *
 * 首渲染行为一致：槽初始化为 `null`，与改前 `useRef(null)` 完全相同（无 effect，
 * 也就没有「effect 内读取到旧值」的时序差异）。
 */
const chatRenderFrameCaches = new WeakMap<object, ChatRenderFrameCaches>();

/**
 * 缓存槽写入：把「写」收敛到模块函数内完成。
 *
 * React Compiler 会把它派生自 `useState` 的值视为不可改写（`This value cannot
 * be modified`），因此渲染期不能直接对 `renderFrameCaches.xxx` 赋值。写入收进
 * 模块函数后语义完全不变：仍是同一个单元格、同一时机（`useMemo` 回调末尾）、
 * 同一个值，只是「谁执行这条赋值」换了地方。
 */
function writeAssistantUsageCache(
  caches: ChatRenderFrameCaches,
  value: Map<string, ChatUsageDetails>,
): void {
  caches.assistantUsage = value;
}

function writeHistoricalEntryCache(
  caches: ChatRenderFrameCaches,
  value: ChatRenderFrameEntryCache,
): void {
  caches.historicalEntry = value;
}

function writeHistoricalGroupCache(
  caches: ChatRenderFrameCaches,
  value: ChatRenderFrameHistoricalGroupCache,
): void {
  caches.historicalGroup = value;
}

function writeStreamingGroupCache(
  caches: ChatRenderFrameCaches,
  value: ChatRenderFrameStreamingGroupCache,
): void {
  caches.streamingGroup = value;
}

function resolveChatRenderFrameCaches(instanceKey: object): ChatRenderFrameCaches {
  const existing = chatRenderFrameCaches.get(instanceKey);
  if (existing !== undefined) {
    return existing;
  }
  const created: ChatRenderFrameCaches = {
    assistantUsage: null,
    streamingGroup: null,
    historicalEntry: null,
    historicalGroup: null,
  };
  chatRenderFrameCaches.set(instanceKey, created);
  return created;
}

export function useChatRenderData(input: ChatRenderDataInput): ChatRenderDataReturn {
  const {
    messages,
    pendingPermissions,
    modelPrices,
    activeProviderId,
    activeModelId,
    activeModelOption,
    visibleStreaming,
    visibleStreamBuffer,
    visibleStreamThinkingBuffer,
    visibleStreamThinkingBlocks,
    visibleStreamStartedAt,
    activeStreamRoundStartedAt,
    visibleReportedStreamUsage,
    compactionTokensAfter,
    compactionOccurredAt,
    activeStreamClientRequestId,
    activeStreamFirstTokenLatencyMs,
    activeStreamMessageId,
    toolCallCards,
    stopCapability,
    stoppingStream = false,
    onStopActiveMessage,
    streamingOrderedParts,
    resolveAssistantCapabilityKind,
    resolveInlinePermissionActions,
    buildMessageActions,
    handleCopyMessageGroup,
    openChildSessionInspector,
    selectedChildSessionId,
    sessionId,
    subagentNotices,
    dispatchAnchors,
    taskToolRuntimeLookup,
    visibleMessageCount,
    serverTotalTurnCount,
  } = input;

  // 渲染帧缓存槽：每个 hook 实例一份（实例 token 作 `WeakMap` 键，见上方注释），
  // 生命周期与改前的 `useRef` 完全一致。
  const [renderFrameCacheKey] = useState<object>(() => ({}));
  const renderFrameCaches = resolveChatRenderFrameCaches(renderFrameCacheKey);

  // 流式帧分组缓存：`mergedEntries` 与「已装饰、未并入通知」的消息组成对保存，
  // 供 `reconcileChatRenderGroups` 复用未变化前缀的组对象引用 —— 这是
  // `ChatGroupBlock`（React.memo）在流式期间跳过重渲染的前提。
  // 非流式路径的同构缓存：历史消息 entry 每次都重造 `actions` / `renderContent`
  // 闭包，因此「仅 1 条消息更新」也会让整表 entry 换新、连带击穿所有
  // `ChatGroupBlock` 的 memo。这里记录上一帧的 entry 与其闭包依赖，未变项直接
  // 复用旧 entry 对象，让下游的分组增量重组能真正跳过历史分组。
  // 三者都放在 `renderFrameCaches` 上；`historicalGroup` 与 `historicalEntry`
  // 成对更新，供 `reconcileChatRenderGroups` 复用前缀组。

  const effectiveContextMessages = useMemo(
    () => filterChatMessagesForContext(messages),
    [messages],
  );

  const assistantUsageDetails = useMemo(() => {
    const usage = buildAssistantUsageDetails(
      {
        messages,
        modelPrices,
        activeProviderId,
        activeModelId,
        activeModelLabel: activeModelOption?.label,
      },
      renderFrameCaches.assistantUsage,
    );
    writeAssistantUsageCache(renderFrameCaches, usage);
    return usage;
  }, [
    activeModelId,
    activeModelOption?.label,
    activeProviderId,
    messages,
    modelPrices,
    renderFrameCaches,
  ]);

  const messageInputTokens = useMemo(() => {
    return effectiveContextMessages.reduce((sum, message) => {
      return sum + estimateContextMessageTokens(message);
    }, 0);
  }, [effectiveContextMessages]);

  const streamingOutputTokens = useMemo(() => {
    return visibleStreamBuffer.length > 0 ? estimateTokenCount(visibleStreamBuffer) : 0;
  }, [visibleStreamBuffer]);

  const effectiveReportedStreamUsage = useMemo(
    () =>
      hasUsableReportedUsageSnapshot(visibleReportedStreamUsage)
        ? visibleReportedStreamUsage
        : undefined,
    [visibleReportedStreamUsage],
  );

  const contextUsageHistory = useMemo(() => {
    let latestCompactionAt =
      compactionOccurredAt !== undefined && Number.isFinite(compactionOccurredAt)
        ? compactionOccurredAt
        : -1;
    let latestUsageAssistantAt = -1;
    let latestUsageAssistantTokens = 0;
    for (const message of messages) {
      const createdAt =
        typeof message.createdAt === 'number'
          ? message.createdAt
          : typeof message.createdAt === 'string'
            ? Date.parse(message.createdAt)
            : NaN;
      if (!Number.isFinite(createdAt)) {
        continue;
      }

      const compaction = readCompactionTranscriptState(message);
      if (compaction?.phase === 'completed') {
        latestCompactionAt = Math.max(latestCompactionAt, createdAt);
      }
      if (
        message.role === 'assistant' &&
        message.providerUsage &&
        message.providerUsage.totalTokens > 0 &&
        createdAt >= latestUsageAssistantAt
      ) {
        latestUsageAssistantAt = createdAt;
        latestUsageAssistantTokens = message.providerUsage.totalTokens;
      }
    }

    const hasCompletedCompaction = latestCompactionAt >= 0;
    const hasNewerUsage =
      latestUsageAssistantAt > latestCompactionAt ||
      (effectiveReportedStreamUsage?.receivedAt !== undefined &&
        Number.isFinite(effectiveReportedStreamUsage.receivedAt) &&
        effectiveReportedStreamUsage.receivedAt > latestCompactionAt);
    return {
      preferHistoricalEstimate: !visibleStreaming && hasCompletedCompaction && !hasNewerUsage,
      latestUsageAssistantAt,
      latestUsageAssistantTokens,
    };
  }, [compactionOccurredAt, effectiveReportedStreamUsage?.receivedAt, messages, visibleStreaming]);

  const shouldPreferHistoricalContextEstimate = contextUsageHistory.preferHistoricalEstimate;
  const latestHistoricalReportedTotalTokens = contextUsageHistory.latestUsageAssistantTokens;
  const latestHistoricalReportedAt = contextUsageHistory.latestUsageAssistantAt;

  const streamingUsageDetails = useMemo<ChatUsageDetails | undefined>(() => {
    if (!visibleStreaming || (visibleStreamBuffer.length === 0 && !effectiveReportedStreamUsage)) {
      return undefined;
    }

    const inputTokens = effectiveReportedStreamUsage?.inputTokens ?? messageInputTokens;
    const outputTokens = effectiveReportedStreamUsage?.outputTokens ?? streamingOutputTokens;
    const cacheReadTokens = effectiveReportedStreamUsage?.cacheReadTokens ?? 0;
    const cacheWriteTokens = effectiveReportedStreamUsage?.cacheWriteTokens ?? 0;
    const totalTokens = effectiveReportedStreamUsage?.totalTokens ?? inputTokens + outputTokens;
    const matchedPrice = resolveModelPriceEntry(modelPrices, [
      activeProviderId ? `${activeProviderId}/${activeModelId}` : undefined,
      activeModelId,
      activeModelOption?.label,
    ]);
    const estimatedCostUsd = matchedPrice
      ? estimateModelUsageCost({
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheWriteTokens,
          price: matchedPrice,
        })
      : undefined;
    const activeDurationMs = visibleStreamStartedAt
      ? Date.now() - visibleStreamStartedAt
      : undefined;

    return {
      requestIndex: assistantUsageDetails.size + 1,
      inputTokens,
      outputTokens,
      totalTokens,
      reasoningTokens: effectiveReportedStreamUsage?.reasoningTokens,
      cacheReadTokens,
      cacheWriteTokens,
      estimatedCostUsd,
      durationMs: activeDurationMs,
      firstTokenLatencyMs: activeStreamFirstTokenLatencyMs ?? undefined,
      tokensPerSecond:
        activeDurationMs && activeDurationMs > 0
          ? outputTokens / (activeDurationMs / 1000)
          : undefined,
    };
  }, [
    activeModelId,
    activeModelOption?.label,
    activeProviderId,
    activeStreamFirstTokenLatencyMs,
    assistantUsageDetails.size,
    effectiveReportedStreamUsage,
    messageInputTokens,
    modelPrices,
    streamingOutputTokens,
    visibleStreamBuffer.length,
    visibleStreamStartedAt,
    visibleStreaming,
  ]);

  /**
   * 当前轮已生成、但还不包含在最近一次 `usage` 上报里的 token 增量。
   *
   * 判据收在 `resolveContextInflightTokens`（纯函数、有独立单测）：网关的 `usage` 在
   * 每轮模型调用**结束**时发出，而实时缓冲区在轮边界被清空，因此「当前轮开始时刻晚于
   * 最近一次上报时刻」⇒ 缓冲区里的内容全部属于还没被上报的这一轮。
   */
  const contextInflightTokens = useMemo(
    () =>
      resolveContextInflightTokens({
        streaming: visibleStreaming,
        reportedAt: effectiveReportedStreamUsage?.receivedAt,
        roundStartedAt: activeStreamRoundStartedAt,
        streamingOutputTokens,
      }),
    [
      activeStreamRoundStartedAt,
      effectiveReportedStreamUsage,
      streamingOutputTokens,
      visibleStreaming,
    ],
  );

  const contextUsageSnapshot = useMemo(() => {
    const hasFresherReportedUsage =
      compactionOccurredAt !== undefined &&
      Number.isFinite(compactionOccurredAt) &&
      ((effectiveReportedStreamUsage?.receivedAt !== undefined &&
        Number.isFinite(effectiveReportedStreamUsage.receivedAt) &&
        effectiveReportedStreamUsage.receivedAt >= compactionOccurredAt) ||
        latestHistoricalReportedAt >= compactionOccurredAt);
    const historicalTokens =
      shouldPreferHistoricalContextEstimate || hasFresherReportedUsage
        ? messageInputTokens
        : Math.max(messageInputTokens, latestHistoricalReportedTotalTokens);
    return buildChatContextUsageSnapshot({
      contextWindow:
        visibleReportedStreamUsage?.contextBudget?.windowTokens ??
        resolveEffectiveContextWindow(
          activeModelOption?.contextWindow,
          activeModelOption?.contextWindowOverride,
        ),
      autoCompactThresholdTokens:
        visibleReportedStreamUsage?.contextBudget?.autoCompactThresholdTokens,
      historicalTokens,
      preferHistoricalEstimate: shouldPreferHistoricalContextEstimate,
      preferReportedUsage: hasFresherReportedUsage,
      reportedTotalTokens: hasFresherReportedUsage
        ? effectiveReportedStreamUsage?.receivedAt !== undefined &&
          Number.isFinite(effectiveReportedStreamUsage.receivedAt) &&
          effectiveReportedStreamUsage.receivedAt >= (compactionOccurredAt ?? -1)
          ? effectiveReportedStreamUsage.totalTokens
          : latestHistoricalReportedTotalTokens
        : (effectiveReportedStreamUsage?.peakTotalTokens ??
          effectiveReportedStreamUsage?.totalTokens),
      streamingTotalTokens: streamingUsageDetails?.totalTokens,
      compactionTokensAfter: hasFresherReportedUsage ? undefined : compactionTokensAfter,
      inflightTokens: contextInflightTokens,
    });
  }, [
    activeModelOption?.contextWindow,
    activeModelOption?.contextWindowOverride,
    compactionOccurredAt,
    compactionTokensAfter,
    contextInflightTokens,
    effectiveReportedStreamUsage,
    latestHistoricalReportedTotalTokens,
    messageInputTokens,
    shouldPreferHistoricalContextEstimate,
    streamingUsageDetails?.totalTokens,
    visibleReportedStreamUsage?.contextBudget,
  ]);

  const sanitizedHistoricalMessages = useMemo(() => {
    const activePendingPermissionIds = new Set(
      pendingPermissions
        .filter((permission) => permission.status === 'pending' || permission.status === 'deciding')
        .map((permission) => permission.requestId),
    );
    // 待审批集合的内容签名：只有它变化才需要重算「stale 权限清理」的结果。
    const pendingKey = Array.from(activePendingPermissionIds).sort().join('\u0000');

    const visible: ChatMessage[] = [];
    for (const message of messages) {
      const output = sanitizeTranscriptMessage(message, activePendingPermissionIds, pendingKey);
      if (output !== null) {
        visible.push(output);
      }
    }

    return deduplicateOverlappingMessages(deduplicateCompactionMessages(visible));
  }, [messages, pendingPermissions]);

  const visibleMessages = useMemo(() => {
    if (
      visibleMessageCount === undefined ||
      visibleMessageCount >= sanitizedHistoricalMessages.length
    ) {
      return sanitizedHistoricalMessages;
    }
    return sanitizedHistoricalMessages.slice(-visibleMessageCount);
  }, [sanitizedHistoricalMessages, visibleMessageCount]);

  const localHiddenCount = sanitizedHistoricalMessages.length - visibleMessages.length;
  const localUserMessageCount = useMemo(
    () => sanitizedHistoricalMessages.filter((m) => m.role === 'user').length,
    [sanitizedHistoricalMessages],
  );
  const serverUnloadedTurns =
    typeof serverTotalTurnCount === 'number' && serverTotalTurnCount > localUserMessageCount
      ? serverTotalTurnCount - localUserMessageCount
      : 0;
  const hiddenMessageCount = localHiddenCount + serverUnloadedTurns;

  const historicalRenderedMessageEntries = useMemo<ChatRenderEntry[]>(() => {
    // 先检测并移除重复消息
    const seenIds = new Set<string>();
    const deduplicatedMessages = visibleMessages.filter((message) => {
      if (seenIds.has(message.id)) {
        console.warn(
          `[ChatRender] 检测到重复消息 ID: ${message.id}, role: ${message.role}, 已自动过滤`,
        );
        return false;
      }
      seenIds.add(message.id);
      return true;
    });

    // 没有 live overlay 时（例如刷新后尚未 attach、或 observe_only），历史上仍
    // 标记为 streaming 的助手消息需要继续绘制流式光标，否则用户看不到"仍在进行"。
    // 有 overlay 时由 merge 负责替换，这里不做兜底；且只对最后一条这样的消息生效，
    // 保证页面上最多只有一个光标。
    const lastStreamingHistoricalIndex = visibleStreaming
      ? -1
      : deduplicatedMessages.reduce(
          (lastIndex, message, index) =>
            message.role === 'assistant' && message.status === 'streaming' ? index : lastIndex,
          -1,
        );

    // `renderContent` 闭包捕获的全部依赖。签名不变才允许复用上一帧的 entry 对象。
    // `resolveInlinePermissionActions` 单独记录（见 `ChatRenderFrameEntryCache`）：
    // 它随待审批请求的出现 / 消失高频变化，按消息粒度精确失效即可。
    //
    // **`visibleStreaming` / `activeStreamClientRequestId` 刻意不在此列**：两者在
    // 每次提交（起流）与收流都会翻转，计入全表依赖 = 每次翻转重建整段历史 entry。
    // 它们的影响都能按消息粒度精确判定：
    // - `visibleStreaming` 只通过 `streamingMessageId` 影响 entry，下面已有逐条
    //   `streamingMessageId === message.id` 的比较；
    // - `activeStreamClientRequestId` 只影响 `turnActive`，见 `turnScopeChanged`。
    const closureDeps: readonly unknown[] = [
      buildMessageActions,
      openChildSessionInspector,
      selectedChildSessionId,
      // sessionId 被 renderContent 闭包捕获（磁盘型附件按会话取流），换会话必须失效缓存，
      // 否则会复用上一个会话的 entry、把旧会话的卡片留在新会话里。
      sessionId,
      taskToolRuntimeLookup,
    ];

    const previousCache = renderFrameCaches.historicalEntry;
    /**
     * 本轮活跃请求 id 变了吗。变了也只重建「属于旧本轮或新本轮」的消息：
     * 其余消息的 `turnActive` 前后都是 false，重建只会白重解析 Markdown。
     */
    const turnScopeChanged = previousCache?.streamTurnScope !== activeStreamClientRequestId;
    const needsTurnScopeRebuild = (message: ChatMessage): boolean =>
      turnScopeChanged &&
      (isMessageInActiveTurn(message.clientRequestId, activeStreamClientRequestId) ||
        isMessageInActiveTurn(message.clientRequestId, previousCache?.streamTurnScope ?? null));
    let canReuse =
      previousCache !== null && previousCache.closureDeps.length === closureDeps.length;
    if (canReuse && previousCache !== null) {
      for (let index = 0; index < closureDeps.length; index += 1) {
        if (previousCache.closureDeps[index] !== closureDeps[index]) {
          canReuse = false;
          break;
        }
      }
    }

    const permissionResolveChanged =
      previousCache?.permissionResolve !== resolveInlinePermissionActions;
    const streamingMessageId = deduplicatedMessages[lastStreamingHistoricalIndex]?.id;
    const entriesById = new Map<string, ChatRenderEntry>();
    let fullyReused = previousCache?.entries.length === deduplicatedMessages.length;
    const nextEntries = deduplicatedMessages.map((message, index): ChatRenderEntry => {
      const previousEntry = previousCache?.entriesById.get(message.id);
      const usageDetails = assistantUsageDetails.get(message.id);
      const isStreaming = message.id === streamingMessageId;
      // 先验证再分配，命中项不调用 actions 工厂，也不创建 renderContent 闭包。
      const reusable =
        canReuse &&
        previousEntry?.message === message &&
        previousEntry.usageDetails === usageDetails &&
        (previousCache?.streamingMessageId === message.id) === isStreaming &&
        (!permissionResolveChanged || !messageCarriesLivePermissionRequest(message)) &&
        !needsTurnScopeRebuild(message);
      const entry: ChatRenderEntry = reusable
        ? previousEntry
        : {
            message,
            actions: buildMessageActions(message),
            ...(isTranscriptCompactionMessage(message)
              ? { groupIdentityKey: `compaction:${message.id}` }
              : {}),
            renderContent: isStreaming
              ? (currentMessage: ChatMessage) =>
                  renderStreamingChatMessageContentWithOptions(currentMessage, {
                    onOpenChildSession: openChildSessionInspector,
                    resolveInlinePermissionActions,
                    selectedChildSessionId,
                    taskRuntimeLookup: taskToolRuntimeLookup,
                    // **刻意不传 `turnActive`**：`isStreaming` 已经把「这条消息正在流」
                    // 说清楚了，函数缺省 `turnActive = true`。若这里按请求 id 判定，
                    // 「刷新后 attach 前」这条路径会踩空——此时历史里仍有 `status`
                    // 为 `streaming` 的消息（走流式渲染管线、带光标），但
                    // `activeStreamClientRequestId` 是 null，`isMessageInActiveTurn`
                    // 返回 false，于是**正在增长的那条消息过程段被折叠**。
                  })
              : (currentMessage: ChatMessage) =>
                  renderChatMessageContentWithOptions(currentMessage, {
                    onOpenChildSession: openChildSessionInspector,
                    resolveInlinePermissionActions,
                    selectedChildSessionId,
                    // 磁盘型附件按会话取流；漏传会让文件卡片下载失败并让音视频降级。
                    ...(sessionId ? { sessionId } : {}),
                    taskRuntimeLookup: taskToolRuntimeLookup,
                    // 历史消息也可以是「本回合刚提交的中间轮」——按请求 id 判定，
                    // 不能用 message.status（中间轮在下一轮开始时就已 completed）。
                    turnActive: isMessageInActiveTurn(
                      currentMessage.clientRequestId,
                      activeStreamClientRequestId,
                    ),
                  }),
            usageDetails,
          };
      entriesById.set(message.id, entry);
      fullyReused = fullyReused && entry === previousCache?.entries[index];
      return entry;
    });
    const entries = fullyReused && previousCache ? previousCache.entries : nextEntries;

    writeHistoricalEntryCache(renderFrameCaches, {
      closureDeps,
      entries,
      entriesById,
      streamingMessageId,
      permissionResolve: resolveInlinePermissionActions,
      streamTurnScope: activeStreamClientRequestId,
    });

    if (import.meta.env.DEV) {
      // 会话标识取首条 entry 的 id：切会话时它必然不同（两条会话不可能共享首条
      // 消息），而同一会话内加载更早历史导致首条变化时重置基线也正好合适。
      reportEntryOrderDrift(
        entries,
        pendingPermissions,
        visibleStreaming,
        entries[0]?.message.id ?? 'empty',
      );
    }

    return entries;
  }, [
    assistantUsageDetails,
    buildMessageActions,
    openChildSessionInspector,
    renderFrameCaches,
    resolveInlinePermissionActions,
    selectedChildSessionId,
    sessionId,
    visibleMessages,
    visibleStreaming,
    taskToolRuntimeLookup,
    // `turnActive` 的两个输入都在闭包里：漏任何一个都会让「回合结束折叠」
    // 卡在旧闭包上（起流后不展开 / 收流后不折叠）。
    activeStreamClientRequestId,
  ]);

  const streamingRenderedMessageEntry = useMemo<ChatRenderEntry | null>(() => {
    if (!visibleStreaming) {
      return null;
    }

    /**
     * 这条虚拟消息**每帧**都会重建。两处收敛：
     *
     * 1. 有序 parts 可用时不再序列化 trace JSON。渲染侧对带工具 / 思考分段的消息一律
     *    走 parts-first，`content` 只是纯文本兜底；而工具输出动辄几十 KB～数 MB，
     *    逐帧 `JSON.stringify` 产生的分配与 GC 是流式卡顿的放大器（多工具并行时
     *    尤其明显）。
     * 2. `toolCallCards.map` 与 `trim()` 只做一次（原实现 content / parts 各做一遍）。
     */
    const hasOrderedParts = Boolean(streamingOrderedParts && streamingOrderedParts.length > 0);
    const hasThinking = visibleStreamThinkingBuffer.trim().length > 0;
    /**
     * legacy 回退可用的工具卡（判定口径见 `buildLegacyStreamingTracePayload`）。
     *
     * 流式期间必须为空：`toolCallCards` 是**整个请求**累积的工具
     * （`startChatRightPanelRun` 只在请求开始时清空，轮次边界不清），而流式期间
     * `hasOrderedParts === false` 的窗口只有「轮次边界刚提交、下一轮首个 delta 未到」
     * 那一帧 —— 用它兜底会把上一轮的卡片搬到新气泡位置。
     */
    const legacyToolCalls = visibleStreaming ? [] : toolCallCards;
    const legacyTracePayload = hasOrderedParts
      ? null
      : buildLegacyStreamingTracePayload({
          resolveAssistantCapabilityKind,
          toolCallCards: legacyToolCalls,
          visibleStreamBuffer,
          visibleStreamThinkingBlocks,
          visibleStreaming,
        });

    return {
      message: {
        id: activeStreamMessageId ?? '__streaming__',
        role: 'assistant',
        ...(activeStreamClientRequestId ? { clientRequestId: activeStreamClientRequestId } : {}),
        content: legacyTracePayload
          ? createAssistantTraceContent(legacyTracePayload)
          : visibleStreamBuffer,
        model: (activeModelOption?.label ?? activeModelId) || undefined,
        providerId: activeProviderId || undefined,
        createdAt: activeStreamRoundStartedAt ?? visibleStreamStartedAt ?? Date.now(),
        // 分段估算，避免每帧把两段大文本 `join` 成新字符串再 trim。
        tokenEstimate:
          estimateTokenCount(visibleStreamBuffer) +
          (hasThinking ? estimateTokenCount(visibleStreamThinkingBuffer) : 0),
        // 工具调用数同样只能算**当前轮**：`toolCallCards` 是整请求累积的，
        // 切轮瞬间用它会把上一轮的数量算到新气泡头上。
        toolCallCount: legacyToolCalls.length > 0 ? legacyToolCalls.length : undefined,
        // Prefer the wire-faithful ordered segments when ChatPage has been
        // accumulating them. This makes the live render preserve the true
        // event order (tool → text → tool, reasoning interleaved with tool
        // output, etc.) instead of the legacy reasoning → text → tool
        // flattening produced by `partsFromAssistantTrace`. The legacy
        // reorder is kept as a fallback so attach paths that haven't yet
        // populated segments still render something.
        parts: hasOrderedParts
          ? streamingOrderedParts
          : legacyTracePayload
            ? partsFromAssistantTrace(activeStreamMessageId ?? '__streaming__', legacyTracePayload)
            : undefined,
        status: 'streaming',
      },
      renderContent: (message: ChatMessage) =>
        renderStreamingChatMessageContentWithOptions(message, {
          onOpenChildSession: openChildSessionInspector,
          resolveInlinePermissionActions,
          selectedChildSessionId,
          taskRuntimeLookup: taskToolRuntimeLookup,
          // 实时气泡本身就是「回合进行中」。
          turnActive: true,
        }),
      usageDetails: streamingUsageDetails,
      // Inline "stop" pill on the active streaming bubble. We only
      // expose it when the page actually owns a stoppable handle —
      // `precise` (current page is the originating client) and
      // `best_effort` (page joined an active session and can ask
      // the gateway to interrupt). `observe_only` and `none` would
      // surface a non-functional button so they're filtered out.
      ...(onStopActiveMessage && (stopCapability === 'precise' || stopCapability === 'best_effort')
        ? {
            actions: [
              {
                id: 'stop',
                label: stoppingStream ? '⏹ 正在停止…' : '⏹ 停止生成',
                title: stoppingStream
                  ? '正在向 Gateway 发送停止请求'
                  : '停止当前的助手响应（快捷键 Esc）',
                onClick: () => {
                  if (!stoppingStream) onStopActiveMessage();
                },
              },
            ],
          }
        : {}),
    };
  }, [
    activeStreamClientRequestId,
    activeModelId,
    activeModelOption?.label,
    activeProviderId,
    activeStreamRoundStartedAt,
    openChildSessionInspector,
    onStopActiveMessage,
    resolveInlinePermissionActions,
    resolveAssistantCapabilityKind,
    selectedChildSessionId,
    stopCapability,
    stoppingStream,
    streamingUsageDetails,
    streamingOrderedParts,
    taskToolRuntimeLookup,
    toolCallCards,
    visibleStreamBuffer,
    visibleStreamStartedAt,
    visibleStreamThinkingBuffer,
    visibleStreamThinkingBlocks,
    visibleStreaming,
    activeStreamMessageId,
  ]);

  const historicalGroupedMessageEntries = useMemo<ChatRenderGroup[]>(() => {
    const cache = renderFrameCaches.historicalGroup;
    let messageGroups: ChatRenderGroup[];
    if (cache !== null && cache.decorateKey === handleCopyMessageGroup) {
      // 与流式路径同构：未变化的前缀组直接复用旧引用，只对首个差异之后的组重新装饰，
      // 让 `ChatGroupBlock` 的 memo 只作用于真正变化的分组。
      const reconciled = reconcileChatRenderGroups({
        previousEntries: cache.entries,
        previousGroups: cache.messageGroups,
        nextEntries: historicalRenderedMessageEntries,
      });
      messageGroups = [
        ...cache.messageGroups.slice(0, reconciled.reusedGroupCount),
        ...reconciled.tailGroups.map((group) =>
          decorateAssistantGroupActions(group, handleCopyMessageGroup),
        ),
      ];
    } else {
      messageGroups = groupChatRenderEntries(historicalRenderedMessageEntries).map((group) =>
        decorateAssistantGroupActions(group, handleCopyMessageGroup),
      );
    }
    writeHistoricalGroupCache(renderFrameCaches, {
      decorateKey: handleCopyMessageGroup,
      entries: historicalRenderedMessageEntries,
      messageGroups,
    });

    return mergeNoticeGroupsIntoRenderGroups({
      messageGroups,
      // 叠加层按时间混排：通知行与派工锚点段共用同一套插入算法。
      noticeGroups: [
        ...buildSubagentNoticeGroups(subagentNotices ?? []),
        ...(dispatchAnchors ?? []),
      ],
    });
  }, [
    handleCopyMessageGroup,
    historicalRenderedMessageEntries,
    renderFrameCaches,
    subagentNotices,
    dispatchAnchors,
  ]);

  const groupedMessageEntries = useMemo<ChatRenderGroup[]>(() => {
    const mergedEntries = mergeStreamingEntryIntoHistoricalEntries(
      historicalRenderedMessageEntries,
      streamingRenderedMessageEntry,
      activeStreamMessageId,
      activeStreamClientRequestId,
    );

    if (mergedEntries === historicalRenderedMessageEntries) {
      return historicalGroupedMessageEntries;
    }

    const cache = renderFrameCaches.streamingGroup;
    let messageGroups: ChatRenderGroup[];
    if (cache !== null && cache.decorateKey === handleCopyMessageGroup) {
      // 流式帧通常只有尾部 entry 变化：复用未变前缀的组对象引用，只对重算出的
      // 尾部组重新装饰，让 ChatGroupBlock 的 memo 只对尾部生效。
      const reconciled = reconcileChatRenderGroups({
        previousEntries: cache.mergedEntries,
        previousGroups: cache.messageGroups,
        nextEntries: mergedEntries,
      });
      messageGroups = [
        ...cache.messageGroups.slice(0, reconciled.reusedGroupCount),
        ...reconciled.tailGroups.map((group) =>
          decorateAssistantGroupActions(group, handleCopyMessageGroup),
        ),
      ];
    } else {
      messageGroups = groupChatRenderEntries(mergedEntries).map((group) =>
        decorateAssistantGroupActions(group, handleCopyMessageGroup),
      );
    }
    writeStreamingGroupCache(renderFrameCaches, {
      decorateKey: handleCopyMessageGroup,
      mergedEntries,
      messageGroups,
    });

    return mergeNoticeGroupsIntoRenderGroups({
      messageGroups,
      noticeGroups: [
        ...buildSubagentNoticeGroups(subagentNotices ?? []),
        ...(dispatchAnchors ?? []),
      ],
    });
  }, [
    activeStreamClientRequestId,
    activeStreamMessageId,
    handleCopyMessageGroup,
    historicalGroupedMessageEntries,
    historicalRenderedMessageEntries,
    renderFrameCaches,
    streamingRenderedMessageEntry,
    subagentNotices,
    dispatchAnchors,
  ]);

  const firstVisibleMessageId = useMemo(() => {
    return visibleMessages.length > 0 ? (visibleMessages[0]?.id ?? null) : null;
  }, [visibleMessages]);

  return {
    assistantUsageDetails,
    messageInputTokens,
    streamingOutputTokens,
    effectiveReportedStreamUsage,
    streamingUsageDetails,
    contextUsageSnapshot,
    effectiveContextMessageCount: effectiveContextMessages.length,
    sanitizedHistoricalMessages,
    hiddenMessageCount,
    firstVisibleMessageId,
    historicalRenderedMessageEntries,
    streamingRenderedMessageEntry,
    historicalGroupedMessageEntries,
    groupedMessageEntries,
  };
}
