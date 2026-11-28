import { useCallback, useEffect, useRef, useState } from 'react';
import { createMemoriesClient } from '@openAwork/web-client';
import type {
  DecideProposalInput,
  MemoryMaintenanceReport as MemoryMaintenanceReportView,
  MemoryProposal,
  MemoryRevisionRecord,
} from '@openAwork/web-client';
import { logger } from '../../../utils/log/logger.js';
import type {
  MemoryActionFeedback,
  MemoryLoadStatus,
  MemoryMaintenanceKind,
  MemoryMaintenanceReport,
} from './memory-types.js';

/** 提议列表的筛选维度：待确认（主动推送）/ 候选池（只在这里可见）。 */
export type MemoryProposalStatusFilter = 'pending' | 'deferred';

/** 提议面板对外暴露的状态与动作。 */
export type ProposalLoadMoreStatus = 'idle' | 'loading';

export interface UseMemoryProposalsResult {
  proposals: MemoryProposal[];
  listStatus: MemoryLoadStatus;
  listError: string | null;
  /** 当前列表筛选（pending / deferred）。 */
  statusFilter: MemoryProposalStatusFilter;
  setStatusFilter: (next: MemoryProposalStatusFilter) => void;
  /** 待确认全量计数（页签角标 + 「已显示 N / 共 M 条」同源）。 */
  pendingCount: number;
  /** 候选池全量计数（同上）。 */
  deferredCount: number;
  /**
   * 当前页签是否还有更多：已加载条数 < 该页签的全量计数。
   *
   * 用「全量计数」而不是「这一页是否满页」来判断：满页只是必要条件，最后刚好整除时会多出
   * 一次空请求。
   */
  hasMore: boolean;
  loadMoreStatus: ProposalLoadMoreStatus;
  /** 「加载更多」失败文案；失败时已加载的条目保持不动。 */
  loadMoreError: string | null;
  /** 按当前页签再取一页并追加（不替换已有条目）。 */
  loadMore: () => Promise<void>;
  countError: string | null;
  feedback: MemoryActionFeedback;
  clearFeedback: () => void;
  refresh: () => Promise<void>;
  decide: (
    proposalId: string,
    decision: DecideProposalInput,
  ) => Promise<{ ok: boolean; error?: string }>;
  /** 只读：给定记忆的历史版本列表（分页：`limit` / `offset` 可选）。 */
  listRevisions: (
    memoryId: string,
    options?: { limit?: number; offset?: number },
  ) => Promise<MemoryRevisionRecord[]>;
  /** 回滚到指定历史版本；失败返回 error 文案（不抛错，便于 UI 显示冲突提示）。 */
  rollback: (revisionId: string) => Promise<{ ok: boolean; error?: string }>;
  /**
   * 最近一次周期整理的报告摘要，供「整理报告」区展示 `autoApplied`（自动生效条数）。
   *
   * 取自 `GET /memories/maintenance-reports/latest`（`memory_maintenance_reports` 表里该用户
   * 最新一行，服务端已按白名单投影）；没跑过整理、报告损坏、请求失败都为 `null`。
   * 它是**可选装饰**：加载失败不会改变 `listStatus`，也不会清空已有值。
   */
  maintenanceReport: MemoryMaintenanceReport | null;
}

interface UseMemoryProposalsInput {
  gatewayUrl: string;
  token: string | null;
  active: boolean;
  /** 提议决策/回滚成功后回调（如刷新记忆列表与统计）。 */
  onChanged?: () => void;
}

const FEEDBACK_CLEAR_MS = 5000;

/** 提议单页条数：服务端 `limit` 上限 500，50 与记忆列表保持同一节奏。 */
export const PROPOSAL_PAGE_SIZE = 50;

/** 版本历史单页条数（历史通常只有个位数，20 条一页已经够用）。 */
export const REVISION_PAGE_SIZE = 20;

/** 追加下一页，按 `id` 去重（翻页期间有条目被处理掉时，`offset` 会错位）。 */
function mergeProposalPage(previous: MemoryProposal[], next: MemoryProposal[]): MemoryProposal[] {
  const seen = new Set(previous.map((proposal) => proposal.id));
  const merged = [...previous];
  for (const proposal of next) {
    if (!seen.has(proposal.id)) {
      seen.add(proposal.id);
      merged.push(proposal);
    }
  }
  return merged;
}

/** 与 `memory-types.ts` 的 `MemoryMaintenanceKind` 同值；用于把服务端字符串收敛成已知档位。 */
function isMaintenanceKind(value: string | null): value is MemoryMaintenanceKind {
  return value === 'daily_patrol' || value === 'weekly_semantic' || value === 'monthly_review';
}

