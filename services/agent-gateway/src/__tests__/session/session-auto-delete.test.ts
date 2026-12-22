/**
 * 自动清理（`session-auto-delete.ts`）的护栏回归。
 *
 * 这个模块会**真的删用户数据**，所以每条护栏都要有独立用例钉住：
 * 未配置不删、非 idle 不删、树内有未到期 / 活跃节点整树跳过、待审批与待回答
 * 不删、三道上限（删树 / 删节点 / **扫描候选根**）生效、dry-run 只统计不改数据、
 * 总开关能停手。
 *
 * 每个用例都在内存库里跑，`updated_at` 由 SQL 的 `datetime('now', '-N days')`
 * 直接写死成「N 天前」——不在 JS 侧拼时间字符串（见 AGENTS.md 的时区约定）。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as AutoDeleteModule from '../../session/session-auto-delete.js';
import type * as CleanupModule from '../../session/session-deletion-cleanup.js';
import type * as DbModule from '../../infra/db.js';
import type * as RuntimeThreadStoreModule from '../../session/session-runtime-thread-store.js';
import type * as UserDisplayPreferencesModule from '../../user/user-display-preferences.js';

const dataDir = mkdtempSync(join(tmpdir(), 'openawork-session-auto-delete-'));

process.env['AI_API_BASE_URL'] = '';
process.env['AI_API_KEY'] = '';
process.env['AI_DEFAULT_MODEL'] = '';
process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_DATA_DIR'] = dataDir;
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';
process.env['WORKSPACE_ACCESS_MODE'] = 'restricted';
process.env['WORKSPACE_ROOT'] = join(dataDir, 'workspace');

let autoDelete: typeof AutoDeleteModule;
let cleanup: typeof CleanupModule;
let dbModule: typeof DbModule;
let runtimeThreadStore: typeof RuntimeThreadStoreModule;
let displayPreferences: typeof UserDisplayPreferencesModule;

const USER_ID = 'u-auto-delete';
const IDLE_DAYS = 30;

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.connectDb();
  await dbModule.migrate();
  autoDelete = await import('../../session/session-auto-delete.js');
  cleanup = await import('../../session/session-deletion-cleanup.js');
  runtimeThreadStore = await import('../../session/session-runtime-thread-store.js');
  displayPreferences = await import('../../user/user-display-preferences.js');
});

afterAll(async () => {
  await cleanup.__resetSessionDeletionCleanupWorkerForTesting();
  await dbModule.closeDb();
  rmSync(dataDir, { recursive: true, force: true });
});

beforeEach(() => {
  autoDelete.__stopSessionAutoDeleteJanitorForTesting();
  delete process.env['OPENAWORK_DISABLE_SESSION_AUTO_DELETE'];
  delete process.env['OPENAWORK_SESSION_AUTO_DELETE_DRY_RUN'];
  process.env['OPENAWORK_SESSION_AUTO_DELETE_IDLE_DAYS'] = String(IDLE_DAYS);

  dbModule.sqliteRun('DELETE FROM session_deletion_cleanup');
  dbModule.sqliteRun('DELETE FROM session_runtime_threads');
  dbModule.sqliteRun('DELETE FROM permission_requests');
  dbModule.sqliteRun('DELETE FROM question_requests');
  dbModule.sqliteRun('DELETE FROM session_messages');
  dbModule.sqliteRun('DELETE FROM sessions');
  dbModule.sqliteRun('DELETE FROM user_settings');
  dbModule.sqliteRun('DELETE FROM users');
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    `${USER_ID}@example.com`,
  ]);
});

/** 插入一个会话；`ageDays` 决定 `updated_at` 距现在多少天。 */
function insertSession(input: {
  ageDays: number;
  id: string;
  parentSessionId?: string;
  stateStatus?: string;
  teamParentSessionId?: string;
}): void {
  const metadata = input.parentSessionId ? { parentSessionId: input.parentSessionId } : {};
  const age = `-${input.ageDays} days`;
  dbModule.sqliteRun(
    `INSERT INTO sessions (id, user_id, state_status, metadata_json, title, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, datetime('now', ?), datetime('now', ?))`,
    [input.id, USER_ID, input.stateStatus ?? 'idle', JSON.stringify(metadata), input.id, age, age],
  );
  if (input.teamParentSessionId !== undefined) {
    dbModule.sqliteRun('UPDATE sessions SET team_parent_session_id = ? WHERE id = ?', [
      input.teamParentSessionId,
      input.id,
    ]);
  }
}

