import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import {
  abortOperation,
  detectOperation,
  parseLsFilesUnmerged,
  readConflictState,
  resolveConflict,
  stageForSide,
} from '../../../workspace/git/conflict.js';
import { defaultGitRunner } from '../../../workspace/git/executor.js';
import { locateGitRepo } from '../../../workspace/git/repo.js';

/**
 * 冲突解决层回归（真实 git）。
 *
 * 这一层有两个「替身验证不了」的点，所以必须跑真仓库：
 *
 *  1. **rebase 时 stage 2/3 与当前分支的对应关系反转**。这是本层存在的理由，
 *     也是唯一一处「猜错不会报错、只会写错文件」的地方；
 *  2. **`modify/delete` 冲突里 stage 3 缺失**，此时「保留对方」的语义是删除文件，
 *     而不是 `checkout-index`（后者会 exit 1）。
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

/** 允许失败的 git 调用（构造冲突时 merge / rebase 会以非零退出）。 */
function tryGit(cwd: string, argv: readonly string[]): string {
  try {
    return runGit(cwd, argv);
  } catch (error) {
    const stdout = (error as { stdout?: string }).stdout;
    return typeof stdout === 'string' ? stdout : '';
  }
}

function createRepo(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'openawork-git-conflict-')));
  roots.push(root);
  // 显式指定初始分支名：机器的 init.defaultBranch 可能是 master。
  runGit(root, ['init', '-q', '--initial-branch=main']);
  runGit(root, ['config', 'user.name', '测试用户']);
  runGit(root, ['config', 'user.email', 'git-conflict-test@example.com']);
  runGit(root, ['config', 'commit.gpgsign', 'false']);
  return root;
}

async function contextFor(workTree: string) {
  const location = await locateGitRepo(defaultGitRunner, workTree);
  return { runner: defaultGitRunner, location };
}

/**
 * 构造一个「内容冲突」的 merge：main 与 feature 各改同一行。
 * 返回仓库根，此时处于 merge 冲突中。
 */
function createMergeConflict(): string {
  const root = createRepo();
  writeFileSync(join(root, 'f.txt'), 'base\n');
  runGit(root, ['add', '--', 'f.txt']);
  runGit(root, ['commit', '-q', '-m', 'base']);
  runGit(root, ['checkout', '-q', '-b', 'feature']);
  writeFileSync(join(root, 'f.txt'), 'feature\n');
  runGit(root, ['commit', '-q', '-am', 'feature']);
  runGit(root, ['checkout', '-q', 'main']);
  writeFileSync(join(root, 'f.txt'), 'mainline\n');
  runGit(root, ['commit', '-q', '-am', 'mainline']);
  tryGit(root, ['merge', 'feature']);
  return root;
}

/** 构造同样的内容冲突，但走 rebase：当前分支是 feature，被 rebase 到 main。 */
function createRebaseConflict(): string {
  const root = createRepo();
  writeFileSync(join(root, 'f.txt'), 'base\n');
  runGit(root, ['add', '--', 'f.txt']);
  runGit(root, ['commit', '-q', '-m', 'base']);
  runGit(root, ['checkout', '-q', '-b', 'feature']);
  writeFileSync(join(root, 'f.txt'), 'feature\n');
  runGit(root, ['commit', '-q', '-am', 'feature']);
  runGit(root, ['checkout', '-q', 'main']);
  writeFileSync(join(root, 'f.txt'), 'mainline\n');
  runGit(root, ['commit', '-q', '-am', 'mainline']);
  runGit(root, ['checkout', '-q', 'feature']);
  tryGit(root, ['rebase', 'main']);
  return root;
}

describe('parseLsFilesUnmerged', () => {
  it('三个 stage 归并到同一路径', () => {
    const stdout = ['100644 aaa 1\tf.txt', '100644 bbb 2\tf.txt', '100644 ccc 3\tf.txt', ''].join(
      '\0',
    );
    expect(parseLsFilesUnmerged(stdout)).toEqual([
      { path: 'f.txt', stages: { base: 'aaa', ours: 'bbb', theirs: 'ccc' } },
    ]);
  });

  it('缺 stage 3（modify/delete）时 theirs 为 null', () => {
    const stdout = ['100644 aaa 1\td.txt', '100644 bbb 2\td.txt', ''].join('\0');
    const [file] = parseLsFilesUnmerged(stdout);
    expect(file?.stages).toEqual({ base: 'aaa', ours: 'bbb', theirs: null });
  });

  it('路径里的空格与 tab 不被切开', () => {
    const stdout = ['100644 aaa 2\t带 空格\t和tab.txt', ''].join('\0');
    const [file] = parseLsFilesUnmerged(stdout);
    expect(file?.path).toBe('带 空格\t和tab.txt');
  });

  it('空输入返回空数组', () => {
    expect(parseLsFilesUnmerged('')).toEqual([]);
  });
});

