import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { readFileDiff } from '../../../workspace/git/diff.js';
import { defaultGitRunner } from '../../../workspace/git/executor.js';
import { readFileHunks, stageHunks, unstageHunks } from '../../../workspace/git/patch.js';
import { locateGitRepo } from '../../../workspace/git/repo.js';
import { GitCommandError } from '../../../workspace/git/types.js';
import type { GitHunk } from '../../../workspace/git/patch.js';
import type { GitRunner } from '../../../workspace/git/types.js';
import type { GitWriteContext } from '../../../workspace/git/write.js';

/**
 * `workspace/git/patch.ts`（hunk 级暂存 / 取消暂存）的契约回归。
 *
 * 产品动机是 VS Code 的核心心智模型「只暂存这个文件的一半」：今天面板只能整文件
 * 暂存，一个混合改动要么整份提交、要么整份不提交。下面每条用例都钉住这个模型里
 * 一个会**静默出错**的环节：
 *
 *  - **代码块下标是「相对当前 patch」的**：暂存第 0 块之后，工作区 patch 只剩一块，
 *    原来的下标 1 就变成越界。「再次暂存」与「沿用旧下标」两条用例一起把这条时序
 *    风险钉死；
 *  - **`--recount` 是必需项**：只应用一块时，块头里的行号与真实落点必然不一致，
 *    重编号（而不是交给 git 按偏移量重算）会把补丁打到错误位置 ——「只暂存第一块
 *    （含净增行）」那条用例用 `git show :<path>` 逐字节核对索引内容；
 *  - **未跟踪文件没有 git patch**：读取侧合成了 new-file patch，落索引时它必须能被
 *    `git apply --cached` 接受（整文件进索引是唯一合理语义）；
 *  - **二进制文件无法按块拆**：必须给出可操作的中文提示，而不是让 `git apply`
 *    用 `patch does not apply` 报一句天书。
 *
 * 全部用例跑**真实 git**（临时目录 + `git init`）：本模块的价值就在于与 `git apply`
 * 的对接语义（偏移量重算、`--cached` 只动索引、`--reverse` 的撤销方向），任何替身
 * 都验证不了这三点。
 */

/**
 * 隔离用户全局 / 系统 gitconfig（`NUL` 是 Windows 的空设备，等价于 /dev/null）。
 *
 * 不隔离会把开发机配置带进断言：`commit.gpgsign=true` 会让每次提交去等 gpg 口令
 * （CI 直接超时）。仓库局部配置由 `createRepo` 自己写。
 */
process.env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';

const temporaryRoots: string[] = [];

afterAll(() => {
  for (const root of temporaryRoots) {
    rmSync(root, { force: true, recursive: true });
  }
  temporaryRoots.length = 0;
});

/** 跑一条 git 命令并返回 stdout；失败直接抛出（用例里不需要软失败）。 */
function runGit(cwd: string, argv: readonly string[]): string {
  return execFileSync('git', ['-c', 'core.quotepath=false', ...argv], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
  });
}

/** 在临时目录里造一个仓库（`withInitialCommit` 为 false 时是无 HEAD 的空仓库）。 */
function createRepo(withInitialCommit = true): string {
  // realpath：部分平台（macOS）的 tmpdir 是符号链接，而 locateGitRepo 会拒绝
  // 「工作区看起来不在 workTree 之内」的路径。
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'openawork-git-patch-')));
  temporaryRoots.push(root);
  runGit(root, ['init', '-q']);
  runGit(root, ['config', 'user.name', '测试用户']);
  runGit(root, ['config', 'user.email', 'git-patch-test@example.com']);
  runGit(root, ['config', 'commit.gpgsign', 'false']);
  if (withInitialCommit) {
    writeRepoFile(root, 'seed.txt', 'seed\n');
    runGit(root, ['add', '--', 'seed.txt']);
    runGit(root, ['commit', '-q', '-m', 'init']);
  }
  return root;
}

function writeRepoFile(root: string, relativePath: string, content: string): void {
  const absolute = join(root, relativePath);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
}

function readRepoFile(root: string, relativePath: string): string {
  return readFileSync(join(root, relativePath), 'utf8');
}

/**
 * `git status --porcelain -z` → 路径 → 两列状态。
 *
 * 必须加 `-z`：不带它时含空格 / 非 ASCII 的路径会被加 C 风格引号，切片取到的就
 * 不是真实路径了。必须加 `--untracked-files=all`：否则未跟踪**目录**会被折叠成
 * `nested/` 一个条目，按文件精确取状态就取不到。
 * 断言两列而不是整行，是因为本层的核心不变量恰是「哪一列被动」。
 */
