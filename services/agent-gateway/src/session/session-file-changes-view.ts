import { z } from 'zod';
import type { SessionFileChangesProjection } from './session-file-changes-projection.js';
import type { listSessionFileDiffs } from './session-file-diff-store.js';
import type {
  SessionFileReviewDecision,
  SessionFileReviewDecisionRecord,
} from './session-file-review-decision-store.js';

function booleanQuerySchema() {
  return z
    .preprocess((value) => {
      if (value === undefined) return undefined;
      if (typeof value === 'boolean') return value;
      if (typeof value === 'string') {
        const normalized = value.trim().toLowerCase();
        if (normalized === 'true' || normalized === '1') return true;
        if (normalized === 'false' || normalized === '0' || normalized === '') return false;
      }
      return value;
    }, z.boolean().optional())
    .default(false);
}

export const fileChangesQuerySchema = z.object({
  includeDescendants: booleanQuerySchema(),
  includeText: booleanQuerySchema(),
});

export function toPublicFileDiff(
  diff: ReturnType<typeof listSessionFileDiffs>[number] & { sessionId?: string },
  includeText: boolean,
) {
  return includeText
    ? diff
    : {
        file: diff.file,
        additions: diff.additions,
        deletions: diff.deletions,
        ...(diff.status ? { status: diff.status } : {}),
        ...(diff.clientRequestId ? { clientRequestId: diff.clientRequestId } : {}),
        ...(diff.requestId ? { requestId: diff.requestId } : {}),
        ...(diff.toolName ? { toolName: diff.toolName } : {}),
        ...(diff.toolCallId ? { toolCallId: diff.toolCallId } : {}),
        ...(diff.sourceKind ? { sourceKind: diff.sourceKind } : {}),
        ...(diff.guaranteeLevel ? { guaranteeLevel: diff.guaranteeLevel } : {}),
        ...(diff.sessionId ? { sessionId: diff.sessionId } : {}),
      };
}

function buildReviewDecisionKey(input: {
  filePath: string;
  requestId: string;
  sessionId?: string | null;
}): string {
  return input.sessionId
    ? `${input.sessionId}\u0000${input.requestId}\u0000${input.filePath}`
    : `${input.requestId}\u0000${input.filePath}`;
}

export function buildReviewDecisionIndex(
  decisions: SessionFileReviewDecisionRecord[],
): Map<string, SessionFileReviewDecisionRecord> {
  const index = new Map<string, SessionFileReviewDecisionRecord>();
  for (const decision of decisions) {
    // 单会话路径的 diff 不带 sessionId，用两段键兼容；团队合并视图的 diff 带
    // sessionId，必须用三段键隔离，避免两个子会话恰好复用同一 requestId + 文件
    // 时互相覆盖审查状态。
    index.set(buildReviewDecisionKey(decision), decision);
    index.set(
      buildReviewDecisionKey({
        filePath: decision.filePath,
        requestId: decision.requestId,
        sessionId: null,
      }),
      decision,
    );
  }
  return index;
}

export function withFileReview<T extends { file: string; requestId?: string; sessionId?: string }>(
  diff: T,
  index: Map<string, SessionFileReviewDecisionRecord>,
): T & { reviewStatus?: SessionFileReviewDecision; revertRequestId?: string | null } {
  const review = diff.requestId
    ? index.get(
        buildReviewDecisionKey({
          filePath: diff.file,
          requestId: diff.requestId,
          sessionId: diff.sessionId,
        }),
      )
    : undefined;
  if (!review) {
    return diff;
  }
  return {
    ...diff,
    reviewStatus: review.decision,
    revertRequestId: review.revertRequestId,
  };
}

export function buildFileChangesSummaryWithReview(
  summary: SessionFileChangesProjection['summary'],
  decisions: SessionFileReviewDecisionRecord[],
) {
  if (decisions.length === 0) {
    return summary;
  }
  return {
    ...summary,
    acceptedCount: decisions.filter((decision) => decision.decision === 'accepted').length,
    rejectedCount: decisions.filter((decision) => decision.decision === 'rejected').length,
  };
}

export function toPublicSnapshot(input: {
  includeText: boolean;
  snapshot: {
    clientRequestId?: string;
    createdAt: string;
    files?: Array<ReturnType<typeof listSessionFileDiffs>[number] & { sessionId?: string }>;
    scopeKind: 'request' | 'backup' | 'scope' | 'unknown';
    sessionId?: string;
    snapshotRef: string;
    summary: {
      additions: number;
      deletions: number;
      files: number;
      guaranteeLevel?: 'strong' | 'medium' | 'weak';
      sourceKinds?: Array<
        | 'structured_tool_diff'
        | 'session_snapshot'
        | 'restore_replay'
        | 'workspace_reconcile'
        | 'manual_revert'
      >;
    };
  };
}) {
  return input.includeText
    ? input.snapshot
    : {
        snapshotRef: input.snapshot.snapshotRef,
        clientRequestId: input.snapshot.clientRequestId,
        scopeKind: input.snapshot.scopeKind,
        ...(input.snapshot.sessionId ? { sessionId: input.snapshot.sessionId } : {}),
        summary: {
          files: input.snapshot.summary.files,
          additions: input.snapshot.summary.additions,
          deletions: input.snapshot.summary.deletions,
          ...(input.snapshot.summary.guaranteeLevel
            ? { guaranteeLevel: input.snapshot.summary.guaranteeLevel }
            : {}),
          ...(input.snapshot.summary.sourceKinds
            ? { sourceKinds: input.snapshot.summary.sourceKinds }
            : {}),
        },
        createdAt: input.snapshot.createdAt,
      };
}
