/**
 * 源代码管理（Git）写操作层 —— 暂存 / 取消暂存 / 丢弃 / 提交
 * ──────────────────────────────────────────────────────────
 *
 * 这是「源代码管理」面板的**写半边**：读半边（status / diff）只观察仓库，这里会
 * 真的改动用户的索引与工作区，因此每条命令的选择都要有可复现的依据，而不是
 * 「大概能跑」。
 *
 * 两条硬规则（都来自已复现的产品缺陷，不得为了「方便」放宽）：
 *
 *  1. **丢弃不碰索引**：只用 `git restore --worktree -- <paths>`，绝不带
 *     `--staged` / `--source=HEAD`。旧的 `restore --source=HEAD --staged --worktree`
 *     会把「已暂存的新增文件」变成索引有 `A`、工作区已删除的 `AD` 幽灵条目（面板里
 *     既不能提交也不能丢弃），并且会把用户已暂存的修改内容直接毁掉。
 *  2. **取消暂存要在空仓库里也能用**：没有 commit 时 `git restore --staged` 直接
 *     `fatal: could not resolve 'HEAD'`（实测退出码 128），用户第一次 `git add`
 *     之后就再也退不回去。无 HEAD 时改走 `git rm --cached --force -- <paths>`：
 *     只动索引、工作区文件原样保留（条目退回 `??`）。
 *
 * 各操作实际执行的命令（全部 `cwd = workTree`，路径已完成「工作区 → 仓库根」换算）：
 *
 * | 操作             | 命令                                                                   |
 * | ---------------- | ---------------------------------------------------------------------- |
 * | 暂存             | `git --literal-pathspecs add -- <repoRel…>`（一次批量）                 |
 * | 取消暂存（有 HEAD）| `git --literal-pathspecs restore --staged -- <repoRel…>`              |
 * | 取消暂存（无 HEAD）| `git --literal-pathspecs rm --cached --force -- <repoRel…>`           |
 * | 丢弃·已跟踪       | `git --literal-pathspecs restore --worktree -- <repoRel…>`             |
 * | 丢弃·索引新增   | `git --literal-pathspecs rm --force -- <repoRel…>`（索引 + 工作区一起清；含 `add -N`）|
 * | 丢弃·未跟踪       | 进程内 `unlink()`（没有索引条目，不需要 git）                          |
 * | 提交             | `git commit -F - --cleanup=strip [--amend] [--allow-empty]`（信息走 stdin）|
 *
 * 三条横切约定：
 *
 *  - **一次批量，不逐文件 spawn**：脏工作区有上千个文件时，逐文件起进程会把网关
 *    事件循环拖死（`workspace-reconcile.ts` 踩过同一个坑）。
 *  - **`--literal-pathspecs` + `--`**：`--` 防住以 `-` 开头的文件名被当选项；
 *    `--literal-pathspecs` 防住**暂存错文件** —— 实测 `git add -- 'a[1].txt'` 会连
 *    `a1.txt` 一起暂存（`*` / `?` / `[]` 都是合法文件名字符）。
 *  - **hook 保持开启**：提交绝不传 `--no-verify`。hook 拒绝时错误码仍是
 *    `hook_failed`（由 `classifyGitFailure` 分类），但错误 `message` 里必须带上
 *    hook 的 stderr 尾部 —— 那段文字才是用户真正要读的东西。
 *
 * 刻意**不做**的两件事：
 *
 *  - **不加锁**：串行化（`locks.ts` 的 `withWorktreeLock`，不可重入）由调用方在
 *    「读 + 写」整段外面加，本层每条操作本身就是一次批量命令。在这里加锁会和
 *    调用方的锁嵌套自锁。
 *  - **不处理冲突条目**：冲突文件需要 `--merge` 语义（重建冲突标记），既不是
 *    「丢弃」也不是「取消暂存」。本层跳过它们，由路由层提示「先解决冲突」。
 */

