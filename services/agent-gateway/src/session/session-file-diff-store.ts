import type {
  FileBackupRef,
  FileChangeGuaranteeLevel,
  FileChangeSourceKind,
  FileDiffContent,
  ToolCallObservabilityAnnotation,
} from '@openAwork/shared';
import { WORKSPACE_ROOT, sqliteAll, sqliteGet, sqliteRun } from '../infra/db.js';
import { buildSqlitePlaceholders, chunkSqliteBindValues } from '../infra/sqlite-batch.js';
import {
  captureBeforeWriteBackup,
  readSessionFileBackupContent,
} from './session-file-backup-store.js';
import {
  extractSessionWorkingDirectory,
  parseSessionMetadataJson,
} from './session-workspace-metadata.js';

interface SessionFileDiffRow {
  client_request_id: string | null;
  file_path: string;
  before_backup_id: string | null;
  after_backup_id: string | null;
  additions: number;
  deletions: number;
  status: string | null;
  source_kind: string | null;
  guarantee_level: string | null;
  observability_json: string | null;
  backup_before_ref_json: string | null;
  backup_after_ref_json: string | null;
  tool_name: string;
  tool_call_id: string | null;
  request_id: string;
  workspace_root: string | null;
  created_at: string;
}

function resolveSessionWorkspaceRoot(sessionId: string, userId: string): string {
  const row = sqliteGet<{ metadata_json: string | null }>(
    'SELECT metadata_json FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
    [sessionId, userId],
  );
  if (!row?.metadata_json) {
    return WORKSPACE_ROOT;
  }
  return (
    extractSessionWorkingDirectory(parseSessionMetadataJson(row.metadata_json)) ?? WORKSPACE_ROOT
  );
}

export async function persistSessionFileDiffs(input: {
  sessionId: string;
  userId: string;
  clientRequestId?: string;
  requestId: string;
  toolName: string;
  diffs: FileDiffContent[];
  toolCallId?: string;
  sourceKind?: FileChangeSourceKind;
  guaranteeLevel?: FileChangeGuaranteeLevel;
  backupBeforeRef?: FileBackupRef;
  backupAfterRef?: FileBackupRef;
  observability?: ToolCallObservabilityAnnotation;
  workspaceRoot?: string;
}): Promise<void> {
  const workspaceRoot =
    input.workspaceRoot ?? resolveSessionWorkspaceRoot(input.sessionId, input.userId);
  for (const diff of input.diffs) {
    // Store before/after content as file system backups instead of in DB
    const beforeBackupRef =
      diff.backupBeforeRef ??
      (diff.before !== undefined
        ? await captureBeforeWriteBackup({
            sessionId: input.sessionId,
            userId: input.userId,
            filePath: diff.file,
            content: diff.before,
            kind: 'before_write',
            toolName: diff.toolName ?? input.toolName,
            requestId: input.requestId,
            toolCallId: diff.toolCallId ?? input.toolCallId,
          })
        : undefined);
    const afterBackupRef =
      diff.backupAfterRef ??
      (diff.after !== undefined
        ? await captureBeforeWriteBackup({
            sessionId: input.sessionId,
            userId: input.userId,
            filePath: diff.file,
            content: diff.after,
            kind: 'after_write',
            toolName: diff.toolName ?? input.toolName,
            requestId: input.requestId,
            toolCallId: diff.toolCallId ?? input.toolCallId,
          })
        : undefined);

    sqliteRun(
      `INSERT OR REPLACE INTO session_file_diffs
       (session_id, user_id, client_request_id, request_id, tool_name, tool_call_id, file_path, before_backup_id, after_backup_id, additions, deletions, status, source_kind, guarantee_level, observability_json, backup_before_ref_json, backup_after_ref_json, workspace_root, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`,
      [
        input.sessionId,
        input.userId,
        diff.clientRequestId ?? input.clientRequestId ?? null,
        input.requestId,
        diff.toolName ?? input.toolName,
        diff.toolCallId ?? input.toolCallId ?? null,
        diff.file,
        beforeBackupRef?.backupId ?? null,
        afterBackupRef?.backupId ?? null,
        diff.additions,
        diff.deletions,
        diff.status ?? null,
        diff.sourceKind ?? input.sourceKind ?? 'structured_tool_diff',
        diff.guaranteeLevel ?? input.guaranteeLevel ?? 'medium',
        JSON.stringify(diff.observability ?? input.observability ?? null),
        JSON.stringify(beforeBackupRef ?? input.backupBeforeRef ?? null),
        JSON.stringify(afterBackupRef ?? input.backupAfterRef ?? null),
        workspaceRoot,
      ],
    );
  }
}

