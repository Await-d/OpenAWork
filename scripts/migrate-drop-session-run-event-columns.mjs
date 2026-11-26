#!/usr/bin/env node
/**
 * `session_run_events` 删列 + VACUUM（维护窗口脚本）。
 *
 * ⚠️ **必须在网关停止时执行**，且执行前先备份。
 *
 * 为什么必须停机：`ALTER TABLE ... DROP COLUMN`（SQLite 3.35+）是**整表重写**
 * ——内部建新表 → 拷全量数据 → 删旧表 → 改名。9.2 GB 的表意味着约 9 GB 的额外
 * 磁盘占用和一次完整读写。期间任何写入都可能与之争锁（`busy_timeout` 只有 5s），
 * 且重写完成后旧连接持有的页映射失效。
 *
 * 为什么必须和 VACUUM 合并做：`DROP COLUMN` 与 `VACUUM` 各自的成本都是「整表重写」，
 * 分两次做等于付两遍。
 *
 * 删的四列（`user_id` / `created_at` / `event_id` / `run_id`）在代码里**从不被读取**
 * ——已逐个核对 `session-run-events.ts`、`session-run-event-replay.ts`、
 * `session-delete-recovery-statements.ts` 的全部 SELECT，也不在任何索引里。
 * 它们只占行存储体积（参照库实测 163 MB / 126 万行，约占总 payload 的 45%），
 * 而 `payload_json` 里本就带着 `eventId` / `runId`。
 *
 * 用法：
 *   # 1) 备份（可在网关运行中做，不阻塞）
 *   node scripts/migrate-drop-session-run-event-columns.mjs <openAwork.db> --backup-only
 *
 *   # 2) 停网关后执行删列 + VACUUM
 *   node scripts/migrate-drop-session-run-event-columns.mjs <openAwork.db> --apply
 *
 *   # 3) 只看计划，不改任何东西
 *   node scripts/migrate-drop-session-run-event-columns.mjs <openAwork.db> --dry-run
 */

import { DatabaseSync } from 'node:sqlite';
import { statSync, statfsSync } from 'node:fs';

const DB_PATH = process.argv[2];
const APPLY = process.argv.includes('--apply');
const DRY_RUN = process.argv.includes('--dry-run') || !APPLY;
const BACKUP_ONLY = process.argv.includes('--backup-only');

/** 只写不读的四列。顺序无关紧要，但保持稳定便于比对输出。 */
const REDUNDANT_COLUMNS = ['user_id', 'created_at', 'event_id', 'run_id'];

/**
 * 需要回收的冗余索引。
 *
 * `idx_session_run_events_request_latest` 是带 `COALESCE(seq, ...)` 表达式的
 * 历史索引，**没有任何查询在用**（全仓只有建它和删它的两行代码）。生产库上它
 * 占了 835 MB——比它「服务」的查询还大。`infra/db.ts` 已经不再创建它，但那只
 * 影响新库；存量库必须由本脚本显式回收。
 *
 * DROP INDEX 不重写表，只释放该索引的页，成本远低于删列。
 */
const REDUNDANT_INDEXES = ['idx_session_run_events_request_latest'];

if (!DB_PATH) {
  console.error(
    '用法: node scripts/migrate-drop-session-run-event-columns.mjs <openAwork.db> ' +
      '[--dry-run | --backup-only | --apply]',
  );
  process.exit(1);
}

