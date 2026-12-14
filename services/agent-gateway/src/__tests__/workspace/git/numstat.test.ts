import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { parseNumstat, readLineStats } from '../../../workspace/git/numstat.js';
import { defaultGitRunner } from '../../../workspace/git/executor.js';
import { locateGitRepo } from '../../../workspace/git/repo.js';

/**
 * 行数统计回归（真实 git + 真实文件）。
 *
 * 三条必须钉住的行为（都是实测出来的，不是推测）：
 *  1. `--numstat` **不含未跟踪文件** —— 新文件的行数要自己数；
 *  2. 二进制是 `-\t-` 而不是 `0\t0`；
 *  3. 改名记录是 `0\t0\t\0old\0new\0`（路径字段为空，后跟两条独立记录）。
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
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'openawork-numstat-')));
  roots.push(root);
  runGit(root, ['init', '-q', '--initial-branch=main']);
  runGit(root, ['config', 'user.name', '测试用户']);
  runGit(root, ['config', 'user.email', 'numstat-test@example.com']);
  runGit(root, ['config', 'commit.gpgsign', 'false']);
  return root;
}

async function contextFor(workTree: string) {
  const location = await locateGitRepo(defaultGitRunner, workTree);
  return { location, runner: defaultGitRunner };
}

describe('parseNumstat', () => {
  it('普通记录：数字 + 路径', () => {
    const stdout = ['12\t3\tsrc/a.ts', '0\t5\tsrc/b.ts', ''].join('\0');
    const stats = parseNumstat(stdout);
    expect(stats.get('src/a.ts')).toEqual({ additions: 12, binary: false, deletions: 3 });
    expect(stats.get('src/b.ts')).toEqual({ additions: 0, binary: false, deletions: 5 });
  });

  it('二进制：`-` 不是 0，必须置 binary', () => {
    const stdout = ['-\t-\tlogo.png', ''].join('\0');
    const stats = parseNumstat(stdout);
    expect(stats.get('logo.png')).toEqual({ additions: null, binary: true, deletions: null });
  });

  it('改名：路径字段为空，后跟 old 与 new 两条记录（两侧都要挂上）', () => {
    const stdout = ['0\t0\t', 'old.ts', 'new.ts', ''].join('\0');
    const stats = parseNumstat(stdout);
    expect(stats.get('old.ts')).toEqual({ additions: 0, binary: false, deletions: 0 });
    expect(stats.get('new.ts')).toEqual({ additions: 0, binary: false, deletions: 0 });
  });

  it('空输入返回空 Map', () => {
    expect(parseNumstat('').size).toBe(0);
  });
});

describe('readLineStats（真实仓库）', () => {
  it('已跟踪文件的改动行数', async () => {
    const root = createRepo();
    writeFileSync(join(root, 'a.txt'), '1\n2\n3\n');
    runGit(root, ['add', '.']);
    runGit(root, ['commit', '-q', '-m', 'init']);
    writeFileSync(join(root, 'a.txt'), '1\nX\n3\n4\n');
    const ctx = await contextFor(root);

    const stats = await readLineStats(ctx, { workspacePaths: ['a.txt'] });

    expect(stats.get('a.txt')).toEqual({ additions: 2, binary: false, deletions: 1 });
  });

  it('未跟踪文件：numstat 不含它，靠自己数行数', async () => {
    const root = createRepo();
    writeFileSync(join(root, 'seed.txt'), 'x\n');
    runGit(root, ['add', '.']);
    runGit(root, ['commit', '-q', '-m', 'init']);
    writeFileSync(join(root, 'new.txt'), 'a\nb\nc\n');
    const ctx = await contextFor(root);

    const stats = await readLineStats(ctx, {
      untrackedPaths: ['new.txt'],
      workspacePaths: ['new.txt'],
    });

    expect(stats.get('new.txt')).toEqual({ additions: 3, binary: false, deletions: 0 });
  });

  it('未跟踪的空文件是 0 行（不是「算不出来」）', async () => {
    const root = createRepo();
    writeFileSync(join(root, 'seed.txt'), 'x\n');
    runGit(root, ['add', '.']);
    runGit(root, ['commit', '-q', '-m', 'init']);
    writeFileSync(join(root, 'empty.txt'), '');
    const ctx = await contextFor(root);

    const stats = await readLineStats(ctx, {
      untrackedPaths: ['empty.txt'],
      workspacePaths: ['empty.txt'],
    });

    expect(stats.get('empty.txt')).toEqual({ additions: 0, binary: false, deletions: 0 });
  });

  it('未跟踪的二进制文件不给行数（NUL 探测）', async () => {
    const root = createRepo();
    writeFileSync(join(root, 'seed.txt'), 'x\n');
    runGit(root, ['add', '.']);
    runGit(root, ['commit', '-q', '-m', 'init']);
    writeFileSync(join(root, 'bin.dat'), Buffer.from([0x00, 0x01, 0x02]));
    const ctx = await contextFor(root);

    const stats = await readLineStats(ctx, {
      untrackedPaths: ['bin.dat'],
      workspacePaths: ['bin.dat'],
    });

    expect(stats.has('bin.dat')).toBe(false);
  });

  it('末行没有换行符时也算一行', async () => {
    const root = createRepo();
    writeFileSync(join(root, 'seed.txt'), 'x\n');
    runGit(root, ['add', '.']);
    runGit(root, ['commit', '-q', '-m', 'init']);
    writeFileSync(join(root, 'noeol.txt'), 'a\nb');
    const ctx = await contextFor(root);

    const stats = await readLineStats(ctx, {
      untrackedPaths: ['noeol.txt'],
      workspacePaths: ['noeol.txt'],
    });

    expect(stats.get('noeol.txt')?.additions).toBe(2);
  });

  it('目录条目跳过（聚合条目数行数没有意义）', async () => {
    const root = createRepo();
    writeFileSync(join(root, 'seed.txt'), 'x\n');
    runGit(root, ['add', '.']);
    runGit(root, ['commit', '-q', '-m', 'init']);
    const ctx = await contextFor(root);

    const stats = await readLineStats(ctx, {
      untrackedPaths: ['node_modules/'],
      workspacePaths: ['node_modules/'],
    });

    expect(stats.size).toBe(0);
  });

  it('空仓库（无 HEAD）不抛错，未跟踪文件照常给行数', async () => {
    const root = createRepo();
    writeFileSync(join(root, 'a.txt'), '1\n2\n');
    const ctx = await contextFor(root);

    const stats = await readLineStats(ctx, {
      untrackedPaths: ['a.txt'],
      workspacePaths: ['a.txt'],
    });

    expect(stats.get('a.txt')).toEqual({ additions: 2, binary: false, deletions: 0 });
  });

  it('传空数组时不 spawn（干净工作区零代价）', async () => {
    const root = createRepo();
    const ctx = await contextFor(root);

    const stats = await readLineStats(ctx, { workspacePaths: [] });

    expect(stats.size).toBe(0);
  });
});
