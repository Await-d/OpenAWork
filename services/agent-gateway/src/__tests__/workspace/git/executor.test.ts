import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  classifyGitFailure,
  DEFAULT_GIT_TIMEOUT_MS,
  defaultGitRunner,
  GIT_SAFE_CONFIG_ARGS,
  GIT_SAFE_ENV,
  probeGitVersion,
  SpawnGitRunner,
} from '../../../workspace/git/executor.js';
import {
  getWorktreeLockDepth,
  resetWorktreeLocksForTests,
  withWorktreeLock,
} from '../../../workspace/git/locks.js';
import { GitCommandError } from '../../../workspace/git/types.js';
import type { GitErrorCode } from '../../../workspace/git/types.js';

/**
 * Git 执行器（`workspace/git/executor.ts`）与工作树锁（`workspace/git/locks.ts`）的
 * 契约回归。覆盖三处历史缺陷与四条加固契约：
 *
 *  1. `core.quotepath` 默认 true ⇒ 中文路径被 C 风格八进制转义（真实文件不可读）；
 *  2. 无超时 ⇒ 卡死的 git 把整个请求挂住（这里用 sleep 替身脚本验证 SIGTERM 路径）；
 *  3. 无互斥 ⇒ 同一 workTree 的并发 git 调用在 `.git/index.lock` 上互撞；
 *  4. 失败不可分类 ⇒ UI 无法映射到空态（`classifyGitFailure` 全表覆盖）。
 */

const REAL_GIT = (() => {
  try {
    return execFileSync('which', ['git'], { encoding: 'utf-8' }).trim();
  } catch {
    // 宿主机没有 git：依赖真实 git 的用例逐个 skipIf 掉，其余用例照常跑。
    return '';
  }
})();

const HAS_GIT = REAL_GIT.length > 0;

let testRoot = '';
let binDir = '';

/** 用真实 git 建一个可以提交的空仓库（干净、无 hooks，结果不受宿主机模板影响）。 */
function makeRepo(name: string): string {
  const dir = join(testRoot, name);
  mkdirSync(dir, { recursive: true });
  for (const args of [
    ['init', '-q'],
    ['config', 'user.email', 'git-executor@test.local'],
    ['config', 'user.name', 'git-executor-test'],
  ]) {
    execFileSync(REAL_GIT, args, { cwd: dir, stdio: 'pipe' });
  }
  // 宿主机全局 core.hooksPath / 模板可能带 hook，会让 commit 行为不可预期。
  rmSync(join(dir, '.git', 'hooks'), { recursive: true, force: true });
  return dir;
}

/** 写一个可执行的替身脚本，用 `gitBinary` 指过去即可绕开真实 git。 */
function makeFakeGit(name: string, body: string): string {
  const file = join(binDir, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}

/** 取出「预期会失败」的调用错误，避免到处写 unknown 断言类型。 */
async function captureError(promise: Promise<unknown>): Promise<GitCommandError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof GitCommandError) return error;
    throw error;
  }
  throw new Error('预期 git 调用失败，但它成功了');
}

beforeAll(() => {
  testRoot = mkdtempSync(join(tmpdir(), 'openawork-git-executor-'));
  binDir = join(testRoot, 'bin');
  mkdirSync(binDir, { recursive: true });
});

afterAll(() => {
  rmSync(testRoot, { recursive: true, force: true });
});

describe('安全基线常量', () => {
  it('配置与环境下限固定，且不硬编码 PATH / HOME', () => {
    expect(GIT_SAFE_CONFIG_ARGS).toEqual([
      '-c',
      'core.quotepath=false',
      '-c',
      'core.autocrlf=false',
      '-c',
      'core.longpaths=true',
    ]);
    expect(GIT_SAFE_ENV).toMatchObject({
      GIT_TERMINAL_PROMPT: '0',
      GIT_OPTIONAL_LOCKS: '0',
      GIT_EDITOR: 'true',
      GIT_PAGER: 'cat',
      LC_ALL: 'C',
    });
    // PATH / HOME 必须由 process.env 继承（不同平台路径不同），不得写死。
    expect(Object.keys(GIT_SAFE_ENV)).not.toContain('PATH');
    expect(Object.keys(GIT_SAFE_ENV)).not.toContain('HOME');
    expect(DEFAULT_GIT_TIMEOUT_MS).toBe(30_000);
  });
});

