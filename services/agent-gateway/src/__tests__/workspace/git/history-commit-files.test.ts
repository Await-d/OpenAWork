import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { parseCommitNameStatus, readCommitFiles } from '../../../workspace/git/history.js';
import { defaultGitRunner } from '../../../workspace/git/executor.js';
import { locateGitRepo } from '../../../workspace/git/repo.js';

/**
 * 提交文件清单（`readCommitFiles`）回归（真实 git）。
 *
 * 核心断言只有一条：**merge commit 必须返回文件**。`git show <merge>` 默认不输出
 * 文件列表（merge 有多个父，git 不替你选一个来 diff），漏了 `--first-parent` 就会
 * 得到「点开一个合并提交，看到空白」—— 不报错，只是没内容。
 */

process.env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';

const roots: string[] = [];

afterAll(() => {
  for (const root of roots) {
    rmSync(root, { force: true, recursive: true });
  }
  roots.length = 0;
});

function runGit(cwd: string, argv: readonly string[]): string {
  return execFileSync('git', ['-c', 'core.quotepath=false', ...argv], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
  });
}

function createRepo(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'openawork-commit-files-')));
  roots.push(root);
  runGit(root, ['init', '-q', '--initial-branch=main']);
  runGit(root, ['config', 'user.name', '测试用户']);
  runGit(root, ['config', 'user.email', 'commit-files-test@example.com']);
  runGit(root, ['config', 'commit.gpgsign', 'false']);
  return root;
}

async function contextFor(workTree: string) {
  const location = await locateGitRepo(defaultGitRunner, workTree);
  return { runner: defaultGitRunner, location };
}

describe('parseCommitNameStatus', () => {
  it('普通记录：字母 + 路径成对出现', () => {
    const stdout = ['M', 'a.ts', 'A', 'b.ts', 'D', 'c.ts', ''].join('\0');
    expect(parseCommitNameStatus(stdout)).toEqual([
      { path: 'a.ts', status: 'modified' },
      { path: 'b.ts', status: 'added' },
      { path: 'c.ts', status: 'deleted' },
    ]);
  });

  it('rename 记录占两条路径（少读一条会让后续记录全部错位）', () => {
    const stdout = ['R100', 'old.ts', 'new.ts', 'M', 'x.ts', ''].join('\0');
    expect(parseCommitNameStatus(stdout)).toEqual([
      { oldPath: 'old.ts', path: 'new.ts', status: 'renamed' },
      { path: 'x.ts', status: 'modified' },
    ]);
  });

  it('认不出的字母跳过单条，不让整个清单失败', () => {
    const stdout = ['X', 'weird', 'M', 'ok.ts', ''].join('\0');
    expect(parseCommitNameStatus(stdout)).toEqual([{ path: 'ok.ts', status: 'modified' }]);
  });

  it('空输入返回空数组', () => {
    expect(parseCommitNameStatus('')).toEqual([]);
  });
});

