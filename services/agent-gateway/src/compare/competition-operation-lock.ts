/**
 * COMPARE 操作锁（跨进程）。
 *
 * 进程内的 `activeCompetitionOperations` 只覆盖「同一 gateway」。真实部署里桌面端
 * sidecar 与远端网关、或用户手工起的第二个网关可能指向**同一个 git 仓库**（各自
 * 的数据目录不同）。choose（`git merge`）与 cleanup（`git worktree remove` /
 * `git branch -D`）会直接改主仓库与 `.git/worktrees`，跨进程并发时会互相覆盖
 * 半合并现场或删掉别人刚合并的分支。
 *
 * 设计：
 * - 锁文件放在仓库的 **git common dir** 下（`<commonDir>/openawork-compare-locks/`），
 *   而不是网关数据目录——这正是「多个 gateway 共享同一个仓库」时唯一的公共路径；
 * - 一个操作同时锁 `competition:<id>` 与 `repo:<realpath(repoRoot)>` 两个 key，与
 *   进程内锁同粒度；冲突立即 409（`competition_operation_in_progress`），不排队等待；
 * - 原子创建用 `open(..., 'wx')`；读到陈旧锁（同机 pid 已死 / 跨机 mtime 超阈值）
 *   时删掉重试一次，避免一次崩溃把仓库永久锁死；
 * - 释放前校验「文件里还是自己的 pid + host」，绝不删别人接管的锁；
 * - 仓库目录无法定位（无 `.git` 等异常）时降级为「仅进程内互斥」，不阻断操作。
 *
 * 与 `infra/file-lock.ts`（数据目录启动独占锁）刻意不共用实现：那把锁是长生命周期、
 * 有等待预算的启动锁；这把是短生命周期的操作互斥，语义是「占用就 409」。
 */

import {
  closeSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { hostname as readOsHostname } from 'node:os';
import { join, resolve } from 'node:path';

const LOCK_DIR_NAME = 'openawork-compare-locks';
const DEFAULT_CROSS_HOST_STALE_MS = 10 * 60 * 1_000;

interface LockRecord {
  readonly pid: number;
  readonly host: string;
  readonly key: string;
  readonly operation: string;
  readonly startedAt: string;
}

export class CompetitionLockBusyError extends Error {
  override name = 'CompetitionLockBusyError';
  constructor(
    readonly key: string,
    readonly holder: LockRecord | null,
  ) {
    super(
      holder
        ? `该仓库/竞赛正被另一进程（pid=${holder.pid} @ ${holder.host}）执行 ${holder.operation} 操作，请稍后重试。`
        : '该仓库/竞赛正在执行其它操作，请稍后重试。',
    );
  }
}

function readHostname(): string {
  try {
    const value = readOsHostname();
    return value.length > 0 ? value : 'unknown-host';
  } catch {
    return 'unknown-host';
  }
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const code = (error as NodeJS.ErrnoException).code;
  return typeof code === 'string' ? code : undefined;
}

function probeProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) === 'EPERM';
  }
}

function safeRealpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * 定位仓库 git common dir（主仓库的 `.git` 目录，或 linked worktree 的
 * `.git` 文件 → `commondir`）。取不到返回 null，调用方降级为进程内互斥。
 */
export function resolveGitCommonDirForLocks(repoRoot: string): string | null {
  const root = safeRealpath(repoRoot);
  const dotGit = join(root, '.git');
  let gitDir: string | null = null;
  try {
    const stat = statSync(dotGit);
    if (stat.isDirectory()) {
      gitDir = dotGit;
    } else if (stat.isFile()) {
      // linked worktree / submodule：`.git` 文件内容是 `gitdir: <path>`。
      const raw = readFileSync(dotGit, 'utf8').trim();
      const match = /^gitdir:\s*(.+)$/u.exec(raw);
      if (match?.[1]) {
        const target = match[1].trim();
        gitDir = target.startsWith('/') ? target : resolve(root, target);
      }
    }
  } catch {
    return null;
  }
  if (!gitDir) return null;
  // 常规主仓库时 gitDir 就是 common dir；linked worktree 的 gitDir 里有 `commondir`
  // 指回主仓库 `.git`。项目统一把锁放 common dir，保证「主仓库 & 任意 worktree 路径」
  // 最终落到同一个锁目录。
  try {
    const commondirFile = join(gitDir, 'commondir');
    const raw = readFileSync(commondirFile, 'utf8').trim();
    if (raw.length > 0) {
      return raw.startsWith('/') ? resolve(raw) : resolve(gitDir, raw);
    }
  } catch {
    // 没有 commondir 文件即主仓库。
  }
  return gitDir;
}

function lockFileName(key: string): string {
  const digest = createHash('sha256').update(key).digest('hex').slice(0, 32);
  return `${digest}.lock`;
}

function parseLockRecord(raw: string): LockRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const candidate = parsed as Record<string, unknown>;
  const pid = candidate['pid'];
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return null;
  const host = candidate['host'];
  if (typeof host !== 'string' || host.length === 0) return null;
  const key = candidate['key'];
  if (typeof key !== 'string') return null;
  const operation = candidate['operation'];
  if (typeof operation !== 'string') return null;
  const startedAt = candidate['startedAt'];
  return {
    pid,
    host,
    key,
    operation,
    startedAt: typeof startedAt === 'string' ? startedAt : '',
  };
}