import { unlink } from 'node:fs/promises';
import { join } from 'node:path';

import { probeGitVersion } from './executor.js';
import { toRepoRelativePath } from './repo.js';
import { parsePorcelainV2Z } from './status.js';
import { GitCommandError, isGitCommandError } from './types.js';
import type { GitRawChangeEntry } from './status.js';
import type { GitFileStatus, GitLocation, GitRunner, GitRunResult } from './types.js';

// ─── 公开契约 ──────────────────────────────────────────────────────────────

/**
 * 一次写操作需要的两样东西：跑 git 的执行器 + 工作区 ↔ 仓库的坐标换算。
 *
 * 刻意不合并成一个对象去「顺便带上 workspaceRoot」：路径换算唯一入口是
 * `repo.ts` 的 `toRepoRelativePath`，多传一个根目录只会诱使调用方自己拼字符串
 * （那正是 D-2 的成因）。
 */
export interface GitWriteContext {
  readonly runner: GitRunner;
  readonly location: GitLocation;
}

/** 提交请求。`allowEmpty` / `amend` 都必须显式开启，默认走最保守的语义。 */
export interface CommitRequest {
  /** 提交信息原文（可多行）。经 stdin 传给 git，不经过 shell，也不走 `-m`。 */
  readonly message: string;
  /** 改写 HEAD（`--amend`）。 */
  readonly amend?: boolean;
  /** 允许不产生改动的空提交。默认 false。 */
  readonly allowEmpty?: boolean;
}

/** 提交结果。供提示条直接使用，不需要调用方再补一次 git 查询。 */
export interface CommitResult {
  /** `rev-parse HEAD` 的结果（小写十六进制）。 */
  readonly commitHash: string;
  /** 当前分支名；分离 HEAD 时为 null。 */
  readonly branch: string | null;
  /** `git show -s --format=%s` 的原文（用于提示条）。 */
  readonly summary: string;
}

/**
 * 提交前置条件探测结果。
 *
 * 路由层据此给出「配置 user.email」之类的可操作提示，而不是把 `fatal: unable to
 * auto-detect email address` 原样甩给用户。
 */
export interface CommitPreflight {
  readonly hasUserName: boolean;
  readonly hasUserEmail: boolean;
  readonly gpgSignEnabled: boolean;
  readonly headExists: boolean;
  readonly gitVersion: { major: number; minor: number; patch: number } | null;
}

// ─── 常量 ──────────────────────────────────────────────────────────────────

/** 路径参数分隔符：没有它，`-abc.txt` 会被当成选项解析。 */
const PATH_SEPARATOR = '--';

/**
 * 关闭 pathspec 通配解释。
 *
 * 必须是**全局选项**（在子命令之前）。实测：`git add -- 'a[1].txt'` 会把
 * `a1.txt` 一并暂存 —— 面板于是替用户改了另一个文件。`*` / `?` / `[]` 都是
 * 合法文件名字符，文件路径不能被当成模式。
 */
const LITERAL_PATHSPECS = '--literal-pathspecs';

/**
 * 判定「某路径当前处于什么状态」的一次性探测。
 *
 * `--porcelain=v2 -z`：受路径限制的查询同样要给两列（X = 索引、Y = 工作区），
 * 否则分不清「已暂存的新增」和「工作区的修改」—— 这两者的丢弃语义完全不同。
 * `--untracked-files=all`：未跟踪目录默认会被折叠成 `dir/`，按文件精确匹配就失效了。
 */
const STATUS_PROBE_ARGV: readonly string[] = [
  'status',
  '--porcelain=v2',
  '-z',
  '--untracked-files=all',
];

/** 提交基础参数：信息从 stdin 读，去掉多余空白（多行中文因此可以原样保留）。 */
const COMMIT_BASE_ARGV: readonly string[] = ['commit', '-F', '-', '--cleanup=strip'];

