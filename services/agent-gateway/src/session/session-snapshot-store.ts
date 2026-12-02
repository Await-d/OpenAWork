import type {
  FileBackupRef,
  FileChangeGuaranteeLevel,
  FileChangeSourceKind,
  FileDiffContent,
} from '@openAwork/shared';
import { sqliteAll, sqliteRun } from '../infra/db.js';

interface SessionSnapshotRow {
  client_request_id: string;
  summary_json: string;
  files_json: string;
  created_at: string;
}

/**
 * 快照的**标量元数据**视图（不含文件正文）。
 *
 * /recovery 的变更摘要只用得到这几项：条数、sourceKinds 并集、guaranteeLevel、
 * 以及「最近一个 request 快照」。文件正文（files_json，每个快照是该轮**所有改动
 * 文件**的 before/after 全文）与摘要毫无关系。
 */
export interface SessionSnapshotSummaryRecord {
  clientRequestId?: string;
  createdAt: string;
  guaranteeLevel?: FileChangeGuaranteeLevel;
  scopeKind: SessionSnapshotScopeKind;
  snapshotRef: string;
  sourceKinds: FileChangeSourceKind[];
}

export type SessionSnapshotScopeKind = 'request' | 'backup' | 'scope' | 'unknown';

export interface SessionSnapshotSummary {
  additions: number;
  /**
   * 以下五个 ID 数组**已不再写入**（自 2026-11-30 起）。
   *
   * 它们随文件数线性增长（实测单条 `summary_json` 达 9335 字节），而摘要的所有
   * 消费方（`/sessions` 列表、`/recovery`、`session-manager-tools`）只用
   * `files` / `additions` / `deletions` / `guaranteeLevel` / `sourceKinds` /
   * `scopeKind` —— 这五项合计仅 63 字节，其余 99.3% 是**从不被读取**的死重量。
   * 已写入的历史行仍能被正确读取（保留为可选字段），新行不再产出。
   */
  backupAfterRefs?: FileBackupRef[];
  backupBeforeRefs?: FileBackupRef[];
  deletions: number;
  files: number;
  guaranteeLevel?: FileChangeGuaranteeLevel;
  requestIds?: string[];
  scopeKind: SessionSnapshotScopeKind;
  sourceKinds: FileChangeSourceKind[];
  toolCallIds?: string[];
  toolNames?: string[];
}

export interface SessionSnapshotRecord {
  clientRequestId?: string;
  createdAt: string;
  files: FileDiffContent[];
  scopeKind: SessionSnapshotScopeKind;
  snapshotRef: string;
  summary: SessionSnapshotSummary;
}

const REQUEST_SNAPSHOT_REF_PREFIX = 'req:';

export function createRequestSnapshotRef(clientRequestId: string): string {
  return `${REQUEST_SNAPSHOT_REF_PREFIX}${clientRequestId}`;
}

/**
 * 只读快照的标量元数据，**不加载 files_json**。
 *
 * listSessionSnapshots 会 SELECT files_json 并逐行 JSON.parse + parseFileDiffContents
 * ——每个快照都是该轮所有改动文件的 before/after 全文，实测单个跑过大量 bash 的会话
 * 里 session_snapshots 可达几十 MB。而 /recovery 的文件变更摘要只用到条数 /
 * sourceKinds / guaranteeLevel /「最近一个 request 快照」，读正文是纯浪费（还会把
 * 整段 JSON 解析进内存）。
 *
 * 「有没有文件」的判定优先取 summary_json 里的 files 计数（写入时就是 fileDiffs.length），
 * 缺失时才回落 `json_array_length(files_json)`。**这不是多余的谨慎**：后者为了算长度
 * 仍要在 SQLite 内部解码整列 JSON，对「每快照几十 MB 的文件正文」而言，省掉的正是最贵
 * 的一步；而正常数据永远走第一分支。
 *
 * 口径与 listSessionSnapshots 一致的地方：files_json 解析不出文件（空数组 / 非法
 * JSON）的快照同样**不计入**。差异只有一处已知边界：历史脏数据若在 summary_json
 * 里缺 sourceKinds / guaranteeLevel，原实现会回落到「按 files 重算」，这里拿不到
 * files，只能按「无」处理。正常写入路径（persistSessionSnapshot →
 * buildSnapshotSummary）总会写全这两项。
 */
