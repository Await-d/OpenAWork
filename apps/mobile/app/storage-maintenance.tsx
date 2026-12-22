import { useCallback, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useFocusEffect } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import {
  createStorageMaintenanceClient,
  type StorageOverview,
  type StoragePrunePreview,
  type StoragePruneResult,
} from '@openAwork/web-client';
import { Screen } from '../src/components/Screen';
import { PrimaryButton, ScreenHeader, SecondaryButton, SurfaceCard } from '../src/components/ui';
import { useBottomNavContentInset } from '../src/layout/use-bottom-nav-inset';
import { useAuthStore } from '../src/store/auth';
import { colors } from '../src/theme/colors';
import { radii } from '../src/theme/radii';
import { textPresets } from '../src/theme/typography';
import {
  DEFAULT_PRUNE_DAYS,
  MAX_PRUNE_DAYS,
  MIN_PRUNE_DAYS,
  describePruneRunNotice,
  describeStorageError,
  formatPruneCount,
  formatStorageBytes,
  formatStorageTimestamp,
  formatTableUsageRatio,
  totalPruneCount,
  validatePruneDays,
} from '../src/storage/storage-maintenance';

interface MetricRowProps {
  label: string;
  value: string;
  strong?: boolean;
}

function MetricRow({ label, value, strong = false }: MetricRowProps) {
  return (
    <View style={styles.metricRow}>
      <Text style={styles.metricLabel}>{label}</Text>
      <Text style={[styles.metricValue, strong ? styles.metricValueStrong : null]}>{value}</Text>
    </View>
  );
}

interface CountRowProps {
  label: string;
  value: string;
}

function CountRow({ label, value }: CountRowProps) {
  return (
    <View style={styles.countRow}>
      <Text style={styles.countLabel}>{label}</Text>
      <Text style={styles.countValue}>{value}</Text>
    </View>
  );
}