/** 提交失败时错误体里保留的 hook stderr 尾部字符数（与执行器的错误摘要同量级）。 */
const COMMIT_STDERR_TAIL_CHARS = 2048;

/** 纯函数抛错时的占位 argv：这不是某条命令的失败，而是调用方输入有问题。 */
const CALLER_GUARD_ARGV: readonly string[] = ['path-guard'];

/** git 认为「真」的配置值写法（`commit.gpgsign` 用的是同一套）。 */
const TRUTHY_CONFIG_VALUES: ReadonlySet<string> = new Set(['1', 'on', 'true', 'yes']);

// ─── 内部辅助 ──────────────────────────────────────────────────────────────

/** 调用方输入错误一律 `unknown`：这不是 git 的状态，而是面板送错了参数。 */
function createCallerError(message: string, argv: readonly string[]): GitCommandError {
  return new GitCommandError(message, { argv, code: 'unknown', exitCode: null });
}

/** 只保留尾部：hook 日志可能很长，头部没有排障价值。 */
function truncateTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `…${text.slice(text.length - maxChars)}`;
}

/**
 * 工作区相对路径 → 仓库根相对路径（去重、保序）。
 *
 * 每个路径都必须过 `toRepoRelativePath`：它会在 `..` 逃逸 / 绝对路径上直接抛错
 * （写操作不允许静默降级），这正是 D-2 的收口点。
 *
 * 拒绝「空路径 / `.`」：那等于「把整个工作区当一个路径」，而本层只做文件级写操作
 * （整目录暂存是另一个产品动作，不在这个接口的表达范围内）。
 */
function toRepoPaths(location: GitLocation, workspaceRelativePaths: readonly string[]): string[] {
  const seen = new Set<string>();
  const repoPaths: string[] = [];
  for (const workspacePath of workspaceRelativePaths) {
    const trimmed = workspacePath.trim();
    if (trimmed === '' || trimmed === '.' || trimmed === './') {
      throw createCallerError(
        `写操作不接受空路径或工作区根（收到 "${workspacePath}"）：请传入具体的文件路径。`,
        CALLER_GUARD_ARGV,
      );
    }
    const repoPath = toRepoRelativePath(location, workspacePath);
    if (seen.has(repoPath)) continue;
    seen.add(repoPath);
    repoPaths.push(repoPath);
  }
  return repoPaths;
}

/**
 * 组装「子命令 + 批量路径参数」的 argv。
 *
 * `--literal-pathspecs` 放最前（全局选项必须在子命令之前），`--` 紧随子命令
 * 选项之后，路径全在分隔符右侧。
 */
function withPaths(argv: readonly string[], repoPaths: readonly string[]): string[] {
  return [LITERAL_PATHSPECS, ...argv, PATH_SEPARATOR, ...repoPaths];
}

/** 所有命令都在 `workTree` 下执行：路径已是仓库根相对，换 cwd 就会错位。 */
async function runGit(
  ctx: GitWriteContext,
  argv: readonly string[],
  stdin?: string,
): Promise<GitRunResult> {
  return ctx.runner.run(argv, { cwd: ctx.location.workTree, stdin });
}

/**
 * 一次性取回这批路径的当前状态（键为仓库根相对路径）。
 *
 * 复用 `status.ts` 的 v2 解析器：不重复解析 porcelain，也保证与读半边看到的是
 * 同一套语义（`index` / `worktree` 双轴）。
 */
async function probeEntriesForPaths(
  ctx: GitWriteContext,
  repoPaths: readonly string[],
): Promise<Map<string, GitRawChangeEntry>> {
  const result = await runGit(ctx, withPaths(STATUS_PROBE_ARGV, repoPaths));
  const parsed = parsePorcelainV2Z(result.stdout);
  const entries = new Map<string, GitRawChangeEntry>();
  for (const entry of parsed.entries) {
    if (!entries.has(entry.repoPath)) entries.set(entry.repoPath, entry);
  }
  return entries;
}

