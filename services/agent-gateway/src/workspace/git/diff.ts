/**
 * 源代码管理（Git）— 文件级 diff 读取
 * ─────────────────────────────────────
 *
 * 背景（缺陷 D-4，已复现）：旧实现只会跑 `git diff -- <path>`，于是**任何被
 * `git add` 过的文件在面板里都渲染成空 diff**。用户明明改了文件、也点了暂存，
 * 面板却说「没有差异」—— 这不是 git 的问题，而是「比较哪两侧」这个维度从未被
 * 表达出来。git 有四条互不等价的比较轴，本模块把它们显式化：
 *
 * | scope               | 命令                      | 回答的问题                     |
 * | ------------------- | ------------------------- | ------------------------------ |
 * | `worktree-vs-index` | `diff`                    | 还有哪些改动没暂存？           |
 * | `index-vs-head`     | `diff --cached`           | 下一次提交会带上什么？         |
 * | `worktree-vs-head`  | `diff HEAD`               | 相对最后一次提交，净改动是什么？|
 * | `ref-vs-ref`        | `diff <from> <to>`        | 两个提交之间差了什么？         |
 *
 * 另外两件 git 本身不提供、但 UI 必须显示的东西：
 *
 *  1. **未跟踪文件的 patch**：git 对未跟踪文件不产出任何 diff（它们不在索引里，
 *     也没有 HEAD 基线）。这里按 `new file mode 100644` 的形态自行合成，否则新建
 *     文件在面板里永远是一行「无差异」。
 *  2. **字节上限**：`maxBytes` 之外的输出按**整行**截断并置 `truncated`，绝不切断
 *     半行或半个 UTF-8 字符 —— 半行 patch 会让 UI 的行级高亮与滚动定位整体错位。
 *
 * 三条实现约束（与 `types.ts` / `repo.ts` 的分工保持一致）：
 *
 *  - **命令加固只在入参上做**：`--no-color --no-ext-diff -M` 与 `--` 分隔符是强制项，
 *    否则用户在 `.gitconfig` 里配置的 `diff.external` / 颜色开关会污染输出，
 *    以 `-` 开头的文件名会被当成选项；其余加固（`core.quotepath=false` 等）由
 *    `executor.ts` 统一注入，此处不重复。
 *  - **坐标系统一**：入参是**工作区相对**路径，交给 git 之前一律经
 *    `toRepoRelativePath` 换算成**仓库相对**路径，且 git 的 cwd 固定为仓库根
 *    （`location.workTree`）。子目录工作区里混用两个坐标系会 diff 到别的文件。
 *  - **「不存在」与「环境故障」必须区分**：`ls-files --error-unmatch` / `rev-parse
 *    --verify HEAD` 的**常规**失败才表示事实查询结果为「否」；超时 / git 缺失 /
 *    索引锁 / 仓库损坏必须原样上报 —— 否则用户会看到「暂无差异」或「全是新增文件」，
 *    而真实原因是 git 根本没跑起来（见 `NEGATIVE_FACT_ANSWER_CODES`）。
 */

import { open } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { join } from 'node:path';

import { toRepoRelativePath } from './repo.js';
import { GitCommandError, isGitCommandError } from './types.js';
import type { GitErrorCode, GitLocation, GitRunner } from './types.js';

// ─── 公共契约 ──────────────────────────────────────────────────────────────

/** 四个比较轴。语义见文件头表格，彼此**不等价**，不可互相兜底。 */
export type GitDiffScope =
  'worktree-vs-index' | 'index-vs-head' | 'worktree-vs-head' | 'ref-vs-ref';

export interface GitFileDiffRequest {
  readonly scope: GitDiffScope;
  /** 工作区相对路径（本模块负责换算成仓库相对再传给 git）。 */
  readonly path: string;
  /** 仅 `ref-vs-ref` 使用。 */
  readonly fromRef?: string;
  readonly toRef?: string;
  /** 上下文行数（`-U<n>`），默认 3。 */
  readonly contextLines?: number;
  /** patch 字节上限，默认 512 KiB；超出按整行截断并置 `truncated`。 */
  readonly maxBytes?: number;
}

