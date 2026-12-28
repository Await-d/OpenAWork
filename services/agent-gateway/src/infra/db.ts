import { randomUUID } from 'node:crypto';
import { migrateMessageLimits } from './message-limits-migration.js';
import { migrateSessionAutoDeleteSettings } from './session-auto-delete-migration.js';
import { migrateDispatches } from './dispatch-migration.js';
import { createRequire } from 'node:module';
import { dirname, parse, resolve } from 'node:path';
import { mkdirSync } from 'node:fs';
import {
  dedupeWorkspaceRoots,
  discoverWorkspaceRoot,
  isUnsafeWorkspaceRootFallback,
  parseConfiguredWorkspaceRoots,
  parseWorkspaceAccessMode,
} from '../workspace/workspace-config.js';
import { loadAppVersion } from '../app/app-version.js';
import {
  assertSafeGatewayDatabasePath,
  resolveGatewayDataDir,
  resolveGatewayDatabasePath,
} from './storage-paths.js';
import {
  normalizeToolArgumentsForStorage,
  normalizeToolResultOutputForStorage,
  stringifyToolResultOutput,
} from '../tools/tool-result-contract.js';
import { normalizeSqliteBindParams, type SqliteBindableValue } from './sqlite-bind-params.js';
import { buildToolOutputReferenceIdentity } from '../message/tool-output-reference.js';
import { makeOrderedPartId } from './ordered-id.js';
import { logGatewayWarn } from '../infra/gateway-logger.js';
import {
  startWalCheckpointScheduler,
  type WalCheckpointScheduler,
} from './wal-checkpoint-scheduler.js';
import {
  applyJournalMode,
  describeJournalDecision,
  logJournalDecisionOnce,
  warnIfLegacyDatabaseShadowed,
} from './sqlite-journal.js';

interface SqliteStatement {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
}

interface GatewayDatabase {
  close(): void;
  exec(sql: string): unknown;
  prepare(sql: string): SqliteStatement;
}

type DatabaseConstructor = new (path: string) => GatewayDatabase;

const requireRuntimeModule = createRequire(import.meta.url);

function loadDatabaseConstructor(): DatabaseConstructor {
  const runtime = globalThis as typeof globalThis & { Bun?: unknown };
  const moduleName = runtime.Bun ? 'bun:sqlite' : 'node:sqlite';
  const sqliteModule = requireRuntimeModule(moduleName) as {
    Database?: DatabaseConstructor;
    DatabaseSync?: DatabaseConstructor;
  };
  const Database = sqliteModule.DatabaseSync ?? sqliteModule.Database;
  if (!Database) {
    throw new Error(`SQLite runtime module ${moduleName} did not expose a database constructor`);
  }

  return Database;
}

const DatabaseSync = loadDatabaseConstructor();

function resolveDbPath(): string {
  return resolveGatewayDatabasePath();
}

const configuredWorkspaceRoots = parseConfiguredWorkspaceRoots(process.env['WORKSPACE_ROOTS']);
const explicitWorkspaceRoot = process.env['WORKSPACE_ROOT'];
const discoveredWorkspaceRoot = explicitWorkspaceRoot ?? discoverWorkspaceRoot(process.cwd());
// When the process inherits a Windows system directory as cwd (common for
// GUI / service launches) and no WORKSPACE_ROOT(S) is configured, prefer the
// gateway data dir over system32 so tool-output writes stay writable.
const fallbackWorkspaceRoot =
  !explicitWorkspaceRoot &&
  configuredWorkspaceRoots.length === 0 &&
  isUnsafeWorkspaceRootFallback(discoveredWorkspaceRoot)
    ? resolveGatewayDataDir()
    : discoveredWorkspaceRoot;
const hasExplicitWorkspaceRoots =
  configuredWorkspaceRoots.length > 0 || Boolean(explicitWorkspaceRoot);

export const WORKSPACE_ROOTS = dedupeWorkspaceRoots(
  configuredWorkspaceRoots.length > 0 ? configuredWorkspaceRoots : [fallbackWorkspaceRoot],
);

export const WORKSPACE_ROOT = WORKSPACE_ROOTS[0] ?? resolveGatewayDataDir();
export const WORKSPACE_ACCESS_MODE = parseWorkspaceAccessMode(
  process.env['WORKSPACE_ACCESS_MODE'],
  hasExplicitWorkspaceRoots,
);
export const WORKSPACE_ACCESS_RESTRICTED = WORKSPACE_ACCESS_MODE === 'restricted';
export const WORKSPACE_BROWSER_ROOT =
  parse(WORKSPACE_ROOT).root || parse(process.cwd()).root || resolve('/');

/**
 * 打开数据库，并按**所在文件系统的类型**选 journal 模式。
 *
 * 本地盘保持历史行为（WAL + 原文件名）；网络挂载降级为 TRUNCATE，并改用本机专属的
 * 库文件——WAL 的 wal-index 依赖 mmap 共享内存与可靠的 POSIX 锁，网络文件系统两条都
 * 不保证，会在对端重建 `-shm` 时让进程 SIGBUS / 库损坏。判定与取舍见
 * `infra/sqlite-journal.ts`（实现在 `@openAwork/platform-adapter`）。
 *
 * `dbPath` 传的是**原始**路径：`assertSafeGatewayDatabasePath` 要按原始路径与平台默认
 * 路径比对，per-host 后缀只影响真正打开的文件。
 */
function createDatabase(dbPath: string): GatewayDatabase {
  assertSafeGatewayDatabasePath(dbPath);
  const decision = logJournalDecisionOnce(dbPath);
  warnIfLegacyDatabaseShadowed(dbPath, decision);
  const openPath = decision.effectivePath;
  const dbDir = openPath === ':memory:' ? null : dirname(openPath);
  if (dbDir) mkdirSync(dbDir, { recursive: true });
  const database = new DatabaseSync(openPath);
  applyJournalMode(database, decision.mode);
  // WAL + synchronous=NORMAL: commits stop fsyncing the WAL on every COMMIT
  // (only checkpoints sync). Crash-safe — the db can never be corrupted — at
  // the cost of losing the last few committed transactions on power loss.
  // The streaming hot path commits several times per token (session_run_events
  // + session_entry rows), and the default FULL turns those into an fsync
  // storm that backpressures the upstream LLM stream.
  database.exec('PRAGMA synchronous=NORMAL');
  // Serialised WAL writers otherwise throw SQLITE_BUSY the moment two writes
  // overlap; wait up to 5s for the lock so concurrent requests retry instead
  // of failing the operation outright.
  database.exec('PRAGMA busy_timeout=5000');
  // WAL 自动 checkpoint 阈值（页）。默认 1000 页（≈4MB）对流式热路径太激进：
  // `session_run_events` / `session_entry` 每轮流都会写掉 MB 级 WAL，于是
  // 「每几秒就有一次 checkpoint」，而 checkpoint **是同步 IO**——它发生在触发它的
  // 那次 COMMIT 内部，回写脏页 + fsync 期间整个事件循环停摆（实测 0.3~3.6s，
  // 与 `event-loop-lag` 告警的时间点完全重合）。
  // 调到 4096 页（≈16MB）把频率摊到 1/4：单次成本略升，但「随机一次请求被卡住」
  // 的概率明显下降。WAL 越大崩溃恢复越慢，16MB 仍是可接受的折中。
  const autoCheckpointPages = Number.parseInt(
    process.env['OPENAWORK_SQLITE_WAL_AUTOCHECKPOINT_PAGES'] ?? '',
    10,
  );
  const effectiveAutoCheckpointPages =
    Number.isFinite(autoCheckpointPages) && autoCheckpointPages >= 0 ? autoCheckpointPages : 4096;
  // TRUNCATE 模式下这两条 WAL 专属 PRAGMA 是惰性的（SQLite 会接受并返回一行），
  // 刻意不分支：分支会让「网络挂载上到底设了哪些 PRAGMA」变成第二个需要维护的清单。
  database.exec(`PRAGMA wal_autocheckpoint=${effectiveAutoCheckpointPages}`);
  // WAL 文件在 checkpoint 后**不会自动缩小**：SQLite 默认 `journal_size_limit=-1`，
  // 只是复用、从不截断。实测一次启动期 VACUUM（整库重写 8GB）把 WAL 顶到 7.96GB，
  // checkpoint 之后那 8GB 全是空洞却一直占着盘——「VACUUM 省下 9.8GB」被它吃掉 8GB，
  // 磁盘可用空间几乎没变（现场：主库 17.7GB→7.9GB，WAL 0.04GB→7.96GB）。
  // 限制到 64MB：日常流式写入的 WAL 峰值远低于此，而 checkpoint 完成后的超出部分
  // 会被截断，磁盘占用不再被「历史最大 WAL」永久抬高。
  database.exec('PRAGMA journal_size_limit=67108864');
  database.exec('PRAGMA foreign_keys=ON');
  return database;
}

/**
 * 实际打开（或将要打开）的库文件路径。
 *
 * 本地盘上恒等于 `resolveDbPath()`；网络挂载上多一个 `.<host>` 后缀，因此**不能用
 * 原始路径做「是否换库」的比较**——那样每次 `connectDb()` 都会以为路径变了并重开一次。
 */
function resolveEffectiveDbPath(): string {
  return describeJournalDecision(resolveDbPath()).effectivePath;
}

let currentDbPath = resolveEffectiveDbPath();
let dbClosed = false;
let sqliteTransactionDepth = 0;
/** 周期性 WAL checkpoint 的句柄；关闭库时停止定时器，避免对已关闭的库继续调用。 */
let periodicWalCheckpoint: WalCheckpointScheduler | null = null;

export let db = createDatabase(resolveDbPath());

/**
 * 当前生效的 SQLite 文件路径。
 *
 * 启动期维护（`db-maintenance.ts`）要用它判断 VACUUM 的磁盘余量；
 * 迁移后路径会变，因此必须是读取函数而不是常量。
 */
export function getCurrentDbPath(): string {
  return currentDbPath;
}

/**
 * Prepared statement 缓存（按 db 实例隔离）。
 *
 * 网关的查询全是固定 SQL 文本，`sqliteGet/sqliteAll/sqliteRun` 过去每次调用都
 * `db.prepare()` 重新编译一遍。高频轮询接口（如终端列表，活跃期每 5s 一次/客户端）
 * 把这笔固定开销乘得很高，而编译结果本来就可以复用。
 *
 * 语义要点：
 * - 用 `WeakMap` 绑定 db 实例，`connectDb()` 换库 / `closeDb()` 关闭后旧缓存
 *   随实例一起被回收，不存在「拿着已关闭 db 的 statement」。
 * - DDL（`db.exec('CREATE INDEX ...')`）后缓存的 statement 依然有效：SQLite 对
 *   prepare_v2 系列的语句在 schema 变化时会自动重编译。
 * - 单库缓存条数封顶，Map 按插入序迭代，超限时淘汰最早插入的一条。
 */
const STATEMENT_CACHE_MAX_ENTRIES = 256;
const statementCaches = new WeakMap<GatewayDatabase, Map<string, SqliteStatement>>();

function preparedStatement(database: GatewayDatabase, query: string): SqliteStatement {
  let cache = statementCaches.get(database);
  if (!cache) {
    cache = new Map<string, SqliteStatement>();
    statementCaches.set(database, cache);
  }
  const cached = cache.get(query);
  if (cached) {
    // 提升到最新使用位置，配合 LRU 淘汰策略。
    cache.delete(query);
    cache.set(query, cached);
    return cached;
  }
  const statement = database.prepare(query);
  if (cache.size >= STATEMENT_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next();
    if (oldest.done !== true) {
      cache.delete(oldest.value);
    }
  }
  cache.set(query, statement);
  return statement;
}

function buildSearchableMessageTextForMigration(contentJson: string): string {
  try {
    const parsed = JSON.parse(contentJson) as unknown;
    if (!Array.isArray(parsed)) {
      return '';
    }

    return parsed
      .flatMap((item) => {
        if (!item || typeof item !== 'object') {
          return [];
        }
        const record = item as Record<string, unknown>;
        if (record['type'] === 'text' && typeof record['text'] === 'string') {
          return [record['text']];
        }
        if (record['type'] === 'modified_files_summary') {
          const title = typeof record['title'] === 'string' ? record['title'] : '';
          const summary = typeof record['summary'] === 'string' ? record['summary'] : '';
          return [[title, summary].filter((value) => value.length > 0).join('：')];
        }
        return [];
      })
      .join('\n')
      .trim();
  } catch {
    return '';
  }
}

function rebuildSessionMessageSearchIndex(): void {
  const rows = db
    .prepare('SELECT id, session_id, user_id, role, content_json FROM session_messages')
    .all() as Array<{
    content_json: string;
    id: string;
    role: string;
    session_id: string;
    user_id: string;
  }>;
  const insert = db.prepare(
    'INSERT INTO session_messages_fts (message_id, session_id, user_id, role, content) VALUES (?, ?, ?, ?, ?)',
  );

  // Wrapped in one transaction: this rebuild runs on every boot, and the
  // previous per-row auto-commit turned a large transcript into thousands of
  // separate WAL commits (seconds of startup latency on a mature install).
  sqliteTransaction(() => {
    db.exec('DELETE FROM session_messages_fts');
    rows.forEach((row) => {
      const content = buildSearchableMessageTextForMigration(row.content_json);
      if (content.length === 0) {
        return;
      }

      insert.run(row.id, row.session_id, row.user_id, row.role, content);
    });
  });
}

export function repairOrphanedSessionMessageSearchDocuments(): void {
  // Only the derived search index is repaired; audit/analytics tables
  // (event_log, team_audit_logs, request_workflow_logs, team_usage_records,
  // event_sequences) keep their dangling session refs by design and are not
  // repaired here. team_audit_logs / team_usage_records are otherwise
  // append-only; per-turn rollback deletes are the sole exception.
  db.exec(
    'DELETE FROM session_messages_fts WHERE NOT EXISTS (SELECT 1 FROM sessions WHERE sessions.id = session_messages_fts.session_id)',
  );
}

const sessionStore = new Map<string, boolean>();

/**
 * 进程内「会话活性」标记（历史命名保留）。
 *
 * 网关不连接真实 Redis：这里只有 setex/del/get 三个方法，数据存在进程内 Map，
 * `_ttl` 被忽略、重启即清空；`REDIS_URL` 也不会被消费（仅终端面板做端口过滤）。
 * 多实例部署前必须替换为真正的 Redis 适配。
 */
export const redis = {
  setex(key: string, _ttl: number, value: string) {
    sessionStore.set(key, value === '1');
  },
  del(key: string) {
    sessionStore.delete(key);
  },
  get(key: string) {
    return sessionStore.get(key) ? '1' : null;
  },
};

export async function connectDb(): Promise<void> {
  const desiredPath = resolveEffectiveDbPath();
  if (dbClosed || desiredPath !== currentDbPath) {
    if (!dbClosed) {
      db.close();
    }
    currentDbPath = desiredPath;
    db = createDatabase(resolveDbPath());
    dbClosed = false;
  }
  db.exec('SELECT 1');
}

export async function closeDb(): Promise<void> {
  periodicWalCheckpoint?.stop();
  periodicWalCheckpoint = null;
  if (!dbClosed) {
    db.close();
    dbClosed = true;
  }
}

/**
 * 连接是否已关闭。
 *
 * 给「关闭流程中晚到的写入」用：`onClose` 拆完子系统后会 `closeDb()`，而某些收尾是
 * 异步回调（典型是终端进程退出 500ms 后才触发的 `markTerminalExited`）。那些写入
 * 必然抛 `Cannot use a closed database`，若发生在事件监听里就是 uncaughtException，
 * 会把一次干净停服变成失败退出码。调用方据此跳过落库、只做内存收尾。
 */
export function isDbClosed(): boolean {
  return dbClosed;
}

/**
 * 把老库的三列版 `idx_session_run_events_request_seq` 收敛成四列版（末尾补 `id`）。
 *
 * 为什么不能只改那条 `CREATE INDEX IF NOT EXISTS`：同名索引已存在时它是 **no-op**，
 * 老库会永远停在 `(session_id, client_request_id, seq)`，`ORDER BY seq DESC, id DESC`
 * 就仍然需要一次临时排序。故必须显式比对列集合再重建。
 *
 * 成本：`CREATE INDEX` 在 468 万行级表上是**同步**阻塞的一次性重建（与本仓其它索引
 * 迁移同性质），只在老库首次升级时发生一次。重建窗口内 `MAX(seq)` 退化为全表扫描，
 * 但本迁移跑在 `app.listen` 之前，此时没有活跃流。
 */
function migrateSessionRunEventRequestSeqIndex(): void {
  const columns = sqliteAll<{ name: string }>(
    'PRAGMA index_info(idx_session_run_events_request_seq)',
  ).map((row) => row.name);
  // 全新库（上方刚建成四列）或已收敛的库：无需动作。
  // `columns.length === 0` 覆盖「索引不存在」——此时上方的 CREATE 已经建好。
  if (columns.length === 0 || columns.includes('id')) {
    return;
  }
  db.exec('DROP INDEX IF EXISTS idx_session_run_events_request_seq');
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_session_run_events_request_seq ON session_run_events(session_id, client_request_id, seq, id)',
  );
}

