/**
 * 网关侧的 SQLite journal 模式接线。
 *
 * **判定逻辑不在这里**：`isNetworkFileSystem` / `resolveJournalMode` / `effectiveDbPath` /
 * `describeJournalDecision` 都住在 `@openAwork/platform-adapter` 的 `sqlite-journal.ts`。
 * 原因是它必须同时被 `packages/agent-core`（better-sqlite3）使用，而 agent-core 不允许
 * 反向依赖 services —— 只能把判定下沉到一个双方都依赖的包。这里只做三件网关特有的事：
 *
 * 1. 把选出来的模式**落到具体的 db 句柄**上（`applyJournalMode`，含 TRUNCATE 的安全切换）；
 * 2. 启动时打**一行**决策日志（运维要能看出这台机器为什么没用 WAL）；
 * 3. 网络挂载上首次改用 per-host 文件时提醒运维「旧库不会被自动接管」。
 */

import { existsSync } from 'node:fs';
import {
  describeJournalDecision,
  effectiveDbPath,
  isNetworkFileSystem,
  journalModeAssignment,
  journalModePragma,
  resolveJournalMode,
  sanitizeHostDiscriminator,
} from '@openAwork/platform-adapter';
import type {
  JournalDecision,
  JournalDecisionReason,
  SqliteJournalMode,
  StatfsTypeReader,
} from '@openAwork/platform-adapter';
import { logGatewayInfo, logGatewayWarn } from './gateway-logger.js';

export {
  describeJournalDecision,
  effectiveDbPath,
  isNetworkFileSystem,
  journalModeAssignment,
  journalModePragma,
  resolveJournalMode,
  sanitizeHostDiscriminator,
};
export type { JournalDecision, JournalDecisionReason, SqliteJournalMode, StatfsTypeReader };

/**
 * 能执行 SQL 的最小句柄契约。
 *
 * `node:sqlite` / `bun:sqlite` 的 `DatabaseSync` 与 codegraph store 的
 * `CodegraphDatabase` 都满足它，因此这里不需要把任何运行时类型拖进来。
 */
export interface JournalExecutable {
  exec(sql: string): unknown;
}

/**
 * 把 journal 模式应用到刚打开的连接上。
 *
 * `truncate` 分支多两步不是凑数：journal mode 是**库级**属性，一个已经打过 WAL 标记
 * 的库在切换的瞬间仍要读 wal-index。`locking_mode=EXCLUSIVE` 让 wal-index 放在堆内存
 * 而不是 mmap，这样就不会去 mmap 一个对端 NFS 客户端正在重建的 `-shm`——那正是
 * SIGBUS 的来源。切完必须显式退回 `NORMAL`，否则这条连接会一直独占整个库（其它进程 /
 * 本进程的其它连接全部拿不到锁）。
 *
 * 失败时保持抛出：拿不到预期的 journal 模式就意味着「WAL 会跑在网络盘上」，此时
 * 静默继续比启动失败危险得多。
 */
export function applyJournalMode(db: JournalExecutable, mode: SqliteJournalMode): void {
  if (mode === 'wal') {
    db.exec(journalModePragma('wal'));
    return;
  }
  db.exec('PRAGMA locking_mode=EXCLUSIVE');
  try {
    db.exec(journalModePragma('truncate'));
  } finally {
    db.exec('PRAGMA locking_mode=NORMAL');
  }
}

let journalDecisionLogged = false;

/**
 * 启动时打**一行** journal 决策日志（同一进程内只打一次）。
 *
 * 为什么必须打：`truncate` 是一条真实的行为降级（写入更慢、没有并发读写），运维看到
 * 性能变化时需要一个能直接对上号的证据，而不是去猜「是不是换了盘」。反之本地盘的
 * 一行 info 也让人确认「检测确实跑过」。
 */
export function logJournalDecisionOnce(dbPath: string): JournalDecision {
  const decision = describeJournalDecision(dbPath);
  if (journalDecisionLogged) {
    return decision;
  }
  journalDecisionLogged = true;
  const fields = {
    database: dbPath,
    effectiveDatabase: decision.effectivePath,
    journalMode: decision.mode,
    reason: decision.reason,
  };
  if (decision.mode === 'truncate') {
    logGatewayWarn(
      'SQLite journal 模式降级为 TRUNCATE：数据目录位于网络文件系统，WAL 会在那里损坏数据库',
      fields,
    );
  } else {
    logGatewayInfo('SQLite journal 模式：WAL', fields);
  }
  return decision;
}

/**
 * 网络挂载上首次改用 per-host 库文件时，提醒运维「现有库不会被自动接管」。
 *
 * 这是**只告警不迁移**：per-host 路径意味着网关会去开一个全新的空库。若同目录下还躺着
 * 迁移前的共享库（历史 WAL 库），用户看到的就是「数据没了」。这里不自动拷贝/改名，
 * 因为两个主机可能同时启动、各自拷一份再分叉，那比空库更难收拾——所以只把两个路径
 * 都打出来，由运维决定拷哪一份。
 */
export function warnIfLegacyDatabaseShadowed(dbPath: string, decision: JournalDecision): void {
  if (decision.mode !== 'truncate' || decision.effectivePath === dbPath) {
    return;
  }
  if (!existsSync(dbPath) || existsSync(decision.effectivePath)) {
    return;
  }
  logGatewayWarn(
    '数据目录位于网络文件系统：将使用本机专属数据库文件，同目录下的旧库不会被自动接管',
    {
      legacyDatabase: dbPath,
      effectiveDatabase: decision.effectivePath,
      hint: '如需保留旧数据，请停服后把旧库复制为 effectiveDatabase 指向的文件再启动',
    },
  );
}

/** 单测复位「已打过日志」标记，避免用例之间互相吞掉日志断言。 */
export function __resetJournalDecisionLogForTesting(): void {
  journalDecisionLogged = false;
}
