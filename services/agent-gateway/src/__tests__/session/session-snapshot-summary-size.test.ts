/**
 * `session_snapshots.summary_json` 的写入体积回归。
 *
 * 摘要的所有消费方（`/sessions` 列表、`/recovery`、`session-manager-tools`）只用
 * `files` / `additions` / `deletions` / `guaranteeLevel` / `sourceKinds` / `scopeKind`，
 * 合计约 63 字节。而写入侧曾经还塞 `requestIds` / `toolCallIds` / `toolNames` /
 * `backupBeforeRefs` / `backupAfterRefs` 五个**随文件数线性增长**的数组——实测单条
 * `summary_json` 达 9335 字节，其中 99.3% 是这些**没有任何读者**的字段。
 *
 * 本文件钉住两条：
 *  1. 新写入的 `summary_json` 不再包含那五个数组（体积回归）；
 *  2. 摘要口径不变——`files` / `additions` / `deletions` / `guaranteeLevel` /
 *     `sourceKinds` / `scopeKind` 必须与写入的 fileDiffs 一致。
 *
 * 历史行仍带这些数组，读取路径必须继续兼容（由
 * `session-file-changes-summary-aggregate.test.ts` 覆盖）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FileDiffContent } from '@openAwork/shared';
import type * as DbModule from '../../infra/db.js';
import type * as SnapshotStoreModule from '../../session/session-snapshot-store.js';

const workspaceRoot = mkdtempSync(join(tmpdir(), 'openawork-snapshot-summary-ws-'));
const dataDir = mkdtempSync(join(tmpdir(), 'openawork-snapshot-summary-data-'));
const SESSION_ID = 'sess-snapshot-summary';
const USER_ID = 'u-snapshot-summary';

process.env['AI_API_BASE_URL'] = '';
process.env['AI_API_KEY'] = '';
process.env['AI_DEFAULT_MODEL'] = '';
process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'snapshot-summary-test-secret-1234567890';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';
process.env['OPENAWORK_DATA_DIR'] = dataDir;
process.env['WORKSPACE_ACCESS_MODE'] = 'restricted';
process.env['WORKSPACE_ROOT'] = workspaceRoot;

let dbModule: typeof DbModule;
let snapshotStore: typeof SnapshotStoreModule;

/** 构造 n 个文件改动；requestId / toolCallId / backupRef 都填满，模拟真实写入。 */
function buildDiffs(count: number): FileDiffContent[] {
  return Array.from({ length: count }, (_, index) => ({
    file: `src/file-${index}.ts`,
    before: 'export const a = 1;\n',
    after: 'export const a = 2;\n',
    additions: 1,
    deletions: 1,
    status: 'modified' as const,
    clientRequestId: 'req-summary-1',
    requestId: `req-summary-1-${index}`,
    toolName: 'write',
    toolCallId: `call-summary-${index}`,
    sourceKind: 'structured_tool_diff' as const,
    guaranteeLevel: index === 0 ? ('weak' as const) : ('strong' as const),
    backupBeforeRef: {
      backupId: `backup-before-${index}`,
      kind: 'before_write' as const,
      storagePath: `/tmp/backup-before-${index}.txt`,
    },
    backupAfterRef: {
      backupId: `backup-after-${index}`,
      kind: 'after_write' as const,
      storagePath: `/tmp/backup-after-${index}.txt`,
    },
  }));
}

function readSummaryJson(): Record<string, unknown> {
  const row = dbModule.sqliteGet<{ summary_json: string }>(
    'SELECT summary_json FROM session_snapshots WHERE session_id = ? AND user_id = ?',
    [SESSION_ID, USER_ID],
  );
  expect(typeof row?.summary_json).toBe('string');
  return JSON.parse(row?.summary_json ?? '{}') as Record<string, unknown>;
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.connectDb();
  await dbModule.migrate();
  snapshotStore = await import('../../session/session-snapshot-store.js');
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM session_snapshots', []);
  dbModule.sqliteRun('DELETE FROM sessions', []);
  dbModule.sqliteRun('DELETE FROM users', []);
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    `${USER_ID}@example.com`,
  ]);
  dbModule.sqliteRun(
    "INSERT INTO sessions (id, user_id, title, metadata_json, state_status) VALUES (?, ?, 's', '{}', 'idle')",
    [SESSION_ID, USER_ID],
  );
});

