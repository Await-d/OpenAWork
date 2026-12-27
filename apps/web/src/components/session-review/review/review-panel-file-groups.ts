import { summarizeSnapshotDiff } from '@openAwork/shared-ui';
import type { SessionFileDiffEntry, SessionFileReviewDecision } from '@openAwork/web-client';
import { formatGuaranteeLevel, isReviewPanelManualRevert } from './review-panel-model.js';

/**
 * 审查面板的「文件级」条目。
 *
 * 网关的 `session_file_diffs` 主键是 `(session_id, request_id, file_path)`——同一文件
 * 在一轮会话里被改 5 次就会落 5 行。审查者面对的是「这个文件最后变成什么样」，
 * 而不是「第 3 次改了什么」，逐行铺开会让列表变成同一文件名的重复堆叠。
 * 因此列表按 `file` 聚合，一个文件一行，diff 呈现「最初 → 最终」的整体变化。
 */
export interface ReviewPanelFileGroup {
  /** 真实修改次数（不含回滚记录）；用于卡片上的「N 次修改」。 */
  readonly editCount: number;
  /** 组内出现的记录来源；仅描述记录来源，不表示最终 diff 块的归属。 */
  readonly sourceKinds: readonly NonNullable<SessionFileDiffEntry['sourceKind']>[];
  /** 该文件的全部记录，按时间升序（最早在前）。 */
  readonly entries: readonly SessionFileDiffEntry[];
  /** 合并键：文件路径。 */
  readonly file: string;
  /**
   * 合并后的展示条目：`before` 取最早一条、`after` 取最新一条。
   *
   * 这样构造是刻意的——每行记录的 `after` 就是「这次写入后的磁盘内容」，
   * 所以最后一条的 `after` 恒等于文件当前内容（包括用户做过块级回滚之后）。
   * 用「最早 before → 最新 after」重算，得到的正是文件级整体变化。
   */
  readonly merged: SessionFileDiffEntry;
  /** 可提交审查决定的记录（排除回滚记录与缺 `requestId` 的行），按时间升序。 */
  readonly reviewableEntries: readonly SessionFileDiffEntry[];
}

/**
 * 把同一文件的多次修改折叠成一条。
 *
 * 输入顺序即输出顺序：网关按 `created_at DESC` 下发，最新的文件排在最前，
 * 聚合后仍然保持这个次序（用户刚改过的文件在最上面）。
 */
export function groupReviewPanelFiles(
  files: readonly SessionFileDiffEntry[],
): readonly ReviewPanelFileGroup[] {
  const order: string[] = [];
  const buckets = new Map<string, SessionFileDiffEntry[]>();

  for (const file of files) {
    const bucket = buckets.get(file.file);
    if (bucket) {
      bucket.push(file);
      continue;
    }
    buckets.set(file.file, [file]);
    order.push(file.file);
  }

  return order.map((file) => buildReviewPanelFileGroup(file, buckets.get(file) ?? []));
}

function buildReviewPanelFileGroup(
  file: string,
  newestFirst: readonly SessionFileDiffEntry[],
): ReviewPanelFileGroup {
  const chronological = [...newestFirst].reverse();
  const earliest = chronological[0];
  const latest = chronological.at(-1);
  const before = earliest?.before ?? '';
  const after = latest?.after ?? '';
  const summary = summarizeSnapshotDiff(before, after);
  const reviewableEntries = chronological.filter(isReviewPanelReviewableEntry);

  const sourceKinds = [
    ...new Set(chronological.flatMap((entry) => (entry.sourceKind ? [entry.sourceKind] : []))),
  ].sort();

  return {
    editCount: chronological.filter((entry) => !isReviewPanelManualRevert(entry)).length,
    entries: chronological,
    sourceKinds,
    file,
    merged: {
      ...(latest ?? earliest ?? {}),
      file,
      before,
      after,
      additions: summary.added,
      deletions: summary.removed,
      status: resolveMergedStatus(before, after),
      reviewStatus: resolveGroupReviewStatus(reviewableEntries),
      // 保证等级取组内**最弱**：一行是 weak 就整体按 weak 算（安全侧）。
      // 沿用最新一条会把「早期弱保证 + 后期强保证」报成强保证，而旧那条变更仍在文件里。
      guaranteeLevel: resolveWeakestEntryGuarantee(chronological),
      revertRequestId: null,
    },
    reviewableEntries,
  };
}

