/**
 * 源代码管理（Git）— 状态读取门面
 * ────────────────────────────────
 *
 * 本文件把三个纯职责拼成路由 / agent 工具唯一需要调用的入口：
 *
 *   `executor.ts`（跑一条 git、拿到字节）
 *        ↓
 *   `repo.ts`（工作区 ↔ 仓库坐标换算、仓库定位）
 *        ↓
 *   `status.ts`（porcelain v2 `-z` → 仓库根相对的 `GitRawStatus`）
 *        ↓
 *   **`service.ts`（本文件）**：一次 `status` 调用 + 换算成工作区相对快照 + 把
 *   **预期内**的失败翻译成 `GitStatusAvailability`
 *
 * 存在理由：`status.ts` 是纯解析器（只认字符串），`repo.ts` 只做坐标换算，两者都没
 * 回答「这个工作区现在能不能看改动、不能看是为什么」。旧实现（`workspace-review.ts`）
 * 遇到「不是仓库 / git 没装 / 空仓库」一律 `throw`，路由层只能落 500，UI 拿不到可
 * 行动的建议 —— 于是用户看到「服务器错误」，而不是「在该目录执行 `git init`」。
 *
 * 两条契约：
 *
 *  1. **预期内状态返回结论，不抛异常**：`GitStatusAvailability` 与既有的
 *     `WorkspaceReviewAvailability` 同构（UI 依 `available` 出空态、依 `reason`
 *     决定提示文案）。只有 `git_missing` / `not_a_repo` / `timeout` /
 *     `unsupported_git_version` 这四类**用户可自行处理**的状态会落成
 *     `available: false`。
 *  2. **真故障必须原样抛出**：`index_locked` / `hook_failed` / `repo_corrupt` /
 *     `auth_required` / `unknown` 等不是「空态」，把它们伪装成「当前目录不是仓库」
 *     会让用户去 `git init` 一个本来正常的仓库，真正的原因（锁没释放、对象损坏）
 *     则被永久埋掉。因此除上述四类外的 `GitCommandError.code` 一律 rethrow。
 *
 * 还有一条刻意决定，见 {@link readWorkspaceStatus} 的 `no_head` 说明：**空仓库是
 * 可用状态**，`branch.oid === null` 但要能列出已暂存 / 未跟踪文件（缺陷 D-6）。
 */

import { defaultGitRunner } from './executor.js';
import { locateGitRepo, toWorkspaceRelativePath } from './repo.js';
import { parsePorcelainV2Z } from './status.js';
import type { GitRawStatus } from './status.js';
import { GitCommandError, isGitCommandError } from './types.js';
import type {
  GitBranchState,
  GitChangeEntry,
  GitErrorCode,
  GitLocation,
  GitRunner,
  GitStatusSnapshot,
} from './types.js';

// ─── 公开契约 ──────────────────────────────────────────────────────────────

/**
 * 与既有 `WorkspaceReviewAvailability` 同构的可用性结论（UI 依此出空态）。
 *
 * `available: true` 时同时给出 `location`（坐标换算依据，路由后续做写操作要复用，
 * 避免再 spawn 一次 `rev-parse` 得到可能已变化的仓库根）与 `status`（工作区相对快照）。
 */
export type GitStatusAvailability =
  | {
      readonly available: true;
      readonly location: GitLocation;
      readonly status: GitStatusSnapshot;
    }
  | {
      readonly available: false;
      readonly reason:
        'git_missing' | 'not_a_repo' | 'no_head' | 'timeout' | 'unsupported_git_version';
      readonly message: string; // 中文、可执行（告诉用户下一步做什么）
    };

/**
 * 不可用原因（从公开联合类型推导，避免字面量列表在两处各自漂移）。
 *
 * 用 `Extract` 而不是再抄一遍联合：漏改一处时编译器会直接报错，而不是让
 * {@link UNAVAILABLE_MESSAGE} 静默少一条文案。
 */
type GitStatusUnavailableReason = Extract<GitStatusAvailability, { available: false }>['reason'];

export interface ReadWorkspaceStatusOptions {
  /** 未跟踪文件展开模式，默认 `'normal'`（`all` 在 node_modules 未忽略时可吐出上万条）。 */
  readonly untrackedFiles?: 'no' | 'normal' | 'all';
  /** 条目上限，默认 5000；超限时 status.truncated = true。 */
  readonly maxEntries?: number;
}

// ─── 常量 ──────────────────────────────────────────────────────────────────

/** 条目默认上限：未跟踪文件可能上万条，5000 条之后对 UI 已无意义。 */
const DEFAULT_MAX_ENTRIES = 5000;