function fmtBytes(bytes) {
  if (!Number.isFinite(bytes)) return 'n/a';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(unit === 0 ? 0 : 2)} ${units[unit]}`;
}

function fileSize(path) {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

console.log(`数据库: ${DB_PATH}`);
console.log(`当前体积: ${fmtBytes(fileSize(DB_PATH))}`);
console.log(`模式: ${BACKUP_ONLY ? '仅备份' : DRY_RUN ? '演练（不修改）' : '执行'}`);

const db = new DatabaseSync(DB_PATH);
// 重写期间不要 WAL：DROP COLUMN / VACUUM 在 WAL 下会额外维护 -wal 文件，
// 9 GB 级表上等于多一份临时日志。结束后恢复 WAL。
const originalJournalMode = db.prepare('PRAGMA journal_mode').get()?.journal_mode ?? 'wal';
console.log(`原 journal_mode: ${originalJournalMode}`);

function columnNames(table) {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all();
  return rows.map((row) => String(row.name));
}

/**
 * 前置完整性校验——`--apply` 没有它就不安全。
 *
 * `DROP COLUMN` 是「建新表 → 拷全量 → 删旧表 → 改名」，`VACUUM` 是「逐页重写」。
 * 两者都会**把库里已有的结构错误固化下来**：一个「同一页被两个 B-tree 引用」的库，
 * 重写时会把这个冲突原样（甚至更严重地）复制进新文件，原本还能读的数据就此不可恢复。
 * 已经损坏的库只能先恢复备份，绝不能在上面做表重写。
 *
 * 用 `quick_check` 而不是 `integrity_check`：前者跳过最贵的索引逐项比对，
 * 9 GB 库上是「秒级 vs 分钟级」的差别，而它能抓到的错误类型（页引用错乱、
 * freelist 损坏、rowid 乱序）已经覆盖了真正会让重写出事的那些。
 *
 * 分别在两个时机调用：
 * 1. **校验目标库本身**（每次运行）——库本来就不能碰就直接退出；
 * 2. **校验刚做出来的备份**（仅 `--backup-only`）——备份是唯一的退路，
 *    一个不一致的备份等于没有备份，必须当场证明它可用。
 */
function quickCheck(database, label) {
  const row = database.prepare('PRAGMA quick_check').get();
  const result = row?.quick_check ?? '(unknown)';
  if (result === 'ok') {
    console.log(`  ${label}: ok`);
    return true;
  }
  console.error(`\n⚠️ ${label} 完整性校验未通过：`);
  console.error(String(result).split('\n').slice(0, 20).join('\n'));
  return false;
}

console.log('\n前置完整性校验（quick_check）');
if (!quickCheck(db, '目标库')) {
  console.error(
    '\n拒绝继续：数据库本身已损坏，在其上做 DROP COLUMN / VACUUM 会把结构错误固化。\n' +
      '请先恢复到一份健康的备份，再重跑本脚本。',
  );
  db.close();
  process.exit(4);
}

const before = columnNames('session_run_events');
const present = REDUNDANT_COLUMNS.filter((column) => before.includes(column));
const missing = REDUNDANT_COLUMNS.filter((column) => !before.includes(column));

const indexesBefore = db
  .prepare(
    "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'session_run_events'",
  )
  .all()
  .map((row) => String(row.name));
const indexesPresent = REDUNDANT_INDEXES.filter((name) => indexesBefore.includes(name));

console.log(`\nsession_run_events 现有列 (${before.length}): ${before.join(', ')}`);
console.log(`待删除且存在: ${present.length > 0 ? present.join(', ') : '(无)'}`);
console.log(`已不存在（幂等跳过）: ${missing.length > 0 ? missing.join(', ') : '(无)'}`);
console.log(`现有索引: ${indexesBefore.join(', ') || '(无)'}`);
console.log(`待删除冗余索引: ${indexesPresent.length > 0 ? indexesPresent.join(', ') : '(无)'}`);

if (BACKUP_ONLY) {
  const backupPath = `${DB_PATH}.backup-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  console.log(`\n备份到: ${backupPath}`);
  const startedAt = performance.now();
  // VACUUM INTO 生成一致的快照，比 cp 安全（cp 可能拷到写了一半的页）。
  db.exec(`VACUUM INTO '${backupPath.replace(/'/g, "''")}'`);
  console.log(
    `备份完成：${fmtBytes(fileSize(backupPath))}（${Math.round(performance.now() - startedAt)} ms）`,
  );
  // 备份是唯一的退路。一个不一致的备份等于没有备份，而「以为有备份」比
  // 「知道没备份」更危险——所以当场证明它可用，而不是等到需要回滚时才发现。
  console.log('\n校验备份可用性');
  const verifyDb = new DatabaseSync(backupPath, { readOnly: true });
  const backupOk = quickCheck(verifyDb, '备份文件');
  verifyDb.close();
  db.close();
  if (!backupOk) {
    console.error('\n⚠️ 备份不一致，请勿用它做恢复；请排查源库后重新备份。');
    process.exit(4);
  }
  console.log('\n备份可用。下一步：停网关 → --apply。');
  process.exit(0);
}

if (present.length === 0) {
  console.log('\n四列均已不存在，无需删列。仍会执行 VACUUM 回收空闲页。');
}

const pageCountBefore = db.prepare('PRAGMA page_count').get()?.page_count ?? 0;
const freelistBefore = db.prepare('PRAGMA freelist_count').get()?.freelist_count ?? 0;
const pageSize = db.prepare('PRAGMA page_size').get()?.page_size ?? 4096;
console.log(
  `\n页: page_count=${pageCountBefore} freelist=${freelistBefore} page_size=${pageSize}` +
    `（空闲 ${fmtBytes(freelistBefore * pageSize)}）`,
);

/**
 * 磁盘空间预检——2026-11-24 在真实 9.2 GB 库上踩到的坑。
 *
 * 实测峰值占用由两段构成，**不是**一条简单的「1.2× 库体积」：
 * 1. `DROP COLUMN` 期间留下回滚日志（观测到约 2 GB 的 `-journal`）；
 * 2. `VACUUM` 需要**完整的库大小**作为临时新文件——这一步是先写新文件、再删旧的，
 *    所以「已有库占 X」意味着还需要 X。
 *
 * 在只剩 7.6 GB 空闲的盘上对 9.2 GB 库执行，就是 `SQLITE_FULL`：
 * 四列全删成功（约 71 s），VACUUM 直接失败。
 *
 * 检查放在 DRY_RUN 判断之前，演练模式也会提示——这才是它最有价值的时机：
 * 让人在有时间腾空间的时候发现，而不是在停机窗口里。
 *
 * 用 `statfsSync` 而不是调 `df`：不依赖外部命令，且能精确拿到本文件所在文件系统。
 */
