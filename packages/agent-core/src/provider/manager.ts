import {
  BUILTIN_PROVIDER_TYPES,
  type BuiltinProviderType,
  getBuiltinProviderPreset,
} from './presets.js';
import type { ProviderPersistenceAdapter } from './persistence.js';
import type {
  AIModelConfig,
  AIProvider,
  ActiveSelection,
  ProviderConfig,
  ProviderManager,
  ProviderType,
} from './types.js';
import {
  mergeBuiltinModels,
  normalizeOptionalTokenPrice,
  normalizeProviderBaseUrl,
} from './utils.js';
import * as ModelsDev from './models-dev.js';
import * as CanonicalModels from './canonical-models.js';
import * as Sub2ApiModels from './sub2api-models.js';
import {
  applyCanonicalModelAliases,
  buildCanonicalAliasIndex,
  deriveCanonicalLab,
  isOfficialProviderHost,
  type CanonicalAliasIndex,
} from './canonical-alias.js';

const cloneModel = (model: AIModelConfig): AIModelConfig => ({
  ...model,
  inputModalities: model.inputModalities ? [...model.inputModalities] : undefined,
  outputModalities: model.outputModalities ? [...model.outputModalities] : undefined,
  reasoningOptions: model.reasoningOptions?.map((option) => ({
    ...option,
    values: option.values ? [...option.values] : undefined,
  })),
  experimental: model.experimental ? { ...model.experimental } : undefined,
  modelsDevOptions: model.modelsDevOptions ? { ...model.modelsDevOptions } : undefined,
  thinking: model.thinking ? { ...model.thinking } : undefined,
  requestOverrides: model.requestOverrides
    ? {
        ...model.requestOverrides,
        headers: model.requestOverrides.headers ? { ...model.requestOverrides.headers } : undefined,
        body: model.requestOverrides.body ? { ...model.requestOverrides.body } : undefined,
        omitBodyKeys: model.requestOverrides.omitBodyKeys
          ? [...model.requestOverrides.omitBodyKeys]
          : undefined,
      }
    : undefined,
});

const cloneProvider = (provider: AIProvider): AIProvider => ({
  ...provider,
  oauth: provider.oauth ? { ...provider.oauth } : undefined,
  upstreamPrefixRules: provider.upstreamPrefixRules
    ? provider.upstreamPrefixRules.map((rule) => ({ ...rule }))
    : undefined,
  requestOverrides: provider.requestOverrides
    ? {
        ...provider.requestOverrides,
        headers: provider.requestOverrides.headers
          ? { ...provider.requestOverrides.headers }
          : undefined,
        body: provider.requestOverrides.body ? { ...provider.requestOverrides.body } : undefined,
        omitBodyKeys: provider.requestOverrides.omitBodyKeys
          ? [...provider.requestOverrides.omitBodyKeys]
          : undefined,
      }
    : undefined,
  defaultModels: provider.defaultModels.map((model) => cloneModel(model)),
});

const nowIso = (): string => new Date().toISOString();

const isBuiltinType = (type: ProviderType): type is BuiltinProviderType =>
  BUILTIN_PROVIDER_TYPES.includes(type as BuiltinProviderType);

export class ProviderManagerImpl implements ProviderManager {
  private readonly providerMap = new Map<string, AIProvider>();

  private active: ActiveSelection;

  private persistenceAdapter?: ProviderPersistenceAdapter;

  public constructor(initialConfig?: Partial<ProviderConfig>) {
    const initialProviders = initialConfig?.providers
      ? initialConfig.providers.map((provider) => cloneProvider(provider))
      : BUILTIN_PROVIDER_TYPES.map((type) => getBuiltinProviderPreset(type));

    for (const provider of initialProviders) {
      const normalized = {
        ...provider,
        baseUrl: normalizeProviderBaseUrl(provider.baseUrl),
      };
      this.providerMap.set(normalized.id, normalized);
    }

    this.active = initialConfig?.active ??
      this.pickFirstAvailableSelection() ?? {
        chat: { providerId: '', modelId: '' },
        fast: { providerId: '', modelId: '' },
      };

    this.ensureActiveSelectionValid();
  }