function sessionExists(id: string): boolean {
  return dbModule.sqliteGet('SELECT id FROM sessions WHERE id = ?', [id]) !== undefined;
}

/** 把指定会话置顶（写服务端显示偏好 `pinnedSessions`，与前端置顶同一份数据）。 */
function pinSessions(ids: string[], userId = USER_ID): void {
  displayPreferences.saveUserDisplayPreferences(userId, { pinnedSessions: ids });
}

describe('配置解析', () => {
  it('未配置保留天数时视为未启用', () => {
    delete process.env['OPENAWORK_SESSION_AUTO_DELETE_IDLE_DAYS'];
    expect(autoDelete.resolveSessionAutoDeleteConfig()).toBeNull();
  });

  it.each(['0', '-5', 'abc', ''])('非法保留天数 %j 不得兜底成默认值', (raw) => {
    process.env['OPENAWORK_SESSION_AUTO_DELETE_IDLE_DAYS'] = raw;
    expect(autoDelete.resolveSessionAutoDeleteConfig()).toBeNull();
  });

  it('配置后按天数与默认上限解析', () => {
    process.env['OPENAWORK_SESSION_AUTO_DELETE_IDLE_DAYS'] = '7';
    const config = autoDelete.resolveSessionAutoDeleteConfig();
    expect(config).not.toBeNull();
    expect(config?.idleDays).toBe(7);
    expect(config?.dryRun).toBe(false);
    expect(config?.maxRootsPerSweep).toBeGreaterThan(0);
    expect(config?.maxSessionsPerSweep).toBeGreaterThan(0);
    expect(config?.maxScannedRootsPerSweep).toBeGreaterThan(0);
  });

  it('扫描上限可用环境变量覆盖', () => {
    process.env['OPENAWORK_SESSION_AUTO_DELETE_IDLE_DAYS'] = '7';
    process.env['OPENAWORK_SESSION_AUTO_DELETE_MAX_SCANNED'] = '42';
    expect(autoDelete.resolveSessionAutoDeleteConfig()?.maxScannedRootsPerSweep).toBe(42);
    delete process.env['OPENAWORK_SESSION_AUTO_DELETE_MAX_SCANNED'];
  });
});

