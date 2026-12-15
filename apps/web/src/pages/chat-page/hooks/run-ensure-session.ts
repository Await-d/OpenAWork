/**
 * `ensureSession` 的逻辑体（P4c 原样搬家）。
 *
 * `ChatPage` 保留原位 `async function ensureSession` 声明；deps 在函数体内构造，
 * 调用时才求值，无 TDZ、无顺序变化。
 */

import type { ReasoningEffort } from '../../../components/conversation-runtime/messages/support.js';

import { useUIStateStore } from '../../../stores/ui/uiState.js';
import type {
  ChatSettingsProvider,
  SavedChatDefaults,
  SavedChatImageDefaults,
} from '../../../utils/chat/chat-session-defaults.js';
import {
  publishSessionCreated,
  requestSessionListRefresh,
} from '../../../utils/session/session-list-events.js';
import { createSessionMetadataSnapshot } from '.././conversation/render/chat-page-utils.js';
import { resolveModelSelectionSourceFromMetadata } from '.././conversation/settings/model-selection-source.js';
import type { ModelSelectionSource } from '.././conversation/settings/model-selection-source.js';
import { resolveEffectiveChatModelSelection } from '.././conversation/settings/resolve-effective-chat-model-selection.js';
import { normalizeChatThinkingState } from '.././conversation/settings/resolve-chat-thinking-request.js';
import type { ResolvedChatThinkingRequest } from '.././conversation/settings/resolve-chat-thinking-request.js';
import { createSessionsClient } from '@openAwork/web-client';

import type { Dispatch, MutableRefObject, RefObject, SetStateAction } from 'react';
import type { NavigateFunction } from 'react-router';

export interface EnsureSessionDeps {
  readonly activateSessionView: (
    nextSessionId: string | null,
    options?: { incrementEpoch?: boolean | undefined } | undefined,
  ) => number;
  readonly activeModelId: string;
  readonly activeProviderId: string;
  readonly activeSessionRef: MutableRefObject<string | null>;
  readonly applySavedImageDefaults: (next: SavedChatImageDefaults) => void;
  readonly buildSessionMetadata: (
    overrides?: Record<string, unknown> | undefined,
  ) => Record<string, unknown>;
  readonly clearSessionMetadataDirty: () => void;
  readonly currentSessionId: string | null;
  readonly currentSessionViewRef: MutableRefObject<{ epoch: number; sessionId: string | null }>;
  readonly gatewayUrl: string;
  readonly hasAppliedSavedImageDefaultsRef: RefObject<boolean>;
  readonly lastPersistedSessionMetadataSnapshotRef: RefObject<string | null>;
  readonly loadSavedChatDefaults: () => Promise<{
    defaults: SavedChatDefaults;
    imageDefaults: SavedChatImageDefaults;
    providers: ChatSettingsProvider[];
  } | null>;
  readonly navigate: NavigateFunction;
  readonly pendingBootstrapSessionRef: MutableRefObject<string | null>;
  readonly providers: ChatSettingsProvider[];
  readonly reasoningEffort: ReasoningEffort;
  readonly savedChatDefaultsRef: RefObject<{
    modelId: string;
    providerId: string;
    reasoningEffort: ReasoningEffort;
    thinkingEnabled: boolean;
  } | null>;
  readonly draftThinkingOverrideRef: RefObject<boolean>;
  readonly sessionModelSelectionSourceRef: RefObject<ModelSelectionSource | null>;
  readonly setActiveModelId: Dispatch<SetStateAction<string>>;
  readonly setActiveProviderId: Dispatch<SetStateAction<string>>;
  readonly setCurrentSessionId: Dispatch<SetStateAction<string | null>>;
  readonly setProviders: Dispatch<SetStateAction<ChatSettingsProvider[]>>;
  readonly setReasoningEffort: Dispatch<SetStateAction<ReasoningEffort>>;
  readonly setSessionModesHydrated: Dispatch<SetStateAction<boolean>>;
  readonly setThinkingEnabled: Dispatch<SetStateAction<boolean>>;
  readonly thinkingEnabled: boolean;
  readonly token: string | null;
}