  public listProviders(): AIProvider[] {
    return Array.from(this.providerMap.values()).map((provider) => cloneProvider(provider));
  }

  public setPersistenceAdapter(adapter: ProviderPersistenceAdapter): void {
    if (this.persistenceAdapter === adapter) {
      return;
    }

    this.persistenceAdapter = adapter;
  }

  public addProviderFromPreset(type: ProviderType, overrides?: Partial<AIProvider>): AIProvider {
    const now = nowIso();
    const baseProvider = isBuiltinType(type)
      ? getBuiltinProviderPreset(type)
      : ({
          id: `custom-${now}`,
          type: 'custom' as const,
          name: '自定义渠道',
          enabled: true,
          baseUrl: '',
          defaultModels: [],
          createdAt: now,
          updatedAt: now,
        } satisfies AIProvider);

    const provider: AIProvider = {
      ...baseProvider,
      ...overrides,
      id: overrides?.id ?? baseProvider.id,
      type: baseProvider.type,
      baseUrl: normalizeProviderBaseUrl(overrides?.baseUrl ?? baseProvider.baseUrl),
      defaultModels: (overrides?.defaultModels ?? baseProvider.defaultModels).map((model) =>
        cloneModel(model),
      ),
      createdAt: baseProvider.createdAt,
      updatedAt: now,
    };

    this.providerMap.set(provider.id, provider);
    this.ensureActiveSelectionValid();
    return cloneProvider(provider);
  }

  public updateProvider(
    providerId: string,
    updates: Partial<Omit<AIProvider, 'id' | 'type' | 'defaultModels'>>,
  ): AIProvider {
    const current = this.getProviderOrThrow(providerId);
    const next: AIProvider = {
      ...current,
      ...updates,
      baseUrl: updates.baseUrl
        ? normalizeProviderBaseUrl(updates.baseUrl)
        : normalizeProviderBaseUrl(current.baseUrl),
      updatedAt: nowIso(),
    };

    this.providerMap.set(providerId, next);
    this.ensureActiveSelectionValid();
    return cloneProvider(next);
  }

  public removeProvider(providerId: string): boolean {
    const removed = this.providerMap.delete(providerId);
    if (removed) {
      this.ensureActiveSelectionValid();
    }
    return removed;
  }

  public toggleProviderEnabled(providerId: string, enabled?: boolean): AIProvider {
    const provider = this.getProviderOrThrow(providerId);
    const next: AIProvider = {
      ...provider,
      enabled: enabled ?? !provider.enabled,
      updatedAt: nowIso(),
    };
    this.providerMap.set(providerId, next);
    this.ensureActiveSelectionValid();
    return cloneProvider(next);
  }

  public addModel(providerId: string, model: AIModelConfig): AIProvider {
    const provider = this.getProviderOrThrow(providerId);
    if (provider.defaultModels.some((item) => item.id === model.id)) {
      throw new Error(`Model already exists: ${model.id}`);
    }

    const next: AIProvider = {
      ...provider,
      defaultModels: [...provider.defaultModels.map((item) => cloneModel(item)), cloneModel(model)],
      updatedAt: nowIso(),
    };
    this.providerMap.set(providerId, next);
    this.ensureActiveSelectionValid();
    return cloneProvider(next);
  }

