import { useCallback, useState } from 'react';
import {
  ActivityIndicator,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { useFocusEffect, useLocalSearchParams } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { createCronClient, type CronExecutionRecord } from '@openAwork/web-client';
import { useAuthStore } from '../src/store/auth';
import {
  describeCronExecutionStatus,
  formatExecutionDuration,
  formatScheduleTimestamp,
} from '../src/automation/schedule-history';
import { colors } from '../src/theme/colors';
import { radii } from '../src/theme/radii';
import { textPresets } from '../src/theme/typography';
import { Screen } from '../src/components/Screen';
import {
  HintCard,
  ScreenHeader,
  SecondaryButton,
  StatusBadge,
  SurfaceCard,
} from '../src/components/ui';

const HISTORY_LIMIT = 100;

/** 定时任务执行历史 */
export default function ScheduleHistoryScreen() {
  const { jobId: jobIdParam, name: nameParam } = useLocalSearchParams<{
    jobId?: string;
    name?: string;
  }>();
  const jobId = typeof jobIdParam === 'string' ? jobIdParam.trim() : '';
  const jobName = typeof nameParam === 'string' ? nameParam.trim() : '';
  const { accessToken, gatewayUrl } = useAuthStore();

  const [entries, setEntries] = useState<CronExecutionRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadHistory = useCallback(async () => {
    if (jobId.length === 0) {
      setError('缺少定时任务标识');
      setLoading(false);
      setRefreshing(false);
      return;
    }
    if (!accessToken || !gatewayUrl) {
      setError('请先登录并连接网关');
      setLoading(false);
      setRefreshing(false);
      return;
    }
    setError(null);
    try {
      const history = await createCronClient(gatewayUrl).history(accessToken, jobId, {
        includePreview: true,
        limit: HISTORY_LIMIT,
      });
      setEntries(history);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '加载执行历史失败');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [accessToken, gatewayUrl, jobId]);

  useFocusEffect(
    useCallback(() => {
      void loadHistory();
    }, [loadHistory]),
  );

  function handleRefresh() {
    setRefreshing(true);
    void loadHistory();
  }

  function handleRetry() {
    setLoading(true);
    void loadHistory();
  }

  return (
    <Screen edges={['top', 'left', 'right', 'bottom']}>
      <ScreenHeader
        title="执行历史"
        right={
          <TouchableOpacity
            style={styles.headerAction}
            onPress={handleRefresh}
            accessibilityRole="button"
            accessibilityLabel="刷新执行历史"
          >
            <Ionicons name="refresh-outline" size={20} color={colors.accent} />
          </TouchableOpacity>
        }
      />
      <ScrollView
        style={styles.container}
        contentContainerStyle={styles.content}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={handleRefresh}
            tintColor={colors.accent}
          />
        }
      >
        <Text style={styles.title}>{jobName || '定时任务'}</Text>
        <Text style={styles.subtitle}>
          {loading && entries.length === 0
            ? '正在读取执行记录…'
            : `最近 ${entries.length} 条执行记录（最多展示最近 ${HISTORY_LIMIT} 条）`}
        </Text>

        {error ? (
          <SurfaceCard variant="soft" radius="lg" style={styles.errorCard}>
            <Text style={styles.errorTitle}>执行历史读取失败</Text>
            <Text style={styles.errorText}>{error}</Text>
            <SecondaryButton label="重试" onPress={handleRetry} />
          </SurfaceCard>
        ) : null}

        {loading && entries.length === 0 ? (
          <View style={styles.loadingBox}>
            <ActivityIndicator color={colors.accent} />
            <Text style={styles.loadingText}>正在加载执行历史…</Text>
          </View>
        ) : null}

        {!loading && !error && entries.length === 0 ? (
          <HintCard
            icon="time-outline"
            text="该任务暂无执行记录。到点触发或立即运行后会出现在这里。"
          />
        ) : null}

        {entries.map((entry) => {
          const status = describeCronExecutionStatus(entry.status);
          const errorTone = entry.status === 'skipped' ? 'muted' : 'danger';
          return (
            <SurfaceCard key={entry.id} variant="default" radius="lg" style={styles.card}>
              <View style={styles.cardHeader}>
                <StatusBadge tone={status.tone} label={status.label} />
                <Text style={styles.cardTime}>{formatScheduleTimestamp(entry.started_at)}</Text>
              </View>

              <View style={styles.metaRow}>
                <Ionicons name="play-outline" size={14} color={colors.textMuted} />
                <Text style={styles.metaText}>
                  触发时间：{formatScheduleTimestamp(entry.started_at)}
                </Text>
              </View>
              <View style={styles.metaRow}>
                <Ionicons name="flag-outline" size={14} color={colors.textMuted} />
                <Text style={styles.metaText}>
                  结束时间：
                  {entry.finished_at !== null ? formatScheduleTimestamp(entry.finished_at) : '—'}
                </Text>
              </View>
              <View style={styles.metaRow}>
                <Ionicons name="hourglass-outline" size={14} color={colors.textMuted} />
                <Text style={styles.metaText}>
                  耗时：{formatExecutionDuration(entry.started_at, entry.finished_at)}
                </Text>
              </View>
              {entry.session_id ? (
                <View style={styles.metaRow}>
                  <Ionicons name="chatbubble-ellipses-outline" size={14} color={colors.textMuted} />
                  <Text style={styles.metaText} numberOfLines={1}>
                    会话：{entry.session_id}
                  </Text>
                </View>
              ) : null}

              {entry.error ? (
                <View
                  style={[
                    styles.errorBox,
                    errorTone === 'muted' ? styles.errorBoxMuted : styles.errorBoxDanger,
                  ]}
                >
                  <Ionicons
                    name={errorTone === 'muted' ? 'remove-circle-outline' : 'alert-circle-outline'}
                    size={14}
                    color={errorTone === 'muted' ? colors.textMuted : colors.danger}
                  />
                  <Text
                    style={[
                      styles.errorBoxText,
                      errorTone === 'muted' ? styles.errorBoxTextMuted : styles.errorBoxTextDanger,
                    ]}
                  >
                    {entry.error}
                  </Text>
                </View>
              ) : null}

              {entry.outputPreview ? (
                <View style={styles.outputBox}>
                  <Text style={styles.outputLabel}>产出摘要</Text>
                  <Text style={styles.outputText}>{entry.outputPreview}</Text>
                </View>
              ) : null}
            </SurfaceCard>
          );
        })}
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bgBase },
  content: { paddingHorizontal: 16, paddingBottom: 32 },
  headerAction: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  title: { ...textPresets.title, color: colors.textStrong, marginTop: 8 },
  subtitle: { ...textPresets.body, color: colors.textMuted, marginTop: 6, marginBottom: 16 },
  errorCard: { gap: 10, marginBottom: 16 },
  errorTitle: { ...textPresets.cardTitle, color: colors.danger },
  errorText: { ...textPresets.bodySmall, color: colors.textMuted },
  loadingBox: { alignItems: 'center', justifyContent: 'center', paddingVertical: 40, gap: 10 },
  loadingText: { ...textPresets.caption, color: colors.textMuted },
  card: { marginBottom: 12, gap: 6 },
  cardHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    marginBottom: 2,
  },
  cardTime: { ...textPresets.caption, color: colors.textMuted, fontWeight: '600' },
  metaRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  metaText: { ...textPresets.bodySmall, color: colors.textDefault, flex: 1 },
  errorBox: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 6,
    borderRadius: radii.md,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
    marginTop: 4,
  },
  errorBoxDanger: { backgroundColor: colors.dangerMuted, borderColor: colors.dangerBorder },
  errorBoxMuted: { backgroundColor: colors.surface2, borderColor: colors.lineDefault },
  errorBoxText: { ...textPresets.caption, flex: 1, lineHeight: 16 },
  errorBoxTextDanger: { color: colors.danger },
  errorBoxTextMuted: { color: colors.textMuted },
  outputBox: {
    backgroundColor: colors.surfaceSoft,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.lineSubtle,
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 4,
    marginTop: 4,
  },
  outputLabel: { ...textPresets.caption, color: colors.textMuted, fontWeight: '700' },
  outputText: { ...textPresets.bodySmall, color: colors.textDefault, lineHeight: 18 },
});