/**
 * `status` 的固定前半段参数。
 *
 * `--porcelain=v2 -z` 是硬要求（见 `status.ts` 文件头：v1 无法表达冲突与双轴状态，
 * 且带引号 / 换行即切错行）；`--branch` 提供 oid / head / upstream / ahead-behind。
 */
const STATUS_BASE_ARGV: readonly string[] = ['status', '--porcelain=v2', '-z', '--branch'];

/**
 * 执行层错误码 → 可用性原因的**唯一**映射表。
 *
 * 只收录「用户自己能处理」的四类；不在表里的错误码（`index_locked` / `hook_failed` /
 * `repo_corrupt` / `auth_required` / `ssh_unsupported` / `too_large` / `unknown`）
 * 是真实故障，调用方拿到异常才能记日志 / 上报，不能被伪装成空态。
 *
 * `no_head` 刻意**不在**表里：空仓库是可用状态（见 {@link readWorkspaceStatus}）。
 */
const UNAVAILABLE_BY_ERROR_CODE: Readonly<
  Partial<Record<GitErrorCode, GitStatusUnavailableReason>>
> = {
  git_missing: 'git_missing',
  not_a_repo: 'not_a_repo',
  timeout: 'timeout',
  unsupported_git_version: 'unsupported_git_version',
};

/**
 * 不可用原因对应的用户提示文案。
 *
 * 每条都必须回答「我下一步该做什么」，而不是只描述现象：`not_a_repo` 给 `git init`
 * 或换工作区；`git_missing` 让装 git；`timeout` 说明可以稍后重试；版本过低则升级。
 */
const UNAVAILABLE_MESSAGE: Readonly<Record<GitStatusUnavailableReason, string>> = {
  git_missing: '服务器上找不到 git 可执行文件，请安装 git 后重试。',
  not_a_repo: '当前工作区不是 Git 仓库；在该目录执行 `git init` 或切换到一个已有仓库的工作区。',
  no_head: '仓库还没有任何提交（HEAD 不存在）；先完成一次提交，改动列表才有可比较的基线。',
  timeout: '读取仓库状态超时（仓库过大或磁盘繁忙），请稍后重试。',
  unsupported_git_version: 'git 版本过低（需要 2.23 及以上），请升级 git。',
};

// ─── 内部：参数归一 ────────────────────────────────────────────────────────

/** 组装 `status` 的完整 argv（单选一次调用，见 {@link readWorkspaceStatus}）。 */
function buildStatusArgv(untrackedFiles: 'no' | 'normal' | 'all'): readonly string[] {
  return [...STATUS_BASE_ARGV, `--untracked-files=${untrackedFiles}`];
}

/**
 * 归一 `maxEntries`。
 *
 * 非有限值 / 缺省一律回到 5000（路由层拿到的 JSON 数字可能是 `NaN`）；负值夹到 0
 * —— 传 0 的语义是「只要分支信息、不要条目」，解析器会把 truncated 如实置 true。
 */
function resolveMaxEntries(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) {
    return DEFAULT_MAX_ENTRIES;
  }
  return Math.max(0, Math.trunc(value));
}

// ─── 读状态 ────────────────────────────────────────────────────────────────

/**
 * 读取 `workspaceRoot` 的 Git 状态，返回**可用性结论**。
 *
 * 流程（顺序固定，只 spawn 两次 git）：
 *
 *  1. `locateGitRepo`：一次 `rev-parse` 拿到 workTree / prefix / gitDir。它已经把
 *     `not_a_repo` 分好类，这里不重复判断，也不再自己拼前缀。
 *  2. 一次 `status --porcelain=v2 -z --branch --untracked-files=<mode>`，**cwd 就是
 *     工作区**（子目录工作区下 git 输出仍是仓库根相对路径，换算交给 `repo.ts`）。
 *  3. `toWorkspaceSnapshot` 把条目换成工作区相对路径，前缀外条目丢弃。
 *
 * 为什么定位放在 status 之前而不是并行：entries 的换算依赖 `location`，而
 * `location` 必须与「同一次 status」出自同一个仓库状态。两次 spawn 之间仓库可能被
 * 操作（checkout / git init），并行只省几毫秒，却会让路径换算基于过期的前缀。
 *
 * ### 关于 `no_head`
 *
 * **空仓库（`git init` 后还没有 commit）是可用状态，不是错误**（缺陷 D-6）：
 * `git status` 在无 HEAD 时照样列出已暂存 / 未跟踪文件，`# branch.oid` 输出
 * `(initial)`（由解析器落成 `null`）。因此这里**不会**主动产出 `reason: 'no_head'`
 * —— 空仓库返回 `available: true` 且 `branch.oid === null`，UI 据 `oid` 决定是否
 * 显示「还没有任何提交」，改动列表照常展示。
 *
 * `no_head` 仍保留在 `GitStatusAvailability` 的联合里：一是与 UI 的 10 个空态 /
 * `WorkspaceReviewAvailability` 保持同构，二是留给后续 `diff.ts` 这类**确实需要
 * 基线 commit** 的调用点（那时 `oid === null` 才是「没法比」）。本函数既然能列出
 * 改动，就没有理由把用户挡在空态外面。
 *
 * @throws GitCommandError 仅当失败不在这四类可映射原因内（`index_locked` /
 * `hook_failed` / `repo_corrupt` / …）—— 那是真故障，必须让调用方看见。
 */