  public updateModel(
    providerId: string,
    modelId: string,
    updates: Partial<AIModelConfig>,
  ): AIProvider {
    const provider = this.getProviderOrThrow(providerId);

    let found = false;
    const models = provider.defaultModels.map((model) => {
      if (model.id !== modelId) {
        return cloneModel(model);
      }
      found = true;
      return {
        ...cloneModel(model),
        ...updates,
        id: model.id,
      };
    });

    if (!found) {
      throw new Error(`Model not found: ${modelId}`);
    }

    const next: AIProvider = {
      ...provider,
      defaultModels: models,
      updatedAt: nowIso(),
    };
    this.providerMap.set(providerId, next);
    this.ensureActiveSelectionValid();
    return cloneProvider(next);
  }

  public removeModel(providerId: string, modelId: string): AIProvider {
    const provider = this.getProviderOrThrow(providerId);
    const models = provider.defaultModels
      .filter((model) => model.id !== modelId)
      .map((model) => cloneModel(model));

    if (models.length === provider.defaultModels.length) {
      throw new Error(`Model not found: ${modelId}`);
    }

    const next: AIProvider = {
      ...provider,
      defaultModels: models,
      updatedAt: nowIso(),
    };
    this.providerMap.set(providerId, next);
    this.ensureActiveSelectionValid();
    return cloneProvider(next);
  }

  public toggleModelEnabled(providerId: string, modelId: string, enabled?: boolean): AIProvider {
    const provider = this.getProviderOrThrow(providerId);
    let found = false;
    const models = provider.defaultModels.map((model) => {
      if (model.id !== modelId) {
        return cloneModel(model);
      }
      found = true;
      return {
        ...cloneModel(model),
        enabled: enabled ?? !model.enabled,
      };
    });

    if (!found) {
      throw new Error(`Model not found: ${modelId}`);
    }

    const next: AIProvider = {
      ...provider,
      defaultModels: models,
      updatedAt: nowIso(),
    };
    this.providerMap.set(providerId, next);
    this.ensureActiveSelectionValid();
    return cloneProvider(next);
  }

  public setActiveChat(providerId: string, modelId: string): ActiveSelection {
    this.assertProviderModelAvailable(providerId, modelId);
    this.active = {
      ...this.active,
      chat: { providerId, modelId },
    };
    return this.getActiveSelection();
  }

  public setActiveFast(providerId: string, modelId: string): ActiveSelection {
    this.assertProviderModelAvailable(providerId, modelId);
    this.active = {
      ...this.active,
      fast: { providerId, modelId },
    };
    return this.getActiveSelection();
  }

  /**
   * 整体套用一份 ActiveSelection，并立即按当前 provider/model 清单归一化
   * （失效选择回退到首个可用项，fast 为空视为「已关闭」）。
   *
   * 读取路径必须先完成目录同步（`syncFromModelsDev` / `syncBuiltinPresets`）再调用：
   * 落库只保留用户覆写项，catalog 派生模型在同步后才会回到 provider 列表；若在
   * 构造期就传入选择，这些模型尚未补回，选择会被误判失效并静默回退到 fallback。
   */
  public applyActiveSelection(selection: ActiveSelection): ActiveSelection {
    this.active = {
      ...selection,
      chat: { ...selection.chat },
      fast: { ...selection.fast },
      ...(selection.compaction ? { compaction: { ...selection.compaction } } : {}),
      ...(selection.image ? { image: { ...selection.image } } : {}),
    };
    this.ensureActiveSelectionValid();
    return this.getActiveSelection();
  }

  public getChatProviderConfig(): { provider: AIProvider; model: AIModelConfig } {
    return this.getSelectionConfig(this.active.chat.providerId, this.active.chat.modelId);
  }

  public getFastProviderConfig(): { provider: AIProvider; model: AIModelConfig } {
    return this.getSelectionConfig(this.active.fast.providerId, this.active.fast.modelId);
  }

  public syncBuiltinPresets(): AIProvider[] {
    return this.syncProviderCatalog(
      ModelsDev.getSync() ?? undefined,
      undefined,
      Sub2ApiModels.getSync() ?? undefined,
    );
  }