export interface GitFileDiff {
  /** 原样回传请求里的工作区相对路径（不换成仓库相对，UI 用它定位文件树节点）。 */
  readonly path: string;
  readonly scope: GitDiffScope;
  /** unified diff 文本；二进制时为 `''`。 */
  readonly patch: string;
  /** 超过 `maxBytes`。 */
  readonly truncated?: boolean;
  /** 头部含 `Binary files` 或 `GIT binary patch`。 */
  readonly binary?: boolean;
}

// ─── 常量 ──────────────────────────────────────────────────────────────────

/** `-U<n>` 默认值：与 git 自身默认一致，避免「同样的改动在两处看起来不一样」。 */
const DEFAULT_CONTEXT_LINES = 3;

/** patch 默认上限 512 KiB：够看清一次改动的全貌，又不至于把消息体撑爆。 */
const DEFAULT_MAX_BYTES = 512 * 1024;

/**
 * 采集上限。刻意比任何合理的 `maxBytes` 都大一截：这样「是否超限」完全由本模块
 * 按请求值判定，结果可重复；执行器的 `maxStdoutBytes` 截断（保留头部、丢弃尾部、
 * 且不返回标记，见 `executor.ts`）只作为兜底。
 */
const MAX_CAPTURE_BYTES = 8 * 1024 * 1024;

/** 二进制嗅探窗口：git 自己也是看开头若干字节里有没有 NUL。 */
const BINARY_SNIFF_BYTES = 8000;

/** 二进制标记只在 patch 头部出现；限制扫描范围，避免正文恰好含这两个词时误判。 */
const BINARY_HEADER_SCAN_CHARS = 4096;

/** git 对二进制改动的两种头部文案（后者只在 `--binary` 时出现，一并识别）。 */
const BINARY_PATCH_MARKERS: readonly string[] = ['Binary files', 'GIT binary patch'];

/** 「文件末尾没有换行」的标记行，合成 patch 时保持与 git 同款输出。 */
const NO_NEWLINE_MARKER = '\\ No newline at end of file';

/**
 * diff 的强制加固参数。
 *
 *  - `--no-color`：`.gitconfig` 里的 `color.ui=always` 会让输出带 ANSI 转义，
 *    前端按行渲染时全是乱码；
 *  - `--no-ext-diff`：`diff.external` 会劫持输出格式，返回的就不再是 unified diff；
 *  - `-M`：改名检测，让「移动一个文件」显示成 rename 而不是全删全加。
 */
const DIFF_COMMON_ARGS: readonly string[] = Object.freeze(['--no-color', '--no-ext-diff', '-M']);

// ─── 入口 ──────────────────────────────────────────────────────────────────

/**
 * 读取单个文件的 diff。
 *
 * `scope` 决定跑哪条比较轴；`worktree-vs-index` 在 patch 为空时会额外确认文件是否
 * 已进入索引，未进入则合成 new-file patch（见 {@link readUntrackedFileDiff}）。
 *
 * 抛出：
 *  - 路径逃逸工作区 → `toRepoRelativePath` 抛 `GitCommandError`（`unknown`）；
 *  - `ref-vs-ref` 缺 ref / ref 不存在 → `GitCommandError`（`unknown`，消息点名 ref）；
 *  - git 执行失败 / 超时 → 透传执行器分类好的 `GitCommandError`。
 */