export async function migrate(): Promise<void> {
  migrateMessageLimits(db);
  migrateSessionAutoDeleteSettings(db);
  // 清理记录必须独立于 sessions 的级联，在会话删除提交后继续存在。
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_deletion_cleanup (
      id INTEGER PRIMARY KEY,
      payload_json TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_session_deletion_cleanup_due
      ON session_deletion_cleanup(next_attempt_at, id);
  `);
  // Created up-front: later migration steps (the legacy part-order repair)
  // read and write one-shot markers through get/setAppMetaValue.
  ensureAppMetaTable();
  // Plugin storage (v2 plugin platform): per-plugin key/value JSON store.
  ensurePluginStorageTable();
  // Plugin enable/disable state (v2 plugin platform).
  ensurePluginStateTable();
  // Plugin market sources (v2 plugin platform).
  ensurePluginSourcesTable();

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  // 两步验证（TOTP）：users 增列 + login_challenges 表。紧跟 users 建表之后，
  // 因为 `login_challenges.user_id` 有指向 users 的外键。
  migrateTwoFactorAuth();

  migrateDispatches(db);

  db.exec(`
    CREATE TABLE IF NOT EXISTS refresh_tokens (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      messages_json TEXT NOT NULL DEFAULT '[]',
      state_status TEXT NOT NULL DEFAULT 'idle',
      metadata_json TEXT NOT NULL DEFAULT '{}',
      title TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  // 仅服务端使用的最近一次成功请求前缀，不混入会下发给客户端的会话 metadata。
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_compaction_prefixes (
      session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      snapshot_json TEXT NOT NULL
    )
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS compaction_requests (
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      client_request_id TEXT NOT NULL,
      round INTEGER NOT NULL,
      signature TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('reserved', 'completed')),
      metadata_json TEXT,
      summary TEXT,
      llm_summary TEXT,
      llm_error_message TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      completed_at TEXT,
      PRIMARY KEY (session_id, user_id, client_request_id, round, signature)
    )
  `);

  // CASE tolerates malformed legacy metadata, including during later writes.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_sessions_metadata_parent ON sessions (
    user_id, (CASE WHEN json_valid(metadata_json) THEN json_extract(metadata_json, '$.parentSessionId') END)
  )`);

  db.exec(`
    CREATE TABLE IF NOT EXISTS session_messages (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      role TEXT NOT NULL,
      content_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'final',
      client_request_id TEXT,
      created_at_ms INTEGER NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(session_id, seq)
    )
  `);
  dedupeLegacySessionMessagesByRequestRole();
  db.exec(
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_session_messages_request_role ON session_messages(session_id, client_request_id, role) WHERE client_request_id IS NOT NULL',
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_session_messages_created ON session_messages(session_id, created_at_ms)',
  );
  db.exec(
    `CREATE TABLE IF NOT EXISTS message_ratings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      rating TEXT NOT NULL CHECK(rating IN ('up', 'down')),
      reason TEXT,
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE,
      UNIQUE(session_id, user_id, message_id)
    )`,
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_message_ratings_session ON message_ratings(session_id, user_id, updated_at DESC)',
  );
  db.exec(
    `CREATE TABLE IF NOT EXISTS notifications (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
      event_type TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'informational' CHECK(kind IN ('actionable', 'informational')),
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'unread'
        CHECK(status IN ('unread', 'read', 'acted', 'archived', 'expired')),
      dedupe_key TEXT,
      expires_at TEXT,
      read_at TEXT,
      acted_at TEXT,
      archived_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_notifications_user_created ON notifications(user_id, created_at DESC)',
  );
  migrateNotificationsTable();
  db.exec(
    `CREATE TABLE IF NOT EXISTS notification_preferences (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      channel TEXT NOT NULL,
      event_type TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(user_id, channel, event_type)
    )`,
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_notification_preferences_user ON notification_preferences(user_id, channel, event_type)',
  );
  db.exec(
    `CREATE TABLE IF NOT EXISTS session_shares (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      member_id TEXT NOT NULL REFERENCES team_members(id) ON DELETE CASCADE,
      permission TEXT NOT NULL CHECK(permission IN ('view', 'comment', 'operate')),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(user_id, session_id, member_id)
    )`,
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_session_shares_user_created ON session_shares(user_id, created_at DESC)',
  );
  db.exec(
    "CREATE VIRTUAL TABLE IF NOT EXISTS session_messages_fts USING fts5(message_id UNINDEXED, session_id UNINDEXED, user_id UNINDEXED, role UNINDEXED, content, tokenize='unicode61')",
  );
  rebuildSessionMessageSearchIndex();

  repairOrphanedSessionMessageSearchDocuments();

  migrateSessionTodosTable();

  db.exec(`
    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
      tool_name TEXT NOT NULL,
      request_id TEXT NOT NULL,
      input_json TEXT,
      output_json TEXT,
      is_error INTEGER NOT NULL DEFAULT 0,
      pending_interaction INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  ensureColumn('audit_logs', 'pending_interaction', 'INTEGER NOT NULL DEFAULT 0');

  // `audit_logs` 早先没有任何索引：`/settings/dev-logs` 的
  // `JOIN sessions ... WHERE sessions.user_id = ? ORDER BY audit_logs.created_at DESC`
  // 会全表扫描 + 临时排序（表可增长到数百 MB），而这是同步 SQLite，直接阻塞
  // 事件循环。复合索引同时覆盖「按会话过滤 + 按时间倒序」两类读法。
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_audit_logs_session_created ON audit_logs(session_id, created_at DESC)',
  );
  db.exec('CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs(created_at DESC)');

  // 策略文件指纹（L2 检测兜底，见 `workspace/policy-file-fingerprint.ts`）。
  //
  // 落 SQLite 而**不是**落文件：落文件等于又造出一个「agent 可以改的判据」，
  // 与「策略文件不可被 agent 写入」的初衷直接相悖（改指纹文件即可把篡改洗白）。
  //
  // `recorded_at` 是上次记录指纹的时刻，同时充当「审计查询窗口的起点」：
  // 指纹变了之后只查这个时刻之后的 `audit_logs`，避免把历史里无关的
  // `cat .agentignore` 当成篡改证据。
  db.exec(`
    CREATE TABLE IF NOT EXISTS workspace_policy_fingerprints (
      workspace_root TEXT NOT NULL,
      file_name TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      mtime_ms INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      recorded_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (workspace_root, file_name)
    )
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS session_file_diffs (
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      client_request_id TEXT,
      request_id TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      tool_call_id TEXT,
      file_path TEXT NOT NULL,
      before_backup_id TEXT,
      after_backup_id TEXT,
      additions INTEGER NOT NULL DEFAULT 0,
      deletions INTEGER NOT NULL DEFAULT 0,
      status TEXT,
      source_kind TEXT,
      guarantee_level TEXT,
      observability_json TEXT,
      backup_before_ref_json TEXT,
      backup_after_ref_json TEXT,
      workspace_root TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (session_id, request_id, file_path)
    )
  `);
  ensureColumn('session_file_diffs', 'client_request_id', 'TEXT');
  ensureColumn('session_file_diffs', 'tool_call_id', 'TEXT');
  ensureColumn('session_file_diffs', 'source_kind', 'TEXT');
  ensureColumn('session_file_diffs', 'guarantee_level', 'TEXT');
  ensureColumn('session_file_diffs', 'observability_json', 'TEXT');
  ensureColumn('session_file_diffs', 'backup_before_ref_json', 'TEXT');
  ensureColumn('session_file_diffs', 'backup_after_ref_json', 'TEXT');
  ensureColumn('session_file_diffs', 'before_backup_id', 'TEXT');
  ensureColumn('session_file_diffs', 'after_backup_id', 'TEXT');
  // Binds each diff row to the workspace root it was written under so a reject
  // after a workspace warp (`PATCH /sessions/:id/workspace`) can refuse to resolve
  // the relative `file_path` against the NEW root. Nullable: legacy rows stay
  // NULL and fall back to the content-based conflict check.
  ensureColumn('session_file_diffs', 'workspace_root', 'TEXT');
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_session_file_diffs_session_user_created ON session_file_diffs(session_id, user_id, created_at DESC)',
  );

  // ─── Per-file review decisions (accept / reject) ───
  // The append-only `session_file_diffs` stays the source of truth for the
  // before/after snapshot; this table is only the user's per-file verdict
  // overlay, keyed by (session, request, file). Kept separate so re-reviewing
  // a file never rewrites the immutable diff audit trail.
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_file_review_decisions (
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      request_id TEXT NOT NULL,
      file_path TEXT NOT NULL,
      decision TEXT NOT NULL CHECK(decision IN ('accepted', 'rejected')),
      revert_request_id TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (session_id, request_id, file_path)
    )
  `);
  ensureColumn('session_file_review_decisions', 'decision', 'TEXT');
  ensureColumn('session_file_review_decisions', 'revert_request_id', 'TEXT');
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_session_file_review_decisions_session ON session_file_review_decisions(session_id, user_id, created_at DESC)',
  );

  // ─── Per-line review comments（行级批注） ───
  // `session_file_diffs` 仍是 before/after 的唯一真相源；这张表只存用户对
  // 某一行（或区间）的评论与处理状态。`anchor_hash` 是行内容 + 上下文的
  // SHA-256，用来在 diff 漂移后重新锚定；`line_start/line_end` 只是最近
  // 一次匹配到的位置，不能作为唯一依据。
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_review_comments (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      request_id TEXT NOT NULL,
      file_path TEXT NOT NULL,
      side TEXT NOT NULL CHECK(side IN ('old', 'new')),
      line_start INTEGER NOT NULL CHECK(line_start >= 1),
      line_end INTEGER NOT NULL CHECK(line_end >= line_start),
      anchor_hash TEXT NOT NULL,
      anchor_text TEXT NOT NULL,
      body TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open', 'resolved')),
      anchor_status TEXT NOT NULL DEFAULT 'ok' CHECK(anchor_status IN ('ok', 'stale')),
      author_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      resolved_at TEXT,
      resolved_by TEXT,
      sent_at TEXT
    )
  `);
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_session_review_comments_session_file_status ON session_review_comments(session_id, user_id, file_path, status)',
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_session_review_comments_session_created ON session_review_comments(session_id, user_id, created_at DESC)',
  );

  ensureColumn('session_messages', 'agent_id', 'TEXT');

  // ─── Session Recovery Enhancement (2026-08-14) ───
  // 中断续写机制：添加中断状态和续写标记字段
  ensureColumn(
    'session_messages',
    'interruption_state',
    "TEXT DEFAULT 'none' CHECK(interruption_state IN ('none', 'interrupted_prompt', 'interrupted_turn'))",
  );
  ensureColumn('session_messages', 'is_continuation', 'INTEGER DEFAULT 0');

  migrateSessionFileDiffsDropLegacyTextColumns();

  db.exec(`
    CREATE TABLE IF NOT EXISTS permission_decision_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      request_id TEXT NOT NULL,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      tool_name TEXT NOT NULL,
      scope TEXT NOT NULL,
      decision TEXT NOT NULL,
      workspace_root TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  // 可枚举的决策理由词表（human_approved / rule_denied / mode_yolo ...）。
  // 用 ensureColumn 增列而不是重建表：重建路径在 `IF NOT EXISTS` 幂等重入时会
  // 因为旧表已存在而先 CREATE 再 INSERT 备份，撞上 UNIQUE 约束——这是本仓库
  // 历史踩过的坑。ADD COLUMN 天然可重入且不触碰既有行（旧行为 null）。
  ensureColumn('permission_decision_logs', 'reason', 'TEXT');

  db.exec(`
    CREATE TABLE IF NOT EXISTS request_workflow_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      request_id TEXT NOT NULL,
      user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
      method TEXT NOT NULL,
      path TEXT NOT NULL,
      status_code INTEGER NOT NULL,
      ip TEXT,
      user_agent TEXT,
      workflow_json TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS session_run_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      client_request_id TEXT,
      seq INTEGER,
      event_type TEXT NOT NULL,
      event_id TEXT,
      run_id TEXT,
      occurred_at_ms INTEGER,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  ensureColumn('session_run_events', 'client_request_id', 'TEXT');
  ensureColumn('session_run_events', 'seq', 'INTEGER');
  // The run-event log takes one INSERT per streamed chunk (≈ per token) and is
  // otherwise unindexed, so write-path queries degrade into full table scans
  // that grow with the session:
  //   - `computeNextSeq` (session-run-events.ts) does MAX(seq) per
  //     (session_id, client_request_id) on every insert; the composite index
  //     below lets SQLite satisfy it with an index seek instead of a scan.
  //   - replay / afterSeq reads filter on the same tuple, and
  //     `listRecentSessionRunEventsWithMeta` walks (session_id, id).
  //
  // 末列 `id` 让 `ORDER BY seq DESC, id DESC`（取最新事件 / 尾部窗口）完全由
  // 索引满足。`seq` 在 scope 内由 `MAX(seq)+1` 保证基本唯一，因此补这一列
  // 不放宽也不收紧任何语义，只是把倒序扫描的临时排序去掉。
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_session_run_events_request_seq ON session_run_events(session_id, client_request_id, seq, id)',
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_session_run_events_session_id ON session_run_events(session_id, id)',
  );
  // 历史包袱回收：`idx_session_run_events_request_latest` 是
  // (session_id, client_request_id, seq DESC, COALESCE(occurred_at_ms,0) DESC, id DESC)
  // 的表达式索引，前两列与上面的复合索引完全重叠，自身却占掉约 14% 的库体积
  // （参照库实测 232 MB / 126 万行）。它唯一的消费者 `getLatestRequestRunEvent`
  // 已改为按 (seq DESC, id DESC) 走 `request_seq`，故这里显式删除。
  db.exec('DROP INDEX IF EXISTS idx_session_run_events_request_latest');
  migrateSessionRunEventRequestSeqIndex();

  db.exec(`
    CREATE TABLE IF NOT EXISTS session_runtime_threads (
      session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      client_request_id TEXT NOT NULL,
      started_at_ms INTEGER NOT NULL,
      heartbeat_at_ms INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  // session_terminals — tracks every bash / interactive_bash / background bash
  // invocation per session so the UI can render "currently running terminals"
  // and the user can kill an individual command without aborting the whole
  // LLM run. See .agentdocs/workflow/260512-session-terminal-tracking-spec.md.
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_terminals (
      terminal_id        TEXT PRIMARY KEY,
      session_id         TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      user_id            TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      client_request_id  TEXT,
      tool_name          TEXT NOT NULL,
      kind               TEXT NOT NULL,
      command            TEXT NOT NULL,
      description        TEXT,
      cwd                TEXT NOT NULL,
      pid                INTEGER,
      status             TEXT NOT NULL,
      exit_code          INTEGER,
      started_at_ms      INTEGER NOT NULL,
      ended_at_ms        INTEGER,
      last_activity_ms   INTEGER NOT NULL,
      output_bytes_total INTEGER NOT NULL DEFAULT 0,
      output_tail        TEXT NOT NULL DEFAULT '',
      output_path        TEXT,
      metadata_json      TEXT NOT NULL DEFAULT '{}'
    )
  `);
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_session_terminals_session ON session_terminals(session_id, started_at_ms DESC)',
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_session_terminals_status ON session_terminals(status, session_id)',
  );
  // `user_id` 打头：覆盖 `listOwnedTerminalPids`（端口归属枚举按 user 过滤 +
  // status IN (...) + started_at_ms DESC），此前该列无任何索引，只能全表扫。
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_session_terminals_user_status ON session_terminals(user_id, status, started_at_ms DESC)',
  );
  // 列表查询的复合前缀：session_id + user_id + 排序键，免去 user_id 回表过滤
  // 与 ORDER BY 的临时 B-tree。
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_session_terminals_session_user ON session_terminals(session_id, user_id, started_at_ms DESC)',
  );
  // User-defined display name for terminal tabs (rename feature).
  ensureColumn('session_terminals', 'name', 'TEXT');
  /**
   * 用户固定（pin）终端的时间戳 —— NULL 表示未固定。
   *
   * 用时间戳而不是布尔：既表达「固定了」又提供**稳定的并列次序**（同一次点击
   * 批量固定时，先后顺序仍可复现）。列表查询直接 `ORDER BY pinned_at_ms DESC`，
   * 而 SQLite 在 DESC 里把 NULL 排在最后，因此固定项天然置顶、其余按原有
   * `started_at_ms DESC` 排。
   *
   * **为什么必须在 SQL 里排**：列表接口有取数上限（`limit`，前端固定传 50），
   * 只在前端排序会让一个「很老但被固定」的终端被挤出那一页而彻底消失 ——
   * 固定就失去了意义。
   */
  ensureColumn('session_terminals', 'pinned_at_ms', 'INTEGER');
  // 覆盖「固定项置顶 + 组内按启动时间」的列表排序，避免临时 B-tree。
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_session_terminals_session_user_pinned ON session_terminals(session_id, user_id, pinned_at_ms DESC, started_at_ms DESC)',
  );

  db.exec(`
    CREATE TABLE IF NOT EXISTS session_snapshots (
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      client_request_id TEXT NOT NULL,
      summary_json TEXT NOT NULL,
      files_json TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (session_id, client_request_id)
    )
  `);
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_session_snapshots_session_user_created ON session_snapshots(session_id, user_id, created_at DESC)',
  );

  db.exec(`
    CREATE TABLE IF NOT EXISTS session_file_backups (
      backup_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      file_path TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      kind TEXT NOT NULL,
      source_tool TEXT,
      source_request_id TEXT,
      tool_call_id TEXT,
      storage_path TEXT,
      artifact_id TEXT,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_session_file_backups_session ON session_file_backups(session_id)',
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_session_file_backups_hash ON session_file_backups(content_hash)',
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_session_file_backups_storage_path ON session_file_backups(storage_path)',
  );
  ensureColumn('session_file_backups', 'content_tier', "TEXT NOT NULL DEFAULT 'text'");
  ensureColumn('session_file_backups', 'content_format', 'TEXT');
  ensureColumn('session_file_backups', 'hash_scope', "TEXT NOT NULL DEFAULT 'raw'");
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_session_file_backups_kind_hash_tier ON session_file_backups(kind, content_hash, content_tier, hash_scope)',
  );

  // ─── Session Recovery Enhancement: 粘贴内容管理 (2026-08-14) ───
  // 大文本（>1KB）哈希存储，减少 session_messages 体积
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_paste_contents (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      content_hash TEXT NOT NULL UNIQUE,
      content TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_accessed_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_paste_content_hash ON session_paste_contents(content_hash)',
  );
  db.exec('CREATE INDEX IF NOT EXISTS idx_paste_session ON session_paste_contents(session_id)');

  // ─── 会话待发队列：输入框在流式期间排队的消息 (2026-10-11) ───
  // 语义与 `task/task-job-delivery.ts` 的「先落库、后消费」一致：入队即持久化，
  // 消费与否只取决于会话是否空闲，因此刷新/换端/断连都不会丢条目。
  // 附件二进制不入库（仍由客户端 IndexedDB 持有），这里只存附件元数据用于
  // 重建队列预览；元数据与本地 Blob 对不上时前端会置 `requiresAttachmentRebind`。
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_composer_queue (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      text TEXT NOT NULL,
      attachment_items_json TEXT NOT NULL DEFAULT '[]',
      requires_attachment_rebind INTEGER NOT NULL DEFAULT 0,
      enqueued_at INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_composer_queue_session ON session_composer_queue(session_id, enqueued_at)',
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_composer_queue_user ON session_composer_queue(user_id, session_id)',
  );
  // 消费租约：同一会话被多端 / 多标签页同时打开时，靠它保证一条待发消息只被一个
  // 客户端真正发出。claim 是「原子上锁」，故用 ensureColumn 追加——表可能已在
  // 早期版本建好，CREATE TABLE IF NOT EXISTS 不会再补列。
  ensureColumn('session_composer_queue', 'claimed_by', 'TEXT');
  ensureColumn('session_composer_queue', 'claimed_until', 'INTEGER');
  // 投递语义（「立刻发送」）：
  //   - `queued`（默认）：等当前回合结束后按 FIFO 发出，即既有行为；
  //   - `steering`：在当前回合的**下一个工具调用边界**把这条消息插入对话历史，
  //     模型在同一回合内就能看到它并调整方向（见 `session/composer-queue-steering.ts`）。
  // 用 TEXT 而不是布尔列：将来若要加「打断当前回合」之类的第三档语义，不必再改表。
  // 已存在的行按 default 回填 `queued`，与改动前的行为逐字一致。
  ensureColumn('session_composer_queue', 'delivery_mode', "TEXT NOT NULL DEFAULT 'queued'");
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_composer_queue_claim ON session_composer_queue(session_id, claimed_until)',
  );

  // ─── 输入框历史：上下键调出的已提交输入 (2026-10-19) ───
  // 原先只活在浏览器内存（Zustand，无 persist），刷新 / 换端即清空。落库后按会话
  // 隔离、每会话只保留最新 50 条；写入在「发送成功 / 入队」之后发生，草稿不入库。
  // `id` 自增同时充当顺序与裁剪依据，避免同毫秒写入时靠时间戳排序产生歧义。
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_composer_input_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      text TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )
  `);
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_composer_input_history_scope ON session_composer_input_history(session_id, user_id, id)',
  );

  // ─── 编辑前置校验的「read 证据」 (2026-11-18) ───
  // `edit` / `multi_edit` 要求模型先读过目标文件。历史实现只扫 `audit_logs`
  // 最近 50 条 `tool_name='read'` 的行，而该表**每次工具调用都写一行**——一次
  // `batch` 就是 4~5 行，高强度会话里 50 行几分钟就被 bash/grep 挤出窗口，
  // 于是「读过 → 跑了几十次工具 → 回来编辑」必然误报 `You must read file`。
  // 改为专用表精确记账：read 成功即 upsert，编辑前按 (session, path) 精确查；
  // `audit_logs` 仍作为升级前旧会话的兜底证据（见 session-file-reads.ts）。
  // 2026-11-26 起这道强制校验**默认关闭**（`OPENAWORK_ENABLE_READ_BEFORE_EDIT=1`
  // 才恢复）：表与记账保留为可用证据，但不再阻断编辑——`read` 被工作区边界挡住时
  // 该前置条件永远无法满足，只会把真正的拒绝原因埋掉。
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_file_reads (
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      path TEXT NOT NULL,
      read_at INTEGER NOT NULL,
      PRIMARY KEY (session_id, path)
    )
  `);
  // 写入冲突防护（LOCK）：记录上次读取/写入时的文件快照。SSH 远端 / 不存在的路径
  // 三列为 NULL（无基线，不阻断）。
  ensureColumn('session_file_reads', 'mtime_ms', 'INTEGER');
  ensureColumn('session_file_reads', 'size_bytes', 'INTEGER');
  ensureColumn('session_file_reads', 'sha256', 'TEXT');

  // ─── 消息频道健康与错误留痕 ───
  // 频道侧的错误此前只存在于 `ChannelManager` 的内存 Map，进程重启即全部丢失，
  // 留下「Web 上不显示任何异常、IM 里也没回消息」的盲区。这里给每个频道一份
  // 可跨重启读取的当前错误快照；`owner_user_id` 随频道配置一并删除而级联清理。
  db.exec(`
    CREATE TABLE IF NOT EXISTS channel_health (
      channel_id TEXT PRIMARY KEY,
      owner_user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
      status TEXT,
      last_error TEXT,
      last_error_at INTEGER,
      last_error_source TEXT,
      last_error_channel_type TEXT,
      last_inbound_at INTEGER,
      last_inbound_accepted INTEGER,
      last_inbound_type TEXT,
      last_inbound_error TEXT,
      last_message_at INTEGER,
      last_message_chat_id TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_channel_health_owner ON channel_health(owner_user_id, last_error_at DESC)',
  );

  // ─── Session Recovery Enhancement: 技能状态持久化 (2026-08-14) ───
  // 会话恢复时保留已加载的技能上下文
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_invoked_skills (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      skill_name TEXT NOT NULL,
      skill_path TEXT NOT NULL,
      skill_content TEXT NOT NULL,
      invoked_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(session_id, skill_name)
    )
  `);
  db.exec('CREATE INDEX IF NOT EXISTS idx_skill_session ON session_invoked_skills(session_id)');

  // ─── Shadow Git snapshot trees（docs/design/ultra-file-change-tracking.md） ───
  // 每个 step / turn 对应一个 tree_hash，parent_tree_hash 形成因果链。
  // shadow git 后端可用时为 strong guarantee，否则 row 不会被写入。
  db.exec(`
    CREATE TABLE IF NOT EXISTS snapshot_trees (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      client_request_id TEXT,
      tree_hash TEXT NOT NULL,
      parent_tree_hash TEXT,
      scope_kind TEXT NOT NULL DEFAULT 'step',
      source_kind TEXT NOT NULL DEFAULT 'session_snapshot',
      guarantee_level TEXT NOT NULL DEFAULT 'strong',
      files_changed INTEGER NOT NULL DEFAULT 0,
      additions INTEGER NOT NULL DEFAULT 0,
      deletions INTEGER NOT NULL DEFAULT 0,
      tool_name TEXT,
      tool_call_id TEXT,
      observability_json TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(session_id, tree_hash)
    )
  `);
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_snapshot_trees_session_created ON snapshot_trees(session_id, created_at DESC)',
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_snapshot_trees_request ON snapshot_trees(session_id, client_request_id)',
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_snapshot_trees_parent ON snapshot_trees(session_id, parent_tree_hash)',
  );

  db.exec(`
    CREATE TABLE IF NOT EXISTS snapshot_file_entries (
      snapshot_tree_id INTEGER NOT NULL REFERENCES snapshot_trees(id) ON DELETE CASCADE,
      file_path TEXT NOT NULL,
      status TEXT NOT NULL,
      additions INTEGER NOT NULL DEFAULT 0,
      deletions INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(snapshot_tree_id, file_path)
    )
  `);
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_snapshot_file_entries_path ON snapshot_file_entries(file_path)',
  );

  db.exec(`
    CREATE TABLE IF NOT EXISTS artifacts (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      type TEXT NOT NULL,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      parent_version_id TEXT,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_artifacts_user_session ON artifacts(user_id, session_id)',
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_artifacts_session_updated ON artifacts(session_id, updated_at)',
  );

  db.exec(`
    CREATE TABLE IF NOT EXISTS artifact_versions (
      id TEXT PRIMARY KEY,
      artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
      version_number INTEGER NOT NULL,
      content TEXT NOT NULL,
      diff_json TEXT NOT NULL DEFAULT '[]',
      created_by TEXT NOT NULL,
      created_by_note TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(artifact_id, version_number)
    )
  `);
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_artifact_versions_artifact_created ON artifact_versions(artifact_id, created_at)',
  );

  db.exec(`
    CREATE TABLE IF NOT EXISTS permission_requests (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      tool_name TEXT NOT NULL,
      scope TEXT NOT NULL,
      reason TEXT NOT NULL,
      risk_level TEXT NOT NULL,
      preview_action TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      decision TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  ensureColumn('permission_requests', 'request_payload_json', 'TEXT');
  ensureColumn('permission_requests', 'expires_at', 'INTEGER');
  ensureColumn('permission_requests', 'always_json', 'TEXT');
  // 待执行内容的原文预览（`run_code` / PTC）。与 `scope` 分开：scope 是权限匹配键，
  // 只有 120 字符，拿来当展示文本会让审批人读不到要批准的代码。
  ensureColumn('permission_requests', 'code_preview', 'TEXT');
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_permission_requests_session_status_created ON permission_requests(session_id, status, created_at)',
  );

  // User-scoped durable store for `permanent` permission grants. Unlike
  // `permission_requests` (session-owned, `ON DELETE CASCADE`) this survives
  // session deletion, so a newly created session of the same user is still
  // auto-approved. No FK on `user_id` on purpose: the startup backfill must
  // never fail on legacy/orphan user ids.
  db.exec(`
    CREATE TABLE IF NOT EXISTS permission_grants (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      scope TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  db.exec(
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_permission_grants_user_tool_scope ON permission_grants(user_id, tool_name, scope)',
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_permission_grants_user_tool ON permission_grants(user_id, tool_name)',
  );
  // 记录授权是在哪个工作区产生的。用途只有一个：设置页保存某个工作区的 rules
  // 时只回收**该工作区**的 grant。历史行（升级前写入）保持 `''`，对账时一律跳过——
  // 否则一次设置页保存就会把用户在其它工作区的永久授权全部删掉，回到那些工作区
  // 又要重新点一遍审批（这正是「同一工作区反复申请」的放大器）。
  ensureColumn('permission_grants', 'workspace_root', "TEXT NOT NULL DEFAULT ''");
  migratePermanentPermissionGrants();

  db.exec(`
    CREATE TABLE IF NOT EXISTS question_requests (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      tool_name TEXT NOT NULL,
      title TEXT NOT NULL,
      questions_json TEXT NOT NULL,
      answer_json TEXT,
      request_payload_json TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  ensureColumn('question_requests', 'expires_at', 'INTEGER');
  ensureColumn('question_requests', 'round_number', 'INTEGER');
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_question_requests_session_status_created ON question_requests(session_id, status, created_at)',
  );

  db.exec(`
    CREATE TABLE IF NOT EXISTS task_parent_auto_resume_contexts (
      child_session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      parent_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      task_id TEXT NOT NULL,
      request_data_json TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS task_jobs (
      id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      notification_id TEXT NOT NULL,
      recovery_json TEXT NOT NULL,
      status TEXT NOT NULL,
      output TEXT,
      error TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  db.exec(
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_task_jobs_notification ON task_jobs(notification_id)',
  );

  db.exec(`
    CREATE TABLE IF NOT EXISTS usage_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      month TEXT NOT NULL,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(user_id, month)
    )
  `);
  ensureColumn('usage_records', 'cache_read_tokens', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('usage_records', 'cache_write_tokens', 'INTEGER NOT NULL DEFAULT 0');

  db.exec(`
    CREATE TABLE IF NOT EXISTS team_workspaces (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      description TEXT,
      visibility TEXT NOT NULL DEFAULT 'private',
      default_working_root TEXT,
      default_team_roster_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_team_workspaces_user_updated ON team_workspaces(user_id, updated_at DESC)',
  );

  db.exec(`
    CREATE TABLE IF NOT EXISTS team_members (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      email TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'member',
      avatar_url TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  // `GET /team/members` 与 `GET /team/runtime`（前端 20s + 30s 两条轮询）都按
  // user_id 过滤并按 created_at 排序，此前该表除主键外零索引 → 每次全表扫描。
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_team_members_user_created ON team_members(user_id, created_at)',
  );

  db.exec(`
    CREATE TABLE IF NOT EXISTS team_tasks (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      assignee_id TEXT REFERENCES team_members(id) ON DELETE SET NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      priority TEXT NOT NULL DEFAULT 'medium',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  // 同上：`GET /team/tasks`（LIMIT 500）与 `GET /team/runtime` 按 user_id 过滤、
  // 按 created_at DESC 排序，此前零索引。
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_team_tasks_user_created ON team_tasks(user_id, created_at DESC)',
  );
  ensureColumn('team_tasks', 'result', 'TEXT');

  db.exec(`
    CREATE TABLE IF NOT EXISTS team_messages (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      sender_id TEXT REFERENCES team_members(id) ON DELETE SET NULL,
      recipient_member_id TEXT REFERENCES team_members(id) ON DELETE SET NULL,
      reply_to_message_id TEXT REFERENCES team_messages(id) ON DELETE SET NULL,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  ensureColumn('team_messages', 'type', "TEXT NOT NULL DEFAULT 'update'");
  ensureColumn('team_messages', 'session_id', 'TEXT REFERENCES sessions(id) ON DELETE SET NULL');
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_team_messages_session ON team_messages(user_id, session_id)',
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_team_messages_user_created ON team_messages(user_id, created_at ASC, id ASC)',
  );
  ensureColumn(
    'team_messages',
    'recipient_member_id',
    'TEXT REFERENCES team_members(id) ON DELETE SET NULL',
  );
  ensureColumn(
    'team_messages',
    'reply_to_message_id',
    'TEXT REFERENCES team_messages(id) ON DELETE SET NULL',
  );

  db.exec(`
    CREATE TABLE IF NOT EXISTS team_audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      actor_email TEXT,
      action TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      summary TEXT NOT NULL,
      detail TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_team_audit_logs_user_created ON team_audit_logs(user_id, created_at DESC)',
  );
  ensureColumn('team_audit_logs', 'actor_user_id', 'TEXT');
  ensureColumn('team_audit_logs', 'actor_email', 'TEXT');
  ensureColumn('team_audit_logs', 'session_id', 'TEXT REFERENCES sessions(id) ON DELETE SET NULL');

  // ─── BOT：数字同事产品层（BOT-01）─────────────────────────────────────────
  db.exec(`
    CREATE TABLE IF NOT EXISTS bots (
      id TEXT PRIMARY KEY,
      owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      avatar TEXT,
      purpose TEXT NOT NULL DEFAULT '',
      persona TEXT NOT NULL DEFAULT '',
      memory TEXT NOT NULL DEFAULT '',
      agent_id TEXT,
      provider_id TEXT,
      workspace_root TEXT,
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'paused', 'archived')),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_bots_owner_updated ON bots(owner_user_id, updated_at DESC)',
  );
  db.exec(`
    CREATE TABLE IF NOT EXISTS bot_triggers (
      id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
      type TEXT NOT NULL CHECK(type IN ('channel', 'schedule', 'github', 'webhook')),
      config_json TEXT NOT NULL DEFAULT '{}',
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  db.exec('CREATE INDEX IF NOT EXISTS idx_bot_triggers_bot ON bot_triggers(bot_id, type)');
  db.exec(`
    CREATE TABLE IF NOT EXISTS bot_who_can_ask (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
      subject_type TEXT NOT NULL CHECK(subject_type IN ('owner', 'anyone', 'user', 'role', 'team')),
      subject_id TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(bot_id, subject_type, subject_id)
    )
  `);
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_bot_who_can_ask_bot ON bot_who_can_ask(bot_id, subject_type)',
  );

  // ─── BOT 深化（261221-Bot能力加强实施方案）───────────────────────────────
  // P1 · Bot 间对话请求（对齐 Orca bot_requests：链深 / 去重 / 首次 outcome）。
  db.exec(`
    CREATE TABLE IF NOT EXISTS bot_requests (
      id TEXT PRIMARY KEY,
      owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      from_bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
      to_bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK(kind IN ('question', 'handoff', 'status')),
      subject TEXT NOT NULL DEFAULT '',
      body TEXT NOT NULL DEFAULT '',
      chain_depth INTEGER NOT NULL DEFAULT 1,
      parent_request_id TEXT REFERENCES bot_requests(id) ON DELETE SET NULL,
      dedupe_key TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'answered', 'expired', 'denied')),
      answer TEXT,
      answer_session_id TEXT,
      from_session_id TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      answered_at TEXT
    )
  `);
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_bot_requests_inbox ON bot_requests(owner_user_id, to_bot_id, status)',
  );
  db.exec('CREATE INDEX IF NOT EXISTS idx_bot_requests_dedupe ON bot_requests(dedupe_key, status)');
  // P2 · Bot Group 多 bot 群聊室（成员同 owner、群内名字唯一由应用层校验）。
  db.exec(`
    CREATE TABLE IF NOT EXISTS bot_groups (
      id TEXT PRIMARY KEY,
      owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      avatar TEXT,
      session_id TEXT,
      revision INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_bot_groups_owner ON bot_groups(owner_user_id, updated_at DESC)',
  );
  db.exec(`
    CREATE TABLE IF NOT EXISTS bot_group_members (
      group_id TEXT NOT NULL REFERENCES bot_groups(id) ON DELETE CASCADE,
      bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
      joined_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (group_id, bot_id)
    )
  `);
  // P4 · 自动 memory upkeep 的历史版本（支持 Undo）。
  db.exec(`
    CREATE TABLE IF NOT EXISTS bot_memory_revisions (
      id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
      owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      memory TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_bot_memory_revisions_bot ON bot_memory_revisions(bot_id, created_at DESC)',
  );
  // P4 · 记忆整理 / 只读巡检的自动调度配置（默认关闭，opt-in）。
  db.exec(`
    CREATE TABLE IF NOT EXISTS bot_autonomy_settings (
      bot_id TEXT PRIMARY KEY REFERENCES bots(id) ON DELETE CASCADE,
      owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      memory_upkeep_enabled INTEGER NOT NULL DEFAULT 0,
      memory_upkeep_interval_ms INTEGER NOT NULL DEFAULT 86400000,
      look_around_enabled INTEGER NOT NULL DEFAULT 0,
      look_around_interval_ms INTEGER NOT NULL DEFAULT 14400000,
      last_memory_upkeep_at TEXT,
      last_look_around_at TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  // compare_competitions · COMPARE 隔离竞赛记录持久化。
  // 进程内 Map 只覆盖当前 gateway；状态变化同步 upsert 快照 JSON，重启后仍可列出 /
  // 选优合并 / 清理（worktree 与分支本就在磁盘上）。运行中的记录在重启后无执行循环，
  // 读到时收敛为 failed（中断），不重跑。按用户 + 创建时间倒序列出。
  db.exec(`
    CREATE TABLE IF NOT EXISTS compare_competitions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      record_json TEXT NOT NULL
    )
  `);
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_compare_competitions_user_created ON compare_competitions(user_id, created_at DESC)',
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_compare_competitions_status ON compare_competitions(status)',
  );

  // team_usage_records · 团队执行的真实 token / 费用 / 工具调用持久化。
  // 背景：stream-team-events 只把 usage/tool_call 作为实时 WS 事件推给前端 store，
  // 不落库。导致刷新页面 / 重连 / 事件在打开页面前发完，"度量"tab 全部归零——
  // 用户每次用都"统计不到"。这里按 (session_id, layer, provider, model) 聚合累加，
  // 让 GET /team/runtime 能回灌历史用量，前端不再依赖实时事件窗口。
  //
  // 260917 team turn rollback：聚合键追加 client_request_id（回合键）。缺失回合的
  // 写入在应用层归一到空串 ''（与 layer/provider/model 的归一策略一致），存量行
  // 回填为 NULL = "不可归因的历史"；UNIQUE 键变更需要一次破坏性重建，
  // 见 migrateTeamUsageRecordsRequestScopedUniqueKey()。
  db.exec(`
    CREATE TABLE IF NOT EXISTS team_usage_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL,
      layer TEXT,
      agent_id TEXT,
      provider TEXT,
      model TEXT,
      client_request_id TEXT,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      reasoning_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL NOT NULL DEFAULT 0,
      call_count INTEGER NOT NULL DEFAULT 0,
      total_duration_ms INTEGER NOT NULL DEFAULT 0,
      tool_call_count INTEGER NOT NULL DEFAULT 0,
      tool_error_count INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(user_id, session_id, layer, provider, model, client_request_id)
    )
  `);
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_team_usage_records_user_session ON team_usage_records(user_id, session_id)',
  );
  // team_tool_call_records · 工具调用明细事件持久化。
  // team_usage_records 只保留总量，无法恢复 toolName / agent / 时延分位 / 错误类型
  // 等细项排行；这里按事件逐条落库，再由 /team/runtime 聚合成前端所需快照。
  db.exec(`
    CREATE TABLE IF NOT EXISTS team_tool_call_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL,
      layer TEXT,
      agent_id TEXT,
      tool_name TEXT NOT NULL,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      success INTEGER NOT NULL DEFAULT 1,
      error_type TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_team_tool_call_records_user_session_created ON team_tool_call_records(user_id, session_id, created_at DESC)',
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_team_tool_call_records_user_session_tool ON team_tool_call_records(user_id, session_id, tool_name)',
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_team_tool_call_records_user_id ON team_tool_call_records(user_id, id DESC)',
  );
  db.exec(`
    CREATE TABLE IF NOT EXISTS shared_session_comments (
      id TEXT PRIMARY KEY,
      owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      author_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      author_email TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_shared_session_comments_owner_session_created ON shared_session_comments(owner_user_id, session_id, created_at ASC)',
  );

  db.exec(`
    CREATE TABLE IF NOT EXISTS shared_session_presence (
      owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      viewer_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      viewer_email TEXT NOT NULL,
      first_seen_at_ms INTEGER NOT NULL,
      last_seen_at_ms INTEGER NOT NULL,
      PRIMARY KEY (owner_user_id, session_id, viewer_user_id)
    )
  `);
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_shared_session_presence_owner_session_last_seen ON shared_session_presence(owner_user_id, session_id, last_seen_at_ms DESC)',
  );

  db.exec(`
    CREATE TABLE IF NOT EXISTS workflow_templates (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      description TEXT,
      category TEXT NOT NULL DEFAULT 'general',
      metadata_json TEXT NOT NULL DEFAULT '{}',
      nodes_json TEXT NOT NULL DEFAULT '[]',
      edges_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  ensureColumn('workflow_templates', 'metadata_json', "TEXT NOT NULL DEFAULT '{}' ");

  db.exec(`
    CREATE TABLE IF NOT EXISTS user_settings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(user_id, key)
    )
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS user_resources (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      area TEXT NOT NULL,
      name TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_user_resources_user_area_created ON user_resources(user_id, area, created_at DESC)',
  );

  db.exec(`
    CREATE TABLE IF NOT EXISTS installed_skills (
      skill_id TEXT NOT NULL,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      source_id TEXT NOT NULL,
      manifest_json TEXT NOT NULL,
      granted_permissions_json TEXT NOT NULL DEFAULT '[]',
      enabled INTEGER NOT NULL DEFAULT 1,
      installed_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (skill_id, user_id)
    )
  `);
  // Populated by the periodic GitHub-version check background task; lets
  // the UI surface an "更新可用" badge for installed-from-market skills.
  // Stored shape: {"latestVersion": string|null, "checkedAt": number, "error": string|null}.
  ensureColumn('installed_skills', 'latest_version_check_json', 'TEXT');

  // ─── Chat Workspace Skill Selection (PR1 of skill-workspace-selection spec) ───
  // Per-user skill selection set keyed by chat workspace path. Empty table
  // means "never configured" → runtime falls back to installed_skills.enabled.
  db.exec(`
    CREATE TABLE IF NOT EXISTS chat_workspace_skill_selections (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      workspace_path TEXT NOT NULL,
      skill_id TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      pinned INTEGER NOT NULL DEFAULT 0,
      reason TEXT,
      source TEXT NOT NULL DEFAULT 'manual',
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, workspace_path, skill_id)
    )
  `);
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_cwss_user_path ON chat_workspace_skill_selections(user_id, workspace_path)',
  );
  // `priority` controls the rendering / truncation order of pinned skills in
  // the system prompt section (see `pinned-skills-prompt.ts`). Lower values
  // appear first; equal values fall back to alphabetic skill_id ordering.
  // Added via `ensureColumn` so existing deployments upgrade in place
  // without losing data — older rows default to 0 which keeps current
  // behavior (insertion-order rendering).
  ensureColumn('chat_workspace_skill_selections', 'priority', 'INTEGER NOT NULL DEFAULT 0');

  // Marker table that records *whether* a (user, workspace_path) tuple has
  // been explicitly configured, even when the resulting selection set is
  // empty. Without this row, an empty `chat_workspace_skill_selections`
  // result is ambiguous — it could either mean "never configured" (→ fall
  // back to installed_skills.enabled) or "user explicitly disabled
  // everything" (→ effective set should be BUILTIN-only). The PUT handler
  // upserts here on every save so the resolver can disambiguate.
  db.exec(`
    CREATE TABLE IF NOT EXISTS chat_workspace_skill_configured (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      workspace_path TEXT NOT NULL,
      configured_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, workspace_path)
    )
  `);

  // Per-session override. Row means the user explicitly flipped this skill
  // for the current session. pinned is nullable — null means "inherit from
  // workspace default for pinned", only enabled is overridden.
  db.exec(`
    CREATE TABLE IF NOT EXISTS chat_session_skill_overrides (
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      skill_id TEXT NOT NULL,
      enabled INTEGER NOT NULL,
      pinned INTEGER,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (session_id, skill_id)
    )
  `);

  // Audit trail for the one-click AI recommendation workflow. applied=0 rows
  // are pending review; applied=1 rows have been committed to
  // chat_workspace_skill_selections with source='ai-recommend'.
  db.exec(`
    CREATE TABLE IF NOT EXISTS chat_workspace_skill_recommendations (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      workspace_path TEXT NOT NULL,
      signal_digest TEXT NOT NULL,
      model_id TEXT,
      result_json TEXT NOT NULL,
      applied INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    )
  `);
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_cwsr_user_path_created ON chat_workspace_skill_recommendations(user_id, workspace_path, created_at DESC)',
  );

  db.exec(`
    CREATE TABLE IF NOT EXISTS registry_sources (
      id TEXT NOT NULL,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      url TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'community',
      trust TEXT NOT NULL DEFAULT 'untrusted',
      enabled INTEGER NOT NULL DEFAULT 1,
      priority INTEGER NOT NULL DEFAULT 10,
      auth_json TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (id, user_id)
    )
  `);

  ensureColumn('registry_sources', 'last_synced_at', 'INTEGER');
  ensureColumn('registry_sources', 'last_sync_attempt_at', 'INTEGER');
  ensureColumn('registry_sources', 'last_sync_error', 'TEXT');
  ensureColumn('registry_sources', 'cached_skill_count', 'INTEGER NOT NULL DEFAULT 0');

  db.exec(`
    CREATE TABLE IF NOT EXISTS registry_source_skill_cache (
      source_id TEXT NOT NULL,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      skill_id TEXT NOT NULL,
      category TEXT NOT NULL,
      search_text TEXT NOT NULL,
      entry_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (source_id, user_id, skill_id)
    )
  `);
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_registry_source_skill_cache_user_source ON registry_source_skill_cache(user_id, source_id)',
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_registry_source_skill_cache_user_category ON registry_source_skill_cache(user_id, category)',
  );

  db.exec(`
    CREATE TABLE IF NOT EXISTS memories (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      type TEXT NOT NULL,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'manual',
      confidence REAL NOT NULL DEFAULT 1.0,
      priority INTEGER NOT NULL DEFAULT 50,
      workspace_root TEXT,
      team_workspace_id TEXT,
      role_layers_json TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  ensureColumn('memories', 'team_workspace_id', 'TEXT DEFAULT NULL');
  ensureColumn('memories', 'role_layers_json', 'TEXT DEFAULT NULL');
  db.exec('CREATE INDEX IF NOT EXISTS idx_memories_user_enabled ON memories(user_id, enabled)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_memories_user_type ON memories(user_id, type)');
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_memories_team_workspace ON memories(user_id, team_workspace_id) WHERE team_workspace_id IS NOT NULL',
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_memories_role_layers ON memories(user_id, role_layers_json) WHERE role_layers_json IS NOT NULL',
  );
  // 记忆唯一索引**不在这里建**：自 261101 起改为作用域化索引
  // （`(user_id, scope_type, scope_id, type, key) WHERE enabled = 1 AND lifecycle = 'active'`），
  // 由 `migrateMemoryGovernance()` 负责「先回填 scope 再换索引」。
  //
  // 这里曾保留旧的 `(user_id, type, key) WHERE enabled = 1` 建索引语句，那是一个**启动即崩**
  // 的缺陷：首次启动后旧索引被 DROP，而一旦用户在不同作用域下存在同 type+key 的启用记忆
  // （作用域化索引允许、旧索引不允许），第二次启动 `CREATE UNIQUE INDEX IF NOT EXISTS`
  // 会真的去建它并抛 UNIQUE constraint failed，整个 migrate 失败、网关起不来。
  // 所以：旧索引只允许被 DROP，永不允许被重建。

  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_extraction_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      client_request_id TEXT NOT NULL,
      extracted_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(user_id, session_id, client_request_id)
    )
  `);
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_memory_extraction_logs_user ON memory_extraction_logs(user_id)',
  );

  // 261101-记忆确认写入与周期整理：作用域 / 版本 / 治理表。
  // 必须在上面 memories 建表之后执行（依赖已存在的 memories 表与索引）。
  migrateMemoryGovernance();

  // ─── V2 Message Store (opencode-style Session → Message → Part) ───

  db.exec(`
    CREATE TABLE IF NOT EXISTS message_v2 (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      time_created INTEGER NOT NULL,
      data TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_message_v2_session_time ON message_v2(session_id, time_created, id)',
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_message_v2_session_user_time ON message_v2(session_id, user_id, time_created, id)',
  );
  // `role` 反规范化列：turnLimit 边界查询（`listMessagesByTurnLimit`）与回合总数统计
  // （`countUserMessages`）此前都用 `data LIKE '%"role":"user"%'` 过滤 —— 前导通配符
  // 无法走索引，每次都要把该会话**全部** message_v2 行的 `data` 大 blob 读进内存做模式
  // 匹配。`GET /sessions/:id/recovery` 在会话 running 期间被前端以 2.5s 周期轮询，
  // 会话越长历史越大，这笔固定开销就越高，且全程同步阻塞事件循环（流式 deltas 被饿死）。
  // 落成独立列后两条查询都走 (session_id, user_id, role, …) 索引。
  //
  // 默认值给 ''（而非 NULL）而非 NULL 有两个原因：ALTER TABLE ADD COLUMN 只接受常量
  // 默认值；且非空默认值让 `WHERE role = ''` 能被优化器用作索引等值前缀，使下面的
  // backfill 在「无待回填行」时也只做一次索引探测而非全表扫描。
  ensureColumn('message_v2', 'role', "TEXT NOT NULL DEFAULT ''");
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_message_v2_session_role_time ON message_v2(session_id, user_id, role, time_created, id)',
  );
  backfillMessageRole();

  // `client_request_id` 反规范化列：按请求族（`root` 或 `root:…` 派生子回合）读写的五个入口
  // （状态流转 / 按范围删除 / 精确删除 / 重放判定 / 记忆抽取）此前都是拉整会话再逐行
  // `JSON.parse` 过滤，会话越长越慢。落列 + 索引后查询变成一次范围扫描。
  //
  // 区间用 `>= root AND < root || ';'` 而不是 `LIKE 'root:%'`：'0x3A' 的下一字节是 ';'
  // （0x3B），因此「以 `root:` 开头」的任意字符串都落在 `[root, root;)` 内，且区间按 BINARY
  // 比较即可走索引 —— 而 LIKE 默认大小写不敏感，在 BINARY 列上根本用不上索引。
  // 该区间是**超集**（`root-abc` 这类也落在区间里），精确判定仍由读侧完成。
  //
  // 默认值同样给 ''：ALTER TABLE ADD COLUMN 只接受常量默认值，且 `WHERE client_request_id = ''`
  // 能命中索引等值前缀，让下面的回填在「无待回填行」时只是一次索引探测。
  ensureColumn('message_v2', 'client_request_id', "TEXT NOT NULL DEFAULT ''");
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_message_v2_session_request ON message_v2(session_id, user_id, client_request_id)',
  );

  db.exec(`
    CREATE TABLE IF NOT EXISTS part_v2 (
      id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL REFERENCES message_v2(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      time_created INTEGER NOT NULL,
      data TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  db.exec('CREATE INDEX IF NOT EXISTS idx_part_v2_message ON part_v2(message_id, id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_part_v2_session ON part_v2(session_id)');
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_part_v2_session_message ON part_v2(session_id, message_id, id)',
  );
  ensureColumn('part_v2', 'tool_call_id', 'TEXT');
  ensureColumn('part_v2', 'tool_call_ref', 'TEXT');
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_part_v2_tool_call ON part_v2(session_id, user_id, tool_call_id)',
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_part_v2_tool_ref ON part_v2(session_id, user_id, tool_call_ref)',
  );
  backfillToolResultIndex();

  // ─── Event Sourcing (SyncEvent) ───

  db.exec(`
    CREATE TABLE IF NOT EXISTS event_log (
      id TEXT PRIMARY KEY,
      aggregate_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      type TEXT NOT NULL,
      version INTEGER NOT NULL,
      data TEXT NOT NULL,
      timestamp INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  // ─── SessionEvent (opencode-aligned typed stream events) ───
  // Distinct from session_run_events: this table stores the lower-level
  // typed event taxonomy (text.delta, tool.input.*, tool.success, etc.)
  // mirroring opencode's session_entry table, and powers replaySessionEntries.
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_entry (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      client_request_id TEXT,
      seq INTEGER NOT NULL,
      type TEXT NOT NULL,
      timestamp INTEGER NOT NULL,
      data TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_session_entry_session_seq ON session_entry(session_id, seq, timestamp)',
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_session_entry_session_request ON session_entry(session_id, client_request_id, seq)',
  );

  db.exec(`
    CREATE TABLE IF NOT EXISTS event_sequences (
      aggregate_id TEXT PRIMARY KEY,
      seq INTEGER NOT NULL DEFAULT 0
    )
  `);

  migrateSyncEventTables();

  // `event_log` 的「按会话 + 事件类型」定位：删除消息 / 会话时只需扫该会话的
  // part 快照事件（`message.part.created` / `message.part.updated`），而不是
  // 把该会话全部 `message.part.delta`（每 token 一行，占绝大多数）都读出来。
  // 无此索引时删除一条带图消息会退化成「解析该会话上万行 JSON」。
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_event_log_aggregate_type ON event_log(aggregate_id, type)',
  );

  // ─── V1 → V2 Data Migration ───
  migrateV1MessagesToV2();
  repairLegacyMigratedPartOrder();
  // message_v2 / part_v2 与它们的索引都已建好，才做幽灵行的物理清理：删除 message_v2
  // 行会触发 part_v2 的 ON DELETE CASCADE 探测，缺 `idx_part_v2_message` 时该探测会退化成
  // 逐行全表扫描。
  purgeUnidentifiableMessageRows();
  // 回填 `client_request_id` 必须在这之后：V1→V2 迁移过来的行只写了 `data`（含
  // client_request_id 键）而没写反规范化列，必须在本启动周期内补齐，否则按请求族读写的
  // 入口会漏掉这批历史行。`backfillMessageRole` 在上面先跑，道理相同。
  backfillMessageClientRequestId();
  // 存量脏键清扫（渠道 / 定时任务会话不该有 dialogueMode）：必须在 `sessions` 表建好之后，
  // 且越早越好 —— 该值残留到读路径就会被当成真实对话模式参与工具面收敛。
  purgeDialogueModeFromSourceSessions();

  // ─── V2 Session Columns (event-sourcing projectors) ───
  ensureColumn('sessions', 'parent_id', 'TEXT DEFAULT NULL');
  ensureColumn('sessions', 'workspace_id', 'TEXT DEFAULT NULL');
  ensureColumn('sessions', 'time_created', 'TEXT DEFAULT NULL');
  ensureColumn('sessions', 'time_updated', 'TEXT DEFAULT NULL');
  ensureColumn('sessions', 'time_compacting', 'TEXT DEFAULT NULL');
  ensureColumn('sessions', 'time_archived', 'TEXT DEFAULT NULL');
  ensureColumn('sessions', 'summary_additions', 'INTEGER DEFAULT NULL');
  ensureColumn('sessions', 'summary_deletions', 'INTEGER DEFAULT NULL');
  ensureColumn('sessions', 'summary_files', 'INTEGER DEFAULT NULL');
  ensureColumn('sessions', 'summary_diffs', 'TEXT DEFAULT NULL');

  // ─── Session Recovery Enhancement: 会话元数据扩展 (2026-08-14) ───
  ensureColumn('sessions', 'agent_name', 'TEXT');
  ensureColumn('sessions', 'agent_color', 'TEXT');
  ensureColumn('sessions', 'agent_setting', 'TEXT');
  ensureColumn('sessions', 'custom_title', 'TEXT');
  ensureColumn('sessions', 'tag', 'TEXT');
  ensureColumn('sessions', 'mode', "TEXT CHECK(mode IN ('normal', 'coordinator'))");
  ensureColumn('sessions', 'worktree_session', 'TEXT');
  ensureColumn('sessions', 'pr_number', 'INTEGER');
  ensureColumn('sessions', 'pr_url', 'TEXT');
  ensureColumn('sessions', 'pr_repository', 'TEXT');
  // 最近一轮的**结果**（completed / cancelled / error），与运行态 `state_status` 正交：
  // state_status 只表达「此刻在不在跑」，失败后它会回落到 idle，列表上就看不出「上一轮炸了」。
  // NULL = 没有终态结果可报（新建会话 / 正在跑 / 暂停中）。
  ensureColumn('sessions', 'last_turn_status', 'TEXT');
  ensureColumn('sessions', 'revert', 'TEXT DEFAULT NULL');
  ensureColumn('sessions', 'permission', 'TEXT DEFAULT NULL');

  // ─── Phase A: Team Constitution + 用户长期记忆 + 角色 SOUL（260515-team-phase-a） ───
  // T-01: team_workspaces.constitution_md / constitution_version（乐观锁版本号）
  ensureColumn('team_workspaces', 'constitution_md', 'TEXT');
  ensureColumn('team_workspaces', 'constitution_version', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('team_workspaces', 'default_team_roster_json', "TEXT NOT NULL DEFAULT '[]'");

  // T-02: users.user_memory_md（用户级长期记忆，对应 7 层注入栈第 6 层）
  ensureColumn('users', 'user_memory_md', "TEXT NOT NULL DEFAULT ''");

  // T-03: agent_personas（五层角色 SOUL：reception / pm1 / pm2 / executor / reviewer）
  // 设计要点：
  //   - role_layer 是 SOUL 的逻辑标识（reception | pm1 | pm2 | executor | reviewer）
  //   - 同一 user 可以多份 persona（不同 key），但 (user_id, role_layer, key) 唯一
  //   - soul_md 即 5 维度 frontmatter + Markdown 正文
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_personas (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      key TEXT NOT NULL,
      role_layer TEXT NOT NULL,
      soul_md TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  db.exec(
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_personas_user_role_key ON agent_personas(user_id, role_layer, key)',
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_agent_personas_user_role ON agent_personas(user_id, role_layer)',
  );
  // default_version：该 persona 作为「默认 SOUL 副本」落库时的默认版本号。
  //   - 非 null：这是系统种入的默认副本，用户未自定义 → 默认升级时可安全刷新到新版。
  //   - null：用户自定义过（或早于版本化机制落库的旧默认）→ 默认升级不覆盖。
  // 见 team/team-personas-store.ts 的 ensureDefaultPersonasForUser 迁移逻辑。
  ensureColumn('agent_personas', 'default_version', 'INTEGER');

  // T-09: ForceApply 事件表（24h ≤ 5 次限流 + cache-breaker tag）
  db.exec(`
    CREATE TABLE IF NOT EXISTS team_force_apply_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS team_runtime_alert_controls (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      alert_code TEXT NOT NULL,
      state TEXT NOT NULL,
      note TEXT,
      suppressed_until_ms INTEGER,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, alert_code)
    )
  `);
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_team_runtime_alert_controls_user_updated ON team_runtime_alert_controls(user_id, updated_at DESC)',
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_team_force_apply_events_user ON team_force_apply_events(user_id, applied_at DESC)',
  );

  // ─── Cron 持久化（260924-定时任务持久化） ───
  // 定时任务此前是纯内存实现（重启即丢）；本表是任务定义的唯一持久化真相源，
  // 启动时由 `restoreCronJobsFromStore` 重新装载进 CronScheduler。
  db.exec(`
    CREATE TABLE IF NOT EXISTS cron_jobs (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      schedule_kind TEXT NOT NULL,
      schedule_at INTEGER,
      schedule_every INTEGER,
      schedule_expr TEXT,
      schedule_tz TEXT NOT NULL DEFAULT 'UTC',
      prompt TEXT NOT NULL,
      agent_id TEXT,
      model TEXT,
      working_folder TEXT,
      session_id TEXT,
      delivery_mode TEXT NOT NULL DEFAULT 'none',
      delivery_target TEXT,
      plugin_id TEXT,
      plugin_chat_id TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      delete_after_run INTEGER NOT NULL DEFAULT 0,
      max_iterations INTEGER NOT NULL DEFAULT 10,
      last_fired_at INTEGER,
      fire_count INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `);
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_cron_jobs_user_updated ON cron_jobs(user_id, updated_at DESC)',
  );
  // 由 Bot schedule 触发器创建的 cron 任务指向所属 Bot（cron 执行会话据此归属到 Bot Home）。
  // 老库没有该列，用 ensureColumn 增量补列，不重建表。
  ensureColumn('cron_jobs', 'bot_id', 'TEXT');
  // 执行历史：fireJob 在开始与结束各 upsert 一次（running → completed/failed）；
  // 进程重启会把残留的 running 行标记为 failed（中断）。
  db.exec(`
    CREATE TABLE IF NOT EXISTS cron_job_executions (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      started_at INTEGER NOT NULL,
      finished_at INTEGER,
      status TEXT NOT NULL,
      error TEXT,
      session_id TEXT
    )
  `);
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_cron_job_executions_job ON cron_job_executions(job_id, started_at DESC)',
  );

  // ─── Phase B: Session 状态机 + Handoff 协议（260515-team-phase-b） ───
  // T-01: sessions 表扩展五个字段。注意 `team_parent_session_id` 故意区别于
  // 已有的 `parent_id`（后者是 V2 message-tree 父子，由 message-v2-projectors
  // / tool-sandbox 维护，与团队 layering 无关）。
  ensureColumn('sessions', 'team_parent_session_id', 'TEXT DEFAULT NULL');
  ensureColumn('sessions', 'role_layer', 'TEXT DEFAULT NULL');
  // handoff_state：null（非 handoff session）| 'pending' | 'claimed' | 'running' |
  // 'completed' | 'failed' | 'cancelled' | 'paused'
  ensureColumn('sessions', 'handoff_state', 'TEXT DEFAULT NULL');
  // intent_state：JSON 文本，存当前层级对意图的理解（Phase C 真正用，B 阶段先占位）
  ensureColumn('sessions', 'intent_state', 'TEXT DEFAULT NULL');
  // L1.8 D18：结构深度 + 执行深度（用于前端 session 树可视化 + 深度限制）
  ensureColumn('sessions', 'structural_depth', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('sessions', 'execution_depth', 'INTEGER NOT NULL DEFAULT 0');
  // D42：团队级 pause/resume 元数据。与 state_status 分离，避免覆盖交互等待中的 paused 语义。
  ensureColumn('sessions', 'paused', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('sessions', 'paused_at', 'TEXT DEFAULT NULL');
  ensureColumn('sessions', 'paused_by_user_id', 'TEXT DEFAULT NULL');
  ensureColumn('sessions', 'pause_reason', 'TEXT DEFAULT NULL');
  // last_heartbeat：T-04/T-06 崩溃恢复用；ISO 'YYYY-MM-DD HH:MM:SS' UTC
  ensureColumn('sessions', 'last_heartbeat', 'TEXT DEFAULT NULL');
  // 最近一次失败的摘要与时间。刻意与 `state_status` 分离：`state_status` 会被
  // 失败路径写回 'idle'（排队语义），无法表达「这一轮炸过」；`last_error` 让
  // 排查时能直接区分空闲会话与「上一轮失败」的会话，且让
  // `findReusableChannelSession` 有依据把失败会话排除出复用候选。
  ensureColumn('sessions', 'last_error', 'TEXT DEFAULT NULL');
  ensureColumn('sessions', 'last_error_at', 'TEXT DEFAULT NULL');
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_sessions_team_parent ON sessions(team_parent_session_id) WHERE team_parent_session_id IS NOT NULL',
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_sessions_handoff_state ON sessions(handoff_state) WHERE handoff_state IS NOT NULL',
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_sessions_role_layer ON sessions(role_layer) WHERE role_layer IS NOT NULL',
  );
  db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_paused ON sessions(paused) WHERE paused = 1');
  // 会话列表（`WHERE user_id = ? ORDER BY updated_at DESC LIMIT/OFFSET`，侧边栏与
  // `/sessions` 路由）此前无索引可用：会话多时是全表扫描 + 临时排序（同步 SQLite，
  // 阻塞事件循环）。复合索引让排序走索引顺序扫描，免去排序步骤。
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_sessions_user_updated ON sessions(user_id, updated_at DESC)',
  );

  // ─── 会话列表版本号（供 `/sessions` 的 ETag / 304 条件请求使用）──────────────
  //
  // 为什么需要它：侧栏以 `limit=100` 每 30s 轮询 `/sessions`，而该端点对每一行都要做
  // 运行时对账（同步 SQLite）。绝大多数轮询的结果与上一次完全相同，却没有办法告诉
  // 客户端「别拉了」。
  //
  // 为什么用触发器而不是 `MAX(updated_at)`：`updated_at` 是**秒级**的
  // （`datetime('now')`）。同一秒内对同一条会话做两次修改时 `MAX(updated_at)` 不变，
  // 基于它的 ETag 会永久漏掉第二次修改（典型：一轮里 running → paused 连续切换）。
  // 触发器维护的是**单调递增计数**，任何 `INSERT` / `UPDATE` / `DELETE` 都精确加一，
  // 不受时间精度影响。
  //
  // 为什么不改写入路径：触发器是 SQLite 内建机制，所有既有写路径（stream 的状态回写、
  // reconcile 批量对账、title/metadata 更新、删除）自动覆盖，无需逐点接入——逐点接入
  // 必然会漏，而漏掉的那条路径就是「列表永远拿不到 304 或永远拿到过期的 304」。
  //
  // 成本：每次 `sessions` 写入多一条同事务内的 `UPDATE`（主键点更新）。而空闲期
  // **没有任何写入**（reconcile 只在状态真的变化时才写），因此 304 命中率极高。
  //
  // 有意不覆盖的部分：响应里的 `fileChangesSummary` 来自 `session_file_diffs` /
  // `session_snapshots`。回合进行中这两个表会持续新增，但此时前端主要靠 SSE 更新，
  // 且回合收尾必然回写 `sessions.state_status`（触发 revision 递增），列表会在那一刻
  // 收敛。把 diff 表也纳入会让「会话在跑」期间几乎每次轮询都命中不了 304，得不偿失。
  db.exec(`
    CREATE TABLE IF NOT EXISTS gateway_revisions (
      name TEXT PRIMARY KEY,
      revision INTEGER NOT NULL DEFAULT 0
    )
  `);
  db.exec(`INSERT OR IGNORE INTO gateway_revisions (name, revision) VALUES ('sessions', 0)`);
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS trg_sessions_revision_insert
    AFTER INSERT ON sessions
    BEGIN
      UPDATE gateway_revisions SET revision = revision + 1 WHERE name = 'sessions';
    END
  `);
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS trg_sessions_revision_update
    AFTER UPDATE ON sessions
    BEGIN
      UPDATE gateway_revisions SET revision = revision + 1 WHERE name = 'sessions';
    END
  `);
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS trg_sessions_revision_delete
    AFTER DELETE ON sessions
    BEGIN
      UPDATE gateway_revisions SET revision = revision + 1 WHERE name = 'sessions';
    END
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS team_role_session_instances (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      root_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      parent_session_id TEXT NOT NULL DEFAULT '',
      role_layer TEXT NOT NULL,
      persona_key TEXT NOT NULL DEFAULT '',
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      display_name TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      -- 同一 personaKey 允许多个并发实例（角色固定、数量由任务自动下发决定）：
      -- 唯一键是 session_id，不再按 (user, root, parent, layer, persona_key) 唯一。
      UNIQUE(session_id)
    )
  `);
  migrateTeamRoleSessionInstancesTable();
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_team_role_session_instances_root ON team_role_session_instances(user_id, root_session_id, parent_session_id)',
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_team_role_session_instances_session ON team_role_session_instances(session_id)',
  );

  // T-02: handoff_records —— b→c→d→e/f/g 派发协议的核心表
  // 状态机：pending → claimed → running → (completed | failed | cancelled)
  //         任何状态 → cancelled（用户主动 cancel）
  //         claimed/running → pending（崩溃恢复重试）
  db.exec(`
    CREATE TABLE IF NOT EXISTS handoff_records (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      from_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      from_role_layer TEXT NOT NULL,
      to_role_layer TEXT NOT NULL,
      to_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
      payload_json TEXT NOT NULL DEFAULT '{}',
      available_at_ms INTEGER DEFAULT NULL,
      state TEXT NOT NULL DEFAULT 'pending',
      claim_token TEXT,
      claimed_at TEXT,
      started_at TEXT,
      completed_at TEXT,
      failure_reason TEXT,
      retry_count INTEGER NOT NULL DEFAULT 0,
      escalation_round INTEGER NOT NULL DEFAULT 0,
      cancel_requested INTEGER NOT NULL DEFAULT 0,
      paused INTEGER NOT NULL DEFAULT 0,
      crash_retry_count INTEGER NOT NULL DEFAULT 0,
      client_request_id TEXT DEFAULT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  ensureColumn('handoff_records', 'escalation_round', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('handoff_records', 'cancel_requested', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('handoff_records', 'paused', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('handoff_records', 'crash_retry_count', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('handoff_records', 'available_at_ms', 'INTEGER DEFAULT NULL');
  ensureColumn('handoff_records', 'failed_retry_count', 'INTEGER NOT NULL DEFAULT 0');
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_handoff_records_state ON handoff_records(state, created_at)',
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_handoff_records_pending_available ON handoff_records(state, paused, available_at_ms, created_at)',
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_handoff_records_from_session ON handoff_records(from_session_id, created_at DESC)',
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_handoff_records_to_session ON handoff_records(to_session_id) WHERE to_session_id IS NOT NULL',
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_handoff_records_user ON handoff_records(user_id, updated_at DESC)',
  );

  // ─── Phase C: c 层产物链 spec / plan / tasks（260515-team-phase-c） ───
  // T-01: artifacts 表扩展
  // phase：产物所属阶段（spec / plan / tasks / research / data-model）
  ensureColumn('artifacts', 'phase', 'TEXT DEFAULT NULL');
  // team_workspace_id：关联到 team_workspaces.id（可选，非团队产物为 null）
  ensureColumn('artifacts', 'team_workspace_id', 'TEXT DEFAULT NULL');
  // parent_artifact_id：产物链父子关系（plan 的 parent 是 spec，tasks 的 parent 是 plan）
  ensureColumn('artifacts', 'parent_artifact_id', 'TEXT DEFAULT NULL');
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_artifacts_phase ON artifacts(phase) WHERE phase IS NOT NULL',
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_artifacts_team_workspace ON artifacts(team_workspace_id) WHERE team_workspace_id IS NOT NULL',
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_artifacts_parent ON artifacts(parent_artifact_id) WHERE parent_artifact_id IS NOT NULL',
  );

  // T-04: handoff_records 扩展 result_json（c 完成后写入 plan/tasks 产物引用）
  ensureColumn('handoff_records', 'result_json', 'TEXT DEFAULT NULL');

  // ─── L1.3 §1.3 流式 handoff 协议三件套（260518 增量改造） ────────────────
  // 关联文档：docs/team-architecture-l1-3-streaming-handoff-spec.md §0.A.2
  //
  // 改造 1：session_inbound_messages —— 反向消息通道
  //   让上游（b）可以在不重启 c session 的前提下注入 clarification_answer /
  //   user_input / cancel_signal / pause_signal 等结构化消息。
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_inbound_messages (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      to_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      from_role_layer TEXT NOT NULL,
      message_type TEXT NOT NULL,
      payload_json TEXT NOT NULL DEFAULT '{}',
      state TEXT NOT NULL DEFAULT 'pending',
      client_idempotency_key TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      consumed_at TEXT,
      consumed_by_loop_iteration INTEGER,
      expires_at TEXT
    )
  `);
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_session_inbound_to_pending ON session_inbound_messages(to_session_id, state, created_at) WHERE state = 'pending'",
  );
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_session_inbound_cancel ON session_inbound_messages(to_session_id, message_type) WHERE message_type = 'cancel_signal' AND state = 'pending'",
  );
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_session_inbound_expires ON session_inbound_messages(expires_at) WHERE state = 'pending' AND expires_at IS NOT NULL",
  );
  ensureColumn('session_inbound_messages', 'lease_token', 'TEXT');
  ensureColumn('session_inbound_messages', 'lease_until_ms', 'INTEGER');
  ensureColumn('session_inbound_messages', 'attempt_count', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('session_inbound_messages', 'last_error', 'TEXT');
  db.exec('DROP INDEX IF EXISTS idx_session_inbound_idempotency');
  db.exec(
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_session_inbound_idempotency ON session_inbound_messages(user_id, to_session_id, client_idempotency_key) WHERE client_idempotency_key IS NOT NULL',
  );
  db.exec(`CREATE TABLE IF NOT EXISTS team_inbound_outbox (
    inbound_id TEXT PRIMARY KEY REFERENCES session_inbound_messages(id) ON DELETE CASCADE,
    request_id TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending',
    attempt_count INTEGER NOT NULL DEFAULT 0,
    available_at_ms INTEGER NOT NULL DEFAULT 0,
    lease_token TEXT,
    lease_until_ms INTEGER,
    last_error TEXT,
    outcome_json TEXT,
    confirmed_input_json TEXT,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_team_inbound_outbox_due ON team_inbound_outbox(state, available_at_ms, lease_until_ms)',
  );
  // `GET /team/runtime` 的 clarifications / notifications 两条查询（前端 20s +
  // 30s 两处轮询）：`WHERE user_id = ? AND message_type ... AND state IN
  // ('pending','consumed') AND (expires_at ...) AND to_session_id IN (...)`。
  // 上面 4 个索引没有一个能服务它——两个 partial index 的 WHERE 条件与查询不
  // 匹配（`state IN (...)` 推不出 `state = 'pending'`），`expires_at` 无等值，
  // 幂等索引是 partial 而查询未蕴含 `client_idempotency_key IS NOT NULL`
  // （SQLite 不允许用），因此此前每次都全表扫描。这条非 partial 索引按实际
  // WHERE 前缀排列，覆盖两条查询的等值/范围部分。
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_session_inbound_user_state_session ON session_inbound_messages(user_id, state, to_session_id, message_type)',
  );

  // 改造 2：sessions 子状态机字段
  ensureColumn('sessions', 'substate', 'TEXT DEFAULT NULL');
  ensureColumn('sessions', 'substate_updated_at', 'TEXT DEFAULT NULL');
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_sessions_substate ON sessions(substate) WHERE substate IS NOT NULL',
  );

  // 改造 4：handoff_records 补字段
  //   - idempotency_key：scheduler 入队幂等 key（与 client_idempotency_key 不同源）
  //   - paused_at / paused_by_user_id / pause_reason：D42 一键暂停信息
  ensureColumn('handoff_records', 'idempotency_key', 'TEXT DEFAULT NULL');
  ensureColumn('handoff_records', 'paused_at', 'TEXT DEFAULT NULL');
  ensureColumn('handoff_records', 'paused_by_user_id', 'TEXT DEFAULT NULL');
  ensureColumn('handoff_records', 'pause_reason', 'TEXT DEFAULT NULL');
  db.exec(
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_handoff_records_idempotency ON handoff_records(idempotency_key) WHERE idempotency_key IS NOT NULL',
  );

  // ─── Team schema 兜底：确保关键表/列存在 ────────────────────────────
  // 如果 migrate() 中间某步抛异常（如旧表 schema 冲突、磁盘错误），后续的
  // ensureColumn / CREATE TABLE 不会执行。Team Phase B 的 handoff_records
  // 表和 sessions 上的 role_layer / team_parent_session_id 列是 recovery
  // API 和 handoff 流程的硬依赖——缺失会导致所有 team 功能静默失败。
  // 这里用独立容错块再跑一次，确保即使前面的步骤出错，这些关键 schema
  // 也一定被创建。
  ensureTeamSchemaSafe();

  // Phase 0（team turn rollback）：团队 S3 表补回合维度 + 既有缺陷修复。
  // 必须在 ensureTeamSchemaSafe() 之后：team_converge_results 由后者兜底创建。
  migrateTeamTurnDimension();

  db.exec(`
    CREATE TABLE IF NOT EXISTS qq_wakeup_windows (
      plugin_id TEXT NOT NULL,
      open_id TEXT NOT NULL,
      period_key TEXT NOT NULL,
      source_message_id TEXT,
      source_timestamp INTEGER NOT NULL,
      sent_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (plugin_id, open_id, period_key)
    )
  `);
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_qq_wakeup_windows_open_id ON qq_wakeup_windows(plugin_id, open_id, sent_at DESC)',
  );

  // ─── 会话扩展（Skill / MCP）会话级隔离（261031） ───
  // 历史语义是「安装归用户、选择归会话」：`installed_skills` 是用户级真相源，
  // `chat_session_skill_overrides` 只做选择覆盖；MCP 更是完全没有会话维度，
  // `getConfiguredMcpServersForSession` 直接读 owner 的 `user_settings`。
  // 于是「在消息渠道里装一个 skill/MCP」必然影响该用户的其他会话。
  //
  // 这四张表把「安装/配置」本身下沉到会话：会话自己持有技能快照（含内容摘要）
  // 与 MCP 配置，互不继承、互不覆盖；`revision` 供并发 CAS 使用。
  // 另加一张审批人清单与一张操作提案表——审批与写入是两个阶段，必须可恢复、
  // 可审计、单次消费（详见 session-extension-operation-store.ts）。
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_extension_settings (
      session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      policy_version INTEGER NOT NULL DEFAULT 1,
      inheritance_mode TEXT NOT NULL DEFAULT 'inherit',
      revision INTEGER NOT NULL DEFAULT 1,
      updated_at INTEGER NOT NULL
    )
  `);
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_session_extension_settings_user ON session_extension_settings(user_id)',
  );

  db.exec(`
    CREATE TABLE IF NOT EXISTS session_skill_installations (
      resource_ref TEXT NOT NULL,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      skill_id TEXT NOT NULL,
      source_id TEXT NOT NULL,
      version TEXT,
      manifest_json TEXT NOT NULL,
      content_digest TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      pinned INTEGER NOT NULL DEFAULT 0,
      revision INTEGER NOT NULL DEFAULT 1,
      installed_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (session_id, resource_ref)
    )
  `);
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_session_skill_installations_skill ON session_skill_installations(session_id, skill_id)',
  );

  db.exec(`
    CREATE TABLE IF NOT EXISTS session_mcp_servers (
      resource_ref TEXT NOT NULL,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      display_id TEXT NOT NULL,
      config_json TEXT NOT NULL,
      secret_ref TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      disabled_tools_json TEXT NOT NULL DEFAULT '[]',
      revision INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (session_id, resource_ref)
    )
  `);
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_session_mcp_servers_display ON session_mcp_servers(session_id, display_id)',
  );

  // 审批人清单：审批者必须是 owner 的独立管理员（owner 自己隐式满足）。
  // 渠道运营者与渠道 owner 未必是同一个网关用户，故需要显式配置。
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_extension_admins (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      admin_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, admin_user_id)
    )
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS session_extension_operations (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      action TEXT NOT NULL,
      resource_ref TEXT,
      payload_json TEXT NOT NULL,
      config_digest TEXT,
      expected_revision INTEGER,
      channel_id TEXT,
      chat_id TEXT,
      requester_actor_id TEXT,
      nonce TEXT NOT NULL,
      idempotency_key TEXT,
      status TEXT NOT NULL,
      approver_user_id TEXT,
      decision_at INTEGER,
      applied_at INTEGER,
      expires_at INTEGER NOT NULL,
      error_code TEXT,
      error_message TEXT,
      result_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `);
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_session_extension_operations_session ON session_extension_operations(session_id, created_at DESC)',
  );
  // 幂等键去重：渠道平台会重发消息，重复提案必须复用同一条记录。
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_session_extension_operations_idem ON session_extension_operations(session_id, idempotency_key)',
  );
  // 全局过期收敛（启动 / 后台扫描）走 status + expires_at。
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_session_extension_operations_status ON session_extension_operations(status, expires_at)',
  );

  // 渠道结果回推的**持久化投递**（261101）。
  //
  // 确认页在 Web 端，结果却要说回渠道：此前是 fire-and-forget，网关重启、
  // 渠道服务未起、平台 API 抖动都会让「那次确认到底生效没有」永远没有回音。
  // 这里把回执落库后由后台派发器重试（见 session-extension-delivery-dispatcher）。
  //
  // `operation_id` 作主键即是**按操作去重**：同一操作只回推一次，重试不会重复安装。
  // FK 指向操作表并级联：会话被删 → 操作被删 → 未发出的回执一并消失（不给已删会话发消息）。
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_extension_deliveries (
      operation_id TEXT PRIMARY KEY REFERENCES session_extension_operations(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL,
      state TEXT NOT NULL,
      attempt_count INTEGER NOT NULL DEFAULT 0,
      available_at_ms INTEGER NOT NULL,
      lease_token TEXT,
      lease_until_ms INTEGER,
      last_error TEXT,
      text TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `);
  // 到期扫描：state + 可投递时间 + 租约到期（与 team inbound outbox 同形）。
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_session_extension_deliveries_due ON session_extension_deliveries(state, available_at_ms, lease_until_ms)',
  );

  // 会话级凭据（261101）：`secretRef` 指向这里的**密文**。
  //
  // 为什么单独一张表而不是塞进 `session_mcp_servers.config_json`：配置要走提案 →
  // 审批 → 执行三阶段并落 `payload_json` 审计，明文密钥一旦进那条链就再也擦不干净。
  // 凭据由 owner 在会话扩展面板单独录入，配置里只留 `secretRef` 引用。
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_extension_secrets (
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      value_cipher TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (session_id, name)
    )
  `);

  // ─── App meta：跨版本状态戳 ───
  // 卸载桌面端但「保留用户数据」时，旧的 sqlite 仍在新版本启动时被复用。
  // 这里建立一张轻量的 key/value meta 表，为后续「按版本号触发兼容修补」
  // 提供锚点；同时在每次 migrate 完成后落入「当前版本号」，记录上一次
  // 启动时的版本（previous_app_version），供观测/日志使用。
  ensureAppMetaTable();
  stampCurrentAppVersion();
}

