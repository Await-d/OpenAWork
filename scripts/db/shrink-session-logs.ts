/**
 * 14GB 数据库瘦身（网关**在线**执行，不停服务）。
 *
 * 为什么可以在线删：
 *  - 网关是 WAL 模式 + `busy_timeout=5000`，读与写可以并发；我们的 DELETE 在
 *    `BEGIN IMMEDIATE` 里拿写锁，网关的并发写会按 busy_timeout 重试而不是报错。
 *  - **分批提交**（每批 `BATCH_ROWS` 行 + `sleep` 让出），单批持写锁的时间是毫秒级，
 *    不会把流式热路径卡住。绝不在这里开一个大事务。
 *
 * 删除范围（保守，与预演一致）：
 *  ① 只删 `state_status` 非 running/paused 的**已终结会话**；
 *  ② 每个 scope（= 一行 `client_request_id`）保留最近 7 天内的；
 *  ③ `client_request_id IS NULL` 的 legacy 行一律不动；
 *  ④ 业务表零改动。
 *
 * 用法：
 *   bun scripts/db/shrink-session-logs.ts --dry-run   # 只算不删
 *   bun scripts/db/shrink-session-logs.ts --apply     # 真删
 */
import { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { join } from 'node:path';

/**
 * 数据库路径解析顺序（与网关 `infra/db.ts` 的口径一致，避免脚本指错库）：
 *   ① `--db <path>` 显式指定（排障时最可靠）
 *   ② `OPENAWORK_DATABASE_PATH`
 *   ③ `OPENAWORK_DATA_DIR` 下的 `openAwork.db`
 *   ④ 平台默认数据目录
 *
 * 注意 `DATABASE_URL` **不是** Postgres 连接串，在本仓是 SQLite 路径的历史别名，
 * 这里不解析它 —— 跑到错误的库上做删除是不可接受的。
 */
function resolveDbPath(): string {
  const argv = process.argv;
  const dbFlagIndex = argv.indexOf('--db');
  const fromFlag = dbFlagIndex >= 0 ? argv[dbFlagIndex + 1] : undefined;
  if (typeof fromFlag === 'string' && fromFlag.length > 0) return fromFlag;

  const fromEnv = process.env['OPENAWORK_DATABASE_PATH'];
  if (typeof fromEnv === 'string' && fromEnv.length > 0) return fromEnv;

  const dataDir = process.env['OPENAWORK_DATA_DIR'];
  if (typeof dataDir === 'string' && dataDir.length > 0) {
    return join(dataDir, 'openAwork.db');
  }

  const base =
    platform() === 'darwin'
      ? join(homedir(), 'Library', 'Application Support', 'OpenAWork')
      : platform() === 'win32'
        ? join(process.env['APPDATA'] ?? join(homedir(), 'AppData', 'Roaming'), 'OpenAWork')
        : join(homedir(), '.local', 'share', 'OpenAWork');
  return join(base, 'agent-gateway', 'openAwork.db');
}

const DB_PATH = resolveDbPath();

if (!existsSync(DB_PATH)) {
  console.error(`数据库不存在：${DB_PATH}`);
  console.error('用 `--db <path>` 显式指定，或设置 OPENAWORK_DATABASE_PATH。');
  process.exit(1);
}

/** 每批删除的行数：几千行一批，持锁时间在毫秒级。 */
const BATCH_ROWS = 5000;
/** 每批之间让出事件循环的毫秒数（给网关自己的写入留出窗口）。 */
const BATCH_PAUSE_MS = 15;
/** 保留窗口。 */
const KEEP_DAYS = 7;

const apply = process.argv.includes('--apply');
const dryRun = !apply;

/**
 * 打开数据库连接。
 *
 * **不要写 `{ readonly: false }`**：Bun 1.4.2 的 `bun:sqlite` 只要显式收到
 * `readonly: false` 就抛 `SQLITE_MISUSE: bad parameter or other API misuse`
 * （不传选项即可读写）。dry-run 才传 `readonly: true`。
 */
const db = dryRun ? new Database(DB_PATH, { readonly: true }) : new Database(DB_PATH);
// 在线脚本同样要给 WAL 留重试余量：网关正在写时我们不能立刻失败。
db.exec('PRAGMA busy_timeout=30000');
if (!dryRun) db.exec('PRAGMA journal_mode=WAL');

const MB = 1024 * 1024;
const now = Date.now();
const cutoff = now - KEEP_DAYS * 24 * 60 * 60 * 1000;

interface Target {
  label: string;
  table: 'session_run_events' | 'session_entry';
  dataCol: 'payload_json' | 'data';
  timeCol: 'occurred_at_ms' | 'timestamp';
}

const TARGETS: readonly Target[] = [
  {
    label: 'session_run_events',
    table: 'session_run_events',
    dataCol: 'payload_json',
    timeCol: 'occurred_at_ms',
  },
  {
    label: 'session_entry',
    table: 'session_entry',
    dataCol: 'data',
    timeCol: 'timestamp',
  },
];

/** 待删 scope：已终结会话 + 该 scope 最后一条事件早于 cutoff。 */
interface ScopeKey {
  sessionId: string;
  clientRequestId: string;
}

function listTargetScopes(target: Target): ScopeKey[] {
  const rows = db
    .query(
      `SELECT t.session_id AS sessionId, t.client_request_id AS clientRequestId
         FROM ${target.table} t
        WHERE t.client_request_id IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM sessions s
             WHERE s.id = t.session_id
               AND s.state_status NOT IN ('running','paused')
          )
        GROUP BY t.session_id, t.client_request_id
       HAVING MAX(t.${target.timeCol}) < ?`,
    )
    .all(cutoff) as ScopeKey[];
  return rows;
}

function countRowsForScopes(target: Target, scopes: readonly ScopeKey[]): number {
  let total = 0;
  for (const scope of scopes) {
    const row = db
      .query(
        `SELECT COUNT(*) AS n FROM ${target.table}
          WHERE session_id = ? AND client_request_id = ?`,
      )
      .get(scope.sessionId, scope.clientRequestId) as { n: number };
    total += row.n;
  }
  return total;
}

function estimateBytes(target: Target, scopes: readonly ScopeKey[]): number {
  let total = 0;
  for (const scope of scopes) {
    const row = db
      .query(
        `SELECT COALESCE(SUM(LENGTH(${target.dataCol})),0) AS chars FROM ${target.table}
          WHERE session_id = ? AND client_request_id = ?`,
      )
      .get(scope.sessionId, scope.clientRequestId) as { chars: number };
    total += row.chars;
  }
  return total;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function deleteScopes(target: Target, scopes: readonly ScopeKey[]): Promise<number> {
  let deleted = 0;
  for (const scope of scopes) {
    for (;;) {
      // 每批一个独立事务：持写锁时间 = 删 5000 行，毫秒级。
      let changes = 0;
      db.exec('BEGIN IMMEDIATE');
      try {
        changes = db
          .query(
            `DELETE FROM ${target.table}
              WHERE rowid IN (
                SELECT rowid FROM ${target.table}
                 WHERE session_id = ? AND client_request_id = ?
                 LIMIT ?
              )`,
          )
          .run(scope.sessionId, scope.clientRequestId, BATCH_ROWS).changes;
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      deleted += changes;
      if (changes < BATCH_ROWS) break;
      await sleep(BATCH_PAUSE_MS);
    }
  }
  return deleted;
}

console.log(`数据库：${DB_PATH}`);
console.log(`模式：${dryRun ? 'DRY-RUN（只读，不删）' : 'APPLY（真删）'}`);
console.log(`保留窗口：最近 ${KEEP_DAYS} 天（cutoff = ${new Date(cutoff).toISOString()}）`);
console.log('');

let plannedRows = 0;
let plannedBytes = 0;
const plans: Array<{ target: Target; scopes: ScopeKey[] }> = [];

for (const target of TARGETS) {
  const scopes = listTargetScopes(target);
  const rows = countRowsForScopes(target, scopes);
  const bytes = estimateBytes(target, scopes);
  plannedRows += rows;
  plannedBytes += bytes;
  plans.push({ target, scopes });
  console.log(
    `${target.label.padEnd(20)} scopes=${String(scopes.length).padStart(5)} ` +
      `rows=${String(rows).padStart(9)} 数据≈${(bytes / MB).toFixed(0)}MB`,
  );
}
console.log(
  `合计：${plannedRows} 行 / ≈${(plannedBytes / MB).toFixed(0)}MB 数据 ` +
    `（+ 索引，VACUUM 时一并释放）`,
);

if (dryRun) {
  console.log('\nDRY-RUN 结束，未做任何修改。加 --apply 执行。');
  db.close();
  process.exit(0);
}

// ─── 真删 ───
console.log('\n开始分批删除…');
const startedAt = Date.now();
let totalDeleted = 0;
for (const plan of plans) {
  const deleted = await deleteScopes(plan.target, plan.scopes);
  totalDeleted += deleted;
  console.log(
    `${plan.target.label}: 已删除 ${deleted} 行（累计 ${totalDeleted}，` +
      `已耗时 ${((Date.now() - startedAt) / 1000).toFixed(1)}s）`,
  );
}

console.log(
  `\n删除完成：共 ${totalDeleted} 行，耗时 ${((Date.now() - startedAt) / 1000).toFixed(1)}s`,
);
db.close();

// ─── 体积回收 ───
// DELETE 只把页放进 freelist，文件不会缩小。VACUUM 需要独占重建，
// 这一步**不能**在网关运行时做（会把 DB 锁住几分钟，流式全部超时），
// 因此交给调用方在停机窗口执行，脚本只打印指引。
console.log('');
console.log('注意：DELETE 只是把页标记为空闲，文件不会变小。回收空间需要 VACUUM：');
console.log('  · 在线执行 `PRAGMA incremental_vacuum`（需 auto_vacuum=incremental，本库未开启）');
console.log('  · 或停网关后执行 `VACUUM`（独占，重建 4~5GB，需约同等临时空间）');