/** S28: 存储与清理（对齐 Web 设置页的存储占用 / 过程明细瘦身）。 */
export default function StorageMaintenanceScreen() {
  const { accessToken, gatewayUrl } = useAuthStore();
  const client = useMemo(() => createStorageMaintenanceClient(gatewayUrl), [gatewayUrl]);
  const bottomInset = useBottomNavContentInset();

  const [overview, setOverview] = useState<StorageOverview | null>(null);
  const [overviewLoading, setOverviewLoading] = useState(true);
  const [overviewError, setOverviewError] = useState<string | null>(null);
  const [analyzingTables, setAnalyzingTables] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const [pruneDaysInput, setPruneDaysInput] = useState(String(DEFAULT_PRUNE_DAYS));
  const [pruneDaysError, setPruneDaysError] = useState<string | null>(null);
  const [preview, setPreview] = useState<StoragePrunePreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [pruneResult, setPruneResult] = useState<StoragePruneResult | null>(null);
  const [pruning, setPruning] = useState(false);
  const [pruneNotice, setPruneNotice] = useState<{ tone: 'ok' | 'error'; text: string } | null>(
    null,
  );

  const overviewRequestRef = useRef(0);
  const pruneBusyRef = useRef(false);

  const loadOverview = useCallback(
    async (options?: { analyzeTables?: boolean; silent?: boolean }) => {
      if (!accessToken || !gatewayUrl) {
        setOverviewLoading(false);
        setAnalyzingTables(false);
        setOverviewError('请先登录并连接网关');
        return;
      }
      const requestId = ++overviewRequestRef.current;
      if (options?.analyzeTables === true) {
        setAnalyzingTables(true);
      } else if (options?.silent !== true) {
        setOverviewLoading(true);
      }
      setOverviewError(null);
      try {
        const next = await client.readOverview(accessToken, {
          analyzeTables: options?.analyzeTables === true,
        });
        if (requestId !== overviewRequestRef.current) return;
        setOverview(next);
      } catch (cause) {
        if (requestId !== overviewRequestRef.current) return;
        setOverviewError(describeStorageError(cause, '读取存储占用失败，请稍后重试。'));
      } finally {
        if (requestId === overviewRequestRef.current) {
          setOverviewLoading(false);
          setAnalyzingTables(false);
        }
      }
    },
    [accessToken, client, gatewayUrl],
  );

  useFocusEffect(
    useCallback(() => {
      void loadOverview();
      return () => {
        overviewRequestRef.current += 1;
      };
    }, [loadOverview]),
  );

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await loadOverview();
    } finally {
      setRefreshing(false);
    }
  }, [loadOverview]);

  const resolvePruneDays = useCallback((): number | null => {
    const result = validatePruneDays(pruneDaysInput);
    if (!result.ok) {
      setPruneDaysError(result.error);
      return null;
    }
    setPruneDaysError(null);
    return result.days;
  }, [pruneDaysInput]);

  const handlePreview = useCallback(async () => {
    if (!accessToken || !gatewayUrl) {
      setPruneNotice({ tone: 'error', text: '请先登录并连接网关' });
      return;
    }
    const days = resolvePruneDays();
    if (days === null || pruneBusyRef.current) return;
    pruneBusyRef.current = true;
    setPreviewLoading(true);
    setPruneNotice(null);
    setPruneResult(null);
    try {
      const next = await client.previewPrune(accessToken, days);
      setPreview(next);
    } catch (cause) {
      setPreview(null);
      setPruneNotice({
        tone: 'error',
        text: describeStorageError(cause, '预览清理失败，请稍后重试。'),
      });
    } finally {
      pruneBusyRef.current = false;
      setPreviewLoading(false);
    }
  }, [accessToken, client, gatewayUrl, resolvePruneDays]);

  const runPruneForDays = useCallback(
    async (days: number) => {
      if (!accessToken || !gatewayUrl) return;
      pruneBusyRef.current = true;
      setPruning(true);
      setPruneNotice(null);
      setPruneResult(null);
      try {
        const outcome = await client.runPrune(accessToken, days);
        setPruneResult(outcome);
        setPreview(null);
        setPruneNotice({ tone: 'ok', text: describePruneRunNotice(outcome) });
        // 删除只腾出空闲页：重新读一次概览，让「空闲页（可回收）」同步刷新。
        void loadOverview({ silent: true });
      } catch (cause) {
        setPruneNotice({
          tone: 'error',
          text: describeStorageError(cause, '执行清理失败，请稍后重试。'),
        });
      } finally {
        pruneBusyRef.current = false;
        setPruning(false);
      }
    },
    [accessToken, client, gatewayUrl, loadOverview],
  );

  const handleRun = useCallback(() => {
    if (!accessToken || !gatewayUrl) {
      setPruneNotice({ tone: 'error', text: '请先登录并连接网关' });
      return;
    }
    const days = resolvePruneDays();
    if (days === null || pruneBusyRef.current) return;
    const matchedPreview = preview && preview.olderThanDays === days ? preview : null;
    const expected = matchedPreview ? totalPruneCount(matchedPreview) : null;
    const description =
      expected === null
        ? '将删除保留期外的逐事件回放与检查点。会话本身、消息正文与工作区文件都不会被触碰，正在运行的会话会跳过。'
        : `${matchedPreview?.truncated ? '预计至少' : '预计'}删除 ${expected.toLocaleString()} 行过程明细（逐事件回放与检查点）。会话本身、消息正文与工作区文件都不会被触碰。`;
    Alert.alert(`删除 ${days} 天前的过程明细？`, description, [
      { text: '取消', style: 'cancel' },
      {
        text: '执行清理',
        style: 'destructive',
        onPress: () => {
          void runPruneForDays(days);
        },
      },
    ]);
  }, [accessToken, gatewayUrl, preview, resolvePruneDays, runPruneForDays]);

  const overviewBusy = overviewLoading || analyzingTables;
  const pruneBusy = previewLoading || pruning;
  const tableUsage = overview?.tableUsage ?? null;
  const tableUsageMaxBytes =
    tableUsage && tableUsage.length > 0 ? Math.max(...tableUsage.map((table) => table.bytes)) : 0;
  const tableUsageComputedAt = formatStorageTimestamp(overview?.tableUsageComputedAt ?? null);

  return (
    <Screen>
      <ScreenHeader title="存储与清理" />
      <ScrollView
        style={styles.container}
        contentContainerStyle={[styles.content, { paddingBottom: bottomInset + 24 }]}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => void handleRefresh()}
            tintColor={colors.accent}
          />
        }
      >
        <Text style={styles.subtitle}>
          查看网关数据库与数据目录占用，并裁剪保留期外的过程明细。会话、消息正文与工作区文件不会被删除。
        </Text>

        {overviewLoading && !overview ? (
          <View style={styles.loadingBox}>
            <ActivityIndicator color={colors.accent} />
            <Text style={styles.loadingText}>读取存储占用…</Text>
          </View>
        ) : null}

        {overviewError ? (
          <SurfaceCard variant="soft" radius="lg" style={styles.errorCard}>
            <View style={styles.errorHeader}>
              <Ionicons name="alert-circle-outline" size={18} color={colors.danger} />
              <Text style={styles.errorTitle}>读取存储占用失败</Text>
            </View>
            <Text style={styles.errorText}>{overviewError}</Text>
            <SecondaryButton
              label="重试"
              disabled={overviewBusy}
              onPress={() => void loadOverview()}
              style={styles.retryButton}
            />
          </SurfaceCard>
        ) : null}

        <Text style={styles.sectionTitle}>存储占用</Text>
        <SurfaceCard variant="default" radius="lg" style={styles.card}>
          <View style={styles.cardHeader}>
            <View style={styles.cardHeaderText}>
              <Text style={styles.cardTitle}>数据库与目录</Text>
              <Text style={styles.cardHint}>只统计体积，不改变任何数据。</Text>
            </View>
            <View style={styles.overviewActions}>
              <SecondaryButton
                label="刷新"
                loading={overviewLoading && overview !== null}
                disabled={overviewBusy}
                onPress={() => void loadOverview()}
                style={styles.compactButton}
              />
              <PrimaryButton
                label={analyzingTables ? '分析中（约 1 分钟）…' : '分析表占用'}
                loading={analyzingTables}
                disabled={overviewBusy}
                onPress={() => void loadOverview({ analyzeTables: true })}
                style={styles.compactButton}
              />
            </View>
          </View>

          {overview ? (
            <View style={styles.metrics}>
              <MetricRow
                label="数据库文件（逻辑大小）"
                value={formatStorageBytes(overview.databaseBytes)}
                strong
              />
              <MetricRow label="WAL 预写日志" value={formatStorageBytes(overview.walBytes)} />
              <MetricRow label="空闲页（可回收）" value={formatStorageBytes(overview.freeBytes)} />
              <MetricRow
                label="页数 / 空闲页数"
                value={`${overview.pageCount.toLocaleString()} 页 / ${overview.freelistCount.toLocaleString()} 页`}
              />
              <Text style={styles.hint}>
                空闲页是删除后留下的空洞：SQLite 不会自己缩小文件，需要生成紧凑副本才能还给磁盘。
              </Text>
            </View>
          ) : !overviewLoading ? (
            <Text style={styles.hint}>暂无存储占用数据，下拉刷新重试。</Text>
          ) : null}
        </SurfaceCard>

        <SurfaceCard variant="default" radius="lg" style={styles.card}>
          <Text style={styles.cardTitle}>表占用</Text>
          {tableUsage && tableUsage.length > 0 ? (
            <View style={styles.tableUsageList}>
              {tableUsage.map((table) => {
                const ratio = formatTableUsageRatio(table.bytes, tableUsageMaxBytes);
                return (
                  <View key={table.name} style={styles.tableUsageItem}>
                    <View style={styles.metricRow}>
                      <Text style={styles.tableName} numberOfLines={1}>
                        {table.name}
                      </Text>
                      <Text style={styles.metricValueStrong}>
                        {formatStorageBytes(table.bytes)}
                      </Text>
                    </View>
                    <View style={styles.barTrack}>
                      <View style={[styles.barFill, { width: `${ratio}%` }]} />
                    </View>
                  </View>
                );
              })}
              {tableUsageComputedAt ? (
                <Text style={styles.hint}>
                  分析于 {tableUsageComputedAt}，结果由网关缓存 10 分钟。
                </Text>
              ) : null}
            </View>
          ) : tableUsage !== null ? (
            <Text style={styles.hint}>暂无可分析的表占用数据。</Text>
          ) : (
            <View style={styles.tableUsageEmpty}>
              <Text style={styles.hint}>
                还没分析过，或当前 SQLite 构建未启用 dbstat。表级占用需要扫描全库页表，10 GB
                量级约需一分钟，结果缓存 10 分钟。
              </Text>
              <SecondaryButton
                label="分析表占用"
                loading={analyzingTables}
                disabled={overviewBusy}
                onPress={() => void loadOverview({ analyzeTables: true })}
                style={styles.inlineButton}
              />
            </View>
          )}
        </SurfaceCard>

        <SurfaceCard variant="default" radius="lg" style={styles.card}>
          <Text style={styles.cardTitle}>数据目录</Text>
          {overview?.directories.length ? (
            <View style={styles.metrics}>
              {overview.directories.map((dir) => (
                <View key={dir.name} style={styles.metricRow}>
                  <View style={styles.directoryLabelWrap}>
                    <Text style={styles.metricLabel} numberOfLines={1}>
                      {dir.name}
                    </Text>
                    <Text style={styles.directoryFiles}>· {dir.files} 个文件</Text>
                  </View>
                  <Text style={styles.metricValueStrong}>{formatStorageBytes(dir.bytes)}</Text>
                </View>
              ))}
            </View>
          ) : (
            <Text style={styles.hint}>
              {overview ? '暂无数据目录占用信息。' : '加载后显示数据目录占用。'}
            </Text>
          )}
        </SurfaceCard>

        <Text style={styles.sectionTitle}>历史明细清理</Text>
        <SurfaceCard variant="default" radius="lg" style={styles.card}>
          <Text style={styles.cardTitle}>过程明细瘦身</Text>
          <Text style={styles.hint}>
            保留最近 N
            天的逐事件回放与检查点，更早的删掉。会话与消息不受影响，正在运行的会话会跳过。需要主管理员权限。
          </Text>

          <View style={styles.inputRow}>
            <Text style={styles.inputLabel}>保留最近</Text>
            <TextInput
              style={styles.input}
              value={pruneDaysInput}
              onChangeText={(value) => {
                setPruneDaysInput(value);
                if (pruneDaysError) setPruneDaysError(null);
              }}
              keyboardType="number-pad"
              maxLength={4}
              editable={!pruneBusy}
              placeholder={String(DEFAULT_PRUNE_DAYS)}
              placeholderTextColor={colors.textSubtle}
              accessibilityLabel="保留最近天数"
            />
            <Text style={styles.inputSuffix}>
              天（{MIN_PRUNE_DAYS}–{MAX_PRUNE_DAYS}）
            </Text>
          </View>
          {pruneDaysError ? <Text style={styles.validationError}>{pruneDaysError}</Text> : null}

          <View style={styles.pruneActions}>
            <SecondaryButton
              label="预览清理"
              loading={previewLoading}
              disabled={pruneBusy}
              onPress={() => void handlePreview()}
              style={styles.flexButton}
            />
            <PrimaryButton
              label="执行清理"
              loading={pruning}
              disabled={pruneBusy}
              onPress={handleRun}
              style={styles.flexButton}
            />
          </View>

          {preview ? (
            <View style={styles.resultBox}>
              <View style={styles.resultHeader}>
                <Text style={styles.resultTitle}>清理预览（不删除）</Text>
                <Text style={styles.resultMeta}>保留 {preview.olderThanDays} 天</Text>
              </View>
              <CountRow
                label="逐事件回放 session_run_events"
                value={formatPruneCount(preview.sessionRunEvents, preview.truncated)}
              />
              <CountRow
                label="会话事件 session_entry"
                value={formatPruneCount(preview.sessionEntries, preview.truncated)}
              />
              <CountRow
                label="检查点 session_snapshots"
                value={formatPruneCount(preview.sessionSnapshots, preview.truncated)}
              />
              <Text style={styles.resultMeta}>时间边界：{preview.cutoff}</Text>
              {preview.truncated ? (
                <Text style={styles.hint}>
                  计数到扫描上限就停了，真实待删量只多不少：先执行一轮，再点一次预览即可看到剩余。
                </Text>
              ) : null}
            </View>
          ) : null}

          {pruneResult ? (
            <View style={styles.resultBox}>
              <View style={styles.resultHeader}>
                <Text style={styles.resultTitle}>清理结果</Text>
                <Text style={styles.resultMeta}>保留 {pruneResult.olderThanDays} 天</Text>
              </View>
              <CountRow
                label="逐事件回放 session_run_events"
                value={formatPruneCount(pruneResult.sessionRunEvents, false)}
              />
              <CountRow
                label="会话事件 session_entry"
                value={formatPruneCount(pruneResult.sessionEntries, false)}
              />
              <CountRow
                label="检查点 session_snapshots"
                value={formatPruneCount(pruneResult.sessionSnapshots, false)}
              />
              <CountRow
                label="本轮共删除"
                value={`${totalPruneCount(pruneResult).toLocaleString()} 行`}
              />
              {pruneResult.exhausted ? (
                <View style={styles.exhaustedBox}>
                  <Ionicons name="warning-outline" size={15} color={colors.warning} />
                  <Text style={styles.exhaustedText}>
                    本轮触到单次上限，还有剩余明细，请再执行一次清理。
                  </Text>
                </View>
              ) : null}
            </View>
          ) : null}

          {pruneNotice ? (
            <View
              style={[
                styles.noticeBox,
                pruneNotice.tone === 'error' ? styles.noticeError : styles.noticeOk,
              ]}
            >
              <Ionicons
                name={
                  pruneNotice.tone === 'error' ? 'alert-circle-outline' : 'checkmark-circle-outline'
                }
                size={16}
                color={pruneNotice.tone === 'error' ? colors.danger : colors.success}
              />
              <Text
                style={[
                  styles.noticeText,
                  { color: pruneNotice.tone === 'error' ? colors.danger : colors.success },
                ]}
              >
                {pruneNotice.text}
              </Text>
            </View>
          ) : null}

          <View style={styles.compactionNote}>
            <Ionicons name="server-outline" size={15} color={colors.textMuted} />
            <Text style={[styles.hint, styles.compactionHint]}>
              删除只会腾出空闲页，数据库文件不会自动缩小。移动端不提供 VACUUM /
              压缩数据库；请在网关主机空闲时运行 bun scripts/compact-gateway-db.ts
              生成紧凑副本，再停网关替换。
            </Text>
          </View>
        </SurfaceCard>
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bgBase },
  content: { paddingHorizontal: 16, gap: 12 },
  subtitle: {
    ...textPresets.bodySmall,
    color: colors.textMuted,
    lineHeight: 19,
    paddingTop: 4,
  },
  loadingBox: { alignItems: 'center', paddingVertical: 28, gap: 8 },
  loadingText: { ...textPresets.caption, color: colors.textMuted },
  errorCard: { gap: 8 },
  errorHeader: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  errorTitle: { ...textPresets.body, color: colors.textStrong, fontWeight: '700' },
  errorText: { ...textPresets.caption, color: colors.danger, lineHeight: 18 },
  retryButton: {
    alignSelf: 'flex-start',
    minHeight: 38,
    paddingVertical: 8,
    paddingHorizontal: 14,
  },
  sectionTitle: {
    ...textPresets.label,
    color: colors.textMuted,
    fontWeight: '700',
    paddingHorizontal: 2,
  },
  card: { gap: 12 },
  cardHeader: { flexDirection: 'row', alignItems: 'flex-start', gap: 8 },
  cardHeaderText: { flex: 1, gap: 2, minWidth: 0 },
  cardTitle: { ...textPresets.subheading, color: colors.textStrong, fontWeight: '700' },
  cardHint: { ...textPresets.caption, color: colors.textMuted },
  overviewActions: { flexDirection: 'row', gap: 6, flexWrap: 'wrap', justifyContent: 'flex-end' },
  compactButton: { minHeight: 36, paddingVertical: 7, paddingHorizontal: 10 },
  metrics: { gap: 9 },
  metricRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: 12,
  },
  metricLabel: { ...textPresets.caption, color: colors.textMuted, flexShrink: 1 },
  metricValue: { ...textPresets.bodySmall, color: colors.textDefault, fontWeight: '600' },
  metricValueStrong: { ...textPresets.bodySmall, color: colors.textStrong, fontWeight: '700' },
  hint: { ...textPresets.caption, color: colors.textMuted, lineHeight: 18 },
  tableUsageList: { gap: 10 },
  tableUsageItem: { gap: 5 },
  tableName: {
    ...textPresets.caption,
    color: colors.textDefault,
    fontFamily: 'IBM Plex Mono',
    flexShrink: 1,
  },
  barTrack: {
    height: 5,
    borderRadius: radii.sm,
    backgroundColor: colors.surface2,
    overflow: 'hidden',
  },
  barFill: { height: '100%', backgroundColor: colors.accent, borderRadius: radii.sm },
  tableUsageEmpty: { gap: 8 },
  inlineButton: {
    alignSelf: 'flex-start',
    minHeight: 38,
    paddingVertical: 8,
    paddingHorizontal: 14,
  },
  directoryLabelWrap: { flexDirection: 'row', alignItems: 'baseline', gap: 5, flexShrink: 1 },
  directoryFiles: { ...textPresets.caption, color: colors.textSubtle },
  inputRow: { flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
  inputLabel: { ...textPresets.bodySmall, color: colors.textDefault, fontWeight: '600' },
  input: {
    width: 78,
    height: 40,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    backgroundColor: colors.surface2,
    color: colors.textStrong,
    paddingHorizontal: 10,
    textAlign: 'center',
    ...textPresets.body,
  },
  inputSuffix: { ...textPresets.caption, color: colors.textMuted },
  validationError: { ...textPresets.caption, color: colors.danger },
  pruneActions: { flexDirection: 'row', gap: 8 },
  flexButton: { flex: 1, minHeight: 44, paddingVertical: 10, paddingHorizontal: 10 },
  resultBox: {
    gap: 7,
    padding: 10,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.lineSubtle,
    backgroundColor: colors.surfaceSoft,
  },
  resultHeader: {
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: 8,
  },
  resultTitle: { ...textPresets.label, color: colors.textStrong, fontWeight: '700' },
  resultMeta: { ...textPresets.caption, color: colors.textMuted },
  countRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: 10,
  },
  countLabel: { ...textPresets.caption, color: colors.textMuted, flexShrink: 1 },
  countValue: { ...textPresets.caption, color: colors.textStrong, fontWeight: '700' },
  exhaustedBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    padding: 8,
    borderRadius: radii.sm,
    borderWidth: 1,
    borderColor: colors.warningBorder,
    backgroundColor: colors.warningMuted,
  },
  exhaustedText: { ...textPresets.caption, color: colors.warning, flex: 1, lineHeight: 17 },
  noticeBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    padding: 9,
    borderRadius: radii.md,
    borderWidth: 1,
  },
  noticeOk: { backgroundColor: colors.successMuted, borderColor: colors.successBorder },
  noticeError: { backgroundColor: colors.dangerMuted, borderColor: colors.dangerBorder },
  noticeText: { ...textPresets.caption, flex: 1, lineHeight: 17 },
  compactionNote: { flexDirection: 'row', alignItems: 'flex-start', gap: 6 },
  compactionHint: { flex: 1 },
});
