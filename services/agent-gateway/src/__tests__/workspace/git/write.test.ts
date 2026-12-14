import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { defaultGitRunner } from '../../../workspace/git/executor.js';
import { locateGitRepo } from '../../../workspace/git/repo.js';
import { GitCommandError } from '../../../workspace/git/types.js';
import {
  commitPaths,
  discardPaths,
  probeCommitPreflight,
  stagePaths,
  unstagePaths,
} from '../../../workspace/git/write.js';
import type { GitWriteContext } from '../../../workspace/git/write.js';

/**
 * `workspace/git/write.ts`（暂存 / 取消暂存 / 丢弃 / 提交）的契约回归。
 *
 * 这里的每条用例都对应一个**已复现的产品缺陷**，不是「覆盖率装饰」：
 *
 *  - D-5（丢弃后残留 `AD`）：旧的 `restore --source=HEAD --staged --worktree` 会把
 *    「已暂存的新增文件」变成「索引里有 A、工作区里已删除」的 `AD`，面板永远显示一条
 *    既不能提交也不能丢弃的幽灵条目；对已暂存修改则会连索引内容一起毁掉。
 *  - D-6（空仓库不能取消暂存）：`git restore --staged` 在没有 commit 的仓库里直接
 *    `fatal: could not resolve 'HEAD'`，用户第一次 `git add` 之后就再也退不回去。
 *  - D-2（子目录工作区路径错位）：`git status` 给的是**仓库根相对**路径，工作区是
 *    `packages/app` 时不过 `toRepoRelativePath` 就会 `add` 错文件。
 *
 * 另外两条是本层必须自己守住的行为：
 *
 *  - 提交信息走 stdin（`-F -`），多行中文 / 引号 / `$` 都不会被 shell 或 `-m` 误伤；
 *  - 仓库 hook **保持开启**（不传 `--no-verify`），失败时错误体里必须带上 hook 的
 *    stderr 尾部 —— 那段文字才是用户要读的东西。
 *
 * 全部用例都跑**真实 git**（临时目录 + `git init`），因为本模块的价值就在与真实 git
 * 的对接语义上；任何替身都验证不了「`restore --worktree` 到底动没动索引」。
 */

/**
 * 隔离用户的全局 / 系统 gitconfig（`NUL` 是 Windows 上的空设备，等价于 /dev/null）。
 *
 * 不隔离开的两个污染源都真实存在：①「缺 user.email 时只报 false」——开发机的全局
 * 配置一填，这条用例就永远是 true；② 全局 `commit.gpgsign=true` 会让每次提交去等
 * gpg 口令（CI 直接超时）。仓库局部配置由 `createRepo` 自己写，因此隔离之后本文件
 * 的语义在任何机器上一致。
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

/** 在临时目录里造一个仓库；`withInitialCommit` 为 false 时就是「空仓库」（无 HEAD）。 */
function createRepo(withInitialCommit = true): string {
  // realpath：部分平台（macOS）的 tmpdir 是符号链接，而 locateGitRepo 会拒绝
  // 「工作区看起来不在 workTree 之内」的路径。
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'openawork-git-write-')));
  temporaryRoots.push(root);
  runGit(root, ['init', '-q']);
  // 身份与签名必须写进仓库局部配置：否则会读开发机的全局 gitconfig，
  // 一旦那里有 commit.gpgsign=true，每次提交都要等 gpg 口令（CI 直接挂住）。
  runGit(root, ['config', 'user.name', '测试用户']);
  runGit(root, ['config', 'user.email', 'git-write-test@example.com']);
  runGit(root, ['config', 'commit.gpgsign', 'false']);
  if (withInitialCommit) {
    writeRepoFile(root, 'a.txt', 'v1\n');
    runGit(root, ['add', '--', 'a.txt']);
    runGit(root, ['commit', '-q', '-m', 'init']);
  }
  return root;
}

function writeRepoFile(root: string, relativePath: string, content: string): void {
  const absolute = join(root, relativePath);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
}

/**
 * `git status --porcelain` 的 `XY path` → `path` → `XY`。
 *
 * 断言两列而不是整行，是因为本层的核心不变量恰好是「哪一列被动了」：
 * `M `（索引有改动、工作区干净）不等于 ` M`（索引干净、工作区有改动）。
 *
 * 必须加 `-z`：不带它时 git 会给含空格 / 非 ASCII 的路径加 C 风格引号
 * （实测 `?? "有 空格.txt"`），切片取到的就不是真实路径了。`-z` 从不加引号。
 */
function statusMap(root: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const record of runGit(root, ['status', '--porcelain', '-z']).split('\0')) {
    if (record.length < 4) continue;
    map.set(record.slice(3), record.slice(0, 2));
  }
  return map;
}