describe('readCommitFiles（真实仓库）', () => {
  it('返回该提交改动的文件与状态', async () => {
    const root = createRepo();
    writeFileSync(join(root, 'a.txt'), 'v1\n');
    runGit(root, ['add', '.']);
    runGit(root, ['commit', '-q', '-m', 'first']);
    writeFileSync(join(root, 'a.txt'), 'v2\n');
    writeFileSync(join(root, 'b.txt'), 'new\n');
    runGit(root, ['add', '.']);
    runGit(root, ['commit', '-q', '-m', 'second']);
    const ctx = await contextFor(root);
    const head = runGit(root, ['rev-parse', 'HEAD']).trim();

    const result = await readCommitFiles(ctx, { ref: head });

    expect(result.truncated).toBe(false);
    const byPath = new Map(result.files.map((file) => [file.path, file.status]));
    expect(byPath.get('a.txt')).toBe('modified');
    expect(byPath.get('b.txt')).toBe('added');
  });

  it('merge commit 也返回文件（必须 --first-parent，否则是空白）', async () => {
    const root = createRepo();
    writeFileSync(join(root, 'base.txt'), 'base\n');
    runGit(root, ['add', '.']);
    runGit(root, ['commit', '-q', '-m', 'base']);
    runGit(root, ['checkout', '-q', '-b', 'feat']);
    writeFileSync(join(root, 'from-feat.txt'), 'f\n');
    runGit(root, ['add', '.']);
    runGit(root, ['commit', '-q', '-m', 'feat']);
    runGit(root, ['checkout', '-q', 'main']);
    writeFileSync(join(root, 'from-main.txt'), 'm\n');
    runGit(root, ['add', '.']);
    runGit(root, ['commit', '-q', '-m', 'mainline']);
    runGit(root, ['merge', '-q', '--no-ff', 'feat', '-m', 'merge feat']);
    const ctx = await contextFor(root);
    const head = runGit(root, ['rev-parse', 'HEAD']).trim();
    // 先确认这确实是合并提交（两个父）。
    expect(runGit(root, ['rev-list', '--parents', '-n', '1', head]).trim().split(' ')).toHaveLength(
      3,
    );

    const result = await readCommitFiles(ctx, { ref: head });

    // 漏了 --first-parent 时这里是空数组（且不会报错）。
    expect(result.files.length).toBeGreaterThan(0);
    expect(result.files.some((file) => file.path === 'from-feat.txt')).toBe(true);
  });

  it('非法 ref 被拒（不进 git 进程）', async () => {
    const root = createRepo();
    writeFileSync(join(root, 'a.txt'), 'v1\n');
    runGit(root, ['add', '.']);
    runGit(root, ['commit', '-q', '-m', 'first']);
    const ctx = await contextFor(root);

    await expect(readCommitFiles(ctx, { ref: '--output=/tmp/x' })).rejects.toThrow(/不合法/);
    await expect(readCommitFiles(ctx, { ref: 'HEAD' })).rejects.toThrow(/不合法/);
    await expect(readCommitFiles(ctx, { ref: '  ' })).rejects.toThrow(/不合法/);
  });

  it('工作区是仓库子目录时只返回工作区内的文件', async () => {
    const root = createRepo();
    writeFileSync(join(root, 'root.txt'), 'r\n');
    runGit(root, ['add', '.']);
    runGit(root, ['commit', '-q', '-m', 'first']);
    const sub = join(root, 'packages', 'app');
    execFileSync('mkdir', ['-p', sub]);
    writeFileSync(join(sub, 'inner.txt'), 'i\n');
    writeFileSync(join(root, 'root2.txt'), 'r2\n');
    runGit(root, ['add', '.']);
    runGit(root, ['commit', '-q', '-m', 'second']);
    const ctx = await contextFor(sub);
    const head = runGit(root, ['rev-parse', 'HEAD']).trim();

    const result = await readCommitFiles(ctx, { ref: head });

    expect(result.files.map((file) => file.path)).toEqual(['inner.txt']);
  });
});

describe('readCommitFiles 的 diffBase（左端 ref）', () => {
  it('普通提交：diffBase 是它的第一个父提交', async () => {
    const work = createRepo();
    writeFileSync(join(work, 'a.txt'), 'v1\n');
    runGit(work, ['add', '.']);
    runGit(work, ['commit', '-q', '-m', 'first']);
    writeFileSync(join(work, 'a.txt'), 'v2\n');
    runGit(work, ['add', '.']);
    runGit(work, ['commit', '-q', '-m', 'second']);
    const ctx = await contextFor(work);

    const result = await readCommitFiles(ctx, { ref: runGit(work, ['rev-parse', 'HEAD']).trim() });

    expect(result.diffBase).toBe(runGit(work, ['rev-parse', 'HEAD^']).trim());
  });

  it('root commit：diffBase 是空树对象（`<hash>^` 在它上面根本不存在）', async () => {
    const work = createRepo();
    writeFileSync(join(work, 'a.txt'), 'v1\n');
    runGit(work, ['add', '.']);
    runGit(work, ['commit', '-q', '-m', 'first']);
    const ctx = await contextFor(work);

    const result = await readCommitFiles(ctx, {
      ref: runGit(work, ['rev-list', '--max-parents=0', 'HEAD']).trim(),
    });

    expect(result.diffBase).toBe('4b825dc642cb6eb9a060e54bf8d69288fbee4904');
  });

  it('空树当左端真的能 diff 出 root commit 的全部新增（端到端）', async () => {
    const work = createRepo();
    writeFileSync(join(work, 'a.txt'), 'v1\n');
    runGit(work, ['add', '.']);
    runGit(work, ['commit', '-q', '-m', 'first']);
    const ctx = await contextFor(work);
    const root = runGit(work, ['rev-list', '--max-parents=0', 'HEAD']).trim();

    const result = await readCommitFiles(ctx, { ref: root });
    // 直接拿网关给的 diffBase 去跑真实 diff，证明它可用而不是一个装饰字段。
    const patch = runGit(work, ['diff', result.diffBase, result.ref, '--', result.files[0]!.path]);

    expect(result.files.length).toBeGreaterThan(0);
    expect(patch).toContain('--- /dev/null');
    expect(patch).toContain('+++ b/');
  });
});