describe('sweep 护栏', () => {
  it('未配置时不删任何会话', async () => {
    delete process.env['OPENAWORK_SESSION_AUTO_DELETE_IDLE_DAYS'];
    insertSession({ ageDays: 90, id: 's-old' });

    const result = await autoDelete.runSessionAutoDeleteSweep();

    expect(result.deletedRoots).toBe(0);
    expect(result.scannedRoots).toBe(0);
    expect(sessionExists('s-old')).toBe(true);
  });

  it('删除超过保留期的静止会话（含整棵树）', async () => {
    insertSession({ ageDays: 90, id: 's-root' });
    insertSession({ ageDays: 90, id: 's-child', parentSessionId: 's-root' });

    const result = await autoDelete.runSessionAutoDeleteSweep();

    expect(result.deletedRoots).toBe(1);
    expect(result.deletedSessions).toBe(2);
    expect(result.exhausted).toBe(false);
    expect(sessionExists('s-root')).toBe(false);
    expect(sessionExists('s-child')).toBe(false);
  });

  it('未到期的会话不动', async () => {
    insertSession({ ageDays: IDLE_DAYS - 1, id: 's-fresh' });

    const result = await autoDelete.runSessionAutoDeleteSweep();

    expect(result.deletedRoots).toBe(0);
    expect(sessionExists('s-fresh')).toBe(true);
  });

  it('树内有一个未到期的子会话时整树跳过（不做局部删除）', async () => {
    insertSession({ ageDays: 90, id: 's-root' });
    insertSession({ ageDays: 1, id: 's-child', parentSessionId: 's-root' });

    const result = await autoDelete.runSessionAutoDeleteSweep();

    expect(result.skipped.treeNotExpired).toBe(1);
    expect(result.deletedSessions).toBe(0);
    expect(sessionExists('s-root')).toBe(true);
    expect(sessionExists('s-child')).toBe(true);
  });

  it('非 idle 的会话不动', async () => {
    insertSession({ ageDays: 90, id: 's-running', stateStatus: 'running' });

    const result = await autoDelete.runSessionAutoDeleteSweep();

    expect(result.deletedRoots).toBe(0);
    expect(sessionExists('s-running')).toBe(true);
  });

  it('树内有非 idle 节点时整树跳过', async () => {
    insertSession({ ageDays: 90, id: 's-root' });
    insertSession({ ageDays: 90, id: 's-child', parentSessionId: 's-root', stateStatus: 'paused' });

    const result = await autoDelete.runSessionAutoDeleteSweep();

    expect(result.skipped.treeNotIdle).toBe(1);
    expect(sessionExists('s-root')).toBe(true);
    expect(sessionExists('s-child')).toBe(true);
  });

  // 根会话自己有新鲜运行线程 / 待处理交互时，候选 SQL 直接把它排除掉——
  // 连扫描都不会发生，这正是「只删静止会话」最省事也最安全的一层。
  it('根会话有新鲜运行线程时连候选都不进', async () => {
    insertSession({ ageDays: 90, id: 's-threaded' });
    runtimeThreadStore.upsertSessionRuntimeThread({
      clientRequestId: 'req-1',
      sessionId: 's-threaded',
      userId: USER_ID,
    });

    const result = await autoDelete.runSessionAutoDeleteSweep();

    expect(result.scannedRoots).toBe(0);
    expect(sessionExists('s-threaded')).toBe(true);
  });

  it('根会话有待审批权限请求时连候选都不进', async () => {
    insertSession({ ageDays: 90, id: 's-pending' });
    dbModule.sqliteRun(
      `INSERT INTO permission_requests (id, session_id, tool_name, scope, reason, risk_level, status)
       VALUES ('p-1', 's-pending', 'bash', 'once', 'r', 'low', 'pending')`,
    );

    const result = await autoDelete.runSessionAutoDeleteSweep();

    expect(result.scannedRoots).toBe(0);
    expect(sessionExists('s-pending')).toBe(true);
  });

  // 子会话不会被候选 SQL 过滤（只有根会话参与筛选），因此树内判定是**第二层**
  // 护栏，必须单独覆盖：漏掉它就会把「父会话静止、子会话正在等审批」整树删掉。
  it('树内有新鲜运行线程的子会话时整树跳过', async () => {
    insertSession({ ageDays: 90, id: 's-root' });
    insertSession({ ageDays: 90, id: 's-child', parentSessionId: 's-root' });
    runtimeThreadStore.upsertSessionRuntimeThread({
      clientRequestId: 'req-2',
      sessionId: 's-child',
      userId: USER_ID,
    });

    const result = await autoDelete.runSessionAutoDeleteSweep();

    expect(result.skipped.treeRuntimeThread).toBe(1);
    expect(sessionExists('s-root')).toBe(true);
    expect(sessionExists('s-child')).toBe(true);
  });

  it('树内有待回答提问的子会话时整树跳过', async () => {
    insertSession({ ageDays: 90, id: 's-root' });
    insertSession({ ageDays: 90, id: 's-child', parentSessionId: 's-root' });
    dbModule.sqliteRun(
      `INSERT INTO question_requests (id, session_id, user_id, tool_name, title, questions_json, status)
       VALUES ('q-1', 's-child', ?, 'ask', 't', '[]', 'deciding')`,
      [USER_ID],
    );

    const result = await autoDelete.runSessionAutoDeleteSweep();

    expect(result.skipped.treePendingInteraction).toBe(1);
    expect(sessionExists('s-root')).toBe(true);
    expect(sessionExists('s-child')).toBe(true);
  });

  it('有活父会话的子会话不单独作为候选根', async () => {
    insertSession({ ageDays: 90, id: 's-parent' });
    insertSession({ ageDays: 90, id: 's-child', parentSessionId: 's-parent' });

    const result = await autoDelete.runSessionAutoDeleteSweep({ maxRootsPerSweep: 1 });

    // 只有父会话进入候选；子会话随父整树删除，不会被当成第二棵树重复计数。
    expect(result.deletedRoots).toBe(1);
    expect(result.deletedSessions).toBe(2);
    expect(sessionExists('s-parent')).toBe(false);
    expect(sessionExists('s-child')).toBe(false);
  });

  it('父会话已被删的孤儿会话仍可回收', async () => {
    insertSession({ ageDays: 90, id: 's-orphan', parentSessionId: 's-missing-parent' });

    const result = await autoDelete.runSessionAutoDeleteSweep();

    expect(result.deletedRoots).toBe(1);
    expect(sessionExists('s-orphan')).toBe(false);
  });

  it('team 父会话仍存在的成员会话不得单独删除', async () => {
    insertSession({ ageDays: 90, id: 's-team-parent' });
    insertSession({ ageDays: 90, id: 's-team-child', teamParentSessionId: 's-team-parent' });
    // 父会话自身保持活跃，确保它不会连带被删。
    dbModule.sqliteRun(
      "UPDATE sessions SET updated_at = datetime('now') WHERE id = 's-team-parent'",
    );

    const result = await autoDelete.runSessionAutoDeleteSweep();

    // 父会话未到期不进候选，成员会话因「team 父仍存在」被候选 SQL 排除。
    expect(result.scannedRoots).toBe(0);
    expect(sessionExists('s-team-parent')).toBe(true);
    expect(sessionExists('s-team-child')).toBe(true);
  });

  it('单轮树数量上限生效并标记 exhausted', async () => {
    for (let index = 0; index < 3; index += 1) {
      insertSession({ ageDays: 90, id: `s-many-${index}` });
    }

    const result = await autoDelete.runSessionAutoDeleteSweep({ maxRootsPerSweep: 1 });

    expect(result.deletedRoots).toBe(1);
    expect(result.exhausted).toBe(true);
    expect(sessionExists('s-many-0')).toBe(false);
    expect(sessionExists('s-many-1')).toBe(true);
  });

  it('剩余预算装不下整棵树时停手，不删半棵树', async () => {
    insertSession({ ageDays: 90, id: 's-a' });
    insertSession({ ageDays: 90, id: 's-b' });
    insertSession({ ageDays: 90, id: 's-b-child', parentSessionId: 's-b' });

    const result = await autoDelete.runSessionAutoDeleteSweep({
      maxRootsPerSweep: 10,
      maxSessionsPerSweep: 2,
    });

    expect(result.deletedSessions).toBe(1);
    expect(result.exhausted).toBe(true);
    // 只删了单节点的 s-a；s-b 整棵树留给下一轮。
    expect(sessionExists('s-a')).toBe(false);
    expect(sessionExists('s-b')).toBe(true);
    expect(sessionExists('s-b-child')).toBe(true);
  });

  it('扫描上限生效：候选根删不动时不得把整个候选集翻完', async () => {
    // 三个「根很旧、子会话昨天还动过」的树：候选 SQL 选中根，树级判定整树跳过。
    // 只限「删」不限「扫」时，这里会把三棵树全部扫完才收尾。
    for (let index = 0; index < 3; index += 1) {
      insertSession({ ageDays: 90, id: `s-scan-${index}` });
      insertSession({
        ageDays: 1,
        id: `s-scan-${index}-child`,
        parentSessionId: `s-scan-${index}`,
      });
    }

    const result = await autoDelete.runSessionAutoDeleteSweep({ maxScannedRootsPerSweep: 2 });

    expect(result.deletedRoots).toBe(0);
    expect(result.scannedRoots).toBe(2);
    expect(result.skipped.treeNotExpired).toBe(2);
    expect(result.exhausted).toBe(true);
    // 没扫到的那棵树原封不动。
    expect(sessionExists('s-scan-2')).toBe(true);
  });

  it('dry-run 只统计不改数据', async () => {
    insertSession({ ageDays: 90, id: 's-dry' });

    const result = await autoDelete.runSessionAutoDeleteSweep({ dryRun: true });

    expect(result.dryRun).toBe(true);
    expect(result.deletedRoots).toBe(1);
    expect(result.previewSessionIds).toEqual(['s-dry']);
    expect(sessionExists('s-dry')).toBe(true);
    expect(dbModule.sqliteGet('SELECT COUNT(*) AS c FROM session_deletion_cleanup')).toEqual({
      c: 0,
    });
  });

  it('总开关能停手', async () => {
    insertSession({ ageDays: 90, id: 's-disabled' });
    process.env['OPENAWORK_DISABLE_SESSION_AUTO_DELETE'] = '1';

    const result = await autoDelete.runSessionAutoDeleteSweep();

    expect(result.deletedRoots).toBe(0);
    expect(sessionExists('s-disabled')).toBe(true);
  });

  it('删除后把磁盘清理任务入队', async () => {
    insertSession({ ageDays: 90, id: 's-cleanup' });

    await autoDelete.runSessionAutoDeleteSweep();

    const row = dbModule.sqliteGet<{ payload_json: string }>(
      'SELECT payload_json FROM session_deletion_cleanup LIMIT 1',
    );
    expect(row).toBeDefined();
    expect(JSON.parse(row?.payload_json ?? '{}')).toMatchObject({
      sessions: [{ id: 's-cleanup' }],
    });
  });
});

