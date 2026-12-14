/**
 * 源代码管理（Git）— 代码块（hunk）级暂存 / 取消暂存
 * ─────────────────────────────────────────────────
 *
 * 产品动机：VS Code 的核心心智模型之一是「只暂存这个文件的一半」。落到 git 上，
 * 这件事没有专用命令 —— 只能构造一份**只包含所选代码块**的补丁，再用
 * `git apply --cached` 把它落到索引上（反向就是 `--reverse`）。本模块就是那台
 * 「构造补丁并喂给 git」的机器。
 *
 * 三条必须守住的实现约束：
 *
 *  1. **块头一个字都不许改**。只应用一个子集时，块头里 `@@ -a,b +c,d @@` 的行号与
 *     真实落点必然对不上（前面的代码块被跳过了）。正确做法是把块头**原样**抄进新
 *     补丁，交给 `git apply --recount` 按偏移量重算；任何「顺手重编号」都会把补丁
 *     打到错误的行上，而 git 不会报错 —— 它会安静地改坏索引。
 *  2. **下标是「相对当前 patch」的，不是稳定 ID**。暂存第 0 块之后，工作区 patch
 *     里只剩原先的第 1 块，它的下标变成 0。因此每次写操作都在**同一份刚读到的
 *     patch** 上校验下标（越界即抛错），调用方必须在每次写之后重新 `readFileHunks`。
 *     这是本模块最容易踩的时序坑，宁可显式失败也不猜。
 *  3. **一次调用只起一次 `git apply`**。多个下标合并进同一份补丁：它们在原 patch
 *     里是互相自洽的（偏移量按同一基线计算），拆成多次反而要自己维护中间态。
 *
 * 路径映射：`git apply` **从补丁文本里读路径**，不接受 pathspec，所以这里既不传
 * `--` 也不传任何路径参数 —— 补丁头里的 `a/<repoRel>` / `b/<repoRel>` 由
 * `diff.ts` 经 `repo.ts` 的 `toRepoRelativePath` 生成，已经是**仓库根相对**路径。
 * 执行目录固定为 `location.workTree`（仓库根）：`git apply` 默认按 `-p1` 剥掉
 * `a/` `b/` 前缀，前缀与 cwd 一起决定了落点，cwd 漂到子目录就会找不到文件。
 *
 * 刻意**不做**的事：
 *
 *  - **不做行级（line-level）暂存**：那需要按行重写块体并自己维护 `+c,d` 计数，
 *    属于 P2 的独立议题；
 *  - **不加锁、不读状态快照**：索引串行化由调用方（路由层）在「读 + 写」整段外面
 *    用 `locks.ts` 处理，本层每条操作本身就是一次批量命令。
 */

import { readFileDiff } from './diff.js';
import { GitCommandError, isGitCommandError } from './types.js';
import type { GitFileDiff } from './diff.js';
import type { GitWriteContext } from './write.js';

// ─── 公共契约 ──────────────────────────────────────────────────────────────

/** 支持按代码块操作的比较轴：一个「还能暂存什么」，一个「已经暂存了什么」。 */
export type HunkScope = 'worktree-vs-index' | 'index-vs-head';

export interface GitHunk {
  /** 0 基下标，与 `git diff` 输出中的 @@ 块顺序一致。 */
  readonly index: number;
  /** 原始 `@@ -a,b +c,d @@` 行（含 git 附带的行首上下文文字）。 */
  readonly header: string;
  readonly addedLines: number;
  readonly removedLines: number;
  /** 该块在原文件（新侧）的起始行；用于 UI 排序与展示。 */
  readonly newStart: number;
  readonly newLines: number;
}

// ─── 常量 ──────────────────────────────────────────────────────────────────

/**
 * 块头解析：只认 unified diff 的标准形态 `@@ -a,b +c,d @@`。
 *
 * 刻意用严格锚定的前缀匹配而不是 `split(' ')`：块头尾部可以带 git 附上的行首
 * 上下文（如 `@@ -37,7 +37,7 @@ TWO`），也可能只有单侧计数（`@@ -1 +1 @@`）。
 * 正则同时容纳这两点，一旦格式不认识就**不把该行当块头**，绝不猜。
 */
