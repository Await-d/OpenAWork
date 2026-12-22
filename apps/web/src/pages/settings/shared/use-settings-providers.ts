import { useCallback, useEffect, useRef, useState } from 'react';
import { validateImageGenerationSize } from '@openAwork/shared';
import { createSettingsClient } from '@openAwork/web-client';
import type {
  AIProviderRef,
  ActiveSelectionRef,
  ImageGenerationDefaultsRef,
  UpstreamPrefixRuleRef,
} from '@openAwork/shared-ui';
import { logger } from '../../../utils/log/logger.js';
import { writeRefCurrent } from '../../../utils/ref/ref-current.js';
import type {
  SubagentLimitsRef,
  SubagentModelPolicyRef,
  ThinkingDefaultsRef,
} from '../state/settings-types.js';
import { normalizeActiveSelectionProviders } from './settings-page-helpers.js';
import { useProviderDefaultProfile } from '../connection/use-provider-default-profile.js';
import { useProviderCatalogActions } from './use-provider-catalog-actions.js';
import { useProviderMutations } from './use-provider-mutations.js';

interface UseSettingsProvidersOptions {
  gatewayUrl: string;
  token: string | null;
}

/**
 * Settings 页 provider 状态与默认模型画像：provider 列表、默认选择/思考/图片
 * 生成配置，以及保存、目录刷新与增删改动作的统一装配。
 */
/**
 * 默认模型设置保存的统一包装：置忙 → try → catch 交给 `onError` → finally 清忙。
 *
 * 必须留在模块级：React Compiler 1.0.0 不支持 `try/catch` 的 finally 子句，本 hook 这处 try
 * 会让整个 hook 脱靶（实测）。语义逐字照搬。
 */
async function runSaveDefaultModelSettingsOnce(ctx: {
  setBusy: (busy: boolean) => void;
  onError: (error: unknown) => void;
  run: () => Promise<void>;
}): Promise<void> {
  ctx.setBusy(true);
  try {
    await ctx.run();
  } catch (error) {
    ctx.onError(error);
  } finally {
    ctx.setBusy(false);
  }
}

