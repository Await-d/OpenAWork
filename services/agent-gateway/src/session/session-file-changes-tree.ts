import { sqliteAll, sqliteGet } from '../infra/db.js';
import { ApiError } from '../infra/error-response.js';
import { buildSqlitePlaceholders, chunkSqliteBindValues } from '../infra/sqlite-batch.js';
import { collectDescendantSessionIds, type SessionTreeRow } from './session-descendant-tree.js';
import {
  buildSessionFileChangesProjection,
  type SessionFileChangesProjection,
} from './session-file-changes-projection.js';
import {
  listSessionFileDiffs,
  listSessionFileDiffsWithText,
  listSessionsFileDiffs,
  listSessionsFileDiffsWithText,
} from './session-file-diff-store.js';
import {
  listReviewDecisions,
  type SessionFileReviewDecisionRecord,
} from './session-file-review-decision-store.js';
import { listSessionSnapshots } from './session-snapshot-store.js';

interface FileChangeTreeSessionRow extends SessionTreeRow {
  state_status: string;
}

export interface FileChangeActionSessionRow {
  id: string;
  metadata_json: string;
  state_status: string;
}

const FILE_CHANGE_TREE_COLUMNS = 'id, metadata_json, team_parent_session_id, state_status';

/**
 * 读取文件变更/审查面板需要的会话树行（根 + 后代，双父链并集）。
 *
 * 与 `routes/sessions.ts` 的通用 `listSessionTreeRows` 使用同一套按层 BFS 与两条
 * 表达式/部分索引查询，但只取这几个字段（共享会话的文件变更读取也要走同一条树）。
 */
function listFileChangeTreeRows(input: {
  rootSessionId: string;
  userId: string;
}): FileChangeTreeSessionRow[] {
  const root = sqliteGet<FileChangeTreeSessionRow>(
    `SELECT ${FILE_CHANGE_TREE_COLUMNS}
     FROM sessions
     WHERE id = ? AND user_id = ?
     LIMIT 1`,
    [input.rootSessionId, input.userId],
  );
  if (!root) {
    return [];
  }

  const rowsById = new Map<string, FileChangeTreeSessionRow>([[root.id, root]]);
  let frontier: string[] = [root.id];
  while (frontier.length > 0) {
    const next: string[] = [];
    for (const parentIds of chunkSqliteBindValues(frontier, 1)) {
      const placeholders = buildSqlitePlaceholders(parentIds.length, ', ');
      const metadataChildren = sqliteAll<FileChangeTreeSessionRow>(
        `SELECT ${FILE_CHANGE_TREE_COLUMNS}
         FROM sessions
         WHERE user_id = ?
           AND (CASE WHEN json_valid(metadata_json) THEN json_extract(metadata_json, '$.parentSessionId') END) IN (${placeholders})`,
        [input.userId, ...parentIds],
      );
      const teamChildren = sqliteAll<FileChangeTreeSessionRow>(
        `SELECT ${FILE_CHANGE_TREE_COLUMNS}
         FROM sessions
         WHERE user_id = ? AND team_parent_session_id IN (${placeholders})`,
        [input.userId, ...parentIds],
      );
      for (const child of [...metadataChildren, ...teamChildren]) {
        if (rowsById.has(child.id)) {
          continue;
        }
        rowsById.set(child.id, child);
        next.push(child.id);
      }
    }
    frontier = next;
  }
  return [...rowsById.values()];
}

/** 会话子树全部 session id（含根自身），用于合并文件变更与审查决定。 */
export function listSessionFileChangeTreeSessionIds(input: {
  rootSessionId: string;
  userId: string;
}): string[] {
  const treeRows = listFileChangeTreeRows(input);
  if (treeRows.length === 0) {
    return [input.rootSessionId];
  }
  return [...collectDescendantSessionIds(treeRows, input.rootSessionId)];
}

/**
 * 团队合并视图的审查 / 回滚目标解析：把 `sourceSessionId` 定位到实际产生该变更
 * 的后代会话。`sourceSessionId` 必须属于当前会话树（按用户隔离），否则 400。
 */
