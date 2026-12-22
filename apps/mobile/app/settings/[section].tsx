import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Constants from 'expo-constants';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  ActivityIndicator,
  RefreshControl,
  Alert,
  Linking,
  Modal,
  TextInput,
  KeyboardAvoidingView,
  Platform,
  Share,
} from 'react-native';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import {
  createAgentsClient,
  createCronClient,
  createMemoriesClient,
  createPluginsClient,
  createPromptSnippetsClient,
  createSettingsClient,
  createSkillsClient,
  createUsageClient,
  createWorkflowsClient,
  createWorkspaceClient,
} from '@openAwork/web-client';
import {
  buildPluginFeatureSettingsPayload,
  describeGatewayPluginStatus,
  extractDevLogs,
  extractFilePatterns,
  extractGatewayPlugins,
  extractInstalledSkills,
  extractPluginFeatureSettings,
  extractWorkers,
  type PluginFeatureKey,
} from '../../src/settings/gateway-settings-mappers';
import {
  buildMemorySettingsUpdate,
  extractMemorySettings,
} from '../../src/settings/memory-settings';
import {
  addPermissionRule,
  buildPermissionRulesPayload,
  cyclePermissionRuleAt,
  describePermissionRuleAction,
  extractPermissionRules,
  nextPermissionRuleAction,
  PERMISSION_RULES_INITIAL_LIMIT,
  removePermissionRuleAt,
  resolvePermissionDecisionDisplay,
  selectVisiblePermissionRules,
  type PermissionRuleAction,
  type PermissionRuleRecord,
} from '../../src/settings/permission-rules';
import {
  buildProfileUpdateInput,
  describeExecutionTraceDisplayMode,
  isExecutionTraceDisplayMode,
  isMessageLayoutMode,
  mergeDisplayPreference,
  nextExecutionTraceDisplayMode,
  nextMessageLayoutMode,
  nextThemeMode,
  NICKNAME_MAX_LENGTH,
  resolveDisplayBooleanPreference,
  resolveThemeMode,
  THEME_MODE_LABELS,
  type DisplayBooleanPreferenceKey,
  type EditableDisplayPreferenceKey,
  type ExecutionTraceDisplayMode,
  type MessageLayoutMode,
  type ThemeMode,
} from '../../src/settings/display-settings';
import {
  buildCompanionPutPayload,
  COMPANION_BEHAVIOR_TONES,
  COMPANION_BEHAVIOR_TONE_LABELS,
  COMPANION_INJECTION_MODES,
  COMPANION_INJECTION_MODE_LABELS,
  COMPANION_SPECIES,
  COMPANION_SPECIES_LABELS,
  COMPANION_THEME_VARIANTS,
  COMPANION_THEME_VARIANT_LABELS,
  COMPANION_VERBOSITIES,
  COMPANION_VERBOSITY_LABELS,
  COMPANION_VOICE_OUTPUT_MODES,
  COMPANION_VOICE_OUTPUT_MODE_LABELS,
  COMPANION_VOICE_RATE_MAX,
  COMPANION_VOICE_RATE_MIN,
  COMPANION_VOICE_RATE_STEP,
  COMPANION_VOICE_VARIANTS,
  COMPANION_VOICE_VARIANT_LABELS,
  createCompanionBindingForm,
  DEFAULT_COMPANION_PREFERENCES,
  describeCompanionBinding,
  extractCompanionBindings,
  extractCompanionPreferences,
  extractCompanionProfileSummary,
  parseCompanionBinding,
  removeCompanionBinding,
  stepCompanionVoiceRate,
  upsertCompanionBinding,
  validateCompanionBindingForm,
  validateCompanionVoiceRateInput,
  type CompanionAgentBinding,
  type CompanionBindingFormValues,
  type CompanionPreferences,
  type CompanionSpecies,
} from '../../src/settings/companion-settings';
import {
  formatFilePatternsForEditing,
  parseFilePatternsInput,
} from '../../src/settings/workspace-settings';
import {
  buildUsageExportShareContent,
  getLatestUsageRecord,
  hasUsageExportData,
  normalizeUsageMonthlyRecords,
  type UsageExportFormat,
  type UsageExportInput,
} from '../../src/settings/usage-settings';
import {
  ABOUT_EXTERNAL_LINKS,
  ABOUT_LOCAL_LINKS,
  buildExternalLinkFailureMessage,
} from '../../src/about/about-links';
import {
  extractGatewayVersionInfo,
  extractTelemetryConsent,
  formatVersionCheckedAt,
  resolveTelemetryToggle,
  telemetryConsentLabel,
} from '../../src/settings/about-gateway-info';
import { Screen } from '../../src/components/Screen';
import { MemoryApprovalPanel } from '../../src/components/memory/MemoryApprovalPanel';
import { SurfaceCard } from '../../src/components/ui';
import { useBottomNavContentInset } from '../../src/layout/use-bottom-nav-inset';
import { useAuthStore } from '../../src/store/auth';
import { useOtaUpdate } from '../../src/hooks/useOtaUpdate';
import { colors } from '../../src/theme/colors';
import { radii } from '../../src/theme/radii';
import { textPresets } from '../../src/theme/typography';

type RowAction = {
  label: string;
  onPress: () => void;
};

type Row = {
  title: string;
  subtitle: string;
  trailing?: string;
  tone?: 'default' | 'success' | 'warning' | 'danger';
  actions?: RowAction[];
};

type Group = {
  title: string;
  rows: Row[];
};

type SectionConfig = {
  title: string;
  subtitle: string;
  staticGroups?: Group[];
  deepLinks?: Array<{ label: string; href: string }>;
  live?: boolean;
};

const APP_VERSION = Constants.expoConfig?.version ?? '未知';

const SECTION_META: Record<string, SectionConfig> = {
  display: {
    title: '显示设置',
    subtitle: '对齐桌面 Display：主题、字号与阅读偏好。',
    live: true,
  },
  companion: {
    title: 'Buddy 伴侣',
    subtitle: '对齐桌面 Companion：人格、注入、语音与绑定。',
    live: true,
    deepLinks: [{ label: '打开面板中心', href: '/panel-center' }],
  },
  memory: {
    title: '记忆管理',
    subtitle: '对齐桌面 Memory：长期记忆、检索与清理。',
    live: true,
    deepLinks: [{ label: '打开记忆中心', href: '/memory-center' }],
  },
  agents: {
    title: '模板与智能体',
    subtitle: '对齐桌面 Templates / Agents。',
    live: true,
    deepLinks: [
      { label: '管理 Agents', href: '/agents' },
      { label: '新建 Agent', href: '/agent-new' },
      { label: 'Agent 任务', href: '/agent-tasks' },
      { label: '提示词片段', href: '/prompt-snippets' },
      { label: '快捷命令', href: '/quick-commands' },
    ],
  },
  automation: {
    title: '工作流与定时',
    subtitle: '对齐桌面 Workflows / Schedules。',
    live: true,
    deepLinks: [
      { label: '新建工作流模板', href: '/workflow-new' },
      { label: '新建定时任务', href: '/schedule-new' },
      { label: '快捷命令', href: '/quick-commands' },
    ],
  },
  skills: {
    title: '技能库',
    subtitle: '对齐桌面 Skills：已安装技能与市场搜索。',
    live: true,
    deepLinks: [{ label: '打开技能市场', href: '/skills-market' }],
  },
  usage: {
    title: '用量与账单',
    subtitle: '对齐桌面 Usage：Token、费用与月报。',
    live: true,
  },
  security: {
    title: '安全与权限',
    subtitle: '对齐桌面 Security：权限规则与决策记录。',
    live: true,
  },
  workspace: {
    title: '工作区',
    subtitle: '对齐桌面 Workspace：路径、过滤与桌面控制。',
    live: true,
    deepLinks: [
      { label: '打开快照恢复', href: '/snapshot-recovery' },
      { label: '打开变更审阅', href: '/change-review' },
    ],
  },
  plugins: {
    title: '插件与资源',
    subtitle: '对齐桌面 Plugins / Resources。',
    live: true,
    deepLinks: [
      { label: '管理 MCP 服务', href: '/settings/mcp' },
      { label: '提示词片段', href: '/prompt-snippets' },
      { label: '打开插件市场', href: '/plugin-market' },
    ],
  },
  devtools: {
    title: '开发者工具',
    subtitle: '对齐桌面 Devtools：日志、诊断。',
    live: true,
    deepLinks: [
      { label: '网络与重连诊断', href: '/network' },
      { label: '存储与清理', href: '/storage-maintenance' },
    ],
  },
  about: {
    title: '关于',
    subtitle: '版本信息与检查更新。',
    live: true,
    deepLinks: ABOUT_LOCAL_LINKS.map((link) => ({ label: link.label, href: link.href })),
  },
};

type SettingChipOption<T extends string> = {
  label: string;
  value: T;
};

function buildInheritableChipOptions<T extends string>(
  values: readonly T[],
  labels: Record<T, string>,
): ReadonlyArray<SettingChipOption<'' | T>> {
  return [
    { label: '继承全局', value: '' },
    ...values.map((value) => ({ label: labels[value], value })),
  ];
}

const COMPANION_SPECIES_CHIP_OPTIONS: ReadonlyArray<SettingChipOption<CompanionSpecies>> =
  COMPANION_SPECIES.map((species) => ({
    label: COMPANION_SPECIES_LABELS[species],
    value: species,
  }));
const COMPANION_BEHAVIOR_TONE_CHIP_OPTIONS = buildInheritableChipOptions(
  COMPANION_BEHAVIOR_TONES,
  COMPANION_BEHAVIOR_TONE_LABELS,
);
const COMPANION_INJECTION_MODE_CHIP_OPTIONS = buildInheritableChipOptions(
  COMPANION_INJECTION_MODES,
  COMPANION_INJECTION_MODE_LABELS,
);
const COMPANION_VERBOSITY_CHIP_OPTIONS = buildInheritableChipOptions(
  COMPANION_VERBOSITIES,
  COMPANION_VERBOSITY_LABELS,
);
const COMPANION_THEME_VARIANT_CHIP_OPTIONS = buildInheritableChipOptions(
  COMPANION_THEME_VARIANTS,
  COMPANION_THEME_VARIANT_LABELS,
);
const COMPANION_VOICE_OUTPUT_MODE_CHIP_OPTIONS = buildInheritableChipOptions(
  COMPANION_VOICE_OUTPUT_MODES,
  COMPANION_VOICE_OUTPUT_MODE_LABELS,
);
const COMPANION_VOICE_VARIANT_CHIP_OPTIONS = buildInheritableChipOptions(
  COMPANION_VOICE_VARIANTS,
  COMPANION_VOICE_VARIANT_LABELS,
);

function SettingChips<T extends string>({
  options,
  value,
  onChange,
  disabled = false,
}: {
  options: ReadonlyArray<SettingChipOption<T>>;
  value: T;
  onChange: (value: T) => void;
  disabled?: boolean;
}) {
  return (
    <View style={styles.chipWrap}>
      {options.map((option) => {
        const active = option.value === value;
        return (
          <TouchableOpacity
            key={option.value || '__inherit__'}
            style={[
              styles.fieldChip,
              active && styles.actionChipActive,
              disabled && styles.btnDisabled,
            ]}
            disabled={disabled}
            onPress={() => onChange(option.value)}
            activeOpacity={0.7}
            accessibilityRole="button"
            accessibilityState={{ selected: active }}
          >
            <Text style={[styles.fieldChipText, active && styles.actionChipTextActive]}>
              {option.label}
            </Text>
          </TouchableOpacity>
        );
      })}
    </View>
  );
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
}

function openExternalUrl(url: string) {
  try {
    void Linking.openURL(url).catch((cause: unknown) => {
      Alert.alert('无法打开链接', buildExternalLinkFailureMessage(url, cause));
    });
  } catch (cause) {
    Alert.alert('无法打开链接', buildExternalLinkFailureMessage(url, cause));
  }
}

