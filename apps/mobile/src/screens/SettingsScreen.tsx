import { useCallback, useState, useEffect } from 'react';
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  StyleSheet,
  ScrollView,
  Alert,
} from 'react-native';
import { useFocusEffect, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useAuthStore } from '../store/auth';
import { createSettingsClient } from '@openAwork/web-client';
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
  extractOpenAiFastMode,
  fetchUpstreamModelsOnGateway,
  putModelContextOnGateway,
  putProviderFastModeOnGateway,
  syncModelsCatalogOnGateway,
  testProviderOnGateway,
  validateContextWindowInput,
  type ModelContextUpdateSummary,
  type ProviderTestSummary,
  type SyncCatalogSummary,
  type UpstreamModelsSummary,
} from '../providers/providerSettingsGateway';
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

const PRESET_PROVIDERS = [
  { id: 'openai', name: 'OpenAI' },
  { id: 'anthropic', name: 'Anthropic' },
  { id: 'deepseek', name: 'DeepSeek' },
  { id: 'qwen', name: 'Qwen (阿里云)' },
  { id: 'zhipu', name: '智谱 AI' },
  { id: 'custom', name: 'Custom' },
] as const;

const IMAGE_PROVIDER_OPTIONS = PRESET_PROVIDERS.filter((provider) => provider.id === 'openai');

type MobileProviderOption = (typeof PRESET_PROVIDERS)[number];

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
  const [selectedProvider, setSelectedProvider] = useState<MobileProviderOption>(
    PRESET_PROVIDERS[0],
  );
  const [apiKey, setApiKey] = useState('');
  const [modelId, setModelId] = useState(() => getDefaultMobileModelId(PRESET_PROVIDERS[0].id));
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
  const [selectedImageProvider, setSelectedImageProvider] = useState<MobileProviderOption>(
    IMAGE_PROVIDER_OPTIONS[0] ?? PRESET_PROVIDERS[0],
  );
  const [imageDefaults, setImageDefaults] = useState<MobileImageGenerationDefaults>(
    DEFAULT_MOBILE_IMAGE_GENERATION_DEFAULTS,
  );
  const [mcpServers, setMcpServers] = useState<McpServerSummary[]>([]);
  const bottomInset = useBottomNavContentInset();

  useEffect(() => {
    setGatewayInput(gatewayUrl);
  }, [gatewayUrl]);

  useEffect(() => {
    setCustomBaseUrlInput(customBaseUrl);
  }, [customBaseUrl]);

  useEffect(() => {
    let cancelled = false;

    const loadPersistedSettings = async () => {
      const config = await persistence.loadProviderConfig();
      const selectedProviderId = config?.active.chat.providerId ?? PRESET_PROVIDERS[0].id;
      const storedApiKey = await persistence.loadApiKey(selectedProviderId);
      const restored = restoreMobileProviderSelection(config, storedApiKey);
      const storedImageDefaults = await loadImageGenerationDefaults();

      if (cancelled) return;

      setSelectedProvider(
        PRESET_PROVIDERS.find((provider) => provider.id === restored.selectedProviderId) ??
          PRESET_PROVIDERS[0],
      );
      setSelectedImageProvider(
        IMAGE_PROVIDER_OPTIONS.find((provider) => provider.id === restored.imageProviderId) ??
          IMAGE_PROVIDER_OPTIONS[0] ??
          PRESET_PROVIDERS[0],
      );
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
        setFastModeEnabled(false);
        return;
      }
      let cancelled = false;
      void createSettingsClient(gatewayUrl)
        .getProviders(accessToken)
        .then((payload) => {
          if (cancelled) return;
          const fastMode = extractOpenAiFastMode(payload);
          if (fastMode !== null) {
            setFastModeEnabled(fastMode);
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
    setModelId(getDefaultMobileModelId(selectedProvider.id));
    setTestResult(null);
    setUpstreamResult(null);
    setContextResult(null);
    setContextWindowInput('');
    setFastModeError(null);
  }, [selectedProvider.id]);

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

    const apiKeysByProvider = Object.fromEntries(
      await Promise.all(
        PRESET_PROVIDERS.map(async (provider) => {
          const stored =
            provider.id === selectedProvider.id
              ? apiKey.trim()
              : ((await persistence.loadApiKey(provider.id)) ?? '').trim();
          return [provider.id, stored] as const;
        }),
      ),
    );
    const config = buildMobileProviderConfig({
      apiKeysByProvider,
      imageProviderId: selectedImageProvider.id,
      openaiFastMode: fastModeEnabled,
      selectedProviderId: selectedProvider.id,
    });
    await persistence.saveProviderConfig(config.providers, config.active);
    await persistence.saveApiKey(selectedProvider.id, apiKey.trim());
    await saveImageGenerationDefaults(imageDefaults);

    let syncedToGateway = false;
    if (accessToken && gatewayUrl) {
      try {
        await createSettingsClient(gatewayUrl).putProviders(accessToken, {
          providers: config.providers,
          activeSelection: config.active,
          imageGenerationDefaults: imageDefaults,
        });
        syncedToGateway = true;
      } catch {
        syncedToGateway = false;
      }
    }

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
    try {
      const result = await putProviderFastModeOnGateway({
        gatewayUrl,
        token: accessToken,
        providerId: 'openai',
        enabled: next,
      });
      if (!result.ok) {
        setFastModeEnabled(previous);
        setFastModeError(result.message ?? '切换 Fast 模式失败');
        return;
      }
      setFastModeEnabled(result.openaiFastMode);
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

  const handleLogout = async () => {
    await logout();
    onLogout?.();
  };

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
        </SurfaceCard>

        {/* Model & API */}
        <SectionTitle title="模型与 API" />
        <SurfaceCard variant="default" radius="lg" style={styles.groupCardPad}>
          <View style={styles.chipRow}>
            {PRESET_PROVIDERS.map((p) => (
              <Chip
                key={p.id}
                label={p.name}
                tone="accent"
                selected={selectedProvider.id === p.id}
                onPress={() => setSelectedProvider(p)}
              />
            ))}
          </View>
          <TextInput
            style={styles.input}
            value={apiKey}
            onChangeText={setApiKey}
            placeholder={`${selectedProvider.name} API 密钥`}
            placeholderTextColor={colors.textSubtle}
            secureTextEntry
            autoCapitalize="none"
          />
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

          {selectedProvider.id === 'openai' ? (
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

        {/* Image defaults */}
        <SectionTitle title="图片生成默认" />
        <SurfaceCard variant="default" radius="lg" style={styles.groupCardPad}>
          <View style={styles.chipRow}>
            {IMAGE_PROVIDER_OPTIONS.map((provider) => (
              <Chip
                key={provider.id}
                label={provider.name}
                tone="contrast"
                selected={selectedImageProvider.id === provider.id}
                onPress={() => setSelectedImageProvider(provider)}
              />
            ))}
          </View>
          <Text style={styles.helperText}>模型：GPT Image 2</Text>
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