export async function readFileDiff(
  runner: GitRunner,
  location: GitLocation,
  request: GitFileDiffRequest,
): Promise<GitFileDiff> {
  const contextLines = normalizeContextLines(request.contextLines);
  const maxBytes = normalizeMaxBytes(request.maxBytes);
  // 工作区相对 → 仓库相对：换算在**入口**统一做，后续所有 argv 都用仓库相对路径。
  // 越界（`../x` / 绝对路径）在这里就抛，绝不会进入 git 进程。
  const repoRelativePath = toRepoRelativePath(location, request.path);

  switch (request.scope) {
    case 'worktree-vs-index':
      return readWorktreeVsIndexDiff(runner, location, request, repoRelativePath, {
        contextLines,
        maxBytes,
      });
    case 'index-vs-head':
      return readIndexVsHeadDiff(runner, location, request, repoRelativePath, {
        contextLines,
        maxBytes,
      });
    case 'worktree-vs-head':
      return readWorktreeVsHeadDiff(runner, location, request, repoRelativePath, {
        contextLines,
        maxBytes,
      });
    case 'ref-vs-ref':
      return readRefVsRefDiff(runner, location, request, repoRelativePath, {
        contextLines,
        maxBytes,
      });
    default:
      throw createUnsupportedScopeError(request.scope);
  }
}

/** 归一后的请求参数，避免各分支重复做校验。 */
interface NormalizedOptions {
  readonly contextLines: number;
  readonly maxBytes: number;
}

// ─── 各比较轴 ──────────────────────────────────────────────────────────────

/**
 * 工作区 vs 索引（`git diff`）：未暂存的改动。
 *
 * 两类「空 patch」必须分开处理：
 *  - 已跟踪且无改动 → 真的没有差异，返回空 patch；
 *  - 未跟踪 → git 本来就不输出，需要合成 new-file patch。
 *
 * 判定顺序刻意是「先跑 diff、空了再问索引」：命中率最高的路径（改了几个已跟踪文件）
 * 只起一个子进程；只有真的拿到空结果时才多花一次 `ls-files`，而这条路径通常
 * 每屏只有一两个文件。
 */
async function readWorktreeVsIndexDiff(
  runner: GitRunner,
  location: GitLocation,
  request: GitFileDiffRequest,
  repoRelativePath: string,
  options: NormalizedOptions,
): Promise<GitFileDiff> {
  const rawPatch = await runGitDiff(
    runner,
    location,
    buildDiffArgv([], options.contextLines, repoRelativePath),
  );
  if (rawPatch !== '') {
    return buildDiffResult(request, rawPatch, options.maxBytes);
  }
  if (await isTrackedInIndex(runner, location, repoRelativePath)) {
    return emptyDiff(request);
  }
  return readUntrackedFileDiff(location, request, repoRelativePath, options.maxBytes);
}

/** 索引 vs HEAD（`git diff --cached`）：下一次提交会带上的改动（D-4 的落点）。 */
async function readIndexVsHeadDiff(
  runner: GitRunner,
  location: GitLocation,
  request: GitFileDiffRequest,
  repoRelativePath: string,
  options: NormalizedOptions,
): Promise<GitFileDiff> {
  const rawPatch = await runGitDiff(
    runner,
    location,
    buildDiffArgv(['--cached'], options.contextLines, repoRelativePath),
  );
  return buildDiffResult(request, rawPatch, options.maxBytes);
}

/**
 * 工作区 vs HEAD（`git diff HEAD`）：相对最后一次提交的净改动。
 *
 * **空仓库退化**：尚无 commit 时 `HEAD` 不存在，`git diff HEAD` 会以
 * `fatal: ambiguous argument 'HEAD'` 失败（分类为 `no_head`），面板就不能显示
 * 「刚 init 的项目里有改动」。此时退化成 `--cached`，语义是「暂存区 vs 空树」——
 * 与 `git diff --cached` 完全一致，是这种情况下唯一有意义的基线。
 *
 * 代价：空仓库里**未暂存**的改动不会被这条轴看到（它们没有基线可比），
 * 需要看未暂存改动时用 `worktree-vs-index`。
 */
