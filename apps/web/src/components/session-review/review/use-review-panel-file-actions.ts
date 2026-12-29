import { useEffect, useState } from 'react';
import {
  createSessionsClient,
  type SessionFileDiffEntry,
  type SessionFileReviewDecision,
} from '@openAwork/web-client';
import { confirmAction } from '@openAwork/shared-ui';
import { toast } from '../../../components/common/feedback/ToastNotification.js';
import {
  selectReviewPanelAcceptEntries,
  selectReviewPanelPendingGroups,
  selectReviewPanelRejectEntries,
  type ReviewPanelFileGroup,
} from './review-panel-file-groups.js';
import {
  getReviewPanelActionErrorMessage,
  isReviewPanelConflictError,
  readReviewPanelConflictDetails,
  selectReviewPanelReviewTarget,
  type ReviewPanelConflictDetails,
  type ReviewPanelReviewTarget,
} from './review-panel-model.js';

export type ReviewPanelMutationFailureKind = 'conflict' | 'error';

export interface ReviewPanelMutationFeedback {
  readonly conflicts: ReviewPanelConflictDetails | null;
  readonly decision: SessionFileReviewDecision;
  /**
   * 失败所属的文件。强制覆盖要重试**整个文件的剩余记录**，只重试失败那一条会让
   * 其余记录静默停在待审查（用户以为整个文件已处理完）。
   */
  readonly groupFile?: string;
  readonly kind: ReviewPanelMutationFailureKind;
  readonly message: string;
  /** 本次批量操作里已成功处理的**文件数**（不是审查记录数）。 */
  readonly processedCount?: number;
  readonly target: ReviewPanelReviewTarget;
}

export interface UseReviewPanelFileActionsInput {
  readonly gatewayUrl: string;
  readonly groups: readonly ReviewPanelFileGroup[];
  readonly onRefetch: () => void;
  /** 提交审查决定的实现；缺省走会话 owner 端点（Chat / Team owner）。 */
  readonly reviewFileChange?: ReviewPanelReviewFileChange;
  readonly revision: number;
  readonly sessionId: string | null;
  readonly token: string | null;
}

/** 提交一条审查决定的实现（共享会话的 `operate` 权限走 shared 端点）。 */
export type ReviewPanelReviewFileChange = (
  token: string,
  sessionId: string,
  input: {
    decision: SessionFileReviewDecision;
    filePath: string;
    forceConflicts?: boolean;
    requestId: string;
    sourceSessionId?: string;
  },
) => Promise<unknown>;

export interface UseReviewPanelFileActionsResult {
  readonly acceptAll: () => void;
  readonly acceptGroup: (group: ReviewPanelFileGroup) => void;
  readonly bulkPending: SessionFileReviewDecision | null;
  readonly busy: boolean;
  readonly dismissFeedback: () => void;
  readonly feedback: ReviewPanelMutationFeedback | null;
  /** 该文件是否已有审查请求在途。 */
  readonly isGroupPending: (group: ReviewPanelFileGroup) => boolean;
  /** 在途的是哪一种决定（供 diff 浮条区分「保留中…」与「撤销中…」）。 */
  readonly getGroupPendingDecision: (file: string) => SessionFileReviewDecision | null;
  readonly rejectAll: () => void;
  readonly rejectGroup: (group: ReviewPanelFileGroup) => void;
  readonly retryWithForce: (feedback: ReviewPanelMutationFeedback) => void;
}

interface MutationFailure {
  readonly error: unknown;
  readonly kind: ReviewPanelMutationFailureKind;
  readonly message: string;
}

type MutationOutcome =
  { readonly ok: true } | { readonly ok: false; readonly failure: MutationFailure };

interface BatchOutcome {
  readonly failure: MutationFailure | null;
  /** 本次成功提交的**记录数**（用于定位失败的那一条）。 */
  readonly processed: number;
}

const MISSING_CONTEXT_MESSAGE = '会话上下文缺失，无法提交审查决定。';

function formatDecisionLabel(decision: SessionFileReviewDecision): string {
  return decision === 'accepted' ? '接受' : '拒绝';
}

function toMutationFailure(error: unknown, fallback: string): MutationFailure {
  return {
    error,
    kind: isReviewPanelConflictError(error) ? 'conflict' : 'error',
    message: getReviewPanelActionErrorMessage(error, fallback),
  };
}

