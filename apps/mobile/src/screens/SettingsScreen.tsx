import { useCallback, useMemo, useState, useEffect } from 'react';
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  StyleSheet,
  ScrollView,
  Alert,
  Switch,
} from 'react-native';
import { useFocusEffect, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useAuthStore } from '../store/auth';
import type { ActiveSelection, AIProvider } from '@openAwork/agent-core';
import {
  IMAGE_GENERATION_SIZE_PRESET_GROUPS,
  resolveImageGenerationSizePresetId,
  validateImageGenerationSize,
} from '@openAwork/shared';
import { useOtaUpdate } from '../hooks/useOtaUpdate';
import { DEFAULT_MOBILE_GATEWAY_URL } from '../store/auth';
import ExpoPersistenceAdapter, {
  buildMobileProviderConfig,
  DEFAULT_MOBILE_IMAGE_GENERATION_DEFAULTS,
  getDefaultMobileModelId,
  loadImageGenerationDefaults,
  restoreMobileProviderSelection,
  saveImageGenerationDefaults,
  type MobileImageGenerationDefaults,
} from '../store/providerPersistence';
import {
  DEFAULT_COMPACTION_POLICY,
  deriveImageProviderOptions,
  discoverProvidersOnGateway,
  fetchUpstreamModelsOnGateway,
  getCompactionSettingsOnGateway,
  importProviderFromModelsDevOnGateway,
  isProviderBaseUrlRequired,
  loadGatewayProvidersOnGateway,
  mergeGatewayProvidersForSave,
  mergeProviderOptions,
  parseGatewayProvidersResponse,
  putCompactionSettingsOnGateway,
  putModelContextOnGateway,
  putProviderFastModeOnGateway,
  resolveMobileProviderDefaultModelId,
  resolveMobileProviderOption,
  saveProviderConfigOnGateway,
  syncModelsCatalogOnGateway,
  testProviderOnGateway,
  validateCompactionBufferInput,
  validateProviderBaseUrlInput,
  validateContextWindowInput,
  validateRecentMessagesKeptInput,
  type CompactionPolicy,
  type DiscoveredProviderSummary,
  type DiscoverProvidersSummary,
  type MobileImageProviderOption,
  type MobileProviderOption,
  type ModelContextUpdateSummary,
  type ProviderTestSummary,
  type SyncCatalogSummary,
  type UpstreamModelsSummary,
} from '../providers/providerSettingsGateway';
import {
  MOBILE_DEFAULT_IMAGE_PROVIDER_ID,
  MOBILE_IMAGE_MODEL_ID_BY_PROVIDER,
  MOBILE_PROVIDER_PRESETS,
} from '../providers/providerPresets';
import {
  fetchMcpServersFromGateway,
  toMcpServerSummaries,
  type McpServerSummary,
} from '../settings/mcp-servers';
import { Screen } from '../components/Screen';
import { Chip, PageHeader, PrimaryButton, SecondaryButton, SurfaceCard } from '../components/ui';
import { useBottomNavContentInset } from '../layout/use-bottom-nav-inset';
import { colors } from '../theme/colors';
import { radii } from '../theme/radii';
import { textPresets } from '../theme/typography';

const FALLBACK_PROVIDER_OPTION = mergeProviderOptions([])[0] as MobileProviderOption;

const FALLBACK_IMAGE_PROVIDER: MobileImageProviderOption = {
  id: MOBILE_DEFAULT_IMAGE_PROVIDER_ID,
  name: 'OpenAI',
  baseUrl: '',
  modelId: MOBILE_IMAGE_MODEL_ID_BY_PROVIDER[MOBILE_DEFAULT_IMAGE_PROVIDER_ID] ?? 'gpt-image-2',
  modelLabel: 'GPT Image 2',
  imageModelCount: 1,
  isFallback: true,
};

const persistence = new ExpoPersistenceAdapter();

interface SettingsScreenProps {
  onLogout?: () => void;
}

function SectionTitle({ title }: { title: string }) {
  return <Text style={styles.sectionTitle}>{title}</Text>;
}

function LinkRow({
  icon,
  title,
  subtitle,
  onPress,
  trailing,
}: {
  icon: keyof typeof Ionicons.glyphMap;
  title: string;
  subtitle?: string;
  onPress?: () => void;
  trailing?: string;
}) {
  return (
    <TouchableOpacity style={styles.linkRow} onPress={onPress} activeOpacity={0.7}>
      <View style={styles.linkIcon}>
        <Ionicons name={icon} size={16} color={colors.accent} />
      </View>
      <View style={styles.linkText}>
        <Text style={styles.linkTitle}>{title}</Text>
        {subtitle ? <Text style={styles.linkSubtitle}>{subtitle}</Text> : null}
      </View>
      {trailing ? <Text style={styles.linkTrailing}>{trailing}</Text> : null}
      <Ionicons name="chevron-forward" size={16} color={colors.textSubtle} />
    </TouchableOpacity>
  );
}

