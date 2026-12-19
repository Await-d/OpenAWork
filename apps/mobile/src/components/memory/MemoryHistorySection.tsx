import { useCallback, useRef, useState } from 'react';
import { Alert, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useFocusEffect } from 'expo-router';
import type { MemoriesClient, MemoryEntry, MemoryRevisionRecord } from '@openAwork/web-client';
import { SecondaryButton, StatusBadge, SurfaceCard } from '../ui';
import { colors } from '../../theme/colors';
import {
  formatRevisionSnapshot,
  formatTimestamp,
  revisionOperationLabel,
  revisionOriginLabel,
} from '../../memory/labels';
import {
  hasMoreRevisions,
  mergeRevisionPage,
  REVISION_PAGE_SIZE,
  sortRevisionsDescending,
} from '../../memory/pagination';
import { errorMessage } from '../../memory/responses';
import {
  ActionChipButton,
  EmptyBlock,
  ErrorBlock,
  LoadingBlock,
  StatusBanner,
  memoryCenterStyles as shared,
} from './MemoryCenterShared';

interface MemoryHistorySectionProps {
  client: MemoriesClient;
  token: string;
  selectedMemory: MemoryEntry | null;
  onGoToMemories: () => void;
}

export function MemoryHistorySection({
  client,
  token,
  selectedMemory,
  onGoToMemories,
}: MemoryHistorySectionProps) {
  const selectedMemoryId = selectedMemory?.id ?? null;
  const [revisions, setRevisions] = useState<MemoryRevisionRecord[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(selectedMemoryId !== null);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadMoreLoading, setLoadMoreLoading] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [rollingBackId, setRollingBackId] = useState<string | null>(null);

  const seqRef = useRef(0);
  const loadMoreInFlightRef = useRef(false);

  const loadFirst = useCallback(
    async (options?: { pull?: boolean }) => {
      if (selectedMemoryId === null) {
        seqRef.current += 1;
        setRevisions([]);
        setHasMore(false);
        setError(null);
        setLoadMoreError(null);
        setLoading(false);
        setRefreshing(false);
        return;
      }
      const seq = seqRef.current + 1;
      seqRef.current = seq;
      if (options?.pull) setRefreshing(true);
      setLoading(true);
      setError(null);
      setLoadMoreError(null);
      try {
        const next = await client.listRevisions(token, {
          memoryId: selectedMemoryId,
          limit: REVISION_PAGE_SIZE,
          offset: 0,
        });
        if (seqRef.current !== seq) return;
        setRevisions(sortRevisionsDescending(next));
        setHasMore(hasMoreRevisions(next.length, REVISION_PAGE_SIZE));
      } catch (cause) {
        if (seqRef.current !== seq) return;
        setError(errorMessage(cause, '加载历史版本失败'));
      } finally {
        if (seqRef.current === seq) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [client, selectedMemoryId, token],
  );

  useFocusEffect(
    useCallback(() => {
      void loadFirst();
      return () => {
        seqRef.current += 1;
      };
    }, [loadFirst]),
  );

  const loadMore = useCallback(async () => {
    if (selectedMemoryId === null || loadMoreInFlightRef.current || !hasMore) return;
    const seq = seqRef.current;
    loadMoreInFlightRef.current = true;
    setLoadMoreLoading(true);
    setLoadMoreError(null);
    try {
      const next = await client.listRevisions(token, {
        memoryId: selectedMemoryId,
        limit: REVISION_PAGE_SIZE,
        offset: revisions.length,
      });
      if (seqRef.current !== seq) return;
      setRevisions((previous) => mergeRevisionPage(previous, next));
      setHasMore(hasMoreRevisions(next.length, REVISION_PAGE_SIZE));
    } catch (cause) {
      if (seqRef.current === seq) {
        setLoadMoreError(errorMessage(cause, '加载更多历史失败'));
      }
    } finally {
      loadMoreInFlightRef.current = false;
      setLoadMoreLoading(false);
    }
  }, [client, hasMore, revisions.length, selectedMemoryId, token]);

  const performRollback = useCallback(
    async (revision: MemoryRevisionRecord) => {
      if (rollingBackId !== null) return;
      setRollingBackId(revision.id);
      setActionError(null);
      setActionMessage(null);
      try {
        const result = await client.rollbackRevision(token, revision.id);
        if (!result.ok) throw new Error('回滚失败');
        setActionMessage(`已回滚版本 v${String(revision.revision)} 的变更`);
        await loadFirst();
      } catch (cause) {
        setActionError(errorMessage(cause, '回滚版本失败'));
      } finally {
        setRollingBackId(null);
      }
    },
    [client, loadFirst, rollingBackId, token],
  );

  const confirmRollback = useCallback(
    (revision: MemoryRevisionRecord) => {
      Alert.alert(
        '回滚记忆版本',
        `确认回滚版本 v${String(revision.revision)} 的变更？回滚会生成一条新的版本记录。`,
        [
          { text: '取消', style: 'cancel' },
          {
            text: '回滚',
            style: 'destructive',
            onPress: () => {
              void performRollback(revision);
            },
          },
        ],
      );
    },
    [performRollback],
  );

  if (selectedMemory === null) {
    return (
      <ScrollView
        style={styles.flex}
        contentContainerStyle={shared.scrollContent}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => {
              void loadFirst({ pull: true });
            }}
            tintColor={colors.accent}
            colors={[colors.accent]}
          />
        }
      >
        <EmptyBlock
          icon="time-outline"
          title="选择一条记忆查看历史"
          description="在「记忆」页签点击某条记忆的「历史」，即可查看版本记录并回滚最新变更。"
        />
        <SecondaryButton label="去记忆列表选择" onPress={onGoToMemories} />
      </ScrollView>
    );
  }

  const latestId = revisions[0]?.id;
  const listEmpty = revisions.length === 0;

  return (
    <ScrollView
      style={styles.flex}
      contentContainerStyle={shared.scrollContent}
      keyboardShouldPersistTaps="handled"
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          onRefresh={() => {
            void loadFirst({ pull: true });
          }}
          tintColor={colors.accent}
          colors={[colors.accent]}
        />
      }
    >
      <SurfaceCard style={shared.cardGap}>
        <View style={styles.cardHeader}>
          <Text style={[shared.strongText, styles.cardTitle]} numberOfLines={2}>
            {selectedMemory.key}
          </Text>
          <StatusBadge
            tone="done"
            label={`版本 v${selectedMemory.revision !== undefined ? String(selectedMemory.revision) : '—'}`}
          />
        </View>
        <Text selectable style={shared.selectableValue}>
          {selectedMemory.value}
        </Text>
        <View style={shared.rowWrap}>
          <ActionChipButton label="更换记忆" tone="default" onPress={onGoToMemories} />
        </View>
      </SurfaceCard>

      <Text style={shared.mutedText}>
        最新变更在前。仅可回滚最新变更：回滚会恢复该次变更前状态并生成一条新版本记录。
      </Text>

      {actionMessage ? (
        <StatusBanner
          tone="success"
          message={actionMessage}
          onDismiss={() => {
            setActionMessage(null);
          }}
        />
      ) : null}
      {actionError ? (
        <StatusBanner
          tone="error"
          message={actionError}
          onDismiss={() => {
            setActionError(null);
          }}
        />
      ) : null}

      <View style={styles.toolbar}>
        <Text style={shared.mutedText}>
          {loading && listEmpty ? '正在加载历史…' : `已加载 ${String(revisions.length)} 条版本记录`}
        </Text>
      </View>

      {loading && listEmpty ? <LoadingBlock label="正在加载版本历史…" /> : null}

      {error && listEmpty ? (
        <ErrorBlock
          message={error}
          onRetry={() => {
            void loadFirst();
          }}
        />
      ) : null}

      {error && !listEmpty ? (
        <ErrorBlock
          message={error}
          onRetry={() => {
            void loadFirst();
          }}
        />
      ) : null}

      {!loading && !error && listEmpty ? (
        <EmptyBlock
          icon="document-text-outline"
          title="暂无历史版本"
          description="该记忆还没有可回滚的变更记录。"
        />
      ) : null}

      {revisions.map((revision) => {
        const isLatest = revision.id === latestId;
        const rollingBack = rollingBackId === revision.id;
        const payload = revision.payload;
        const impact =
          payload === null
            ? '回滚影响：撤销创建，停用并归档该记忆，不删除历史。'
            : `回滚影响：恢复变更前的「${payload.key}」及其内容、优先级、作用域和启用状态，生成新版本。`;
        return (
          <SurfaceCard key={revision.id} style={shared.cardGap}>
            <View style={styles.cardHeader}>
              <Text style={[shared.strongText, styles.revisionTitle]}>
                {`版本 v${String(revision.revision)}`}
              </Text>
              <StatusBadge tone="done" label={revisionOperationLabel(revision.operation)} />
            </View>
            <Text style={shared.mutedText}>
              {`来源 ${revisionOriginLabel(revision.origin)} · ${formatTimestamp(revision.createdAt)}`}
            </Text>
            <Text selectable style={shared.selectableValue} numberOfLines={4}>
              {`变更前：${formatRevisionSnapshot(revision.before)}`}
            </Text>
            <Text selectable style={shared.selectableValue} numberOfLines={4}>
              {`变更后：${formatRevisionSnapshot(revision.after)}`}
            </Text>
            <Text style={shared.bodyText}>{impact}</Text>
            {!isLatest ? (
              <Text style={shared.mutedText}>仅可回滚最新变更；此记录之后已有修改。</Text>
            ) : null}
            <View style={styles.divider} />
            <View style={shared.rowWrap}>
              {isLatest ? (
                <ActionChipButton
                  label={rollingBack ? '回滚中…' : '回滚此次变更'}
                  tone="danger"
                  onPress={() => {
                    confirmRollback(revision);
                  }}
                  disabled={rollingBackId !== null}
                />
              ) : null}
            </View>
          </SurfaceCard>
        );
      })}

      {loadMoreError ? (
        <ErrorBlock
          message={loadMoreError}
          onRetry={() => {
            void loadMore();
          }}
          retryLabel="重新加载"
        />
      ) : null}

      {hasMore && !loadMoreError ? (
        <SecondaryButton
          label={
            loadMoreLoading ? '加载中…' : `加载更多历史（已加载 ${String(revisions.length)} 条）`
          }
          onPress={() => {
            void loadMore();
          }}
          loading={loadMoreLoading}
        />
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
  },
  cardHeader: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 8,
  },
  cardTitle: {
    flex: 1,
  },
  revisionTitle: {
    flex: 1,
  },
  divider: {
    height: 1,
    backgroundColor: colors.lineSubtle,
  },
});