export function resolveFileChangeActionSession(input: {
  session: FileChangeActionSessionRow;
  sessionId: string;
  sourceSessionId?: string;
  userId: string;
}): { session: FileChangeActionSessionRow; sessionId: string } {
  const sourceSessionId = input.sourceSessionId?.trim();
  if (!sourceSessionId || sourceSessionId === input.sessionId) {
    return { session: input.session, sessionId: input.sessionId };
  }
  const treeRows = listFileChangeTreeRows({
    rootSessionId: input.sessionId,
    userId: input.userId,
  });
  const descendants = collectDescendantSessionIds(treeRows, input.sessionId);
  if (!descendants.has(sourceSessionId)) {
    throw ApiError.badRequest('目标文件变更不属于当前会话的会话树。');
  }
  const target = treeRows.find((row) => row.id === sourceSessionId);
  if (!target) {
    throw ApiError.notFound('目标会话不存在。');
  }
  return {
    session: {
      id: target.id,
      metadata_json: target.metadata_json ?? '{}',
      state_status: target.state_status ?? 'idle',
    },
    sessionId: target.id,
  };
}

/** 合并多个会话的快照，并给每条快照与其中的文件记录标上归属会话 id。 */
export function listMergedSessionSnapshots(sessionIds: readonly string[], userId: string) {
  const snapshots = sessionIds.flatMap((sessionId) =>
    listSessionSnapshots({ sessionId, userId }).map((snapshot) => ({
      ...snapshot,
      sessionId,
      ...(snapshot.files ? { files: snapshot.files.map((file) => ({ ...file, sessionId })) } : {}),
    })),
  );
  snapshots.sort((left, right) => {
    const byTime = right.createdAt.localeCompare(left.createdAt);
    if (byTime !== 0) {
      return byTime;
    }
    const byRef = left.snapshotRef.localeCompare(right.snapshotRef);
    return byRef !== 0 ? byRef : left.sessionId.localeCompare(right.sessionId);
  });
  return snapshots;
}

/**
 * 读取一个会话（或整棵会话树）的文件变更 + 审查决定。owner 与共享只读端点共用，
 * 保证两条鉴权路径下的聚合口径、排序与 `sessionId` 归属完全一致。
 */
export async function loadSessionFileChangesForTree(input: {
  includeDescendants: boolean;
  includeText: boolean;
  rootSessionId: string;
  userId: string;
}): Promise<{
  fileChanges: SessionFileChangesProjection;
  reviewDecisions: SessionFileReviewDecisionRecord[];
}> {
  const sessionIds = input.includeDescendants
    ? listSessionFileChangeTreeSessionIds({
        rootSessionId: input.rootSessionId,
        userId: input.userId,
      })
    : [input.rootSessionId];
  const fileDiffs = input.includeDescendants
    ? input.includeText
      ? await listSessionsFileDiffsWithText({ sessionIds, userId: input.userId })
      : listSessionsFileDiffs({ sessionIds, userId: input.userId })
    : input.includeText
      ? await listSessionFileDiffsWithText({
          sessionId: input.rootSessionId,
          userId: input.userId,
        })
      : listSessionFileDiffs({
          sessionId: input.rootSessionId,
          userId: input.userId,
        });
  const snapshots = input.includeDescendants
    ? listMergedSessionSnapshots(sessionIds, input.userId)
    : listSessionSnapshots({ sessionId: input.rootSessionId, userId: input.userId });
  const fileChanges = buildSessionFileChangesProjection({ fileDiffs, snapshots });
  const reviewDecisions = input.includeDescendants
    ? sessionIds.flatMap((targetSessionId) =>
        listReviewDecisions({ sessionId: targetSessionId, userId: input.userId }),
      )
    : listReviewDecisions({ sessionId: input.rootSessionId, userId: input.userId });
  return { fileChanges, reviewDecisions };
}