export function listSessionSnapshotSummaries(input: {
  sessionId: string;
  userId: string;
}): SessionSnapshotSummaryRecord[] {
  const rows = sqliteAll<{
    client_request_id: string;
    created_at: string;
    file_count: number | null;
    summary_json: string | null;
  }>(
    'SELECT client_request_id, summary_json, created_at,' +
      // 优先读 summary_json 里的 files 计数（persistSessionSnapshot 写入时就是
      // fileDiffs.length）：这条路完全不碰 files_json，而 `json_array_length(files_json)`
      // 为了算长度仍要在 SQLite 内部把整列 JSON 解码一遍 —— 对「每快照几十 MB 的
      // 文件正文」来说，省掉的正是最贵的那一步。只有 summary 缺该字段的历史行才回落
      // 到 files_json（CASE 是懒求值，第一分支命中时不会读第二分支）。
      ' CASE' +
      "   WHEN json_valid(summary_json) = 1 AND json_type(summary_json, '$.files') = 'integer'" +
      "     THEN json_extract(summary_json, '$.files')" +
      '   WHEN json_valid(files_json) = 1 THEN json_array_length(files_json)' +
      '   ELSE NULL' +
      ' END AS file_count' +
      ' FROM session_snapshots' +
      ' WHERE session_id = ? AND user_id = ?' +
      ' ORDER BY created_at DESC, client_request_id DESC',
    [input.sessionId, input.userId],
  );

  return rows.flatMap((row) => {
    if (typeof row.file_count !== 'number' || row.file_count === 0) {
      return [];
    }
    const record = readJsonRecord(row.summary_json);
    const scope = parseSnapshotScope(row.client_request_id);
    return [
      {
        createdAt: row.created_at,
        ...(scope.clientRequestId !== undefined ? { clientRequestId: scope.clientRequestId } : {}),
        ...(isFileChangeGuaranteeLevel(record['guaranteeLevel'])
          ? { guaranteeLevel: record['guaranteeLevel'] }
          : {}),
        scopeKind: parseSnapshotScopeKind(record['scopeKind']) ?? scope.scopeKind,
        snapshotRef: row.client_request_id,
        sourceKinds: Array.isArray(record['sourceKinds'])
          ? uniqueSourceKinds(record['sourceKinds'])
          : [],
      },
    ];
  });
}

export function persistSessionSnapshot(input: {
  sessionId: string;
  userId: string;
  snapshotRef: string;
  fileDiffs: FileDiffContent[];
}): void {
  if (input.fileDiffs.length === 0) {
    return;
  }
  const summary = buildSnapshotSummary(input.snapshotRef, input.fileDiffs);
  sqliteRun(
    `INSERT OR REPLACE INTO session_snapshots
     (session_id, user_id, client_request_id, summary_json, files_json, created_at)
     VALUES (?, ?, ?, ?, ?, datetime('now'))`,
    [
      input.sessionId,
      input.userId,
      input.snapshotRef,
      JSON.stringify(summary),
      JSON.stringify(input.fileDiffs),
    ],
  );
}

export function listSessionSnapshots(input: {
  sessionId: string;
  userId: string;
}): SessionSnapshotRecord[] {
  return sqliteAll<SessionSnapshotRow>(
    `SELECT client_request_id, summary_json, files_json, created_at
     FROM session_snapshots
     WHERE session_id = ? AND user_id = ?
     ORDER BY created_at DESC, client_request_id DESC`,
    [input.sessionId, input.userId],
  ).flatMap((row) => {
    if (
      typeof row.client_request_id !== 'string' ||
      typeof row.summary_json !== 'string' ||
      typeof row.files_json !== 'string' ||
      typeof row.created_at !== 'string'
    ) {
      return [];
    }

    try {
      const files = parseFileDiffContents(JSON.parse(row.files_json) as unknown);
      if (files.length === 0) {
        return [];
      }
      const parsedSummary = parseSessionSnapshotSummary(
        JSON.parse(row.summary_json) as unknown,
        row.client_request_id,
        files,
      );
      const scope = parseSnapshotScope(row.client_request_id);
      return [
        {
          snapshotRef: row.client_request_id,
          clientRequestId: scope.clientRequestId,
          scopeKind: scope.scopeKind,
          summary: parsedSummary,
          files,
          createdAt: row.created_at,
        },
      ];
    } catch {
      return [];
    }
  });
}

export function listRequestSnapshots(input: {
  clientRequestId: string;
  sessionId: string;
  userId: string;
}): SessionSnapshotRecord[] {
  return listSessionSnapshots({ sessionId: input.sessionId, userId: input.userId }).filter(
    (snapshot) => snapshot.clientRequestId === input.clientRequestId,
  );
}

export function deleteRequestSnapshots(input: {
  clientRequestId: string;
  sessionId: string;
  userId: string;
}): void {
  sqliteRun(
    'DELETE FROM session_snapshots WHERE session_id = ? AND user_id = ? AND client_request_id = ?',
    [input.sessionId, input.userId, createRequestSnapshotRef(input.clientRequestId)],
  );
}