async function contextFor(root: string): Promise<GitWriteContext> {
  const location = await locateGitRepo(defaultGitRunner, root);
  return { location, runner: defaultGitRunner };
}

/** 捕获 `GitCommandError`：绝大多数用例要断言的是错误码与中文文案，不是「抛了」。 */
async function captureError(run: () => Promise<unknown>): Promise<GitCommandError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof GitCommandError) return error;
    throw error;
  }
  throw new Error('期望抛出 GitCommandError，但调用成功返回了');
}

describe('stagePaths / unstagePaths —— 索引的两把方向键', () => {
  it('暂存把工作区改动搬到索引列，取消暂存把索引列还回去', async () => {
    const root = createRepo();
    const ctx = await contextFor(root);
    writeRepoFile(root, 'a.txt', 'v2\n');

    await stagePaths(ctx, ['a.txt']);
    expect(statusMap(root).get('a.txt')).toBe('M ');

    await unstagePaths(ctx, ['a.txt']);
    expect(statusMap(root).get('a.txt')).toBe(' M');
  });

  it('空仓库（无 HEAD）里取消暂存不得失败，且工作区文件必须保留（D-6）', async () => {
    const root = createRepo(false);
    const ctx = await contextFor(root);
    writeRepoFile(root, 'n.txt', '第一次新增\n');
    runGit(root, ['add', '--', 'n.txt']);
    expect(statusMap(root).get('n.txt')).toBe('A ');

    // 这一行就是缺陷现场：restore --staged 在无 HEAD 时会 fatal。
    await unstagePaths(ctx, ['n.txt']);

    expect(statusMap(root).get('n.txt')).toBe('??');
    // 取消暂存只是把条目从索引退回工作区，文件内容不能丢。
    expect(readFileSync(join(root, 'n.txt'), 'utf8')).toBe('第一次新增\n');
  });

  it('子目录工作区：暂存必须换算成仓库根相对路径（D-2）', async () => {
    const root = createRepo();
    writeRepoFile(root, 'packages/app/src/x.ts', 'export const x = 1;\n');
    const ctx = await contextFor(join(root, 'packages/app'));
    expect(ctx.location.prefix).toBe('packages/app');

    await stagePaths(ctx, ['src/x.ts']);

    const map = statusMap(root);
    expect(map.get('packages/app/src/x.ts')).toBe('A ');
    expect(map.has('src/x.ts')).toBe(false);

    await commitPaths(ctx, { message: '子目录工作区提交' }, ['src/x.ts']);
    expect(runGit(root, ['show', '-s', '--format=%s', 'HEAD']).trim()).toBe('子目录工作区提交');
  });

  it('paths 必须按字面量解释：a[1].txt 不得把 a1.txt 一起暂存', async () => {
    const root = createRepo();
    const ctx = await contextFor(root);
    writeRepoFile(root, 'a1.txt', '旁文件\n');
    writeRepoFile(root, 'a[1].txt', '目标文件\n');

    // 默认 pathspec 会把 `[1]` 当通配符，命中 `a1.txt` —— 那等于替用户暂存了别的文件。
    await stagePaths(ctx, ['a[1].txt']);

    const map = statusMap(root);
    expect(map.get('a[1].txt')).toBe('A ');
    expect(map.get('a1.txt')).toBe('??');
  });
});