/**
 * Team schema 兜底：独立容错地确保 Team 相关的关键表和列存在。
 *
 * 每个步骤独立 try-catch，单个失败不影响其他步骤。日志以 warn 级别
 * 输出，不中断 migrate() 主流程。这保证了即使旧数据库 schema 与
 * migrate() 中间步骤不兼容，Team 功能所需的最小 schema 也会被补上。
 */
function ensureTeamSchemaSafe(): void {
  const safe = (label: string, fn: () => void): void => {
    try {
      fn();
    } catch (err) {
      logGatewayWarn(
        `[migrate] ensureTeamSchemaSafe · ${label} 失败：` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  // sessions 表 Team 相关列
  safe('sessions.team_parent_session_id', () =>
    ensureColumn('sessions', 'team_parent_session_id', 'TEXT DEFAULT NULL'),
  );
  safe('sessions.role_layer', () => ensureColumn('sessions', 'role_layer', 'TEXT DEFAULT NULL'));
  safe('sessions.handoff_state', () =>
    ensureColumn('sessions', 'handoff_state', 'TEXT DEFAULT NULL'),
  );
  safe('sessions.intent_state', () =>
    ensureColumn('sessions', 'intent_state', 'TEXT DEFAULT NULL'),
  );
  safe('sessions.structural_depth', () =>
    ensureColumn('sessions', 'structural_depth', 'INTEGER NOT NULL DEFAULT 0'),
  );
  safe('sessions.execution_depth', () =>
    ensureColumn('sessions', 'execution_depth', 'INTEGER NOT NULL DEFAULT 0'),
  );
  safe('sessions.substate', () => ensureColumn('sessions', 'substate', 'TEXT DEFAULT NULL'));
  safe('sessions.substate_updated_at', () =>
    ensureColumn('sessions', 'substate_updated_at', 'TEXT DEFAULT NULL'),
  );
  safe('sessions.paused', () => ensureColumn('sessions', 'paused', 'INTEGER NOT NULL DEFAULT 0'));
  safe('sessions.paused_at', () => ensureColumn('sessions', 'paused_at', 'TEXT DEFAULT NULL'));
  safe('sessions.paused_by_user_id', () =>
    ensureColumn('sessions', 'paused_by_user_id', 'TEXT DEFAULT NULL'),
  );
  safe('sessions.pause_reason', () =>
    ensureColumn('sessions', 'pause_reason', 'TEXT DEFAULT NULL'),
  );
  safe('sessions.last_heartbeat', () =>
    ensureColumn('sessions', 'last_heartbeat', 'TEXT DEFAULT NULL'),
  );

  // handoff_records 表
  safe('handoff_records', () =>
    db.exec(`
      CREATE TABLE IF NOT EXISTS handoff_records (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        from_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        from_role_layer TEXT NOT NULL,
        to_role_layer TEXT NOT NULL,
        to_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
        payload_json TEXT NOT NULL DEFAULT '{}',
        available_at_ms INTEGER DEFAULT NULL,
        state TEXT NOT NULL DEFAULT 'pending',
        claim_token TEXT,
        claimed_at TEXT,
        started_at TEXT,
        completed_at TEXT,
        failure_reason TEXT,
        retry_count INTEGER NOT NULL DEFAULT 0,
        escalation_round INTEGER NOT NULL DEFAULT 0,
        cancel_requested INTEGER NOT NULL DEFAULT 0,
        paused INTEGER NOT NULL DEFAULT 0,
        crash_retry_count INTEGER NOT NULL DEFAULT 0,
        idempotency_key TEXT DEFAULT NULL,
        paused_at TEXT DEFAULT NULL,
        paused_by_user_id TEXT DEFAULT NULL,
        pause_reason TEXT DEFAULT NULL,
        client_request_id TEXT DEFAULT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `),
  );
  safe('handoff_records.escalation_round', () =>
    ensureColumn('handoff_records', 'escalation_round', 'INTEGER NOT NULL DEFAULT 0'),
  );
  safe('handoff_records.cancel_requested', () =>
    ensureColumn('handoff_records', 'cancel_requested', 'INTEGER NOT NULL DEFAULT 0'),
  );
  safe('handoff_records.paused', () =>
    ensureColumn('handoff_records', 'paused', 'INTEGER NOT NULL DEFAULT 0'),
  );
  safe('handoff_records.crash_retry_count', () =>
    ensureColumn('handoff_records', 'crash_retry_count', 'INTEGER NOT NULL DEFAULT 0'),
  );
  safe('handoff_records.available_at_ms', () =>
    ensureColumn('handoff_records', 'available_at_ms', 'INTEGER DEFAULT NULL'),
  );
  safe('handoff_records.failed_retry_count', () =>
    ensureColumn('handoff_records', 'failed_retry_count', 'INTEGER NOT NULL DEFAULT 0'),
  );
  safe('handoff_records.idempotency_key', () =>
    ensureColumn('handoff_records', 'idempotency_key', 'TEXT DEFAULT NULL'),
  );
  safe('handoff_records.paused_at', () =>
    ensureColumn('handoff_records', 'paused_at', 'TEXT DEFAULT NULL'),
  );
  safe('handoff_records.paused_by_user_id', () =>
    ensureColumn('handoff_records', 'paused_by_user_id', 'TEXT DEFAULT NULL'),
  );
  safe('handoff_records.pause_reason', () =>
    ensureColumn('handoff_records', 'pause_reason', 'TEXT DEFAULT NULL'),
  );
  safe('handoff_records.pending-available-index', () =>
    db.exec(
      'CREATE INDEX IF NOT EXISTS idx_handoff_records_pending_available ON handoff_records(state, paused, available_at_ms, created_at)',
    ),
  );

  // team_role_session_instances 表
  safe('team_role_session_instances', () =>
    db.exec(`
      CREATE TABLE IF NOT EXISTS team_role_session_instances (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        root_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        parent_session_id TEXT NOT NULL DEFAULT '',
        role_layer TEXT NOT NULL,
        persona_key TEXT NOT NULL DEFAULT '',
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        display_name TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(session_id)
      )
    `),
  );
  safe('team_role_session_instances.parent-scoped-unique', () =>
    migrateTeamRoleSessionInstancesTable(),
  );

  // session_inbound_messages 表
  safe('session_inbound_messages', () =>
    db.exec(`
      CREATE TABLE IF NOT EXISTS session_inbound_messages (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        to_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        from_role_layer TEXT NOT NULL,
        message_type TEXT NOT NULL,
        payload_json TEXT NOT NULL DEFAULT '{}',
        state TEXT NOT NULL DEFAULT 'pending',
        client_idempotency_key TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `),
  );

  // 关键索引
  safe('idx_sessions_team_parent', () =>
    db.exec(
      'CREATE INDEX IF NOT EXISTS idx_sessions_team_parent ON sessions(team_parent_session_id) WHERE team_parent_session_id IS NOT NULL',
    ),
  );
  safe('idx_sessions_role_layer', () =>
    db.exec(
      'CREATE INDEX IF NOT EXISTS idx_sessions_role_layer ON sessions(role_layer) WHERE role_layer IS NOT NULL',
    ),
  );
  safe('idx_sessions_handoff_state', () =>
    db.exec(
      'CREATE INDEX IF NOT EXISTS idx_sessions_handoff_state ON sessions(handoff_state) WHERE handoff_state IS NOT NULL',
    ),
  );
  safe('idx_sessions_substate', () =>
    db.exec(
      'CREATE INDEX IF NOT EXISTS idx_sessions_substate ON sessions(substate) WHERE substate IS NOT NULL',
    ),
  );
  safe('idx_handoff_records_state', () =>
    db.exec(
      'CREATE INDEX IF NOT EXISTS idx_handoff_records_state ON handoff_records(state, created_at)',
    ),
  );
  safe('idx_handoff_records_from_session', () =>
    db.exec(
      'CREATE INDEX IF NOT EXISTS idx_handoff_records_from_session ON handoff_records(from_session_id, created_at DESC)',
    ),
  );
  safe('idx_handoff_records_to_session', () =>
    db.exec(
      'CREATE INDEX IF NOT EXISTS idx_handoff_records_to_session ON handoff_records(to_session_id) WHERE to_session_id IS NOT NULL',
    ),
  );
  safe('idx_handoff_records_user', () =>
    db.exec(
      'CREATE INDEX IF NOT EXISTS idx_handoff_records_user ON handoff_records(user_id, updated_at DESC)',
    ),
  );
  safe('idx_handoff_records_idempotency', () =>
    db.exec(
      'CREATE UNIQUE INDEX IF NOT EXISTS idx_handoff_records_idempotency ON handoff_records(idempotency_key) WHERE idempotency_key IS NOT NULL',
    ),
  );
  safe('idx_team_role_session_instances_root', () =>
    db.exec(
      'CREATE INDEX IF NOT EXISTS idx_team_role_session_instances_root ON team_role_session_instances(user_id, root_session_id, parent_session_id)',
    ),
  );
  safe('idx_team_role_session_instances_session', () =>
    db.exec(
      'CREATE INDEX IF NOT EXISTS idx_team_role_session_instances_session ON team_role_session_instances(session_id)',
    ),
  );

  // Checkpoints v2 — handoff 重启恢复追踪表
  safe('handoff_checkpoints', () =>
    db.exec(`
      CREATE TABLE IF NOT EXISTS handoff_checkpoints (
        id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        metadata_json TEXT NOT NULL DEFAULT '{}'
      )
    `),
  );
  safe('idx_handoff_checkpoints_created', () =>
    db.exec(
      'CREATE INDEX IF NOT EXISTS idx_handoff_checkpoints_created ON handoff_checkpoints(created_at DESC)',
    ),
  );

  // /converge 一致性评估结果表
  safe('team_converge_results', () =>
    db.exec(`
      CREATE TABLE IF NOT EXISTS team_converge_results (
        id TEXT PRIMARY KEY,
        team_workspace_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        result_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `),
  );
  safe('idx_team_converge_results_workspace', () =>
    db.exec(
      'CREATE INDEX IF NOT EXISTS idx_team_converge_results_workspace ON team_converge_results(team_workspace_id, created_at DESC)',
    ),
  );
}

function ensureAppMetaTable(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS app_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
}

/** Whether a plugin is enabled (1, default) or disabled (0) by the user. */
function ensurePluginStateTable(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS plugin_state (
      plugin_id TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
}

/**
 * Plugin storage (v2 plugin platform).
 *
 * Scoped by `plugin_id` (not `user_id`): plugins are loaded per gateway
 * process and mirror opencode's plugin-scoped KV. The `plugin:<id>:`
 * namespace is expressed by the `plugin_id` column, so keys stay short.
 */
/** Plugin market sources: GitHub repos aggregated by the plugin market. */
function ensurePluginSourcesTable(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS plugin_sources (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      repo TEXT NOT NULL,
      ref TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
}

function ensurePluginStorageTable(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS plugin_storage (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      plugin_id TEXT NOT NULL,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(plugin_id, key)
    )
  `);
  db.exec('CREATE INDEX IF NOT EXISTS idx_plugin_storage_plugin ON plugin_storage(plugin_id, key)');
}

/** 读取 app_meta 中的某个 key；表/行不存在时返回 undefined。 */
export function getAppMetaValue(key: string): string | undefined {
  try {
    const row = db.prepare('SELECT value FROM app_meta WHERE key = ? LIMIT 1').get(key) as
      { value: string } | undefined;
    return row?.value;
  } catch {
    return undefined;
  }
}

export function setAppMetaValue(key: string, value: string): void {
  db.prepare(
    `INSERT INTO app_meta (key, value, updated_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
  ).run(key, value);
}

/**
 * Backfill user-scoped permanent grants from legacy session-owned permanent
 * rows. Idempotent via an `app_meta` marker; safe to re-run.
 *
 * Mirrors what the reply route persists: the recorded `always_json` patterns
 * when present, otherwise the original request scope — never a silent `*`.
 */
export function migratePermanentPermissionGrants(): void {
  if (getAppMetaValue('permission_grants_backfill_v1') === '1') {
    return;
  }
  const rows = sqliteAll<{
    user_id: string;
    tool_name: string;
    scope: string;
    always_json: string | null;
  }>(
    `SELECT s.user_id AS user_id, pr.tool_name AS tool_name, pr.scope AS scope, pr.always_json AS always_json
       FROM permission_requests pr
       JOIN sessions s ON s.id = pr.session_id
      WHERE pr.decision = 'permanent' AND pr.status = 'approved'`,
  );
  sqliteTransaction(() => {
    for (const row of rows) {
      const patterns = parsePermissionAlwaysPatterns(row.always_json);
      const effective = patterns.length > 0 ? patterns : [row.scope];
      for (const pattern of effective) {
        sqliteRun(
          `INSERT OR IGNORE INTO permission_grants (id, user_id, tool_name, scope)
           VALUES (?, ?, ?, ?)`,
          [randomUUID(), row.user_id, row.tool_name, pattern],
        );
      }
    }
    setAppMetaValue('permission_grants_backfill_v1', '1');
  });
}

function parsePermissionAlwaysPatterns(value: string | null): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string' && item.length > 0);
  } catch {
    return [];
  }
}

const APP_META_KEY_APP_VERSION = 'app_version';
const APP_META_KEY_PREVIOUS_APP_VERSION = 'previous_app_version';
const APP_META_KEY_FIRST_SEEN_VERSION = 'first_seen_app_version';

export interface AppVersionStamp {
  /** 本次启动写入的当前版本号。 */
  currentVersion: string;
  /** 上一次启动写入的版本号；首次启动 / 旧库无戳时为 null。 */
  previousVersion: string | null;
  /** 库里第一次见到的版本号（用于排查老用户最初安装版本）。 */
  firstSeenVersion: string;
  /** 与上次版本不一致 → upgrade（也包含 downgrade）。 */
  upgraded: boolean;
}

/**
 * 把当前进程的 app version 写入 `app_meta`，并返回对比结果。
 * 调用方可以根据 `upgraded` 决定是否打日志或触发未来的兼容修补。
 */
export function stampCurrentAppVersion(): AppVersionStamp {
  const currentVersion = loadAppVersion();
  const previousRaw = getAppMetaValue(APP_META_KEY_APP_VERSION);
  const previousVersion = previousRaw && previousRaw.length > 0 ? previousRaw : null;
  const firstSeenStored = getAppMetaValue(APP_META_KEY_FIRST_SEEN_VERSION);

  if (previousVersion && previousVersion !== currentVersion) {
    setAppMetaValue(APP_META_KEY_PREVIOUS_APP_VERSION, previousVersion);
    // 升级/降级日志走 stdout，避免 pull `WorkflowLogger` 造成循环依赖。
    // 该日志在 gateway 启动时输出一行，便于排查「卸载未清数据 → 升级后行为异常」类问题。
    console.log(
      `[app-version] gateway boot detected version change: ${previousVersion} -> ${currentVersion}`,
    );
  }

  setAppMetaValue(APP_META_KEY_APP_VERSION, currentVersion);
  if (!firstSeenStored) {
    setAppMetaValue(APP_META_KEY_FIRST_SEEN_VERSION, currentVersion);
  }

  return {
    currentVersion,
    previousVersion,
    firstSeenVersion: firstSeenStored ?? currentVersion,
    upgraded: previousVersion !== null && previousVersion !== currentVersion,
  };
}

function ensureColumn(table: string, column: string, definition: string): void {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  const exists = rows.some((row) => row.name === column);
  if (!exists) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

/**
 * 两步验证（TOTP）的表结构。
 *
 * 全部走 `ensureColumn` 增列，**不重建 `users` 表**：那是唯一承载登录凭据的表，
 * 本仓历史上已有多次「重建表 + `IF NOT EXISTS` 幂等重入」把数据搬丢的事故，
 * 这里没有理由再冒一次同样的风险。
 *
 * `login_challenges.expires_at` 刻意用 **epoch 秒 INTEGER** 而不是 TEXT：
 * `refresh_tokens` 用 ISO 文本配合 `expires_at > datetime('now')` 做字符串比较，
 * 而 ISO 里的 `T`（0x54）恒大于 SQLite `datetime()` 的空格（0x20），于是同一
 * 自然日内「已过期」永远判不出来 —— 有效期被悄悄四舍五入成「天」。对 7 天有效
 * 的 refresh token 只是精度损失，对寿命只有 5 分钟的登录挑战则是**过期令牌仍然
 * 可用**，直接变成安全缺陷。数字比较不留这个坑。
 */
function migrateTwoFactorAuth(): void {
  ensureColumn('users', 'totp_secret', 'TEXT');
  ensureColumn('users', 'totp_enabled', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('users', 'totp_confirmed_at', 'TEXT');
  ensureColumn('users', 'totp_last_used_step', 'INTEGER');
  ensureColumn('users', 'totp_recovery_codes', 'TEXT');
  // 远程访问强制两步验证。默认 **1**：本仓最常见的部署形态是 Docker 托管前端
  // 并由内网 IP 访问，此时单密码就是唯一防线。默认开启意味着升级后第一次远程
  // 登录会被引导去绑定（见 auth.ts 的 `twoFactorSetupRequired` 分支）——那是
  // 策略意图，不是把用户挡在门外：绑定流程就在登录页内完成。
  ensureColumn('users', 'require_totp_for_remote', 'INTEGER NOT NULL DEFAULT 1');

  db.exec(`
    CREATE TABLE IF NOT EXISTS login_challenges (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      purpose TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_login_challenges_user
      ON login_challenges(user_id, purpose);
    CREATE INDEX IF NOT EXISTS idx_login_challenges_expires
      ON login_challenges(expires_at);
  `);
}

interface MemoryGovernanceBackfillRow {
  id: string;
  user_id: string;
  scope_type: string;
  scope_id: string;
  team_workspace_id: string | null;
  workspace_root: string | null;
  change_seq: number;
  confirmation_kind: string | null;
  source_detail: string | null;
}

/**
 * 工作区作用域 id 归一化（与 `@openAwork/agent-core` 的 `normalizeWorkspaceScopeId` 同规）。
 *
 * infra 层不 import agent-core：这里只做纯粹的字符串规范化，重复 3 行比在 DB 引导
 * 阶段拉入整个 agent-core 运行时更划算。
 */
function normalizeMemoryScopeWorkspaceId(workspaceRoot: string): string {
  const unified = workspaceRoot
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/{2,}/g, '/');
  if (unified === '/' || /^[A-Za-z]:\/$/.test(unified)) {
    return unified;
  }
  return unified.replace(/\/+$/, '');
}

/**
 * 261101-记忆确认写入与周期整理 —— 作用域与治理表迁移。
 *
 * 关键顺序约束：**先回填 scope 再建唯一索引**。老库所有行 scope_id 都是空串，若先建
 * `(user_id, scope_type, scope_id, type, key)` 唯一索引，同 type+key 的多行会全部塌到
 * `'user' + ''` 上直接撞索引，迁移整条失败。
 *
 * 历史数据只做「标出来」不做「编造」：确认来源为空的存量行标记 `source_detail='legacy'`，
 * 不伪造成人工确认或提议确认；来源不明的记忆一律保持 `user` 作用域，绝不推断成某个群。
 */
function migrateMemoryGovernance(): void {
  ensureColumn('memories', 'scope_type', "TEXT NOT NULL DEFAULT 'user'");
  ensureColumn('memories', 'scope_id', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('memories', 'lifecycle', "TEXT NOT NULL DEFAULT 'active'");
  ensureColumn('memories', 'revision', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn('memories', 'confirmation_kind', 'TEXT DEFAULT NULL');
  ensureColumn('memories', 'confirmed_at', 'TEXT DEFAULT NULL');
  ensureColumn('memories', 'change_seq', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('memories', 'valid_until', 'TEXT DEFAULT NULL');
  ensureColumn('memories', 'superseded_by', 'TEXT DEFAULT NULL');
  ensureColumn('memories', 'source_detail', 'TEXT DEFAULT NULL');

  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_change_counter (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      value INTEGER NOT NULL DEFAULT 0
    )
  `);
  db.exec('INSERT OR IGNORE INTO memory_change_counter (id, value) VALUES (1, 0)');

  // ── 回填作用域与变更水位（幂等：重跑只会是 no-op） ──
  sqliteTransaction(() => {
    const rows = db
      .prepare(
        `SELECT id, user_id, scope_type, scope_id, team_workspace_id, workspace_root,
                change_seq, confirmation_kind, source_detail
         FROM memories`,
      )
      .all() as MemoryGovernanceBackfillRow[];
    const counterRow = db.prepare('SELECT value FROM memory_change_counter WHERE id = 1').get() as
      { value: number } | undefined;
    let seq = counterRow?.value ?? 0;
    const update = db.prepare(
      `UPDATE memories
       SET scope_type = ?, scope_id = ?, change_seq = ?, source_detail = ?
       WHERE id = ?`,
    );

    for (const row of rows) {
      let scopeType = row.scope_type;
      let scopeId = row.scope_id;
      if (!scopeId) {
        const teamWorkspaceId =
          typeof row.team_workspace_id === 'string' ? row.team_workspace_id.trim() : '';
        const workspaceRoot =
          typeof row.workspace_root === 'string' ? row.workspace_root.trim() : '';
        if (teamWorkspaceId) {
          scopeType = 'team';
          scopeId = teamWorkspaceId;
        } else if (workspaceRoot) {
          scopeType = 'workspace';
          scopeId = normalizeMemoryScopeWorkspaceId(workspaceRoot);
        } else {
          scopeType = 'user';
          scopeId = row.user_id;
        }
      }

      let changeSeq = row.change_seq;
      if (!changeSeq) {
        seq += 1;
        changeSeq = seq;
      }

      const sourceDetail = row.source_detail ?? (row.confirmation_kind ? null : 'legacy');
      update.run(scopeType, scopeId, changeSeq, sourceDetail, row.id);
    }

    db.prepare('UPDATE memory_change_counter SET value = ? WHERE id = 1').run(seq);
  });

  // 旧唯一索引（只按 user+type+key）与新的作用域化唯一索引语义冲突，必须先换掉。
  db.exec('DROP INDEX IF EXISTS idx_memories_user_type_key');
  db.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_memories_scope_type_key
     ON memories(user_id, scope_type, scope_id, type, key)
     WHERE enabled = 1 AND lifecycle = 'active'`,
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_memories_user_scope ON memories(user_id, scope_type, scope_id, lifecycle)',
  );
  db.exec('CREATE INDEX IF NOT EXISTS idx_memories_change_seq ON memories(change_seq)');

  // ── 提议（待确认）──
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_proposals (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      action TEXT NOT NULL,
      scope_type TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      target_memory_id TEXT DEFAULT NULL,
      expected_revision INTEGER DEFAULT NULL,
      payload_json TEXT NOT NULL,
      payload_digest TEXT NOT NULL,
      reason TEXT DEFAULT NULL,
      origin TEXT NOT NULL,
      confidence REAL DEFAULT NULL,
      source_json TEXT DEFAULT NULL,
      source_session_id TEXT DEFAULT NULL,
      dedupe_key TEXT DEFAULT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      multi_item INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      decided_at TEXT DEFAULT NULL,
      decided_by TEXT DEFAULT NULL,
      decision_note TEXT DEFAULT NULL,
      result_memory_id TEXT DEFAULT NULL,
      revision INTEGER NOT NULL DEFAULT 1,
      notified_at TEXT DEFAULT NULL
    )
  `);
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_memory_proposals_user_status ON memory_proposals(user_id, status, created_at)',
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_memory_proposals_scope ON memory_proposals(user_id, scope_type, scope_id, status)',
  );
  db.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_proposals_pending_dedupe
     ON memory_proposals(user_id, dedupe_key)
     WHERE dedupe_key IS NOT NULL AND status = 'pending'`,
  );
  // 提议的**来源会话**：chat 页面要按「这次对话触发的提议」就地弹确认卡，而
  // scope（user / workspace）粒度太粗——同一用户其它会话产生的待确认会被一起
  // 拉进来，用户看到的是「我没在这个对话里说过这个」。默认 NULL：历史行与
  // 非会话来源（渠道、维护任务、团队初始化）保持缺席，内联卡只取有值且等于
  // 当前会话的行。
  ensureColumn('memory_proposals', 'source_session_id', 'TEXT DEFAULT NULL');
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_memory_proposals_source_session ON memory_proposals(user_id, source_session_id, status)',
  );

  // ── 「保留原状 / 已拒绝」抑制表：同内容不再重复询问 ──
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_review_decisions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      scope_type TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      decision TEXT NOT NULL,
      decided_by TEXT DEFAULT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  db.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_review_decisions_fingerprint
     ON memory_review_decisions(user_id, scope_type, scope_id, fingerprint)`,
  );

  // ── 版本历史（回滚依据）──
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_revisions (
      id TEXT PRIMARY KEY,
      memory_id TEXT NOT NULL,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL,
      operation TEXT NOT NULL,
      before_json TEXT DEFAULT NULL,
      after_json TEXT DEFAULT NULL,
      proposal_id TEXT DEFAULT NULL,
      actor_kind TEXT NOT NULL,
      actor_id TEXT DEFAULT NULL,
      created_at TEXT NOT NULL
    )
  `);
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_memory_revisions_memory ON memory_revisions(memory_id, revision)',
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_memory_revisions_user ON memory_revisions(user_id, created_at)',
  );

  // ── 周期整理任务（持久化 + 租约）──
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_jobs (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued',
      due_at TEXT NOT NULL,
      period_key TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      lease_owner TEXT DEFAULT NULL,
      lease_token TEXT DEFAULT NULL,
      lease_expires_at TEXT DEFAULT NULL,
      last_error TEXT DEFAULT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);
  db.exec('DROP INDEX IF EXISTS idx_memory_jobs_period');
  db.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_jobs_period_user
     ON memory_jobs(user_id, kind, scope_key, period_key)`,
  );
  db.exec('CREATE INDEX IF NOT EXISTS idx_memory_jobs_due ON memory_jobs(status, due_at)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_memory_jobs_user ON memory_jobs(user_id, kind)');

  // ── 每用户维护水位 ──
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_maintenance_state (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      change_watermark INTEGER NOT NULL DEFAULT 0,
      last_patrol_at TEXT DEFAULT NULL,
      last_semantic_at TEXT DEFAULT NULL,
      last_review_at TEXT DEFAULT NULL,
      updated_at TEXT NOT NULL
    )
  `);

  db.exec(`CREATE TABLE IF NOT EXISTS memory_scope_watermarks (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    scope_key TEXT NOT NULL,
    change_watermark INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(user_id, scope_key)
  )`);

  // ── 整理报告（汇总通知，不逐条追问）──
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_maintenance_reports (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      job_id TEXT NOT NULL,
      scope_type TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      summary_json TEXT NOT NULL,
      watermark INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      notified_at TEXT DEFAULT NULL
    )
  `);
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_memory_reports_user ON memory_maintenance_reports(user_id, created_at)',
  );

  // ── 渠道通知投递（幂等 outbox）──
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_deliveries (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      channel_instance_id TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      body_json TEXT NOT NULL,
      dedupe_key TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at TEXT NOT NULL,
      lease_owner TEXT DEFAULT NULL,
      lease_expires_at TEXT DEFAULT NULL,
      last_error TEXT DEFAULT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);
  db.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_deliveries_dedupe
     ON memory_deliveries(user_id, dedupe_key)`,
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_memory_deliveries_due ON memory_deliveries(status, next_attempt_at)',
  );

  // ── 入站消息来源（到达时冻结，供提议引用）──
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_message_provenance (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      channel_message_id TEXT NOT NULL,
      platform TEXT NOT NULL,
      channel_instance_id TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      chat_type TEXT NOT NULL,
      sender_id TEXT DEFAULT NULL,
      sender_name TEXT DEFAULT NULL,
      created_at TEXT NOT NULL
    )
  `);
  db.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_provenance_message
     ON memory_message_provenance(session_id, channel_message_id)`,
  );

  // ── 结构化规则（DB 权威；文件发布本期关闭）──
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_rule_entries (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      scope_type TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      name TEXT NOT NULL,
      body TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1,
      enabled INTEGER NOT NULL DEFAULT 1,
      confirmed_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);
  db.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_rule_entries_key
     ON memory_rule_entries(user_id, scope_type, scope_id, name)
     WHERE enabled = 1`,
  );
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_semantic_usage (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      day TEXT NOT NULL,
      calls INTEGER NOT NULL DEFAULT 0,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, day)
    );
    CREATE TABLE IF NOT EXISTS memory_semantic_scopes (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      scope_key TEXT NOT NULL,
      fingerprint TEXT DEFAULT NULL,
      lease_token TEXT DEFAULT NULL,
      lease_until TEXT DEFAULT NULL,
      PRIMARY KEY (user_id, scope_key)
    );
  `);
}