export function getSessionSnapshotByRef(input: {
  sessionId: string;
  snapshotRef: string;
  userId: string;
}): SessionSnapshotRecord | null {
  return (
    listSessionSnapshots({ sessionId: input.sessionId, userId: input.userId }).find(
      (snapshot) => snapshot.snapshotRef === input.snapshotRef,
    ) ?? null
  );
}

export function compareSessionSnapshots(input: {
  from: SessionSnapshotRecord;
  to: SessionSnapshotRecord;
}) {
  const fromByFile = new Map(input.from.files.map((file) => [file.file, file]));
  const toByFile = new Map(input.to.files.map((file) => [file.file, file]));
  const files = Array.from(new Set([...fromByFile.keys(), ...toByFile.keys()])).sort();

  return files.map((file) => {
    const fromFile = fromByFile.get(file);
    const toFile = toByFile.get(file);
    const before = fromFile?.after ?? '';
    const after = toFile?.after ?? '';
    return {
      file,
      before,
      after,
      fromExists: Boolean(fromFile),
      toExists: Boolean(toFile),
      changed: before !== after,
      fromStatus: fromFile?.status,
      toStatus: toFile?.status,
    };
  });
}

function buildSnapshotSummary(
  snapshotRef: string,
  fileDiffs: FileDiffContent[],
): SessionSnapshotSummary {
  // 只写消费方真正读取的标量 + sourceKinds：requestIds / toolCallIds / toolNames /
  // backupBeforeRefs / backupAfterRefs 没有任何读者，却会随文件数线性膨胀
  //（实测单条 summary_json 9335 字节中 9272 字节是它们）。不要再加回来——
  // 需要具体 ID 时查 session_file_diffs（那里有全量行）。
  return {
    files: fileDiffs.length,
    additions: fileDiffs.reduce((sum, item) => sum + item.additions, 0),
    deletions: fileDiffs.reduce((sum, item) => sum + item.deletions, 0),
    scopeKind: parseSnapshotScope(snapshotRef).scopeKind,
    sourceKinds: uniqueSourceKinds(fileDiffs.map((item) => item.sourceKind)),
    guaranteeLevel: deriveWeakestGuaranteeLevel(fileDiffs.map((item) => item.guaranteeLevel)),
  };
}

function parseSessionSnapshotSummary(
  value: unknown,
  snapshotRef: string,
  fileDiffs: FileDiffContent[],
): SessionSnapshotSummary {
  const fallback = buildSnapshotSummary(snapshotRef, fileDiffs);
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return fallback;
  }

  const record = value as Record<string, unknown>;
  return {
    files: typeof record['files'] === 'number' ? record['files'] : fallback.files,
    additions: typeof record['additions'] === 'number' ? record['additions'] : fallback.additions,
    deletions: typeof record['deletions'] === 'number' ? record['deletions'] : fallback.deletions,
    scopeKind: parseSnapshotScopeKind(record['scopeKind']) ?? fallback.scopeKind,
    requestIds: Array.isArray(record['requestIds'])
      ? uniqueStrings(record['requestIds'])
      : fallback.requestIds,
    toolCallIds: Array.isArray(record['toolCallIds'])
      ? uniqueStrings(record['toolCallIds'])
      : fallback.toolCallIds,
    toolNames: Array.isArray(record['toolNames'])
      ? uniqueStrings(record['toolNames'])
      : fallback.toolNames,
    sourceKinds: Array.isArray(record['sourceKinds'])
      ? uniqueSourceKinds(record['sourceKinds'])
      : fallback.sourceKinds,
    guaranteeLevel: isFileChangeGuaranteeLevel(record['guaranteeLevel'])
      ? record['guaranteeLevel']
      : fallback.guaranteeLevel,
    backupBeforeRefs: Array.isArray(record['backupBeforeRefs'])
      ? uniqueBackupRefs(record['backupBeforeRefs'].map((item) => parseFileBackupRef(item)))
      : fallback.backupBeforeRefs,
    backupAfterRefs: Array.isArray(record['backupAfterRefs'])
      ? uniqueBackupRefs(record['backupAfterRefs'].map((item) => parseFileBackupRef(item)))
      : fallback.backupAfterRefs,
  };
}

