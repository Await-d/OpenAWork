import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { Redirect, router, useLocalSearchParams } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import type { AIProvider } from '@openAwork/agent-core';
import {
  createWorkspaceClient,
  isGatewayHealthy,
  type WorkspaceValidateResult,
} from '@openAwork/web-client';
import { Screen } from '../../src/components/Screen';
import { Chip, ScreenHeader, SurfaceCard } from '../../src/components/ui';
import { useAuthStore } from '../../src/store/auth';
import ExpoPersistenceAdapter, {
  buildMobileProviderConfig,
  getDefaultMobileModelId,
} from '../../src/store/providerPersistence';
import {
  isProviderBaseUrlRequired,
  loadGatewayProvidersOnGateway,
  mergeProviderOptions,
  resolveMobileProviderDefaultModelId,
  resolveMobileProviderOption,
  saveProviderConfigOnGateway,
} from '../../src/providers/providerSettingsGateway';
import { MOBILE_PROVIDER_PRESETS } from '../../src/providers/providerPresets';
import {
  formatHostWorkspaceLabel,
  maskHostApiKey,
  validateHostProviderDraft,
} from '../../src/onboarding/host-config';
import {
  loadDefaultWorkspacePath,
  saveDefaultWorkspacePath,
} from '../../src/onboarding/onboarding-storage';
import { colors } from '../../src/theme/colors';
import { radii } from '../../src/theme/radii';
import { textPresets } from '../../src/theme/typography';

const persistence = new ExpoPersistenceAdapter();

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim().length > 0) return error.message;
  return fallback;
}

interface ConnectionFeedback {
  tone: 'success' | 'error';
  message: string;
}

