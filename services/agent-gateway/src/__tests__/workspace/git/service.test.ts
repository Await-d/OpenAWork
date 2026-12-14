import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import {
  readWorkspaceStatus,
  toWorkspaceSnapshot,
  type GitStatusAvailability,
} from '../../../workspace/git/service.js';
import type { GitRawStatus } from '../../../workspace/git/status.js';
import { GitCommandError } from '../../../workspace/git/types.js';
import type {
  GitChangeEntry,
  GitLocation,
  GitRunResult,
  GitRunner,
  GitStatusSnapshot,
} from '../../../workspace/git/types.js';

/**
 * `workspace/git/service.ts`（状态读取门面）的契约回归。
 *
 * 这是路由与 agent 工具唯一会调用的入口，因此它必须同时钉住两类事：
 *
 *  A. **真 git 端到端**（`mkdtemp` 里建真仓库，跑真 `git status --porcelain=v2 -z`）：
 *     - D-1 非 ASCII 文件名原样透出（不能被 C 风格八进制转义或引号包起来）；
 *     - D-2 工作区是仓库子目录时路径按工作区归一，前缀外的条目**丢弃**而不是显示成
 *       仓库邻居（显示错文件比不显示更糟）；
 *     - D-3 `UU` 冲突必须表达成 `conflict: 'both_modified'` + `worktree: 'conflicted'`；
 *     - D-6 空仓库（无 HEAD）必须**可用**：`branch.oid === null` 且能列出已暂存文件，
 *       绝不能因为「没有 HEAD」就报错成空态（那样用户会以为仓库坏了）。
 *  B. **可用性结论而不是抛异常**：`not_a_repo` / `git_missing` 这类**预期内**状态返回
 *     `available: false` + 中文可执行建议；`index_locked` 这类真故障必须原样抛出，
 *     不能被伪装成空态（否则用户看到「当前目录不是仓库」，实际是锁没释放）。
 *
 * 刻意只用本包内既有模块：`status.ts`（解析）、`repo.ts`（坐标换算）、`executor.ts`
 * （真 runner）。与 `diff.ts` / `write.ts` 并行开发，不引用它们。
 */

const REAL_GIT = execFileSync('which', ['git'], { encoding: 'utf-8' }).trim();

/** 每个用例自建的临时目录，`afterAll` 统一清理。 */
const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { force: true, recursive: true });
  }
});

/**
 * 建一个临时目录并返回**真实路径**。
 *
 * 必须 `realpath`：git 的 `rev-parse --show-toplevel` 返回的是解析过符号链接的绝对
 * 路径，而 macOS 的 `tmpdir()` 常是 `/var` → `/private/var`；不归一的话
 * `locateGitRepo` 的「工作区在仓库根之内」判定会因为字符串不同而失败。
 */
function makeTempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'openawork-git-service-')));
  tempDirs.push(dir);
  return dir;
}