function statusMap(root: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const record of runGit(root, ['status', '--porcelain', '-z', '--untracked-files=all']).split(
    '\0',
  )) {
    if (record.length < 4) continue;
    map.set(record.slice(3), record.slice(0, 2));
  }
  return map;
}

async function contextFor(root: string): Promise<GitWriteContext> {
  const location = await locateGitRepo(defaultGitRunner, root);
  return { location, runner: defaultGitRunner };
}

/** 记录 argv 的 runner：用于断言「空 hunkIndexes 不得起子进程」。 */
function createRecordingRunner(calls: string[][]): GitRunner {
  return {
    run(argv, options) {
      calls.push([...argv]);
      return defaultGitRunner.run(argv, options);
    },
  };
}

/** 捕获 `GitCommandError`：多数用例要断言的是错误码与中文文案，不是「抛了」。 */
async function captureError(run: () => Promise<unknown>): Promise<GitCommandError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof GitCommandError) return error;
    throw error;
  }
  throw new Error('期望抛出 GitCommandError，但调用成功返回了');
}

/** 取第 n 个 hunk；`noUncheckedIndexedAccess` 下不允许 `!`，这里显式失败。 */
function hunkAt(hunks: readonly GitHunk[], index: number): GitHunk {
  const hunk = hunks.at(index);
  if (hunk === undefined) {
    throw new Error(`期望存在第 ${String(index)} 个 hunk，实际只有 ${String(hunks.length)} 个`);
  }
  return hunk;
}

/** `1..count` 的定宽行文本：行号与内容一一对应，便于精确断言落点。 */
function numberedLines(count: number): string[] {
  const lines: string[] = [];
  for (let index = 1; index <= count; index += 1) {
    lines.push(`line-${String(index)}`);
  }
  return lines;
}

function textOf(lines: readonly string[]): string {
  return `${lines.join('\n')}\n`;
}

/** 把第 `lineNumber` 行（1 基）替换成给定内容，返回新的行数组。 */
function withReplacedLine(
  lines: readonly string[],
  lineNumber: number,
  replacement: string,
): string[] {
  return lines.map((line, index) => (index === lineNumber - 1 ? replacement : line));
}

// ─── A. 读取：代码块的可见性 ───────────────────────────────────────────────

describe('readFileHunks —— 代码块的可见性', () => {
  it('相隔较远的两个改动返回两个代码块，newStart 与块首行一致', async () => {
    const root = createRepo();
    const ctx = await contextFor(root);
    const base = numberedLines(50);
    writeRepoFile(root, 'f.txt', textOf(base));
    runGit(root, ['add', '--', 'f.txt']);
    runGit(root, ['commit', '-q', '-m', 'base']);

    // 第 2 行与第 40 行相隔 38 行，远超 3 行上下文 → 必然拆成两块。
    const edited = withReplacedLine(
      withReplacedLine(base, 2, 'line-2-edited'),
      40,
      'line-40-edited',
    );
    writeRepoFile(root, 'f.txt', textOf(edited));

    const { hunks, patch } = await readFileHunks(ctx, 'f.txt', 'worktree-vs-index');

    expect(hunks).toHaveLength(2);
    expect(hunkAt(hunks, 0).index).toBe(0);
    expect(hunkAt(hunks, 0).header.startsWith('@@ -1,5 +1,5 @@')).toBe(true);
    // 行 2 命中第一块：上下文 3 行 → 块从第 1 行开始。
    expect(hunkAt(hunks, 0).newStart).toBe(1);
    expect(hunkAt(hunks, 0).newLines).toBe(5);
    expect(hunkAt(hunks, 0).addedLines).toBe(1);
    expect(hunkAt(hunks, 0).removedLines).toBe(1);

    expect(hunkAt(hunks, 1).index).toBe(1);
    expect(hunkAt(hunks, 1).header.startsWith('@@ -37,7 +37,7 @@')).toBe(true);
    // 行 40 命中第二块：37..43 共 7 行。
    expect(hunkAt(hunks, 1).newStart).toBe(37);
    expect(hunkAt(hunks, 1).newLines).toBe(7);
    expect(hunkAt(hunks, 1).addedLines).toBe(1);
    expect(hunkAt(hunks, 1).removedLines).toBe(1);

    // patch 原文一并回传：前端渲染时不该自己再拼一次。
    expect(patch).toContain('--- a/f.txt');
    expect(patch).toContain('+++ b/f.txt');
    expect(patch).toContain('+line-2-edited');
    expect(patch).toContain('+line-40-edited');
  });
});