export interface SessionFileDiffAggregate {
  guaranteeLevels: FileChangeGuaranteeLevel[];
  sourceKinds: FileChangeSourceKind[];
  totalAdditions: number;
  totalDeletions: number;
  totalFileDiffs: number;
}

/**
 * 变更行的**聚合视图**（条数 / 增删总量 / 去重后的来源与保证等级）。
 *
 * listSessionFileDiffs 会把整行全量拉进内存（含 observability_json、备份 ref 等），
 * 而 /recovery 的文件变更摘要只需要这几个标量。一个跑过几百次文件改动的会话里
 * session_file_diffs 有数千行，全量拉取 + 在路由层 reduce 是纯浪费。
 */
export function aggregateSessionFileDiffs(input: {
  sessionId: string;
  userId: string;
}): SessionFileDiffAggregate {
  const totals = sqliteGet<{
    additions: number | null;
    deletions: number | null;
    total: number;
  }>(
    'SELECT COUNT(*) AS total, SUM(additions) AS additions, SUM(deletions) AS deletions' +
      ' FROM session_file_diffs WHERE session_id = ? AND user_id = ?',
    [input.sessionId, input.userId],
  );
  const distinct = sqliteAll<{
    guarantee_level: string | null;
    source_kind: string | null;
  }>(
    'SELECT DISTINCT source_kind, guarantee_level FROM session_file_diffs' +
      ' WHERE session_id = ? AND user_id = ?',
    [input.sessionId, input.userId],
  );

  const sourceKinds = new Set<FileChangeSourceKind>();
  const guaranteeLevels = new Set<FileChangeGuaranteeLevel>();
  for (const row of distinct) {
    if (
      row.source_kind === 'structured_tool_diff' ||
      row.source_kind === 'session_snapshot' ||
      row.source_kind === 'restore_replay' ||
      row.source_kind === 'workspace_reconcile' ||
      row.source_kind === 'manual_revert'
    ) {
      sourceKinds.add(row.source_kind);
    }
    if (
      row.guarantee_level === 'strong' ||
      row.guarantee_level === 'medium' ||
      row.guarantee_level === 'weak'
    ) {
      guaranteeLevels.add(row.guarantee_level);
    }
  }

  return {
    guaranteeLevels: [...guaranteeLevels],
    sourceKinds: [...sourceKinds],
    totalAdditions: totals?.additions ?? 0,
    totalDeletions: totals?.deletions ?? 0,
    totalFileDiffs: totals?.total ?? 0,
  };
}

export function listSessionFileDiffs(input: {
  sessionId: string;
  userId: string;
}): FileDiffContent[] {
  return listSessionFileDiffsWithWhere({
    sessionId: input.sessionId,
    userId: input.userId,
  });
}

export async function listSessionFileDiffsWithText(input: {
  sessionId: string;
  userId: string;
}): Promise<FileDiffContent[]> {
  return listSessionFileDiffsWithWhereAndText({
    sessionId: input.sessionId,
    userId: input.userId,
  });
}

export type SessionFileDiffWithSession = FileDiffContent & { sessionId: string };

interface SessionFileDiffRowWithSession extends SessionFileDiffRow {
  _rowid: number;
  session_id: string;
}

function listSessionFileDiffRowsForSessions(input: {
  sessionIds: readonly string[];
  userId: string;
}): SessionFileDiffRowWithSession[] {
  if (input.sessionIds.length === 0) {
    return [];
  }
  const rows: SessionFileDiffRowWithSession[] = [];
  for (const batch of chunkSqliteBindValues(input.sessionIds, 1)) {
    const placeholders = buildSqlitePlaceholders(batch.length, ', ');
    rows.push(
      ...sqliteAll<SessionFileDiffRowWithSession>(
        `SELECT rowid AS _rowid, session_id, client_request_id, file_path, before_backup_id, after_backup_id, additions, deletions, status, source_kind, guarantee_level, observability_json, backup_before_ref_json, backup_after_ref_json, tool_name, tool_call_id, request_id, workspace_root, created_at
         FROM session_file_diffs
         WHERE user_id = ? AND session_id IN (${placeholders})`,
        [input.userId, ...batch],
      ),
    );
  }
  rows.sort((left, right) => {
    if (left.created_at !== right.created_at) {
      return left.created_at < right.created_at ? 1 : -1;
    }
    // `created_at` 只有秒级精度；同一秒内多次写入（尤其来自不同子会话）必须用
    // 插入顺序（rowid）决定先后，否则合并视图的「最新 after / 块回滚」会随机错位。
    if (left._rowid !== right._rowid) {
      return right._rowid - left._rowid;
    }
    return left.file_path.localeCompare(right.file_path);
  });
  return rows;
}

