/**
 * porcelain v2 `-z` 解析器 — 纯函数
 * ────────────────────────────────
 *
 * 输入：`git status --porcelain=v2 -z --branch` 的 **stdout 原文**。
 * 输出：`GitRawStatus`（仓库根相对路径，未做工作区换算 —— 换算归 `repo.ts`）。
 *
 * 为什么不是 v1：v1 的 `XY` 两列被压成 4 个字母、并且按 `\n` 切行。于是
 *
 *  - `UU` 落到 modified、`AU`/`AA` 落到 added —— 冲突在 UI 上彻底消失；
 *  - `MM`（已暂存 + 又有未暂存改动）无法表达；
 *  - 路径里只要出现引号 / 空格 / 换行，切行就错位（v1 还会加 C 风格引号）。
 *
 * `-z` 的记录是 **NUL 终止且从不加引号**的。头部行的终止符则**随版本而异**：
 * 一部分文档与旧实现假设 `# ` 行以 `\n` 结尾，而实测 git 2.56 在 `-z` 下把头部
 * 也写成 NUL 终止（`# branch.oid <oid>\0# branch.head main\0u UU ...\0`）。
 * 因此头部按「`\n` 或 `\0` 中先出现者」剥离 —— 两种输出都必须能解析，否则一旦
 * 版本差异出现，第一条记录会连同最后一行头部一起被当成畸形数据丢掉。
 *
 * 设计约束：
 *  1. 不 spawn、不读 fs、不碰 child_process —— 输入是字符串，输出是数据；
 *  2. 不抛异常：git 输出可能被 `maxStdoutBytes` 截断，残缺记录按「跳过该条」处理，
 *     绝不因为一行畸形而丢掉整份状态；
 *  3. 不做路径换算、不解码八进制转义（`-z` 不转义；执行器已带
 *     `-c core.quotepath=false`）。
 */

import type { GitBranchState, GitConflictKind, GitFileStatus, GitSubmoduleState } from './types.js';

// ─── 输出契约 ──────────────────────────────────────────────────────────────

export interface GitRawChangeEntry {
  /** 仓库根相对路径（未做工作区换算；换算由 repo.ts 负责）。 */
  repoPath: string;
  /** rename/copy 的来源路径（v2 `2` 记录的第二段）。 */
  repoOriginalPath?: string;
  /** X 列（索引 vs HEAD）；`.` 表示该侧无变化 → null。 */
  index: GitFileStatus | null;
  /** Y 列（工作区 vs 索引）；`.` 表示该侧无变化 → null。 */
  worktree: GitFileStatus | null;
  /** 仅 `u` 记录：冲突种类，UI 用它决定「怎么解」而不是只标红。 */
  conflict?: GitConflictKind;
  /** 仅 `1`/`2`/`u` 记录且 sub 字段非 `N...`：子模块内部状态。 */
  submodule?: GitSubmoduleState;
}

export interface GitRawStatus {
  branch: GitBranchState;
  entries: GitRawChangeEntry[];
  /** 条目被 `maxEntries` 截断时为 true（UI 需提示「已截断」）。 */
  truncated?: boolean;
}

export interface ParsePorcelainV2Options {
  /** 条目上限（未跟踪文件可能上万条）。超限时 entries 截断并置 truncated=true。 */
  maxEntries?: number;
}

// ─── 映射表 ────────────────────────────────────────────────────────────────

/**
 * X / Y 单侧字母 → `GitFileStatus`。
 *
 * `.` 表示该侧无变化 → null；未知字母按 `modified` 处理（宁可多显示一条变更，
 * 也不要把用户没看见的改动静默吞掉）。
 */
const SIDE_STATUS: Readonly<Record<string, GitFileStatus>> = {
  M: 'modified',
  T: 'typechanged',
  A: 'added',
  D: 'deleted',
  R: 'renamed',
  C: 'copied',
  U: 'conflicted',
};

/** `u` 记录的 XY 对 → 冲突种类（7 种是 git 的全集）。 */
const CONFLICT_KIND: Readonly<Record<string, GitConflictKind>> = {
  DD: 'both_deleted',
  AU: 'added_by_us',
  UD: 'deleted_by_them',
  UA: 'added_by_them',
  DU: 'deleted_by_us',
  AA: 'both_added',
  UU: 'both_modified',
};

/** `N...` 是「非子模块」的固定值。 */
const NOT_A_SUBMODULE = 'N...';

// ─── 头部终止符 ────────────────────────────────────────────────────────────

/**
 * 找出一条 `# ` 头部行的结尾位置，返回终止符下标（未找到返回 -1）。
 *
 * 取 `\n` 与 `\0` 中**先出现者**：git 在 `-z` 下实测把头部也写成 NUL 终止，
 * 而部分文档 / 旧版本按 `\n` 终止。两种都必须吃下。
 */