/** HEAD 是否存在。任何探测失败都按「无 HEAD」处理（见函数体注释）。 */
async function hasCommit(ctx: GitWriteContext): Promise<boolean> {
  try {
    await runGit(ctx, ['rev-parse', '--verify', 'HEAD']);
    return true;
  } catch (error) {
    if (!isGitCommandError(error)) throw error;
    // 空仓库实测是 `fatal: Needed a single revision`（退出码 128），与「仓库损坏」
    // 在错误码层面无法区分（都落到 unknown）。这里一律按无 HEAD 处理：后续真正的
    // 写命令会用更精确的错误码把仓库问题报出来，比在探测阶段猜错更安全。
    return false;
  }
}

/** 读一条 git 配置；未配置（exit 1）返回 null，绝不抛错 —— 探测不能变成错误源。 */
async function readConfigValue(ctx: GitWriteContext, key: string): Promise<string | null> {
  try {
    const { stdout } = await runGit(ctx, ['config', '--get', key]);
    const value = stdout.trim();
    return value.length > 0 ? value : null;
  } catch (error) {
    if (!isGitCommandError(error)) throw error;
    return null;
  }
}

/** git 配置值的布尔语义（`true` / `yes` / `on` / `1` 为真，其余为假）。 */
function isTruthyConfigValue(value: string | null): boolean {
  return value !== null && TRUTHY_CONFIG_VALUES.has(value.trim().toLowerCase());
}

/** 当前分支名；分离 HEAD 时 `symbolic-ref -q` 以 exit 1 收场 → null。 */
async function readCurrentBranch(ctx: GitWriteContext): Promise<string | null> {
  try {
    const { stdout } = await runGit(ctx, ['symbolic-ref', '--short', '-q', 'HEAD']);
    const branch = stdout.trim();
    return branch.length > 0 ? branch : null;
  } catch (error) {
    if (!isGitCommandError(error)) throw error;
    // 分支名只服务提示条，提交已经成功了；任何读不到的情况都降级成 null。
    return null;
  }
}

/** `show -s --format=%s` 的 stdout → 单行 subject（只去掉行尾换行）。 */
function readSubject(stdout: string): string {
  return stdout.replace(/\r\n/g, '\n').replace(/\n+$/, '');
}

/** 探测 git 版本；失败返回 null（「未安装 git」的空态由路由层的既有判据负责）。 */
async function readGitVersion(ctx: GitWriteContext): Promise<CommitPreflight['gitVersion']> {
  try {
    const version = await probeGitVersion(ctx.runner, ctx.location.workTree);
    return { major: version.major, minor: version.minor, patch: version.patch };
  } catch (error) {
    if (!isGitCommandError(error)) throw error;
    return null;
  }
}

/** 删除工作区文件；ENOENT 视为已经达成目标（并发删除 / 已被外部清理）。 */
async function removeWorktreeFiles(
  ctx: GitWriteContext,
  repoPaths: readonly string[],
): Promise<void> {
  for (const repoPath of repoPaths) {
    try {
      await unlink(join(ctx.location.workTree, repoPath));
    } catch (error) {
      if (!isMissingFileError(error)) throw error;
    }
  }
}

/** `unlink` 的「文件本来就不存在」判定（不吞别的 IO 错误：权限问题必须报出来）。 */
function isMissingFileError(error: unknown): boolean {
  if (error instanceof Error && 'code' in error) {
    const { code } = error as { readonly code?: unknown };
    return code === 'ENOENT';
  }
  return false;
}

// ─── 暂存 ──────────────────────────────────────────────────────────────────

/**
 * 暂存给定路径（`git add -- <paths>`，一次批量）。
 *
 * 支持目录路径（git 会递归展开，`--literal-pathspecs` 不影响目录递归），
 * 但路径必须是**工作区相对**的：换算失败（`..` 逃逸 / 绝对路径）直接抛
 * `GitCommandError`，不会把一个越界路径悄悄塞给 git。
 */
