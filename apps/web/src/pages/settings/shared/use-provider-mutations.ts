import React from 'react';
import type {
  AIModelConfigItem,
  AIModelConfigRef,
  AIProviderRef,
  ActiveSelectionRef,
  ImageGenerationDefaultsRef,
  UpstreamModelItem,
  UpstreamPrefixRuleRef,
} from '@openAwork/shared-ui';
import { canRemoveProvider } from '@openAwork/shared-ui';
import { createRandomUuid } from '@openAwork/web-client';
import { logger } from '../../../utils/log/logger.js';
import type { ProviderEditData, ThinkingDefaultsRef } from '../state/settings-types.js';
import {
  addProviderModel,
  addProviderModels,
  batchUpdateProviderModels,
  removeProvider,
  removeProviderModel,
  toggleProviderModel,
  updateProviderModel,
} from '../connection/provider-model-mutations.js';
import { BUILTIN_PROVIDER_TYPE_SET } from './settings-page-helpers.js';
import { toUpstreamModelConfigs } from './upstream-model-mapping.js';

interface UseProviderMutationsOptions {
  providersRef: React.RefObject<AIProviderRef[]>;
  setProviders: React.Dispatch<React.SetStateAction<AIProviderRef[]>>;
  syncSelectionForProviders: (nextProviders: AIProviderRef[]) => {
    draftSelection: ActiveSelectionRef;
    savedSelection: ActiveSelectionRef;
  };
  saveProviders: (
    next?: AIProviderRef[],
    nextSel?: ActiveSelectionRef,
    nextThinking?: ThinkingDefaultsRef,
    nextImageGenerationDefaults?: ImageGenerationDefaultsRef,
    options?: {
      syncDraft?: boolean;
      syncSaved?: boolean;
    },
  ) => Promise<void>;
  savedDefaultThinkingRef: React.RefObject<ThinkingDefaultsRef>;
  savedImageGenerationDefaultsRef: React.RefObject<ImageGenerationDefaultsRef>;
}

/**
 * Provider / Model 的增删改动作，统一走 setProviders + saveProviders 的持久化路径。
 */