function findHeaderEnd(body: string): number {
  const newline = body.indexOf('\n');
  const nul = body.indexOf('\0');
  if (newline < 0) {
    return nul;
  }
  if (nul < 0) {
    return newline;
  }
  return Math.min(newline, nul);
}

// ─── 字段切分 ──────────────────────────────────────────────────────────────

/**
 * 取记录开头的 `count` 个空格分隔字段，剩下的整体作为 path。
 *
 * 不能用 `split(' ')`：路径里可以合法地包含空格（`-z` 不会转义它），
 * 必须按「数固定字段」而不是「切全部」来解析。
 * 字段缺失（输出被截断）时返回 null。
 */
function takeFields(record: string, count: number): { fields: string[]; rest: string } | null {
  const fields: string[] = [];
  let cursor = 0;
  for (let index = 0; index < count; index += 1) {
    const space = record.indexOf(' ', cursor);
    if (space <= cursor) {
      return null;
    }
    fields.push(record.slice(cursor, space));
    cursor = space + 1;
  }
  return { fields, rest: record.slice(cursor) };
}

/** 把 `1` / `2` / `u` 记录拆成 XY、sub 与路径。 */
function readXySubPath(
  record: string,
  fieldCount: number,
): { xy: string; sub: string; path: string } | null {
  const split = takeFields(record, fieldCount);
  if (!split) {
    return null;
  }
  const xy = split.fields[1];
  const sub = split.fields[2];
  if (xy === undefined || sub === undefined || split.rest === '') {
    return null;
  }
  return { xy, sub, path: split.rest };
}

/** 单侧字母映射；空串 / `.` 均视为「该侧无变化」。 */
function mapSide(letter: string): GitFileStatus | null {
  if (letter === '' || letter === '.') {
    return null;
  }
  return SIDE_STATUS[letter] ?? 'modified';
}

/** XY 两列 → { index, worktree }。 */
function readAxes(xy: string): { index: GitFileStatus | null; worktree: GitFileStatus | null } {
  return { index: mapSide(xy.charAt(0)), worktree: mapSide(xy.charAt(1)) };
}

/**
 * sub 字段 → 子模块状态。
 *
 * 非子模块固定为 `N...`（直接省略字段）；子模块为 `S<c><m><u>`，
 * 每个字母为 `.`（false）或任意字母（true）。
 */
function readSubmodule(sub: string): GitSubmoduleState | undefined {
  if (sub === NOT_A_SUBMODULE || sub.charAt(0) !== 'S') {
    return undefined;
  }
  const commit = sub.charAt(1);
  const modified = sub.charAt(2);
  const untracked = sub.charAt(3);
  return {
    commitChanged: commit !== '.',
    modified: modified !== '.',
    untracked: untracked !== '.',
  };
}

// ─── 头部 ──────────────────────────────────────────────────────────────────

/** 可变的 branch 累加器（`GitBranchState` 的字段是 readonly，不能就地写）。 */
interface BranchAccumulator {
  head: string | null;
  oid: string | null;
  upstream?: string;
  ahead?: number;
  behind?: number;
}

/** 解析一条 `# branch.*` 头部行；未知键忽略。 */
function applyHeaderLine(branch: BranchAccumulator, line: string): void {
  const body = line.slice(2); // 去掉 '# '
  const space = body.indexOf(' ');
  if (space < 0) {
    return;
  }
  const key = body.slice(0, space);
  const value = body.slice(space + 1);

  switch (key) {
    case 'branch.oid':
      // `(initial)` = 空仓库还没有 HEAD commit，与「有 oid」必须区分。
      branch.oid = value === '(initial)' ? null : value;
      break;
    case 'branch.head':
      // `(detached)` = 分离 HEAD，没有分支名。
      branch.head = value === '(detached)' ? null : value;
      break;
    case 'branch.upstream':
      branch.upstream = value;
      break;
    case 'branch.ab': {
      // 形如 `+3 -2`。缺失该行 ⇒ ahead/behind 保持 undefined（unknown ≠ 0）。
      const match = /^\+(\d+) -(\d+)$/.exec(value);
      const ahead = match?.[1];
      const behind = match?.[2];
      if (ahead === undefined || behind === undefined) {
        return;
      }
      branch.ahead = Number.parseInt(ahead, 10);
      branch.behind = Number.parseInt(behind, 10);
      break;
    }
    default:
      // `branch.*` 未来新增键（如 `branch.oid <oid>` 之外的变体）静默忽略。
      break;
  }
}

// ─── 主入口 ────────────────────────────────────────────────────────────────

