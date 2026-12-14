/**
 * 源代码管理（Git）网关客户端：`/workspace/git/*`
 * ────────────────────────────────────────────────
 *
 * 契约来源：网关 `services/agent-gateway/src/workspace/git/*` 的路由层。本模块只做三
 * 件事——拼请求、把失败收敛成 `HttpError`、把响应体**校验后**归一成视图类型。业务判断
 * （按钮能不能点、空态怎么显示、乐观更新怎么回滚）一律留给面板。
 *
 * 两条硬性约定：
 *
 *  1. **`token` 只作参数，不做字段**。每个方法都把它当第一个入参，客户端实例本身不
 *     持有任何凭据——同一个 `GitClient` 可以被不同账号的请求复用、可以安全地长期持有。
 *  2. **不写「无校验强转」**。`/workspace/git/status` 是这一层最容易被上游漂移影响的
 *     响应：`entries` 一旦不是数组，调用方的 `entries.map(...)` 就会把整页打进错误边界
 *     （`261103-workflows模板响应健壮性修复` 正是这种事故）。因此归一函数逐字段收窄，
 *     契约不符时抛带中文文案的 `HttpError`，并把「预期形状」写清楚。
 *
 * `available: false` 是**产品状态**（未安装 git / 不是仓库 / 无 HEAD / …），不是错误：
 * 它按原样返回，由调用方渲染空态，绝不抛异常。
 */

import {
  authHeader,
  extractJsonErrorMessage,
  HttpError,
  isGenericFetchErrorMessage,
  jsonAuthHeaders,
  readJsonErrorData,
  type JsonErrorData,
  withQuery,
  fetchWithTimeout,
} from '../gateway/http.js';

// ─── 视图类型 ──────────────────────────────────────────────────────────────

/** 单侧（暂存区 / 工作区）文件状态，取值来自 `git status --porcelain=v2` 的字母语义。 */
export type GitFileStatusView =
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

/** 冲突种类（porcelain v2 `u` 记录的 XY 对）。 */
export type GitConflictKindView =
  | 'both_modified'
  | 'both_added'
  | 'both_deleted'
  | 'deleted_by_us'
  | 'deleted_by_them'
  | 'added_by_us'
  | 'added_by_them';

/** 子模块状态：三个维度互相独立，不能压成一个布尔。 */
export interface GitSubmoduleStateView {
  commitChanged: boolean;
  modified: boolean;
  untracked: boolean;
}

/**
 * 单条变更。
 *
 * `path` 是**工作区相对**路径（网关已按 `repo.prefix` 归一）：面板永远把它拼在
 * 工作区根之后使用，不要自己再拼一次仓库根。
 */
export interface GitChangeEntryView {
  path: string;
  /** rename / copy 的来源路径（同样是工作区相对）。 */
  oldPath?: string;
  /** 暂存区侧状态；无暂存侧信息时为 `null`（注意是 `null`，不是 `undefined`）。 */
  index: GitFileStatusView | null;
  /** 工作区侧状态；无工作区侧信息时为 `null`。 */
  worktree: GitFileStatusView | null;
  conflict?: GitConflictKindView;
  submodule?: GitSubmoduleStateView;
  additions?: number;
  deletions?: number;
  /** 无文本 diff 可展示（二进制 / 仅模式变更）。 */
  binary?: boolean;
}

/** 当前分支状态；分离 HEAD 时 `head` 为 `null`，空仓库时 `oid` 为 `null`。 */
export interface GitBranchView {
  head: string | null;
  oid: string | null;
  upstream?: string;
  ahead?: number;
  behind?: number;
}

/** 仓库定位信息（子模块 / worktree 场景下 `gitDir` 与 `workTree` 不同）。 */
export interface GitRepoView {
  workTree: string;
  gitDir: string;
  /** 工作区根相对仓库根的前缀，无尾斜杠；工作区就是仓库根时为空串。 */
  prefix: string;
}

export interface GitStatusAvailable {
  available: true;
  repo: GitRepoView;
  branch: GitBranchView;
  /** 恒为数组（归一保证）：调用方可以直接 `map` / `length`，无需判空。 */
  entries: GitChangeEntryView[];
  /** 变更列表版本号，面板可据此判断「是否真的变了」。 */
  etag: string;
  /** 未跟踪条目被网关上限截断。 */
  truncated?: boolean;
}

export interface GitStatusUnavailable {
  available: false;
  /** 网关 `GitErrorCode` 的字符串形式（`git_missing` / `not_a_repo` / …）。 */
  reason: string;
  /** 可直接展示的中文原因。 */
  message: string;
}

export type GitStatusView = GitStatusAvailable | GitStatusUnavailable;

/** 单文件 diff。`patch` 恒为字符串（可能为空串），可直接交给渲染器。 */
export interface GitDiffView {
  path: string;
  scope: string;
  patch: string;
  truncated?: boolean;
  binary?: boolean;
}

/** diff 分段：索引 / 起止行号均已归一为数字。 */
export interface GitHunkView {
  index: number;
  header: string;
  addedLines: number;
  removedLines: number;
  newStart: number;
  newLines: number;
}

export interface GitCommitResultView {
  ok: true;
  commitHash: string;
  /** 分离 HEAD 提交时为 `null`。 */
  branch: string | null;
  /** 网关生成的一行摘要，可直接进 toast。 */
  summary: string;
  /** 提交后的最新状态：面板据此刷新列表，省掉一次额外的 status 往返。 */
  status: GitStatusView;
}

/**
 * 丢弃改动时下发的撤销凭据（默认 60s 内有效，一次性）。
 *
 * 网关在丢弃前用影子仓库拍了快照；token 就是那份快照的取用凭据。
 */
export interface GitDiscardUndoView {
  token: string;
  /** 过期时刻（ISO 8601，网关时钟）。前端据此倒计时，不自己算 60s。 */
  expiresAt: string;
}

/**
 * POST /workspace/git/discard 的结果。
 *
 * undo 为 null 表示网关这次**没能**拍到快照（影子仓库不可用）：丢弃本身已经
 * 成功，只是没有撤销入口 —— 调用方据此决定要不要渲染「撤销」按钮，而不是当成失败。
 */
export interface GitDiscardResultView {
  status: GitStatusView;
  undo: GitDiscardUndoView | null;
}

/** 一个本地分支。`ahead` / `behind` 缺省表示「不知道」，不是 0。 */
export interface GitBranchEntryView {
  name: string;
  commit: string;
  current: boolean;
  upstream?: string;
  ahead?: number;
  behind?: number;
  /** 上游分支已被删除（`upstream:track` 为 `gone`）。 */
  upstreamGone?: boolean;
}

export interface GitBranchListView {
  branches: GitBranchEntryView[];
  /** 当前分支名；分离 HEAD 时为 `null`。 */
  current: string | null;
  truncated: boolean;
}

export interface GitSwitchResultView {
  branch: string;
  previous: string | null;
  /** 切换后的最新状态（与写操作同源，省一次 status 往返）。 */
  status: GitStatusView;
}

/** 一条提交记录。 */
export interface GitCommitEntryView {
  hash: string;
  shortHash: string;
  subject: string;
  authorName: string;
  authorEmail: string;
  /** ISO 8601，带时区。 */
  authorDate: string;
  parents: string[];
  /** 引用装饰，如 `HEAD -> main` / `origin/main` / `tag: v1`。 */
  refs: string[];
}

