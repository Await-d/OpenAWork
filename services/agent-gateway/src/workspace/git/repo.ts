/**
 * 源代码管理（Git）— 工作区 ↔ 仓库路径坐标系换算
 * ──────────────────────────────────────────────
 *
 * `git status --porcelain`（含 `-z`）输出的是**仓库根相对**路径，即便进程 cwd 在
 * 子目录里也一样。会话工作目录为仓库子目录（`/repo/packages/app`）是极常见的形态，
 * 因此任何 `join(workspaceRoot, porcelainPath)` 的写法都会指到错误的位置 —— 面板
 * 展示 / 回滚的可能是仓库里的另一个文件，甚至是工作区之外的文件（方案文档 D-2）。
 *
 * 本文件是这对坐标系**唯一**的换算入口：
 *
 *  - 读方向（porcelain → 工作区）：{@link toWorkspaceRelativePath}，越界条目返回
 *    `null`（调用方直接丢弃，不展示仓库邻居）。
 *  - 写方向（工作区 → git 参数）：{@link toRepoRelativePath}，越界抛
 *    `GitCommandError`（写操作不能被静默降级）。
 *  - 判定方向：{@link isPathWithinWorkspace}，供解析器过滤用。
 *  - 定位方向：{@link locateGitRepo} 一次 `rev-parse` 取回 workTree / prefix / gitDir。
 *
 * 两条刻意保持的语义：
 *
 *  1. **前缀按路径段匹配**，不做裸字符串前缀匹配 —— `packages/app` 不得吞掉
 *     `packages/application`。
 *  2. **不解析 `..`**（`normalizeGitPath` 只归一分隔符与冗余斜杠）：逃逸判定必须
 *     看得见 `..`，否则 `packages/app/../../../etc/passwd` 会被「归一」成一个看似
 *     界内的路径，越界检查形同虚设。
 */

import { isAbsolute, relative } from 'node:path';

import { GitCommandError } from './types.js';
import type { GitLocation, GitRunner } from './types.js';

// ─── 常量 ──────────────────────────────────────────────────────────────────

/**
 * 定位仓库的唯一一次 git 调用。
 *
 * 三个 `--show-*` 标志的输出顺序与参数顺序一致，一次调用即拿到三项：多次 spawn
 * 会让「工作区 → 仓库」的判定跨进程不一致（期间 HEAD / worktree 可能变化），
 * 也让定位成本从 1 次进程变成 3 次。
 */
const LOCATE_ARGV: readonly string[] = [
  'rev-parse',
  '--show-toplevel',
  '--show-prefix',
  '--absolute-git-dir',
];

/**
 * 纯函数抛错时的占位 argv。
 *
 * `GitCommandError.argv` 的语义是「产生该错误的那条 git 命令」，而路径换算并不
 * 执行 git；用固定占位串而不是编造一条 `rev-parse`，避免排障时被误导。
 */
const PATH_GUARD_ARGV: readonly string[] = ['path-guard'];

// ─── 归一 ──────────────────────────────────────────────────────────────────

/**
 * 分隔符 + 冗余斜杠归一（{@link isPathWithinWorkspace} 等三处换算的公共基底）。
 *
 * 规则只有三条：
 *
 *  1. `\` → `/`（Windows 的 `git` 输出、`path.relative` 结果都可能是反斜杠）；
 *  2. 连续 `/` 折叠为单个；
 *  3. 去掉尾部 `/`（`rev-parse --show-prefix` 在子目录下输出 `packages/app/`）。
 *
 * **不动 `.` 与 `..` 段**：逃逸判定必须看得见它们（见文件头注释第 2 条）。
 * 也**不加引号**：porcelain `-z` 给的是原始字节，路径里的空格 / 中文 / 引号必须
 * 原样透传，否则 `git add -- <repoRel>` 会去找一个不存在的文件名。
 */
export function normalizeGitPath(input: string): string {
  const withForwardSlashes = input.replace(/\\/g, '/');
  const collapsed = withForwardSlashes.replace(/\/{2,}/g, '/');
  // 根路径 `/` 保留，其余去掉尾部斜杠（与 `prefix` 的「无尾斜杠」契约一致）。
  return collapsed === '/' ? collapsed : collapsed.replace(/\/+$/, '');
}

// ─── 内部：路径段 ──────────────────────────────────────────────────────────

interface ResolvedPathSegments {
  /** 消除 `.` / `..` 之后的剩余路径段。 */
  readonly segments: readonly string[];
  /** `..` 是否越过起点（即试图逃出基准目录）。 */
  readonly escapesRoot: boolean;
}

/**
 * 把已归一的路径拆成段，并就地消除 `.` / `..`。
 *
 * 逃逸只记成布尔量、**不**产出任何越界路径：调用方要么拒绝（写方向），要么丢弃
 * （读方向），不存在「归一成一个界外路径继续用」的中间态。
 */