/**
 * 回填 `message_v2.role`（新增该列时的存量数据迁移）。
 *
 * 用 SQLite 的 `json_extract` 在 SQL 内取值，避免把每行 `data` 拉进 JS 再
 * `JSON.parse`；`json_valid(data) = 1` 保证手改/损坏行只被跳过而不是让整条
 * UPDATE 抛 "malformed JSON" —— 那会让每次启动都失败。`COALESCE(..., '')` 同样
 * 必需：`json_extract` 在 JSON 里没有 `$.role` 键时返回 NULL，直接写进 NOT NULL 列
 * 会让迁移失败；这类行保留 '' 并继续被读侧的 `tryMessageInfoFromRow` 跳过。
 *
 * `WHERE role = ''` 命中 `idx_message_v2_session_role_time` 的等值前缀，空库 /
 * 已迁移完成的库上是一次索引探测。
 */
export function backfillMessageRole(): void {
  sqliteRun(
    `UPDATE message_v2 SET role = COALESCE(json_extract(data, '$.role'), '')
      WHERE role = '' AND json_valid(data) = 1`,
  );
}

/** 每批物理删除的行数：单条 DELETE 清 4M 行会在一个事务里改写近 2.4 GiB 的页。 */
const GHOST_MESSAGE_PURGE_BATCH_SIZE = 20_000;
/** 每清理这么多行打一次进度日志，避免大库上长时间静默。 */
const GHOST_MESSAGE_PURGE_LOG_INTERVAL = 400_000;