describe('SpawnGitRunner — 真实 git', () => {
  it.skipIf(!HAS_GIT)('非 ASCII 路径原样输出，不带 C 风格八进制转义', async () => {
    const repo = makeRepo('non-ascii');
    const chineseFile = '中文文件.txt';

    writeFileSync(join(repo, chineseFile), 'base\n');
    execFileSync(REAL_GIT, ['add', '-A'], { cwd: repo, stdio: 'pipe' });
    execFileSync(REAL_GIT, ['commit', '-qm', 'seed'], { cwd: repo, stdio: 'pipe' });
    writeFileSync(join(repo, chineseFile), 'changed\n');

    const result = await defaultGitRunner.run(['status', '--porcelain', '-u'], {
      cwd: repo,
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(chineseFile);
    // quotepath=true（git 默认）会输出 "\344\270\255\346\226\207..." 这类转义。
    expect(result.stdout).not.toContain('"\\344');
  });

  it.skipIf(!HAS_GIT)('普通目录跑 git status → not_a_repo（错误体带 argv 摘要）', async () => {
    const plainDir = join(testRoot, 'plain-dir');
    mkdirSync(plainDir, { recursive: true });

    const error = await captureError(defaultGitRunner.run(['status'], { cwd: plainDir }));

    expect(error.code).toBe('not_a_repo');
    expect(error.exitCode).not.toBe(0);
    expect(error.message).toContain('status');
  });

  it.skipIf(!HAS_GIT)('probeGitVersion 解析真实 git version', async () => {
    const version = await probeGitVersion();

    expect(version.major).toBeGreaterThanOrEqual(2);
    expect(Number.isInteger(version.minor)).toBe(true);
    expect(Number.isInteger(version.patch)).toBe(true);
    expect(version.raw).toContain('git version');
  });
});

describe('SpawnGitRunner — 行为边界', () => {
  it('cwd 非绝对路径 → unknown（不放行相对路径）', async () => {
    const error = await captureError(defaultGitRunner.run(['status'], { cwd: 'relative/dir' }));

    expect(error.code).toBe('unknown');
    expect(error.message).toContain('绝对路径');
  });

  it('可执行文件不存在 → git_missing', async () => {
    const runner = new SpawnGitRunner({ gitBinary: '/nonexistent/git-xyz' });

    const error = await captureError(runner.run(['version'], { cwd: testRoot }));

    expect(error.code).toBe('git_missing');
    expect(error.exitCode).toBeNull();
  });

  it('超时：SIGTERM 后 3s 内以 timeout 结束（不依赖真实 git）', async () => {
    const sleeper = makeFakeGit('fake-git-sleep', 'sleep 5');
    const runner = new SpawnGitRunner({ gitBinary: sleeper });
    const startedAt = Date.now();

    const error = await captureError(runner.run(['version'], { cwd: testRoot, timeoutMs: 150 }));

    expect(error.code).toBe('timeout');
    expect(error.exitCode).toBeNull();
    expect(Date.now() - startedAt).toBeLessThan(3_000);
  });

  it('stdout 超上限时保留头部并正常 resolve（截断由调用方按记录边界处理）', async () => {
    const spammer = makeFakeGit(
      'fake-git-spam',
      [
        'i=0',
        'while [ "$i" -lt 512 ]; do',
        "  printf 'abcdefghijklmnopqrstuvwxyz0123456789'",
        '  i=$((i + 1))',
        'done',
      ].join('\n'),
    );
    const runner = new SpawnGitRunner({ gitBinary: spammer });

    const result = await runner.run(['version'], { cwd: testRoot, maxStdoutBytes: 1024 });

    expect(result.exitCode).toBe(0);
    expect(result.stdout.length).toBe(1024);
    expect(result.stdout.startsWith('abcdefghijklmnopqrstuvwxyz')).toBe(true);
  });

  it('有 stdin 时写入并关闭；无 stdin 也必须 end()（git 不会等输入）', async () => {
    const catGit = makeFakeGit('fake-git-cat', 'cat');
    const runner = new SpawnGitRunner({ gitBinary: catGit });

    const withStdin = await runner.run(['hash-object', '--stdin'], {
      cwd: testRoot,
      stdin: 'hello-stdin',
    });
    expect(withStdin.stdout).toBe('hello-stdin');

    // 没有 stdin 却不能 hang：脚本里的 cat 只有拿到 EOF 才会退出。
    const withoutStdin = await runner.run(['version'], { cwd: testRoot, timeoutMs: 5_000 });
    expect(withoutStdin.stdout).toBe('');
  });

  it('GIT_SAFE_ENV 覆盖调用方 env（安全基线不可被放宽）', async () => {
    const envEcho = makeFakeGit(
      'fake-git-env',
      'printf "%s|%s|%s|%s" "$GIT_TERMINAL_PROMPT" "$LC_ALL" "$GIT_PAGER" "$GIT_OPTIONAL_LOCKS"',
    );
    const runner = new SpawnGitRunner({ gitBinary: envEcho });

    const result = await runner.run(['version'], {
      cwd: testRoot,
      env: { GIT_TERMINAL_PROMPT: '1', LC_ALL: 'zh_CN.UTF-8', GIT_PAGER: 'less' },
    });

    expect(result.stdout).toBe('0|C|cat|0');
  });

  it('版本输出不可解析 → unknown；缺二进制透传 git_missing', async () => {
    const garbage = makeFakeGit('fake-git-garbage', 'printf "not-a-version\\n"');

    const unparsable = await captureError(
      probeGitVersion(new SpawnGitRunner({ gitBinary: garbage }), testRoot),
    );
    expect(unparsable.code).toBe('unknown');

    const missing = await captureError(
      probeGitVersion(new SpawnGitRunner({ gitBinary: '/nonexistent/git-xyz' }), testRoot),
    );
    expect(missing.code).toBe('git_missing');
  });
});

describe('classifyGitFailure — 错误分类表', () => {
  const cases: ReadonlyArray<readonly [string, GitErrorCode]> = [
    // 索引锁 / hook 必须先判：它们的文案里可能夹带后面那些通用词。
    ["fatal: Unable to create '/repo/.git/index.lock': File exists.", 'index_locked'],
    ['Another index.lock is lingering', 'index_locked'],
    ['fatal: File exists', 'index_locked'],
    ['husky - pre-commit hook failed', 'hook_failed'],
    ['husky - commit-msg hook failed', 'hook_failed'],
    ['pre-commit hook declined the commit', 'hook_failed'],
    ['.husky/pre-commit: line 3: lint-staged: command not found', 'hook_failed'],
    ['lint-staged failed with exit code 1', 'hook_failed'],
    // 仓库 / HEAD
    ['fatal: not a git repository (or any of the parent directories): .git', 'not_a_repo'],
    ['fatal: not a git repo', 'not_a_repo'],
    [
      "fatal: ambiguous argument 'HEAD': unknown revision or path not in the working tree.",
      'no_head',
    ],
    ["fatal: could not resolve 'HEAD'", 'no_head'],
    ['error: unknown revision HEAD', 'no_head'],
    ["fatal: bad revision 'HEAD'", 'no_head'],
    // 认证
    ['fatal: Authentication failed for https://example.com/repo.git/', 'auth_required'],
    [
      'fatal: could not read Username for https://example.com: terminal prompts disabled',
      'auth_required',
    ],
    ['fatal: terminal prompts disabled', 'auth_required'],
    ['git@example.com: Permission denied (publickey).', 'auth_required'],
    // 仓库损坏
    ['fatal: not a valid object name: HEAD~1', 'repo_corrupt'],
    ['error: loose object 8ab1c4 is corrupt', 'repo_corrupt'],
    ['error: bad object refs/heads/main', 'repo_corrupt'],
    // 版本过旧
    ["error: unknown option `no-such-flag'", 'unsupported_git_version'],
    ["git: 'switch' is not a git command. See 'git --help'.", 'unsupported_git_version'],
    ['error: unsupported protocol version', 'unsupported_git_version'],
    // 兜底
    ['fatal: 完全陌生的错误', 'unknown'],
    ['', 'unknown'],
  ];

  it.each(cases)('%s → %s', (stderr, expected) => {
    expect(classifyGitFailure({ argv: ['status'], exitCode: 128, stderr })).toBe(expected);
  });

  it('大小写不敏感', () => {
    expect(
      classifyGitFailure({
        argv: ['status'],
        exitCode: 128,
        stderr: 'FATAL: NOT A GIT REPOSITORY',
      }),
    ).toBe('not_a_repo');
  });
});

describe('withWorktreeLock — 工作树互斥', () => {
  beforeEach(() => {
    resetWorktreeLocksForTests();
  });

  it('8 个并发调用严格串行（最大并发 1）且全部执行', async () => {
    const workTree = join(testRoot, 'lock-serial');
    const order: string[] = [];
    let active = 0;
    let maxActive = 0;

    const tasks = Array.from({ length: 8 }, (_unused, index) =>
      withWorktreeLock(workTree, async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        order.push(`in:${index}`);
        await new Promise<void>((resolveTick) => setTimeout(resolveTick, 1));
        order.push(`out:${index}`);
        active -= 1;
      }),
    );

    // depth 统计「持有中 + 排队中」，8 次调用同步入队后即为 8。
    expect(getWorktreeLockDepth(workTree)).toBe(8);

    await Promise.all(tasks);

    expect(maxActive).toBe(1);
    expect(order).toEqual(
      Array.from({ length: 8 }, (_unused, index) => [`in:${index}`, `out:${index}`]).flat(),
    );
    expect(getWorktreeLockDepth(workTree)).toBe(0);
  });

  it('键按解析后的绝对路径归一（尾斜杠 / `..` 是同一把锁）', async () => {
    const workTree = join(testRoot, 'lock-resolve');
    let observedDepth = -1;

    await withWorktreeLock(`${workTree}/`, async () => {
      observedDepth = getWorktreeLockDepth(join(workTree, 'sub', '..'));
    });

    expect(observedDepth).toBe(1);
    expect(getWorktreeLockDepth(workTree)).toBe(0);
  });

  it('上一个持有者抛错时队列不死锁', async () => {
    const workTree = join(testRoot, 'lock-throw');

    await expect(
      withWorktreeLock(workTree, async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    await expect(withWorktreeLock(workTree, async () => 'second')).resolves.toBe('second');
    expect(getWorktreeLockDepth(workTree)).toBe(0);
  });
});