function resolveWeakestEntryGuarantee(
  entries: readonly SessionFileDiffEntry[],
): SessionFileDiffEntry['guaranteeLevel'] {
  const levels = entries.map((entry) => entry.guaranteeLevel);
  if (levels.includes('weak')) {
    return 'weak';
  }
  if (levels.includes('medium')) {
    return 'medium';
  }
  if (levels.includes('strong')) {
    return 'strong';
  }
  return undefined;
}

function isReviewPanelReviewableEntry(file: SessionFileDiffEntry): boolean {
  // manual_revert 记录的是用户自己的回滚，再次审查会反向重放为 Agent 变更。
  return Boolean(file.requestId) && !isReviewPanelManualRevert(file);
}

/**
 * 合并后的文件状态按「最初有没有 → 最后有没有」判定，不沿用最后一条记录的 `status`。
 *
 * 最后一条可能是回滚记录（`status` 记的是「回滚这一步」的形态），
 * 而卡片上要回答的是「这个文件相对会话开始时怎么了」。
 */
function resolveMergedStatus(
  before: string,
  after: string,
): 'added' | 'deleted' | 'modified' | undefined {
  if (after.length === 0) {
    return 'deleted';
  }
  if (before.length === 0) {
    return 'added';
  }
  return 'modified';
}

/**
 * 整组审查状态的展示口径：所有可审查记录一致才给出徽章。
 *
 * 混合状态（部分接受、部分拒绝）不显示任何单一徽章——那会让用户以为整组都是
 * 那个结论。此时「是否还有待审查」由 `hasPendingReviewPanelFileGroup` 单独回答，
 * 两个问题不能合并成一个返回值。
 */
function resolveGroupReviewStatus(
  entries: readonly SessionFileDiffEntry[],
): SessionFileReviewDecision | undefined {
  if (entries.length === 0) {
    return undefined;
  }
  const first = entries[0]?.reviewStatus;
  if (!first) {
    return undefined;
  }
  return entries.every((entry) => entry.reviewStatus === first) ? first : undefined;
}

/** 该文件是否还有未提交审查决定的记录。 */
export function hasPendingReviewPanelFileGroup(group: ReviewPanelFileGroup): boolean {
  return group.reviewableEntries.some((entry) => !entry.reviewStatus);
}

/** 该文件是否还能作为审查目标（存在可审查记录）。 */
export function isReviewPanelFileGroupActionable(group: ReviewPanelFileGroup): boolean {
  return hasPendingReviewPanelFileGroup(group);
}

/** 当前范围内仍待审查的文件组。 */
export function selectReviewPanelPendingGroups(
  groups: readonly ReviewPanelFileGroup[],
): readonly ReviewPanelFileGroup[] {
  return groups.filter(isReviewPanelFileGroupActionable);
}

/**
 * 拒绝该文件时要逐条回滚的记录，按时间**倒序**。
 *
 * 每条回滚都要求「磁盘内容 === 该行的 after」，而倒序回滚后磁盘恰好等于前一条的
 * `after`，因此整组可以一路回滚到最初内容而不触发冲突判定。正序做则第二条起必然
 * 冲突（磁盘已经是最后一次修改后的内容）。
 */
export function selectReviewPanelRejectEntries(
  group: ReviewPanelFileGroup,
): readonly SessionFileDiffEntry[] {
  return [...group.reviewableEntries]
    .reverse()
    .filter((entry) => entry.reviewStatus !== 'rejected');
}