/**
 * 一次性清理「幽灵消息行」——`message_v2.id IS NULL` 的行。
 *
 * 成因：`id` 是**非 INTEGER** 主键，SQLite 仍允许 NULL（唯一索引把多个 NULL 视为互不
 * 相同），而绑定层又把 `undefined` 归一成 NULL（见 `infra/sqlite-bind-params.ts`）。两者
 * 叠加后，任何「把从行 JSON 还原出来的 info 直接回投」的调用方（历史版本见
 * `updateSessionMessagesStatusByRequestScope`）每次调用都会插进一行**新**幽灵行：
 * `ON CONFLICT (id)` 永不命中，按 id 删除永不匹配，而读路径仍把它们当合法消息参与回合
 * 归因 —— 生产库上单个会话因此累计 228 万行 / 805 MiB，把 truncate、消息列表、状态流转
 * 全部拖到秒级（`message_v2` 单表 2.3 GiB，占整库一半）。
 *
 * 写入侧守卫已补上（见 `message-v2-projectors.ts`），这里负责清除存量：这些行读不到正文
 * （没有 part）、无法按 id 寻址、也不可能被任何回合归因，删除是安全且幂等的。
 *
 * 分批 + 逐批提交：默认 WAL 自动 checkpoint 会在每 1000 页（4 MiB）后截断 WAL，因此
 * 峰值开销被控制在一批之内，而不是一次性 2.4 GiB。用 `app_meta` 标记保证只跑一次——
 * 清空后每行都在走索引（`id IS NULL` 命中主键覆盖索引），但没必要每次启动都扫一遍。
 */