export async function stagePaths(
  ctx: GitWriteContext,
  workspaceRelativePaths: readonly string[],
): Promise<void> {
  const repoPaths = toRepoPaths(ctx.location, workspaceRelativePaths);
  if (repoPaths.length === 0) return;
  await runGit(ctx, withPaths(['add'], repoPaths));
}

// ─── 取消暂存 ──────────────────────────────────────────────────────────────

/**
 * 取消暂存：把索引列退回 HEAD，工作区**一个字都不动**。
 *
 * 分两条路（这是 D-6 的修复点）：
 *
 *  - 有 HEAD：`git restore --staged -- <paths>`；
 *  - 无 HEAD（空仓库）：上一条会 `fatal: could not resolve 'HEAD'`，改走
 *    `git rm --cached --force -- <paths>` —— 只清索引条目，文件留在工作区
 *    （状态回到 `??`）。`--force` 是必需的：暂存后又改过内容时，普通的
 *    `rm --cached` 会以「staged content different from both the file and the HEAD」
 *    拒绝执行（实测）。
 *
 * 只处理「索引侧确有改动」的路径：没有索引改动的条目本来就没东西可取消，
 * 交给 `restore` 也只是空转；完全不在 git 里的路径则会让整批命令因
 * `pathspec … did not match` 失败而连累其它路径。
 */
export async function unstagePaths(
  ctx: GitWriteContext,
  workspaceRelativePaths: readonly string[],
): Promise<void> {
  const repoPaths = toRepoPaths(ctx.location, workspaceRelativePaths);
  if (repoPaths.length === 0) return;

  const entries = await probeEntriesForPaths(ctx, repoPaths);
  const candidates = repoPaths.filter((repoPath) => {
    const entry = entries.get(repoPath);
    if (entry === undefined) return false;
    // 冲突条目既不是「已暂存」也不是「未暂存」，`restore --staged` 对 unmerged
    // 路径会失败；交由路由层提示「先解决冲突」。
    if (entry.index === null || entry.index === 'conflicted') return false;
    return true;
  });
  if (candidates.length === 0) return;

  if (await hasCommit(ctx)) {
    await runGit(ctx, withPaths(['restore', '--staged'], candidates));
    return;
  }
  await runGit(ctx, withPaths(['rm', '--cached', '--force'], candidates));
}

// ─── 丢弃 ──────────────────────────────────────────────────────────────────

/**
 * 丢弃工作区改动（**不动索引**）；未跟踪文件走删除。
 *
 * 三类路径的语义必须分开，混在一起就会长出 `AD` 幽灵条目（D-5）：
 *
 *  1. **未跟踪**（`??`）：没有索引条目，进程内 `unlink` 即可（ENOENT 静默跳过）。
 *  2. **索引里的新增**（`A ` / `AM` / 已是 `AD` 的残渣）：`restore --worktree` 只会把
 *     工作区文件还原成索引里的那份（文件仍在、`A ` 仍在），所以必须用
 *     `git rm --force -- <paths>` 把索引条目与工作区文件一起清掉 —— 「丢弃一个新增」
 *     等于让它从未存在。**`git add -N`（intent-to-add，工作区列 `A`、索引列空）必须
 *     走同一条路**：它的索引条目是空 blob，`restore --worktree` 会把用户的文件
 *     **清空**（实测），那是不可接受的数据丢失。
 *  3. **其余已跟踪**（` M` / `MM` / ` D` / `MT` …）：`restore --worktree -- <paths>`
 *     从**索引**回填工作区，索引原样保留（已暂存的 `MM` 会变回 `M `，暂存内容不丢）。
 *
 * 跳过的两类（都不是「工作区改动」，硬做会失败或语义错乱）：
 *
 *  - 只有索引侧变化（`M ` / `D `，工作区列干净）：工作区没有可丢弃的内容；
 *  - 冲突 / 子模块内部改动：需要 `--merge` 或子仓库操作，不在本层职责内。
 */
