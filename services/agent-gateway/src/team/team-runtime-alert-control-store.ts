import { sqliteAll, sqliteGet, sqliteRun } from '../infra/db.js';
import { buildSqlitePlaceholders, chunkSqliteBindValues } from '../infra/sqlite-batch.js';

export type TeamRuntimeAlertControlState = 'acknowledged' | 'suppressed';

interface TeamRuntimeAlertControlRow {
  alert_code: string;
  note: string | null;
  state: string;
  suppressed_until_ms: number | null;
  updated_at: string;
  user_id: string;
}

export interface TeamRuntimeAlertControlRecord {
  alertCode: string;
  note: string | null;
  state: TeamRuntimeAlertControlState;
  suppressedUntilMs: number | null;
  updatedAt: string;
  userId: string;
}

// 表结构的主键只有 (user_id, alert_code)，没有作用域列；为避免迁移风险，带作用域的控制
// 记录把作用域编码进 alert_code 列（不修改 DDL），全局记录沿用原始 alert_code 以兼容存量数据。
const SCOPED_ALERT_CODE_PREFIX = 'scope:';

function resolveScopePrefix(scopeKey: string): string {
  return `${SCOPED_ALERT_CODE_PREFIX}${encodeURIComponent(scopeKey)}:`;
}

function encodeScopedAlertCode(scopeKey: string | undefined, alertCode: string): string {
  if (!scopeKey) {
    return alertCode;
  }
  return `${resolveScopePrefix(scopeKey)}${alertCode}`;
}

function decodeStoredAlertCode(storedAlertCode: string): string {
  if (!storedAlertCode.startsWith(SCOPED_ALERT_CODE_PREFIX)) {
    return storedAlertCode;
  }
  const rest = storedAlertCode.slice(SCOPED_ALERT_CODE_PREFIX.length);
  const separatorIndex = rest.indexOf(':');
  if (separatorIndex < 0) {
    return storedAlertCode;
  }
  return rest.slice(separatorIndex + 1);
}

function mapRow(row: TeamRuntimeAlertControlRow): TeamRuntimeAlertControlRecord {
  return {
    alertCode: decodeStoredAlertCode(row.alert_code),
    note: row.note,
    state: row.state as TeamRuntimeAlertControlState,
    suppressedUntilMs: row.suppressed_until_ms,
    updatedAt: row.updated_at,
    userId: row.user_id,
  };
}

function listRowsByAlertCodes<T>(input: {
  alertCodes: string[];
  fixedParams: readonly (number | string)[];
  query: (placeholders: string) => string;
}): T[] {
  if (input.alertCodes.length === 0) {
    return [];
  }

  return chunkSqliteBindValues(input.alertCodes, input.fixedParams.length).flatMap((batchCodes) =>
    sqliteAll<T>(input.query(buildSqlitePlaceholders(batchCodes.length, ',')), [
      ...input.fixedParams,
      ...batchCodes,
    ]),
  );
}

function clearExpiredSuppressedControls(input: {
  alertCodes?: string[];
  nowMs?: number;
  scopeKey?: string;
  userId: string;
}): void {
  const nowMs = input.nowMs ?? Date.now();
  if (input.alertCodes && input.alertCodes.length === 0) {
    return;
  }
  if (input.alertCodes && input.alertCodes.length > 0) {
    const storedAlertCodes = input.alertCodes.map((alertCode) =>
      encodeScopedAlertCode(input.scopeKey, alertCode),
    );
    for (const batchCodes of chunkSqliteBindValues(storedAlertCodes, 2)) {
      sqliteRun(
        `DELETE FROM team_runtime_alert_controls
          WHERE user_id = ?
            AND state = 'suppressed'
            AND suppressed_until_ms IS NOT NULL
            AND suppressed_until_ms <= ?
            AND alert_code IN (${buildSqlitePlaceholders(batchCodes.length)})`,
        [input.userId, nowMs, ...batchCodes],
      );
    }
    return;
  }
  if (input.scopeKey) {
    const prefix = resolveScopePrefix(input.scopeKey);
    sqliteRun(
      `DELETE FROM team_runtime_alert_controls
        WHERE user_id = ?
          AND substr(alert_code, 1, ?) = ?
          AND state = 'suppressed'
          AND suppressed_until_ms IS NOT NULL
          AND suppressed_until_ms <= ?`,
      [input.userId, prefix.length, prefix, nowMs],
    );
    return;
  }
  sqliteRun(
    `DELETE FROM team_runtime_alert_controls
      WHERE user_id = ?
        AND substr(alert_code, 1, ?) != ?
        AND state = 'suppressed'
        AND suppressed_until_ms IS NOT NULL
        AND suppressed_until_ms <= ?`,
    [input.userId, SCOPED_ALERT_CODE_PREFIX.length, SCOPED_ALERT_CODE_PREFIX, nowMs],
  );
}