export function purgeUnidentifiableMessageRows(): void {
  const markerKey = 'message_v2_ghost_row_purge_v1';
  if (getAppMetaValue(markerKey) === 'done') {
    return;
  }

  const probe = sqliteGet<{ rowid: number }>(
    'SELECT rowid FROM message_v2 WHERE id IS NULL LIMIT 1',
  );
  if (!probe) {
    setAppMetaValue(markerKey, 'done');
    return;
  }

  console.info('[V2_MIGRATION] 开始清理无 id 的幽灵消息行（message_v2）…');
  const startedAt = Date.now();
  let removed = 0;
  for (;;) {
    const changes = sqliteRunWithChanges(
      `DELETE FROM message_v2
        WHERE rowid IN (SELECT rowid FROM message_v2 WHERE id IS NULL LIMIT ?)`,
      [GHOST_MESSAGE_PURGE_BATCH_SIZE],
    );
    removed += changes;
    if (changes === 0) break;
    if (removed % GHOST_MESSAGE_PURGE_LOG_INTERVAL < changes) {
      console.info(`[V2_MIGRATION] 幽灵消息行清理进度：已删除 ${removed} 行…`);
    }
  }

  console.info(
    `[V2_MIGRATION] 幽灵消息行清理完成：删除 ${removed} 行，耗时 ${Date.now() - startedAt}ms`,
  );
  setAppMetaValue(markerKey, 'done');
}