  public async syncFromModelsDev(): Promise<AIProvider[]> {
    const [data, canonical, sub2api] = await Promise.all([
      ModelsDev.get(),
      CanonicalModels.get(),
      Sub2ApiModels.get(),
    ]);
    return this.syncProviderCatalog(data, canonical, sub2api);
  }

  private resolveAliasLab(
    aliasIndex: CanonicalAliasIndex | null,
    existing: AIProvider,
    builtin: AIProvider,
    liveProvider?: ModelsDev.ModelsDevProvider,
  ): string | null {
    if (!aliasIndex) return null;
    if (isOfficialProviderHost(existing.baseUrl, builtin.baseUrl)) return null;
    return deriveCanonicalLab(aliasIndex, Object.keys(liveProvider?.models ?? {}));
  }

  private syncProviderCatalog(
    data?: ModelsDev.ModelsDevData,
    canonical?: CanonicalModels.CanonicalModelsData,
    sub2api?: Sub2ApiModels.Sub2ApiModelsData,
  ): AIProvider[] {
    const aliasIndex = canonical ? buildCanonicalAliasIndex(canonical) : null;
    const sub2apiByProvider = sub2api
      ? Sub2ApiModels.mapSub2ApiModelsByProvider(sub2api)
      : undefined;

    for (const type of BUILTIN_PROVIDER_TYPES) {
      const builtin = getBuiltinProviderPreset(type);
      const liveProvider = ModelsDev.resolveModelsDevProvider(data, type, builtin.id);
      const builtinModels = this.buildBuiltinModelsFromCatalog(
        builtin,
        liveProvider,
        sub2apiByProvider?.[type],
      );
      const existing = Array.from(this.providerMap.values()).find(
        (provider) => provider.type === type,
      );

      if (!existing) {
        this.providerMap.set(builtin.id, {
          ...builtin,
          defaultModels: builtinModels,
        });
        continue;
      }

      const aliasLab = this.resolveAliasLab(aliasIndex, existing, builtin, liveProvider);
      const configuredModels = existing.defaultModels.filter((model) =>
        this.isSupportedBuiltinModelId(type, model.id),
      );
      const next: AIProvider = {
        ...existing,
        name: builtin.name,
        baseUrl: normalizeProviderBaseUrl(existing.baseUrl || builtin.baseUrl),
        apiKeyEnv: existing.apiKeyEnv ?? builtin.apiKeyEnv,
        defaultModels: mergeBuiltinModels(
          aliasLab && aliasIndex
            ? applyCanonicalModelAliases(builtinModels, aliasIndex, aliasLab)
            : builtinModels,
          aliasLab && aliasIndex
            ? applyCanonicalModelAliases(configuredModels, aliasIndex, aliasLab)
            : configuredModels,
        ),
        updatedAt: nowIso(),
      };

      this.providerMap.set(existing.id, next);
    }

    this.ensureActiveSelectionValid();
    return this.listProviders();
  }