export function consumeExpiredSuppressedAlertControls(input: {
  alertCodes?: string[];
  nowMs?: number;
  scopeKey?: string;
  userId: string;
}): string[] {
  const nowMs = input.nowMs ?? Date.now();
  if (input.alertCodes && input.alertCodes.length === 0) {
    return [];
  }
  const rows =
    input.alertCodes && input.alertCodes.length > 0
      ? listRowsByAlertCodes<{ alert_code: string }>({
          alertCodes: input.alertCodes.map((alertCode) =>
            encodeScopedAlertCode(input.scopeKey, alertCode),
          ),
          fixedParams: [input.userId, nowMs],
          query: (placeholders) => `SELECT alert_code
             FROM team_runtime_alert_controls
            WHERE user_id = ?
              AND state = 'suppressed'
              AND suppressed_until_ms IS NOT NULL
              AND suppressed_until_ms <= ?
              AND alert_code IN (${placeholders})`,
        })
      : input.scopeKey
        ? sqliteAll<{ alert_code: string }>(
            `SELECT alert_code
               FROM team_runtime_alert_controls
              WHERE user_id = ?
                AND substr(alert_code, 1, ?) = ?
                AND state = 'suppressed'
                AND suppressed_until_ms IS NOT NULL
                AND suppressed_until_ms <= ?`,
            [
              input.userId,
              resolveScopePrefix(input.scopeKey).length,
              resolveScopePrefix(input.scopeKey),
              nowMs,
            ],
          )
        : sqliteAll<{ alert_code: string }>(
            `SELECT alert_code
               FROM team_runtime_alert_controls
              WHERE user_id = ?
                AND substr(alert_code, 1, ?) != ?
                AND state = 'suppressed'
                AND suppressed_until_ms IS NOT NULL
                AND suppressed_until_ms <= ?`,
            [input.userId, SCOPED_ALERT_CODE_PREFIX.length, SCOPED_ALERT_CODE_PREFIX, nowMs],
          );

  if (rows.length === 0) {
    return [];
  }

  clearExpiredSuppressedControls({
    alertCodes: input.alertCodes,
    nowMs,
    ...(input.scopeKey ? { scopeKey: input.scopeKey } : {}),
    userId: input.userId,
  });
  return rows.map((row) => decodeStoredAlertCode(row.alert_code));
}

export function listTeamRuntimeAlertControls(input: {
  alertCodes?: string[];
  nowMs?: number;
  scopeKey?: string;
  userId: string;
}): TeamRuntimeAlertControlRecord[] {
  clearExpiredSuppressedControls(input);
  if (input.alertCodes && input.alertCodes.length === 0) {
    return [];
  }
  const rows =
    input.alertCodes && input.alertCodes.length > 0
      ? listRowsByAlertCodes<TeamRuntimeAlertControlRow>({
          alertCodes: input.alertCodes.map((alertCode) =>
            encodeScopedAlertCode(input.scopeKey, alertCode),
          ),
          fixedParams: [input.userId],
          query: (
            placeholders,
          ) => `SELECT user_id, alert_code, state, note, suppressed_until_ms, updated_at
             FROM team_runtime_alert_controls
            WHERE user_id = ? AND alert_code IN (${placeholders})`,
        })
      : input.scopeKey
        ? sqliteAll<TeamRuntimeAlertControlRow>(
            `SELECT user_id, alert_code, state, note, suppressed_until_ms, updated_at
               FROM team_runtime_alert_controls
              WHERE user_id = ?
                AND substr(alert_code, 1, ?) = ?`,
            [
              input.userId,
              resolveScopePrefix(input.scopeKey).length,
              resolveScopePrefix(input.scopeKey),
            ],
          )
        : sqliteAll<TeamRuntimeAlertControlRow>(
            `SELECT user_id, alert_code, state, note, suppressed_until_ms, updated_at
               FROM team_runtime_alert_controls
              WHERE user_id = ?
                AND substr(alert_code, 1, ?) != ?`,
            [input.userId, SCOPED_ALERT_CODE_PREFIX.length, SCOPED_ALERT_CODE_PREFIX],
          );

  return rows.map(mapRow);
}

export function getTeamRuntimeAlertControl(input: {
  alertCode: string;
  nowMs?: number;
  scopeKey?: string;
  userId: string;
}): TeamRuntimeAlertControlRecord | null {
  clearExpiredSuppressedControls({
    alertCodes: [input.alertCode],
    nowMs: input.nowMs,
    ...(input.scopeKey ? { scopeKey: input.scopeKey } : {}),
    userId: input.userId,
  });
  const row = sqliteGet<TeamRuntimeAlertControlRow>(
    `SELECT user_id, alert_code, state, note, suppressed_until_ms, updated_at
       FROM team_runtime_alert_controls
      WHERE user_id = ? AND alert_code = ?
      LIMIT 1`,
    [input.userId, encodeScopedAlertCode(input.scopeKey, input.alertCode)],
  );
  return row ? mapRow(row) : null;
}

export function upsertTeamRuntimeAlertControl(input: {
  alertCode: string;
  note?: string | null;
  scopeKey?: string;
  state: TeamRuntimeAlertControlState;
  suppressedUntilMs?: number | null;
  userId: string;
}): TeamRuntimeAlertControlRecord {
  sqliteRun(
    `INSERT INTO team_runtime_alert_controls (
       user_id, alert_code, state, note, suppressed_until_ms, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, datetime('now'), datetime('now'))
     ON CONFLICT(user_id, alert_code) DO UPDATE SET
       state = excluded.state,
       note = excluded.note,
       suppressed_until_ms = excluded.suppressed_until_ms,
       updated_at = datetime('now')`,
    [
      input.userId,
      encodeScopedAlertCode(input.scopeKey, input.alertCode),
      input.state,
      input.note ?? null,
      input.suppressedUntilMs ?? null,
    ],
  );

  const control = getTeamRuntimeAlertControl({
    userId: input.userId,
    alertCode: input.alertCode,
    ...(input.scopeKey ? { scopeKey: input.scopeKey } : {}),
  });
  if (!control) {
    throw new Error('team runtime alert control write succeeded but read-back failed');
  }
  return control;
}

export function clearTeamRuntimeAlertControl(input: {
  alertCode: string;
  scopeKey?: string;
  userId: string;
}): boolean {
  const before = getTeamRuntimeAlertControl(input);
  if (!before) {
    return false;
  }
  sqliteRun(`DELETE FROM team_runtime_alert_controls WHERE user_id = ? AND alert_code = ?`, [
    input.userId,
    encodeScopedAlertCode(input.scopeKey, input.alertCode),
  ]);
  return true;
}
