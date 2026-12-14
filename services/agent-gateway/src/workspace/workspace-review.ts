/**
 * 工作区审阅（Git）— 兼容门面
 * ──────────────────────────
 *
 * 历史背景：本文件曾是**唯一**的 git 读取实现（裸 `execFile('git', …)` + 按行切
 * porcelain v1），因此带着五个已实测缺陷：中文路径被 octal 转义（D-1）、子目录
 * 工作区路径错位（D-2）、冲突码被判成 modified（D-3）、已暂存文件 diff 为空
 * （D-4）、已暂存新增回退残留 `AD`（D-5）。空仓库还会因 `restore --source=HEAD`
 * 直接 500（D-6）。
 *
 * 现在它只是 `workspace/git/*` 的**薄包装**：解析、路径换算、锁、超时、错误分类
 * 全部在 `git/` 里，本文件只做三件事 ——
 *
 *  1. 把新模型的**双轴状态**折叠回历史调用方认识的单值 `status`（`conflicted`
 *     是后加值，见下）；
 *  2. 把新层的可用性结论翻译成历史原因词（`git_missing → git_unavailable`、
 *     `not_a_repo → not_git_repo`），其余原因原样透出（`timeout` /
 *     `unsupported_git_version`），不再把「超时」谎报成「git 没装」；
 *  3. 保留 `linesAdded` / `linesDeleted` 两个字段：`workspace-reconcile` 的
 *     `buildChangeSignature` 依赖它们判断「bash 前后同一路径的内容是否变了」，
 *     丢掉会让 reconcile 对「状态没变但内容变了」的路径漏报 diff。
 *
 * **为什么不把调用方全部改成新模型**：agent 工具（`workspace_review_status` /
 * `_diff` / `_revert`）与 `routes/workspace.ts` 的输出 schema 是既有契约，改签名
 * 会同时波及工具描述、权限 scope 与历史客户端；门面能让 D-1…D-6 一次性在**所有**
 * 入口生效，而无需逐个迁移。
 *
 * 唯一的对外语义扩展：`status` 新增 `'conflicted'`。旧实现把未合并静默归进
 * `modified`，agent 因此完全看不到「这里需要解冲突」——宁可多一个值，也不静默
 * 丢掉「必须人工处理」这个事实。
 */

import { logGatewayWarn } from '../infra/gateway-logger.js';
import { readFileDiff } from './git/diff.js';
import { defaultGitRunner } from './git/executor.js';
import { toWorkspaceRelativePath } from './git/repo.js';
import { readWorkspaceStatus } from './git/service.js';
import type { GitChangeEntry, GitLocation } from './git/types.js';
import { discardPaths, unstagePaths } from './git/write.js';

export type WorkspaceReviewStatus = 'added' | 'modified' | 'deleted' | 'renamed' | 'conflicted';

export interface WorkspaceReviewChange {
  path: string;
  status: WorkspaceReviewStatus;
  oldPath?: string;
  linesAdded?: number;
  linesDeleted?: number;
}

/**
 * 不可用原因。
 *
 * 前两个是历史词（保持既有 UI 分支可用），后三个来自新层：把「超时」说成
 * `git_unavailable` 会让用户去重装 git，反而掩盖真正的原因（仓库过大 / 磁盘忙）。
 */
export type WorkspaceReviewAvailabilityReason =
  'git_unavailable' | 'not_git_repo' | 'no_head' | 'timeout' | 'unsupported_git_version';

export type WorkspaceReviewAvailability =
  | { available: true; changes: WorkspaceReviewChange[] }
  | {
      available: false;
      changes: [];
      reason: WorkspaceReviewAvailabilityReason;
      /** 面向用户的中文建议（新层提供，旧调用方可选消费）。 */
      message?: string;
    };

/**
 * 未跟踪文件按 `all` 展开：历史实现用 `git status -u`（等价 `all`），若这里退成
 * `normal`，新增目录下的文件会被折叠成一条 `dir/`，回退单文件时按精确路径找不到
 * 条目 → 静默无操作。宁可多列几行，也不要「点了没反应」。
 */
const STATUS_OPTIONS = { untrackedFiles: 'all' } as const;

/** 行数统计的独立超时：它只是展示增强，不该拖住整个列表。 */
const NUMSTAT_TIMEOUT_MS = 15_000;

export async function listWorkspaceReviewChanges(
  workspaceRoot: string,
): Promise<WorkspaceReviewChange[]> {
  const result = await listWorkspaceReviewChangesWithAvailability(workspaceRoot);
  return result.changes;
}