afterAll(async () => {
  await dbModule.closeDb();
  rmSync(workspaceRoot, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

describe('session_snapshots.summary_json 的写入体积', () => {
  it('不再写入零读者的五个 ID 数组', () => {
    snapshotStore.persistSessionSnapshot({
      sessionId: SESSION_ID,
      userId: USER_ID,
      snapshotRef: snapshotStore.createRequestSnapshotRef('req-summary-1'),
      fileDiffs: buildDiffs(30),
    });

    const summary = readSummaryJson();
    for (const key of [
      'requestIds',
      'toolCallIds',
      'toolNames',
      'backupBeforeRefs',
      'backupAfterRefs',
    ]) {
      expect(summary, `字段 ${key} 已无读者，不应再写入`).not.toHaveProperty(key);
    }
  });

  it('30 个文件的摘要体积保持在数百字节量级', () => {
    snapshotStore.persistSessionSnapshot({
      sessionId: SESSION_ID,
      userId: USER_ID,
      snapshotRef: snapshotStore.createRequestSnapshotRef('req-summary-1'),
      fileDiffs: buildDiffs(30),
    });

    const row = dbModule.sqliteGet<{ summary_json: string }>(
      'SELECT summary_json FROM session_snapshots WHERE session_id = ? AND user_id = ?',
      [SESSION_ID, USER_ID],
    );
    // 旧实现下 30 个文件的 summary_json ≈ 11KB（五个数组按文件数线性增长）。
    // 现在只剩标量 + sourceKinds，应远低于 1KB。
    expect(Buffer.byteLength(row?.summary_json ?? '')).toBeLessThan(1024);
  });

  it('摘要口径不变：files / 增删 / guaranteeLevel / sourceKinds 与写入一致', () => {
    const diffs = buildDiffs(30);
    snapshotStore.persistSessionSnapshot({
      sessionId: SESSION_ID,
      userId: USER_ID,
      snapshotRef: snapshotStore.createRequestSnapshotRef('req-summary-1'),
      fileDiffs: diffs,
    });

    const summary = readSummaryJson();
    expect(summary['files']).toBe(30);
    expect(summary['additions']).toBe(30);
    expect(summary['deletions']).toBe(30);
    // 最弱保证级别取组内最弱：任一 weak 即为 weak。
    expect(summary['guaranteeLevel']).toBe('weak');
    expect(summary['sourceKinds']).toEqual(['structured_tool_diff']);
    expect(summary['scopeKind']).toBe('request');
  });

  it('历史行（仍带五个数组）仍能被读取路径正确消费', () => {
    // 直接写一条"旧格式"行，模拟升级前落库的数据。
    const legacySummary = {
      files: 2,
      additions: 10,
      deletions: 4,
      scopeKind: 'request',
      requestIds: ['req-legacy-1', 'req-legacy-2'],
      toolCallIds: ['call-1', 'call-2'],
      toolNames: ['write'],
      sourceKinds: ['workspace_reconcile'],
      guaranteeLevel: 'medium',
      backupBeforeRefs: [{ backupId: 'b1', kind: 'before_write' }],
      backupAfterRefs: [{ backupId: 'b2', kind: 'after_write' }],
    };
    dbModule.sqliteRun(
      `INSERT INTO session_snapshots (session_id, user_id, client_request_id, summary_json, files_json, created_at)
       VALUES (?, ?, ?, ?, ?, datetime('now'))`,
      [
        SESSION_ID,
        USER_ID,
        snapshotStore.createRequestSnapshotRef('req-legacy-1'),
        JSON.stringify(legacySummary),
        JSON.stringify(buildDiffs(2)),
      ],
    );

    const summaries = snapshotStore.listSessionSnapshotSummaries({
      sessionId: SESSION_ID,
      userId: USER_ID,
    });
    expect(summaries).toHaveLength(1);
    expect(summaries[0]?.sourceKinds).toEqual(['workspace_reconcile']);
    expect(summaries[0]?.guaranteeLevel).toBe('medium');
    expect(summaries[0]?.scopeKind).toBe('request');
  });
});
