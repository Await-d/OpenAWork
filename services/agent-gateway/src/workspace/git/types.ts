/**
 * 源代码管理（Git）执行层 — 共享契约
 * ────────────────────────────────────
 *
 * 本文件是 `workspace/git/*` 的唯一类型出口。设计约束：
 *
 *  1. **执行器与解析器分离**：`GitRunner` 只回答「跑一条 git 命令、拿到字节」，
 *     不理解 porcelain、不理解工作区。SSH 远端支持（P2）只需换一个 runner 实现，
 *     解析器、业务层、路由一行不改。
 *  2. **路径语义唯一**：`GitLocation` 是「工作区 ↔ 仓库」换算的唯一依据。
 *     `git status --porcelain` 输出的是**仓库根相对**路径，与工作区根不是同一个
 *     坐标系 —— 任何拿 `join(workspaceRoot, porcelainPath)` 的写法都是错的
 *     （见方案文档 D-2）。
 *  3. **错误必须可分类**：UI 有 10 个空态（`git_missing` / `not_a_repo` /
 *     `no_head` / …），因此错误码是契约的一部分，不允许调用方靠 stderr 文案猜。
 */

// ─── 执行器 ────────────────────────────────────────────────────────────────

export interface GitRunResult {
  readonly stdout: string;
  readonly stderr: string;
  /**
   * git 的退出码。执行器对**非 0 一律抛 `GitCommandError`**，因此 resolve 出来的
   * 结果恒为 0（失败细节看 `GitCommandError.exitCode`，被信号杀死时为 null）。
   * 保留该字段是为了与 `child_process` 的原始形状对齐，不表示此处会出现非 0。
   */
  readonly exitCode: number;
}

export interface GitRunOptions {
  /** 执行目录。必须是绝对路径；执行器负责校验。 */
  readonly cwd: string;
  /** 需要写入 stdin 的内容（如 `commit -F -` 的提交信息）。 */
  readonly stdin?: string;
  /** 墙上时钟上限；超时即 SIGTERM → SIGKILL，并抛 `timeout` 错误。 */
  readonly timeoutMs?: number;
  /** stdout 上限（字节）。超限截断并置 `truncated` 语义由调用方处理。 */
  readonly maxStdoutBytes?: number;
  /** stderr 上限（字节）。超限只保留尾部，避免把大段 hook 日志塞进错误体。 */
  readonly maxStderrBytes?: number;
  /** 额外环境变量（会与安全基线合并，基线优先，不允许被覆盖）。 */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface GitRunner {
  run(argv: readonly string[], options: GitRunOptions): Promise<GitRunResult>;
}

// ─── 错误 ──────────────────────────────────────────────────────────────────

/**
 * 可直接映射到 UI 空态的 10 个原因 + 2 个执行层原因。
 *
 * `timeout` 与 `unknown` 不属于产品状态，但必须可区分：前者要提示「命令超时」，
 * 后者要带 stderr 原文上报，二者都不该被塞进 `repo_corrupt`。
 */
export type GitErrorCode =
  | 'git_missing'
  | 'not_a_repo'
  | 'no_head'
  | 'repo_corrupt'
  | 'index_locked'
  | 'ssh_unsupported'
  | 'too_large'
  | 'hook_failed'
  | 'auth_required'
  | 'unsupported_git_version'
  | 'branch_exists'
  | 'timeout'
  | 'unknown';

export interface GitCommandErrorInit {
  readonly code: GitErrorCode;
  readonly argv: readonly string[];
  /** 未能拿到退出码（spawn 失败 / 超时被杀）时为 null。 */
  readonly exitCode: number | null;
  readonly stderr?: string;
  readonly originalError?: unknown;
}

/**
 * 执行层唯一错误类型。`message` 面向日志（含 argv 与 stderr 摘要），
 * `code` 面向 UI，二者不得互相替代。
 */
export class GitCommandError extends Error {
  readonly code: GitErrorCode;
  readonly argv: readonly string[];
  readonly exitCode: number | null;
  readonly stderr: string;
  readonly originalError: unknown;

  constructor(message: string, init: GitCommandErrorInit) {
    super(message);
    this.name = 'GitCommandError';
    this.code = init.code;
    this.argv = init.argv;
    this.exitCode = init.exitCode;
    this.stderr = init.stderr ?? '';
    this.originalError = init.originalError;
  }
}

export function isGitCommandError(error: unknown): error is GitCommandError {
  return error instanceof GitCommandError;
}

// ─── 仓库定位 ──────────────────────────────────────────────────────────────

export interface GitLocation {
  /** `git rev-parse --show-toplevel` 的绝对路径。 */
  readonly workTree: string;
  /** `git rev-parse --absolute-git-dir`；子模块 / worktree 场景与 workTree 不同。 */
  readonly gitDir: string;
  /**
   * 工作区根相对 `workTree` 的前缀，**无尾斜杠**，工作区就是仓库根时为空串。
   * 例：`workTree=/repo`、工作区 `/repo/packages/app` → `prefix='packages/app'`。
   */
  readonly prefix: string;
}

// ─── 状态模型 ──────────────────────────────────────────────────────────────

/**
 * 文件级状态。合并了 porcelain v1 的字母语义与 v2 的双轴语义：
 * `index` / `worktree` 各自取自 v2 的 X / Y 列，因此 `MM` 这类「已暂存 + 又有
 * 未暂存改动」可以被如实表达（v1 的 4 值 union 做不到）。
 */
export type GitFileStatus =
  | 'added'
  | 'modified'
  | 'deleted'
  | 'renamed'
  | 'copied'
  | 'typechanged'
  | 'untracked'
  | 'ignored'
  | 'conflicted'
  | 'submodule';

/** porcelain v2 `u` 记录的冲突种类（XY 对）。 */
export type GitConflictKind =
  | 'both_modified'
  | 'both_added'
  | 'both_deleted'
  | 'deleted_by_us'
  | 'deleted_by_them'
  | 'added_by_us'
  | 'added_by_them';

export interface GitSubmoduleState {
  readonly commitChanged: boolean;
  readonly modified: boolean;
  readonly untracked: boolean;
}

export interface GitChangeEntry {
  /**
   * **工作区相对**路径（已按 `GitLocation.prefix` 归一、不含 C 风格引号）。
   * 解析器只产出仓库根相对路径，归一由 `repo.ts` 的换算函数完成 ——
   * 两者不得混用，否则子目录工作区会指向仓库其他位置。
   */
  readonly path: string;
  /** rename / copy 的来源路径（同样是工作区相对）。 */
  readonly oldPath?: string;
  /** v2 的 X 列；无暂存侧信息时为 null。 */
  readonly index: GitFileStatus | null;
  /** v2 的 Y 列；无工作区侧信息时为 null。 */
  readonly worktree: GitFileStatus | null;
  readonly conflict?: GitConflictKind;
  readonly submodule?: GitSubmoduleState;
  readonly additions?: number;
  readonly deletions?: number;
  readonly binary?: boolean;
}

export interface GitBranchState {
  /** 分离 HEAD 时为 null。 */
  readonly head: string | null;
  /** 空仓库（尚无 commit）时为 null。 */
  readonly oid: string | null;
  readonly upstream?: string;
  readonly ahead?: number;
  readonly behind?: number;
}

export interface GitStatusSnapshot {
  readonly branch: GitBranchState;
  readonly entries: readonly GitChangeEntry[];
  /** 未跟踪条目被上限截断时为 true（UI 需提示「已截断」）。 */
  readonly truncated?: boolean;
}
