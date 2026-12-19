import { useState, useEffect, useCallback } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  ScrollView,
  Switch,
  ActivityIndicator,
  Alert,
} from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { createChannelsClient, type ChannelDiagnostics } from '@openAwork/web-client';
import { colors } from '../../src/theme/colors';
import { radii } from '../../src/theme/radii';
import { textPresets } from '../../src/theme/typography';
import { Screen } from '../../src/components/Screen';
import { ScreenHeader } from '../../src/components/ui';
import { useAuthStore } from '../../src/store/auth';
import {
  EMPTY_CHANNEL_CONFIG_SNAPSHOT,
  buildChannelUpdatePayload,
  readChannelConfigSnapshot,
  type ChannelConfigPatch,
  type ChannelConfigSnapshot,
} from '../../src/channels/channel-config';

const TABS = [
  { key: 'basic', label: '基本' },
  { key: 'advanced', label: '高级' },
  { key: 'logs', label: '日志' },
] as const;

type ChannelTab = (typeof TABS)[number]['key'];

function ChannelSwitchRow({
  label,
  description,
  value,
  onValueChange,
  disabled,
}: {
  label: string;
  description: string;
  value: boolean;
  onValueChange: (value: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <View style={styles.switchRow}>
      <View style={styles.switchInfo}>
        <Text style={styles.switchLabel}>{label}</Text>
        <Text style={styles.switchDesc}>{description}</Text>
      </View>
      <Switch
        value={value}
        onValueChange={onValueChange}
        disabled={disabled}
        trackColor={{ true: colors.accent }}
      />
    </View>
  );
}

/** S32: 渠道配置与安全 */
export default function ChannelConfigScreen() {
  const { channelId } = useLocalSearchParams<{ channelId: string }>();
  const { accessToken, gatewayUrl } = useAuthStore();
  const [channelRecord, setChannelRecord] = useState<Record<string, unknown> | null>(null);
  const [configState, setConfigState] = useState<ChannelConfigSnapshot>(
    EMPTY_CHANNEL_CONFIG_SNAPSHOT,
  );
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [diagnostics, setDiagnostics] = useState<ChannelDiagnostics | null>(null);
  const [activeTab, setActiveTab] = useState<ChannelTab>('basic');
  const [actionBusy, setActionBusy] = useState<'run' | 'delete' | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadDiagnostics = useCallback(async () => {
    if (!accessToken || !gatewayUrl || !channelId) {
      setError('缺少渠道信息');
      setLoading(false);
      return;
    }
    setError(null);
    try {
      const client = createChannelsClient(gatewayUrl);
      const [channels, diag] = await Promise.all([
        client.list(accessToken),
        client.diagnostics(accessToken, channelId),
      ]);
      const found = channels.find((channel) => channel['id'] === channelId);
      if (!found) {
        setError('未找到该渠道');
        setChannelRecord(null);
        return;
      }
      setChannelRecord(found);
      setConfigState(readChannelConfigSnapshot(found));
      setDiagnostics(diag);
    } catch (e) {
      setError(e instanceof Error ? e.message : '加载渠道配置失败');
    } finally {
      setLoading(false);
    }
  }, [accessToken, gatewayUrl, channelId]);

  useEffect(() => {
    void loadDiagnostics();
  }, [loadDiagnostics]);

  const updateConfig = useCallback(
    async (patch: ChannelConfigPatch, key: string) => {
      if (!accessToken || !gatewayUrl || !channelId || !channelRecord) {
        return;
      }
      setSavingKey(key);
      try {
        const client = createChannelsClient(gatewayUrl);
        const updated = await client.update(
          accessToken,
          channelId,
          buildChannelUpdatePayload(channelRecord, patch),
        );
        setChannelRecord(updated);
        setConfigState(readChannelConfigSnapshot(updated));
      } catch (e) {
        Alert.alert('保存失败', e instanceof Error ? e.message : '请稍后重试');
      } finally {
        setSavingKey(null);
      }
    },
    [accessToken, channelId, channelRecord, gatewayUrl],
  );

  const isRunning = diagnostics?.running ?? false;
  const lastError = diagnostics?.lastError ?? null;
  const lastReadyAt = diagnostics?.lastReadyAt;
  const displayName =
    typeof channelRecord?.['name'] === 'string' ? channelRecord['name'] : (channelId ?? '未知渠道');

  function formatReadyTime(ts: number | undefined): string {
    if (!ts) return '—';
    try {
      const diff = Date.now() - ts;
      if (diff < 60_000) return '刚刚';
      if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
      return `${Math.floor(diff / 3_600_000)} 小时前`;
    } catch {
      return '—';
    }
  }

  async function handleToggleRunning() {
    if (!accessToken || !gatewayUrl || !channelId) return;
    setActionBusy('run');
    try {
      const client = createChannelsClient(gatewayUrl);
      if (isRunning) {
        await client.stop(accessToken, channelId);
      } else {
        await client.start(accessToken, channelId);
      }
      const diag = await client.diagnostics(accessToken, channelId);
      setDiagnostics(diag);
    } catch (e) {
      Alert.alert(
        isRunning ? '停止失败' : '启动失败',
        e instanceof Error ? e.message : '请稍后重试',
      );
    } finally {
      setActionBusy(null);
    }
  }

  async function deleteChannel() {
    if (!accessToken || !gatewayUrl || !channelId) return;
    setActionBusy('delete');
    try {
      await createChannelsClient(gatewayUrl).remove(accessToken, channelId);
      router.replace('/channels');
    } catch (e) {
      Alert.alert('删除失败', e instanceof Error ? e.message : '请稍后重试');
    } finally {
      setActionBusy(null);
    }
  }

  function handleDeleteChannel() {
    Alert.alert('删除渠道', `确定删除「${displayName}」吗？此操作不可撤销。`, [
      { text: '取消', style: 'cancel' },
      { text: '删除', style: 'destructive', onPress: () => void deleteChannel() },
    ]);
  }

  return (
    <Screen edges={['top', 'left', 'right', 'bottom']}>
      <ScrollView style={styles.container} contentContainerStyle={styles.content}>
        <ScreenHeader title="渠道配置" />

        {error ? (
          <View style={styles.errorBox}>
            <Text style={styles.errorText}>{error}</Text>
            <TouchableOpacity
              style={styles.retryLink}
              onPress={() => {
                setLoading(true);
                void loadDiagnostics();
              }}
            >
              <Text style={styles.retryLinkText}>重试</Text>
            </TouchableOpacity>
          </View>
        ) : null}

        {loading ? (
          <View style={styles.loadingBox}>
            <ActivityIndicator color={colors.accent} />
            <Text style={styles.loadingText}>加载中…</Text>
          </View>
        ) : null}

        {!loading ? (
          <>
            {/* Status bar */}
            <View
              style={[
                styles.statusBar,
                !isRunning && lastError
                  ? { backgroundColor: colors.dangerMuted, borderColor: colors.dangerBorder }
                  : !isRunning
                    ? { backgroundColor: colors.surface2, borderColor: colors.lineDefault }
                    : {},
              ]}
            >
              <Ionicons
                name={
                  isRunning
                    ? 'checkmark-circle'
                    : lastError
                      ? 'alert-circle-outline'
                      : 'pause-circle-outline'
                }
                size={16}
                color={isRunning ? colors.success : lastError ? colors.danger : colors.textMuted}
              />
              <Text
                style={[
                  styles.statusText,
                  {
                    color: isRunning
                      ? colors.success
                      : lastError
                        ? colors.danger
                        : colors.textMuted,
                  },
                ]}
              >
                {isRunning
                  ? `渠道运行正常 · 上次就绪 ${formatReadyTime(lastReadyAt)}`
                  : lastError
                    ? `渠道异常：${lastError}`
                    : '渠道未运行'}
              </Text>
            </View>

            {/* Config tabs */}
            <View style={styles.tabRow}>
              {TABS.map((tab) => {
                const isActive = activeTab === tab.key;
                return (
                  <TouchableOpacity
                    key={tab.key}
                    style={[styles.tab, isActive && styles.tabActive]}
                    onPress={() => setActiveTab(tab.key)}
                    activeOpacity={0.7}
                  >
                    <Text style={isActive ? styles.tabTextActive : styles.tabText}>
                      {tab.label}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>

            {activeTab === 'basic' ? (
              <>
                {/* Group targets */}
                <Text style={styles.sectionTitle}>群组目标</Text>
                <View style={styles.card}>
                  <View style={styles.groupRow}>
                    <Ionicons name="people-outline" size={16} color={colors.accent} />
                    <Text style={styles.groupName}>{displayName}</Text>
                    <Text style={styles.groupCount}>{diagnostics?.lastDispatchType ?? '—'}</Text>
                  </View>
                </View>

                {/* Message trigger */}
                <Text style={styles.sectionTitle}>消息触发</Text>
                <View style={styles.card}>
                  <ChannelSwitchRow
                    label="自动回复"
                    description="收到消息时自动回复"
                    value={configState.autoReply}
                    onValueChange={(value) => void updateConfig({ autoReply: value }, 'autoReply')}
                    disabled={savingKey !== null}
                  />
                  <View style={styles.divider} />
                  <ChannelSwitchRow
                    label="群聊仅 @ 时触发"
                    description="仅在明确 @ 机器人时触发自动回复"
                    value={configState.requireMentionInGroup}
                    onValueChange={(value) =>
                      void updateConfig({ requireMentionInGroup: value }, 'requireMentionInGroup')
                    }
                    disabled={savingKey !== null}
                  />
                </View>

                {/* Security */}
                <Text style={styles.sectionTitle}>安全边界</Text>
                <View style={styles.card}>
                  <ChannelSwitchRow
                    label="允许读取主目录"
                    description="允许渠道读取用户主目录文件"
                    value={configState.allowReadHome}
                    onValueChange={(value) =>
                      void updateConfig({ allowReadHome: value }, 'allowReadHome')
                    }
                    disabled={savingKey !== null}
                  />
                  <View style={styles.divider} />
                  <ChannelSwitchRow
                    label="允许工作区外写入"
                    description="允许渠道写入工作区以外的路径"
                    value={configState.allowWriteOutside}
                    onValueChange={(value) =>
                      void updateConfig({ allowWriteOutside: value }, 'allowWriteOutside')
                    }
                    disabled={savingKey !== null}
                  />
                  <View style={styles.divider} />
                  <ChannelSwitchRow
                    label="允许执行 Shell"
                    description="允许渠道调用 Shell 命令"
                    value={configState.allowShell}
                    onValueChange={(value) =>
                      void updateConfig({ allowShell: value }, 'allowShell')
                    }
                    disabled={savingKey !== null}
                  />
                  <View style={styles.divider} />
                  <ChannelSwitchRow
                    label="允许子 Agent"
                    description="允许渠道拉起子 Agent 任务"
                    value={configState.allowSubAgents}
                    onValueChange={(value) =>
                      void updateConfig({ allowSubAgents: value }, 'allowSubAgents')
                    }
                    disabled={savingKey !== null}
                  />
                  <View style={styles.divider} />
                  <TouchableOpacity
                    style={styles.linkRow}
                    activeOpacity={0.7}
                    onPress={() =>
                      router.push(`/channel/diagnostics?channelId=${channelId}` as never)
                    }
                  >
                    <Ionicons name="shield-outline" size={16} color={colors.accent} />
                    <Text style={styles.linkText}>查看安全策略详情</Text>
                    <Ionicons name="chevron-forward" size={14} color={colors.textSubtle} />
                  </TouchableOpacity>
                </View>
              </>
            ) : null}

            {activeTab === 'advanced' ? (
              <>
                <Text style={styles.sectionTitle}>渠道信息</Text>
                <View style={styles.card}>
                  <View style={styles.infoRow}>
                    <Text style={styles.infoLabel}>类型</Text>
                    <Text style={styles.infoValue}>
                      {typeof channelRecord?.['type'] === 'string' ? channelRecord['type'] : '—'}
                    </Text>
                  </View>
                  <View style={styles.divider} />
                  <View style={styles.infoRow}>
                    <Text style={styles.infoLabel}>渠道 ID</Text>
                    <Text style={styles.infoValue} numberOfLines={1}>
                      {channelId ?? '—'}
                    </Text>
                  </View>
                  <View style={styles.divider} />
                  <View style={styles.infoRow}>
                    <Text style={styles.infoLabel}>当前状态</Text>
                    <Text style={styles.infoValue}>
                      {isRunning ? '运行中' : lastError ? '异常' : '已停止'}
                    </Text>
                  </View>
                </View>

                <Text style={styles.sectionTitle}>运行控制</Text>
                <View style={styles.card}>
                  <TouchableOpacity
                    style={[styles.actionBtn, actionBusy !== null && { opacity: 0.5 }]}
                    onPress={() => void handleToggleRunning()}
                    disabled={actionBusy !== null}
                    activeOpacity={0.8}
                  >
                    <Ionicons
                      name={isRunning ? 'stop-circle-outline' : 'play-circle-outline'}
                      size={18}
                      color={colors.accent}
                    />
                    <Text style={styles.actionBtnText}>
                      {actionBusy === 'run' ? '处理中…' : isRunning ? '停止渠道' : '启动渠道'}
                    </Text>
                  </TouchableOpacity>
                  <View style={styles.divider} />
                  <TouchableOpacity
                    style={[styles.deleteBtn, actionBusy !== null && { opacity: 0.5 }]}
                    onPress={handleDeleteChannel}
                    disabled={actionBusy !== null}
                    activeOpacity={0.8}
                  >
                    <Ionicons name="trash-outline" size={18} color={colors.danger} />
                    <Text style={styles.deleteBtnText}>
                      {actionBusy === 'delete' ? '删除中…' : '删除渠道'}
                    </Text>
                  </TouchableOpacity>
                </View>
              </>
            ) : null}

            {activeTab === 'logs' ? (
              <>
                <Text style={styles.sectionTitle}>运行日志摘要</Text>
                <View style={styles.card}>
                  <View style={styles.infoRow}>
                    <Text style={styles.infoLabel}>状态</Text>
                    <Text style={styles.infoValue}>{diagnostics?.status ?? '—'}</Text>
                  </View>
                  <View style={styles.divider} />
                  <View style={styles.infoRow}>
                    <Text style={styles.infoLabel}>传输</Text>
                    <Text style={styles.infoValue}>{diagnostics?.transport ?? '—'}</Text>
                  </View>
                  <View style={styles.divider} />
                  <View style={styles.infoRow}>
                    <Text style={styles.infoLabel}>当前意图</Text>
                    <Text style={styles.infoValue}>
                      {diagnostics?.currentIntentDescription ?? diagnostics?.currentIntent ?? '—'}
                    </Text>
                  </View>
                  <View style={styles.divider} />
                  <View style={styles.infoRow}>
                    <Text style={styles.infoLabel}>上次就绪</Text>
                    <Text style={styles.infoValue}>
                      {formatReadyTime(diagnostics?.lastReadyAt)}
                    </Text>
                  </View>
                  <View style={styles.divider} />
                  <View style={styles.infoRow}>
                    <Text style={styles.infoLabel}>上次分发</Text>
                    <Text style={styles.infoValue}>
                      {formatReadyTime(diagnostics?.lastDispatchAt)}
                    </Text>
                  </View>
                  <View style={styles.divider} />
                  <View style={styles.infoRow}>
                    <Text style={styles.infoLabel}>最近错误</Text>
                    <Text style={styles.infoValue}>{diagnostics?.lastError ?? '无'}</Text>
                  </View>
                </View>
              </>
            ) : null}

            {/* Diagnostics entry */}
            <TouchableOpacity
              style={styles.diagCard}
              activeOpacity={0.7}
              onPress={() => router.push(`/channel/diagnostics?channelId=${channelId}` as never)}
            >
              <Ionicons name="pulse-outline" size={18} color={colors.accent} />
              <View style={styles.diagInfo}>
                <Text style={styles.diagTitle}>运行诊断</Text>
                <Text style={styles.diagDesc}>查看连接状态、响应时间、错误日志</Text>
              </View>
              <Ionicons name="chevron-forward" size={18} color={colors.textSubtle} />
            </TouchableOpacity>

            {/* Session history entry */}
            <TouchableOpacity
              style={styles.diagCard}
              activeOpacity={0.7}
              onPress={() => router.push('/sessions')}
            >
              <Ionicons name="chatbubbles-outline" size={18} color={colors.aux} />
              <View style={styles.diagInfo}>
                <Text style={styles.diagTitle}>会话历史</Text>
                <Text style={styles.diagDesc}>查看该渠道的所有历史会话</Text>
              </View>
              <Ionicons name="chevron-forward" size={18} color={colors.textSubtle} />
            </TouchableOpacity>
          </>
        ) : null}
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bgBase },
  content: { padding: 16, paddingBottom: 32 },

  loadingBox: { alignItems: 'center', paddingVertical: 24, gap: 8 },
  loadingText: { ...textPresets.caption, color: colors.textMuted },

  errorBox: { marginBottom: 12, gap: 8, alignItems: 'center' },
  errorText: { ...textPresets.body, color: colors.danger, textAlign: 'center' },
  retryLink: { paddingHorizontal: 12, paddingVertical: 6 },
  retryLinkText: { ...textPresets.label, color: colors.accent },

  statusBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: colors.successMuted,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.successBorder,
    padding: 10,
    marginBottom: 12,
  },
  statusText: { ...textPresets.label, color: colors.success, flex: 1 },

  tabRow: {
    flexDirection: 'row',
    gap: 4,
    backgroundColor: colors.surface2,
    borderRadius: radii.md,
    padding: 3,
    marginBottom: 16,
  },
  tab: { flex: 1, alignItems: 'center', paddingVertical: 8, borderRadius: radii.sm },
  tabActive: { backgroundColor: colors.surface1 },
  tabText: { ...textPresets.label, color: colors.textMuted },
  tabTextActive: { ...textPresets.label, color: colors.accent, fontWeight: '700' },

  sectionTitle: { ...textPresets.subheading, color: colors.textStrong, marginBottom: 10 },

  card: {
    backgroundColor: colors.surface1,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    padding: 12,
    marginBottom: 12,
  },
  groupRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  groupName: { ...textPresets.body, color: colors.textStrong, fontWeight: '600', flex: 1 },
  groupCount: { ...textPresets.caption, color: colors.textMuted },

  infoRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 4 },
  infoLabel: { ...textPresets.bodySmall, color: colors.textMuted, width: 76 },
  infoValue: { ...textPresets.body, color: colors.textStrong, flex: 1, textAlign: 'right' },

  actionBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    height: 44,
    borderRadius: radii.md,
    backgroundColor: colors.accentMuted,
    borderWidth: 1,
    borderColor: colors.accentBorder,
  },
  actionBtnText: { ...textPresets.label, color: colors.accent, fontWeight: '700' },
  deleteBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    height: 44,
    borderRadius: radii.md,
    backgroundColor: colors.dangerMuted,
    borderWidth: 1,
    borderColor: colors.dangerBorder,
  },
  deleteBtnText: { ...textPresets.label, color: colors.danger, fontWeight: '700' },

  switchRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 4 },
  switchInfo: { flex: 1, gap: 2 },
  switchLabel: { ...textPresets.body, color: colors.textStrong, fontWeight: '600' },
  switchDesc: { ...textPresets.cardDescription, color: colors.textMuted },
  divider: { height: 1, backgroundColor: colors.lineSubtle, marginVertical: 8 },

  linkRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 4 },
  linkText: { ...textPresets.bodySmall, color: colors.accent, flex: 1 },

  diagCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    backgroundColor: colors.surface2,
    borderRadius: radii.lg,
    padding: 14,
    marginBottom: 10,
  },
  diagInfo: { flex: 1, gap: 2 },
  diagTitle: { ...textPresets.body, color: colors.textStrong, fontWeight: '600' },
  diagDesc: { ...textPresets.cardDescription, color: colors.textMuted },
});
