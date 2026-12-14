import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { readFileDiff } from '../../../workspace/git/diff.js';
import { defaultGitRunner } from '../../../workspace/git/executor.js';
import { locateGitRepo } from '../../../workspace/git/repo.js';
import { GitCommandError } from '../../../workspace/git/types.js';
import type { GitLocation, GitRunner } from '../../../workspace/git/types.js';

/**
 * 文件级 diff（`workspace/git/diff.ts`）的契约回归。
 *
 * 背景（缺陷 D-4，已复现）：旧实现只会跑 `git diff -- <path>`，因此**任何被
 * `git add` 过的文件在面板里都渲染成空 diff** —— 改动明明在，用户却看到「没有差异」，
 * 只能去终端里看。根因不是 git 的问题，而是「比较哪两侧」这个维度根本没被表达出来：
 *
 *   - `worktree-vs-index` 回答「还没暂存什么」；
 *   - `index-vs-head`    回答「下一次提交会带上什么」（`git add` 之后看这里）；
 *   - `worktree-vs-head` 回答「相对最后一次提交，净改动是什么」；
 *   - `ref-vs-ref`       回答「两个提交之间差了什么」；
 *   - 未跟踪文件 git 根本不产出 diff，必须自己合成 new-file patch。
 *
 * 因此本文件用**真实 git**（`mkdtemp` 建临时仓库，与
 * `workspace-reconcile.test.ts` 同一套路）钉住两件事：
 *
 *  A. 四个 scope 各自命中正确的比较轴，尤其是 D-4 的「两侧同时断言」——
 *     只断言「`index-vs-head` 非空」可以靠实现取巧通过，必须同时断言
 *     「`worktree-vs-index` 为空」，才真正排除了旧的单一轴行为。
 *  B. 未跟踪文件的合成 patch 在**字节层面**可用：`new file mode` / `+++ b/<path>`、
 *     正确的 `+` 行数、非 ASCII 与空格文件名不转义、二进制不产出伪文本，
 *     以及 `maxBytes` 截断既不越界也不切断 UTF-8 字符。
 */

const REAL_GIT = execFileSync('which', ['git'], { encoding: 'utf-8' }).trim();

/** 所有临时仓库根目录，`afterAll` 统一清理（用例失败也要清）。 */
const createdRoots: string[] = [];

/** 跑一条 git 命令并返回 stdout。失败直接抛出（用例内即为失败）。 */
function runGit(cwd: string, args: readonly string[]): string {
  // `encoding: 'utf-8'` 时返回值恒为 string；不要再写 `typeof === 'string'` 分支
  // —— 那会把 else 分支收窄成 never，`output.toString()` 直接类型报错。
  return execFileSync(REAL_GIT, [...args], {
    cwd,
    encoding: 'utf-8',
    stdio: 'pipe',
  });
}

/**
 * 建一个最小可提交的仓库：本地身份 + 关掉 gpg 签名 + 关掉行尾转换。
 *
 * `commit.gpgsign` 必须显式关掉：CI / 开发机上可能存在全局签名配置，一旦开启
 * 而没有可用密钥，所有 `commit` 都会失败，用例会以「和被测代码无关」的理由红。
 */
function createRepo(): string {
  const root = mkdtempSync(join(tmpdir(), 'openawork-git-diff-'));
  createdRoots.push(root);
  runGit(root, ['init', '--quiet']);
  runGit(root, ['config', 'user.name', 'OpenAWork Test']);
  runGit(root, ['config', 'user.email', 'test@openawork.local']);
  runGit(root, ['config', 'commit.gpgsign', 'false']);
  runGit(root, ['config', 'core.autocrlf', 'false']);
  return root;
}

/** 写文件（自动建父目录），保证「子目录工作区」用例也能直接用。 */
function writeRepoFile(root: string, relativePath: string, content: string): void {
  const absolutePath = join(root, relativePath);
  mkdirSync(dirname(absolutePath), { recursive: true });
  writeFileSync(absolutePath, content, 'utf8');
}

/** 建一个空目录（`locateGitRepo` 需要一个真实存在的 cwd）。 */
function makeDir(root: string, relativePath: string): void {
  mkdirSync(join(root, relativePath), { recursive: true });
}

