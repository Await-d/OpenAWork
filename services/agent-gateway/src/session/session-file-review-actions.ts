/**
 * 文件审查决定的落地实现（接受 / 拒绝 + 块级回滚）。
 *
 * owner 路由（`/sessions/:sessionId/file-changes/*`）与共享会话写路由
 * （`/sessions/shared-with-me/:sessionId/file-changes/*`）共用这一份实现：内容门、
 * 路径安全、写入前备份、失败回滚与幂等收敛只能有一份，否则两条入口会在安全判定上分叉。
 *
 * 调用方负责鉴权与归属校验（owner 走会话所有权，共享走 `operate` 权限），并把数据
 * 归属用户（`userId`，共享场景下是会话 owner）传进来——所有读写都按该用户落库。
 */

import { z } from 'zod';
import type { FileBackupRef, FileDiffContent } from '@openAwork/shared';
import { ApiError } from '../infra/error-response.js';
import { WORKSPACE_ROOT } from '../infra/db.js';
import { logGatewayError } from '../infra/gateway-logger.js';
import { isSamePath } from '../workspace/workspace-paths.js';
import { buildFileDiff } from '../tools/file-diff-format.js';
import { getAnyInFlightStreamRequestForSession } from '../routes/stream-cancellation.js';
import { toPublicFileDiff } from './session-file-changes-view.js';
import { getSessionFileDiffDetails, persistSessionFileDiffs } from './session-file-diff-store.js';
import {
  getReviewDecision,
  upsertReviewDecision,
  type SessionFileReviewDecisionRecord,
} from './session-file-review-decision-store.js';
import { hasFreshSessionRuntimeThread } from './session-runtime-thread-store.js';
import { SESSION_ROUTE_ERROR_MESSAGES } from './session-route-error-messages.js';
import { persistSessionSnapshot } from './session-snapshot-store.js';
import { publishSessionReviewChanged } from './session-review-events-bus.js';
import {
  extractSessionWorkingDirectory,
  parseSessionMetadataJson,
} from './session-workspace-metadata.js';
import {
  applyFileWriteOperation,
  buildFileContentRevertClientRequestId,
  buildFileRevertClientRequestId,
  buildWorkspaceReviewSummary,
  isRealPathWithinWorkspaceRoot,
  readWorkspaceContentForPreview,
  resolveWorkspaceWritePath,
  rollbackRevertFileWrite,
  toWorkspaceRelativeCandidate,
} from './session-file-write-support.js';

export const fileChangeReviewSchema = z
  .object({
    decision: z.enum(['accepted', 'rejected']),
    filePath: z.string().min(1),
    forceConflicts: z.boolean().optional().default(false),
    requestId: z.string().min(1),
    /** 团队合并文件变更：实际产生该变更的后代会话 id（可选，缺省即当前会话）。 */
    sourceSessionId: z.string().min(1).optional(),
  })
  .strict();

export const fileChangeContentRevertSchema = z
  .object({
    // 仅用于审计（前端记录本次命中了哪些变更块），服务端不解释它。
    blockIds: z.array(z.string().min(1)).max(200).optional(),
    filePath: z.string().min(1),
    // 目标内容：客户端把选中的变更块换回 before 版本后的全文。
    nextContent: z.string().max(16 * 1024 * 1024),
    // 该文件当前最新一条 diff 记录的 request id，用于定位 workspace root 与归属。
    requestId: z.string().min(1),
    /** 团队合并文件变更：实际产生该变更的后代会话 id（可选，缺省即当前会话）。 */
    sourceSessionId: z.string().min(1).optional(),
  })
  .strict();

export type FileChangeReviewBody = z.infer<typeof fileChangeReviewSchema>;
export type FileChangeContentRevertBody = z.infer<typeof fileChangeContentRevertSchema>;

export interface FileReviewSessionRow {
  id: string;
  metadata_json: string;
  state_status: string;
}

