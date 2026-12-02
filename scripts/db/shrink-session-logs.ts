/**
 * 会话过程日志瘦身（**手工场景**；生产路径已改为启动期自动执行）。
 *
 * 网关现在会在 `app.listen` 之前自己跑一遍「单 scope 行数截断 + 阈值化 VACUUM」
 * （`services/agent-gateway/src/infra/db-maintenance.ts`），不需要人工停服。
 * 这个脚本只用于「不想重启、现在就要在线删」的场景，以及排查时手工预估。
 *
 * **两处 SQL 是同一套语义，改一处必须改另一处**：模块负责线上自动路径（有测试
 * `__tests__/infra/db-maintenance.test.ts`），脚本负责手工执行。别只改一边。
 *
 * 两种删除模式，体积来源不同，**不能互相替代**：
 *
 *  A. 默认（按 scope 最后活跃时间）：一个 `client_request_id` 就是一次请求的整个
 *     事件流；只删「最后一条事件早于 `KEEP_DAYS`」的整段。适合清理「很久没动的旧会话」。
 *  B. `--max-rows-per-scope <N>`（按 scope 内行数）：单个 scope 内部可以是 10 万+ 行
 *     （每个 token 一条 delta），而这种 scope 往往就在最近几天，A 完全删不到它。
 *     实测 18.8GB 库里 A 只命中 36.7 万行 / 143MB，而 B 命中 1700 万行 / ≈11GB。
 *
 * 为什么可以在线删：
 *  - 网关是 WAL 模式 + `busy_timeout=5000`，读与写可以并发；我们的 DELETE 在
 *    `BEGIN IMMEDIATE` 里拿写锁，网关的并发写会按 busy_timeout 重试而不是报错。
 *  - **分批提交**（每批 `BATCH_ROWS` 行 + `sleep` 让出），单批持写锁的时间是毫秒级，
 *    不会把流式热路径卡住。绝不在这里开一个大事务。
 *
 * 安全边界（两种模式共用）：
 *  ① 只删 `state_status` 非 running/paused 的**已终结会话**（活会话的重放缓冲不动）；
 *  ② `client_request_id IS NULL` 的 legacy 行一律不动；
 *  ③ 业务表零改动（正文在 `part_v2` / `message_v2`，这里只动过程日志）；
 *  ④ B 模式**保留每个 scope 最新的 N 条**（按 `seq` 升序删最旧），且 `N` 有下限。
 *
 * 用法：
 *   bun scripts/db/shrink-session-logs.ts --dry-run
 *   bun scripts/db/shrink-session-logs.ts --apply
 *   bun scripts/db/shrink-session-logs.ts --dry-run --max-rows-per-scope 2000
 *   bun scripts/db/shrink-session-logs.ts --apply --max-rows-per-scope 2000
 */
import { Database } from 'bun:sqlite';
import { existsSync, statSync } from 'node:fs';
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
/** 保留窗口（模式 A）。 */
const KEEP_DAYS = 7;
/** 模式 B 的每 scope 保留下限：低于这个值等于把重放缓冲删空，不允许。 */
const MIN_KEEP_ROWS_PER_SCOPE = 100;
/** 每 N 批尝试一次 PASSIVE checkpoint，避免 WAL 在长事务窗口里一路膨胀。 */
const CHECKPOINT_EVERY_BATCHES = 50;

const apply = process.argv.includes('--apply');
const dryRun = !apply;

const keepRowsRaw = (() => {
  const index = process.argv.indexOf('--max-rows-per-scope');
  if (index < 0) return undefined;
  const value = process.argv[index + 1];
  // 后面直接跟下一个开关（`--db` 之类）等同于没给值，别把它当成数值去解析。
  if (value === undefined || value.startsWith('--')) return undefined;
  return value;
})();

if (process.argv.includes('--max-rows-per-scope') && keepRowsRaw === undefined) {
  console.error('`--max-rows-per-scope` 需要一个数值参数，例如 `--max-rows-per-scope 2000`。');
  process.exit(1);
}

