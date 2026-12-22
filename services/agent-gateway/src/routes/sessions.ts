import { createHash, randomUUID } from 'node:crypto';
import { withTaskGraphMutex } from '../task/task-graph-mutex.js';
import { makeOrderedMessageId } from '../infra/ordered-id.js';
import { promises as fsp } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type {
  FileBackupRef,
  FileChangeGuaranteeLevel,
  FileChangeSourceKind,
  FileDiffContent,
  RunEvent,
} from '@openAwork/shared';
import { trackEvent } from '../telemetry/telemetry-service.js';
import { AgentTaskManagerImpl, HashAnchoredEditorImpl } from '@openAwork/agent-core';
import { z } from 'zod';
import type { JwtPayload } from '../infra/auth.js';
import { requireAuth } from '../infra/auth.js';
import { ApiError } from '../infra/error-response.js';
import { parseBody, parseQuery } from '../infra/parse-request.js';
import { WORKSPACE_ROOT, sqliteAll, sqliteGet, sqliteRun } from '../infra/db.js';
import { buildSqlitePlaceholders, chunkSqliteBindValues } from '../infra/sqlite-batch.js';
import { startEndpointProfile } from '../infra/endpoint-profile.js';
import {
  isSessionRunQueued,
  readSessionRunConcurrencySnapshot,
} from '../session/session-run-concurrency.js';
import { resolveSessionRunConcurrencyLimitForUser } from '../session/session-run-concurrency-limit.js';
import {
  buildSessionListEtag,
  matchesIfNoneMatch,
  readSessionListRevision,
} from '../session/session-list-etag.js';
import {
  decodeSessionListCursor,
  encodeSessionListCursor,
} from '../session/session-list-cursor.js';
import { filterVisibleSessionMessages } from '../session/session-message-store.js';
import {
  collectDescendantSessionIds,
  parseSessionParentId,
} from '../session/session-descendant-tree.js';
import {
  hydrateLegacySessionMessagesForSearch,
  searchSessionMessages,
} from '../session/session-search-store.js';
import {
  deleteSessionMessageRating,
  hasSessionMessage,
  listSessionMessageRatings,
  upsertSessionMessageRating,
} from '../session/session-message-rating-store.js';
import {
  captureBeforeWriteBackup,
  getSessionFileBackup,
  readSessionFileBackupContent,
} from '../session/session-file-backup-store.js';
import { startRequestWorkflow } from '../runtime/request-workflow.js';
import { buildFileDiff } from '../tools/file-diff-format.js';
import { registerSessionSharedReadRoutes } from './session-shared-read-routes.js';
import { registerSessionClientErrorRoutes } from './session-client-error-routes.js';
import { registerSessionComposerInputHistoryRoutes } from './session-composer-input-history.js';
import { registerSessionReviewCommentsRoutes } from './session-review-comments.js';
import { registerSessionCheckpointRoutes } from './session-checkpoint.js';
import { registerSessionTurnRoutes } from './session-turns.js';
import { registerSessionComposerQueueRoutes } from './session-composer-queue.js';
import { buildSessionTaskProjection, type SessionTaskResponse } from './session-task-projection.js';
import { resolveTaskGraphProjectRoot } from '../task/task-graph-root.js';
import {
  slimMessagesForRecovery,
  toPublicSessionResponse,
  validateImportedMessagesPayload,
} from './session-route-helpers.js';
import {
  isPathWithinRoot,
  isSamePath,
  resolveWorkspaceEntryPath,
  validateWorkspacePath,
} from '../workspace/workspace-paths.js';
import { invalidateUserWorkspaceAllowlist } from '../workspace/user-workspace-allowlist.js';
import { warmWorkspaceFileIndexForSession } from '../workspace/workspace-file-index-invalidation.js';
import { listWorkspaceReviewChangesWithAvailability } from '../workspace/workspace-review.js';
import {
  extractSessionSshConnectionId,
  extractSessionWorkingDirectory,
  isSessionWorkspaceRebindingAttempt,
  mergeSessionMetadataForUpdate,
  normalizeIncomingSessionMetadata,
  normalizeSshRemoteWorkingDirectory,
  parseSessionMetadataJson,
  readSessionCheckpoint,
  sanitizeSessionMetadataJson,
  validateSessionMetadataPatch,
} from '../session/session-workspace-metadata.js';
import { publishSessionCheckpointChangedEvent } from '../session/session-checkpoint-events-bus.js';
import { syncSessionCheckpointBlockedNotification } from '../session/session-checkpoint-notification.js';
import { isSourceManagedSessionMetadata } from '../session/session-runtime-policy.js';
import { getSshService } from '../ssh/ssh-service.js';
import { renameSessionTitle } from '../session/session-title.js';
import {
  SESSION_WORKSPACE_IMMUTABLE_ERROR,
  warpSessionWorkspace,
} from '../session/session-workspace-warp.js';
import { filterSessionsByPath } from '../session/session-path-filter.js';
import { listSessionTodoLanes, listSessionTodos } from '../tools/todo-tools.js';
import { terminateChildSession } from '../tools/tool-sandbox.js';
import { cancelPendingPermissionRequestsForSession } from './permissions.js';
import { cancelPendingQuestionRequestsForSession } from './questions.js';
import { expireActionableNotificationsForSession } from '../session/notification-store.js';
import { stopDirectChildSessions } from '../session/stop-child-sessions.js';
import {
  getLatestSessionRunEventSeqByRequest,
  listSessionRunEvents,
  listSessionRunEventsByRequest,
  listSessionRunEventsByRequestAfterSeq,
  listSessionRunEventsByRequestTail,
} from '../session/session-run-events.js';
import {
  getAnyInFlightStreamRequestForSession,
  stopSessionStreamsForDeletion,
} from './stream-cancellation.js';
import {
  reconcileSessionRuntime,
  reconcileSessionRuntimesInBatch,
} from '../session/session-runtime-reconciler.js';
import { acquireSessionDeletionCleanupWorker } from '../session/session-deletion-cleanup.js';
import { loadSessionDeletionTree } from '../session/session-deletion-tree.js';
import { deleteSessionTree } from '../session/session-tree-delete.js';
// 可删性判定与任务图根解析与后台自动清理共用同一份，避免两条删除入口的护栏分叉。
import {
  findSessionDeletionBlocker,
  isCrossHostWorkspaceError,
  resolveTaskGraphProjectRootForDelete,
} from '../session/session-delete-preparation.js';
import {
  buildSessionFileChangesProjection,
  buildSessionTurnDiffReadModel,
  deriveWeakestGuaranteeLevel,
} from '../session/session-file-changes-projection.js';
import {
  aggregateSessionFileDiffs,
  deleteRequestFileDiffs,
  getSessionFileDiffDetails,
  listRequestFileDiffs,
  listRequestFileDiffsWithText,
  listSessionFileDiffs,
  listSessionFileDiffsWithText,
  persistSessionFileDiffs,
} from '../session/session-file-diff-store.js';
import {
  getReviewDecision,
  listReviewDecisions,
  upsertReviewDecision,
  type SessionFileReviewDecision,
  type SessionFileReviewDecisionRecord,
} from '../session/session-file-review-decision-store.js';
import {
  compareSessionSnapshots,
  createRequestSnapshotRef,
  getSessionSnapshotByRef,
  listRequestSnapshots,
  listSessionSnapshotSummaries,
  listSessionSnapshots,
  persistSessionSnapshot,
} from '../session/session-snapshot-store.js';
import {
  getFreshSessionRuntimeThread,
  hasFreshSessionRuntimeThread,
} from '../session/session-runtime-thread-store.js';
import {
  clearSessionTurnFailure,
  releaseStaleDecidingSessionRecordsForUser,
  releaseStaleDecidingSessionRecordsForUserThrottled,
} from '../session/session-runtime-state.js';
import {
  listSessionMessagesV2,
  readSessionMessagesWithRuntimeSplit,
  v2ToV1Message,
} from '../message/message-v2-adapter.js';
import { decodeCursor, pageMessagesWithParts } from '../message/message-store-v2.js';
import {
  rollbackSessionTurn,
  RollbackScopeLimitExceededError,
} from '../session/session-turn-rollback.js';
import { publishSessionRolledBackEvent } from '../handoff/bus/team-events-bus.js';
import { countMessagesBySessionIds, countUserMessages } from '../message/message-store-v2.js';
import { mergeRuntimeSafeSessionMessages } from '../session/runtime-safe-message-merge.js';
import { buildWorkflowRuntimeState } from '../session/workflow-runtime-state.js';
import { logGatewayError, logGatewayWarn } from '../infra/gateway-logger.js';
import { resolveCreatedSessionModelConfig } from '../session/created-session-model-config.js';
// 用户级 hooks 的 `SessionStart`。fire-and-forget——建会话的按钮不该等一条脚本跑完。
import { dispatchSessionStartHook } from '../hooks/lifecycle-hooks.js';

const createSessionSchema = z.object({
  metadata: z.record(z.unknown()).optional().default({}),
  workingDirectory: z.string().optional(),
  resolveModelConfig: z
    .object({ useDefaultModel: z.boolean(), useDefaultThinking: z.boolean() })
    .optional(),
});

export interface SessionRow {
  id: string;
  user_id: string;
  /**
   * 历史遗留的大字段(导入会话可含数百 KB)。状态读模型从不读取它,故按需从 SELECT
   * 中跳过(`buildSafeSessionSelectColumns({ includeMessages: false })`),缺席时为 undefined。
   */
  messages_json?: string;
  state_status: string;
  paused?: number | null;
  metadata_json: string;
  title: string | null;
  created_at: string;
  updated_at: string;
  /**
   * Team layering parent link. This is a real `sessions` COLUMN (set by
   * `createTeamSession`), deliberately distinct from `metadata.parentSessionId`
   * (the subagent message-tree link). Optional here because most SELECTs in
   * this file don't project it; the session-delete path explicitly does so the
   * deletion tree can follow team children (pm1/pm2/executor/reviewer).
   */
  team_parent_session_id?: string | null;
  /**
   * Team layering semantics (reception/pm1/pm2/executor/reviewer). Real column,
   * projected by the recovery / single-session SELECTs so the team page can
   * render the reception empty-state card + init checklist (which gate on
   * role_layer === 'reception'). Most other SELECTs omit it → optional.
   */
  role_layer?: string | null;
  /** Team L1.3 substate machine position. Real column, optionally projected. */
  substate?: string | null;
  /**
   * Session Recovery Enhancement: 会话元数据扩展字段 (2026-08-14)
   * 以下字段用于 Claude Code 兼容的会话恢复功能
   */
  agent_name?: string | null;
  agent_color?: string | null;
  agent_setting?: string | null;
  custom_title?: string | null;
  tag?: string | null;
  mode?: 'normal' | 'coordinator' | null;
  worktree_session?: string | null;
  pr_number?: number | null;
  pr_url?: string | null;
  pr_repository?: string | null;
  /** 最近一轮的终态结果；`null` / 缺列 = 没有可报的结果。 */
  last_turn_status?: string | null;
}

interface RecoveryPermissionRequestRow {
  created_at: string;
  decision: 'once' | 'session' | 'permanent' | 'reject' | null;
  id: string;
  preview_action: string | null;
  /** 待执行内容原文（仅 `run_code` 填）；旧库 / 旧行可能为 null。 */
  code_preview: string | null;
  reason: string;
  risk_level: 'low' | 'medium' | 'high';
  scope: string;
  session_id: string;
  status: 'pending' | 'approved' | 'rejected' | 'consumed';
  tool_name: string;
}

interface RecoveryQuestionRequestRow {
  created_at: string;
  id: string;
  questions_json: string;
  session_id: string;
  status: 'pending' | 'answered' | 'dismissed';
  title: string;
  tool_name: string;
}

const snapshotCompareQuerySchema = z.object({
  from: z.string().min(1),
  to: z.string().min(1),
  includeText: z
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
    .default(false),
});

const fileChangesQuerySchema = z.object({
  includeText: z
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
    .default(false),
});

const searchSessionsQuerySchema = z.object({
  limit: z
    .preprocess((value) => {
      if (typeof value === 'string' && value.trim().length > 0) {
        return Number(value);
      }
      return value;
    }, z.number().int().min(1).max(20).optional())
    .default(8),
  q: z.string().trim().min(1),
});

const sessionMessageRatingSchema = z.object({
  notes: z.string().trim().max(500).optional(),
  rating: z.enum(['up', 'down']),
  reason: z.string().trim().max(120).optional(),
});

const restorePreviewSchema = z
  .object({
    backupId: z.string().min(1).optional(),
    includeText: z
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
      .default(false),
    snapshotRef: z.string().min(1).optional(),
  })
  .superRefine((value, ctx) => {
    if ((value.backupId ? 1 : 0) + (value.snapshotRef ? 1 : 0) !== 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: '必须且只能提供 backupId 或 snapshotRef 其中之一。',
        path: ['backupId'],
      });
    }
  });

const restoreApplySchema = z
  .object({
    backupId: z.string().min(1).optional(),
    forceConflicts: z.boolean().optional().default(false),
    includeText: z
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
      .default(false),
    snapshotRef: z.string().min(1).optional(),
  })
  .superRefine((value, ctx) => {
    if ((value.backupId ? 1 : 0) + (value.snapshotRef ? 1 : 0) !== 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: '必须且只能提供 backupId 或 snapshotRef 其中之一。',
        path: ['backupId'],
      });
    }
  });

const fileChangeReviewSchema = z
  .object({
    decision: z.enum(['accepted', 'rejected']),
    filePath: z.string().min(1),
    forceConflicts: z.boolean().optional().default(false),
    requestId: z.string().min(1),
  })
  .strict();

const fileChangeContentRevertSchema = z
  .object({
    // 仅用于审计（前端记录本次命中了哪些变更块），服务端不解释它。
    blockIds: z.array(z.string().min(1)).max(200).optional(),
    filePath: z.string().min(1),
    // 目标内容：客户端把选中的变更块换回 before 版本后的全文。
    nextContent: z.string().max(16 * 1024 * 1024),
    // 该文件当前最新一条 diff 记录的 request id，用于定位 workspace root 与归属。
    requestId: z.string().min(1),
  })
  .strict();

/**
 * 会话的文件变更摘要（/recovery 与 /status 都走它）。
 *
 * 只做**聚合读**：变更行用 SQL 的 COUNT / SUM / DISTINCT，快照只读标量元数据
 * （listSessionSnapshotSummaries，不加载 files_json）。旧实现为算同一份摘要，把
 * session_file_diffs 的全部行与 session_snapshots 的全部文件正文拉进内存再 reduce
 * ——在跑过几百次文件改动 / 大量 bash 的会话上，单次 /recovery 就要为这份摘要付出
 * 数十 MB 的读页与 JSON 解析，而它输出的只是一个几百字节的对象。
 */
function buildSessionFileChangesSummary(input: { sessionId: string; userId: string }) {
  const diffs = aggregateSessionFileDiffs({ sessionId: input.sessionId, userId: input.userId });
  const snapshots = listSessionSnapshotSummaries({
    sessionId: input.sessionId,
    userId: input.userId,
  });
  const sourceKinds = new Set<FileChangeSourceKind>(diffs.sourceKinds);
  for (const snapshot of snapshots) {
    for (const kind of snapshot.sourceKinds) {
      sourceKinds.add(kind);
    }
  }
  // latestSnapshotRef 在消费方语义里是「当前这一轮」，因此只有 request 快照能拿下它
  // （回滚产生的 scope: / backup: 快照不行）——与 buildSessionFileChangesProjection 同口径。
  const latestSnapshot = snapshots.find((snapshot) => snapshot.scopeKind === 'request');
  return {
    latestSnapshotAt: latestSnapshot?.createdAt,
    latestSnapshotRef: latestSnapshot?.snapshotRef,
    latestSnapshotScopeKind: latestSnapshot?.scopeKind,
    snapshotCount: snapshots.length,
    sourceKinds: [...sourceKinds],
    totalAdditions: diffs.totalAdditions,
    totalDeletions: diffs.totalDeletions,
    totalFileDiffs: diffs.totalFileDiffs,
    weakestGuaranteeLevel: deriveWeakestGuaranteeLevel([
      ...diffs.guaranteeLevels,
      ...snapshots.map((snapshot) => snapshot.guaranteeLevel),
    ]),
  };
}

interface SessionFileChangesSummaryAccumulator {
  latestSnapshotAt?: string;
  latestSnapshotRef?: string;
  latestSnapshotScopeKind?: 'request' | 'backup' | 'scope' | 'unknown';
  snapshotCount: number;
  sourceKinds: Set<FileChangeSourceKind>;
  totalAdditions: number;
  totalDeletions: number;
  totalFileDiffs: number;
  guaranteeLevels: Array<FileChangeGuaranteeLevel | undefined>;
}

function buildSessionFileChangesSummaries(input: {
  sessionIds: string[];
  userId: string;
}): Map<string, ReturnType<typeof buildSessionFileChangesSummary>> {
  const summaries = new Map<string, SessionFileChangesSummaryAccumulator>();
  for (const sessionId of input.sessionIds) {
    summaries.set(sessionId, {
      snapshotCount: 0,
      sourceKinds: new Set<FileChangeSourceKind>(),
      totalAdditions: 0,
      totalDeletions: 0,
      totalFileDiffs: 0,
      guaranteeLevels: [],
    });
  }
  if (input.sessionIds.length === 0) {
    return new Map();
  }

  for (const batchSessionIds of chunkSqliteBindValues(input.sessionIds)) {
    const placeholders = buildSqlitePlaceholders(batchSessionIds.length, ', ');
    const diffRows = sqliteAll<{
      additions: number;
      deletions: number;
      guarantee_level: string | null;
      session_id: string;
      source_kind: string | null;
    }>(
      `SELECT session_id, additions, deletions, source_kind, guarantee_level
       FROM session_file_diffs
       WHERE user_id = ? AND session_id IN (${placeholders})`,
      [input.userId, ...batchSessionIds],
    );
    for (const row of diffRows) {
      const summary = summaries.get(row.session_id);
      if (!summary) {
        continue;
      }
      summary.totalFileDiffs += 1;
      summary.totalAdditions += row.additions;
      summary.totalDeletions += row.deletions;
      if (
        row.source_kind === 'structured_tool_diff' ||
        row.source_kind === 'session_snapshot' ||
        row.source_kind === 'restore_replay' ||
        row.source_kind === 'workspace_reconcile' ||
        row.source_kind === 'manual_revert'
      ) {
        summary.sourceKinds.add(row.source_kind);
      }
      summary.guaranteeLevels.push(
        row.guarantee_level === 'strong' ||
          row.guarantee_level === 'medium' ||
          row.guarantee_level === 'weak'
          ? row.guarantee_level
          : undefined,
      );
    }

    const snapshotRows = sqliteAll<{
      client_request_id: string;
      created_at: string;
      session_id: string;
      summary_json: string;
    }>(
      // **不要改成 `json_extract(summary_json, '$.x')` 取单个键**。
      //
      // 实测（300 行 / 100 会话）：「整列 + 一次 JSON.parse」在历史大行上 p50 10.1ms、
      // 新写入小行上 0.45ms；改成 4 次 json_extract 后分别变成 11.0ms / 0.98ms
      // ——小行慢 2.2 倍。原因是 SQLite 的 json_extract 每次调用都要**重新解析整段
      // JSON 文本**，而 V8 的 JSON.parse 只解析一次。省下的那点字符串拷贝远不及
      // 多出来的解析成本。
      //
      // 真正的收益在**写入侧**：summary_json 已不再包含 requestIds / toolCallIds /
      // toolNames / backupBeforeRefs / backupAfterRefs 五个随文件数线性增长的大数组
      //（见 session-snapshot-store.ts 的 buildSnapshotSummary），新行只有 ~132 字节，
      // 一次 parse 几乎免费。这里保持原实现即可。
      `SELECT session_id, client_request_id, summary_json, created_at
       FROM session_snapshots
       WHERE user_id = ? AND session_id IN (${placeholders})
       ORDER BY created_at DESC, client_request_id DESC`,
      [input.userId, ...batchSessionIds],
    );
    for (const row of snapshotRows) {
      const summary = summaries.get(row.session_id);
      if (!summary) {
        continue;
      }
      let parsed: {
        additions?: unknown;
        deletions?: unknown;
        guaranteeLevel?: unknown;
        sourceKinds?: unknown;
        scopeKind?: unknown;
      };
      try {
        const value = JSON.parse(row.summary_json) as unknown;
        parsed = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
      } catch {
        parsed = {};
      }
      // 增删行数只按 session_file_diffs 累加,与单会话 buildSessionFileChangesProjection
      // 同口径:快照 summary_json 的 additions/deletions 正是由同一批 file diff 汇总而来
      // (buildSnapshotSummary),再累加一次会把列表页的总量翻倍。
      summary.snapshotCount += 1;
      if (Array.isArray(parsed.sourceKinds)) {
        for (const sourceKind of parsed.sourceKinds) {
          if (
            sourceKind === 'structured_tool_diff' ||
            sourceKind === 'session_snapshot' ||
            sourceKind === 'restore_replay' ||
            sourceKind === 'workspace_reconcile' ||
            sourceKind === 'manual_revert'
          ) {
            summary.sourceKinds.add(sourceKind);
          }
        }
      }
      summary.guaranteeLevels.push(
        parsed.guaranteeLevel === 'strong' ||
          parsed.guaranteeLevel === 'medium' ||
          parsed.guaranteeLevel === 'weak'
          ? parsed.guaranteeLevel
          : undefined,
      );
      // 「当前这一轮」只能由 request 快照拿下。scopeKind 优先取 summary 里的值，
      // 缺失时回落到 snapshot_ref 前缀推导（与 parseSnapshotScope 同口径）。
      const scopeKind =
        parsed.scopeKind === 'request' ||
        parsed.scopeKind === 'backup' ||
        parsed.scopeKind === 'scope'
          ? parsed.scopeKind
          : row.client_request_id.startsWith('req:')
            ? 'request'
            : row.client_request_id.startsWith('backup:')
              ? 'backup'
              : row.client_request_id.startsWith('scope:')
                ? 'scope'
                : 'request';
      if (!summary.latestSnapshotAt && scopeKind === 'request') {
        summary.latestSnapshotAt = row.created_at;
        summary.latestSnapshotRef = row.client_request_id;
        summary.latestSnapshotScopeKind = 'request';
      }
    }
  }

  return new Map(
    [...summaries.entries()].map(([sessionId, summary]) => [
      sessionId,
      {
        latestSnapshotAt: summary.latestSnapshotAt,
        latestSnapshotRef: summary.latestSnapshotRef,
        latestSnapshotScopeKind: summary.latestSnapshotScopeKind,
        snapshotCount: summary.snapshotCount,
        sourceKinds: [...summary.sourceKinds],
        totalAdditions: summary.totalAdditions,
        totalDeletions: summary.totalDeletions,
        totalFileDiffs: summary.totalFileDiffs,
        weakestGuaranteeLevel: summary.guaranteeLevels.includes('weak')
          ? 'weak'
          : summary.guaranteeLevels.includes('medium')
            ? 'medium'
            : summary.guaranteeLevels.includes('strong')
              ? 'strong'
              : undefined,
      },
    ]),
  );
}

