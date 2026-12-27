import { sqliteAll, sqliteGet } from '../infra/db.js';
import { sanitizeSessionMetadataJson } from './session-workspace-metadata.js';
import { resolveSessionWorkspacePath } from './session-workspace-resolution.js';

type SharedSessionPermission = 'view' | 'comment' | 'operate';

interface SharedSessionRow {
  messages_json: string;
  owner_user_id: string;
  permission: SharedSessionPermission;
  session_created_at: string;
  session_id: string;
  session_metadata_json: string;
  session_state_status: string;
  session_title: string | null;
  session_updated_at: string;
  share_created_at: string;
  share_updated_at: string;
  shared_by_email: string;
}

export interface SharedSessionAccessRecord {
  messagesJson: string;
  ownerUserId: string;
  permission: SharedSessionPermission;
  session: {
    createdAt: string;
    id: string;
    metadataJson: string;
    stateStatus: string;
    title: string | null;
    updatedAt: string;
    workspacePath: string | null;
  };
  shareCreatedAt: string;
  shareUpdatedAt: string;
  sharedByEmail: string;
}

const BASE_SHARED_SESSION_SELECT = `SELECT
  sess.id AS session_id,
  sess.messages_json AS messages_json,
  sess.state_status AS session_state_status,
  sess.metadata_json AS session_metadata_json,
  sess.title AS session_title,
  strftime('%Y-%m-%dT%H:%M:%SZ', sess.created_at) AS session_created_at,
  strftime('%Y-%m-%dT%H:%M:%SZ', sess.updated_at) AS session_updated_at,
  ss.user_id AS owner_user_id,
  ss.permission AS permission,
  strftime('%Y-%m-%dT%H:%M:%SZ', ss.created_at) AS share_created_at,
  strftime('%Y-%m-%dT%H:%M:%SZ', ss.updated_at) AS share_updated_at,
  owner.email AS shared_by_email
FROM session_shares ss
JOIN team_members tm ON tm.id = ss.member_id
JOIN sessions sess ON sess.id = ss.session_id AND sess.user_id = ss.user_id
JOIN users owner ON owner.id = ss.user_id`;

const SHARED_SESSION_TEAM_WORKSPACE_ID_SQL =
  "json_extract(CASE WHEN json_valid(sess.metadata_json) THEN sess.metadata_json ELSE '{}' END, '$.teamWorkspaceId')";

function mapSharedSessionRow(row: SharedSessionRow): SharedSessionAccessRecord {
  const metadataJson = sanitizeSessionMetadataJson(row.session_metadata_json);
  return {
    messagesJson: row.messages_json,
    ownerUserId: row.owner_user_id,
    permission: row.permission,
    session: {
      createdAt: row.session_created_at,
      id: row.session_id,
      metadataJson,
      stateStatus: row.session_state_status,
      title: row.session_title,
      updatedAt: row.session_updated_at,
      workspacePath: resolveSessionWorkspacePath({
        metadataJson,
        sessionId: row.session_id,
        userId: row.owner_user_id,
      }),
    },
    shareCreatedAt: row.share_created_at,
    shareUpdatedAt: row.share_updated_at,
    sharedByEmail: row.shared_by_email,
  };
}

export function listSharedSessionsForRecipient(input: {
  email: string;
  limit: number;
  offset: number;
  onlyTeamSessions?: boolean;
  teamWorkspaceId?: string;
}): SharedSessionAccessRecord[] {
  const whereClauses = ['lower(tm.email) = lower(?)'];
  const params: Array<number | string> = [input.email];

  if (typeof input.teamWorkspaceId === 'string' && input.teamWorkspaceId.length > 0) {
    whereClauses.push(`${SHARED_SESSION_TEAM_WORKSPACE_ID_SQL} = ?`);
    params.push(input.teamWorkspaceId);
  } else if (input.onlyTeamSessions) {
    whereClauses.push(`${SHARED_SESSION_TEAM_WORKSPACE_ID_SQL} IS NOT NULL`);
  }

  const rows = sqliteAll<SharedSessionRow>(
    `${BASE_SHARED_SESSION_SELECT}
     WHERE ${whereClauses.join(' AND ')}
     ORDER BY ss.updated_at DESC, ss.id DESC
     LIMIT ? OFFSET ?`,
    [...params, input.limit, input.offset],
  );

  return rows.map(mapSharedSessionRow);
}

export function getSharedSessionForRecipient(input: {
  email: string;
  sessionId: string;
}): SharedSessionAccessRecord | null {
  const row = sqliteGet<SharedSessionRow>(
    `${BASE_SHARED_SESSION_SELECT}
     WHERE sess.id = ? AND lower(tm.email) = lower(?)
     LIMIT 1`,
    [input.sessionId, input.email],
  );

  return row ? mapSharedSessionRow(row) : null;
}