/**
 * 解析 `git status --porcelain=v2 -z --branch` 的 stdout。
 *
 * 纯函数：同样的输入永远得到同样的输出，不读环境、不抛异常。
 * 空输入返回 `{ branch: { head: null, oid: null }, entries: [] }`（调用方据此
 * 判断「还没跑过 status」或「干净仓库」，不需要额外哨兵值）。
 */
export function parsePorcelainV2Z(
  stdout: string,
  options: ParsePorcelainV2Options = {},
): GitRawStatus {
  const maxEntries =
    options.maxEntries !== undefined && Number.isFinite(options.maxEntries)
      ? Math.max(0, Math.trunc(options.maxEntries))
      : undefined;

  const branch: BranchAccumulator = { head: null, oid: null };

  // 头部块先剥掉再按 NUL 切记录：终止符取 `\n` / `\0` 中先出现者（见文件头注释），
  // 否则第一条记录会连同最后一行头部一起被当成畸形数据丢掉。
  let body = stdout;
  while (body.startsWith('# ')) {
    const end = findHeaderEnd(body);
    if (end < 0) {
      // 头部行没有终止符 ⇒ 输出被截断，后面不可能有完整记录。
      body = '';
      break;
    }
    const raw = body.slice(0, end);
    // 防御 Windows 风格的 `\r\n`：git 在 -z 下不产出它，但剥掉更便宜。
    applyHeaderLine(branch, raw.endsWith('\r') ? raw.slice(0, -1) : raw);
    body = body.slice(end + 1);
  }

  const items = body.split('\0');
  const entries: GitRawChangeEntry[] = [];
  let truncated = false;

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (item === undefined || item === '') {
      continue;
    }
    if (maxEntries !== undefined && entries.length >= maxEntries) {
      // 还剩非空记录却没地方放了 —— 这里才叫「截断」；末尾的空串不算。
      truncated = true;
      break;
    }

    const kind = item.charAt(0);
    if (kind === '?' || kind === '!') {
      // `? <path>` / `! <path>`：路径从第 3 个字符开始，可能自带空格。
      const path = item.slice(2);
      if (path === '') {
        continue;
      }
      entries.push({
        repoPath: path,
        index: null,
        worktree: kind === '?' ? 'untracked' : 'ignored',
      });
      continue;
    }

    if (kind === '1' || kind === '2') {
      // `1` 有 8 个前缀字段，`2` 多一个 `<X><score>`。
      const parsed = readXySubPath(item, kind === '1' ? 8 : 9);
      if (!parsed) {
        continue;
      }

      // `2` 记录的 origPath 是**紧随其后的另一个 NUL 终止字段**：
      // 不在这里吃掉它，下一轮循环就会把它当成一条记录（它不以 1/2/u/?/! 开头），
      // 且后续所有记录都会错位一格。
      let repoOriginalPath: string | undefined;
      if (kind === '2') {
        const next = items[index + 1];
        index += 1;
        if (next !== undefined && next !== '') {
          repoOriginalPath = next;
        }
      }

      const axes = readAxes(parsed.xy);
      const submodule = readSubmodule(parsed.sub);
      const entry: GitRawChangeEntry = {
        repoPath: parsed.path,
        index: axes.index,
        // 子模块的 Y 侧统一报 `submodule`（Y 为 `.` 时保持 null —— 那说明
        // 工作树侧没有变化，凭空造一个 submodule 状态会让 UI 折叠出空分组）。
        worktree: submodule && axes.worktree !== null ? 'submodule' : axes.worktree,
      };
      if (repoOriginalPath !== undefined) {
        entry.repoOriginalPath = repoOriginalPath;
      }
      if (submodule) {
        entry.submodule = submodule;
      }
      entries.push(entry);
      continue;
    }

    if (kind === 'u') {
      // `u` 有 10 个前缀字段（比 `1` 多两个 stage oid）。
      const parsed = readXySubPath(item, 10);
      if (!parsed) {
        continue;
      }
      const conflict = CONFLICT_KIND[parsed.xy];
      const entry: GitRawChangeEntry = {
        repoPath: parsed.path,
        // 两侧都是 conflicted：行分组需要它，具体怎么解看 conflict。
        index: 'conflicted',
        worktree: 'conflicted',
      };
      if (conflict !== undefined) {
        entry.conflict = conflict;
      }
      const submodule = readSubmodule(parsed.sub);
      if (submodule) {
        entry.submodule = submodule;
      }
      entries.push(entry);
      continue;
    }

    // 未知记录类型：忽略，保证畸形/未来的输出不会让整份状态失效。
  }

  const result: GitRawStatus = { branch, entries };
  if (truncated) {
    result.truncated = true;
  }
  return result;
}
