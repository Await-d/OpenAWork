import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as StoreModule from '../../team/team-usage-records-store.js';

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

let db: typeof DbModule;
let store: typeof StoreModule;

const USER_ID = 'u-team-usage-retention';
const SESSION_ID = 's-team-usage-retention';

beforeAll(async () => {
  db = await import('../../infra/db.js');
  await db.connectDb();
  await db.migrate();
  store = await import('../../team/team-usage-records-store.js');
});

beforeEach(() => {
  db.sqliteRun('DELETE FROM team_tool_call_records', []);
  db.sqliteRun('DELETE FROM team_usage_records', []);
  db.sqliteRun('DELETE FROM sessions', []);
  db.sqliteRun('DELETE FROM users', []);
  db.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    `${USER_ID}@example.com`,
  ]);
  db.sqliteRun(
    `INSERT INTO sessions (id, user_id, title, metadata_json, state_status)
     VALUES (?, ?, 'retention-test', '{}', 'idle')`,
    [SESSION_ID, USER_ID],
  );
  store.__setTeamToolCallRetentionForTesting(2, 1);
});

describe('team tool call record retention', () => {
  it('keeps only the most recent per-user rows after the amortized check', () => {
    for (let i = 0; i < 3; i += 1) {
      store.persistTeamToolCallRecord({
        userId: USER_ID,
        sessionId: SESSION_ID,
        toolName: `tool-${i}`,
        success: true,
      });
    }

    const rows = db.sqliteAll<{ tool_name: string }>(
      'SELECT tool_name FROM team_tool_call_records WHERE user_id = ? ORDER BY id ASC',
      [USER_ID],
    );
    expect(rows.map((row) => row.tool_name)).toEqual(['tool-1', 'tool-2']);
  });

  it('uses the per-user id index for the retention boundary lookup', () => {
    const plan = db.sqliteAll<{ detail: string }>(
      `EXPLAIN QUERY PLAN
       SELECT id FROM team_tool_call_records
        WHERE user_id = ?
        ORDER BY id DESC
        LIMIT ?`,
      [USER_ID, 2],
    );
    expect(plan.some((row) => row.detail.includes('idx_team_tool_call_records_user_id'))).toBe(
      true,
    );
  });
});