export interface EnsuredSession {
  readonly sessionId: string;
  readonly newSessionModel?: {
    readonly providerId: string;
    readonly modelId: string;
    readonly modelLabel: string | undefined;
    readonly thinkingRequest: ResolvedChatThinkingRequest;
  };
}

export async function runEnsureSession(deps: EnsureSessionDeps): Promise<EnsuredSession> {
  const {
    activateSessionView,
    activeModelId,
    activeProviderId,
    activeSessionRef,
    applySavedImageDefaults,
    buildSessionMetadata,
    clearSessionMetadataDirty,
    currentSessionId,
    currentSessionViewRef,
    gatewayUrl,
    hasAppliedSavedImageDefaultsRef,
    lastPersistedSessionMetadataSnapshotRef,
    loadSavedChatDefaults,
    navigate,
    pendingBootstrapSessionRef,
    providers,
    reasoningEffort,
    savedChatDefaultsRef,
    draftThinkingOverrideRef,
    sessionModelSelectionSourceRef,
    setActiveModelId,
    setActiveProviderId,
    setCurrentSessionId,
    setProviders,
    setReasoningEffort,
    setSessionModesHydrated,
    setThinkingEnabled,
    thinkingEnabled,
    token,
  } = deps;

  if (currentSessionId) {
    // `currentSessionId` 是调用方渲染快照。若调用方跨越 await 期间用户切换了会话，
    // 它就是过期值，绝不能把活跃会话 ref 回写到它 —— 一旦回写，
    // sendMessage 的 `activeSessionRef.current === sid` 守卫会把旧会话误判为
    // 「仍是当前会话」，从而把旧会话的回复写进切换后的会话视图。
    // 这里以 ref 现状为准：仍在某个会话 → 交回活跃会话；已退回首页 → 报切换。
    const liveSessionId = activeSessionRef.current;
    if (liveSessionId !== currentSessionId) {
      if (liveSessionId) {
        return { sessionId: liveSessionId };
      }
      throw new Error('当前会话已切换，请重试');
    }
    activeSessionRef.current = currentSessionId;
    currentSessionViewRef.current = {
      ...currentSessionViewRef.current,
      sessionId: currentSessionId,
    };
    return { sessionId: currentSessionId };
  }

  const originSessionId = activeSessionRef.current;
  const originSessionViewEpoch = currentSessionViewRef.current.epoch;
  const useDefaultModel = sessionModelSelectionSourceRef.current !== 'manual';
  const useDefaultThinking = !draftThinkingOverrideRef.current;
  let savedDefaults = savedChatDefaultsRef.current;
  let availableProviders = providers;
  // 目录为空时同样要拉一次：下面的成对解析要靠 provider 清单判断「当前选型是否
  // 仍然有效」，只补默认值而不补目录会让解析恒为 unresolved，反而退化成空绑定。
  if (!savedDefaults || availableProviders.length === 0) {
    try {
      const loadedDefaults = await loadSavedChatDefaults();
      if (loadedDefaults) {
        savedDefaults = loadedDefaults.defaults;
        availableProviders = loadedDefaults.providers;
        setProviders(loadedDefaults.providers);
        if (!hasAppliedSavedImageDefaultsRef.current) {
          applySavedImageDefaults(loadedDefaults.imageDefaults);
          hasAppliedSavedImageDefaultsRef.current = true;
        }
      }
    } catch {
      // 读失败时保留 ref 里已有的默认值（可能是上一轮成功加载的结果），
      // 不要清成 null —— 清空会让下面的解析退化成「空选型」，而空绑定随后又被
      // 网关的全局默认接管，正是这次要消除的那类静默换模型。
      savedDefaults = savedChatDefaultsRef.current;
    }
  }

  /**
   * 会话绑定**必须**与输入框显示的是同一个东西。
   *
   * 输入框走 `resolveEffectiveChatModelSelection`（`当前选型 → 全局默认 → 目录第一个`），
   * 这里原先用 `savedDefaults?.providerId || activeProviderId`（`全局默认 → 当前选型`）——
   * 优先级正好相反，而且 provider 与 model 是**各自** `||` 求值的：一旦两端不同源，就会
   * 拼出「A 的 provider + B 的 model」这种不存在的组合，网关 `getProviderForSelection`
   * 会按「显式选择」原样路由，拿错的凭据去请求一个不存在的模型（上游 404）。
   *
   * 因此这里共用同一个纯函数、成对取值，从构造上保证「所见即所存」：用户在输入框里看到
   * 哪个模型，新建会话绑定的就是哪个。
   */
  const effectiveSelection = resolveEffectiveChatModelSelection({
    providers: availableProviders,
    selectedProviderId: activeProviderId,
    selectedModelId: activeModelId,
    defaultProviderId: savedDefaults?.providerId,
    defaultModelId: savedDefaults?.modelId,
  });
  /**
   * 目录拿不到时（`/settings/providers` 失败或尚未返回）解析必然落到 `unresolved`，
   * 此时**不能**把选型清空：空绑定随后会被网关的全局默认接管，而那份默认可能与
   * 输入框显示的完全不同。这一档只能按上报值原样绑定（此刻也无从校验成对性）。
   */
  const catalogUnavailable = availableProviders.length === 0;
  const resolvedProviderId =
    effectiveSelection.providerId ||
    (catalogUnavailable ? savedDefaults?.providerId || activeProviderId : '');
  const resolvedModelId =
    effectiveSelection.modelId ||
    (catalogUnavailable ? savedDefaults?.modelId || activeModelId : '');
  const resolvedThinkingEnabled = useDefaultThinking
    ? (savedDefaults?.thinkingEnabled ?? thinkingEnabled)
    : thinkingEnabled;
  const resolvedReasoningEffort = useDefaultThinking
    ? (savedDefaults?.reasoningEffort ?? reasoningEffort)
    : reasoningEffort;
  const resolvedModelSelectionSource = useDefaultModel ? 'defaults' : 'manual';

  const resolvedProvider = availableProviders.find(
    (provider) => provider.id === resolvedProviderId,
  );
  const resolvedModel = resolvedProvider?.defaultModels.find(
    (model) => model.id === resolvedModelId,
  );
  const normalizedThinkingState = normalizeChatThinkingState({
    providerType: resolvedProvider?.type,
    modelId: resolvedModel?.id ?? resolvedModelId,
    declaredSupportsThinking: resolvedModel?.supportsThinking === true,
    thinkingEnabled: resolvedThinkingEnabled,
    reasoningEffort: resolvedReasoningEffort,
    reasoningOptions: resolvedModel?.reasoningOptions,
  });

  const resolvedMetadata = buildSessionMetadata({
    ...(resolvedProviderId ? { providerId: resolvedProviderId } : {}),
    ...(resolvedModelId ? { modelId: resolvedModelId } : {}),
    ...(resolvedModel?.label ? { modelLabel: resolvedModel.label } : {}),
    ...(resolvedProviderId && resolvedModelId
      ? { modelSelectionSource: resolvedModelSelectionSource }
      : {}),
    reasoningEffort: normalizedThinkingState.reasoningEffort,
    thinkingEnabled: normalizedThinkingState.thinkingEnabled,
  });
  // SSH 工作区草稿：远端连接 id 随元数据一并创建，网关在创建时自动完成
  // 会话↔连接绑定（workingDirectory 已由 buildSessionMetadata 取自草稿的
  // 远端路径；SSH 会话下网关按远端绝对路径校验）。
  const draftSshConnectionId = useUIStateStore.getState().selectedSshConnectionId;
  if (draftSshConnectionId) {
    resolvedMetadata['sshConnectionId'] = draftSshConnectionId;
  }
  const session = await createSessionsClient(gatewayUrl).create(token ?? '', {
    metadata: resolvedMetadata,
    resolveModelConfig: { useDefaultModel, useDefaultThinking },
  });
  if (
    activeSessionRef.current !== originSessionId ||
    currentSessionViewRef.current.epoch !== originSessionViewEpoch
  ) {
    throw new Error('当前会话已切换，请重试');
  }

  const confirmed = session.modelConfig;
  const providerId = confirmed?.providerId ?? resolvedProviderId;
  const modelId = confirmed?.modelId ?? resolvedModelId;
  const modelLabel = confirmed ? confirmed.modelLabel : resolvedModel?.label;
  const selectionSource =
    !useDefaultModel && providerId === resolvedProviderId && modelId === resolvedModelId
      ? 'manual'
      : 'defaults';
  const thinkingRequest = confirmed
    ? { thinkingEnabled: confirmed.thinkingEnabled, reasoningEffort: confirmed.reasoningEffort }
    : {
        thinkingEnabled:
          normalizedThinkingState.canConfigureThinking && normalizedThinkingState.thinkingEnabled,
        reasoningEffort: normalizedThinkingState.canConfigureThinking
          ? normalizedThinkingState.reasoningEffort
          : undefined,
      };
  const displayThinkingEnabled =
    confirmed?.thinkingEnabled ?? normalizedThinkingState.thinkingEnabled;
  const displayEffort = confirmed
    ? (confirmed.reasoningEffort ?? 'medium')
    : normalizedThinkingState.reasoningEffort;
  lastPersistedSessionMetadataSnapshotRef.current = createSessionMetadataSnapshot({
    ...resolvedMetadata,
    providerId,
    modelId,
    modelSelectionSource: selectionSource,
    thinkingEnabled: displayThinkingEnabled,
    reasoningEffort: displayEffort,
  });
  sessionModelSelectionSourceRef.current = resolveModelSelectionSourceFromMetadata({
    modelSelectionSource: selectionSource,
    providerId,
    modelId,
  });
  activateSessionView(session.id);
  setActiveProviderId(providerId);
  setActiveModelId(modelId);
  setThinkingEnabled(displayThinkingEnabled);
  setReasoningEffort(displayEffort);
  pendingBootstrapSessionRef.current = session.id;
  setCurrentSessionId(session.id);
  clearSessionMetadataDirty();
  setSessionModesHydrated(true);
  // 先本地插入摘要，再请求权威刷新。
  //
  // 侧栏只靠刷新回包看见新会话时，在会话多 / 库大的环境里要等一次慢往返
  // （列表对每条会话做 runtime reconcile）—— 用户看到的就是「发出首条消息后
  // 侧栏里迟迟没有这个会话」。创建接口已返回会话 id，据此先插一条摘要，
  // 随后的刷新会用服务端数据覆盖它（顺序不能反：刷新若先落地，本地插入会把
  // 权威结果换成摘要）。
  publishSessionCreated({
    id: session.id,
    metadata_json: JSON.stringify(resolvedMetadata),
    state_status: 'idle',
    title: null,
    updated_at: new Date().toISOString(),
  });
  requestSessionListRefresh();
  // 草稿「转正」：会话已落库，移除草稿标签，由真实会话标签接替。
  useUIStateStore.getState().closeDraftTabs();
  // 新会话默认收起会话面板：`reviewPanelOpened` 是全局持久化偏好，且面板可见性
  // 受「无会话」限制，不复位会在会话落库后把上一会话残留的展开态直接放出来。
  useUIStateStore.getState().setReviewPanelOpened(false);
  void navigate(`/chat/${session.id}`, { replace: true });
  return {
    sessionId: session.id,
    newSessionModel: { providerId, modelId, modelLabel, thinkingRequest },
  };
}