// ─── B. 暂存：只把选中的块搬进索引 ─────────────────────────────────────────

describe('stageHunks —— 只暂存选中的代码块', () => {
  it('暂存第一块后：索引里有第一处改动、没有第二处；工作区仍保留第二处', async () => {
    const root = createRepo();
    const base = numberedLines(50);
    writeRepoFile(root, 'f.txt', textOf(base));
    runGit(root, ['add', '--', 'f.txt']);
    runGit(root, ['commit', '-q', '-m', 'base']);
    const edited = withReplacedLine(
      withReplacedLine(base, 2, 'line-2-edited'),
      40,
      'line-40-edited',
    );
    writeRepoFile(root, 'f.txt', textOf(edited));

    const ctx = await contextFor(root);
    await stageHunks(ctx, { path: 'f.txt', hunkIndexes: [0] });

    const cached = runGit(root, ['diff', '--cached', '--no-color', '--', 'f.txt']);
    expect(cached).toContain('+line-2-edited');
    expect(cached).not.toContain('line-40-edited');

    const left = runGit(root, ['diff', '--no-color', '--', 'f.txt']);
    expect(left).toContain('+line-40-edited');
    expect(left).not.toContain('line-2-edited');

    // 工作区文件一个字都没动：hunk 暂存只碰索引。
    expect(readRepoFile(root, 'f.txt')).toBe(textOf(edited));
    expect(statusMap(root).get('f.txt')).toBe('MM');
  });

  it('再次暂存（下标按新 patch 重算）后两处都进索引，索引内容逐字节正确', async () => {
    const root = createRepo();
    const base = numberedLines(50);
    writeRepoFile(root, 'f.txt', textOf(base));
    runGit(root, ['add', '--', 'f.txt']);
    runGit(root, ['commit', '-q', '-m', 'base']);
    const edited = withReplacedLine(
      withReplacedLine(base, 2, 'line-2-edited'),
      40,
      'line-40-edited',
    );
    writeRepoFile(root, 'f.txt', textOf(edited));

    const ctx = await contextFor(root);
    await stageHunks(ctx, { path: 'f.txt', hunkIndexes: [0] });

    // 关键：暂存一块之后工作区 patch 重算过，原来的「第 1 块」变成了「第 0 块」。
    const remaining = await readFileHunks(ctx, 'f.txt', 'worktree-vs-index');
    expect(remaining.hunks).toHaveLength(1);
    expect(hunkAt(remaining.hunks, 0).index).toBe(0);
    expect(hunkAt(remaining.hunks, 0).newStart).toBe(37);

    await stageHunks(ctx, { path: 'f.txt', hunkIndexes: [0] });

    const cached = runGit(root, ['diff', '--cached', '--no-color', '--', 'f.txt']);
    expect(cached).toContain('+line-2-edited');
    expect(cached).toContain('+line-40-edited');
    // 工作区已经没有未暂存内容。
    expect(runGit(root, ['diff', '--no-color', '--', 'f.txt'])).toBe('');
    expect(statusMap(root).get('f.txt')).toBe('M ');

    // 索引内容必须等于「两处都改过」的那份文件。
    expect(runGit(root, ['show', ':f.txt'])).toBe(textOf(edited));
  });

  it('暂存后沿用旧下标必须报越界（这就是「下标会漂移」的时序风险）', async () => {
    const root = createRepo();
    const base = numberedLines(50);
    writeRepoFile(root, 'f.txt', textOf(base));
    runGit(root, ['add', '--', 'f.txt']);
    runGit(root, ['commit', '-q', '-m', 'base']);
    const edited = withReplacedLine(
      withReplacedLine(base, 2, 'line-2-edited'),
      40,
      'line-40-edited',
    );
    writeRepoFile(root, 'f.txt', textOf(edited));

    const ctx = await contextFor(root);
    await stageHunks(ctx, { path: 'f.txt', hunkIndexes: [0] });

    // 旧的「第 1 块」此时不存在：必须显式失败，而不是把补丁打到别的位置。
    const error = await captureError(() => stageHunks(ctx, { path: 'f.txt', hunkIndexes: [1] }));
    expect(error.code).toBe('unknown');
    expect(error.message).toContain('1');
    expect(error.message).toContain('1 个');

    // 失败不能留下半应用的索引：第二处改动仍在工作区、仍未暂存。
    expect(runGit(root, ['diff', '--cached', '--no-color', '--', 'f.txt'])).not.toContain(
      'line-40-edited',
    );
  });

  it('一次传入多个下标的块在同一份 patch 上批量应用', async () => {
    const root = createRepo();
    const base = numberedLines(50);
    writeRepoFile(root, 'f.txt', textOf(base));
    runGit(root, ['add', '--', 'f.txt']);
    runGit(root, ['commit', '-q', '-m', 'base']);
    const edited = withReplacedLine(
      withReplacedLine(base, 2, 'line-2-edited'),
      40,
      'line-40-edited',
    );
    writeRepoFile(root, 'f.txt', textOf(edited));

    const ctx = await contextFor(root);
    await stageHunks(ctx, { path: 'f.txt', hunkIndexes: [1, 0] });

    expect(runGit(root, ['show', ':f.txt'])).toBe(textOf(edited));
    expect(runGit(root, ['diff', '--no-color', '--', 'f.txt'])).toBe('');
  });
});