const HUNK_HEADER_PATTERN = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** 下一个文件 diff 段的起始行；同一份 patch 理论上只有一个文件，这里做防御性收边。 */
const DIFF_HEADER_PREFIX = 'diff --git ';

/** 「文件末尾没有换行」的标记行：不是内容行，不参与增删计数。 */
const NO_NEWLINE_MARKER = '\\ No newline at end of file';

/**
 * `git apply` 的基础参数。
 *
 *  - `--cached`：只写索引，工作区一个字节都不动（暂存 / 取消暂存的语义要求）；
 *  - `--unidiff-zero`：允许零上下文的块（`-U0` 的 patch 不会被拒）；
 *  - `--recount`：**关键项**。子集应用时块头行号与真实落点必然错位，由 git 按
 *    块体重算计数，而不是让我们重编号。
 */
const APPLY_BASE_ARGS: readonly string[] = Object.freeze([
  'apply',
  '--cached',
  '--unidiff-zero',
  '--recount',
]);

/** 反向应用：把选中的块从索引里撤下来（工作区不变）。 */
const REVERSE_ARG = '--reverse';

/** 补丁走 stdin 的占位路径。它不是真实文件，只是让 `git apply` 从 stdin 读。 */
const STDIN_PATCH_ARG = '-';

/** 纯函数抛错时的占位 argv：这不是某条命令的失败，而是调用方输入 / 文件形态的问题。 */
const CALLER_GUARD_ARGV: readonly string[] = ['hunk-guard'];

// ─── 入口：读取 ────────────────────────────────────────────────────────────

/**
 * 读取某个文件指定 scope 下的代码块列表（含完整 patch 文本，供前端渲染时复用）。
 *
 * 读取一律委托 `diff.ts` 的 `readFileDiff`：比较轴语义（`worktree-vs-index` =
 * 还能暂存什么、`index-vs-head` = 已暂存了什么）与未跟踪文件的合成 patch 都在
 * 那里收口，本模块不再自己拼 `git diff` 命令。
 *
 * 抛出：
 *  - 二进制文件 → `GitCommandError`（`unknown`，中文提示按块暂存不可用）；
 *  - 路径越界 / 无此文件 / git 执行失败 → 原样透传 `readFileDiff` 的错误。
 */
export async function readFileHunks(
  ctx: GitWriteContext,
  path: string,
  scope: HunkScope,
): Promise<{ readonly hunks: GitHunk[]; readonly patch: string }> {
  const snapshot = await readHunkSnapshot(ctx, { path, scope });
  return { hunks: snapshot.blocks.map(toGitHunk), patch: snapshot.diff.patch };
}

// ─── 入口：写 ──────────────────────────────────────────────────────────────

/**
 * 把指定代码块加入暂存区（等价 VS Code 的「暂存此代码块」）。
 *
 * `hunkIndexes` 必须是**刚读到的 `worktree-vs-index` patch** 里的下标：本函数内部
 * 会重新读一次 patch 再校验，因此上一次暂存之后旧下标已经失效（会抛越界，而不是
 * 悄悄打到别的位置）。
 *
 * 未跟踪文件：读取侧合成的 new-file patch 只有一块，`git apply --cached` 会把整个
 * 文件写进索引 —— 这是这种情况下唯一有意义的语义（没有可比较的基线，谈不上「一半」）。
 */
export async function stageHunks(
  ctx: GitWriteContext,
  input: { readonly path: string; readonly hunkIndexes: readonly number[] },
): Promise<void> {
  await applySelectedHunks(ctx, input, 'worktree-vs-index', false);
}

/**
 * 从暂存区撤销指定代码块（工作区内容不变）。
 *
 * 下标相对**刚读到的 `index-vs-head` patch**。实现是同一份补丁加 `--reverse`：
 * 把「加进索引的那些改动」反向应用回去，索引回到 HEAD 的样子，工作区不受影响。
 *
 * 已暂存的新增文件同样可用：`index-vs-head` 给出的是「新增文件」那一块，反向应用
 * 就把它从索引里摘掉，文件本身仍留在工作区（状态回到未跟踪）。
 */
