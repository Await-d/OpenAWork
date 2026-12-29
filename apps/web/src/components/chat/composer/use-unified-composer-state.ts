import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { AttachmentItem } from '@openAwork/shared-ui';
import type { CommandDescriptor } from '@openAwork/shared';
import { useComposerCallbacks } from '../../../pages/chat-page/conversation/composer/use-composer-callbacks.js';
import { useComposerMenuItems } from '../../../pages/chat-page/conversation/composer/use-composer-menu-items.js';
import { useComposerQueue } from '../../../pages/chat-page/conversation/composer/use-composer-queue.js';
import { useComposerInputHistory } from './use-composer-input-history.js';
import { useComposerInputHistoryStore } from '../../../stores/chat/composer-input-history.js';

import { buildQueuedComposerScopeKey } from '../../../pages/chat-page/conversation/render/chat-page-utils.js';
import {
  createQueuedComposerPreview,
  hydrateQueuedComposerMessage,
  type PersistedQueuedComposerMessage,
  type QueuedComposerMessage,
  toPersistedQueuedComposerMessage,
} from '../../../pages/chat-page/conversation/composer/queued-composer-state.js';
import {
  deleteQueuedComposerFiles,
  persistQueuedComposerFiles,
  restoreQueuedComposerFiles,
} from '../../../pages/chat-page/conversation/composer/queued-composer-file-store.js';
import { useComposerQueueBackend } from '../../../pages/chat-page/conversation/composer/use-composer-queue-backend.js';
import type {
  ComposerQueueBatchClaim,
  ComposerQueueClaimResult,
  SSHConnectionEntry,
} from '@openAwork/web-client';
import { toast } from '../../common/feedback/ToastNotification.js';
import { bindSshReferenceToSession } from '../../../pages/chat-page/conversation/composer/ssh-connection-binding.js';
import {
  onQueuedMessageSendRejected,
  onQueuedMessageSteeringApplied,
} from '../../../utils/chat/composer-queue-events.js';
import type {
  ComposerMenuState,
  WorkspaceFileMentionItem,
} from '../../conversation-runtime/messages/support.js';
import {
  buildComposerSlashTokenEntries,
  expandComposerSlashTokens,
  sanitizeComposerPlainText,
} from '../../conversation-runtime/messages/support.js';
import { DEFAULT_IMAGE_GENERATION_SIZE, IMAGE_GENERATION_COUNT_RANGE } from '@openAwork/shared';
import type { ImageGenerationPartialImage } from '@openAwork/web-client';
import { useMentionFileSearch } from './use-mention-file-search.js';
import type { MentionFileSearchFn } from './use-mention-file-search.js';
import { useChatQueueStore } from '../../../stores/chat/chat-queue.js';
import { logger } from '../../../utils/log/logger.js';
import type { ChatSettingsProvider } from '../../../utils/chat/chat-session-defaults.js';
import type { SavedChatImageDefaults } from '../../../utils/chat/chat-session-defaults.js';
import type { DialogueMode } from '../../../utils/chat/dialogue-mode.js';
import type { UnifiedComposerFeatures, UnifiedComposerSubmitPayload } from './UnifiedComposer.js';
import type { ImageEditReferenceArtifact } from '../../../pages/chat-page/conversation/render/image-edit-reference-artifacts.js';
import type { ComposerWorkspaceCatalog } from '../../../hooks/chat/useComposerWorkspaceCatalog.js';
import { useMessageLimits } from '../../../hooks/use-message-limits.js';

/**
 * 共享的空队列常量：内存队列在"不属于当前 scope"时必须复用同一引用，
 * 否则每次 render 产生的全新空数组会让 flush / 持久化 effect 空转。
 */
const EMPTY_QUEUED_COMPOSER_MESSAGES: QueuedComposerMessage[] = [];

/**
 * flush 失败（claim 没问成 / 发送失败）后的退避起点与上限。
 *
 * 为什么必须退避：flush 失败会 requeue，而 requeue 改的是 `queuedComposerMessages`——
 * 正是 flush effect 的依赖。没有退避，effect 会在每次重渲染后立刻重试，形成紧密循环
 * （实测同一测试内可打出数千次 onSubmit）。首次 2s 让用户几乎无感，连续失败按 2 的幂
 * 增长并封顶 30s，避免长时间故障时仍持续打请求。
 */
const QUEUE_FLUSH_BACKOFF_BASE_MS = 2_000;
const QUEUE_FLUSH_BACKOFF_MAX_MS = 30_000;

/**
 * 未注入 {@link SavedChatImageDefaults} 时的兜底值。
 * 之前这里是用 `as` 断言硬压过去的对象，新增字段不会同步补齐，
 * 控件会读到 `undefined`（下拉框看起来「什么都没选」）——改成完整字面量。
 */
const FALLBACK_IMAGE_GENERATION_DEFAULTS: SavedChatImageDefaults = {
  providerId: '',
  modelId: '',
  size: DEFAULT_IMAGE_GENERATION_SIZE,
  quality: 'medium',
  outputFormat: 'png',
  background: 'auto',
  moderation: 'auto',
  count: IMAGE_GENERATION_COUNT_RANGE.min,
  maskArtifactId: null,
};

/** 第 `attempt` 次连续失败应等待多久（attempt 从 1 起）：2s → 4s → 8s → … → 30s。 */
function computeQueueFlushBackoffMs(attempt: number): number {
  const exponent = Math.max(0, attempt - 1);
  return Math.min(QUEUE_FLUSH_BACKOFF_MAX_MS, QUEUE_FLUSH_BACKOFF_BASE_MS * 2 ** exponent);
}

/**
 * 内存待发队列始终携带它所属的 scope，避免切换会话时与 `queuedComposerScope`
 * 脱节——否则旧会话的队列会在异步水合完成前被 flush 到新会话或写入新 scope。
 */
interface QueuedComposerState {
  scope: string | null;
  items: QueuedComposerMessage[];
}

export interface UseUnifiedComposerStateOptions {
  sessionId: string | null;
  gatewayUrl: string;
  token: string | null;
  currentUserEmail: string;
  streaming: boolean;
  stoppingStream: boolean;
  canStopSession: boolean;
  stopCapability: 'none' | 'precise' | 'best_effort' | 'observe_only';
  sessionBusyState: 'running' | 'paused' | null;
  providers: ChatSettingsProvider[];
  activeProviderId: string;
  activeModelId: string;
  dialogueMode: DialogueMode;
  manualAgentId: string;
  webSearchEnabled: boolean;
  thinkingEnabled: boolean;
  features: Required<UnifiedComposerFeatures>;
  imageGenerationPreview?: ImageGenerationPartialImage | null;
  imageReferenceArtifacts: ImageEditReferenceArtifact[];
  selectedImageReferenceArtifactId: string | null;
  onSubmit: (payload: UnifiedComposerSubmitPayload) => boolean | void | Promise<boolean | void>;
  onStop: () => void | Promise<void>;
  stopActiveMessage: () => void;

  imageGenerationMode?: boolean;
  hasConfiguredImageModel?: boolean;
  imageGenerationBusy?: boolean;
  imageGenerationDefaults?: SavedChatImageDefaults;
  imageModelLabel?: string;
  imagePluginEnabled?: boolean;
  toggleImageGenerationMode?: () => void;
  updateImageGenerationDefaults?: (defaults: Partial<SavedChatImageDefaults>) => void;

  composerWorkspaceCatalog?: ComposerWorkspaceCatalog;
  composerCommandDescriptors?: CommandDescriptor[];

  agentOptions?: Array<{ id: string; label: string }>;
  effectiveAgentId?: string;
  defaultAgentLabel?: string;

