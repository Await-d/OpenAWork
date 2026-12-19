/**
 * 跨会话写冲突防护（LOCK）。
 *
 * 不是全局互斥锁，而是**乐观并发 + 内容门**：`read` 成功时记录当前文件的
 * `mtime/size/sha256` 基线；写入前如果磁盘内容与基线不一致（另一个会话或外部编辑器
 * 改过），拒绝本次写入并提示先重新读取。同一会话成功写入后刷新基线，连续编辑不受影响。
 *
 * 边界：
 * - 没有基线（从未读过 / SSH 远端路径 / >2MB 只记 stat）按「无证据」放行；
 * - `sha256` 双方都有时只比内容（touch / format 无内容变化不误报）；
 *   否则退回 `mtime + size`；
 * - 逃生门 `OPENAWORK_DISABLE_WRITE_CONFLICT_GUARD=1`（检测本身出问题时用）。
 */

import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { sqliteGet, sqliteRun } from '../infra/db.js';
import { logGatewayWarn } from '../infra/gateway-logger.js';

const MAX_HASH_BYTES = 2 * 1024 * 1024;

export const FILE_WRITE_CONFLICT_CODE = 'file_changed_since_read';

export interface FileBaseline {
  mtimeMs: number;
  sizeBytes: number;
  sha256: string | null;
}

interface BaselineRow {
  mtime_ms: number | null;
  sha256: string | null;
  size_bytes: number | null;
}

export class FileWriteConflictError extends Error {
  readonly code = FILE_WRITE_CONFLICT_CODE;
  readonly filePath: string;

  constructor(filePath: string, detail?: string) {
    super(
      `[file_changed_since_read] 文件 "${filePath}" 自本会话上次读取后已被修改${
        detail ? `（${detail}）` : ''
      }。另一个会话或外部编辑器可能改了它。请先重新读取该文件再重试；若确认要覆盖，请带 force 重试（或由部署方设置 OPENAWORK_DISABLE_WRITE_CONFLICT_GUARD=1）。`,
    );
    this.name = 'FileWriteConflictError';
    this.filePath = filePath;
  }
}

export function isWriteConflictGuardDisabled(): boolean {
  const raw = globalThis.process?.env?.['OPENAWORK_DISABLE_WRITE_CONFLICT_GUARD'];
  if (typeof raw !== 'string') return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes';
}