async function readWorktreeVsHeadDiff(
  runner: GitRunner,
  location: GitLocation,
  request: GitFileDiffRequest,
  repoRelativePath: string,
  options: NormalizedOptions,
): Promise<GitFileDiff> {
  const revisionArgs = (await hasHeadCommit(runner, location)) ? ['HEAD'] : ['--cached'];
  const rawPatch = await runGitDiff(
    runner,
    location,
    buildDiffArgv(revisionArgs, options.contextLines, repoRelativePath),
  );
  return buildDiffResult(request, rawPatch, options.maxBytes);
}

/**
 * 两个 ref 之间（`git diff <from> <to>`）。
 *
 * 不做「先 `rev-parse --verify` 再 diff」的预检：那会让每次比较多起两个子进程，
 * 而 ref 不存在时 git 自己的报错已经足够定位。这里只在失败时**重新包装**成中文
 * 可读消息并点名两侧 ref —— git 原文形如 `fatal: ambiguous argument 'xxx'`，
 * 对用户毫无指引价值。
 */
async function readRefVsRefDiff(
  runner: GitRunner,
  location: GitLocation,
  request: GitFileDiffRequest,
  repoRelativePath: string,
  options: NormalizedOptions,
): Promise<GitFileDiff> {
  const fromRef = requireRef(request.fromRef, 'fromRef');
  const toRef = requireRef(request.toRef, 'toRef');
  const argv = buildDiffArgv([fromRef, toRef], options.contextLines, repoRelativePath);

  try {
    const rawPatch = await runGitDiff(runner, location, argv);
    return buildDiffResult(request, rawPatch, options.maxBytes);
  } catch (error) {
    // 超时 / git 缺失不是「ref 写错了」，原样上报，别把环境问题说成用户输入问题。
    rethrowUnlessNegativeAnswer(error);
    if (!isGitCommandError(error)) {
      throw error;
    }
    throw new GitCommandError(
      `无法比较两个 ref：${fromRef} → ${toRef}（很可能其中一个不存在）。` +
        `请确认分支名 / 标签 / 提交号后重试；git 原始输出：${error.stderr.trim() || error.message}`,
      {
        argv,
        code: 'unknown',
        exitCode: error.exitCode,
        originalError: error,
        stderr: error.stderr,
      },
    );
  }
}

/** 校验 `ref-vs-ref` 的 ref 入参：缺失时直接报「缺哪个字段」，不猜默认分支。 */
function requireRef(value: string | undefined, field: 'fromRef' | 'toRef'): string {
  if (value === undefined || value.trim() === '') {
    throw new GitCommandError(
      `ref-vs-ref 比较缺少 ${field}：请传入要比较的两个 ref（分支名 / 标签 / 提交号）。`,
      { argv: [], code: 'unknown', exitCode: null },
    );
  }
  return value.trim();
}

// ─── 未跟踪文件：合成 patch ────────────────────────────────────────────────

/**
 * 为未跟踪文件合成 new-file patch。
 *
 * 形态与 git 自己输出的一致（无 `index` 行：未跟踪文件没有 blob oid）：
 *
 * ```
 * diff --git a/<path> b/<path>
 * new file mode 100644
 * --- /dev/null
 * +++ b/<path>
 * @@ -0,0 +1,<N> @@
 * +<line 1>
 * ```
 *
 * 路径**不加引号也不做 C 风格转义**：与执行器注入的 `core.quotepath=false` 同一口径，
 * 否则 `中文.txt` / `with space.txt` 在面板里会显示成 `"\344\270\255..."`。
 *
 * 已知边界（本任务按「不在索引里就算未跟踪」处理）：被 `.gitignore` 忽略的文件
 * 同样不在索引里，因此也会走到这里合成 patch。要区分「忽略」需要额外一次
 * `git check-ignore`，属于调用方（状态面板）的职责 —— 它拿到的 `git status`
 * 快照里已经有 `ignored` 标记，不必在这里再判定一次。
 */