  input: string;
  setInput: React.Dispatch<React.SetStateAction<string>>;
  attachmentItems: AttachmentItem[];
  setAttachmentItems: React.Dispatch<React.SetStateAction<AttachmentItem[]>>;
  workspaceFileItems: WorkspaceFileMentionItem[];
  setWorkspaceFileItems: React.Dispatch<React.SetStateAction<WorkspaceFileMentionItem[]>>;
  searchMentionFiles?: MentionFileSearchFn;
  composerMenu: ComposerMenuState;
  setComposerMenu: React.Dispatch<React.SetStateAction<ComposerMenuState>>;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
}

/**
 * 队列附件「同步到网关」的统一包装：try → finally 收尾（**无 catch**：全程静默降级，
 * 任何一步失败都只意味着「这条消息不跨端」，本端自动发送不受影响）。
 *
 * 必须留在模块级：React Compiler 1.0.0 不支持「无 catch 的 try」与 finally 子句，本 hook
 * 这处 try 会让整个 hook 脱靶（实测）。语义逐字照搬。
 */
async function runQueuedAttachmentSyncOnce(ctx: {
  onFinally: () => void;
  run: () => Promise<void>;
}): Promise<void> {
  try {
    await ctx.run();
  } finally {
    ctx.onFinally();
  }
}

/**
 * 认领待发队列条目的发送权（网关侧单飞锁）。
 *
 * 返回 `null` 表示「没问成」（网关不可达）——调用方保留本地条目并退避重试。
 * 必须留在模块级：try 内的 `??` / 数组链式调用都是值块，会让编译器报
 * "Support value blocks … within a try/catch statement" 并放弃优化整个 hook（实测）。
 */
async function claimQueuedMessageOnBackend(ctx: {
  /** 队列 hook 的 `claimMany`（逐方法解构出来的稳定引用）。 */
  claimMany: (itemIds: readonly string[]) => Promise<ComposerQueueBatchClaim[]>;
  queue: readonly QueuedComposerMessage[];
  messageId: string;
}): Promise<ComposerQueueBatchClaim | ComposerQueueClaimResult | null> {
  try {
    const batchItemIds = ctx.queue.slice(0, 8).map((item) => item.id);
    const claimResults = await ctx.claimMany(batchItemIds);
    return (
      claimResults.find((result) => result.itemId === ctx.messageId) ?? {
        claimed: false,
        reason: 'held_by_other',
      }
    );
  } catch (error) {
    // 没问成（网关不可达）：状态未知，**保留**本地条目并退避重试。
    // 若在这里移除，消息会静默消失；硬发则可能出现重复——都不接受。
    logger.warn('待发队列发送权认领失败，稍后重试', error);
    return null;
  }
}

