import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  isPathWithinWorkspace,
  locateGitRepo,
  normalizeGitPath,
  toRepoRelativePath,
  toWorkspaceRelativePath,
} from '../../../workspace/git/repo.js';
import { GitCommandError } from '../../../workspace/git/types.js';
import type { GitLocation, GitRunResult, GitRunner } from '../../../workspace/git/types.js';

/**
 * `workspace/git/repo.ts`（工作区 ↔ 仓库坐标系换算）的契约回归。
 *
 * 背景（方案文档 D-2）：`git status --porcelain` 输出的是**仓库根相对**路径，即便
 * 进程 cwd 在子目录里。旧实现把这些路径直接 `join(workspaceRoot, porcelainPath)`，
 * 于是「会话工作目录 = 仓库子目录」（`/repo/packages/app` 这种极常见形态）时，
 * 面板显示 / 回滚的是**错误的文件**，甚至工作区之外的文件。
 *
 * 本文件钉住两件事：
 *
 *  A. 三个纯函数的语义边界：前缀按**路径段**匹配（`packages/app` 不得吞掉
 *     `packages/application`）、`..` 逃逸一律不出界、分隔符归一、空格与非 ASCII
 *     原样透传（porcelain `-z` 给的是原始字节，这一层不得加引号）。
 *  B. `locateGitRepo` 与真实 git 的对接：单次 `rev-parse` 取回三项、空 `--show-prefix`
 *     行要能容忍、无 commit 的空仓库也要能定位。
 *
 * 刻意**不**引用 `./executor.js` 的 `defaultGitRunner`：该文件与本次改动并行开发，
 * 测试必须能独立跑通。这里用一个最小 runner 替身，验证的是「runner 抛什么，
 * repo.ts 就透传什么」。
 */

const REAL_GIT = execFileSync('which', ['git'], { encoding: 'utf-8' }).trim();
const execFileAsync = promisify(execFile);

/** 仓库根即工作区（`prefix === ''`）。 */
const REPO_ROOT_LOCATION: GitLocation = { gitDir: '/repo/.git', prefix: '', workTree: '/repo' };

/** 工作区是仓库里的子目录 —— 缺陷现场。 */
const SUBDIR_LOCATION: GitLocation = {
  gitDir: '/repo/.git',
  prefix: 'packages/app',
  workTree: '/repo',
};

/**
 * 最小 `GitRunner` 测试替身：只用 `execFile` 跑真实 git，并把失败归一成
 * `GitCommandError`（`not a git repository` → `not_a_repo`）。
 *
 * `callLog` 传入时记录每次 argv，用于断言「定位只跑一次 git」。
 */
function createLocalRunner(callLog?: string[][]): GitRunner {
  return {
    async run(argv, options): Promise<GitRunResult> {
      const args = [...argv];
      callLog?.push(args);
      try {
        const result = await execFileAsync(REAL_GIT, args, {
          cwd: options.cwd,
          encoding: 'utf-8',
          maxBuffer: 4 * 1024 * 1024,
        });
        return { exitCode: 0, stderr: String(result.stderr), stdout: String(result.stdout) };
      } catch (error) {
        throw toGitCommandError(args, error);
      }
    },
  };
}

/** `execFile` 的失败形态（`ExecFileException`）→ 本模块唯一错误类型。 */
function toGitCommandError(argv: readonly string[], error: unknown): GitCommandError {
  const failure = error as {
    readonly code?: unknown;
    readonly stderr?: unknown;
  };
  const exitCode = typeof failure.code === 'number' ? failure.code : null;
  const stderr = typeof failure.stderr === 'string' ? failure.stderr : '';
  return new GitCommandError(`测试 runner 执行 git ${argv.join(' ')} 失败`, {
    code: stderr.includes('not a git repository') ? 'not_a_repo' : 'unknown',
    argv,
    exitCode,
    stderr,
    originalError: error,
  });
}

/** 捕获同步抛出物（`expect(...).toThrow` 拿不到 `code` / `message` 的类型收窄）。 */
function captureError(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return null;
}

// ─── A. 纯函数语义 ─────────────────────────────────────────────────────────