async function readUntrackedFileDiff(
  location: GitLocation,
  request: GitFileDiffRequest,
  repoRelativePath: string,
  maxBytes: number,
): Promise<GitFileDiff> {
  // 至少要读到嗅探窗口，否则 maxBytes 很小时会漏掉 8000 字节以内的 NUL。
  const readLimit = Math.max(BINARY_SNIFF_BYTES, maxBytes + 1);
  const absolutePath = join(location.workTree, repoRelativePath);
  const file = await readCappedFile(absolutePath, readLimit);

  if (file === null) {
    // 磁盘上没有这个路径（已删除 / 是目录 / 不是普通文件）：没有内容可合成。
    return emptyDiff(request);
  }

  const sniffLength = Math.min(BINARY_SNIFF_BYTES, file.bytes.length);
  if (file.bytes.subarray(0, sniffLength).includes(0)) {
    return { binary: true, patch: '', path: request.path, scope: request.scope };
  }

  const assembled = buildNewFilePatch(repoRelativePath, file.bytes.toString('utf8'), maxBytes);
  if (assembled.truncated) {
    return {
      patch: assembled.patch,
      path: request.path,
      scope: request.scope,
      truncated: true,
    };
  }
  return { patch: assembled.patch, path: request.path, scope: request.scope };
}

interface AssembledPatch {
  readonly patch: string;
  readonly truncated: boolean;
}

/**
 * 拼装 new-file patch，并在 `maxBytes` 处按整行截断。
 *
 * 截断时 hunk 头部写的是**实际输出的行数**而不是文件真实行数：unified diff 的 hunk
 * 计数必须与行体一致，否则消费方（含前端行号映射）会把 patch 解析成错位的行。
 * 「这不是完整文件」由 `truncated: true` 表达，不由 hunk 计数表达。
 */
function buildNewFilePatch(
  repoRelativePath: string,
  text: string,
  maxBytes: number,
): AssembledPatch {
  const { endsWithNewline, lines } = splitContentLines(text);
  const headerLines: readonly string[] = [
    `diff --git a/${repoRelativePath} b/${repoRelativePath}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${repoRelativePath}`,
  ];

  let used = headerLines.reduce((total, line) => total + byteCost(line), 0);
  if (lines.length > 0) {
    // 预留 hunk 头部（按最大行数估位数）+ 可能的「无末尾换行」标记，
    // 保证最后拼出来的字节数一定不超过 maxBytes。
    used += byteCost(newFileHunkHeader(lines.length));
    if (!endsWithNewline) {
      used += byteCost(NO_NEWLINE_MARKER);
    }
  }

  const emitted: string[] = [];
  let truncated = false;
  for (const line of lines) {
    const cost = byteCost(`+${line}`);
    if (used + cost > maxBytes) {
      truncated = true;
      break;
    }
    emitted.push(line);
    used += cost;
  }

  const patchLines: string[] = [...headerLines];
  if (lines.length > 0) {
    patchLines.push(newFileHunkHeader(emitted.length));
    for (const line of emitted) {
      patchLines.push(`+${line}`);
    }
    // 只在「读到文件末尾」时才声明无末尾换行；截断时后面还有内容，声明会是假的。
    if (!truncated && !endsWithNewline) {
      patchLines.push(NO_NEWLINE_MARKER);
    }
  }

  return { patch: `${patchLines.join('\n')}\n`, truncated };
}

interface ContentLines {
  readonly lines: readonly string[];
  readonly endsWithNewline: boolean;
}

/**
 * 按 `\n` 切行。
 *
 * **不归一化 `\r\n`**：执行器注入了 `core.autocrlf=false`，diff 要呈现的是工作区
 * 真实字节；把 `\r` 吃掉会让「行尾被改动」这类问题在面板里彻底消失。
 */
function splitContentLines(text: string): ContentLines {
  if (text.length === 0) {
    return { endsWithNewline: false, lines: [] };
  }
  const endsWithNewline = text.endsWith('\n');
  const lines = text.split('\n');
  if (endsWithNewline) {
    // 末尾换行会切出一个空串，它不是一行内容。
    lines.pop();
  }
  return { endsWithNewline, lines };
}

