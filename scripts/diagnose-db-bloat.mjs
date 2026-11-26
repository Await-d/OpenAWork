#!/usr/bin/env node
/**
 * openAwork.db 体积体检（全程只读，不修改任何数据）。
 *
 * 用法：
 *   node scripts/diagnose-db-bloat.mjs <openAwork.db 路径> [--allow-write-open]
 *
 * 为什么需要它：`session_run_events` / `session_entry` 逐 delta 落库，长期运行后
 * 是全库体积的主要来源；但「到底是活数据大、索引冗余、还是删除后没回收」这三种
 * 情况的处置完全不同，必须先量化再动手。
 *
 * 说明：
 *   - 默认必须以 readOnly 打开成功才继续。WAL 库在 -shm 缺失或不可写时 readOnly
 *     必然失败（构造成功但后续查询全报 read-only），此时请「在网关运行中执行」，
 *     或显式加 --allow-write-open（以可写模式打开再置 PRAGMA query_only=ON，可能
 *     创建 -wal/-shm，但不写入任何数据）。
 *   - dbstat 需要遍历全库页，9GB 级库数十秒属正常。
 */
import { DatabaseSync } from 'node:sqlite';
import { statSync } from 'node:fs';

const dbPath = process.argv[2];
const allowWriteOpen = process.argv.includes('--allow-write-open');
if (!dbPath) {
  console.error(
    '用法: node scripts/diagnose-db-bloat.mjs <openAwork.db 路径> [--allow-write-open]',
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

function fmtNum(value) {
  return Number(value ?? 0).toLocaleString('en-US');
}

function fileSize(path) {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

/** readOnly 打开是否**真的**可用：WAL 库缺 -shm 时构造成功但后续查询全报只读。 */
function probe(db) {
  db.prepare('SELECT COUNT(*) AS n FROM sqlite_master').get();
}

function openForDiagnosis(path) {
  let readOnlyError;
  try {
    const db = new DatabaseSync(path, { readOnly: true });
    probe(db);
    return { db, mode: 'readOnly' };
  } catch (error) {
    readOnlyError = error.message;
  }
  if (!allowWriteOpen) {
    console.error(
      `\nreadOnly 打开失败：${readOnlyError}\n` +
        'WAL 库在 -shm 缺失或不可写时无法只读打开。请二选一：\n' +
        '  1) 在网关运行中执行本脚本；\n' +
        '  2) 加 --allow-write-open（可写模式打开 + PRAGMA query_only=ON，不写入数据）。',
    );
    process.exit(2);
  }
  const db = new DatabaseSync(path);
  db.exec('PRAGMA query_only=ON');
  try {
    probe(db);
  } catch (error) {
    console.error(
      `\n可写打开后仍失败：${error.message}\n` +
        '通常意味着库文件或其所在目录不可写（WAL 模式需要创建 -wal/-shm）。\n' +
        '请以库属主身份执行，或先把库复制到可写目录再诊断。',
    );
    process.exit(2);
  }
  return { db, mode: `query_only（可写打开；readOnly 失败：${readOnlyError}）` };
}

function section(title) {
  console.log(`\n${'='.repeat(72)}\n${title}\n${'='.repeat(72)}`);
}

function tableExists(db, name) {
  return Boolean(db.prepare('SELECT 1 FROM sqlite_master WHERE name = ?').get(name));
}

function one(db, sql, params = []) {
  try {
    return db.prepare(sql).get(...params);
  } catch (error) {
    return { __error: error.message };
  }
}

function all(db, sql, params = []) {
  try {
    return db.prepare(sql).all(...params);
  } catch (error) {
    return [{ __error: error.message }];
  }
}

console.log(`数据库: ${dbPath}`);
console.log(`主库文件: ${fmtBytes(fileSize(dbPath))}`);
console.log(`-wal : ${fmtBytes(fileSize(`${dbPath}-wal`))}`);
console.log(`-shm : ${fmtBytes(fileSize(`${dbPath}-shm`))}`);

const { db, mode } = openForDiagnosis(dbPath);
console.log(`打开模式: ${mode}`);

// ── 1. 页与回收状态 ──
section('1. 文件 / 页 / 空闲页（决定「一次 VACUUM 能缩多少」）');
const ps = one(db, 'PRAGMA page_size').page_size ?? 4096;
const pc = one(db, 'PRAGMA page_count').page_count ?? 0;
const fl = one(db, 'PRAGMA freelist_count').freelist_count ?? 0;
console.log(`page_size=${ps}  page_count=${fmtNum(pc)}  freelist_count=${fmtNum(fl)}`);
console.log(`逻辑总页 = ${fmtBytes(pc * ps)}  空闲页 = ${fmtBytes(fl * ps)}`);
console.log(
  `空闲页占比 = ${pc > 0 ? ((fl / pc) * 100).toFixed(1) : '0'}%  ← 越高说明「删了但没归还」，VACUUM 收益越大`,
);
console.log(
  `auto_vacuum=${one(db, 'PRAGMA auto_vacuum').auto_vacuum ?? '?'}（0=NONE 1=FULL 2=INCREMENTAL）  ` +
    `journal_mode=${one(db, 'PRAGMA journal_mode').journal_mode ?? '?'}  ` +
    `encoding=${one(db, 'PRAGMA encoding').encoding ?? '?'}`,
);

// ── 2. 空间构成 ──
section('2. 空间构成（dbstat，按对象聚合，Top 25）');
const totalTracked = one(db, 'SELECT SUM(pgsize) AS bytes FROM dbstat').bytes ?? 0;
const kinds = new Map(all(db, 'SELECT name, type FROM sqlite_master').map((r) => [r.name, r.type]));
const dbstatRows = all(
  db,
  `SELECT name AS object_name, SUM(pgsize) AS bytes
     FROM dbstat GROUP BY name ORDER BY bytes DESC LIMIT 25`,
);
if (dbstatRows[0]?.__error) {
  console.log(`dbstat 不可用: ${dbstatRows[0].__error}`);
} else {
  console.log('对象'.padEnd(44) + '类型'.padEnd(8) + '大小'.padStart(10) + '占比'.padStart(9));
  for (const row of dbstatRows) {
    const share = totalTracked > 0 ? ((row.bytes / totalTracked) * 100).toFixed(1) : '0';
    console.log(
      String(row.object_name).slice(0, 44).padEnd(44) +
        String(kinds.get(row.object_name) ?? '?').padEnd(8) +
        fmtBytes(row.bytes).padStart(10) +
        `${share}%`.padStart(9),
    );
  }
  console.log(`\n合计（dbstat）: ${fmtBytes(totalTracked)}`);
}

// ── 3. session_run_events 体检 ──
section('3. session_run_events 体检');
if (!tableExists(db, 'session_run_events')) {
  console.log('表不存在。');
} else {
  const basic = one(
    db,
    `SELECT COUNT(*) AS rows,
            SUM(octet_length(payload_json)) AS payload_bytes,
            AVG(octet_length(payload_json)) AS avg_payload,
            MAX(octet_length(payload_json)) AS max_payload,
            COUNT(DISTINCT session_id) AS sessions,
            COUNT(DISTINCT client_request_id) AS scopes,
            SUM(CASE WHEN client_request_id IS NULL THEN 1 ELSE 0 END) AS unscoped_rows
       FROM session_run_events`,
  );
  console.log(
    `行数: ${fmtNum(basic.rows)}   涉及会话: ${fmtNum(basic.sessions)}   scope 数: ${fmtNum(basic.scopes)}`,
  );
  console.log(
    `payload 合计: ${fmtBytes(basic.payload_bytes)}  平均: ${fmtBytes(basic.avg_payload)}  最大: ${fmtBytes(basic.max_payload)}`,
  );
  console.log(
    `无 client_request_id 的 legacy 行: ${fmtNum(basic.unscoped_rows)}（永不参与 prune）`,
  );

  console.log('\n-- 按 event_type 分布（Top 10）--');
  for (const row of all(
    db,
    `SELECT event_type, COUNT(*) AS rows, SUM(octet_length(payload_json)) AS bytes
       FROM session_run_events GROUP BY event_type ORDER BY rows DESC LIMIT 10`,
  )) {
    console.log(
      `  ${String(row.event_type).padEnd(22)}${fmtNum(row.rows).padStart(12)} 行  ${fmtBytes(row.bytes).padStart(10)}`,
    );
  }

  console.log('\n-- 行数最多的 5 个会话 --');
  for (const row of all(
    db,
    `SELECT session_id, COUNT(*) AS rows, COUNT(DISTINCT client_request_id) AS scopes
       FROM session_run_events GROUP BY session_id ORDER BY rows DESC LIMIT 5`,
  )) {
    console.log(
      `  ${row.session_id}  ${fmtNum(row.rows).padStart(10)} 行  ${fmtNum(row.scopes).padStart(4)} 个 scope`,
    );
  }

  const scopeStat = one(
    db,
    `SELECT AVG(scope_count) AS avg_scopes, MAX(scope_count) AS max_scopes,
            SUM(CASE WHEN scope_count > 50 THEN 1 ELSE 0 END) AS over_cap
       FROM (SELECT session_id, COUNT(DISTINCT client_request_id) AS scope_count
               FROM session_run_events GROUP BY session_id)`,
  );
  console.log(
    `\n每会话 scope 数: 平均 ${Number(scopeStat.avg_scopes ?? 0).toFixed(1)}  最大 ${fmtNum(scopeStat.max_scopes)}  超过 50 的会话数 ${fmtNum(scopeStat.over_cap)}`,
  );
  console.log(
    '  ↑ 超过 50 = 该会话的 retention 从未收缩（prune 只在「该会话被再次写入」时才触发）',
  );

  const dormant = one(
    db,
    `SELECT COUNT(*) AS rows, COUNT(DISTINCT e.session_id) AS sessions
       FROM session_run_events e JOIN sessions s ON s.id = e.session_id
      WHERE s.updated_at < datetime('now', '-30 day')`,
  );
  console.log(
    dormant.__error
      ? `沉睡会话统计失败: ${dormant.__error}`
      : `\n30 天未活动会话占用: ${fmtNum(dormant.rows)} 行（${fmtNum(dormant.sessions)} 个会话）← 不会被自动回收`,
  );

  const redundant = one(
    db,
    `SELECT SUM(octet_length(COALESCE(user_id,'')) + octet_length(COALESCE(created_at,''))
              + octet_length(COALESCE(event_id,'')) + octet_length(COALESCE(run_id,''))) AS bytes
       FROM session_run_events`,
  );
  if (!redundant.__error) {
    console.log(
      `\n只写不读的 4 列（user_id/created_at/event_id/run_id）合计: ${fmtBytes(redundant.bytes)}（不含页开销）`,
    );
  }
}

// ── 4. session_entry 体检 ──
section('4. session_entry 体检（与 run_events 双写同源 delta）');
if (!tableExists(db, 'session_entry')) {
  console.log('表不存在。');
} else {
  const basic = one(
    db,
    `SELECT COUNT(*) AS rows, SUM(octet_length(data)) AS payload_bytes,
            COUNT(DISTINCT session_id) AS sessions, COUNT(DISTINCT client_request_id) AS scopes
       FROM session_entry`,
  );
  console.log(
    `行数: ${fmtNum(basic.rows)}  会话: ${fmtNum(basic.sessions)}  scope: ${fmtNum(basic.scopes)}  payload 合计: ${fmtBytes(basic.payload_bytes)}`,
  );
  console.log('\n-- 按 type 分布（Top 8）--');
  for (const row of all(
    db,
    `SELECT type, COUNT(*) AS rows, SUM(octet_length(data)) AS bytes
       FROM session_entry GROUP BY type ORDER BY rows DESC LIMIT 8`,
  )) {
    console.log(
      `  ${String(row.type).padEnd(22)}${fmtNum(row.rows).padStart(12)} 行  ${fmtBytes(row.bytes).padStart(10)}`,
    );
  }
  const dormant = one(
    db,
    `SELECT COUNT(*) AS rows FROM session_entry e JOIN sessions s ON s.id = e.session_id
      WHERE s.updated_at < datetime('now', '-30 day')`,
  );
  if (!dormant.__error) {
    console.log(`\n30 天未活动会话占用: ${fmtNum(dormant.rows)} 行`);
  }
  const scopeStat = one(
    db,
    `SELECT AVG(scope_count) AS avg_scopes, MAX(scope_count) AS max_scopes,
            SUM(CASE WHEN scope_count > 50 THEN 1 ELSE 0 END) AS over_cap
       FROM (SELECT session_id, COUNT(DISTINCT client_request_id) AS scope_count
               FROM session_entry GROUP BY session_id)`,
  );
  if (!scopeStat.__error) {
    console.log(
      `每会话 scope 数: 平均 ${Number(scopeStat.avg_scopes ?? 0).toFixed(1)}  最大 ${fmtNum(scopeStat.max_scopes)}  超过 50 的会话数 ${fmtNum(scopeStat.over_cap)}`,
    );
  }
}

// ── 5. 其他候选大表 ──
section('5. 其他表行数速览');
const candidates = [
  'session_messages',
  'session_messages_fts',
  'event_log',
  'audit_logs',
  'request_workflow_logs',
  'permission_decision_logs',
  'notifications',
  'sessions',
];
for (const table of candidates) {
  if (!tableExists(db, table)) continue;
  const row = one(db, `SELECT COUNT(*) AS rows FROM ${table}`);
  console.log(`  ${table.padEnd(28)}${fmtNum(row.rows).padStart(14)} 行`);
}

console.log('\n完成。以上为只读统计，未修改任何数据。');
db.close();
