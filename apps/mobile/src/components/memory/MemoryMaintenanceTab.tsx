import { useCallback, useRef, useState } from 'react';
import { RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useFocusEffect } from 'expo-router';
import type { MemoriesClient, MemoryMaintenanceReport } from '@openAwork/web-client';
import { StatusBadge, SurfaceCard } from '../ui';
import { colors } from '../../theme/colors';
import { describeAutoAppliedLine, maintenanceKindLabel } from '../../memory/labels';
import { errorMessage } from '../../memory/responses';
import {
  ActionChipButton,
  EmptyBlock,
  ErrorBlock,
  LoadingBlock,
  memoryCenterStyles as shared,
} from './MemoryCenterShared';

interface MemoryMaintenanceTabProps {
  client: MemoriesClient;
  token: string;
}

function StatRow({ label, value }: { label: string; value: number }) {
  return (
    <View style={styles.statRow}>
      <Text style={shared.bodyText}>{label}</Text>
      <Text style={shared.strongText}>{String(value)}</Text>
    </View>
  );
}

export function MemoryMaintenanceTab({ client, token }: MemoryMaintenanceTabProps) {
  const [report, setReport] = useState<MemoryMaintenanceReport | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const seqRef = useRef(0);

  const loadReport = useCallback(
    async (options?: { pull?: boolean }) => {
      const seq = seqRef.current + 1;
      seqRef.current = seq;
      if (options?.pull) setRefreshing(true);
      setLoading(true);
      setError(null);
      try {
        const next = await client.getLatestMaintenanceReport(token);
        if (seqRef.current !== seq) return;
        setReport(next);
        setLoaded(true);
      } catch (cause) {
        if (seqRef.current !== seq) return;
        setError(errorMessage(cause, '读取整理报告失败'));
      } finally {
        if (seqRef.current === seq) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [client, token],
  );

  useFocusEffect(
    useCallback(() => {
      void loadReport();
      return () => {
        seqRef.current += 1;
      };
    }, [loadReport]),
  );

  const autoAppliedLine = describeAutoAppliedLine(report);
  const showLoading = loading && !loaded && report === null;

  return (
    <ScrollView
      style={styles.flex}
      contentContainerStyle={shared.scrollContent}
      keyboardShouldPersistTaps="handled"
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          onRefresh={() => {
            void loadReport({ pull: true });
          }}
          tintColor={colors.accent}
          colors={[colors.accent]}
        />
      }
    >
      <Text style={shared.bodyText}>
        最近一次周期整理任务的摘要。报告只读，计数由服务端白名单投影；无报告时显示为空。
      </Text>

      <View style={styles.toolbar}>
        <Text style={shared.mutedText}>
          {loaded ? '最新整理报告' : loading ? '加载中…' : '整理报告'}
        </Text>
        <ActionChipButton
          label="刷新"
          tone="default"
          onPress={() => {
            void loadReport();
          }}
          disabled={loading}
        />
      </View>

      {showLoading ? <LoadingBlock label="正在读取整理报告…" /> : null}

      {error ? (
        <ErrorBlock
          message={error}
          onRetry={() => {
            void loadReport();
          }}
        />
      ) : null}

      {loaded && !error && report === null ? (
        <EmptyBlock
          icon="clipboard-outline"
          title="暂无整理报告"
          description="周期整理任务运行后会显示最近一次摘要，包括扫描、提议与自动应用计数。"
        />
      ) : null}

      {report ? (
        <SurfaceCard style={shared.cardGap}>
          <View style={styles.cardHeader}>
            <Text style={[shared.strongText, styles.cardTitle]}>
              {maintenanceKindLabel(report.kind)}
            </Text>
            <StatusBadge tone="done" label="整理摘要" />
          </View>
          {autoAppliedLine ? <Text style={shared.bodyText}>{autoAppliedLine}</Text> : null}
          <View style={styles.stats}>
            <StatRow label="扫描条目" value={report.checked} />
            <StatRow label="创建提议" value={report.proposalsCreated} />
            <StatRow label="自动应用" value={report.autoApplied} />
            <StatRow label="过期作废" value={report.expiredProposals} />
            <StatRow label="重复" value={report.duplicates} />
            <StatRow label="冲突" value={report.conflicts} />
            <StatRow label="临时忽略" value={report.transient} />
          </View>
          <View style={styles.divider} />
          <Text style={shared.mutedText}>备注</Text>
          {report.notes.length > 0 ? (
            report.notes.map((note, index) => (
              <Text key={`${String(index)}:${note}`} style={shared.bodyText}>
                {`• ${note}`}
              </Text>
            ))
          ) : (
            <Text style={shared.mutedText}>无备注</Text>
          )}
        </SurfaceCard>
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  flex: {
    flex: 1,
  },
  toolbar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  cardHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  cardTitle: {
    flex: 1,
  },
  stats: {
    borderWidth: 1,
    borderColor: colors.lineDefault,
    borderRadius: 8,
    overflow: 'hidden',
  },
  statRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderBottomWidth: 1,
    borderBottomColor: colors.lineSubtle,
    backgroundColor: colors.surfaceSoft,
  },
  divider: {
    height: 1,
    backgroundColor: colors.lineSubtle,
  },
});