// ─── C. 取消暂存：方向反过来，工作区不动 ───────────────────────────────────

describe('unstageHunks —— 从索引撤销单个代码块', () => {
  it('撤销第一块后：索引里不再有它、工作区仍有它', async () => {
    const root = createRepo();
    const base = numberedLines(50);
    writeRepoFile(root, 'f.txt', textOf(base));
    runGit(root, ['add', '--', 'f.txt']);
    runGit(root, ['commit', '-q', '-m', 'base']);
    const edited = withReplacedLine(
      withReplacedLine(base, 2, 'line-2-edited'),
      40,
      'line-40-edited',
    );
    writeRepoFile(root, 'f.txt', textOf(edited));
    // 整文件暂存，得到「两处都在索引里」的起点。
    runGit(root, ['add', '--', 'f.txt']);

    const ctx = await contextFor(root);
    const staged = await readFileHunks(ctx, 'f.txt', 'index-vs-head');
    expect(staged.hunks).toHaveLength(2);
    expect(hunkAt(staged.hunks, 0).newStart).toBe(1);

    await unstageHunks(ctx, { path: 'f.txt', hunkIndexes: [0] });

    const cached = runGit(root, ['diff', '--cached', '--no-color', '--', 'f.txt']);
    expect(cached).not.toContain('line-2-edited');
    expect(cached).toContain('+line-40-edited');

    // 被撤下来的那一块回到「未暂存」，工作区内容不变。
    const left = runGit(root, ['diff', '--no-color', '--', 'f.txt']);
    expect(left).toContain('+line-2-edited');
    expect(left).not.toContain('line-40-edited');
    expect(readRepoFile(root, 'f.txt')).toBe(textOf(edited));
    expect(statusMap(root).get('f.txt')).toBe('MM');

    // 索引里的那一份 = 只带第二处改动。
    const expectedIndex = withReplacedLine(base, 40, 'line-40-edited');
    expect(runGit(root, ['show', ':f.txt'])).toBe(textOf(expectedIndex));
  });
});

// ─── D. 入参校验与不可按块处理的文件 ───────────────────────────────────────