export function useProviderMutations({
  providersRef,
  setProviders,
  syncSelectionForProviders,
  saveProviders,
  savedDefaultThinkingRef,
  savedImageGenerationDefaultsRef,
}: UseProviderMutationsOptions) {
  function handleAddProvider(data?: ProviderEditData) {
    if (!data) return;
    setProviders((prev) => {
      const takenIds = new Set(prev.map((provider) => provider.id));
      // 稳定且不重排的 id：会话以 providerId 作为外键，删除中间实例不能让其它
      // 实例的 id 漂移，因此用 UUID 后缀而非基于当前列表的序号。
      const makeStableId = (base: string): string => {
        if (!takenIds.has(base)) return base;
        const uuid = createRandomUuid().slice(0, 8);
        let candidate = `${base}-${uuid}`;
        while (takenIds.has(candidate)) {
          candidate = `${base}-${createRandomUuid().slice(0, 8)}`;
        }
        return candidate;
      };

      const isBuiltin = BUILTIN_PROVIDER_TYPE_SET.has(data.type) && data.type !== 'custom';
      const existingTemplate = isBuiltin
        ? prev.find((provider) => provider.type === data.type)
        : undefined;
      const baseId = isBuiltin ? data.type : 'custom';

      const nextProvider: AIProviderRef = existingTemplate
        ? {
            ...existingTemplate,
            id: makeStableId(existingTemplate.id),
            name: data.name.trim() || existingTemplate.name,
            enabled: data.enabled,
            apiKey: data.apiKey.trim() || undefined,
            baseUrl: data.baseUrl.trim() || existingTemplate.baseUrl,
            openaiFastMode:
              data.type === 'openai' && data.openaiFastMode === true ? true : undefined,
            upstreamProtocol: data.upstreamProtocol,
          }
        : {
            id: makeStableId(baseId),
            type: isBuiltin ? data.type : 'custom',
            name: data.name.trim() || (isBuiltin ? data.type : '自定义渠道'),
            enabled: data.enabled,
            apiKey: data.apiKey.trim() || undefined,
            baseUrl: data.baseUrl.trim() || undefined,
            openaiFastMode:
              data.type === 'openai' && data.openaiFastMode === true ? true : undefined,
            upstreamProtocol: data.upstreamProtocol,
            defaultModels: [],
          };
      const next = [...prev, nextProvider];
      providersRef.current = next;
      const { savedSelection } = syncSelectionForProviders(next);
      void saveProviders(
        next,
        savedSelection,
        savedDefaultThinkingRef.current,
        savedImageGenerationDefaultsRef.current,
        {
          syncDraft: false,
          syncSaved: true,
        },
      ).catch((error: unknown) => {
        logger.error('failed to save added provider', error);
      });
      return next;
    });
  }
  function handleEditProvider(id: string, data?: ProviderEditData) {
    if (!data) return;
    setProviders((prev) => {
      const next = prev.map((provider) =>
        provider.id === id
          ? {
              ...provider,
              name: data.name.trim(),
              type: data.type,
              enabled: data.enabled,
              apiKey: data.apiKey.trim() || undefined,
              baseUrl: data.baseUrl.trim() || undefined,
              openaiFastMode:
                data.type === 'openai' && data.openaiFastMode === true ? true : undefined,
              upstreamProtocol: data.upstreamProtocol,
            }
          : provider,
      );
      providersRef.current = next;
      const { savedSelection } = syncSelectionForProviders(next);
      void saveProviders(
        next,
        savedSelection,
        savedDefaultThinkingRef.current,
        savedImageGenerationDefaultsRef.current,
        {
          syncDraft: false,
          syncSaved: true,
        },
      ).catch((error: unknown) => {
        logger.error('failed to save edited provider', error);
      });
      return next;
    });
  }

  function handleToggleProvider(id: string) {
    setProviders((prev) => {
      const next = prev.map((provider) =>
        provider.id === id ? { ...provider, enabled: !provider.enabled } : provider,
      );
      providersRef.current = next;
      const { savedSelection } = syncSelectionForProviders(next);
      void saveProviders(
        next,
        savedSelection,
        savedDefaultThinkingRef.current,
        savedImageGenerationDefaultsRef.current,
        {
          syncDraft: false,
          syncSaved: true,
        },
      ).catch((error: unknown) => {
        logger.error('failed to save toggled provider', error);
      });
      return next;
    });
  }
  function handleRemoveProvider(id: string) {
    setProviders((prev) => {
      if (!canRemoveProvider(prev, id)) {
        return prev;
      }
      const next = removeProvider(prev, id);
      providersRef.current = next;
      const { savedSelection } = syncSelectionForProviders(next);
      void saveProviders(
        next,
        savedSelection,
        savedDefaultThinkingRef.current,
        savedImageGenerationDefaultsRef.current,
        {
          syncDraft: false,
          syncSaved: true,
        },
      ).catch((error: unknown) => {
        logger.error('failed to save removed provider', error);
      });
      return next;
    });
  }
  function persistModelMutation(
    mutate: (providers: AIProviderRef[]) => AIProviderRef[],
    errorMessage: string,
  ) {
    setProviders((prev) => {
      const next = mutate(prev);
      providersRef.current = next;
      const { savedSelection } = syncSelectionForProviders(next);
      void saveProviders(
        next,
        savedSelection,
        savedDefaultThinkingRef.current,
        savedImageGenerationDefaultsRef.current,
        {
          syncDraft: false,
          syncSaved: true,
        },
      ).catch((error: unknown) => {
        logger.error(errorMessage, error);
      });
      return next;
    });
  }
  function handleUpdateProviderUpstreamPrefixRules(
    providerId: string,
    rules: UpstreamPrefixRuleRef[],
  ) {
    persistModelMutation(
      (prev) =>
        prev.map((provider) =>
          provider.id === providerId ? { ...provider, upstreamPrefixRules: rules } : provider,
        ),
      'failed to save provider upstream prefix rules',
    );
  }
  function handleToggleModel(providerId: string, modelId: string) {
    persistModelMutation(
      (prev) => toggleProviderModel(prev, providerId, modelId),
      'failed to save toggled model',
    );
  }
  function handleAddModel(providerId: string, model: AIModelConfigItem) {
    persistModelMutation(
      (prev) => addProviderModel(prev, providerId, model),
      'failed to save added model',
    );
  }
  function handleUpdateModel(
    providerId: string,
    modelId: string,
    updates: Partial<AIModelConfigRef>,
  ) {
    persistModelMutation(
      (prev) => updateProviderModel(prev, providerId, modelId, updates),
      'failed to save updated model settings',
    );
  }
  function handleRemoveModel(providerId: string, modelId: string) {
    persistModelMutation(
      (prev) => removeProviderModel(prev, providerId, modelId),
      'failed to save removed model',
    );
  }
  /**
   * 把上游拉取到的模型批量并入指定 provider:上下文 / 能力 / 价格由本地同名模型迁移
   * (上游 `/models` 不返回这些字段),已存在的模型仅补齐缺失字段,最后一次性保存。
   */
  function handleImportUpstreamModels(providerId: string, models: UpstreamModelItem[]) {
    const items = toUpstreamModelConfigs(models);
    if (items.length === 0) return;
    persistModelMutation(
      (prev) => addProviderModels(prev, providerId, items),
      'failed to save upstream models',
    );
  }
  /** 批量更新多个模型的字段(合并为一次保存),用于「批量设置思考档位」。 */
  function handleBatchUpdateModels(
    providerId: string,
    updates: Array<{ modelId: string; updates: Partial<AIModelConfigItem> }>,
  ) {
    if (updates.length === 0) return;
    persistModelMutation(
      (prev) => batchUpdateProviderModels(prev, providerId, updates),
      'failed to save batch model updates',
    );
  }

  return {
    handleAddProvider,
    handleEditProvider,
    handleToggleProvider,
    handleRemoveProvider,
    handleUpdateProviderUpstreamPrefixRules,
    handleToggleModel,
    handleAddModel,
    handleUpdateModel,
    handleRemoveModel,
    handleImportUpstreamModels,
    handleBatchUpdateModels,
  };
}