function resolvePathSegments(path: string): ResolvedPathSegments {
  const segments: string[] = [];
  let escapesRoot = false;
  for (const segment of path.split('/')) {
    if (segment === '' || segment === '.') {
      continue;
    }
    if (segment === '..') {
      if (segments.length === 0) {
        escapesRoot = true;
      } else {
        segments.pop();
      }
      continue;
    }
    segments.push(segment);
  }
  return { escapesRoot, segments };
}

/** `GitLocation.prefix` → 路径段。前缀已归一，这里再做一次是防御性兜底。 */
function prefixSegmentsOf(location: GitLocation): readonly string[] {
  const normalized = normalizeGitPath(location.prefix).replace(/^\/+/, '');
  return resolvePathSegments(normalized).segments;
}

/** 按**路径段**比较前缀（`a/b` 不匹配 `a/bc`）。 */
function startsWithSegments(path: readonly string[], prefix: readonly string[]): boolean {
  if (prefix.length > path.length) {
    return false;
  }
  for (let index = 0; index < prefix.length; index += 1) {
    if (path[index] !== prefix[index]) {
      return false;
    }
  }
  return true;
}

/**
 * 绝对路径不是「仓库相对路径」也不是「工作区相对路径」。
 *
 * 只认前导 `/`：Windows 的 `C:/...` 由调用方（`path.isAbsolute`）在定位阶段拦住，
 * 换算阶段一律按相对路径处理，避免把盘符硬编码进纯函数。
 */
function isAbsoluteLike(path: string): boolean {
  return path.startsWith('/');
}

/** 越界错误：`code` 只能是 `unknown`（这不是某条 git 命令的失败，而是调用方的输入错误）。 */
function createPathEscapeError(input: string, location: GitLocation): GitCommandError {
  return new GitCommandError(
    `路径 "${input}" 越出工作区范围（工作区前缀 "${location.prefix}"，仓库根 "${location.workTree}"），已拒绝换算为仓库相对路径`,
    { code: 'unknown', argv: PATH_GUARD_ARGV, exitCode: null },
  );
}

// ─── 换算 ──────────────────────────────────────────────────────────────────

/**
 * 仓库根相对路径是否落在工作区内。
 *
 * - 工作区即仓库根（`prefix === ''`）：除 `..` 逃逸外一律 `true`；
 * - 路径等于前缀本身（`packages/app`）：`true`；
 * - `packages/application/z.ts`：`false`（前缀按段匹配）；
 * - 任何 `..` 逃逸、任何绝对路径：`false`。
 *
 * 纯函数：不读文件系统、不看 cwd。
 */
export function isPathWithinWorkspace(location: GitLocation, repoRelativePath: string): boolean {
  const normalized = normalizeGitPath(repoRelativePath);
  if (isAbsoluteLike(normalized)) {
    return false;
  }
  const resolved = resolvePathSegments(normalized);
  if (resolved.escapesRoot) {
    return false;
  }
  const prefixSegments = prefixSegmentsOf(location);
  if (prefixSegments.length === 0) {
    return true;
  }
  return startsWithSegments(resolved.segments, prefixSegments);
}

/**
 * 仓库根相对路径 → 工作区相对路径；工作区外返回 `null`。
 *
 * 返回 `null` 而不是「尽力而为」的路径，是为了让调用方（porcelain 解析器）
 * 用一次 `if (converted === null) continue;` 就丢掉仓库邻居条目 —— 这是本模块
 * 存在的理由：宁可不显示，也不能显示错的文件。
 *
 * 三条硬约束：永不以 `/` 开头；前缀根本身返回 `''`（**绝不**返回 `.`）；空格与
 * 非 ASCII 原样透传（不加引号）。
 */
export function toWorkspaceRelativePath(
  location: GitLocation,
  repoRelativePath: string,
): string | null {
  const normalized = normalizeGitPath(repoRelativePath);
  if (isAbsoluteLike(normalized)) {
    return null;
  }
  const resolved = resolvePathSegments(normalized);
  if (resolved.escapesRoot) {
    return null;
  }
  const prefixSegments = prefixSegmentsOf(location);
  if (!startsWithSegments(resolved.segments, prefixSegments)) {
    return null;
  }
  return resolved.segments.slice(prefixSegments.length).join('/');
}

/**
 * 工作区相对路径 → 仓库根相对路径（写操作 `git add -- <repoRel>` 用）。
 *
 * 与 {@link toWorkspaceRelativePath} 相反：这里**不能**返回 `null` —— 写操作静默
 * 降级（例如把 `../x` 悄悄变成 `x`）会改到错误的文件。因此 `..` 逃逸与绝对路径
 * 一律抛 `GitCommandError`（`code: 'unknown'`，中文消息）。
 */
