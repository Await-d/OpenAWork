/**
 * 行数统计 —— 面板列表里 `+12 −3` 的数据来源
 * ──────────────────────────────────────────
 *
 * ## 为什么需要一个独立模块
 *
 * `types.ts` 里的 `additions` / `deletions` 从第一版就在，`source-control-model.ts` 的
 * `formatLineStats` 也一直在读它们 —— 但**没有任何地方填充过**，所以那个函数永远返回
 * `null`。类型上「有」，实际永远拿不到，是最难发现的一类缺口（不会报错、不会崩）。
 *
 * 行数不属于 `status`：`git status` 只回答「哪些文件变了」，回答「变了多少行」要跑
 * `diff --numstat`，那是一次独立的、可能很贵的计算。所以放在这里，由路由层在
 * `status` 之后**按需**叠加。
 *
 * ## 三个实测出来的边界
 *
 * 1. **`--numstat` 不包含未跟踪文件**。`git diff HEAD --numstat` 只列已跟踪的路径；
 *    新文件完全不在输出里。而「新增一个 200 行的文件」恰恰是最需要看行数的场景。
 *
 *    唯一的 git 原生办法是 `git add -N <path>`（intent-to-add）让它进入 diff —— 但那
 *    **会写索引**。一个只读的列表接口绝不能改用户仓库状态（哪怕只是 intent-to-add，
 *    也会让 `git status` 从 `?` 变成 `A`，用户的下一屏就变了）。所以未跟踪文件的行数
 *    由本模块自己数。
 *
 * 2. **二进制文件输出 `-\t-`**。不是 `0\t0`，直接 `Number()` 会得到 `NaN`。必须显式
 *    识别，并置 `binary: true`（面板据此显示「二进制」而不是「+0 −0」）。
 *
 * 3. **路径要 `-z`**。默认模式下含空格 / 中文的路径会被 `core.quotepath` 转义成
 *    `"\344\270\255..."`，与本仓库其它所有 git 调用同一口径（见 `repo.ts` 的说明）。
 *    `-z` 下记录以 NUL 结尾，`<added>\t<deleted>\t<path>\0`。
 *
 * ## 成本
 *
 * 已跟踪文件：**一条** `git diff --numstat` 命令拿全部。
 * 未跟踪文件：逐个 `stat` + 读文件。因此对未跟踪文件设了
 * {@link MAX_UNTRACKED_SCAN_BYTES} 上限 —— 一个没被 ignore 的巨型日志文件不该让
 * 面板卡住，超限的文件不给行数（面板显示为空，而不是显示一个假数字）。
 */

import { open, stat } from 'node:fs/promises';
import { join } from 'node:path';

import type { GitLocation, GitRunner } from './types.js';

export interface GitLineStats {
  /** 新增行数；`null` 表示「算不出来」（二进制 / 超大 / 读失败），不是 0。 */
  readonly additions: number | null;
  readonly deletions: number | null;
  /** 二进制文件：`numstat` 给 `-`，面板据此不显示行数。 */
  readonly binary: boolean;
}

export interface NumstatContext {
  readonly runner: GitRunner;
  readonly location: GitLocation;
}

/**
 * 单个未跟踪文件的行数扫描上限（8 MiB）。
 *
 * 超限就不给行数。理由：这是**列表页**的辅助信息，为一个文件阻塞整屏不值得；而
 * 「忽略掉大文件」本来就是用户该做的事，面板给个空值比给个错的更诚实。
 */
const MAX_UNTRACKED_SCAN_BYTES = 8 * 1024 * 1024;

/** 判断二进制时只看开头这么多字节（与 git 自己的启发式同一量级）。 */
const BINARY_PROBE_BYTES = 8000;

/**
 * 解析 `git diff --numstat -z` 的输出。
 *
 * 两种记录形态（**都已实测**）：
 *
 * ```text
 * 普通：  <added>\t<deleted>\t<path>\0
 * 二进制：-\t-\t<path>\0
 * 改名：  <added>\t<deleted>\t\0<old>\0<new>\0    ← 路径字段是空的，后跟两条独立记录
 * ```
 *
 * 改名那条是最容易写错的：`od -c` 下看得很清楚 ——
 *
 * ```text
 *   0 \t 0 \t \0 o l d . t x t \0 n e w . t x t \0
 * ```
 *
 * 即「第三段为空串」，然后 `old` 与 `new` **各占一条 NUL 段**。所以不能假设
 * 「第三段一定是路径」：空路径意味着后面还有两条，要把 stats 同时挂到 `new`
 * （面板按新路径查）与 `old`（rename 行会同时展示两个路径）上。
 *
 * 返回 `repoRelativePath → stats`。
 */
