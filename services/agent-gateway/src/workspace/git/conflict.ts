/**
 * 源代码管理（Git）冲突解决层
 * ────────────────────────────
 *
 * 面板把冲突文件单独置顶成「合并更改」段，但在此之前**一个按钮都点不了**（暂存 /
 * 取消暂存 / 丢弃对冲突条目全部返回 false）。这一层补上「能做点什么」：选边、
 * 标记已解决、中止整个操作。
 *
 * ## 为什么不直接用 `checkout --ours` / `--theirs`
 *
 * 这是本文件存在的主要理由。**`--ours` / `--theirs` 的语义随操作类型翻转**（全部
 * 实测，见下表）：
 *
 * | 操作 | `--ours` 拿到 | `--theirs` 拿到 |
 * | --- | --- | --- |
 * | `merge` | 当前分支 | 被并入的分支 |
 * | `cherry-pick` | 当前分支 | 被摘取的提交 |
 * | `rebase` | **被 rebase 到的分支（upstream）** | **当前分支正在重放的提交** |
 *
 * 也就是说 rebase 时「保留我的改动」要传 `--theirs`。如果 UI 按直觉把「我的」映射到
 * `--ours`，用户在 rebase 冲突里点「保留当前分支」会**静默拿到 upstream 的内容** ——
 * 一个不会报错、只会写错文件的操作。
 *
 * 因此本层完全不使用 `--ours` / `--theirs`，而是按**索引 stage 编号**取内容：
 *
 *  - `git ls-files -u` 给出每个冲突文件的 stage 1（base）/ 2（ours 位）/ 3（theirs 位）
 *  - `git checkout-index --stage=N --force -- <path>` 精确取出那一侧的内容
 *
 * stage 编号是索引结构的一部分，不随操作类型改变含义 —— 变的只是「2 和 3 哪个对应
 * 当前分支」。映射集中在 `stageForSide()` 一个函数里，且只依赖 `detectOperation()`。
 *
 * ## 一侧缺失 = 那一侧删除了这个文件
 *
 * `modify/delete` 冲突里 `ls-files -u` 只有 stage 1 和 2，没有 3（对方删了文件）。
 * 此时 `checkout-index --stage=3` 会以 `does not exist at stage 3` 失败（exit 1），
 * 而正确语义是**删除工作区文件**（`git rm --force`）。本层按「stage 缺失 → rm」处理。
 *
 * ## 与 write.ts 的分工
 *
 * `write.ts` 明确声明「不处理冲突条目」（冲突需要 `--merge` 语义，既不是丢弃也不是
 * 取消暂存）。本层只做冲突相关的三件事，不重复实现暂存 / 丢弃。两者共用
 * `GitWriteContext`（runner + location），由调用方在外面套 `withWorktreeLock`。
 */

import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { toRepoRelativePath, toWorkspaceRelativePath } from './repo.js';
import type { GitLocation, GitRunner } from './types.js';
import { GitCommandError } from './types.js';

/** 当前仓库处于哪种「多步操作」中。`none` 表示干净状态（没有待解决的冲突上下文）。 */
export type GitOperation = 'merge' | 'rebase' | 'cherry-pick' | 'revert' | 'none';

/**
 * 一个冲突文件的三个索引 stage —— **仅内部使用**。
 *
 * 刻意不进入 HTTP 契约：stage 2/3 对应哪一侧依赖 `operation`（rebase 时反转），
 * 把编号暴露出去等于让每个消费方各自实现一遍映射，而猜错不会报错。对外只给
 * `GitConflictFile.hasCurrent` / `hasIncoming`（见下）。
 */
export interface GitConflictStages {
  readonly base: string | null;
  readonly ours: string | null;
  readonly theirs: string | null;
}

/**
 * `ls-files -u` 的解析结果：保留 stage 编号，供本层内部取内容。
 *
 * **导出仅为测试**：用例需要断言「modify/delete 时 stage 3 确实缺失」这类结构事实。
 * 业务代码不要消费它 —— 对外契约是 `GitConflictFile`（用户视角）。
 */
export interface GitParsedConflictFile {
  readonly path: string;
  readonly stages: GitConflictStages;
}

export interface GitConflictFile {
  /**
   * **工作区相对**路径（与 status / diff 同一口径，前端直接拼工作区根）。
   *
   * 工作区是仓库子目录时，仓库根下的其它冲突文件会被过滤掉 —— 与 status 的越界
   * 过滤保持一致：面板只展示、也只能操作当前工作区里的文件。
   */
  readonly path: string;
  /** 「保留我正在做的事」这一侧是否有内容（false = 那一侧删除了文件）。 */
  readonly hasCurrent: boolean;
  /** 「保留对方」这一侧是否有内容（false = 对方删除了文件）。 */
  readonly hasIncoming: boolean;
}

export interface GitConflictState {
  readonly operation: GitOperation;
  /** 无冲突时为空数组（不是 null —— 调用方可以直接 `.length`）。 */
  readonly files: readonly GitConflictFile[];
}

