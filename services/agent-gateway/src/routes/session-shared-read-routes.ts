import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { parseQuery } from '../infra/parse-request.js';
import {
  mapPermissionRequestRow,
  parseApprovedPermissionResumePayload,
  type PermissionDecision,
  type PermissionRequestStatus,
  type PermissionRiskLevel,
} from '../permission/permission-contract.js';
import type { JwtPayload } from '../infra/auth.js';
import {
  appendPermissionDecisionLog,
  PERMISSION_DECISION_REASONS,
} from '../session/permission-decision-log-store.js';
import { requireAuth } from '../infra/auth.js';
import { sqliteAll, sqliteGet, sqliteRun } from '../infra/db.js';
import { createPermissionRepliedEvent } from '../session/session-permission-events.js';
import { createQuestionRepliedEvent } from '../session/session-question-events.js';
import {
  createSharedSessionComment,
  listSharedSessionComments,
} from '../session/session-shared-comment-store.js';
import {
  listSharedSessionPresence,
  touchSharedSessionPresence,
} from '../session/session-shared-presence-store.js';
import { filterVisibleSessionMessages } from '../session/session-message-store.js';
import { readSessionMessagesWithRuntimeSplit } from '../message/message-v2-adapter.js';
import {
  getSharedSessionForRecipient,
  listSharedSessionsForRecipient,
} from '../session/session-shared-access.js';
import { buildSessionFileChangesProjection } from '../session/session-file-changes-projection.js';
import {
  buildFileChangesSummaryWithReview,
  buildReviewDecisionIndex,
  fileChangesQuerySchema,
  toPublicFileDiff,
  toPublicSnapshot,
  withFileReview,
} from '../session/session-file-changes-view.js';
import {
  loadSessionFileChangesForTree,
  resolveFileChangeActionSession,
} from '../session/session-file-changes-tree.js';
import { listSessionFileDiffs } from '../session/session-file-diff-store.js';
import { listSessionRunEvents } from '../session/session-run-events.js';
import { listSessionSnapshots } from '../session/session-snapshot-store.js';
import { reconcileSessionRuntime } from '../session/session-runtime-reconciler.js';
import { startRequestWorkflow } from '../runtime/request-workflow.js';
import {
  parseSessionMetadataJson,
  sanitizeSessionMetadataJson,
} from '../session/session-workspace-metadata.js';
import { listSessionTodos } from '../tools/todo-tools.js';
import { formatAnsweredQuestionOutput, type QuestionToolInput } from '../tools/question-tools.js';
import { shouldExitPlanModeFromAnswers } from '../tools/plan-mode-tools.js';
import { publishSessionRunEvent } from '../session/session-run-events.js';
import {
  resumeAnsweredQuestionRequest,
  resumeApprovedPermissionRequest,
} from './stream-runtime.js';
import { type ApprovedPermissionResumePayload } from './stream.js';
import { expirePendingPermissionRequests } from './permissions.js';
import { expirePendingQuestionRequests } from './questions.js';
import {
  getSessionWorkspaceRoot,
  persistWorkspacePermanentPermission,
} from '../workspace/workspace-safety.js';
import { upsertPermissionGrant } from '../permission/permission-grants-store.js';
import {
  cascadeApproveCoveredPendingPermissions,
  resolveAlwaysPatterns,
  resolvePermissionReplyCategory,
} from '../permission/permission-reply-always.js';
import { logTeamAudit } from '../team/team-audit-store.js';
import { toPublicSessionResponse } from './session-route-helpers.js';
import { mergeRuntimeSafeSessionMessages } from '../session/runtime-safe-message-merge.js';
import {
  markPermissionNotificationsActedByRequestIds,
  markQuestionNotificationsActedByRequestIds,
} from '../session/notification-store.js';
import { maybeOrchestrateApprovedTeamPlan } from './team-plan-approval.js';
import {
  applySessionFileContentRevert,
  applySessionFileReviewDecision,
  fileChangeContentRevertSchema,
  fileChangeReviewSchema,
} from '../session/session-file-review-actions.js';

interface SessionRow {
  created_at: string;
  id: string;
  messages_json: string;
  metadata_json: string;
  state_status: string;
  title: string | null;
  updated_at: string;
  user_id: string;
}
import { parseBody } from '../infra/parse-request.js';
import { logGatewayWarn } from '../infra/gateway-logger.js';

interface PermissionRequestRow {
  always_json: string | null;
  created_at: string;
  decision: PermissionDecision | null;
  expires_at: number | null;
  id: string;
  preview_action: string | null;
  /** 待执行内容原文（仅 `run_code` 填）；漏选会让弹窗丢掉代码块。 */
  code_preview: string | null;
  reason: string;
  request_payload_json: string | null;
  risk_level: PermissionRiskLevel;
  scope: string;
  session_id: string;
  status: PermissionRequestStatus | 'consumed';
  tool_name: string;
}