/** 暂存全部改动并提交。 */
function commitAll(root: string, message: string): void {
  runGit(root, ['add', '-A']);
  runGit(root, ['commit', '--quiet', '-m', message]);
}

/** 用真实执行器定位仓库：`gitDir` / `prefix` 都由 `rev-parse` 给出，不做臆测。 */
async function openRepo(workspaceRoot: string): Promise<GitLocation> {
  return locateGitRepo(defaultGitRunner, workspaceRoot);
}

/** 统计 patch 的「新增行」条数（排除 `+++ b/<path>` 头部）。 */
function countAddedLines(patch: string): number {
  return patch.split('\n').filter((line) => line.startsWith('+') && !line.startsWith('+++')).length;
}

/** 捕获异步抛出物并保持 `unknown`：`expect(...).rejects` 拿不到 `code` / `message` 的类型收窄。 */
async function captureError(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  return null;
}

/** 断言拿到的是 `GitCommandError`，返回宽化后的实例（避免 `as` 断言）。 */
function expectGitCommandError(error: unknown): GitCommandError {
  expect(error).toBeInstanceOf(GitCommandError);
  if (!(error instanceof GitCommandError)) {
    throw new Error('期望抛出 GitCommandError');
  }
  return error;
}

/**
 * 记录型 runner：把每次 argv 抄一份再交给真实执行器。
 *
 * 用于钉住「命令矩阵」这个契约本身 —— 只看 diff 结果无法发现「漏了 `--`」或
 * 「忘了 `--cached`」，而这两处一错，行为会静默退化到另一条比较轴（正是 D-4）。
 */
function createRecordingRunner(calls: string[][]): GitRunner {
  return {
    run(argv, options) {
      calls.push([...argv]);
      return defaultGitRunner.run(argv, options);
    },
  };
}

/** 生成 `maxBytes` 场景用的长文本：每行固定宽度，便于精确推断能装下几行。 */
function buildLongText(lineCount: number): string {
  const lines: string[] = [];
  for (let index = 0; index < lineCount; index += 1) {
    lines.push(`line-${String(index).padStart(3, '0')}-${'x'.repeat(30)}`);
  }
  return `${lines.join('\n')}\n`;
}

afterAll(() => {
  for (const root of createdRoots) {
    rmSync(root, { force: true, recursive: true });
  }
});

// ─── A. 四个 scope 的比较轴 ────────────────────────────────────────────────