export async function unstageHunks(
  ctx: GitWriteContext,
  input: { readonly path: string; readonly hunkIndexes: readonly number[] },
): Promise<void> {
  await applySelectedHunks(ctx, input, 'index-vs-head', true);
}

// ─── 内部：快照 ────────────────────────────────────────────────────────────

/** 解析后的单个代码块：`rawLines` 是块头 + 块体的**原文**，供拼装补丁时逐字复用。 */
interface ParsedHunk extends GitHunk {
  readonly rawLines: readonly string[];
}

/** 一次读取的结果：diff 原文（给前端）+ 头部行 + 代码块。 */
interface HunkSnapshot {
  readonly diff: GitFileDiff;
  readonly headerLines: readonly string[];
  readonly blocks: readonly ParsedHunk[];
}

/** 读 diff → 拦掉不可按块处理的文件 → 解析。三个入口共用同一条路径。 */
async function readHunkSnapshot(
  ctx: GitWriteContext,
  request: { readonly path: string; readonly scope: HunkScope },
): Promise<HunkSnapshot> {
  const diff = await readFileDiff(ctx.runner, ctx.location, {
    path: request.path,
    scope: request.scope,
  });
  assertTextualDiff(diff, request);
  const parsed = parseUnifiedPatch(diff.patch);
  return { blocks: parsed.blocks, diff, headerLines: parsed.headerLines };
}

/**
 * 二进制文件没有行，就没有「代码块」这个粒度。
 *
 * 必须在拼补丁**之前**拦下：二进制 diff 的 `patch` 是空串（`binary: true`），硬走
 * `git apply` 只会得到一句 `patch does not apply` —— 对用户毫无指引价值。
 */
function assertTextualDiff(
  diff: GitFileDiff,
  request: { readonly path: string; readonly scope: HunkScope },
): void {
  if (diff.binary !== true) return;
  throw new GitCommandError(
    `二进制文件无法按代码块（hunk）暂存：${request.path} 不是文本文件，` +
      `没有可按块拆分的行。请改用整文件暂存（暂存 / 取消暂存该文件）。`,
    { argv: CALLER_GUARD_ARGV, code: 'unknown', exitCode: null },
  );
}

// ─── 内部：解析 ────────────────────────────────────────────────────────────

/**
 * 把 unified diff 文本拆成「文件头部行」+「代码块」。
 *
 * 头部行 = 第一个 `@@` 之前的全部行（`diff --git` / `index` / `new file mode` /
 * `---` / `+++`，以及改名、复制、模式变更等附加行）。**不做白名单过滤**：git 对
 * 不同场景会输出不同的头部行组合，把不认识的丢掉会让补丁失去语义（例如丢掉
 * `new file mode` 后，`git apply --cached` 就不再创建索引条目）。
 */
function parseUnifiedPatch(patch: string): {
  readonly headerLines: readonly string[];
  readonly blocks: readonly ParsedHunk[];
} {
  const lines = patch.split('\n');
  // patch 以换行结尾时 split 会多出一个空串；它不是补丁内容（保留会让块体多一行）。
  if (lines.at(-1) === '') lines.pop();

  const headerLines: string[] = [];
  let cursor = 0;

  while (cursor < lines.length) {
    const line = lines[cursor];
    if (line === undefined) break;
    if (HUNK_HEADER_PATTERN.test(line)) break;
    headerLines.push(line);
    cursor += 1;
  }

  const blocks: ParsedHunk[] = [];
  while (cursor < lines.length) {
    const header = lines[cursor];
    if (header === undefined) break;
    const match = HUNK_HEADER_PATTERN.exec(header);
    if (match === null) {
      // 块之间的游离行（理论上不存在）：跳过，而不是把整份 patch 判为不可用。
      cursor += 1;
      continue;
    }

    const rawLines: string[] = [header];
    cursor += 1;
    while (cursor < lines.length) {
      const bodyLine = lines[cursor];
      if (bodyLine === undefined) break;
      // 下一个块的块头 / 下一个文件的 diff 段 → 当前块到此为止。
      if (HUNK_HEADER_PATTERN.test(bodyLine) || bodyLine.startsWith(DIFF_HEADER_PREFIX)) break;
      rawLines.push(bodyLine);
      cursor += 1;
    }
    blocks.push(buildParsedHunk(blocks.length, match, rawLines));
  }

  return { blocks, headerLines };
}