  private buildBuiltinModelsFromCatalog(
    builtin: AIProvider,
    liveProvider?: ModelsDev.ModelsDevProvider,
    sub2apiModels?: AIModelConfig[],
  ): AIModelConfig[] {
    const builtinModels = builtin.defaultModels.map((model) => cloneModel(model));
    const sub2apiById = new Map(
      (sub2apiModels ?? []).map((model) => [model.id.toLowerCase(), model]),
    );
    const withSub2Api = (model: AIModelConfig): AIModelConfig =>
      this.mergeSub2ApiModelIntoConfig(model, sub2apiById.get(model.id.toLowerCase()));

    if (!liveProvider) {
      const merged = builtinModels.map(withSub2Api);
      return [
        ...merged,
        ...this.buildExtraSub2ApiModels(builtin, sub2apiModels, new Set(), merged),
      ];
    }

    const liveModels = liveProvider.models ?? {};
    const builtinIds = new Set(builtinModels.map((model) => model.id.toLowerCase()));
    const mergedBuiltin = builtinModels.map((model) =>
      withSub2Api(this.mergeLiveModelIntoConfig(model, liveModels[model.id])),
    );

    const extraLiveModels = Object.entries(liveModels)
      .filter(
        ([modelId, model]) =>
          !builtinIds.has(modelId.toLowerCase()) &&
          model.status !== 'deprecated' &&
          this.isSupportedBuiltinModelId(builtin.id as BuiltinProviderType, modelId),
      )
      .sort(([leftId, left], [rightId, right]) =>
        (left.name ?? leftId).localeCompare(right.name ?? rightId),
      )
      .map(([modelId, model]) => withSub2Api(this.createModelFromCatalog(modelId, model)));

    const existingIds = new Set<string>([
      ...builtinIds,
      ...Object.keys(liveModels).map((modelId) => modelId.toLowerCase()),
    ]);
    const knownModels = [...mergedBuiltin, ...extraLiveModels];
    const extraSub2ApiModels = this.buildExtraSub2ApiModels(
      builtin,
      sub2apiModels,
      existingIds,
      knownModels,
    );

    return [...mergedBuiltin, ...extraLiveModels, ...extraSub2ApiModels];
  }

  /**
   * 仅把 Sub2API 目录里「本地目录尚无」的模型追加进当前 provider，避免重复。
   * 已知模型（mergedModels）不再追加，只由 {@link mergeSub2ApiModelIntoConfig} 补缺失字段。
   */
  private buildExtraSub2ApiModels(
    builtin: AIProvider,
    sub2apiModels: AIModelConfig[] | undefined,
    existingIds: Set<string>,
    mergedModels: AIModelConfig[],
  ): AIModelConfig[] {
    if (!sub2apiModels || sub2apiModels.length === 0) {
      return [];
    }
    const knownIds = new Set<string>([
      ...existingIds,
      ...mergedModels.map((model) => model.id.toLowerCase()),
    ]);
    return sub2apiModels
      .filter(
        (model) =>
          !knownIds.has(model.id.toLowerCase()) &&
          this.isSupportedBuiltinModelId(builtin.id as BuiltinProviderType, model.id),
      )
      .sort((left, right) => left.label.localeCompare(right.label))
      .map((model) => cloneModel(model));
  }

  /**
   * 把 Sub2API 目录的同名模型元数据补进已有配置：只填缺失字段，不覆盖
   * models.dev / 内置目录已经给出的值；`supportsImageGeneration` 取或，
   * 让目录里新补的生图能力不会被旧值抹掉。
   */
  private mergeSub2ApiModelIntoConfig(model: AIModelConfig, live?: AIModelConfig): AIModelConfig {
    if (!live) {
      return model;
    }

    return {
      ...model,
      contextWindow: model.contextWindow ?? live.contextWindow,
      maxOutputTokens: model.maxOutputTokens ?? live.maxOutputTokens,
      supportsTools: model.supportsTools ?? live.supportsTools,
      supportsVision: model.supportsVision ?? live.supportsVision,
      supportsThinking: model.supportsThinking ?? live.supportsThinking,
      supportsImageGeneration:
        model.supportsImageGeneration === true || live.supportsImageGeneration === true,
      supportsImageGeneration4K: model.supportsImageGeneration4K ?? live.supportsImageGeneration4K,
      supportsAttachments: model.supportsAttachments ?? live.supportsAttachments,
      supportsStructuredOutput: model.supportsStructuredOutput ?? live.supportsStructuredOutput,
      supportsTemperature: model.supportsTemperature ?? live.supportsTemperature,
      supportsAudioInput: model.supportsAudioInput ?? live.supportsAudioInput,
      supportsVideoInput: model.supportsVideoInput ?? live.supportsVideoInput,
      supportsAudioOutput: model.supportsAudioOutput ?? live.supportsAudioOutput,
      supportsVideoGeneration: model.supportsVideoGeneration ?? live.supportsVideoGeneration,
      inputModalities: model.inputModalities ?? live.inputModalities,
      outputModalities: model.outputModalities ?? live.outputModalities,
      reasoningOptions: model.reasoningOptions ?? live.reasoningOptions,
      inputPricePerMillion: model.inputPricePerMillion ?? live.inputPricePerMillion,
      outputPricePerMillion: model.outputPricePerMillion ?? live.outputPricePerMillion,
      cacheReadPricePerMillion: model.cacheReadPricePerMillion ?? live.cacheReadPricePerMillion,
      cacheWritePricePerMillion: model.cacheWritePricePerMillion ?? live.cacheWritePricePerMillion,
    };
  }