/**
 * 用户视角的两侧。**不用 ours/theirs**：那是 git 的术语，且方向随操作翻转。
 *
 *  - `current`：我正在做的事（merge 时的当前分支 / rebase 时正在重放的提交）
 *  - `incoming`：对方（被并入的分支 / 被 rebase 到的 upstream）
 */
export type GitConflictSide = 'current' | 'incoming';

export interface ResolveConflictInput {
  /** 工作区相对路径（与 `GitConflictFile.path` 同一口径）。 */
  readonly path: string;
  readonly side: GitConflictSide;
}

export interface GitConflictContext {
  readonly runner: GitRunner;
  readonly location: GitLocation;
}

const LITERAL_PATHSPECS = '--literal-pathspecs';

/** `ls-files -u` 的 argv。`-z` 让路径里的空格 / 换行 / 中文不必转义。 */
const LS_FILES_UNMERGED_ARGV: readonly string[] = [LITERAL_PATHSPECS, 'ls-files', '-u', '-z'];

/** 调用方输入错误用的占位 argv（路由层据此回 400 而不是 409）。 */
const CALLER_GUARD_ARGV: readonly string[] = ['conflict-guard'];

/** 调用方输入错误一律 `unknown`：这不是 git 的状态，而是面板送错了参数。 */
function createCallerError(message: string): GitCommandError {
  return new GitCommandError(message, { argv: CALLER_GUARD_ARGV, code: 'unknown', exitCode: null });
}

/**
 * 探测当前处于哪种多步操作。
 *
 * 标记文件直接拼在 `location.gitDir` 下：它已经是 `rev-parse --absolute-git-dir` 的
 * 绝对结果，worktree 场景下指向 `.git/worktrees/<name>`，rebase / merge 的状态文件
 * 就在那一层。**不再跑 `rev-parse --git-path`** —— 每个候选一次 spawn 是五次进程
 * 启动，而结论完全等价。
 *
 * 判定顺序有意义：`rebase-merge` / `rebase-apply` 优先于 `CHERRY_PICK_HEAD` ——
 * rebase 内部会复用 cherry-pick 的机制，某些版本会同时留下两者。
 *
 * 用 `node:fs` 而不是 git 命令：这些是**目录 / 文件存在性**，没有对应的 git 子命令
 * 能不产生副作用的回答。本层与 `write.ts`（`unlink`）/ `diff.ts`（`open`）一致，都在
 * 网关本机执行；P2 支持 SSH 远端 git 时，这里要随 runner 一起换成远端探测。
 */
export async function detectOperation(ctx: GitConflictContext): Promise<GitOperation> {
  const candidates: readonly { readonly operation: GitOperation; readonly marker: string }[] = [
    { marker: 'rebase-merge', operation: 'rebase' },
    { marker: 'rebase-apply', operation: 'rebase' },
    { marker: 'MERGE_HEAD', operation: 'merge' },
    { marker: 'CHERRY_PICK_HEAD', operation: 'cherry-pick' },
    { marker: 'REVERT_HEAD', operation: 'revert' },
  ];

  for (const candidate of candidates) {
    if (await pathExists(join(ctx.location.gitDir, candidate.marker))) {
      return candidate.operation;
    }
  }

  return 'none';
}