/**
 * `GET /sessions/:sessionId` 的查询参数。
 *
 * `messages=false` 只回会话元数据(不读转录 / run event),供只需要
 * `metadata_json`(parentSessionId / workingDirectory / sshConnectionId)的调用方
 * 沿父链逐级解析时避免把每一级的全量转录都拉回来。缺省(含无法识别取值)按
 * 「包含消息」处理,保持既有行为。
 */
const sessionGetQuerySchema = z.object({
  // 宽容解析:无法识别的取值一律按「包含消息」处理,避免给既有 / 未来调用方带来
  // 看不见的 400(例如遗留客户端或新增查询参数的写法差异)。
  messages: z
    .string()
    .optional()
    .transform((value) => value !== '0' && value !== 'false'),
});

const sessionMessagesQuerySchema = z.object({
  // `before` 是 base64url 编码的分页游标,在边界层就校验「可解码且形状正确」:
  // 否则非法取值会穿透到 decodeCursor 的裸 JSON.parse,以 500 而非 400 暴露。
  before: z
    .string()
    .min(1)
    .max(500)
    .refine((value) => {
      try {
        const cursor = decodeCursor(value);
        return typeof cursor.time === 'number' && typeof cursor.id === 'string';
      } catch {
        return false;
      }
    }, '无效的分页游标。')
    .optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

/**
 * 只回「当前活跃线程」的 run event。
 *
 * run event 是流式重放缓存:已完成轮次的工具结果已落在 message 里,历史事件冗余;
 * 前端唯一消费者 `recoverActiveAssistantStream` 也只取**最新 run**。空闲会话回空,
 * 避免把整个 replay 日志(每个 delta chunk 一行,长会话可达数万行)全量读出并逐行
 * `JSON.parse` —— 这正是 `GET /sessions/:id` 此前的同步阻塞主因。
 */
function listActiveSessionRunEvents(input: { sessionId: string; userId: string }): RunEvent[] {
  const activeThread = getFreshSessionRuntimeThread(input);
  if (!activeThread) return [];
  return listSessionRunEventsByRequest({
    sessionId: input.sessionId,
    clientRequestId: activeThread.clientRequestId,
  });
}

function toPublicFileDiff(
  diff: ReturnType<typeof listSessionFileDiffs>[number],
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
      };
}

function buildReviewDecisionIndex(
  decisions: SessionFileReviewDecisionRecord[],
): Map<string, SessionFileReviewDecisionRecord> {
  const index = new Map<string, SessionFileReviewDecisionRecord>();
  for (const decision of decisions) {
    index.set(`${decision.requestId}\u0000${decision.filePath}`, decision);
  }
  return index;
}

function withFileReview<T extends { file: string; requestId?: string }>(
  diff: T,
  index: Map<string, SessionFileReviewDecisionRecord>,
): T & { reviewStatus?: SessionFileReviewDecision; revertRequestId?: string | null } {
  const review = diff.requestId ? index.get(`${diff.requestId}\u0000${diff.file}`) : undefined;
  if (!review) {
    return diff;
  }
  return {
    ...diff,
    reviewStatus: review.decision,
    revertRequestId: review.revertRequestId,
  };
}

function buildFileChangesSummaryWithReview(
  summary: ReturnType<typeof buildSessionFileChangesProjection>['summary'],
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

function toPublicSnapshot(input: {
  includeText: boolean;
  snapshot: {
    clientRequestId?: string;
    createdAt: string;
    files?: ReturnType<typeof listSessionFileDiffs>;
    scopeKind: 'request' | 'backup' | 'scope' | 'unknown';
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

function toPublicBackup(input: {
  backup: ReturnType<typeof getSessionFileBackup> extends infer T ? Exclude<T, null> : never;
}) {
  return {
    backupId: input.backup.backupId,
    kind: input.backup.kind,
    filePath: input.backup.filePath,
    contentHash: input.backup.contentHash,
    contentTier: input.backup.contentTier,
    ...(input.backup.contentFormat ? { contentFormat: input.backup.contentFormat } : {}),
    ...(input.backup.sourceTool ? { sourceTool: input.backup.sourceTool } : {}),
    ...(input.backup.requestId ? { requestId: input.backup.requestId } : {}),
    ...(input.backup.toolCallId ? { toolCallId: input.backup.toolCallId } : {}),
    ...(input.backup.createdAt ? { createdAt: input.backup.createdAt } : {}),
  };
}

async function buildHashValidationForPreview(input: {
  currentContent: string;
  currentExists: boolean;
  expectedAfter: string;
  expectedBefore?: string;
  safePath?: string;
  validPath: boolean;
}) {
  if (!input.validPath || !input.currentExists) {
    return { available: false };
  }

  try {
    if (!input.safePath) {
      return { available: false };
    }
    const hashes = await new HashAnchoredEditorImpl().computeLineHashes(input.safePath);
    return {
      available: true,
      lineCount: hashes.length,
      matchesExpectedAfter: input.currentContent === input.expectedAfter,
      ...(input.expectedBefore !== undefined
        ? { matchesExpectedBefore: input.currentContent === input.expectedBefore }
        : {}),
    };
  } catch {
    return { available: false };
  }
}

function toWorkspaceRelativeCandidate(rootPath: string, filePath: string): string {
  const resolvedRoot = resolve(rootPath);
  const resolvedPath = isAbsolute(filePath) ? resolve(filePath) : resolve(join(rootPath, filePath));
  if (resolvedPath.startsWith(`${resolvedRoot}/`)) {
    return resolvedPath.slice(resolvedRoot.length + 1);
  }
  return filePath.replace(/^\//, '');
}

async function buildWorkspaceReviewSummary(input: { filePaths: string[]; workspaceRoot: string }) {
  const review = await listWorkspaceReviewChangesWithAvailability(input.workspaceRoot);
  if (!review.available) {
    return {
      available: false,
      reason: review.reason,
      workspaceRoot: input.workspaceRoot,
      dirtyCount: 0,
      conflicts: [] as Array<Record<string, unknown>>,
    };
  }
  const changePaths = new Map(
    review.changes.flatMap((change) => {
      const entries: Array<[string, typeof change]> = [[change.path, change]];
      if (change.oldPath) {
        entries.push([change.oldPath, change]);
      }
      return entries;
    }),
  );
  const conflicts = input.filePaths.flatMap((filePath) => {
    const change = changePaths.get(toWorkspaceRelativeCandidate(input.workspaceRoot, filePath));
    return change ? [{ filePath, change }] : [];
  });
  return {
    available: true,
    workspaceRoot: input.workspaceRoot,
    dirtyCount: review.changes.length,
    conflicts,
  };
}

function resolveRestoreTargetPath(input: {
  filePath: string;
  workspaceRoot: string;
}): string | null {
  // Anchor every restore/revert target to the session workspace root: absolute
  // paths outside the root and `..` traversal both resolve to null here instead
  // of being trusted verbatim (the non-restricted workspace mode used to return
  // any absolute path).
  return resolveWorkspaceEntryPath(input.filePath, input.workspaceRoot);
}

const FILE_REVERT_CLIENT_REQUEST_ID_PREFIX = 'file-revert-';

function buildFileRevertClientRequestId(input: {
  filePath: string;
  requestId: string;
  sessionId: string;
}): string {
  const digest = createHash('sha256')
    .update(`${input.sessionId}\u0000${input.requestId}\u0000${input.filePath}`)
    .digest('hex')
    .slice(0, 32);
  return `${FILE_REVERT_CLIENT_REQUEST_ID_PREFIX}${digest}`;
}

const FILE_CONTENT_REVERT_CLIENT_REQUEST_ID_PREFIX = 'file-block-revert-';

/**
 * 块级回滚的确定性 id。
 *
 * 与整文件回滚不同，这里要按**目标内容**哈希：同一文件的不同块回滚会产生不同结果，
 * 而重复提交同一块（网络重试 / 双击）必须收敛到同一行，不能落两条 manual_revert。
 */
function buildFileContentRevertClientRequestId(input: {
  filePath: string;
  nextContent: string;
  sessionId: string;
}): string {
  const digest = createHash('sha256')
    .update(`${input.sessionId}\u0000${input.filePath}\u0000${input.nextContent}`)
    .digest('hex')
    .slice(0, 32);
  return `${FILE_CONTENT_REVERT_CLIENT_REQUEST_ID_PREFIX}${digest}`;
}

/**
 * L3: resolve the canonical (symlink-free) target for a workspace write.
 *
 * Walks up to the deepest existing ancestor, realpaths it, re-appends the
 * not-yet-existing tail, and returns null when the canonical target escapes the
 * workspace root. Callers MUST write to the returned path so the check and the
 * write cannot diverge, and SHOULD call this immediately before the write to
 * shrink the TOCTOU window.
 */
async function resolveWorkspaceWritePath(input: {
  safePath: string;
  workspaceRoot: string;
}): Promise<string | null> {
  const realRoot = await fsp.realpath(input.workspaceRoot).catch(() => null);
  if (!realRoot) {
    return null;
  }
  let probe = input.safePath;
  let missingTail = '';
  for (;;) {
    const real = await fsp.realpath(probe).catch(() => null);
    if (real) {
      const canonicalPath = missingTail ? join(real, missingTail) : real;
      return isPathWithinRoot(canonicalPath, realRoot) ? canonicalPath : null;
    }
    const parent = dirname(probe);
    if (!parent || parent === probe) {
      return null;
    }
    const segment = basename(probe);
    missingTail = missingTail ? join(segment, missingTail) : segment;
    probe = parent;
  }
}

async function isRealPathWithinWorkspaceRoot(input: {
  safePath: string;
  workspaceRoot: string;
}): Promise<boolean> {
  return (await resolveWorkspaceWritePath(input)) !== null;
}

async function rollbackRevertFileWrite(input: {
  backupBeforeRef?: FileBackupRef;
  clientRequestId: string;
  currentContent: string;
  currentExists: boolean;
  deleteFile: boolean;
  safePath: string;
  sessionId: string;
  userId: string;
}): Promise<void> {
  if (input.currentExists) {
    const backupContent = input.backupBeforeRef
      ? await readSessionFileBackupContent({
          backupId: input.backupBeforeRef.backupId,
          sessionId: input.sessionId,
          userId: input.userId,
        })
      : null;
    await fsp.mkdir(dirname(input.safePath), { recursive: true });
    await fsp.writeFile(input.safePath, backupContent ?? input.currentContent, 'utf8');
  } else if (!input.deleteFile) {
    await fsp.rm(input.safePath, { force: true });
  }
  deleteRequestFileDiffs({
    clientRequestId: input.clientRequestId,
    sessionId: input.sessionId,
    userId: input.userId,
  });
}

async function readWorkspaceContentForPreview(input: {
  filePath: string;
  workspaceRoot: string;
  // When true, a non-ENOENT read error (EACCES / EISDIR / EIO / ELOOP) degrades
  // to "absent" + warn instead of throwing. Set ONLY on the read-only
  // validate/preview path so one unreadable file can't reject the whole
  // `Promise.all(snapshot.files.map(...))` and 500 the entire preview (§0.95
  // class). The restore-APPLY path must leave this false (default): there the
  // read feeds the before-write backup, so silently treating an
  // unreadable-but-existing file as absent would overwrite it without a backup.
  tolerateUnreadable?: boolean;
}): Promise<{
  content: string;
  exists: boolean;
  safePath?: string;
  validPath: boolean;
}> {
  const safePath = resolveRestoreTargetPath(input);
  if (!safePath) {
    return { validPath: false, exists: false, content: '' };
  }
  try {
    return {
      validPath: true,
      exists: true,
      content: await fsp.readFile(safePath, 'utf8'),
      safePath,
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return { validPath: true, exists: false, content: '', safePath };
    }
    if (input.tolerateUnreadable) {
      logGatewayWarn(
        `[sessions] 恢复预览读取工作区文件失败（${code ?? 'unknown'}），按缺失处理：${input.filePath}`,
      );
      return { validPath: true, exists: false, content: '', safePath };
    }
    throw error;
  }
}

type RestorePreviewFile = {
  changed: boolean;
  currentExists: boolean;
  deleteFile: boolean;
  diff: ReturnType<typeof buildFileDiff>;
  filePath: string;
  hashValidation: Awaited<ReturnType<typeof buildHashValidationForPreview>>;
  targetContent: string;
  validPath: boolean;
  safePath?: string;
};

async function buildBackupRestorePreviewState(input: {
  backup: Exclude<ReturnType<typeof getSessionFileBackup>, null>;
  backupContent: string | null;
  includeText: boolean;
  workspaceRoot: string;
  // Read-only validate/preview routes set this so one unreadable file degrades
  // instead of 500ing the whole preview; the apply route leaves it false.
  tolerateUnreadable?: boolean;
}) {
  const current = await readWorkspaceContentForPreview({
    filePath: input.backup.filePath,
    workspaceRoot: input.workspaceRoot,
    ...(input.tolerateUnreadable ? { tolerateUnreadable: true } : {}),
  });
  const diff = buildFileDiff({
    file: input.backup.filePath,
    before: current.content,
    after: input.backupContent ?? '',
  });
  const hashValidation = await buildHashValidationForPreview({
    safePath: current.safePath,
    validPath: current.validPath,
    currentExists: current.exists,
    currentContent: current.content,
    expectedAfter: input.backupContent ?? '',
  });
  const workspaceReview = await buildWorkspaceReviewSummary({
    workspaceRoot: input.workspaceRoot,
    filePaths: [input.backup.filePath],
  });

  return {
    canRestore: current.validPath && input.backupContent !== null,
    current,
    diff,
    hashValidation,
    preview: {
      changed: diff.before !== diff.after,
      diff: input.includeText ? diff : toPublicFileDiff(diff, false),
    },
    workspaceReview,
  };
}

async function buildSnapshotRestorePreviewState(input: {
  includeText: boolean;
  snapshot: Exclude<ReturnType<typeof getSessionSnapshotByRef>, null>;
  workspaceRoot: string;
  // Read-only validate/preview routes set this so one unreadable file degrades
  // instead of 500ing the whole preview; the apply route leaves it false.
  tolerateUnreadable?: boolean;
}) {
  const previews: RestorePreviewFile[] = await Promise.all(
    input.snapshot.files.map(async (file) => {
      const current = await readWorkspaceContentForPreview({
        filePath: file.file,
        workspaceRoot: input.workspaceRoot,
        ...(input.tolerateUnreadable ? { tolerateUnreadable: true } : {}),
      });
      const diff = buildFileDiff({
        file: file.file,
        before: current.content,
        after: file.after,
      });
      const hashValidation = await buildHashValidationForPreview({
        safePath: current.safePath,
        validPath: current.validPath,
        currentExists: current.exists,
        currentContent: current.content,
        expectedAfter: file.after,
        expectedBefore: file.before,
      });
      return {
        filePath: file.file,
        targetContent: file.after,
        validPath: current.validPath,
        currentExists: current.exists,
        safePath: current.safePath,
        deleteFile: file.status === 'deleted',
        changed: diff.before !== diff.after,
        diff,
        hashValidation,
      };
    }),
  );

  const workspaceReview = await buildWorkspaceReviewSummary({
    workspaceRoot: input.workspaceRoot,
    filePaths: input.snapshot.files.map((file) => file.file),
  });

  return {
    canRestore: previews.every((preview) => preview.validPath),
    previews,
    workspaceReview,
    responsePreview: previews.map((preview) => ({
      changed: preview.changed,
      currentExists: preview.currentExists,
      validPath: preview.validPath,
      hashValidation: preview.hashValidation,
      diff: input.includeText ? preview.diff : toPublicFileDiff(preview.diff, false),
    })),
  };
}

async function applyFileWriteOperation(input: {
  clientRequestId: string;
  currentContent: string;
  currentExists: boolean;
  deleteFile: boolean;
  filePath: string;
  requestId: string;
  safePath?: string;
  sessionId: string;
  sourceKind: FileChangeSourceKind;
  targetContent: string;
  toolCallId: string;
  toolName: string;
  userId: string;
  validPath: boolean;
}): Promise<FileDiffContent> {
  if (!input.validPath || !input.safePath) {
    throw new Error(`Invalid restore path: ${input.filePath}`);
  }

  const backupBeforeRef = input.currentExists
    ? await captureBeforeWriteBackup({
        sessionId: input.sessionId,
        userId: input.userId,
        requestId: input.requestId,
        toolCallId: input.toolCallId,
        toolName: input.toolName,
        filePath: input.filePath,
        content: input.currentContent,
        kind: 'before_write',
      })
    : undefined;

  if (input.deleteFile) {
    await fsp.rm(input.safePath, { force: true });
  } else {
    await fsp.mkdir(dirname(input.safePath), { recursive: true });
    await fsp.writeFile(input.safePath, input.targetContent, 'utf8');
  }

  return {
    ...buildFileDiff({
      file: input.filePath,
      before: input.currentContent,
      after: input.targetContent,
    }),
    clientRequestId: input.clientRequestId,
    requestId: input.requestId,
    toolName: input.toolName,
    toolCallId: input.toolCallId,
    sourceKind: input.sourceKind,
    guaranteeLevel: 'strong',
    ...(backupBeforeRef ? { backupBeforeRef } : {}),
  };
}

async function applyRestoreOperations(input: {
  clientRequestId: string;
  operations: Array<{
    currentContent: string;
    currentExists: boolean;
    deleteFile: boolean;
    filePath: string;
    safePath?: string;
    targetContent: string;
    validPath: boolean;
  }>;
  sessionId: string;
  userId: string;
  workspaceRoot?: string;
}) {
  const requestId = `restore-apply:${input.clientRequestId}`;
  const diffs: FileDiffContent[] = [];

  for (const operation of input.operations) {
    diffs.push(
      await applyFileWriteOperation({
        clientRequestId: input.clientRequestId,
        currentContent: operation.currentContent,
        currentExists: operation.currentExists,
        deleteFile: operation.deleteFile,
        filePath: operation.filePath,
        requestId,
        safePath: operation.safePath,
        sessionId: input.sessionId,
        sourceKind: 'restore_replay',
        targetContent: operation.targetContent,
        toolCallId: 'restore-apply',
        toolName: 'restore_apply',
        userId: input.userId,
        validPath: operation.validPath,
      }),
    );
  }

  await persistSessionFileDiffs({
    sessionId: input.sessionId,
    userId: input.userId,
    clientRequestId: input.clientRequestId,
    requestId,
    toolName: 'restore_apply',
    toolCallId: 'restore-apply',
    sourceKind: 'restore_replay',
    guaranteeLevel: 'strong',
    diffs,
    ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
  });
  persistSessionSnapshot({
    sessionId: input.sessionId,
    userId: input.userId,
    snapshotRef: createRequestSnapshotRef(input.clientRequestId),
    fileDiffs: diffs,
  });

  return { clientRequestId: input.clientRequestId, diffs };
}

/**
 * 仅网关内部自用、客户端从不消费的 `metadata` 大字段。
 *
 * `workspaceCtxSnapshot`（会话开始时冻结的 `buildWorkspaceContext` 输出）单条实测
 * 平均 96KB、最高 139KB，压缩摘要类字段各 18~25KB。它们**只被网关自己的读取器**
 * 使用（`readWorkspaceContextSnapshot` 等直接读库，不经过本投影），而
 * `apps/web` / `apps/desktop` / `apps/mobile` / `packages/shared-ui` /
 * `packages/web-client` 对这些键全仓零引用。
 *
 * 它们此前随 `SELECT metadata_json` 整列下发：`GET /sessions?limit=100` 在真实环境
 * 实测响应体 **9.4MB**，其中 99.6% 是这些键。侧栏以 `limit=100` 常态轮询该端点，
 * 等于每次刷新都传近 9MB 死数据，服务端还要为它付出整列页 IO（`list-query` p50 66.8ms）。
 * 在 SQL 层剔除后响应体降到 0.14MB（63 倍），页读取同步变小。
 *
 * **新增此类「网关内部状态」字段时必须同时登记到这里**——漏登不会报错、不会让测试
 * 失败，只会让列表响应悄悄变大。回归：`__tests__/routes/session-list-metadata-projection.test.ts`。
 */
const GATEWAY_INTERNAL_METADATA_KEYS = [
  'workspaceCtxSnapshot',
  'lastCompactionSummary',
  'lastCompactionLlmSummary',
  'lastCompactionDerivedSummary',
  'compactionMemory',
  'toolInvokeAllowlist',
  'delegatedSystemPrompt',
  'pinnedSkillsSnapshot',
] as const;

/**
 * `metadata_json` 的对外投影：在库里就剔除网关内部大字段，客户端拿不到、也就不必传。
 *
 * `CASE WHEN json_valid(...)` 守卫不可省略：`json_remove` 对非法 JSON 会直接抛
 * "malformed JSON"，而库里的脏行（崩溃中断写入 / 手工改库）不该让整个列表 500。
 * 非法行原样返回，与 `sanitizeSessionMetadataJson` 的容错口径一致。
 */
const PROJECTED_METADATA_COLUMN = (() => {
  const removePaths = GATEWAY_INTERNAL_METADATA_KEYS.map((key) => `'$.${key}'`).join(', ');
  return `CASE WHEN json_valid(metadata_json) = 1 THEN json_remove(metadata_json, ${removePaths}) ELSE metadata_json END AS metadata_json`;
})();

/**
 * 构建 sessions 表的安全 SELECT 列列表。
 *
 * 旧数据库可能缺少 Team Phase B 新增的列（role_layer、team_parent_session_id、
 * substate 等）。直接 SELECT 这些列会抛 "no such column" 异常，导致整个
 * recovery API 返回 500。此函数在运行时检测列是否存在，只 SELECT 实际
 * 存在的列，让旧数据库上的查询也能正常工作（缺失列的字段值为 undefined）。
 *
 * migrate() 的 ensureTeamSchemaSafe() 兜底块会补上这些列，但为了在
 * migrate 尚未执行或部分失败的过渡期内保持可用性，这里仍做防御。
 *
 * `metadata_json` **不是原列**，而是 `PROJECTED_METADATA_COLUMN` 的投影结果。
 * 需要完整原始 metadata 的路径（目前没有）必须显式传 `includeGatewayMetadata: true`，
 * 否则会拿到剔除了网关内部大字段的版本——这是刻意的默认值，见
 * `GATEWAY_INTERNAL_METADATA_KEYS` 的说明。
 */
function buildSafeSessionSelectColumns(options?: {
  includeGatewayMetadata?: boolean;
  includeMessages?: boolean;
}): string {
  const baseColumns = [
    'id',
    'user_id',
    // `messages_json` 是历史遗留的大字段(导入会话可含数百 KB)。状态读模型从不读取它,
    // 允许调用方按需跳过,避免把整列大字段读进内存。默认保留以不影响既有调用点。
    ...(options?.includeMessages === false ? [] : ['messages_json']),
    'state_status',
    options?.includeGatewayMetadata === true ? 'metadata_json' : PROJECTED_METADATA_COLUMN,
    'title',
    // 时间列一律投影为**带 `Z` 的 ISO 8601**：库里的 `datetime('now')` 是 UTC、
    // 空格分隔、无时区后缀，客户端 `new Date(str)` 会按本地时区解释（东八区下整体
    // 少 8 小时）。SQLite 对无后缀文本一律按 UTC 解释，因此 `strftime` 与本机时区
    // 无关，输出即真实时刻（源值为 NULL 时仍为 NULL）。改这里等于一次修好所有
    // 消费方（Web / 桌面 / 移动端 / 第三方脚本）——不要把时间改成"显示层再减 8 小时"。
    `strftime('%Y-%m-%dT%H:%M:%SZ', created_at) AS created_at`,
    `strftime('%Y-%m-%dT%H:%M:%SZ', updated_at) AS updated_at`,
  ];
  const optionalColumns = [
    'team_parent_session_id',
    'role_layer',
    'substate',
    'handoff_state',
    'structural_depth',
    'execution_depth',
    'paused',
    'last_heartbeat',
    // Session Recovery Enhancement: 会话元数据扩展字段
    'agent_name',
    'agent_color',
    'agent_setting',
    'custom_title',
    'tag',
    'mode',
    'worktree_session',
    'pr_number',
    'pr_url',
    'pr_repository',
    // 最近一轮结果（completed / cancelled / error）。旧库缺列时自动跳过。
    'last_turn_status',
  ];
  return buildSafeSessionColumns(baseColumns, optionalColumns, resolveExistingSessionColumns());
}

/**
 * `PRAGMA table_info(sessions)` 的结果在进程内视为不变(`migrate()` 在 `app.listen` 之前完成),
 * 而 `buildSafeSessionSelectColumns` 每次请求会被调用多次(含 reconcile 的逐会话刷新、
 * `/status` / `/recovery` 的多处 SELECT),缓存掉 PRAGMA 是纯去重,不改变任何列集合。
 */
let cachedExistingSessionColumns: Set<string> | null = null;

function resolveExistingSessionColumns(): Set<string> {
  if (cachedExistingSessionColumns === null) {
    cachedExistingSessionColumns = new Set(
      sqliteAll<{ name: string }>('PRAGMA table_info(sessions)').map((row) => row.name),
    );
  }
  return cachedExistingSessionColumns;
}

function buildSafeSessionColumns(
  baseColumns: string[],
  optionalColumns: string[],
  existing: ReadonlySet<string>,
): string {
  const safeColumns = [...baseColumns];
  for (const col of optionalColumns) {
    if (existing.has(col)) {
      safeColumns.push(col);
    }
  }
  return safeColumns.join(', ');
}

function collectAncestorSessionIds(
  sessionsById: ReadonlyMap<string, SessionRow>,
  sessionId: string,
): string[] {
  const collectedSessionIds: string[] = [];
  const visited = new Set<string>();
  const queue = [sessionId];

  while (queue.length > 0) {
    const currentSessionId = queue.shift();
    if (!currentSessionId || visited.has(currentSessionId)) {
      continue;
    }

    collectedSessionIds.push(currentSessionId);
    visited.add(currentSessionId);

    const currentSession = sessionsById.get(currentSessionId);
    if (!currentSession) {
      continue;
    }

    for (const parentSessionId of getSessionParentIds(currentSession)) {
      if (!visited.has(parentSessionId)) {
        queue.push(parentSessionId);
      }
    }
  }

  return collectedSessionIds;
}

function listSessionTreeRows(input: {
  includeAncestors?: boolean;
  rootSessionId: string;
  userId: string;
}): SessionRow[] {
  const safeSessionCols = buildSafeSessionSelectColumns({ includeMessages: false });
  // 复用进程内缓存的列集合：/recovery 会被 1s / 2.5s 轮询，这里有 PRAGMA 就等于
  // 每拍多一次 schema 查询（buildSafeSessionSelectColumns 早已缓存同一份结果）。
  const hasTeamParentColumn = resolveExistingSessionColumns().has('team_parent_session_id');
  const parentPredicates = [
    ...(hasTeamParentColumn ? ['s.team_parent_session_id = tree.id'] : []),
    "(json_valid(s.metadata_json) = 1 AND json_extract(s.metadata_json, '$.parentSessionId') = tree.id)",
  ];
  const ancestorPredicates = [
    ...(hasTeamParentColumn ? ['child.team_parent_session_id = parent.id'] : []),
    "(json_valid(child.metadata_json) = 1 AND json_extract(child.metadata_json, '$.parentSessionId') = parent.id)",
  ];
  const query = input.includeAncestors
    ? `WITH RECURSIVE descendants(id) AS (
         SELECT ?
         UNION
         SELECT s.id FROM sessions s
         JOIN descendants tree ON ${parentPredicates.join(' OR ')}
         WHERE s.user_id = ?
       ), ancestors(id) AS (
         SELECT ?
         UNION
         SELECT parent.id FROM sessions parent
         JOIN sessions child ON child.user_id = parent.user_id
         JOIN ancestors tree ON tree.id = child.id
         WHERE parent.user_id = ? AND (${ancestorPredicates.join(' OR ')})
       )
       SELECT ${safeSessionCols} FROM sessions
       WHERE user_id = ? AND id IN (SELECT id FROM descendants UNION SELECT id FROM ancestors)
       ORDER BY updated_at DESC`
    : `WITH RECURSIVE session_tree(id) AS (
         SELECT ?
         UNION
         SELECT s.id FROM sessions s
         JOIN session_tree tree ON ${parentPredicates.join(' OR ')}
         WHERE s.user_id = ?
       )
       SELECT ${safeSessionCols} FROM sessions
       WHERE user_id = ? AND id IN (SELECT id FROM session_tree)
       ORDER BY updated_at DESC`;
  return sqliteAll<SessionRow>(
    query,
    input.includeAncestors
      ? [input.rootSessionId, input.userId, input.rootSessionId, input.userId, input.userId]
      : [input.rootSessionId, input.userId, input.userId],
  );
}

function getSessionParentIds(session: SessionRow): string[] {
  const parentIds = [
    parseSessionParentId(session.metadata_json),
    session.team_parent_session_id ?? null,
  ];
  return parentIds.filter(
    (parentId, index): parentId is string =>
      typeof parentId === 'string' &&
      parentId.length > 0 &&
      parentId !== session.id &&
      parentIds.indexOf(parentId) === index,
  );
}

function readRuntimeSessionParentSessionId(session: SessionRow): string | null {
  return session.team_parent_session_id ?? parseSessionParentId(session.metadata_json);
}

function loadSessionDeletionRows(rootSessionId: string, userId: string): SessionRow[] {
  return loadSessionDeletionTree<SessionRow>({
    columns: buildSafeSessionSelectColumns({ includeMessages: false }),
    hasTeamParentColumn: resolveExistingSessionColumns().has('team_parent_session_id'),
    rootSessionId,
    userId,
  });
}

/**
 * 任务图读取失败的降级闸门。
 *
 * 背景（SSH 开发场景）：会话绑定了 SSH 远端 POSIX 工作区时（`sshConnectionId`
 * 存在时 metadata 读路径会跳过本地 workspace roots 校验，路径被原样保留，见
 * session-workspace-metadata.ts 的 SSH 分支），若网关此刻运行在 Windows /
 * macOS 上，`resolveTaskGraphProjectRoot` 内部的
 * `assertWorkspacePathSupportedByCurrentHost` 会为**每个** graph session 抛
 * 「当前网关运行在 X，无法访问 POSIX 路径：…」。
 *
 * 注意：非 SSH 会话绑定的异地路径走不到这里 —— metadata 读路径的
 * `validateWorkspacePath` 会把它判为越界并直接删除该字段，`getSessionWorkingDirectory`
 * 返回 null，转而回退到本机根目录。因此触发前提是 SSH 绑定 + 跨 OS 网关。
 *
 * 该错误原本在 `buildMergedSessionTaskProjection` 的 `Promise.all` 里整体冒泡，
 * 命中全局 error-handler 的兜底分支被替换成「服务器内部错误。」，导致
 * `GET /sessions/:id/recovery` / `status` / `tasks` 三处一并 500 —— 而任务列表
 * 只是 recovery read model 的**附属数据**，会话消息本体完全可以正常渲染。
 *
 * 因此这里按 graph 粒度跳过并 warn：跨主机任务图读不到就降级为空列表，
 * 不牵连会话预览。真正需要任务数据的**写操作**走 `findVisibleTaskEntry`，
 * 那里仍以 `ApiError.badRequest` 明确拒绝。
 */
async function loadTaskGraphForRead(
  graphSessionId: string,
): Promise<Awaited<ReturnType<AgentTaskManagerImpl['loadOrCreate']>> | null> {
  try {
    return await taskManager.loadOrCreate(
      resolveTaskGraphProjectRoot(graphSessionId),
      graphSessionId,
    );
  } catch (error) {
    if (!isCrossHostWorkspaceError(error)) {
      throw error;
    }
    logGatewayWarn(
      `[sessions] 会话 ${graphSessionId} 的任务图位于其他设备的文件系统上，已降级为不返回任务：${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return null;
  }
}

function mergeTaskProjections(
  projections: ReadonlyArray<ReadonlyArray<SessionTaskResponse>>,
): SessionTaskResponse[] {
  const merged = new Map<string, SessionTaskResponse>();

  for (const projection of projections) {
    for (const task of projection) {
      const existing = merged.get(task.id);
      if (!existing || task.updatedAt > existing.updatedAt) {
        merged.set(task.id, task);
      }
    }
  }

  return Array.from(merged.values()).sort((left, right) => {
    if (left.createdAt !== right.createdAt) {
      return left.createdAt - right.createdAt;
    }

    if (left.depth !== right.depth) {
      return left.depth - right.depth;
    }

    return left.updatedAt - right.updatedAt;
  });
}

export async function buildMergedSessionTaskProjection(input: {
  includedSessionIds: ReadonlySet<string>;
  sessions: ReadonlyArray<SessionRow>;
  sessionId: string;
}): Promise<{ tasks: SessionTaskResponse[]; updatedAt: number }> {
  const sessionsById = new Map(input.sessions.map((session) => [session.id, session]));
  const visibleSessionIds = new Set<string>([
    ...collectAncestorSessionIds(sessionsById, input.sessionId),
    ...input.includedSessionIds,
  ]);
  const graphSessionIds = new Set<string>(visibleSessionIds);
  const childSessionIds = [...input.includedSessionIds].filter(
    (sessionId) => sessionId !== input.sessionId,
  );

  const parentSessionIds = childSessionIds
    .flatMap((childSessionId) => {
      const childRow = sessionsById.get(childSessionId);

      return childRow ? getSessionParentIds(childRow) : [];
    })
    .filter(
      (sessionId): sessionId is string => typeof sessionId === 'string' && sessionId.length > 0,
    );

  parentSessionIds.forEach((sessionId) => {
    graphSessionIds.add(sessionId);
  });

  const loadedGraphs = await Promise.all(
    Array.from(graphSessionIds).map(async (graphSessionId) => ({
      graph: await loadTaskGraphForRead(graphSessionId),
      graphSessionId,
    })),
  );
  // 跨主机不可访问的 graph 已在 loadTaskGraphForRead 内降级为 null，
  // 任务列表按剩余可见部分聚合，updatedAt 同理只取成功读到的 graph。
  const graphs = loadedGraphs.filter(
    (
      entry,
    ): entry is {
      graph: Awaited<ReturnType<AgentTaskManagerImpl['loadOrCreate']>>;
      graphSessionId: string;
    } => entry.graph !== null,
  );

  return {
    tasks: mergeTaskProjections(
      graphs.map(({ graph }) =>
        buildSessionTaskProjection(graph, input.sessionId, visibleSessionIds),
      ),
    ).map((task) => {
      if (!task.sessionId) {
        return task;
      }

      const taskSession = sessionsById.get(task.sessionId);
      if (!taskSession) {
        return task;
      }

      const taskSessionMetadata = parseSessionMetadataJson(taskSession.metadata_json);
      const terminalReason = taskSessionMetadata['terminalReason'];
      const timeoutSource = taskSessionMetadata['timeoutSource'];
      return {
        ...task,
        ...(typeof terminalReason === 'string' && terminalReason.length > 0
          ? { terminalReason }
          : {}),
        ...(timeoutSource === 'first_response' ? { timeoutSource } : {}),
      };
    }),
    updatedAt: graphs.reduce(
      (latestUpdatedAt, { graph }) => Math.max(latestUpdatedAt, graph.updatedAt),
      0,
    ),
  };
}

async function findVisibleTaskEntry(input: {
  includedSessionIds: ReadonlySet<string>;
  sessionId: string;
  sessions: ReadonlyArray<SessionRow>;
  taskId: string;
}): Promise<{
  graph: Awaited<ReturnType<AgentTaskManagerImpl['loadOrCreate']>>;
  graphSessionId: string;
  task: Awaited<ReturnType<AgentTaskManagerImpl['loadOrCreate']>>['tasks'][string];
} | null> {
  const sessionsById = new Map(input.sessions.map((session) => [session.id, session]));
  const visibleSessionIds = new Set<string>([
    ...collectAncestorSessionIds(sessionsById, input.sessionId),
    ...input.includedSessionIds,
  ]);
  const graphSessionIds = collectAncestorSessionIds(sessionsById, input.sessionId);

  for (const graphSessionId of graphSessionIds) {
    let graph: Awaited<ReturnType<AgentTaskManagerImpl['loadOrCreate']>>;
    try {
      graph = await taskManager.loadOrCreate(
        resolveTaskGraphProjectRoot(graphSessionId),
        graphSessionId,
      );
    } catch (error) {
      // 写操作路径不能静默降级：任务必须被真正定位到才能变更。
      // 但也不能让裸 Error 冒泡成 500 —— 转成 400 才能让前端挂出
      // 「切换工作区 / SSH 绑定」恢复入口（依赖该稳定文案判定）。
      if (!isCrossHostWorkspaceError(error)) {
        throw error;
      }
      throw ApiError.badRequest(
        error instanceof Error ? error.message : '当前设备无法访问该会话工作区。',
      );
    }
    const task = graph.tasks[input.taskId];
    if (!task) {
      continue;
    }

    if (task.sessionId && !visibleSessionIds.has(task.sessionId)) {
      continue;
    }

    return { graph, graphSessionId, task };
  }

  return null;
}

const childSessionQuerySchema = z.object({
  limit: z.coerce.number().min(1).max(50).default(20),
  offset: z.coerce.number().min(0).default(0),
});

const taskManager = new AgentTaskManagerImpl();
const SESSION_DELETE_STOP_TIMEOUT_MS = 1_500;
const SESSION_ROUTE_ERROR_MESSAGES = {
  backupNotFound: '目标备份不存在。',
  deleteBlocked: '仅当相关会话全部处于空闲状态时才能删除。',
  fileReviewBeforeUnavailable: '该文件变更缺少可恢复的原始内容，无法安全撤销。',
  fileReviewContentChanged: '文件内容在校验后发生变化，已中止撤销，请刷新后重试。',
  fileReviewDiffNotFound: '目标文件变更记录不存在。',
  fileReviewSessionBusy: '会话正在运行中，无法撤销文件变更，请等待当前回合结束后重试。',
  fileReviewUnsafePath: '目标文件路径不在允许范围内。',
  fileReviewWeakGuarantee: '该文件变更可信度不足，无法安全撤销。',
  fileReviewWorkspaceMismatch: '该文件变更属于其他工作区，无法在当前会话工作区中撤销。',
  messageNotFound: '目标消息不存在。',
  metadataInvalid: '会话元数据无效。',
  parentNotFound: '目标父会话不存在。',
  restoreBlocked: '当前工作区状态不满足恢复条件，暂不能应用恢复。',
  selfParent: '会话不能将自己设为父会话。',
  snapshotNotFound: '目标快照不存在。',
  taskNotCancellable: '当前任务状态不支持取消。',
  taskNotFound: '目标任务不存在。',
  workspaceForbidden: '工作区路径不在允许范围内。',
} as const;
const SESSION_PARENT_IMMUTABLE_ERROR = '当前会话已绑定父会话，不能直接修改。';

async function reconcileSessionRuntimeForResponse(
  session: SessionRow,
  userId: string,
  options?: { releaseStaleDeciding?: boolean },
): Promise<SessionRow> {
  // Per-session resilience: reconcileSessionRuntime does DB writes plus
  // finalizeChildTaskRun and can throw. This runs inside
  // `Promise.all(sessions.map(...))` for the main `/sessions` list and 7 other
  // routes, so one session's reconciliation failure used to reject the whole
  // batch and 500 the entire listing. Degrade to the already-loaded row (its
  // persisted state_status) + warn instead, mirroring the batch
  // `reconcileAllSessionRuntimes` which collects failures rather than aborting.
  let reconciliation: Awaited<ReturnType<typeof reconcileSessionRuntime>>;
  try {
    reconciliation = await reconcileSessionRuntime({
      releaseStaleDeciding: options?.releaseStaleDeciding,
      sessionId: session.id,
      userId,
    });
  } catch (error) {
    logGatewayWarn(
      `[sessions] 会话 ${session.id} 运行时协调失败，沿用持久状态：${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return session;
  }

  if (!reconciliation.status) {
    return session;
  }

  // 协调未写过 sessions 行时，重查必然拿回等价的一行 —— 直接复用调用方手里这行。
  // 活跃会话走 `hasLiveSignal` 分支并**恒**返回非 null status，旧实现在这里对会话
  // 及其每条祖先/子孙都多打一次 SELECT；`/recovery` 在 running 期间被 2.5s 轮询，
  // 团队会话树上这条冗余查询会被放大几十倍，且全程同步阻塞事件循环。
  if (!reconciliation.sessionRowChanged) {
    return session;
  }

  const refreshedSession = sqliteGet<SessionRow>(
    `SELECT ${buildSafeSessionSelectColumns()} FROM sessions WHERE id = ? AND user_id = ? LIMIT 1`,
    [session.id, userId],
  );
  if (refreshedSession) {
    return refreshedSession;
  }

  return {
    ...session,
    state_status: reconciliation.status,
  };
}

async function reconcileSessionRuntimeRowsForResponse(
  sessions: SessionRow[],
  userId: string,
  options?: { releaseStaleDeciding?: boolean },
): Promise<SessionRow[]> {
  if (sessions.length === 0) {
    return sessions;
  }

  // 单会话版的 `releaseStaleDeciding` 默认 true（每条会话 2 次探测）。批量版刻意不做
  // 单会话回收，因此未显式传 false 时先做一次**按用户**的批量释放：范围是当前批次的
  // 超集（语义只强不弱），但只花 2 次探测。用节流版是因为这些调用点里的
  // `/status` / `/recovery` 在会话活跃期间会 1.8–3s 轮询一次。
  if (options?.releaseStaleDeciding !== false) {
    releaseStaleDecidingSessionRecordsForUserThrottled(userId);
  }

  const outcome = await reconcileSessionRuntimesInBatch({ rows: sessions, userId });
  if (outcome.changedSessionIds.size === 0) {
    // 绝大多数请求走到这里：没有会话状态需要修正，列表行原样返回。
    return sessions;
  }

  const refreshedById = new Map(
    loadSessionRowsByIds([...outcome.changedSessionIds], userId).map((row) => [row.id, row]),
  );
  return sessions.map((session) => {
    const refreshed = refreshedById.get(session.id);
    // 用展开合并而不是整体替换：重查只取状态读模型的列，调用方传进来的行可能
    // 还带着别处读出的字段，不能因为一次状态刷新把它们抹掉。
    return refreshed ? { ...session, ...refreshed } : session;
  });
}

/**
 * 按 id 批量重查会话行（只取状态读模型需要的列，不读 `messages_json`）。
 *
 * 批量对账只回报**确实被改写**的会话，正常一轮里这个集合很小；这里按 id 批量取回，
 * 避免「逐条重查」把批量省下的往返又还回去。
 */
function loadSessionRowsByIds(sessionIds: readonly string[], userId: string): SessionRow[] {
  if (sessionIds.length === 0) {
    return [];
  }
  const columns = buildSafeSessionSelectColumns({ includeMessages: false });
  return chunkSqliteBindValues(sessionIds).flatMap((batchSessionIds) => {
    const placeholders = buildSqlitePlaceholders(batchSessionIds.length, ', ');
    return sqliteAll<SessionRow>(
      `SELECT ${columns} FROM sessions WHERE user_id = ? AND id IN (${placeholders})`,
      [userId, ...batchSessionIds],
    );
  });
}

function mapRecoveryPermissionRequestRow(row: RecoveryPermissionRequestRow) {
  return {
    requestId: row.id,
    sessionId: row.session_id,
    toolName: row.tool_name,
    scope: row.scope,
    reason: row.reason,
    riskLevel: row.risk_level,
    previewAction: row.preview_action ?? undefined,
    ...(row.code_preview ? { codePreview: row.code_preview } : {}),
    status: row.status,
    decision: row.decision ?? undefined,
    createdAt: row.created_at,
  };
}

// Corrupt-row tolerance (§0.89-§0.93 class): `questions_json` is persisted via
// `JSON.stringify`, but a crash mid-write / disk error / hand-edited DB can
// leave it invalid. This is used via `.map(...)` in the recovery listing, so a
// single corrupt row used to throw and 500 the whole pending-question recovery
// list. Return `null` + warn so the caller can skip the bad row.
function mapRecoveryQuestionRequestRow(row: RecoveryQuestionRequestRow) {
  let questions: unknown;
  try {
    questions = JSON.parse(row.questions_json) as unknown;
  } catch (error) {
    logGatewayWarn(
      `[sessions] 恢复提问请求 ${row.id} questions_json 解析失败，已跳过：${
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

function listRecoveryPermissionRequests(sessionIds: string[]) {
  if (sessionIds.length === 0) {
    return [];
  }

  const rows = chunkSqliteBindValues(sessionIds).flatMap((batchSessionIds) => {
    const placeholders = buildSqlitePlaceholders(batchSessionIds.length, ', ');
    return sqliteAll<RecoveryPermissionRequestRow>(
      `SELECT id, session_id, tool_name, scope, reason, risk_level, preview_action, code_preview, status, decision, created_at
       FROM permission_requests
       WHERE session_id IN (${placeholders}) AND status = 'pending'
       ORDER BY created_at ASC`,
      batchSessionIds,
    );
  });
  rows.sort((left, right) => left.created_at.localeCompare(right.created_at));
  return rows.map(mapRecoveryPermissionRequestRow);
}

function listRecoveryQuestionRequests(sessionIds: string[]) {
  if (sessionIds.length === 0) {
    return [];
  }

  const rows = chunkSqliteBindValues(sessionIds).flatMap((batchSessionIds) => {
    const placeholders = buildSqlitePlaceholders(batchSessionIds.length, ', ');
    return sqliteAll<RecoveryQuestionRequestRow>(
      `SELECT id, session_id, tool_name, title, questions_json, status, created_at
       FROM question_requests
       WHERE session_id IN (${placeholders}) AND status = 'pending'
       ORDER BY created_at ASC`,
      batchSessionIds,
    );
  });
  rows.sort((left, right) => left.created_at.localeCompare(right.created_at));
  return rows.flatMap((row) => {
    const mapped = mapRecoveryQuestionRequestRow(row);
    return mapped ? [mapped] : [];
  });
}

async function buildSessionStatusReadModel(input: { session: SessionRow; userId: string }) {
  const sessionId = input.session.id;
  const allSessions = listSessionTreeRows({ rootSessionId: sessionId, userId: input.userId });
  const descendantSessionIds = [...collectDescendantSessionIds(allSessions, sessionId)].filter(
    (candidateSessionId) => candidateSessionId !== sessionId,
  );
  const sessionRowsById = new Map(allSessions.map((session) => [session.id, session] as const));
  const descendantRows = descendantSessionIds
    .map((childSessionId) => sessionRowsById.get(childSessionId) ?? null)
    .filter((session): session is SessionRow => session !== null);

  // 移动端 chat 屏在会话活跃时以 1.8s 轮询本端点、空闲时退到 60s 兜底；无论哪一档，
  // 回收僵尸 deciding 都在入口做一次，而不是对子树里每条会话各做一次。
  releaseStaleDecidingSessionRecordsForUserThrottled(input.userId);

  const reconciledDescendants = await reconcileSessionRuntimeRowsForResponse(
    descendantRows,
    input.userId,
    { releaseStaleDeciding: false },
  );

  const children = reconciledDescendants.map((session) =>
    toPublicSessionResponse(
      {
        ...session,
        metadata_json: sanitizeSessionMetadataJson(session.metadata_json),
      },
      [], // Skip message queries for status endpoint
    ),
  );

  const relevantSessionIds = [sessionId, ...children.map((child) => child.id)];

  let tasks: SessionTaskResponse[] = [];
  if (descendantRows.length > 0) {
    const allRows = [input.session, ...reconciledDescendants];
    const includedSessionIds = new Set(allRows.map((s) => s.id));
    const projection = await buildMergedSessionTaskProjection({
      includedSessionIds,
      sessions: allRows,
      sessionId,
    });
    tasks = projection.tasks;
  }

  const activeThread = getFreshSessionRuntimeThread({ sessionId, userId: input.userId });

  return {
    /**
     * 会话运行态（持久化值）。
     *
     * `/status` 过去不返回它，于是客户端在**没收到 `session.state.changed` 事件**时
     * （页面刚打开、WS 一直不通）无从知道会话在跑还是空闲——只能等 recovery 全量
     * 或 15s 的列表刷新。补上之后，3s / 15s 的运行态探测就能直接对齐，不必依赖
     * 客户端「记不记得曾经收到过 running」。
     *
     * **调用方必须只在 `activeStream === null` 时用它修正会话状态**：本端正在跑时
     * 服务端必然有活跃流（起流即注册运行线程），而反过来「没有活跃流」**不等于**
     * 「持久化值已更新」——中间有一个很窄的窗口（刚起流、`state_status` 还没落库），
     * 那种时刻硬改会让 attach 准入失效、把刚起的流丢掉。
     */
    stateStatus:
      input.session.state_status === 'running' || input.session.state_status === 'paused'
        ? input.session.state_status
        : 'idle',
    activeStream: activeThread
      ? {
          clientRequestId: activeThread.clientRequestId,
          heartbeatAtMs: activeThread.heartbeatAtMs,
          lastSeq: getLatestSessionRunEventSeqByRequest({
            sessionId,
            clientRequestId: activeThread.clientRequestId,
          }),
          sessionId,
          startedAtMs: activeThread.startedAtMs,
        }
      : null,
    children,
    pendingPermissions: listRecoveryPermissionRequests(relevantSessionIds),
    pendingQuestions: listRecoveryQuestionRequests(relevantSessionIds),
    tasks,
    todoLanes: listSessionTodoLanes(sessionId),
    workflowRuntime: buildWorkflowRuntimeState(
      sanitizeSessionMetadataJson(input.session.metadata_json),
    ),
    // 执行槽位排队状态：`selfQueued` 是**本会话**是否在等槽位（由并发闸门精确登记，
    // 不是启发式推断）；其余字段是全局水位，供前端显示「前面还有多少」。
    // 与 `activeStream` 互补：排队中 `activeStream` 为 null（心跳尚未起），所以
    // 只看它会把「排队」误认为「空闲」。
    runQueue: {
      selfQueued: isSessionRunQueued(sessionId),
      ...readSessionRunConcurrencySnapshot(resolveSessionRunConcurrencyLimitForUser(input.userId)),
    },
  };
}

async function buildSessionRecoveryReadModel(input: {
  session: SessionRow;
  userId: string;
  messageLimit?: number;
  /**
   * **每个子会话**回多少条消息（按轮计，与 `messageLimit` 同口径）。
   *
   * - 缺省：沿用 `messageLimit`（改动前的行为，旧客户端不受影响）
   * - `0`：只回子会话元数据（`messages: []` + `messageCount`）
   * - `N > 0`：每子会话最近 N 轮
   *
   * 存在的理由：`/recovery` 只把子会话当预览，而 chat 页连预览正文都不读（只读
   * `title` / `state_status` / 条数），却要为每个子会话付一次完整转录的读库与传输。
   * 实测 22 个子代理的会话里这部分占响应体 94.5%（25.59 MiB 里 24.18 MiB）。
   */
  childTurnLimit?: number;
  /**
   * 增量续读游标（上次响应里的 `runEventCursor`）。
   *
   * 传了它就只回该 seq 之后的新事件，消费方自己把「已持有的前缀 + 本次增量」拼起来
   * ——正在进行的 run 每个 delta chunk 一行，scope 内行数随 run 时长只增不减，
   * 而 chat 页的 1s 快照轮询（远端运行中）每拍都要重建整轮流式预览：全量读把单拍
   * 成本绑定在「本轮已产生事件数」上，增量续读把它钉在「这一拍新增事件数」上。
   *
   * 仅在 `messageLimit`（hasTurnLimit）生效的活跃分支下有意义，且与 `runEventLimit`
   * 互斥：两者同时给出时以本参数为准（尾部截断会破坏「前缀 + 增量 = 全量」）。
   */
  runEventAfterSeq?: number;
  runEventLimit?: number;
  /**
   * 是否对 tool 输出做 recovery 瘦身，默认 true。
   *
   * 只有「要把这部分历史写回存储」这类必须拿到完整输出的调用方才传 false；
   * 常规读取一律走默认值（见 `slimMessagesForRecovery`）。
   */
  slim?: boolean;
  since?: number;
}) {
  // `/recovery` 被团队会话快照（2.5s）与子会话详情（2.5s）轮询，且下面会对子树跑
  // 两轮协调。回收僵尸 deciding 放在入口做一次，per-session 协调一律传 false。
  releaseStaleDecidingSessionRecordsForUserThrottled(input.userId);

  const reconciledSession = await reconcileSessionRuntimeForResponse(input.session, input.userId, {
    releaseStaleDeciding: false,
  });
  const sessionId = input.session.id;
  // `/recovery` 返回体同样经 `toPublicSessionResponse` 白名单构造(消息走 listSessionMessagesV2,
  // 不含 messages_json),因此与 `/status` 一样跳过该大字段:本扫描覆盖该用户全部会话。
  const sessions = listSessionTreeRows({
    includeAncestors: true,
    rootSessionId: sessionId,
    userId: input.userId,
  });
  const descendantSessionIds = [...collectDescendantSessionIds(sessions, sessionId)].filter(
    (candidateSessionId) => candidateSessionId !== sessionId,
  );
  const childRows = await reconcileSessionRuntimeRowsForResponse(
    descendantSessionIds
      .map((childSessionId) => sessions.find((session) => session.id === childSessionId) ?? null)
      .filter((session): session is SessionRow => session !== null),
    input.userId,
    { releaseStaleDeciding: false },
  );
  // 子会话消息预算与主会话**解耦**（`childTurnLimit`）。
  //
  // 缺省时沿用 `messageLimit`（与改动前完全一致，旧客户端不受影响）；显式给 `0`
  // 表示「只回子会话元数据」。`0` 这一档是给 chat 页用的：它只读子会话的
  // `title` / `state_status` / `updatedAt` / 消息条数，一个字节的消息正文都不消费，
  // 而实测一个 22 个子代理的会话里，子会话转录占整个响应 **94.5%**（25.59 MiB 里
  // 24.18 MiB）——公网单次 `/recovery` 因此要 8.5 秒，其中服务端读库 + 序列化 +
  // gzip 只是零头，绝大多数时间在传这 24 MiB 的死重量。
  //
  // 需要子会话完整转录的入口仍走 `GET /sessions/:id`（本接口只把子会话当预览，
  // 这是既有契约，见 agent-gateway/AGENTS.md）。
  const childTurnLimit =
    typeof input.childTurnLimit === 'number' && input.childTurnLimit >= 0
      ? input.childTurnLimit
      : typeof input.messageLimit === 'number' && input.messageLimit > 0
        ? input.messageLimit
        : undefined;
  // 条数一次批量取（`GROUP BY`），不要在每个子会话里各跑一次 COUNT：会话树上几十个
  // 子会话时那是几十次索引扫描，而它只为给 UI 显示「N 条消息」。
  const childMessageCounts = countMessagesBySessionIds({
    sessionIds: childRows.map((session) => session.id),
    userId: input.userId,
  });
  const children = childRows.map((session) => ({
    ...toPublicSessionResponse(
      {
        ...session,
        parentSessionId: readRuntimeSessionParentSessionId(session),
        metadata_json: sanitizeSessionMetadataJson(session.metadata_json),
      },
      childTurnLimit === 0
        ? []
        : slimMessagesForRecovery(
            filterVisibleSessionMessages(
              mergeRuntimeSafeSessionMessages({
                // 子会话消息同样跟随 turnLimit：`/recovery` 只把子会话当预览，
                // 未加限时每个子会话都要全量读消息（N 个子会话 × 全历史），大任务树
                // 上会成为同步阻塞。需要子会话完整转录的入口走 `/sessions/:id`。
                legacyMessages: listSessionMessagesV2({
                  sessionId: session.id,
                  userId: input.userId,
                  turnLimit: childTurnLimit,
                }),
                // runtime 集恒为 legacy 的同窗子集(二者读同一张 message_v2,仅多一道
                // `isRuntimeSafeV2Message` 过滤),而 merge 又以 legacy 优先 —— 它不贡献任何
                // 消息。显式置空,免去对同一张表 + 全部 part 行的第二次全量读取。
                runtimeMessages: [],
              }),
            ),
            // 与主会话同口径瘦身。子会话此前**从未**走过 slim —— 主会话的工具输出被裁到
            // 64KB/字段上限，子会话的却原样下发，于是 `childTurnLimit=10` 的 team 侧仍可能
            // 拿到几 MB 未裁剪的工具输出。`slim:false`（要把历史写回存储的调用方）时
            // 子会话同样保持完整。
            input.slim !== false,
          ),
    ),
    // 子会话消息被裁到 0 条时，UI 仍要显示「N 条消息」——`messages.length` 那时恒为 0，
    // 所以条数单独由一次 `COUNT(*)`（走 `idx_message_v2_session_user_time`）给出。
    messageCount: childMessageCounts.get(session.id) ?? 0,
  }));

  const relevantSessionIds = [sessionId, ...children.map((child) => child.id)];

  const sessionsById = new Map(sessions.map((candidate) => [candidate.id, candidate] as const));
  const descendantSessionIdSet = new Set(descendantSessionIds);
  const visibleSessionIds = new Set<string>([
    ...collectAncestorSessionIds(sessionsById, sessionId),
    ...descendantSessionIds,
    sessionId,
  ]);
  // 子树已在上面为 `children` 协调过一遍，主会话也已在函数入口协调过；这里只补
  // 祖先链。旧实现对「子孙 + 主会话」整体重跑第二轮，于是 `/recovery` 每次轮询
  // 对会话树上每条会话都付了两次协调（含各自的 sessions 重查）。
  const reconciledAncestorRows = await reconcileSessionRuntimeRowsForResponse(
    sessions.filter(
      (candidate) =>
        visibleSessionIds.has(candidate.id) &&
        candidate.id !== sessionId &&
        !descendantSessionIdSet.has(candidate.id),
    ),
    input.userId,
    { releaseStaleDeciding: false },
  );
  const reconciledSessionsById = new Map<string, SessionRow>([
    // 主会话的协调结果来自入口，显式占位，避免被 `sessions` 全量列表里的旧行覆盖。
    [reconciledSession.id, reconciledSession],
    ...childRows.map((candidate) => [candidate.id, candidate] as const),
    ...reconciledAncestorRows.map((candidate) => [candidate.id, candidate] as const),
  ]);
  const mergedSessions = sessions.map(
    (candidate) => reconciledSessionsById.get(candidate.id) ?? candidate,
  );
  const includedSessionIds = collectDescendantSessionIds(mergedSessions, sessionId);
  const { tasks } = await buildMergedSessionTaskProjection({
    includedSessionIds,
    sessions: mergedSessions,
    sessionId,
  });

  const activeThread = getFreshSessionRuntimeThread({ sessionId, userId: input.userId });

  // Resolve messages with optional turn limit — when messageLimit is set, treat
  // it as a conversation-turn limit (counted by user messages) so that complete
  // assistant responses are always included regardless of how many raw messages
  // they span.
  const hasTurnLimit = typeof input.messageLimit === 'number' && input.messageLimit > 0;
  const allVisibleMessages = filterVisibleSessionMessages(
    mergeRuntimeSafeSessionMessages({
      legacyMessages: listSessionMessagesV2({
        sessionId,
        userId: input.userId,
        turnLimit: hasTurnLimit ? input.messageLimit : undefined,
      }),
      // runtime 集恒为 legacy 的同窗子集(见子会话路径注释),merge 又以 legacy
      // 优先 —— 它不贡献任何消息。显式置空,免去第二次全量读取。
      runtimeMessages: [],
    }),
  );
  const totalTurnCount = hasTurnLimit
    ? countUserMessages({ sessionId, userId: input.userId })
    : undefined;
  const totalMessageCount = totalTurnCount ?? allVisibleMessages.length;

  // Resolve runEvents — when loading with turnLimit, only fetch events for the
  // active stream (if any) so the frontend can resume in-progress tool calls.
  // Historical runEvents are redundant — completed messages already contain the
  // full tool results.
  //
  // `runEventLimit` 让「只看最近若干条」的调用方（团队会话 2.5s 轮询的过程时间线预览）
  // 把单次成本钉在常数级：活跃 scope 的行数随这一轮 run 的时长只增不减，无上限读 +
  // 逐行 JSON.parse + 整包回传正是活跃期超时的主因。不传该参数时保持全量语义 ——
  // chat 页的 `recoverActiveAssistantStream` / `buildChatRightPanelStateFromRunEvents`
  // 是累加 reduce，依赖完整序列，截断会让它们重建出残缺状态。
  //
  // `runEventAfterSeq` 是给同一批调用方的**续读**通道：它们已经持有前缀，只需增量，
  // 于是单拍成本从 O(本轮已产生事件数) 降到 O(这一拍新增事件数)。交付到的最大 seq 由
  // `runEventCursor` 回传，客户端据此推进游标；缺省仍走全量，语义与其他入口一致。
  //
  // `runEventCursor` **不是增量模式专属**：只要有活跃 scope 就回「该 scope 的最大 seq」，
  // 它是「这个 scope 一共产到了哪里」的权威高水位。多端场景靠它把「另一端已重建出的
  // 内容」与「attach 要补的增量」精确切开 —— 拿不到它时客户端只能从 0 重放整轮（内容
  // 重复）或从最新 seq 接（内容缺失），两者都是用户可见缺陷。
  let filteredRunEvents: RunEvent[];
  let runEventCursor: number | null = null;
  if (hasTurnLimit) {
    if (!activeThread) {
      // 没有活跃 scope 就没有「本轮产到哪」可言，游标必须保持 null：
      // 回 0 会让客户端误以为「我什么都没有」。
      filteredRunEvents = [];
    } else if (typeof input.runEventAfterSeq === 'number') {
      const incremental = listSessionRunEventsByRequestAfterSeq({
        sessionId,
        clientRequestId: activeThread.clientRequestId,
        afterSeq: input.runEventAfterSeq,
      });
      filteredRunEvents = incremental.map((entry) => entry.event);
      // null（本次没有新事件）时客户端保持原游标，不要把它回退成 0。
      runEventCursor = incremental.reduce<number | null>(
        (maxSeq, entry) => (maxSeq === null || entry.seq > maxSeq ? entry.seq : maxSeq),
        null,
      );
    } else if (typeof input.runEventLimit === 'number' && input.runEventLimit > 0) {
      filteredRunEvents = listSessionRunEventsByRequestTail({
        sessionId,
        clientRequestId: activeThread.clientRequestId,
        limit: input.runEventLimit,
      });
      // 尾部截断只影响**交付集**，不影响游标语义：游标描述的是整个 scope 的高水位。
      // 它必须与下面全量分支同口径，否则同一份读模型在「带 limit」与「不带 limit」
      // 两种调用下给出互相矛盾的「本轮产到哪」。
      runEventCursor = getLatestSessionRunEventSeqByRequest({
        sessionId,
        clientRequestId: activeThread.clientRequestId,
      });
    } else {
      filteredRunEvents = listSessionRunEventsByRequest({
        sessionId,
        clientRequestId: activeThread.clientRequestId,
      });
      // 与 `filteredRunEvents` 是同一 tick 内的两次同步读（中间没有 await），写入方
      // 插不进来，因此这里的高水位恒等于交付集的最大 seq —— 客户端用它作排他游标
      // 与本次内容精确衔接，既不漏也不重。
      runEventCursor = getLatestSessionRunEventSeqByRequest({
        sessionId,
        clientRequestId: activeThread.clientRequestId,
      });
    }
  } else {
    const allRunEvents = listSessionRunEvents(sessionId);
    filteredRunEvents =
      typeof input.since === 'number'
        ? allRunEvents.filter(
            (event) => typeof event.occurredAt !== 'number' || event.occurredAt >= input.since!,
          )
        : allRunEvents;
  }

  // 瘦身默认生效，与 `messageLimit` 解耦（见 `slimMessagesForRecovery` 注释）：
  // 是否瘦身不该取决于调用方顺手传了哪个参数。确需完整输出（要把历史写回存储的
  // 入口）显式传 `slim: false`；完整转录的正规通道是 `GET /sessions/:id`。
  const slimmedMessages = slimMessagesForRecovery(allVisibleMessages, input.slim !== false);

  const sessionResponse = toPublicSessionResponse(
    {
      ...reconciledSession,
      parentSessionId: readRuntimeSessionParentSessionId(reconciledSession),
      metadata_json: sanitizeSessionMetadataJson(reconciledSession.metadata_json),
    },
    slimmedMessages,
    listSessionTodos(sessionId),
    filteredRunEvents,
  );

  return {
    activeStream: activeThread
      ? {
          clientRequestId: activeThread.clientRequestId,
          heartbeatAtMs: activeThread.heartbeatAtMs,
          lastSeq: getLatestSessionRunEventSeqByRequest({
            sessionId,
            clientRequestId: activeThread.clientRequestId,
          }),
          sessionId,
          startedAtMs: activeThread.startedAtMs,
        }
      : null,
    children,
    pendingPermissions: listRecoveryPermissionRequests(relevantSessionIds),
    pendingQuestions: listRecoveryQuestionRequests(relevantSessionIds),
    ratings: listSessionMessageRatings({ sessionId, userId: input.userId }),
    // **所有模式**下都回「活跃 scope 的高水位 seq」（唯一例外：没有活跃 scope，或本次
    // 增量请求没有任何新事件）。两种用法都依赖它：
    // - 增量续读：本次交付到的最大 seq，客户端下次请求用它作为 `runEventAfterSeq`；
    // - 非增量 / 尾部截断：它是「这个 scope 一共产到了哪里」的权威值，多端场景下客户端
    //   用它把「本地已重建的内容」与「attach 要补的增量」精确切开（排他游标）。
    // null 的语义是「无可用的本轮游标」，调用方此时必须保持原游标 / 退回 0 重放，
    // 绝不能把它当成 0 再拼一次内容。
    runEventCursor,
    session: {
      ...sessionResponse,
      fileChangesSummary: buildSessionFileChangesSummary({ sessionId, userId: input.userId }),
    },
    tasks,
    todoLanes: listSessionTodoLanes(sessionId),
    totalMessageCount,
    totalTurnCount: totalTurnCount ?? null,
  };
}

export async function sessionsRoutes(app: FastifyInstance): Promise<void> {
  // 与后台自动清理共用同一个消费者：`session_deletion_cleanup` 是队列表，
  // 两个 worker 会把同一棵树的磁盘删除各做一遍。
  const deletionCleanup = acquireSessionDeletionCleanupWorker();
  app.addHook('onReady', async () => deletionCleanup.schedule());
  app.addHook('onClose', () => deletionCleanup.release());
  app.post(
    '/sessions',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step, child } = startRequestWorkflow(request, 'session.create');
      const user = request.user as JwtPayload;
      const body = parseBody(createSessionSchema, request.body);

      const { metadata, workingDirectory } = body;
      const metadataPatch = validateSessionMetadataPatch(metadata);
      if (!metadataPatch.success) {
        throw ApiError.badRequest(SESSION_ROUTE_ERROR_MESSAGES.metadataInvalid, {
          kind: 'Body',
          issues: metadataPatch.error.issues,
        });
      }
      const mergedMetadata =
        workingDirectory !== undefined
          ? { ...metadataPatch.data, workingDirectory }
          : metadataPatch.data;
      const normalizedMetadata = normalizeIncomingSessionMetadata(mergedMetadata);
      // `agentId: null` 是「未选择 Agent」的显式表达（客户端取消选择时写 null）。
      // 创建路径不留 null 脏键：会话级回退只认非空字符串。
      if (normalizedMetadata.metadata['agentId'] === null) {
        delete normalizedMetadata.metadata['agentId'];
      }
      if (normalizedMetadata.workingDirectory === null) {
        const pathStep = child('path-safety');
        pathStep.fail('forbidden path');
        step.fail('forbidden path');
        return reply.status(403).send({ error: SESSION_ROUTE_ERROR_MESSAGES.workspaceForbidden });
      }
      const modelConfig = body.resolveModelConfig
        ? await resolveCreatedSessionModelConfig(
            user.sub,
            metadataPatch.data,
            body.resolveModelConfig,
          )
        : undefined;
      const requestedParentSessionId = extractParentSessionIdFromMetadata(
        normalizedMetadata.metadata,
      );
      const parentValidation = validateParentSessionBinding({
        userId: user.sub,
        parentSessionId: requestedParentSessionId,
      });
      if (!parentValidation.ok) {
        step.fail(parentValidation.reason);
        return reply.status(parentValidation.statusCode).send({ error: parentValidation.error });
      }

      // SSH 远程工作区：创建前校验连接存在且属于当前账号。
      const requestedSshConnectionId = extractSessionSshConnectionId(normalizedMetadata.metadata);
      if (requestedSshConnectionId) {
        const sshConnection = getSshService().getConnection(user.sub, requestedSshConnectionId);
        if (!sshConnection) {
          step.fail('ssh connection not found');
          return reply.status(404).send({ error: 'SSH 连接不存在或不属于当前账号。' });
        }
      }

      if (modelConfig) {
        // Replace the whole tuple so stale labels or efforts cannot survive a model change.
        const sessionMetadata = normalizedMetadata.metadata;
        delete sessionMetadata['modelLabel'];
        delete sessionMetadata['reasoningEffort'];
        Object.assign(sessionMetadata, modelConfig, {
          modelSelectionSource:
            !body.resolveModelConfig?.useDefaultModel &&
            modelConfig.providerId === metadataPatch.data.providerId &&
            modelConfig.modelId === metadataPatch.data.modelId
              ? 'manual'
              : 'defaults',
        });
      }

      const id = randomUUID();
      sqliteRun(
        'INSERT INTO sessions (id, user_id, messages_json, state_status, metadata_json) VALUES (?, ?, ?, ?, ?)',
        [id, user.sub, '[]', 'idle', JSON.stringify(normalizedMetadata.metadata)],
      );
      // 会话创建即绑定 SSH 连接：绑定关系落库并进入内存 registry，后续工具
      // 调用直接走远端（归属已在上面校验；这里 best-effort，绑定失败不阻断创建）。
      if (requestedSshConnectionId) {
        try {
          getSshService().bindSession(user.sub, id, requestedSshConnectionId);
        } catch (error) {
          request.log.warn({ err: error }, 'session create: ssh binding failed');
        }
      }
      // Invalidate the workspace allowlist so the user can immediately
      // hit /workspace/* endpoints against the working directory of
      // the freshly-created session.
      invalidateUserWorkspaceAllowlist(user.sub);
      trackEvent(user.sub, 'session_created', { sessionSource: 'manual' });
      // 用户级 `SessionStart`：放在 INSERT 之后、响应之前——此刻会话已落库，
      // 后面的步骤都不会再失败，派发出去的 `SessionStart` 一定对应一个真实存在的会话。
      // fire-and-forget：新建会话的按钮不该等一条脚本跑完才转完圈。
      dispatchSessionStartHook({ sessionId: id });
      step.succeed(undefined, { sessionId: id });
      return reply.status(201).send({ sessionId: id, ...(modelConfig ? { modelConfig } : {}) });
    },
  );

  app.get(
    '/sessions',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step } = startRequestWorkflow(request, 'session.list');
      // 分段画像：侧栏以 `limit=100` 常态化轮询本端点，它是「会话数一多就卡」的
      // 首要嫌疑点。四段计时（列表 SQL / 逐会话运行时对账 / 文件变更摘要 / 序列化）
      // 加响应体字节数，才能把「慢在哪一步」从体感变成数字。
      // 只有成功返回的请求进入画像；失败请求由 `request_workflow_logs` 记录。
      const profile = startEndpointProfile('session.list');
      const user = request.user as JwtPayload;
      const query = parseQuery(
        z.object({
          limit: z.coerce.number().min(1).max(100).default(20),
          offset: z.coerce.number().min(0).default(0),
          // P3-PATH (opencode #24849): optional absolute path that scopes the
          // list to sessions whose resolved `workingDirectory` sits under it.
          // `includeDescendants` defaults to true so callers opt in to strict
          // equality by explicitly passing "0" / "false".
          path: z.string().min(1).optional(),
          includeDescendants: z.coerce.boolean().optional().default(true),
          // 远端工作区的 host 维度。`path` 本身无法区分主机——两台服务器上
          // 同名的 `/srv/app` 会互相命中。调用方已知选中的是哪个 SSH 工作区时
          // 必须带上，否则列表会混入其它主机的同名目录会话。省略则保持
          // 纯路径过滤（兼容本地会话与旧客户端）。
          sshConnectionId: z.string().min(1).max(200).optional(),
          // 当 excludeTeam=true 时，排除所有 team 会话（通过 role_layer 列
          // 或 metadata_json 中的 teamWorkspaceId 标识）。chat 侧边栏使用此参数。
          excludeTeam: z.coerce.boolean().optional().default(false),
          // 游标分页：上一页最后一条的 `(updated_at, id)`（不透明字符串，见
          // session-list-cursor.ts）。**不要用 offset 翻页**——列表按活跃度排序，
          // 翻页途中任何会话的 updated_at 被推高都会让分页窗口漂移。
          cursor: z.string().min(1).max(512).optional(),
        }),
        (request as FastifyRequest & { query: unknown }).query,
      );

      const { limit, offset, path, includeDescendants, excludeTeam, sshConnectionId, cursor } =
        query;

      // 游标非法时**必须**报错而不是退回第一页：静默降级会让「加载更多」变成
      // 「反复加载同一页」，用户点一百次也看不到历史，且没有任何错误线索。
      const cursorPosition = cursor === undefined ? null : decodeSessionListCursor(cursor);
      if (cursor !== undefined && cursorPosition === null) {
        return reply.status(400).send({
          error: 'INVALID_SESSION_LIST_CURSOR',
          message: '会话列表游标无效，请刷新后重试。',
        });
      }

      // ── 条件请求：未变化直接 304 ──────────────────────────────────────────
      // 侧栏以 `limit=100` 每 30s 轮询本端点，而成本几乎全在下面那段「读 N 行 +
      // 逐会话运行时对账 + 文件变更摘要 + 序列化」。绝大多数轮询结果与上次完全一样。
      // 版本号由 `gateway_revisions` 的 sessions 触发器维护（见 session-list-etag.ts）。
      //
      // 304 分支**跳过** `releaseStaleDecidingSessionRecordsForUser`：僵尸 deciding 的
      // 回收由其它入口承担（pending 列表接口、`/status` 的节流版、启动对账），而它本来
      // 只在用户打开该会话时才有可见影响。
      const listEtag = buildSessionListEtag({
        revision: readSessionListRevision(),
        userId: user.sub,
      });
      reply.header('etag', listEtag);
      // `no-cache` = 允许客户端回传 If-None-Match 做重校验（≠ 不缓存）；
      // `private` 防止中间代理按用户维度串号。
      reply.header('cache-control', 'private, no-cache');
      const ifNoneMatchHeader =
        typeof request.headers['if-none-match'] === 'string'
          ? request.headers['if-none-match']
          : undefined;
      if (matchesIfNoneMatch(ifNoneMatchHeader, listEtag)) {
        profile.count('notModified', 1);
        profile.finish();
        step.succeed(undefined, { notModified: true });
        return reply.code(304).send();
      }

      // team 会话通过三种标识之一识别：
      //   1. role_layer 列有值（reception/pm1/pm2/executor/reviewer）
      //   2. team_parent_session_id 列有值（team 子会话）
      //   3. metadata_json 包含 teamWorkspaceId（team 根会话）
      // 当 excludeTeam=true 时，在 SQL 层面完整过滤，避免 team 会话占用 limit 配额。
      // 旧数据库可能缺少 role_layer / team_parent_session_id 列，此时退化为只用
      // metadata_json 过滤（第三种标识），不会因列缺失而崩溃。
      // `messages_json` 是历史遗留的大字段（导入会话可含数百 KB），而**没有任何消费方**
      // 读它：Web / 桌面 / 移动端与 shared-ui 全量搜索 `messages_json` 零命中，网关也
      // 从未把它映射成 `messages`。列表固定 `limit=100` 且被侧栏常态轮询，投影整列
      // 等于每次刷新都读 + 序列化 + 下发最多几十 MB 的死数据。状态读模型只需要其余列。
      const safeSessionCols = buildSafeSessionSelectColumns({ includeMessages: false });
      const hasRoleLayerColumn = safeSessionCols.includes('role_layer');
      const hasTeamParentColumn = safeSessionCols.includes('team_parent_session_id');
      // 第三个标识**必须按 JSON 路径判断，不能用 `LIKE '%"teamWorkspaceId"%'`**：
      // metadata 里还有一个 `teamInstructionSnapshot.teamWorkspaceId`（普通 chat 会话上
      // 恒为 `null`），字符串匹配只认键名不认值，会把**每一条带团队指令快照的普通会话**
      // 当成 team 会话排除掉。现场表现：旧会话正常、**新建的会话全都不在列表里**
      // （`teamInstructionSnapshot` 是后来才写入 metadata 的字段）。
      // `json_valid = 0` 时保守保留：脏数据不该被静默隐藏。
      const teamFilter = excludeTeam
        ? ` AND (${hasRoleLayerColumn ? 'role_layer IS NULL AND ' : ''}${hasTeamParentColumn ? 'team_parent_session_id IS NULL AND ' : ''}(json_valid(metadata_json) = 0 OR json_extract(metadata_json, '$.teamWorkspaceId') IS NULL))`
        : '';

      // When a path filter is requested we have to pull the full candidate
      // set first, filter, and only then apply pagination — otherwise the
      // SQL LIMIT/OFFSET windows would exclude valid matches that happen
      // to fall outside the top-20 most-recently-updated rows.
      const cursorFilter =
        cursorPosition === null
          ? ''
          : ' AND (updated_at < datetime(?) OR (updated_at = datetime(?) AND id < ?))';
      const cursorParams =
        cursorPosition === null
          ? []
          : [cursorPosition.updatedAt, cursorPosition.updatedAt, cursorPosition.id];
      const baseRows = profile.measure('list-query', () =>
        path
          ? sqliteAll<SessionRow>(
              `SELECT ${safeSessionCols} FROM sessions WHERE user_id = ?${teamFilter} ORDER BY updated_at DESC, id DESC`,
              [user.sub],
            )
          : sqliteAll<SessionRow>(
              `SELECT ${safeSessionCols} FROM sessions WHERE user_id = ?${teamFilter}${cursorFilter} ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?`,
              [user.sub, ...cursorParams, limit, cursorPosition === null ? offset : 0],
            ),
      );
      profile.count('rows', baseRows.length);

      const sanitized = baseRows.map((session) => ({
        ...session,
        metadata_json: sanitizeSessionMetadataJson(session.metadata_json),
      }));

      const filtered = path
        ? filterSessionsByPath(sanitized, { path, includeDescendants, sshConnectionId })
            // 游标语义优先于 offset：两个都传时按游标续页（offset 只服务旧客户端）。
            .filter((session) =>
              cursorPosition === null
                ? true
                : session.updated_at < cursorPosition.updatedAt ||
                  (session.updated_at === cursorPosition.updatedAt &&
                    session.id < cursorPosition.id),
            )
            .slice(
              cursorPosition === null ? offset : 0,
              cursorPosition === null ? offset + limit : limit,
            )
        : sanitized;

      // 僵尸 `deciding` 的回收在这里一次性完成：它必须发生在 reconcile 之前，
      // 否则 reconcile 会把「尚未回收」的僵尸当成未处理交互去判定 paused——虽然
      // `hasPendingSessionInteraction` 的判定口径含 `deciding`、结果不受释放影响，但先释放
      // 才能让状态真正自愈。回收范围是本批次的超集（该用户全部会话），语义只更强。
      releaseStaleDecidingSessionRecordsForUser(user.sub);

      // 逐会话对账是同步 SQL 的 N 次串行往返（better-sqlite3 / bun:sqlite 无并发），
      // 单独计时才能看出它是否随会话数线性膨胀。
      const reconciledSessions = await profile.measureAsync('reconcile', () =>
        reconcileSessionRuntimeRowsForResponse(filtered, user.sub, {
          releaseStaleDeciding: false,
        }),
      );
      const fileChangesSummaries = profile.measure('file-changes', () =>
        buildSessionFileChangesSummaries({
          sessionIds: reconciledSessions.map((session) => session.id),
          userId: user.sub,
        }),
      );
      const sessions = reconciledSessions.map((session) => ({
        ...session,
        fileChangesSummary: fileChangesSummaries.get(session.id),
      }));
      // 满页才给 nextCursor：未满页说明已经到底，客户端据此收掉「加载更多」。
      // 满页但恰好没有更多时会给出一个「下一页为空」的游标，客户端拿到空数组后
      // 同样会收掉入口——这是分页的标准做法，不要试图在这里多查一次探测。
      const lastSession = sessions.at(-1);
      const nextCursor =
        sessions.length === limit && lastSession
          ? encodeSessionListCursor({ updatedAt: lastSession.updated_at, id: lastSession.id })
          : null;
      // 显式序列化一次：既能拿到真实响应字节数，也避免 Fastify 再序列化一遍。
      const body = profile.measure('serialize', () => JSON.stringify({ sessions, nextCursor }));
      profile.count('responseBytes', Buffer.byteLength(body));
      profile.finish();
      step.succeed(undefined, {
        count: sessions.length,
        hasNextPage: nextCursor !== null,
        ...(path ? { pathFiltered: true, includeDescendants } : {}),
      });
      return reply.type('application/json; charset=utf-8').send(body);
    },
  );

  /**
   * 确认「上一轮失败」标识。
   *
   * 列表里的红点必须在用户**真的看过**之后消失，否则它会一直挂着直到下次起流。
   * 幂等：没有失败标识时命中 0 行、不 bump revision；不存在的会话同样静默成功
   *（客户端在打开会话时 fire-and-forget 调用，不该因为会话刚被删而报错）。
   */
  app.post(
    '/sessions/:id/turn-outcome/ack',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { id } = request.params as { id: string };
      if (typeof id === 'string' && id.length > 0) {
        clearSessionTurnFailure({ sessionId: id, userId: user.sub });
      }
      return reply.send({ ok: true });
    },
  );

  app.get(
    '/sessions/search',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const query = parseQuery(
        searchSessionsQuerySchema,
        (request as FastifyRequest & { query: unknown }).query,
      );
      const { step } = startRequestWorkflow(request, 'session.search');

      hydrateLegacySessionMessagesForSearch(user.sub);

      const results = searchSessionMessages({
        limit: query.limit,
        query: query.q,
        userId: user.sub,
      });
      step.succeed(undefined, { count: results.length });
      return reply.send({ results });
    },
  );
  await registerSessionSharedReadRoutes(app);
  await registerSessionClientErrorRoutes(app);
  await registerSessionComposerQueueRoutes(app);
  await registerSessionComposerInputHistoryRoutes(app);
  await registerSessionReviewCommentsRoutes(app);
  await registerSessionCheckpointRoutes(app);
  await registerSessionTurnRoutes(app);

  app.get(
    '/sessions/:sessionId/message-ratings',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId } = request.params as { sessionId: string };
      const { step } = startRequestWorkflow(request, 'session.message-ratings.list', undefined, {
        sessionId,
      });

      const ratings = listSessionMessageRatings({ sessionId, userId: user.sub });
      step.succeed(undefined, { count: ratings.length });
      return reply.send({ ratings });
    },
  );

  app.put(
    '/sessions/:sessionId/messages/:messageId/rating',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { messageId, sessionId } = request.params as { messageId: string; sessionId: string };
      const body = parseBody(sessionMessageRatingSchema, request.body);
      const { step } = startRequestWorkflow(request, 'session.message-ratings.upsert', undefined, {
        messageId,
        sessionId,
      });

      if (!hasSessionMessage({ messageId, sessionId, userId: user.sub })) {
        throw ApiError.notFound(SESSION_ROUTE_ERROR_MESSAGES.messageNotFound);
      }

      const record = upsertSessionMessageRating({
        messageId,
        notes: body.notes,
        rating: body.rating,
        reason: body.reason,
        sessionId,
        userId: user.sub,
      });
      step.succeed(undefined, { rating: record.rating });
      return reply.send({ rating: record });
    },
  );

  app.delete(
    '/sessions/:sessionId/messages/:messageId/rating',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { messageId, sessionId } = request.params as { messageId: string; sessionId: string };
      const { step } = startRequestWorkflow(request, 'session.message-ratings.delete', undefined, {
        messageId,
        sessionId,
      });

      deleteSessionMessageRating({ messageId, sessionId, userId: user.sub });
      step.succeed();
      return reply.status(204).send();
    },
  );

  app.get(
    '/sessions/:sessionId/messages',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId } = request.params as { sessionId: string };
      const query = parseQuery(
        sessionMessagesQuerySchema,
        (request as FastifyRequest & { query: unknown }).query,
      );
      const { step } = startRequestWorkflow(request, 'session.messages.page', undefined, {
        sessionId,
      });
      const session = sqliteGet<{ id: string }>(
        'SELECT id FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
        [sessionId, user.sub],
      );
      if (!session) {
        throw ApiError.notFound('目标会话不存在。');
      }
      const page = pageMessagesWithParts({
        before: query.before,
        limit: query.limit,
        sessionId,
        userId: user.sub,
      });
      step.succeed(undefined, {
        count: page.items.length,
        hasMore: page.more,
        sessionId,
      });
      return reply.send({
        messages: page.items.map((item) => v2ToV1Message(item)),
        more: page.more,
        ...(page.cursor ? { nextCursor: page.cursor } : {}),
      });
    },
  );

  app.get(
    '/sessions/:sessionId',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId } = request.params as { sessionId: string };
      const { messages: includeMessages } = parseQuery(
        sessionGetQuerySchema,
        (request as FastifyRequest & { query: unknown }).query,
      );
      const { step } = startRequestWorkflow(request, 'session.get', undefined, { sessionId });

      const session = sqliteGet<SessionRow>(
        `SELECT ${buildSafeSessionSelectColumns()} FROM sessions WHERE id = ? AND user_id = ? LIMIT 1`,
        [sessionId, user.sub],
      );

      if (!session) {
        throw ApiError.notFound('目标会话不存在。');
      }
      const reconciledSession = await reconcileSessionRuntimeForResponse(session, user.sub);
      step.succeed();
      // 会话打开即在后台预热 `@` 文件索引：等用户敲 `@` 时再建就已经来不及
      // （整树遍历要跑「每条路径 × 每条规则」的 ignore 判定）。fire-and-forget，
      // 失败只记日志，绝不影响本次响应。
      warmWorkspaceFileIndexForSession(sessionId);
      const todos = listSessionTodos(sessionId);
      // 全量转录路径:legacy / runtime 只读一次(见 readSessionMessagesWithRuntimeSplit),
      // run event 只回当前活跃线程(listActiveSessionRunEvents)。二者共同消掉此前每次
      // 请求把「全量历史 + 全部 part 行」读两遍、并把整个 replay 日志全量 JSON.parse 的
      // 同步阻塞。`messages=0` 时连转录 / run event / 文件变更聚合一并跳过,只回元数据。
      const messages = includeMessages
        ? filterVisibleSessionMessages(
            mergeRuntimeSafeSessionMessages(
              readSessionMessagesWithRuntimeSplit({ sessionId, userId: user.sub }),
            ),
          )
        : [];
      const response = toPublicSessionResponse(
        {
          ...reconciledSession,
          metadata_json: sanitizeSessionMetadataJson(reconciledSession.metadata_json),
        },
        messages,
        todos,
        includeMessages ? listActiveSessionRunEvents({ sessionId, userId: user.sub }) : [],
      );
      return reply.send({
        session: {
          ...response,
          ...(includeMessages
            ? {
                fileChangesSummary: buildSessionFileChangesSummary({
                  sessionId,
                  userId: user.sub,
                }),
              }
            : {}),
        },
      });
    },
  );

  app.get(
    '/sessions/:sessionId/status',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId } = request.params as { sessionId: string };
      const { step } = startRequestWorkflow(request, 'session.status.get', undefined, {
        sessionId,
      });

      // 状态读模型不读取 messages_json(子会话消息以空数组返回),跳过该大字段。
      const session = sqliteGet<SessionRow>(
        `SELECT ${buildSafeSessionSelectColumns({ includeMessages: false })} FROM sessions WHERE id = ? AND user_id = ? LIMIT 1`,
        [sessionId, user.sub],
      );

      if (!session) {
        throw ApiError.notFound('目标会话不存在。');
      }

      const status = await buildSessionStatusReadModel({ session, userId: user.sub });
      step.succeed(undefined, {
        childCount: status.children.length,
        pendingPermissionCount: status.pendingPermissions.length,
        pendingQuestionCount: status.pendingQuestions.length,
        sessionId,
        taskCount: status.tasks.length,
      });

      return reply.send({ status });
    },
  );

  app.get(
    '/sessions/:sessionId/recovery',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId } = request.params as { sessionId: string };
      const { step } = startRequestWorkflow(request, 'session.recovery.get', undefined, {
        sessionId,
      });

      const session = sqliteGet<SessionRow>(
        `SELECT ${buildSafeSessionSelectColumns()} FROM sessions WHERE id = ? AND user_id = ? LIMIT 1`,
        [sessionId, user.sub],
      );

      if (!session) {
        throw ApiError.notFound('目标会话不存在。');
      }

      const query = request.query as Record<string, string | undefined>;
      const messageLimit =
        typeof query.messageLimit === 'string' && /^\d+$/u.test(query.messageLimit)
          ? Number(query.messageLimit)
          : undefined;
      // 只回活跃 scope 的尾部 N 条 run events（0 / 缺省 / 非法值 → 全量，保持旧语义）。
      const runEventLimit =
        typeof query.runEventLimit === 'string' && /^\d+$/u.test(query.runEventLimit)
          ? Number(query.runEventLimit)
          : undefined;
      // 增量续读游标（上次响应里的 `runEventCursor`）：只回该 seq 之后的新事件。
      // 缺省 / 非法值 → 全量，保持旧语义。
      const runEventAfterSeq =
        typeof query.runEventAfterSeq === 'string' && /^\d+$/u.test(query.runEventAfterSeq)
          ? Number(query.runEventAfterSeq)
          : undefined;
      const since =
        typeof query.since === 'string' && /^\d+$/u.test(query.since)
          ? Number(query.since)
          : undefined;
      // `slim=0` 关闭 tool 输出瘦身（默认开启）。仅给「要把历史写回存储」的调用方用。
      const slim = query.slim === '0' || query.slim === 'false' ? false : undefined;
      // 每个子会话的消息预算（轮）。缺省跟随 `messageLimit`（保持旧语义）；
      // 显式 `0` 表示只回子会话元数据 —— chat 页只读子会话的标题 / 状态 / 条数，
      // 这是把「22 个子会话 × 完整转录 = 24 MiB」从响应里整块摘掉的唯一开关。
      const childTurnLimit =
        typeof query.childTurnLimit === 'string' && /^\d+$/u.test(query.childTurnLimit)
          ? Number(query.childTurnLimit)
          : undefined;

      const recovery = await buildSessionRecoveryReadModel({
        session,
        userId: user.sub,
        messageLimit,
        childTurnLimit,
        runEventAfterSeq,
        runEventLimit,
        slim,
        since,
      });
      step.succeed(undefined, {
        childCount: recovery.children.length,
        pendingPermissionCount: recovery.pendingPermissions.length,
        pendingQuestionCount: recovery.pendingQuestions.length,
        sessionId,
        taskCount: recovery.tasks.length,
      });

      return reply.send({ recovery });
    },
  );

  app.get(
    '/sessions/:sessionId/file-changes/read-model',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId } = request.params as { sessionId: string };
      const { step } = startRequestWorkflow(request, 'session.file-changes.read-model', undefined, {
        sessionId,
      });

      const session = sqliteGet<{ id: string }>(
        'SELECT id FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
        [sessionId, user.sub],
      );
      if (!session) {
        throw ApiError.notFound('目标会话不存在。');
      }

      const readModel = buildSessionTurnDiffReadModel({
        sessionId,
        fileDiffs: listSessionFileDiffs({ sessionId, userId: user.sub }),
        snapshots: listSessionSnapshots({ sessionId, userId: user.sub }),
      });
      step.succeed(undefined, {
        turnCount: readModel.sessionSummary.turnCount,
        totalFileDiffs: readModel.sessionSummary.totalFileDiffs,
      });
      return reply.send({ readModel });
    },
  );

  app.get(
    '/sessions/:sessionId/file-changes',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId } = request.params as { sessionId: string };
      const query = parseQuery(
        fileChangesQuerySchema,
        (request as FastifyRequest & { query: unknown }).query,
      );
      const { step } = startRequestWorkflow(request, 'session.file-changes.get', undefined, {
        sessionId,
      });

      const session = sqliteGet<{ id: string; metadata_json: string }>(
        'SELECT id, metadata_json FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
        [sessionId, user.sub],
      );
      if (!session) {
        throw ApiError.notFound('目标会话不存在。');
      }

      const fileDiffs = query.includeText
        ? await listSessionFileDiffsWithText({ sessionId, userId: user.sub })
        : listSessionFileDiffs({ sessionId, userId: user.sub });
      const fileChanges = buildSessionFileChangesProjection({
        fileDiffs,
        snapshots: listSessionSnapshots({ sessionId, userId: user.sub }),
      });
      const reviewDecisions = listReviewDecisions({ sessionId, userId: user.sub });
      const reviewIndex = buildReviewDecisionIndex(reviewDecisions);
      step.succeed(undefined, {
        diffCount: fileChanges.summary.totalFileDiffs,
        snapshotCount: fileChanges.summary.snapshotCount,
      });
      return reply.send({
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

  app.get(
    '/sessions/:sessionId/requests/:clientRequestId/file-changes',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { clientRequestId, sessionId } = request.params as {
        clientRequestId: string;
        sessionId: string;
      };
      const query = parseQuery(
        fileChangesQuerySchema,
        (request as FastifyRequest & { query: unknown }).query,
      );
      const { step } = startRequestWorkflow(
        request,
        'session.request-file-changes.get',
        undefined,
        {
          clientRequestId,
          sessionId,
        },
      );

      const session = sqliteGet<{ id: string; metadata_json: string }>(
        'SELECT id, metadata_json FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
        [sessionId, user.sub],
      );
      if (!session) {
        throw ApiError.notFound('目标会话不存在。');
      }

      const fileDiffs = query.includeText
        ? await listRequestFileDiffsWithText({ clientRequestId, sessionId, userId: user.sub })
        : listRequestFileDiffs({ clientRequestId, sessionId, userId: user.sub });
      const fileChanges = buildSessionFileChangesProjection({
        fileDiffs,
        snapshots: listRequestSnapshots({ clientRequestId, sessionId, userId: user.sub }),
      });
      const reviewDecisions = listReviewDecisions({ sessionId, userId: user.sub });
      const reviewIndex = buildReviewDecisionIndex(reviewDecisions);
      step.succeed(undefined, {
        clientRequestId,
        diffCount: fileChanges.summary.totalFileDiffs,
        snapshotCount: fileChanges.summary.snapshotCount,
      });
      return reply.send({
        clientRequestId,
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
    '/sessions/:sessionId/file-changes/review',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId } = request.params as { sessionId: string };
      const body = parseBody(fileChangeReviewSchema, request.body);
      const { step } = startRequestWorkflow(request, 'session.file-changes.review', undefined, {
        sessionId,
      });

      const session = sqliteGet<{ id: string; metadata_json: string; state_status: string }>(
        'SELECT id, metadata_json, state_status FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
        [sessionId, user.sub],
      );
      if (!session) {
        throw ApiError.notFound('目标会话不存在。');
      }

      const details = await getSessionFileDiffDetails({
        sessionId,
        userId: user.sub,
        requestId: body.requestId,
        filePath: body.filePath,
      });
      if (!details) {
        step.fail('diff row not found');
        throw ApiError.badRequest(SESSION_ROUTE_ERROR_MESSAGES.fileReviewDiffNotFound);
      }

      const existingDecision = getReviewDecision({
        sessionId,
        userId: user.sub,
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
        return reply.send({
          decision: {
            requestId: existingDecision.requestId,
            filePath: existingDecision.filePath,
            decision: existingDecision.decision,
            createdAt: existingDecision.createdAt,
          },
          revertClientRequestId: existingDecision.revertRequestId,
        });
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
          getAnyInFlightStreamRequestForSession({ sessionId, userId: user.sub }) ||
          hasFreshSessionRuntimeThread({ sessionId, userId: user.sub })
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
        const hasContentConflict =
          !expectedAfterAvailable || current.content !== details.diff.after;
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
          return reply.status(409).send({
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
          });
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
          userId: user.sub,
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
            userId: user.sub,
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
          userId: user.sub,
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
            userId: user.sub,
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
            userId: user.sub,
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
        return reply.send({
          decision: {
            requestId: decision.requestId,
            filePath: decision.filePath,
            decision: decision.decision,
            createdAt: decision.createdAt,
          },
          revertClientRequestId,
        });
      } catch (error) {
        // M1: a post-write failure must not leave a reverted file without a
        // durable decision — restore from the before-write backup and drop the
        // orphan revert row. Only safe while the decision is not yet persisted.
        if (rollbackContext && !decisionPersisted) {
          try {
            await rollbackRevertFileWrite({
              ...rollbackContext,
              sessionId,
              userId: user.sub,
            });
          } catch (rollbackError) {
            logGatewayError('[sessions] 撤销失败后的文件回滚未完成。', rollbackError);
          }
        }
        throw error;
      }
    },
  );

  /**
   * 把文件回滚到「只撤销了指定变更块」的状态（审查面板的「回滚此块」）。
   *
   * 与 `POST /file-changes/review`（`decision: 'rejected'`）的分工：
   * - 那个是「整文件回滚 + 落审查决定」，用于「我不同意这个文件的改动」；
   * - 这个是**局部回滚，不写审查决定**——用户只是手工改回了某处，
   *   文件相对会话开始仍然有变更，审查状态不该被这一步改写。
   *
   * 目标内容由客户端合成：变更块是展示层的产物（按顺序编号），只有渲染方知道用户
   * 点的是哪一块。服务端只负责两道门——归属/路径安全，以及「当前磁盘内容必须仍是
   * 我看到的那一版」，把并发漂移挡在写入之前。
   */
  app.post(
    '/sessions/:sessionId/file-changes/revert-content',
    // `nextContent` 是**整个文件的全文**，Fastify 默认 bodyLimit 只有 1 MiB——不单独放宽的话
    // 稍大的源文件（实测常见 1~3 MB）一律 413，而且错误文案不会说明是体积问题。
    // 上限与 `fileChangeContentRevertSchema` 的 16 MiB 对齐，余量留给 JSON 字符串转义膨胀。
    { bodyLimit: 40 * 1024 * 1024, onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId } = request.params as { sessionId: string };
      const body = parseBody(fileChangeContentRevertSchema, request.body);
      const { step } = startRequestWorkflow(
        request,
        'session.file-changes.revert-content',
        undefined,
        { sessionId },
      );

      const session = sqliteGet<{ id: string; metadata_json: string; state_status: string }>(
        'SELECT id, metadata_json, state_status FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
        [sessionId, user.sub],
      );
      if (!session) {
        throw ApiError.notFound('目标会话不存在。');
      }

      const details = await getSessionFileDiffDetails({
        sessionId,
        userId: user.sub,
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
        getAnyInFlightStreamRequestForSession({ sessionId, userId: user.sub }) ||
        hasFreshSessionRuntimeThread({ sessionId, userId: user.sub })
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
        return reply.send({
          diff: toPublicFileDiff(details.diff, false),
          filePath: body.filePath,
          revertClientRequestId: null,
        });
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
        userId: user.sub,
        validPath: current.validPath,
      });

      let persisted = false;
      try {
        await persistSessionFileDiffs({
          sessionId,
          userId: user.sub,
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
            userId: user.sub,
            ...(revertDiff.backupBeforeRef ? { backupBeforeRef: revertDiff.backupBeforeRef } : {}),
          });
        }
      }

      step.succeed(undefined, { filePath: body.filePath });
      return reply.send({
        diff: toPublicFileDiff(revertDiff, false),
        filePath: body.filePath,
        revertClientRequestId: clientRequestId,
      });
    },
  );

  app.get(
    '/sessions/:sessionId/snapshots',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId } = request.params as { sessionId: string };
      const { step } = startRequestWorkflow(request, 'session.snapshots.list', undefined, {
        sessionId,
      });

      const session = sqliteGet<{ id: string; metadata_json: string }>(
        'SELECT id, metadata_json FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
        [sessionId, user.sub],
      );
      if (!session) {
        throw ApiError.notFound('目标会话不存在。');
      }

      const snapshots = listSessionSnapshots({ sessionId, userId: user.sub }).map((snapshot) =>
        toPublicSnapshot({ includeText: false, snapshot }),
      );
      step.succeed(undefined, { count: snapshots.length });
      return reply.send({ snapshots });
    },
  );

  app.get(
    '/sessions/:sessionId/snapshots/compare',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId } = request.params as { sessionId: string };
      const { step } = startRequestWorkflow(request, 'session.snapshots.compare', undefined, {
        sessionId,
      });
      const query = parseQuery(
        snapshotCompareQuerySchema,
        (request as FastifyRequest & { query: unknown }).query,
      );

      const session = sqliteGet<{ id: string; metadata_json: string }>(
        'SELECT id, metadata_json FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
        [sessionId, user.sub],
      );
      if (!session) {
        throw ApiError.notFound('目标会话不存在。');
      }

      const fromSnapshot = getSessionSnapshotByRef({
        sessionId,
        userId: user.sub,
        snapshotRef: query.from,
      });
      const toSnapshot = getSessionSnapshotByRef({
        sessionId,
        userId: user.sub,
        snapshotRef: query.to,
      });
      if (!fromSnapshot || !toSnapshot) {
        throw ApiError.notFound(SESSION_ROUTE_ERROR_MESSAGES.snapshotNotFound);
      }

      const comparison = compareSessionSnapshots({ from: fromSnapshot, to: toSnapshot }).map(
        (item) =>
          query.includeText
            ? item
            : {
                file: item.file,
                fromExists: item.fromExists,
                toExists: item.toExists,
                changed: item.changed,
                fromStatus: item.fromStatus,
                toStatus: item.toStatus,
              },
      );
      step.succeed(undefined, { fileCount: comparison.length });
      return reply.send({
        comparison,
        from: toPublicSnapshot({ includeText: query.includeText, snapshot: fromSnapshot }),
        to: toPublicSnapshot({ includeText: query.includeText, snapshot: toSnapshot }),
      });
    },
  );

  app.get(
    '/sessions/:sessionId/snapshots/:snapshotRef',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId, snapshotRef } = request.params as {
        sessionId: string;
        snapshotRef: string;
      };
      const query = parseQuery(
        fileChangesQuerySchema,
        (request as FastifyRequest & { query: unknown }).query,
      );
      const { step } = startRequestWorkflow(request, 'session.snapshot.get', undefined, {
        sessionId,
        snapshotRef,
      });

      const session = sqliteGet<{ id: string; metadata_json: string }>(
        'SELECT id, metadata_json FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
        [sessionId, user.sub],
      );
      if (!session) {
        throw ApiError.notFound('目标会话不存在。');
      }

      const snapshot = getSessionSnapshotByRef({ sessionId, userId: user.sub, snapshotRef });
      if (!snapshot) {
        throw ApiError.notFound(SESSION_ROUTE_ERROR_MESSAGES.snapshotNotFound);
      }

      step.succeed(undefined, { fileCount: snapshot.files.length, snapshotRef });
      return reply.send({
        snapshot: toPublicSnapshot({ includeText: query.includeText, snapshot }),
      });
    },
  );

  app.post(
    '/sessions/:sessionId/restore/preview',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId } = request.params as { sessionId: string };
      const body = parseBody(restorePreviewSchema, request.body);
      const { step } = startRequestWorkflow(request, 'session.restore.preview', undefined, {
        sessionId,
      });

      const session = sqliteGet<{ id: string; metadata_json: string }>(
        'SELECT id, metadata_json FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
        [sessionId, user.sub],
      );
      if (!session) {
        throw ApiError.notFound('目标会话不存在。');
      }
      const workspaceRoot =
        extractSessionWorkingDirectory(parseSessionMetadataJson(session.metadata_json)) ??
        WORKSPACE_ROOT;

      if (body.backupId) {
        const backup = getSessionFileBackup({
          backupId: body.backupId,
          sessionId,
          userId: user.sub,
        });
        if (!backup) {
          step.fail('backup not found');
          throw ApiError.notFound(SESSION_ROUTE_ERROR_MESSAGES.backupNotFound);
        }

        const backupContent = await readSessionFileBackupContent({
          backupId: body.backupId,
          sessionId,
          userId: user.sub,
        });
        const previewState = await buildBackupRestorePreviewState({
          backup,
          backupContent,
          includeText: body.includeText,
          workspaceRoot,
          // Read-only preview: tolerate unreadable current files (degrade to
          // absent) so one bad file can't 500 the whole preview (§0.95 class).
          tolerateUnreadable: true,
        });
        step.succeed(undefined, {
          mode: 'backup',
          canRestore: previewState.canRestore,
          file: backup.filePath,
        });
        return reply.send({
          validateOnly: true,
          mode: 'backup',
          target: toPublicBackup({ backup }),
          validation: {
            canRestore: previewState.canRestore,
            currentExists: previewState.current.exists,
            validPath: previewState.current.validPath,
            backupContentAvailable: backupContent !== null,
          },
          hashValidation: previewState.hashValidation,
          workspaceReview: previewState.workspaceReview,
          preview: previewState.preview,
        });
      }

      const snapshot = getSessionSnapshotByRef({
        sessionId,
        userId: user.sub,
        snapshotRef: body.snapshotRef!,
      });
      if (!snapshot) {
        throw ApiError.notFound(SESSION_ROUTE_ERROR_MESSAGES.snapshotNotFound);
      }

      const previewState = await buildSnapshotRestorePreviewState({
        snapshot,
        includeText: body.includeText,
        workspaceRoot,
        // Read-only preview: tolerate unreadable current files (degrade to
        // absent) so one bad file can't 500 the whole preview (§0.95 class).
        tolerateUnreadable: true,
      });
      step.succeed(undefined, {
        mode: 'snapshot',
        canRestore: previewState.canRestore,
        fileCount: previewState.previews.length,
      });
      return reply.send({
        validateOnly: true,
        mode: 'snapshot',
        target: toPublicSnapshot({ includeText: body.includeText, snapshot }),
        validation: {
          canRestore: previewState.canRestore,
          fileCount: previewState.previews.length,
        },
        workspaceReview: previewState.workspaceReview,
        preview: previewState.responsePreview,
      });
    },
  );

  app.post(
    '/sessions/:sessionId/restore/apply',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId } = request.params as { sessionId: string };
      const body = parseBody(restoreApplySchema, request.body);
      const { step } = startRequestWorkflow(request, 'session.restore.apply', undefined, {
        sessionId,
      });

      const session = sqliteGet<{ id: string; metadata_json: string }>(
        'SELECT id, metadata_json FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
        [sessionId, user.sub],
      );
      if (!session) {
        throw ApiError.notFound('目标会话不存在。');
      }
      const workspaceRoot =
        extractSessionWorkingDirectory(parseSessionMetadataJson(session.metadata_json)) ??
        WORKSPACE_ROOT;

      if (body.backupId) {
        const backup = getSessionFileBackup({
          backupId: body.backupId,
          sessionId,
          userId: user.sub,
        });
        if (!backup) {
          step.fail('backup not found');
          throw ApiError.notFound(SESSION_ROUTE_ERROR_MESSAGES.backupNotFound);
        }
        const backupContent = await readSessionFileBackupContent({
          backupId: body.backupId,
          sessionId,
          userId: user.sub,
        });
        const previewState = await buildBackupRestorePreviewState({
          backup,
          backupContent,
          includeText: body.includeText,
          workspaceRoot,
        });
        const hasConflicts =
          previewState.workspaceReview.available &&
          previewState.workspaceReview.conflicts.length > 0;
        if (!previewState.canRestore || (hasConflicts && !body.forceConflicts)) {
          step.fail('restore blocked', { mode: 'backup', hasConflicts });
          return reply.status(409).send({
            error: SESSION_ROUTE_ERROR_MESSAGES.restoreBlocked,
            validateOnly: true,
            mode: 'backup',
            target: toPublicBackup({ backup }),
            validation: {
              canRestore: previewState.canRestore,
              currentExists: previewState.current.exists,
              validPath: previewState.current.validPath,
              backupContentAvailable: backupContent !== null,
            },
            hashValidation: previewState.hashValidation,
            workspaceReview: previewState.workspaceReview,
            preview: previewState.preview,
          });
        }

        const clientRequestId = `restore-apply-${randomUUID()}`;
        const applyResult = await applyRestoreOperations({
          clientRequestId,
          sessionId,
          userId: user.sub,
          workspaceRoot,
          operations: [
            {
              deleteFile: false,
              filePath: backup.filePath,
              safePath: previewState.current.safePath,
              validPath: previewState.current.validPath,
              currentExists: previewState.current.exists,
              currentContent: previewState.current.content,
              targetContent: backupContent ?? '',
            },
          ],
        });
        step.succeed(undefined, { mode: 'backup', fileCount: applyResult.diffs.length });
        return reply.send({
          applied: true,
          mode: 'backup',
          clientRequestId,
          fileCount: applyResult.diffs.length,
        });
      }

      const snapshot = getSessionSnapshotByRef({
        sessionId,
        userId: user.sub,
        snapshotRef: body.snapshotRef!,
      });
      if (!snapshot) {
        throw ApiError.notFound(SESSION_ROUTE_ERROR_MESSAGES.snapshotNotFound);
      }
      const previewState = await buildSnapshotRestorePreviewState({
        snapshot,
        includeText: body.includeText,
        workspaceRoot,
      });
      const hasConflicts =
        previewState.workspaceReview.available && previewState.workspaceReview.conflicts.length > 0;
      if (!previewState.canRestore || (hasConflicts && !body.forceConflicts)) {
        step.fail('restore blocked', { mode: 'snapshot', hasConflicts });
        return reply.status(409).send({
          error: SESSION_ROUTE_ERROR_MESSAGES.restoreBlocked,
          validateOnly: true,
          mode: 'snapshot',
          target: toPublicSnapshot({ includeText: body.includeText, snapshot }),
          validation: {
            canRestore: previewState.canRestore,
            fileCount: previewState.previews.length,
          },
          workspaceReview: previewState.workspaceReview,
          preview: previewState.responsePreview,
        });
      }

      const clientRequestId = `restore-apply-${randomUUID()}`;
      const applyResult = await applyRestoreOperations({
        clientRequestId,
        sessionId,
        userId: user.sub,
        workspaceRoot,
        operations: previewState.previews.map((preview) => ({
          deleteFile: preview.deleteFile,
          filePath: preview.filePath,
          safePath: preview.safePath,
          validPath: preview.validPath,
          currentExists: preview.currentExists,
          currentContent: preview.diff.before,
          targetContent: preview.targetContent,
        })),
      });
      step.succeed(undefined, { mode: 'snapshot', fileCount: applyResult.diffs.length });
      return reply.send({
        applied: true,
        mode: 'snapshot',
        clientRequestId,
        fileCount: applyResult.diffs.length,
      });
    },
  );

  app.get(
    '/sessions/:sessionId/todos',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId } = request.params as { sessionId: string };
      const { step } = startRequestWorkflow(request, 'session.todos.get', undefined, { sessionId });

      const session = sqliteGet<{ id: string }>(
        'SELECT id FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
        [sessionId, user.sub],
      );
      if (!session) {
        throw ApiError.notFound('目标会话不存在。');
      }

      const todos = listSessionTodos(sessionId);
      step.succeed(undefined, { count: todos.length });
      return reply.send({ todos });
    },
  );

  app.get(
    '/sessions/:sessionId/todo-lanes',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId } = request.params as { sessionId: string };
      const { step } = startRequestWorkflow(request, 'session.todo-lanes.get', undefined, {
        sessionId,
      });

      const session = sqliteGet<{ id: string }>(
        'SELECT id FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
        [sessionId, user.sub],
      );
      if (!session) {
        throw ApiError.notFound('目标会话不存在。');
      }

      const todoLanes = listSessionTodoLanes(sessionId);
      step.succeed(undefined, {
        mainCount: todoLanes.main.length,
        tempCount: todoLanes.temp.length,
      });
      return reply.send(todoLanes);
    },
  );

  const truncateMessagesSchema = z.object({
    messageId: z.string().min(1),
    inclusive: z.boolean().optional().default(true),
    messageText: z.string().optional(),
  });

  app.post(
    '/sessions/:sessionId/messages/truncate',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId } = request.params as { sessionId: string };
      const { step } = startRequestWorkflow(request, 'session.messages.truncate', undefined, {
        sessionId,
      });
      const body = parseBody(truncateMessagesSchema, request.body);

      const session = sqliteGet<{ id: string }>(
        'SELECT id FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
        [sessionId, user.sub],
      );
      if (!session) {
        throw ApiError.notFound('目标会话不存在。');
      }

      // 回合回退：截断失败必须中止并返回结构化错误，绝不部分生效
      // （消息删除与 receipt 必须在同一事务内成功，否则前端处于「消息已删、失效未应用」的不一致态）。
      let result: Awaited<ReturnType<typeof rollbackSessionTurn>>;
      try {
        result = await rollbackSessionTurn({
          sessionId,
          userId: user.sub,
          messageId: body.messageId,
          inclusive: body.inclusive,
          messageText: body.messageText,
        });
      } catch (error) {
        request.log.error(
          { err: error, sessionId, messageId: body.messageId },
          'session turn rollback failed',
        );
        if (error instanceof RollbackScopeLimitExceededError) {
          throw ApiError.conflict(
            `回退失败：受影响会话数 ${error.affectedSessionCount} 超过上限 ${error.limit}，未删除任何数据。`,
          );
        }
        throw ApiError.internal('回退回合失败，操作已中止。');
      }

      // no-op 回退（幂等重放，什么都没删）不广播：伪造的 `[now, now)` 窗口会与
      // 前端已有的作废窗口合并、把右边界推到当前时刻，过滤掉随后重发的新回合。
      if (result.rollback.applied !== false) {
        publishSessionRolledBackEvent({ receipt: result.rollback, userId: user.sub });
      }
      step.succeed(undefined, { count: result.messages.length });
      return reply.send({ messages: result.messages, rollback: result.rollback });
    },
  );

  app.delete(
    '/sessions/:sessionId',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId } = request.params as { sessionId: string };
      const { step } = startRequestWorkflow(request, 'session.delete', undefined, { sessionId });

      const sessionsToDelete = loadSessionDeletionRows(sessionId, user.sub);
      if (sessionsToDelete.length === 0) {
        throw ApiError.notFound('目标会话不存在。');
      }

      const timedOutSessionId = await stopSessionStreamsForDeletion({
        sessionIds: new Set(sessionsToDelete.map(({ id }) => id)),
        userId: user.sub,
        timeoutMs: SESSION_DELETE_STOP_TIMEOUT_MS,
      });
      const timedOutSession = sessionsToDelete.find(({ id }) => id === timedOutSessionId);
      if (!timedOutSession) {
        await reconcileSessionRuntimeRowsForResponse(sessionsToDelete, user.sub);
      }
      // 停流期间可能有新子会话或新一轮运行。提交前重新读取并检查，中间不让出执行权。
      const currentSessions = loadSessionDeletionRows(sessionId, user.sub);
      if (currentSessions.length === 0) throw ApiError.notFound('目标会话不存在。');
      const blockingSession = timedOutSession
        ? { reason: 'stream', session: timedOutSession }
        : findSessionDeletionBlocker({
            hasInFlightStream: (candidateSessionId) =>
              Boolean(
                getAnyInFlightStreamRequestForSession({
                  sessionId: candidateSessionId,
                  userId: user.sub,
                }),
              ),
            sessionsToDelete: currentSessions,
            userId: user.sub,
          });
      if (blockingSession) {
        step.fail('session not deletable', {
          blockReason: blockingSession.reason,
          blockingSessionId: blockingSession.session.id,
          blockingSessionState: blockingSession.session.state_status,
        });
        return reply.status(409).send({
          blockReason: blockingSession.reason,
          error: SESSION_ROUTE_ERROR_MESSAGES.deleteBlocked,
          sessionId: blockingSession.session.id,
          state_status: blockingSession.session.state_status,
        });
      }

      const sessions = currentSessions.map(({ id }) => ({
        id,
        taskGraphProjectRoot: resolveTaskGraphProjectRootForDelete(id),
      }));
      deleteSessionTree({ sessions, userId: user.sub });
      deletionCleanup.schedule();
      const { invalidateSessionExtensionConnections } =
        await import('../session-extension/session-extension-service.js');
      for (const { id } of sessions) await invalidateSessionExtensionConnections(user.sub, id);
      step.succeed(undefined, { deletedCount: sessions.length });
      return reply.send({
        deletedSessionIds: sessions.map(({ id }) => id),
        ok: true,
      });
    },
  );

  const patchSessionSchema = z.object({
    title: z.string().min(1).max(200).optional(),
    state_status: z.enum(['idle', 'running', 'paused']).optional(),
    metadata: z.record(z.unknown()).optional(),
  });

  app.patch(
    '/sessions/:sessionId',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId } = request.params as { sessionId: string };
      const { step, child } = startRequestWorkflow(request, 'session.patch', undefined, {
        sessionId,
      });
      const body = parseBody(patchSessionSchema, request.body);

      const session = sqliteGet<SessionRow>(
        'SELECT id, metadata_json FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
        [sessionId, user.sub],
      );
      if (!session) {
        throw ApiError.notFound('目标会话不存在。');
      }

      let nextMetadataJson: string | null = null;
      let pendingSshConnectionId: string | null = null;
      let pendingSshUnbind = false;
      let pendingCheckpointChanged = false;
      if (body.metadata !== undefined) {
        const metadataPatch = validateSessionMetadataPatch(body.metadata);
        if (!metadataPatch.success) {
          step.fail('invalid metadata');
          return reply.status(400).send({
            error: SESSION_ROUTE_ERROR_MESSAGES.metadataInvalid,
            issues: metadataPatch.error.issues,
          });
        }
        // `updatedAt` / `updatedBy` 只由服务端写：PATCH 里带这两个字段是为了复用
        // 同一份 zod schema，进入合并前强制覆盖成「用户此刻操作」。
        if (metadataPatch.data.checkpoint !== undefined) {
          metadataPatch.data.checkpoint = {
            ...metadataPatch.data.checkpoint,
            updatedAt: Date.now(),
            updatedBy: 'user',
          };
          pendingCheckpointChanged = true;
        }
        const currentMetadata = parseSessionMetadataJson(session.metadata_json);
        // 来源托管会话（渠道 / 定时任务）的对话模式由来源侧配置决定，网页端一律不得改写：
        // 该键被误写成 `clarify` 后，澄清只读白名单会把渠道回复工具整套过滤掉（表现为
        // 「渠道里再也回不了消息」）。此处做**字段级拒写**——剥掉该键后本次 patch 的
        // 其余字段照常生效，旧客户端也不会因此整条请求 400。
        if (
          isSourceManagedSessionMetadata(currentMetadata) &&
          Object.hasOwn(metadataPatch.data, 'dialogueMode')
        ) {
          delete metadataPatch.data.dialogueMode;
        }
        // 合并后的元数据决定本会话是否处于 SSH 远程工作区模式：patch 里可能
        // 只带 workingDirectory（远端路径），SSH 身份来自已存的 metadata。
        const mergedMetadataForPolicy = { ...currentMetadata, ...metadataPatch.data };
        const mergedSshConnectionId = extractSessionSshConnectionId(mergedMetadataForPolicy);
        // 显式传 `sshConnectionId: null` 表示清除 SSH 绑定（持久化字段一并移除，
        // 并在写入后解除会话↔连接绑定）；清除动作同时意味着离开 SSH 工作区，
        // 因此随后的路径写入按本地语义处理且不受「首次绑定不可变」锁限制。
        const isExplicitSshClear =
          Object.hasOwn(metadataPatch.data, 'sshConnectionId') &&
          metadataPatch.data['sshConnectionId'] === null;
        // 显式传 `agentId: null` 表示清除会话绑定的 Agent（持久化字段一并移除）。
        // 没有这条清除路径时，客户端「取消选择 Agent」表达不出来，旧绑定会被
        // `resolveStreamModelRoute` 的会话级回退继续使用。
        const isExplicitAgentClear =
          Object.hasOwn(metadataPatch.data, 'agentId') && metadataPatch.data['agentId'] === null;
        // 显式传 `contextWindowOverride: null` 表示清除会话级上下文挡位，回退到
        // 模型级配置（`user_settings.providers` 里该模型的 contextWindowOverride）。
        // 不清键的话 `resolveStreamModelRoute` 会一直把它当会话级覆盖使用。
        const isExplicitContextWindowOverrideClear =
          Object.hasOwn(metadataPatch.data, 'contextWindowOverride') &&
          metadataPatch.data['contextWindowOverride'] === null;
        const requestedWorkingDirectory = getRequestedWorkingDirectory(metadataPatch.data, {
          sshSession: mergedSshConnectionId !== null,
        });
        if (
          requestedWorkingDirectory === null &&
          typeof metadataPatch.data['workingDirectory'] === 'string'
        ) {
          const pathStep = child('path-safety');
          pathStep.fail('forbidden path');
          step.fail('forbidden path');
          return reply.status(403).send({ error: SESSION_ROUTE_ERROR_MESSAGES.workspaceForbidden });
        }
        const currentParentSessionId = extractParentSessionIdFromMetadata(currentMetadata);
        const requestedParentSessionId =
          extractParentSessionIdFromMetadata(metadataPatch.data) ?? undefined;
        const parentValidation = validateParentSessionBinding({
          currentParentSessionId,
          parentSessionId: requestedParentSessionId,
          sessionId,
          userId: user.sub,
        });
        if (!parentValidation.ok) {
          step.fail(parentValidation.reason);
          return reply.status(parentValidation.statusCode).send({ error: parentValidation.error });
        }
        // SSH 远程工作区允许切换远端目录 / 连接；显式清除绑定允许在同一次请求
        // 内改落本地路径；本地工作区的「首次绑定后不可变」锁保持不变。
        if (
          mergedSshConnectionId === null &&
          !isExplicitSshClear &&
          isSessionWorkspaceRebindingAttempt(currentMetadata, requestedWorkingDirectory)
        ) {
          step.fail('workspace immutable');
          return reply.status(409).send({ error: SESSION_WORKSPACE_IMMUTABLE_ERROR });
        }
        const requestedSshConnectionId = extractSessionSshConnectionId(metadataPatch.data);
        if (requestedSshConnectionId) {
          const sshConnection = getSshService().getConnection(user.sub, requestedSshConnectionId);
          if (!sshConnection) {
            step.fail('ssh connection not found');
            return reply.status(404).send({ error: 'SSH 连接不存在或不属于当前账号。' });
          }
        }
        const normalizedMetadata = mergeSessionMetadataForUpdate(
          currentMetadata,
          metadataPatch.data,
        );
        if (normalizedMetadata.workingDirectory === null) {
          const pathStep = child('path-safety');
          pathStep.fail('forbidden path');
          step.fail('forbidden path');
          return reply.status(403).send({ error: SESSION_ROUTE_ERROR_MESSAGES.workspaceForbidden });
        }

        if (isExplicitSshClear) {
          delete normalizedMetadata.metadata['sshConnectionId'];
          pendingSshUnbind = true;
        }
        if (isExplicitAgentClear) {
          delete normalizedMetadata.metadata['agentId'];
        }
        if (isExplicitContextWindowOverrideClear) {
          delete normalizedMetadata.metadata['contextWindowOverride'];
        }

        nextMetadataJson = JSON.stringify(normalizedMetadata.metadata);
        pendingSshConnectionId = extractSessionSshConnectionId(normalizedMetadata.metadata);
      }

      if (body.title !== undefined) {
        renameSessionTitle({
          sessionId,
          userId: user.sub,
          title: body.title,
          metadataJson: nextMetadataJson,
        });
      } else if (nextMetadataJson !== null) {
        sqliteRun(
          "UPDATE sessions SET metadata_json = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?",
          [nextMetadataJson, sessionId, user.sub],
        );
      }

      if (pendingCheckpointChanged && nextMetadataJson !== null) {
        const checkpoint = readSessionCheckpoint(parseSessionMetadataJson(nextMetadataJson));
        publishSessionCheckpointChangedEvent({
          checkpoint,
          sessionId,
          timestamp: Date.now(),
          type: 'session.checkpoint.changed',
          userId: user.sub,
        });
        if (checkpoint) {
          syncSessionCheckpointBlockedNotification({
            checkpoint,
            sessionId,
            userId: user.sub,
          });
        }
      }

      // Workspace metadata may have changed (working directory etc).
      // Invalidate the per-user allowlist cache so the next workspace
      // endpoint call sees the new value.
      if (nextMetadataJson !== null) {
        invalidateUserWorkspaceAllowlist(user.sub);
        // SSH 远程工作区：确保会话与连接在内存 registry + 持久层中绑定
        // （归属已在上方校验；best-effort，失败不阻断元数据更新）。
        if (pendingSshConnectionId) {
          try {
            getSshService().bindSession(user.sub, sessionId, pendingSshConnectionId);
          } catch (error) {
            request.log.warn({ err: error }, 'session patch: ssh binding failed');
          }
        }
        if (pendingSshUnbind) {
          try {
            getSshService().unbindSession(user.sub, sessionId);
          } catch (error) {
            request.log.warn({ err: error }, 'session patch: ssh unbind failed');
          }
        }
      }

      step.succeed();
      return reply.send({ ok: true });
    },
  );

  // P3-WARP stage 0 (workflow 260509): the legacy contract bound a
  // session to its first workspace forever via
  // `isSessionWorkspaceRebindingAttempt`, which the ADR identified as
  // the primary blocker for "continue this session in another
  // workspace". The endpoint now accepts an explicit `force=true`
  // opt-in: by default the immutable lock still applies (existing
  // callers continue to get 409 if they try to rebind), but a caller
  // that knows what it is doing can flip the toggle to warp the
  // session forward. Each successful warp is logged into
  // `metadata.workspaceWarpHistory` so the workspace-resolution chain
  // and operators can audit the move trail.
  const patchWorkspaceSchema = z.object({
    workingDirectory: z.string().nullable(),
    force: z.boolean().optional(),
  });

  app.patch(
    '/sessions/:sessionId/workspace',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId } = request.params as { sessionId: string };
      const { step, child } = startRequestWorkflow(request, 'session.patch.workspace', undefined, {
        sessionId,
      });
      const body = parseBody(patchWorkspaceSchema, request.body);

      const warpResult = warpSessionWorkspace({
        sessionId,
        userId: user.sub,
        workingDirectory: body.workingDirectory,
        force: body.force === true,
        onSshUnbindWarning: (error) => {
          request.log.warn({ err: error }, 'session warp: ssh unbind failed');
        },
      });

      switch (warpResult.kind) {
        case 'not_found':
          throw ApiError.notFound('目标会话不存在。');
        case 'forbidden_path': {
          const pathStep = child('path-safety');
          pathStep.fail('forbidden path');
          step.fail('forbidden path');
          return reply.status(403).send({ error: SESSION_ROUTE_ERROR_MESSAGES.workspaceForbidden });
        }
        case 'immutable':
          step.fail('workspace immutable');
          return reply.status(409).send({ error: SESSION_WORKSPACE_IMMUTABLE_ERROR });
        case 'unchanged':
          step.succeed(undefined, { unchanged: true });
          return reply.send({ ok: true, workingDirectory: warpResult.workingDirectory });
        case 'warped':
          step.succeed(undefined, warpResult.forced ? { warped: true } : undefined);
          return reply.send({
            ok: true,
            workingDirectory: warpResult.workingDirectory,
            ...(warpResult.forced ? { warped: true } : {}),
          });
      }
    },
  );

  app.get(
    '/sessions/:sessionId/children',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId } = request.params as { sessionId: string };
      const { step } = startRequestWorkflow(request, 'session.children.list', undefined, {
        sessionId,
      });
      const query = parseQuery(
        childSessionQuerySchema,
        (request as FastifyRequest & { query: unknown }).query,
      );

      const parent = sqliteGet<SessionRow>(
        `SELECT ${buildSafeSessionSelectColumns()} FROM sessions WHERE id = ? AND user_id = ? LIMIT 1`,
        [sessionId, user.sub],
      );

      if (!parent) {
        throw ApiError.notFound('目标会话不存在。');
      }

      const sessions = sqliteAll<SessionRow>(
        `SELECT ${buildSafeSessionSelectColumns()} FROM sessions WHERE user_id = ? ORDER BY updated_at DESC`,
        [user.sub],
      );

      const descendantSessionIds = [...collectDescendantSessionIds(sessions, sessionId)].filter(
        (childSessionId) => childSessionId !== sessionId,
      );

      const childRows = await reconcileSessionRuntimeRowsForResponse(
        descendantSessionIds
          .map(
            (childSessionId) => sessions.find((session) => session.id === childSessionId) ?? null,
          )
          .filter((session): session is SessionRow => session !== null)
          .slice(query.offset, query.offset + query.limit),
        user.sub,
        { releaseStaleDeciding: false },
      );

      const children = childRows.map((session) =>
        toPublicSessionResponse(
          {
            ...session,
            metadata_json: sanitizeSessionMetadataJson(session.metadata_json),
          },
          filterVisibleSessionMessages(
            listSessionMessagesV2({
              sessionId: session.id,
              userId: user.sub,
            }),
          ),
        ),
      );

      step.succeed(undefined, { count: children.length });
      return reply.send({ sessions: children });
    },
  );

  app.get(
    '/sessions/:sessionId/tasks',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId } = request.params as { sessionId: string };
      const { step } = startRequestWorkflow(request, 'session.tasks.get', undefined, { sessionId });

      const session = sqliteGet<SessionRow>(
        `SELECT ${buildSafeSessionSelectColumns()} FROM sessions WHERE id = ? AND user_id = ? LIMIT 1`,
        [sessionId, user.sub],
      );

      if (!session) {
        throw ApiError.notFound('目标会话不存在。');
      }

      const sessions = sqliteAll<SessionRow>(
        `SELECT ${buildSafeSessionSelectColumns()} FROM sessions WHERE user_id = ? ORDER BY updated_at DESC`,
        [user.sub],
      );
      const sessionsById = new Map(sessions.map((candidate) => [candidate.id, candidate]));
      const visibleSessionIds = new Set<string>([
        ...collectAncestorSessionIds(sessionsById, sessionId),
        ...collectDescendantSessionIds(sessions, sessionId),
      ]);
      const reconciledSessions = await reconcileSessionRuntimeRowsForResponse(
        sessions.filter((candidate) => visibleSessionIds.has(candidate.id)),
        user.sub,
      );
      const reconciledSessionsById = new Map(
        reconciledSessions.map((candidate) => [candidate.id, candidate] as const),
      );
      const mergedSessions = sessions.map(
        (candidate) => reconciledSessionsById.get(candidate.id) ?? candidate,
      );
      const includedSessionIds = collectDescendantSessionIds(mergedSessions, sessionId);
      const { tasks, updatedAt } = await buildMergedSessionTaskProjection({
        includedSessionIds,
        sessions: mergedSessions,
        sessionId,
      });
      step.succeed(undefined, { count: tasks.length });
      return reply.send({ tasks, updatedAt });
    },
  );

  app.post(
    '/sessions/:sessionId/tasks/:taskId/cancel',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId, taskId } = request.params as { sessionId: string; taskId: string };
      const { step } = startRequestWorkflow(request, 'session.task.cancel', undefined, {
        sessionId,
        taskId,
      });

      const session = sqliteGet<SessionRow>(
        `SELECT ${buildSafeSessionSelectColumns()} FROM sessions WHERE id = ? AND user_id = ? LIMIT 1`,
        [sessionId, user.sub],
      );
      if (!session) {
        throw ApiError.notFound('目标会话不存在。');
      }

      const sessions = sqliteAll<SessionRow>(
        `SELECT ${buildSafeSessionSelectColumns()} FROM sessions WHERE user_id = ? ORDER BY updated_at DESC`,
        [user.sub],
      );
      const includedSessionIds = collectDescendantSessionIds(sessions, sessionId);
      const taskEntry = await findVisibleTaskEntry({
        includedSessionIds,
        sessionId,
        sessions,
        taskId,
      });
      if (!taskEntry) {
        step.fail('task not found');
        return reply.status(404).send({ error: SESSION_ROUTE_ERROR_MESSAGES.taskNotFound });
      }

      if (
        taskEntry.task.status === 'completed' ||
        taskEntry.task.status === 'failed' ||
        taskEntry.task.status === 'cancelled'
      ) {
        step.fail('task not cancellable');
        return reply.status(409).send({ error: SESSION_ROUTE_ERROR_MESSAGES.taskNotCancellable });
      }

      const childSessionId = taskEntry.task.sessionId;
      if (childSessionId) {
        const result = await terminateChildSession({
          childSessionId,
          graphSessionId: taskEntry.graphSessionId,
          reason: 'cancelled',
          taskId,
          userId: user.sub,
        });
        // 任务取消 = 子会话整段断掉：连带作废它的待审批 / 待回答交互。
        // 只终止流而不清 pending 时，下一次 `reconcileSessionStateStatus` 会因为
        // pending 交互把已终止的子会话重新掰回 paused（与 `stopChildSessions` 同因）。
        let cancelledPermissions = 0;
        let cancelledQuestions = 0;
        if (result.terminated) {
          cancelledPermissions = cancelPendingPermissionRequestsForSession({
            sessionId: childSessionId,
            userId: user.sub,
          });
          cancelledQuestions = cancelPendingQuestionRequestsForSession({
            sessionId: childSessionId,
            userId: user.sub,
          });
        }
        if (cancelledPermissions > 0 || cancelledQuestions > 0) {
          expireActionableNotificationsForSession({
            sessionId: childSessionId,
            userId: user.sub,
          });
        }
        step.succeed(undefined, { cancelled: result.terminated, stopped: result.stopped });
        return reply.send({
          cancelled: result.terminated,
          stopped: result.stopped,
          cancelledPermissions,
          cancelledQuestions,
        });
      }

      // 与派发 / 结算互斥：`taskEntry.graph` 是更早一次 load 的快照，直接 save
      // 会覆盖期间新增的 task（见 `task/task-graph-mutex.ts`）。
      await withTaskGraphMutex(taskEntry.graphSessionId, async () => {
        const freshGraph = await taskManager.loadOrCreate(
          taskEntry.graph.projectRoot,
          taskEntry.graphSessionId,
        );
        taskManager.cancelTask(freshGraph, taskId);
        await taskManager.save(freshGraph);
      });

      step.succeed(undefined, { cancelled: true, stopped: false });
      return reply.send({ cancelled: true, stopped: false });
    },
  );

  const stopChildSessionsSchema = z
    .object({
      childSessionIds: z.array(z.string().min(1)).min(1).max(100).optional(),
      all: z.boolean().optional(),
    })
    .strict()
    .refine((value) => value.all === true || (value.childSessionIds?.length ?? 0) > 0, {
      message: '必须提供 childSessionIds 或 all=true。',
      path: ['childSessionIds'],
    });

  app.post(
    '/sessions/:sessionId/children/stop',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId } = request.params as { sessionId: string };
      const { step } = startRequestWorkflow(request, 'session.children.stop', undefined, {
        sessionId,
      });
      const body = parseBody(stopChildSessionsSchema, request.body);

      const result = await stopDirectChildSessions({
        parentSessionId: sessionId,
        userId: user.sub,
        ...(body.childSessionIds !== undefined ? { childSessionIds: body.childSessionIds } : {}),
        ...(body.all !== undefined ? { all: body.all } : {}),
      });
      if (!result) {
        step.fail('session not found');
        return reply.status(404).send({ error: '目标会话不存在。' });
      }

      step.succeed(undefined, {
        stopped: result.stopped.length,
        failed: result.failed.length,
      });
      return reply.send(result);
    },
  );

  const importSessionSchema = z.object({
    id: z.string().optional(),
    messages: z.array(z.unknown()).default([]),
    exportedAt: z.string().optional(),
  });

  app.post(
    '/sessions/import',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step } = startRequestWorkflow(request, 'session.import');
      const user = request.user as JwtPayload;
      const body = parseBody(importSessionSchema, request.body);

      const id = randomUUID();
      const normalizedMessages = normalizeImportedMessages(body.messages);
      const validation = validateImportedMessagesPayload(normalizedMessages);
      if (!validation.ok) {
        step.fail('import too large');
        return reply.status(413).send({ error: validation.error });
      }
      sqliteRun(
        'INSERT INTO sessions (id, user_id, messages_json, state_status, metadata_json) VALUES (?, ?, ?, ?, ?)',
        [id, user.sub, validation.serializedMessages, 'idle', '{}'],
      );
      step.succeed(undefined, {
        sessionId: id,
        messages: normalizedMessages.length,
      });
      return reply.status(201).send({ sessionId: id });
    },
  );
}

function normalizeImportedMessages(messages: unknown[]): unknown[] {
  return messages.map((message) => {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      return message;
    }
    return {
      ...(message as Record<string, unknown>),
      id: makeOrderedMessageId(),
    };
  });
}

export function extractParentSessionIdFromMetadata(
  metadata: Record<string, unknown>,
): string | null {
  const parentSessionId = metadata['parentSessionId'];
  return typeof parentSessionId === 'string' ? parentSessionId : null;
}

function getRequestedWorkingDirectory(
  metadata: Record<string, unknown>,
  options: { sshSession?: boolean } = {},
): string | null | undefined {
  const workingDirectory = metadata['workingDirectory'];
  if (typeof workingDirectory !== 'string') {
    return undefined;
  }

  // SSH 远程工作区：patch 里可能只携带 workingDirectory（远端路径），是否属于
  // SSH 会话由调用方基于「合并后的会话 metadata」判断（options.sshSession）。
  if (options.sshSession || extractSessionSshConnectionId(metadata)) {
    return normalizeSshRemoteWorkingDirectory(workingDirectory);
  }

  return validateWorkspacePath(workingDirectory);
}

export function validateParentSessionBinding(input: {
  currentParentSessionId?: string | null;
  parentSessionId?: string | null;
  sessionId?: string;
  userId: string;
}): { ok: true } | { error: string; ok: false; reason: string; statusCode: number } {
  if (!input.parentSessionId) {
    return { ok: true };
  }

  if (input.sessionId && input.parentSessionId === input.sessionId) {
    return {
      ok: false,
      statusCode: 400,
      reason: 'invalid parent',
      error: SESSION_ROUTE_ERROR_MESSAGES.selfParent,
    };
  }

  if (input.currentParentSessionId && input.currentParentSessionId !== input.parentSessionId) {
    return {
      ok: false,
      statusCode: 409,
      reason: 'parent immutable',
      error: SESSION_PARENT_IMMUTABLE_ERROR,
    };
  }

  const parentSession = sqliteGet<{ id: string }>(
    'SELECT id FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
    [input.parentSessionId, input.userId],
  );
  if (!parentSession) {
    return {
      ok: false,
      statusCode: 404,
      reason: 'parent not found',
      error: SESSION_ROUTE_ERROR_MESSAGES.parentNotFound,
    };
  }

  return { ok: true };
}

export { normalizeImportedMessages };