/**
 * 读取一个会话子树（多个 session_id）的文件变更，并按时间全局倒序返回。
 *
 * 每条结果带 `sessionId` 归属，供团队「变更」tab 把合并结果里的审查 / 回滚操作
 * 路由回实际产生该变更的会话（备份、review decision、revert diff 都存在那个会话下）。
 */
export function listSessionsFileDiffs(input: {
  sessionIds: readonly string[];
  userId: string;
}): SessionFileDiffWithSession[] {
  return listSessionFileDiffRowsForSessions(input).map((row) => ({
    ...mapSessionFileDiffRow(row),
    sessionId: row.session_id,
  }));
}

export async function listSessionsFileDiffsWithText(input: {
  sessionIds: readonly string[];
  userId: string;
}): Promise<SessionFileDiffWithSession[]> {
  const results: SessionFileDiffWithSession[] = [];
  for (const row of listSessionFileDiffRowsForSessions(input)) {
    const beforeText = row.before_backup_id
      ? await readSessionFileBackupContent({
          backupId: row.before_backup_id,
          sessionId: row.session_id,
          userId: input.userId,
        })
      : null;
    const afterText = row.after_backup_id
      ? await readSessionFileBackupContent({
          backupId: row.after_backup_id,
          sessionId: row.session_id,
          userId: input.userId,
        })
      : null;
    results.push({
      ...mapSessionFileDiffRow(row, beforeText ?? undefined, afterText ?? undefined),
      sessionId: row.session_id,
    });
  }
  return results;
}

export function listRequestFileDiffs(input: {
  clientRequestId: string;
  sessionId: string;
  userId: string;
}): FileDiffContent[] {
  return listSessionFileDiffsWithWhere({
    sessionId: input.sessionId,
    userId: input.userId,
    whereClause: 'AND client_request_id = ?',
    whereParams: [input.clientRequestId],
  });
}

export async function listRequestFileDiffsWithText(input: {
  clientRequestId: string;
  sessionId: string;
  userId: string;
}): Promise<FileDiffContent[]> {
  return listSessionFileDiffsWithWhereAndText({
    sessionId: input.sessionId,
    userId: input.userId,
    whereClause: 'AND client_request_id = ?',
    whereParams: [input.clientRequestId],
  });
}

export function deleteRequestFileDiffs(input: {
  clientRequestId: string;
  sessionId: string;
  userId: string;
}): void {
  sqliteRun(
    'DELETE FROM session_file_diffs WHERE session_id = ? AND user_id = ? AND client_request_id = ?',
    [input.sessionId, input.userId, input.clientRequestId],
  );
}

export interface SessionFileDiffDetails {
  afterBackupContent: string | null;
  afterBackupId: string | null;
  beforeBackupContent: string | null;
  beforeBackupId: string | null;
  diff: FileDiffContent;
  workspaceRoot: string | null;
}

export async function getSessionFileDiffDetails(input: {
  filePath: string;
  requestId: string;
  sessionId: string;
  userId: string;
}): Promise<SessionFileDiffDetails | null> {
  const row = sqliteGet<SessionFileDiffRow>(
    `SELECT client_request_id, file_path, before_backup_id, after_backup_id, additions, deletions, status, source_kind, guarantee_level, observability_json, backup_before_ref_json, backup_after_ref_json, tool_name, tool_call_id, request_id, workspace_root, created_at
     FROM session_file_diffs
     WHERE session_id = ? AND user_id = ? AND request_id = ? AND file_path = ?
     LIMIT 1`,
    [input.sessionId, input.userId, input.requestId, input.filePath],
  );
  if (!row) {
    return null;
  }

  const beforeBackupContent = row.before_backup_id
    ? await readSessionFileBackupContent({
        backupId: row.before_backup_id,
        sessionId: input.sessionId,
        userId: input.userId,
      })
    : null;
  const afterBackupContent = row.after_backup_id
    ? await readSessionFileBackupContent({
        backupId: row.after_backup_id,
        sessionId: input.sessionId,
        userId: input.userId,
      })
    : null;

  return {
    afterBackupContent,
    afterBackupId: row.after_backup_id,
    beforeBackupId: row.before_backup_id,
    beforeBackupContent,
    diff: mapSessionFileDiffRow(
      row,
      beforeBackupContent ?? undefined,
      afterBackupContent ?? undefined,
    ),
    workspaceRoot: row.workspace_root,
  };
}