/**
 * 由块头正则与块体原文算出结构化代码块。
 *
 * 增删计数只数**块体**行：`+++` / `---` 这类文件头部早已在 `headerLines` 里，
 * 不会进入这里（块体内以 `+` 开头的行必然是新增内容，哪怕内容本身以 `++` 开头）。
 * `\ No newline at end of file` 是标记而非内容，不计入任何一侧。
 */
function buildParsedHunk(
  index: number,
  match: RegExpExecArray,
  rawLines: readonly string[],
): ParsedHunk {
  const header = rawLines.at(0);
  const newStartGroup = match[3];
  if (header === undefined || newStartGroup === undefined) {
    throw new GitCommandError(
      `无法解析代码块头部（期望 @@ -a,b +c,d @@ 形态）：${String(header)}`,
      { argv: CALLER_GUARD_ARGV, code: 'unknown', exitCode: null },
    );
  }
  // `,1` 会被 git 省略（`@@ -3 +3 @@`），缺省即 1 行。
  const newLinesGroup = match[4];
  const newStart = Number.parseInt(newStartGroup, 10);
  const newLines = newLinesGroup === undefined ? 1 : Number.parseInt(newLinesGroup, 10);

  let addedLines = 0;
  let removedLines = 0;
  for (const line of rawLines.slice(1)) {
    if (line === NO_NEWLINE_MARKER) continue;
    if (line.startsWith('+')) addedLines += 1;
    else if (line.startsWith('-')) removedLines += 1;
  }

  return { addedLines, header, index, newLines, newStart, rawLines, removedLines };
}

/** 内部结构 → 公共结构（丢掉 `rawLines`，避免把补丁原文当数据抛给前端）。 */
function toGitHunk(block: ParsedHunk): GitHunk {
  return {
    addedLines: block.addedLines,
    header: block.header,
    index: block.index,
    newLines: block.newLines,
    newStart: block.newStart,
    removedLines: block.removedLines,
  };
}

// ─── 内部：应用 ────────────────────────────────────────────────────────────

/**
 * 暂存 / 取消暂存的共同实现：读快照 → 校验下标 → 拼子集补丁 → 一次 `git apply`。
 *
 * 顺序不可调换：**先读**才可能有正确的下标上限；**先校验**才不会把越界下标变成
 * 一份打到别处的补丁。
 */
async function applySelectedHunks(
  ctx: GitWriteContext,
  input: { readonly path: string; readonly hunkIndexes: readonly number[] },
  scope: HunkScope,
  reverse: boolean,
): Promise<void> {
  const requested = normalizeHunkIndexes(input.hunkIndexes);
  // 空下标是纯 no-op：连 diff 都不读，一次子进程都不起。
  if (requested.length === 0) return;

  const snapshot = await readHunkSnapshot(ctx, { path: input.path, scope });
  const available = snapshot.blocks.length;
  for (const index of requested) {
    if (!Number.isInteger(index) || index < 0 || index >= available) {
      throw createOutOfRangeError(index, available, scope);
    }
  }
  assertNotTruncated(snapshot.diff, input.path);

  const patch = buildApplyPatch(snapshot, requested);
  const argv = reverse
    ? [...APPLY_BASE_ARGS, REVERSE_ARG, STDIN_PATCH_ARG]
    : [...APPLY_BASE_ARGS, STDIN_PATCH_ARG];

  try {
    // 补丁走 stdin：既不经过 shell，也不在磁盘上留下临时文件（临时文件在只读目录 /
    // 沙箱里会失败，而 stdin 永远可用）。
    await ctx.runner.run(argv, { cwd: ctx.location.workTree, stdin: patch });
  } catch (error) {
    throw toApplyFailure(error, {
      indexes: requested,
      path: input.path,
      reverse,
      scope,
    });
  }
}

/**
 * 拼出一份**只含所选代码块**的补丁：头部行 + 所选块的原文，逐字复用。
 *
 * 头部行必须原样带上：少了 `---` / `+++`，`git apply` 认不出改哪个文件；少了
 * `new file mode` / `deleted file mode`，索引条目的创建 / 删除语义就丢了。
 * 块体也原样带上 —— 见文件头约束 1（不许重编号）。
 */
