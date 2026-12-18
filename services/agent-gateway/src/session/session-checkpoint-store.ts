import { sqliteGet, sqliteRun } from '../infra/db.js';
import { ApiError } from '../infra/error-response.js';
import { publishSessionCheckpointChangedEvent } from './session-checkpoint-events-bus.js';
import { syncSessionCheckpointBlockedNotification } from './session-checkpoint-notification.js';
import {
  parseSessionMetadataJson,
  readSessionCheckpoint,
  sessionCheckpointContentSchema,
  type SessionCheckpointRecord,
} from './session-workspace-metadata.js';

export type {
  SessionCheckpointPhase,
  SessionCheckpointRecord,
} from './session-workspace-metadata.js';

export interface SessionCheckpointContent {
  phase: SessionCheckpointRecord['phase'];
  note: string;
  nextStep?: string;
  blockedReason?: string;
}

export interface WriteSessionCheckpointInput {
  checkpoint: SessionCheckpointContent;
  /** 写操作者：agent 主动汇报，或用户在面板里手动修正。 */
  updatedBy: 'agent' | 'user';
  sessionId: string;
  /** 传了就做归属校验；工具路径拿不到用户 id 时可省略。 */
  userId?: string;
}

interface SessionCheckpointRow {
  metadata_json: string | null;
  user_id: string;
}

/**
 * 写入会话 checkpoint。
 *
 * 语义是「覆盖当前检查点」而不是追加历史：面板永远只展示最新一版。旧值保留在
 * `sessions.updated_at` 与消息历史里，不需要单独的版本表。
 */
export function writeSessionCheckpoint(
  input: WriteSessionCheckpointInput,
): SessionCheckpointRecord | null {
  const parsed = sessionCheckpointContentSchema.safeParse(input.checkpoint);
  if (!parsed.success) {
    throw ApiError.badRequest('会话检查点参数无效。', { issues: parsed.error.issues });
  }

  const row = input.userId
    ? sqliteGet<SessionCheckpointRow>(
        'SELECT metadata_json, user_id FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
        [input.sessionId, input.userId],
      )
    : sqliteGet<SessionCheckpointRow>(
        'SELECT metadata_json, user_id FROM sessions WHERE id = ? LIMIT 1',
        [input.sessionId],
      );
  if (!row) {
    return null;
  }

  const metadata = parseSessionMetadataJson(row.metadata_json ?? '');
  const checkpoint: SessionCheckpointRecord = {
    ...parsed.data,
    updatedAt: Date.now(),
    updatedBy: input.updatedBy,
  };
  metadata['checkpoint'] = checkpoint;

  sqliteRun(
    "UPDATE sessions SET metadata_json = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?",
    [JSON.stringify(metadata), input.sessionId, row.user_id],
  );
  publishSessionCheckpointChangedEvent({
    checkpoint,
    sessionId: input.sessionId,
    timestamp: Date.now(),
    type: 'session.checkpoint.changed',
    userId: row.user_id,
  });
  syncSessionCheckpointBlockedNotification({
    checkpoint,
    sessionId: input.sessionId,
    userId: row.user_id,
  });
  return checkpoint;
}

/** 读取会话当前 checkpoint；会话不存在 / 未设置返回 null。 */
export function readSessionCheckpointForSession(input: {
  sessionId: string;
  userId?: string;
}): SessionCheckpointRecord | null {
  const row = input.userId
    ? sqliteGet<{ metadata_json: string | null }>(
        'SELECT metadata_json FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
        [input.sessionId, input.userId],
      )
    : sqliteGet<{ metadata_json: string | null }>(
        'SELECT metadata_json FROM sessions WHERE id = ? LIMIT 1',
        [input.sessionId],
      );
  if (!row) {
    return null;
  }
  return readSessionCheckpoint(parseSessionMetadataJson(row.metadata_json ?? ''));
}