describe('stageForSide（rebase 反转的唯一事实来源）', () => {
  it('merge / cherry-pick / revert：current=2、incoming=3', () => {
    for (const operation of ['merge', 'cherry-pick', 'revert'] as const) {
      expect(stageForSide(operation, 'current')).toBe(2);
      expect(stageForSide(operation, 'incoming')).toBe(3);
    }
  });

  it('rebase：current=3、incoming=2（与 merge 相反）', () => {
    expect(stageForSide('rebase', 'current')).toBe(3);
    expect(stageForSide('rebase', 'incoming')).toBe(2);
  });
});

describe('detectOperation（真实仓库）', () => {
  it('干净仓库返回 none', async () => {
    const root = createRepo();
    writeFileSync(join(root, 'a.txt'), 'v1\n');
    runGit(root, ['add', '--', 'a.txt']);
    runGit(root, ['commit', '-q', '-m', 'init']);
    const ctx = await contextFor(root);
    expect(await detectOperation(ctx)).toBe('none');
  });

  it('merge 冲突中返回 merge', async () => {
    const ctx = await contextFor(createMergeConflict());
    expect(await detectOperation(ctx)).toBe('merge');
  });

  it('rebase 冲突中返回 rebase', async () => {
    const ctx = await contextFor(createRebaseConflict());
    expect(await detectOperation(ctx)).toBe('rebase');
  });

  it('cherry-pick 冲突中返回 cherry-pick', async () => {
    const root = createRepo();
    writeFileSync(join(root, 'f.txt'), 'base\n');
    runGit(root, ['add', '--', 'f.txt']);
    runGit(root, ['commit', '-q', '-m', 'base']);
    runGit(root, ['checkout', '-q', '-b', 'side']);
    writeFileSync(join(root, 'f.txt'), 'side\n');
    runGit(root, ['commit', '-q', '-am', 'side']);
    runGit(root, ['checkout', '-q', 'main']);
    writeFileSync(join(root, 'f.txt'), 'mainline\n');
    runGit(root, ['commit', '-q', '-am', 'mainline']);
    tryGit(root, ['cherry-pick', 'side']);
    const ctx = await contextFor(root);
    expect(await detectOperation(ctx)).toBe('cherry-pick');
  });
});

describe('readConflictState（真实仓库）', () => {
  it('列出冲突文件，且两侧都标记为有内容（内容冲突）', async () => {
    const ctx = await contextFor(createMergeConflict());
    const state = await readConflictState(ctx);
    expect(state.operation).toBe('merge');
    expect(state.files).toHaveLength(1);
    expect(state.files[0]?.path).toBe('f.txt');
    // 对外契约只给用户视角的布尔，不给 stage 编号 —— 后者依赖 operation，
    // 让消费方自己算必然在 rebase 时出错。
    expect(state.files[0]?.hasCurrent).toBe(true);
    expect(state.files[0]?.hasIncoming).toBe(true);
  });

  it('干净仓库：operation=none 且 files 为空', async () => {
    const root = createRepo();
    writeFileSync(join(root, 'a.txt'), 'v1\n');
    runGit(root, ['add', '--', 'a.txt']);
    runGit(root, ['commit', '-q', '-m', 'init']);
    const state = await readConflictState(await contextFor(root));
    expect(state.operation).toBe('none');
    expect(state.files).toEqual([]);
  });
});