/** 跑一条 setUp 用的 git 命令，返回 stdout。 */
function git(cwd: string, args: readonly string[]): string {
  return execFileSync(REAL_GIT, args, {
    cwd,
    encoding: 'utf-8',
    // setUp 阶段固定英文 stderr，避免本机 locale 影响失败信息可读性。
    env: { ...process.env, LC_ALL: 'C' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/** 允许失败的 git 调用（冲突合并必然非 0，断言由 status 结果承担）。 */
function gitAllowingFailure(cwd: string, args: readonly string[]): void {
  try {
    git(cwd, args);
  } catch {
    // 预期内失败：文件名仍留着冲突标记，后续 status 是判定依据。
  }
}

/** 初始化一个仓库并把身份写进仓库本地配置（避免依赖用户全局 gitconfig）。 */
function initRepo(): string {
  const root = makeTempDir();
  git(root, ['init', '-b', 'main']);
  git(root, ['config', 'user.email', 'git-service@openawork.local']);
  git(root, ['config', 'user.name', 'OpenAWork Git Service Test']);
  return root;
}

/** 写文件（自动建父目录）。 */
function writeFile(root: string, relativePath: string, content: string): void {
  const target = join(root, relativePath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content, 'utf-8');
}

/** 暂存全部改动并提交；`--no-verify` + `commit.gpgsign=false` 让用例不受本机 hooks 影响。 */
function commitAll(root: string, message: string): void {
  git(root, ['add', '-A']);
  git(root, ['-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-m', message]);
}

/** 收窄到可用分支；不可用时把 reason 原样抛出来，失败信息直接可读。 */
function requireAvailable(result: GitStatusAvailability): {
  readonly location: GitLocation;
  readonly status: GitStatusSnapshot;
} {
  if (!result.available) {
    throw new Error(`期望仓库可用，实际不可用：${result.reason}（${result.message}）`);
  }
  return result;
}

/** 按工作区相对路径取条目；缺失时把实际条目列出来，避免只看到 "undefined"。 */
function findEntry(status: GitStatusSnapshot, path: string): GitChangeEntry {
  const found = status.entries.find((entry) => entry.path === path);
  if (found === undefined) {
    const actual = status.entries.map((entry) => entry.path).join(' | ');
    throw new Error(`未找到条目 "${path}"，实际条目：${actual === '' ? '(空)' : actual}`);
  }
  return found;
}

// ─── 真 git：正常仓库 ──────────────────────────────────────────────────────

describe('readWorkspaceStatus —— 正常仓库', () => {
  it('已暂存 + 又改动（MM）与未跟踪文件都能如实分轴表达', async () => {
    const root = initRepo();
    writeFile(root, 'tracked.txt', 'v1\n');
    commitAll(root, 'seed');

    // 先暂存，再改一次 —— porcelain v2 记成 `1 MM`：
    // index 侧 modified（相对 HEAD）、worktree 侧 modified（相对索引）。
    writeFile(root, 'tracked.txt', 'v2\n');
    git(root, ['add', 'tracked.txt']);
    writeFile(root, 'tracked.txt', 'v3\n');
    writeFile(root, 'untracked.txt', 'hello\n');

    const { location, status } = requireAvailable(await readWorkspaceStatus(root));

    expect(location.prefix).toBe('');
    expect(status.entries).toHaveLength(2);
    expect(status.truncated).toBeUndefined();

    const tracked = findEntry(status, 'tracked.txt');
    expect(tracked.index).toBe('modified');
    expect(tracked.worktree).toBe('modified');

    const untracked = findEntry(status, 'untracked.txt');
    // 未跟踪只存在于工作区侧：索引侧必须为空（不造假的 'added'）。
    expect(untracked.index).toBeNull();
    expect(untracked.worktree).toBe('untracked');

    // 干净仓库的分支头必须真的读回来，而不是恒为 null。
    expect(status.branch.head).toBe('main');
    expect(status.branch.oid).toMatch(/^[0-9a-f]{40,64}$/);
  });

  it('非 ASCII 文件名原样透出（D-1：不加引号、不做八进制转义）', async () => {
    const root = initRepo();
    writeFile(root, 'seed.txt', 'v1\n');
    commitAll(root, 'seed');
    writeFile(root, '中文文件.txt', '中文内容\n');

    const { status } = requireAvailable(await readWorkspaceStatus(root));

    expect(status.entries).toHaveLength(1);
    expect(findEntry(status, '中文文件.txt').worktree).toBe('untracked');
  });
});

// ─── 真 git：子目录工作区（D-2） ───────────────────────────────────────────

describe('readWorkspaceStatus —— 子目录工作区', () => {
  it('条目按工作区归一，前缀外的改动被丢弃（D-2）', async () => {
    const root = initRepo();
    writeFile(root, 'packages/app/src/x.ts', 'v1\n');
    writeFile(root, 'outside.txt', 'v1\n');
    commitAll(root, 'seed');

    // 两份改动：一份在工作区内，一份在仓库其他地方 —— 后者不得出现在面板上。
    writeFile(root, 'packages/app/src/x.ts', 'v2\n');
    writeFile(root, 'outside.txt', 'v2\n');

    const workspace = join(root, 'packages', 'app');
    const { location, status } = requireAvailable(await readWorkspaceStatus(workspace));

    expect(location.prefix).toBe('packages/app');
    expect(location.workTree).toBe(root);
    expect(status.entries.map((entry) => entry.path)).toEqual(['src/x.ts']);
  });
});

// ─── 真 git：冲突（D-3） ───────────────────────────────────────────────────

describe('readWorkspaceStatus —— 冲突', () => {
  it('UU 冲突表达成 both_modified 且工作区侧为 conflicted（D-3）', async () => {
    const root = initRepo();
    writeFile(root, 'conflict.txt', 'base\n');
    commitAll(root, 'base');

    git(root, ['checkout', '-b', 'feature']);
    writeFile(root, 'conflict.txt', 'theirs\n');
    commitAll(root, 'theirs');

    git(root, ['checkout', 'main']);
    writeFile(root, 'conflict.txt', 'ours\n');
    commitAll(root, 'ours');

    // 两侧改同一行 → 合并一定冲突，退出码非 0 是预期。
    gitAllowingFailure(root, ['-c', 'commit.gpgsign=false', 'merge', '--no-edit', 'feature']);

    const { status } = requireAvailable(await readWorkspaceStatus(root));
    const entry = findEntry(status, 'conflict.txt');

    expect(entry.conflict).toBe('both_modified');
    expect(entry.index).toBe('conflicted');
    expect(entry.worktree).toBe('conflicted');
  });
});

// ─── 真 git：空仓库 / 截断 ─────────────────────────────────────────────────

describe('readWorkspaceStatus —— 空仓库与截断', () => {
  it('空仓库可用：branch.oid 为 null，已暂存文件仍可见（D-6）', async () => {
    const root = initRepo();
    writeFile(root, 'staged.txt', 'hello\n');
    git(root, ['add', 'staged.txt']);

    const { status } = requireAvailable(await readWorkspaceStatus(root));

    // 没有 HEAD 不等于不可用 —— 报空态会让用户以为仓库坏了。
    expect(status.branch.oid).toBeNull();
    expect(status.branch.head).toBe('main');

    const entry = findEntry(status, 'staged.txt');
    expect(entry.index).toBe('added');
    expect(entry.worktree).toBeNull();
  });

  it('maxEntries 触发截断：只留上限条并把 truncated 置 true', async () => {
    const root = initRepo();
    writeFile(root, 'seed.txt', 'v1\n');
    commitAll(root, 'seed');
    for (let index = 0; index < 5; index += 1) {
      writeFile(root, `untracked-${String(index)}.txt`, 'x\n');
    }

    const { status } = requireAvailable(await readWorkspaceStatus(root, { maxEntries: 2 }));

    expect(status.entries).toHaveLength(2);
    expect(status.truncated).toBe(true);
  });
});

// ─── 不可用状态 ────────────────────────────────────────────────────────────

describe('readWorkspaceStatus —— 不可用状态', () => {
  it('普通目录返回 not_a_repo 而不是抛异常', async () => {
    const root = makeTempDir();

    const result = await readWorkspaceStatus(root);

    expect(result.available).toBe(false);
    if (result.available) {
      throw new Error('普通目录不该被判成可用仓库');
    }
    expect(result.reason).toBe('not_a_repo');
    expect(result.message).toContain('git init');
  });

  it('git 缺失时把执行器的 git_missing 映射成同义可用性结论', async () => {
    const root = makeTempDir();
    const runner: GitRunner = {
      async run(): Promise<GitRunResult> {
        throw new GitCommandError('找不到 git 可执行文件 "git"（测试注入）', {
          argv: [],
          code: 'git_missing',
          exitCode: null,
        });
      },
    };

    const result = await readWorkspaceStatus(root, {}, { runner });

    expect(result.available).toBe(false);
    if (result.available) {
      throw new Error('git 缺失不该被判成可用仓库');
    }
    expect(result.reason).toBe('git_missing');
    expect(result.message).toContain('安装 git');
  });

  it('真故障（index_locked）原样抛出，不伪装成空态', async () => {
    const root = makeTempDir();
    const runner: GitRunner = {
      async run(): Promise<GitRunResult> {
        throw new GitCommandError('git 命令失败（退出码 128）：index.lock', {
          argv: ['rev-parse'],
          code: 'index_locked',
          exitCode: 128,
          stderr: 'index.lock exists',
        });
      },
    };

    await expect(readWorkspaceStatus(root, {}, { runner })).rejects.toBeInstanceOf(GitCommandError);
  });

  it('status 退出码非 0 视为执行器契约违约，直接抛出', async () => {
    const root = makeTempDir();
    let calls = 0;
    const runner: GitRunner = {
      async run(): Promise<GitRunResult> {
        calls += 1;
        if (calls === 1) {
          // 定位阶段：toplevel / 空 prefix / git-dir 三行。
          return { exitCode: 0, stderr: '', stdout: `${root}\n\n${join(root, '.git')}\n` };
        }
        return { exitCode: 1, stderr: 'fatal: boom', stdout: '' };
      },
    };

    await expect(readWorkspaceStatus(root, {}, { runner })).rejects.toBeInstanceOf(GitCommandError);
    // 定位一次 + status 一次，不多不少（多次 spawn 会让两次结果跨进程不一致）。
    expect(calls).toBe(2);
  });
});

// ─── toWorkspaceSnapshot（纯函数） ─────────────────────────────────────────

describe('toWorkspaceSnapshot', () => {
  const location: GitLocation = {
    gitDir: '/repo/.git',
    prefix: 'packages/app',
    workTree: '/repo',
  };

  const raw: GitRawStatus = {
    branch: { head: 'main', oid: 'a'.repeat(40) },
    entries: [
      { index: 'modified', repoPath: 'packages/app/src/a.ts', worktree: null },
      // 前缀外：整条丢弃（显示错文件比不显示更糟）。
      { index: null, repoPath: 'packages/other/b.ts', worktree: 'untracked' },
      // rename 的旧路径在前缀外：只丢 oldPath，条目本身保留。
      {
        index: 'renamed',
        repoPath: 'packages/app/src/c.ts',
        repoOriginalPath: 'outside/old-c.ts',
        worktree: null,
      },
      // rename 的旧路径也在前缀内：换算成工作区相对路径。
      {
        index: 'renamed',
        repoPath: 'packages/app/src/d.ts',
        repoOriginalPath: 'packages/app/src/old-d.ts',
        worktree: null,
      },
      {
        conflict: 'both_modified',
        index: 'conflicted',
        repoPath: 'packages/app/src/conflict.ts',
        worktree: 'conflicted',
      },
    ],
  };

  it('前缀内条目归一、前缀外条目与 oldPath 一律丢弃', () => {
    const snapshot = toWorkspaceSnapshot(location, raw);

    expect(snapshot.entries.map((entry) => entry.path)).toEqual([
      'src/a.ts',
      'src/c.ts',
      'src/d.ts',
      'src/conflict.ts',
    ]);
    expect(snapshot.branch).toEqual(raw.branch);
    expect(snapshot.truncated).toBeUndefined();

    const dropped = snapshot.entries.find((entry) => entry.path === 'src/c.ts');
    expect(dropped?.oldPath).toBeUndefined();
    // 其余字段必须原样保留，不能在换算时被抹掉。
    expect(dropped?.index).toBe('renamed');

    const kept = snapshot.entries.find((entry) => entry.path === 'src/d.ts');
    expect(kept?.oldPath).toBe('src/old-d.ts');

    const conflicted = snapshot.entries.find((entry) => entry.path === 'src/conflict.ts');
    expect(conflicted?.conflict).toBe('both_modified');
    expect(conflicted?.worktree).toBe('conflicted');
  });

  it('truncated 只在解析器确实截断时透传', () => {
    const snapshot = toWorkspaceSnapshot(location, { ...raw, truncated: true });
    expect(snapshot.truncated).toBe(true);
  });
});