export async function readWorkspaceStatus(
  workspaceRoot: string,
  options: ReadWorkspaceStatusOptions = {},
  deps: { runner?: GitRunner } = {},
): Promise<GitStatusAvailability> {
  const runner = deps.runner ?? defaultGitRunner;
  const argv = buildStatusArgv(options.untrackedFiles ?? 'normal');
  const maxEntries = resolveMaxEntries(options.maxEntries);

  try {
    const location = await locateGitRepo(runner, workspaceRoot);
    const result = await runner.run(argv, { cwd: workspaceRoot });

    if (result.exitCode !== 0) {
      // 执行器契约是「非 0 一律 reject」，resolve 出非 0 说明 runner 实现违约。
      // 与 `repo.ts` 同样处理：显式抛错，绝不拿可能残缺的 stdout 去解析。
      throw new GitCommandError(
        `git status 退出码非 0（${String(result.exitCode)}），执行器未按契约抛出错误：${result.stderr.trim()}`,
        { argv, code: 'unknown', exitCode: result.exitCode, stderr: result.stderr },
      );
    }

    const raw = parsePorcelainV2Z(result.stdout, { maxEntries });
    return { available: true, location, status: toWorkspaceSnapshot(location, raw) };
  } catch (error) {
    const reason = isGitCommandError(error) ? UNAVAILABLE_BY_ERROR_CODE[error.code] : undefined;
    if (reason === undefined) {
      throw error;
    }
    return { available: false, reason, message: UNAVAILABLE_MESSAGE[reason] };
  }
}

// ─── 快照换算 ──────────────────────────────────────────────────────────────

/**
 * 把仓库相对路径的原始解析结果映射为**工作区相对**快照。
 *
 * 这是一个纯函数（可单测、路由层也能拿 fixture 复用）：
 *
 *  - 每条 `repoPath` 过 {@link toWorkspaceRelativePath}，返回 `null`（前缀外 / `..`
 *    逃逸 / 绝对路径）**整条丢弃** —— 宁可不显示，也不能指向仓库邻居的文件（D-2）。
 *  - `repoOriginalPath`（rename / copy 的来源）走同一换算，落在前缀外时只丢
 *    `oldPath`、条目本身保留（改名「从仓库外面改进来」是合法形态）。
 *  - `index` / `worktree` / `conflict` / `submodule` 原样保留：解析器已经把它们分好
 *    轴，这一层不得再解释一遍（否则 `UU` 的 `both_modified` 会被抹平）。
 *  - `truncated` 只表示**解析器**的条目上限（`maxEntries`）触发；被前缀过滤掉的
 *    条目不置位 —— 它们不是「被截断隐藏」，而是本来就不属于这个工作区。
 *
 * `additions` / `deletions` / `binary` 不在这里产生：行数统计属于 `diff.ts`。
 */
export function toWorkspaceSnapshot(
  location: GitLocation,
  raw: { branch: GitBranchState; entries: GitRawStatus['entries']; truncated?: boolean },
): GitStatusSnapshot {
  const entries: GitChangeEntry[] = [];

  for (const rawEntry of raw.entries) {
    const path = toWorkspaceRelativePath(location, rawEntry.repoPath);
    if (path === null) {
      continue;
    }

    const oldPath =
      rawEntry.repoOriginalPath === undefined
        ? null
        : toWorkspaceRelativePath(location, rawEntry.repoOriginalPath);

    const entry: GitChangeEntry = {
      path,
      index: rawEntry.index,
      worktree: rawEntry.worktree,
      // 可选字段用条件展开：直接写 `oldPath: undefined` 会让 `Object.keys` /
      // 序列化多出一个值为 undefined 的键，与「没有这个字段」不是一回事。
      ...(oldPath === null ? {} : { oldPath }),
      ...(rawEntry.conflict === undefined ? {} : { conflict: rawEntry.conflict }),
      ...(rawEntry.submodule === undefined ? {} : { submodule: rawEntry.submodule }),
    };
    entries.push(entry);
  }

  if (raw.truncated === true) {
    return { branch: raw.branch, entries, truncated: true };
  }
  return { branch: raw.branch, entries };
}
