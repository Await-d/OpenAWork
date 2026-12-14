/**
 * 源代码管理（Git）— 提交历史与 blame
 * ────────────────────────────────────
 *
 * 面板的「历史」子视图与编辑器里的行级 blame 都从这里取数。两条共同约束：
 *
 *  1. **分页而不是全量**。`git log` 在长仓库上是几千行输出，一次拉回既慢又占内存，
 *     而面板一屏只显示十几条。分页键是 `(commitHash, 记录序号)` 而不是 `--skip`：
 *     `--skip` 在有新提交插入时会漂移（翻页途中 agent 提交一次，第二页就会漏掉一条
 *     或重复一条），与本仓库 `session-list-cursor.ts` 踩过的坑完全同源。
 *  2. **blame 只取可见区间**。对整个文件跑 `git blame` 在 5000 行的文件上要几秒，
 *     而用户只看得到 40 行。`-L <start>,<end>` 是唯一正确的做法。
 *
 * 分隔符选择：提交之间用 `\u001e`（Record Separator），字段之间用 `\u001f`
 * （Unit Separator）。这两个字符**不可能**出现在提交信息、作者名、文件名里
 * （`git commit` 会拒绝含控制字符的 author/committer 名，而提交信息里即使有
 * 也不会是这两个 —— 除非用户刻意构造）。相比 `--format='%H|%s'` 用 `|`，
 * 这能正确处理「提交信息里带竖线」这一常见情况（`fix: a|b` 完全合法）。
 */

import { toWorkspaceRelativePath } from './repo.js';
import type { GitFileStatus } from './types.js';
import { GitCommandError } from './types.js';
import type { GitWriteContext } from './write.js';

// ─── 公开契约 ──────────────────────────────────────────────────────────────

/** 一条提交记录。 */
export interface GitCommitEntry {
  /** 完整 hash（分页与 diff 需要它）。 */
  readonly hash: string;
  /** 短 hash（7–8 位，UI 展示用）。 */
  readonly shortHash: string;
  /** 提交信息首行。 */
  readonly subject: string;
  /** 作者名。 */
  readonly authorName: string;
  /** 作者邮箱。 */
  readonly authorEmail: string;
  /** 作者时间（ISO 8601，带时区）。 */
  readonly authorDate: string;
  /** 父提交 hash 列表；根提交为空数组，合并提交有多于一个。 */
  readonly parents: readonly string[];
  /** 引用装饰（`HEAD -> main` / `origin/main` / `tag: v1`）。为空时不展示。 */
  readonly refs: readonly string[];
}

export interface GitLogPage {
  readonly commits: readonly GitCommitEntry[];
  /**
   * 下一页游标：`{hash, index}` 的紧凑编码。
   *
   * `null` 表示没有更多。用「上一页最后一条的位置」而不是 `--skip`，
   * 理由见文件头：`--skip` 在新提交插入时会漂移。
   */
  readonly nextCursor: string | null;
}

/** 一行 blame 的结果。 */
export interface GitBlameLine {
  /** 1 基行号（与编辑器一致）。 */
  readonly line: number;
  readonly commit: string;
  readonly shortCommit: string;
  readonly authorName: string;
  readonly authorDate: string;
  /** 该行的原始内容（不含换行）。 */
  readonly content: string;
  /** 该行来自未提交的工作区改动（blame 输出中的全零 hash）。 */
  readonly uncommitted: boolean;
}

export interface GitBlameResult {
  readonly lines: readonly GitBlameLine[];
  /** 请求区间是否被文件实际行数截断。 */
  readonly clamped: boolean;
}

// ─── 常量 ──────────────────────────────────────────────────────────────────

/** 单页提交数。20 条足够填满面板一屏，又不会让首屏等太久。 */
const DEFAULT_LOG_PAGE_SIZE = 20;

/** 上限。调用方传更大的值时按上限夹住，避免一次拉回整个仓库历史。 */
const MAX_LOG_PAGE_SIZE = 100;

/** 单次 blame 的行数上限（区间长度）。 */
const MAX_BLAME_LINES = 400;

/** 提交记录分隔符 / 字段分隔符。理由见文件头。 */
const RECORD_SEP = '\u001e';
const FIELD_SEP = '\u001f';