export async function listWorkspaceReviewChangesWithAvailability(
  workspaceRoot: string,
): Promise<WorkspaceReviewAvailability> {
  const availability = await readWorkspaceStatus(workspaceRoot, STATUS_OPTIONS);
  if (!availability.available) {
    return {
      available: false,
      changes: [],
      reason: mapUnavailableReason(availability.reason),
      message: availability.message,
    };
  }

  const counts = await readUnstagedLineCounts(availability.location);
  const changes: WorkspaceReviewChange[] = [];
  for (const entry of availability.status.entries) {
    // `ignored` 只在显式 `--ignored` 时才会出现；这里仍挡一道，避免将来加参数后
    // 把「被忽略的文件」当成变更推给 agent。
    if (entry.worktree === 'ignored') continue;
    const count = counts.get(entry.path);
    changes.push(toLegacyChange(entry, count));
  }

  return { available: true, changes };
}

/**
 * 读取单个文件相对 HEAD 的完整差异。
 *
 * 用 `worktree-vs-head`（而不是历史的裸 `git diff`）是 D-4 的修法：文件一旦
 * `git add`，`git diff` 就只剩空输出，用户会以为改动消失了。未跟踪文件由
 * `diff.ts` 合成 new-file patch，因此这里不会对新增文件返回空串。
 */
export async function getWorkspaceReviewDiff(
  workspaceRoot: string,
  relativePath: string,
): Promise<string> {
  const location = await resolveLocationOrThrow(workspaceRoot);
  const diff = await readFileDiff(defaultGitRunner, location, {
    scope: 'worktree-vs-head',
    path: relativePath,
  });
  return diff.patch;
}

/**
 * 把单个文件的工作区改动丢弃到「索引中的样子」。
 *
 * 语义与 `git restore --worktree` 一致：**不动索引**。历史实现走
 * `restore --source=HEAD --staged --worktree`，会把用户已暂存的内容一起抹掉，且对
 * 「已暂存的新增文件」只 `rm` 工作区文件，留下 `AD` 残渣（D-5）。新层按条目类型
 * 分流：未跟踪 → 删文件、索引新增 → `rm --force`、已跟踪 → `restore --worktree`。
 */
export async function revertWorkspaceReviewPath(
  workspaceRoot: string,
  relativePath: string,
): Promise<void> {
  const availability = await readWorkspaceStatus(workspaceRoot, STATUS_OPTIONS);
  if (!availability.available) {
    throw new Error(availability.message);
  }

  const target = availability.status.entries.find((entry) => entry.path === relativePath);
  // 没有对应条目 = 该路径本来就没有工作区改动（干净 / 已被并发处理）。历史实现同样
  // 静默返回；这里保持，避免「重复点击丢弃」变成报错。
  if (target === undefined) return;

  if (target.conflict !== undefined || target.index === 'conflicted') {
    // 冲突条目不能用 discard 语义处理（需要 `--merge` 或人工选择一侧），硬做只会
    // 得到 `error: path is unmerged`。直接给出可执行的下一步。
    throw new Error('该文件存在未解决的冲突，无法丢弃改动；请先解决冲突或中止合并。');
  }

  // 先取消暂存、再丢工作区：顺序反了会让「已暂存新增」在中间态变成没有内容的索引
  // 条目，第二次调用就成了另一个 bug。两个原语各自处理空仓库（`rm --cached`）与
  // 索引新增（`rm --force`，不留 `AD` 残渣）。
  const context = { runner: defaultGitRunner, location: availability.location };
  await unstagePaths(context, [relativePath]);
  await discardPaths(context, [relativePath]);
}

function mapUnavailableReason(
  reason: 'git_missing' | 'not_a_repo' | 'no_head' | 'timeout' | 'unsupported_git_version',
): WorkspaceReviewAvailabilityReason {
  switch (reason) {
    case 'git_missing':
      return 'git_unavailable';
    case 'not_a_repo':
      return 'not_git_repo';
    default:
      return reason;
  }
}

async function resolveLocationOrThrow(workspaceRoot: string): Promise<GitLocation> {
  const availability = await readWorkspaceStatus(workspaceRoot, STATUS_OPTIONS);
  if (!availability.available) {
    // 抛而不是返回空串：调用方（工具 / 路由）需要把「不是仓库」「git 没装」这类
    // 原因原样告诉用户；返回空 diff 会伪装成「这个文件没有改动」。
    throw new Error(availability.message);
  }
  return availability.location;
}

