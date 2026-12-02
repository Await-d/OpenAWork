/**
 * `/recovery` 的文件变更摘要走「聚合读」后的口径回归。
 *
 * 旧实现为算一份几百字节的摘要，把 `session_file_diffs` 的全量行与
 * `session_snapshots` 的**全部文件正文**（`files_json`）读进内存再 reduce——
 * 在跑过几百次文件改动的会话上，单次 `/recovery` 要为这份摘要付出数十 MB 的
 * 读页与 JSON 解析。现在换成：
 *
 * - `aggregateSessionFileDiffs`：SQL 侧 `COUNT` / `SUM` / `DISTINCT`
 * - `listSessionSnapshotSummaries`：只读 `summary_json`，用
 *   `json_array_length(files_json)` 判断「这个快照还有没有文件」
 *
 * 本文件锁住「换实现不换口径」：条数、增删合计、`sourceKinds` 并集、
 * `guaranteeLevel` 与「最近一个 request 快照」都必须与旧路径一致。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as FileDiffStoreModule from '../../session/session-file-diff-store.js';
import type * as SnapshotStoreModule from '../../session/session-snapshot-store.js';
import type { FileDiffContent } from '@openAwork/shared';

const workspaceRoot = mkdtempSync(join(tmpdir(), 'openawork-file-changes-agg-ws-'));
const dataDir = mkdtempSync(join(tmpdir(), 'openawork-file-changes-agg-data-'));
const SESSION_ID = 'sess-file-changes-agg';
const USER_ID = 'u-file-changes-agg';

process.env['AI_API_BASE_URL'] = '';
process.env['AI_API_KEY'] = '';
process.env['AI_DEFAULT_MODEL'] = '';
process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'file-changes-agg-test-secret-1234567890';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';
process.env['OPENAWORK_DATA_DIR'] = dataDir;
process.env['WORKSPACE_ACCESS_MODE'] = 'restricted';
process.env['WORKSPACE_ROOT'] = workspaceRoot;

let dbModule: typeof DbModule;
let diffStore: typeof FileDiffStoreModule;
let snapshotStore: typeof SnapshotStoreModule;

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  diffStore = await import('../../session/session-file-diff-store.js');
  snapshotStore = await import('../../session/session-snapshot-store.js');
  await dbModule.connectDb();
  await dbModule.migrate();
});

afterAll(async () => {
  await dbModule.closeDb();
  rmSync(workspaceRoot, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM session_snapshots WHERE session_id = ?', [SESSION_ID]);
  dbModule.sqliteRun('DELETE FROM session_file_diffs WHERE session_id = ?', [SESSION_ID]);
  dbModule.sqliteRun('DELETE FROM sessions WHERE id = ?', [SESSION_ID]);
  dbModule.sqliteRun('DELETE FROM users WHERE id = ?', [USER_ID]);
  // sessions.user_id 有外键到 users，缺这一行会抛 FOREIGN KEY constraint failed。
  dbModule.sqliteRun(
    "INSERT INTO users (id, email, password_hash) VALUES (?, 'file-changes-agg@example.com', 'x')",
    [USER_ID],
  );
  dbModule.sqliteRun(
    `INSERT INTO sessions (id, user_id, title, metadata_json, state_status)
     VALUES (?, ?, '变更摘要会话', '{}', 'idle')`,
    [SESSION_ID, USER_ID],
  );
});

function insertDiffRow(input: {
  additions: number;
  deletions: number;
  filePath: string;
  guaranteeLevel?: string;
  requestId: string;
  sourceKind?: string;
}): void {
  dbModule.sqliteRun(
    `INSERT INTO session_file_diffs
       (session_id, user_id, client_request_id, request_id, tool_name, tool_call_id,
        file_path, additions, deletions, source_kind, guarantee_level, created_at)
     VALUES (?, ?, NULL, ?, 'write', NULL, ?, ?, ?, ?, ?, datetime('now'))`,
    [
      SESSION_ID,
      USER_ID,
      input.requestId,
      input.filePath,
      input.additions,
      input.deletions,
      input.sourceKind ?? 'structured_tool_diff',
      input.guaranteeLevel ?? 'strong',
    ],
  );
}

function diff(file: string, additions: number, deletions: number): FileDiffContent {
  return {
    file,
    before: 'a\n',
    after: 'b\n',
    additions,
    deletions,
    status: 'modified',
  } as FileDiffContent;
}

describe('文件变更摘要的聚合读', () => {
  it('aggregateSessionFileDiffs 给出条数 / 增删合计 / 去重后的来源与等级', () => {
    insertDiffRow({ additions: 3, deletions: 1, filePath: 'a.ts', requestId: 'r1' });
    insertDiffRow({
      additions: 5,
      deletions: 2,
      filePath: 'b.ts',
      requestId: 'r2',
      sourceKind: 'workspace_reconcile',
      guaranteeLevel: 'weak',
    });
    insertDiffRow({
      additions: 7,
      deletions: 0,
      filePath: 'c.ts',
      requestId: 'r3',
      sourceKind: 'structured_tool_diff',
      guaranteeLevel: 'weak',
    });

    const aggregate = diffStore.aggregateSessionFileDiffs({
      sessionId: SESSION_ID,
      userId: USER_ID,
    });

    expect(aggregate.totalFileDiffs).toBe(3);
    expect(aggregate.totalAdditions).toBe(15);
    expect(aggregate.totalDeletions).toBe(3);
    expect([...aggregate.sourceKinds].sort()).toEqual([
      'structured_tool_diff',
      'workspace_reconcile',
    ]);
    // DISTINCT 有效：三行里两个 weak 只出现一次（另一行是默认的 strong）。
    expect([...aggregate.guaranteeLevels].sort()).toEqual(['strong', 'weak']);
  });

  it('listSessionSnapshotSummaries 与 listSessionSnapshots 的元数据同口径', () => {
    snapshotStore.persistSessionSnapshot({
      sessionId: SESSION_ID,
      userId: USER_ID,
      snapshotRef: 'req:req-1',
      fileDiffs: [diff('a.ts', 3, 1)],
    });
    snapshotStore.persistSessionSnapshot({
      sessionId: SESSION_ID,
      userId: USER_ID,
      snapshotRef: 'scope:revert-1',
      fileDiffs: [diff('b.ts', 0, 2)],
    });

    const full = snapshotStore.listSessionSnapshots({ sessionId: SESSION_ID, userId: USER_ID });
    const slim = snapshotStore.listSessionSnapshotSummaries({
      sessionId: SESSION_ID,
      userId: USER_ID,
    });

    expect(slim).toHaveLength(full.length);
    for (const [index, record] of full.entries()) {
      const summary = slim[index];
      expect(summary).toBeDefined();
      expect(summary?.snapshotRef).toBe(record.snapshotRef);
      expect(summary?.createdAt).toBe(record.createdAt);
      expect(summary?.scopeKind).toBe(record.scopeKind);
      expect(summary?.guaranteeLevel).toBe(record.summary.guaranteeLevel);
      expect([...(summary?.sourceKinds ?? [])].sort()).toEqual(
        [...record.summary.sourceKinds].sort(),
      );
    }
    // 只有 request 快照能当「当前这一轮」（回滚产生的 scope: 快照不行）。
    expect(slim.find((record) => record.scopeKind === 'request')?.snapshotRef).toBe('req:req-1');
  });

  it('没有文件正文的快照不计入（与 listSessionSnapshots 一致）', () => {
    snapshotStore.persistSessionSnapshot({
      sessionId: SESSION_ID,
      userId: USER_ID,
      snapshotRef: 'req:req-1',
      fileDiffs: [diff('a.ts', 1, 0)],
    });
    // 手工插一行空 files_json：旧实现对这种行 `files.length === 0` → 跳过。
    dbModule.sqliteRun(
      `INSERT INTO session_snapshots (session_id, user_id, client_request_id, summary_json, files_json, created_at)
       VALUES (?, ?, 'req:req-empty', '{}', '[]', datetime('now'))`,
      [SESSION_ID, USER_ID],
    );

    const full = snapshotStore.listSessionSnapshots({ sessionId: SESSION_ID, userId: USER_ID });
    const slim = snapshotStore.listSessionSnapshotSummaries({
      sessionId: SESSION_ID,
      userId: USER_ID,
    });

    expect(full.map((record) => record.snapshotRef)).toEqual(['req:req-1']);
    expect(slim.map((record) => record.snapshotRef)).toEqual(['req:req-1']);
  });
});