/**
 * `git log` 的格式串。
 *
 * `%x1e` / `%x1f` 是 git 的十六进制转义，最终输出就是那两个控制字符。
 * `--no-color` + `--no-decorate` 是必需的：装饰会把 `%d` 变成 `(HEAD -> main, origin/main)`，
 * 而我们自己用 `%D`（无括号、无颜色）再拆。
 */
const LOG_FORMAT = ['%H', '%h', '%s', '%an', '%ae', '%aI', '%P', '%D'].join('%x1f');

const LOG_BASE_ARGV: readonly string[] = [
  'log',
  '--no-color',
  `--format=${RECORD_SEP}${LOG_FORMAT}`,
];

/**
 * blame 的 porcelain 格式（逐行元数据，字段固定）。
 *
 * **不能加 `--no-color`**：`git blame` 没有这个通用选项，它只认
 * `--no-color-lines` / `--no-color-by-age`，直接传会报
 * `error: ambiguous option: no-color`（实测）。porcelain 格式本身就不带颜色，
 * 不需要额外关闭。
 */
const BLAME_ARGV_BASE: readonly string[] = ['blame', '--line-porcelain'];

const CALLER_GUARD_ARGV: readonly string[] = ['history-guard'];

// ─── 解析 ──────────────────────────────────────────────────────────────────

/**
 * 解析 `git log` 输出。
 *
 * 每条记录以 `\u001e` 开头（格式串把它放在最前面），因此按 `\u001e` 切开后
 * 第 0 段是空串（或 `--graph` 之类的残留），从第 1 段开始才是记录。
 *
 * `%P`（父提交）与 `%D`（装饰）用空格分隔；装饰里可能含 `, `（多个引用），
 * 因此拆装饰要先按 `, ` 再按 `->` 处理 `HEAD -> main`。
 */
export function parseGitLog(stdout: string): GitCommitEntry[] {
  const commits: GitCommitEntry[] = [];
  for (const record of stdout.split(RECORD_SEP)) {
    const trimmed = record.trim();
    if (trimmed.length === 0) continue;
    const fields = trimmed.split(FIELD_SEP);
    if (fields.length < 8) continue;
    const [hash, shortHash, subject, authorName, authorEmail, authorDate, parentsRaw, refsRaw] =
      fields;
    if (hash === undefined || hash.length === 0) continue;

    commits.push({
      hash,
      shortHash: shortHash ?? hash.slice(0, 8),
      subject: subject ?? '',
      authorName: authorName ?? '',
      authorEmail: authorEmail ?? '',
      authorDate: authorDate ?? '',
      parents: (parentsRaw ?? '').split(' ').filter((parent) => parent.length > 0),
      refs: splitRefDecorations(refsRaw ?? ''),
    });
  }
  return commits;
}

/**
 * 拆 `%D` 的装饰串。
 *
 * 真实形态：`HEAD -> main, origin/main, tag: v1.0.0`。
 * 只做「按 `, ` 切」，再对 `HEAD -> x` 取 `x` —— 保留 `tag:` 前缀（那是有效信息，
 * 直接展示比我们重新拼更准）。
 */
