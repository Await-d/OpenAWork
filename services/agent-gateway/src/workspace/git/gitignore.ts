/**
 * `.gitignore` 编辑层
 * ────────────────────
 *
 * 「把这个文件忽略掉」是 SCM 面板里高频且低风险的动作，但它有一个**静默失败**的形态：
 * 规则写进去了、`git status` 却照旧列出那个文件 —— 用户以为功能坏了，实际是规则被
 * 当成了别的东西。
 *
 * ## 三类必须转义的形态（全部实测）
 *
 * | 文件名 | 直接写入 | git 的理解 | 结果 |
 * | --- | --- | --- | --- |
 * | `#hash.txt` | `#hash.txt` | **注释** | 文件没被忽略 |
 * | `!bang.txt` | `!bang.txt` | **取反**（把已忽略的重新包含） | 文件没被忽略，还会反向影响别的规则 |
 * | `a[1].txt` | `a[1].txt` | glob 字符类，匹配 `a1.txt` | 目标没被忽略，反倒误伤 `a1.txt` |
 *
 * 加上 `*` / `?` / `\` 同类问题，转义集合是 `\ * ? [ ]`，外加「行首是 `#` 或 `!`」时
 * 前缀一个 `\`。空格**不需要**转义（实测 `with space.txt` 直接生效）。
 *
 * ## 写哪一个 `.gitignore`
 *
 * 写**工作区根**的那个，不是仓库根的。理由三条：
 *
 *  1. 面板表达的是「这个工作区的视图」，规则里的路径就是用户在列表里看到的路径；
 *  2. 工作区是仓库子目录时，往仓库根写等于越界修改工作区之外的文件（与 `status` 的
 *     越界过滤是同一口径）；
 *  3. 子目录 `.gitignore` 的规则天然相对于该目录，路径不需要再换算。
 *
 * ## 为什么追加后要跑 `git check-ignore`
 *
 * 转义函数是「我认为对」，`git check-ignore` 是「git 认为对」。两者不一致时，用户拿到
 * 的是一条看起来正常、实际无效的规则。这里用 `check-ignore -q` 逐条验证，失败的那条
 * 从结果里剔除并明确告知 —— 宁可说「这条没能忽略」，也不留一条假规则。
 */

import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { toRepoRelativePath } from './repo.js';
import type { GitLocation, GitRunner } from './types.js';
import { GitCommandError } from './types.js';

export interface GitIgnoreContext {
  readonly runner: GitRunner;
  readonly location: GitLocation;
}

export interface AppendIgnoreResult {
  /** 真正新增并已验证生效的规则。 */
  readonly added: readonly string[];
  /** 已经在 `.gitignore` 里（或等价规则已覆盖），未重复写入。 */
  readonly skipped: readonly string[];
  /** 写入后 `git check-ignore` 仍不认的规则（转义失败 / 被上层规则反转）。 */
  readonly ineffective: readonly string[];
}

const GITIGNORE_FILE = '.gitignore';
const CALLER_GUARD_ARGV: readonly string[] = ['gitignore-guard'];

/** 调用方输入错误一律 `unknown`：这不是 git 的状态，而是面板送错了参数。 */
function createCallerError(message: string): GitCommandError {
  return new GitCommandError(message, { argv: CALLER_GUARD_ARGV, code: 'unknown', exitCode: null });
}

/**
 * 把工作区相对路径转成一条 gitignore 规则。
 *
 * **顺序有意义**：先转义反斜杠，再转义其它特殊字符 —— 反过来的话，我们为 `*` 加的反斜杠
 * 会在「转义反斜杠」那一步被当成需要转义的字符，变成 `\\*`（匹配字面的反斜杠加任意字符）。
 */
export function toIgnorePattern(workspaceRelativePath: string, isDirectory = false): string {
  const normalized = workspaceRelativePath.replace(/^\.\//, '').replace(/\/+$/, '');
  if (normalized.length === 0) {
    throw createCallerError('要忽略的路径不能为空。');
  }

  // 反斜杠必须第一个处理。
  let pattern = normalized.replace(/\\/g, '\\\\');
  // glob 元字符：不转义就会被当成通配，匹配到别的文件（`a[1].txt` 会误伤 `a1.txt`）。
  pattern = pattern.replace(/([*?[\]])/g, '\\$1');
  // 行首的 `#` 是注释、`!` 是取反 —— 两者都会让规则**完全失效**。
  if (pattern.startsWith('#') || pattern.startsWith('!')) {
    pattern = `\\${pattern}`;
  }

  return isDirectory ? `${pattern}/` : pattern;
}

/** 路径是否以 `/` 结尾（`status` 用尾斜杠表示「这是一个目录」）。 */
function isDirectoryPath(path: string): boolean {
  return path.endsWith('/') || path.endsWith('\\');
}

/** 读 `.gitignore` 的现有行（文件不存在时返回空数组，不是错误）。 */
export async function readIgnoreLines(ctx: GitIgnoreContext): Promise<string[]> {
  const absolute = join(ctx.location.workTree, ctx.location.prefix, GITIGNORE_FILE);
  try {
    const raw = await readFile(absolute, 'utf8');
    return raw.split('\n');
  } catch (error) {
    if (isMissingFileError(error)) return [];
    throw error;
  }
}

function isMissingFileError(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT'
  );
}