export async function discardPaths(
  ctx: GitWriteContext,
  workspaceRelativePaths: readonly string[],
): Promise<void> {
  const repoPaths = toRepoPaths(ctx.location, workspaceRelativePaths);
  if (repoPaths.length === 0) return;

  const entries = await probeEntriesForPaths(ctx, repoPaths);
  const untracked: string[] = [];
  const removals: string[] = [];
  const tracked: string[] = [];

  for (const repoPath of repoPaths) {
    const entry = entries.get(repoPath);
    // 探不到条目 = 这条路径没有工作区改动（干净 / 已被并发处理），无事可做。
    if (entry === undefined) continue;
    if (entry.worktree === 'untracked') {
      untracked.push(repoPath);
      continue;
    }
    // 已暂存的新增（`A ` / `AM` / `AD`）与 intent-to-add（`git add -N`：索引列空、
    // 工作区列 A）都必须连索引一起清 —— 见上方第 2 条，尤其 ia 不能进 restore。
    if (entry.index === 'added' || (entry.index === null && entry.worktree === 'added')) {
      removals.push(repoPath);
      continue;
    }
    if (isOutOfScopeWorktreeStatus(entry.index, entry.worktree)) continue;
    tracked.push(repoPath);
  }

  if (untracked.length > 0) await removeWorktreeFiles(ctx, untracked);
  if (removals.length > 0) {
    await runGit(ctx, withPaths(['rm', '--force'], removals));
  }
  if (tracked.length > 0) {
    await runGit(ctx, withPaths(['restore', '--worktree'], tracked));
  }
}

/** 该条目是否「没有可丢弃的工作区改动」或「不属于本层职责」。 */
function isOutOfScopeWorktreeStatus(
  index: GitFileStatus | null,
  worktree: GitFileStatus | null,
): boolean {
  // 工作区列干净：唯一的变化在索引里（`M ` / `D `），丢弃不该碰它。
  if (worktree === null) return true;
  // 冲突要 `--merge` 语义；子模块内部改动是另一个仓库的事；ignored 不在状态里。
  if (index === 'conflicted' || worktree === 'conflicted') return true;
  if (worktree === 'submodule') return true;
  if (worktree === 'ignored') return true;
  return false;
}

// ─── 提交 ──────────────────────────────────────────────────────────────────

/**
 * 提交已暂存的改动。
 *
 * 约定：
 *
 *  - **信息走 stdin**（`commit -F - --cleanup=strip`），不用 `-m`：多行中文、
 *    引号、`$` 之类在 argv 里转手一次就可能被改变，而 stdin 是逐字节的。
 *  - **hooks 保持开启**：绝不传 `--no-verify`。
 *  - `stagedPaths` 只用于「没有已暂存的改动可提交」这道守卫：为空且未开
 *    `allowEmpty` 时**在 spawn 之前**就抛 `GitCommandError`（`unknown` + 中文文案），
 *    避免用户看到一句 `nothing to commit` 还得自己翻译。守卫是**尽力而为**的：
 *    `stagedPaths` 非空但索引实际没东西时，最终裁判仍是 git 自己（错误照常上报）。
 *  - 成功后补读 `rev-parse HEAD` / `show -s --format=%s` / `symbolic-ref`，
 *    让提示条不必再发命令。
 *
 * 参数不做路径换算：它不进 git 命令行（提交对象是索引），只用于守卫。
 */