export interface GitCommitFileView {
  /** 工作区相对路径。 */
  path: string;
  /** rename / copy 的来源路径。 */
  oldPath?: string;
  status: GitFileStatusView;
}

export interface GitCommitFilesView {
  /**
   * 比较这个提交时该用的左端 ref（第一个父提交；root commit 时是空树对象）。
   *
   * 调用方拿它直接当 `fromRef` 即可 —— 不必自己判断「有没有父」，
   * 也不必知道 `<hash>^` 在 root commit 上会失败。
   */
  diffBase: string;
  ref: string;
  files: GitCommitFileView[];
  /** 文件数超过上限被截断。 */
  truncated: boolean;
}

export interface GitLogPageView {
  commits: GitCommitEntryView[];
  /** 下一页游标；`null` 表示到底了。 */
  nextCursor: string | null;
}

/** 一行 blame。`uncommitted` 为真表示该行还没提交（hash 全零）。 */
export interface GitBlameLineView {
  line: number;
  commit: string;
  shortCommit: string;
  authorName: string;
  authorDate: string;
  content: string;
  uncommitted: boolean;
}

export interface GitBlameResultView {
  lines: GitBlameLineView[];
  /** 请求区间超出文件末尾（git 静默收敛，这里如实标记）。 */
  clamped: boolean;
}

/** 仓库当前处于哪种多步操作中；`none` 表示干净。 */
export type GitOperationView = 'merge' | 'rebase' | 'cherry-pick' | 'revert' | 'none';

/**
 * 冲突文件的两个可选侧。**不用 ours / theirs**：git 的这两个词在 rebase 时方向反转，
 * 暴露到前端等于把「猜错不报错」的风险交给每个调用方（详见网关 conflict.ts）。
 */
export type GitConflictSideView = 'current' | 'incoming';

export interface GitConflictFileView {
  /** 工作区相对路径。 */
  path: string;
  /** 该侧有内容即非 null；为 null 表示那一侧删除了这个文件。 */
  hasCurrent: boolean;
  hasIncoming: boolean;
}

export interface GitConflictStateView {
  operation: GitOperationView;
  /** 恒为数组（归一保证）。 */
  files: GitConflictFileView[];
}

export interface GitRemoteView {
  name: string;
  url: string;
}

export interface GitRemoteListView {
  /** 恒为数组（归一保证）。空数组 = 仓库没有配置远端。 */
  remotes: GitRemoteView[];
}

export interface GitFetchResultView {
  /** 实际拉取的远端名。 */
  remote: string;
  /** `git fetch` 的 stderr 摘要；成功时也可能非空（进度与 ref 更新都写 stderr）。 */
  detail: string;
  status: GitStatusView;
}

export interface GitIgnoreResultView {
  /** 真正新增并已验证生效的规则。 */
  added: string[];
  /** 已在 `.gitignore` 里、未重复写入的规则。 */
  skipped: string[];
  /**
   * 写入后 `git check-ignore` 仍不认的规则。
   *
   * 非空时界面必须明确提示 —— 这些是「看起来加进去了、实际没生效」的规则，
   * 静默忽略会让用户以为功能坏了。
   */
  ineffective: string[];
  status: GitStatusView;
}

export interface GitAbortResultView {
  /** 实际被中止的操作；干净仓库上是 `none`（幂等，不报错）。 */
  operation: GitOperationView;
  status: GitStatusView;
}

export interface GitPreflightView {
  hasUserName: boolean;
  hasUserEmail: boolean;
  gpgSignEnabled: boolean;
  headExists: boolean;
  /** 网关未能解析版本号时为 `null`。 */
  gitVersion: { major: number; minor: number; patch: number } | null;
}

/** `/workspace/git/diff` 与 `/workspace/git/hunks` 接受的 scope 取值。 */
export type GitDiffScopeView =
  'worktree-vs-index' | 'index-vs-head' | 'worktree-vs-head' | 'ref-vs-ref';

/**
 * 未显式指定 scope 时的默认值：工作区 vs HEAD。
 *
 * 这是评审面板最常用的口径——「这个文件相对上一次提交到底改了什么」。显式下发而不是
 * 让网关自己兜底，是为了让请求结果不依赖服务端默认值的版本。
 */
export const DEFAULT_GIT_DIFF_SCOPE: GitDiffScopeView = 'worktree-vs-head';

// ─── 客户端接口 ────────────────────────────────────────────────────────────