/** 读取包装对象里的可索引子对象（如 `{ stats: {...} }` 的 `stats`）。 */
function asInnerRecord(container: unknown, key: string): Record<string, unknown> | null {
  return asRecord(asRecord(container)?.[key]);
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function formatUsd(value: number): string {
  if (!Number.isFinite(value)) return '—';
  return `$${value.toFixed(2)}`;
}

function formatTokens(value: number): string {
  if (!Number.isFinite(value)) return '—';
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return String(Math.round(value));
}

async function exportUsageBill(format: UsageExportFormat, input: UsageExportInput): Promise<void> {
  if (!hasUsageExportData(input)) {
    Alert.alert('暂无可导出数据', '网关尚未记录用量。');
    return;
  }
  try {
    const content = buildUsageExportShareContent(input, format);
    await Share.share({ title: content.title, message: content.message });
  } catch (error) {
    Alert.alert('导出失败', error instanceof Error ? error.message : '无法导出用量账单');
  }
}

function toneStyle(tone: Row['tone']) {
  switch (tone) {
    case 'success':
      return {
        bg: colors.successMuted,
        border: colors.successBorder,
        text: colors.success,
      };
    case 'warning':
      return {
        bg: colors.warningMuted,
        border: colors.warningBorder,
        text: colors.warning,
      };
    case 'danger':
      return {
        bg: colors.dangerMuted,
        border: colors.dangerBorder,
        text: colors.danger,
      };
    default:
      return {
        bg: colors.accentMuted,
        border: colors.accentBorder,
        text: colors.accent,
      };
  }
}

export default function SettingsSectionScreen() {
  const { section } = useLocalSearchParams<{ section: string }>();
  const sectionKey = typeof section === 'string' ? section : '';
  const meta = SECTION_META[sectionKey];
  const bottomInset = useBottomNavContentInset();
  const { accessToken, gatewayUrl } = useAuthStore();
  const { state: otaState, checkAndApply, applyUpdate } = useOtaUpdate();

  const [loading, setLoading] = useState(Boolean(meta?.live));
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [groups, setGroups] = useState<Group[]>(meta?.staticGroups ?? []);

  const [nicknameModalVisible, setNicknameModalVisible] = useState(false);
  const [nicknameInput, setNicknameInput] = useState('');
  const [nicknameSaving, setNicknameSaving] = useState(false);
  const [nicknameModalError, setNicknameModalError] = useState<string | null>(null);

  const [patternsModalVisible, setPatternsModalVisible] = useState(false);
  const [patternsInput, setPatternsInput] = useState('');
  const [patternsSaving, setPatternsSaving] = useState(false);
  const [patternsModalError, setPatternsModalError] = useState<string | null>(null);

  const [ruleModalVisible, setRuleModalVisible] = useState(false);
  const [rulePermission, setRulePermission] = useState('');
  const [rulePattern, setRulePattern] = useState('*');
  const [ruleAction, setRuleAction] = useState<PermissionRuleAction>('ask');
  const [ruleSaving, setRuleSaving] = useState(false);
  const [ruleModalError, setRuleModalError] = useState<string | null>(null);

  const [companionBusy, setCompanionBusy] = useState(false);
  const [companionVoiceRateModalVisible, setCompanionVoiceRateModalVisible] = useState(false);
  const [companionVoiceRateInput, setCompanionVoiceRateInput] = useState('');
  const [companionVoiceRateSaving, setCompanionVoiceRateSaving] = useState(false);
  const [companionVoiceRateError, setCompanionVoiceRateError] = useState<string | null>(null);

  const [companionBindingModalVisible, setCompanionBindingModalVisible] = useState(false);
  const [companionBindingEditingAgentId, setCompanionBindingEditingAgentId] = useState<
    string | null
  >(null);
  const [companionBindingForm, setCompanionBindingForm] = useState<CompanionBindingFormValues>(() =>
    createCompanionBindingForm(),
  );
  const [companionBindingSaving, setCompanionBindingSaving] = useState(false);
  const [companionBindingError, setCompanionBindingError] = useState<string | null>(null);

  const title = meta?.title ?? '设置';
  const subtitle = meta?.subtitle ?? '未知设置分区';

  const loadLiveRef = useRef<() => Promise<void>>(() => Promise.resolve());
  const actionBusyRef = useRef(false);
  const companionBusyRef = useRef(false);
  const companionPreferencesRef = useRef<CompanionPreferences>(DEFAULT_COMPANION_PREFERENCES);
  const companionBindingsRef = useRef<Record<string, CompanionAgentBinding>>({});
  const securityExpandedRef = useRef(false);
  const securityRulesRef = useRef<{ rules: PermissionRuleRecord[]; workspaceRoot: string | null }>({
    rules: [],
    workspaceRoot: null,
  });
  const runAction = useCallback(async (action: () => Promise<void>) => {
    if (actionBusyRef.current) return;
    actionBusyRef.current = true;
    try {
      await action();
      await loadLiveRef.current();
    } catch (e) {
      Alert.alert('操作失败', e instanceof Error ? e.message : '请稍后重试');
    } finally {
      actionBusyRef.current = false;
    }
  }, []);

  const runCompanionAction = useCallback(
    async (action: () => Promise<void>) => {
      if (companionBusyRef.current) return;
      companionBusyRef.current = true;
      setCompanionBusy(true);
      try {
        await runAction(action);
      } finally {
        companionBusyRef.current = false;
        setCompanionBusy(false);
      }
    },
    [runAction],
  );

  const persistCompanionPreferences = useCallback(
    (patch: Partial<CompanionPreferences>, successMessage: string) => {
      if (!accessToken || !gatewayUrl) {
        Alert.alert('保存失败', '请先登录并连接网关');
        return;
      }
      const client = createSettingsClient(gatewayUrl);
      void runCompanionAction(async () => {
        await client.putCompanion(accessToken, buildCompanionPutPayload({ preferences: patch }));
        Alert.alert('已保存', successMessage);
      });
    },
    [accessToken, gatewayUrl, runCompanionAction],
  );

  const changeCompanionVoiceRate = useCallback(
    (delta: number) => {
      const current = companionPreferencesRef.current.voiceRate;
      const next = stepCompanionVoiceRate(current, delta);
      if (next === current) {
        Alert.alert(
          '已到范围边界',
          `语速范围为 ${COMPANION_VOICE_RATE_MIN.toFixed(2)}–${COMPANION_VOICE_RATE_MAX.toFixed(2)}x`,
        );
        return;
      }
      persistCompanionPreferences({ voiceRate: next }, `语速已更新为 ${next.toFixed(2)}x`);
    },
    [persistCompanionPreferences],
  );

  const openCompanionVoiceRateModal = useCallback(() => {
    setCompanionVoiceRateInput(companionPreferencesRef.current.voiceRate.toFixed(2));
    setCompanionVoiceRateError(null);
    setCompanionVoiceRateModalVisible(true);
  }, []);

  const handleSaveCompanionVoiceRate = useCallback(async () => {
    if (companionVoiceRateSaving) return;
    if (!accessToken || !gatewayUrl) {
      const message = '请先登录并连接网关';
      setCompanionVoiceRateError(message);
      Alert.alert('保存失败', message);
      return;
    }
    const result = validateCompanionVoiceRateInput(companionVoiceRateInput);
    if (!result.ok) {
      setCompanionVoiceRateError(result.error);
      return;
    }
    setCompanionVoiceRateError(null);
    setCompanionVoiceRateSaving(true);
    try {
      await createSettingsClient(gatewayUrl).putCompanion(
        accessToken,
        buildCompanionPutPayload({ preferences: { voiceRate: result.value } }),
      );
      setCompanionVoiceRateModalVisible(false);
      Alert.alert('已保存', `语速已更新为 ${result.value.toFixed(2)}x`);
      await loadLiveRef.current();
    } catch (e) {
      const message = e instanceof Error ? e.message : '保存语速失败，请稍后重试';
      setCompanionVoiceRateError(message);
      Alert.alert('保存失败', message);
    } finally {
      setCompanionVoiceRateSaving(false);
    }
  }, [accessToken, companionVoiceRateInput, companionVoiceRateSaving, gatewayUrl]);

  const openCreateCompanionBindingModal = useCallback(() => {
    setCompanionBindingEditingAgentId(null);
    setCompanionBindingForm(createCompanionBindingForm());
    setCompanionBindingError(null);
    setCompanionBindingModalVisible(true);
  }, []);

  const openEditCompanionBindingModal = useCallback(
    (agentId: string, binding: CompanionAgentBinding) => {
      setCompanionBindingEditingAgentId(agentId);
      setCompanionBindingForm(createCompanionBindingForm(agentId, binding));
      setCompanionBindingError(null);
      setCompanionBindingModalVisible(true);
    },
    [],
  );

  const updateCompanionBindingForm = useCallback((patch: Partial<CompanionBindingFormValues>) => {
    setCompanionBindingForm((current) => ({ ...current, ...patch }));
    setCompanionBindingError(null);
  }, []);

  const handleSaveCompanionBinding = useCallback(async () => {
    if (companionBindingSaving) return;
    if (!accessToken || !gatewayUrl) {
      const message = '请先登录并连接网关';
      setCompanionBindingError(message);
      Alert.alert('保存失败', message);
      return;
    }
    const result = validateCompanionBindingForm(companionBindingForm);
    if (!result.ok) {
      setCompanionBindingError(result.error);
      return;
    }
    const baseBindings = companionBindingEditingAgentId
      ? removeCompanionBinding(companionBindingsRef.current, companionBindingEditingAgentId)
      : companionBindingsRef.current;
    const nextBindings = upsertCompanionBinding(
      baseBindings,
      result.payload.agentId,
      result.payload.binding,
    );
    setCompanionBindingError(null);
    setCompanionBindingSaving(true);
    try {
      await createSettingsClient(gatewayUrl).putCompanion(
        accessToken,
        buildCompanionPutPayload({ bindings: nextBindings }),
      );
      setCompanionBindingModalVisible(false);
      Alert.alert('已保存', `Agent「${result.payload.agentId}」的绑定已更新`);
      await loadLiveRef.current();
    } catch (e) {
      const message = e instanceof Error ? e.message : '保存 Agent 绑定失败，请稍后重试';
      setCompanionBindingError(message);
      Alert.alert('保存失败', message);
    } finally {
      setCompanionBindingSaving(false);
    }
  }, [
    accessToken,
    companionBindingEditingAgentId,
    companionBindingForm,
    companionBindingSaving,
    gatewayUrl,
  ]);

  const confirmRemoveCompanionBinding = useCallback(
    (agentId: string) => {
      Alert.alert('移除 Agent 绑定', `确认移除 Agent「${agentId}」的 Buddy 绑定？`, [
        { text: '取消', style: 'cancel' },
        {
          text: '移除',
          style: 'destructive',
          onPress: () => {
            if (!accessToken || !gatewayUrl) {
              Alert.alert('移除失败', '请先登录并连接网关');
              return;
            }
            const nextBindings = removeCompanionBinding(companionBindingsRef.current, agentId);
            const client = createSettingsClient(gatewayUrl);
            void runCompanionAction(async () => {
              await client.putCompanion(
                accessToken,
                buildCompanionPutPayload({ bindings: nextBindings }),
              );
              Alert.alert('已移除', `已移除 Agent「${agentId}」的绑定`);
            });
          },
        },
      ]);
    },
    [accessToken, gatewayUrl, runCompanionAction],
  );

  const handleSaveNickname = useCallback(async () => {
    if (nicknameSaving) return;
    const result = buildProfileUpdateInput(nicknameInput);
    if (!result.ok) {
      setNicknameModalError(result.error);
      return;
    }
    if (!accessToken || !gatewayUrl) {
      const message = '请先登录并连接网关';
      setNicknameModalError(message);
      Alert.alert('保存失败', message);
      return;
    }
    setNicknameModalError(null);
    setNicknameSaving(true);
    try {
      await createSettingsClient(gatewayUrl).putProfile(accessToken, result.payload);
      setNicknameModalVisible(false);
      Alert.alert(
        '已保存',
        result.payload.nickname ? `昵称已更新为「${result.payload.nickname}」` : '昵称已清除',
      );
      await loadLiveRef.current();
    } catch (e) {
      const message = e instanceof Error ? e.message : '保存昵称失败，请稍后重试';
      setNicknameModalError(message);
      Alert.alert('保存失败', message);
    } finally {
      setNicknameSaving(false);
    }
  }, [accessToken, gatewayUrl, nicknameInput, nicknameSaving]);

  const handleSavePatterns = useCallback(async () => {
    if (patternsSaving) return;
    if (!accessToken || !gatewayUrl) {
      const message = '请先登录并连接网关';
      setPatternsModalError(message);
      Alert.alert('保存失败', message);
      return;
    }
    const nextPatterns = parseFilePatternsInput(patternsInput);
    setPatternsModalError(null);
    setPatternsSaving(true);
    try {
      await createSettingsClient(gatewayUrl).putFilePatterns(accessToken, nextPatterns);
      setPatternsModalVisible(false);
      Alert.alert('已保存', `文件过滤规则已更新，共 ${nextPatterns.length} 条`);
      await loadLiveRef.current();
    } catch (e) {
      const message = e instanceof Error ? e.message : '保存文件过滤规则失败，请稍后重试';
      setPatternsModalError(message);
      Alert.alert('保存失败', message);
    } finally {
      setPatternsSaving(false);
    }
  }, [accessToken, gatewayUrl, patternsInput, patternsSaving]);

  const handleSaveRule = useCallback(async () => {
    if (ruleSaving) return;
    if (!accessToken || !gatewayUrl) {
      const message = '请先登录并连接网关';
      setRuleModalError(message);
      Alert.alert('保存失败', message);
      return;
    }
    const current = securityRulesRef.current;
    const result = addPermissionRule(current.rules, {
      action: ruleAction,
      pattern: rulePattern,
      permission: rulePermission,
    });
    if (!result.ok) {
      setRuleModalError(result.error);
      return;
    }
    setRuleModalError(null);
    setRuleSaving(true);
    try {
      await createSettingsClient(gatewayUrl).putPermissionRules(
        accessToken,
        buildPermissionRulesPayload(result.rules, current.workspaceRoot),
      );
      securityRulesRef.current = { rules: result.rules, workspaceRoot: current.workspaceRoot };
      setRuleModalVisible(false);
      Alert.alert('已保存', `已新增权限规则：${result.rule.permission} · ${result.rule.pattern}`);
      await loadLiveRef.current();
    } catch (e) {
      const message = e instanceof Error ? e.message : '保存权限规则失败，请稍后重试';
      setRuleModalError(message);
      Alert.alert('保存失败', message);
    } finally {
      setRuleSaving(false);
    }
  }, [accessToken, gatewayUrl, ruleAction, rulePattern, rulePermission, ruleSaving]);

  useEffect(() => {
    securityExpandedRef.current = false;
    setCompanionBindingModalVisible(false);
    setCompanionVoiceRateModalVisible(false);
  }, [sectionKey]);

  const loadLive = useCallback(async () => {
    if (!meta?.live) {
      setGroups(meta?.staticGroups ?? []);
      setLoading(false);
      return;
    }
    if (!accessToken || !gatewayUrl) {
      setError('请先登录并连接网关');
      setGroups([
        {
          title: '状态',
          rows: [
            {
              title: '未连接',
              subtitle: '登录后可读取实时配置',
              trailing: '离线',
              tone: 'warning',
            },
          ],
        },
      ]);
      setLoading(false);
      return;
    }

    setError(null);
    try {
      if (sectionKey === 'display') {
        const client = createSettingsClient(gatewayUrl);
        const [raw, profileResult] = await Promise.all([
          client.getDisplayPreferences(accessToken),
          client.getProfile(accessToken).then(
            (value) => ({ ok: true as const, value }),
            () => ({ ok: false as const, value: null }),
          ),
        ]);
        const record = asRecord(raw) ?? {};
        const preferences = asRecord(record['preferences']) ?? {};
        const themeMode = resolveThemeMode(preferences['themeMode']);
        const nextTheme = nextThemeMode(preferences['themeMode']);
        const messageLayout = isMessageLayoutMode(preferences['messageLayout'])
          ? preferences['messageLayout']
          : null;
        const executionTraceMode = isExecutionTraceDisplayMode(preferences['executionTraceMode'])
          ? preferences['executionTraceMode']
          : null;
        const updatedAt = typeof record['updatedAt'] === 'string' ? record['updatedAt'] : '—';
        const profile = profileResult.ok ? asRecord(profileResult.value) : null;
        const currentNickname =
          profile && typeof profile['nickname'] === 'string' ? profile['nickname'] : '';
        const persistPreference = (
          key: EditableDisplayPreferenceKey,
          value: boolean | MessageLayoutMode | ExecutionTraceDisplayMode | ThemeMode,
        ) => {
          void runAction(async () => {
            await client.putDisplayPreferences(
              accessToken,
              mergeDisplayPreference(preferences, key, value),
            );
          });
        };
        const accountRows: Row[] = profile
          ? [
              {
                title: '当前用户',
                subtitle:
                  typeof profile['email'] === 'string' ? profile['email'] : '已登录工作台账号',
                trailing: typeof profile['displayName'] === 'string' ? profile['displayName'] : '—',
              },
              {
                title: '昵称',
                subtitle: '仅影响当前账号展示，留空保存可清除',
                trailing: currentNickname.length > 0 ? currentNickname : '未设置',
                actions: [
                  {
                    label: currentNickname.length > 0 ? '编辑' : '设置',
                    onPress: () => {
                      setNicknameInput(currentNickname);
                      setNicknameModalError(null);
                      setNicknameModalVisible(true);
                    },
                  },
                ],
              },
            ]
          : [
              {
                title: '账号资料读取失败',
                subtitle: '暂时无法读取当前登录账号',
                trailing: '错误',
                tone: 'danger',
              },
            ];
        const nextMessageLayout = nextMessageLayoutMode(preferences['messageLayout']);
        const nextExecutionTrace = nextExecutionTraceDisplayMode(preferences['executionTraceMode']);
        const booleanPreferenceDefs: Array<{
          key: DisplayBooleanPreferenceKey;
          title: string;
          subtitle: string;
        }> = [
          {
            key: 'showMessageTimestamps',
            title: '消息时间戳',
            subtitle: '在消息元信息中显示时间',
          },
          { key: 'showDuration', title: '耗时', subtitle: '显示每次响应耗时' },
          { key: 'showTokenBreakdown', title: 'Token 明细', subtitle: '显示输入 / 输出 Token' },
          { key: 'showReasoningBlock', title: '推理过程', subtitle: '显示模型推理内容' },
          {
            key: 'showPinnedQuestion',
            title: '当前提问吸顶条',
            subtitle: '聊天页顶部固定显示当前提问',
          },
        ];
        const preferenceRows: Row[] = [
          {
            title: '主题模式',
            subtitle: '同步到桌面端 / Web；移动端界面当前固定浅色',
            trailing: THEME_MODE_LABELS[themeMode],
            actions: [
              {
                label: `切换为 ${THEME_MODE_LABELS[nextTheme]}`,
                onPress: () => persistPreference('themeMode', nextTheme),
              },
            ],
          },
          {
            title: '消息布局',
            subtitle: `当前 ${messageLayout ?? '未设置'}，点击切换`,
            trailing: messageLayout ?? '未设置',
            actions: [
              {
                label: `切换为 ${nextMessageLayout}`,
                onPress: () => persistPreference('messageLayout', nextMessageLayout),
              },
            ],
          },
          {
            title: '执行过程折叠',
            subtitle: executionTraceMode
              ? describeExecutionTraceDisplayMode(executionTraceMode)
              : '点击设置执行过程折叠档位',
            trailing: executionTraceMode ?? '未设置',
            actions: [
              {
                label: `改为${describeExecutionTraceDisplayMode(nextExecutionTrace)}`,
                onPress: () => persistPreference('executionTraceMode', nextExecutionTrace),
              },
            ],
          },
          ...booleanPreferenceDefs.map((def): Row => {
            const enabled = resolveDisplayBooleanPreference(preferences, def.key);
            return {
              title: def.title,
              subtitle: def.subtitle,
              trailing: enabled ? '开' : '关',
              tone: enabled ? 'success' : 'default',
              actions: [
                {
                  label: enabled ? '关闭' : '开启',
                  onPress: () => persistPreference(def.key, !enabled),
                },
              ],
            };
          }),
          { title: '最近同步', subtitle: '显示偏好更新时间', trailing: updatedAt },
        ];
        setGroups([
          {
            title: '账号资料',
            rows: accountRows,
          },
          {
            title: '移动端显示',
            rows: [
              { title: '主题模式', subtitle: '移动端当前固定浅色主题', trailing: '浅色' },
              { title: '字体大小', subtitle: '跟随系统字号', trailing: '系统' },
            ],
          },
          {
            title: '桌面端同步偏好',
            rows: preferenceRows,
          },
        ]);
        return;
      }

      if (sectionKey === 'companion') {
        const client = createSettingsClient(gatewayUrl);
        const raw = await client.getCompanion(accessToken);
        const record = asRecord(raw) ?? {};
        const preferences = extractCompanionPreferences(record['preferences']);
        const bindings = extractCompanionBindings(record['bindings']);
        const activeBinding = parseCompanionBinding(record['activeBinding']);
        const feature = asRecord(record['feature']) ?? {};
        const profile = extractCompanionProfileSummary(record['profile']);
        companionPreferencesRef.current = preferences;
        companionBindingsRef.current = bindings;
        const enabled = preferences.enabled && feature['enabled'] !== false;
        const bindingEntries = Object.entries(bindings).sort(([left], [right]) =>
          left.localeCompare(right),
        );

        const preferenceRows: Row[] = [
          {
            title: '伴侣能力',
            subtitle: '网关 Companion 开关',
            trailing: enabled ? '已启用' : '已关闭',
            tone: enabled ? 'success' : 'default',
            actions: [
              {
                label: enabled ? '关闭伴侣' : '启用伴侣',
                onPress: () =>
                  persistCompanionPreferences(
                    { enabled: !enabled },
                    enabled ? '伴侣能力已关闭' : '伴侣能力已启用',
                  ),
              },
            ],
          },
          {
            title: '静音',
            subtitle: '暂停 Buddy 的主动提示与声音',
            trailing: preferences.muted ? '已静音' : '未静音',
            tone: preferences.muted ? 'warning' : 'default',
            actions: [
              {
                label: preferences.muted ? '取消静音' : '静音',
                onPress: () =>
                  persistCompanionPreferences(
                    { muted: !preferences.muted },
                    preferences.muted ? '已取消静音' : '已静音',
                  ),
              },
            ],
          },
          {
            title: '减少动效',
            subtitle: '降低 Buddy 动效与过渡',
            trailing: preferences.reducedMotion ? '开' : '关',
            tone: preferences.reducedMotion ? 'success' : 'default',
            actions: [
              {
                label: preferences.reducedMotion ? '关闭' : '开启',
                onPress: () =>
                  persistCompanionPreferences(
                    { reducedMotion: !preferences.reducedMotion },
                    preferences.reducedMotion ? '已关闭减少动效' : '已开启减少动效',
                  ),
              },
            ],
          },
        ];

        const bindingsRows: Row[] = [];
        if (activeBinding) {
          bindingsRows.push({
            title: '当前生效绑定',
            subtitle: describeCompanionBinding(activeBinding),
            trailing: '生效',
            tone: 'success',
          });
        }
        for (const [agentId, binding] of bindingEntries) {
          bindingsRows.push({
            title: binding.displayName ? `${binding.displayName} (${agentId})` : agentId,
            subtitle: describeCompanionBinding(binding),
            trailing: '已绑定',
            tone: 'success',
            actions: [
              {
                label: '编辑',
                onPress: () => openEditCompanionBindingModal(agentId, binding),
              },
              {
                label: '移除',
                onPress: () => confirmRemoveCompanionBinding(agentId),
              },
            ],
          });
        }
        bindingsRows.push({
          title: bindingEntries.length > 0 ? '新增 Agent 绑定' : '暂无 Agent 绑定',
          subtitle:
            bindingEntries.length > 0
              ? '保存会发送完整绑定表，其余 Agent 绑定保持不变'
              : '为指定 Agent 配置专属 Buddy 外观与语音覆盖',
          trailing: `${bindingEntries.length} 个`,
          actions: [
            {
              label: '添加绑定',
              onPress: openCreateCompanionBindingModal,
            },
          ],
        });

        setGroups([
          {
            title: '伴侣状态',
            rows: [
              ...preferenceRows,
              {
                title: '当前档案',
                subtitle: profile
                  ? `${profile.species}${profile.archetype ? ` · ${profile.archetype}` : ''}`
                  : '—',
                trailing: profile?.name ?? '—',
              },
              ...(profile?.note
                ? [
                    {
                      title: '档案基调（只读）',
                      subtitle: profile.note,
                      trailing: profile.rarityStars || '只读',
                    },
                  ]
                : []),
              ...(profile && profile.traits.length > 0
                ? [
                    {
                      title: '关注标签（只读）',
                      subtitle: profile.traits.join(' / '),
                      trailing: '只读',
                    },
                  ]
                : []),
            ],
          },
          {
            title: '偏好与语音',
            rows: [
              {
                title: '注入策略',
                subtitle: 'companion 上下文进入模型上下文的时机',
                trailing: COMPANION_INJECTION_MODE_LABELS[preferences.injectionMode],
                actions: COMPANION_INJECTION_MODES.map((mode) => ({
                  label: COMPANION_INJECTION_MODE_LABELS[mode],
                  onPress: () =>
                    persistCompanionPreferences(
                      { injectionMode: mode },
                      `注入策略已切换为「${COMPANION_INJECTION_MODE_LABELS[mode]}」`,
                    ),
                })),
              },
              {
                title: '回复详细度',
                subtitle: '影响 companion 输出约束',
                trailing: COMPANION_VERBOSITY_LABELS[preferences.verbosity],
                actions: COMPANION_VERBOSITIES.map((verbosity) => ({
                  label: COMPANION_VERBOSITY_LABELS[verbosity],
                  onPress: () =>
                    persistCompanionPreferences(
                      { verbosity },
                      `回复详细度已切换为「${COMPANION_VERBOSITY_LABELS[verbosity]}」`,
                    ),
                })),
              },
              {
                title: '主题变体',
                subtitle: 'Buddy 配色与主题风格',
                trailing: COMPANION_THEME_VARIANT_LABELS[preferences.themeVariant],
                actions: COMPANION_THEME_VARIANTS.map((themeVariant) => ({
                  label: COMPANION_THEME_VARIANT_LABELS[themeVariant],
                  onPress: () =>
                    persistCompanionPreferences(
                      { themeVariant },
                      `主题变体已切换为「${COMPANION_THEME_VARIANT_LABELS[themeVariant]}」`,
                    ),
                })),
              },
              {
                title: '语音播报',
                subtitle: '语音输出开关',
                trailing: preferences.voiceOutputEnabled ? '开' : '关',
                tone: preferences.voiceOutputEnabled ? 'success' : 'default',
                actions: [
                  {
                    label: preferences.voiceOutputEnabled ? '关闭语音' : '开启语音',
                    onPress: () =>
                      persistCompanionPreferences(
                        { voiceOutputEnabled: !preferences.voiceOutputEnabled },
                        preferences.voiceOutputEnabled ? '语音播报已关闭' : '语音播报已开启',
                      ),
                  },
                ],
              },
              {
                title: '播报模式',
                subtitle: '哪些场景允许 Buddy 语音播报',
                trailing: COMPANION_VOICE_OUTPUT_MODE_LABELS[preferences.voiceOutputMode],
                actions: COMPANION_VOICE_OUTPUT_MODES.map((voiceOutputMode) => ({
                  label: COMPANION_VOICE_OUTPUT_MODE_LABELS[voiceOutputMode],
                  onPress: () =>
                    persistCompanionPreferences(
                      { voiceOutputMode },
                      `播报模式已切换为「${COMPANION_VOICE_OUTPUT_MODE_LABELS[voiceOutputMode]}」`,
                    ),
                })),
              },
              {
                title: '语音变体',
                subtitle: '系统默认 / 明亮 / 沉静',
                trailing: COMPANION_VOICE_VARIANT_LABELS[preferences.voiceVariant],
                actions: COMPANION_VOICE_VARIANTS.map((voiceVariant) => ({
                  label: COMPANION_VOICE_VARIANT_LABELS[voiceVariant],
                  onPress: () =>
                    persistCompanionPreferences(
                      { voiceVariant },
                      `语音变体已切换为「${COMPANION_VOICE_VARIANT_LABELS[voiceVariant]}」`,
                    ),
                })),
              },
              {
                title: '语音语速',
                subtitle: `范围 ${COMPANION_VOICE_RATE_MIN.toFixed(2)}–${COMPANION_VOICE_RATE_MAX.toFixed(2)}x，步进 ${COMPANION_VOICE_RATE_STEP.toFixed(2)}`,
                trailing: `${preferences.voiceRate.toFixed(2)}x`,
                actions: [
                  {
                    label: `-${COMPANION_VOICE_RATE_STEP.toFixed(2)}`,
                    onPress: () => changeCompanionVoiceRate(-COMPANION_VOICE_RATE_STEP),
                  },
                  {
                    label: `+${COMPANION_VOICE_RATE_STEP.toFixed(2)}`,
                    onPress: () => changeCompanionVoiceRate(COMPANION_VOICE_RATE_STEP),
                  },
                  {
                    label: '输入语速',
                    onPress: openCompanionVoiceRateModal,
                  },
                ],
              },
            ],
          },
          {
            title: `Agent 绑定 · ${bindingEntries.length} 个`,
            rows: bindingsRows,
          },
        ]);
        return;
      }

      if (sectionKey === 'agents') {
        const client = createAgentsClient(gatewayUrl);
        const snippetsClient = createPromptSnippetsClient(gatewayUrl);
        const [agentsResult, snippetsResult, snippetGroupsResult] = await Promise.allSettled([
          client.list(accessToken),
          snippetsClient.listSnippets(accessToken),
          snippetsClient.listGroups(accessToken),
        ]);
        if (agentsResult.status === 'rejected') {
          throw agentsResult.reason;
        }
        const agents = agentsResult.value;
        const snippets = snippetsResult.status === 'fulfilled' ? snippetsResult.value : null;
        const snippetGroups =
          snippetGroupsResult.status === 'fulfilled' ? snippetGroupsResult.value : null;
        const groupNames = new Map(
          (snippetGroups ?? []).map((group) => [group.id, group.name] as const),
        );
        const confirmRemoveAgent = (agent: (typeof agents)[number]) => {
          Alert.alert('删除 Agent', `确认删除「${agent.label || agent.id}」？`, [
            { text: '取消', style: 'cancel' },
            {
              text: '删除',
              style: 'destructive',
              onPress: () => {
                void runAction(async () => {
                  await client.remove(accessToken, agent.id);
                });
              },
            },
          ]);
        };
        const snippetRows: Row[] =
          snippets === null
            ? [
                {
                  title: '提示词片段读取失败',
                  subtitle: '稍后下拉刷新重试',
                  trailing: '错误',
                  tone: 'danger',
                },
              ]
            : snippets.length > 0
              ? snippets.slice(0, 8).map((snippet): Row => ({
                  title: snippet.title,
                  subtitle: snippet.content.replace(/\s+/g, ' ').slice(0, 80) || '空内容',
                  trailing: groupNames.get(snippet.groupId) ?? '片段',
                  actions: [
                    {
                      label: '查看',
                      onPress: () =>
                        Alert.alert(
                          snippet.title,
                          `${groupNames.get(snippet.groupId) ?? '未分组'}\n\n${snippet.content}`,
                        ),
                    },
                  ],
                }))
              : [
                  {
                    title: '暂无提示词片段',
                    subtitle: '可在输入框的快捷提示词中创建片段',
                    trailing: '空',
                  },
                ];
        setGroups([
          {
            title: `Agents · ${agents.length} 个`,
            rows:
              agents.length > 0
                ? agents.slice(0, 12).map((agent): Row => {
                    const actions: RowAction[] = [
                      {
                        label: '编辑',
                        onPress: () => {
                          router.push({
                            pathname: '/agent-edit',
                            params: { agentId: agent.id },
                          });
                        },
                      },
                    ];
                    if (agent.origin === 'custom') {
                      actions.push({
                        label: agent.enabled ? '停用' : '启用',
                        onPress: () => {
                          void runAction(async () => {
                            await client.update(accessToken, agent.id, {
                              enabled: !agent.enabled,
                            });
                          });
                        },
                      });
                    }
                    if (agent.resettable) {
                      actions.push({
                        label: '恢复默认',
                        onPress: () => {
                          void runAction(async () => {
                            await client.reset(accessToken, agent.id);
                          });
                        },
                      });
                    }
                    if (agent.removable) {
                      actions.push({
                        label: '删除',
                        onPress: () => confirmRemoveAgent(agent),
                      });
                    }
                    return {
                      title: agent.label || agent.id,
                      subtitle:
                        agent.description || `${agent.origin} · ${agent.aliases.length} 个别名`,
                      trailing: agent.enabled ? '开' : '关',
                      tone: agent.enabled ? 'success' : 'default',
                      actions,
                    };
                  })
                : [
                    {
                      title: '暂无 Agent',
                      subtitle: '可在桌面端创建或配置 Agent',
                      trailing: '空',
                    },
                  ],
          },
          {
            title: snippetGroups
              ? `提示词片段 · ${snippets?.length ?? 0} 条 / ${snippetGroups.length} 组`
              : '提示词片段',
            rows: snippetRows,
          },
        ]);
        return;
      }

      if (sectionKey === 'automation') {
        const [templatesResult, jobsResult] = await Promise.allSettled([
          createWorkflowsClient(gatewayUrl).listTemplates(accessToken),
          createCronClient(gatewayUrl).list(accessToken),
        ]);
        const templates = templatesResult.status === 'fulfilled' ? templatesResult.value : [];
        const jobs = jobsResult.status === 'fulfilled' ? jobsResult.value : [];
        const workflowsClient = createWorkflowsClient(gatewayUrl);
        const cronClient = createCronClient(gatewayUrl);
        const confirmDeleteTemplate = (template: (typeof templates)[number]) => {
          Alert.alert('删除工作流模板', `确认删除「${template.name}」？`, [
            { text: '取消', style: 'cancel' },
            {
              text: '删除',
              style: 'destructive',
              onPress: () => {
                void runAction(async () => {
                  await workflowsClient.removeTemplate(accessToken, template.id);
                });
              },
            },
          ]);
        };
        const confirmDeleteJob = (job: (typeof jobs)[number]) => {
          Alert.alert('删除定时任务', `确认删除「${job.name}」？`, [
            { text: '取消', style: 'cancel' },
            {
              text: '删除',
              style: 'destructive',
              onPress: () => {
                void runAction(async () => {
                  await cronClient.remove(accessToken, job.id);
                });
              },
            },
          ]);
        };
        setGroups([
          {
            title: `工作流模板 · ${templates.length} 个`,
            rows:
              templatesResult.status === 'rejected'
                ? [
                    {
                      title: '工作流模板读取失败',
                      subtitle:
                        templatesResult.reason instanceof Error
                          ? templatesResult.reason.message
                          : '请稍后重试',
                      trailing: '错误',
                      tone: 'danger' as const,
                    },
                  ]
                : templates.length > 0
                  ? templates.slice(0, 6).map((template): Row => ({
                      title: template.name,
                      subtitle: template.description || template.category,
                      trailing: `${template.nodes.length} 节点`,
                      actions: [
                        {
                          label: '编辑',
                          onPress: () => {
                            router.push({
                              pathname: '/workflow-new',
                              params: { templateId: template.id },
                            });
                          },
                        },
                        {
                          label: '查看',
                          onPress: () => {
                            const nodeLines = template.nodes
                              .slice(0, 12)
                              .map((node, index) => `${index + 1}. ${node.label}（${node.type}）`)
                              .join('\n');
                            const moreNodes =
                              template.nodes.length > 12
                                ? `\n… 另有 ${template.nodes.length - 12} 个节点`
                                : '';
                            Alert.alert(
                              template.name,
                              `${template.description || template.category}\n\n节点（${template.nodes.length}）\n${
                                nodeLines || '无'
                              }${moreNodes}\n\n连线：${template.edges.length} 条`,
                            );
                          },
                        },
                        {
                          label: '删除',
                          onPress: () => confirmDeleteTemplate(template),
                        },
                      ],
                    }))
                  : [
                      {
                        title: '暂无工作流模板',
                        subtitle: '点击下方「新建工作流模板」创建',
                        trailing: '空',
                      },
                    ],
          },
          {
            title: `定时任务 · ${jobs.length} 个`,
            rows:
              jobsResult.status === 'rejected'
                ? [
                    {
                      title: '定时任务读取失败',
                      subtitle:
                        jobsResult.reason instanceof Error
                          ? jobsResult.reason.message
                          : '请稍后重试',
                      trailing: '错误',
                      tone: 'danger' as const,
                    },
                  ]
                : jobs.length > 0
                  ? jobs.slice(0, 8).map((job): Row => ({
                      title: job.name,
                      subtitle:
                        job.scheduleDisplay || job.schedule_expr || job.schedule_kind || '定时任务',
                      trailing: job.enabled ? (job.running ? '运行中' : '已启用') : '已停用',
                      tone: job.enabled ? 'success' : 'default',
                      actions: [
                        {
                          label: job.enabled ? '停用' : '启用',
                          onPress: () => {
                            void runAction(async () => {
                              await cronClient.setEnabled(accessToken, job.id, !job.enabled);
                            });
                          },
                        },
                        {
                          label: '立即运行',
                          onPress: () => {
                            void runAction(async () => {
                              await cronClient.runNow(accessToken, job.id);
                              Alert.alert('已触发', `定时任务「${job.name}」已开始运行`);
                            });
                          },
                        },
                        {
                          label: '编辑',
                          onPress: () => {
                            router.push({
                              pathname: '/schedule-new',
                              params: { jobId: job.id },
                            });
                          },
                        },
                        {
                          label: '历史',
                          onPress: () => {
                            router.push({
                              pathname: '/schedule-history',
                              params: { jobId: job.id, name: job.name },
                            });
                          },
                        },
                        {
                          label: '删除',
                          onPress: () => confirmDeleteJob(job),
                        },
                      ],
                    }))
                  : [
                      {
                        title: '暂无定时任务',
                        subtitle: '点击下方「新建定时任务」创建',
                        trailing: '空',
                      },
                    ],
          },
        ]);
        return;
      }

      if (sectionKey === 'workspace') {
        const client = createWorkspaceClient(gatewayUrl);
        const settingsClient = createSettingsClient(gatewayUrl);
        const [roots, patternsResult] = await Promise.all([
          client.listRoots(accessToken),
          settingsClient.getFilePatterns(accessToken).then(
            (value) => ({ ok: true as const, value }),
            () => ({ ok: false as const, value: null }),
          ),
        ]);
        const patterns = patternsResult.ok ? extractFilePatterns(patternsResult.value) : null;
        const patternActions: RowAction[] =
          patterns !== null
            ? [
                {
                  label: '编辑',
                  onPress: () => {
                    setPatternsInput(formatFilePatternsForEditing(patterns));
                    setPatternsModalError(null);
                    setPatternsModalVisible(true);
                  },
                },
                ...(patterns.length > 0
                  ? [
                      {
                        label: '查看全部',
                        onPress: () => Alert.alert('文件过滤规则', patterns.join('\n')),
                      },
                    ]
                  : []),
              ]
            : [];
        setGroups([
          {
            title: `工作区根目录 · ${roots.length} 个`,
            rows:
              roots.length > 0
                ? roots.slice(0, 8).map((root): Row => ({
                    title: root,
                    subtitle: '网关工作区根目录',
                    trailing: '可用',
                    tone: 'success',
                  }))
                : [
                    {
                      title: '未返回工作区根目录',
                      subtitle: '请检查网关 WORKSPACE_ROOT 配置',
                      trailing: '空',
                    },
                  ],
          },
          {
            title: '文件过滤',
            rows: [
              {
                title: '忽略规则',
                subtitle:
                  patterns === null
                    ? '读取失败'
                    : patterns.length > 0
                      ? patterns.slice(0, 4).join('、')
                      : '未配置忽略规则，可点击编辑添加',
                trailing: patterns === null ? '错误' : `${patterns.length} 条`,
                tone: patterns === null ? 'danger' : 'default',
                ...(patternActions.length > 0 ? { actions: patternActions } : {}),
              },
            ],
          },
          {
            title: '桌面能力',
            rows: [
              { title: '桌面自动化', subtitle: '仅 Tauri 桌面端完整可用', trailing: '受限' },
              {
                title: '快照与审阅',
                subtitle: '移动端提供恢复与 diff 入口',
                trailing: '可用',
                tone: 'success',
              },
            ],
          },
        ]);
        return;
      }

      if (sectionKey === 'usage') {
        const client = createUsageClient(gatewayUrl);
        const [records, breakdown] = await Promise.all([
          client.getRecords(accessToken),
          client.getBreakdown(accessToken),
        ]);
        const normalizedRecords = normalizeUsageMonthlyRecords(records.records);
        const latest = getLatestUsageRecord(normalizedRecords);
        const totalTokens = (latest?.totalInputTokens ?? 0) + (latest?.totalOutputTokens ?? 0);
        const breakdownItems = Array.isArray(breakdown.breakdown) ? breakdown.breakdown : [];
        const exportInput: UsageExportInput = {
          records: normalizedRecords,
          breakdown: { monthlyCostUsd: breakdown.monthlyCostUsd, breakdown: breakdownItems },
          budgetUsd: records.budgetUsd,
        };
        const monthlyRows = normalizedRecords.slice(0, 12).map((record) => {
          const tokenParts = [
            `输入 ${formatTokens(record.totalInputTokens)}`,
            `输出 ${formatTokens(record.totalOutputTokens)}`,
          ];
          if (record.totalCacheReadTokens > 0) {
            tokenParts.push(`缓存读 ${formatTokens(record.totalCacheReadTokens)}`);
          }
          if (record.totalCacheWriteTokens > 0) {
            tokenParts.push(`缓存写 ${formatTokens(record.totalCacheWriteTokens)}`);
          }
          return {
            title: record.month,
            subtitle: tokenParts.join(' · '),
            trailing: formatUsd(record.totalCostUsd),
          };
        });
        setGroups([
          {
            title: '账单导出',
            rows: [
              {
                title: '导出用量账单',
                subtitle: 'CSV 为月度汇总；JSON 含月度记录与本月按模型拆分。',
                actions: [
                  {
                    label: '导出 CSV',
                    onPress: () => {
                      void exportUsageBill('csv', exportInput);
                    },
                  },
                  {
                    label: '导出 JSON',
                    onPress: () => {
                      void exportUsageBill('json', exportInput);
                    },
                  },
                ],
              },
            ],
          },
          {
            title: '本月概览',
            rows: [
              {
                title: 'Token 消耗',
                subtitle: latest?.month ? `${latest.month} 输入+输出` : '最近月份',
                trailing: formatTokens(totalTokens),
              },
              {
                title: '预估费用',
                subtitle: '本月费用合计',
                trailing: formatUsd(breakdown.monthlyCostUsd || latest?.totalCostUsd || 0),
              },
              {
                title: '预算',
                subtitle: '账户预算额度',
                trailing: formatUsd(records.budgetUsd),
              },
            ],
          },
          {
            title: '月度明细',
            rows:
              monthlyRows.length > 0
                ? monthlyRows
                : [{ title: '暂无月度用量', subtitle: '网关尚未记录用量', trailing: '—' }],
          },
          {
            title: '按模型拆分',
            rows:
              breakdownItems.length > 0
                ? breakdownItems.slice(0, 6).map((item) => ({
                    title: item.modelName || '未知模型',
                    subtitle: `输入 ${formatUsd(item.inputCost)} · 输出 ${formatUsd(item.outputCost)}`,
                    trailing: formatUsd(item.totalCost),
                  }))
                : [{ title: '暂无拆分数据', subtitle: '本月还没有用量记录', trailing: '—' }],
          },
        ]);
        return;
      }

      if (sectionKey === 'memory') {
        const client = createMemoriesClient(gatewayUrl);
        // 拉取结果与成功与否分开：后端返回 `{ stats }` / `{ settings }` 包装形态，
        // 且失败必须能被区分，不能把「加载失败」渲染成「空库 / 开关关闭」。
        const [statsResult, listResult, settingsResult, pendingResult] = await Promise.all([
          client.getStats(accessToken).then(
            (value) => ({ ok: true as const, value }),
            (error: unknown) => ({ ok: false as const, error }),
          ),
          client.list(accessToken).then(
            (value) => ({ ok: true as const, value }),
            (error: unknown) => ({ ok: false as const, error }),
          ),
          client.getSettings(accessToken).then(
            (value) => ({ ok: true as const, value }),
            (error: unknown) => ({ ok: false as const, error }),
          ),
          client.countPendingProposals(accessToken).then(
            (value) => ({ ok: true as const, value }),
            (error: unknown) => ({ ok: false as const, error }),
          ),
        ]);

        const list = listResult.ok
          ? asArray(
              asRecord(listResult.value)?.['memories'] ?? asRecord(listResult.value)?.['items'],
            )
          : [];
        // 后端契约：GET /memories/stats 与 /memories/settings 均返回包装对象
        // （`reply.send({ stats })` / `{ settings }`），直接读顶层字段会把「加载失败」
        // 显示成「空库 / 开关关闭」。这里显式标注为 `Record<string, unknown>` 以保留索引签名。
        const stats: Record<string, unknown> | null = statsResult.ok
          ? asInnerRecord(statsResult.value, 'stats')
          : null;
        const memorySettings = settingsResult.ok
          ? extractMemorySettings(settingsResult.value)
          : null;

        const total =
          stats && typeof stats['total'] === 'number'
            ? stats['total']
            : stats && typeof stats['count'] === 'number'
              ? stats['count']
              : list.length;

        const statsTrailing = statsResult.ok ? `${total} 条` : '读取失败';
        const memorySettingsTrailing = memorySettings
          ? memorySettings.enabled
            ? '开'
            : '关'
          : '读取失败';
        const extractTrailing = memorySettings
          ? memorySettings.autoExtract
            ? '开'
            : '关'
          : '读取失败';
        const pendingTrailing = pendingResult.ok ? `${String(pendingResult.value)} 条` : '读取失败';

        const recentRows: Row[] =
          listResult.ok && list.length > 0
            ? list.slice(0, 5).map((item, index) => {
                const rec = asRecord(item) ?? {};
                const memoryId = typeof rec['id'] === 'string' ? rec['id'] : null;
                const revision = typeof rec['revision'] === 'number' ? rec['revision'] : undefined;
                const content =
                  typeof rec['value'] === 'string'
                    ? rec['value']
                    : typeof rec['content'] === 'string'
                      ? rec['content']
                      : typeof rec['text'] === 'string'
                        ? rec['text']
                        : '记忆条目';
                const row: Row = {
                  title: typeof rec['key'] === 'string' ? rec['key'] : `记忆 ${index + 1}`,
                  subtitle: content.slice(0, 80),
                };
                if (memoryId) {
                  row.actions = [
                    {
                      label: '删除',
                      onPress: () => {
                        Alert.alert('删除记忆', '确认删除这条记忆？此操作不可撤销。', [
                          { text: '取消', style: 'cancel' },
                          {
                            text: '删除',
                            style: 'destructive',
                            onPress: () => {
                              void runAction(async () => {
                                await client.remove(
                                  accessToken,
                                  memoryId,
                                  revision !== undefined
                                    ? { expectedRevision: revision }
                                    : undefined,
                                );
                              });
                            },
                          },
                        ]);
                      },
                    },
                  ];
                }
                return row;
              })
            : [
                {
                  title: listResult.ok ? '暂无记忆' : '记忆列表读取失败',
                  subtitle: listResult.ok ? '对话沉淀后将出现在这里' : '稍后下拉刷新重试',
                  trailing: listResult.ok ? '空' : '错误',
                  tone: listResult.ok ? 'default' : 'danger',
                } satisfies Row,
              ];

        setGroups([
          {
            title: '记忆库',
            rows: [
              {
                title: '长期记忆',
                subtitle: memorySettings
                  ? `${statsTrailing} · ${
                      memorySettings.enabled ? '跨会话可检索记忆条目' : '已停用，不再读取或写入记忆'
                    }`
                  : '网关记忆开关读取失败',
                trailing: memorySettingsTrailing,
                tone: memorySettings ? (memorySettings.enabled ? 'success' : 'default') : 'danger',
                actions: memorySettings
                  ? [
                      {
                        label: memorySettings.enabled ? '停用' : '启用',
                        onPress: () => {
                          if (!memorySettings) return;
                          void runAction(async () => {
                            await client.putSettings(
                              accessToken,
                              buildMemorySettingsUpdate(memorySettings, {
                                enabled: !memorySettings.enabled,
                              }),
                            );
                          });
                        },
                      },
                    ]
                  : undefined,
              },
              {
                title: '自动提取',
                subtitle: memorySettings
                  ? memorySettings.autoExtract && !memorySettings.enabled
                    ? '已开启，但长期记忆停用时不生效'
                    : '只生成待确认提议，不会自动写入记忆'
                  : '网关记忆设置读取失败',
                trailing: extractTrailing,
                tone: memorySettings
                  ? memorySettings.autoExtract && memorySettings.enabled
                    ? 'success'
                    : memorySettings.autoExtract
                      ? 'warning'
                      : 'default'
                  : 'danger',
                actions: memorySettings
                  ? [
                      {
                        label: memorySettings.autoExtract ? '关闭' : '开启',
                        onPress: () => {
                          if (!memorySettings) return;
                          void runAction(async () => {
                            await client.putSettings(
                              accessToken,
                              buildMemorySettingsUpdate(memorySettings, {
                                autoExtract: !memorySettings.autoExtract,
                              }),
                            );
                          });
                        },
                      },
                    ]
                  : undefined,
              },
            ],
          },
          {
            title: '待确认',
            rows: [
              {
                title: '待确认记忆',
                subtitle: '系统只提出建议，未修改正式记忆；可在下方查看完整内容并逐条确认。',
                trailing: pendingTrailing,
                tone: pendingResult.ok && pendingResult.value > 0 ? 'warning' : 'default',
              },
            ],
          },
          {
            title: '最近记忆',
            rows: recentRows,
          },
        ]);
        return;
      }

      if (sectionKey === 'security') {
        const client = createSettingsClient(gatewayUrl);
        const [rulesRaw, decisionsRaw] = await Promise.all([
          client.getPermissionRules(accessToken),
          client.getPermissionDecisions(accessToken),
        ]);
        const rulesView = extractPermissionRules(rulesRaw);
        securityRulesRef.current = {
          rules: rulesView.rules,
          workspaceRoot: rulesView.workspaceRoot,
        };
        const decisionsObj = asRecord(decisionsRaw) ?? {};
        const decisions = asArray(decisionsObj['decisions']);
        const persistRules = (nextRules: PermissionRuleRecord[]) => {
          void runAction(async () => {
            await client.putPermissionRules(
              accessToken,
              buildPermissionRulesPayload(nextRules, rulesView.workspaceRoot),
            );
            securityRulesRef.current = {
              rules: nextRules,
              workspaceRoot: rulesView.workspaceRoot,
            };
          });
        };
        const confirmRemoveRule = (rule: PermissionRuleRecord, index: number) => {
          Alert.alert(
            '移除权限规则',
            `确认移除「${rule.permission} · ${rule.pattern}」？依赖它的授权会立即失效。`,
            [
              { text: '取消', style: 'cancel' },
              {
                text: '移除',
                style: 'destructive',
                onPress: () => persistRules(removePermissionRuleAt(rulesView.rules, index)),
              },
            ],
          );
        };
        const ruleWindow = selectVisiblePermissionRules(
          rulesView.rules,
          securityExpandedRef.current,
        );
        const ruleRows: Row[] =
          ruleWindow.entries.length > 0
            ? ruleWindow.entries.map(({ rule, index }): Row => {
                const nextAction = nextPermissionRuleAction(rule.action);
                return {
                  title: rule.permission,
                  subtitle: rule.pattern,
                  trailing: describePermissionRuleAction(rule.action),
                  tone:
                    rule.action === 'allow'
                      ? 'success'
                      : rule.action === 'deny'
                        ? 'danger'
                        : 'warning',
                  actions: [
                    {
                      label: `改为${describePermissionRuleAction(nextAction)}`,
                      onPress: () => persistRules(cyclePermissionRuleAt(rulesView.rules, index)),
                    },
                    {
                      label: '移除',
                      onPress: () => confirmRemoveRule(rule, index),
                    },
                  ],
                };
              })
            : [
                {
                  title: '暂无权限规则',
                  subtitle: '会话中批准「永久允许」后会生成对应规则',
                  trailing: '空',
                },
              ];
        if (ruleWindow.total > PERMISSION_RULES_INITIAL_LIMIT) {
          const expanded = ruleWindow.hiddenCount === 0;
          ruleRows.push({
            title: expanded
              ? `收起规则列表（当前显示全部 ${ruleWindow.total} 条）`
              : `显示全部（${ruleWindow.total} 条）`,
            subtitle: expanded
              ? `已展开全部规则，点击收起回到前 ${PERMISSION_RULES_INITIAL_LIMIT} 条`
              : `当前仅展示前 ${PERMISSION_RULES_INITIAL_LIMIT} 条，另有 ${ruleWindow.hiddenCount} 条`,
            trailing: expanded ? '收起' : '展开',
            actions: [
              {
                label: expanded ? '收起' : `显示全部（${ruleWindow.total} 条）`,
                onPress: () => {
                  securityExpandedRef.current = !securityExpandedRef.current;
                  void loadLiveRef.current();
                },
              },
            ],
          });
        }
        const summaryRows: Row[] = [
          {
            title: '规则数量',
            subtitle: '工具与文件访问策略',
            trailing: `${rulesView.rules.length} 条`,
          },
          {
            title: '分类',
            subtitle: '权限类别元数据',
            trailing: `${rulesView.categoriesCount}`,
          },
        ];
        if (rulesView.workspaceRoot) {
          summaryRows.push({
            title: '工作区根',
            subtitle: rulesView.workspaceRoot,
            trailing: rulesView.workspaceRootFallback ? '已回退' : '当前',
            tone: rulesView.workspaceRootFallback ? 'warning' : 'default',
          });
        }
        summaryRows.push({
          title: '新增规则',
          subtitle: '按权限类别与匹配模式添加允许 / 询问 / 拒绝策略',
          trailing: '自定义',
          actions: [
            {
              label: '新建规则',
              onPress: () => {
                setRulePermission('');
                setRulePattern('*');
                setRuleAction('ask');
                setRuleModalError(null);
                setRuleModalVisible(true);
              },
            },
          ],
        });
        setGroups([
          {
            title: '权限规则',
            rows: summaryRows,
          },
          {
            title: `生效规则 · ${rulesView.rules.length}`,
            rows: ruleRows,
          },
          {
            title: '最近决策',
            rows:
              decisions.length > 0
                ? decisions.slice(0, 6).map((item, index) => {
                    const rec = asRecord(item) ?? {};
                    const tool =
                      typeof rec['toolName'] === 'string'
                        ? rec['toolName']
                        : typeof rec['action'] === 'string'
                          ? rec['action']
                          : `决策 ${index + 1}`;
                    const display = resolvePermissionDecisionDisplay(
                      rec['decision'] ?? rec['result'],
                    );
                    const scope = typeof rec['scope'] === 'string' ? rec['scope'] : '';
                    const createdAt = typeof rec['createdAt'] === 'string' ? rec['createdAt'] : '';
                    return {
                      title: tool,
                      subtitle:
                        [scope, createdAt].filter((part) => part.length > 0).join(' · ') ||
                        '权限审计记录',
                      trailing: display.label,
                      tone: display.tone,
                    } satisfies Row;
                  })
                : [
                    {
                      title: '暂无审计记录',
                      subtitle: '高风险操作决策会显示在这里',
                      trailing: '空',
                    },
                  ],
          },
        ]);
        return;
      }

      if (sectionKey === 'skills') {
        const client = createSkillsClient(gatewayUrl);
        const installedRaw = await client.listInstalled(accessToken);
        const skills = extractInstalledSkills(installedRaw);
        const confirmUninstall = (skill: (typeof skills)[number]) => {
          Alert.alert('卸载技能', `确认卸载「${skill.name}」？`, [
            { text: '取消', style: 'cancel' },
            {
              text: '卸载',
              style: 'destructive',
              onPress: () => {
                void runAction(async () => {
                  await client.uninstall(accessToken, skill.skillId);
                });
              },
            },
          ]);
        };
        setGroups([
          {
            title: `已安装技能 · ${skills.length} 个`,
            rows:
              skills.length > 0
                ? skills.slice(0, 20).map((skill): Row => ({
                    title: skill.name,
                    subtitle: skill.description || skill.sourceId,
                    trailing: skill.enabled ? '开' : '关',
                    tone: skill.enabled ? 'success' : 'default',
                    actions: [
                      {
                        label: skill.enabled ? '停用' : '启用',
                        onPress: () => {
                          void runAction(async () => {
                            await client.setEnabled(accessToken, skill.skillId, !skill.enabled);
                          });
                        },
                      },
                      {
                        label: '卸载',
                        onPress: () => confirmUninstall(skill),
                      },
                    ],
                  }))
                : [
                    {
                      title: '暂无已安装技能',
                      subtitle: '可在技能市场中搜索安装，或从本地工作区导入',
                      trailing: '空',
                    },
                  ],
          },
        ]);
        return;
      }

      if (sectionKey === 'plugins') {
        const settingsClient = createSettingsClient(gatewayUrl);
        const pluginsClient = createPluginsClient(gatewayUrl);
        const [pluginsResult, featureResult] = await Promise.allSettled([
          pluginsClient.list(accessToken),
          settingsClient.getPlugins(accessToken),
        ]);
        const plugins =
          pluginsResult.status === 'fulfilled' ? extractGatewayPlugins(pluginsResult.value) : null;
        const featureSettings =
          featureResult.status === 'fulfilled'
            ? extractPluginFeatureSettings(featureResult.value)
            : null;

        const pluginRows: Row[] = [];
        if (plugins === null) {
          pluginRows.push({
            title: '插件列表读取失败',
            subtitle:
              pluginsResult.status === 'rejected' && pluginsResult.reason instanceof Error
                ? pluginsResult.reason.message
                : '请稍后重试',
            trailing: '错误',
            tone: 'danger',
          });
        } else if (plugins.length === 0) {
          pluginRows.push({
            title: '暂无已安装插件',
            subtitle: '可在插件市场中从 GitHub 或本地路径安装',
            trailing: '空',
          });
        } else {
          for (const plugin of plugins.slice(0, 20)) {
            const installId = plugin.installId;
            const actions: RowAction[] = [];
            if (!plugin.guarded) {
              if (plugin.status === 'active') {
                actions.push({
                  label: '停用',
                  onPress: () => {
                    void runAction(async () => {
                      await pluginsClient.disable(accessToken, plugin.id);
                    });
                  },
                });
              } else {
                actions.push({
                  label: plugin.status === 'failed' ? '重试启用' : '启用',
                  onPress: () => {
                    void runAction(async () => {
                      const result = await pluginsClient.enable(accessToken, plugin.id);
                      if (!result.enabled && result.error) {
                        throw new Error(result.error);
                      }
                    });
                  },
                });
              }
              if (plugin.status === 'failed' && installId) {
                actions.push({
                  label: '重载',
                  onPress: () => {
                    void runAction(async () => {
                      const result = await pluginsClient.reload(accessToken, installId);
                      if (!result.reloaded && result.error) {
                        throw new Error(result.error);
                      }
                    });
                  },
                });
              }
              if (installId) {
                actions.push({
                  label: '卸载',
                  onPress: () => {
                    Alert.alert('卸载插件', `确认卸载「${plugin.id}」？`, [
                      { text: '取消', style: 'cancel' },
                      {
                        text: '卸载',
                        style: 'destructive',
                        onPress: () => {
                          void runAction(async () => {
                            await pluginsClient.remove(accessToken, installId);
                          });
                        },
                      },
                    ]);
                  },
                });
              }
            }
            const subtitleParts = [
              describeGatewayPluginStatus(plugin),
              plugin.guarded ? '受保护' : null,
              plugin.source,
            ].filter((part): part is string => Boolean(part));
            pluginRows.push({
              title: plugin.id,
              subtitle: subtitleParts.join(' · '),
              trailing:
                plugin.status === 'active'
                  ? '运行中'
                  : plugin.status === 'disabled'
                    ? '已停用'
                    : '失败',
              tone:
                plugin.status === 'active'
                  ? 'success'
                  : plugin.status === 'failed'
                    ? 'danger'
                    : 'default',
              ...(actions.length > 0 ? { actions } : {}),
            });
          }
        }

        const featureRows: Row[] = [];
        if (featureSettings === null) {
          featureRows.push({
            title: '插件能力开关读取失败',
            subtitle: '稍后下拉刷新重试',
            trailing: '错误',
            tone: 'danger',
          });
        } else {
          const defs: Array<{ key: PluginFeatureKey; subtitle: string; title: string }> = [
            {
              key: 'imageGeneration',
              title: '图片生成插件',
              subtitle: '独立图片生成工具与提供方',
            },
            {
              key: 'desktopControl',
              title: '桌面控制插件',
              subtitle: '鼠标、键盘与窗口控制',
            },
            {
              key: 'desktopAutomation',
              title: '桌面自动化插件',
              subtitle: '桌面自动化脚本与流程',
            },
          ];
          for (const def of defs) {
            const enabled = featureSettings[def.key]?.enabled === true;
            featureRows.push({
              title: def.title,
              subtitle: def.subtitle,
              trailing: enabled ? '开' : '关',
              tone: enabled ? 'success' : 'default',
              actions: [
                {
                  label: enabled ? '停用' : '启用',
                  onPress: () => {
                    void runAction(async () => {
                      await settingsClient.putPlugins(
                        accessToken,
                        buildPluginFeatureSettingsPayload(featureSettings, def.key, !enabled),
                      );
                    });
                  },
                },
              ],
            });
          }
        }

        setGroups([
          {
            title: plugins ? `已安装插件 · ${plugins.length} 个` : '已安装插件',
            rows: pluginRows,
          },
          { title: '能力开关', rows: featureRows },
        ]);
        return;
      }

      if (sectionKey === 'devtools') {
        const client = createSettingsClient(gatewayUrl);
        const [diagnosticsResult, logsResult, workersResult] = await Promise.all([
          client.getDiagnostics(accessToken).then(
            (value) => ({ ok: true as const, value }),
            () => ({ ok: false as const, value: null }),
          ),
          client.getDevLogs(accessToken).then(
            (value) => ({ ok: true as const, value }),
            () => ({ ok: false as const, value: null }),
          ),
          client.getWorkers(accessToken).then(
            (value) => ({ ok: true as const, value }),
            () => ({ ok: false as const, value: null }),
          ),
        ]);
        const diagnosticsRaw = diagnosticsResult.ok ? diagnosticsResult.value : null;
        const diagnostics = diagnosticsResult.ok
          ? asArray(
              asRecord(diagnosticsRaw)?.['items'] ??
                asRecord(diagnosticsRaw)?.['diagnostics'] ??
                diagnosticsRaw,
            )
          : null;
        const logs = logsResult.ok ? extractDevLogs(logsResult.value) : null;
        const workers = workersResult.ok ? extractWorkers(workersResult.value) : null;

        const confirmClearDiagnostics = () => {
          Alert.alert('清空诊断', '确认清空所有失败工具调用的诊断记录？', [
            { text: '取消', style: 'cancel' },
            {
              text: '清空',
              style: 'destructive',
              onPress: () => {
                void runAction(async () => {
                  await client.clearDiagnostics(accessToken);
                });
              },
            },
          ]);
        };
        const confirmClearLogs = () => {
          Alert.alert('清空日志', '确认清空最近工具执行与请求工作流日志？', [
            { text: '取消', style: 'cancel' },
            {
              text: '清空',
              style: 'destructive',
              onPress: () => {
                void runAction(async () => {
                  await client.clearDevLogs(accessToken);
                });
              },
            },
          ]);
        };

        setGroups([
          {
            title: '观测',
            rows: [
              {
                title: '运行日志',
                subtitle: '最近工具调用与请求工作流日志',
                trailing: logs === null ? '读取失败' : `${logs.length} 条`,
                tone:
                  logs === null
                    ? 'danger'
                    : logs.some((log) => log.level === 'error')
                      ? 'warning'
                      : 'success',
                ...(logs !== null && logs.length > 0
                  ? { actions: [{ label: '清空日志', onPress: confirmClearLogs }] }
                  : {}),
              },
              {
                title: '诊断记录',
                subtitle: '失败工具调用与诊断条目',
                trailing: diagnostics === null ? '读取失败' : `${diagnostics.length} 条`,
                tone:
                  diagnostics === null ? 'danger' : diagnostics.length > 0 ? 'warning' : 'success',
                ...(diagnostics !== null && diagnostics.length > 0
                  ? { actions: [{ label: '清空诊断', onPress: confirmClearDiagnostics }] }
                  : {}),
              },
              {
                title: 'Workers',
                subtitle: '网关后台任务 worker',
                trailing: workers === null ? '读取失败' : `${workers.length} 个`,
                tone: workers === null ? 'danger' : workers.length > 0 ? 'success' : 'default',
              },
              {
                title: '网关',
                subtitle: gatewayUrl,
                trailing: '已连接',
                tone: 'success',
              },
            ],
          },
          {
            title: '最近日志',
            rows:
              logs !== null && logs.length > 0
                ? logs.slice(0, 6).map((log): Row => ({
                    title: log.message,
                    subtitle: `${log.level} · ${log.toolName}`,
                    trailing: log.level === 'error' ? '错误' : '信息',
                    tone: log.level === 'error' ? 'danger' : 'default',
                  }))
                : [
                    {
                      title: logs === null ? '运行日志读取失败' : '暂无运行日志',
                      subtitle:
                        logs === null ? '稍后下拉刷新重试' : '工具调用与请求工作流会记录在这里',
                      trailing: logs === null ? '错误' : '空',
                      tone: logs === null ? 'danger' : 'default',
                    },
                  ],
          },
          {
            title: '最近诊断',
            rows:
              diagnostics !== null && diagnostics.length > 0
                ? diagnostics.slice(0, 6).map((item, index): Row => {
                    const rec = asRecord(item) ?? {};
                    return {
                      title:
                        typeof rec['message'] === 'string'
                          ? rec['message']
                          : typeof rec['filePath'] === 'string'
                            ? rec['filePath']
                            : `诊断 ${index + 1}`,
                      subtitle:
                        typeof rec['severity'] === 'string'
                          ? rec['severity']
                          : typeof rec['createdAt'] === 'string'
                            ? rec['createdAt']
                            : 'diagnostics',
                    };
                  })
                : [
                    {
                      title: diagnostics === null ? '诊断记录读取失败' : '暂无诊断',
                      subtitle: diagnostics === null ? '稍后下拉刷新重试' : '系统当前没有诊断条目',
                      trailing: diagnostics === null ? '错误' : '健康',
                      tone: diagnostics === null ? 'danger' : 'default',
                    },
                  ],
          },
        ]);
        return;
      }

      if (sectionKey === 'about') {
        const client = createSettingsClient(gatewayUrl);
        const [versionResult, consentResult] = await Promise.all([
          client.getVersion(accessToken).then(
            (value) => ({ ok: true as const, value }),
            (cause: unknown) => ({ ok: false as const, cause }),
          ),
          client.getTelemetryConsent(accessToken).then(
            (value) => ({ ok: true as const, value }),
            (cause: unknown) => ({ ok: false as const, cause }),
          ),
        ]);
        const versionInfo = versionResult.ok
          ? extractGatewayVersionInfo(versionResult.value)
          : null;
        const consentInfo = consentResult.ok ? extractTelemetryConsent(consentResult.value) : null;

        const versionRows: Row[] = versionInfo
          ? [
              {
                title: '网关版本',
                subtitle:
                  [
                    versionInfo.channel ? `检查通道 ${versionInfo.channel}` : '检查通道未知',
                    versionInfo.checkedAt
                      ? `检查于 ${formatVersionCheckedAt(versionInfo.checkedAt)}`
                      : null,
                    versionInfo.commit ? `提交 ${versionInfo.commit.slice(0, 12)}` : null,
                    versionInfo.build ? `构建 ${versionInfo.build}` : null,
                  ]
                    .filter((part): part is string => part !== null)
                    .join(' · ') || '网关版本信息',
                trailing: versionInfo.currentVersion ? `v${versionInfo.currentVersion}` : '未知',
                tone: versionInfo.checkError
                  ? 'danger'
                  : versionInfo.updateAvailable
                    ? 'warning'
                    : 'success',
              },
              {
                title: '可用更新',
                subtitle: versionInfo.checkError
                  ? versionInfo.checkError
                  : versionInfo.latestVersion
                    ? `最新发布 v${versionInfo.latestVersion}`
                    : '未能获取最新发布版本',
                trailing: versionInfo.checkError
                  ? '检查失败'
                  : versionInfo.updateAvailable
                    ? '可更新'
                    : '已是最新',
                tone: versionInfo.checkError
                  ? 'danger'
                  : versionInfo.updateAvailable
                    ? 'warning'
                    : 'success',
              },
            ]
          : [
              {
                title: '网关版本读取失败',
                subtitle: versionResult.ok
                  ? '网关返回了无法识别的版本数据'
                  : '暂时无法读取网关版本信息，稍后下拉刷新重试',
                trailing: '错误',
                tone: 'danger',
              },
            ];

        const consentRow: Row = consentInfo
          ? (() => {
              const toggle = resolveTelemetryToggle(consentInfo.status);
              return {
                title: '遥测同意',
                subtitle: `当前状态：${telemetryConsentLabel(consentInfo.status)}${
                  consentInfo.updatedAt
                    ? ` · 更新于 ${formatVersionCheckedAt(consentInfo.updatedAt)}`
                    : ''
                }。控制是否允许向网关上报匿名使用事件。`,
                trailing: telemetryConsentLabel(consentInfo.status),
                tone:
                  consentInfo.status === 'accepted'
                    ? 'success'
                    : consentInfo.status === 'declined'
                      ? 'default'
                      : 'warning',
                actions: [
                  {
                    label: toggle.label,
                    onPress: () => {
                      void runAction(async () => {
                        await client.updateTelemetryConsent(accessToken, toggle.nextStatus);
                        Alert.alert('遥测设置已更新', toggle.successMessage);
                      });
                    },
                  },
                ],
              } satisfies Row;
            })()
          : {
              title: '遥测状态读取失败',
              subtitle: '暂时无法读取遥测同意状态，可稍后下拉刷新重试',
              trailing: '错误',
              tone: 'danger',
              actions: [
                {
                  label: '同意遥测',
                  onPress: () => {
                    void runAction(async () => {
                      await client.updateTelemetryConsent(accessToken, 'accepted');
                      Alert.alert('遥测设置已更新', '已同意遥测上报。');
                    });
                  },
                },
              ],
            };

        setGroups([
          {
            title: '应用',
            rows: [
              {
                title: '当前版本',
                subtitle: 'OpenAWork Mobile',
                trailing: `v${APP_VERSION}`,
              },
              {
                title: '检查更新',
                subtitle:
                  otaState.status === 'up-to-date'
                    ? '已是最新版本'
                    : otaState.status === 'ready'
                      ? '更新就绪，可重启应用'
                      : otaState.status === 'error'
                        ? (otaState.errorMessage ?? '检查失败')
                        : otaState.status === 'checking' || otaState.status === 'downloading'
                          ? '正在检查/下载…'
                          : 'OTA 更新通道',
                trailing:
                  otaState.status === 'ready'
                    ? '待重启'
                    : otaState.status === 'up-to-date'
                      ? '最新'
                      : otaState.status === 'error'
                        ? '错误'
                        : '可检查',
                tone:
                  otaState.status === 'error'
                    ? 'danger'
                    : otaState.status === 'ready'
                      ? 'warning'
                      : 'success',
              },
            ],
          },
          {
            title: '网关',
            rows: [
              {
                title: '当前网关',
                subtitle: gatewayUrl,
                trailing: accessToken ? '已登录' : '未登录',
                tone: accessToken ? 'success' : 'warning',
              },
              ...versionRows,
              consentRow,
            ],
          },
          {
            title: '开源与反馈',
            rows: [
              ...ABOUT_LOCAL_LINKS.map((link): Row => ({
                title: link.label,
                subtitle: link.description,
                actions: [
                  {
                    label: '查看',
                    onPress: () => router.push(link.href),
                  },
                ],
              })),
              ...ABOUT_EXTERNAL_LINKS.map((link): Row => ({
                title: link.label,
                subtitle: link.description,
                actions: [
                  {
                    label: '打开',
                    onPress: () => openExternalUrl(link.url),
                  },
                ],
              })),
            ],
          },
        ]);
        return;
      }

      setGroups(meta.staticGroups ?? []);
    } catch (e) {
      setError(e instanceof Error ? e.message : '加载失败');
      setGroups([
        {
          title: '加载失败',
          rows: [
            {
              title: '无法读取实时数据',
              subtitle: e instanceof Error ? e.message : '未知错误',
              trailing: '重试',
              tone: 'danger',
            },
          ],
        },
      ]);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [
    accessToken,
    changeCompanionVoiceRate,
    confirmRemoveCompanionBinding,
    gatewayUrl,
    meta,
    otaState.errorMessage,
    otaState.status,
    openCompanionVoiceRateModal,
    openCreateCompanionBindingModal,
    openEditCompanionBindingModal,
    persistCompanionPreferences,
    runAction,
    sectionKey,
  ]);

  useEffect(() => {
    loadLiveRef.current = loadLive;
  }, [loadLive]);

  useFocusEffect(
    useCallback(() => {
      setLoading(Boolean(meta?.live));
      void loadLive();
    }, [loadLive, meta?.live]),
  );

  const deepLinks = useMemo(() => meta?.deepLinks ?? [], [meta?.deepLinks]);

  if (!meta) {
    return (
      <Screen>
        <View style={styles.missingWrap}>
          <Text style={styles.missingTitle}>未找到该设置分区</Text>
          <TouchableOpacity style={styles.primaryBtn} onPress={() => router.replace('/settings')}>
            <Text style={styles.primaryBtnText}>返回设置</Text>
          </TouchableOpacity>
        </View>
      </Screen>
    );
  }

  return (
    <Screen>
      <ScrollView
        style={styles.container}
        contentContainerStyle={[styles.content, { paddingBottom: bottomInset }]}
        refreshControl={
          meta.live ? (
            <RefreshControl
              refreshing={refreshing}
              onRefresh={() => {
                setRefreshing(true);
                void loadLive();
              }}
              tintColor={colors.accent}
            />
          ) : undefined
        }
      >
        <View style={styles.header}>
          <TouchableOpacity
            style={styles.backBtn}
            onPress={() => router.back()}
            activeOpacity={0.7}
          >
            <Ionicons name="arrow-back" size={20} color={colors.textDefault} />
          </TouchableOpacity>
          <Text style={styles.title}>{title}</Text>
        </View>
        <Text style={styles.subtitle}>{subtitle}</Text>

        {loading ? (
          <View style={styles.loadingBox}>
            <ActivityIndicator color={colors.accent} />
            <Text style={styles.loadingText}>加载中…</Text>
          </View>
        ) : null}

        {error ? (
          <SurfaceCard variant="soft" radius="lg" style={styles.errorCard}>
            <Text style={styles.errorTitle}>实时数据不可用</Text>
            <Text style={styles.errorText}>{error}</Text>
            <TouchableOpacity
              style={styles.secondaryBtn}
              onPress={() => {
                setLoading(true);
                void loadLive();
              }}
            >
              <Text style={styles.secondaryBtnText}>重试</Text>
            </TouchableOpacity>
          </SurfaceCard>
        ) : null}

        {sectionKey === 'companion' && companionBusy ? (
          <View style={styles.companionSavingBanner}>
            <ActivityIndicator size="small" color={colors.accent} />
            <Text style={styles.companionSavingText}>正在保存 Companion 配置…</Text>
          </View>
        ) : null}

        {!loading
          ? groups.map((group) => (
              <View key={group.title} style={styles.group}>
                <Text style={styles.groupTitle}>{group.title}</Text>
                <SurfaceCard variant="default" radius="lg" padding={0} style={styles.card}>
                  {group.rows.map((row, index) => {
                    const tone = toneStyle(row.tone);
                    return (
                      <View key={`${group.title}-${row.title}-${index}`}>
                        {index > 0 ? <View style={styles.divider} /> : null}
                        <View style={styles.row}>
                          <View style={styles.rowText}>
                            <Text style={styles.rowTitle}>{row.title}</Text>
                            <Text style={styles.rowSubtitle}>{row.subtitle}</Text>
                            {row.actions?.length ? (
                              <View style={styles.rowActions}>
                                {row.actions.map((action) => (
                                  <TouchableOpacity
                                    key={action.label}
                                    style={styles.rowActionBtn}
                                    onPress={action.onPress}
                                    activeOpacity={0.7}
                                    accessibilityRole="button"
                                  >
                                    <Text style={styles.rowActionText}>{action.label}</Text>
                                  </TouchableOpacity>
                                ))}
                              </View>
                            ) : null}
                          </View>
                          {row.trailing ? (
                            <View
                              style={[
                                styles.trailing,
                                { backgroundColor: tone.bg, borderColor: tone.border },
                              ]}
                            >
                              <Text style={[styles.trailingText, { color: tone.text }]}>
                                {row.trailing}
                              </Text>
                            </View>
                          ) : row.actions?.length ? null : (
                            <Ionicons name="chevron-forward" size={16} color={colors.textSubtle} />
                          )}
                        </View>
                      </View>
                    );
                  })}
                </SurfaceCard>
              </View>
            ))
          : null}

        {sectionKey === 'memory' && accessToken && gatewayUrl ? (
          <MemoryApprovalPanel gatewayUrl={gatewayUrl} token={accessToken} />
        ) : null}

        {sectionKey === 'about' ? (
          <View style={styles.group}>
            <Text style={styles.groupTitle}>更新操作</Text>
            <SurfaceCard variant="default" radius="lg" style={styles.actionCard}>
              {otaState.status === 'ready' ? (
                <TouchableOpacity style={styles.primaryBtn} onPress={() => void applyUpdate()}>
                  <Text style={styles.primaryBtnText}>重启以应用更新</Text>
                </TouchableOpacity>
              ) : (
                <TouchableOpacity
                  style={styles.primaryBtn}
                  onPress={() => void checkAndApply()}
                  disabled={otaState.status === 'checking' || otaState.status === 'downloading'}
                >
                  <Text style={styles.primaryBtnText}>
                    {otaState.status === 'checking' || otaState.status === 'downloading'
                      ? '检查中…'
                      : '立即检查更新'}
                  </Text>
                </TouchableOpacity>
              )}
            </SurfaceCard>
          </View>
        ) : null}

        {deepLinks.length ? (
          <View style={styles.group}>
            <Text style={styles.groupTitle}>快捷入口</Text>
            <SurfaceCard variant="default" radius="lg" padding={0} style={styles.card}>
              {deepLinks.map((link, index) => (
                <View key={link.href}>
                  {index > 0 ? <View style={styles.divider} /> : null}
                  <TouchableOpacity
                    style={styles.row}
                    activeOpacity={0.7}
                    onPress={() => router.push(link.href)}
                  >
                    <Text style={[styles.rowTitle, { flex: 1 }]}>{link.label}</Text>
                    <Ionicons name="chevron-forward" size={16} color={colors.textSubtle} />
                  </TouchableOpacity>
                </View>
              ))}
            </SurfaceCard>
          </View>
        ) : null}

        <Text style={styles.footerHint}>该分区对齐桌面端设置信息架构，数据实时读取自网关。</Text>
      </ScrollView>

      <Modal
        visible={nicknameModalVisible}
        transparent
        animationType="fade"
        onRequestClose={() => {
          if (!nicknameSaving) setNicknameModalVisible(false);
        }}
      >
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          style={styles.modalBackdrop}
        >
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>编辑昵称</Text>
            <Text style={styles.modalHint}>仅影响当前账号展示；留空保存会清除昵称。</Text>
            <TextInput
              style={styles.modalInput}
              value={nicknameInput}
              onChangeText={(value) => {
                setNicknameInput(value);
                if (nicknameModalError) setNicknameModalError(null);
              }}
              placeholder={`输入新昵称（最多 ${NICKNAME_MAX_LENGTH} 个字符）`}
              placeholderTextColor={colors.textSubtle}
              editable={!nicknameSaving}
              autoFocus
            />
            {nicknameModalError ? (
              <Text style={styles.modalError}>{nicknameModalError}</Text>
            ) : null}
            <View style={styles.modalActions}>
              <TouchableOpacity
                style={styles.modalCancelBtn}
                disabled={nicknameSaving}
                onPress={() => setNicknameModalVisible(false)}
              >
                <Text style={styles.modalCancelText}>取消</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.modalPrimaryBtn, nicknameSaving && styles.btnDisabled]}
                disabled={nicknameSaving}
                onPress={() => void handleSaveNickname()}
              >
                {nicknameSaving ? (
                  <ActivityIndicator size="small" color={colors.white} />
                ) : (
                  <Text style={styles.modalPrimaryText}>保存</Text>
                )}
              </TouchableOpacity>
            </View>
          </View>
        </KeyboardAvoidingView>
      </Modal>

      <Modal
        visible={patternsModalVisible}
        transparent
        animationType="fade"
        onRequestClose={() => {
          if (!patternsSaving) setPatternsModalVisible(false);
        }}
      >
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          style={styles.modalBackdrop}
        >
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>编辑文件过滤规则</Text>
            <Text style={styles.modalHint}>
              每行或逗号分隔一条模式；保存前自动 trim、去重并忽略空项。
            </Text>
            <TextInput
              style={[styles.modalInput, styles.modalMultiline]}
              value={patternsInput}
              onChangeText={(value) => {
                setPatternsInput(value);
                if (patternsModalError) setPatternsModalError(null);
              }}
              placeholder={'node_modules\ndist\n.env'}
              placeholderTextColor={colors.textSubtle}
              editable={!patternsSaving}
              multiline
              textAlignVertical="top"
              autoCapitalize="none"
              autoCorrect={false}
            />
            <Text style={styles.modalMeta}>
              将保存 {parseFilePatternsInput(patternsInput).length} 条规则
            </Text>
            {patternsModalError ? (
              <Text style={styles.modalError}>{patternsModalError}</Text>
            ) : null}
            <View style={styles.modalActions}>
              <TouchableOpacity
                style={styles.modalCancelBtn}
                disabled={patternsSaving}
                onPress={() => setPatternsModalVisible(false)}
              >
                <Text style={styles.modalCancelText}>取消</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.modalPrimaryBtn, patternsSaving && styles.btnDisabled]}
                disabled={patternsSaving}
                onPress={() => void handleSavePatterns()}
              >
                {patternsSaving ? (
                  <ActivityIndicator size="small" color={colors.white} />
                ) : (
                  <Text style={styles.modalPrimaryText}>保存</Text>
                )}
              </TouchableOpacity>
            </View>
          </View>
        </KeyboardAvoidingView>
      </Modal>

      <Modal
        visible={ruleModalVisible}
        transparent
        animationType="fade"
        onRequestClose={() => {
          if (!ruleSaving) setRuleModalVisible(false);
        }}
      >
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          style={styles.modalBackdrop}
        >
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>新建权限规则</Text>
            <Text style={styles.modalHint}>
              填写权限类别与匹配模式，并选择默认动作；保存会整包写回当前工作区规则。
            </Text>
            <Text style={styles.modalFieldLabel}>权限名称</Text>
            <TextInput
              style={styles.modalInput}
              value={rulePermission}
              onChangeText={(value) => {
                setRulePermission(value);
                if (ruleModalError) setRuleModalError(null);
              }}
              placeholder="如 read / write / bash"
              placeholderTextColor={colors.textSubtle}
              editable={!ruleSaving}
              autoCapitalize="none"
              autoCorrect={false}
            />
            <Text style={styles.modalFieldLabel}>匹配模式</Text>
            <TextInput
              style={styles.modalInput}
              value={rulePattern}
              onChangeText={(value) => {
                setRulePattern(value);
                if (ruleModalError) setRuleModalError(null);
              }}
              placeholder="如 src/*.ts 或 *"
              placeholderTextColor={colors.textSubtle}
              editable={!ruleSaving}
              autoCapitalize="none"
              autoCorrect={false}
            />
            <Text style={styles.modalFieldLabel}>默认动作</Text>
            <View style={styles.actionSelector}>
              {(['allow', 'ask', 'deny'] as const).map((action) => (
                <TouchableOpacity
                  key={action}
                  style={[styles.actionChip, ruleAction === action && styles.actionChipActive]}
                  disabled={ruleSaving}
                  onPress={() => {
                    setRuleAction(action);
                    if (ruleModalError) setRuleModalError(null);
                  }}
                >
                  <Text
                    style={[
                      styles.actionChipText,
                      ruleAction === action && styles.actionChipTextActive,
                    ]}
                  >
                    {describePermissionRuleAction(action)}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>
            {ruleModalError ? <Text style={styles.modalError}>{ruleModalError}</Text> : null}
            <View style={styles.modalActions}>
              <TouchableOpacity
                style={styles.modalCancelBtn}
                disabled={ruleSaving}
                onPress={() => setRuleModalVisible(false)}
              >
                <Text style={styles.modalCancelText}>取消</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.modalPrimaryBtn, ruleSaving && styles.btnDisabled]}
                disabled={ruleSaving}
                onPress={() => void handleSaveRule()}
              >
                {ruleSaving ? (
                  <ActivityIndicator size="small" color={colors.white} />
                ) : (
                  <Text style={styles.modalPrimaryText}>保存</Text>
                )}
              </TouchableOpacity>
            </View>
          </View>
        </KeyboardAvoidingView>
      </Modal>

      <Modal
        visible={companionVoiceRateModalVisible}
        transparent
        animationType="fade"
        onRequestClose={() => {
          if (!companionVoiceRateSaving) setCompanionVoiceRateModalVisible(false);
        }}
      >
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          style={styles.modalBackdrop}
        >
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>设置语音语速</Text>
            <Text style={styles.modalHint}>
              范围 {COMPANION_VOICE_RATE_MIN.toFixed(2)}–{COMPANION_VOICE_RATE_MAX.toFixed(2)}
              x，默认 1.02x。
            </Text>
            <TextInput
              style={styles.modalInput}
              value={companionVoiceRateInput}
              onChangeText={(value) => {
                setCompanionVoiceRateInput(value);
                if (companionVoiceRateError) setCompanionVoiceRateError(null);
              }}
              placeholder="0.50 - 2.00"
              placeholderTextColor={colors.textSubtle}
              editable={!companionVoiceRateSaving}
              keyboardType="decimal-pad"
              autoCapitalize="none"
              autoCorrect={false}
              autoFocus
            />
            {companionVoiceRateError ? (
              <Text style={styles.modalError}>{companionVoiceRateError}</Text>
            ) : null}
            <View style={styles.modalActions}>
              <TouchableOpacity
                style={styles.modalCancelBtn}
                disabled={companionVoiceRateSaving}
                onPress={() => setCompanionVoiceRateModalVisible(false)}
              >
                <Text style={styles.modalCancelText}>取消</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.modalPrimaryBtn, companionVoiceRateSaving && styles.btnDisabled]}
                disabled={companionVoiceRateSaving}
                onPress={() => void handleSaveCompanionVoiceRate()}
              >
                {companionVoiceRateSaving ? (
                  <ActivityIndicator size="small" color={colors.white} />
                ) : (
                  <Text style={styles.modalPrimaryText}>保存</Text>
                )}
              </TouchableOpacity>
            </View>
          </View>
        </KeyboardAvoidingView>
      </Modal>

      <Modal
        visible={companionBindingModalVisible}
        transparent
        animationType="fade"
        onRequestClose={() => {
          if (!companionBindingSaving) setCompanionBindingModalVisible(false);
        }}
      >
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          style={styles.modalBackdrop}
        >
          <View style={[styles.modalCard, styles.companionModalCard]}>
            <Text style={styles.modalTitle}>
              {companionBindingEditingAgentId
                ? `编辑绑定 · ${companionBindingEditingAgentId}`
                : '新增 Agent 绑定'}
            </Text>
            <Text style={styles.modalHint}>
              保存会整包写入当前完整绑定表并保留其它 Agent 绑定；留空的覆盖项继承全局偏好。
            </Text>
            <ScrollView
              style={styles.companionModalScroll}
              contentContainerStyle={styles.companionModalScrollContent}
              keyboardShouldPersistTaps="handled"
              showsVerticalScrollIndicator={false}
            >
              <Text style={styles.modalFieldLabel}>Agent ID（必填）</Text>
              <TextInput
                style={[
                  styles.modalInput,
                  companionBindingEditingAgentId ? styles.inputDisabled : null,
                ]}
                value={companionBindingForm.agentId}
                onChangeText={(value) => updateCompanionBindingForm({ agentId: value })}
                placeholder="如 default / agent-id"
                placeholderTextColor={colors.textSubtle}
                editable={!companionBindingSaving && !companionBindingEditingAgentId}
                autoCapitalize="none"
                autoCorrect={false}
              />
              <Text style={styles.modalFieldLabel}>物种（必填）</Text>
              <SettingChips
                options={COMPANION_SPECIES_CHIP_OPTIONS}
                value={companionBindingForm.species}
                onChange={(species) => updateCompanionBindingForm({ species })}
                disabled={companionBindingSaving}
              />
              <Text style={styles.modalMeta}>
                {`已选物种：${COMPANION_SPECIES_LABELS[companionBindingForm.species]}（${companionBindingForm.species}）`}
              </Text>
              <Text style={styles.modalFieldLabel}>显示名称（可选，1–40 字符）</Text>
              <TextInput
                style={styles.modalInput}
                value={companionBindingForm.displayName}
                onChangeText={(value) => updateCompanionBindingForm({ displayName: value })}
                placeholder="留空继承默认名称"
                placeholderTextColor={colors.textSubtle}
                editable={!companionBindingSaving}
              />
              <Text style={styles.modalFieldLabel}>行为语气（可选）</Text>
              <SettingChips
                options={COMPANION_BEHAVIOR_TONE_CHIP_OPTIONS}
                value={companionBindingForm.behaviorTone}
                onChange={(behaviorTone) => updateCompanionBindingForm({ behaviorTone })}
                disabled={companionBindingSaving}
              />
              <Text style={styles.modalFieldLabel}>注入策略（可选）</Text>
              <SettingChips
                options={COMPANION_INJECTION_MODE_CHIP_OPTIONS}
                value={companionBindingForm.injectionMode}
                onChange={(injectionMode) => updateCompanionBindingForm({ injectionMode })}
                disabled={companionBindingSaving}
              />
              <Text style={styles.modalFieldLabel}>回复详细度（可选）</Text>
              <SettingChips
                options={COMPANION_VERBOSITY_CHIP_OPTIONS}
                value={companionBindingForm.verbosity}
                onChange={(verbosity) => updateCompanionBindingForm({ verbosity })}
                disabled={companionBindingSaving}
              />
              <Text style={styles.modalFieldLabel}>主题变体（可选）</Text>
              <SettingChips
                options={COMPANION_THEME_VARIANT_CHIP_OPTIONS}
                value={companionBindingForm.themeVariant}
                onChange={(themeVariant) => updateCompanionBindingForm({ themeVariant })}
                disabled={companionBindingSaving}
              />
              <Text style={styles.modalFieldLabel}>播报模式（可选）</Text>
              <SettingChips
                options={COMPANION_VOICE_OUTPUT_MODE_CHIP_OPTIONS}
                value={companionBindingForm.voiceOutputMode}
                onChange={(voiceOutputMode) => updateCompanionBindingForm({ voiceOutputMode })}
                disabled={companionBindingSaving}
              />
              <Text style={styles.modalFieldLabel}>语音变体（可选）</Text>
              <SettingChips
                options={COMPANION_VOICE_VARIANT_CHIP_OPTIONS}
                value={companionBindingForm.voiceVariant}
                onChange={(voiceVariant) => updateCompanionBindingForm({ voiceVariant })}
                disabled={companionBindingSaving}
              />
              <Text style={styles.modalFieldLabel}>语速覆盖（可选，0.50–2.00）</Text>
              <TextInput
                style={styles.modalInput}
                value={companionBindingForm.voiceRateInput}
                onChangeText={(voiceRateInput) => updateCompanionBindingForm({ voiceRateInput })}
                placeholder="留空继承全局"
                placeholderTextColor={colors.textSubtle}
                editable={!companionBindingSaving}
                keyboardType="decimal-pad"
                autoCapitalize="none"
                autoCorrect={false}
              />
            </ScrollView>
            {companionBindingError ? (
              <Text style={styles.modalError}>{companionBindingError}</Text>
            ) : null}
            <View style={styles.modalActions}>
              <TouchableOpacity
                style={styles.modalCancelBtn}
                disabled={companionBindingSaving}
                onPress={() => setCompanionBindingModalVisible(false)}
              >
                <Text style={styles.modalCancelText}>取消</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.modalPrimaryBtn, companionBindingSaving && styles.btnDisabled]}
                disabled={companionBindingSaving}
                onPress={() => void handleSaveCompanionBinding()}
              >
                {companionBindingSaving ? (
                  <ActivityIndicator size="small" color={colors.white} />
                ) : (
                  <Text style={styles.modalPrimaryText}>保存绑定</Text>
                )}
              </TouchableOpacity>
            </View>
          </View>
        </KeyboardAvoidingView>
      </Modal>
    </Screen>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bgBase },
  content: { paddingBottom: 24 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 16,
    paddingTop: 8,
    minHeight: 44,
  },
  backBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  title: { ...textPresets.subheading, color: colors.textStrong, fontWeight: '700' },
  subtitle: {
    ...textPresets.bodySmall,
    color: colors.textMuted,
    paddingHorizontal: 16,
    marginTop: 6,
    marginBottom: 12,
    lineHeight: 18,
  },
  loadingBox: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 24,
    gap: 8,
  },
  loadingText: { ...textPresets.caption, color: colors.textMuted },
  errorCard: { marginHorizontal: 16, marginBottom: 12, gap: 8 },
  errorTitle: { ...textPresets.body, color: colors.textStrong, fontWeight: '700' },
  errorText: { ...textPresets.caption, color: colors.textMuted, lineHeight: 18 },
  group: { marginBottom: 14 },
  groupTitle: {
    ...textPresets.label,
    color: colors.textMuted,
    fontWeight: '700',
    paddingHorizontal: 16,
    marginBottom: 8,
  },
  card: { marginHorizontal: 16, overflow: 'hidden' },
  actionCard: { marginHorizontal: 16, gap: 10 },
  divider: { height: StyleSheet.hairlineWidth, backgroundColor: colors.lineSubtle },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  rowText: { flex: 1, gap: 2, minWidth: 0 },
  rowTitle: { ...textPresets.body, color: colors.textStrong, fontWeight: '700' },
  rowSubtitle: { ...textPresets.caption, color: colors.textMuted },
  rowActions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 6 },
  rowActionBtn: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: radii.pill,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    backgroundColor: colors.surface2,
  },
  rowActionText: { ...textPresets.caption, color: colors.accent, fontWeight: '700' },
  trailing: {
    borderWidth: 1,
    borderRadius: radii.pill,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  trailingText: { ...textPresets.caption, fontWeight: '700' },
  switchRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  primaryBtn: {
    height: 44,
    borderRadius: radii.md,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  primaryBtnText: { ...textPresets.label, color: colors.white, fontWeight: '700' },
  secondaryBtn: {
    alignSelf: 'flex-start',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: radii.md,
    backgroundColor: colors.surface2,
    borderWidth: 1,
    borderColor: colors.lineDefault,
  },
  secondaryBtnText: { ...textPresets.label, color: colors.textDefault, fontWeight: '700' },
  footerHint: {
    ...textPresets.caption,
    color: colors.textSubtle,
    paddingHorizontal: 20,
    marginTop: 8,
    lineHeight: 18,
  },
  missingWrap: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 12,
    padding: 24,
  },
  missingTitle: { ...textPresets.subheading, color: colors.textStrong },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(15, 23, 61, 0.45)',
    justifyContent: 'center',
    padding: 16,
  },
  modalCard: {
    backgroundColor: colors.surface1,
    borderRadius: radii.lg,
    padding: 16,
    gap: 10,
  },
  modalTitle: { ...textPresets.subheading, color: colors.textStrong, fontWeight: '700' },
  modalHint: { ...textPresets.caption, color: colors.textMuted, lineHeight: 18 },
  modalFieldLabel: { ...textPresets.label, color: colors.textDefault, fontWeight: '700' },
  modalInput: {
    borderWidth: 1,
    borderColor: colors.lineDefault,
    borderRadius: radii.md,
    backgroundColor: colors.surface2,
    color: colors.textStrong,
    paddingHorizontal: 12,
    paddingVertical: 10,
    ...textPresets.bodySmall,
  },
  modalMultiline: { minHeight: 110, textAlignVertical: 'top' },
  modalMeta: { ...textPresets.caption, color: colors.textMuted },
  modalError: { ...textPresets.caption, color: colors.danger, lineHeight: 18 },
  modalActions: { flexDirection: 'row', justifyContent: 'flex-end', gap: 10, marginTop: 4 },
  modalCancelBtn: {
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    backgroundColor: colors.surface2,
  },
  modalCancelText: { ...textPresets.label, color: colors.textDefault, fontWeight: '700' },
  modalPrimaryBtn: {
    minWidth: 84,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: radii.md,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  modalPrimaryText: { ...textPresets.label, color: colors.white, fontWeight: '700' },
  btnDisabled: { opacity: 0.5 },
  actionSelector: { flexDirection: 'row', gap: 8 },
  actionChip: {
    flex: 1,
    alignItems: 'center',
    paddingVertical: 8,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    backgroundColor: colors.surface2,
  },
  actionChipActive: { borderColor: colors.accentBorder, backgroundColor: colors.accentMuted },
  actionChipText: { ...textPresets.label, color: colors.textDefault, fontWeight: '700' },
  actionChipTextActive: { color: colors.accent },
  chipWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  fieldChip: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: radii.pill,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    backgroundColor: colors.surface2,
  },
  fieldChipText: { ...textPresets.caption, color: colors.textDefault, fontWeight: '700' },
  inputDisabled: { opacity: 0.6 },
  companionModalCard: { maxHeight: '88%' },
  companionModalScroll: { flexGrow: 0, flexShrink: 1 },
  companionModalScrollContent: { gap: 8, paddingBottom: 4 },
  companionSavingBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginHorizontal: 16,
    marginBottom: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: radii.md,
    backgroundColor: colors.accentMuted,
    borderWidth: 1,
    borderColor: colors.accentBorder,
  },
  companionSavingText: { ...textPresets.caption, color: colors.accent, fontWeight: '700' },
});
