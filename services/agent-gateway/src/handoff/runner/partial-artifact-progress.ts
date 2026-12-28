/**
 * PM1 阶段级断点续用所需的进度读写。
 *
 * 每次成功生成 spec / plan 产物后，把 artifactId 记录到当前 handoff 的
 * `result_json.partialArtifacts`；同一 handoff 因中断/重启重新执行时，PM1
 * 可从这一阶段继续，而不必重新生成已通过校验的产物。正常完成时
 * `writeHandoffResult` 会用最终结果覆盖 `result_json`。
 */

import { sqliteGet, sqliteRun } from '../../infra/db.js';

export interface PartialArtifactProgress {
  specArtifactId?: string;
  planArtifactId?: string;
}

function parseJsonRecord(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function pickPartialArtifactProgress(
  record: Record<string, unknown> | null,
): PartialArtifactProgress {
  const raw = record?.['partialArtifacts'];
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
  const partial = raw as Record<string, unknown>;
  return {
    ...(typeof partial['specArtifactId'] === 'string'
      ? { specArtifactId: partial['specArtifactId'] }
      : {}),
    ...(typeof partial['planArtifactId'] === 'string'
      ? { planArtifactId: partial['planArtifactId'] }
      : {}),
  };
}

export function readPartialArtifactProgress(handoffId: string): PartialArtifactProgress {
  const row = sqliteGet<{ result_json: string | null }>(
    `SELECT result_json FROM handoff_records WHERE id = ? LIMIT 1`,
    [handoffId],
  );
  return pickPartialArtifactProgress(parseJsonRecord(row?.result_json));
}

export function persistPartialArtifactProgress(
  handoffId: string,
  patch: PartialArtifactProgress,
): void {
  const row = sqliteGet<{ result_json: string | null }>(
    `SELECT result_json FROM handoff_records WHERE id = ? LIMIT 1`,
    [handoffId],
  );
  const record = parseJsonRecord(row?.result_json) ?? {};
  const previous = pickPartialArtifactProgress(record);
  sqliteRun(
    `UPDATE handoff_records SET result_json = ?, updated_at = datetime('now') WHERE id = ?`,
    [JSON.stringify({ ...record, partialArtifacts: { ...previous, ...patch } }), handoffId],
  );
}

export function loadReusableStageArtifact(input: {
  artifactId?: string;
  userId: string;
  validate: (content: string) => boolean;
}): { id: string; content: string; sessionId: string } | null {
  if (!input.artifactId) return null;
  const row = sqliteGet<{ id: string; content: string; session_id: string }>(
    `SELECT id, content, session_id FROM artifacts WHERE id = ? AND user_id = ? LIMIT 1`,
    [input.artifactId, input.userId],
  );
  if (!row || !row.content || !input.validate(row.content)) return null;
  return { id: row.id, content: row.content, sessionId: row.session_id };
}