/**
 * 服务端报告（白名单投影、计数已归零）→ 设置页用的可选字段模型。
 *
 * 只做两件事：`null` 透传成 `null`（=「暂无报告」），`kind` 收敛到已知三档（未知值当缺省，
 * 面板本来也不展示它）。
 */
function toMaintenanceReport(
  view: MemoryMaintenanceReportView | null,
): MemoryMaintenanceReport | null {
  if (view === null) {
    return null;
  }
  return {
    kind: isMaintenanceKind(view.kind) ? view.kind : undefined,
    checked: view.checked,
    proposalsCreated: view.proposalsCreated,
    expiredProposals: view.expiredProposals,
    autoApplied: view.autoApplied,
    duplicates: view.duplicates,
    conflicts: view.conflicts,
    transient: view.transient,
    notes: view.notes,
  };
}

/**
 * 提议生命周期 hook：加载待确认、计数、决策、历史与回滚。
 *
 * `try/catch` 全部下沉到模块级函数：React Compiler 对 hook 内 try/finally 支持有限，
 * 语义与 `use-memory-management.ts` 的同名包装一致。
 */
async function runProposalAction(ctx: {
  onError: (error: unknown) => void;
  run: () => Promise<void>;
}): Promise<boolean> {
  try {
    await ctx.run();
    return true;
  } catch (error) {
    ctx.onError(error);
    return false;
  }
}

function toErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.length > 0 ? error.message : fallback;
}