/** 请求工作流步骤的结构子集（`startRequestWorkflow` 的 step 直接可用）。 */
export interface FileReviewWorkflowStep {
  fail(message?: string, fields?: Record<string, string | number | boolean>): void;
  succeed(message?: string, fields?: Record<string, string | number | boolean>): void;
}

export interface FileReviewActionOutcome {
  body: unknown;
  status: number;
}

export async function applySessionFileReviewDecision(input: {
  body: FileChangeReviewBody;
  /** 广播刷新事件使用的会话 id（团队合并视图下为根会话，便于团队页监听）。 */
  eventSessionId?: string;
  session: FileReviewSessionRow;
  sessionId: string;
  step: FileReviewWorkflowStep;
  userId: string;
}): Promise<FileReviewActionOutcome> {
  const { body, eventSessionId, session, sessionId, step, userId } = input;

  const details = await getSessionFileDiffDetails({
    sessionId,
    userId,
    requestId: body.requestId,
    filePath: body.filePath,
  });
  if (!details) {
    step.fail('diff row not found');
    throw ApiError.badRequest(SESSION_ROUTE_ERROR_MESSAGES.fileReviewDiffNotFound);
  }

  const existingDecision = getReviewDecision({
    sessionId,
    userId,
    requestId: body.requestId,
    filePath: body.filePath,
  });
  if (
    existingDecision &&
    existingDecision.decision === body.decision &&
    (body.decision === 'accepted' || existingDecision.revertRequestId !== null)
  ) {
    // Idempotent replay of the same review action: converge on the existing
    // decision/revert row instead of re-running the mutation.
    step.succeed(undefined, {
      decision: existingDecision.decision,
      filePath: existingDecision.filePath,
      reverted: existingDecision.revertRequestId !== null,
      idempotent: true,
    });
    return {
      status: 200,
      body: {
        decision: {
          requestId: existingDecision.requestId,
          filePath: existingDecision.filePath,
          decision: existingDecision.decision,
          createdAt: existingDecision.createdAt,
        },
        revertClientRequestId: existingDecision.revertRequestId,
      },
    };
  }

  let revertClientRequestId: string | null = null;
  let revertDiffForSnapshot: FileDiffContent | null = null;
  let revertWorkspaceRoot: string | null = null;
  let rollbackContext: {
    backupBeforeRef?: FileBackupRef;
    clientRequestId: string;
    currentContent: string;
    currentExists: boolean;
    deleteFile: boolean;
    safePath: string;
  } | null = null;
  let decisionPersisted = false;

  if (body.decision === 'rejected') {
    if (details.diff.guaranteeLevel === 'weak') {
      step.fail('weak guarantee level');
      throw ApiError.badRequest(SESSION_ROUTE_ERROR_MESSAGES.fileReviewWeakGuarantee);
    }

    const isAdded = details.diff.status === 'added';
    if (!isAdded && (details.beforeBackupId === null || details.beforeBackupContent === null)) {
      step.fail('before content unavailable');
      throw ApiError.badRequest(SESSION_ROUTE_ERROR_MESSAGES.fileReviewBeforeUnavailable);
    }

    // C3(a): the revert mutates on-disk state, so never race an in-flight
    // agent turn. Uses the codebase's authoritative run signals (persisted
    // state_status + in-flight stream + fresh runtime thread), not a new one.
    if (
      session.state_status !== 'idle' ||
      getAnyInFlightStreamRequestForSession({ sessionId, userId }) ||
      hasFreshSessionRuntimeThread({ sessionId, userId })
    ) {
      step.fail('session busy');
      throw ApiError.conflict(SESSION_ROUTE_ERROR_MESSAGES.fileReviewSessionBusy);
    }

    const currentSessionRoot =
      extractSessionWorkingDirectory(parseSessionMetadataJson(session.metadata_json)) ??
      WORKSPACE_ROOT;
    // C2: a diff row is bound to the workspace root it was written under.
    // Refuse a revert after a workspace warp instead of resolving the stored
    // relative path against the NEW root. Legacy rows (NULL) fall back to the
    // content-based conflict check below.
    if (details.workspaceRoot && !isSamePath(details.workspaceRoot, currentSessionRoot)) {
      step.fail('workspace root mismatch');
      throw ApiError.badRequest(SESSION_ROUTE_ERROR_MESSAGES.fileReviewWorkspaceMismatch);
    }
    const workspaceRoot = details.workspaceRoot ?? currentSessionRoot;
    // Bind the revert's diff row to the root just resolved, not to whatever
    // metadata says at persist time (a workspace PATCH could race in between).
    revertWorkspaceRoot = workspaceRoot;

    const current = await readWorkspaceContentForPreview({
      filePath: body.filePath,
      workspaceRoot,
    });
    if (!current.validPath || !current.safePath) {
      step.fail('unsafe path');
      throw ApiError.badRequest(SESSION_ROUTE_ERROR_MESSAGES.fileReviewUnsafePath);
    }
    // L1: a symlink that lives inside the root can still redirect the write
    // outside it — realpath the target (or its deepest existing ancestor).
    if (
      !(await isRealPathWithinWorkspaceRoot({
        safePath: current.safePath,
        workspaceRoot,
      }))
    ) {
      step.fail('symlink escapes workspace root');
      throw ApiError.badRequest(SESSION_ROUTE_ERROR_MESSAGES.fileReviewUnsafePath);
    }

    const deleteFile = isAdded;
    const targetContent = isAdded ? '' : (details.beforeBackupContent ?? '');
    const previewDiff = buildFileDiff({
      file: body.filePath,
      before: current.content,
      after: targetContent,
    });
    // C1: conflict is purely content-based — current on-disk content vs the
    // diff row's expected `after`. An unavailable `after` counts as a conflict
    // so a stale row can never silently overwrite newer work (and this works
    // with no git at all).
    const expectedAfterAvailable =
      details.afterBackupId !== null && details.afterBackupContent !== null;
    const hasContentConflict = !expectedAfterAvailable || current.content !== details.diff.after;
    const gitReview = await buildWorkspaceReviewSummary({
      workspaceRoot,
      filePaths: [body.filePath],
    });
    // `workspaceReview.available` / `dirtyCount` stay informational git data;
    // the conflict list shown here is the content gate's own output.
    const workspaceReview = hasContentConflict
      ? {
          ...gitReview,
          conflicts: [
            {
              filePath: body.filePath,
              change: {
                path: toWorkspaceRelativeCandidate(workspaceRoot, body.filePath),
                status: 'modified' as const,
              },
            },
          ],
        }
      : gitReview;
    if (hasContentConflict && !body.forceConflicts) {
      step.fail('revert blocked', { hasContentConflict, expectedAfterAvailable });
      return {
        status: 409,
        body: {
          error: SESSION_ROUTE_ERROR_MESSAGES.restoreBlocked,
          validateOnly: true,
          mode: 'file-review',
          target: {
            requestId: body.requestId,
            filePath: body.filePath,
            decision: body.decision,
          },
          validation: {
            canRestore: true,
            currentExists: current.exists,
            validPath: current.validPath,
            beforeContentAvailable: isAdded ? false : details.beforeBackupContent !== null,
          },
          contentConflict: {
            filePath: body.filePath,
            expectedAfterAvailable,
          },
          workspaceReview,
          preview: {
            changed: previewDiff.before !== previewDiff.after,
            currentExists: current.exists,
            validPath: current.validPath,
            diff: toPublicFileDiff(previewDiff, false),
          },
        },
      };
    }

    // C3(b): re-read immediately before writing and abort if it no longer
    // matches what was validated/conflict-checked.
    const recheck = await readWorkspaceContentForPreview({
      filePath: body.filePath,
      workspaceRoot,
    });
    if (
      !recheck.validPath ||
      !recheck.safePath ||
      recheck.exists !== current.exists ||
      recheck.content !== current.content
    ) {
      step.fail('content changed before write');
      throw ApiError.conflict(SESSION_ROUTE_ERROR_MESSAGES.fileReviewContentChanged);
    }

    // L3: recompute the canonical write target immediately before writing.
    // The realpath check above is separated from the write by the git review
    // and this re-read, so a path component swapped for an out-of-root
    // symlink in that window must still be caught (and the write must use the
    // canonical path so check and write cannot diverge).
    const canonicalWritePath = await resolveWorkspaceWritePath({
      safePath: current.safePath,
      workspaceRoot,
    });
    if (!canonicalWritePath) {
      step.fail('symlink escapes workspace root');
      throw ApiError.badRequest(SESSION_ROUTE_ERROR_MESSAGES.fileReviewUnsafePath);
    }

    // M1: deterministic id so a double-submit converges on one diff row (and
    // one decision) instead of appending orphan manual_revert rows. The diff
    // row's request_id equals the client request id so the review decision can
    // join it back (L2).
    const clientRequestId = buildFileRevertClientRequestId({
      sessionId,
      requestId: body.requestId,
      filePath: body.filePath,
    });
    const revertDiff = await applyFileWriteOperation({
      clientRequestId,
      currentContent: current.content,
      currentExists: current.exists,
      deleteFile,
      filePath: body.filePath,
      requestId: clientRequestId,
      safePath: canonicalWritePath,
      sessionId,
      sourceKind: 'manual_revert',
      targetContent,
      toolCallId: 'file-review-revert',
      toolName: 'file_review_revert',
      userId,
      validPath: current.validPath,
    });
    rollbackContext = {
      ...(revertDiff.backupBeforeRef ? { backupBeforeRef: revertDiff.backupBeforeRef } : {}),
      clientRequestId,
      currentContent: current.content,
      currentExists: current.exists,
      deleteFile,
      safePath: canonicalWritePath,
    };
    revertDiffForSnapshot = revertDiff;
    revertClientRequestId = clientRequestId;
  }

  try {
    if (rollbackContext && revertDiffForSnapshot) {
      await persistSessionFileDiffs({
        sessionId,
        userId,
        clientRequestId: rollbackContext.clientRequestId,
        requestId: rollbackContext.clientRequestId,
        toolName: 'file_review_revert',
        toolCallId: 'file-review-revert',
        sourceKind: 'manual_revert',
        guaranteeLevel: 'strong',
        diffs: [revertDiffForSnapshot],
        ...(revertWorkspaceRoot ? { workspaceRoot: revertWorkspaceRoot } : {}),
      });
    }
    upsertReviewDecision({
      sessionId,
      userId,
      requestId: body.requestId,
      filePath: body.filePath,
      decision: body.decision,
      revertRequestId: revertClientRequestId,
    });
    // Decision is durable from here: a read-back failure must NOT roll the
    // revert back, else a replay would falsely report "reverted".
    decisionPersisted = true;
    let decision: SessionFileReviewDecisionRecord | null = null;
    try {
      decision = getReviewDecision({
        sessionId,
        userId,
        requestId: body.requestId,
        filePath: body.filePath,
      });
    } catch (readBackError) {
      logGatewayError(
        '[sessions] 文件评审决策回读失败（决策已持久化，不回滚文件）。',
        readBackError,
      );
    }
    if (!decision) {
      decision = {
        sessionId,
        requestId: body.requestId,
        filePath: body.filePath,
        decision: body.decision,
        revertRequestId: revertClientRequestId,
        createdAt: new Date().toISOString(),
      };
    }

    // M1 ordering: the decision is durable before the display-only snapshot;
    // a snapshot failure therefore never rolls the revert back.
    if (revertClientRequestId && revertDiffForSnapshot) {
      persistSessionSnapshot({
        sessionId,
        userId,
        // M3: non-request scope so the panel's "current" scope does not flip
        // to the revert row after a reject.
        snapshotRef: `scope:${revertClientRequestId}`,
        fileDiffs: [revertDiffForSnapshot],
      });
    }

    step.succeed(undefined, {
      decision: decision.decision,
      filePath: decision.filePath,
      reverted: revertClientRequestId !== null,
    });
    // 跨端广播：owner 的其他窗口与共享协作者即时刷新（不持久化，断线靠轮询兜底）。
    // 团队合并视图按根会话监听，直接打开子会话的面板按子会话监听，两处都要发。
    for (const publishSessionId of new Set([eventSessionId ?? sessionId, sessionId])) {
      publishSessionReviewChanged({
        ownerUserId: userId,
        reason: 'review_decided',
        sessionId: publishSessionId,
      });
    }
    return {
      status: 200,
      body: {
        decision: {
          requestId: decision.requestId,
          filePath: decision.filePath,
          decision: decision.decision,
          createdAt: decision.createdAt,
        },
        revertClientRequestId,
      },
    };
  } catch (error) {
    // M1: a post-write failure must not leave a reverted file without a
    // durable decision — restore from the before-write backup and drop the
    // orphan revert row. Only safe while the decision is not yet persisted.
    if (rollbackContext && !decisionPersisted) {
      try {
        await rollbackRevertFileWrite({
          ...rollbackContext,
          sessionId,
          userId,
        });
      } catch (rollbackError) {
        logGatewayError('[sessions] 撤销失败后的文件回滚未完成。', rollbackError);
      }
    }
    throw error;
  }
}