/** 新增文件 hunk 头部：`-0,0` 表示「旧文件 0 行」，`+1,<N>` 表示从第 1 行起 N 行。 */
function newFileHunkHeader(lineCount: number): string {
  return `@@ -0,0 +1,${String(lineCount)} @@`;
}

/** 一行的字节成本（含行尾 `\n`），用于按整行做字节预算。 */
function byteCost(line: string): number {
  return Buffer.byteLength(line, 'utf8') + 1;
}

// ─── 文件读取 ──────────────────────────────────────────────────────────────

interface CappedFile {
  readonly bytes: Buffer;
}

/**
 * 读取文件开头至多 `byteLimit` 字节；路径不存在 / 不是普通文件时返回 `null`。
 *
 * 刻意不用 `readFile`：未跟踪文件可能是一个几百 MB 的产物文件，整读会直接吃掉
 * 网关内存。这里先 `stat` 再按需 `read`，上限之外的内容根本不读。
 */
async function readCappedFile(absolutePath: string, byteLimit: number): Promise<CappedFile | null> {
  const handle = await openForReading(absolutePath);
  if (handle === null) {
    return null;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      return null;
    }
    const limit = Math.min(stat.size, byteLimit);
    const buffer = Buffer.alloc(limit);
    let filled = 0;
    while (filled < limit) {
      const { bytesRead } = await handle.read(buffer, filled, limit - filled, filled);
      if (bytesRead === 0) {
        break;
      }
      filled += bytesRead;
    }
    return { bytes: buffer.subarray(0, filled) };
  } finally {
    await handle.close();
  }
}

/**
 * 打开文件用于读取。
 *
 * 「路径不存在 / 是目录」在未跟踪文件这条路径上是**正常结果**（文件刚被删除、
 * 或者用户点的是目录节点），返回 `null` 让调用方产出空 patch；其余错误（权限、
 * EMFILE、挂载点异常）必须变成带中文指引的错误，而不是悄悄显示「无差异」。
 */
async function openForReading(absolutePath: string): Promise<FileHandle | null> {
  try {
    return await open(absolutePath, 'r');
  } catch (error) {
    const code = errnoCodeOf(error);
    if (code === 'ENOENT' || code === 'EISDIR' || code === 'ENOTDIR') {
      return null;
    }
    const reason = error instanceof Error ? error.message : String(error);
    throw new GitCommandError(
      `无法读取工作区文件 "${absolutePath}"：${reason}。请确认文件权限 / 磁盘状态后重试。`,
      { argv: [], code: 'unknown', exitCode: null, originalError: error },
    );
  }
}

/**
 * 取 `errno` 的 `code`（`ENOENT` / `EISDIR` …）。
 *
 * `code` 不在 `Error` 上，必须走 Node 自带的 `NodeJS.ErrnoException` 收窄；
 * 返回值再按 `string` 复核一次 —— 非 `fs` 抛出的 `Error` 同样会走到这里，
 * 直接信任字段类型会让 `undefined` 漏进下面的比较里。
 */
function errnoCodeOf(error: unknown): string | null {
  if (!(error instanceof Error)) {
    return null;
  }
  const code: unknown = (error as NodeJS.ErrnoException).code;
  return typeof code === 'string' ? code : null;
}

// ─── 事实查询（索引 / HEAD） ──────────────────────────────────────────────

/** 文件是否已在索引里（`ls-files --error-unmatch` 成功即已跟踪）。 */
async function isTrackedInIndex(
  runner: GitRunner,
  location: GitLocation,
  repoRelativePath: string,
): Promise<boolean> {
  try {
    await runner.run(['ls-files', '--error-unmatch', '--', repoRelativePath], {
      cwd: location.workTree,
    });
    return true;
  } catch (error) {
    rethrowUnlessNegativeAnswer(error);
    return false;
  }
}