export interface GitClient {
  /** GET `/workspace/git/status?path=`，读取仓库状态；非仓库场景返回 `available: false`。 */
  status(token: string, path: string, options?: { signal?: AbortSignal }): Promise<GitStatusView>;
  /**
   * GET `/workspace/git/diff?path=&filePath=&scope=&fromRef=&toRef=`，读取单文件 diff。
   *
   * `scope` 缺省为 {@link DEFAULT_GIT_DIFF_SCOPE}；`fromRef` / `toRef` 仅在 `ref-vs-ref`
   * 口径下有意义，未传则不下发该参数。
   */
  diff(
    token: string,
    path: string,
    filePath: string,
    scope?: string,
    options?: { signal?: AbortSignal; fromRef?: string; toRef?: string },
  ): Promise<GitDiffView>;
  /** POST `/workspace/git/stage`，暂存指定文件，返回操作后的最新状态。 */
  stage(token: string, path: string, filePaths: readonly string[]): Promise<GitStatusView>;
  /** POST `/workspace/git/unstage`，取消暂存，返回操作后的最新状态。 */
  unstage(token: string, path: string, filePaths: readonly string[]): Promise<GitStatusView>;
  /**
   * POST /workspace/git/discard，丢弃工作区改动。
   *
   * 网关会在丢弃前拍快照，并在响应里下发 undo（默认 60s 内可撤销）；
   * 快照不可用时 undo 为 null。调用方仍需二次确认 —— 撤销是补救，不是免确认。
   */
  discard(token: string, path: string, filePaths: readonly string[]): Promise<GitDiscardResultView>;
  /** POST /workspace/git/discard/undo，用丢弃时下发的凭据恢复文件（一次性）。 */
  undoDiscard(token: string, path: string, undoToken: string): Promise<GitStatusView>;
  /** POST `/workspace/git/commit`，创建提交（`allowEmpty` / `amend` 按需开启）。 */
  commit(
    token: string,
    path: string,
    input: { message: string; amend?: boolean; allowEmpty?: boolean },
  ): Promise<GitCommitResultView>;
  /** POST `/workspace/git/hunks`，把单文件 diff 切成可逐块暂存的 hunk 列表。 */
  hunks(
    token: string,
    path: string,
    filePath: string,
    scope?: string,
  ): Promise<{ hunks: GitHunkView[]; patch: string }>;
  /** POST `/workspace/git/hunks/stage`，按 hunk 下标暂存。 */
  stageHunks(
    token: string,
    path: string,
    filePath: string,
    hunkIndexes: readonly number[],
  ): Promise<GitStatusView>;
  /** POST `/workspace/git/hunks/unstage`，按 hunk 下标取消暂存。 */
  unstageHunks(
    token: string,
    path: string,
    filePath: string,
    hunkIndexes: readonly number[],
  ): Promise<GitStatusView>;
  /** GET `/workspace/git/preflight?path=`，检查提交前置条件（user.name / user.email / HEAD）。 */
  preflight(
    token: string,
    path: string,
    options?: { signal?: AbortSignal },
  ): Promise<GitPreflightView>;
  /** GET `/workspace/git/branches?path=`，列举本地分支。 */
  branches(
    token: string,
    path: string,
    options?: { signal?: AbortSignal },
  ): Promise<GitBranchListView>;
  /** POST `/workspace/git/branches/switch`，切到已存在的分支（不创建）。 */
  switchBranch(token: string, path: string, branch: string): Promise<GitSwitchResultView>;
  /** POST `/workspace/git/branches/create`，从当前 HEAD 建分支并切过去。 */
  createBranch(token: string, path: string, branch: string): Promise<GitSwitchResultView>;
  /** GET `/workspace/git/log`，分页提交历史；`filePath` 可选（单文件历史）。 */
  log(
    token: string,
    path: string,
    options?: {
      signal?: AbortSignal;
      cursor?: string;
      filePath?: string;
      limit?: number;
    },
  ): Promise<GitLogPageView>;
  /** GET `/workspace/git/conflict?path=`，冲突上下文（操作类型 + 冲突文件）。 */
  conflict(
    token: string,
    path: string,
    options?: { signal?: AbortSignal },
  ): Promise<GitConflictStateView>;
  /** POST `/workspace/git/conflict/resolve`，按选定的一侧解决单个冲突文件。 */
  resolveConflict(
    token: string,
    path: string,
    filePath: string,
    side: GitConflictSideView,
  ): Promise<GitStatusView>;
  /** POST `/workspace/git/conflict/abort`，中止进行中的多步操作（幂等）。 */
  abortConflict(token: string, path: string): Promise<GitAbortResultView>;
  /** GET `/workspace/git/remotes?path=`，仓库配置的远端。 */
  remotes(
    token: string,
    path: string,
    options?: { signal?: AbortSignal },
  ): Promise<GitRemoteListView>;
  /** POST `/workspace/git/fetch`，从远端拉取更新（只动远端跟踪引用）。 */
  fetchRemote(token: string, path: string, remote?: string): Promise<GitFetchResultView>;
  /** GET `/workspace/git/commit/files?path=&ref=`，一个提交改动的文件清单。 */
  commitFiles(
    token: string,
    path: string,
    ref: string,
    options?: { signal?: AbortSignal },
  ): Promise<GitCommitFilesView>;
  /** POST `/workspace/git/ignore`，把文件加入工作区根的 `.gitignore`。 */
  ignore(token: string, path: string, filePaths: readonly string[]): Promise<GitIgnoreResultView>;
  /** GET `/workspace/git/blame`，可见区间的行级归属（1 基行号，闭区间）。 */
  blame(
    token: string,
    path: string,
    filePath: string,
    startLine: number,
    endLine: number,
    options?: { signal?: AbortSignal },
  ): Promise<GitBlameResultView>;
}

// ─── 底层工具：仅用于「校验未知负载」，绝不用于绕过校验 ────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

