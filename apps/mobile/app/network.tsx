import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
import { router, useFocusEffect } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import {
  createComposerQueueClient,
  createSessionsClient,
  isGatewayHealthy,
} from '@openAwork/web-client';
import { useNetworkState } from '../src/hooks/useNetworkState';
import { normalizeMobileGatewayUrl, useAuthStore } from '../src/store/auth';
import { listSessions, type LocalSession } from '../src/db/session-store';
import {
  MAX_AUTO_RECONNECT_ATTEMPTS,
  formatNetworkTypeLabel,
  resolveReconnectDelayMs,
  summarizeGatewayReconnect,
} from '../src/network/reconnect-state';
import { Screen } from '../src/components/Screen';
import { ConfirmDialog } from '../src/components/ActionSheet';
import {
  PrimaryButton,
  ScreenHeader,
  SecondaryButton,
  StatusBadge,
  SurfaceCard,
  type StatusBadgeTone,
} from '../src/components/ui';
import { colors } from '../src/theme/colors';
import { radii } from '../src/theme/radii';
import { textPresets } from '../src/theme/typography';

type ProbeMode = 'initial' | 'auto' | 'manual';

/** 待发队列只有按会话查询的接口：最多汇总最近若干个会话，避免页面打开时打满请求。 */
const QUEUE_SESSION_LIMIT = 8;

async function fetchPendingQueueCount(
  gatewayUrl: string,
  accessToken: string,
  sessionIds: string[],
): Promise<number | null> {
  if (sessionIds.length === 0) return 0;
  const queueClient = createComposerQueueClient(gatewayUrl);
  const targets = sessionIds.slice(0, QUEUE_SESSION_LIMIT);
  const results = await Promise.allSettled(
    targets.map((sessionId) => queueClient.list(accessToken, sessionId)),
  );
  let succeeded = 0;
  let total = 0;
  for (const result of results) {
    if (result.status === 'fulfilled') {
      succeeded += 1;
      total += result.value.length;
    }
  }
  return succeeded > 0 ? total : null;
}