describe('discardPaths —— 只回滚工作区，绝不碰索引', () => {
  it('已暂存的改动在丢弃工作区改动后必须原样留在索引里', async () => {
    const root = createRepo();
    const ctx = await contextFor(root);
    writeRepoFile(root, 'a.txt', 'v2\n');
    runGit(root, ['add', '--', 'a.txt']);
    writeRepoFile(root, 'a.txt', 'v3\n');
    expect(statusMap(root).get('a.txt')).toBe('MM');

    await discardPaths(ctx, ['a.txt']);

    // 索引列仍是 M、工作区列清空：暂存的 v2 不能被 HEAD 的 v1 覆盖。
    expect(statusMap(root).get('a.txt')).toBe('M ');
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('v2\n');
  });

  it('已暂存的新增文件被丢弃后不得留下 AD 幽灵条目（D-5）', async () => {
    const root = createRepo();
    const ctx = await contextFor(root);
    writeRepoFile(root, 'new.txt', '新文件\n');
    runGit(root, ['add', '--', 'new.txt']);
    expect(statusMap(root).get('new.txt')).toBe('A ');

    await discardPaths(ctx, ['new.txt']);

    expect(existsSync(join(root, 'new.txt'))).toBe(false);
    expect(statusMap(root).has('new.txt')).toBe(false);
    // AD = 索引 A + 工作区 D：这正是旧实现留下的残渣，必须一条都不剩。
    expect(runGit(root, ['status', '--porcelain']).trim()).toBe('');
  });

  it('已经处于 AD 的条目可以被丢弃修复（老实现留下的残渣）', async () => {
    const root = createRepo();
    const ctx = await contextFor(root);
    writeRepoFile(root, 'ghost.txt', '幽灵\n');
    runGit(root, ['add', '--', 'ghost.txt']);
    rmSync(join(root, 'ghost.txt'));
    expect(statusMap(root).get('ghost.txt')).toBe('AD');

    await discardPaths(ctx, ['ghost.txt']);

    expect(statusMap(root).has('ghost.txt')).toBe(false);
    expect(runGit(root, ['status', '--porcelain']).trim()).toBe('');
  });

  it('intent-to-add（git add -N）的丢弃不得把用户文件清空', async () => {
    const root = createRepo();
    const ctx = await contextFor(root);
    writeRepoFile(root, 'ia.txt', 'ia 内容\n');
    runGit(root, ['add', '-N', '--', 'ia.txt']);
    expect(statusMap(root).get('ia.txt')).toBe(' A');

    // ia 的索引条目是空 blob：走 restore --worktree 会把文件"还原"成空文件（实测）。
    await discardPaths(ctx, ['ia.txt']);

    expect(statusMap(root).size).toBe(0);
    expect(existsSync(join(root, 'ia.txt'))).toBe(false);
  });

  it('未跟踪文件走删除，且不产生索引条目', async () => {
    const root = createRepo();
    const ctx = await contextFor(root);
    writeRepoFile(root, 'draft.md', '草稿\n');
    expect(statusMap(root).get('draft.md')).toBe('??');

    await discardPaths(ctx, ['draft.md']);

    expect(existsSync(join(root, 'draft.md'))).toBe(false);
    expect(statusMap(root).size).toBe(0);
  });

  it('工作区删除的已跟踪文件会被恢复', async () => {
    const root = createRepo();
    const ctx = await contextFor(root);
    rmSync(join(root, 'a.txt'));
    expect(statusMap(root).get('a.txt')).toBe(' D');

    await discardPaths(ctx, ['a.txt']);

    expect(statusMap(root).size).toBe(0);
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('v1\n');
  });

  it('未跟踪文件已不存在时静默跳过（并发删除不报 ENOENT）', async () => {
    const root = createRepo();
    const ctx = await contextFor(root);
    writeRepoFile(root, 'gone.txt', 'x\n');
    rmSync(join(root, 'gone.txt'));

    await expect(discardPaths(ctx, ['gone.txt'])).resolves.toBeUndefined();
  });
});