describe('readFileDiff —— 比较轴的可见性', () => {
  it('worktree-vs-index：编辑已跟踪文件后返回非空 patch', async () => {
    const root = createRepo();
    writeRepoFile(root, 'a.txt', 'one\n');
    commitAll(root, 'base');
    writeRepoFile(root, 'a.txt', 'one\ntwo\n');

    const diff = await readFileDiff(defaultGitRunner, await openRepo(root), {
      path: 'a.txt',
      scope: 'worktree-vs-index',
    });

    expect(diff.path).toBe('a.txt');
    expect(diff.scope).toBe('worktree-vs-index');
    expect(diff.patch).toContain('--- a/a.txt');
    expect(diff.patch).toContain('+++ b/a.txt');
    expect(diff.patch).toContain('+two');
    expect(diff.truncated).toBeUndefined();
    expect(diff.binary).toBeUndefined();
  });

  it('git add 之后：worktree-vs-index 为空、index-vs-head 非空（缺陷 D-4 两侧同时断言）', async () => {
    const root = createRepo();
    writeRepoFile(root, 'a.txt', 'one\n');
    commitAll(root, 'base');
    writeRepoFile(root, 'a.txt', 'one\ntwo\n');
    runGit(root, ['add', '--', 'a.txt']);

    const location = await openRepo(root);
    const worktreeVsIndex = await readFileDiff(defaultGitRunner, location, {
      path: 'a.txt',
      scope: 'worktree-vs-index',
    });
    const indexVsHead = await readFileDiff(defaultGitRunner, location, {
      path: 'a.txt',
      scope: 'index-vs-head',
    });

    // 已暂存的改动在「工作区 vs 索引」这一轴上**必须**为空 —— 这正是旧实现
    // 渲染空白 diff 的位置；只断言另一侧非空不足以锁住缺陷。
    expect(worktreeVsIndex.patch).toBe('');
    expect(worktreeVsIndex.binary).toBeUndefined();

    expect(indexVsHead.patch).not.toBe('');
    expect(indexVsHead.patch).toContain('+two');
    expect(indexVsHead.patch).toContain('--- a/a.txt');
    expect(indexVsHead.patch).toContain('+++ b/a.txt');
  });

  it('worktree-vs-head：未暂存编辑返回非空 patch', async () => {
    const root = createRepo();
    writeRepoFile(root, 'a.txt', 'one\n');
    commitAll(root, 'base');
    writeRepoFile(root, 'a.txt', 'one\ntwo\n');

    const diff = await readFileDiff(defaultGitRunner, await openRepo(root), {
      path: 'a.txt',
      scope: 'worktree-vs-head',
    });

    expect(diff.patch).toContain('-');
    expect(diff.patch).toContain('+two');
    expect(diff.patch).toContain('+++ b/a.txt');
  });

  it('空仓库（无 commit）：worktree-vs-head 不抛错并回落到 --cached', async () => {
    const root = createRepo();
    writeRepoFile(root, 'first.txt', 'hello\n');
    runGit(root, ['add', '--', 'first.txt']);

    const location = await openRepo(root);
    const worktreeVsHead = await readFileDiff(defaultGitRunner, location, {
      path: 'first.txt',
      scope: 'worktree-vs-head',
    });
    const indexVsHead = await readFileDiff(defaultGitRunner, location, {
      path: 'first.txt',
      scope: 'index-vs-head',
    });

    expect(worktreeVsHead.patch).not.toBe('');
    expect(worktreeVsHead.patch).toContain('new file mode 100644');
    expect(worktreeVsHead.patch).toContain('+hello');
    // 无 HEAD 可比较时，语义上等价于「暂存区 vs 空树」，必须与 --cached 完全一致。
    expect(worktreeVsHead.patch).toBe(indexVsHead.patch);
  });

  it('ref-vs-ref：两个 commit 之间返回期望的 -/+ 行', async () => {
    const root = createRepo();
    writeRepoFile(root, 'a.txt', 'old\n');
    commitAll(root, 'c1');
    const fromRef = runGit(root, ['rev-parse', 'HEAD']).trim();
    writeRepoFile(root, 'a.txt', 'new\n');
    commitAll(root, 'c2');
    const toRef = runGit(root, ['rev-parse', 'HEAD']).trim();

    const diff = await readFileDiff(defaultGitRunner, await openRepo(root), {
      path: 'a.txt',
      scope: 'ref-vs-ref',
      fromRef,
      toRef,
    });

    expect(diff.patch).toContain('-old');
    expect(diff.patch).toContain('+new');
    expect(diff.patch).not.toContain('-new');
  });

  it('ref-vs-ref：不存在的 ref 抛 GitCommandError（code=unknown 且消息点名该 ref）', async () => {
    const root = createRepo();
    writeRepoFile(root, 'a.txt', 'old\n');
    commitAll(root, 'c1');
    const toRef = runGit(root, ['rev-parse', 'HEAD']).trim();
    const location = await openRepo(root);

    const error = expectGitCommandError(
      await captureError(() =>
        readFileDiff(defaultGitRunner, location, {
          path: 'a.txt',
          scope: 'ref-vs-ref',
          fromRef: 'no-such-ref-xyz',
          toRef,
        }),
      ),
    );
    expect(error.code).toBe('unknown');
    expect(error.message).toContain('no-such-ref-xyz');
    expect(error.message).toContain(toRef);
  });

  it('ref-vs-ref：缺少 fromRef / toRef 时直接报可读错误（不猜默认分支）', async () => {
    const root = createRepo();
    writeRepoFile(root, 'a.txt', 'old\n');
    commitAll(root, 'c1');
    const location = await openRepo(root);

    const missingFrom = expectGitCommandError(
      await captureError(() =>
        readFileDiff(defaultGitRunner, location, {
          path: 'a.txt',
          scope: 'ref-vs-ref',
          toRef: 'HEAD',
        }),
      ),
    );
    expect(missingFrom.code).toBe('unknown');
    expect(missingFrom.message).toContain('fromRef');

    const missingTo = expectGitCommandError(
      await captureError(() =>
        readFileDiff(defaultGitRunner, location, {
          path: 'a.txt',
          scope: 'ref-vs-ref',
          fromRef: 'HEAD',
        }),
      ),
    );
    expect(missingTo.code).toBe('unknown');
    expect(missingTo.message).toContain('toRef');
  });

  it('子目录工作区：按仓库相对路径命中正确文件（不是仓库邻居）', async () => {
    const root = createRepo();
    writeRepoFile(root, 'packages/app/a.txt', 'one\n');
    commitAll(root, 'base');
    const location = await openRepo(join(root, 'packages/app'));
    expect(location.prefix).toBe('packages/app');

    writeRepoFile(root, 'packages/app/a.txt', 'one\ntwo\n');
    const diff = await readFileDiff(defaultGitRunner, location, {
      path: 'a.txt',
      scope: 'worktree-vs-index',
    });

    // 回传的是**工作区相对**路径，patch 里是**仓库相对**路径 —— 两个坐标系不得混用。
    expect(diff.path).toBe('a.txt');
    expect(diff.patch).toContain('+++ b/packages/app/a.txt');
    expect(diff.patch).toContain('+two');
  });

  it('子目录工作区：路径逃逸（../）抛 GitCommandError 而不是读取仓库其他位置', async () => {
    const root = createRepo();
    writeRepoFile(root, 'packages/app/a.txt', 'one\n');
    writeRepoFile(root, 'outside.txt', 'secret\n');
    commitAll(root, 'base');
    makeDir(root, 'packages/app');
    const location = await openRepo(join(root, 'packages/app'));

    const error = expectGitCommandError(
      await captureError(() =>
        readFileDiff(defaultGitRunner, location, {
          path: '../outside.txt',
          scope: 'worktree-vs-index',
        }),
      ),
    );
    expect(error.code).toBe('unknown');
  });

  it('命令矩阵：四个 scope 的 argv 精确形态（加固参数 / 比较轴 / -- 分隔符）', async () => {
    const root = createRepo();
    writeRepoFile(root, 'a.txt', 'one\n');
    commitAll(root, 'base');
    writeRepoFile(root, 'a.txt', 'one\ntwo\n');
    const fromRef = runGit(root, ['rev-parse', 'HEAD']).trim();

    // 记录型 runner 只包 diff 调用：`openRepo` 走的仍是真实执行器，不进记录。
    const calls: string[][] = [];
    const runner = createRecordingRunner(calls);
    const location = await openRepo(root);

    await readFileDiff(runner, location, { path: 'a.txt', scope: 'worktree-vs-index' });
    expect(calls.at(-1)).toEqual([
      'diff',
      '--no-color',
      '--no-ext-diff',
      '-M',
      '-U3',
      '--',
      'a.txt',
    ]);

    await readFileDiff(runner, location, { path: 'a.txt', scope: 'index-vs-head' });
    expect(calls.at(-1)).toEqual([
      'diff',
      '--cached',
      '--no-color',
      '--no-ext-diff',
      '-M',
      '-U3',
      '--',
      'a.txt',
    ]);

    await readFileDiff(runner, location, {
      path: 'a.txt',
      scope: 'worktree-vs-head',
      contextLines: 5,
    });
    expect(calls.at(-1)).toEqual([
      'diff',
      'HEAD',
      '--no-color',
      '--no-ext-diff',
      '-M',
      '-U5',
      '--',
      'a.txt',
    ]);

    await readFileDiff(runner, location, {
      path: 'a.txt',
      scope: 'ref-vs-ref',
      fromRef,
      toRef: 'HEAD',
    });
    expect(calls.at(-1)).toEqual([
      'diff',
      fromRef,
      'HEAD',
      '--no-color',
      '--no-ext-diff',
      '-M',
      '-U3',
      '--',
      'a.txt',
    ]);
  });
});

