import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  acquireCompetitionCrossProcessLock,
  CompetitionLockBusyError,
  competitionLockPathForTests,
  resolveGitCommonDirForLocks,
  __resetCompetitionCrossProcessLocksForTests,
} from '../../compare/competition-operation-lock.js';

let baseDir = '';
let repoDir = '';

function initRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'lock-test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Lock Test'], { cwd: dir });
  writeFileSync(join(dir, 'a.txt'), 'base\n');
  execFileSync('git', ['add', 'a.txt'], { cwd: dir });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: dir });
}

beforeEach(() => {
  baseDir = mkdtempSync(join(tmpdir(), 'openawork-compare-lock-'));
  repoDir = join(baseDir, 'repo');
  initRepo(repoDir);
});

afterEach(() => {
  try {
    __resetCompetitionCrossProcessLocksForTests(repoDir);
  } catch {
    // ignore
  }
  rmSync(baseDir, { recursive: true, force: true });
});

describe('resolveGitCommonDirForLocks', () => {
  it('主仓库返回 .git 目录；linked worktree 经 commondir 收敛到同一目录', () => {
    const mainCommon = resolveGitCommonDirForLocks(repoDir);
    expect(mainCommon).not.toBeNull();
    expect(existsSync(join(mainCommon ?? '', 'HEAD'))).toBe(true);

    const worktreePath = join(baseDir, 'wt-1');
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'wt-branch', worktreePath], {
      cwd: repoDir,
    });
    const worktreeCommon = resolveGitCommonDirForLocks(worktreePath);
    expect(worktreeCommon).toBe(mainCommon);
  });

  it('非 git 目录返回 null（调用方降级为进程内互斥）', () => {
    const plainDir = join(baseDir, 'plain');
    mkdirSync(plainDir, { recursive: true });
    expect(resolveGitCommonDirForLocks(plainDir)).toBeNull();
  });
});

describe('acquireCompetitionCrossProcessLock', () => {
  it('同一 key 被持有期间再次获取抛 CompetitionLockBusyError；释放后可再获取', () => {
    const first = acquireCompetitionCrossProcessLock({
      keys: ['repo:/p', 'competition:c1'],
      repoRoot: repoDir,
      operation: 'choose',
      host: 'host-a',
      pid: 4242,
      isProcessAlive: () => true,
    });
    try {
      expect(() =>
        acquireCompetitionCrossProcessLock({
          keys: ['repo:/p'],
          repoRoot: repoDir,
          operation: 'cleanup',
          host: 'host-a',
          pid: 4343,
          isProcessAlive: () => true,
        }),
      ).toThrowError(CompetitionLockBusyError);
    } finally {
      first.release();
    }
    // 释放后可再次获取
    const again = acquireCompetitionCrossProcessLock({
      keys: ['repo:/p'],
      repoRoot: repoDir,
      operation: 'cleanup',
      host: 'host-a',
      pid: 4343,
      isProcessAlive: () => true,
    });
    again.release();
  });

  it('多 key 获取在中途冲突时回收本次已创建的锁，不留半锁', () => {
    const holder = acquireCompetitionCrossProcessLock({
      keys: ['competition:c2'],
      repoRoot: repoDir,
      operation: 'choose',
      host: 'host-a',
      pid: 100,
      isProcessAlive: () => true,
    });
    try {
      expect(() =>
        acquireCompetitionCrossProcessLock({
          keys: ['competition:c1', 'competition:c2'],
          repoRoot: repoDir,
          operation: 'cleanup',
          host: 'host-a',
          pid: 200,
          isProcessAlive: () => true,
        }),
      ).toThrowError(CompetitionLockBusyError);
      // c1 不应残留（否则另一个操作会被永远挡住）
      const c1Path = competitionLockPathForTests(repoDir, 'competition:c1');
      expect(c1Path).not.toBeNull();
      expect(existsSync(c1Path ?? '')).toBe(false);
    } finally {
      holder.release();
    }
  });

  it('同机持有者 pid 已死时视为陈旧锁并接管', () => {
    const lockPath = competitionLockPathForTests(repoDir, 'repo:/p');
    expect(lockPath).not.toBeNull();
    // 先真的拿一次以创建锁目录，然后写入已死进程记录
    const holder = acquireCompetitionCrossProcessLock({
      keys: ['repo:/p'],
      repoRoot: repoDir,
      operation: 'choose',
      host: 'host-a',
      pid: 555,
      isProcessAlive: () => true,
    });
    holder.release();
    writeFileSync(
      lockPath ?? '',
      `${JSON.stringify({
        pid: 999999,
        host: 'host-a',
        key: 'repo:/p',
        operation: 'choose',
        startedAt: new Date().toISOString(),
      })}\n`,
    );

    const recovered = acquireCompetitionCrossProcessLock({
      keys: ['repo:/p'],
      repoRoot: repoDir,
      operation: 'cleanup',
      host: 'host-a',
      pid: 777,
      isProcessAlive: (pid) => pid === 777,
    });
    recovered.release();
    expect(existsSync(lockPath ?? '')).toBe(false);
  });

  it('释放时若锁已被其它进程接管则不删除对方的锁', () => {
    const lockA = acquireCompetitionCrossProcessLock({
      keys: ['repo:/p'],
      repoRoot: repoDir,
      operation: 'choose',
      host: 'host-a',
      pid: 111,
      isProcessAlive: () => true,
    });
    const lockPath = competitionLockPathForTests(repoDir, 'repo:/p') ?? '';
    // 模拟接管：文件内容被替换为另一个持有的进程
    writeFileSync(
      lockPath,
      `${JSON.stringify({
        pid: 222,
        host: 'host-b',
        key: 'repo:/p',
        operation: 'cleanup',
        startedAt: new Date().toISOString(),
      })}\n`,
    );
    lockA.release();
    expect(existsSync(lockPath)).toBe(true);
    expect(JSON.parse(readFileSync(lockPath, 'utf8')).pid).toBe(222);
  });

  it('非 git 仓库降级为无锁（lockDir=null），不阻塞也不创建目录', () => {
    const plainDir = join(baseDir, 'plain');
    mkdirSync(plainDir, { recursive: true });
    const lock = acquireCompetitionCrossProcessLock({
      keys: ['repo:/p'],
      repoRoot: plainDir,
      operation: 'choose',
    });
    expect(lock.lockDir).toBeNull();
    expect(existsSync(join(plainDir, '.git'))).toBe(false);
    lock.release();
  });
});