/** HEAD 是否已存在（空仓库返回 false，而不是抛 `no_head`）。 */
async function hasHeadCommit(runner: GitRunner, location: GitLocation): Promise<boolean> {
  try {
    await runner.run(['rev-parse', '--verify', 'HEAD'], { cwd: location.workTree });
    return true;
  } catch (error) {
    rethrowUnlessNegativeAnswer(error);
    return false;
  }
}

/**
 * 事实查询（索引 / HEAD）的失败里，只有这两个分类能被安全地当成「否定答案」。
 *
 *  - `unknown`：`ls-files --error-unmatch` 的 pathspec 不匹配、`rev-parse --verify`
 *    在无 commit 仓库上的常规失败，都落在这里；
 *  - `no_head`：部分 git 版本上后者的分类（`fatal: ambiguous argument 'HEAD'`）。
 *
 * 其余分类（超时、git 缺失、索引锁、不是仓库、仓库损坏、鉴权、版本过旧）都说明
 * **仓库或环境本身有问题**。把它们当成「否」，一个损坏的仓库就会在面板里显示成
 * 「所有文件都是新增」，用户会照着这份假 diff 去提交 —— 比报错危险得多。
 * `exitCode === null`（超时被杀 / spawn 失败）同样不是答案，必须原样上报。
 */
const NEGATIVE_FACT_ANSWER_CODES: readonly GitErrorCode[] = ['unknown', 'no_head'];

/** 非「否定答案」的失败一律原样抛出（见 `NEGATIVE_FACT_ANSWER_CODES`）。 */
function rethrowUnlessNegativeAnswer(error: unknown): void {
  if (!isGitCommandError(error)) {
    throw error;
  }
  if (error.exitCode === null || !NEGATIVE_FACT_ANSWER_CODES.includes(error.code)) {
    throw error;
  }
}

// ─── 结果装配 ──────────────────────────────────────────────────────────────

/**
 * 把 git 的原始输出装配成 `GitFileDiff`：二进制判定 → 字节截断。
 *
 * 二进制时 `patch` 为空：把 `Binary files a/x and b/x differ` 当文本塞给前端，
 * 只会让代码高亮器把整段当一行渲染，不如直接交给 `binary` 标记走「无法以文本
 * 显示」的空态。
 */
function buildDiffResult(
  request: GitFileDiffRequest,
  rawPatch: string,
  maxBytes: number,
): GitFileDiff {
  if (isBinaryPatch(rawPatch)) {
    return { binary: true, patch: '', path: request.path, scope: request.scope };
  }
  const { text, truncated } = truncateToBytes(rawPatch, maxBytes);
  if (truncated) {
    return { patch: text, path: request.path, scope: request.scope, truncated: true };
  }
  return { patch: text, path: request.path, scope: request.scope };
}

/** 头部是否含二进制标记（只看开头，避免正文恰好含这两个词时误判）。 */
function isBinaryPatch(patch: string): boolean {
  const head = patch.slice(0, BINARY_HEADER_SCAN_CHARS);
  return BINARY_PATCH_MARKERS.some((marker) => head.includes(marker));
}

interface TruncatedText {
  readonly text: string;
  readonly truncated: boolean;
}

/**
 * 按**整行**截断到 `maxBytes` 以内。
 *
 * 逐行累加字节数（`byteCost` 含 `\n`），一旦超限就在上一行边界收手：
 *  - 不会切断多字节字符（按 `\n` 切分天然是字符边界）；
 *  - 不会输出半行（半行会让 UI 的行级高亮 / 折叠计算全部错位）。
 *
 * 单行本身就超过上限（压缩后的 min.js 这类）时返回空 patch + `truncated`：
 * 此时留下任何内容都是半行，不如明确告诉调用方「这是不可展示的大改动」。
 */