export function toRepoRelativePath(location: GitLocation, workspaceRelativePath: string): string {
  const normalized = normalizeGitPath(workspaceRelativePath);
  if (isAbsoluteLike(normalized)) {
    throw createPathEscapeError(workspaceRelativePath, location);
  }
  const resolved = resolvePathSegments(normalized);
  if (resolved.escapesRoot) {
    throw createPathEscapeError(workspaceRelativePath, location);
  }
  const prefixSegments = prefixSegmentsOf(location);
  return [...prefixSegments, ...resolved.segments].join('/');
}

// ─── 定位 ──────────────────────────────────────────────────────────────────

/**
 * 定位 `workspaceRoot` 所属的仓库，并把三个坐标一次算清。
 *
 * 调用形态固定为一次 `rev-parse --show-toplevel --show-prefix --absolute-git-dir`，
 * 输出按参数顺序逐行给出：
 *
 * ```
 * /repo                  ← --show-toplevel（工作区即仓库根时也有值）
 * packages/app/          ← --show-prefix（工作区即仓库根时是**空行**；子目录下带尾斜杠）
 * /repo/.git             ← --absolute-git-dir
 * ```
 *
 * 因此**不能**用「过滤空行」的写法解析 —— 空行正是「工作区即仓库根」这一最常见
 * 形态的有效值，过滤会让 `--absolute-git-dir` 顶到第二行，prefix 被错读成路径。
 *
 * 失败一律原样透传 runner 抛出的错误（通常是 `classifyGitFailure` 归好类的
 * `GitCommandError`）：UI 的 10 个空态依赖错误码，重新包装会把 `not_a_repo`
 * 变成 `unknown`，用户就只看到一句「未知错误」。
 */
export async function locateGitRepo(
  runner: GitRunner,
  workspaceRoot: string,
): Promise<GitLocation> {
  const result = await runner.run(LOCATE_ARGV, { cwd: workspaceRoot });

  if (result.exitCode !== 0) {
    throw new GitCommandError(
      `git rev-parse 定位仓库失败（退出码 ${String(result.exitCode)}）：${result.stderr.trim()}`,
      {
        code: 'unknown',
        argv: LOCATE_ARGV,
        exitCode: result.exitCode,
        stderr: result.stderr,
      },
    );
  }

  // 保留空行：`--show-prefix` 在工作区即仓库根时输出空行（见上方输出样例）。
  const lines = result.stdout.split('\n').map((line) => line.replace(/\r$/, ''));
  const topLevelLine = lines[0];
  const prefixLine = lines[1];
  const gitDirLine = lines[2];
  if (topLevelLine === undefined || prefixLine === undefined || gitDirLine === undefined) {
    throw new GitCommandError(
      `git rev-parse 输出不完整，无法定位仓库（期望 3 行：toplevel / prefix / git-dir）`,
      {
        code: 'repo_corrupt',
        argv: LOCATE_ARGV,
        exitCode: result.exitCode,
        stderr: result.stderr,
      },
    );
  }

  const workTree = normalizeGitPath(topLevelLine);
  const gitDir = normalizeGitPath(gitDirLine);
  const prefix = normalizeGitPath(prefixLine).replace(/^\/+/, '').replace(/\/+$/, '');

  if (!isAbsolute(workTree)) {
    throw createNotARepoError(
      `git rev-parse --show-toplevel 未返回绝对路径（得到 "${topLevelLine}"），无法作为仓库根使用`,
    );
  }
  if (!isWorkspaceWithinWorkTree(workTree, workspaceRoot)) {
    throw createNotARepoError(
      `工作区 "${workspaceRoot}" 不在仓库根 "${workTree}" 之内（疑似符号链接 / 挂载点跨层），拒绝按该仓库换算路径`,
    );
  }

  return { gitDir, prefix, workTree };
}

/** 定位阶段的结构性异常统一归到 `not_a_repo`（UI 落到「当前目录不是仓库」空态）。 */
function createNotARepoError(message: string): GitCommandError {
  return new GitCommandError(message, { code: 'not_a_repo', argv: LOCATE_ARGV, exitCode: null });
}

/**
 * `workspaceRoot` 是否真的在 `workTree` 之内。
 *
 * 用 `path.relative` 而不是字符串前缀比较：前缀比较会让 `/repo2` 被判成在
 * `/repo` 之内。这里刻意**不**做 `realpath`：一旦工作区是通过符号链接路径进入的，
 * 与其悄悄改判成另一个目录，不如按 `not_a_repo` 报错让上层显式处理。
 */
function isWorkspaceWithinWorkTree(workTree: string, workspaceRoot: string): boolean {
  if (!isAbsolute(workspaceRoot)) {
    return false;
  }
  const relativePath = normalizeGitPath(relative(workTree, workspaceRoot));
  if (relativePath === '') {
    return true;
  }
  if (isAbsoluteLike(relativePath)) {
    // Windows 跨盘符时 `relative` 返回绝对路径。
    return false;
  }
  return relativePath !== '..' && !relativePath.startsWith('../');
}