/** 接受该文件时要标记的记录（已接受的不重复提交）。 */
export function selectReviewPanelAcceptEntries(
  group: ReviewPanelFileGroup,
): readonly SessionFileDiffEntry[] {
  return group.reviewableEntries.filter((entry) => entry.reviewStatus !== 'accepted');
}

/** 文件级「保留 / 撤销」的可用性与说明文案。 */
export interface ReviewPanelGroupActionState {
  readonly acceptDisabled: boolean;
  readonly acceptTitle: string | undefined;
  readonly rejectDisabled: boolean;
  readonly rejectTitle: string | undefined;
}

/**
 * 文件卡片的可操作性口径。
 *
 * 合并后的卡片对应多条审查记录，按钮是否可用取决于「还有没有未提交决定的那一条」，
 * 而不是某一条的 `reviewStatus`——后者会把「已接受 3 条、还剩 1 条待审查」的文件
 * 显示成完全可操作或完全不可操作，两种都错。
 *
 * **这份判定必须只有一处**：文件列表行与 diff 浮条共用，各自写一份必然漂移
 * （典型表现是浮条上「保留」可点、列表里同一个文件却是灰的）。
 */
export function resolveReviewPanelGroupActionState(
  group: ReviewPanelFileGroup,
): ReviewPanelGroupActionState {
  const hasReviewable = group.reviewableEntries.length > 0;
  const acceptDisabled = selectReviewPanelAcceptEntries(group).length === 0;
  const rejectDisabled = selectReviewPanelRejectEntries(group).length === 0;
  const blockedReason = hasReviewable ? undefined : '该文件的变更已回滚，没有可提交审查决定的记录';

  return {
    acceptDisabled,
    acceptTitle:
      blockedReason ??
      (acceptDisabled ? '该文件的全部变更都已接受' : `接受 ${group.file} 的全部变更`),
    rejectDisabled,
    rejectTitle:
      blockedReason ??
      (rejectDisabled
        ? '该文件的全部变更都已拒绝'
        : `拒绝 ${group.file} 并回滚到本次会话开始前的内容`),
  };
}

/**
 * 状态栏文案用的合并统计。
 *
 * 增删行数取各组重算后的结果，而不是各条记录的 `additions` 求和——后者会把同一行
 * 被改两次记成两次改动，数字比 diff 里看到的还大。
 */
export function summarizeReviewPanelGroups(groups: readonly ReviewPanelFileGroup[]): {
  readonly additions: number;
  readonly deletions: number;
  readonly files: number;
} {
  return groups.reduce(
    (summary, group) => ({
      additions: summary.additions + group.merged.additions,
      deletions: summary.deletions + group.merged.deletions,
      files: summary.files + 1,
    }),
    { additions: 0, deletions: 0, files: 0 },
  );
}

/**
 * 状态栏文案（`N 文件 · +A / -D · 保证等级`）。
 *
 * 与 `formatReviewPanelStatus` 的差别只在统计口径：这里数的是**文件**，
 * 增删行数也来自合并后的重算结果，与左侧列表里看到的数字逐字一致。
 */
export function formatReviewPanelGroupStatus(groups: readonly ReviewPanelFileGroup[]): string {
  const summary = summarizeReviewPanelGroups(groups);
  const guarantee = resolveWeakestGuarantee(groups);
  return `${summary.files} 文件 · +${summary.additions} / -${summary.deletions} · ${formatGuaranteeLevel(guarantee)}`;
}

function resolveWeakestGuarantee(groups: readonly ReviewPanelFileGroup[]): string | undefined {
  const levels = groups.map((group) => group.merged.guaranteeLevel);
  if (levels.includes('weak')) {
    return 'weak';
  }
  if (levels.includes('medium')) {
    return 'medium';
  }
  if (levels.includes('strong')) {
    return 'strong';
  }
  return undefined;
}