describe('resolveConflict（真实仓库）', () => {
  it('merge 下选 current 拿到当前分支内容，且冲突被标记解决', async () => {
    const root = createMergeConflict();
    const ctx = await contextFor(root);
    await resolveConflict(ctx, { path: 'f.txt', side: 'current' });
    expect(readFileSync(join(root, 'f.txt'), 'utf8')).toBe('mainline\n');
    // 索引不再处于 unmerged 状态（`git ls-files -u` 为空）。
    expect(runGit(root, ['ls-files', '-u']).trim()).toBe('');
  });

  it('merge 下选 incoming 拿到对方内容', async () => {
    const root = createMergeConflict();
    const ctx = await contextFor(root);
    await resolveConflict(ctx, { path: 'f.txt', side: 'incoming' });
    expect(readFileSync(join(root, 'f.txt'), 'utf8')).toBe('feature\n');
  });

  it('rebase 下选 current 拿到「当前分支提交」的内容，而不是 upstream', async () => {
    // 这条是整层最重要的断言：rebase 时 stage 3 才是当前分支正在重放的提交。
    // 若实现用了 `--ours`，这里会拿到 mainline（upstream），且不会有任何报错。
    const root = createRebaseConflict();
    const ctx = await contextFor(root);
    await resolveConflict(ctx, { path: 'f.txt', side: 'current' });
    expect(readFileSync(join(root, 'f.txt'), 'utf8')).toBe('feature\n');
  });

  it('rebase 下选 incoming 拿到 upstream 内容', async () => {
    const root = createRebaseConflict();
    const ctx = await contextFor(root);
    await resolveConflict(ctx, { path: 'f.txt', side: 'incoming' });
    expect(readFileSync(join(root, 'f.txt'), 'utf8')).toBe('mainline\n');
  });

  it('modify/delete 选删除侧时删除文件（不是报错）', async () => {
    const root = createRepo();
    writeFileSync(join(root, 'd.txt'), 'base\n');
    writeFileSync(join(root, 'k.txt'), 'base\n');
    runGit(root, ['add', '.']);
    runGit(root, ['commit', '-q', '-m', 'base']);
    runGit(root, ['checkout', '-q', '-b', 'feature']);
    runGit(root, ['rm', '-q', 'd.txt']);
    writeFileSync(join(root, 'k.txt'), 'k-feature\n');
    runGit(root, ['commit', '-q', '-am', 'feature']);
    runGit(root, ['checkout', '-q', 'main']);
    writeFileSync(join(root, 'd.txt'), 'd-main\n');
    writeFileSync(join(root, 'k.txt'), 'k-main\n');
    runGit(root, ['commit', '-q', '-am', 'mainline']);
    tryGit(root, ['merge', 'feature']);

    const ctx = await contextFor(root);
    const state = await readConflictState(ctx);
    const target = state.files.find((file) => file.path === 'd.txt');
    // 对方删了文件 → 那一侧没有内容。这是「选对方 = 接受删除」的判据。
    expect(target?.hasIncoming).toBe(false);
    expect(target?.hasCurrent).toBe(true);

    await resolveConflict(ctx, { path: 'd.txt', side: 'incoming' });
    // 文件确实被删掉了（不是留着旧内容）。
    expect(() => readFileSync(join(root, 'd.txt'), 'utf8')).toThrow();
  });

  it('路径不在冲突列表里时抛可读错误', async () => {
    const ctx = await contextFor(createMergeConflict());
    await expect(resolveConflict(ctx, { path: 'nope.txt', side: 'current' })).rejects.toThrow(
      /不在冲突列表里/,
    );
  });

  it('空路径被挡下', async () => {
    const ctx = await contextFor(createMergeConflict());
    await expect(resolveConflict(ctx, { path: '  ', side: 'current' })).rejects.toThrow(/不能为空/);
  });

  it('干净仓库上解决冲突报「没有进行中的操作」', async () => {
    const root = createRepo();
    writeFileSync(join(root, 'a.txt'), 'v1\n');
    runGit(root, ['add', '--', 'a.txt']);
    runGit(root, ['commit', '-q', '-m', 'init']);
    const ctx = await contextFor(root);
    await expect(resolveConflict(ctx, { path: 'a.txt', side: 'current' })).rejects.toThrow(
      /没有进行中的/,
    );
  });
});

describe('abortOperation（真实仓库）', () => {
  it('merge 中止后仓库回到干净状态', async () => {
    const root = createMergeConflict();
    const ctx = await contextFor(root);
    expect(await abortOperation(ctx)).toBe('merge');
    expect(runGit(root, ['status', '--porcelain=v2']).trim()).toBe('');
    expect(await detectOperation(ctx)).toBe('none');
  });

  it('rebase 中止后回到 rebase 之前的分支', async () => {
    const root = createRebaseConflict();
    const ctx = await contextFor(root);
    expect(await abortOperation(ctx)).toBe('rebase');
    expect(await detectOperation(ctx)).toBe('none');
    expect(runGit(root, ['rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe('feature');
  });

  it('干净仓库上中止是幂等的，返回 none 且不抛错', async () => {
    const root = createRepo();
    writeFileSync(join(root, 'a.txt'), 'v1\n');
    runGit(root, ['add', '--', 'a.txt']);
    runGit(root, ['commit', '-q', '-m', 'init']);
    const ctx = await contextFor(root);
    expect(await abortOperation(ctx)).toBe('none');
  });
});