describe('commitPaths —— 提交信息走 stdin，hook 保持开启', () => {
  it('多行中文提交信息原样往返（subject 与 body 都不被截断）', async () => {
    const root = createRepo();
    const ctx = await contextFor(root);
    writeRepoFile(root, 'a.txt', 'v2\n');
    await stagePaths(ctx, ['a.txt']);

    const result = await commitPaths(ctx, { message: '中文多行提交\n\n第二段正文' }, ['a.txt']);

    expect(result.commitHash).toBe(runGit(root, ['rev-parse', 'HEAD']).trim());
    expect(result.summary).toBe('中文多行提交');
    expect(runGit(root, ['show', '-s', '--format=%s', 'HEAD']).trim()).toBe('中文多行提交');
    expect(runGit(root, ['show', '-s', '--format=%b', 'HEAD'])).toContain('第二段正文');
    // 分支名交给 git 自己回答：不同机器 init 的默认分支名可能是 main 也可能是 master。
    expect(result.branch).toBe(runGit(root, ['symbolic-ref', '--short', 'HEAD']).trim());
  });

  it('没有暂存内容时在 spawn 之前就拒绝，且不产生新提交', async () => {
    const root = createRepo();
    const ctx = await contextFor(root);
    const headBefore = runGit(root, ['rev-parse', 'HEAD']).trim();

    const error = await captureError(() => commitPaths(ctx, { message: '空提交守卫' }, []));

    expect(error.message).toContain('没有已暂存的改动可提交');
    expect(error.code).toBe('unknown');
    expect(runGit(root, ['rev-parse', 'HEAD']).trim()).toBe(headBefore);
    expect(runGit(root, ['rev-list', '--count', 'HEAD']).trim()).toBe('1');
  });

  it('allowEmpty 才允许空提交', async () => {
    const root = createRepo();
    const ctx = await contextFor(root);

    const result = await commitPaths(ctx, { allowEmpty: true, message: '空提交' }, []);

    expect(result.summary).toBe('空提交');
    expect(runGit(root, ['rev-list', '--count', 'HEAD']).trim()).toBe('2');
  });

  it('amend 改写 HEAD 而不新增提交', async () => {
    const root = createRepo();
    const ctx = await contextFor(root);
    const headBefore = runGit(root, ['rev-parse', 'HEAD']).trim();
    writeRepoFile(root, 'a.txt', 'v2\n');
    await stagePaths(ctx, ['a.txt']);

    const result = await commitPaths(ctx, { amend: true, message: '改写后的提交' }, ['a.txt']);

    expect(result.commitHash).not.toBe(headBefore);
    expect(runGit(root, ['rev-parse', 'HEAD']).trim()).toBe(result.commitHash);
    expect(runGit(root, ['rev-list', '--count', 'HEAD']).trim()).toBe('1');
    expect(result.summary).toBe('改写后的提交');
  });

  it('非 ASCII 与含空格的路径可以正常暂存并提交', async () => {
    const root = createRepo();
    const ctx = await contextFor(root);
    writeRepoFile(root, '中文.txt', '中文内容\n');
    writeRepoFile(root, '有 空格 的 文件.txt', '空格内容\n');

    await stagePaths(ctx, ['中文.txt', '有 空格 的 文件.txt']);
    const staged = statusMap(root);
    expect(staged.get('中文.txt')).toBe('A ');
    expect(staged.get('有 空格 的 文件.txt')).toBe('A ');

    await commitPaths(ctx, { message: '提交中文与空格路径' }, ['中文.txt', '有 空格 的 文件.txt']);

    expect(runGit(root, ['show', '-s', '--format=%s', 'HEAD']).trim()).toBe('提交中文与空格路径');
    expect(runGit(root, ['status', '--porcelain']).trim()).toBe('');
    const committed = runGit(root, ['show', '--name-only', '--format=', 'HEAD']);
    expect(committed).toContain('中文.txt');
    expect(committed).toContain('有 空格 的 文件.txt');
  });

  // Windows 上 git hook 依赖 sh 环境，CI 的 Linux/macOS 才是这条用例的受众。
  const itPosix = process.platform === 'win32' ? it.skip : it;
  itPosix('hook 拒绝提交时保留 hook_failed 错误码，并把 hook 输出带给用户', async () => {
    const root = createRepo();
    const ctx = await contextFor(root);
    const hooksDir = join(ctx.location.gitDir, 'hooks');
    mkdirSync(hooksDir, { recursive: true });
    const hookPath = join(hooksDir, 'pre-commit');
    writeFileSync(hookPath, '#!/bin/sh\necho "pre-commit: 风格检查未通过" >&2\nexit 1\n');
    chmodSync(hookPath, 0o755);
    // 显式指定 hooksPath：开发机的全局 gitconfig 可能指向别处，用例必须自持。
    runGit(root, ['config', 'core.hooksPath', hooksDir]);

    writeRepoFile(root, 'a.txt', 'v2\n');
    await stagePaths(ctx, ['a.txt']);

    const error = await captureError(() =>
      commitPaths(ctx, { message: '被 hook 拦截' }, ['a.txt']),
    );

    expect(error.code).toBe('hook_failed');
    expect(error.message).toContain('风格检查未通过');
    expect(runGit(root, ['rev-list', '--count', 'HEAD']).trim()).toBe('1');
  });
});

describe('probeCommitPreflight —— 把 fatal 变成可操作提示', () => {
  it('配置齐全且有 HEAD 时全部为真，且版本可解析', async () => {
    const root = createRepo();
    const ctx = await contextFor(root);

    const preflight = await probeCommitPreflight(ctx);

    expect(preflight.hasUserName).toBe(true);
    expect(preflight.hasUserEmail).toBe(true);
    expect(preflight.gpgSignEnabled).toBe(false);
    expect(preflight.headExists).toBe(true);
    expect(preflight.gitVersion).not.toBeNull();
    expect(preflight.gitVersion?.major).toBeGreaterThanOrEqual(2);
  });

  it('空仓库：headExists 为 false，但身份探测不受影响', async () => {
    const root = createRepo(false);
    const ctx = await contextFor(root);

    const preflight = await probeCommitPreflight(ctx);

    expect(preflight.headExists).toBe(false);
    expect(preflight.hasUserName).toBe(true);
    expect(preflight.hasUserEmail).toBe(true);
  });

  it('commit.gpgsign=true 会被如实报告（提交将需要 gpg，必须提前告知）', async () => {
    const root = createRepo();
    const ctx = await contextFor(root);
    runGit(root, ['config', 'commit.gpgsign', 'true']);

    await expect(probeCommitPreflight(ctx)).resolves.toMatchObject({ gpgSignEnabled: true });
  });

  it('缺少 user.email 时只报 false，不抛错', async () => {
    const root = createRepo();
    const ctx = await contextFor(root);
    runGit(root, ['config', '--unset', 'user.email']);

    const preflight = await probeCommitPreflight(ctx);

    expect(preflight.hasUserEmail).toBe(false);
    expect(preflight.hasUserName).toBe(true);
  });
});