describe('normalizeGitPath 归一语义', () => {
  it('反斜杠归一成正斜杠（Windows 分隔符）', () => {
    expect(normalizeGitPath('packages\\app\\src\\x.ts')).toBe('packages/app/src/x.ts');
    expect(normalizeGitPath('packages\\app/src\\x.ts')).toBe('packages/app/src/x.ts');
  });

  it('折叠连续冗余斜杠', () => {
    expect(normalizeGitPath('packages//app///src/x.ts')).toBe('packages/app/src/x.ts');
    expect(normalizeGitPath('packages\\app//src\\\\x.ts')).toBe('packages/app/src/x.ts');
  });

  it('去掉尾部斜杠（`--show-prefix` 在子目录下会带尾斜杠）', () => {
    expect(normalizeGitPath('packages/app/')).toBe('packages/app');
    expect(normalizeGitPath('src/x.ts///')).toBe('src/x.ts');
  });

  it('不动 `.` 与 `..` 段：逃逸判定必须看得见它们', () => {
    expect(normalizeGitPath('./a/../b')).toBe('./a/../b');
    expect(normalizeGitPath('../x')).toBe('../x');
  });

  it('空串保持空串（工作区即仓库根时 prefix 就是空串）', () => {
    expect(normalizeGitPath('')).toBe('');
  });
});

describe('isPathWithinWorkspace 前缀判定', () => {
  it('工作区即仓库根：任意非逃逸路径都在工作区内', () => {
    expect(isPathWithinWorkspace(REPO_ROOT_LOCATION, 'a/b.txt')).toBe(true);
    expect(isPathWithinWorkspace(REPO_ROOT_LOCATION, 'packages/app/src/x.ts')).toBe(true);
  });

  it('前缀按路径段匹配，不做裸字符串前缀匹配', () => {
    expect(isPathWithinWorkspace(SUBDIR_LOCATION, 'packages/app/src/x.ts')).toBe(true);
    expect(isPathWithinWorkspace(SUBDIR_LOCATION, 'packages/other/y.ts')).toBe(false);
    // `packages/app` 不得吞掉 `packages/application`
    expect(isPathWithinWorkspace(SUBDIR_LOCATION, 'packages/application/z.ts')).toBe(false);
    // 父目录本身不在工作区内
    expect(isPathWithinWorkspace(SUBDIR_LOCATION, 'packages')).toBe(false);
  });

  it('路径等于前缀本身视为在工作区内', () => {
    expect(isPathWithinWorkspace(SUBDIR_LOCATION, 'packages/app')).toBe(true);
    expect(isPathWithinWorkspace(SUBDIR_LOCATION, 'packages/app/')).toBe(true);
  });

  it('`..` 逃逸一律 false（绝不归一成「界内」路径）', () => {
    expect(isPathWithinWorkspace(SUBDIR_LOCATION, '../../etc/passwd')).toBe(false);
    expect(isPathWithinWorkspace(SUBDIR_LOCATION, 'packages/app/../../../etc/passwd')).toBe(false);
    expect(isPathWithinWorkspace(REPO_ROOT_LOCATION, '../x')).toBe(false);
    expect(isPathWithinWorkspace(REPO_ROOT_LOCATION, 'a/../../x')).toBe(false);
    // 未逃逸的 `..` 只做段消除：落在仓库内但不是工作区
    expect(isPathWithinWorkspace(SUBDIR_LOCATION, 'packages/app/../other/x.ts')).toBe(false);
  });

  it('Windows 分隔符归一后同样生效', () => {
    expect(isPathWithinWorkspace(SUBDIR_LOCATION, 'packages\\app\\src\\x.ts')).toBe(true);
    expect(isPathWithinWorkspace(SUBDIR_LOCATION, 'packages\\other\\y.ts')).toBe(false);
  });

  it('绝对路径不是仓库相对路径，一律视为工作区外', () => {
    expect(isPathWithinWorkspace(SUBDIR_LOCATION, '/packages/app/src/x.ts')).toBe(false);
  });
});

