import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import {
  createBranch,
  listBranches,
  parseBranchList,
  parseUpstreamTrack,
  switchBranch,
} from '../../../workspace/git/branch.js';
import { defaultGitRunner } from '../../../workspace/git/executor.js';
import { locateGitRepo } from '../../../workspace/git/repo.js';

/**
 * 分支层回归（真实 git）。
 *
 * 断言对象是「`for-each-ref` 到底给了什么」，替身无法验证：
 *  - `%(HEAD)` 在正常 / 分离 HEAD / 空仓库三种情况下的取值；
 *  - `upstream:track` 的四种真实形态；
 *  - 脏工作区切换时 stderr 是否真的指出了挡路文件。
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

function createRepo(options: { initialCommit?: boolean } = {}): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'openawork-git-branch-')));
  roots.push(root);
  // 显式指定初始分支名：机器的 `init.defaultBranch` 可能是 master，
  // 而断言里写的是 main —— 依赖环境配置的用例在 CI 与开发机上会得出两种结果。
  runGit(root, ['init', '-q', '--initial-branch=main']);
  runGit(root, ['config', 'user.name', '测试用户']);
  runGit(root, ['config', 'user.email', 'git-branch-test@example.com']);
  runGit(root, ['config', 'commit.gpgsign', 'false']);
  if (options.initialCommit !== false) {
    writeFileSync(join(root, 'a.txt'), 'v1\n');
    runGit(root, ['add', '--', 'a.txt']);
    runGit(root, ['commit', '-q', '-m', 'init']);
  }
  return root;
}

async function contextFor(root: string) {
  const location = await locateGitRepo(defaultGitRunner, root);
  return { location, runner: defaultGitRunner };
}

// ─── 纯解析 ────────────────────────────────────────────────────────────────

describe('parseUpstreamTrack', () => {
  it('空串表示「有上游且完全同步」', () => {
    expect(parseUpstreamTrack('')).toEqual({ ahead: 0, behind: 0, gone: false });
  });

  it('识别 ahead / behind / 两者', () => {
    expect(parseUpstreamTrack('[ahead 2]')).toEqual({ ahead: 2, behind: 0, gone: false });
    expect(parseUpstreamTrack('[behind 1]')).toEqual({ ahead: 0, behind: 1, gone: false });
    expect(parseUpstreamTrack('[ahead 2, behind 1]')).toEqual({
      ahead: 2,
      behind: 1,
      gone: false,
    });
  });

  it('识别中文 locale 形态（执行器已钉 C，这里兜一层）', () => {
    expect(parseUpstreamTrack('[领先 3]')).toEqual({ ahead: 3, behind: 0, gone: false });
    expect(parseUpstreamTrack('[落后 4]')).toEqual({ ahead: 0, behind: 4, gone: false });
  });

  it('gone 表示上游已删除', () => {
    expect(parseUpstreamTrack('[gone]')).toEqual({ ahead: 0, behind: 0, gone: true });
  });

  it('认不出时返回 undefined 而不是 0（0 会被渲染成「已同步」）', () => {
    expect(parseUpstreamTrack('[something-weird]')).toBeUndefined();
  });
});

describe('parseBranchList', () => {
  it('按 NUL 分字段、按换行分记录', () => {
    const stdout = [
      ['main', 'abc1234', 'origin/main', '[ahead 1]', '*'].join('\u0000'),
      ['feature/x', 'def5678', '', '', ' '].join('\u0000'),
      '',
    ].join('\n');

    expect(parseBranchList(stdout)).toEqual([
      {
        ahead: 1,
        behind: 0,
        commit: 'abc1234',
        current: true,
        name: 'main',
        upstream: 'origin/main',
      },
      { commit: 'def5678', current: false, name: 'feature/x' },
    ]);
  });

  it('无上游时不带 ahead / behind 字段', () => {
    const [entry] = parseBranchList(['main', 'abc1234', '', '', '*'].join('\u0000'));
    expect(entry).toEqual({ commit: 'abc1234', current: true, name: 'main' });
    expect(entry !== undefined && 'ahead' in entry).toBe(false);
  });

  it('空行被跳过', () => {
    expect(parseBranchList('\n\n')).toEqual([]);
  });
});

// ─── 真实 git ──────────────────────────────────────────────────────────────

describe('listBranches（真实 git）', () => {
  it('单分支仓库：current 正确、commit 是短 hash', async () => {
    const root = createRepo();
    const listed = await listBranches(await contextFor(root));

    expect(listed.current).toBe('main');
    expect(listed.truncated).toBe(false);
    expect(listed.branches).toHaveLength(1);
    expect(listed.branches[0]).toMatchObject({ current: true, name: 'main' });
    expect(listed.branches[0]?.commit.length).toBeGreaterThanOrEqual(7);
  });

  it('多个分支全部列出，只有一条 current', async () => {
    const root = createRepo();
    runGit(root, ['branch', 'feature/old']);
    runGit(root, ['switch', '-q', '-c', 'feature/new']);
    writeFileSync(join(root, 'b.txt'), 'b\n');
    runGit(root, ['add', '--', 'b.txt']);
    runGit(root, ['commit', '-q', '-m', 'second']);

    const listed = await listBranches(await contextFor(root));
    expect(listed.current).toBe('feature/new');
    // 不断言具体顺序：`--sort=-committerdate` 在同一秒内提交时退回到 refname，
    // 三个分支的提交时间完全相同，顺序取决于 git 的次级排序 —— 那是实现细节。
    // 真正要保证的是「一个不少、且只有一个 current」。
    expect(new Set(listed.branches.map((branch) => branch.name))).toEqual(
      new Set(['feature/new', 'main', 'feature/old']),
    );
    expect(listed.branches.filter((branch) => branch.current)).toHaveLength(1);
  });

  it('分离 HEAD：current 为 null', async () => {
    const root = createRepo();
    const head = runGit(root, ['rev-parse', 'HEAD']).trim();
    runGit(root, ['checkout', '-q', '--detach', head]);

    const listed = await listBranches(await contextFor(root));
    expect(listed.current).toBeNull();
    expect(listed.branches.every((branch) => !branch.current)).toBe(true);
  });

  it('空仓库：current 给出尚未诞生的分支名（不是 null）', async () => {
    const root = createRepo({ initialCommit: false });
    const listed = await listBranches(await contextFor(root));

    // `for-each-ref` 没有任何分支（HEAD 还没诞生），但 `symbolic-ref` 能给名字。
    expect(listed.branches).toHaveLength(0);
    expect(listed.current).toBe('main');
  });

  it('上游已删除时标记 upstreamGone', async () => {
    const root = createRepo();
    // 造一个本地「远端」：bare 仓库 + 推送一个**非默认**分支 + 删除该远端分支。
    // 不能删 main：bare 仓库的 HEAD 指向它，`push --delete` 会被
    // 「deletion of the current branch prohibited」拒绝（实测）。
    const remote = realpathSync(mkdtempSync(join(tmpdir(), 'openawork-git-branch-remote-')));
    roots.push(remote);
    runGit(remote, ['init', '-q', '--bare', '--initial-branch=main']);
    runGit(root, ['remote', 'add', 'origin', remote]);
    runGit(root, ['branch', 'doomed']);
    runGit(root, ['push', '-q', '-u', 'origin', 'doomed']);
    runGit(root, ['push', '-q', 'origin', '--delete', 'doomed']);

    const listed = await listBranches(await contextFor(root));
    const doomed = listed.branches.find((branch) => branch.name === 'doomed');
    expect(doomed?.upstreamGone).toBe(true);
  });
});

describe('switchBranch / createBranch（真实 git）', () => {
  it('切到已存在分支并回报 previous', async () => {
    const root = createRepo();
    runGit(root, ['branch', 'feature']);

    const ctx = await contextFor(root);
    const result = await switchBranch(ctx, 'feature');

    expect(result).toEqual({ branch: 'feature', previous: 'main' });
    expect(runGit(root, ['rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe('feature');
  });

  it('切到当前分支是 no-op（不 spawn 也不报错）', async () => {
    const root = createRepo();
    const result = await switchBranch(await contextFor(root), 'main');
    expect(result).toEqual({ branch: 'main', previous: 'main' });
  });

  it('脏工作区挡住切换时，错误里带着挡路文件名', async () => {
    const root = createRepo();
    // main 上改 a.txt 并提交；再切回旧提交建分支，让 a.txt 在两个分支内容不同。
    writeFileSync(join(root, 'a.txt'), 'main-v2\n');
    runGit(root, ['add', '--', 'a.txt']);
    runGit(root, ['commit', '-q', '-m', 'main v2']);
    runGit(root, ['branch', 'other', 'HEAD~1']);
    // 在 main 上留未提交改动，再切到 other（其 a.txt 是 v1）→ git 拒绝。
    writeFileSync(join(root, 'a.txt'), 'dirty\n');

    await expect(switchBranch(await contextFor(root), 'other')).rejects.toThrow();
    try {
      await switchBranch(await contextFor(root), 'other');
    } catch (error) {
      const stderr = (error as { stderr?: string }).stderr ?? '';
      expect(stderr).toContain('a.txt');
    }
  });

  it('createBranch 从当前 HEAD 派生并切过去', async () => {
    const root = createRepo();
    const ctx = await contextFor(root);
    const result = await createBranch(ctx, 'feature/new-thing');

    expect(result).toEqual({ branch: 'feature/new-thing', previous: 'main' });
    expect(runGit(root, ['rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe('feature/new-thing');
    // 新分支与 main 指向同一个提交（不是空分支）。
    expect(runGit(root, ['rev-parse', 'HEAD']).trim()).toBe(
      runGit(root, ['rev-parse', 'main']).trim(),
    );
  });

  it('重名时 createBranch 抛错（交给路由层分类）', async () => {
    const root = createRepo();
    await expect(createBranch(await contextFor(root), 'main')).rejects.toThrow();
  });

  it('以 - 开头的分支名被拒绝（否则会被当成 switch 的选项）', async () => {
    const root = createRepo();
    await expect(switchBranch(await contextFor(root), '--orphan')).rejects.toThrow('不能以 - 开头');
  });

  it('含 .. 的分支名被拒绝', async () => {
    const root = createRepo();
    await expect(switchBranch(await contextFor(root), 'a..b')).rejects.toThrow('不能含 ..');
  });
});