export function parseNumstat(stdout: string): Map<string, GitLineStats> {
  const result = new Map<string, GitLineStats>();
  const parts = stdout.split('\0');

  for (let index = 0; index < parts.length; index += 1) {
    const record = parts[index];
    if (record === undefined || record.length === 0) continue;

    const firstTab = record.indexOf('\t');
    if (firstTab < 0) continue;
    const secondTab = record.indexOf('\t', firstTab + 1);
    if (secondTab < 0) continue;

    const addedRaw = record.slice(0, firstTab);
    const deletedRaw = record.slice(firstTab + 1, secondTab);
    const path = record.slice(secondTab + 1);

    // 二进制：`-` 而不是数字。
    const binary = addedRaw === '-' || deletedRaw === '-';
    const added = binary ? null : Number.parseInt(addedRaw, 10);
    const deleted = binary ? null : Number.parseInt(deletedRaw, 10);
    const stats: GitLineStats = {
      additions: added === null || Number.isNaN(added) ? null : added,
      binary,
      deletions: deleted === null || Number.isNaN(deleted) ? null : deleted,
    };

    if (path.length > 0) {
      result.set(path, stats);
      continue;
    }

    // 改名：路径字段为空，后面两条分别是 old 与 new。两条都挂上 —— 面板的 rename
    // 行会同时显示 `old → new`，无论按哪一侧查都该命中。
    const oldPath = parts[index + 1];
    const newPath = parts[index + 2];
    if (oldPath !== undefined && oldPath.length > 0) result.set(oldPath, stats);
    if (newPath !== undefined && newPath.length > 0) result.set(newPath, stats);
    index += 2;
  }

  return result;
}

/**
 * 数一个文件的行数。
 *
 * 返回 `null` 表示「不该给数字」：二进制、超过扫描上限、读失败。**不是 0** ——
 * 空文件是 `0`，读不到是 `null`，两者在 UI 上必须能区分。
 */
async function countFileLines(absolutePath: string): Promise<number | null> {
  let size: number;
  try {
    const info = await stat(absolutePath);
    if (!info.isFile()) return null;
    size = info.size;
  } catch {
    return null;
  }
  if (size > MAX_UNTRACKED_SCAN_BYTES) return null;

  let handle;
  try {
    handle = await open(absolutePath, 'r');
    const buffer = Buffer.allocUnsafe(size);
    const { bytesRead } = await handle.read(buffer, 0, size, 0);
    const content = buffer.subarray(0, bytesRead);

    // 二进制判定：开头一段里出现 NUL 就当二进制（与 git 的启发式一致）。
    const probe = content.subarray(0, BINARY_PROBE_BYTES);
    if (probe.includes(0)) return null;

    if (content.length === 0) return 0;
    let lines = 0;
    for (const byte of content) {
      if (byte === 0x0a) lines += 1;
    }
    // 最后一行没有换行符时也要算一行（`wc -l` 不算，但编辑器里它确实占一行）。
    if (content[content.length - 1] !== 0x0a) lines += 1;
    return lines;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export interface ReadLineStatsInput {
  /**
   * 要统计的**工作区相对**路径。
   *
   * 传空数组时直接返回空 Map，**不 spawn** —— 面板在没有变更时不该付出一次进程开销。
   */
  readonly workspacePaths: readonly string[];
  /** 其中哪些是未跟踪文件（它们的行数要自己数）。 */
  readonly untrackedPaths?: readonly string[];
}

/**
 * 批量读行数。
 *
 * 已跟踪的走一条 `git diff --numstat HEAD`；未跟踪的逐个自己数。两条路径的结果
 * 合并成一张表，key 是**工作区相对路径**（与 `status.entries[].path` 同一坐标系）。
 */
export async function readLineStats(
  ctx: NumstatContext,
  input: ReadLineStatsInput,
): Promise<Map<string, GitLineStats>> {
  const wanted = new Set(input.workspacePaths);
  if (wanted.size === 0) return new Map();

  const result = new Map<string, GitLineStats>();
  const untracked = new Set(input.untrackedPaths ?? []);

  // ── 已跟踪：一条命令拿全部 ──
  const trackedCount = [...wanted].filter((path) => !untracked.has(path)).length;
  if (trackedCount > 0) {
    try {
      const diffResult = await ctx.runner.run(
        ['--literal-pathspecs', 'diff', '--numstat', '-z', '--no-color', 'HEAD'],
        { cwd: ctx.location.workTree },
      );
      for (const [repoPath, stats] of parseNumstat(diffResult.stdout)) {
        const workspacePath = toWorkspacePath(ctx.location, repoPath);
        if (workspacePath === null || !wanted.has(workspacePath)) continue;
        result.set(workspacePath, stats);
      }
    } catch {
      // 空仓库（无 HEAD）时 `diff HEAD` 会 exit 128。这不是故障：所有文件都算
      // 「未跟踪」，下面那条路径会覆盖它们。所以这里**吞掉**，不向上抛。
    }
  }

  // ── 未跟踪：自己数 ──
  // 目录条目（带尾斜杠）跳过：`node_modules/` 这种聚合条目数行数没有意义，而且
  // 真去遍历子树会变成一次目录扫描，代价完全不成比例。
  for (const workspacePath of untracked) {
    if (workspacePath.endsWith('/') || workspacePath.endsWith('\\')) continue;
    const lines = await countFileLines(
      join(ctx.location.workTree, ctx.location.prefix, workspacePath),
    );
    if (lines === null) continue;
    // 新文件：全是新增，没有删除。
    result.set(workspacePath, { additions: lines, binary: false, deletions: 0 });
  }

  return result;
}

/** 仓库相对 → 工作区相对（与 `repo.ts` 同一口径，这里只需要前缀剥离）。 */
function toWorkspacePath(location: GitLocation, repoRelativePath: string): string | null {
  const prefix = location.prefix;
  if (prefix.length === 0) return repoRelativePath;
  const withSlash = `${prefix}/`;
  if (!repoRelativePath.startsWith(withSlash)) return null;
  return repoRelativePath.slice(withSlash.length);
}