describe('toWorkspaceRelativePath 去前缀', () => {
  it('工作区即仓库根：原样返回', () => {
    expect(toWorkspaceRelativePath(REPO_ROOT_LOCATION, 'a/b.txt')).toBe('a/b.txt');
    expect(toWorkspaceRelativePath(REPO_ROOT_LOCATION, './a/b.txt')).toBe('a/b.txt');
  });

  it('子目录工作区：剥掉前缀', () => {
    expect(toWorkspaceRelativePath(SUBDIR_LOCATION, 'packages/app/src/x.ts')).toBe('src/x.ts');
    expect(toWorkspaceRelativePath(SUBDIR_LOCATION, 'packages\\app\\src\\x.ts')).toBe('src/x.ts');
    expect(toWorkspaceRelativePath(SUBDIR_LOCATION, 'packages/app/./src/x.ts')).toBe('src/x.ts');
  });

  it('前缀根本身返回空串，绝不返回 `.`', () => {
    expect(toWorkspaceRelativePath(SUBDIR_LOCATION, 'packages/app')).toBe('');
    expect(toWorkspaceRelativePath(SUBDIR_LOCATION, 'packages/app/')).toBe('');
  });

  it('工作区外的条目返回 null（调用方直接丢弃，不展示仓库邻居）', () => {
    expect(toWorkspaceRelativePath(SUBDIR_LOCATION, 'packages/other/y.ts')).toBeNull();
    expect(toWorkspaceRelativePath(SUBDIR_LOCATION, 'packages/application/z.ts')).toBeNull();
    expect(toWorkspaceRelativePath(SUBDIR_LOCATION, '../../etc/passwd')).toBeNull();
    expect(toWorkspaceRelativePath(SUBDIR_LOCATION, 'packages/app/../../../etc/passwd')).toBeNull();
    expect(toWorkspaceRelativePath(SUBDIR_LOCATION, '/etc/passwd')).toBeNull();
  });

  it('空格与非 ASCII 原样透传（不加引号：porcelain -z 给的是原始字节）', () => {
    expect(toWorkspaceRelativePath(SUBDIR_LOCATION, 'packages/app/中文 目录/文件 名.ts')).toBe(
      '中文 目录/文件 名.ts',
    );
    expect(toWorkspaceRelativePath(REPO_ROOT_LOCATION, 'a b/"quoted".ts')).toBe('a b/"quoted".ts');
  });

  it('返回值永不以 `/` 开头', () => {
    const inputs = ['packages/app/src/x.ts', 'packages/app', 'packages/app/', 'a/b.txt'];
    for (const input of inputs) {
      const converted = toWorkspaceRelativePath(SUBDIR_LOCATION, input);
      expect(converted === null || !converted.startsWith('/')).toBe(true);
    }
  });
});

describe('toRepoRelativePath 加前缀（写操作 `git add -- <repoRel>` 用）', () => {
  it('工作区即仓库根：原样返回', () => {
    expect(toRepoRelativePath(REPO_ROOT_LOCATION, 'a/b.txt')).toBe('a/b.txt');
  });

  it('子目录工作区：拼回仓库根相对路径', () => {
    expect(toRepoRelativePath(SUBDIR_LOCATION, 'src/x.ts')).toBe('packages/app/src/x.ts');
    expect(toRepoRelativePath(SUBDIR_LOCATION, 'src\\x.ts')).toBe('packages/app/src/x.ts');
    expect(toRepoRelativePath(SUBDIR_LOCATION, './src/x.ts')).toBe('packages/app/src/x.ts');
    expect(toRepoRelativePath(SUBDIR_LOCATION, '')).toBe('packages/app');
  });

  it('`..` 逃逸与绝对路径抛 unknown（拒绝换算成仓库相对路径）', () => {
    const escapes = ['../x.ts', '../../etc/passwd', 'src/../../etc/passwd', '/etc/passwd'];
    for (const input of escapes) {
      const failure = captureError(() => toRepoRelativePath(SUBDIR_LOCATION, input));
      if (!(failure instanceof GitCommandError)) {
        throw new Error(`期望 "${input}" 抛 GitCommandError，实际拿到：${String(failure)}`);
      }
      expect(failure.code).toBe('unknown');
      expect(failure.message).toContain('越出');
    }
  });

  it('与 toWorkspaceRelativePath 往返自洽', () => {
    const workspaceRelativePaths = ['src/x.ts', 'src/中文 目录/文件 名.ts', 'a/b/c.txt'];
    for (const workspaceRelativePath of workspaceRelativePaths) {
      const repoRelativePath = toRepoRelativePath(SUBDIR_LOCATION, workspaceRelativePath);
      expect(repoRelativePath).toBe(`packages/app/${workspaceRelativePath}`);
      expect(toWorkspaceRelativePath(SUBDIR_LOCATION, repoRelativePath)).toBe(
        workspaceRelativePath,
      );
    }
  });
});

// ─── B. 真实仓库对接口径 ───────────────────────────────────────────────────

let testRoot = '';