/**
 * 一次性清理：剥掉来源托管会话（渠道 / 定时任务）metadata 里的 `dialogueMode` 脏键。
 *
 * 成因：网页端此前用同一个 ChatPage 打开渠道会话，顶栏渲染出**可写**的「澄清 / 编程 /
 * 程序员」切换器 —— 而这两类会话从不写该字段（工具面由渠道 allowlist / permissions 或
 * 定时任务自身配置决定）。读取时的回退值因此被当成真值展示，任何一次 metadata 写入
 *（换模型、切权限档）都会把界面上的假模式顺手落库。该值一旦是 `clarify`，网关的澄清
 * 只读白名单（`clarify-mode-tool-policy`，不含任何渠道回复工具）就会把该会话在渠道侧
 * 的回复能力整套收敛掉 —— 表现为「渠道里再也回不了消息」。
 *
 * 写入侧已封堵：前端不再渲染该切换器且 `buildSessionMetadata` 省略该键，`PATCH
 * /sessions/:id` 对来源会话字段级拒写。这里负责清除存量。
 *
 * 用单条 UPDATE 完成（不做 JS 逐行回写，避免把 metadata_json 全量拉进内存）：
 * `json_valid` 让手改 / 损坏行安全跳过；`json_type` 只在键**存在**时非 NULL（缺失返回
 * NULL、JSON null 返回 'null'），因此 `"dialogueMode": null` 这类残留也会被清掉。
 * 与其它启动期修补一致地落 `app_meta` 标记：清扫后每次启动都不必再全表扫 `sessions`。
 */
export function purgeDialogueModeFromSourceSessions(): void {
  const markerKey = 'source_session_dialogue_mode_purge_v1';
  if (getAppMetaValue(markerKey) === 'done') {
    return;
  }

  const changes = sqliteRunWithChanges(
    `UPDATE sessions
        SET metadata_json = json_remove(metadata_json, '$.dialogueMode')
      WHERE metadata_json IS NOT NULL
        AND json_valid(metadata_json) = 1
        AND json_extract(metadata_json, '$.source') IN ('channel', 'cron')
        AND json_type(metadata_json, '$.dialogueMode') IS NOT NULL`,
  );

  if (changes > 0) {
    console.info(
      `[V2_MIGRATION] 已清除 ${changes} 条来源会话（渠道 / 定时任务）的 dialogueMode 脏键`,
    );
  }
  setAppMetaValue(markerKey, 'done');
}

/**
 * 回填 `message_v2.client_request_id`（新增该列时的存量数据迁移）。
 *
 * 与 `backfillMessageRole` 同款：用 `json_extract` 在 SQL 内取值，不把 `data` 拉进 JS；
 * `json_valid` 让手改 / 损坏行退化为 ''（而不是让整条 UPDATE 抛 malformed JSON —— 那会让
 * 每次启动都失败）。`WHERE client_request_id = ''` 命中新索引的等值前缀，空库 / 已回填完成的
 * 库上只是一次索引探测。
 */
export function backfillMessageClientRequestId(): void {
  sqliteRun(
    `UPDATE message_v2 SET client_request_id = COALESCE(json_extract(data, '$.clientRequestId'), '')
      WHERE client_request_id = '' AND json_valid(data) = 1`,
  );
}

export function backfillToolResultIndex(): void {
  const rows = sqliteAll<{ readonly data: string; readonly id: string }>(
    `SELECT id, data FROM part_v2
     WHERE tool_call_id IS NULL AND json_extract(data, '$.type') = 'tool'`,
  );
  sqliteTransaction(() => {
    for (const row of rows) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.data);
      } catch (error) {
        if (error instanceof SyntaxError) continue;
        throw error;
      }
      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        !('callID' in parsed) ||
        typeof parsed.callID !== 'string'
      ) {
        continue;
      }
      const identity = buildToolOutputReferenceIdentity(parsed.callID);
      sqliteRun('UPDATE part_v2 SET tool_call_id = ?, tool_call_ref = ? WHERE id = ?', [
        parsed.callID,
        'toolCallRef' in identity ? identity.toolCallRef : null,
        row.id,
      ]);
    }
  });
}

/**
 * 当前表是否已允许「同一 personaKey 多个并发实例」：
 * 唯一键只含 session_id，不再含 persona_key。
 */
function hasTeamRoleSessionInstancesSessionScopedUniqueKey(): boolean {
  const indexes = db.prepare('PRAGMA index_list(team_role_session_instances)').all() as Array<{
    name: string;
    unique: number;
  }>;

  const hasPersonaScopedUnique = indexes.some((index) => {
    if (index.unique !== 1) {
      return false;
    }
    const columns = db.prepare(`PRAGMA index_info(${index.name})`).all() as Array<{
      name: string;
    }>;
    return columns.length === 5 && columns[4]?.name === 'persona_key';
  });
  const hasSessionUnique = indexes.some((index) => {
    if (index.unique !== 1) {
      return false;
    }
    const columns = db.prepare(`PRAGMA index_info(${index.name})`).all() as Array<{
      name: string;
    }>;
    return columns.length === 1 && columns[0]?.name === 'session_id';
  });

  return hasSessionUnique && !hasPersonaScopedUnique;
}

function migrateTeamRoleSessionInstancesTable(): void {
  const rows = db.prepare('PRAGMA table_info(team_role_session_instances)').all() as Array<{
    name: string;
  }>;
  if (rows.length === 0) {
    return;
  }

  const hasParentSessionId = rows.some((row) => row.name === 'parent_session_id');
  if (hasParentSessionId && hasTeamRoleSessionInstancesSessionScopedUniqueKey()) {
    return;
  }

  db.exec('DROP INDEX IF EXISTS idx_team_role_session_instances_root');
  db.exec('DROP INDEX IF EXISTS idx_team_role_session_instances_session');
  db.exec('ALTER TABLE team_role_session_instances RENAME TO team_role_session_instances_legacy');
  db.exec(`
    CREATE TABLE team_role_session_instances (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      root_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      parent_session_id TEXT NOT NULL DEFAULT '',
      role_layer TEXT NOT NULL,
      persona_key TEXT NOT NULL DEFAULT '',
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      display_name TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(session_id)
    )
  `);
  db.exec(`
    INSERT INTO team_role_session_instances (
      id,
      user_id,
      root_session_id,
      parent_session_id,
      role_layer,
      persona_key,
      session_id,
      display_name,
      created_at,
      updated_at
    )
    SELECT
      legacy.id,
      legacy.user_id,
      legacy.root_session_id,
      COALESCE(sess.team_parent_session_id, ''),
      legacy.role_layer,
      legacy.persona_key,
      legacy.session_id,
      legacy.display_name,
      legacy.created_at,
      legacy.updated_at
    FROM team_role_session_instances_legacy legacy
    LEFT JOIN sessions sess ON sess.id = legacy.session_id
  `);
  db.exec('DROP TABLE team_role_session_instances_legacy');
}

function sqliteTableExists(table: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(table) as { name: string } | undefined;
  return row !== undefined;
}

/**
 * team_usage_records 的 UNIQUE 键是否已是回合维度版本
 * `(user_id, session_id, layer, provider, model, client_request_id)`。
 */
function hasTeamUsageRecordsRequestScopedUniqueKey(): boolean {
  const indexes = db.prepare('PRAGMA index_list(team_usage_records)').all() as Array<{
    name: string;
    unique: number;
  }>;

  return indexes.some((index) => {
    if (index.unique !== 1) {
      return false;
    }
    const columns = db.prepare(`PRAGMA index_info(${index.name})`).all() as Array<{
      name: string;
    }>;
    return (
      columns.length === 6 &&
      columns[0]?.name === 'user_id' &&
      columns[1]?.name === 'session_id' &&
      columns[2]?.name === 'layer' &&
      columns[3]?.name === 'provider' &&
      columns[4]?.name === 'model' &&
      columns[5]?.name === 'client_request_id'
    );
  });
}

/**
 * 破坏性重建 team_usage_records：UNIQUE 键从 5 列扩展为含回合键的 6 列。
 * SQLite 不支持改约束，只能 create-new + copy + drop + rename（沿用文件内既有的
 * rebuild 惯用法）。探测到已是 6 列键时直接返回，因此可重复执行。
 */
function migrateTeamUsageRecordsRequestScopedUniqueKey(): void {
  if (hasTeamUsageRecordsRequestScopedUniqueKey()) {
    return;
  }

  // 重建的 INSERT 会校验 `user_id REFERENCES users(id)`。异常恢复路径（FK OFF）可能
  // 留下 user_id 已悬挂的孤儿行——与 handoff 重建同理，必须先按 FK CASCADE 语义清掉，
  // 否则单条孤儿就会让整个网关无法启动。session_id 无 FK，缺会话的行按原样保留。
  const danglingUsers = sqliteGet<{ count: number }>(
    `SELECT COUNT(*) AS count FROM team_usage_records
      WHERE NOT EXISTS (
        SELECT 1 FROM users WHERE users.id = team_usage_records.user_id
      )`,
  );
  const danglingUserCount = danglingUsers?.count ?? 0;
  if (danglingUserCount > 0) {
    console.warn(
      `[migrate] team_usage_records: 清理 ${danglingUserCount} 条 user_id 已悬挂的孤儿记录（等价于 FK CASCADE）`,
    );
  }
  db.exec(`
    DELETE FROM team_usage_records
     WHERE NOT EXISTS (
       SELECT 1 FROM users WHERE users.id = team_usage_records.user_id
     )
  `);

  db.exec('DROP INDEX IF EXISTS idx_team_usage_records_user_session');
  db.exec('DROP INDEX IF EXISTS idx_team_usage_records_session_request');
  db.exec('ALTER TABLE team_usage_records RENAME TO team_usage_records_legacy');
  db.exec(`
    CREATE TABLE team_usage_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL,
      layer TEXT,
      agent_id TEXT,
      provider TEXT,
      model TEXT,
      client_request_id TEXT,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      reasoning_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL NOT NULL DEFAULT 0,
      call_count INTEGER NOT NULL DEFAULT 0,
      total_duration_ms INTEGER NOT NULL DEFAULT 0,
      tool_call_count INTEGER NOT NULL DEFAULT 0,
      tool_error_count INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(user_id, session_id, layer, provider, model, client_request_id)
    )
  `);
  // 存量行的 client_request_id 由 ensureColumn 补出，值为 NULL =
  // "不可归因的历史"；NULL 在 SQLite UNIQUE 里互不相等，旧 5 列键下的唯一性
  // 使其重建后也不会互相冲突。此处不做任何 NULL→'' 的改写。
  db.exec(`
    INSERT INTO team_usage_records (
      id, user_id, session_id, layer, agent_id, provider, model, client_request_id,
      input_tokens, output_tokens, reasoning_tokens, cache_read_tokens, cache_write_tokens,
      cost_usd, call_count, total_duration_ms, tool_call_count, tool_error_count, updated_at
    )
    SELECT
      id, user_id, session_id, layer, agent_id, provider, model, client_request_id,
      input_tokens, output_tokens, reasoning_tokens, cache_read_tokens, cache_write_tokens,
      cost_usd, call_count, total_duration_ms, tool_call_count, tool_error_count, updated_at
    FROM team_usage_records_legacy
  `);
  db.exec('DROP TABLE team_usage_records_legacy');
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_team_usage_records_user_session ON team_usage_records(user_id, session_id)',
  );
}

function hasHandoffRecordsToSessionForeignKey(): boolean {
  const foreignKeys = db.prepare('PRAGMA foreign_key_list(handoff_records)').all() as Array<{
    from: string;
    on_delete: string;
    table: string;
  }>;
  return foreignKeys.some(
    (foreignKey) =>
      foreignKey.from === 'to_session_id' &&
      foreignKey.table === 'sessions' &&
      foreignKey.on_delete === 'SET NULL',
  );
}

/**
 * 给 handoff_records.to_session_id 补 FK（REFERENCES sessions(id) ON DELETE SET NULL）。
 * 该列此前没有 FK，异常恢复路径（FK OFF）会留下悬挂指针。重建前先按 FK 语义清理
 * 存量悬挂行：to_session_id 悬挂 → NULL（SET NULL），from_session_id 悬挂 → 删除
 * （CASCADE）。否则重建的 INSERT 会因 FK 校验失败，让整个网关无法启动。
 */
function migrateHandoffRecordsToSessionForeignKey(): void {
  const columns = db.prepare('PRAGMA table_info(handoff_records)').all() as Array<{ name: string }>;
  if (columns.length === 0) {
    return;
  }
  if (hasHandoffRecordsToSessionForeignKey()) {
    return;
  }

  const danglingFrom = sqliteGet<{ count: number }>(
    `SELECT COUNT(*) AS count FROM handoff_records
      WHERE NOT EXISTS (
        SELECT 1 FROM sessions WHERE sessions.id = handoff_records.from_session_id
      )`,
  );
  const danglingFromCount = danglingFrom?.count ?? 0;
  if (danglingFromCount > 0) {
    console.warn(
      `[migrate] handoff_records: 清理 ${danglingFromCount} 条 from_session_id 已悬挂的孤儿记录（等价于 FK CASCADE）`,
    );
  }
  db.exec(`
    DELETE FROM handoff_records
     WHERE NOT EXISTS (
       SELECT 1 FROM sessions WHERE sessions.id = handoff_records.from_session_id
     )
  `);
  db.exec(`
    UPDATE handoff_records
       SET to_session_id = NULL
     WHERE to_session_id IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM sessions WHERE sessions.id = handoff_records.to_session_id
       )
  `);

  db.exec('DROP INDEX IF EXISTS idx_handoff_records_state');
  db.exec('DROP INDEX IF EXISTS idx_handoff_records_pending_available');
  db.exec('DROP INDEX IF EXISTS idx_handoff_records_from_session');
  db.exec('DROP INDEX IF EXISTS idx_handoff_records_to_session');
  db.exec('DROP INDEX IF EXISTS idx_handoff_records_user');
  db.exec('DROP INDEX IF EXISTS idx_handoff_records_idempotency');
  db.exec('ALTER TABLE handoff_records RENAME TO handoff_records_legacy');
  db.exec(`
    CREATE TABLE handoff_records (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      from_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      from_role_layer TEXT NOT NULL,
      to_role_layer TEXT NOT NULL,
      to_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
      payload_json TEXT NOT NULL DEFAULT '{}',
      available_at_ms INTEGER DEFAULT NULL,
      state TEXT NOT NULL DEFAULT 'pending',
      claim_token TEXT,
      claimed_at TEXT,
      started_at TEXT,
      completed_at TEXT,
      failure_reason TEXT,
      retry_count INTEGER NOT NULL DEFAULT 0,
      failed_retry_count INTEGER NOT NULL DEFAULT 0,
      escalation_round INTEGER NOT NULL DEFAULT 0,
      cancel_requested INTEGER NOT NULL DEFAULT 0,
      paused INTEGER NOT NULL DEFAULT 0,
      crash_retry_count INTEGER NOT NULL DEFAULT 0,
      idempotency_key TEXT DEFAULT NULL,
      paused_at TEXT DEFAULT NULL,
      paused_by_user_id TEXT DEFAULT NULL,
      pause_reason TEXT DEFAULT NULL,
      client_request_id TEXT DEFAULT NULL,
      result_json TEXT DEFAULT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  db.exec(`
    INSERT INTO handoff_records (
      id, user_id, from_session_id, from_role_layer, to_role_layer, to_session_id,
      payload_json, available_at_ms, state, claim_token, claimed_at, started_at,
      completed_at, failure_reason, retry_count, failed_retry_count, escalation_round,
      cancel_requested, paused, crash_retry_count, idempotency_key, paused_at,
      paused_by_user_id, pause_reason, client_request_id, result_json, created_at, updated_at
    )
    SELECT
      id, user_id, from_session_id, from_role_layer, to_role_layer, to_session_id,
      payload_json, available_at_ms, state, claim_token, claimed_at, started_at,
      completed_at, failure_reason, retry_count, failed_retry_count, escalation_round,
      cancel_requested, paused, crash_retry_count, idempotency_key, paused_at,
      paused_by_user_id, pause_reason, client_request_id, result_json, created_at, updated_at
    FROM handoff_records_legacy
  `);
  db.exec('DROP TABLE handoff_records_legacy');
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_handoff_records_state ON handoff_records(state, created_at)',
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_handoff_records_pending_available ON handoff_records(state, paused, available_at_ms, created_at)',
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_handoff_records_from_session ON handoff_records(from_session_id, created_at DESC)',
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_handoff_records_to_session ON handoff_records(to_session_id) WHERE to_session_id IS NOT NULL',
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_handoff_records_user ON handoff_records(user_id, updated_at DESC)',
  );
  db.exec(
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_handoff_records_idempotency ON handoff_records(idempotency_key) WHERE idempotency_key IS NOT NULL',
  );
}

/**
 * 团队 S3 表回合维度迁移（team turn rollback Phase 0）。
 * 列用 ensureColumn 探测，重建带结构探测，索引用 IF NOT EXISTS——整体幂等；
 * 包在单个事务里，任一重建失败/进程中断都会整体回滚后重试，可安全重入。
 */
function migrateTeamTurnDimension(): void {
  sqliteTransaction(() => {
    ensureColumn('handoff_records', 'client_request_id', 'TEXT');
    ensureColumn('team_usage_records', 'client_request_id', 'TEXT');
    ensureColumn('team_tool_call_records', 'client_request_id', 'TEXT');
    ensureColumn('team_audit_logs', 'client_request_id', 'TEXT');
    ensureColumn('team_messages', 'client_request_id', 'TEXT');
    if (sqliteTableExists('team_converge_results')) {
      ensureColumn('team_converge_results', 'client_request_id', 'TEXT');
    }

    migrateTeamUsageRecordsRequestScopedUniqueKey();
    migrateHandoffRecordsToSessionForeignKey();

    db.exec(
      'CREATE INDEX IF NOT EXISTS idx_team_usage_records_session_request ON team_usage_records(session_id, client_request_id)',
    );
    db.exec(
      'CREATE INDEX IF NOT EXISTS idx_team_usage_records_user_session_request ON team_usage_records(user_id, session_id, client_request_id)',
    );
    db.exec(
      'CREATE INDEX IF NOT EXISTS idx_team_tool_call_records_session_request ON team_tool_call_records(session_id, client_request_id)',
    );
    db.exec(
      'CREATE INDEX IF NOT EXISTS idx_team_tool_call_records_user_session_request ON team_tool_call_records(user_id, session_id, client_request_id)',
    );
    db.exec(
      'CREATE INDEX IF NOT EXISTS idx_team_audit_logs_session_request ON team_audit_logs(session_id, client_request_id)',
    );
    db.exec(
      'CREATE INDEX IF NOT EXISTS idx_team_messages_session_request ON team_messages(session_id, client_request_id)',
    );
    if (sqliteTableExists('team_converge_results')) {
      db.exec(
        'CREATE INDEX IF NOT EXISTS idx_team_converge_results_session_request ON team_converge_results(session_id, client_request_id)',
      );
    }
  });
}

function migrateSessionFileDiffsDropLegacyTextColumns(): void {
  const cols = db.prepare('PRAGMA table_info(session_file_diffs)').all() as Array<{
    name: string;
    notnull: number;
  }>;
  const hasBeforeText = cols.some((c) => c.name === 'before_text');
  if (!hasBeforeText) return;

  db.exec(`
    CREATE TABLE session_file_diffs_new (
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      client_request_id TEXT,
      request_id TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      tool_call_id TEXT,
      file_path TEXT NOT NULL,
      before_backup_id TEXT,
      after_backup_id TEXT,
      additions INTEGER NOT NULL DEFAULT 0,
      deletions INTEGER NOT NULL DEFAULT 0,
      status TEXT,
      source_kind TEXT,
      guarantee_level TEXT,
      observability_json TEXT,
      backup_before_ref_json TEXT,
      backup_after_ref_json TEXT,
      workspace_root TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (session_id, request_id, file_path)
    )
  `);
  db.exec(`
    INSERT INTO session_file_diffs_new
      (session_id, user_id, client_request_id, request_id, tool_name, tool_call_id,
       file_path, before_backup_id, after_backup_id, additions, deletions,
       status, source_kind, guarantee_level, observability_json,
       backup_before_ref_json, backup_after_ref_json, created_at)
    SELECT
      session_id, user_id, client_request_id, request_id, tool_name, tool_call_id,
      file_path, before_backup_id, after_backup_id, additions, deletions,
      status, source_kind, guarantee_level, observability_json,
      backup_before_ref_json, backup_after_ref_json, created_at
    FROM session_file_diffs
  `);
  db.exec('DROP TABLE session_file_diffs');
  db.exec('ALTER TABLE session_file_diffs_new RENAME TO session_file_diffs');
}

function dedupeLegacySessionMessagesByRequestRole(): void {
  // This runs on every boot, so probe first: the partial unique index
  // (`idx_session_messages_request_role`) makes the grouped scan cheap, and a
  // healthy database has nothing to dedupe — skip the full rewrite entirely.
  const duplicate = db
    .prepare(
      `SELECT 1 FROM session_messages
        WHERE client_request_id IS NOT NULL
        GROUP BY session_id, client_request_id, role
       HAVING COUNT(*) > 1
        LIMIT 1`,
    )
    .get();
  if (!duplicate) return;

  db.exec(`
    DELETE FROM session_messages
    WHERE client_request_id IS NOT NULL
      AND rowid NOT IN (
        SELECT MAX(rowid)
        FROM session_messages
        WHERE client_request_id IS NOT NULL
        GROUP BY session_id, client_request_id, role
      )
  `);
}

function hasEventLogAggregateSeqUniqueIndex(): boolean {
  const indexes = db.prepare('PRAGMA index_list(event_log)').all() as Array<{
    name: string;
    unique: number;
  }>;
  return indexes.some((index) => index.unique === 1 && index.name === 'uq_event_log_aggregate_seq');
}

function migrateSyncEventTables(): void {
  db.exec('DROP INDEX IF EXISTS idx_event_log_aggregate_seq');

  // The unique index only builds when no (aggregate_id, seq) duplicates exist,
  // so its presence proves this migration already ran against a deduped table
  // and `event_sequences` was rebuilt alongside it. Skip the full-table
  // dedupe + sequence rebuild on every following boot.
  if (hasEventLogAggregateSeqUniqueIndex()) return;

  db.exec(`
    DELETE FROM event_log
    WHERE rowid NOT IN (
      SELECT MIN(rowid)
      FROM event_log
      GROUP BY aggregate_id, seq
    )
  `);

  db.exec('DELETE FROM event_sequences');
  db.exec(`
    INSERT INTO event_sequences (aggregate_id, seq)
    SELECT aggregate_id, MAX(seq)
    FROM event_log
    GROUP BY aggregate_id
  `);

  db.exec(
    'CREATE UNIQUE INDEX IF NOT EXISTS uq_event_log_aggregate_seq ON event_log(aggregate_id, seq)',
  );
}

/**
 * notifications 的生命周期列（kind / expires_at / dedupe_key / acted_at / archived_at）
 * 与扩大的 status 取值集只能在建表时写入——SQLite 不支持 ALTER 掉已有列上的 CHECK
 * 约束，因此老库必须走「建新表 → 拷贝 → 删旧表」的重建迁移（与 session_todos 同套路）。
 *
 * 拷贝时按 event_type 反推 kind：permission_asked / question_asked 是真正需要用户响应的
 * actionable 待办，其余（task_update 之类）是结果播报。老库没有 kind 列，只能这样补。
 */
function migrateNotificationsTable(): void {
  const rows = db.prepare('PRAGMA table_info(notifications)').all() as Array<{ name: string }>;
  if (rows.length === 0) {
    createNotificationsTable();
    return;
  }

  const names = new Set(rows.map((row) => row.name));
  const lifecycleColumns = ['kind', 'dedupe_key', 'expires_at', 'acted_at', 'archived_at'];
  if (lifecycleColumns.every((column) => names.has(column))) {
    ensureNotificationIndexes();
    return;
  }

  db.exec('ALTER TABLE notifications RENAME TO notifications_legacy');
  createNotificationsTable();
  db.exec(`
    INSERT INTO notifications
      (id, user_id, session_id, event_type, kind, title, body, status, dedupe_key,
       expires_at, read_at, acted_at, archived_at, created_at)
    SELECT
      id, user_id, session_id, event_type,
      CASE
        WHEN event_type IN ('permission_asked', 'question_asked') THEN 'actionable'
        ELSE 'informational'
      END,
      title, body, status,
      NULL,
      NULL,
      read_at,
      NULL,
      NULL,
      created_at
    FROM notifications_legacy
  `);
  db.exec('DROP TABLE notifications_legacy');
}

function createNotificationsTable(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS notifications (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
      event_type TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'informational' CHECK(kind IN ('actionable', 'informational')),
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'unread'
        CHECK(status IN ('unread', 'read', 'acted', 'archived', 'expired')),
      dedupe_key TEXT,
      expires_at TEXT,
      read_at TEXT,
      acted_at TEXT,
      archived_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  ensureNotificationIndexes();
}

function ensureNotificationIndexes(): void {
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_notifications_user_created ON notifications(user_id, created_at DESC)',
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_notifications_user_status ON notifications(user_id, status, created_at DESC)',
  );
  // 铃铛红点只关心「未读的 actionable 待办」，这条索引直接服务该查询。
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_notifications_actionable_pending ON notifications(user_id, kind, status, created_at DESC) WHERE kind = 'actionable' AND status = 'unread'",
  );
  // 未读区间内的去重键唯一：重试导致的重复 permission_asked / task_update 不会堆叠。
  // 归档 / 已读 / 过期后同一 dedupe_key 允许再次入列，避免永久封死。
  db.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_notifications_active_dedupe ON notifications(user_id, dedupe_key) WHERE dedupe_key IS NOT NULL AND status = 'unread'",
  );
}

function migrateSessionTodosTable(): void {
  const rows = db.prepare('PRAGMA table_info(session_todos)').all() as Array<{ name: string }>;
  if (rows.length === 0) {
    createSessionTodosTable();
    return;
  }

  const hasLane = rows.some((row) => row.name === 'lane');
  if (hasLane) {
    db.exec(
      'CREATE INDEX IF NOT EXISTS idx_session_todos_session_lane ON session_todos(session_id, lane)',
    );
    return;
  }

  db.exec('ALTER TABLE session_todos RENAME TO session_todos_legacy');
  createSessionTodosTable();
  db.exec(`
    INSERT INTO session_todos (session_id, lane, position, content, status, priority, created_at)
    SELECT session_id, 'main', position, content, status, priority, created_at
    FROM session_todos_legacy
  `);
  db.exec('DROP TABLE session_todos_legacy');
}

function createSessionTodosTable(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_todos (
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      lane TEXT NOT NULL,
      position INTEGER NOT NULL,
      content TEXT NOT NULL,
      status TEXT NOT NULL,
      priority TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (session_id, lane, position)
    )
  `);
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_session_todos_session_lane ON session_todos(session_id, lane)',
  );
}