function hashBuffer(content: Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

export function captureFileBaselineSync(filePath: string): FileBaseline | null {
  try {
    const stats = statSync(filePath);
    if (!stats.isFile()) return null;
    let sha256: string | null = null;
    if (stats.size <= MAX_HASH_BYTES) {
      try {
        sha256 = hashBuffer(readFileSync(filePath));
      } catch {
        sha256 = null;
      }
    }
    return {
      mtimeMs: Math.trunc(stats.mtimeMs),
      sha256,
      sizeBytes: stats.size,
    };
  } catch {
    return null;
  }
}

async function captureFileBaselineAsync(filePath: string): Promise<FileBaseline | null> {
  try {
    const stats = await stat(filePath);
    if (!stats.isFile()) return null;
    let sha256: string | null = null;
    if (stats.size <= MAX_HASH_BYTES) {
      try {
        sha256 = hashBuffer(await readFile(filePath));
      } catch {
        sha256 = null;
      }
    }
    return {
      mtimeMs: Math.trunc(stats.mtimeMs),
      sha256,
      sizeBytes: stats.size,
    };
  } catch {
    return null;
  }
}

function readBaseline(sessionId: string, filePath: string): BaselineRow | null {
  try {
    return (
      sqliteGet<BaselineRow>(
        `SELECT mtime_ms, size_bytes, sha256
         FROM session_file_reads
         WHERE session_id = ? AND path = ?
         LIMIT 1`,
        [sessionId, filePath],
      ) ?? null
    );
  } catch (error) {
    // 表/列缺失（未迁移的库）时按「无基线」放行，不能把冲突门变成全量写入故障。
    logGatewayWarn('[session-file-conflict-guard] 读取基线失败，已跳过：', error);
    return null;
  }
}

function writeBaseline(
  sessionId: string,
  filePath: string,
  baseline: FileBaseline | null,
  touchReadAt: boolean,
): void {
  if (!sessionId || !filePath) return;
  try {
    sqliteRun(
      `INSERT INTO session_file_reads (session_id, path, read_at, mtime_ms, size_bytes, sha256)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id, path) DO UPDATE SET
         read_at = ${touchReadAt ? 'excluded.read_at' : 'session_file_reads.read_at'},
         mtime_ms = excluded.mtime_ms,
         size_bytes = excluded.size_bytes,
         sha256 = excluded.sha256`,
      [
        sessionId,
        filePath,
        Date.now(),
        baseline?.mtimeMs ?? null,
        baseline?.sizeBytes ?? null,
        baseline?.sha256 ?? null,
      ],
    );
  } catch (error) {
    logGatewayWarn('[session-file-conflict-guard] 写入基线失败，已跳过：', error);
  }
}

function isSshSession(sessionId: string): boolean {
  try {
    const row = sqliteGet<{ metadata_json: string | null }>(
      'SELECT metadata_json FROM sessions WHERE id = ? LIMIT 1',
      [sessionId],
    );
    if (!row?.metadata_json) return false;
    const metadata = JSON.parse(row.metadata_json) as Record<string, unknown>;
    return (
      typeof metadata['sshConnectionId'] === 'string' && metadata['sshConnectionId'].length > 0
    );
  } catch {
    return false;
  }
}

export function recordFileBaselineSync(sessionId: string, filePath: string): void {
  if (isSshSession(sessionId)) {
    return;
  }
  writeBaseline(sessionId, filePath, captureFileBaselineSync(filePath), true);
}

export async function recordFileBaseline(sessionId: string, filePath: string): Promise<void> {
  if (isSshSession(sessionId)) {
    return;
  }
  writeBaseline(sessionId, filePath, await captureFileBaselineAsync(filePath), false);
}

/**
 * 写入 / 回滚等变更完成后刷新基线：文件仍存在则重拍快照，已被删除 / 移走则
 * 清空快照（与 delete / move 清源基线同口径，避免留下旧基线让下次操作误报）。
 */
export async function refreshFileBaseline(
  sessionId: string | undefined,
  filePath: string,
): Promise<void> {
  if (!sessionId || !filePath) return;
  if (isSshSession(sessionId)) {
    return;
  }
  const baseline = await captureFileBaselineAsync(filePath);
  if (baseline) {
    writeBaseline(sessionId, filePath, baseline, false);
    return;
  }
  clearFileBaseline(sessionId, filePath);
}

/** 文件被删除 / 移走：保留 read 证据，清空快照，避免后续重建被误判成冲突。 */
export function clearFileBaseline(sessionId: string, filePath: string): void {
  if (!sessionId || !filePath) return;
  try {
    sqliteRun(
      `UPDATE session_file_reads
       SET mtime_ms = NULL, size_bytes = NULL, sha256 = NULL
       WHERE session_id = ? AND path = ?`,
      [sessionId, filePath],
    );
  } catch (error) {
    logGatewayWarn('[session-file-conflict-guard] 清空基线失败，已跳过：', error);
  }
}

/**
 * 写入前的内容门。
 *
 * @throws FileWriteConflictError 当前磁盘内容与基线不一致
 */
export async function assertFileWriteBaseline(input: {
  sessionId?: string;
  filePath: string;
  force?: boolean;
}): Promise<void> {
  if (!input.sessionId || input.force || isWriteConflictGuardDisabled()) {
    return;
  }
  if (isSshSession(input.sessionId)) {
    return;
  }
  const baseline = readBaseline(input.sessionId, input.filePath);
  if (
    !baseline ||
    (baseline.mtime_ms === null && baseline.size_bytes === null && baseline.sha256 === null)
  ) {
    return;
  }

  const current = await captureFileBaselineAsync(input.filePath);
  if (!current) {
    throw new FileWriteConflictError(input.filePath, '文件已被删除或移走');
  }

  if (baseline.sha256 !== null && current.sha256 !== null) {
    if (baseline.sha256 !== current.sha256) {
      throw new FileWriteConflictError(input.filePath, '内容哈希不一致');
    }
    return;
  }

  if (
    baseline.mtime_ms !== current.mtimeMs ||
    baseline.size_bytes !== current.sizeBytes ||
    baseline.sha256 !== current.sha256
  ) {
    throw new FileWriteConflictError(input.filePath, 'mtime / size 不一致');
  }
}