function makeTempRepo(name: string): string {
  const repo = join(testRoot, name);
  mkdirSync(repo, { recursive: true });
  const run = (args: string[]): void => {
    execFileSync(REAL_GIT, args, { cwd: repo, stdio: 'pipe' });
  };
  run(['init', '-q']);
  run(['config', 'user.email', 'git-repo@test.local']);
  run(['config', 'user.name', 'git-repo-test']);
  // 宿主机可能全局开启签名，缺密钥会让 `commit` 直接失败。
  run(['config', 'commit.gpgsign', 'false']);
  return repo;
}

function commitAll(repo: string, message: string): void {
  execFileSync(REAL_GIT, ['add', '-A'], { cwd: repo, stdio: 'pipe' });
  execFileSync(REAL_GIT, ['commit', '-qm', message], { cwd: repo, stdio: 'pipe' });
}

beforeAll(() => {
  // 必须先 realpath：macOS 的 `/var` → `/private/var` 会让「git 返回的 toplevel」
  // 与「测试自己拼的路径」字面不等。
  testRoot = realpathSync(mkdtempSync(join(tmpdir(), 'openawork-git-repo-')));
});

afterAll(() => {
  if (testRoot.length > 0) {
    rmSync(testRoot, { force: true, recursive: true });
  }
});

describe('locateGitRepo（真实 git）', () => {
  it('工作区即仓库根：prefix 为空串、workTree 为仓库绝对路径、只调用一次 git', async () => {
    const repo = makeTempRepo('root-repo');
    writeFileSync(join(repo, 'a.txt'), 'a\n');
    commitAll(repo, 'seed root repo');

    const calls: string[][] = [];
    const location = await locateGitRepo(createLocalRunner(calls), repo);

    expect(location).toEqual({ gitDir: join(repo, '.git'), prefix: '', workTree: repo });
    // 三项必须来自同一次调用：分多次 spawn 时工作区与仓库的判定可能跨进程不一致。
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual([
      'rev-parse',
      '--show-toplevel',
      '--show-prefix',
      '--absolute-git-dir',
    ]);
  });

  it('工作区是仓库子目录：prefix 为子目录前缀、gitDir 绝对、workTree 仍是仓库根', async () => {
    const repo = makeTempRepo('subdir-repo');
    const workspace = join(repo, 'packages', 'app');
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, 'index.ts'), 'export const a = 1;\n');
    commitAll(repo, 'seed packages/app');

    const location = await locateGitRepo(createLocalRunner(), workspace);

    // git 的 `--show-prefix` 子目录下带尾斜杠，这里必须已经剥掉。
    expect(location.prefix).toBe('packages/app');
    expect(location.workTree).toBe(repo);
    expect(location.gitDir).toBe(join(repo, '.git'));
    expect(isAbsolute(location.gitDir)).toBe(true);

    // 缺陷复现路径：porcelain 给的是仓库根相对路径，换算后才落回工作区。
    expect(toWorkspaceRelativePath(location, 'packages/app/index.ts')).toBe('index.ts');
    expect(toWorkspaceRelativePath(location, 'packages/other/index.ts')).toBeNull();
    expect(isPathWithinWorkspace(location, 'packages/application/index.ts')).toBe(false);
  });

  it('非 git 目录：原样透传 runner 的 not_a_repo（不重新包装错误码）', async () => {
    const plain = join(testRoot, 'plain-dir');
    mkdirSync(plain, { recursive: true });

    const failure = await locateGitRepo(createLocalRunner(), plain).then(
      () => null,
      (error: unknown) => error,
    );

    if (!(failure instanceof GitCommandError)) {
      throw new Error(`期望 not_a_repo 的 GitCommandError，实际拿到：${String(failure)}`);
    }
    expect(failure.code).toBe('not_a_repo');
    expect(failure.exitCode).not.toBeNull();
    expect(failure.stderr.length).toBeGreaterThan(0);
  });

  it('尚无 commit 的空仓库：rev-parse 不依赖 HEAD，prefix 解析不受影响', async () => {
    const repo = makeTempRepo('empty-repo');
    // 故意不提交任何东西：没有 HEAD、也没有索引条目。

    const atRoot = await locateGitRepo(createLocalRunner(), repo);
    expect(atRoot.prefix).toBe('');
    expect(atRoot.workTree).toBe(repo);

    const workspace = join(repo, 'packages', 'app');
    mkdirSync(workspace, { recursive: true });
    const atSubdir = await locateGitRepo(createLocalRunner(), workspace);
    expect(atSubdir.prefix).toBe('packages/app');
    expect(atSubdir.workTree).toBe(repo);
  });
});