function splitRefDecorations(raw: string): string[] {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return [];
  return trimmed
    .split(', ')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

/**
 * 解析 `--line-porcelain` 的 blame 输出。
 *
 * 每条记录的第一行是 `<hash> <origLine> <finalLine> [<groupSize>]`，
 * 之后是若干 `key value` 行，最后一行以 `\t` 开头（原始内容）。
 *
 * **全零 hash 表示「未提交」**：工作区有未提交改动时，那些行会以
 * `0000000000000000000000000000000000000000` 出现，author 是 `Not Committed Yet`。
 * 必须单独标记 —— 否则 UI 会把它们显示成某个真实提交的 blame，那是错误信息。
 */
export function parseGitBlame(stdout: string): GitBlameLine[] {
  const lines: GitBlameLine[] = [];
  let current:
    | {
        commit: string;
        line: number;
        authorName: string;
        authorDate: string;
        content: string;
      }
    | undefined;

  for (const raw of stdout.split('\n')) {
    if (raw.startsWith('\t')) {
      if (current !== undefined) {
        lines.push({
          line: current.line,
          commit: current.commit,
          shortCommit: current.commit.slice(0, 8),
          authorName: current.authorName,
          authorDate: current.authorDate,
          content: raw.slice(1),
          uncommitted: /^0+$/.test(current.commit),
        });
        current = undefined;
      }
      continue;
    }

    const header = /^([0-9a-f]{40})\s+\d+\s+(\d+)/.exec(raw);
    if (header !== null) {
      current = {
        commit: header[1] ?? '',
        line: Number(header[2]),
        authorName: '',
        authorDate: '',
        content: '',
      };
      continue;
    }

    if (current === undefined) continue;
    if (raw.startsWith('author ')) {
      current.authorName = raw.slice('author '.length);
      continue;
    }
    if (raw.startsWith('author-time ')) {
      // porcelain 给的是 Unix 秒，转成 ISO 让前端统一按字符串渲染。
      const seconds = Number(raw.slice('author-time '.length));
      if (Number.isFinite(seconds)) {
        current.authorDate = new Date(seconds * 1000).toISOString();
      }
    }
  }

  return lines;
}

// ─── 游标 ──────────────────────────────────────────────────────────────────

/**
 * 游标编码：`<hash>:<index>`。
 *
 * `index` 是「上一页最后一条在其所在页里的偏移」。`git log` 支持 `^<hash>` 排除语法，
 * 但更稳的做法是：下一页从「上一页最后一条的父提交」开始（`<hash>^@` 展开全部父）。
 * 合并提交有多个父，`^@` 能一次全排除，`^<hash>` 只排除第一个 —— 后者在合并历史里
 * 会重复展示另一条分支的提交。
 *
 * 编码里带 `index` 只是为了让「同一 hash 出现在不同页」时游标仍然不同（避免前端
 * 把两页当成同一页缓存）。真正的翻页语义只依赖 hash。
 */
export function encodeLogCursor(hash: string, index: number): string {
  return `${hash}:${index}`;
}

export function decodeLogCursor(cursor: string): { hash: string; index: number } | null {
  const match = /^([0-9a-f]{4,64}):(\d+)$/.exec(cursor.trim());
  if (match === null) return null;
  return { hash: match[1] ?? '', index: Number(match[2]) };
}

// ─── 读取 ──────────────────────────────────────────────────────────────────

export interface ReadGitLogInput {
  readonly cursor?: string | undefined;
  readonly limit?: number | undefined;
  /** 只看某个文件的历史（工作区相对路径由调用方换算成仓库相对）。 */
  readonly filePath?: string | undefined;
}

/**
 * 读一页提交历史。
 *
 * 分页实现：`git log <exclude>..HEAD --`，其中 `<exclude>` 是上一页最后一条的
 * 全部父提交（`^@`）。首屏不带 exclude。
 *
 * `--` 之后接可选的文件路径：`git log -- <path>` 只展示影响该路径的提交。
 * **必须带 `--`**：不带时 `-- path` 会被当成修订范围的一部分，`git log a.txt`
 * 报 `unknown revision`。
 */
export async function readGitLog(
  ctx: GitWriteContext,
  input: ReadGitLogInput = {},
): Promise<GitLogPage> {
  const limit = Math.min(
    Math.max(1, Math.floor(input.limit ?? DEFAULT_LOG_PAGE_SIZE)),
    MAX_LOG_PAGE_SIZE,
  );

  const argv: string[] = [...LOG_BASE_ARGV, `--max-count=${limit}`];

  if (input.cursor !== undefined) {
    const decoded = decodeLogCursor(input.cursor);
    if (decoded === null) {
      throw new GitCommandError(`分页游标无效：${input.cursor}`, {
        argv: CALLER_GUARD_ARGV,
        code: 'unknown',
        exitCode: null,
        stderr: '',
      });
    }
    // `^@` 展开为「该提交的全部父提交」，作为排除集传给 git log。
    argv.push(`${decoded.hash}^@`);
  }

  if (input.filePath !== undefined && input.filePath.length > 0) {
    argv.push('--', input.filePath);
  }

  const result = await ctx.runner.run(argv, { cwd: ctx.location.workTree });
  const commits = parseGitLog(result.stdout);

  // 只有「这一页拿满了」才可能有下一页：不满说明到底了。
  // 不额外跑一次 `rev-list --count` —— 那在长仓库上要几百毫秒。
  const last = commits[commits.length - 1];
  const nextCursor =
    commits.length === limit && last !== undefined
      ? encodeLogCursor(last.hash, commits.length - 1)
      : null;

  return { commits, nextCursor };
}

export interface ReadGitBlameInput {
  /** 仓库相对路径（调用方已完成工作区 → 仓库根换算）。 */
  readonly filePath: string;
  /** 1 基起始行。 */
  readonly startLine: number;
  /** 1 基结束行（含）。 */
  readonly endLine: number;
}

/**
 * 读某文件的可见区间 blame。
 *
 * **`-L start,end` 超出文件末尾时 git 不会报错**（实测）：它会把区间静默收敛到
 * 文件末尾，退出码仍是 0。因此 `clamped` 不能靠捕获异常来判断 —— 那永远不会触发；
 * 正确做法是**比较请求行数与实际返回行数**：少了就是被收敛过。
 *
 * 这条语义对前端很重要：滚动到文件尾部时请求区间常常超出几行，那是常态，
 * 不该弹错误条；但「只拿到一半」这件事又必须让调用方知道（否则会以为下面真的没内容）。
 */
export async function readGitBlame(
  ctx: GitWriteContext,
  input: ReadGitBlameInput,
): Promise<GitBlameResult> {
  const start = Math.max(1, Math.floor(input.startLine));
  const end = Math.max(start, Math.floor(input.endLine));
  if (end - start + 1 > MAX_BLAME_LINES) {
    throw new GitCommandError(
      `blame 区间过长（${end - start + 1} 行，上限 ${MAX_BLAME_LINES}）：请只请求可见区间`,
      {
        argv: CALLER_GUARD_ARGV,
        code: 'too_large',
        exitCode: null,
        stderr: '',
      },
    );
  }

  const result = await ctx.runner.run(
    [...BLAME_ARGV_BASE, '-L', `${start},${end}`, '--', input.filePath],
    { cwd: ctx.location.workTree },
  );
  const lines = parseGitBlame(result.stdout);
  // 请求了 N 行、只回来 M 行（M < N）⇒ 区间被文件末尾截断。
  const requested = end - start + 1;
  return { lines, clamped: lines.length < requested };
}

// ─── 单个提交的文件清单 ────────────────────────────────────────────────────

/** 提交里的一个变更文件。`path` 是**工作区相对**路径。 */
export interface GitCommitFile {
  readonly path: string;
  /** rename / copy 的来源路径；其余情况为 undefined。 */
  readonly oldPath?: string;
  /** 复用 status 的 10 态语义（与工作区条目同一套字母）。 */
  readonly status: GitFileStatus;
}

/**
 * 空树对象 hash。
 *
 * git 在每个仓库里都内置这个对象（内容恒为空目录），所以它永远可解析。用它当
 * root commit 的左端，`git diff <空树> <root> -- <file>` 的输出与
 * `git show <root> -- <file>` 完全一致（已实测）—— 这样「看某个提交改了什么」
 * 在前端只有一个公式，不需要为「没有父提交」写分支。
 */
const EMPTY_TREE_HASH = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

export interface GitCommitFiles {
  readonly ref: string;
  readonly files: readonly GitCommitFile[];
  /** 文件数超过上限被截断。 */
  /**
   * 比较这个提交时该用的**左端 ref**。
   *
   * 通常是第一个父提交；root commit（没有父）时是空树对象。前端拿它直接当
   * `fromRef` 用即可 —— 不必自己判断「有没有父」，也不必知道 `<hash>^` 在
   * root commit 上会 `ambiguous argument` 失败。
   */
  readonly diffBase: string;
  readonly truncated: boolean;
}

const MAX_COMMIT_FILES = 500;

/**
 * 提交 hash 的格式约束。
 *
 * **只接受 hex**（面板拿到的是 `commit.hash`，本来就是完整 hash）。这比「校验 refname
 * 合法性」更安全：任何以 `-` 开头的东西（`--output=...` 之类）在第一步就被拒，绝不会
 * 作为选项传进 git。将来若要支持分支名，必须另走 `rev-parse --verify` 而不是放宽这里。
 */
const COMMIT_HASH_PATTERN = /^[0-9a-f]{4,40}$/i;

const NAME_STATUS_LETTERS: Readonly<Record<string, GitFileStatus>> = {
  A: 'added',
  C: 'copied',
  D: 'deleted',
  M: 'modified',
  R: 'renamed',
  T: 'typechanged',
  U: 'conflicted',
};

/**
 * 解析 `git show --name-status -z` 的输出。
 *
 * 记录形态：`<letter>\0<path>\0`，rename / copy 是 `<letter><score>\0<old>\0<new>\0`
 * —— 后者的路径占**两条**，少读一条会让后续所有记录错位。
 */
export function parseCommitNameStatus(stdout: string): GitCommitFile[] {
  const parts = stdout.split('\0');
  const files: GitCommitFile[] = [];
  let index = 0;
  while (index < parts.length) {
    const rawStatus = parts[index];
    if (rawStatus === undefined || rawStatus.length === 0) {
      index += 1;
      continue;
    }
    const letter = rawStatus.slice(0, 1).toUpperCase();
    const status = NAME_STATUS_LETTERS[letter];
    if (status === undefined) {
      // 认不出的字母：跳过这一条，但不能让整个清单失败。
      index += 1;
      continue;
    }
    if (letter === 'R' || letter === 'C') {
      const oldPath = parts[index + 1];
      const newPath = parts[index + 2];
      index += 3;
      if (newPath === undefined || newPath.length === 0) continue;
      files.push({ oldPath, path: newPath, status });
      continue;
    }
    const path = parts[index + 1];
    index += 2;
    if (path === undefined || path.length === 0) continue;
    files.push({ path, status });
  }
  return files;
}

export interface ReadCommitFilesInput {
  readonly ref: string;
  readonly maxFiles?: number;
}

/**
 * 读一个提交改了哪些文件。
 *
 * **必须带 `--first-parent`**：`git show <merge-commit>` 默认**不输出文件列表**
 * （merge 有多个父，git 不替你选一个来 diff），结果是「点开一个合并提交，看到空白」。
 * 带上之后按第一父比较，与 `git log -p` 的默认行为一致。
 */
export async function readCommitFiles(
  ctx: GitWriteContext,
  input: ReadCommitFilesInput,
): Promise<GitCommitFiles> {
  const ref = input.ref.trim();
  if (!COMMIT_HASH_PATTERN.test(ref)) {
    throw new GitCommandError('提交标识不合法（需要 4–40 位十六进制 hash）。', {
      argv: ['commit-guard'],
      code: 'unknown',
      exitCode: null,
    });
  }
  const limit = normalizeMaxFiles(input.maxFiles);

  const result = await ctx.runner.run(
    [
      '--literal-pathspecs',
      'show',
      '--first-parent',
      '--name-status',
      '-z',
      '--format=',
      '--no-color',
      ref,
    ],
    { cwd: ctx.location.workTree },
  );

  // parent 单独取一次，**不用 `--format=%P` 合并**：实测 `-z` 下 `%P` 的输出是
  // `<parent>\0\nM\0path\0` —— 第一段是 parent，第二段带前导换行，现有解析器
  // 会整体错位。多一次 spawn 换掉一整类解析陷阱，值。
  const parentResult = await ctx.runner.run(['show', '-s', '--format=%P', '--no-color', ref], {
    cwd: ctx.location.workTree,
  });
  const firstParent = parentResult.stdout.trim().split(/\s+/)[0] ?? '';
  const diffBase = COMMIT_HASH_PATTERN.test(firstParent) ? firstParent : EMPTY_TREE_HASH;

  const parsed = parseCommitNameStatus(result.stdout);
  const files: GitCommitFile[] = [];
  for (const file of parsed) {
    // 与 status / diff 同一口径：只展示当前工作区内的文件。
    const workspacePath = toWorkspaceRelativePath(ctx.location, file.path);
    if (workspacePath === null) continue;
    const oldWorkspacePath =
      file.oldPath === undefined
        ? undefined
        : (toWorkspaceRelativePath(ctx.location, file.oldPath) ?? undefined);
    files.push({
      ...(oldWorkspacePath === undefined ? {} : { oldPath: oldWorkspacePath }),
      path: workspacePath,
      status: file.status,
    });
    if (files.length >= limit) break;
  }

  return { diffBase, files, ref, truncated: parsed.length > files.length };
}

function normalizeMaxFiles(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return MAX_COMMIT_FILES;
  return Math.min(Math.trunc(value), MAX_COMMIT_FILES);
}