function toLegacyChange(
  entry: GitChangeEntry,
  count: { linesAdded?: number; linesDeleted?: number } | undefined,
): WorkspaceReviewChange {
  const change: WorkspaceReviewChange = { path: entry.path, status: deriveStatus(entry) };
  if (entry.oldPath !== undefined) {
    change.oldPath = entry.oldPath;
  }
  if (count?.linesAdded !== undefined) {
    change.linesAdded = count.linesAdded;
  }
  if (count?.linesDeleted !== undefined) {
    change.linesDeleted = count.linesDeleted;
  }
  return change;
}

/**
 * 双轴（索引 / 工作区）→ 单值状态的折叠规则。
 *
 * 顺序即优先级，且刻意与历史 `deriveStatus`（按字符 `includes`）保持一致，避免
 * 「同一个文件在旧面板与新面板里显示成两种状态」：
 *
 *  - 冲突优先（D-3）：`UU` / `AA` / `AU` / `DU` 等一律 `conflicted`，不再落成
 *    modified / added；
 *  - 重命名 / 复制 → `renamed`（历史把 `C` 也归进 renamed，保持）；
 *  - 未跟踪 → `added`（历史 `??` → added）；
 *  - 任一侧 `added` → `added`（`A ` / `AM` / `AD` 同此，历史 `includes('A')`）；
 *  - 任一侧 `deleted` → `deleted`（`M ` + 工作区删除 = `MD`，历史亦为 deleted）；
 *  - 其余（含 `MM` / `M ` / `T`）→ `modified`。
 */
function deriveStatus(entry: GitChangeEntry): WorkspaceReviewStatus {
  const sides: ReadonlyArray<GitChangeEntry['index']> = [entry.index, entry.worktree];
  if (entry.conflict !== undefined || sides.includes('conflicted')) return 'conflicted';
  if (sides.includes('renamed') || sides.includes('copied')) return 'renamed';
  if (entry.worktree === 'untracked') return 'added';
  if (sides.includes('added')) return 'added';
  if (sides.includes('deleted')) return 'deleted';
  return 'modified';
}

/**
 * 未暂存行数统计（`git diff --numstat -z`）。
 *
 * `-z` 同时解决两件事：路径不再被引号 / octal 转义（与 D-1 同源），以及含空格 /
 * 换行的文件名不会被切错行。rename 记录在 `-z` 下把 old/new 拆成两个 token，
 * 这里按「空路径 → 读后两个 token」处理，并以 **new** 作为键（与状态列表的
 * `path` 对齐）。
 *
 * 失败只告警：行数缺失不影响「有哪些改动」这个核心结论，不该让整个列表 500。
 */
async function readUnstagedLineCounts(
  location: GitLocation,
): Promise<Map<string, { linesAdded?: number; linesDeleted?: number }>> {
  const counts = new Map<string, { linesAdded?: number; linesDeleted?: number }>();
  let stdout: string;
  try {
    const result = await defaultGitRunner.run(['diff', '--numstat', '-z', '--no-color'], {
      cwd: location.workTree,
      timeoutMs: NUMSTAT_TIMEOUT_MS,
    });
    stdout = result.stdout;
  } catch (error) {
    logGatewayWarn('[workspace-review] numstat 读取失败，行数统计省略', {
      workTree: location.workTree,
      error: error instanceof Error ? error.message : String(error),
    });
    return counts;
  }

  const tokens = stdout.split('\0');
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === undefined || token.length === 0) continue;
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/u.exec(token);
    if (match === null) continue;

    let repoPath = match[3] ?? '';
    if (repoPath.length === 0) {
      // rename / copy：`<added>\t<deleted>\t\0<old>\0<new>`。
      index += 2;
      repoPath = tokens[index] ?? '';
    }
    if (repoPath.length === 0) continue;

    const workspacePath = toWorkspaceRelativePath(location, repoPath);
    // 工作区前缀之外（工作区是仓库子目录）不属于本次审阅范围，直接丢弃。
    if (workspacePath === null) continue;

    const entry: { linesAdded?: number; linesDeleted?: number } = {};
    const added = match[1];
    const deleted = match[2];
    if (added !== undefined && added !== '-') entry.linesAdded = Number.parseInt(added, 10);
    if (deleted !== undefined && deleted !== '-') entry.linesDeleted = Number.parseInt(deleted, 10);
    counts.set(workspacePath, entry);
  }
  return counts;
}
