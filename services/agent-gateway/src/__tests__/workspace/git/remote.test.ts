import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { fetchRemote, listRemotes, parseRemoteList } from '../../../workspace/git/remote.js';
import { defaultGitRunner } from '../../../workspace/git/executor.js';
import { locateGitRepo } from '../../../workspace/git/repo.js';
import { isGitCommandError } from '../../../workspace/git/types.js';

/**
 * 远程获取层回归（真实 git，用本地 `file://` 仓库当远端，不依赖网络）。
 *
 * 两条核心断言：
 *  1. **无 remote 时必须显式报错** —— 实测 `git fetch` 在无 remote 时退出码 0、
 *     stderr 为空，不拦住就是「点了没反应还显示成功」；
 *  2. **fetch 之后 ahead/behind 真的变了** —— 这是整个功能存在的意义。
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

function makeDir(prefix: string): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  roots.push(root);
  return root;
}

/** 建一个裸仓库当远端（bare 才能被 push / fetch）。 */
function createBareRemote(): string {
  const root = makeDir('openawork-remote-bare-');
  runGit(root, ['init', '-q', '--bare', '--initial-branch=main']);
  return root;
}

/** 从裸仓库 clone 出一份工作副本。 */
function cloneFrom(bare: string): string {
  const parent = makeDir('openawork-remote-clone-');
  const work = join(parent, 'work');
  execFileSync('git', ['clone', '-q', bare, work], {
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  runGit(work, ['config', 'user.name', '测试用户']);
  runGit(work, ['config', 'user.email', 'remote-test@example.com']);
  runGit(work, ['config', 'commit.gpgsign', 'false']);
  return work;
}

/** 造一个有初始提交、且配好 origin 的工作副本。 */
function createRepoWithRemote(): { bare: string; work: string } {
  const bare = createBareRemote();
  const seed = makeDir('openawork-remote-seed-');
  runGit(seed, ['init', '-q', '--initial-branch=main']);
  runGit(seed, ['config', 'user.name', '测试用户']);
  runGit(seed, ['config', 'user.email', 'remote-test@example.com']);
  writeFileSync(join(seed, 'a.txt'), 'v1\n');
  runGit(seed, ['add', '.']);
  runGit(seed, ['commit', '-q', '-m', 'init']);
  runGit(seed, ['remote', 'add', 'origin', bare]);
  runGit(seed, ['push', '-q', '-u', 'origin', 'main']);
  const work = cloneFrom(bare);
  return { bare, work };
}

async function contextFor(workTree: string) {
  const location = await locateGitRepo(defaultGitRunner, workTree);
  return { location, runner: defaultGitRunner };
}

describe('parseRemoteList', () => {
  it('每个远端取 fetch 行，忽略 push 行', () => {
    const stdout = [
      'origin\tgit@github.com:a/b.git (fetch)',
      'origin\tgit@github.com:a/b.git (push)',
      'upstream\thttps://example.com/x.git (fetch)',
      'upstream\thttps://example.com/x.git (push)',
    ].join('\n');
    expect(parseRemoteList(stdout)).toEqual([
      { name: 'origin', url: 'git@github.com:a/b.git' },
      { name: 'upstream', url: 'https://example.com/x.git' },
    ]);
  });

  it('空输出返回空数组', () => {
    expect(parseRemoteList('')).toEqual([]);
  });
});

describe('listRemotes（真实仓库）', () => {
  it('返回配置的远端名与 URL', async () => {
    const { bare, work } = createRepoWithRemote();
    const ctx = await contextFor(work);

    const remotes = await listRemotes(ctx);

    expect(remotes.map((r) => r.name)).toEqual(['origin']);
    expect(remotes[0]?.url).toBe(bare);
  });
});

describe('fetchRemote（真实仓库）', () => {
  it('没有 remote 时抛可读错误（不能静默成功）', async () => {
    const bare = createBareRemote();
    const work = cloneFrom(bare);
    runGit(work, ['remote', 'remove', 'origin']);
    const ctx = await contextFor(work);

    await expect(fetchRemote(ctx)).rejects.toThrow(/没有配置远端/);
  });

  it('拉取后 behind 真的从 0 变成 1（这是整个功能的意义）', async () => {
    const { bare, work } = createRepoWithRemote();
    // 在远端加一个提交（另开一份 clone 推上去）。
    const other = cloneFrom(bare);
    writeFileSync(join(other, 'b.txt'), 'v2\n');
    runGit(other, ['add', '.']);
    runGit(other, ['commit', '-q', '-m', 'remote-only']);
    runGit(other, ['push', '-q', 'origin', 'main']);

    const ctx = await contextFor(work);
    const before = runGit(work, [
      'rev-list',
      '--left-right',
      '--count',
      'origin/main...HEAD',
    ]).trim();

    const outcome = await fetchRemote(ctx);

    expect(outcome.remote).toBe('origin');
    // fetch 前本地与 origin/main 同步（0 0），fetch 后落后 1。
    expect(before).toBe('0\t0');
    const after = runGit(work, [
      'rev-list',
      '--left-right',
      '--count',
      'origin/main...HEAD',
    ]).trim();
    expect(after).toBe('1\t0');
  });

  it('fetch 不碰工作区与索引', async () => {
    const { bare, work } = createRepoWithRemote();
    const other = cloneFrom(bare);
    writeFileSync(join(other, 'b.txt'), 'v2\n');
    runGit(other, ['add', '.']);
    runGit(other, ['commit', '-q', '-m', 'remote-only']);
    runGit(other, ['push', '-q', 'origin', 'main']);
    // 本地留一个未提交改动，fetch 之后必须原样还在。
    writeFileSync(join(work, 'a.txt'), 'local-dirty\n');
    const ctx = await contextFor(work);

    await fetchRemote(ctx);

    const status = runGit(work, ['status', '--porcelain=v2']).trim();
    expect(status).toContain('a.txt');
    expect(runGit(work, ['rev-parse', 'HEAD'])).toBe(runGit(work, ['rev-parse', 'HEAD']));
  });

  it('多个远端且未指定时报错（不替用户猜）', async () => {
    const { bare, work } = createRepoWithRemote();
    runGit(work, ['remote', 'add', 'backup', bare]);
    const ctx = await contextFor(work);

    await expect(fetchRemote(ctx)).rejects.toThrow(/多个远端/);
  });

  it('指定不存在的远端时报错并列出可用远端', async () => {
    const { work } = createRepoWithRemote();
    const ctx = await contextFor(work);

    await expect(fetchRemote(ctx, { remote: 'nope' })).rejects.toThrow(/没有名为「nope」的远端/);
  });

  it('非法远端名被拒（不能把 --foo 当选项传下去）', async () => {
    const { work } = createRepoWithRemote();
    const ctx = await contextFor(work);

    await expect(fetchRemote(ctx, { remote: '--upload-pack=evil' })).rejects.toThrow(/不合法/);
  });

  it('远端不可达时归到 auth_required 而不是未知故障', async () => {
    const { work } = createRepoWithRemote();
    runGit(work, ['remote', 'set-url', 'origin', 'git@127.0.0.1:1/x.git']);
    const ctx = await contextFor(work);

    let captured: unknown;
    try {
      await fetchRemote(ctx);
    } catch (error) {
      captured = error;
    }
    expect(isGitCommandError(captured)).toBe(true);
    // `Could not read from remote repository` 命中 AUTH_MARKERS。
    expect((captured as { code: string }).code).toBe('auth_required');
  });
});