function migrateV1MessagesToV2(): void {
  // Check if migration is needed: if message_v2 is empty but session_messages has data
  const v2Count = db.prepare('SELECT COUNT(*) as cnt FROM message_v2').get() as { cnt: number };
  if (v2Count.cnt > 0) {
    return; // Already migrated
  }

  const v1Count = db.prepare('SELECT COUNT(*) as cnt FROM session_messages').get() as {
    cnt: number;
  };
  if (v1Count.cnt === 0) {
    return; // Nothing to migrate
  }

  console.log(`[V2_MIGRATION] Starting V1→V2 migration of ${v1Count.cnt} messages...`);

  const rows = db
    .prepare(
      'SELECT id, session_id, user_id, seq, role, content_json, status, client_request_id, agent_id, created_at_ms FROM session_messages ORDER BY session_id, seq ASC',
    )
    .all() as Array<{
    id: string;
    session_id: string;
    user_id: string;
    seq: number;
    role: string;
    content_json: string;
    status: string;
    client_request_id: string | null;
    agent_id: string | null;
    created_at_ms: number;
  }>;

  let migratedMessages = 0;
  let migratedParts = 0;

  for (const row of rows) {
    // Insert message row
    const infoData: Record<string, unknown> = {
      role: row.role,
      time: { created: row.created_at_ms },
    };
    if (row.role === 'assistant') {
      Object.assign(infoData, {
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      });
    }
    db.prepare(
      'INSERT OR IGNORE INTO message_v2 (id, session_id, user_id, time_created, data) VALUES (?, ?, ?, ?, ?)',
    ).run(row.id, row.session_id, row.user_id, row.created_at_ms, JSON.stringify(infoData));

    migratedMessages++;

    // Parse content_json and create parts
    let content: unknown[];
    try {
      content = JSON.parse(row.content_json) as unknown[];
    } catch {
      continue;
    }

    for (const item of content) {
      const part = item as Record<string, unknown>;
      // V2 readers use part IDs as the stable ordering key. A random UUID here
      // silently shuffled legacy text/tool/text content after migration.
      const partId = makeOrderedPartId(row.created_at_ms);
      let partData: Record<string, unknown>;

      if (part['type'] === 'text') {
        partData = { type: 'text', text: part['text'] ?? '' };
      } else if (part['type'] === 'tool_call') {
        const input = (part['input'] as Record<string, unknown>) ?? {};
        partData = {
          type: 'tool',
          callID: part['toolCallId'] ?? '',
          tool: part['toolName'] ?? '',
          state: {
            status: 'pending',
            input,
            raw: normalizeToolArgumentsForStorage(part['rawArguments'] ?? input),
          },
        };
      } else if (part['type'] === 'tool_result') {
        // Don't create a separate part for tool_result — find and update the ToolPart
        const callID = part['toolCallId'] as string;
        if (callID) {
          const partRows = db
            .prepare('SELECT id, data FROM part_v2 WHERE session_id = ? AND message_id = ?')
            .all(row.session_id, row.id) as Array<{ id: string; data: string }>;

          for (const pr of partRows) {
            const pd = JSON.parse(pr.data) as Record<string, unknown>;
            if (pd['type'] === 'tool' && pd['callID'] === callID) {
              const isError = part['isError'] === true;
              const output = part['output'];
              const outputStr = stringifyToolResultOutput(
                normalizeToolResultOutputForStorage(output),
              );
              if (isError) {
                pd['state'] = {
                  status: 'error',
                  input: (pd['state'] as Record<string, unknown>)?.['input'] ?? {},
                  error: outputStr,
                  time: { start: row.created_at_ms, end: row.created_at_ms },
                };
              } else {
                pd['state'] = {
                  status: 'completed',
                  input: (pd['state'] as Record<string, unknown>)?.['input'] ?? {},
                  output: outputStr,
                  title: (part['toolName'] as string) ?? callID,
                  metadata: {},
                  time: { start: row.created_at_ms, end: row.created_at_ms },
                };
              }
              db.prepare('UPDATE part_v2 SET data = ? WHERE id = ?').run(JSON.stringify(pd), pr.id);
              break;
            }
          }
        }
        continue;
      } else if (part['type'] === 'modified_files_summary') {
        partData = {
          type: 'modified_files_summary',
          title: part['title'] ?? '',
          summary: part['summary'] ?? '',
          files: part['files'] ?? [],
        };
      } else {
        continue;
      }

      db.prepare(
        'INSERT OR IGNORE INTO part_v2 (id, message_id, session_id, user_id, time_created, data) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(
        partId,
        row.id,
        row.session_id,
        row.user_id,
        row.created_at_ms,
        JSON.stringify(partData),
      );

      migratedParts++;
    }
  }

  console.log(
    `[V2_MIGRATION] Complete: ${migratedMessages} messages, ${migratedParts} parts migrated`,
  );
}

const LEGACY_RANDOM_PART_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// One-shot marker for `repairLegacyMigratedPartOrder`. New parts always use
// the ordered `prt_` id format, so once the repair has run there is nothing
// left to fix — the guard saves a per-boot scan over every session_messages
// row (× an indexed part_v2 probe) on each following start.
const APP_META_KEY_LEGACY_PART_ORDER_REPAIR = 'legacy_part_order_repair_v1';

function repairLegacyMigratedPartOrder(): void {
  if (getAppMetaValue(APP_META_KEY_LEGACY_PART_ORDER_REPAIR) === '1') {
    return;
  }

  const candidates = db
    .prepare(
      `SELECT sm.id, sm.created_at_ms, sm.content_json
       FROM session_messages sm
       WHERE EXISTS (
         SELECT 1 FROM part_v2 p WHERE p.message_id = sm.id AND p.id NOT LIKE 'prt_%'
       )`,
    )
    .all() as Array<{ content_json: string; created_at_ms: number; id: string }>;

  for (const candidate of candidates) {
    const rows = db
      .prepare('SELECT id, data FROM part_v2 WHERE message_id = ? ORDER BY id ASC')
      .all(candidate.id) as Array<{ data: string; id: string }>;
    if (rows.length === 0 || !rows.every((row) => LEGACY_RANDOM_PART_ID_PATTERN.test(row.id))) {
      continue;
    }

    let content: unknown;
    try {
      content = JSON.parse(candidate.content_json) as unknown;
    } catch {
      continue;
    }
    if (!Array.isArray(content)) continue;

    const parsedRows = rows.map((row) => {
      try {
        return { ...row, value: JSON.parse(row.data) as Record<string, unknown> };
      } catch {
        return null;
      }
    });
    if (parsedRows.some((row) => row === null)) continue;

    const unused = parsedRows.filter(
      (row): row is { data: string; id: string; value: Record<string, unknown> } => row !== null,
    );
    const orderedRows: typeof unused = [];
    for (const item of content) {
      if (!item || typeof item !== 'object') continue;
      const source = item as Record<string, unknown>;
      if (source['type'] === 'tool_result') continue;

      const matchIndex = unused.findIndex(({ value }) => {
        if (source['type'] === 'text') {
          return value['type'] === 'text' && value['text'] === (source['text'] ?? '');
        }
        if (source['type'] === 'tool_call') {
          return value['type'] === 'tool' && value['callID'] === (source['toolCallId'] ?? '');
        }
        if (source['type'] === 'modified_files_summary') {
          return (
            value['type'] === 'modified_files_summary' &&
            value['title'] === (source['title'] ?? '') &&
            value['summary'] === (source['summary'] ?? '')
          );
        }
        return false;
      });
      if (matchIndex >= 0) {
        orderedRows.push(unused.splice(matchIndex, 1)[0]!);
      }
    }

    if (unused.length > 0 || orderedRows.length !== rows.length) continue;

    db.exec(`
      CREATE TABLE IF NOT EXISTS part_v2_order_repair_backup (
        original_id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL,
        repaired_id TEXT NOT NULL,
        data TEXT NOT NULL,
        repaired_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
    const replacements = orderedRows.map((row) => ({
      data: row.data,
      finalId: makeOrderedPartId(candidate.created_at_ms),
      oldId: row.id,
      temporaryId: `repair_${randomUUID()}`,
    }));
    db.exec('BEGIN IMMEDIATE');
    try {
      const update = db.prepare('UPDATE part_v2 SET id = ? WHERE id = ? AND message_id = ?');
      for (const replacement of replacements) {
        update.run(replacement.temporaryId, replacement.oldId, candidate.id);
      }
      for (const replacement of replacements) {
        db.prepare(
          `INSERT OR IGNORE INTO part_v2_order_repair_backup
            (original_id, message_id, repaired_id, data)
           VALUES (?, ?, ?, ?)`,
        ).run(replacement.oldId, candidate.id, replacement.finalId, replacement.data);
        update.run(replacement.finalId, replacement.temporaryId, candidate.id);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      logGatewayWarn(
        `[V2_MIGRATION] Failed to repair legacy part order for ${candidate.id}`,
        error,
      );
    }
  }
}

/**
 * 慢语句观测阈值（毫秒；0 = 关闭）。
 *
 * 网关用的是同步 SQLite：**一条语句的耗时就是事件循环的停摆时长**。默认 300ms
 * 低于 `event-loop-lag` 告警的实测长尾（0.3~3.6s），一旦命中就能把「到底是哪条
 * SQL 卡住的」直接打出来，不必再按告警时间点反推当时在做什么。
 */
const SLOW_SQL_WARN_MS = (() => {
  const raw = process.env['OPENAWORK_SLOW_SQL_WARN_MS'];
  if (raw === undefined || raw.trim().length === 0) return 300;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 300;
})();

/** 同一时间窗只打一条：一次长阻塞常连带几十条慢语句，逐条打反而淹没现场。 */
const SLOW_SQL_WARN_MIN_INTERVAL_MS = 5_000;
let lastSlowSqlWarnAt = 0;
let slowSqlSuppressedCount = 0;

function reportSlowSql(kind: string, query: string, startedAt: number): void {
  if (SLOW_SQL_WARN_MS <= 0) return;
  const durationMs = performance.now() - startedAt;
  if (durationMs < SLOW_SQL_WARN_MS) return;
  const now = performance.now();
  if (now - lastSlowSqlWarnAt < SLOW_SQL_WARN_MIN_INTERVAL_MS) {
    slowSqlSuppressedCount += 1;
    return;
  }
  lastSlowSqlWarnAt = now;
  const suppressed = slowSqlSuppressedCount;
  slowSqlSuppressedCount = 0;
  logGatewayWarn(`[sqlite] 慢语句 ${durationMs}ms（${kind}），事件循环在此期间同步阻塞`, {
    durationMs,
    kind,
    // 只留语句骨架，参数一律不打（可能含用户内容）。
    sql: query.replace(/\s+/gu, ' ').trim().slice(0, 300),
    ...(suppressed > 0 ? { suppressedSinceLast: suppressed } : {}),
  });
}

export function sqliteRun(query: string, params: readonly SqliteBindableValue[] = []): void {
  const startedAt = SLOW_SQL_WARN_MS > 0 ? performance.now() : 0;
  const stmt = preparedStatement(db, query);
  stmt.run(...normalizeSqliteBindParams(params));
  if (startedAt > 0) reportSlowSql('run', query, startedAt);
}

/**
 * Like sqliteRun but returns the last inserted rowid.
 * Useful when the caller needs the auto-increment id of the just-inserted row.
 */
export function sqliteRunWithRowId(
  query: string,
  params: readonly SqliteBindableValue[] = [],
): number {
  const startedAt = SLOW_SQL_WARN_MS > 0 ? performance.now() : 0;
  const stmt = preparedStatement(db, query);
  const result = stmt.run(...normalizeSqliteBindParams(params)) as { lastInsertRowid?: unknown };
  if (startedAt > 0) reportSlowSql('run', query, startedAt);
  return Number(result.lastInsertRowid ?? 0);
}

/**
 * Like sqliteRun but returns the number of rows the statement changed.
 * Used by the turn-scoped delete helpers, which report deleted row counts.
 */
export function sqliteRunWithChanges(
  query: string,
  params: readonly SqliteBindableValue[] = [],
): number {
  const startedAt = SLOW_SQL_WARN_MS > 0 ? performance.now() : 0;
  const stmt = preparedStatement(db, query);
  const result = stmt.run(...normalizeSqliteBindParams(params)) as { changes?: unknown };
  if (startedAt > 0) reportSlowSql('run', query, startedAt);
  return Number(result.changes ?? 0);
}

export function sqliteGet<T>(
  query: string,
  params: readonly SqliteBindableValue[] = [],
): T | undefined {
  const startedAt = SLOW_SQL_WARN_MS > 0 ? performance.now() : 0;
  const stmt = preparedStatement(db, query);
  // bun:sqlite 在没有匹配行时返回 `null`，node:sqlite 返回 `undefined`。
  // 上层代码大量使用 `row !== undefined` / `row != null` 等判断，统一在
  // 这里把 `null` 折叠为 `undefined`，让所有 caller 在两种 runtime 下行为一致。
  const row = stmt.get(...normalizeSqliteBindParams(params));
  if (startedAt > 0) reportSlowSql('get', query, startedAt);
  return (row ?? undefined) as T | undefined;
}

export function sqliteAll<T>(query: string, params: readonly SqliteBindableValue[] = []): T[] {
  const startedAt = SLOW_SQL_WARN_MS > 0 ? performance.now() : 0;
  const stmt = preparedStatement(db, query);
  const rows = stmt.all(...normalizeSqliteBindParams(params)) as T[];
  if (startedAt > 0) reportSlowSql('all', query, startedAt);
  return rows;
}

const DEFAULT_WAL_CHECKPOINT_INTERVAL_MS = 1000;

/**
 * 周期性小步 WAL checkpoint 的间隔（毫秒，`0` = 关闭）。
 *
 * 默认 1s：在写入活跃时每次只回写这 1s 内新增的少量 WAL 帧，把原本「攒够
 * `wal_autocheckpoint` 页后在某次 COMMIT 里一次性同步 checkpoint」的几十~几百
 * 毫秒停顿摊成毫秒级；空闲（无新帧）时 PASSIVE checkpoint 快速空返，开销可忽略。
 */
export function resolveWalCheckpointIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env['OPENAWORK_SQLITE_WAL_CHECKPOINT_INTERVAL_MS'];
  if (raw === undefined || raw.trim().length === 0) {
    return DEFAULT_WAL_CHECKPOINT_INTERVAL_MS;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_WAL_CHECKPOINT_INTERVAL_MS;
}

/**
 * 启动周期性 PASSIVE checkpoint（仅 WAL 模式生效）。
 *
 * 自动 checkpoint（`wal_autocheckpoint`）仍保留为突发写入的兜底；这里负责在
 * 它被触发之前就把 WAL 摊薄。网络文件系统降级成 TRUNCATE 模式时直接跳过。
 * 不依赖写路径打脏标记：网关里部分写入直接走 `db.prepare().run()` / `db.exec()`，
 * 而空闲时一次 PASSIVE checkpoint 几乎无成本（见 `wal-checkpoint-scheduler.ts`）。
 */
export function startPeriodicWalCheckpoint(
  env: NodeJS.ProcessEnv = process.env,
): WalCheckpointScheduler {
  const noop: WalCheckpointScheduler = { stop: () => undefined };
  const intervalMs = resolveWalCheckpointIntervalMs(env);
  if (intervalMs <= 0) return noop;

  let journalMode = '';
  try {
    const row = db.prepare('PRAGMA journal_mode').get() as { journal_mode?: unknown } | undefined;
    journalMode = typeof row?.journal_mode === 'string' ? row.journal_mode.toLowerCase() : '';
  } catch (error) {
    logGatewayWarn('[sqlite] 读取 journal_mode 失败，跳过周期性 WAL checkpoint', {
      error: error instanceof Error ? error.message : String(error),
    });
    return noop;
  }
  if (journalMode !== 'wal') return noop;

  periodicWalCheckpoint?.stop();
  periodicWalCheckpoint = startWalCheckpointScheduler({
    intervalMs,
    runCheckpoint: () => {
      db.prepare('PRAGMA wal_checkpoint(PASSIVE)').all();
    },
    logWarn: (message, detail) => logGatewayWarn(message, detail),
  });
  return periodicWalCheckpoint;
}

let afterCommitCallbacks: Array<() => void> = [];

export function sqliteAfterCommit(callback: () => void): void {
  if (sqliteTransactionDepth > 0) afterCommitCallbacks.push(callback);
  else callback();
}

export function sqliteTransaction<T>(fn: () => T): T {
  if (sqliteTransactionDepth > 0) {
    return fn();
  }

  db.exec('BEGIN IMMEDIATE');
  sqliteTransactionDepth = 1;
  try {
    const result = fn();
    db.exec('COMMIT');
    sqliteTransactionDepth = 0;
    const callbacks = afterCommitCallbacks;
    afterCommitCallbacks = [];
    for (const callback of callbacks) {
      try {
        callback();
      } catch (error) {
        logGatewayWarn(`[sqlite] after-commit callback failed: ${String(error)}`);
      }
    }
    return result;
  } catch (err) {
    afterCommitCallbacks = [];
    db.exec('ROLLBACK');
    throw err;
  } finally {
    sqliteTransactionDepth = 0;
  }
}