interface QuestionRequestRow {
  answer_json: string | null;
  created_at: string;
  expires_at: number | null;
  id: string;
  questions_json: string;
  request_payload_json: string | null;
  session_id: string;
  status: 'pending' | 'answered' | 'dismissed';
  title: string;
  tool_name: string;
  user_id: string;
}

const sharedSessionsQuerySchema = z.object({
  limit: z.coerce.number().min(1).max(100).default(20),
  offset: z.coerce.number().min(0).default(0),
});

const sharedSessionCommentSchema = z.object({
  content: z.string().trim().min(1).max(2000),
});

const sharedSessionPermissionDecisionSchema = z.enum(['once', 'session', 'permanent', 'reject']);

const replyPermissionSchema = z.object({
  requestId: z.string().min(1),
  decision: sharedSessionPermissionDecisionSchema,
  alwaysOverride: z.array(z.string().min(1)).optional(),
});

const replyQuestionSchema = z.object({
  requestId: z.string().min(1),
  status: z.enum(['answered', 'dismissed']),
  answers: z.array(z.array(z.string())).optional().default([]),
});

function canWriteSharedComment(permission: 'view' | 'comment' | 'operate'): boolean {
  return permission === 'comment' || permission === 'operate';
}

function canOperateSharedSession(permission: 'view' | 'comment' | 'operate'): boolean {
  return permission === 'operate';
}