function availableBytes(path) {
  try {
    const stats = statfsSync(path);
    return stats.bavail * stats.bsize;
  } catch {
    return null;
  }
}

/** VACUUM 的临时空间需求 ≈ 当前库体积；删列期间的回滚日志另需一部分。 */
function estimateRequiredBytes(dbBytes) {
  return dbBytes * 1.1;
}

const dbBytes = fileSize(DB_PATH);
const requiredBytes = estimateRequiredBytes(dbBytes);
const freeBytes = availableBytes(DB_PATH);
console.log(`\n磁盘空间检查`);
console.log(`  库体积:   ${fmtBytes(dbBytes)}`);
console.log(`  预计峰值: ${fmtBytes(requiredBytes)}（VACUUM 需完整副本 + 删列回滚日志）`);
if (freeBytes === null) {
  console.log('  可用空间: (无法探测，跳过检查)');
} else {
  console.log(`  可用空间: ${fmtBytes(freeBytes)}`);
  if (freeBytes < requiredBytes) {
    console.error(
      `\n⚠️ 磁盘空间不足：需要约 ${fmtBytes(requiredBytes)}，当前仅 ${fmtBytes(freeBytes)}。` +
        `\n   VACUUM 会在最后一步失败并留下「列已删但空间未回收」的中间态。` +
        `\n   （该中间态是安全的：列删除本身已提交、数据完整，只是库文件没缩容。）`,
    );
    if (!BACKUP_ONLY && !DRY_RUN) {
      db.close();
      process.exit(5);
    }
    console.log('   （演练/备份模式继续，但 --apply 会被拒绝）');
  }
}

if (DRY_RUN) {
  console.log('\n[演练] 将执行：');
  if (originalJournalMode !== 'delete') console.log('  PRAGMA journal_mode=DELETE;');
  for (const name of indexesPresent) {
    console.log(`  DROP INDEX ${name};`);
  }
  for (const column of present) {
    console.log(`  ALTER TABLE session_run_events DROP COLUMN ${column};`);
  }
  console.log('  VACUUM;');
  if (originalJournalMode !== 'delete')
    console.log(`  PRAGMA journal_mode=${originalJournalMode};`);
  console.log('\n[演练] 结束。加 --apply 真正执行（务必先停网关并完成 --backup-only）。');
  db.close();
  process.exit(0);
}

// ─── 真正执行 ───
console.log('\n[1/4] 关闭 WAL');
db.exec('PRAGMA journal_mode=DELETE');

// 先删索引：DROP INDEX 不重写表，先做能把「表重写」的体积基数降下来，
// 后面的 DROP COLUMN 备份/临时空间也随之变小。
console.log('[2/4] 回收冗余索引');
if (indexesPresent.length === 0) {
  console.log('  (无，跳过)');
}
for (const name of indexesPresent) {
  const startedAt = performance.now();
  db.exec(`DROP INDEX IF EXISTS ${name}`);
  console.log(`  - ${name} 已删除（${Math.round(performance.now() - startedAt)} ms）`);
}

console.log('[3/4] 删列（整表重写，耗时与表体积成正比）');
for (const column of present) {
  const startedAt = performance.now();
  db.exec(`ALTER TABLE session_run_events DROP COLUMN ${column}`);
  console.log(`  - ${column} 已删除（${Math.round(performance.now() - startedAt)} ms）`);
}

console.log('[4/4] VACUUM');
const vacuumStartedAt = performance.now();
db.exec('VACUUM');
console.log(`  VACUUM 完成（${Math.round(performance.now() - vacuumStartedAt)} ms）`);

if (originalJournalMode !== 'delete') {
  db.exec(`PRAGMA journal_mode=${originalJournalMode}`);
}

const after = columnNames('session_run_events');
const pageCountAfter = db.prepare('PRAGMA page_count').get()?.page_count ?? 0;
const freelistAfter = db.prepare('PRAGMA freelist_count').get()?.freelist_count ?? 0;
const integrity = db.prepare('PRAGMA integrity_check').get();

console.log('\n=== 结果 ===');
console.log(`列 (${after.length}): ${after.join(', ')}`);
const indexesAfter = db
  .prepare(
    "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'session_run_events'",
  )
  .all()
  .map((row) => String(row.name));
console.log(`索引: ${indexesAfter.join(', ') || '(无)'}`);
console.log(`page_count: ${pageCountBefore} → ${pageCountAfter}`);
console.log(`freelist:   ${freelistBefore} → ${freelistAfter}`);
console.log(`文件体积:   ${fmtBytes(pageCountBefore * pageSize)} → ${fmtBytes(fileSize(DB_PATH))}`);
console.log(`integrity_check: ${integrity?.integrity_check ?? '(unknown)'}`);
if (integrity?.integrity_check !== 'ok') {
  console.error('\n⚠️ integrity_check 未通过，请从备份恢复。');
  process.exit(3);
}

db.close();
console.log('\n完成。可以启动网关（代码已兼容「列已删」的 schema）。');