export async function commitPaths(
  ctx: GitWriteContext,
  request: CommitRequest,
  stagedPaths: readonly string[],
): Promise<CommitResult> {
  const { message } = request;
  if (message.trim() === '') {
    throw createCallerError(
      '提交信息不能为空：请先填写提交说明（git 在 `--cleanup=strip` 下会拒绝空信息）。',
      COMMIT_BASE_ARGV,
    );
  }
  const allowEmpty = request.allowEmpty === true;
  if (stagedPaths.length === 0 && !allowEmpty) {
    throw createCallerError(
      '没有已暂存的改动可提交：请先暂存要提交的改动（或显式使用「允许空提交」）。',
      COMMIT_BASE_ARGV,
    );
  }

  const argv = [...COMMIT_BASE_ARGV];
  if (request.amend === true) argv.push('--amend');
  if (allowEmpty) argv.push('--allow-empty');

  try {
    // 行尾补一个换行：git 不会替我们补，而 `-F -` 的最后一行没有换行也不影响
    // `--cleanup=strip`，只是让 stdin 内容更像一个正常的提交信息文件。
    await runGit(ctx, argv, `${message}\n`);
  } catch (error) {
    if (!isGitCommandError(error)) throw error;
    throw wrapCommitFailure(error);
  }

  const { stdout: hashStdout } = await runGit(ctx, ['rev-parse', 'HEAD']);
  const branch = await readCurrentBranch(ctx);
  const { stdout: summaryStdout } = await runGit(ctx, ['show', '-s', '--format=%s', 'HEAD']);

  return { branch, commitHash: hashStdout.trim(), summary: readSubject(summaryStdout) };
}

/**
 * 包装提交失败：**只改 `message`，不动 `code`**。
 *
 * 错误码是 UI 契约（`hook_failed` → 「被 hook 拒绝」文案），而 `message` 是用户
 * 在详情里读到的东西。执行器的 message 只带 stderr 摘要，hook 的完整输出才解释了
 * 「为什么被拒」（哪个 lint 规则、哪个文件），所以这里把它单独成段附上。
 */
function wrapCommitFailure(error: GitCommandError): GitCommandError {
  const stderrTail = truncateTail(error.stderr, COMMIT_STDERR_TAIL_CHARS).trim();
  const headline =
    error.code === 'hook_failed'
      ? '提交被仓库 hook 拒绝（hooks 保持开启，未传 --no-verify）'
      : `提交失败（${error.code}）`;
  const parts = [headline, `命令：git ${error.argv.join(' ')}`];
  if (stderrTail.length > 0) {
    parts.push(`git / hook 输出（尾部）：\n${stderrTail}`);
  }
  return new GitCommandError(parts.join('\n'), {
    argv: error.argv,
    code: error.code,
    exitCode: error.exitCode,
    originalError: error,
    stderr: error.stderr,
  });
}

// ─── 提交前置探测 ──────────────────────────────────────────────────────────

/**
 * 提交前置条件探测：让路由层给出可操作提示，而不是把 `fatal` 原样甩给用户。
 *
 * 四项探测全部通过 runner 走真实 git，且**永不抛错**（未配置 = false）：
 * `config --get user.name` / `config --get user.email` /
 * `config --get commit.gpgsign` / `rev-parse --verify HEAD` / `git version`。
 *
 * 说明：`commit.gpgsign=true` 不是错误，但提交会要求 gpg 口令 —— 面板必须提前
 * 告知，否则用户只会看到一个卡住的提交按钮。
 */
export async function probeCommitPreflight(ctx: GitWriteContext): Promise<CommitPreflight> {
  const [userName, userEmail, gpgSign, headExists, gitVersion] = await Promise.all([
    readConfigValue(ctx, 'user.name'),
    readConfigValue(ctx, 'user.email'),
    readConfigValue(ctx, 'commit.gpgsign'),
    hasCommit(ctx),
    readGitVersion(ctx),
  ]);

  return {
    gitVersion,
    gpgSignEnabled: isTruthyConfigValue(gpgSign),
    hasUserEmail: userEmail !== null,
    hasUserName: userName !== null,
    headExists,
  };
}