function buildFeedback(
  failure: MutationFailure,
  target: ReviewPanelReviewTarget,
  decision: SessionFileReviewDecision,
  extra: { readonly groupFile?: string; readonly processedCount?: number } = {},
): ReviewPanelMutationFeedback {
  return {
    conflicts: failure.kind === 'conflict' ? readReviewPanelConflictDetails(failure.error) : null,
    decision,
    kind: failure.kind,
    message: failure.message,
    target,
    ...(extra.groupFile === undefined ? {} : { groupFile: extra.groupFile }),
    ...(extra.processedCount === undefined ? {} : { processedCount: extra.processedCount }),
  };
}

function confirmRejectFile(group: ReviewPanelFileGroup): Promise<boolean> {
  return confirmAction({
    title: '拒绝文件变更',
    description: '该文件会被回滚到本次会话开始前的内容（新增文件将被删除），此操作不可撤销。',
    detail:
      group.editCount > 1
        ? `${group.file}（本次会话里被修改了 ${group.editCount} 次）`
        : group.file,
    confirmLabel: '拒绝并回滚',
    tone: 'danger',
  });
}

function confirmRejectAll(count: number): Promise<boolean> {
  return confirmAction({
    title: '拒绝全部变更',
    description: `当前范围内的 ${count} 个文件会被回滚到本次会话开始前的内容（新增文件将被删除），此操作不可撤销。`,
    confirmLabel: '拒绝并回滚',
    tone: 'danger',
  });
}

/**
 * 提交文件审查决定的统一包装：try → catch 归一为失败态 → finally 清 pending key。
 *
 * 必须留在模块级：React Compiler 1.0.0 不支持 `try/catch` 的 finally 子句，也不支持 try 内
 * 的值块（`...(cond ? … : {})`、模板串）。语义逐字照搬。
 */
async function runReviewDecisionOnce<T>(ctx: {
  onError: (error: unknown) => T;
  onFinally: () => void;
  run: () => Promise<T>;
}): Promise<T> {
  try {
    return await ctx.run();
  } catch (error) {
    return ctx.onError(error);
  } finally {
    ctx.onFinally();
  }
}