function buildApplyPatch(snapshot: HunkSnapshot, selected: readonly number[]): string {
  const wanted = new Set(selected);
  const lines: string[] = [...snapshot.headerLines];
  for (const block of snapshot.blocks) {
    if (!wanted.has(block.index)) continue;
    lines.push(...block.rawLines);
  }
  // 末尾必须有换行：unified diff 的最后一行同样以 `\n` 结束，缺了它 git 会把最后
  // 一行当作被截断的内容。
  return `${lines.join('\n')}\n`;
}

/** 去重 + 升序：补丁里的块顺序由 `buildApplyPatch` 决定，这里只保证校验稳定。 */
function normalizeHunkIndexes(indexes: readonly number[]): number[] {
  return [...new Set(indexes)].sort((left, right) => left - right);
}

/**
 * 越界下标一律抛错，不做「取最近的合法块」这类兜底。
 *
 * 下标只在一份 patch 内有效：暂存一块之后 patch 被重算，旧下标指向的是**另一个**
 * 代码块。悄悄兜底会把用户在 A 处点的「暂存」落到 B 处，而且 git 不会报错。
 */
function createOutOfRangeError(
  index: number,
  available: number,
  scope: HunkScope,
): GitCommandError {
  return new GitCommandError(
    `代码块下标 ${String(index)} 超出范围：该文件在 ${scope} 上当前只有 ${String(available)} 个代码块` +
      `（下标从 0 开始）。暂存 / 取消暂存后 patch 会重算，请重新读取差异再操作。`,
    { argv: CALLER_GUARD_ARGV, code: 'unknown', exitCode: null },
  );
}

/**
 * 超限截断的 patch 不能用来暂存。
 *
 * `readFileDiff` 在超过 `maxBytes` 时按整行截断并置 `truncated`：此时后半段的代码块
 * 根本不在文本里，拿去应用只会得到一份残缺补丁（或被 git 拒绝在中间某块）。宁可
 * 明确拒绝，也不要让用户以为「暂存成功」。
 */
function assertNotTruncated(diff: GitFileDiff, path: string): void {
  if (diff.truncated !== true) return;
  throw new GitCommandError(
    `文件改动过大，diff 已被截断，无法按代码块暂存：${path}。` +
      `请改用整文件暂存，或先把改动拆小后重试。`,
    { argv: CALLER_GUARD_ARGV, code: 'unknown', exitCode: null },
  );
}

interface ApplyFailureDetail {
  readonly path: string;
  readonly indexes: readonly number[];
  readonly scope: HunkScope;
  readonly reverse: boolean;
}

/**
 * 包装 `git apply` 的失败：**只改 `message`，不动 `code`**。
 *
 * 错误码是 UI 契约（超时 / git 缺失不该被说成「补丁不合法」），而这里的核心信息
 * 是「为什么补丁被拒」—— 绝大多数情况是下标过期（或用户同时改了文件）。git 原文
 * 形如 `error: patch failed: f.txt:37`，单独看无法定位到「该刷新了」。
 */
function toApplyFailure(error: unknown, detail: ApplyFailureDetail): Error {
  if (!isGitCommandError(error)) {
    return error instanceof Error ? error : new Error(String(error));
  }
  const headline = detail.reverse ? '按代码块取消暂存失败' : '按代码块暂存失败';
  const parts = [
    `${headline}：git apply 拒绝了这份子集补丁（文件：${detail.path}，` +
      `代码块：${detail.indexes.join(', ')}，比较轴：${detail.scope}）。`,
    '常见原因：代码块下标已过期（暂存后 patch 会重算，请重新读取差异），' +
      '或文件在操作期间被再次修改。',
  ];
  const stderrTail = error.stderr.trim();
  if (stderrTail !== '') {
    parts.push(`git 原始输出：${stderrTail}`);
  }
  return new GitCommandError(parts.join('\n'), {
    argv: error.argv,
    code: error.code,
    exitCode: error.exitCode,
    originalError: error,
    stderr: error.stderr,
  });
}