  private mergeLiveModelIntoConfig(
    model: AIModelConfig,
    live?: ModelsDev.ModelsDevModel,
  ): AIModelConfig {
    if (!live) {
      return model;
    }

    const liveModel = ModelsDev.mapModelsDevModel(model.id, live);
    return {
      ...model,
      ...liveModel,
      label: model.label || live.name || model.id,
      enabled: model.enabled,
      contextWindow: live.limit?.context ?? model.contextWindow,
      maxOutputTokens: live.limit?.output ?? model.maxOutputTokens,
      supportsTools: live.tool_call ?? model.supportsTools,
      supportsThinking: live.reasoning ?? model.supportsThinking,
      supportsVision: live.modalities?.input
        ? live.modalities.input.includes('image')
        : model.supportsVision,
      // 两处取或：models.dev 未声明输出模态时会给出 false，直接赋值会抹掉内置生图标记。
      supportsImageGeneration:
        model.supportsImageGeneration === true ||
        (live.modalities?.output?.includes('image') ?? false),
      inputPricePerMillion:
        normalizeOptionalTokenPrice(live.cost?.input) ?? model.inputPricePerMillion,
      outputPricePerMillion:
        normalizeOptionalTokenPrice(live.cost?.output) ?? model.outputPricePerMillion,
      cacheReadPricePerMillion:
        normalizeOptionalTokenPrice(live.cost?.cache_read) ?? model.cacheReadPricePerMillion,
      cacheWritePricePerMillion:
        normalizeOptionalTokenPrice(live.cost?.cache_write) ?? model.cacheWritePricePerMillion,
    };
  }

  private isSupportedBuiltinModelId(type: BuiltinProviderType, modelId: string): boolean {
    if (type === 'openai' && modelId === 'gpt-5.1-nano') {
      return false;
    }

    return true;
  }

  private createModelFromCatalog(modelId: string, live: ModelsDev.ModelsDevModel): AIModelConfig {
    return ModelsDev.mapModelsDevModel(modelId, live);
  }

  public getConfig(): ProviderConfig {
    return {
      providers: this.listProviders(),
      active: this.getActiveSelection(),
    };
  }

  private getProviderOrThrow(providerId: string): AIProvider {
    const provider = this.providerMap.get(providerId);
    if (!provider) {
      throw new Error(`Provider not found: ${providerId}`);
    }
    return provider;
  }

  private assertProviderModelAvailable(providerId: string, modelId: string): void {
    const provider = this.getProviderOrThrow(providerId);
    if (!provider.enabled) {
      throw new Error(`Provider is disabled: ${providerId}`);
    }

    const model = provider.defaultModels.find((item) => item.id === modelId);
    if (!model) {
      throw new Error(`Model not found: ${modelId}`);
    }
    if (!model.enabled) {
      throw new Error(`Model is disabled: ${modelId}`);
    }
  }

  private getSelectionConfig(
    providerId: string,
    modelId: string,
  ): { provider: AIProvider; model: AIModelConfig } {
    const provider = this.getProviderOrThrow(providerId);
    const model = provider.defaultModels.find((item) => item.id === modelId);
    if (!model) {
      throw new Error(`Model not found: ${modelId}`);
    }

    return {
      provider: cloneProvider(provider),
      model: cloneModel(model),
    };
  }