export function useMemoryProposals({
  gatewayUrl,
  token,
  active,
  onChanged,
}: UseMemoryProposalsInput): UseMemoryProposalsResult {
  const [proposals, setProposals] = useState<MemoryProposal[]>([]);
  const [listStatus, setListStatus] = useState<MemoryLoadStatus>('idle');
  const [listError, setListError] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<MemoryProposalStatusFilter>('pending');
  const [pendingCount, setPendingCount] = useState(0);
  const [deferredCount, setDeferredCount] = useState(0);
  const [loadMoreStatus, setLoadMoreStatus] = useState<ProposalLoadMoreStatus>('idle');
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [countError, setCountError] = useState<string | null>(null);
  const [maintenanceReport, setMaintenanceReport] = useState<MemoryMaintenanceReport | null>(null);
  const [feedback, setFeedback] = useState<MemoryActionFeedback>({ status: 'idle', message: null });

  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const generationRef = useRef(0);
  /** 列表请求序号：筛选切换会连续发两次请求，只允许最新一次的响应落地。 */
  const listSeqRef = useRef(0);
  const activeRef = useRef(false);
  /** 「加载更多」在途标记：连点时只允许一笔在飞。 */
  const loadMoreInFlightRef = useRef(false);

  useEffect(() => {
    activeRef.current = active && Boolean(token);
    generationRef.current += 1;
    listSeqRef.current += 1;
    setProposals([]);
    setListStatus('idle');
    setListError(null);
    setStatusFilter('pending');
    // 两个页签的计数必须同时归零：否则切到新用户时角标会短暂显示上一个人的数量。
    setPendingCount(0);
    setDeferredCount(0);
    setLoadMoreStatus('idle');
    setLoadMoreError(null);
    loadMoreInFlightRef.current = false;
    setCountError(null);
    // 身份（用户 / 网关）已换：旧报告属于上一个人，必须清掉，不能等新请求回包再覆盖。
    setMaintenanceReport(null);
    setFeedback({ status: 'idle', message: null });
    return () => {
      activeRef.current = false;
      generationRef.current += 1;
      if (feedbackTimerRef.current) {
        clearTimeout(feedbackTimerRef.current);
        feedbackTimerRef.current = null;
      }
    };
  }, [active, gatewayUrl, token]);

  const showFeedback = useCallback((status: MemoryActionFeedback['status'], message: string) => {
    if (feedbackTimerRef.current) {
      clearTimeout(feedbackTimerRef.current);
    }
    setFeedback({ status, message });
    if (status === 'success' || status === 'error') {
      feedbackTimerRef.current = setTimeout(() => {
        setFeedback({ status: 'idle', message: null });
        feedbackTimerRef.current = null;
      }, FEEDBACK_CLEAR_MS);
    }
  }, []);

  const clearFeedback = useCallback(() => {
    if (feedbackTimerRef.current) {
      clearTimeout(feedbackTimerRef.current);
      feedbackTimerRef.current = null;
    }
    setFeedback({ status: 'idle', message: null });
  }, []);

  const refresh = useCallback(async () => {
    if (!token || !activeRef.current) {
      return;
    }
    const generation = generationRef.current;
    const requestSeq = listSeqRef.current + 1;
    listSeqRef.current = requestSeq;
    // 世代（身份）与序号（同一身份下的并发请求）双重校验：切到候选池后，上一笔 pending
    // 请求的迟到响应不得覆盖新列表。
    const isCurrent = () =>
      activeRef.current &&
      generationRef.current === generation &&
      listSeqRef.current === requestSeq;
    setListStatus('loading');
    setListError(null);
    const client = createMemoriesClient(gatewayUrl);
    // 报告与列表**并行**发起：报告只补「整理报告」区的一行文案，任一侧都不等另一侧
    // （列表先回就先渲染列表，报告慢一拍不影响列表可见性）。
    const reportTask = runProposalAction({
      onError: (error) => {
        // 失败隔离：只 warn。报告是可选装饰，既不能写进 `listStatus`（否则整页显示加载失败），
        // 也不能清空上一次已拿到的报告——用户看到的仍是「上次整理」的真实结果。
        logger.warn('failed to load memory maintenance report', error);
      },
      run: async () => {
        const report = await client.getLatestMaintenanceReport(token);
        // 与列表同一套 generation / 序号丢弃：切用户或页面关闭后不写回旧值。
        if (!isCurrent()) return;
        setMaintenanceReport(toMaintenanceReport(report));
      },
    });
    const ok = await runProposalAction({
      onError: (error) => {
        if (!isCurrent()) return;
        const message = toErrorMessage(error, '加载记忆提议失败');
        setListError(message);
        setListStatus('error');
        logger.error('failed to load memory proposals', error);
      },
      run: async () => {
        const next = await client.listProposals(token, {
          status: statusFilter,
          limit: PROPOSAL_PAGE_SIZE,
          offset: 0,
        });
        if (!isCurrent()) return;
        setProposals(next);
        setListStatus('loaded');
      },
    });
    // `runProposalAction` 自带 catch，所以这里无论列表成败都能安全等它（不会留下
    // 悬空 rejection）；列表失败也照常等，避免请求在后台跑而组件已切换身份。
    await reportTask;
    if (!ok || !isCurrent()) {
      return;
    }
    await runProposalAction({
      onError: (error) => {
        if (!isCurrent()) return;
        setCountError(toErrorMessage(error, '读取提议数量失败'));
        logger.error('failed to count memory proposals', error);
      },
      run: async () => {
        // 两个页签各自要一个**全量**计数：角标与「已显示 N / 共 M 条」都读它，所以一次拿齐
        // 两份，切换页签时不必再等一轮请求。
        const [pending, deferred] = await Promise.all([
          client.countProposals(token, 'pending'),
          client.countProposals(token, 'deferred'),
        ]);
        if (!isCurrent()) return;
        setPendingCount(pending);
        setDeferredCount(deferred);
        setCountError(null);
      },
    });
  }, [gatewayUrl, statusFilter, token]);

  /**
   * 加载更多（追加）。
   *
   * `offset` 用「已加载条数」而不是 state 里的计数器：它天然就是累加值，也不需要额外一次
   * 渲染去同步；页签切换时列表被重置为第一页，offset 随之回到 0。
   *
   * 这里**不自增** `listSeqRef`：它不是一次新查询，只是当前查询的续页。于是「点了加载更多、
   * 立刻改了筛选」时，续页的迟到响应会因为序号已变而被丢弃，不会把上一个筛选的结果拼进来。
   */
  const loadMore = useCallback(async () => {
    if (!token || !activeRef.current || loadMoreInFlightRef.current) {
      return;
    }
    const generation = generationRef.current;
    const requestSeq = listSeqRef.current;
    const offset = proposals.length;
    loadMoreInFlightRef.current = true;
    setLoadMoreStatus('loading');
    setLoadMoreError(null);
    const isCurrent = () =>
      activeRef.current &&
      generationRef.current === generation &&
      listSeqRef.current === requestSeq;
    const ok = await runProposalAction({
      onError: (error) => {
        if (!isCurrent()) return;
        // 失败**不清空**：已经加载的条目仍然有效，只就地提示。
        setLoadMoreError(toErrorMessage(error, '加载更多提议失败'));
        logger.error('failed to load more memory proposals', error);
      },
      run: async () => {
        const next = await createMemoriesClient(gatewayUrl).listProposals(token, {
          status: statusFilter,
          limit: PROPOSAL_PAGE_SIZE,
          offset,
        });
        if (!isCurrent()) return;
        setProposals((previous) => mergeProposalPage(previous, next));
        setListStatus('loaded');
      },
    });
    loadMoreInFlightRef.current = false;
    if (!ok && !isCurrent()) return;
    if (generationRef.current === generation) setLoadMoreStatus('idle');
  }, [gatewayUrl, proposals.length, statusFilter, token]);

  const changeStatusFilter = useCallback((next: MemoryProposalStatusFilter) => {
    setStatusFilter((previous) => (previous === next ? previous : next));
  }, []);

  useEffect(() => {
    if (!active || !token) {
      return;
    }
    // 首次加载与「切换筛选」走同一条路：refresh 的身份包含 statusFilter，故筛选变化会
    // 自动重新拉取，不需要在事件里手写一次重新请求（顺手拿到同一套竞态保护）。
    void refresh();
  }, [active, token, statusFilter, refresh]);

  const decide = useCallback(
    async (
      proposalId: string,
      decision: DecideProposalInput,
    ): Promise<{ ok: boolean; error?: string }> => {
      if (!token || !activeRef.current) {
        return { ok: false, error: '未登录或页面已关闭，无法确认。' };
      }
      const generation = generationRef.current;
      const isCurrent = () => activeRef.current && generationRef.current === generation;
      showFeedback('pending', '正在提交决策…');
      let failure: string | null = null;
      const ok = await runProposalAction({
        onError: (error) => {
          failure = toErrorMessage(error, '提交决策失败');
          logger.error('failed to decide memory proposal', error);
        },
        run: async () => {
          const result = await createMemoriesClient(gatewayUrl).decideProposal(
            token,
            proposalId,
            decision,
          );
          if (result.ok === false) failure = '提交决策失败';
        },
      });
      if (!isCurrent()) return { ok: false, error: '身份已切换或页面已关闭。' };
      if (!ok || failure !== null) {
        const message = failure ?? '提交决策失败';
        showFeedback('error', message);
        return { ok: false, error: message };
      }
      // 决策后列表会回到第一页（被处置的条目已不在原位置，保留旧 offset 只会留下空洞），
      // 文案里说明这一点，避免用户以为「列表跳了」是缺陷。
      showFeedback(
        'success',
        decision.decision === 'approve'
          ? '已接受（列表已回到第一页）'
          : '已拒绝（列表已回到第一页）',
      );
      await refresh();
      if (!isCurrent()) return { ok: false, error: '身份已切换或页面已关闭。' };
      onChanged?.();
      return { ok: true };
    },
    [gatewayUrl, onChanged, refresh, showFeedback, token],
  );

  const listRevisions = useCallback(
    async (
      memoryId: string,
      options?: { limit?: number; offset?: number },
    ): Promise<MemoryRevisionRecord[]> => {
      if (!token || !activeRef.current) {
        return [];
      }
      const generation = generationRef.current;
      const client = createMemoriesClient(gatewayUrl);
      const revisions = await client.listRevisions(token, {
        memoryId,
        limit: options?.limit ?? REVISION_PAGE_SIZE,
        ...(options?.offset === undefined ? {} : { offset: options.offset }),
      });
      return activeRef.current && generationRef.current === generation ? revisions : [];
    },
    [gatewayUrl, token],
  );

  const rollback = useCallback(
    async (revisionId: string): Promise<{ ok: boolean; error?: string }> => {
      if (!token || !activeRef.current) {
        return { ok: false, error: '未登录或页面已关闭，无法回滚。' };
      }
      const generation = generationRef.current;
      const isCurrent = () => activeRef.current && generationRef.current === generation;
      showFeedback('pending', '正在回滚…');
      let failure: string | null = null;
      const ok = await runProposalAction({
        onError: (error) => {
          failure = toErrorMessage(error, '回滚失败');
          logger.error('failed to rollback memory revision', error);
        },
        run: async () => {
          const result = await createMemoriesClient(gatewayUrl).rollbackRevision(token, revisionId);
          if (result.ok === false) failure = '回滚失败';
        },
      });
      if (!isCurrent()) return { ok: false, error: '身份已切换或页面已关闭。' };
      if (!ok || failure !== null) {
        const message = failure ?? '回滚失败';
        showFeedback('error', message);
        return { ok: false, error: message };
      }
      showFeedback('success', '已回滚到该版本');
      await refresh();
      if (!isCurrent()) return { ok: false, error: '身份已切换或页面已关闭。' };
      onChanged?.();
      return { ok: true };
    },
    [gatewayUrl, onChanged, refresh, showFeedback, token],
  );

  const activeCount = statusFilter === 'pending' ? pendingCount : deferredCount;

  return {
    proposals,
    listStatus,
    listError,
    statusFilter,
    setStatusFilter: changeStatusFilter,
    pendingCount,
    deferredCount,
    hasMore: proposals.length < activeCount,
    loadMoreStatus,
    loadMoreError,
    loadMore,
    countError,
    feedback,
    clearFeedback,
    refresh,
    decide,
    listRevisions,
    rollback,
    maintenanceReport,
  };
}