describe('置顶（固定）会话豁免', () => {
  it('置顶的根会话不进入候选也不被删除', async () => {
    insertSession({ ageDays: 90, id: 's-pinned' });
    pinSessions(['s-pinned']);

    const result = await autoDelete.runSessionAutoDeleteSweep();

    expect(result.scannedRoots).toBe(0);
    expect(result.deletedRoots).toBe(0);
    expect(sessionExists('s-pinned')).toBe(true);
  });

  it('树内子会话被置顶时整树跳过（不做局部删除）', async () => {
    insertSession({ ageDays: 90, id: 's-root' });
    insertSession({ ageDays: 90, id: 's-child', parentSessionId: 's-root' });
    pinSessions(['s-child']);

    const result = await autoDelete.runSessionAutoDeleteSweep();

    expect(result.skipped.treePinned).toBe(1);
    expect(result.deletedRoots).toBe(0);
    expect(sessionExists('s-root')).toBe(true);
    expect(sessionExists('s-child')).toBe(true);
  });

  it('取消置顶后恢复可删', async () => {
    insertSession({ ageDays: 90, id: 's-unpin' });
    pinSessions(['s-unpin']);

    const pinnedRun = await autoDelete.runSessionAutoDeleteSweep();
    expect(pinnedRun.deletedRoots).toBe(0);
    expect(sessionExists('s-unpin')).toBe(true);

    pinSessions([]);
    const unpinnedRun = await autoDelete.runSessionAutoDeleteSweep();
    expect(unpinnedRun.deletedRoots).toBe(1);
    expect(sessionExists('s-unpin')).toBe(false);
  });

  it('只豁免置顶所属用户：其他用户的置顶不影响本用户会话', async () => {
    insertSession({ ageDays: 90, id: 's-shared-id' });
    const otherUser = 'u-auto-delete-other';
    dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
      otherUser,
      `${otherUser}@example.com`,
    ]);
    pinSessions(['s-shared-id'], otherUser);

    const result = await autoDelete.runSessionAutoDeleteSweep();

    expect(result.deletedRoots).toBe(1);
    expect(sessionExists('s-shared-id')).toBe(false);
  });

  it('dry-run 同样排除置顶会话', async () => {
    insertSession({ ageDays: 90, id: 's-pinned-dry' });
    insertSession({ ageDays: 90, id: 's-free-dry' });
    pinSessions(['s-pinned-dry']);

    const result = await autoDelete.runSessionAutoDeleteSweep({ dryRun: true });

    expect(result.deletedRoots).toBe(1);
    expect(result.previewSessionIds).toEqual(['s-free-dry']);
    expect(sessionExists('s-pinned-dry')).toBe(true);
  });

  it('置顶记录 JSON 损坏时按没有置顶处理，不阻塞清理', async () => {
    insertSession({ ageDays: 90, id: 's-bad-json' });
    dbModule.sqliteRun('INSERT INTO user_settings (user_id, key, value) VALUES (?, ?, ?)', [
      USER_ID,
      displayPreferences.USER_DISPLAY_PREFERENCES_KEY,
      '{bad json',
    ]);

    const result = await autoDelete.runSessionAutoDeleteSweep();

    expect(result.deletedRoots).toBe(1);
    expect(sessionExists('s-bad-json')).toBe(false);
  });

  it('pinnedSessions 不是数组时不误豁免', async () => {
    insertSession({ ageDays: 90, id: 's-bad-shape' });
    dbModule.sqliteRun('INSERT INTO user_settings (user_id, key, value) VALUES (?, ?, ?)', [
      USER_ID,
      displayPreferences.USER_DISPLAY_PREFERENCES_KEY,
      JSON.stringify({ pinnedSessions: 's-bad-shape' }),
    ]);

    const result = await autoDelete.runSessionAutoDeleteSweep();

    expect(result.deletedRoots).toBe(1);
    expect(sessionExists('s-bad-shape')).toBe(false);
  });
});