function listSessionFileDiffsWithWhere(input: {
  sessionId: string;
  userId: string;
  whereClause?: string;
  whereParams?: string[];
}): FileDiffContent[] {
  const rows = sqliteAll<SessionFileDiffRow>(
    `SELECT client_request_id, file_path, before_backup_id, after_backup_id, additions, deletions, status, source_kind, guarantee_level, observability_json, backup_before_ref_json, backup_after_ref_json, tool_name, tool_call_id, request_id, workspace_root, created_at
     FROM session_file_diffs
     WHERE session_id = ? AND user_id = ? ${input.whereClause ?? ''}
     ORDER BY created_at DESC, file_path ASC`,
    [input.sessionId, input.userId, ...(input.whereParams ?? [])],
  );
  // Synchronous: returns metadata only, before/after are empty strings
  // Use listSessionFileDiffsWithWhereAndText for full content
  return rows.map((row) => mapSessionFileDiffRow(row));
}

async function listSessionFileDiffsWithWhereAndText(input: {
  sessionId: string;
  userId: string;
  whereClause?: string;
  whereParams?: string[];
}): Promise<FileDiffContent[]> {
  const rows = sqliteAll<SessionFileDiffRow>(
    `SELECT client_request_id, file_path, before_backup_id, after_backup_id, additions, deletions, status, source_kind, guarantee_level, observability_json, backup_before_ref_json, backup_after_ref_json, tool_name, tool_call_id, request_id, workspace_root, created_at
     FROM session_file_diffs
     WHERE session_id = ? AND user_id = ? ${input.whereClause ?? ''}
     ORDER BY created_at DESC, file_path ASC`,
    [input.sessionId, input.userId, ...(input.whereParams ?? [])],
  );
  const results: FileDiffContent[] = [];
  for (const row of rows) {
    const beforeText = row.before_backup_id
      ? await readSessionFileBackupContent({
          backupId: row.before_backup_id,
          sessionId: input.sessionId,
          userId: input.userId,
        })
      : null;
    const afterText = row.after_backup_id
      ? await readSessionFileBackupContent({
          backupId: row.after_backup_id,
          sessionId: input.sessionId,
          userId: input.userId,
        })
      : null;
    results.push(mapSessionFileDiffRow(row, beforeText ?? undefined, afterText ?? undefined));
  }
  return results;
}

function mapSessionFileDiffRow(
  row: SessionFileDiffRow,
  beforeText?: string,
  afterText?: string,
): FileDiffContent {
  const observability = parseNullableJson<ToolCallObservabilityAnnotation>(row.observability_json);
  const backupBeforeRef = parseNullableJson<FileBackupRef>(row.backup_before_ref_json);
  const backupAfterRef = parseNullableJson<FileBackupRef>(row.backup_after_ref_json);

  return {
    file: row.file_path,
    before: beforeText ?? '',
    after: afterText ?? '',
    additions: row.additions,
    deletions: row.deletions,
    clientRequestId: row.client_request_id ?? undefined,
    requestId: row.request_id,
    toolName: row.tool_name,
    toolCallId: row.tool_call_id ?? undefined,
    ...(row.status === 'added' || row.status === 'deleted' || row.status === 'modified'
      ? { status: row.status }
      : {}),
    ...(isFileChangeSourceKind(row.source_kind) ? { sourceKind: row.source_kind } : {}),
    ...(isFileChangeGuaranteeLevel(row.guarantee_level)
      ? { guaranteeLevel: row.guarantee_level }
      : {}),
    ...(observability ? { observability } : {}),
    ...(backupBeforeRef ? { backupBeforeRef } : {}),
    ...(backupAfterRef ? { backupAfterRef } : {}),
  } satisfies FileDiffContent;
}

function parseNullableJson<T>(value: string | null): T | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }

  try {
    return (JSON.parse(value) as T | null | undefined) ?? undefined;
  } catch {
    return undefined;
  }
}

function isFileChangeSourceKind(value: string | null): value is FileChangeSourceKind {
  return (
    value === 'structured_tool_diff' ||
    value === 'session_snapshot' ||
    value === 'restore_replay' ||
    value === 'workspace_reconcile' ||
    value === 'manual_revert'
  );
}

function isFileChangeGuaranteeLevel(value: string | null): value is FileChangeGuaranteeLevel {
  return value === 'strong' || value === 'medium' || value === 'weak';
}