// ─── B. 未跟踪文件：合成 patch ─────────────────────────────────────────────

describe('readFileDiff —— 未跟踪文件合成 patch', () => {
  it('合成 new file patch，且 + 行数与 hunk 计数一致', async () => {
    const root = createRepo();
    writeRepoFile(root, 'notes.md', 'alpha\nbeta\ngamma\n');

    const diff = await readFileDiff(defaultGitRunner, await openRepo(root), {
      path: 'notes.md',
      scope: 'worktree-vs-index',
    });

    expect(diff.patch.startsWith('diff --git a/notes.md b/notes.md\n')).toBe(true);
    expect(diff.patch).toContain('new file mode 100644');
    expect(diff.patch).toContain('--- /dev/null');
    expect(diff.patch).toContain('+++ b/notes.md');
    expect(diff.patch).toContain('@@ -0,0 +1,3 @@');
    expect(countAddedLines(diff.patch)).toBe(3);
    expect(diff.patch).toContain('+alpha');
    expect(diff.patch).toContain('+gamma');
    expect(diff.truncated).toBeUndefined();
    expect(diff.binary).toBeUndefined();
  });

  it('未跟踪的二进制文件：binary=true 且 patch 为空（不合成伪文本）', async () => {
    const root = createRepo();
    writeFileSync(join(root, 'blob.bin'), Buffer.from([0x00, 0x01]));

    const diff = await readFileDiff(defaultGitRunner, await openRepo(root), {
      path: 'blob.bin',
      scope: 'worktree-vs-index',
    });

    expect(diff.binary).toBe(true);
    expect(diff.patch).toBe('');
    expect(diff.truncated).toBeUndefined();
  });

  it('未跟踪文件：非 ASCII 与含空格的文件名不转义（core.quotepath=false 同款语义）', async () => {
    const root = createRepo();
    writeRepoFile(root, '中文.txt', '第一行\n');
    writeRepoFile(root, 'with space.txt', 'body\n');

    const location = await openRepo(root);
    const cjk = await readFileDiff(defaultGitRunner, location, {
      path: '中文.txt',
      scope: 'worktree-vs-index',
    });
    const spaced = await readFileDiff(defaultGitRunner, location, {
      path: 'with space.txt',
      scope: 'worktree-vs-index',
    });

    expect(cjk.patch).toContain('diff --git a/中文.txt b/中文.txt');
    expect(cjk.patch).toContain('+++ b/中文.txt');
    expect(cjk.patch).toContain('+第一行');
    expect(cjk.patch).not.toContain('"');
    expect(cjk.patch).not.toContain('\\344');

    expect(spaced.patch).toContain('+++ b/with space.txt');
    expect(spaced.patch).not.toContain('"');
  });
});