/** 宽容地把 JSON 文本读成对象；任何异常形态都退化成空对象（摘要读模型不该因脏行 500）。 */
function readJsonRecord(value: string | null): Record<string, unknown> {
  if (typeof value !== 'string') {
    return {};
  }
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function parseSnapshotScope(snapshotRef: string): {
  clientRequestId?: string;
  scopeKind: SessionSnapshotScopeKind;
} {
  if (snapshotRef.startsWith(REQUEST_SNAPSHOT_REF_PREFIX)) {
    return {
      clientRequestId: snapshotRef.slice(REQUEST_SNAPSHOT_REF_PREFIX.length),
      scopeKind: 'request',
    };
  }
  if (snapshotRef.startsWith('backup:')) {
    return { scopeKind: 'backup' };
  }
  if (snapshotRef.startsWith('scope:')) {
    return { scopeKind: 'scope' };
  }
  return { clientRequestId: snapshotRef, scopeKind: 'request' };
}

function parseSnapshotScopeKind(value: unknown): SessionSnapshotScopeKind | undefined {
  return value === 'request' || value === 'backup' || value === 'scope' || value === 'unknown'
    ? value
    : undefined;
}

function parseFileDiffContents(value: unknown): FileDiffContent[] {
  return Array.isArray(value) ? value.flatMap((item) => parseFileDiffContent(item)) : [];
}

function parseFileDiffContent(value: unknown): FileDiffContent[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return [];
  }

  const record = value as Record<string, unknown>;
  if (
    typeof record['file'] !== 'string' ||
    typeof record['before'] !== 'string' ||
    typeof record['after'] !== 'string' ||
    typeof record['additions'] !== 'number' ||
    typeof record['deletions'] !== 'number'
  ) {
    return [];
  }

  return [
    {
      file: record['file'],
      before: record['before'],
      after: record['after'],
      additions: record['additions'],
      deletions: record['deletions'],
      status:
        record['status'] === 'added' ||
        record['status'] === 'deleted' ||
        record['status'] === 'modified'
          ? record['status']
          : undefined,
      clientRequestId:
        typeof record['clientRequestId'] === 'string' ? record['clientRequestId'] : undefined,
      requestId: typeof record['requestId'] === 'string' ? record['requestId'] : undefined,
      toolName: typeof record['toolName'] === 'string' ? record['toolName'] : undefined,
      toolCallId: typeof record['toolCallId'] === 'string' ? record['toolCallId'] : undefined,
      sourceKind: isFileChangeSourceKind(record['sourceKind']) ? record['sourceKind'] : undefined,
      guaranteeLevel: isFileChangeGuaranteeLevel(record['guaranteeLevel'])
        ? record['guaranteeLevel']
        : undefined,
      backupBeforeRef: parseFileBackupRef(record['backupBeforeRef']),
      backupAfterRef: parseFileBackupRef(record['backupAfterRef']),
    },
  ];
}

function parseFileBackupRef(value: unknown): FileBackupRef | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }

  const record = value as Record<string, unknown>;
  if (typeof record['backupId'] !== 'string') {
    return undefined;
  }
  if (
    record['kind'] !== 'before_write' &&
    record['kind'] !== 'after_write' &&
    record['kind'] !== 'snapshot_base'
  ) {
    return undefined;
  }

  return {
    backupId: record['backupId'],
    kind: record['kind'],
    storagePath: typeof record['storagePath'] === 'string' ? record['storagePath'] : undefined,
    artifactId: typeof record['artifactId'] === 'string' ? record['artifactId'] : undefined,
    contentHash: typeof record['contentHash'] === 'string' ? record['contentHash'] : undefined,
  };
}

function uniqueStrings(values: unknown[]): string[] {
  return Array.from(
    new Set(
      values.filter((value): value is string => typeof value === 'string' && value.length > 0),
    ),
  );
}

function uniqueSourceKinds(values: unknown[]): FileChangeSourceKind[] {
  return Array.from(new Set(values.filter(isFileChangeSourceKind)));
}

function uniqueBackupRefs(values: Array<FileBackupRef | undefined>): FileBackupRef[] {
  const entries = new Map<string, FileBackupRef>();
  values.forEach((value) => {
    if (!value) {
      return;
    }
    entries.set(`${value.kind}:${value.backupId}`, value);
  });
  return Array.from(entries.values());
}

function deriveWeakestGuaranteeLevel(
  values: Array<FileChangeGuaranteeLevel | undefined>,
): FileChangeGuaranteeLevel | undefined {
  const unique = Array.from(new Set(values.filter(isFileChangeGuaranteeLevel)));
  if (unique.includes('weak')) {
    return 'weak';
  }
  if (unique.includes('medium')) {
    return 'medium';
  }
  if (unique.includes('strong')) {
    return 'strong';
  }
  return undefined;
}

function isFileChangeSourceKind(value: unknown): value is FileChangeSourceKind {
  return (
    value === 'structured_tool_diff' ||
    value === 'session_snapshot' ||
    value === 'restore_replay' ||
    value === 'workspace_reconcile' ||
    value === 'manual_revert'
  );
}

function isFileChangeGuaranteeLevel(value: unknown): value is FileChangeGuaranteeLevel {
  return value === 'strong' || value === 'medium' || value === 'weak';
}