const keepRowsPerScope = (() => {
  if (keepRowsRaw === undefined) return null;
  const parsed = Number(keepRowsRaw);
  if (!Number.isInteger(parsed) || parsed < MIN_KEEP_ROWS_PER_SCOPE) {
    console.error(
      `\`--max-rows-per-scope\` 需要 ≥ ${MIN_KEEP_ROWS_PER_SCOPE} 的整数（收到 ${keepRowsRaw}）。` +
        '再小就不是「瘦身」而是删掉重放缓冲了。',
    );
    process.exit(1);
  }
  return parsed;
})();

const rowCapMode = keepRowsPerScope !== null;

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
if (!dryRun) {
  db.exec('PRAGMA journal_mode=WAL');
  // 默认就是 1000，显式写出来是为了让「批之间 checkpoint」这条策略可读。
  db.exec('PRAGMA wal_autocheckpoint=1000');
}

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

/** 待删 scope（模式 A）：已终结会话 + 该 scope 最后一条事件早于 cutoff。 */
interface ScopeKey {
  sessionId: string;
  clientRequestId: string;
}

/** 待裁剪 scope（模式 B）：已终结会话 + 行数超过保留上限。 */
interface OversizedScope extends ScopeKey {
  total: number;
  chars: number;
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

function listOversizedScopes(target: Target, keep: number): OversizedScope[] {
  const rows = db
    .query(
      `SELECT t.session_id AS sessionId,
              t.client_request_id AS clientRequestId,
              COUNT(*) AS total,
              COALESCE(SUM(LENGTH(t.${target.dataCol})), 0) AS chars
         FROM ${target.table} t
        WHERE t.client_request_id IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM sessions s
             WHERE s.id = t.session_id
               AND s.state_status NOT IN ('running','paused')
          )
        GROUP BY t.session_id, t.client_request_id
       HAVING COUNT(*) > ?
        ORDER BY total DESC`,
    )
    .all(keep) as OversizedScope[];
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

/**
 * 模式 B 的删除：每个 scope 只保留**最新** `keep` 条（按 `seq` 升序删最旧）。
 *
 * 为什么按 `seq` 而不是时间：`seq` 是 flush 时按会话单调分配的，同一 scope 内的
 * 事件先后完全由它表达；时间戳只有毫秒精度，密集 delta 会并列。
 */
async function deleteExcessRows(
  target: Target,
  scopes: readonly OversizedScope[],
  keep: number,
): Promise<number> {
  let deletedTotal = 0;
  let batches = 0;
  for (const scope of scopes) {
    let remaining = scope.total - keep;
    while (remaining > 0) {
      const limit = Math.min(BATCH_ROWS, remaining);
      let changes = 0;
      db.exec('BEGIN IMMEDIATE');
      try {
        changes = db
          .query(
            `DELETE FROM ${target.table}
              WHERE rowid IN (
                SELECT rowid FROM ${target.table}
                 WHERE session_id = ? AND client_request_id = ?
                 ORDER BY seq ASC, id ASC
                 LIMIT ?
              )`,
          )
          .run(scope.sessionId, scope.clientRequestId, limit).changes;
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      if (changes === 0) break;
      deletedTotal += changes;
      remaining -= changes;
      batches += 1;
      if (batches % CHECKPOINT_EVERY_BATCHES === 0) {
        try {
          db.exec('PRAGMA wal_checkpoint(PASSIVE)');
        } catch {
          /* checkpoint 是尽力而为：失败不影响删除，WAL 会在下一轮自动重试 */
        }
      }
      await sleep(BATCH_PAUSE_MS);
    }
  }
  return deletedTotal;
}

function readSizeSnapshot(): { freelistPages: number; pageSize: number; walBytes: number } {
  const freelist = db.query('PRAGMA freelist_count').get() as { freelist_count: number };
  const pageSize = db.query('PRAGMA page_size').get() as { page_size: number };
  let walBytes = 0;
  try {
    const walPath = `${DB_PATH}-wal`;
    if (existsSync(walPath)) walBytes = statSync(walPath).size;
  } catch {
    /* WAL 大小只是展示信息，读不到就显示 0 */
  }
  return {
    freelistPages: freelist.freelist_count,
    pageSize: pageSize.page_size,
    walBytes,
  };
}

console.log(`数据库：${DB_PATH}`);
console.log(`模式：${dryRun ? 'DRY-RUN（只读，不删）' : 'APPLY（真删）'}`);
console.log(
  rowCapMode
    ? `保留策略：每个 scope 保留最新 ${keepRowsPerScope} 条（按 seq 删最旧）`
    : `保留策略：最近 ${KEEP_DAYS} 天（cutoff = ${new Date(cutoff).toISOString()}）`,
);
console.log('');

let plannedRows = 0;
let plannedBytes = 0;

if (rowCapMode) {
  const plans: Array<{ target: Target; scopes: OversizedScope[] }> = [];
  for (const target of TARGETS) {
    const scopes = listOversizedScopes(target, keepRowsPerScope);
    let rows = 0;
    let bytes = 0;
    for (const scope of scopes) {
      const excess = scope.total - keepRowsPerScope;
      rows += excess;
      // 按该 scope 的平均行长估算要删的字节数（比全表扫描便宜得多）。
      if (scope.total > 0) bytes += (scope.chars / scope.total) * excess;
    }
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
  if (plannedRows === 0) {
    console.log(`\n没有任何 scope 超过 ${keepRowsPerScope} 行，无需处理。`);
    db.close();
    process.exit(0);
  }

  if (dryRun) {
    console.log('\nDRY-RUN 结束，未做任何修改。加 --apply 执行。');
    db.close();
    process.exit(0);
  }

  console.log('\n开始分批裁剪…');
  const before = readSizeSnapshot();
  const startedAt = Date.now();
  let totalDeleted = 0;
  for (const plan of plans) {
    const deleted = await deleteExcessRows(plan.target, plan.scopes, keepRowsPerScope);
    totalDeleted += deleted;
    console.log(
      `${plan.target.label}: 已删除 ${deleted} 行（累计 ${totalDeleted}，` +
        `已耗时 ${((Date.now() - startedAt) / 1000).toFixed(1)}s）`,
    );
  }
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } catch {
    /* 有活跃读者时 TRUNCATE 会失败：留一个 PASSIVE 的机会，不阻断收尾 */
    try {
      db.exec('PRAGMA wal_checkpoint(PASSIVE)');
    } catch {
      /* 同上：checkpoint 失败只是「文件暂时不缩小」，数据已经删掉了 */
    }
  }
  const after = readSizeSnapshot();
  console.log(
    `\n裁剪完成：共 ${totalDeleted} 行，耗时 ${((Date.now() - startedAt) / 1000).toFixed(1)}s`,
  );
  console.log(
    `freelist: ${before.freelistPages} → ${after.freelistPages} 页` +
      `（≈${(((after.freelistPages - before.freelistPages) * after.pageSize) / MB).toFixed(0)}MB 待回收）`,
  );
  console.log(`WAL: ≈${(after.walBytes / MB).toFixed(0)}MB`);
  db.close();

  console.log('');
  console.log('注意：DELETE 只是把页标记为空闲，文件不会变小。回收空间需要 VACUUM：');
  console.log('  · 在线执行 `PRAGMA incremental_vacuum`（需 auto_vacuum=incremental，本库未开启）');
  console.log(
    `  · 或停网关后执行 \`VACUUM\`（独占，需约 ${((after.freelistPages * after.pageSize) / MB).toFixed(0)}MB 临时空间）`,
  );
  process.exit(0);
}

// ─── 模式 A：按 scope 时间整段淘汰（原行为） ───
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