  private ensureActiveSelectionValid(): void {
    const chatValid = this.isSelectionValid(this.active.chat);
    // Fast selection: when the user explicitly sets fast to empty
    // (providerId=''), preserve it as-is — this means "Fast disabled".
    // Only fallback when fast was never set (undefined) or points to
    // a now-deleted provider/model.
    const fastIsEmpty = !this.active.fast.providerId && !this.active.fast.modelId;
    const fastValid = fastIsEmpty || this.isSelectionValid(this.active.fast);
    const fallback = this.pickFirstAvailableSelection();
    const modelFallback = this.pickFirstAvailableModelSelection();
    const imageFallback = this.pickFirstAvailableModelSelection({
      capability: 'supportsImageGeneration',
    });
    const compactionValid = this.active.compaction
      ? this.isSelectionValid(this.active.compaction)
      : false;
    const imageValid = this.active.image
      ? this.isSelectionValid(this.active.image, { capability: 'supportsImageGeneration' })
      : false;

    if (!fallback) {
      this.active = {
        chat: { providerId: '', modelId: '' },
        fast: { providerId: '', modelId: '' },
      };
      return;
    }

    this.active = {
      chat: chatValid ? this.active.chat : fallback.chat,
      fast: fastIsEmpty
        ? { providerId: '', modelId: '' }
        : fastValid
          ? this.active.fast
          : fallback.fast,
      ...(this.active.compaction
        ? compactionValid
          ? { compaction: this.active.compaction }
          : modelFallback
            ? { compaction: modelFallback }
            : {}
        : {}),
      ...(this.active.image
        ? imageValid
          ? { image: this.active.image }
          : imageFallback
            ? { image: imageFallback }
            : {}
        : imageFallback
          ? { image: imageFallback }
          : {}),
    };
  }

  private isSelectionValid(
    selection: { providerId: string; modelId: string },
    options?: { capability?: 'supportsImageGeneration' },
  ): boolean {
    const provider = this.providerMap.get(selection.providerId);
    if (!provider || !provider.enabled) {
      return false;
    }

    return provider.defaultModels.some(
      (model) =>
        model.id === selection.modelId &&
        model.enabled &&
        (options?.capability ? model[options.capability] === true : true),
    );
  }

  private pickFirstAvailableSelection(): ActiveSelection | undefined {
    const candidates = Array.from(this.providerMap.values())
      .map((provider) => this.pickFirstAvailableModelSelectionForProvider(provider))
      .filter((item): item is { providerId: string; modelId: string } => item !== undefined);

    const first = candidates[0];
    if (!first) {
      return undefined;
    }

    return {
      chat: first,
      fast: candidates[1] ?? first,
    };
  }

  private pickFirstAvailableModelSelection(options?: {
    capability?: 'supportsImageGeneration';
  }): { providerId: string; modelId: string } | undefined {
    return Array.from(this.providerMap.values())
      .map((provider) => this.pickFirstAvailableModelSelectionForProvider(provider, options))
      .find((selection) => selection !== undefined);
  }

  private pickFirstAvailableModelSelectionForProvider(
    provider: AIProvider,
    options?: { capability?: 'supportsImageGeneration' },
  ): { providerId: string; modelId: string } | undefined {
    if (!provider.enabled) {
      return undefined;
    }

    const model = provider.defaultModels.find(
      (item) => item.enabled && (options?.capability ? item[options.capability] === true : true),
    );
    return model ? { providerId: provider.id, modelId: model.id } : undefined;
  }

  private getActiveSelection(): ActiveSelection {
    return {
      chat: { ...this.active.chat },
      fast: { ...this.active.fast },
      ...(this.active.compaction ? { compaction: { ...this.active.compaction } } : {}),
      ...(this.active.image ? { image: { ...this.active.image } } : {}),
    };
  }
}
