import { useCallback, useRef, useState } from 'react';
import { RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useFocusEffect } from 'expo-router';
import type {
  MemoriesClient,
  MemoryProposal,
  MemoryProposalCountStatus,
} from '@openAwork/web-client';
import { Chip, SecondaryButton, StatusBadge, SurfaceCard } from '../ui';
import { colors } from '../../theme/colors';
import {
  describeExpiryRisk,
  describeScope,
  formatConfidence,
  formatRelativeTime,
  formatTimestamp,
  getExpiryRisk,
  proposalActionLabel,
  proposalOriginLabel,
  proposalStatusLabel,
  proposalStatusTone,
  relationKindLabel,
} from '../../memory/labels';
import { buildProposalDecisionInput, type ProposalDecisionOptions } from '../../memory/forms';
import {
  formatCountLabel,
  mergeById,
  PROPOSAL_PAGE_SIZE,
  shouldLoadMoreProposals,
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

interface MemoryProposalsSectionProps {
  client: MemoriesClient;
  token: string;
}

function proposalTitle(proposal: MemoryProposal): string {
  return proposal.payload.key ?? proposal.payload.name ?? '（未提供键）';
}

function proposalBody(proposal: MemoryProposal): string {
  return proposal.payload.value ?? proposal.payload.body ?? '（未提供内容）';
}

export function MemoryProposalsSection({ client, token }: MemoryProposalsSectionProps) {
  const [filter, setFilter] = useState<MemoryProposalCountStatus>('pending');
  const [proposals, setProposals] = useState<MemoryProposal[]>([]);
  const [pendingCount, setPendingCount] = useState<number | null>(null);
  const [deferredCount, setDeferredCount] = useState<number | null>(null);
  const [lastPageLength, setLastPageLength] = useState(0);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadMoreLoading, setLoadMoreLoading] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [decidingId, setDecidingId] = useState<string | null>(null);

  const seqRef = useRef(0);
  const loadMoreInFlightRef = useRef(false);

  const loadFirst = useCallback(
    async (options?: { pull?: boolean }) => {
      const seq = seqRef.current + 1;
      seqRef.current = seq;
      if (options?.pull) setRefreshing(true);
      setLoading(true);
      setError(null);
      setLoadMoreError(null);
      try {
        const [listResult, pendingResult, deferredResult] = await Promise.allSettled([
          client.listProposals(token, {
            status: filter,
            limit: PROPOSAL_PAGE_SIZE,
            offset: 0,
          }),
          client.countProposals(token, 'pending'),
          client.countProposals(token, 'deferred'),
        ]);
        if (seqRef.current !== seq) return;
        if (listResult.status === 'rejected') {
          setError(errorMessage(listResult.reason, '加载提议失败'));
          return;
        }
        setProposals(listResult.value);
        setLastPageLength(listResult.value.length);
        setPendingCount(pendingResult.status === 'fulfilled' ? pendingResult.value : null);
        setDeferredCount(deferredResult.status === 'fulfilled' ? deferredResult.value : null);
      } catch (cause) {
        if (seqRef.current !== seq) return;
        setError(errorMessage(cause, '加载提议失败'));
      } finally {
        if (seqRef.current === seq) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [client, filter, token],
  );

  useFocusEffect(
    useCallback(() => {
      void loadFirst();
      return () => {
        seqRef.current += 1;
      };
    }, [loadFirst]),
  );

  const activeTotal = filter === 'pending' ? pendingCount : deferredCount;
  const hasMore = shouldLoadMoreProposals(
    proposals.length,
    activeTotal,
    lastPageLength,
    PROPOSAL_PAGE_SIZE,
  );

  const changeFilter = (next: MemoryProposalCountStatus) => {
    if (next === filter) return;
    setFilter(next);
    setProposals([]);
    setLastPageLength(0);
    setLoading(true);
    setError(null);
    setLoadMoreError(null);
    setActionError(null);
    setActionMessage(null);
  };

  const loadMore = useCallback(async () => {
    if (loadMoreInFlightRef.current || !hasMore) return;
    const seq = seqRef.current;
    loadMoreInFlightRef.current = true;
    setLoadMoreLoading(true);
    setLoadMoreError(null);
    try {
      const next = await client.listProposals(token, {
        status: filter,
        limit: PROPOSAL_PAGE_SIZE,
        offset: proposals.length,
      });
      if (seqRef.current !== seq) return;
      setProposals((previous) => mergeById(previous, next));
      setLastPageLength(next.length);
    } catch (cause) {
      if (seqRef.current === seq) {
        setLoadMoreError(errorMessage(cause, '加载更多提议失败'));
      }
    } finally {
      loadMoreInFlightRef.current = false;
      setLoadMoreLoading(false);
    }
  }, [client, filter, hasMore, proposals.length, token]);

  const decide = useCallback(
    async (
      proposal: MemoryProposal,
      decision: 'approve' | 'reject',
      options?: ProposalDecisionOptions,
    ) => {
      if (decidingId !== null) return;
      const input = buildProposalDecisionInput(decision, proposal, options);
      setDecidingId(proposal.id);
      setActionError(null);
      setActionMessage(null);
      try {
        const result = await client.decideProposal(token, proposal.id, input);
        if (!result.ok) {
          throw new Error('处理失败，未确认保存');
        }
        setActionMessage(
          decision === 'approve'
            ? '已接受提议，结果已写入记忆'
            : options?.keepOriginal
              ? '已保留原状，未写入记忆'
              : '已拒绝提议，未写入记忆',
        );
        await loadFirst();
      } catch (cause) {
        setActionError(errorMessage(cause, '提交决策失败'));
      } finally {
        setDecidingId(null);
      }
    },
    [client, decidingId, loadFirst, token],
  );

  const listEmpty = proposals.length === 0;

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
      <View style={shared.rowWrap}>
        <Chip
          label={`待确认${pendingCount !== null ? ` · ${String(pendingCount)}` : ''}`}
          tone="accent"
          selected={filter === 'pending'}
          onPress={() => {
            changeFilter('pending');
          }}
        />
        <Chip
          label={`候选池${deferredCount !== null ? ` · ${String(deferredCount)}` : ''}`}
          tone="accent"
          selected={filter === 'deferred'}
          onPress={() => {
            changeFilter('deferred');
          }}
        />
      </View>

      <Text style={shared.mutedText}>
        {filter === 'deferred'
          ? '候选池来自渠道会话、定时任务或子任务：不主动推送提醒，仍可在此手动确认。'
          : '自动抽取、规则变更与周期整理产生的建议需在此明确确认后才会写入。'}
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
          {loading && listEmpty
            ? '正在加载…'
            : activeTotal !== null
              ? formatCountLabel(proposals.length, activeTotal)
              : `已加载 ${String(proposals.length)} 条`}
        </Text>
      </View>

      {loading && listEmpty ? <LoadingBlock label="正在加载提议…" /> : null}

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
          icon={filter === 'deferred' ? 'file-tray-outline' : 'checkmark-done-outline'}
          title={filter === 'deferred' ? '候选池暂无候选' : '暂无待确认提议'}
          description={
            filter === 'deferred'
              ? '渠道会话、定时任务或子任务产生的候选会归档在这里。'
              : '新的记忆建议或规则变更会出现在这里等待确认。'
          }
        />
      ) : null}

      {proposals.map((proposal) => {
        const expiryRisk = getExpiryRisk(proposal.expiresAt);
        const relations = proposal.relations ?? [];
        const busy = decidingId === proposal.id;
        const actionsDisabled = decidingId !== null;
        return (
          <SurfaceCard key={proposal.id} style={shared.cardGap}>
            <View style={shared.rowWrap}>
              <StatusBadge tone="done" label={proposalActionLabel(proposal.action)} />
              <StatusBadge
                tone={proposalStatusTone(proposal.status)}
                label={proposalStatusLabel(proposal.status)}
              />
              <StatusBadge tone="muted" label={describeScope(proposal.scope)} />
            </View>
            <Text style={shared.strongText}>{proposalTitle(proposal)}</Text>
            <Text selectable style={shared.selectableValue}>
              {proposalBody(proposal)}
            </Text>
            <Text style={shared.bodyText}>{`理由：${proposal.reason || '未提供'}`}</Text>
            <Text style={shared.mutedText}>
              {`来源 ${proposalOriginLabel(proposal.origin)} · 置信度 ${formatConfidence(
                proposal.confidence,
              )} · 创建 ${formatTimestamp(proposal.createdAt)}`}
            </Text>
            <Text style={shared.mutedText}>
              {`目标 ${proposal.targetMemoryId ?? '新建记录'} · 基线版本 ${
                proposal.expectedRevision ?? '无'
              }`}
            </Text>
            <Text
              style={[
                shared.mutedText,
                expiryRisk === 'expired' || expiryRisk === 'soon' ? styles.warningText : null,
              ]}
            >
              {`有效期：${formatRelativeTime(proposal.expiresAt)} · ${describeExpiryRisk(expiryRisk)}`}
            </Text>
            {proposal.decisionNote ? (
              <Text style={shared.mutedText}>{`决策备注：${proposal.decisionNote}`}</Text>
            ) : null}
            {relations.length > 0 ? (
              <View style={styles.relations}>
                <Text style={shared.mutedText}>与既有记忆的关系</Text>
                {relations.map((relation) => (
                  <View key={`${relation.kind}:${relation.memoryId}`} style={styles.relationBox}>
                    <View style={shared.rowWrap}>
                      <StatusBadge
                        tone={relation.kind === 'conflict' ? 'danger' : 'warning'}
                        label={`${relationKindLabel(relation.kind)}`}
                      />
                      <Text style={shared.bodyText}>{relation.key}</Text>
                    </View>
                    <Text selectable style={shared.selectableValue}>
                      {relation.value}
                    </Text>
                  </View>
                ))}
              </View>
            ) : null}
            <View style={styles.divider} />
            <View style={shared.rowWrap}>
              <ActionChipButton
                label={busy ? '处理中…' : '接受'}
                tone="success"
                onPress={() => {
                  void decide(proposal, 'approve');
                }}
                disabled={actionsDisabled}
              />
              <ActionChipButton
                label="保留原状"
                tone="default"
                onPress={() => {
                  void decide(proposal, 'reject', { keepOriginal: true });
                }}
                disabled={actionsDisabled}
              />
              <ActionChipButton
                label="拒绝"
                tone="danger"
                onPress={() => {
                  void decide(proposal, 'reject');
                }}
                disabled={actionsDisabled}
              />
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
            loadMoreLoading ? '加载中…' : `加载更多提议（已加载 ${String(proposals.length)} 条）`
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
  warningText: {
    color: colors.danger,
  },
  relations: {
    gap: 6,
  },
  relationBox: {
    borderWidth: 1,
    borderColor: colors.lineDefault,
    backgroundColor: colors.surfaceSoft,
    borderRadius: 8,
    padding: 8,
    gap: 4,
  },
  divider: {
    height: 1,
    backgroundColor: colors.lineSubtle,
  },
});