export function useUnifiedComposerState(opts: UseUnifiedComposerStateOptions) {
  const {
    sessionId,
    gatewayUrl,
    token,
    currentUserEmail,
    streaming,
    stoppingStream,
    canStopSession,
    stopCapability,
    sessionBusyState,
    providers,
    activeProviderId,
    activeModelId,
    dialogueMode,
    manualAgentId,
    webSearchEnabled,
    thinkingEnabled,
    features,
    imageReferenceArtifacts,
    selectedImageReferenceArtifactId,
    onSubmit,
    stopActiveMessage,

    imageGenerationMode = false,
    hasConfiguredImageModel = false,
    imageGenerationBusy = false,
    imageGenerationDefaults = FALLBACK_IMAGE_GENERATION_DEFAULTS,
    imageModelLabel = '',
    imagePluginEnabled = false,
    toggleImageGenerationMode: toggleImageGenerationModeProp,
    updateImageGenerationDefaults: updateImageGenerationDefaultsProp,

    composerWorkspaceCatalog = {
      agents: [],
      agentTools: [],
      installedSkills: [],
      mcpServers: [],
    } as ComposerWorkspaceCatalog,
    composerCommandDescriptors = [],

    agentOptions = [],
    effectiveAgentId = '',
    defaultAgentLabel = '',

    input,
    setInput,
    attachmentItems,
    setAttachmentItems,
    workspaceFileItems,
    setWorkspaceFileItems,
    searchMentionFiles,
    composerMenu,
    setComposerMenu,
    textareaRef,
  } = opts;

  // ─── Composer-local state (truly internal) ────────────────────────────────
  const [attachedFiles, setAttachedFiles] = useState<File[]>([]);
  const [showVoice, setShowVoice] = useState(false);
  const [showModelPicker, setShowModelPicker] = useState(false);
  const [showModelSettings, setShowModelSettings] = useState(false);
  const [queuedComposerState, setQueuedComposerState] = useState<QueuedComposerState>({
    scope: null,
    items: EMPTY_QUEUED_COMPOSER_MESSAGES,
  });
  const [streamError, setStreamError] = useState<string | null>(null);
  const { maxChars: messageMaxChars, hardMaxChars: messageHardMaxChars } = useMessageLimits(
    gatewayUrl,
    token,
    currentUserEmail,
  );

  // ─── Refs ─────────────────────────────────────────────────────────────────
  const fileInputRef = useRef<HTMLInputElement>(null);
  const modelPickerBtnRef = useRef<HTMLButtonElement>(null);
  const modelSettingsBtnRef = useRef<HTMLButtonElement>(null);
  const queueFlushInFlightScopesRef = useRef<Set<string>>(new Set());
  const queueFlushRetryTimerRef = useRef<number | null>(null);
  const [queueFlushRetryNonce, setQueueFlushRetryNonce] = useState(0);
  /** 连续 flush 失败次数，用于计算退避；成功一次即清零。 */
  const queueFlushFailureCountRef = useRef(0);
  /** 退避计数所属的 scope；切会话时据此重置，避免旧会话的失败拖慢新会话。 */
  const queueFlushBackoffScopeRef = useRef<string | null>(null);
  const queueHydratingRef = useRef(false);
  const queueDeletedWhileHydratingRef = useRef<Set<string>>(new Set());

  // ─── Fallback callbacks for optional props ────────────────────────────────
  const toggleImageGenerationMode: () => void = toggleImageGenerationModeProp ?? (() => undefined);
  const updateImageGenerationDefaults: (defaults: Partial<SavedChatImageDefaults>) => void =
    updateImageGenerationDefaultsProp ?? (() => undefined);

  // ─── Derived values ───────────────────────────────────────────────────────
  const queuedComposerScope = useMemo(() => {
    if (!sessionId) return null;
    return buildQueuedComposerScopeKey(currentUserEmail, sessionId);
  }, [sessionId, currentUserEmail]);
  const queuedComposerScopeRef = useRef<string | null>(queuedComposerScope);
  useLayoutEffect(() => {
    queuedComposerScopeRef.current = queuedComposerScope;
  }, [queuedComposerScope]);
  const queueInScope = queuedComposerState.scope === queuedComposerScope;
  const queuedComposerMessages = queueInScope
    ? queuedComposerState.items
    : EMPTY_QUEUED_COMPOSER_MESSAGES;
  const setQueuedComposerMessages = useCallback<
    React.Dispatch<React.SetStateAction<QueuedComposerMessage[]>>
  >(
    (value) => {
      setQueuedComposerState((previous) => {
        const base =
          previous.scope === queuedComposerScope ? previous.items : EMPTY_QUEUED_COMPOSER_MESSAGES;
        return {
          scope: queuedComposerScope,
          items: typeof value === 'function' ? value(base) : value,
        };
      });
    },
    [queuedComposerScope],
  );
  const inputHistoryIdentity = useMemo(() => {
    if (!token) return null;
    const normalizedEmail = currentUserEmail.trim().toLowerCase();
    if (normalizedEmail.length === 0) return null;
    const normalizedGatewayUrl = gatewayUrl.trim().toLowerCase();
    return `${normalizedGatewayUrl}::${normalizedEmail}`;
  }, [currentUserEmail, gatewayUrl, token]);
  const pendingInputHistoryScope = useMemo(() => {
    if (!inputHistoryIdentity) return null;
    return `${inputHistoryIdentity}::pending`;
  }, [inputHistoryIdentity]);
  const inputHistoryScope = useMemo(() => {
    if (!inputHistoryIdentity) return null;
    return sessionId ? `${inputHistoryIdentity}::session:${sessionId}` : pendingInputHistoryScope;
  }, [inputHistoryIdentity, pendingInputHistoryScope, sessionId]);
  const {
    isBrowsingInputHistory,
    navigateInputHistory,
    exitInputHistoryBrowsing,
    restoreInputFromHistory,
    recordSubmittedInputHistory,
    persistHistoryEntries,
  } = useComposerInputHistory({
    input,
    setInput,
    historyScope: inputHistoryScope,
    textareaRef,
    persistence: { gatewayUrl, sessionId, token },
  });
  const moveInputHistoryEntries = useComposerInputHistoryStore((state) => state.moveEntries);
  const pendingInputHistoryEntryCount = useComposerInputHistoryStore(
    useCallback(
      (state) =>
        pendingInputHistoryScope
          ? (state.historyByScope[pendingInputHistoryScope]?.length ?? 0)
          : 0,
      [pendingInputHistoryScope],
    ),
  );

  // ─── Queue hook ───────────────────────────────────────────────────────────
  /**
   * 跨端队列变更的「重读触发器」。
   *
   * 收到另一端的队列广播时只做一件事：把 nonce +1，让下面的水合 effect 重跑。
   *
   * **不要**把广播里带回的 `items` 直接落地（`items.map(hydrateQueuedComposerMessage)`）：
   * 那份数据只有附件元数据（`artifactId`），没有 Blob。而本文件的 `attachLocalFiles`
   * 才负责两级附件恢复（IndexedDB → 网关副本 → 标记需重选）与 `backfillQueuedAttachmentRefs`
   * 自愈；绕开它直接用元数据覆盖，会把「已恢复的附件」退回「需重新选择文件」。
   *
   * 代价是这次重读会多一次 `GET /composer-queue`（hook 自己已经读过一次用来发广播）。
   * 队列读只返回条目元数据，代价远小于重写一遍附件恢复。
   */
  const [queueResyncNonce, setQueueResyncNonce] = useState(0);

  // 逐方法解构而非直接用对象：`useComposerQueueBackend` 返回的是字面量对象，每次渲染
  // 都是新引用，直接把它放进 useEffect 依赖会让水合 / 同步逻辑每帧重跑。各方法内部
  // 已是稳定引用（依赖收敛到 gatewayUrl）。
  const {
    claimMany: claimQueueItemsOnBackend,
    discardQueuedAttachmentArtifacts,
    downloadQueuedAttachments,
    enqueue: enqueueOnBackend,
    hydrate: hydrateQueueFromBackend,
    releaseClaim: releaseQueueClaimOnBackend,
    remove: removeQueueItemFromBackend,
    reorder: reorderQueueItemsOnBackend,
    setDeliveryMode: setQueueDeliveryModeOnBackend,
    updateQueuedAttachments: updateQueuedAttachmentsOnBackend,
    uploadQueuedAttachments,
  } = useComposerQueueBackend({
    gatewayUrl,
    sessionId,
    token,
    // 只当作「脏信号」：真正的重读与落地交给下面的水合 effect（见 nonce 的注释）。
    onRemoteQueueChanged: () => {
      setQueueResyncNonce((nonce) => nonce + 1);
    },
  });
  const {
    appendFiles,
    handleFileChange,
    removeAttachment,
    clearComposerDraft,
    enqueueComposerMessage: enqueueComposerMessageDirect,
    removeQueuedComposerMessage: removeQueuedComposerMessageDirect,
    restoreQueuedComposerMessage: restoreQueuedComposerMessageDirect,
  } = useComposerQueue({
    input,
    setInput,
    attachedFiles,
    setAttachedFiles,
    attachmentItems,
    setAttachmentItems,
    queuedComposerMessages,
    setQueuedComposerMessages,
    queuedComposerScope,
    queuedComposerScopeRef,
    queueHydratingRef,
    queueDeletedWhileHydratingRef,
    setComposerMenu,
    setStreamError,
    textareaRef,
    fileInputRef,
  });
  const composerDraftRevisionRef = useRef(0);
  useLayoutEffect(() => {
    composerDraftRevisionRef.current += 1;
  }, [attachmentItems, attachedFiles, input]);
  /**
   * 当前附件数量的实时快照。
   *
   * 入队回滚时需要判断「输入框此刻是否已被用户填了新附件」——callback 闭包里的
   * `attachmentItems` 是创建时的快照，覆盖不了 await 期间发生的选择，故走 ref。
   */
  const liveAttachmentCountRef = useRef(attachmentItems.length);
  // 渲染期直接写 ref 会被编译器判为 "Cannot update ref during render" 并放弃优化整个 hook，
  // 故与上面的 `queuedComposerScopeRef` 一致改走 useLayoutEffect 同步；读取点全在事件 /
  // 异步回调（入队回滚）里，晚于提交，拿到的仍是最新值。
  useLayoutEffect(() => {
    liveAttachmentCountRef.current = attachmentItems.length;
  }, [attachmentItems.length]);

  /**
   * 正在上传跨端副本的条目 id。
   *
   * 同一条目可能被两处同时触发上传：入队后的补传，以及水合时的补齐
   * （`backfillQueuedAttachmentRefs`）。两次并发上传会各自产出一份副本并互相覆盖
   * `attachmentItems`——后写入的赢，先完成的那份从此无人引用，成为不会被回收的孤儿，
   * 流量与磁盘都白付。按条目 id 串行化，后到者直接放弃（前者的结果同样会回填）。
   */
  const queuedAttachmentUploadsRef = useRef<Set<string>>(new Set());

  /**
   * 入队落库成功后，把附件跨端副本补传到网关并回填条目。
   *
   * 与入队**解耦**是刻意的：Enter 即入队（本地 + 服务端记录）不能被大附件上传的
   * 网络耗时拖慢；上传完成前换端只是暂时看到「需重新选择附件」，完成后自动补齐。
   * 任何一步失败都只意味着「这条消息不跨端」，本端自动发送不受影响，故全程静默降级。
   */
  const syncQueuedAttachmentsToGateway = useCallback(
    async (item: QueuedComposerMessage, scope: string): Promise<void> => {
      if (queuedAttachmentUploadsRef.current.has(item.id)) {
        return;
      }
      queuedAttachmentUploadsRef.current.add(item.id);
      // try/finally 下沉到模块级 `runQueuedAttachmentSyncOnce`（见其注释）。
      await runQueuedAttachmentSyncOnce({
        onFinally: () => {
          queuedAttachmentUploadsRef.current.delete(item.id);
        },
        run: async () => {
          const uploadedItems = await uploadQueuedAttachments({
            attachmentItems: item.attachmentItems,
            files: item.files,
          });
          if (!uploadedItems) {
            return;
          }
          const outcome = await updateQueuedAttachmentsOnBackend(item.id, {
            attachmentItems: uploadedItems,
            // 副本已就绪，两个「需重新选择」的成因此其消失：本地写入失败与无跨端副本。
            requiresAttachmentRebind: false,
          });
          if (outcome === 'missing') {
            // 上传期间条目已被消费 / 移出（例如会话恰好空闲、flush 已经把它发走）：刚上传
            // 的副本没有消费者，就地回收，避免留下孤儿磁盘文件。
            await discardQueuedAttachmentArtifacts(
              uploadedItems.flatMap((entry) => (entry.artifactId ? [entry.artifactId] : [])),
            );
            return;
          }
          if (outcome !== 'updated') {
            return;
          }
          // 只有回填确实成功才更新内存条目：否则本端展示的 attachmentItems 会领先于
          // 服务端，一旦此刻刷新，服务端仍是「无副本」，本端却以为跨端可用。
          if (queuedComposerScopeRef.current !== scope) {
            return;
          }
          setQueuedComposerMessages((previous) =>
            previous.map((entry) =>
              entry.id === item.id
                ? { ...entry, attachmentItems: uploadedItems, requiresAttachmentRebind: false }
                : entry,
            ),
          );
        },
      });
    },
    [
      discardQueuedAttachmentArtifacts,
      setQueuedComposerMessages,
      updateQueuedAttachmentsOnBackend,
      uploadQueuedAttachments,
    ],
  );

  /**
   * 水合时补齐「有本地文件但完全没有跨端副本」的条目。
   *
   * 覆盖两种断链：入队时上传失败（网关抖动 / 超限），以及上传进行中被刷新打断。
   * 只处理「全无 `artifactId`」的条目——部分缺失不会由本实现产生，而按条重传会
   * 覆盖已有引用，把旧副本变成无人回收的孤儿。顺序执行避免多条目并发打满网关。
   */
  const backfillQueuedAttachmentRefs = useCallback(
    async (items: QueuedComposerMessage[]): Promise<void> => {
      const scope = queuedComposerScopeRef.current;
      if (!scope) {
        return;
      }
      for (const item of items) {
        const hasLocalFiles = item.files.length > 0;
        const missingAllRefs =
          item.attachmentItems.length > 0 &&
          item.attachmentItems.every((attachment) => !attachment.artifactId);
        if (!hasLocalFiles || !missingAllRefs) {
          continue;
        }
        await syncQueuedAttachmentsToGateway(item, scope);
      }
    },
    [syncQueuedAttachmentsToGateway],
  );

  const enqueueComposerMessage = useCallback(
    async (overrideText?: string): Promise<boolean> => {
      const queuedText = sanitizeComposerPlainText(overrideText ?? input).trim();
      if ((overrideText ?? input).length > messageHardMaxChars) return false;
      const queuedItem = await enqueueComposerMessageDirect(overrideText);
      if (!queuedItem) {
        return false;
      }
      recordSubmittedInputHistory(queuedText);

      // 入队即落库——这是「刷新 / 换端不丢」的唯一保证点。写入失败必须回滚：
      // 否则用户看到「已排队」，一刷新就没了，而文本已被 clearComposerDraft 清空。
      const persisted = await enqueueOnBackend({
        attachmentItems: queuedItem.attachmentItems,
        deliveryMode: queuedItem.deliveryMode,
        enqueuedAt: Date.now(),
        id: queuedItem.id,
        requiresAttachmentRebind: queuedItem.requiresAttachmentRebind,
        text: queuedItem.text,
      });
      if (persisted) {
        // 附件跨端副本在后台补传；入队响应不等它。
        if (queuedItem.files.length > 0 && queuedComposerScope) {
          void syncQueuedAttachmentsToGateway(queuedItem, queuedComposerScope);
        }
        return true;
      }

      setQueuedComposerMessages((previous) => previous.filter((item) => item.id !== queuedItem.id));
      // 把文本还回输入框而不是静默丢弃：用户可以立即重试，或改用其它发送方式。
      setInput((previous) =>
        previous.trim().length > 0 ? `${queuedItem.text}\n\n${previous}` : queuedItem.text,
      );
      // 附件同样要还回去——clearComposerDraft 已经把它们清空，不回填就等于连带丢了文件。
      // 仅在输入框此刻确实没有新附件时回填，避免覆盖用户在 await 期间新选的文件。
      if (queuedItem.files.length > 0 && liveAttachmentCountRef.current === 0) {
        setAttachedFiles(queuedItem.files);
        setAttachmentItems(queuedItem.attachmentItems);
      }
      // 条目已从队列移除，IndexedDB 里那份附件记录不再有人引用，顺手清掉避免残留。
      if (queuedComposerScope) {
        void deleteQueuedComposerFiles({
          queueId: queuedItem.id,
          scope: queuedComposerScope,
        });
      }
      setStreamError('待发队列同步到网关失败，消息已退回输入框，请重试。');
      return false;
    },
    [
      enqueueComposerMessageDirect,
      enqueueOnBackend,
      input,
      queuedComposerScope,
      messageHardMaxChars,
      recordSubmittedInputHistory,
      setAttachedFiles,
      setAttachmentItems,
      setInput,
      setQueuedComposerMessages,
      setStreamError,
      syncQueuedAttachmentsToGateway,
    ],
  );

  // 移出队列 / 恢复到输入框都要同步删掉网关记录，否则下次水合会把用户已经
  // 主动丢弃的条目复活回来。两处都是本地优先：网关删除失败只记日志，不阻塞 UI。
  const removeQueuedComposerMessage = useCallback(
    (messageId: string) => {
      removeQueuedComposerMessageDirect(messageId);
      void removeQueueItemFromBackend(messageId);
    },
    [removeQueuedComposerMessageDirect, removeQueueItemFromBackend],
  );

  const restoreQueuedComposerMessage = useCallback(
    (messageId: string) => {
      restoreQueuedComposerMessageDirect(messageId);
      void removeQueueItemFromBackend(messageId);
    },
    [restoreQueuedComposerMessageDirect, removeQueueItemFromBackend],
  );

  /**
   * 按 id 顺序重排本地队列（乐观更新与失败回滚共用）。
   *
   * 传 id 顺序而不是「新数组」：并发场景下（水合、跨端广播、附件回填同时在改 items）
   * 调用方手里的数组可能是旧快照，按 id 重排只改先后次序、不会把条目内容写回旧值。
   * 名单之外的条目（水合刚追加 / 另一端刚入队）一律保留在队尾，绝不因为一次「上移」丢掉。
   */
  const applyQueuedOrder = useCallback(
    (orderedIds: readonly string[]) => {
      setQueuedComposerMessages((previous) => {
        const byId = new Map(previous.map((item) => [item.id, item]));
        const known = new Set(orderedIds);
        const reordered = orderedIds.flatMap((id) => {
          const item = byId.get(id);
          return item ? [item] : [];
        });
        const next = [...reordered, ...previous.filter((item) => !known.has(item.id))];
        const unchanged =
          next.length === previous.length && next.every((item, index) => item === previous[index]);
        // 顺序真没变就返回原引用：上移 / 下移发生在队首队尾时会走到这里，
        // 白重建数组只会让整列白重渲染一次。
        return unchanged ? previous : next;
      });
    },
    [setQueuedComposerMessages],
  );

  /**
   * 上移 / 下移一条待发消息。
   *
   * 本地先重排（点一下必须立刻动，不能等一次往返），随后把**整队顺序**同步给网关：
   * 服务端是顺序的真相源，另一端与网关自己的自动续跑都按它决定先发哪一条。
   * 三态收敛见 `ComposerQueueBackend.reorder`：`stale` 触发一次重新水合（用服务端顺序
   * 覆盖，不重试），`failed` 回滚到调整前的顺序并提示。
   */
  const moveQueuedMessage = useCallback(
    (messageId: string, direction: 'down' | 'up') => {
      const currentIds = queuedComposerMessages.map((item) => item.id);
      const fromIndex = currentIds.indexOf(messageId);
      if (fromIndex < 0) {
        return;
      }
      const toIndex = direction === 'up' ? fromIndex - 1 : fromIndex + 1;
      if (toIndex < 0 || toIndex >= currentIds.length) {
        return;
      }
      const nextIds = [...currentIds];
      const movedId = nextIds[fromIndex];
      const displacedId = nextIds[toIndex];
      if (movedId === undefined || displacedId === undefined) {
        return;
      }
      nextIds[fromIndex] = displacedId;
      nextIds[toIndex] = movedId;

      applyQueuedOrder(nextIds);
      void reorderQueueItemsOnBackend(nextIds).then((outcome) => {
        if (outcome === 'updated') {
          return;
        }
        if (outcome === 'stale') {
          // 本地是过期快照：交给水合 effect 用服务端顺序覆盖。
          setQueueResyncNonce((nonce) => nonce + 1);
          return;
        }
        applyQueuedOrder(currentIds);
        setStreamError('队列顺序没能同步到网关，已恢复原顺序，请稍后重试。');
      });
    },
    [applyQueuedOrder, queuedComposerMessages, reorderQueueItemsOnBackend, setStreamError],
  );

  /**
   * 「立刻发送」：把一条待发消息切成 `steering`，交给网关处理。
   *
   * 会话正在跑时，网关在本回合的**下一个工具调用边界**把它插进对话历史，模型在同一
   * 回合内就能读到；会话空闲时网关直接起一轮。两种情况下客户端都**不发送**这条消息
   * ——发送权在网关手里，客户端再去 claim + send 只会与网关抢同一条条目（结果要么发
   * 两次、要么一次都发不出）。这里只调网关 + 按结论收敛本地展示。
   *
   * 三态处理（对应 backend `setDeliveryMode`）：
   * - `updated`：本地条目改成 steering，面板显示「下一步发送」；
   * - `missing`：网关侧已不在队列（刚被插进对话 / 别处移出）→ 本地同步删掉；
   * - `failed`：**什么都不改**并报错。乐观改成 steering 会给出「已经在插队」的假象，
   *   而网关根本没收到。
   */
  const requestQueuedMessageSteering = useCallback(
    async (messageId: string) => {
      const outcome = await setQueueDeliveryModeOnBackend(messageId, 'steering');
      if (outcome === 'failed') {
        setStreamError('「立刻发送」没能同步到网关，消息仍在待发队列里，请稍后重试。');
        return;
      }
      if (outcome === 'missing') {
        setQueuedComposerMessages((previous) => previous.filter((item) => item.id !== messageId));
        return;
      }
      setQueuedComposerMessages((previous) =>
        previous.map((item) =>
          item.id === messageId ? { ...item, deliveryMode: 'steering' } : item,
        ),
      );
    },
    [setQueueDeliveryModeOnBackend, setQueuedComposerMessages, setStreamError],
  );

  useEffect(() => {
    if (
      !pendingInputHistoryScope ||
      !sessionId ||
      !inputHistoryScope ||
      pendingInputHistoryEntryCount === 0
    ) {
      return;
    }

    const movedEntries = moveInputHistoryEntries(pendingInputHistoryScope, inputHistoryScope);
    // 迁移只改内存 scope 不足以持久化：pending 期间的历史必须随会话创建写入网关。
    persistHistoryEntries(movedEntries);
  }, [
    inputHistoryScope,
    moveInputHistoryEntries,
    pendingInputHistoryEntryCount,
    pendingInputHistoryScope,
    persistHistoryEntries,
    sessionId,
  ]);

  // ─── Menu items hook ──────────────────────────────────────────────────────
  /**
   * `@ssh:` 选中具体连接后把当前会话真正绑到该 SSH 连接（草稿态记入待创建
   * metadata），后续消息里的 bash / 文件工具才会在远端执行；运行中的会话
   * 不允许切换，避免影响在途回合。
   */
  const handleSelectSshConnection = useCallback(
    async (connection: SSHConnectionEntry) => {
      if (!token) {
        toast('请先登录后再引用 SSH 连接', 'warning');
        return;
      }
      if (sessionId && (streaming || sessionBusyState !== null)) {
        toast('当前会话正在运行，暂不能切换 SSH 连接，请稍后重试', 'warning');
        return;
      }
      try {
        const result = await bindSshReferenceToSession({
          gatewayUrl,
          token,
          sessionId,
          connection,
        });
        if (result.kind === 'draft') {
          toast(
            result.connected
              ? `已选择 SSH 连接「${result.label}」，发送消息将在该主机执行`
              : `已选择 SSH 连接「${result.label}」（当前未连接，请先在设置中连接）`,
            result.connected ? 'success' : 'warning',
          );
          return;
        }
        toast(
          result.connected
            ? `已绑定 SSH 连接「${result.label}」，后续消息将在该主机执行`
            : `已绑定 SSH 连接「${result.label}」（当前未连接，请先在设置中连接）`,
          result.connected ? 'success' : 'warning',
        );
      } catch (error: unknown) {
        toast(error instanceof Error ? error.message : '绑定 SSH 连接失败', 'error');
      }
    },
    [gatewayUrl, sessionBusyState, sessionId, streaming, token],
  );

  const mentionSearchState = useMentionFileSearch({
    enabled: composerMenu?.type === 'mention',
    query: composerMenu?.type === 'mention' ? composerMenu.query : null,
    search: searchMentionFiles,
  });
  const { slashCommandItems, slashCommandCatalog, mentionItems } = useComposerMenuItems({
    composerMenu,
    composerCommandDescriptors,
    composerWorkspaceCatalog,
    mentionSearch: mentionSearchState.result,
    onSelectSshConnection: handleSelectSshConnection,
  });
  /**
   * 输入框里展示的是 `/git-master` 这类 token；发送给模型前按目录展开成
   * `使用技能「git-master」：`，保持模型收到的语义与旧版逐字一致。
   */
  const slashTokenEntries = useMemo(
    () => (features.slashCommands ? buildComposerSlashTokenEntries(slashCommandCatalog) : []),
    [features.slashCommands, slashCommandCatalog],
  );
  const slashHighlightTokens = useMemo(
    () => slashTokenEntries.map((entry) => entry.token),
    [slashTokenEntries],
  );

  // ─── Send handler (constructs payload and delegates to parent) ────────────
  /**
   * 「已提交、但还没进入流式」的窗口期。
   *
   * `onSubmit` 要等会话创建（新建会话时是一次网关往返）与附件上传都完成才 resolve；
   * 这期间 `streaming` 仍是 `false`、输入框也还没清空（清空在 resolve 之后），用户点完
   * 发送到屏幕上出现任何东西之间存在一段**完全静默**的空档。用这个状态把这段空档的
   * 发送键换成「发送中…」，避免被误当成「没点上」而反复点击。
   *
   * 它**不是** `sessionBusyState` 的替代：那个是「网关执行权被占用」的语义，为真时
   * 会把裸 Enter 降级成排队、并禁用发送键，用在窗口期会误伤。
   */
  const [submitPending, setSubmitPending] = useState(false);
  const sendMessage = useCallback(
    async (overrideText?: string): Promise<boolean> => {
      // 会话停在「等待回答 / 等待审批」时，发送键不是「开新一轮」的入口。
      //
      // 那条待交互还没被消解：网关会拒绝本轮（SESSION_PENDING_INTERACTION），而提问卡
      // 会继续亮着——就是用户看到的「界面说在等回答，助手却已经继续往下跑了」。此刻
      // 该做的是把文字排进待发队列，等交互消解（或本轮结束）后由 drain 自动发出。
      // 入队自身会落库并清空草稿，直接把它的结果当本步结果返回。
      if (sessionBusyState === 'paused') {
        return enqueueComposerMessage(overrideText);
      }
      const submittedText = overrideText ?? input;
      const requestText = expandComposerSlashTokens(submittedText, slashTokenEntries);
      if (requestText.length > messageHardMaxChars) return false;
      const submittedDraftRevision = composerDraftRevisionRef.current;
      const payload: UnifiedComposerSubmitPayload = {
        text: requestText,
        files: attachedFiles,
        attachmentItems,
        imageGenerationMode,
        imageGenerationDefaults,
        hasConfiguredImageModel,
        selectedImageReferenceArtifactId,
        selectedImageReferenceArtifact: selectedImageReferenceArtifactId
          ? (imageReferenceArtifacts.find(
              (a) => a.artifactId === selectedImageReferenceArtifactId,
            ) ?? null)
          : null,
        composerCommandDescriptors,
        effectiveAgentId: effectiveAgentId ?? '',
        imageModelLabel,
      };
      setSubmitPending(true);
      let submitResult: boolean | void = false;
      try {
        submitResult = await onSubmit(payload);
      } finally {
        // 放在 finally 里：上传失败 / 会话创建失败同样会提前返回，按钮必须复位，
        // 否则会永久停在「发送中…」。
        setSubmitPending(false);
      }
      if (submitResult === false) {
        return false;
      }
      // 显式传入的文本（粘贴卡片合并）不经受控 input 往返：调用方的写回会先让
      // draftRevision 变化，若沿用同一判据就会漏掉清空。这条路径直接清空。
      if (
        overrideText !== undefined ||
        composerDraftRevisionRef.current === submittedDraftRevision
      ) {
        clearComposerDraft();
      }
      recordSubmittedInputHistory(submittedText);
      return true;
    },
    [
      input,
      attachedFiles,
      messageHardMaxChars,
      attachmentItems,
      imageGenerationMode,
      imageGenerationDefaults,
      hasConfiguredImageModel,
      selectedImageReferenceArtifactId,
      imageReferenceArtifacts,
      composerCommandDescriptors,
      effectiveAgentId,
      imageModelLabel,
      clearComposerDraft,
      enqueueComposerMessage,
      onSubmit,
      recordSubmittedInputHistory,
      sessionBusyState,
      slashTokenEntries,
    ],
  );

  // ─── Composer callbacks hook ──────────────────────────────────────────────
  const {
    handleKeyDown,
    handleInputChange,
    handleInputSelect,
    handlePaste,
    applyComposerSelection,
  } = useComposerCallbacks({
    composerMenu,
    setComposerMenu,
    input,
    setInput,
    textareaRef,
    slashCommandItems,
    slashTokens: slashHighlightTokens,
    mentionItems,
    stopCapability,
    streaming,
    canStopCurrentSessionStream: canStopSession,
    remoteSessionBusyState: sessionBusyState,
    stopActiveMessage,
    enqueueComposerMessage,
    sendMessage,
    appendFiles,
    navigateInputHistory,
    isBrowsingInputHistory,
    exitInputHistoryBrowsing,
  });

  // ─── Queue hydration effect ───────────────────────────────────────────────
  // 网关是队列的唯一真相源：每次进入会话都从服务端拉全量，刷新 / 换端 / 换浏览器都能
  // 恢复。localStorage 快照降级为**只读兜底**——仅当网关没问成（离线、token 未就绪）
  // 时才顶上，避免把已有队列误清空；正常路径不再写它。
  useEffect(() => {
    let cancelled = false;
    queueHydratingRef.current = true;
    queueDeletedWhileHydratingRef.current = new Set();
    if (queuedComposerScope !== null) {
      queueFlushInFlightScopesRef.current.delete(queuedComposerScope);
    }

    const localSnapshot = queuedComposerScope
      ? (useChatQueueStore.getState().queuesByScope[queuedComposerScope] ?? [])
      : [];
    /**
     * 「水合期间新追加」的判定基准：**水合开始那一刻本地已有的条目 id**。
     *
     * 不能用「服务端返回的 id」（旧实现 `sourceIds` 在拿到响应后被重写成服务端集合）：
     * 服务端队列为空时，本地每一条旧条目都不在服务端集合里，会被整批误判成
     * 「水合期间新追加」而保留下来——网关 auto-run 已把待发消息发出去并开始回复，
     * 客户端收到 `composer_queue.changed` 重读到的空队列却被这条过滤挡掉，界面就
     * 一直挂着「待发」气泡与队列面板（「将在当前回复结束后发送」），直到下一次
     * flush 撞上条目已不存在才消失。localStorage 快照已降级为只读兜底、正常路径
     * 不再写入，同样不能当基准。基准取「effect 启动时的内存队列」：之后才追加的
     * 条目不在其中（保留），启动前就在的条目若服务端已没有则按远端消费清掉。
     */
    let hydrationStartIds = new Set(
      (queuedComposerState.scope === queuedComposerScope ? queuedComposerState.items : []).map(
        (item) => item.id,
      ),
    );

    const finishHydration = (items: QueuedComposerMessage[]) => {
      if (cancelled) return;
      queueHydratingRef.current = false;
      setQueuedComposerState((previous) => {
        const deletedIds = queueDeletedWhileHydratingRef.current;
        const hydrationIds = new Set(items.map((item) => item.id));
        // 水合是异步的：期间用户可能已向当前 scope 追加了新条目（不在快照里，
        // 须保留，否则会被水合结果覆盖丢失）；也可能删除了快照里的旧条目（须尊重
        // 删除，否则会被水合结果复活）。
        const appended =
          previous.scope === queuedComposerScope
            ? previous.items.filter(
                (item) => !hydrationStartIds.has(item.id) && !hydrationIds.has(item.id),
              )
            : [];
        return {
          scope: queuedComposerScope,
          items: [...items.filter((item) => !deletedIds.has(item.id)), ...appended],
        };
      });
    };

    if (!queuedComposerScope) {
      finishHydration([]);
      return () => {
        cancelled = true;
      };
    }

    /**
     * 逐条补齐附件 Blob，两级来源：
     *
     * 1. 本地 IndexedDB（快，同端刷新 / 重进会话的常见路径）；
     * 2. 网关跨端副本（`attachmentItems[].artifactId`，换设备 / 清缓存后的唯一来源）。
     *
     * 两级都拿不回来才降级为「需重新选择」——这正是换端场景从「只能重选」变成
     * 「自动续上」的关键。下载成功顺手写回 IndexedDB，让本端后续走更快的本地路径。
     */
    const attachLocalFiles = async (
      items: PersistedQueuedComposerMessage[],
    ): Promise<QueuedComposerMessage[]> =>
      Promise.all(
        items.map(async (item) => {
          const hydratedItem = hydrateQueuedComposerMessage(item);
          if (item.attachmentItems.length === 0) return hydratedItem;

          const restoredFiles = await restoreQueuedComposerFiles({
            attachmentItems: item.attachmentItems,
            queueId: item.id,
            scope: queuedComposerScope,
          });

          if (restoredFiles.restored) {
            return {
              ...hydratedItem,
              files: restoredFiles.files,
              requiresAttachmentRebind: false,
            } satisfies QueuedComposerMessage;
          }

          const downloadedFiles = await downloadQueuedAttachments(item.attachmentItems);
          if (downloadedFiles) {
            // 缓存写回是 best-effort：失败只是下次仍走远端下载，不影响本次恢复。
            void persistQueuedComposerFiles({
              attachmentItems: item.attachmentItems,
              files: downloadedFiles,
              queueId: item.id,
              scope: queuedComposerScope,
            });
            return {
              ...hydratedItem,
              files: downloadedFiles,
              requiresAttachmentRebind: false,
            } satisfies QueuedComposerMessage;
          }

          return {
            ...hydratedItem,
            requiresAttachmentRebind:
              hydratedItem.requiresAttachmentRebind || item.attachmentItems.length > 0,
          } satisfies QueuedComposerMessage;
        }),
      );

    void (async () => {
      // 把取消判定传进水合：卸载后迟到的失败不应记日志（否则会落到已拆解的组件与
      // 即将关闭的测试 worker 上）。返回契约不变，`null` 仍走本地快照兜底。
      const serverQueue = await hydrateQueueFromBackend(() => cancelled);
      if (cancelled) return;

      // null = 没问成（网关不可用 / 未登录），此时保留本地快照而不是清空队列。
      // 同时清空「启动时已有」基准：没拿到服务端权威结果，内存里的本地条目一律
      // 按「需保留」处理（不能被当成服务端已删除而清掉）。
      const sourceQueue = serverQueue ?? localSnapshot;
      if (serverQueue === null) {
        hydrationStartIds = new Set();
      }

      if (sourceQueue.length === 0) {
        finishHydration([]);
        return;
      }

      try {
        const hydratedItems = await attachLocalFiles(sourceQueue);
        finishHydration(hydratedItems);
        // 自愈：入队时的副本上传可能失败或被刷新打断，条目会停在「有本地文件、
        // 无 artifactId」的状态。每次水合顺手补传一次，失败也只是下次再试。
        void backfillQueuedAttachmentRefs(hydratedItems);
      } catch {
        // 附件恢复整体失败：文本与附件元数据仍可用，只是要求重新选择文件。
        finishHydration(
          sourceQueue.map((item) => ({
            ...hydrateQueuedComposerMessage(item),
            requiresAttachmentRebind:
              item.requiresAttachmentRebind || item.attachmentItems.length > 0,
          })),
        );
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    backfillQueuedAttachmentRefs,
    downloadQueuedAttachments,
    hydrateQueueFromBackend,
    queuedComposerScope,
    queueResyncNonce,
    token,
  ]);

  // ─── Queue flush effect ───────────────────────────────────────────────────
  const sendMessageRef = useRef<
    (
      overrideText?: string,
      options?: {
        queuedAttachmentItems?: AttachmentItem[];
        queuedFiles?: File[];
        queuedMessageId?: string;
      },
    ) => Promise<boolean>
  >(async () => false);

  // Keep sendMessageRef in sync with parent's onSubmit
  useEffect(() => {
    sendMessageRef.current = async (
      overrideText?: string,
      options?: {
        queuedAttachmentItems?: AttachmentItem[];
        queuedFiles?: File[];
        queuedMessageId?: string;
      },
    ) => {
      const requestText = expandComposerSlashTokens(overrideText ?? input, slashTokenEntries);
      if (requestText.length > messageHardMaxChars) return false;
      const payload: UnifiedComposerSubmitPayload = {
        text: requestText,
        files: options?.queuedFiles ?? attachedFiles,
        attachmentItems: options?.queuedAttachmentItems ?? attachmentItems,
        imageGenerationMode,
        imageGenerationDefaults,
        hasConfiguredImageModel,
        selectedImageReferenceArtifactId,
        selectedImageReferenceArtifact: selectedImageReferenceArtifactId
          ? (imageReferenceArtifacts.find(
              (a) => a.artifactId === selectedImageReferenceArtifactId,
            ) ?? null)
          : null,
        composerCommandDescriptors,
        effectiveAgentId: effectiveAgentId ?? '',
        imageModelLabel,
        queuedMessageId: options?.queuedMessageId,
      };
      if (overrideText === undefined && options?.queuedFiles === undefined) {
        clearComposerDraft();
      }
      const submitResult = await onSubmit(payload);
      if (submitResult === false) {
        return false;
      }
      return true;
    };
  });

  useEffect(() => {
    // 切会话先重置退避：新会话的队列不该被旧会话的连续失败次数拖慢。
    if (queueFlushBackoffScopeRef.current !== queuedComposerScope) {
      queueFlushBackoffScopeRef.current = queuedComposerScope;
      queueFlushFailureCountRef.current = 0;
      if (queueFlushRetryTimerRef.current !== null) {
        window.clearTimeout(queueFlushRetryTimerRef.current);
        queueFlushRetryTimerRef.current = null;
      }
    }

    if (
      queuedComposerMessages.length === 0 ||
      streaming ||
      stoppingStream ||
      canStopSession ||
      // `running` 与 `paused` 都必须停冲：
      // - `running`：网关持有单飞锁，硬发必被拒成 SESSION_ALREADY_RUNNING；
      // - `paused`：会话挂着未消解的待回答 / 待审批，硬发会撞 SESSION_PENDING_INTERACTION
      //   （修复前这里刻意放过 paused，结果就是「提问卡还挂着、助手已经继续往下跑」）。
      // 交互消解后的消费由网关侧 drain 接手（回合收尾 / 答复路由），不需要客户端抢发。
      sessionBusyState !== null ||
      queuedComposerScope === null ||
      queueFlushInFlightScopesRef.current.has(queuedComposerScope)
    ) {
      return;
    }

    // 退避中：交给定时器驱动下一次尝试。否则 requeue 引发的重渲染会立刻再发一遍，
    // 而 requeue 本身就是失败路径的一环 —— 不退避就是紧密循环。
    if (queueFlushRetryTimerRef.current !== null) {
      return;
    }

    const [nextQueuedMessage] = queuedComposerMessages;
    if (!nextQueuedMessage || nextQueuedMessage.requiresAttachmentRebind) return;
    if (nextQueuedMessage.text.length > messageHardMaxChars) return;

    const flushScope = queuedComposerScope;
    queueFlushInFlightScopesRef.current.add(flushScope);
    // 注意：这里**不能**预先摘掉队首。必须等 claim 成功后再摘——否则 claim 失败
    // （网关不可达）时条目已经被摘走，消息就静默消失了。摘除动作移到了下面各分支里。

    const requeue = () => {
      if (flushScope === queuedComposerScopeRef.current) {
        setQueuedComposerMessages((previous) => [nextQueuedMessage, ...previous]);
        return;
      }
      const store = useChatQueueStore.getState();
      store.replaceQueue(flushScope, [
        toPersistedQueuedComposerMessage(nextQueuedMessage),
        ...(store.queuesByScope[flushScope] ?? []),
      ]);
    };

    /**
     * 安排一次退避重试（claim 没问成 / 发送失败都走这里）。
     *
     * 两个作用缺一不可：
     * 1. **不让流程卡死**——claim 抛错后 effect 直接 return，本端再没有任何依赖变化能
     *    触发下一轮，条目就一直躺着；定时 bump nonce 是唯一能主动重新驱动的手段。
     * 2. **不让流程空转**——发送失败会 requeue，而 requeue 改的正是 flush effect 的依赖；
     *    不延迟就会重渲染后立刻重发，形成紧密循环。
     */
    const scheduleFlushRetry = () => {
      if (queueFlushRetryTimerRef.current !== null) {
        return;
      }
      queueFlushFailureCountRef.current += 1;
      const delayMs = computeQueueFlushBackoffMs(queueFlushFailureCountRef.current);
      queueFlushRetryTimerRef.current = window.setTimeout(() => {
        queueFlushRetryTimerRef.current = null;
        setQueueFlushRetryNonce((value) => value + 1);
      }, delayMs);
    };

    void (async () => {
      // ① 认领发送权——多端互斥 + 会话空闲校验，两者同源于网关的同一次往返。
      // 会话被单飞锁占用（另一端的请求 / 网关自己唤醒的 run / 上一回合收尾）时，
      // 网关返回 `session_running` 而不发放租约：此时硬发必被拒成
      // SESSION_ALREADY_RUNNING，用户看到的就是「当前会话已有请求正在运行。」，
      // 而条目已经出队，等于凭空丢一条消息。
      // 认领（含 try/catch 与值块）下沉到模块级 `claimQueuedMessageOnBackend`（见其注释）。
      const claimOutcome = await claimQueuedMessageOnBackend({
        claimMany: claimQueueItemsOnBackend,
        queue: queuedComposerMessages,
        messageId: nextQueuedMessage.id,
      });
      if (!claimOutcome) {
        // 没问成（网关不可达）：状态未知，**保留**本地条目并退避重试。
        // 若在这里移除，消息会静默消失；硬发则可能出现重复——都不接受。
        scheduleFlushRetry();
        return;
      }

      if (!claimOutcome.claimed) {
        if (claimOutcome.reason === 'session_running') {
          // 会话仍在跑：条目**保留**在本地队列，退避后由定时器驱动重试，
          // 绝不能在这里丢弃或触发重新水合。
          scheduleFlushRetry();
          return;
        }
        // ② 另一端正在发这条条目：本地副本作废即可，**不要**触发重新水合。
        // 那会拉回同一条仍在服务端的条目 → 再次 claim 失败 → 再次水合，形成死循环。
        // 交由持有权的那一端负责发出并删除，本端移除后自然收敛。
        setQueuedComposerMessages((previous) =>
          previous.filter((item) => item.id !== nextQueuedMessage.id),
        );
        return;
      }

      // ③ 拿到权：从本地摘除队首并发送。
      setQueuedComposerMessages((previous) => previous.slice(1));

      let sent = false;
      try {
        sent = await sendMessageRef.current(nextQueuedMessage.text, {
          queuedAttachmentItems: nextQueuedMessage.attachmentItems,
          queuedFiles: nextQueuedMessage.files,
          queuedMessageId: nextQueuedMessage.id,
        });
      } catch {
        sent = false;
      }

      if (!sent) {
        // ④ 发送失败：先交还发送权再回填，否则本条目要等租约过期才能被接手。
        await releaseQueueClaimOnBackend(nextQueuedMessage.id);
        requeue();
        // 退避后再重试：requeue 会改 effect 依赖，不锁住下一轮就会立刻重发形成紧密循环。
        scheduleFlushRetry();
        return;
      }

      // 发送成功即清零退避计数，避免一次抖动把后续正常发送也一并拖慢。
      queueFlushFailureCountRef.current = 0;
    })().finally(() => {
      queueFlushInFlightScopesRef.current.delete(flushScope);
    });
  }, [
    canStopSession,
    claimQueueItemsOnBackend,
    messageHardMaxChars,
    queuedComposerMessages,
    queuedComposerScope,
    queueFlushRetryNonce,
    releaseQueueClaimOnBackend,
    sessionBusyState,
    stoppingStream,
    streaming,
  ]);

  // 队列来源的发送被网关单飞锁拒成 SESSION_ALREADY_RUNNING 时的回流:
  // 先幂等重写服务端记录(与 run-send-message 的兜底重入队共用同一 itemId,重复入队
  // 不产生第二条),确认落库后再回填本地——顺序不能反,否则回填触发的下一轮 flush 会
  // claim 到一条尚不存在的记录,被当作「他端持有」而把条目丢掉。
  useEffect(() => {
    return onQueuedMessageSendRejected((payload) => {
      if (payload.sessionId !== sessionId) {
        return;
      }
      void (async () => {
        const restored = await enqueueOnBackend({
          attachmentItems: payload.attachmentItems,
          // 回流条目回到「排队」语义：用户当初按的是普通 Enter，不是「立刻发送」。
          deliveryMode: 'queued',
          enqueuedAt: Date.now(),
          id: payload.itemId,
          requiresAttachmentRebind: false,
          text: payload.text,
        });
        if (!restored) {
          return;
        }
        setQueuedComposerMessages((previous) =>
          previous.some((item) => item.id === payload.itemId)
            ? previous
            : [
                ...previous,
                {
                  attachmentItems: payload.attachmentItems,
                  deliveryMode: 'queued',
                  files: payload.files,
                  id: payload.itemId,
                  requiresAttachmentRebind: false,
                  text: payload.text,
                },
              ],
        );
      })();
    });
  }, [enqueueOnBackend, sessionId, setQueuedComposerMessages]);

  // 「立刻发送」已落到对话里：网关出队后不会再发它，本地必须同步摘掉这条待发行，
  // 否则面板会一直显示一条「永远不会发出」的消息（服务端队列里其实已经没有了）。
  useEffect(() => {
    return onQueuedMessageSteeringApplied((payload) => {
      if (payload.sessionId.length > 0 && payload.sessionId !== sessionId) {
        return;
      }
      setQueuedComposerMessages((previous) =>
        previous.filter((item) => item.id !== payload.itemId),
      );
    });
  }, [sessionId, setQueuedComposerMessages]);

  // 卸载时清掉退避定时器，避免对已卸载组件 setState。
  useEffect(
    () => () => {
      if (queueFlushRetryTimerRef.current !== null) {
        window.clearTimeout(queueFlushRetryTimerRef.current);
        queueFlushRetryTimerRef.current = null;
      }
    },
    [],
  );

  // ─── Queued composer previews ─────────────────────────────────────────────
  const queuedComposerPreviews = useMemo(
    () =>
      queuedComposerMessages.map((item) => ({
        ...createQueuedComposerPreview(item),
        // 这里的「超限」指超过硬上限（不可发送）；`maxChars` 以上但未超硬上限的
        // 条目仍会发送，由网关落库时自动转成工作区文件索引。
        exceedsMessageLimit: item.text.length > messageHardMaxChars,
      })),
    [queuedComposerMessages, messageHardMaxChars],
  );

  return {
    // State (controlled from ChatPage)
    input,
    setInput,
    attachmentItems,
    workspaceFileItems,
    composerMenu,
    setComposerMenu,

    // State (internal)
    attachedFiles,
    showVoice,
    setShowVoice,
    showModelPicker,
    setShowModelPicker,
    showModelSettings,
    setShowModelSettings,
    streamError,
    setStreamError,
    isBrowsingInputHistory,
    submitPending,
    messageMaxChars,
    messageHardMaxChars,

    // Refs
    textareaRef,
    fileInputRef,
    modelPickerBtnRef,
    modelSettingsBtnRef,

    // Derived (from props)
    composerWorkspaceCatalog,
    composerCommandDescriptors,
    agentOptions,
    effectiveAgentId,
    defaultAgentLabel,
    queuedComposerPreviews,

    // Image generation (from props)
    hasConfiguredImageModel,
    imageGenerationBusy,
    imageGenerationDefaults,
    imageGenerationMode,
    imageModelLabel,
    imagePluginEnabled,
    toggleImageGenerationMode,
    updateImageGenerationDefaults,

    // Queue
    appendFiles,
    handleFileChange,
    removeAttachment,
    clearComposerDraft,
    enqueueComposerMessage,
    moveQueuedMessage,
    removeQueuedComposerMessage,
    requestQueuedMessageSteering,
    restoreQueuedComposerMessage,

    // Callbacks
    handleKeyDown,
    handleInputChange,
    handleInputSelect,
    handlePaste,
    applyComposerSelection,
    sendMessage,
    restoreInputFromHistory,

    // Menu items
    slashCommandItems,
    slashHighlightTokens,
    mentionItems,
    mentionSearchState,
  };
}