function formatCheckTime(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString(undefined, {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

/** S15: 网络与重连状态页 */
export default function NetworkStatusScreen() {
  const { isConnected, isInternetReachable, type: networkType } = useNetworkState();
  const { gatewayUrl, accessToken, setGatewayUrl } = useAuthStore();

  const [reachable, setReachable] = useState<boolean | null>(null);
  const [checking, setChecking] = useState(false);
  const [retryAttempt, setRetryAttempt] = useState(0);
  const [nextRetryAt, setNextRetryAt] = useState<number | null>(null);
  const [lastCheckAt, setLastCheckAt] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const [draftCount, setDraftCount] = useState(0);
  const [queuedCount, setQueuedCount] = useState<number | null>(null);
  const [runningCount, setRunningCount] = useState(0);

  const [editVisible, setEditVisible] = useState(false);
  const [editValue, setEditValue] = useState(gatewayUrl);
  const [savingEdit, setSavingEdit] = useState(false);

  const requestIdRef = useRef(0);
  const statsRequestIdRef = useRef(0);
  const retryAttemptRef = useRef(0);
  const deviceConnectedRef = useRef(isConnected);
  deviceConnectedRef.current = isConnected;

  const probe = useCallback(
    async (mode: ProbeMode) => {
      if (!deviceConnectedRef.current) return;
      if (mode !== 'auto') {
        retryAttemptRef.current = 0;
        setRetryAttempt(0);
      }
      setNextRetryAt(null);
      const requestId = ++requestIdRef.current;
      setChecking(true);
      let ok = false;
      try {
        ok = await isGatewayHealthy(gatewayUrl, { timeoutMs: 5000 });
      } catch {
        ok = false;
      }
      if (requestId !== requestIdRef.current) return;
      const finishedAt = Date.now();
      setChecking(false);
      setReachable(ok);
      setLastCheckAt(finishedAt);
      setNow(finishedAt);
      if (ok) {
        retryAttemptRef.current = 0;
        setRetryAttempt(0);
        setNextRetryAt(null);
        return;
      }
      const currentAttempt = retryAttemptRef.current;
      if (currentAttempt >= MAX_AUTO_RECONNECT_ATTEMPTS) {
        setNextRetryAt(null);
        return;
      }
      const nextAttempt = currentAttempt + 1;
      retryAttemptRef.current = nextAttempt;
      setRetryAttempt(nextAttempt);
      setNextRetryAt(finishedAt + resolveReconnectDelayMs(nextAttempt));
    },
    [gatewayUrl],
  );

  // 首次进入或网关地址变更：重置进度并立即探测一次。
  useEffect(() => {
    retryAttemptRef.current = 0;
    setRetryAttempt(0);
    setReachable(null);
    setChecking(false);
    setLastCheckAt(null);
    setNextRetryAt(null);
    setQueuedCount(null);
    void probe('initial');
    return () => {
      requestIdRef.current += 1;
    };
  }, [gatewayUrl, probe]);

  // 设备断网时暂停自动重连（不消耗重试次数），恢复联网后立即重试。
  const wasConnectedRef = useRef(isConnected);
  useEffect(() => {
    const wasConnected = wasConnectedRef.current;
    wasConnectedRef.current = isConnected;
    if (!isConnected) {
      requestIdRef.current += 1;
      setChecking(false);
      setNextRetryAt(null);
      return;
    }
    if (!wasConnected) {
      void probe('manual');
    }
  }, [isConnected, probe]);

  // 到点后自动发起下一轮重连。
  useEffect(() => {
    if (nextRetryAt === null || !isConnected || checking) return;
    const delay = Math.max(0, nextRetryAt - Date.now());
    const timer = setTimeout(() => {
      void probe('auto');
    }, delay);
    return () => clearTimeout(timer);
  }, [nextRetryAt, isConnected, checking, probe]);

  // 倒计时每秒刷新一次。
  useEffect(() => {
    if (nextRetryAt === null) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [nextRetryAt]);

  const reconnectSummary = useMemo(
    () =>
      summarizeGatewayReconnect(
        {
          internetConnected: isConnected,
          checking,
          reachable,
          retryAttempt,
          nextRetryAt,
        },
        now,
      ),
    [isConnected, checking, reachable, retryAttempt, nextRetryAt, now],
  );

  const refreshSyncInfo = useCallback(async () => {
    const requestId = ++statsRequestIdRef.current;
    let localSessions: LocalSession[] = [];
    try {
      localSessions = await listSessions();
    } catch {
      localSessions = [];
    }
    if (requestId !== statsRequestIdRef.current) return;
    setDraftCount(localSessions.filter((session) => session.draft.trim().length > 0).length);
    setRunningCount(localSessions.filter((session) => session.state_status === 'running').length);

    if (reachable !== true || !accessToken || !gatewayUrl) {
      setQueuedCount(null);
      return;
    }

    let sessionIds = localSessions.map((session) => session.id);
    try {
      const remoteSessions = await createSessionsClient(gatewayUrl).list(accessToken, {
        excludeTeam: true,
      });
      if (requestId !== statsRequestIdRef.current) return;
      setRunningCount(
        remoteSessions.filter((session) => session.state_status === 'running').length,
      );
      if (remoteSessions.length > 0) {
        sessionIds = remoteSessions.map((session) => session.id);
      }
    } catch {
      // 会话列表失败时退回本地会话 ID，仍然尝试读取待发队列。
    }
    if (requestId !== statsRequestIdRef.current) return;
    const queued = await fetchPendingQueueCount(gatewayUrl, accessToken, sessionIds);
    if (requestId !== statsRequestIdRef.current) return;
    setQueuedCount(queued);
  }, [accessToken, gatewayUrl, reachable]);

  useFocusEffect(
    useCallback(() => {
      void refreshSyncInfo();
    }, [refreshSyncInfo]),
  );

  function openEditDialog() {
    setEditValue(gatewayUrl);
    setEditVisible(true);
  }

  function handleSaveGatewayUrl() {
    const raw = editValue.trim();
    if (!raw) {
      Alert.alert('提示', '请输入 Gateway 地址');
      return;
    }
    let normalized: string;
    try {
      normalized = normalizeMobileGatewayUrl(raw);
    } catch (error) {
      Alert.alert(
        '地址格式不正确',
        error instanceof Error ? error.message : '请输入合法的 Gateway 地址',
      );
      return;
    }
    if (normalized === gatewayUrl) {
      setEditVisible(false);
      void probe('manual');
      return;
    }
    setSavingEdit(true);
    void (async () => {
      try {
        await setGatewayUrl(normalized);
        setEditVisible(false);
      } catch (error) {
        Alert.alert('保存失败', error instanceof Error ? error.message : '无法保存 Gateway 地址');
      } finally {
        setSavingEdit(false);
      }
    })();
  }

  const networkLabel = formatNetworkTypeLabel(networkType);
  const gatewayOnline = reachable === true;

  let badgeTone: StatusBadgeTone = 'muted';
  let badgeLabel = '等待检查';
  if (!isConnected) {
    badgeTone = 'danger';
    badgeLabel = '离线';
  } else if (checking) {
    badgeTone = 'warning';
    badgeLabel = retryAttempt > 0 ? '重连中' : '检查中';
  } else if (reachable === true) {
    badgeTone = 'success';
    badgeLabel = '连接正常';
  } else if (reachable === false) {
    badgeTone = 'danger';
    badgeLabel = 'Gateway 暂不可达';
  }

  const deviceNetworkDetail = !isConnected
    ? `${networkLabel} · 已断开`
    : isInternetReachable === false
      ? `${networkLabel} · 无外网访问`
      : networkLabel;

  const autoReconnectDetail = !isConnected
    ? `等待网络恢复后继续（当前：${networkLabel}）`
    : gatewayOnline
      ? `当前网络：${networkLabel} · 断线后自动重连`
      : `当前网络：${networkLabel} · 可用时继续自动重连`;

  const pendingParts: string[] = [];
  if (queuedCount !== null && queuedCount > 0) {
    pendingParts.push(`${queuedCount} 条待发送消息`);
  }
  if (draftCount > 0) {
    pendingParts.push(`${draftCount} 条草稿`);
  }
  let pendingDetail: string;
  if (pendingParts.length === 0) {
    pendingDetail = gatewayOnline
      ? '暂无待发送消息或草稿'
      : queuedCount === null
        ? '重连后自动同步待发送内容'
        : '暂无待发送消息或草稿';
  } else {
    pendingDetail = gatewayOnline
      ? pendingParts.join(' · ')
      : `${pendingParts.join(' · ')}将在重连后发送`;
  }

  const backgroundDetail =
    runningCount > 0
      ? `${runningCount} 个任务将继续同步`
      : gatewayOnline
        ? '暂无运行中的后台任务'
        : '重连后继续同步后台任务';

  const statusCardToneStyle = !isConnected
    ? styles.statusCardOffline
    : gatewayOnline
      ? styles.statusCardOk
      : styles.statusCardPending;

  return (
    <Screen edges={['top', 'left', 'right', 'bottom']}>
      <ScreenHeader title="网络与重连" />
      <ScrollView style={styles.container} contentContainerStyle={styles.content}>
        <SurfaceCard
          variant="default"
          radius="lg"
          padding={16}
          style={[styles.statusCard, statusCardToneStyle]}
        >
          <View style={styles.statusHeader}>
            <View style={styles.statusHeaderLeft}>
              <Ionicons
                name={
                  !isConnected
                    ? 'cloud-offline-outline'
                    : gatewayOnline
                      ? 'wifi'
                      : checking
                        ? 'sync-outline'
                        : 'warning-outline'
                }
                size={20}
                color={
                  !isConnected || reachable === false
                    ? colors.danger
                    : gatewayOnline
                      ? colors.success
                      : colors.warning
                }
              />
              <Text style={styles.statusHeading}>网络连接</Text>
            </View>
            <StatusBadge tone={badgeTone} label={badgeLabel} />
          </View>

          <Text style={styles.statusTitle}>{reconnectSummary.title}</Text>
          <Text style={styles.statusDetail}>{reconnectSummary.detail}</Text>

          {reconnectSummary.attemptText ? (
            <View style={styles.attemptPill}>
              {checking ? (
                <ActivityIndicator size="small" color={colors.accent} />
              ) : (
                <Ionicons name="sync-outline" size={14} color={colors.accent} />
              )}
              <Text style={styles.attemptText}>{reconnectSummary.attemptText}</Text>
            </View>
          ) : null}

          <View style={styles.safeRow}>
            <Ionicons name="shield-checkmark-outline" size={15} color={colors.textMuted} />
            <Text style={styles.safeText}>不会丢失当前草稿和待发送内容</Text>
          </View>
        </SurfaceCard>

        <SurfaceCard variant="default" radius="lg" padding={0} style={styles.card}>
          <View style={styles.infoRow}>
            <Text style={styles.infoLabel}>Gateway 地址</Text>
            <View style={styles.gatewayValueRow}>
              <Text style={styles.gatewayValue} numberOfLines={1} ellipsizeMode="middle">
                {gatewayUrl}
              </Text>
              <TouchableOpacity
                style={styles.editBtn}
                onPress={openEditDialog}
                accessibilityRole="button"
                accessibilityLabel="修改 Gateway 地址"
              >
                <Text style={styles.editBtnText}>修改</Text>
              </TouchableOpacity>
            </View>
          </View>
          <View style={styles.rowDivider} />
          <View style={styles.infoRow}>
            <Text style={styles.infoLabel}>设备网络</Text>
            <Text style={styles.infoValue}>{deviceNetworkDetail}</Text>
          </View>
          <View style={styles.rowDivider} />
          <View style={styles.infoRow}>
            <Text style={styles.infoLabel}>认证状态</Text>
            <Text
              style={[styles.infoValue, accessToken ? styles.infoValueOk : styles.infoValueWarn]}
            >
              {accessToken ? '已认证' : '未认证'}
            </Text>
          </View>
          {lastCheckAt !== null ? (
            <>
              <View style={styles.rowDivider} />
              <View style={styles.infoRow}>
                <Text style={styles.infoLabel}>最近检查</Text>
                <Text style={styles.infoValue}>{formatCheckTime(lastCheckAt)}</Text>
              </View>
            </>
          ) : null}
        </SurfaceCard>

        <SurfaceCard variant="default" radius="lg" padding={0} style={styles.card}>
          <InfoRow icon="paper-plane-outline" title="待发送消息" detail={pendingDetail} />
          <View style={styles.rowDivider} />
          <InfoRow icon="layers-outline" title="后台任务" detail={backgroundDetail} />
          <View style={styles.rowDivider} />
          <InfoRow icon="refresh-outline" title="自动重连" detail={autoReconnectDetail} />
        </SurfaceCard>

        <View style={styles.actions}>
          <SecondaryButton
            label="查看诊断"
            icon={<Ionicons name="document-text-outline" size={16} color={colors.textDefault} />}
            onPress={() => router.push('/settings/devtools')}
            style={styles.actionBtn}
          />
          <PrimaryButton
            label="立即重试"
            loading={checking}
            disabled={!isConnected}
            icon={<Ionicons name="refresh-outline" size={16} color={colors.white} />}
            onPress={() => void probe('manual')}
            style={styles.actionBtn}
          />
        </View>

        <Text style={styles.footerHint}>
          自动重连最多尝试 {MAX_AUTO_RECONNECT_ATTEMPTS} 次；修改 Gateway 地址后会立即重新检查连接。
        </Text>
      </ScrollView>

      <ConfirmDialog
        visible={editVisible}
        title="修改 Gateway 地址"
        message="保存后会立即检查新地址，并重新开始自动重连。"
        confirmLabel="保存并重试"
        confirmLoading={savingEdit}
        onConfirm={handleSaveGatewayUrl}
        onCancel={() => {
          if (!savingEdit) setEditVisible(false);
        }}
      >
        <TextInput
          style={styles.input}
          value={editValue}
          onChangeText={setEditValue}
          placeholder="http://192.168.1.100:3000"
          placeholderTextColor={colors.textSubtle}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
        />
      </ConfirmDialog>
    </Screen>
  );
}

function InfoRow({
  icon,
  title,
  detail,
}: {
  icon: keyof typeof Ionicons.glyphMap;
  title: string;
  detail: string;
}) {
  return (
    <View style={styles.syncRow}>
      <View style={styles.syncIconWrap}>
        <Ionicons name={icon} size={17} color={colors.accent} />
      </View>
      <View style={styles.syncTextWrap}>
        <Text style={styles.syncTitle}>{title}</Text>
        <Text style={styles.syncDetail}>{detail}</Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bgBase },
  content: { paddingHorizontal: 16, paddingBottom: 32, gap: 12 },

  statusCard: { gap: 6 },
  statusCardOk: { borderColor: colors.successBorder, backgroundColor: colors.successMuted },
  statusCardPending: { borderColor: colors.warningBorder, backgroundColor: colors.warningMuted },
  statusCardOffline: { borderColor: colors.dangerBorder, backgroundColor: colors.dangerMuted },
  statusHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 4,
  },
  statusHeaderLeft: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  statusHeading: { ...textPresets.body, color: colors.textStrong, fontWeight: '700' },
  statusTitle: { ...textPresets.heading, color: colors.textStrong },
  statusDetail: { ...textPresets.bodySmall, color: colors.textDefault, lineHeight: 19 },
  attemptPill: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    gap: 6,
    backgroundColor: colors.surface1,
    borderRadius: radii.pill,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    paddingHorizontal: 10,
    paddingVertical: 5,
    marginTop: 2,
  },
  attemptText: { ...textPresets.label, color: colors.accent, fontWeight: '700' },
  safeRow: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 6 },
  safeText: { ...textPresets.caption, color: colors.textMuted },

  card: { overflow: 'hidden' },
  infoRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 13,
  },
  infoLabel: { ...textPresets.bodySmall, color: colors.textMuted },
  infoValue: { ...textPresets.bodySmall, color: colors.textStrong, fontWeight: '600' },
  infoValueOk: { color: colors.success },
  infoValueWarn: { color: colors.warning },
  gatewayValueRow: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: 8,
  },
  gatewayValue: {
    ...textPresets.bodySmall,
    color: colors.textStrong,
    fontWeight: '600',
    flexShrink: 1,
    textAlign: 'right',
  },
  editBtn: {
    borderRadius: radii.pill,
    borderWidth: 1,
    borderColor: colors.accentBorder,
    backgroundColor: colors.accentMuted,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  editBtnText: { ...textPresets.caption, color: colors.accent, fontWeight: '700' },
  rowDivider: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: colors.lineSubtle,
    marginLeft: 16,
  },

  syncRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
  syncIconWrap: {
    width: 34,
    height: 34,
    borderRadius: radii.md,
    backgroundColor: colors.accentMuted,
    alignItems: 'center',
    justifyContent: 'center',
  },
  syncTextWrap: { flex: 1, gap: 2 },
  syncTitle: { ...textPresets.body, color: colors.textStrong, fontWeight: '600' },
  syncDetail: { ...textPresets.bodySmall, color: colors.textMuted },

  actions: { flexDirection: 'row', gap: 10, marginTop: 4 },
  actionBtn: { flex: 1 },
  footerHint: {
    ...textPresets.caption,
    color: colors.textSubtle,
    textAlign: 'center',
    lineHeight: 17,
  },

  input: {
    backgroundColor: colors.surface2,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    paddingHorizontal: 14,
    paddingVertical: 12,
    color: colors.textStrong,
    fontSize: 14,
  },
});