export async function applySessionFileContentRevert(input: {
  body: FileChangeContentRevertBody;
  /** 广播刷新事件使用的会话 id（团队合并视图下为根会话）。 */
  eventSessionId?: string;
  session: FileReviewSessionRow;
  sessionId: string;
  step: FileReviewWorkflowStep;
  userId: string;
}): Promise<FileReviewActionOutcome> {
  const { body, eventSessionId, session, sessionId, step, userId } = input;

  const details = await getSessionFileDiffDetails({
    sessionId,
    userId,
    requestId: body.requestId,
    filePath: body.filePath,
  });
  if (!details) {
    step.fail('diff row not found');
    throw ApiError.badRequest(SESSION_ROUTE_ERROR_MESSAGES.fileReviewDiffNotFound);
  }

  // 写盘不能与 agent 回合并发（与整文件回滚同一口径）。
  if (
    session.state_status !== 'idle' ||
    getAnyInFlightStreamRequestForSession({ sessionId, userId }) ||
    hasFreshSessionRuntimeThread({ sessionId, userId })
  ) {
    step.fail('session busy');
    throw ApiError.conflict(SESSION_ROUTE_ERROR_MESSAGES.fileReviewSessionBusy);
  }

  const currentSessionRoot =
    extractSessionWorkingDirectory(parseSessionMetadataJson(session.metadata_json)) ??
    WORKSPACE_ROOT;
  // 与整文件回滚一致：diff 行绑定在写入时的工作区根上，换过工作区就拒绝，
  // 而不是拿存下的相对路径去新根下解析。
  if (details.workspaceRoot && !isSamePath(details.workspaceRoot, currentSessionRoot)) {
    step.fail('workspace root mismatch');
    throw ApiError.badRequest(SESSION_ROUTE_ERROR_MESSAGES.fileReviewWorkspaceMismatch);
  }
  const workspaceRoot = details.workspaceRoot ?? currentSessionRoot;

  const current = await readWorkspaceContentForPreview({
    filePath: body.filePath,
    workspaceRoot,
  });
  if (!current.validPath || !current.safePath) {
    step.fail('unsafe path');
    throw ApiError.badRequest(SESSION_ROUTE_ERROR_MESSAGES.fileReviewUnsafePath);
  }
  if (
    !(await isRealPathWithinWorkspaceRoot({
      safePath: current.safePath,
      workspaceRoot,
    }))
  ) {
    step.fail('symlink escapes workspace root');
    throw ApiError.badRequest(SESSION_ROUTE_ERROR_MESSAGES.fileReviewUnsafePath);
  }

  // 内容门：磁盘当前内容必须等于这一行记录的 `after`（= 用户在面板上看到的那一版）。
  // 不一致说明 agent / 编辑器已经改过，此时回滚会覆盖别人的改动。
  const expectedAfterAvailable =
    details.afterBackupId !== null && details.afterBackupContent !== null;
  if (!expectedAfterAvailable || current.content !== details.diff.after) {
    step.fail('content changed');
    throw ApiError.conflict(SESSION_ROUTE_ERROR_MESSAGES.fileReviewContentChanged);
  }

  const canonicalWritePath = await resolveWorkspaceWritePath({
    safePath: current.safePath,
    workspaceRoot,
  });
  if (!canonicalWritePath) {
    step.fail('symlink escapes workspace root');
    throw ApiError.badRequest(SESSION_ROUTE_ERROR_MESSAGES.fileReviewUnsafePath);
  }

  // 幂等：目标内容与当前一致 ⇒ 不写盘、不落记录（重复点同一块不应产生第二行）。
  if (body.nextContent === current.content) {
    step.succeed(undefined, { filePath: body.filePath, noop: true });
    return {
      status: 200,
      body: {
        diff: toPublicFileDiff(details.diff, false),
        filePath: body.filePath,
        revertClientRequestId: null,
      },
    };
  }

  // 只有「原本不存在 + 回滚后为空」才删文件；原本存在而回滚后为空是「写成空文件」。
  // 判定必须看「原本在不在」（`status === 'added'`，或 `beforeBackupId === null`），
  // 不能看备份内容是否为空串——原本就是空文件时 `beforeBackupContent` 也是 `''`，
  // 拿它判会把空文件直接删掉（git 上表现为一次删除，与「内容回滚成空」不是一回事）。
  const deleteFile =
    body.nextContent.length === 0 &&
    (details.diff.status === 'added' || details.beforeBackupId === null);
  const clientRequestId = buildFileContentRevertClientRequestId({
    filePath: body.filePath,
    nextContent: body.nextContent,
    sessionId,
  });
  const revertDiff = await applyFileWriteOperation({
    clientRequestId,
    currentContent: current.content,
    currentExists: current.exists,
    deleteFile,
    filePath: body.filePath,
    requestId: clientRequestId,
    safePath: canonicalWritePath,
    sessionId,
    sourceKind: 'manual_revert',
    targetContent: body.nextContent,
    toolCallId: 'file-content-revert',
    toolName: 'file_content_revert',
    userId,
    validPath: current.validPath,
  });

  let persisted = false;
  try {
    await persistSessionFileDiffs({
      sessionId,
      userId,
      clientRequestId,
      requestId: clientRequestId,
      toolName: 'file_content_revert',
      toolCallId: 'file-content-revert',
      sourceKind: 'manual_revert',
      guaranteeLevel: 'strong',
      diffs: [revertDiff],
      workspaceRoot,
    });
    persisted = true;
  } finally {
    // 落库失败必须把文件恢复原状：否则磁盘已被改写、面板却看不到这次回滚，
    // 下一次「整文件拒绝」的内容门会因为 after 对不上而永久 409。
    if (!persisted) {
      await rollbackRevertFileWrite({
        clientRequestId,
        currentContent: current.content,
        currentExists: current.exists,
        deleteFile,
        safePath: canonicalWritePath,
        sessionId,
        userId,
        ...(revertDiff.backupBeforeRef ? { backupBeforeRef: revertDiff.backupBeforeRef } : {}),
      });
    }
  }

  step.succeed(undefined, { filePath: body.filePath });
  for (const publishSessionId of new Set([eventSessionId ?? sessionId, sessionId])) {
    publishSessionReviewChanged({
      ownerUserId: userId,
      reason: 'block_reverted',
      sessionId: publishSessionId,
    });
  }
  return {
    status: 200,
    body: {
      diff: toPublicFileDiff(revertDiff, false),
      filePath: body.filePath,
      revertClientRequestId: clientRequestId,
    },
  };
}