/**
 * 追加忽略规则。
 *
 * 幂等：已在文件里的规则不会重复写入（同一行出现两次虽然无害，但会让文件越来越乱）。
 * 追加前会确保原文件以换行结尾 —— 否则新规则会**粘到最后一行尾巴上**，把那条原有规则
 * 一起改坏。
 */
export async function appendIgnorePaths(
  ctx: GitIgnoreContext,
  workspaceRelativePaths: readonly string[],
): Promise<AppendIgnoreResult> {
  const paths = [...new Set(workspaceRelativePaths.map((item) => item.trim()))].filter(
    (item) => item.length > 0,
  );
  if (paths.length === 0) {
    throw createCallerError('要忽略的路径不能为空。');
  }

  const absolute = join(ctx.location.workTree, ctx.location.prefix, GITIGNORE_FILE);
  const existing = await readIgnoreLines(ctx);
  const existingSet = new Set(existing.map((line) => line.trim()));

  const added: string[] = [];
  const skipped: string[] = [];
  for (const path of paths) {
    // 尾斜杠 = 目录。`status` 用 `--untracked-files=normal`，未跟踪目录会聚合成
    // `dir/`；丢掉这个斜杠会得到 `dir`，那条规则连**同名文件**一起匹配。
    const pattern = toIgnorePattern(path, isDirectoryPath(path));
    if (existingSet.has(pattern)) {
      skipped.push(pattern);
      continue;
    }
    existingSet.add(pattern);
    added.push(pattern);
  }

  if (added.length === 0) {
    return { added, ineffective: [], skipped };
  }

  // 保留原有内容（含注释与空行），只在末尾补新行。
  const body = existing.join('\n').replace(/\n*$/, '');
  const next = body.length === 0 ? `${added.join('\n')}\n` : `${body}\n${added.join('\n')}\n`;
  await writeFile(absolute, next, 'utf8');

  // 写完立刻验证：转义错了、或上层规则把这条反转了，都在这里被抓住。
  const ineffective: string[] = [];
  for (const path of paths) {
    const directory = isDirectoryPath(path);
    const pattern = toIgnorePattern(path, directory);
    if (!added.includes(pattern)) continue;
    // `toRepoRelativePath` 走 `normalizeGitPath`，会去掉尾斜杠；但 `check-ignore`
    // 对 `dir/` 这条规则只认带斜杠的形式（实测：`-- dir` 返回 1、`-- dir/` 返回 0），
    // 所以这里必须补回去，否则每条目录规则都会被误报成 ineffective。
    const repoPath = toRepoRelativePath(ctx.location, path);
    const ignored = await isIgnored(ctx, directory ? `${repoPath}/` : repoPath);
    if (!ignored) ineffective.push(pattern);
  }

  return { added, ineffective, skipped };
}

/**
 * `git check-ignore -q` 的退出码语义：**0 = 被忽略，1 = 未被忽略**，其余是真故障。
 *
 * 只有 1 才当成「没忽略」；`git_missing` / `index_locked` 这类真故障必须往上抛 ——
 * 把它们吞成「未忽略」会让一条其实有效的规则被误报成 ineffective。
 *
 * **不要给它加 `--literal-pathspecs`**（本文件唯一不用该选项的 git 调用）：
 * `check-ignore` 直接拒绝这个 magic，报
 * `fatal: <path>: pathspec magic not supported by this command: 'literal'`（退出码 128），
 * 于是每一条规则都会被判成「无效」。好在它的路径参数**本来就是字面语义**（实测
 * `check-ignore -- 'a[1].txt'` 精确匹配该文件、不误伤 `a1.txt`），不需要那个开关。
 */
async function isIgnored(ctx: GitIgnoreContext, repoRelativePath: string): Promise<boolean> {
  try {
    await ctx.runner.run(['check-ignore', '-q', '--', repoRelativePath], {
      cwd: ctx.location.workTree,
    });
    return true;
  } catch (error) {
    const exitCode = (error as { exitCode?: unknown }).exitCode;
    if (exitCode === 1) return false;
    throw error;
  }
}