describe('入参校验 —— 空下标 / 越界 / 二进制', () => {
  it('空 hunkIndexes 是纯 no-op：一次 git 子进程都不起', async () => {
    const root = createRepo();
    const base = numberedLines(50);
    writeRepoFile(root, 'f.txt', textOf(base));
    runGit(root, ['add', '--', 'f.txt']);
    runGit(root, ['commit', '-q', '-m', 'base']);
    writeRepoFile(root, 'f.txt', textOf(withReplacedLine(base, 2, 'line-2-edited')));

    const calls: string[][] = [];
    const location = await locateGitRepo(defaultGitRunner, root);
    const ctx: GitWriteContext = { location, runner: createRecordingRunner(calls) };

    await stageHunks(ctx, { path: 'f.txt', hunkIndexes: [] });
    await unstageHunks(ctx, { path: 'f.txt', hunkIndexes: [] });

    expect(calls).toHaveLength(0);
    // 索引也没被碰过：改动仍只在工作区。
    expect(statusMap(root).get('f.txt')).toBe(' M');
  });

  it('越界下标抛 GitCommandError，消息里点名下标与可用数量', async () => {
    const root = createRepo();
    const base = numberedLines(50);
    writeRepoFile(root, 'f.txt', textOf(base));
    runGit(root, ['add', '--', 'f.txt']);
    runGit(root, ['commit', '-q', '-m', 'base']);
    const edited = withReplacedLine(
      withReplacedLine(base, 2, 'line-2-edited'),
      40,
      'line-40-edited',
    );
    writeRepoFile(root, 'f.txt', textOf(edited));

    const ctx = await contextFor(root);

    for (const badIndex of [7, -1]) {
      const error = await captureError(() =>
        stageHunks(ctx, { path: 'f.txt', hunkIndexes: [badIndex] }),
      );
      expect(error.code).toBe('unknown');
      expect(error.message).toContain(String(badIndex));
      expect(error.message).toContain('2');
    }

    // 越界不得应用到任何一块。
    expect(statusMap(root).get('f.txt')).toBe(' M');
  });

  it('二进制文件按块暂存抛可操作的中文错误（读取与写入两侧一致）', async () => {
    const root = createRepo();
    writeFileSync(join(root, 'blob.bin'), Buffer.from([0, 1, 2, 3, 0, 4]));
    runGit(root, ['add', '--', 'blob.bin']);
    runGit(root, ['commit', '-q', '-m', 'binary']);
    writeFileSync(join(root, 'blob.bin'), Buffer.from([0, 9, 9, 9, 0, 4]));

    const ctx = await contextFor(root);

    const stageError = await captureError(() =>
      stageHunks(ctx, { path: 'blob.bin', hunkIndexes: [0] }),
    );
    expect(stageError.code).toBe('unknown');
    expect(stageError.message).toContain('二进制');

    const readError = await captureError(() => readFileHunks(ctx, 'blob.bin', 'worktree-vs-index'));
    expect(readError.code).toBe('unknown');
    expect(readError.message).toContain('二进制');

    expect(statusMap(root).get('blob.bin')).toBe(' M');
  });
});

// ─── E. 未跟踪文件与特殊文件名 ─────────────────────────────────────────────

describe('未跟踪文件与特殊文件名', () => {
  it('未跟踪文件只有一块，暂存即整文件进索引，取消暂存回到未跟踪', async () => {
    const root = createRepo();
    writeRepoFile(root, 'nested/new.txt', 'hello\nworld\n');

    const ctx = await contextFor(root);
    const read = await readFileHunks(ctx, 'nested/new.txt', 'worktree-vs-index');
    // 未跟踪文件没有 git diff，读取侧合成的 new-file patch 只有一块。
    expect(read.hunks).toHaveLength(1);
    expect(hunkAt(read.hunks, 0).newStart).toBe(1);
    expect(hunkAt(read.hunks, 0).newLines).toBe(2);
    expect(hunkAt(read.hunks, 0).addedLines).toBe(2);
    expect(hunkAt(read.hunks, 0).removedLines).toBe(0);
    expect(read.patch).toContain('new file mode 100644');

    await stageHunks(ctx, { path: 'nested/new.txt', hunkIndexes: [0] });
    expect(statusMap(root).get('nested/new.txt')).toBe('A ');

    // 撤销方向：index-vs-head 给出「新增文件」的那一块，反向应用即退出索引。
    const stagedRead = await readFileHunks(ctx, 'nested/new.txt', 'index-vs-head');
    expect(stagedRead.hunks).toHaveLength(1);
    await unstageHunks(ctx, { path: 'nested/new.txt', hunkIndexes: [0] });

    expect(statusMap(root).get('nested/new.txt')).toBe('??');
    // 取消暂存只是把条目退回工作区，文件内容不能丢。
    expect(readRepoFile(root, 'nested/new.txt')).toBe('hello\nworld\n');
  });

  it('子目录工作区：git apply 从补丁头部读仓库相对路径，不按 cwd 二次拼接', async () => {
    const root = createRepo();
    const base = numberedLines(50);
    writeRepoFile(root, 'sub/pkg/f.txt', textOf(base));
    runGit(root, ['add', '--', 'sub/pkg/f.txt']);
    runGit(root, ['commit', '-q', '-m', 'base']);
    const edited = withReplacedLine(
      withReplacedLine(base, 2, 'line-2-edited'),
      40,
      'line-40-edited',
    );
    writeRepoFile(root, 'sub/pkg/f.txt', textOf(edited));

    // 工作区是仓库子目录：读侧产出 `a/sub/pkg/f.txt`，写侧必须原样吃下它。
    const ctx = await contextFor(join(root, 'sub'));
    expect(ctx.location.prefix).toBe('sub');

    const read = await readFileHunks(ctx, 'pkg/f.txt', 'worktree-vs-index');
    expect(read.hunks).toHaveLength(2);
    expect(read.patch).toContain('--- a/sub/pkg/f.txt');

    await stageHunks(ctx, { path: 'pkg/f.txt', hunkIndexes: [0] });

    const map = statusMap(root);
    expect(map.get('sub/pkg/f.txt')).toBe('MM');
    expect(map.has('pkg/f.txt')).toBe(false);
    expect(runGit(root, ['diff', '--cached', '--no-color', '--', 'sub/pkg/f.txt'])).toContain(
      '+line-2-edited',
    );
  });

  it('非 ASCII + 空格文件名也能按块暂存（patch 头部不加引号）', async () => {
    const root = createRepo();
    const base = ['a1', 'b1', 'c1'];
    writeRepoFile(root, '有 空格.txt', textOf(base));
    runGit(root, ['add', '--', '有 空格.txt']);
    runGit(root, ['commit', '-q', '-m', 'base']);
    const edited = withReplacedLine(base, 2, 'B2');
    writeRepoFile(root, '有 空格.txt', textOf(edited));

    const ctx = await contextFor(root);
    const read = await readFileHunks(ctx, '有 空格.txt', 'worktree-vs-index');
    expect(read.hunks).toHaveLength(1);

    await stageHunks(ctx, { path: '有 空格.txt', hunkIndexes: [0] });

    expect(runGit(root, ['show', ':有 空格.txt'])).toBe(textOf(edited));
    expect(runGit(root, ['diff', '--cached', '--no-color', '--', '有 空格.txt'])).toContain('+B2');
    expect(statusMap(root).get('有 空格.txt')).toBe('M ');
  });
});

