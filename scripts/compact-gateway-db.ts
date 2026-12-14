/**
 * 生成网关 SQLite 的紧凑副本（`VACUUM INTO`）。
 *
 * ## 为什么不在网关进程里做
 *
 * `VACUUM` 是同步、不可中断的整库重写：10 GB 量级要跑几分钟，期间事件循环完全占死。
 * 放在设置页的按钮里，等于让一次点击把全站所有会话卡住。所以它必须是**独立进程**：
 * 源库只被只读打开，网关继续正常读写（WAL 模式下 `VACUUM INTO` 读到的是某个一致性
 * 快照，不会阻塞写入）。
 *
 * ## 用法
 *
 *   bun scripts/compact-gateway-db.ts
 *   bun scripts/compact-gateway-db.ts /path/to/openAwork.db /path/to/openAwork.compact.db
 *
 * 源库默认取 `OPENAWORK_DATA_DIR`（未设置时用 `~/.local/share/OpenAWork/native-gateway/data`）。
 * 目标默认与源同目录，文件名带时间戳 —— 不覆盖任何已有文件。
 *
 * ## 替换（需要停网关，交给用户自己执行）
 *
 *   1. 停止网关
 *   2. mv openAwork.db openAwork.db.old && mv openAwork.compact-<ts>.db openAwork.db
 *   3. 删除 openAwork.db-wal / openAwork.db-shm（旧 WAL 属于旧文件，不能留）
 *   4. 启动网关，确认一切正常后删除 openAwork.db.old
 *
 * 脚本只做第 0 步（生成副本）并打印上面这段，**不会**自动替换 —— 替换是不可逆的，
 * 且必须发生在网关停止时。
 */

import { Database } from 'bun:sqlite';
import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** exponent;
  return `${value >= 100 || exponent === 0 ? Math.round(value) : value.toFixed(1)} ${units[exponent]}`;
}

function defaultDataDir(): string {
  return (
    process.env['OPENAWORK_DATA_DIR'] ??
    join(homedir(), '.local', 'share', 'OpenAWork', 'native-gateway', 'data')
  );
}

const sourcePath = process.argv[2] ?? join(defaultDataDir(), 'openAwork.db');
const stamp = new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19);
const targetPath = process.argv[3] ?? join(defaultDataDir(), `openAwork.compact-${stamp}.db`);

if (!existsSync(sourcePath)) {
  console.error(`源数据库不存在：${sourcePath}`);
  process.exit(1);
}
if (existsSync(targetPath)) {
  // `VACUUM INTO` 不允许目标已存在；这里先拦住，避免 SQLite 抛出难读的底层错误。
  console.error(`目标文件已存在，拒绝覆盖：${targetPath}`);
  process.exit(1);
}

const before = statSync(sourcePath).size;
console.log(`源库：${sourcePath}（${formatBytes(before)}）`);
console.log(`目标：${targetPath}`);
console.log('开始生成紧凑副本……（只读源库，网关可继续运行）');

const startedAt = Date.now();
const db = new Database(sourcePath, { readonly: true });
try {
  // 参数化在这里不可用：VACUUM INTO 的目标必须是字面量路径。
  db.exec(`VACUUM INTO '${targetPath.replace(/'/g, "''")}'`);
} finally {
  db.close();
}

const after = statSync(targetPath).size;
const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
const saved = before - after;
const ratio = before > 0 ? ((saved / before) * 100).toFixed(1) : '0';

console.log(`完成，用时 ${elapsed}s`);
console.log(
  `紧凑副本：${formatBytes(after)}（原 ${formatBytes(before)}，回收 ${formatBytes(saved)} / ${ratio}%）`,
);
console.log('');
console.log('替换步骤（需要短暂停止网关，请自行选择窗口）：');
console.log(`  1. 停止网关`);
console.log(`  2. cd ${join(targetPath, '..')}`);
console.log(`  3. mv openAwork.db openAwork.db.old`);
console.log(`  4. mv ${targetPath.split('/').pop()} openAwork.db`);
console.log('  5. rm -f openAwork.db-wal openAwork.db-shm');
console.log('  6. 启动网关，确认会话列表与历史消息正常');
console.log('  7. 确认无误后删除 openAwork.db.old');