/** 首次使用的 Host 初始化配置：Provider + Workspace + Gateway 摘要、测试与保存。 */
export default function HostOnboardingScreen() {
  const params = useLocalSearchParams<{ source?: string }>();
  const isSettingsSource = params.source === 'settings';
  const destination = isSettingsSource ? '/settings' : '/home';
  const { accessToken, gatewayUrl } = useAuthStore();

  const [gatewayProviders, setGatewayProviders] = useState<AIProvider[] | null>(null);
  const [selectedProviderId, setSelectedProviderId] = useState<string>(
    MOBILE_PROVIDER_PRESETS[0].id,
  );
  const [apiKey, setApiKey] = useState('');
  const [modelInput, setModelInput] = useState('');
  const [baseUrlInput, setBaseUrlInput] = useState('');
  const [workspacePath, setWorkspacePath] = useState('');
  const [workspaceRoots, setWorkspaceRoots] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<ConnectionFeedback | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  const providerOptions = useMemo(
    () => mergeProviderOptions(gatewayProviders ?? [], { source: 'gateway' }),
    [gatewayProviders],
  );
  const selectedProvider =
    resolveMobileProviderOption(providerOptions, selectedProviderId) ?? providerOptions[0]!;
  const defaultModelId =
    resolveMobileProviderDefaultModelId(selectedProvider) ??
    getDefaultMobileModelId(selectedProvider.id);
  const summaryModelId = modelInput.trim() || defaultModelId;

  useEffect(() => {
    const token = accessToken;
    const baseUrl = gatewayUrl;
    if (!token || !baseUrl) {
      setLoading(false);
      return;
    }
    let cancelled = false;

    async function loadHostConfig(gateway: string, accessTokenValue: string) {
      setLoading(true);
      setLoadError(null);
      setFeedback(null);
      try {
        const [providerResult, roots, storedWorkspace] = await Promise.all([
          loadGatewayProvidersOnGateway({ gatewayUrl: gateway, token: accessTokenValue }),
          createWorkspaceClient(gateway)
            .listRoots(accessTokenValue)
            .catch(() => [] as string[]),
          loadDefaultWorkspacePath(),
        ]);
        if (cancelled) return;

        const providers = providerResult.ok ? providerResult.providers : [];
        const options = mergeProviderOptions(providers, { source: 'gateway' });
        const activeProviderId = providerResult.ok
          ? providerResult.activeSelection?.chat.providerId
          : undefined;
        const initialProvider =
          resolveMobileProviderOption(options, activeProviderId) ?? options[0]!;
        const activeModelId =
          providerResult.ok &&
          providerResult.activeSelection?.chat.providerId === initialProvider.id
            ? providerResult.activeSelection?.chat.modelId
            : undefined;

        setGatewayProviders(providerResult.ok ? providerResult.providers : null);
        setSelectedProviderId(initialProvider.id);
        setBaseUrlInput(initialProvider.baseUrl ?? '');
        setModelInput(
          activeModelId ??
            resolveMobileProviderDefaultModelId(initialProvider) ??
            getDefaultMobileModelId(initialProvider.id),
        );
        setWorkspaceRoots(roots);
        setWorkspacePath(storedWorkspace || roots[0] || '');
        if (!providerResult.ok) {
          setLoadError(providerResult.message ?? '加载网关 Provider 配置失败，可重试或手动配置。');
        }

        const storedKey = await persistence.loadApiKey(initialProvider.id);
        if (!cancelled) {
          setApiKey(storedKey ?? '');
        }
      } catch (error) {
        if (!cancelled) {
          setLoadError(errorMessage(error, '加载 Host 配置失败，请重试。'));
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    void loadHostConfig(baseUrl, token);
    return () => {
      cancelled = true;
    };
  }, [accessToken, gatewayUrl, reloadKey]);

  const handleSelectProvider = useCallback(
    async (providerId: string) => {
      const option = resolveMobileProviderOption(providerOptions, providerId);
      if (!option) return;
      setSelectedProviderId(option.id);
      setBaseUrlInput(option.baseUrl ?? '');
      setModelInput(
        resolveMobileProviderDefaultModelId(option) ?? getDefaultMobileModelId(option.id),
      );
      setApiKey('');
      setFeedback(null);
      try {
        const storedKey = await persistence.loadApiKey(option.id);
        setApiKey(storedKey ?? '');
      } catch {
        // 无本机密钥时保持留空，用户可重新输入。
      }
    },
    [providerOptions],
  );

  const validateProviderDraft = useCallback(() => {
    return validateHostProviderDraft({
      providerId: selectedProvider.id,
      providerName: selectedProvider.name,
      apiKey,
      hasExistingApiKey: selectedProvider.hasApiKey,
      baseUrlInput,
      baseUrlRequired: isProviderBaseUrlRequired(selectedProvider),
    });
  }, [apiKey, baseUrlInput, selectedProvider]);

  async function validateWorkspace(): Promise<{ path: string; error: string | null }> {
    const path = workspacePath.trim();
    if (path.length === 0) return { path: '', error: null };
    if (!accessToken || !gatewayUrl) {
      return { path, error: '请先登录并连接网关。' };
    }
    const result: WorkspaceValidateResult = await createWorkspaceClient(gatewayUrl).validatePath(
      accessToken,
      path,
    );
    if (!result.valid) {
      return {
        path,
        error: result.error?.trim() || '工作区路径不可用，请更换或留空使用网关默认工作区。',
      };
    }
    return { path: (result.path ?? path).trim(), error: null };
  }

  async function handleTestConnection() {
    if (testing || saving) return;
    setFeedback(null);
    const draft = validateProviderDraft();
    if (!draft.ok) {
      setFeedback({ tone: 'error', message: draft.message ?? 'Provider 配置不完整。' });
      return;
    }
    if (!accessToken || !gatewayUrl) {
      setFeedback({ tone: 'error', message: '请先登录并连接网关。' });
      return;
    }
    setTesting(true);
    try {
      const healthy = await isGatewayHealthy(gatewayUrl, { timeoutMs: 5000 });
      if (!healthy) {
        throw new Error('Gateway 健康检查未通过，请检查服务是否正常运行。');
      }
      const workspace = await validateWorkspace();
      if (workspace.error) throw new Error(workspace.error);
      setFeedback({
        tone: 'success',
        message: '连接检查通过：Provider、Workspace 与 Gateway 已就绪。',
      });
    } catch (error) {
      setFeedback({ tone: 'error', message: errorMessage(error, '连接检查失败，请重试。') });
    } finally {
      setTesting(false);
    }
  }

  async function handleSaveAndContinue() {
    if (saving || testing) return;
    setFeedback(null);
    const draft = validateProviderDraft();
    if (!draft.ok) {
      setFeedback({ tone: 'error', message: draft.message ?? 'Provider 配置不完整。' });
      return;
    }
    if (!accessToken || !gatewayUrl) {
      setFeedback({ tone: 'error', message: '请先登录并连接网关。' });
      return;
    }
    setSaving(true);
    try {
      const healthy = await isGatewayHealthy(gatewayUrl, { timeoutMs: 5000 });
      if (!healthy) {
        throw new Error('Gateway 健康检查未通过，无法保存配置。');
      }
      const workspace = await validateWorkspace();
      if (workspace.error) throw new Error(workspace.error);

      const trimmedKey = apiKey.trim();
      const storedKeyEntries = await Promise.all(
        MOBILE_PROVIDER_PRESETS.map(
          async (preset) =>
            [preset.id, ((await persistence.loadApiKey(preset.id)) ?? '').trim()] as const,
        ),
      );
      const apiKeysByProvider: Record<string, string> = Object.fromEntries(storedKeyEntries);
      if (trimmedKey.length > 0) {
        apiKeysByProvider[selectedProvider.id] = trimmedKey;
      }
      const localConfig = buildMobileProviderConfig({
        apiKeysByProvider,
        selectedProviderId: selectedProvider.id,
        selectedModelId: summaryModelId,
      });
      const localApiKeyByProvider: Record<string, string | undefined> = {
        ...apiKeysByProvider,
      };
      localApiKeyByProvider[selectedProvider.id] =
        trimmedKey || apiKeysByProvider[selectedProvider.id] || undefined;

      const result = await saveProviderConfigOnGateway({
        gatewayUrl,
        token: accessToken,
        localProviders: localConfig.providers,
        localApiKeyByProvider,
        selectedProviderId: selectedProvider.id,
        apiKey: trimmedKey || undefined,
        baseUrl: draft.baseUrl,
        enabled: true,
        modelId: summaryModelId,
      });
      if (!result.ok) {
        throw new Error(result.message ?? '保存 Provider 配置失败，请稍后重试。');
      }

      const providersToPersist =
        result.providers && result.providers.length > 0 ? result.providers : localConfig.providers;
      const activeToPersist = result.activeSelection ?? localConfig.active;
      await persistence.saveProviderConfig(providersToPersist, activeToPersist);
      if (trimmedKey.length > 0) {
        await persistence.saveApiKey(selectedProvider.id, trimmedKey);
      }
      await saveDefaultWorkspacePath(workspace.path);

      Alert.alert(
        'Host 配置完成',
        'Provider、工作区与网关已就绪，后续新建会话会使用该默认工作区。',
        [
          {
            text: isSettingsSource ? '返回设置' : '进入工作台',
            onPress: () => router.replace(destination),
          },
        ],
      );
    } catch (error) {
      setFeedback({ tone: 'error', message: errorMessage(error, '保存失败，请稍后重试。') });
    } finally {
      setSaving(false);
    }
  }

  function handleSkip() {
    router.replace(destination);
  }

  if (!accessToken || !gatewayUrl) {
    return <Redirect href="/connection" />;
  }

  return (
    <Screen edges={['top', 'left', 'right', 'bottom']}>
      <ScrollView
        style={styles.container}
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
      >
        <ScreenHeader
          title="Host 配置"
          right={
            <TouchableOpacity onPress={handleSkip} accessibilityRole="button">
              <Text style={styles.skipLink}>{isSettingsSource ? '返回设置' : '稍后配置'}</Text>
            </TouchableOpacity>
          }
        />
        <Text style={styles.lead}>把 Provider、Workspace 与 Gateway 收进一个可复用配置。</Text>

        {loading ? (
          <View style={styles.loadingBox}>
            <ActivityIndicator color={colors.accent} size="large" />
            <Text style={styles.loadingText}>正在读取网关与工作区配置…</Text>
          </View>
        ) : (
          <>
            {loadError ? (
              <SurfaceCard variant="soft" radius="md" style={styles.errorCard}>
                <Text style={styles.errorText}>{loadError}</Text>
                <TouchableOpacity
                  style={styles.retryLink}
                  onPress={() => setReloadKey((value) => value + 1)}
                >
                  <Text style={styles.retryLinkText}>重试</Text>
                </TouchableOpacity>
              </SurfaceCard>
            ) : null}

            <SurfaceCard variant="default" radius="lg" style={styles.formCard}>
              <View style={styles.sectionHeader}>
                <Ionicons name="speedometer-outline" size={16} color={colors.accent} />
                <Text style={styles.sectionTitle}>Provider</Text>
              </View>
              <View style={styles.chipWrap}>
                {providerOptions.map((option) => (
                  <Chip
                    key={option.id}
                    label={option.isCustom ? `${option.name} · 自定义` : option.name}
                    tone={option.isCustom ? 'aux' : 'accent'}
                    selected={selectedProvider.id === option.id}
                    onPress={() => void handleSelectProvider(option.id)}
                  />
                ))}
              </View>

              <Text style={styles.fieldLabel}>API Key</Text>
              <TextInput
                style={styles.input}
                value={apiKey}
                onChangeText={(value) => {
                  setApiKey(value);
                  setFeedback(null);
                }}
                placeholder={
                  selectedProvider.hasApiKey
                    ? '已配置，留空保留原密钥'
                    : `${selectedProvider.name} API Key`
                }
                placeholderTextColor={colors.textSubtle}
                secureTextEntry
                autoCapitalize="none"
                autoCorrect={false}
              />
              {selectedProvider.hasApiKey && apiKey.trim().length === 0 ? (
                <Text style={styles.helperText}>网关已配置密钥；留空保存会保留现有密钥。</Text>
              ) : null}

              <Text style={styles.fieldLabel}>模型 ID</Text>
              <TextInput
                style={styles.input}
                value={modelInput}
                onChangeText={(value) => {
                  setModelInput(value);
                  setFeedback(null);
                }}
                placeholder={defaultModelId}
                placeholderTextColor={colors.textSubtle}
                autoCapitalize="none"
                autoCorrect={false}
              />

              <Text style={styles.fieldLabel}>基础地址（Base URL）</Text>
              <TextInput
                style={styles.input}
                value={baseUrlInput}
                onChangeText={(value) => {
                  setBaseUrlInput(value);
                  setFeedback(null);
                }}
                placeholder={selectedProvider.baseUrl || 'https://api.example.com/v1'}
                placeholderTextColor={colors.textSubtle}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
              />
              <Text style={styles.helperText}>
                {isProviderBaseUrlRequired(selectedProvider)
                  ? '自定义 Provider 需要填写合法的 http(s) 基础地址。'
                  : '内置预设可留空，将沿用现有配置或预设默认地址。'}
              </Text>
            </SurfaceCard>

            <SurfaceCard variant="default" radius="lg" style={styles.formCard}>
              <View style={styles.sectionHeader}>
                <Ionicons name="folder-open-outline" size={16} color={colors.aux} />
                <Text style={styles.sectionTitle}>Workspace</Text>
              </View>
              <Text style={styles.helperText}>
                选择网关可访问的工作目录；留空使用网关默认工作区。保存后会作为新建会话的默认工作区。
              </Text>
              {workspaceRoots.length > 0 ? (
                <View style={styles.chipWrap}>
                  {workspaceRoots.map((root) => (
                    <Chip
                      key={root}
                      label={root}
                      tone="aux"
                      selected={workspacePath.trim() === root.trim()}
                      onPress={() => {
                        setWorkspacePath(root);
                        setFeedback(null);
                      }}
                    />
                  ))}
                </View>
              ) : null}
              <TextInput
                style={styles.input}
                value={workspacePath}
                onChangeText={(value) => {
                  setWorkspacePath(value);
                  setFeedback(null);
                }}
                placeholder="留空使用网关默认工作区"
                placeholderTextColor={colors.textSubtle}
                autoCapitalize="none"
                autoCorrect={false}
              />
            </SurfaceCard>

            <SurfaceCard variant="default" radius="lg" style={styles.formCard}>
              <View style={styles.sectionHeader}>
                <Ionicons name="globe-outline" size={16} color={colors.contrast} />
                <Text style={styles.sectionTitle}>Gateway</Text>
              </View>
              <View style={styles.gatewayRow}>
                <Ionicons name="server-outline" size={15} color={colors.textMuted} />
                <Text style={styles.gatewayUrl} numberOfLines={2}>
                  {gatewayUrl}
                </Text>
              </View>
              <Text style={styles.helperText}>
                如需更换网关地址，可先返回连接页或设置中修改后再进入本页。
              </Text>
            </SurfaceCard>

            <SurfaceCard variant="soft" radius="lg" style={styles.summaryCard}>
              <Text style={styles.summaryTitle}>配置摘要</Text>
              <View style={styles.summaryRow}>
                <Text style={styles.summaryLabel}>Provider</Text>
                <Text style={styles.summaryValue}>
                  {selectedProvider.name} · {summaryModelId}
                </Text>
              </View>
              <View style={styles.summaryRow}>
                <Text style={styles.summaryLabel}>API Key</Text>
                <Text style={styles.summaryValue}>
                  {maskHostApiKey(
                    apiKey,
                    selectedProvider.apiKeyMasked ? '已配置（脱敏）' : undefined,
                  )}
                </Text>
              </View>
              <View style={styles.summaryRow}>
                <Text style={styles.summaryLabel}>Workspace</Text>
                <Text style={styles.summaryValue} numberOfLines={2}>
                  {formatHostWorkspaceLabel(workspacePath)}
                </Text>
              </View>
              <View style={styles.summaryRow}>
                <Text style={styles.summaryLabel}>Gateway</Text>
                <Text style={styles.summaryValue} numberOfLines={2}>
                  {gatewayUrl}
                </Text>
              </View>
              {feedback ? (
                <View
                  style={[
                    styles.feedbackBar,
                    feedback.tone === 'success' ? styles.feedbackSuccess : styles.feedbackError,
                  ]}
                >
                  <Ionicons
                    name={
                      feedback.tone === 'success'
                        ? 'checkmark-circle-outline'
                        : 'alert-circle-outline'
                    }
                    size={16}
                    color={feedback.tone === 'success' ? colors.success : colors.danger}
                  />
                  <Text
                    style={[
                      styles.feedbackText,
                      {
                        color: feedback.tone === 'success' ? colors.success : colors.danger,
                      },
                    ]}
                  >
                    {feedback.message}
                  </Text>
                </View>
              ) : null}
            </SurfaceCard>

            <View style={styles.buttonRow}>
              <TouchableOpacity
                style={[styles.secondaryButton, (testing || saving) && styles.disabledButton]}
                onPress={() => void handleTestConnection()}
                disabled={testing || saving}
              >
                {testing ? (
                  <ActivityIndicator size="small" color={colors.accent} />
                ) : (
                  <Text style={styles.secondaryButtonText}>测试连接</Text>
                )}
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.primaryButton, (testing || saving) && styles.disabledButton]}
                onPress={() => void handleSaveAndContinue()}
                disabled={testing || saving}
              >
                {saving ? (
                  <ActivityIndicator size="small" color={colors.white} />
                ) : (
                  <Text style={styles.primaryButtonText}>保存并继续</Text>
                )}
              </TouchableOpacity>
            </View>
            <Text style={styles.footerHint}>
              保存后可在设置中随时重新进入该页面切换 Provider 与默认工作区。
            </Text>
          </>
        )}
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bgBase },
  content: { paddingHorizontal: 16, paddingBottom: 36, gap: 12 },
  skipLink: { ...textPresets.label, color: colors.accent },
  lead: { ...textPresets.body, color: colors.textMuted, marginBottom: 4 },
  loadingBox: { alignItems: 'center', paddingVertical: 48, gap: 10 },
  loadingText: { ...textPresets.bodySmall, color: colors.textMuted },
  errorCard: { gap: 8 },
  errorText: { ...textPresets.bodySmall, color: colors.danger },
  retryLink: { alignSelf: 'flex-start' },
  retryLinkText: { ...textPresets.label, color: colors.accent, fontWeight: '700' },
  formCard: { gap: 8 },
  sectionHeader: { flexDirection: 'row', alignItems: 'center', gap: 6, marginBottom: 2 },
  sectionTitle: { ...textPresets.cardTitle, color: colors.textStrong },
  chipWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 4 },
  fieldLabel: { ...textPresets.label, color: colors.textMuted, marginTop: 4 },
  input: {
    backgroundColor: colors.surface2,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    paddingHorizontal: 12,
    paddingVertical: 10,
    color: colors.textStrong,
    fontSize: 14,
  },
  helperText: { ...textPresets.caption, color: colors.textMuted, lineHeight: 17 },
  gatewayRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: colors.surface2,
    borderRadius: radii.md,
    paddingHorizontal: 10,
    paddingVertical: 10,
  },
  gatewayUrl: { ...textPresets.bodySmall, color: colors.textStrong, flex: 1, fontWeight: '600' },
  summaryCard: { gap: 8 },
  summaryTitle: { ...textPresets.cardTitle, color: colors.textStrong, marginBottom: 2 },
  summaryRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 10 },
  summaryLabel: { ...textPresets.caption, color: colors.textMuted, width: 78 },
  summaryValue: { ...textPresets.bodySmall, color: colors.textStrong, flex: 1 },
  feedbackBar: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
    borderRadius: radii.md,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
    marginTop: 4,
  },
  feedbackSuccess: { backgroundColor: colors.successMuted, borderColor: colors.successBorder },
  feedbackError: { backgroundColor: colors.dangerMuted, borderColor: colors.dangerBorder },
  feedbackText: { ...textPresets.caption, flex: 1, lineHeight: 17 },
  buttonRow: { flexDirection: 'row', gap: 10 },
  primaryButton: {
    flex: 1,
    height: 48,
    borderRadius: radii.lg,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  primaryButtonText: { ...textPresets.body, color: colors.white, fontWeight: '700' },
  secondaryButton: {
    flex: 1,
    height: 48,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.accentBorder,
    backgroundColor: colors.accentMuted,
    alignItems: 'center',
    justifyContent: 'center',
  },
  secondaryButtonText: { ...textPresets.body, color: colors.accent, fontWeight: '700' },
  disabledButton: { opacity: 0.55 },
  footerHint: { ...textPresets.caption, color: colors.textSubtle, textAlign: 'center' },
});