// ─── C. 上限与截断 ────────────────────────────────────────────────────────

describe('readFileDiff —— maxBytes 截断', () => {
  it('未跟踪大文件：truncated=true 且输出不超过 maxBytes', async () => {
    const root = createRepo();
    writeRepoFile(root, 'big.txt', buildLongText(200));

    const diff = await readFileDiff(defaultGitRunner, await openRepo(root), {
      path: 'big.txt',
      maxBytes: 400,
      scope: 'worktree-vs-index',
    });

    expect(diff.truncated).toBe(true);
    expect(Buffer.byteLength(diff.patch, 'utf8')).toBeLessThanOrEqual(400);
    expect(countAddedLines(diff.patch)).toBeLessThan(200);
    expect(countAddedLines(diff.patch)).toBeGreaterThan(0);
  });

  it('已跟踪大改动：truncated=true 且输出不超过 maxBytes', async () => {
    const root = createRepo();
    writeRepoFile(root, 'a.txt', 'base\n');
    commitAll(root, 'base');
    writeRepoFile(root, 'a.txt', buildLongText(200));

    const diff = await readFileDiff(defaultGitRunner, await openRepo(root), {
      path: 'a.txt',
      maxBytes: 300,
      scope: 'worktree-vs-index',
    });

    expect(diff.truncated).toBe(true);
    expect(Buffer.byteLength(diff.patch, 'utf8')).toBeLessThanOrEqual(300);
    expect(diff.patch.startsWith('diff --git a/a.txt b/a.txt')).toBe(true);
  });

  it('未超限时不带 truncated 标记（默认 512 KiB）', async () => {
    const root = createRepo();
    writeRepoFile(root, 'small.txt', 'only-one-line\n');

    const diff = await readFileDiff(defaultGitRunner, await openRepo(root), {
      path: 'small.txt',
      scope: 'worktree-vs-index',
    });

    expect(diff.truncated).toBeUndefined();
    expect(diff.patch).toContain('+only-one-line');
  });
});