// Corrupt-row tolerance (§0.89-§0.92 class): `questions_json` is persisted
// via `JSON.stringify`, but a crash mid-write, a disk error, or a hand-edited
// DB can leave a column that is not valid JSON. The pending-questions list does
// `.map(mapQuestionRequestRow)`, so a SINGLE corrupt row used to throw and 500
// the WHOLE shared-session pending-questions list — making every pending
// question unviewable. Return `null` + warn so the list path can skip the bad
// row, mirroring the sibling `mapPermissionRequestRow`.
function mapQuestionRequestRow(row: QuestionRequestRow) {
  let questions: QuestionToolInput['questions'];
  try {
    questions = JSON.parse(row.questions_json) as QuestionToolInput['questions'];
  } catch (error) {
    logGatewayWarn(
      `[shared-session] 提问请求 ${row.id} questions_json 解析失败，已跳过：${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return null;
  }
  return {
    requestId: row.id,
    sessionId: row.session_id,
    toolName: row.tool_name,
    title: row.title,
    questions,
    status: row.status,
    createdAt: row.created_at,
  };
}

function parseQuestionResumePayload(
  payloadJson: string | null,
): Omit<ApprovedPermissionResumePayload, 'toolName'> | null {
  return parseApprovedPermissionResumePayload(payloadJson);
}

function updateSessionPlanModeForExitDecision(input: {
  answers: string[][];
  sessionId: string;
}): void {
  const session = sqliteGet<{ metadata_json: string }>(
    'SELECT metadata_json FROM sessions WHERE id = ? LIMIT 1',
    [input.sessionId],
  );
  if (!session) {
    return;
  }

  const metadata = parseSessionMetadataJson(session.metadata_json);
  const shouldExit = shouldExitPlanModeFromAnswers(input.answers);
  const nextMetadata = { ...metadata, planMode: !shouldExit };
  sqliteRun("UPDATE sessions SET metadata_json = ?, updated_at = datetime('now') WHERE id = ?", [
    JSON.stringify(nextMetadata),
    input.sessionId,
  ]);
}

function listSharedPendingPermissionRequests(input: { sessionId: string }) {
  return sqliteAll<PermissionRequestRow>(
    `SELECT id, session_id, tool_name, scope, reason, risk_level, preview_action, code_preview, status, decision, request_payload_json, expires_at, always_json, created_at
     FROM permission_requests
     WHERE session_id = ? AND status IN ('pending', 'deciding')
     ORDER BY created_at ASC`,
    [input.sessionId],
  ).flatMap((row) => {
    const mapped = mapPermissionRequestRow(row);
    return mapped ? [mapped] : [];
  });
}

function listSharedPendingQuestionRequests(input: { sessionId: string }) {
  return sqliteAll<QuestionRequestRow>(
    `SELECT id, session_id, user_id, tool_name, title, questions_json, answer_json, request_payload_json, expires_at, status, created_at
     FROM question_requests
     WHERE session_id = ? AND status = 'pending'
     ORDER BY created_at ASC`,
    [input.sessionId],
  ).flatMap((row) => {
    const mapped = mapQuestionRequestRow(row);
    return mapped ? [mapped] : [];
  });
}

type SharedSessionRecipientAccess = NonNullable<ReturnType<typeof getSharedSessionForRecipient>>;

function buildSessionFileChangesSummary(input: { sessionId: string; userId: string }) {
  return buildSessionFileChangesProjection({
    fileDiffs: listSessionFileDiffs({ sessionId: input.sessionId, userId: input.userId }),
    snapshots: listSessionSnapshots({ sessionId: input.sessionId, userId: input.userId }),
  }).summary;
}

async function reconcileSessionRuntimeForResponse(
  session: SessionRow,
  userId: string,
): Promise<SessionRow> {
  const reconciliation = await reconcileSessionRuntime({ sessionId: session.id, userId });

  if (!reconciliation.status) {
    return session;
  }

  const refreshedSession = sqliteGet<SessionRow>(
    'SELECT id, user_id, messages_json, state_status, metadata_json, title, created_at, updated_at FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
    [session.id, userId],
  );
  if (refreshedSession) {
    return refreshedSession;
  }

  if (reconciliation.status === session.state_status) {
    return session;
  }

  return {
    ...session,
    state_status: reconciliation.status,
  };
}

async function buildSharedSessionDetailResponse(input: {
  sharedAccess: SharedSessionRecipientAccess;
  sessionId: string;
}): Promise<{
  comments: ReturnType<typeof listSharedSessionComments>;
  pendingPermissions: ReturnType<typeof listSharedPendingPermissionRequests>;
  pendingQuestions: ReturnType<typeof listSharedPendingQuestionRequests>;
  presence: ReturnType<typeof listSharedSessionPresence>;
  share: {
    createdAt: string;
    permission: SharedSessionRecipientAccess['permission'];
    sessionId: string;
    shareCreatedAt: string;
    shareUpdatedAt: string;
    sharedByEmail: string;
    stateStatus: string;
    title: string | null;
    updatedAt: string;
    workspacePath: string | null;
  };
  session: ReturnType<typeof toPublicSessionResponse> & {
    fileChangesSummary: ReturnType<typeof buildSessionFileChangesSummary>;
  };
}> {
  const sessionRow: SessionRow = {
    id: input.sharedAccess.session.id,
    user_id: input.sharedAccess.ownerUserId,
    messages_json: input.sharedAccess.messagesJson,
    state_status: input.sharedAccess.session.stateStatus,
    metadata_json: input.sharedAccess.session.metadataJson,
    title: input.sharedAccess.session.title,
    created_at: input.sharedAccess.session.createdAt,
    updated_at: input.sharedAccess.session.updatedAt,
  };
  const reconciledSession = await reconcileSessionRuntimeForResponse(
    sessionRow,
    input.sharedAccess.ownerUserId,
  );
  // 单次读取 + 内存切分:legacy / runtime 曾各读一遍同一张 message_v2 + part_v2,
  // 而 runtime 集恒为 legacy 子集(见 readSessionMessagesWithRuntimeSplit)。
  const sessionMessages = mergeRuntimeSafeSessionMessages(
    readSessionMessagesWithRuntimeSplit({
      sessionId: input.sessionId,
      userId: input.sharedAccess.ownerUserId,
    }),
  );

  const session = toPublicSessionResponse(
    {
      ...reconciledSession,
      metadata_json: sanitizeSessionMetadataJson(reconciledSession.metadata_json),
    },
    filterVisibleSessionMessages(sessionMessages),
    listSessionTodos(input.sessionId),
    listSessionRunEvents(input.sessionId),
  );
  if (canOperateSharedSession(input.sharedAccess.permission)) {
    const nowMs = Date.now();
    expirePendingPermissionRequests({ nowMs, sessionId: input.sessionId });
    expirePendingQuestionRequests({ nowMs, sessionId: input.sessionId });
  }
  const pendingPermissions = canOperateSharedSession(input.sharedAccess.permission)
    ? listSharedPendingPermissionRequests({ sessionId: input.sessionId })
    : [];
  const pendingQuestions = canOperateSharedSession(input.sharedAccess.permission)
    ? listSharedPendingQuestionRequests({ sessionId: input.sessionId })
    : [];

  return {
    share: {
      sessionId: input.sharedAccess.session.id,
      title: input.sharedAccess.session.title,
      stateStatus: reconciledSession.state_status,
      workspacePath: input.sharedAccess.session.workspacePath,
      sharedByEmail: input.sharedAccess.sharedByEmail,
      permission: input.sharedAccess.permission,
      createdAt: input.sharedAccess.session.createdAt,
      updatedAt: input.sharedAccess.session.updatedAt,
      shareCreatedAt: input.sharedAccess.shareCreatedAt,
      shareUpdatedAt: input.sharedAccess.shareUpdatedAt,
    },
    comments: listSharedSessionComments({
      ownerUserId: input.sharedAccess.ownerUserId,
      sessionId: input.sessionId,
    }),
    presence: listSharedSessionPresence({
      ownerUserId: input.sharedAccess.ownerUserId,
      sessionId: input.sessionId,
    }),
    pendingPermissions,
    pendingQuestions,
    session: {
      ...session,
      fileChangesSummary: buildSessionFileChangesSummary({
        sessionId: input.sessionId,
        userId: input.sharedAccess.ownerUserId,
      }),
    },
  };
}

export async function registerSessionSharedReadRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/sessions/shared-with-me',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { step } = startRequestWorkflow(request, 'session.shared.list');
      const query = parseQuery(
        sharedSessionsQuerySchema,
        (request as FastifyRequest & { query: unknown }).query,
      );

      const shares = listSharedSessionsForRecipient({
        email: user.email,
        limit: query.limit,
        offset: query.offset,
      }).map((share) => ({
        sessionId: share.session.id,
        title: share.session.title,
        stateStatus: share.session.stateStatus,
        workspacePath: share.session.workspacePath,
        sharedByEmail: share.sharedByEmail,
        permission: share.permission,
        createdAt: share.session.createdAt,
        updatedAt: share.session.updatedAt,
        shareCreatedAt: share.shareCreatedAt,
        shareUpdatedAt: share.shareUpdatedAt,
      }));

      step.succeed(undefined, { count: shares.length });
      return reply.send({ sessions: shares });
    },
  );

  app.get(
    '/sessions/shared-with-me/:sessionId',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId } = request.params as { sessionId: string };
      const { step } = startRequestWorkflow(request, 'session.shared.get', undefined, {
        sessionId,
      });

      const sharedAccess = getSharedSessionForRecipient({ email: user.email, sessionId });
      if (!sharedAccess) {
        step.fail('not found');
        return reply.status(404).send({ error: '目标共享会话不存在。' });
      }
      const detail = await buildSharedSessionDetailResponse({
        sharedAccess,
        sessionId,
      });

      step.succeed(undefined, { permission: sharedAccess.permission, sessionId });
      return reply.send(detail);
    },
  );

  app.get(
    '/sessions/shared-with-me/:sessionId/file-changes',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId } = request.params as { sessionId: string };
      const query = parseQuery(
        fileChangesQuerySchema,
        (request as FastifyRequest & { query: unknown }).query,
      );
      const { step } = startRequestWorkflow(request, 'session.shared.file-changes.get', undefined, {
        sessionId,
      });

      const sharedAccess = getSharedSessionForRecipient({ email: user.email, sessionId });
      if (!sharedAccess) {
        step.fail('not found');
        return reply.status(404).send({ error: '目标共享会话不存在。' });
      }

      const ownerUserId = sharedAccess.ownerUserId;
      const { fileChanges, reviewDecisions } = await loadSessionFileChangesForTree({
        includeDescendants: query.includeDescendants,
        includeText: query.includeText,
        rootSessionId: sessionId,
        userId: ownerUserId,
      });
      const reviewIndex = buildReviewDecisionIndex(reviewDecisions);

      step.succeed(undefined, {
        diffCount: fileChanges.summary.totalFileDiffs,
        snapshotCount: fileChanges.summary.snapshotCount,
      });
      return reply.send({
        permission: sharedAccess.permission,
        fileChanges: {
          ...fileChanges,
          summary: buildFileChangesSummaryWithReview(fileChanges.summary, reviewDecisions),
          fileDiffs: fileChanges.fileDiffs.map((diff) =>
            withFileReview(toPublicFileDiff(diff, query.includeText), reviewIndex),
          ),
          snapshots: fileChanges.snapshots.map((snapshot) =>
            toPublicSnapshot({ includeText: query.includeText, snapshot }),
          ),
        },
      });
    },
  );

  app.post(
    '/sessions/shared-with-me/:sessionId/file-changes/review',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId } = request.params as { sessionId: string };
      const { step } = startRequestWorkflow(
        request,
        'session.shared.file-changes.review',
        undefined,
        { sessionId },
      );
      const body = parseBody(fileChangeReviewSchema, request.body);

      const sharedAccess = getSharedSessionForRecipient({ email: user.email, sessionId });
      if (!sharedAccess) {
        step.fail('not found');
        return reply.status(404).send({ error: '目标共享会话不存在。' });
      }
      if (!canOperateSharedSession(sharedAccess.permission)) {
        step.fail('forbidden');
        return reply.status(403).send({ error: '当前共享权限不足，无法执行该操作。' });
      }

      // 数据归属是会话 owner：决策/回滚行必须落在 owner 名下，否则 owner 自己的
      // 面板（按 owner 读）看不到协作者刚提交的决定。
      const session = sqliteGet<{ id: string; metadata_json: string; state_status: string }>(
        'SELECT id, metadata_json, state_status FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
        [sessionId, sharedAccess.ownerUserId],
      );
      if (!session) {
        step.fail('session not found');
        return reply.status(404).send({ error: '目标共享会话不存在。' });
      }

      const target = resolveFileChangeActionSession({
        session,
        sessionId,
        sourceSessionId: body.sourceSessionId,
        userId: sharedAccess.ownerUserId,
      });
      const outcome = await applySessionFileReviewDecision({
        body,
        eventSessionId: sessionId,
        session: target.session,
        sessionId: target.sessionId,
        step,
        userId: sharedAccess.ownerUserId,
      });
      if (outcome.status < 400) {
        logTeamAudit({
          action: 'shared_file_review_decided',
          actorEmail: user.email,
          actorUserId: user.sub,
          detail: `会话：${sharedAccess.session.title ?? sessionId}；工作区：${
            sharedAccess.session.workspacePath ?? '未绑定工作区'
          }；文件：${body.filePath}；决策：${body.decision}`,
          entityId: `${sessionId}:${body.requestId}:${body.filePath}`,
          entityType: 'file_change',
          sessionId,
          summary: `${user.email} 对“${sharedAccess.session.title ?? sessionId}”中的文件变更提交了审查决定（${body.decision}）`,
          userId: sharedAccess.ownerUserId,
        });
      }
      return reply.status(outcome.status).send(outcome.body);
    },
  );

  app.post(
    '/sessions/shared-with-me/:sessionId/file-changes/revert-content',
    // 与 owner 路由同一口径：`nextContent` 是整文件全文，默认 1 MiB bodyLimit 会把常见
    // 的 1~3 MB 源文件直接 413，且错误文案不会说明是体积问题。
    { bodyLimit: 40 * 1024 * 1024, onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId } = request.params as { sessionId: string };
      const { step } = startRequestWorkflow(
        request,
        'session.shared.file-changes.revert-content',
        undefined,
        { sessionId },
      );
      const body = parseBody(fileChangeContentRevertSchema, request.body);

      const sharedAccess = getSharedSessionForRecipient({ email: user.email, sessionId });
      if (!sharedAccess) {
        step.fail('not found');
        return reply.status(404).send({ error: '目标共享会话不存在。' });
      }
      if (!canOperateSharedSession(sharedAccess.permission)) {
        step.fail('forbidden');
        return reply.status(403).send({ error: '当前共享权限不足，无法执行该操作。' });
      }

      const session = sqliteGet<{ id: string; metadata_json: string; state_status: string }>(
        'SELECT id, metadata_json, state_status FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
        [sessionId, sharedAccess.ownerUserId],
      );
      if (!session) {
        step.fail('session not found');
        return reply.status(404).send({ error: '目标共享会话不存在。' });
      }

      const target = resolveFileChangeActionSession({
        session,
        sessionId,
        sourceSessionId: body.sourceSessionId,
        userId: sharedAccess.ownerUserId,
      });
      const outcome = await applySessionFileContentRevert({
        body,
        eventSessionId: sessionId,
        session: target.session,
        sessionId: target.sessionId,
        step,
        userId: sharedAccess.ownerUserId,
      });
      if (outcome.status < 400) {
        logTeamAudit({
          action: 'shared_file_content_reverted',
          actorEmail: user.email,
          actorUserId: user.sub,
          detail: `会话：${sharedAccess.session.title ?? sessionId}；工作区：${
            sharedAccess.session.workspacePath ?? '未绑定工作区'
          }；文件：${body.filePath}；块：${(body.blockIds ?? []).join(', ')}`,
          entityId: `${sessionId}:${body.filePath}`,
          entityType: 'file_change',
          sessionId,
          summary: `${user.email} 回滚了“${sharedAccess.session.title ?? sessionId}”中的一处文件变更块`,
          userId: sharedAccess.ownerUserId,
        });
      }
      return reply.status(outcome.status).send(outcome.body);
    },
  );

  app.post(
    '/sessions/shared-with-me/:sessionId/comments',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId } = request.params as { sessionId: string };
      const { step } = startRequestWorkflow(request, 'session.shared.comment.create', undefined, {
        sessionId,
      });
      const body = parseBody(sharedSessionCommentSchema, request.body);

      const sharedAccess = getSharedSessionForRecipient({ email: user.email, sessionId });
      if (!sharedAccess) {
        step.fail('not found');
        return reply.status(404).send({ error: '目标共享会话不存在。' });
      }

      if (!canWriteSharedComment(sharedAccess.permission)) {
        step.fail('forbidden');
        return reply.status(403).send({ error: '当前共享权限不足，无法执行该操作。' });
      }

      const comment = createSharedSessionComment({
        ownerUserId: sharedAccess.ownerUserId,
        sessionId,
        authorUserId: user.sub,
        authorEmail: user.email,
        content: body.content,
      });
      logTeamAudit({
        action: 'shared_comment_created',
        actorEmail: user.email,
        actorUserId: user.sub,
        detail: `会话：${sharedAccess.session.title ?? sessionId}；工作区：${sharedAccess.session.workspacePath ?? '未绑定工作区'}；评论：${body.content}`,
        entityId: comment.id,
        entityType: 'shared_session_comment',
        sessionId,
        summary: `${user.email} 在“${sharedAccess.session.title ?? sessionId}”中新增了一条共享评论`,
        userId: sharedAccess.ownerUserId,
      });
      step.succeed(undefined, { commentId: comment.id });
      return reply.status(201).send({
        comment,
        detail: await buildSharedSessionDetailResponse({
          sharedAccess,
          sessionId,
        }),
      });
    },
  );

  app.post(
    '/sessions/shared-with-me/:sessionId/presence',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId } = request.params as { sessionId: string };
      const { step } = startRequestWorkflow(request, 'session.shared.presence.touch', undefined, {
        sessionId,
      });

      const sharedAccess = getSharedSessionForRecipient({ email: user.email, sessionId });
      if (!sharedAccess) {
        step.fail('not found');
        return reply.status(404).send({ error: '目标共享会话不存在。' });
      }

      const presence = touchSharedSessionPresence({
        ownerUserId: sharedAccess.ownerUserId,
        sessionId,
        viewerUserId: user.sub,
        viewerEmail: user.email,
      });

      step.succeed(undefined, { count: presence.length });
      return reply.send({ presence });
    },
  );

  app.post(
    '/sessions/shared-with-me/:sessionId/permissions/reply',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId } = request.params as { sessionId: string };
      const { step } = startRequestWorkflow(request, 'session.shared.permission.reply', undefined, {
        sessionId,
      });
      const body = parseBody(replyPermissionSchema, request.body);

      const sharedAccess = getSharedSessionForRecipient({ email: user.email, sessionId });
      if (!sharedAccess) {
        step.fail('not found');
        return reply.status(404).send({ error: '目标共享会话不存在。' });
      }
      if (!canOperateSharedSession(sharedAccess.permission)) {
        step.fail('forbidden');
        return reply.status(403).send({ error: '当前共享权限不足，无法执行该操作。' });
      }

      const permissionRequest = sqliteGet<PermissionRequestRow>(
        `SELECT id, session_id, tool_name, scope, reason, risk_level, preview_action, status, decision, request_payload_json, expires_at, always_json, created_at
         FROM permission_requests
         WHERE id = ? AND session_id = ?
         LIMIT 1`,
        [body.requestId, sessionId],
      );
      if (!permissionRequest) {
        step.fail('permission request not found');
        return reply.status(404).send({ error: '目标权限请求不存在。' });
      }
      if (permissionRequest.status !== 'pending') {
        // 幂等收口：重复提交时仍把对应通知标为已读，避免前端通知中心残留。
        // 通知归属会话 owner，与成功路径一致使用 ownerUserId。
        markPermissionNotificationsActedByRequestIds({
          requestIds: [body.requestId],
          sessionId,
          userId: sharedAccess.ownerUserId,
        });
        step.fail('permission request already resolved');
        return reply.status(409).send({ error: '权限请求已处理，无法重复提交。' });
      }

      sqliteRun(
        `UPDATE permission_requests
         SET status = ?, decision = ?, updated_at = datetime('now')
         WHERE id = ? AND session_id = ?`,
        [
          body.decision === 'reject' ? 'rejected' : 'approved',
          body.decision,
          body.requestId,
          sessionId,
        ],
      );
      appendPermissionDecisionLog({
        requestId: body.requestId,
        sessionId,
        toolName: permissionRequest.tool_name,
        scope: permissionRequest.scope,
        decision: body.decision,
        reason:
          body.decision === 'reject'
            ? PERMISSION_DECISION_REASONS.USER_REJECTED
            : PERMISSION_DECISION_REASONS.USER_APPROVED,
      });

      const permissionCategory = resolvePermissionReplyCategory(permissionRequest.tool_name);
      const alwaysPatterns = resolveAlwaysPatterns(permissionRequest, body.alwaysOverride);

      if (body.decision === 'permanent') {
        for (const pattern of alwaysPatterns) {
          // Durable, user-scoped grant (owner of the shared session) so the
          // permanent approval survives this session and applies to the
          // owner's newly created sessions.
          upsertPermissionGrant({
            userId: sharedAccess.ownerUserId,
            toolName: permissionCategory,
            scope: pattern,
            workspaceRoot: getSessionWorkspaceRoot(sessionId),
          });
          persistWorkspacePermanentPermission({
            sessionId,
            toolName: permissionCategory,
            scope: pattern,
          });
        }
      } else if (body.decision === 'session') {
        for (const pattern of alwaysPatterns) {
          const existing = sqliteGet<{ id: string }>(
            `SELECT id FROM permission_requests
             WHERE session_id = ? AND tool_name = ? AND scope = ?
               AND status = 'approved' AND decision = 'session'
             LIMIT 1`,
            [sessionId, permissionCategory, pattern],
          );
          if (existing) continue;
          if (
            permissionCategory === permissionRequest.tool_name &&
            pattern === permissionRequest.scope
          ) {
            continue;
          }
          sqliteRun(
            `INSERT INTO permission_requests
             (id, session_id, tool_name, scope, reason, risk_level, preview_action, request_payload_json, expires_at, always_json, status, decision)
             VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, 'approved', 'session')`,
            [
              randomUUID(),
              sessionId,
              permissionCategory,
              pattern,
              permissionRequest.reason,
              permissionRequest.risk_level,
              permissionRequest.preview_action,
              JSON.stringify([pattern]),
            ],
          );
        }
      }

      const cascadedRequestIds: string[] = [];
      if (body.decision === 'permanent' || body.decision === 'session') {
        cascadedRequestIds.push(
          ...cascadeApproveCoveredPendingPermissions({
            sessionId,
            excludeRequestId: body.requestId,
            category: permissionCategory,
            patterns: alwaysPatterns,
            decision: body.decision,
          }),
        );
      }

      const requestClientRequestId = (() => {
        if (!permissionRequest.request_payload_json) {
          return null;
        }
        try {
          const parsed = JSON.parse(permissionRequest.request_payload_json) as Record<
            string,
            unknown
          >;
          return typeof parsed['clientRequestId'] === 'string' ? parsed['clientRequestId'] : null;
        } catch {
          return null;
        }
      })();
      const resumePayload =
        body.decision === 'reject'
          ? null
          : parseApprovedPermissionResumePayload(permissionRequest.request_payload_json);
      publishSessionRunEvent(
        sessionId,
        createPermissionRepliedEvent({
          requestId: body.requestId,
          decision: body.decision,
        }),
        requestClientRequestId ? { clientRequestId: requestClientRequestId } : undefined,
      );
      markPermissionNotificationsActedByRequestIds({
        requestIds: [body.requestId, ...cascadedRequestIds],
        sessionId,
        userId: sharedAccess.ownerUserId,
      });
      if (resumePayload) {
        void resumeApprovedPermissionRequest({
          payload: {
            ...resumePayload,
            toolName: permissionRequest.tool_name,
          },
          sessionId,
          userId: sharedAccess.ownerUserId,
        }).catch((error) => {
          request.log.error(
            { err: error, requestId: body.requestId, sessionId },
            'failed to auto-resume approved shared permission request',
          );
        });
      }
      logTeamAudit({
        action: 'shared_permission_replied',
        actorEmail: user.email,
        actorUserId: user.sub,
        detail: `会话：${sharedAccess.session.title ?? sessionId}；工作区：${sharedAccess.session.workspacePath ?? '未绑定工作区'}；工具：${permissionRequest.tool_name}；范围：${permissionRequest.scope}；决策：${body.decision}`,
        entityId: body.requestId,
        entityType: 'permission_request',
        sessionId,
        summary: `${user.email} 处理了“${sharedAccess.session.title ?? sessionId}”的权限请求（${body.decision}）`,
        userId: sharedAccess.ownerUserId,
      });

      step.succeed(undefined, { requestId: body.requestId, decision: body.decision });
      return reply.send({
        ok: true,
        detail: await buildSharedSessionDetailResponse({
          sharedAccess,
          sessionId,
        }),
      });
    },
  );

  app.post(
    '/sessions/shared-with-me/:sessionId/questions/reply',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId } = request.params as { sessionId: string };
      const { step } = startRequestWorkflow(request, 'session.shared.question.reply', undefined, {
        sessionId,
      });
      const body = parseBody(replyQuestionSchema, request.body);

      const sharedAccess = getSharedSessionForRecipient({ email: user.email, sessionId });
      if (!sharedAccess) {
        step.fail('not found');
        return reply.status(404).send({ error: '目标共享会话不存在。' });
      }
      if (!canOperateSharedSession(sharedAccess.permission)) {
        step.fail('forbidden');
        return reply.status(403).send({ error: '当前共享权限不足，无法执行该操作。' });
      }

      const questionRequest = sqliteGet<QuestionRequestRow>(
        `SELECT id, session_id, user_id, tool_name, title, questions_json, answer_json, request_payload_json, expires_at, status, created_at
         FROM question_requests
         WHERE id = ? AND session_id = ?
         LIMIT 1`,
        [body.requestId, sessionId],
      );
      if (!questionRequest) {
        if (body.status === 'dismissed') {
          // 请求行已不在：仍按 requestId 收口会话 owner 的通知，避免已处理的待办赖在铃铛里。
          markQuestionNotificationsActedByRequestIds({
            requestIds: [body.requestId],
            sessionId,
            userId: sharedAccess.ownerUserId,
          });
          publishSessionRunEvent(
            sessionId,
            createQuestionRepliedEvent({
              requestId: body.requestId,
              status: 'dismissed',
            }),
          );
          step.succeed(undefined, {
            idempotent: true,
            requestId: body.requestId,
            status: body.status,
          });
          return reply.send({
            ok: true,
            idempotent: true,
            detail: await buildSharedSessionDetailResponse({
              sharedAccess,
              sessionId,
            }),
          });
        }
        step.fail('question request not found');
        return reply.status(404).send({ error: '目标提问请求不存在。' });
      }
      if (questionRequest.status !== 'pending') {
        // 幂等收口：重复提交时仍把会话 owner 的通知标为已处理。
        markQuestionNotificationsActedByRequestIds({
          requestIds: [body.requestId],
          sessionId,
          userId: sharedAccess.ownerUserId,
        });
        publishSessionRunEvent(
          sessionId,
          createQuestionRepliedEvent({
            requestId: body.requestId,
            status: questionRequest.status === 'answered' ? 'answered' : 'dismissed',
          }),
        );
        step.succeed(undefined, {
          alreadyResolved: true,
          requestId: body.requestId,
          status: questionRequest.status,
        });
        return reply.send({
          ok: true,
          alreadyResolved: true,
          detail: await buildSharedSessionDetailResponse({
            sharedAccess,
            sessionId,
          }),
        });
      }

      sqliteRun(
        `UPDATE question_requests
         SET status = ?, answer_json = ?, updated_at = datetime('now')
         WHERE id = ? AND session_id = ?`,
        [
          body.status,
          body.status === 'answered' ? JSON.stringify(body.answers) : null,
          body.requestId,
          sessionId,
        ],
      );

      // 共享会话里回答 / 忽略提问同样要收口会话 owner 的通知：通知属于 owner，
      // 但处理动作发生在协作者身上，不在这里收口就永远等 TTL。
      markQuestionNotificationsActedByRequestIds({
        requestIds: [body.requestId],
        sessionId,
        userId: sharedAccess.ownerUserId,
      });

      const requestClientRequestId = (() => {
        if (!questionRequest.request_payload_json) {
          return null;
        }
        try {
          const parsed = JSON.parse(questionRequest.request_payload_json) as Record<
            string,
            unknown
          >;
          return typeof parsed['clientRequestId'] === 'string' ? parsed['clientRequestId'] : null;
        } catch {
          return null;
        }
      })();
      publishSessionRunEvent(
        sessionId,
        createQuestionRepliedEvent({
          requestId: body.requestId,
          status: body.status,
        }),
        requestClientRequestId ? { clientRequestId: requestClientRequestId } : undefined,
      );

      if (body.status === 'answered') {
        let teamPlanOrchestrated = false;
        if (questionRequest.tool_name === 'ExitPlanMode') {
          updateSessionPlanModeForExitDecision({ answers: body.answers, sessionId });
          if (shouldExitPlanModeFromAnswers(body.answers)) {
            teamPlanOrchestrated = maybeOrchestrateApprovedTeamPlan({
              sessionId,
              ownerUserId: questionRequest.user_id,
              requestId: body.requestId,
              question: {
                request_payload_json: questionRequest.request_payload_json,
                questions_json: questionRequest.questions_json,
                answers: body.answers,
              },
            });
          }
        }
        const payload = parseQuestionResumePayload(questionRequest.request_payload_json);
        if (payload) {
          const questions = JSON.parse(
            questionRequest.questions_json,
          ) as QuestionToolInput['questions'];
          const answerOutput = formatAnsweredQuestionOutput({
            questions,
            answers: body.answers,
          });
          void resumeAnsweredQuestionRequest({
            payload: {
              ...payload,
              toolName: questionRequest.tool_name,
            },
            answerOutput,
            ...(teamPlanOrchestrated ? { skipModelRound: true } : {}),
            sessionId,
            userId: sharedAccess.ownerUserId,
          }).catch((error) => {
            request.log.error(
              { err: error, requestId: body.requestId, sessionId },
              'failed to auto-resume answered shared question request',
            );
          });
        }
      }
      logTeamAudit({
        action: 'shared_question_replied',
        actorEmail: user.email,
        actorUserId: user.sub,
        detail: `会话：${sharedAccess.session.title ?? sessionId}；工作区：${sharedAccess.session.workspacePath ?? '未绑定工作区'}；问题：${questionRequest.title}；结果：${body.status}`,
        entityId: body.requestId,
        entityType: 'question_request',
        sessionId,
        summary: `${user.email} 处理了“${sharedAccess.session.title ?? sessionId}”的待回答问题（${body.status}）`,
        userId: sharedAccess.ownerUserId,
      });

      step.succeed(undefined, { requestId: body.requestId, status: body.status });
      return reply.send({
        ok: true,
        detail: await buildSharedSessionDetailResponse({
          sharedAccess,
          sessionId,
        }),
      });
    },
  );
}