/** 读可选的非空字符串；空串与缺字段同样视为「没有」（避免把 `''` 当有效上游分支）。 */
function readOptionalString(source: Record<string, unknown>, key: string): string | undefined {
  const value = source[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function readOptionalNumber(source: Record<string, unknown>, key: string): number | undefined {
  const value = source[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

const GIT_FILE_STATUS_VIEWS: ReadonlySet<string> = new Set<GitFileStatusView>([
  'added',
  'modified',
  'deleted',
  'renamed',
  'copied',
  'typechanged',
  'untracked',
  'ignored',
  'conflicted',
  'submodule',
]);

/**
 * 状态字面量校验。
 *
 * 未知取值归为 `null` 而不是抛错：枚举**新增**成员属于向前兼容（老客户端遇到新状态
 * 只丢一个徽标），而整页报错会把「网关升级」变成「面板不可用」。
 */
function isGitFileStatusView(value: unknown): value is GitFileStatusView {
  return typeof value === 'string' && GIT_FILE_STATUS_VIEWS.has(value);
}

const GIT_CONFLICT_KIND_VIEWS: ReadonlySet<string> = new Set<GitConflictKindView>([
  'both_modified',
  'both_added',
  'both_deleted',
  'deleted_by_us',
  'deleted_by_them',
  'added_by_us',
  'added_by_them',
]);

function isGitConflictKindView(value: unknown): value is GitConflictKindView {
  return typeof value === 'string' && GIT_CONFLICT_KIND_VIEWS.has(value);
}

// ─── 错误 ──────────────────────────────────────────────────────────────────

/**
 * 响应体契约不符。
 *
 * `status` 保留原 HTTP 状态码（通常 200）：排查时能立刻定位到「哪一次请求返回了坏
 * 数据」，而对用户可见的信息全在 `message` 里。
 */
function gitShapeError(message: string, httpStatus: number): HttpError {
  return new HttpError(`Git 网关响应格式异常：${message}`, httpStatus);
}

function buildGitErrorMessage(
  actionLabel: string,
  status: number,
  data: JsonErrorData | undefined,
): string {
  const extracted = extractJsonErrorMessage(data);
  if (extracted) {
    return extracted;
  }
  if (status === 401 || status === 403) {
    return `认证失效或当前账号无权${actionLabel}。`;
  }
  if (status === 404) {
    return `目标工作区或 Git 仓库不存在，无法${actionLabel}。`;
  }
  if (status === 409) {
    return `当前仓库状态不允许${actionLabel}（可能有未完成的 Git 操作或冲突）。`;
  }
  if (status === 413 || status === 422) {
    return `${actionLabel}被网关拒绝（内容过大或参数无效）。`;
  }
  if (status === 429) {
    return `Git 操作过于频繁，请稍后重试（${actionLabel}）。`;
  }
  if (status === 503) {
    return `网关上的 Git 不可用，无法${actionLabel}。`;
  }
  return `${actionLabel}失败（HTTP ${status}）。`;
}

/**
 * 把任意失败收敛成可展示的错误。
 *
 * - `HttpError` 且带服务端原因：用该原因重建（保留 status / data）；
 * - 其它 `Error` 且不是网络类噪声：原样抛（例如断言失败、编码错误）；
 * - 网络类噪声（`Failed to fetch` / abort / timeout）：折叠成中文提示。
 */
function normalizeGitError(actionLabel: string, error: unknown): Error {
  if (error instanceof HttpError) {
    const extracted = extractJsonErrorMessage(
      (error.data ?? undefined) as JsonErrorData | undefined,
    );
    if (extracted) {
      return new HttpError(extracted, error.status, error.data);
    }
    return error;
  }
  if (error instanceof Error) {
    const message = error.message.trim();
    if (message.length > 0 && !isGenericFetchErrorMessage(message)) {
      return error;
    }
  }
  return new Error(`网络异常，${actionLabel}失败。`);
}

// ─── 响应归一 ──────────────────────────────────────────────────────────────

const STATUS_SHAPE_HINT =
  '预期 { available: boolean }；available 为 true 时必须带 repo / branch / etag，且 entries 为数组。';

const STATUS_ENVELOPE_SHAPE_HINT = '预期写操作返回 { ok: true, status }。';

function normalizeSubmodule(value: unknown): GitSubmoduleStateView | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  return {
    commitChanged: value['commitChanged'] === true,
    modified: value['modified'] === true,
    untracked: value['untracked'] === true,
  };
}

function normalizeChangeEntry(value: unknown, httpStatus: number): GitChangeEntryView {
  const hint = 'entries 中每一项都必须是形如 { path: string, index, worktree } 的对象。';
  if (!isRecord(value)) {
    throw gitShapeError(hint, httpStatus);
  }
  const rawPath = value['path'];
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    throw gitShapeError(hint, httpStatus);
  }

  const rawIndex = value['index'];
  const rawWorktree = value['worktree'];
  const rawConflict = value['conflict'];

  const entry: GitChangeEntryView = {
    path: rawPath,
    index: isGitFileStatusView(rawIndex) ? rawIndex : null,
    worktree: isGitFileStatusView(rawWorktree) ? rawWorktree : null,
  };

  const oldPath = readOptionalString(value, 'oldPath');
  if (oldPath !== undefined) {
    entry.oldPath = oldPath;
  }
  if (isGitConflictKindView(rawConflict)) {
    entry.conflict = rawConflict;
  }
  const submodule = normalizeSubmodule(value['submodule']);
  if (submodule !== undefined) {
    entry.submodule = submodule;
  }
  const additions = readOptionalNumber(value, 'additions');
  if (additions !== undefined) {
    entry.additions = additions;
  }
  const deletions = readOptionalNumber(value, 'deletions');
  if (deletions !== undefined) {
    entry.deletions = deletions;
  }
  if (value['binary'] === true) {
    entry.binary = true;
  }
  return entry;
}

function normalizeRepo(value: unknown, httpStatus: number): GitRepoView {
  const hint = 'repo 必须是 { workTree: string, gitDir: string, prefix: string } 对象。';
  if (!isRecord(value)) {
    throw gitShapeError(hint, httpStatus);
  }
  const workTree = value['workTree'];
  const gitDir = value['gitDir'];
  const prefix = value['prefix'];
  if (typeof workTree !== 'string' || typeof gitDir !== 'string' || typeof prefix !== 'string') {
    throw gitShapeError(hint, httpStatus);
  }
  return { workTree, gitDir, prefix };
}

function normalizeBranch(value: unknown, httpStatus: number): GitBranchView {
  const hint = 'branch 必须是 { head: string | null, oid: string | null } 对象。';
  if (!isRecord(value)) {
    throw gitShapeError(hint, httpStatus);
  }
  const head = value['head'];
  const oid = value['oid'];
  if (!isNullableString(head) || !isNullableString(oid)) {
    throw gitShapeError(hint, httpStatus);
  }
  const branch: GitBranchView = { head, oid };
  const upstream = readOptionalString(value, 'upstream');
  if (upstream !== undefined) {
    branch.upstream = upstream;
  }
  const ahead = readOptionalNumber(value, 'ahead');
  if (ahead !== undefined) {
    branch.ahead = ahead;
  }
  const behind = readOptionalNumber(value, 'behind');
  if (behind !== undefined) {
    branch.behind = behind;
  }
  return branch;
}

/**
 * 归一 `status` 响应（GET 直出与写操作 envelope 内的同一形状共用）。
 *
 * `available: false` 分支刻意宽松：它是产品状态，缺 `reason` / `message` 只影响空态
 * 文案，不值得让整个面板变成错误；但仍逐字段收敛，不会把 `undefined` 传下去。
 */
function normalizeGitStatus(payload: unknown, httpStatus: number): GitStatusView {
  if (!isRecord(payload) || typeof payload['available'] !== 'boolean') {
    throw gitShapeError(STATUS_SHAPE_HINT, httpStatus);
  }

  if (payload['available'] === false) {
    return {
      available: false,
      reason: readOptionalString(payload, 'reason') ?? 'unknown',
      message: readOptionalString(payload, 'message') ?? '当前工作区不可用 Git。',
    };
  }

  const rawEntries = payload['entries'];
  if (!Array.isArray(rawEntries)) {
    throw gitShapeError(STATUS_SHAPE_HINT, httpStatus);
  }
  // etag 必须存在且是字符串，但**允许空串**：空串是「无可比对版本」的合法表达，
  // 用 `readOptionalString` 会把空串当成缺失，反过来把合法响应判成格式错误。
  const etag = payload['etag'];
  if (typeof etag !== 'string') {
    throw gitShapeError(STATUS_SHAPE_HINT, httpStatus);
  }

  const status: GitStatusAvailable = {
    available: true,
    repo: normalizeRepo(payload['repo'], httpStatus),
    branch: normalizeBranch(payload['branch'], httpStatus),
    entries: rawEntries.map((entry) => normalizeChangeEntry(entry, httpStatus)),
    etag,
  };
  if (payload['truncated'] === true) {
    status.truncated = true;
  }
  return status;
}

/** 归一 `{ ok: true, status }` 写操作 envelope，只把 `status` 交给调用方。 */
function normalizeGitStatusEnvelope(payload: unknown, httpStatus: number): GitStatusView {
  if (!isRecord(payload) || payload['ok'] !== true) {
    throw gitShapeError(STATUS_ENVELOPE_SHAPE_HINT, httpStatus);
  }
  return normalizeGitStatus(payload['status'], httpStatus);
}

/**
 * 归一 { ok: true, undo, status }（丢弃）。
 *
 * undo 缺失 / 形状不对一律归为 null 而不是抛错：旧网关不返回该字段，
 * 把「没有撤销能力」升级成「丢弃失败」会让面板在版本混跑时完全不可用。
 */
function normalizeGitDiscardResult(payload: unknown, httpStatus: number): GitDiscardResultView {
  if (!isRecord(payload) || payload['ok'] !== true) {
    throw gitShapeError(STATUS_ENVELOPE_SHAPE_HINT, httpStatus);
  }
  const rawUndo = payload['undo'];
  const undo =
    isRecord(rawUndo) &&
    typeof rawUndo['token'] === 'string' &&
    rawUndo['token'].length > 0 &&
    typeof rawUndo['expiresAt'] === 'string'
      ? { token: rawUndo['token'], expiresAt: rawUndo['expiresAt'] }
      : null;
  return { status: normalizeGitStatus(payload['status'], httpStatus), undo };
}

function normalizeGitDiff(
  payload: unknown,
  httpStatus: number,
  requested: { path: string; scope: string },
): GitDiffView {
  const hint = '预期 { path: string, scope: string, patch: string }。';
  if (!isRecord(payload)) {
    throw gitShapeError(hint, httpStatus);
  }
  const patch = payload['patch'];
  if (typeof patch !== 'string') {
    throw gitShapeError(hint, httpStatus);
  }
  const view: GitDiffView = {
    path: readOptionalString(payload, 'path') ?? requested.path,
    scope: readOptionalString(payload, 'scope') ?? requested.scope,
    patch,
  };
  if (payload['truncated'] === true) {
    view.truncated = true;
  }
  if (payload['binary'] === true) {
    view.binary = true;
  }
  return view;
}

function normalizeHunk(value: unknown, httpStatus: number): GitHunkView {
  const hint =
    'hunks 中每一项都必须是 { index, header, addedLines, removedLines, newStart, newLines } 对象。';
  if (!isRecord(value)) {
    throw gitShapeError(hint, httpStatus);
  }
  const index = value['index'];
  const header = value['header'];
  const addedLines = value['addedLines'];
  const removedLines = value['removedLines'];
  const newStart = value['newStart'];
  const newLines = value['newLines'];
  if (
    typeof index !== 'number' ||
    typeof header !== 'string' ||
    typeof addedLines !== 'number' ||
    typeof removedLines !== 'number' ||
    typeof newStart !== 'number' ||
    typeof newLines !== 'number'
  ) {
    throw gitShapeError(hint, httpStatus);
  }
  return { index, header, addedLines, removedLines, newStart, newLines };
}

function normalizeGitHunks(
  payload: unknown,
  httpStatus: number,
): { hunks: GitHunkView[]; patch: string } {
  const hint = '预期 { hunks: GitHunkView[], patch: string }。';
  if (!isRecord(payload)) {
    throw gitShapeError(hint, httpStatus);
  }
  const rawHunks = payload['hunks'];
  const patch = payload['patch'];
  if (!Array.isArray(rawHunks) || typeof patch !== 'string') {
    throw gitShapeError(hint, httpStatus);
  }
  return {
    hunks: rawHunks.map((hunk) => normalizeHunk(hunk, httpStatus)),
    patch,
  };
}

function normalizeGitCommitResult(payload: unknown, httpStatus: number): GitCommitResultView {
  const hint =
    '预期 { ok: true, commitHash: string, branch: string | null, summary: string, status }。';
  if (!isRecord(payload) || payload['ok'] !== true) {
    throw gitShapeError(hint, httpStatus);
  }
  const commitHash = readOptionalString(payload, 'commitHash');
  const branch = payload['branch'];
  if (commitHash === undefined || !isNullableString(branch)) {
    throw gitShapeError(hint, httpStatus);
  }
  return {
    ok: true,
    commitHash,
    branch,
    summary: readOptionalString(payload, 'summary') ?? commitHash.slice(0, 7),
    status: normalizeGitStatus(payload['status'], httpStatus),
  };
}

/**
 * 归一分支列表。
 *
 * `ahead` / `behind` **只在网关给出数字时才带**：网关的「不知道」是缺字段，
 * 这里若补成 0，UI 会把它渲染成「已同步」——一个错误的断言。
 */
function normalizeBranchEntry(value: unknown, httpStatus: number): GitBranchEntryView {
  const hint =
    'branches 中每一项都必须是 { name: string, commit: string, current: boolean } 对象。';
  if (!isRecord(value)) {
    throw gitShapeError(hint, httpStatus);
  }
  const name = value['name'];
  const commit = value['commit'];
  if (typeof name !== 'string' || name.length === 0 || typeof commit !== 'string') {
    throw gitShapeError(hint, httpStatus);
  }
  const entry: GitBranchEntryView = {
    commit,
    current: value['current'] === true,
    name,
  };
  const upstream = readOptionalString(value, 'upstream');
  if (upstream !== undefined) {
    entry.upstream = upstream;
  }
  const ahead = readOptionalNumber(value, 'ahead');
  if (ahead !== undefined) {
    entry.ahead = ahead;
  }
  const behind = readOptionalNumber(value, 'behind');
  if (behind !== undefined) {
    entry.behind = behind;
  }
  if (value['upstreamGone'] === true) {
    entry.upstreamGone = true;
  }
  return entry;
}

function normalizeBranchList(payload: unknown, httpStatus: number): GitBranchListView {
  const hint = '预期 { branches: [], current: string | null, truncated: boolean }。';
  if (!isRecord(payload)) {
    throw gitShapeError(hint, httpStatus);
  }
  const rawBranches = payload['branches'];
  const current = payload['current'];
  if (!Array.isArray(rawBranches) || !isNullableString(current)) {
    throw gitShapeError(hint, httpStatus);
  }
  return {
    branches: rawBranches.map((branch) => normalizeBranchEntry(branch, httpStatus)),
    current: current === null || current.length === 0 ? null : current,
    truncated: payload['truncated'] === true,
  };
}

/** 归一 `{ ok: true, branch, previous, status }`（切换 / 创建）。 */
function normalizeSwitchResult(payload: unknown, httpStatus: number): GitSwitchResultView {
  const hint = '预期 { ok: true, branch: string, previous: string | null, status }。';
  if (!isRecord(payload) || payload['ok'] !== true) {
    throw gitShapeError(hint, httpStatus);
  }
  const branch = readOptionalString(payload, 'branch');
  const previous = payload['previous'];
  if (branch === undefined || !isNullableString(previous)) {
    throw gitShapeError(hint, httpStatus);
  }
  return {
    branch,
    previous,
    status: normalizeGitStatus(payload['status'], httpStatus),
  };
}

function normalizeCommitEntry(value: unknown, httpStatus: number): GitCommitEntryView {
  const hint = 'commits 中每一项都必须是 { hash, shortHash, subject, authorName, ... } 对象。';
  if (!isRecord(value)) {
    throw gitShapeError(hint, httpStatus);
  }
  const hash = readOptionalString(value, 'hash');
  const shortHash = readOptionalString(value, 'shortHash');
  if (hash === undefined || shortHash === undefined) {
    throw gitShapeError(hint, httpStatus);
  }
  const rawParents = value['parents'];
  const rawRefs = value['refs'];
  return {
    authorDate: readOptionalString(value, 'authorDate') ?? '',
    authorEmail: readOptionalString(value, 'authorEmail') ?? '',
    authorName: readOptionalString(value, 'authorName') ?? '',
    hash,
    parents: Array.isArray(rawParents)
      ? rawParents.filter((parent): parent is string => typeof parent === 'string')
      : [],
    refs: Array.isArray(rawRefs)
      ? rawRefs.filter((ref): ref is string => typeof ref === 'string')
      : [],
    shortHash,
    subject: readOptionalString(value, 'subject') ?? '',
  };
}

function normalizeLogPage(payload: unknown, httpStatus: number): GitLogPageView {
  const hint = '预期 { commits: [], nextCursor: string | null }。';
  if (!isRecord(payload)) {
    throw gitShapeError(hint, httpStatus);
  }
  const rawCommits = payload['commits'];
  const nextCursor = payload['nextCursor'];
  if (!Array.isArray(rawCommits) || !isNullableString(nextCursor)) {
    throw gitShapeError(hint, httpStatus);
  }
  return {
    commits: rawCommits.map((commit) => normalizeCommitEntry(commit, httpStatus)),
    nextCursor: nextCursor === null || nextCursor.length === 0 ? null : nextCursor,
  };
}

function normalizeBlameLine(value: unknown, httpStatus: number): GitBlameLineView {
  const hint =
    'lines 中每一项都必须是 { line: number, commit: string, content: string, ... } 对象。';
  if (!isRecord(value)) {
    throw gitShapeError(hint, httpStatus);
  }
  const line = value['line'];
  const commit = value['commit'];
  const content = value['content'];
  const shortCommit = value['shortCommit'];
  if (
    typeof line !== 'number' ||
    typeof commit !== 'string' ||
    typeof content !== 'string' ||
    typeof shortCommit !== 'string'
  ) {
    throw gitShapeError(hint, httpStatus);
  }
  return {
    authorDate: readOptionalString(value, 'authorDate') ?? '',
    authorName: readOptionalString(value, 'authorName') ?? '',
    commit,
    content,
    line,
    shortCommit,
    uncommitted: value['uncommitted'] === true,
  };
}

function normalizeBlameResult(payload: unknown, httpStatus: number): GitBlameResultView {
  const hint = '预期 { lines: [], clamped: boolean }。';
  if (!isRecord(payload)) {
    throw gitShapeError(hint, httpStatus);
  }
  const rawLines = payload['lines'];
  if (!Array.isArray(rawLines)) {
    throw gitShapeError(hint, httpStatus);
  }
  return {
    clamped: payload['clamped'] === true,
    lines: rawLines.map((line) => normalizeBlameLine(line, httpStatus)),
  };
}

const GIT_OPERATIONS: ReadonlySet<string> = new Set([
  'merge',
  'rebase',
  'cherry-pick',
  'revert',
  'none',
]);

/**
 * 归一冲突上下文。
 *
 * 认不出的 `operation` **不抛错**，退化成 `none`：它是枚举而非结构，未知值最可能的
 * 原因是网关版本更新（新增了 `bisect` 之类），把整张列表打成错误反而更糟。
 */
function normalizeConflictState(payload: unknown, httpStatus: number): GitConflictStateView {
  const hint = '预期 { operation: string, files: [] }。';
  if (!isRecord(payload)) {
    throw gitShapeError(hint, httpStatus);
  }
  const rawFiles = payload['files'];
  if (!Array.isArray(rawFiles)) {
    throw gitShapeError(hint, httpStatus);
  }
  const rawOperation = payload['operation'];
  const operation: GitOperationView =
    typeof rawOperation === 'string' && GIT_OPERATIONS.has(rawOperation)
      ? (rawOperation as GitOperationView)
      : 'none';

  const files: GitConflictFileView[] = [];
  for (const value of rawFiles) {
    if (!isRecord(value)) {
      throw gitShapeError(hint, httpStatus);
    }
    const path = value['path'];
    const hasCurrent = value['hasCurrent'];
    const hasIncoming = value['hasIncoming'];
    if (
      typeof path !== 'string' ||
      path.length === 0 ||
      typeof hasCurrent !== 'boolean' ||
      typeof hasIncoming !== 'boolean'
    ) {
      throw gitShapeError(hint, httpStatus);
    }
    files.push({ hasCurrent, hasIncoming, path });
  }
  return { files, operation };
}

/** 归一中止结果 `{ ok: true, operation, status }`。 */
/** 归一中止结果里的字符串数组字段（缺失时给空数组，不猜）。 */
function normalizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

const GIT_FILE_STATUSES: ReadonlySet<string> = new Set([
  'added',
  'modified',
  'deleted',
  'renamed',
  'copied',
  'typechanged',
  'untracked',
  'ignored',
  'conflicted',
  'submodule',
]);

function normalizeRemoteList(payload: unknown, httpStatus: number): GitRemoteListView {
  const hint = '预期 { remotes: [{ name, url }] }。';
  if (!isRecord(payload) || !Array.isArray(payload['remotes'])) {
    throw gitShapeError(hint, httpStatus);
  }
  const remotes: GitRemoteView[] = [];
  for (const value of payload['remotes']) {
    if (!isRecord(value)) {
      throw gitShapeError(hint, httpStatus);
    }
    const name = value['name'];
    const url = value['url'];
    if (typeof name !== 'string' || name.length === 0 || typeof url !== 'string') {
      throw gitShapeError(hint, httpStatus);
    }
    remotes.push({ name, url });
  }
  return { remotes };
}

function normalizeFetchResult(payload: unknown, httpStatus: number): GitFetchResultView {
  const hint = '预期 { ok: true, remote: string, detail: string, status }。';
  if (!isRecord(payload) || payload['ok'] !== true) {
    throw gitShapeError(hint, httpStatus);
  }
  const rawRemote = payload['remote'];
  const rawDetail = payload['detail'];
  if (typeof rawRemote !== 'string' || rawRemote.length === 0) {
    throw gitShapeError(hint, httpStatus);
  }
  return {
    detail: typeof rawDetail === 'string' ? rawDetail : '',
    remote: rawRemote,
    status: normalizeGitStatus(payload['status'], httpStatus),
  };
}

function normalizeCommitFiles(payload: unknown, httpStatus: number): GitCommitFilesView {
  const hint = '预期 { ref: string, diffBase: string, files: [], truncated: boolean }。';
  if (!isRecord(payload) || !Array.isArray(payload['files'])) {
    throw gitShapeError(hint, httpStatus);
  }
  const rawRef = payload['ref'];
  const rawDiffBase = payload['diffBase'];
  if (typeof rawRef !== 'string' || typeof rawDiffBase !== 'string') {
    throw gitShapeError(hint, httpStatus);
  }
  const files: GitCommitFileView[] = [];
  for (const value of payload['files']) {
    if (!isRecord(value)) {
      throw gitShapeError(hint, httpStatus);
    }
    const path = value['path'];
    const rawStatus = value['status'];
    const rawOldPath = value['oldPath'];
    if (typeof path !== 'string' || path.length === 0) {
      throw gitShapeError(hint, httpStatus);
    }
    // 认不出的状态退化成 modified，而不是抛错：新增状态不该让整个清单打不开。
    const status: GitFileStatusView =
      typeof rawStatus === 'string' && GIT_FILE_STATUSES.has(rawStatus)
        ? (rawStatus as GitFileStatusView)
        : 'modified';
    files.push({
      ...(typeof rawOldPath === 'string' && rawOldPath.length > 0 ? { oldPath: rawOldPath } : {}),
      path,
      status,
    });
  }
  return { diffBase: rawDiffBase, files, ref: rawRef, truncated: payload['truncated'] === true };
}

function normalizeIgnoreResult(payload: unknown, httpStatus: number): GitIgnoreResultView {
  const hint =
    '预期 { ok: true, added: string[], skipped: string[], ineffective: string[], status }。';
  if (!isRecord(payload) || payload['ok'] !== true) {
    throw gitShapeError(hint, httpStatus);
  }
  return {
    added: normalizeStringArray(payload['added']),
    ineffective: normalizeStringArray(payload['ineffective']),
    skipped: normalizeStringArray(payload['skipped']),
    status: normalizeGitStatus(payload['status'], httpStatus),
  };
}

function normalizeAbortResult(payload: unknown, httpStatus: number): GitAbortResultView {
  const hint = '预期 { ok: true, operation: string, status }。';
  if (!isRecord(payload) || payload['ok'] !== true) {
    throw gitShapeError(hint, httpStatus);
  }
  const rawOperation = payload['operation'];
  const operation: GitOperationView =
    typeof rawOperation === 'string' && GIT_OPERATIONS.has(rawOperation)
      ? (rawOperation as GitOperationView)
      : 'none';
  return { operation, status: normalizeGitStatus(payload['status'], httpStatus) };
}

function normalizeGitPreflight(payload: unknown, httpStatus: number): GitPreflightView {
  const hint =
    '预期 { hasUserName: boolean, hasUserEmail: boolean, gpgSignEnabled: boolean, headExists: boolean, gitVersion: {major,minor,patch} | null }。';
  if (!isRecord(payload)) {
    throw gitShapeError(hint, httpStatus);
  }
  const hasUserName = payload['hasUserName'];
  const hasUserEmail = payload['hasUserEmail'];
  const gpgSignEnabled = payload['gpgSignEnabled'];
  const headExists = payload['headExists'];
  if (
    typeof hasUserName !== 'boolean' ||
    typeof hasUserEmail !== 'boolean' ||
    typeof gpgSignEnabled !== 'boolean' ||
    typeof headExists !== 'boolean'
  ) {
    throw gitShapeError(hint, httpStatus);
  }

  let gitVersion: GitPreflightView['gitVersion'] = null;
  const rawVersion = payload['gitVersion'];
  if (rawVersion !== null && rawVersion !== undefined) {
    if (!isRecord(rawVersion)) {
      throw gitShapeError(hint, httpStatus);
    }
    const major = rawVersion['major'];
    const minor = rawVersion['minor'];
    const patch = rawVersion['patch'];
    if (typeof major !== 'number' || typeof minor !== 'number' || typeof patch !== 'number') {
      throw gitShapeError(hint, httpStatus);
    }
    gitVersion = { major, minor, patch };
  }

  return { hasUserName, hasUserEmail, gpgSignEnabled, headExists, gitVersion };
}

// ─── 传输层 ────────────────────────────────────────────────────────────────

/**
 * 统一的「发请求 → 判状态 → 归一」封装。
 *
 * 非 2xx 一律抛 `HttpError`（优先带上服务端 `error` 文案）；2xx 走 `normalize`，由它
 * 决定接受、收敛还是抛格式错误。`normalize` 抛出的 `HttpError` 不会被
 * {@link normalizeGitError} 覆盖（那里只在服务端给了原因时才重建）。
 */
async function performGitRequest<T>(input: {
  actionLabel: string;
  request: () => Promise<Response>;
  normalize: (payload: unknown, httpStatus: number) => T;
}): Promise<T> {
  try {
    const response = await input.request();
    if (!response.ok) {
      const data = await readJsonErrorData<JsonErrorData>(response);
      throw new HttpError(
        buildGitErrorMessage(input.actionLabel, response.status, data),
        response.status,
        data,
      );
    }
    const payload: unknown = await response.json();
    return input.normalize(payload, response.status);
  } catch (error) {
    throw normalizeGitError(input.actionLabel, error);
  }
}

/** scope 归一：空白串按「未指定」处理，统一落到默认口径。 */
function resolveScope(scope: string | undefined): string {
  const trimmed = scope?.trim() ?? '';
  return trimmed.length > 0 ? trimmed : DEFAULT_GIT_DIFF_SCOPE;
}

export function createGitClient(baseUrl: string): GitClient {
  const statusUrl = `${baseUrl}/workspace/git/status`;
  const diffUrl = `${baseUrl}/workspace/git/diff`;
  const preflightUrl = `${baseUrl}/workspace/git/preflight`;
  const commitUrl = `${baseUrl}/workspace/git/commit`;
  const discardUrl = `${baseUrl}/workspace/git/discard`;
  const branchesUrl = `${baseUrl}/workspace/git/branches`;
  const logUrl = `${baseUrl}/workspace/git/log`;
  const blameUrl = `${baseUrl}/workspace/git/blame`;
  const conflictUrl = `${baseUrl}/workspace/git/conflict`;
  const ignoreUrl = `${baseUrl}/workspace/git/ignore`;
  const commitFilesUrl = `${baseUrl}/workspace/git/commit/files`;
  const remotesUrl = `${baseUrl}/workspace/git/remotes`;
  const fetchUrl = `${baseUrl}/workspace/git/fetch`;

  /** 切换 / 创建分支共用一条链路：两者的请求体与响应形状完全一致。 */
  const mutateBranch = (
    actionLabel: string,
    endpoint: 'switch' | 'create',
    token: string,
    path: string,
    branch: string,
  ): Promise<GitSwitchResultView> =>
    performGitRequest<GitSwitchResultView>({
      actionLabel,
      request: () =>
        fetchWithTimeout(`${branchesUrl}/${endpoint}`, {
          method: 'POST',
          headers: jsonAuthHeaders(token),
          body: JSON.stringify({ path, branch }),
        }),
      normalize: normalizeSwitchResult,
    });
  const hunksUrl = `${baseUrl}/workspace/git/hunks`;

  /** stage / unstage 共用同一条链路（discard 的响应多一个 undo，单独实现）。 */
  const mutateFilePaths = (
    actionLabel: string,
    endpoint: 'stage' | 'unstage',
    token: string,
    path: string,
    filePaths: readonly string[],
  ): Promise<GitStatusView> =>
    performGitRequest<GitStatusView>({
      actionLabel,
      request: () =>
        fetchWithTimeout(`${baseUrl}/workspace/git/${endpoint}`, {
          method: 'POST',
          headers: jsonAuthHeaders(token),
          body: JSON.stringify({ path, filePaths }),
        }),
      normalize: normalizeGitStatusEnvelope,
    });

  /** 两个「按 hunk 下标」的写操作共用同一条链路。 */
  const mutateHunks = (
    actionLabel: string,
    endpoint: 'stage' | 'unstage',
    token: string,
    path: string,
    filePath: string,
    hunkIndexes: readonly number[],
  ): Promise<GitStatusView> =>
    performGitRequest<GitStatusView>({
      actionLabel,
      request: () =>
        fetchWithTimeout(`${hunksUrl}/${endpoint}`, {
          method: 'POST',
          headers: jsonAuthHeaders(token),
          body: JSON.stringify({ path, filePath, hunkIndexes }),
        }),
      normalize: normalizeGitStatusEnvelope,
    });

  return {
    status(token, path, options) {
      const params = new URLSearchParams();
      params.set('path', path);
      return performGitRequest<GitStatusView>({
        actionLabel: '读取 Git 状态',
        request: () =>
          fetchWithTimeout(withQuery(statusUrl, params), {
            headers: authHeader(token),
            signal: options?.signal,
          }),
        normalize: normalizeGitStatus,
      });
    },

    diff(token, path, filePath, scope, options) {
      const effectiveScope = resolveScope(scope);
      const params = new URLSearchParams();
      params.set('path', path);
      params.set('filePath', filePath);
      params.set('scope', effectiveScope);
      // ref-vs-ref 之外传这两个参数没有意义，缺省就不下发，避免网关把它当成显式口径。
      if (options?.fromRef) {
        params.set('fromRef', options.fromRef);
      }
      if (options?.toRef) {
        params.set('toRef', options.toRef);
      }
      return performGitRequest<GitDiffView>({
        actionLabel: '读取 Git diff',
        request: () =>
          fetchWithTimeout(withQuery(diffUrl, params), {
            headers: authHeader(token),
            signal: options?.signal,
          }),
        normalize: (payload, httpStatus) =>
          normalizeGitDiff(payload, httpStatus, { path: filePath, scope: effectiveScope }),
      });
    },

    stage(token, path, filePaths) {
      return mutateFilePaths('暂存 Git 变更', 'stage', token, path, filePaths);
    },

    unstage(token, path, filePaths) {
      return mutateFilePaths('取消暂存 Git 变更', 'unstage', token, path, filePaths);
    },

    discard(token, path, filePaths) {
      return performGitRequest<GitDiscardResultView>({
        actionLabel: '丢弃 Git 工作区改动',
        request: () =>
          fetchWithTimeout(discardUrl, {
            method: 'POST',
            headers: jsonAuthHeaders(token),
            body: JSON.stringify({ path, filePaths }),
          }),
        normalize: normalizeGitDiscardResult,
      });
    },

    undoDiscard(token, path, undoToken) {
      return performGitRequest<GitStatusView>({
        actionLabel: '撤销 Git 丢弃',
        request: () =>
          fetchWithTimeout(discardUrl + '/undo', {
            method: 'POST',
            headers: jsonAuthHeaders(token),
            body: JSON.stringify({ path, undoToken }),
          }),
        normalize: normalizeGitStatusEnvelope,
      });
    },

    commit(token, path, input) {
      return performGitRequest<GitCommitResultView>({
        actionLabel: '提交 Git 变更',
        request: () =>
          fetchWithTimeout(commitUrl, {
            method: 'POST',
            headers: jsonAuthHeaders(token),
            // undefined 会被 JSON.stringify 丢弃，正好表达「不下发该开关」。
            body: JSON.stringify({
              path,
              message: input.message,
              amend: input.amend,
              allowEmpty: input.allowEmpty,
            }),
          }),
        normalize: normalizeGitCommitResult,
      });
    },

    hunks(token, path, filePath, scope) {
      return performGitRequest<{ hunks: GitHunkView[]; patch: string }>({
        actionLabel: '读取 Git 变更块',
        request: () =>
          fetchWithTimeout(hunksUrl, {
            method: 'POST',
            headers: jsonAuthHeaders(token),
            body: JSON.stringify({ path, filePath, scope: resolveScope(scope) }),
          }),
        normalize: normalizeGitHunks,
      });
    },

    stageHunks(token, path, filePath, hunkIndexes) {
      return mutateHunks('暂存 Git 变更块', 'stage', token, path, filePath, hunkIndexes);
    },

    unstageHunks(token, path, filePath, hunkIndexes) {
      return mutateHunks('取消暂存 Git 变更块', 'unstage', token, path, filePath, hunkIndexes);
    },

    preflight(token, path, options) {
      const params = new URLSearchParams();
      params.set('path', path);
      return performGitRequest<GitPreflightView>({
        actionLabel: '检查 Git 提交前置条件',
        request: () =>
          fetchWithTimeout(withQuery(preflightUrl, params), {
            headers: authHeader(token),
            signal: options?.signal,
          }),
        normalize: normalizeGitPreflight,
      });
    },

    branches(token, path, options) {
      const params = new URLSearchParams();
      params.set('path', path);
      return performGitRequest<GitBranchListView>({
        actionLabel: '读取 Git 分支列表',
        request: () =>
          fetchWithTimeout(withQuery(branchesUrl, params), {
            headers: authHeader(token),
            signal: options?.signal,
          }),
        normalize: normalizeBranchList,
      });
    },

    switchBranch(token, path, branch) {
      return mutateBranch('切换分支', 'switch', token, path, branch);
    },

    createBranch(token, path, branch) {
      return mutateBranch('创建分支', 'create', token, path, branch);
    },

    log(token, path, options) {
      const params = new URLSearchParams();
      params.set('path', path);
      if (options?.cursor !== undefined) params.set('cursor', options.cursor);
      if (options?.filePath !== undefined) params.set('filePath', options.filePath);
      if (options?.limit !== undefined) params.set('limit', String(options.limit));
      return performGitRequest<GitLogPageView>({
        actionLabel: '读取 Git 提交历史',
        request: () =>
          fetchWithTimeout(withQuery(logUrl, params), {
            headers: authHeader(token),
            signal: options?.signal,
          }),
        normalize: normalizeLogPage,
      });
    },

    remotes(token, path, options) {
      const params = new URLSearchParams();
      params.set('path', path);
      return performGitRequest<GitRemoteListView>({
        actionLabel: '读取远端列表',
        request: () =>
          fetchWithTimeout(withQuery(remotesUrl, params), {
            headers: authHeader(token),
            signal: options?.signal,
          }),
        normalize: normalizeRemoteList,
      });
    },

    fetchRemote(token, path, remote) {
      return performGitRequest<GitFetchResultView>({
        actionLabel: '从远端获取',
        request: () =>
          fetchWithTimeout(`${fetchUrl}`, {
            method: 'POST',
            headers: jsonAuthHeaders(token),
            body: JSON.stringify({ path, ...(remote === undefined ? {} : { remote }) }),
          }),
        normalize: normalizeFetchResult,
      });
    },

    commitFiles(token, path, ref, options) {
      const params = new URLSearchParams();
      params.set('path', path);
      params.set('ref', ref);
      return performGitRequest<GitCommitFilesView>({
        actionLabel: '读取提交内容',
        request: () =>
          fetchWithTimeout(withQuery(commitFilesUrl, params), {
            headers: authHeader(token),
            signal: options?.signal,
          }),
        normalize: normalizeCommitFiles,
      });
    },

    ignore(token, path, filePaths) {
      return performGitRequest<GitIgnoreResultView>({
        actionLabel: '忽略文件',
        request: () =>
          fetchWithTimeout(`${ignoreUrl}`, {
            method: 'POST',
            headers: jsonAuthHeaders(token),
            body: JSON.stringify({ filePaths, path }),
          }),
        normalize: normalizeIgnoreResult,
      });
    },

    conflict(token, path, options) {
      const params = new URLSearchParams();
      params.set('path', path);
      return performGitRequest<GitConflictStateView>({
        actionLabel: '读取冲突状态',
        request: () =>
          fetchWithTimeout(withQuery(conflictUrl, params), {
            headers: authHeader(token),
            signal: options?.signal,
          }),
        normalize: normalizeConflictState,
      });
    },

    resolveConflict(token, path, filePath, side) {
      return performGitRequest<GitStatusView>({
        actionLabel: '解决冲突',
        request: () =>
          fetchWithTimeout(`${conflictUrl}/resolve`, {
            method: 'POST',
            headers: jsonAuthHeaders(token),
            body: JSON.stringify({ filePath, path, side }),
          }),
        normalize: (payload, httpStatus) =>
          normalizeGitStatus((payload as { status?: unknown }).status, httpStatus),
      });
    },

    abortConflict(token, path) {
      return performGitRequest<GitAbortResultView>({
        actionLabel: '中止合并',
        request: () =>
          fetchWithTimeout(`${conflictUrl}/abort`, {
            method: 'POST',
            headers: jsonAuthHeaders(token),
            body: JSON.stringify({ path }),
          }),
        normalize: normalizeAbortResult,
      });
    },

    blame(token, path, filePath, startLine, endLine, options) {
      const params = new URLSearchParams();
      params.set('path', path);
      params.set('filePath', filePath);
      params.set('startLine', String(startLine));
      params.set('endLine', String(endLine));
      return performGitRequest<GitBlameResultView>({
        actionLabel: '读取 Git 行级归属',
        request: () =>
          fetchWithTimeout(withQuery(blameUrl, params), {
            headers: authHeader(token),
            signal: options?.signal,
          }),
        normalize: normalizeBlameResult,
      });
    },
  };
}