function truncateToBytes(text: string, maxBytes: number): TruncatedText {
  const totalBytes = Buffer.byteLength(text, 'utf8');
  // 采集上限也要参与判定：超过采集上限说明真实输出比我们拿到的更长。
  if (totalBytes <= maxBytes && totalBytes < MAX_CAPTURE_BYTES) {
    return { text, truncated: false };
  }

  const kept: string[] = [];
  let used = 0;
  for (const line of text.split('\n')) {
    const cost = byteCost(line);
    if (used + cost > maxBytes) {
      return { text: kept.join('\n'), truncated: true };
    }
    kept.push(line);
    used += cost;
  }
  // 走到这里说明每一行都装下了，超限只可能来自采集上限（真实输出更长）。
  return { text, truncated: true };
}

/** 空 diff（无差异 / 无内容可合成）：不带可选标记，语义是「确实没有差异」。 */
function emptyDiff(request: GitFileDiffRequest): GitFileDiff {
  return { patch: '', path: request.path, scope: request.scope };
}

// ─── 命令构造与执行 ────────────────────────────────────────────────────────

/**
 * 组装 `git diff` 的 argv。
 *
 * 固定形态：`diff <revisionArgs…> --no-color --no-ext-diff -M -U<n> -- <repoRel>`。
 * `--` 是硬性分隔符：`-` 开头的文件名（`-weird.txt`）没有它会被 git 当成选项吃掉。
 */
function buildDiffArgv(
  revisionArgs: readonly string[],
  contextLines: number,
  repoRelativePath: string,
): readonly string[] {
  return [
    'diff',
    ...revisionArgs,
    ...DIFF_COMMON_ARGS,
    `-U${String(contextLines)}`,
    '--',
    repoRelativePath,
  ];
}

/**
 * 跑一条 `git diff` 并返回 stdout。
 *
 * cwd 固定为**仓库根**：pathspec 是仓库相对路径，若 cwd 落在子目录里，git 会把它
 * 解释成「相对于子目录」，子目录工作区就会 diff 到别的文件。
 *
 * `maxStdoutBytes` 用采集上限而不是请求的 `maxBytes`：执行器截断不返回标记，
 * 交给它裁会让本模块失去「是否真的超限」的判断依据。
 */
async function runGitDiff(
  runner: GitRunner,
  location: GitLocation,
  argv: readonly string[],
): Promise<string> {
  const result = await runner.run(argv, {
    cwd: location.workTree,
    maxStdoutBytes: MAX_CAPTURE_BYTES,
  });
  return result.stdout;
}

// ─── 入参校验 ──────────────────────────────────────────────────────────────

/** `contextLines` 默认 3；负数会让 `-U-1` 变成非法选项，直接报错而不是猜。 */
function normalizeContextLines(value: number | undefined): number {
  if (value === undefined) {
    return DEFAULT_CONTEXT_LINES;
  }
  if (!Number.isSafeInteger(value) || value < 0) {
    throw createInvalidRequestError(`contextLines 必须是非负整数（收到 ${String(value)}）。`);
  }
  return value;
}

/** `maxBytes` 默认 512 KiB；超过采集上限时收窄到上限（并因此在结果上置 `truncated`）。 */
function normalizeMaxBytes(value: number | undefined): number {
  if (value === undefined) {
    return DEFAULT_MAX_BYTES;
  }
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw createInvalidRequestError(`maxBytes 必须是大于 0 的整数（收到 ${String(value)}）。`);
  }
  return Math.min(value, MAX_CAPTURE_BYTES);
}

/** 入参非法统一归到 `unknown`：这不是仓库状态，不能落到 `repo_corrupt` 之类空态。 */
function createInvalidRequestError(message: string): GitCommandError {
  return new GitCommandError(message, { argv: [], code: 'unknown', exitCode: null });
}

/** `switch` 的兜底分支：类型上不可达，用于抵御 JS 调用方传入野值。 */
function createUnsupportedScopeError(scope: never): GitCommandError {
  return new GitCommandError(
    `不支持的 diff 比较范围（${String(scope)}）。` +
      `可用值：worktree-vs-index / index-vs-head / worktree-vs-head / ref-vs-ref。`,
    { argv: [], code: 'unknown', exitCode: null },
  );
}