export function useReviewPanelFileActions({
  gatewayUrl,
  groups,
  onRefetch,
  reviewFileChange,
  revision,
  sessionId,
  token,
}: UseReviewPanelFileActionsInput): UseReviewPanelFileActionsResult {
  /**
   * 按**文件**记录在途决定。
   *
   * 存决定类型而不只是「处理中」，是为了让 diff 浮条能说清正在提交哪一种：
   * 两个按钮分别对应接受与回滚，只显示一个中性的「处理中」会让用户不确定
   * 刚才点的是哪一个，而「撤销」是不可逆的文件写盘。
   */
  const [pendingDecisions, setPendingDecisions] = useState<
    Record<string, SessionFileReviewDecision>
  >({});
  const [bulkPending, setBulkPending] = useState<SessionFileReviewDecision | null>(null);
  const [feedback, setFeedback] = useState<ReviewPanelMutationFeedback | null>(null);

  useEffect(() => {
    setFeedback(null);
  }, [revision]);

  function isGroupPending(group: ReviewPanelFileGroup): boolean {
    return pendingDecisions[group.file] !== undefined;
  }

  function getGroupPendingDecision(file: string): SessionFileReviewDecision | null {
    return pendingDecisions[file] ?? null;
  }

  /** `decision` 传 `null` 表示「这个文件已结算」。 */
  function markPending(file: string, decision: SessionFileReviewDecision | null): void {
    setPendingDecisions((previous) => {
      if (decision !== null) {
        return { ...previous, [file]: decision };
      }
      const next = { ...previous };
      delete next[file];
      return next;
    });
  }

  /**
   * 提交单条记录的决定（不含 pending 管理）。
   *
   * 合并后的卡片一次要提交多条记录，pending 状态由外层按**文件**维护——按记录维护会让
   * 同一个文件在处理过程中同时出现「处理中」和「可点击」两种观感。
   */
  async function submitTarget(
    target: ReviewPanelReviewTarget,
    decision: SessionFileReviewDecision,
    forceConflicts: boolean,
  ): Promise<MutationOutcome> {
    if (!token || !sessionId) {
      return {
        ok: false,
        failure: { error: null, kind: 'error', message: MISSING_CONTEXT_MESSAGE },
      };
    }

    // try/catch/finally 下沉到模块级 `runReviewDecisionOnce`（见其注释）。
    return runReviewDecisionOnce<MutationOutcome>({
      onError: (error) => ({
        ok: false,
        failure: toMutationFailure(error, `提交文件审查决定失败：${target.filePath}`),
      }),
      onFinally: () => undefined,
      run: async () => {
        const submit =
          reviewFileChange ??
          ((submitToken, submitSessionId, submitInput) =>
            createSessionsClient(gatewayUrl).reviewFileChange(
              submitToken,
              submitSessionId,
              submitInput,
            ));
        const sourceSessionId =
          target.sessionId && target.sessionId !== sessionId ? target.sessionId : undefined;
        await submit(token, sessionId, {
          decision,
          filePath: target.filePath,
          requestId: target.requestId,
          ...(forceConflicts ? { forceConflicts: true } : {}),
          ...(sourceSessionId ? { sourceSessionId } : {}),
        });
        return { ok: true } as MutationOutcome;
      },
    });
  }

  /**
   * 逐条提交一组记录，遇到第一个失败即停。
   *
   * 拒绝必须按**时间倒序**提交：每条回滚都要求「磁盘内容 === 该行的 after」，
   * 倒序回滚后磁盘恰好等于前一条的 after，因此能一路回到会话开始前的内容；
   * 正序做则第二条起必然冲突。
   */
  async function submitEntries(
    entries: readonly SessionFileDiffEntry[],
    decision: SessionFileReviewDecision,
    forceConflicts: boolean,
  ): Promise<BatchOutcome> {
    let processed = 0;
    for (const entry of entries) {
      const target = selectReviewPanelReviewTarget(entry);
      if (!target) {
        return {
          failure: {
            error: null,
            kind: 'error',
            message: '该文件变更缺少可提交的请求标识，无法审查。',
          },
          processed,
        };
      }
      const outcome = await submitTarget(target, decision, forceConflicts);
      if (outcome.ok) {
        processed += 1;
        continue;
      }
      return { failure: outcome.failure, processed };
    }
    return { failure: null, processed };
  }

  function resolveGroupEntries(
    group: ReviewPanelFileGroup,
    decision: SessionFileReviewDecision,
  ): readonly SessionFileDiffEntry[] {
    return decision === 'accepted'
      ? selectReviewPanelAcceptEntries(group)
      : selectReviewPanelRejectEntries(group);
  }

  /** 从组里挑出「失败的那一条」作为反馈目标；全不可审查时回退到整组的合并条目。 */
  function resolveFailedTarget(
    group: ReviewPanelFileGroup,
    entries: readonly SessionFileDiffEntry[],
    processed: number,
  ): ReviewPanelReviewTarget | null {
    const failedEntry = entries[processed] ?? entries[0];
    if (failedEntry) {
      const target = selectReviewPanelReviewTarget(failedEntry);
      if (target) {
        return target;
      }
    }
    return selectReviewPanelReviewTarget(group.merged);
  }

  async function runGroup(group: ReviewPanelFileGroup, decision: SessionFileReviewDecision) {
    const entries = resolveGroupEntries(group, decision);
    if (entries.length === 0) {
      toast(`「${group.file}」的变更都已${formatDecisionLabel(decision)}，无需重复提交。`, 'info');
      return;
    }

    markPending(group.file, decision);
    const result = await submitEntries(entries, decision, false);
    markPending(group.file, null);

    if (!result.failure) {
      setFeedback(null);
      toast(
        `已${formatDecisionLabel(decision)}：${group.file}${
          entries.length > 1 ? `（${entries.length} 次修改）` : ''
        }`,
        'success',
      );
      onRefetch();
      return;
    }

    const failedTarget = resolveFailedTarget(group, entries, result.processed);
    if (!failedTarget) {
      toast(`审查失败：${group.file}`, 'error');
      return;
    }
    setFeedback(buildFeedback(result.failure, failedTarget, decision, { groupFile: group.file }));
    toast(
      result.failure.kind === 'conflict'
        ? `检测到工作区冲突：${group.file}`
        : `审查失败：${group.file}`,
      result.failure.kind === 'conflict' ? 'warning' : 'error',
    );
  }

  async function runBulk(decision: SessionFileReviewDecision): Promise<void> {
    const pendingGroups = selectReviewPanelPendingGroups(groups);
    const planned = pendingGroups
      .map((group) => ({ entries: resolveGroupEntries(group, decision), group }))
      .filter((item) => item.entries.length > 0);

    if (planned.length === 0) {
      toast('当前范围内没有待审查的文件变更。', 'info');
      return;
    }
    if (decision === 'rejected' && !(await confirmRejectAll(planned.length))) {
      return;
    }

    setBulkPending(decision);
    setFeedback(null);
    const label = formatDecisionLabel(decision);
    let processedCount = 0;
    let failedTarget: ReviewPanelReviewTarget | null = null;
    let failedGroupFile: string | undefined;
    let failure: MutationFailure | null = null;

    for (const item of planned) {
      const result = await submitEntries(item.entries, decision, false);
      processedCount += result.processed > 0 ? 1 : 0;
      if (result.failure) {
        failedTarget = resolveFailedTarget(item.group, item.entries, result.processed);
        failedGroupFile = item.group.file;
        failure = result.failure;
        break;
      }
    }

    setBulkPending(null);

    if (processedCount > 0) {
      onRefetch();
    }

    if (!failure || !failedTarget) {
      toast(`已${label} ${processedCount} 个文件的变更。`, 'success');
      return;
    }

    setFeedback(
      buildFeedback(failure, failedTarget, decision, {
        groupFile: failedGroupFile,
        processedCount,
      }),
    );
    toast(
      `批量${label}在处理 ${processedCount} 个文件后中止：${failedTarget.filePath}`,
      failure.kind === 'conflict' ? 'warning' : 'error',
    );
  }

  /**
   * 强制覆盖重试。
   *
   * 必须重跑**整个文件的剩余记录**，而不是只重试失败那一条：合并后的卡片代表一个文件，
   * 只补一条会让其余记录静默停在待审查，而用户已经看到「强制覆盖成功」的提示。
   * 已成功的记录会随重试再提交一次，服务端对同一 `(requestId, filePath)` 的决定是幂等的
   * （相同 decision 直接回既有结果），因此不会重复回滚文件。
   */
  async function runForcedRetry(entry: ReviewPanelMutationFeedback): Promise<void> {
    if (!token || !sessionId) {
      setFeedback({ ...entry, kind: 'error', message: MISSING_CONTEXT_MESSAGE });
      return;
    }

    const group = entry.groupFile
      ? groups.find((item) => item.file === entry.groupFile)
      : undefined;
    const pendingKey = entry.groupFile ?? entry.target.filePath;
    markPending(pendingKey, entry.decision);

    let failure: MutationFailure | null = null;
    let processed = 0;
    if (group) {
      const result = await submitEntries(
        resolveGroupEntries(group, entry.decision),
        entry.decision,
        true,
      );
      failure = result.failure;
      processed = result.processed;
    } else {
      const outcome = await submitTarget(entry.target, entry.decision, true);
      if (!outcome.ok) {
        failure = outcome.failure;
      } else {
        processed = 1;
      }
    }

    markPending(pendingKey, null);

    if (!failure) {
      // 强制覆盖成功必须当场清掉冲突反馈：revision 未必变化（同一轮里重试），
      // 残留的冲突条会让用户以为还没成功。
      setFeedback(null);
      toast(
        `已强制覆盖并${formatDecisionLabel(entry.decision)}：${entry.target.filePath}`,
        'success',
      );
      onRefetch();
      return;
    }

    const retryTarget =
      group === undefined
        ? entry.target
        : (resolveFailedTarget(group, resolveGroupEntries(group, entry.decision), processed) ??
          entry.target);
    setFeedback(
      buildFeedback(failure, retryTarget, entry.decision, {
        ...(entry.groupFile === undefined ? {} : { groupFile: entry.groupFile }),
        ...(entry.processedCount === undefined ? {} : { processedCount: entry.processedCount }),
      }),
    );
    toast(`强制覆盖失败：${entry.target.filePath}`, 'error');
  }

  return {
    acceptAll: () => {
      void runBulk('accepted');
    },
    acceptGroup: (group) => {
      void runGroup(group, 'accepted');
    },
    bulkPending,
    busy: bulkPending !== null || Object.keys(pendingDecisions).length > 0,
    dismissFeedback: () => {
      setFeedback(null);
    },
    feedback,
    getGroupPendingDecision,
    isGroupPending,
    rejectAll: () => {
      void runBulk('rejected');
    },
    rejectGroup: (group) => {
      void (async () => {
        if (!(await confirmRejectFile(group))) {
          return;
        }
        await runGroup(group, 'rejected');
      })();
    },
    retryWithForce: (entry) => {
      void runForcedRetry(entry);
    },
  };
}