export function SettingsScreen({ onLogout }: SettingsScreenProps) {
  const router = useRouter();
  const { accessToken, gatewayUrl, setGatewayUrl, customBaseUrl, setCustomBaseUrl, logout } =
    useAuthStore();
  const { state: otaState, checkAndApply, applyUpdate } = useOtaUpdate();
  const [gatewayInput, setGatewayInput] = useState(gatewayUrl);
  const [customBaseUrlInput, setCustomBaseUrlInput] = useState(customBaseUrl);
  const [gatewayProviders, setGatewayProviders] = useState<AIProvider[] | null>(null);
  const [persistedProviders, setPersistedProviders] = useState<AIProvider[]>([]);
  const [selectedProviderId, setSelectedProviderId] = useState<string>(
    MOBILE_PROVIDER_PRESETS[0].id,
  );
  const [apiKey, setApiKey] = useState('');
  const [modelId, setModelId] = useState(() =>
    getDefaultMobileModelId(MOBILE_PROVIDER_PRESETS[0].id),
  );
  const [testBusy, setTestBusy] = useState(false);
  const [testResult, setTestResult] = useState<ProviderTestSummary | null>(null);
  const [catalogSyncBusy, setCatalogSyncBusy] = useState(false);
  const [catalogSyncResult, setCatalogSyncResult] = useState<SyncCatalogSummary | null>(null);
  const [upstreamBusy, setUpstreamBusy] = useState(false);
  const [upstreamResult, setUpstreamResult] = useState<UpstreamModelsSummary | null>(null);
  const [fastModeEnabled, setFastModeEnabled] = useState(false);
  const [fastModeBusy, setFastModeBusy] = useState(false);
  const [fastModeError, setFastModeError] = useState<string | null>(null);
  const [contextWindowInput, setContextWindowInput] = useState('');
  const [contextBusy, setContextBusy] = useState(false);
  const [contextResult, setContextResult] = useState<ModelContextUpdateSummary | null>(null);
  const [discoverBusy, setDiscoverBusy] = useState(false);
  const [discoverResult, setDiscoverResult] = useState<DiscoverProvidersSummary | null>(null);
  const [importingProviderId, setImportingProviderId] = useState<string | null>(null);
  const [importFeedback, setImportFeedback] = useState<{ ok: boolean; message: string } | null>(
    null,
  );
  const [importedProviderIds, setImportedProviderIds] = useState<string[]>([]);
  const [compactionSettings, setCompactionSettings] = useState<CompactionPolicy>(() => ({
    ...DEFAULT_COMPACTION_POLICY,
  }));
  const [compactionSavedSettings, setCompactionSavedSettings] = useState<CompactionPolicy>(() => ({
    ...DEFAULT_COMPACTION_POLICY,
  }));
  const [compactionRecentInput, setCompactionRecentInput] = useState(
    String(DEFAULT_COMPACTION_POLICY.recentMessagesKept),
  );
  const [compactionBufferInput, setCompactionBufferInput] = useState('');
  const [compactionLoading, setCompactionLoading] = useState(false);
  const [compactionSaving, setCompactionSaving] = useState(false);
  const [compactionLoadError, setCompactionLoadError] = useState<string | null>(null);
  const [compactionSaveError, setCompactionSaveError] = useState<string | null>(null);
  const [compactionSaveSuccess, setCompactionSaveSuccess] = useState<string | null>(null);
  const [selectedImageProviderId, setSelectedImageProviderId] = useState<string>(
    MOBILE_DEFAULT_IMAGE_PROVIDER_ID,
  );
  const [providerBaseUrlInput, setProviderBaseUrlInput] = useState('');
  const [providerEnabledInput, setProviderEnabledInput] = useState(true);
  const [imageDefaults, setImageDefaults] = useState<MobileImageGenerationDefaults>(
    DEFAULT_MOBILE_IMAGE_GENERATION_DEFAULTS,
  );
  const [mcpServers, setMcpServers] = useState<McpServerSummary[]>([]);
  const bottomInset = useBottomNavContentInset();

  const providerOptions = useMemo<MobileProviderOption[]>(() => {
    if (gatewayProviders !== null) {
      return mergeProviderOptions(gatewayProviders, { source: 'gateway' });
    }
    if (persistedProviders.length > 0) {
      return mergeProviderOptions(persistedProviders, { source: 'local' });
    }
    return mergeProviderOptions([]);
  }, [gatewayProviders, persistedProviders]);
  const selectedProvider =
    resolveMobileProviderOption(providerOptions, selectedProviderId) ??
    providerOptions[0] ??
    FALLBACK_PROVIDER_OPTION;
  const imageProviderOptions = useMemo(
    () => deriveImageProviderOptions(providerOptions),
    [providerOptions],
  );
  const selectedImageProvider =
    imageProviderOptions.find((provider) => provider.id === selectedImageProviderId) ??
    imageProviderOptions[0] ??
    FALLBACK_IMAGE_PROVIDER;
  const imageModelIdByProvider = useMemo(
    () =>
      Object.fromEntries(
        imageProviderOptions.map((provider) => [provider.id, provider.modelId] as const),
      ),
    [imageProviderOptions],
  );
  const selectedProviderDefaultModelId =
    resolveMobileProviderDefaultModelId(selectedProvider) ??
    getDefaultMobileModelId(selectedProvider.id);

  useEffect(() => {
    setGatewayInput(gatewayUrl);
  }, [gatewayUrl]);

  useEffect(() => {
    setCustomBaseUrlInput(customBaseUrl);
  }, [customBaseUrl]);

  useEffect(() => {
    setProviderBaseUrlInput(selectedProvider.baseUrl ?? '');
    setProviderEnabledInput(selectedProvider.enabled);
  }, [selectedProvider.id, selectedProvider.baseUrl, selectedProvider.enabled]);

  useEffect(() => {
    if (
      imageProviderOptions.length > 0 &&
      !imageProviderOptions.some((provider) => provider.id === selectedImageProviderId)
    ) {
      setSelectedImageProviderId(selectedImageProvider.id);
    }
  }, [imageProviderOptions, selectedImageProvider.id, selectedImageProviderId]);

  useEffect(() => {
    let cancelled = false;

    const loadPersistedSettings = async () => {
      const config = await persistence.loadProviderConfig();
      const parsedPersisted = config
        ? parseGatewayProvidersResponse({ providers: config.providers })
        : null;
      const selectedProviderIdRaw = config?.active.chat.providerId ?? MOBILE_PROVIDER_PRESETS[0].id;
      const storedApiKey = await persistence.loadApiKey(selectedProviderIdRaw);
      const restored = restoreMobileProviderSelection(config, storedApiKey);
      const storedImageDefaults = await loadImageGenerationDefaults();

      if (cancelled) return;

      if (parsedPersisted?.ok && parsedPersisted.providers.length > 0) {
        setPersistedProviders(parsedPersisted.providers);
      }
      setSelectedProviderId(restored.selectedProviderId);
      setSelectedImageProviderId(restored.imageProviderId);
      setApiKey(restored.apiKey);
      setImageDefaults(storedImageDefaults);
    };

    void loadPersistedSettings();

    return () => {
      cancelled = true;
    };
  }, []);

  useFocusEffect(
    useCallback(() => {
      if (!accessToken || !gatewayUrl) {
        setMcpServers([]);
        return;
      }
      let cancelled = false;
      void fetchMcpServersFromGateway(gatewayUrl, accessToken)
        .then((payload) => {
          if (!cancelled) {
            setMcpServers(toMcpServerSummaries(payload.servers));
          }
        })
        .catch((error: unknown) => {
          console.warn('[settings] 加载 MCP 服务摘要失败', error);
        });
      return () => {
        cancelled = true;
      };
    }, [accessToken, gatewayUrl]),
  );

  useFocusEffect(
    useCallback(() => {
      if (!accessToken || !gatewayUrl) {
        setGatewayProviders(null);
        setFastModeEnabled(false);
        return;
      }
      let cancelled = false;
      void loadGatewayProvidersOnGateway({ gatewayUrl, token: accessToken })
        .then((result) => {
          if (cancelled) return;
          if (!result.ok) {
            console.warn('[settings] 加载 Provider 配置失败', result.message);
            // 网关不可用时回退到本地持久化配置，避免继续展示过期的网关列表。
            setGatewayProviders(null);
            return;
          }
          setGatewayProviders(result.providers);
          const openaiProvider =
            result.providers.find((provider) => provider.id === 'openai') ??
            result.providers.find((provider) => provider.type === 'openai');
          if (openaiProvider) {
            setFastModeEnabled(openaiProvider.openaiFastMode === true);
          }
        })
        .catch((error: unknown) => {
          console.warn('[settings] 加载 Provider 配置失败', error);
        });
      return () => {
        cancelled = true;
      };
    }, [accessToken, gatewayUrl]),
  );

  const loadCompactionSettings = useCallback(
    async (isCancelled?: () => boolean) => {
      if (!accessToken || !gatewayUrl) {
        if (!isCancelled?.()) {
          setCompactionSettings({ ...DEFAULT_COMPACTION_POLICY });
          setCompactionSavedSettings({ ...DEFAULT_COMPACTION_POLICY });
          setCompactionRecentInput(String(DEFAULT_COMPACTION_POLICY.recentMessagesKept));
          setCompactionBufferInput('');
          setCompactionLoading(false);
          setCompactionLoadError(null);
          setCompactionSaveError(null);
          setCompactionSaveSuccess(null);
        }
        return;
      }
      setCompactionLoading(true);
      setCompactionLoadError(null);
      setCompactionSaveError(null);
      setCompactionSaveSuccess(null);
      try {
        const result = await getCompactionSettingsOnGateway({
          gatewayUrl,
          token: accessToken,
        });
        if (isCancelled?.()) return;
        if (!result.ok) {
          setCompactionLoadError(result.message ?? '读取会话压缩设置失败');
          return;
        }
        setCompactionSettings(result.settings);
        setCompactionSavedSettings(result.settings);
        setCompactionRecentInput(String(result.settings.recentMessagesKept));
        setCompactionBufferInput(
          result.settings.buffer === undefined ? '' : String(result.settings.buffer),
        );
      } finally {
        if (!isCancelled?.()) {
          setCompactionLoading(false);
        }
      }
    },
    [accessToken, gatewayUrl],
  );

  useFocusEffect(
    useCallback(() => {
      let cancelled = false;
      void loadCompactionSettings(() => cancelled);
      return () => {
        cancelled = true;
      };
    }, [loadCompactionSettings]),
  );

  useEffect(() => {
    let cancelled = false;

    const loadApiKeyForProvider = async () => {
      const storedApiKey = await persistence.loadApiKey(selectedProvider.id);
      if (!cancelled) {
        setApiKey(storedApiKey ?? '');
      }
    };

    void loadApiKeyForProvider();

    return () => {
      cancelled = true;
    };
  }, [selectedProvider.id]);

  useEffect(() => {
    setModelId(selectedProviderDefaultModelId);
    setTestResult(null);
    setUpstreamResult(null);
    setContextResult(null);
    setContextWindowInput('');
    setFastModeError(null);
  }, [selectedProvider.id, selectedProviderDefaultModelId]);

  useEffect(() => {
    if (selectedProvider.type === 'openai') {
      setFastModeEnabled(selectedProvider.openaiFastMode);
    }
  }, [selectedProvider.id, selectedProvider.type, selectedProvider.openaiFastMode]);

  const saveGateway = async () => {
    await setGatewayUrl(gatewayInput.trim());
    Alert.alert('已保存', '网关地址已更新');
  };

  const saveCustomBaseUrlFn = async () => {
    await setCustomBaseUrl(customBaseUrlInput.trim());
    Alert.alert('已保存', '自定义域名已更新');
  };

  const saveProvider = async () => {
    const sizeValidation = validateImageGenerationSize(imageDefaults.size);
    if (!sizeValidation.valid) {
      Alert.alert('图片尺寸无效', sizeValidation.message ?? '请输入合法的自定义尺寸');
      return;
    }

    const baseUrlValidation = validateProviderBaseUrlInput(providerBaseUrlInput, {
      allowEmpty: !isProviderBaseUrlRequired(selectedProvider),
      requiredMessage: `${selectedProvider.name} 需要填写 http(s) 基础地址。`,
    });
    if (!baseUrlValidation.valid) {
      Alert.alert('基础地址无效', baseUrlValidation.message ?? '请输入合法的 http(s) 基础地址');
      return;
    }
    const baseUrlOverride =
      baseUrlValidation.value.length > 0 ? baseUrlValidation.value : undefined;

    const trimmedApiKey = apiKey.trim();
    // 留空保存语义为「保留现有密钥」：读取本机安全存储，既用于本地回退，也作为
    // 网关省略/脱敏 apiKey 时的补齐来源（不会覆盖网关返回的真实密钥）。
    const existingSelectedApiKey = trimmedApiKey
      ? ''
      : ((await persistence.loadApiKey(selectedProvider.id)) ?? '').trim();
    const effectiveSelectedApiKey = trimmedApiKey || existingSelectedApiKey;
    const localApiKeyByProvider = existingSelectedApiKey
      ? { [selectedProvider.id]: existingSelectedApiKey }
      : undefined;
    const apiKeysByProvider = Object.fromEntries(
      await Promise.all(
        MOBILE_PROVIDER_PRESETS.map(async (preset) => {
          const stored =
            preset.id === selectedProvider.id
              ? effectiveSelectedApiKey
              : ((await persistence.loadApiKey(preset.id)) ?? '').trim();
          return [preset.id, stored] as const;
        }),
      ),
    );
    const localConfig = buildMobileProviderConfig({
      apiKeysByProvider,
      imageProviderId: selectedImageProvider.id,
      imageModelId: selectedImageProvider.modelId,
      imageModelIdByProvider,
      openaiFastMode: fastModeEnabled,
      selectedProviderId: selectedProvider.id,
      selectedModelId: modelId.trim() || selectedProviderDefaultModelId,
    });

    let syncedToGateway = false;
    let mergedProviders: AIProvider[] | undefined;
    let mergedActiveSelection: ActiveSelection | undefined;
    if (accessToken && gatewayUrl) {
      const result = await saveProviderConfigOnGateway({
        gatewayUrl,
        token: accessToken,
        localProviders: localConfig.providers,
        localApiKeyByProvider,
        selectedProviderId: selectedProvider.id,
        apiKey: trimmedApiKey || undefined,
        baseUrl: baseUrlOverride,
        enabled: providerEnabledInput,
        modelId: modelId.trim() || undefined,
        openaiFastMode: fastModeEnabled,
        imageProviderId: selectedImageProvider.id,
        imageModelIdByProvider,
        imageGenerationDefaults: imageDefaults,
      });
      if (result.ok) {
        syncedToGateway = true;
        mergedProviders = result.providers;
        mergedActiveSelection = result.activeSelection;
        if (result.providers && result.providers.length > 0) {
          setGatewayProviders(result.providers);
        }
      } else {
        console.warn('[settings] 同步 Provider 配置到网关失败', result.message);
      }
    }

    // 本地回退：以最近一次网关/本地快照为基线合并，保留自定义 Provider 与本机密钥，
    // 而不是只用 6 个内置预设覆盖本地配置。
    const baseProviders = gatewayProviders ?? persistedProviders;
    const fallbackProviders =
      baseProviders.length > 0
        ? mergeGatewayProvidersForSave({
            gatewayProviders: baseProviders,
            localProviders: localConfig.providers,
            localApiKeyByProvider,
            selectedProviderId: selectedProvider.id,
            apiKey: trimmedApiKey || undefined,
            baseUrl: baseUrlOverride,
            enabled: providerEnabledInput,
            openaiFastMode: fastModeEnabled,
          })
        : localConfig.providers;
    const providersToPersist =
      mergedProviders && mergedProviders.length > 0 ? mergedProviders : fallbackProviders;
    const activeToPersist = mergedActiveSelection ?? localConfig.active;
    await persistence.saveProviderConfig(providersToPersist, activeToPersist);
    if (trimmedApiKey.length > 0) {
      await persistence.saveApiKey(selectedProvider.id, trimmedApiKey);
    }
    await saveImageGenerationDefaults(imageDefaults);
    setPersistedProviders(providersToPersist);

    Alert.alert(
      '已保存',
      syncedToGateway
        ? `${selectedProvider.name} 与图片模式配置已同步到网关`
        : `${selectedProvider.name} 与图片模式配置已保存到本机`,
    );
  };

  const handleTestProvider = async () => {
    if (testBusy) return;
    setTestBusy(true);
    setTestResult(null);
    try {
      const result = await testProviderOnGateway({
        gatewayUrl,
        token: accessToken,
        providerId: selectedProvider.id,
        modelId: modelId.trim(),
      });
      setTestResult(result);
    } finally {
      setTestBusy(false);
    }
  };

  const handleSyncModelsCatalog = async () => {
    if (catalogSyncBusy) return;
    setCatalogSyncBusy(true);
    setCatalogSyncResult(null);
    try {
      const result = await syncModelsCatalogOnGateway({ gatewayUrl, token: accessToken });
      setCatalogSyncResult(result);
    } finally {
      setCatalogSyncBusy(false);
    }
  };

  const handleFetchUpstreamModels = async () => {
    if (upstreamBusy) return;
    setUpstreamBusy(true);
    setUpstreamResult(null);
    try {
      const result = await fetchUpstreamModelsOnGateway({
        gatewayUrl,
        token: accessToken,
        providerId: selectedProvider.id,
      });
      setUpstreamResult(result);
    } finally {
      setUpstreamBusy(false);
    }
  };

  const handleToggleFastMode = async () => {
    if (fastModeBusy) return;
    const previous = fastModeEnabled;
    const next = !previous;
    setFastModeError(null);
    setFastModeEnabled(next);
    setFastModeBusy(true);
    const targetProviderId = selectedProvider.type === 'openai' ? selectedProvider.id : 'openai';
    try {
      const result = await putProviderFastModeOnGateway({
        gatewayUrl,
        token: accessToken,
        providerId: targetProviderId,
        enabled: next,
      });
      if (!result.ok) {
        setFastModeEnabled(previous);
        setFastModeError(result.message ?? '切换 Fast 模式失败');
        return;
      }
      setFastModeEnabled(result.openaiFastMode);
      // 同步网关快照，避免切换 Provider 再回来时读到旧的 Fast 状态。
      setGatewayProviders((prev) =>
        prev
          ? prev.map((provider) =>
              provider.id === targetProviderId
                ? { ...provider, openaiFastMode: result.openaiFastMode }
                : provider,
            )
          : prev,
      );
    } finally {
      setFastModeBusy(false);
    }
  };

  const handleSaveModelContext = async () => {
    if (contextBusy) return;
    const validation = validateContextWindowInput(contextWindowInput);
    if (!validation.valid) {
      setContextResult({
        ok: false,
        providerId: selectedProvider.id,
        modelId: modelId.trim(),
        contextWindowOverride: null,
        message: validation.message ?? '上下文窗口输入无效',
      });
      return;
    }
    setContextBusy(true);
    setContextResult(null);
    try {
      const result = await putModelContextOnGateway({
        gatewayUrl,
        token: accessToken,
        providerId: selectedProvider.id,
        modelId: modelId.trim(),
        contextWindowOverride: validation.value,
      });
      setContextResult(result);
    } finally {
      setContextBusy(false);
    }
  };

  const handleDiscoverProviders = async () => {
    if (discoverBusy || importingProviderId !== null) return;
    setDiscoverBusy(true);
    setDiscoverResult(null);
    setImportFeedback(null);
    try {
      const result = await discoverProvidersOnGateway({ gatewayUrl, token: accessToken });
      setDiscoverResult(result);
    } finally {
      setDiscoverBusy(false);
    }
  };

  const handleImportProvider = async (provider: DiscoveredProviderSummary) => {
    if (importingProviderId !== null || discoverBusy) return;
    if (importedProviderIds.includes(provider.id)) return;
    setImportingProviderId(provider.id);
    setImportFeedback(null);
    try {
      const result = await importProviderFromModelsDevOnGateway({
        gatewayUrl,
        token: accessToken,
        modelsDevProviderId: provider.id,
      });
      if (!result.ok) {
        setImportFeedback({ ok: false, message: result.message ?? '导入平台失败' });
        return;
      }
      setImportedProviderIds((prev) =>
        prev.includes(provider.id) ? prev : [...prev, provider.id],
      );
      const importedName = result.importedProviderName ?? provider.name;
      const providerCountSuffix =
        result.providerCount !== undefined
          ? `，网关当前共 ${result.providerCount} 个 Provider`
          : '';
      setImportFeedback({
        ok: true,
        message: result.message ?? `已导入平台「${importedName}」${providerCountSuffix}。`,
      });
      const refreshed = await discoverProvidersOnGateway({ gatewayUrl, token: accessToken });
      if (refreshed.ok) {
        setDiscoverResult(refreshed);
      }
      // 导入后的 custom provider 需要立刻出现在 Provider 选择器中。
      const refreshedProviders = await loadGatewayProvidersOnGateway({
        gatewayUrl,
        token: accessToken,
      });
      if (refreshedProviders.ok) {
        setGatewayProviders(refreshedProviders.providers);
      }
    } finally {
      setImportingProviderId(null);
    }
  };

  const handleToggleCompactionAuto = () => {
    if (compactionLoading || compactionSaving) return;
    setCompactionSaveError(null);
    setCompactionSaveSuccess(null);
    setCompactionSettings((prev) => ({ ...prev, auto: !prev.auto }));
  };

  const handleToggleCompactionPrune = () => {
    if (compactionLoading || compactionSaving) return;
    setCompactionSaveError(null);
    setCompactionSaveSuccess(null);
    setCompactionSettings((prev) => ({ ...prev, prune: !prev.prune }));
  };

  const handleReloadCompactionSettings = () => {
    if (compactionLoading || compactionSaving) return;
    void loadCompactionSettings();
  };

  const handleSaveCompactionSettings = async () => {
    if (compactionSaving || compactionLoading) return;
    setCompactionSaveError(null);
    setCompactionSaveSuccess(null);
    const recentValidation = validateRecentMessagesKeptInput(compactionRecentInput);
    if (!recentValidation.valid || recentValidation.value === null) {
      setCompactionSaveError(recentValidation.message ?? '近期原文保留条数无效');
      return;
    }
    const bufferValidation = validateCompactionBufferInput(compactionBufferInput);
    if (!bufferValidation.valid) {
      setCompactionSaveError(bufferValidation.message ?? '压缩预留余量无效');
      return;
    }
    const draft: CompactionPolicy = {
      auto: compactionSettings.auto,
      prune: compactionSettings.prune,
      recentMessagesKept: recentValidation.value,
      ...(bufferValidation.value !== undefined ? { buffer: bufferValidation.value } : {}),
      ...(compactionSettings.strategy !== undefined
        ? { strategy: compactionSettings.strategy }
        : {}),
    };
    setCompactionSaving(true);
    try {
      const result = await putCompactionSettingsOnGateway({
        gatewayUrl,
        token: accessToken,
        settings: draft,
      });
      if (!result.ok) {
        setCompactionSaveError(result.message ?? '保存会话压缩设置失败');
        return;
      }
      setCompactionSettings(result.settings);
      setCompactionSavedSettings(result.settings);
      setCompactionRecentInput(String(result.settings.recentMessagesKept));
      setCompactionBufferInput(
        result.settings.buffer === undefined ? '' : String(result.settings.buffer),
      );
      setCompactionSaveSuccess('会话压缩设置已保存');
    } finally {
      setCompactionSaving(false);
    }
  };

  const handleLogout = async () => {
    await logout();
    onLogout?.();
  };

  const compactionRecentValidation = validateRecentMessagesKeptInput(compactionRecentInput);
  const compactionBufferValidation = validateCompactionBufferInput(compactionBufferInput);
  const compactionRecentValue = compactionRecentValidation.valid
    ? compactionRecentValidation.value
    : null;
  const compactionBufferValue = compactionBufferValidation.valid
    ? compactionBufferValidation.value
    : undefined;
  const compactionDirty =
    compactionSettings.auto !== compactionSavedSettings.auto ||
    compactionSettings.prune !== compactionSavedSettings.prune ||
    compactionRecentValue !== compactionSavedSettings.recentMessagesKept ||
    compactionBufferValue !== compactionSavedSettings.buffer;
  const canSaveCompaction =
    compactionDirty &&
    compactionRecentValidation.valid &&
    compactionBufferValidation.valid &&
    !compactionLoading &&
    !compactionSaving;

  const enabledMcp = mcpServers.filter((s) => s.enabled).length;

  return (
    <Screen>
      <ScrollView
        style={styles.container}
        contentContainerStyle={[styles.content, { paddingBottom: bottomInset }]}
      >
        <PageHeader
          title="设置"
          subtitle="网关、模型、桌面能力与应用配置。"
          style={styles.pageHeader}
        />

        {/* Account card */}
        <SurfaceCard variant="default" radius="lg" style={styles.accountCard}>
          <View style={styles.avatar}>
            <Text style={styles.avatarText}>A</Text>
          </View>
          <View style={styles.accountText}>
            <Text style={styles.accountTitle}>{accessToken ? '已登录工作台' : '未登录'}</Text>
            <Text style={styles.accountMeta} numberOfLines={1}>
              {gatewayUrl || DEFAULT_MOBILE_GATEWAY_URL}
            </Text>
          </View>
          <View style={[styles.onlineBadge, !accessToken && styles.offlineBadge]}>
            <Text style={[styles.onlineText, !accessToken && styles.offlineText]}>
              {accessToken ? '在线' : '离线'}
            </Text>
          </View>
        </SurfaceCard>

        {/* Connection */}
        <SectionTitle title="连接与网关" />
        <SurfaceCard variant="default" radius="lg" padding={0} style={styles.groupCard}>
          <View style={styles.editBlock}>
            <Text style={styles.fieldLabel}>网关地址</Text>
            <TextInput
              style={styles.input}
              value={gatewayInput}
              onChangeText={setGatewayInput}
              placeholder={DEFAULT_MOBILE_GATEWAY_URL}
              placeholderTextColor={colors.textSubtle}
              autoCapitalize="none"
              keyboardType="url"
            />
            <TouchableOpacity style={styles.secondaryAction} onPress={() => void saveGateway()}>
              <Text style={styles.secondaryActionText}>保存网关</Text>
            </TouchableOpacity>
          </View>
          <View style={styles.divider} />
          <View style={styles.editBlock}>
            <Text style={styles.fieldLabel}>自定义域名</Text>
            <TextInput
              style={styles.input}
              value={customBaseUrlInput}
              onChangeText={setCustomBaseUrlInput}
              placeholder="https://openwork.app"
              placeholderTextColor={colors.textSubtle}
              autoCapitalize="none"
              keyboardType="url"
            />
            <TouchableOpacity
              style={styles.secondaryAction}
              onPress={() => void saveCustomBaseUrlFn()}
            >
              <Text style={styles.secondaryActionText}>保存域名</Text>
            </TouchableOpacity>
          </View>
          <View style={styles.divider} />
          <LinkRow
            icon="wifi-outline"
            title="网络与重连"
            subtitle="诊断连接并手动重试"
            onPress={() => router.push('/network')}
          />
          <View style={styles.divider} />
          <LinkRow
            icon="options-outline"
            title="Host 初始化配置"
            subtitle="重新选择 Provider、默认工作区与网关"
            onPress={() => router.push('/onboarding/host?source=settings')}
          />
        </SurfaceCard>

        {/* Model & API */}
        <SectionTitle title="模型与 API" />
        <SurfaceCard variant="default" radius="lg" style={styles.groupCardPad}>
          <View style={styles.chipRow}>
            {providerOptions.map((p) => (
              <Chip
                key={p.id}
                label={p.isCustom ? `${p.name} · 自定义` : p.name}
                tone={p.isCustom ? 'aux' : 'accent'}
                selected={selectedProvider.id === p.id}
                onPress={() => setSelectedProviderId(p.id)}
              />
            ))}
          </View>
          {selectedProvider.isCustom || selectedProvider.gatewayProvider ? (
            <Text style={styles.helperText}>
              {`${selectedProvider.isCustom ? '自定义 · ' : ''}${
                selectedProvider.source === 'gateway'
                  ? '网关'
                  : selectedProvider.source === 'local'
                    ? '本机缓存'
                    : '内置预设'
              } · 类型 ${selectedProvider.type} · ${selectedProvider.enabled ? '已启用' : '已停用'}${
                selectedProvider.modelCount > 0 ? ` · ${selectedProvider.modelCount} 个模型` : ''
              }${selectedProvider.baseUrl ? ` · ${selectedProvider.baseUrl}` : ''}`}
            </Text>
          ) : null}
          <TextInput
            style={styles.input}
            value={apiKey}
            onChangeText={setApiKey}
            placeholder={`${selectedProvider.name} API 密钥`}
            placeholderTextColor={colors.textSubtle}
            secureTextEntry
            autoCapitalize="none"
          />
          {selectedProvider.hasApiKey && !apiKey.trim() ? (
            <Text style={styles.helperText}>
              {selectedProvider.apiKeyMasked
                ? '网关返回了脱敏密钥；留空保存将尽量保留/使用本机密钥。'
                : '网关已配置密钥；留空保存将保留现有密钥。'}
            </Text>
          ) : null}
          <Text style={styles.fieldLabel}>基础地址（Base URL）</Text>
          <TextInput
            style={styles.input}
            value={providerBaseUrlInput}
            onChangeText={setProviderBaseUrlInput}
            placeholder={selectedProvider.baseUrl || 'https://api.example.com/v1'}
            placeholderTextColor={colors.textSubtle}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
          />
          <Text style={styles.helperText}>
            {isProviderBaseUrlRequired(selectedProvider)
              ? '自定义 Provider 需要填写合法的 http(s) 基础地址。'
              : '留空保存将沿用现有配置或预设默认地址；修改时需为合法 http(s) URL。'}
          </Text>
          <View style={styles.switchRow}>
            <View style={styles.switchText}>
              <Text style={styles.fieldLabel}>启用此 Provider</Text>
              <Text style={styles.helperText}>
                关闭后同步到网关配置，网关侧不会向该 Provider 路由请求。
              </Text>
            </View>
            <Switch
              value={providerEnabledInput}
              onValueChange={setProviderEnabledInput}
              trackColor={{ false: colors.surface3, true: colors.accentBorder }}
              thumbColor={providerEnabledInput ? colors.accent : colors.textMuted}
              accessibilityLabel={`${selectedProvider.name} 启用状态`}
            />
          </View>
          <Text style={styles.fieldLabel}>模型 ID</Text>
          <TextInput
            style={styles.input}
            value={modelId}
            onChangeText={setModelId}
            placeholder={`${selectedProvider.name} 模型 ID`}
            placeholderTextColor={colors.textSubtle}
            autoCapitalize="none"
            autoCorrect={false}
          />
          <Text style={styles.helperText}>用于连通性检测、上游模型对比与上下文窗口覆盖。</Text>
          <PrimaryButton
            label="保存模型配置"
            onPress={() => {
              void saveProvider();
            }}
          />
        </SurfaceCard>

        {/* Gateway provider capabilities */}
        <SectionTitle title="Provider 网关能力" />
        <SurfaceCard variant="default" radius="lg" style={styles.groupCardPad}>
          <View style={styles.capabilityBlock}>
            <Text style={styles.fieldLabel}>连通性检测</Text>
            <Text style={styles.helperText}>
              对 {selectedProvider.name} · {modelId.trim() || '未填写模型'} 发起一次最小化调用。
            </Text>
            <SecondaryButton
              label="测试连接"
              loading={testBusy}
              onPress={() => {
                void handleTestProvider();
              }}
            />
            {testResult ? (
              <Text
                style={[
                  styles.resultText,
                  testResult.ok ? styles.resultSuccess : styles.resultDanger,
                ]}
              >
                {`${testResult.ok ? '成功' : '失败'} · ${testResult.status}${
                  testResult.latencyMs !== undefined ? ` · ${testResult.latencyMs}ms` : ''
                }${`\n${testResult.message}`}`}
              </Text>
            ) : null}
          </View>

          <View style={styles.divider} />

          <View style={styles.capabilityBlock}>
            <Text style={styles.fieldLabel}>模型目录同步</Text>
            <Text style={styles.helperText}>从 models.dev 重新拉取内置模型目录。</Text>
            <SecondaryButton
              label="同步模型目录"
              loading={catalogSyncBusy}
              onPress={() => {
                void handleSyncModelsCatalog();
              }}
            />
            {catalogSyncResult ? (
              <Text
                style={[
                  styles.resultText,
                  catalogSyncResult.ok ? styles.resultSuccess : styles.resultDanger,
                ]}
              >
                {catalogSyncResult.ok
                  ? `同步完成：${catalogSyncResult.providerCount ?? 0} 个 Provider / ${
                      catalogSyncResult.modelCount ?? 0
                    } 个模型${
                      typeof catalogSyncResult.removedModels === 'number' &&
                      catalogSyncResult.removedModels > 0
                        ? `（清理 ${catalogSyncResult.removedModels} 条）`
                        : ''
                    }`
                  : (catalogSyncResult.message ?? '同步模型目录失败')}
              </Text>
            ) : null}
          </View>

          <View style={styles.divider} />

          <View style={styles.capabilityBlock}>
            <Text style={styles.fieldLabel}>从 models.dev 发现并导入平台</Text>
            <Text style={styles.helperText}>
              发现尚未内置的平台；导入后由网关作为 custom provider 统一保存与管理。
            </Text>
            <SecondaryButton
              label="发现可导入平台"
              loading={discoverBusy}
              disabled={importingProviderId !== null}
              onPress={() => {
                void handleDiscoverProviders();
              }}
            />
            {discoverResult ? (
              <View style={styles.resultBlock}>
                {!discoverResult.ok ? (
                  <Text style={[styles.resultText, styles.resultDanger]}>
                    {discoverResult.message ?? '发现平台失败'}
                  </Text>
                ) : discoverResult.providers.length === 0 ? (
                  <Text style={styles.helperText}>没有可导入的平台。</Text>
                ) : (
                  <View style={styles.discoveredList}>
                    {discoverResult.providers.map((provider) => {
                      const imported = importedProviderIds.includes(provider.id);
                      const importing = importingProviderId === provider.id;
                      return (
                        <View key={provider.id} style={styles.discoveredRow}>
                          <View style={styles.discoveredInfo}>
                            <Text style={styles.discoveredName}>{provider.name}</Text>
                            <Text style={styles.helperText}>
                              {provider.id} · {provider.modelCount} 个模型
                              {provider.api ? ` · ${provider.api}` : ''}
                            </Text>
                            {provider.sampleModels && provider.sampleModels.length > 0 ? (
                              <Text style={styles.helperText} numberOfLines={2}>
                                示例：
                                {provider.sampleModels.map((model) => model.id).join('、')}
                              </Text>
                            ) : null}
                          </View>
                          <SecondaryButton
                            label={imported ? '已导入' : '导入'}
                            loading={importing}
                            disabled={importingProviderId !== null || imported}
                            onPress={() => {
                              void handleImportProvider(provider);
                            }}
                            style={styles.discoveredImportButton}
                          />
                        </View>
                      );
                    })}
                  </View>
                )}
              </View>
            ) : null}
            {importFeedback ? (
              <Text
                style={[
                  styles.resultText,
                  importFeedback.ok ? styles.resultSuccess : styles.resultDanger,
                ]}
              >
                {importFeedback.message}
              </Text>
            ) : null}
          </View>

          <View style={styles.divider} />

          <View style={styles.capabilityBlock}>
            <Text style={styles.fieldLabel}>拉取上游模型</Text>
            <Text style={styles.helperText}>读取当前 Provider 上游 /models 暴露的模型列表。</Text>
            <SecondaryButton
              label="拉取上游模型"
              loading={upstreamBusy}
              onPress={() => {
                void handleFetchUpstreamModels();
              }}
            />
            {upstreamResult ? (
              <View style={styles.resultBlock}>
                <Text
                  style={[
                    styles.resultText,
                    upstreamResult.ok ? styles.resultSuccess : styles.resultDanger,
                  ]}
                >
                  {upstreamResult.ok
                    ? `${upstreamResult.message}（共 ${upstreamResult.count} 个）`
                    : upstreamResult.message}
                </Text>
                {upstreamResult.ok && upstreamResult.count > 0 ? (
                  <View style={styles.chipRow}>
                    {upstreamResult.models.slice(0, 24).map((model) => (
                      <Chip
                        key={model.id}
                        label={model.id}
                        tone="aux"
                        selected={modelId.trim() === model.id}
                        onPress={() => setModelId(model.id)}
                      />
                    ))}
                  </View>
                ) : null}
                {upstreamResult.ok && upstreamResult.count > 24 ? (
                  <Text style={styles.helperText}>
                    仅展示前 24 个模型，共 {upstreamResult.count} 个。
                  </Text>
                ) : null}
              </View>
            ) : null}
          </View>

          {selectedProvider.type === 'openai' ? (
            <>
              <View style={styles.divider} />
              <View style={styles.capabilityBlock}>
                <Text style={styles.fieldLabel}>OpenAI Fast 模式</Text>
                <Text style={styles.helperText}>
                  当前状态：{fastModeEnabled ? '已开启' : '已关闭'}
                </Text>
                <SecondaryButton
                  label={fastModeEnabled ? '关闭 Fast 模式' : '开启 Fast 模式'}
                  loading={fastModeBusy}
                  onPress={() => {
                    void handleToggleFastMode();
                  }}
                />
                {fastModeError ? (
                  <Text style={[styles.resultText, styles.resultDanger]}>{fastModeError}</Text>
                ) : null}
              </View>
            </>
          ) : null}

          <View style={styles.divider} />

          <View style={styles.capabilityBlock}>
            <Text style={styles.fieldLabel}>模型上下文窗口覆盖</Text>
            <Text style={styles.helperText}>填写正整数（token 数），留空表示清除覆盖。</Text>
            <TextInput
              style={styles.input}
              value={contextWindowInput}
              onChangeText={setContextWindowInput}
              placeholder="例如 128000"
              placeholderTextColor={colors.textSubtle}
              keyboardType="number-pad"
              autoCapitalize="none"
            />
            <SecondaryButton
              label="保存上下文覆盖"
              loading={contextBusy}
              onPress={() => {
                void handleSaveModelContext();
              }}
            />
            {contextResult ? (
              <Text
                style={[
                  styles.resultText,
                  contextResult.ok ? styles.resultSuccess : styles.resultDanger,
                ]}
              >
                {contextResult.ok
                  ? contextResult.contextWindowOverride === null
                    ? '已清除上下文覆盖'
                    : `已设置 ${contextResult.contextWindowOverride} tokens`
                  : (contextResult.message ?? '保存上下文覆盖失败')}
              </Text>
            ) : null}
          </View>
        </SurfaceCard>

        {/* Session compaction */}
        <SectionTitle title="会话压缩" />
        <SurfaceCard variant="default" radius="lg" style={styles.groupCardPad}>
          <Text style={styles.helperText}>
            默认预留窗口的 15%；窗口达到 32K 时至少预留 16K。实际余量还需满足模型输出空间。
          </Text>
          {compactionLoading ? <Text style={styles.helperText}>正在读取压缩设置…</Text> : null}
          {compactionLoadError ? (
            <Text style={[styles.resultText, styles.resultDanger]}>
              压缩设置加载失败：{compactionLoadError}
            </Text>
          ) : null}
          {compactionSaveError ? (
            <Text style={[styles.resultText, styles.resultDanger]}>
              压缩设置保存失败：{compactionSaveError}
            </Text>
          ) : null}
          {compactionSaveSuccess ? (
            <Text style={[styles.resultText, styles.resultSuccess]}>{compactionSaveSuccess}</Text>
          ) : null}
          <View style={styles.switchRow}>
            <View style={styles.switchText}>
              <Text style={styles.fieldLabel}>自动压缩</Text>
              <Text style={styles.helperText}>
                达到触发阈值时先生成摘要，保留近期原文继续执行。
              </Text>
            </View>
            <Switch
              value={compactionSettings.auto}
              disabled={compactionLoading || compactionSaving}
              onValueChange={handleToggleCompactionAuto}
              trackColor={{ false: colors.surface3, true: colors.accentBorder }}
              thumbColor={compactionSettings.auto ? colors.accent : colors.textMuted}
              accessibilityLabel="自动压缩"
            />
          </View>
          <View style={styles.optionGroup}>
            <Text style={styles.fieldLabel}>压缩预留余量</Text>
            <TextInput
              style={styles.input}
              value={compactionBufferInput}
              onChangeText={(value) => {
                setCompactionSaveError(null);
                setCompactionSaveSuccess(null);
                setCompactionBufferInput(value);
              }}
              placeholder="默认 15%（大窗口至少 16K）"
              placeholderTextColor={colors.textSubtle}
              editable={!compactionLoading && !compactionSaving}
              autoCapitalize="none"
              autoCorrect={false}
            />
            <Text style={styles.helperText}>
              输入百分比（如 20%）或 token 数；留空使用默认值；必须小于上下文窗口。
            </Text>
            {!compactionBufferValidation.valid ? (
              <Text style={[styles.resultText, styles.resultDanger]}>
                {compactionBufferValidation.message}
              </Text>
            ) : null}
          </View>
          <View style={styles.optionGroup}>
            <Text style={styles.fieldLabel}>近期原文保留条数</Text>
            <TextInput
              style={styles.input}
              value={compactionRecentInput}
              onChangeText={(value) => {
                setCompactionSaveError(null);
                setCompactionSaveSuccess(null);
                setCompactionRecentInput(value);
              }}
              placeholder="默认 6"
              placeholderTextColor={colors.textSubtle}
              editable={!compactionLoading && !compactionSaving}
              keyboardType="number-pad"
              autoCapitalize="none"
            />
            {!compactionRecentValidation.valid ? (
              <Text style={[styles.resultText, styles.resultDanger]}>
                {compactionRecentValidation.message}
              </Text>
            ) : null}
          </View>
          <View style={styles.switchRow}>
            <View style={styles.switchText}>
              <Text style={styles.fieldLabel}>裁剪较早的工具输出</Text>
              <Text style={styles.helperText}>
                摘要前缩短历史工具结果；最近的工具结果仍会保留。
              </Text>
            </View>
            <Switch
              value={compactionSettings.prune}
              disabled={compactionLoading || compactionSaving}
              onValueChange={handleToggleCompactionPrune}
              trackColor={{ false: colors.surface3, true: colors.accentBorder }}
              thumbColor={compactionSettings.prune ? colors.accent : colors.textMuted}
              accessibilityLabel="裁剪较早的工具输出"
            />
          </View>
          <View style={styles.compactionActions}>
            <SecondaryButton
              label="重新读取"
              loading={compactionLoading}
              disabled={compactionSaving}
              onPress={handleReloadCompactionSettings}
              style={styles.compactionButton}
            />
            <PrimaryButton
              label="保存压缩设置"
              loading={compactionSaving}
              disabled={!canSaveCompaction}
              onPress={() => {
                void handleSaveCompactionSettings();
              }}
              style={styles.compactionButton}
            />
          </View>
        </SurfaceCard>

        {/* Image defaults */}
        <SectionTitle title="图片生成默认" />
        <SurfaceCard variant="default" radius="lg" style={styles.groupCardPad}>
          <View style={styles.chipRow}>
            {imageProviderOptions.map((provider) => (
              <Chip
                key={provider.id}
                label={`${provider.name}${
                  provider.imageModelCount > 1 ? ` · ${provider.imageModelCount} 个生图模型` : ''
                }`}
                tone="contrast"
                selected={selectedImageProvider.id === provider.id}
                onPress={() => setSelectedImageProviderId(provider.id)}
              />
            ))}
          </View>
          {imageProviderOptions.length === 0 ? (
            <Text style={styles.helperText}>
              暂无已启用且支持图片生成的 Provider，保存时将回退到 OpenAI 预设。
            </Text>
          ) : null}
          <Text style={styles.helperText}>
            {`模型：${selectedImageProvider.modelLabel}${
              selectedImageProvider.imageModelCount > 1
                ? `（另有 ${selectedImageProvider.imageModelCount - 1} 个生图模型）`
                : ''
            }`}
          </Text>
          <Text style={styles.helperText}>
            {selectedImageProvider.isFallback
              ? '当前网关未返回可用生图模型元数据，回退到 OpenAI 预设；其它 Provider 可在桌面端配置。'
              : '来自网关已启用且支持图片生成的 Provider 与模型；其它 Provider 可在桌面端继续配置。'}
          </Text>
          {IMAGE_GENERATION_SIZE_PRESET_GROUPS.map((group) => (
            <View key={group.tier} style={styles.optionGroup}>
              <Text style={styles.fieldLabel}>
                {group.label} · {group.description}
              </Text>
              <View style={styles.chipRow}>
                {group.presets.map((preset) => (
                  <Chip
                    key={preset.id}
                    label={preset.label}
                    tone="contrast"
                    selected={resolveImageGenerationSizePresetId(imageDefaults.size) === preset.id}
                    onPress={() => setImageDefaults((prev) => ({ ...prev, size: preset.size }))}
                  />
                ))}
              </View>
            </View>
          ))}
          <View style={styles.optionGroup}>
            <Text style={styles.fieldLabel}>质量</Text>
            <View style={styles.chipRow}>
              {(['low', 'medium', 'high'] as const).map((quality) => (
                <Chip
                  key={quality}
                  label={quality}
                  tone="contrast"
                  selected={imageDefaults.quality === quality}
                  onPress={() => setImageDefaults((prev) => ({ ...prev, quality }))}
                />
              ))}
            </View>
          </View>
          <View style={styles.optionGroup}>
            <Text style={styles.fieldLabel}>格式</Text>
            <View style={styles.chipRow}>
              {(['png', 'jpeg', 'webp'] as const).map((outputFormat) => (
                <Chip
                  key={outputFormat}
                  label={outputFormat.toUpperCase()}
                  tone="contrast"
                  selected={imageDefaults.outputFormat === outputFormat}
                  onPress={() => setImageDefaults((prev) => ({ ...prev, outputFormat }))}
                />
              ))}
            </View>
          </View>
          <View style={styles.optionGroup}>
            <Text style={styles.fieldLabel}>背景</Text>
            <View style={styles.chipRow}>
              {(['auto', 'opaque'] as const).map((background) => (
                <Chip
                  key={background}
                  label={background === 'auto' ? '自动' : '不透明'}
                  tone="contrast"
                  selected={imageDefaults.background === background}
                  onPress={() => setImageDefaults((prev) => ({ ...prev, background }))}
                />
              ))}
            </View>
          </View>
          <TextInput
            style={styles.input}
            value={imageDefaults.size}
            onChangeText={(size) => setImageDefaults((prev) => ({ ...prev, size }))}
            placeholder="自定义尺寸，例如 2560x1440"
            placeholderTextColor={colors.textSubtle}
            autoCapitalize="none"
          />
          <Text
            style={[
              styles.helperText,
              !validateImageGenerationSize(imageDefaults.size).valid && styles.helperDanger,
            ]}
          >
            {validateImageGenerationSize(imageDefaults.size).valid
              ? '合法范围：最长边 ≤ 3840、宽高为 16 的倍数、比例不超过 3:1。'
              : validateImageGenerationSize(imageDefaults.size).message}
          </Text>
        </SurfaceCard>

        {/* Tools */}
        <SectionTitle title="工具与接入" />
        <SurfaceCard variant="default" radius="lg" padding={0} style={styles.groupCard}>
          <LinkRow
            icon="hardware-chip-outline"
            title="MCP 服务"
            subtitle={
              mcpServers.length === 0 ? '尚未添加' : `${enabledMcp}/${mcpServers.length} 已启用`
            }
            onPress={() => router.push('/settings/mcp')}
          />
          <View style={styles.divider} />
          <LinkRow
            icon="chatbubbles-outline"
            title="消息渠道"
            subtitle="飞书 / Telegram / 钉钉"
            onPress={() => router.push('/channels')}
          />
          <View style={styles.divider} />
          <LinkRow
            icon="image-outline"
            title="图片工作台"
            subtitle="生成、编辑与默认参数"
            onPress={() => router.push('/image-workspace')}
          />
          <View style={styles.divider} />
          <LinkRow
            icon="git-network-outline"
            title="Agent 任务"
            subtitle="运行中任务与产物"
            onPress={() => router.push('/agent-tasks')}
          />
        </SurfaceCard>

        {/* Workspace tools */}
        <SectionTitle title="工作区工具" />
        <SurfaceCard variant="default" radius="lg" padding={0} style={styles.groupCard}>
          <LinkRow
            icon="git-compare-outline"
            title="变更审阅"
            onPress={() => router.push('/change-review')}
          />
          <View style={styles.divider} />
          <LinkRow
            icon="time-outline"
            title="快照恢复"
            onPress={() => router.push('/snapshot-recovery')}
          />
          <View style={styles.divider} />
          <LinkRow
            icon="flash-outline"
            title="快捷命令"
            onPress={() => router.push('/quick-commands')}
          />
          <View style={styles.divider} />
          <LinkRow icon="cube-outline" title="产物预览" onPress={() => router.push('/artifacts')} />
        </SurfaceCard>

        {/* Desktop-aligned settings hub */}
        <SectionTitle title="更多设置（对齐桌面端）" />
        <SurfaceCard variant="default" radius="lg" padding={0} style={styles.groupCard}>
          {[
            {
              icon: 'desktop-outline' as const,
              title: '显示设置',
              subtitle: '主题、字号与布局偏好',
              href: '/settings/display',
            },
            {
              icon: 'person-outline' as const,
              title: 'Buddy 伴侣',
              subtitle: '人格、注入、语音与绑定',
              href: '/settings/companion',
            },
            {
              icon: 'server-outline' as const,
              title: '记忆管理',
              subtitle: '长期记忆与清理策略',
              href: '/settings/memory',
            },
            {
              icon: 'grid-outline' as const,
              title: '模板 / 智能体',
              subtitle: '模板与 Agent 配置',
              href: '/settings/agents',
            },
            {
              icon: 'git-branch-outline' as const,
              title: '工作流 / 定时',
              subtitle: '自动化与 schedules',
              href: '/settings/automation',
            },
            {
              icon: 'sparkles-outline' as const,
              title: '技能库',
              subtitle: 'Skills 与能力开关',
              href: '/settings/skills',
            },
            {
              icon: 'bar-chart-outline' as const,
              title: '用量与账单',
              subtitle: 'Token、费用与月报',
              href: '/settings/usage',
            },
            {
              icon: 'shield-checkmark-outline' as const,
              title: '安全与权限',
              subtitle: '权限规则与通知偏好',
              href: '/settings/security',
            },
            {
              icon: 'folder-outline' as const,
              title: '工作区',
              subtitle: '路径、过滤与桌面控制',
              href: '/settings/workspace',
            },
            {
              icon: 'extension-puzzle-outline' as const,
              title: '插件 / 资源',
              subtitle: '插件、MCP 扩展、资源中心',
              href: '/settings/plugins',
            },
            {
              icon: 'bug-outline' as const,
              title: '开发者工具',
              subtitle: '日志、诊断、Worker',
              href: '/settings/devtools',
            },
            {
              icon: 'information-circle-outline' as const,
              title: '关于',
              subtitle: '版本、检查更新、许可',
              href: '/settings/about',
            },
          ].map((item, index, arr) => (
            <View key={item.href}>
              <LinkRow
                icon={item.icon}
                title={item.title}
                subtitle={item.subtitle}
                onPress={() => router.push(item.href)}
              />
              {index < arr.length - 1 ? <View style={styles.divider} /> : null}
            </View>
          ))}
        </SurfaceCard>

        {/* App / OTA */}
        <SectionTitle title="应用" />
        <SurfaceCard variant="default" radius="lg" style={styles.groupCardPad}>
          <View style={styles.otaRow}>
            <View style={{ flex: 1 }}>
              <Text style={styles.linkTitle}>应用更新</Text>
              <Text style={styles.linkSubtitle}>
                {otaState.status === 'idle' && '检查是否有新版本'}
                {otaState.status === 'checking' && '检查中…'}
                {otaState.status === 'downloading' && '下载更新中…'}
                {otaState.status === 'up-to-date' && '已是最新版本'}
                {otaState.status === 'ready' && '更新就绪 — 重启以应用'}
                {otaState.status === 'error' && `更新出错：${otaState.errorMessage ?? ''}`}
              </Text>
            </View>
            {otaState.status === 'ready' ? (
              <TouchableOpacity style={styles.otaBtn} onPress={applyUpdate}>
                <Text style={styles.otaBtnText}>重启</Text>
              </TouchableOpacity>
            ) : (
              <TouchableOpacity
                style={styles.otaBtn}
                disabled={otaState.status === 'checking' || otaState.status === 'downloading'}
                onPress={() => {
                  void checkAndApply();
                }}
              >
                <Text style={styles.otaBtnText}>检查</Text>
              </TouchableOpacity>
            )}
          </View>
        </SurfaceCard>

        <TouchableOpacity style={styles.logoutBtn} onPress={() => void handleLogout()}>
          <Ionicons name="log-out-outline" size={16} color={colors.complement} />
          <Text style={styles.logoutText}>退出登录</Text>
        </TouchableOpacity>
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bgBase },
  content: { paddingBottom: 24 },
  pageHeader: { paddingHorizontal: 16, marginBottom: 8 },
  sectionTitle: {
    ...textPresets.label,
    color: colors.textMuted,
    fontWeight: '700',
    paddingHorizontal: 16,
    marginTop: 16,
    marginBottom: 8,
  },
  accountCard: {
    marginHorizontal: 16,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  avatar: {
    width: 42,
    height: 42,
    borderRadius: 21,
    backgroundColor: colors.accentMuted,
    borderWidth: 1,
    borderColor: colors.accentBorder,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarText: { color: colors.accent, fontSize: 16, fontWeight: '700' },
  accountText: { flex: 1, gap: 3 },
  accountTitle: { ...textPresets.body, color: colors.textStrong, fontWeight: '700' },
  accountMeta: { ...textPresets.caption, color: colors.textMuted },
  onlineBadge: {
    borderRadius: radii.pill,
    backgroundColor: colors.successMuted,
    borderWidth: 1,
    borderColor: colors.successBorder,
    paddingHorizontal: 8,
    paddingVertical: 5,
  },
  onlineText: { ...textPresets.caption, color: colors.success, fontWeight: '700' },
  offlineBadge: {
    backgroundColor: colors.surface2,
    borderColor: colors.lineDefault,
  },
  offlineText: { color: colors.textMuted },
  groupCard: {
    marginHorizontal: 16,
    overflow: 'hidden',
  },
  groupCardPad: {
    marginHorizontal: 16,
    gap: 12,
  },
  editBlock: {
    paddingHorizontal: 14,
    paddingVertical: 12,
    gap: 8,
  },
  fieldLabel: { ...textPresets.label, color: colors.textDefault },
  input: {
    backgroundColor: colors.surface2,
    color: colors.textStrong,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14,
  },
  secondaryAction: {
    alignSelf: 'flex-start',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: radii.md,
    backgroundColor: colors.surface2,
    borderWidth: 1,
    borderColor: colors.lineDefault,
  },
  secondaryActionText: { ...textPresets.label, color: colors.textDefault },
  divider: { height: StyleSheet.hairlineWidth, backgroundColor: colors.lineSubtle },
  linkRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  linkIcon: {
    width: 28,
    height: 28,
    borderRadius: 9,
    backgroundColor: colors.accentMuted,
    alignItems: 'center',
    justifyContent: 'center',
  },
  linkText: { flex: 1, gap: 2 },
  linkTitle: { ...textPresets.body, color: colors.textStrong, fontWeight: '600' },
  linkSubtitle: { ...textPresets.caption, color: colors.textMuted },
  linkTrailing: { ...textPresets.caption, color: colors.textMuted },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  capabilityBlock: { gap: 8 },
  resultBlock: { gap: 8 },
  discoveredList: { gap: 10 },
  discoveredRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingTop: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.lineSubtle,
  },
  discoveredInfo: { flex: 1, minWidth: 0, gap: 2 },
  discoveredName: { ...textPresets.body, color: colors.textStrong, fontWeight: '600' },
  discoveredImportButton: {
    minHeight: 36,
    paddingVertical: 8,
    paddingHorizontal: 12,
  },
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  switchText: { flex: 1, gap: 2 },
  compactionActions: { flexDirection: 'row', gap: 10 },
  compactionButton: { flex: 1 },
  resultText: { ...textPresets.bodySmall, lineHeight: 18 },
  resultSuccess: { color: colors.success },
  resultDanger: { color: colors.danger },
  helperText: { ...textPresets.bodySmall, color: colors.textMuted, lineHeight: 18 },
  helperDanger: { color: colors.danger },
  optionGroup: { gap: 6 },
  otaRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  otaBtn: {
    backgroundColor: colors.accentMuted,
    borderRadius: radii.pill,
    borderWidth: 1,
    borderColor: colors.accentBorder,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  otaBtnText: { ...textPresets.label, color: colors.accent, fontWeight: '700' },
  logoutBtn: {
    marginHorizontal: 16,
    marginTop: 20,
    height: 48,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.complementBorder,
    backgroundColor: colors.surface1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  logoutText: { ...textPresets.body, color: colors.complement, fontWeight: '700' },
});