async function pathExists(absolutePath: string): Promise<boolean> {
  try {
    await access(absolutePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * 解析 `git ls-files -u -z` 的输出。
 *
 * 每条记录形如 `<mode> <hash> <stage>\t<path>`，记录之间以 NUL 分隔。路径里可以合法
 * 出现空格与 tab，所以只按**第一个 tab** 切分，其余全部归路径。
 */
export function parseLsFilesUnmerged(stdout: string): GitParsedConflictFile[] {
  const byPath = new Map<
    string,
    { base: string | null; ours: string | null; theirs: string | null }
  >();

  for (const record of stdout.split('\0')) {
    if (record.length === 0) continue;
    const tabIndex = record.indexOf('\t');
    if (tabIndex < 0) continue;
    const meta = record.slice(0, tabIndex).trim().split(' ');
    const path = record.slice(tabIndex + 1);
    if (path.length === 0) continue;
    const hash = meta[1];
    const stage = meta[2];
    if (hash === undefined || stage === undefined) continue;

    const entry = byPath.get(path) ?? { base: null, ours: null, theirs: null };
    if (stage === '1') entry.base = hash;
    else if (stage === '2') entry.ours = hash;
    else if (stage === '3') entry.theirs = hash;
    byPath.set(path, entry);
  }

  return [...byPath.entries()]
    .map(([path, stages]) => ({ path, stages }))
    .sort((left, right) => left.path.localeCompare(right.path));
}

/**
 * 读取当前冲突状态（操作类型 + 冲突文件列表）。
 *
 * `operation` 与 `files` 独立取值：中止之后可能 operation 还在（例如 `merge --abort`
 * 之前）而 files 已空，也可能反过来。调用方要按两者各自判断，不要用一个推另一个。
 */
export async function readConflictState(ctx: GitConflictContext): Promise<GitConflictState> {
  const operation = await detectOperation(ctx);
  const result = await ctx.runner.run(LS_FILES_UNMERGED_ARGV, {
    cwd: ctx.location.workTree,
  });
  const files: GitConflictFile[] = [];
  for (const file of parseLsFilesUnmerged(result.stdout)) {
    const workspacePath = toWorkspaceRelativePath(ctx.location, file.path);
    // 工作区是仓库子目录时，仓库其它位置的冲突不属于这个面板。
    if (workspacePath === null) continue;
    // 在这里就把 stage 编号翻译成用户视角：映射只依赖 operation，而 operation 只有
    // 这一层知道。前端拿到的 hasCurrent / hasIncoming 与 rebase 与否无关。
    const currentStage = stageForSide(operation, 'current');
    const incomingStage = stageForSide(operation, 'incoming');
    files.push({
      hasCurrent: (currentStage === 2 ? file.stages.ours : file.stages.theirs) !== null,
      hasIncoming: (incomingStage === 2 ? file.stages.ours : file.stages.theirs) !== null,
      path: workspacePath,
    });
  }
  return { files, operation };
}

/**
 * 把用户视角的一侧映射到索引 stage 编号。
 *
 * **这是整个文件唯一需要知道「rebase 会反转」的地方**。改这里之前先读文件头。
 */
export function stageForSide(operation: GitOperation, side: GitConflictSide): 2 | 3 {
  // rebase 时 git 把「正在重放的提交」放在 stage 3（theirs 位），把 upstream 放在
  // stage 2（ours 位）—— 与 merge / cherry-pick / revert 正好相反。
  const flipped = operation === 'rebase';
  if (side === 'current') return flipped ? 3 : 2;
  return flipped ? 2 : 3;
}

/**
 * 解决单个冲突文件：按选定的那一侧写回工作区，并标记为已解决。
 *
 * 两步都必须做：
 *  1. `checkout-index --stage=N --force` 只写**工作区**，索引仍是 `UU`；
 *  2. `git add` 把索引收敛成 stage 0（标记已解决）。
 *
 * 少了第 2 步，用户会看到「文件内容已经对了但状态还是冲突」，只能自己去终端 `git add`。
 *
 * 该侧 stage 缺失（`modify/delete` 的删除侧）时改走 `git rm --force`：语义是「这一侧
 * 没有这个文件」，等价于接受删除。
 */
export async function resolveConflict(
  ctx: GitConflictContext,
  input: ResolveConflictInput,
): Promise<void> {
  const workspacePath = input.path.trim();
  if (workspacePath.length === 0) {
    throw createCallerError('冲突文件路径不能为空。');
  }

  const operation = await detectOperation(ctx);
  if (operation === 'none') {
    throw createCallerError('当前仓库没有进行中的合并 / 变基 / 摘取，无法解决冲突。');
  }

  // 换算成仓库相对路径再交给 git：工作区是子目录时两者不同。
  const path = toRepoRelativePath(ctx.location, workspacePath);
  // 这里需要 stage 编号本身（对外契约只有 hasCurrent / hasIncoming），所以重新解析一次。
  const unmerged = await ctx.runner.run(LS_FILES_UNMERGED_ARGV, {
    cwd: ctx.location.workTree,
  });
  const target = parseLsFilesUnmerged(unmerged.stdout).find((file) => file.path === path);
  if (target === undefined) {
    throw createCallerError(`「${workspacePath}」不在冲突列表里（可能已经被解决）。`);
  }

  const stage = stageForSide(operation, input.side);
  const hash = stage === 2 ? target.stages.ours : target.stages.theirs;

  if (hash === null) {
    // 该侧没有内容 = 那一侧删除了文件。接受删除。
    await ctx.runner.run([LITERAL_PATHSPECS, 'rm', '--force', '--', path], {
      cwd: ctx.location.workTree,
    });
    return;
  }

  await ctx.runner.run(
    [LITERAL_PATHSPECS, 'checkout-index', `--stage=${stage}`, '--force', '--', path],
    { cwd: ctx.location.workTree },
  );
  await ctx.runner.run([LITERAL_PATHSPECS, 'add', '--', path], { cwd: ctx.location.workTree });
}

/**
 * 中止当前的多步操作，把仓库恢复到操作前的状态。
 *
 * 返回被中止的操作类型；没有进行中的操作时返回 `none`（不报错 —— 「中止」在干净
 * 仓库上是幂等的，用户连点两次不该看到红色错误）。
 */
export async function abortOperation(ctx: GitConflictContext): Promise<GitOperation> {
  const operation = await detectOperation(ctx);
  const argv = abortArgvFor(operation);
  if (argv === null) return 'none';
  await ctx.runner.run(argv, { cwd: ctx.location.workTree });
  return operation;
}

function abortArgvFor(operation: GitOperation): readonly string[] | null {
  switch (operation) {
    case 'merge':
      return ['merge', '--abort'];
    case 'rebase':
      return ['rebase', '--abort'];
    case 'cherry-pick':
      return ['cherry-pick', '--abort'];
    case 'revert':
      return ['revert', '--abort'];
    case 'none':
      return null;
  }
}