function isStaleLock(
  lockPath: string,
  record: LockRecord | null,
  ownHost: string,
  nowMs: number,
  isProcessAlive: (pid: number) => boolean,
  staleMs: number,
): boolean {
  if (record === null) {
    // 空文件/半截写入：按 mtime 判陈旧，避免一次崩溃后的空锁永久挡路。
    try {
      return nowMs - statSync(lockPath).mtimeMs > staleMs;
    } catch {
      return false;
    }
  }
  if (record.host === ownHost) {
    return !isProcessAlive(record.pid);
  }
  try {
    return nowMs - statSync(lockPath).mtimeMs > staleMs;
  } catch {
    return false;
  }
}

function tryCreateLockFile(lockPath: string, record: LockRecord): boolean {
  let fd: number;
  try {
    fd = openSync(lockPath, 'wx');
  } catch (error) {
    if (errorCode(error) === 'EEXIST') return false;
    throw error;
  }
  try {
    writeSync(fd, `${JSON.stringify(record)}\n`);
  } catch (error) {
    closeSync(fd);
    try {
      unlinkSync(lockPath);
    } catch {
      // 清理失败不覆盖原始错误。
    }
    throw error;
  }
  closeSync(fd);
  return true;
}

export interface AcquireCompetitionCrossProcessLockInput {
  readonly keys: readonly string[];
  readonly repoRoot: string;
  readonly operation: string;
  /** 单测注入：确定性 host / pid / 时钟 / pid 探活。 */
  readonly host?: string;
  readonly pid?: number;
  readonly now?: () => number;
  readonly isProcessAlive?: (pid: number) => boolean;
  readonly staleMs?: number;
}

export interface CompetitionCrossProcessLock {
  /** 释放全部已获锁（幂等）。 */
  release(): void;
  /** 实际使用的锁目录；null = 降级为仅进程内互斥。 */
  readonly lockDir: string | null;
}

/**
 * 一次性获得多个 key 的跨进程互斥锁；任一 key 已被占用则抛
 * {@link CompetitionLockBusyError}，并回收本次已创建的锁。
 */
export function acquireCompetitionCrossProcessLock(
  input: AcquireCompetitionCrossProcessLockInput,
): CompetitionCrossProcessLock {
  const commonDir = resolveGitCommonDirForLocks(input.repoRoot);
  if (commonDir === null) {
    return { lockDir: null, release: () => undefined };
  }
  let lockDir: string;
  try {
    lockDir = join(commonDir, LOCK_DIR_NAME);
    mkdirSync(lockDir, { recursive: true });
  } catch {
    return { lockDir: null, release: () => undefined };
  }

  const host = input.host ?? readHostname();
  const pid = input.pid ?? process.pid;
  const now = input.now ?? Date.now;
  const isProcessAlive = input.isProcessAlive ?? probeProcessAlive;
  const staleMs = input.staleMs ?? DEFAULT_CROSS_HOST_STALE_MS;

  const acquired: Array<{ lockPath: string; record: LockRecord }> = [];
  const releaseAcquired = (): void => {
    for (const item of acquired) releaseOne(item.lockPath, item.record);
    acquired.length = 0;
  };

  for (const key of input.keys) {
    const lockPath = join(lockDir, lockFileName(key));
    const record: LockRecord = {
      pid,
      host,
      key,
      operation: input.operation,
      startedAt: new Date(now()).toISOString(),
    };
    try {
      let created = tryCreateLockFile(lockPath, record);
      if (!created) {
        const existing = readLockFile(lockPath);
        if (isStaleLock(lockPath, existing, host, now(), isProcessAlive, staleMs)) {
          try {
            unlinkSync(lockPath);
          } catch {
            // 对端可能刚好释放；下面重试创建会给出真实结果。
          }
          created = tryCreateLockFile(lockPath, record);
        }
        if (!created) {
          throw new CompetitionLockBusyError(key, readLockFile(lockPath));
        }
      }
      acquired.push({ lockPath, record });
    } catch (error) {
      // 任何 key 获取失败（占用或 IO 异常）都必须回滚已获得的锁，否则本次已成功
      // 创建的 key 会一直占着，直到外部判定陈旧。
      releaseAcquired();
      throw error;
    }
  }

  return {
    lockDir,
    release: releaseAcquired,
  };
}

function readLockFile(lockPath: string): LockRecord | null {
  try {
    return parseLockRecord(readFileSync(lockPath, 'utf8'));
  } catch {
    return null;
  }
}

function releaseOne(lockPath: string, record: LockRecord): void {
  const current = readLockFile(lockPath);
  // 只删自己的锁：如果内容已不是自己（被接管 / 被别的进程重建），跳过。
  if (current === null || current.pid !== record.pid || current.host !== record.host) {
    return;
  }
  try {
    unlinkSync(lockPath);
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') {
      // 释放失败不向上抛：调用方在 finally 里 release。
    }
  }
}

/** 供单测：返回某 key 对应的锁文件路径（不创建目录）。 */
export function competitionLockPathForTests(repoRoot: string, key: string): string | null {
  const commonDir = resolveGitCommonDirForLocks(repoRoot);
  if (commonDir === null) return null;
  return join(commonDir, LOCK_DIR_NAME, lockFileName(key));
}

/** 供单测：清空锁目录（重置状态）。 */
export function __resetCompetitionCrossProcessLocksForTests(repoRoot: string): void {
  const commonDir = resolveGitCommonDirForLocks(repoRoot);
  if (commonDir === null) return;
  const dir = join(commonDir, LOCK_DIR_NAME);
  try {
    // 逐个删除，不强行递归 rm 整个 .git 目录。
    for (const name of readDirSafe(dir)) {
      if (name.endsWith('.lock')) {
        try {
          unlinkSync(join(dir, name));
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // ignore
  }
}

function readDirSafe(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}
