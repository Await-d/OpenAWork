import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import {
  getWorkspaceReviewDiff,
  listWorkspaceReviewChanges,
  listWorkspaceReviewChangesWithAvailability,
  revertWorkspaceReviewPath,
} from '../../workspace/workspace-review.js';

/**
 * 工作区审阅入口（`workspace-review.ts`）的迁移回归。
 *
 * 本文件钉的是**六个已复现缺陷在对外入口上的消失**，而不是内部实现细节 ——
 * 旧实现在这一层同时被三处消费（agent 工具 `workspace_review_*`、`/workspace/review/*`
 * 路由、会话恢复预览），所以「新面板修好了、agent 工具仍然报错」这种分叉必须被这条
 * 测试挡住：
 *
 *   D-1 非 ASCII 文件名不得被 C 风格转义 / 加引号；
 *   D-2 工作区为仓库子目录时按工作区归一，前缀外条目丢弃；
 *   D-3 `UU` 必须是 `conflicted`，不能被静默归进 `modified`；
 *   D-4 已 `git add` 的文件 diff 不得为空；
 *   D-5 已暂存新增文件回退后索引不得残留 `AD`；
 *   D-6 空仓库（无 HEAD）回退不得抛错。
 *
 * 用真实 git（`mkdtemp` + `git init`）；身份与签名写进仓库本地配置，避免依赖本机
 * gitconfig 或 hooks。
 */

const REAL_GIT = execFileSync('which', ['git'], { encoding: 'utf-8' }).trim();
const createdRoots: string[] = [];

afterAll(() => {
  for (const root of createdRoots) {
    rmSync(root, { force: true, recursive: true });
  }
});

function makeRoot(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'openawork-review-')));
  createdRoots.push(root);
  return root;
}

function git(cwd: string, args: readonly string[]): string {
  return execFileSync(REAL_GIT, args, {
    cwd,
    encoding: 'utf-8',
    env: { ...process.env, LC_ALL: 'C' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function gitExpectFailure(cwd: string, args: readonly string[]): void {
  try {
    git(cwd, args);
  } catch {
    // 冲突合并必然非 0，判定交给后续 status。
  }
}

function initRepo(): string {
  const root = makeRoot();
  git(root, ['init', '-b', 'main']);
  git(root, ['config', 'user.email', 'review-test@openawork.local']);
  git(root, ['config', 'user.name', 'OpenAWork Review Test']);
  git(root, ['config', 'commit.gpgsign', 'false']);
  return root;
}

function write(root: string, relativePath: string, content: string): void {
  const target = join(root, relativePath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content, 'utf-8');
}

function commitAll(root: string, message: string): void {
  git(root, ['add', '-A']);
  git(root, ['-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-m', message]);
}

function porcelain(root: string): string {
  return git(root, ['status', '--porcelain']).trim();
}

describe('workspace-review —— 缺陷回归', () => {
  it('D-1 非 ASCII 文件名原样返回（无引号、无八进制转义）', async () => {
    const root = initRepo();
    write(root, 'seed.txt', 'v1\n');
    commitAll(root, 'seed');
    write(root, '中文文件.txt', '内容\n');

    const changes = await listWorkspaceReviewChanges(root);

    expect(changes.map((change) => change.path)).toContain('中文文件.txt');
    expect(changes.some((change) => change.path.includes('\\344'))).toBe(false);
  });

  it('D-2 子目录工作区：路径按工作区归一，前缀外改动被丢弃', async () => {
    const root = initRepo();
    write(root, 'packages/app/src/x.ts', 'v1\n');
    write(root, 'outside.txt', 'v1\n');
    commitAll(root, 'seed');
    write(root, 'packages/app/src/x.ts', 'v2\n');
    write(root, 'outside.txt', 'v2\n');

    const changes = await listWorkspaceReviewChanges(join(root, 'packages', 'app'));

    expect(changes.map((change) => change.path)).toEqual(['src/x.ts']);
  });

  it('D-3 冲突必须是 conflicted，而不是 modified/added', async () => {
    const root = initRepo();
    write(root, 'conflict.txt', 'base\n');
    commitAll(root, 'base');

    git(root, ['checkout', '-b', 'feature']);
    write(root, 'conflict.txt', 'theirs\n');
    commitAll(root, 'theirs');

    git(root, ['checkout', 'main']);
    write(root, 'conflict.txt', 'ours\n');
    commitAll(root, 'ours');
    gitExpectFailure(root, ['-c', 'commit.gpgsign=false', 'merge', '--no-edit', 'feature']);

    const changes = await listWorkspaceReviewChanges(root);
    const entry = changes.find((change) => change.path === 'conflict.txt');

    expect(entry?.status).toBe('conflicted');
  });

  it('D-4 已暂存文件的 diff 不为空（比较轴为 worktree-vs-HEAD）', async () => {
    const root = initRepo();
    write(root, 'a.txt', 'one\n');
    commitAll(root, 'base');
    write(root, 'a.txt', 'one\ntwo\n');
    git(root, ['add', '--', 'a.txt']);

    const diff = await getWorkspaceReviewDiff(root, 'a.txt');

    // 旧实现只跑 `git diff -- <path>`，此刻返回空串 —— 用户看到「没有差异」。
    expect(diff).not.toBe('');
    expect(diff).toContain('+two');
    expect(diff).toContain('+++ b/a.txt');
  });

  it('D-5 已暂存新增文件回退后索引无 AD 残留', async () => {
    const root = initRepo();
    write(root, 'seed.txt', 'v1\n');
    commitAll(root, 'seed');
    write(root, 'n.txt', 'new\n');
    git(root, ['add', 'n.txt']);
    expect(porcelain(root)).toContain('A  n.txt');

    await revertWorkspaceReviewPath(root, 'n.txt');

    // 旧实现只 `rm` 文件，索引里的 A 还在 → `AD n.txt`（仓库永久脏）。
    expect(porcelain(root)).toBe('');
    expect(existsSync(join(root, 'n.txt'))).toBe(false);
  });

  it('D-6 空仓库（无 HEAD）回退不抛错', async () => {
    const root = initRepo();
    write(root, 'first.txt', 'hello\n');
    git(root, ['add', 'first.txt']);

    await expect(revertWorkspaceReviewPath(root, 'first.txt')).resolves.toBeUndefined();

    // 从未提交过的文件回退到「空仓库的 HEAD」= 消失，且索引不留条目。
    expect(porcelain(root)).toBe('');
    expect(existsSync(join(root, 'first.txt'))).toBe(false);
  });

  it('非仓库返回 not_git_repo 而不是抛异常', async () => {
    const root = makeRoot();

    const result = await listWorkspaceReviewChangesWithAvailability(root);

    expect(result.available).toBe(false);
    if (result.available) {
      throw new Error('普通目录不该被判成可用仓库');
    }
    expect(result.reason).toBe('not_git_repo');
    expect(result.changes).toEqual([]);
  });

  it('行数统计来自一次 numstat：已修改文件带 +N/-N', async () => {
    const root = initRepo();
    write(root, 'a.txt', 'one\ntwo\nthree\n');
    commitAll(root, 'base');
    write(root, 'a.txt', 'one\nTHREE\n');

    const changes = await listWorkspaceReviewChanges(root);
    const entry = changes.find((change) => change.path === 'a.txt');

    expect(entry?.linesAdded).toBeGreaterThan(0);
    expect(entry?.linesDeleted).toBeGreaterThan(0);
  });
});