export function useSettingsProviders({ gatewayUrl, token }: UseSettingsProvidersOptions) {
  const [providers, setProviders] = useState<AIProviderRef[]>([]);
  const providersRef = useRef<AIProviderRef[]>(providers);
  const [upstreamPrefixRules, setUpstreamPrefixRules] = useState<UpstreamPrefixRuleRef[]>([]);
  const upstreamPrefixRulesRef = useRef<UpstreamPrefixRuleRef[]>(upstreamPrefixRules);
  const upstreamPrefixRulesLoadedRef = useRef(false);
  const normalizeProviderSelection = useCallback(
    (selection: ActiveSelectionRef) =>
      normalizeActiveSelectionProviders(selection, providersRef.current),
    [],
  );
  const {
    activeSelection,
    activeSelectionRef,
    applyServerDefaults,
    defaultThinking,
    defaultThinkingRef,
    hasUnsavedDefaultModelChanges,
    imageGenerationDefaults,
    imageGenerationDefaultsRef,
    savedActiveSelectionRef,
    savedDefaultThinkingRef,
    savedImageGenerationDefaultsRef,
    subagentModelPolicy,
    subagentModelPolicyRef,
    subagentLimits,
    subagentLimitsRef,
    savingDefaultModelSettings,
    setActiveSelection,
    setSavedActiveSelection,
    setDefaultThinking,
    setImageGenerationDefaults,
    setSavingDefaultModelSettings,
    setSubagentModelPolicy,
    setSubagentLimits,
  } = useProviderDefaultProfile({
    normalizeSelection: normalizeProviderSelection,
  });
  const providerSaveSeqRef = useRef(0);
  const providerSaveQueueRef = useRef<Promise<void>>(Promise.resolve());

  useEffect(() => {
    providersRef.current = providers;
  }, [providers]);

  useEffect(() => {
    upstreamPrefixRulesRef.current = upstreamPrefixRules;
  }, [upstreamPrefixRules]);

  const saveProviders = useCallback(
    async (
      nextProviders?: AIProviderRef[],
      nextSelection?: ActiveSelectionRef,
      nextThinkingInput?: ThinkingDefaultsRef,
      nextImageGenerationInput?: ImageGenerationDefaultsRef,
      options?: {
        syncDraft?: boolean;
        syncSaved?: boolean;
      },
    ) => {
      if (!token) return;
      // 默认参数位写 `xxxRef.current` 会被编译器判为 "MemberExpression cannot be
      // safely reordered"（默认参数求值需要重排）并让本 hook 整体脱靶。改成可选参数
      // + 函数体内 `??` 兜底：默认参数同样只在 undefined 时生效，语义等价。
      const next = nextProviders ?? providersRef.current;
      const nextSel = nextSelection ?? activeSelectionRef.current;
      const nextThinking = nextThinkingInput ?? defaultThinkingRef.current;
      const nextImageGenerationDefaults =
        nextImageGenerationInput ?? imageGenerationDefaultsRef.current;
      const syncDraft = options?.syncDraft ?? true;
      const syncSaved = options?.syncSaved ?? true;
      const sizeValidation = validateImageGenerationSize(nextImageGenerationDefaults.size);
      if (!sizeValidation.valid) {
        throw new Error(sizeValidation.message ?? '图片尺寸无效');
      }
      const requestSeq = providerSaveSeqRef.current + 1;
      providerSaveSeqRef.current = requestSeq;

      const runSave = async () => {
        // 在 GET /settings/providers 返回之前（例如首次加载完成前就增删 provider），
        // 不发送 upstreamPrefixRules：服务端省略该字段时保留已存值 / 默认规则，
        // 避免本地初始空数组把用户已保存的规则误清空。
        const payload = {
          providers: next,
          activeSelection: nextSel,
          defaultThinking: nextThinking,
          imageGenerationDefaults: nextImageGenerationDefaults,
          subagentModelPolicy: subagentModelPolicyRef.current,
          subagentLimits: subagentLimitsRef.current,
          ...(upstreamPrefixRulesLoadedRef.current
            ? { upstreamPrefixRules: upstreamPrefixRulesRef.current }
            : {}),
        };
        const data = (await createSettingsClient(gatewayUrl).putProviders(token, payload)) as {
          providers?: AIProviderRef[];
          activeSelection?: ActiveSelectionRef;
          defaultThinking?: ThinkingDefaultsRef;
          imageGenerationDefaults?: ImageGenerationDefaultsRef;
          subagentModelPolicy?: SubagentModelPolicyRef;
          subagentLimits?: SubagentLimitsRef;
          upstreamPrefixRules?: UpstreamPrefixRuleRef[];
          error?: string;
        };

        if (requestSeq !== providerSaveSeqRef.current) {
          return;
        }

        if (data.providers) {
          providersRef.current = data.providers;
          setProviders(data.providers);
        }
        if (data.upstreamPrefixRules) {
          upstreamPrefixRulesLoadedRef.current = true;
          upstreamPrefixRulesRef.current = data.upstreamPrefixRules;
          setUpstreamPrefixRules(data.upstreamPrefixRules);
        }
        applyServerDefaults(
          {
            activeSelection: data.activeSelection,
            defaultThinking: data.defaultThinking,
            imageGenerationDefaults: data.imageGenerationDefaults,
            subagentModelPolicy: data.subagentModelPolicy,
            subagentLimits: data.subagentLimits,
          },
          { syncDraft, syncSaved },
        );
      };

      const queuedSave = providerSaveQueueRef.current.catch(() => undefined).then(runSave);
      providerSaveQueueRef.current = queuedSave.then(
        () => undefined,
        () => undefined,
      );
      await queuedSave;
    },
    // 补齐编译器推断出的依赖（ref / setter / 回调，见 apps/web/AGENTS.md ②）。
    [
      activeSelectionRef,
      applyServerDefaults,
      defaultThinkingRef,
      gatewayUrl,
      imageGenerationDefaultsRef,
      savedActiveSelectionRef,
      setActiveSelection,
      setSavedActiveSelection,
      setSavingDefaultModelSettings,
      subagentLimitsRef,
      subagentModelPolicyRef,
      token,
      upstreamPrefixRulesLoadedRef,
      upstreamPrefixRulesRef,
    ],
  );

  const applyServerUpstreamPrefixRules = useCallback((rules: UpstreamPrefixRuleRef[]) => {
    upstreamPrefixRulesLoadedRef.current = true;
    upstreamPrefixRulesRef.current = rules;
    setUpstreamPrefixRules(rules);
  }, []);

  const handleUpdateGlobalUpstreamPrefixRules = useCallback(
    (rules: UpstreamPrefixRuleRef[]) => {
      upstreamPrefixRulesLoadedRef.current = true;
      upstreamPrefixRulesRef.current = rules;
      setUpstreamPrefixRules(rules);
      void saveProviders(
        providersRef.current,
        savedActiveSelectionRef.current,
        savedDefaultThinkingRef.current,
        savedImageGenerationDefaultsRef.current,
        { syncDraft: false, syncSaved: true },
      ).catch((error: unknown) => {
        logger.error('failed to save upstream prefix rules', error);
      });
    },
    [
      saveProviders,
      savedActiveSelectionRef,
      savedDefaultThinkingRef,
      savedImageGenerationDefaultsRef,
    ],
  );

  const syncSelectionForProviders = useCallback(
    (nextProviders: AIProviderRef[]) => {
      const normalizedDraftSelection = normalizeActiveSelectionProviders(
        activeSelectionRef.current,
        nextProviders,
      );
      const normalizedSavedSelection = normalizeActiveSelectionProviders(
        savedActiveSelectionRef.current,
        nextProviders,
      );

      // ref 由调用方创建后作为参数传入（跨 hook 边界的共享 ref 池），直接写 .current 会被
      // 编译器判为「修改函数返回值」；写入统一走收敛函数（见 utils/ref/ref-current.ts）。
      writeRefCurrent(activeSelectionRef, normalizedDraftSelection);
      setActiveSelection(normalizedDraftSelection);
      setSavedActiveSelection(normalizedSavedSelection);

      return {
        draftSelection: normalizedDraftSelection,
        savedSelection: normalizedSavedSelection,
      };
      // 补齐编译器推断出的依赖（ref / setter，见 apps/web/AGENTS.md ②）。
    },
    [activeSelectionRef, savedActiveSelectionRef, setActiveSelection, setSavedActiveSelection],
  );

  const saveDefaultModelSettings = useCallback(async () => {
    if (!token || savingDefaultModelSettings) {
      return;
    }

    // 置 busy 与 try/catch/finally 一起下沉到模块级 `runSaveDefaultModelSettingsOnce`。
    await runSaveDefaultModelSettingsOnce({
      setBusy: setSavingDefaultModelSettings,
      onError: (error) => {
        logger.error('failed to save default model settings', error);
      },
      run: async () => {
        const normalizedDraftSelection = normalizeActiveSelectionProviders(
          activeSelectionRef.current,
          providersRef.current,
        );
        setActiveSelection(normalizedDraftSelection);
        await saveProviders(
          providersRef.current,
          normalizedDraftSelection,
          defaultThinkingRef.current,
          imageGenerationDefaultsRef.current,
          {
            syncDraft: true,
            syncSaved: true,
          },
        );
      },
    });
    // 补齐编译器推断出的依赖（ref / setter，见 apps/web/AGENTS.md ②）。
  }, [
    activeSelectionRef,
    defaultThinkingRef,
    imageGenerationDefaultsRef,
    savingDefaultModelSettings,
    saveProviders,
    setActiveSelection,
    setSavingDefaultModelSettings,
    token,
  ]);

  const {
    handleTestModel,
    handleSyncCatalog,
    handleDiscoverProviders,
    handleFetchUpstreamModels,
    handleImportDiscoveredProvider,
  } = useProviderCatalogActions({
    gatewayUrl,
    token,
    providersRef,
    setProviders,
    syncSelectionForProviders,
    activeSelectionRef,
    setActiveSelection,
    setSavedActiveSelection,
  });

  const {
    handleAddProvider,
    handleEditProvider,
    handleToggleProvider,
    handleRemoveProvider,
    handleToggleModel,
    handleAddModel,
    handleUpdateModel,
    handleRemoveModel,
    handleImportUpstreamModels,
    handleBatchUpdateModels,
    handleUpdateProviderUpstreamPrefixRules,
  } = useProviderMutations({
    providersRef,
    setProviders,
    syncSelectionForProviders,
    saveProviders,
    savedDefaultThinkingRef,
    savedImageGenerationDefaultsRef,
  });

  return {
    providers,
    setProviders,
    providersRef,
    upstreamPrefixRules,
    setUpstreamPrefixRules: applyServerUpstreamPrefixRules,
    handleUpdateGlobalUpstreamPrefixRules,
    handleUpdateProviderUpstreamPrefixRules,
    applyServerDefaults,
    activeSelection,
    defaultThinking,
    imageGenerationDefaults,
    subagentModelPolicy,
    subagentLimits,
    hasUnsavedDefaultModelChanges,
    savingDefaultModelSettings,
    setActiveSelection,
    setDefaultThinking,
    setImageGenerationDefaults,
    setSubagentModelPolicy,
    setSubagentLimits,
    saveDefaultModelSettings,
    handleTestModel,
    handleSyncCatalog,
    handleFetchUpstreamModels,
    handleDiscoverProviders,
    handleImportDiscoveredProvider,
    handleAddProvider,
    handleEditProvider,
    handleToggleProvider,
    handleRemoveProvider,
    handleToggleModel,
    handleAddModel,
    handleUpdateModel,
    handleRemoveModel,
    handleImportUpstreamModels,
    handleBatchUpdateModels,
  };
}