// ─── F. 偏移量：不许自己重编号 ────────────────────────────────────────────

describe('--recount —— 子集应用必须由 git 重算偏移量', () => {
  it('只暂存第一块（含净增行）后，索引内容与预期逐字节一致', async () => {
    const root = createRepo();
    const base = numberedLines(60);
    writeRepoFile(root, 'f.txt', textOf(base));
    runGit(root, ['add', '--', 'f.txt']);
    runGit(root, ['commit', '-q', '-m', 'base']);

    // 第一处把 1 行换成 3 行（净增 2 行），第二处的行号因此会整体下移 ——
    // 如果实现自己重编号块头，这里就会打到错误的行上。
    const expanded: string[] = [];
    for (const [index, line] of base.entries()) {
      if (index === 4) {
        expanded.push('line-5-a', 'line-5-b', 'line-5-c');
        continue;
      }
      expanded.push(line);
    }
    const edited = withReplacedLine(expanded, 52, 'line-52-edited');
    writeRepoFile(root, 'f.txt', textOf(edited));

    const ctx = await contextFor(root);
    const read = await readFileHunks(ctx, 'f.txt', 'worktree-vs-index');
    expect(read.hunks).toHaveLength(2);
    // 新侧的起始行已包含第一块的净增行数：原第 50 行在新侧是第 52 行。
    expect(hunkAt(read.hunks, 1).newStart).toBeGreaterThan(47);

    await stageHunks(ctx, { path: 'f.txt', hunkIndexes: [0] });

    const expectedIndex: string[] = [];
    for (const [index, line] of base.entries()) {
      if (index === 4) {
        expectedIndex.push('line-5-a', 'line-5-b', 'line-5-c');
        continue;
      }
      expectedIndex.push(line);
    }
    expect(runGit(root, ['show', ':f.txt'])).toBe(textOf(expectedIndex));

    // 第二处改动原样留在工作区，未被顺手暂存。
    expect(runGit(root, ['diff', '--cached', '--no-color', '--', 'f.txt'])).not.toContain(
      'line-52-edited',
    );
    expect(runGit(root, ['diff', '--no-color', '--', 'f.txt'])).toContain('+line-52-edited');

    // 读取侧一行代码都不用改：同一份 diff 依然可见两处改动。
    const diff = await readFileDiff(defaultGitRunner, ctx.location, {
      path: 'f.txt',
      scope: 'worktree-vs-index',
    });
    expect(diff.patch).toContain('+line-52-edited');
  });
});
