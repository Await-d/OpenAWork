/**
 * 源代码管理（Git）— 分支读取与切换
 * ────────────────────────────────────
 *
 * 面板的分支区只需要回答三件事：**有哪些本地分支**、**当前在哪个**、**怎么切过去**。
 * 三件事都刻意避开 `git branch` 的面向人输出（它带颜色、带 `*` 前缀、带 `+` worktree
 * 标记，且列宽随终端变化），改用 porcelain / 管道友好的形式。
 *
 * 三条实测约束（每一条都对应一次「看起来能用、真机上错」）：
 *
 *  1. **不用 `git branch --format`，用 `for-each-ref`**。前者在 git 2.13 才有
 *     `--format`，而 `for-each-ref` 从 1.x 就在；同时它一次就能拿到
 *     `refname:short` / `objectname:short` / `HEAD` 上游 / `upstream:track` 四项，
 *     不必再跑一次 `rev-parse`。
 *  2. **`upstream:track` 是本地化的**。中文 locale 下它是 `[领先 2]`，英文下是
 *     `[ahead 2]`。执行器已把 `LC_ALL` 钉成 `C`（见 `executor.ts` 的 `GIT_SAFE_ENV`），
 *     但**不依赖它**：解析器同时认 `ahead N` / `behind N` / `gone` 三种形态，
 *     认不出就当「无上游信息」而不是当成 0（0 会让 UI 显示「已同步」——一个错误的断言）。
 *  3. **切换分支必须给出「脏工作区」的原始 stderr**。`git switch` 在有未提交改动且
 *     目标分支会覆盖这些文件时拒绝执行，它的 stderr 精确指出**哪个文件**挡住了切换。
 *     把这句话换成「切换失败」等于让用户去终端里重跑一遍才知道原因。
 *
 * 为什么切换用 `switch` 而不是 `checkout`：`checkout` 是双关的（切分支 / 恢复文件），
 * 传错参数时会静默恢复文件。`switch` 只切分支，语义单一。git 2.23+ 才有，版本不足
 * 时执行层会给 `unsupported_git_version`（`errors.ts` 已定义该文案）。
 */

import { GitCommandError } from './types.js';
import type { GitLocation, GitRunner } from './types.js';
import type { GitWriteContext } from './write.js';

// ─── 公开契约 ──────────────────────────────────────────────────────────────

/** 一个本地分支。 */
export interface GitBranchEntry {
  /** 短名（`main` / `feature/x`），已剥离 `refs/heads/`。 */
  readonly name: string;
  /** 指向的提交短 hash。 */
  readonly commit: string;
  /** 是否为当前检出的分支。分离 HEAD 时全部为 false。 */
  readonly current: boolean;
  /** 上游分支短名（`origin/main`）；未设置上游时省略。 */
  readonly upstream?: string;
  /**
   * 相对上游的领先 / 落后提交数。
   *
   * **省略表示「不知道」**（没有上游、上游已删除、或 track 串无法识别），
   * 与「等于 0」是两件事：0 会被 UI 渲染成「已同步」，而不知道不该下这个结论。
   */
  readonly ahead?: number;
  readonly behind?: number;
  /** 上游分支已被删除（`upstream:track` 为 `gone`）。 */
  readonly upstreamGone?: boolean;
}

export interface GitBranchList {
  readonly branches: readonly GitBranchEntry[];
  /** 当前分支名；分离 HEAD 或空仓库时为 null。 */
  readonly current: string | null;
  /**
   * 列表是否被上限截断。
   *
   * 分支数超过 {@link MAX_BRANCHES} 时只回前 N 条：`for-each-ref` 在超大仓库
   * （数千分支，常见于自动化生成的环境）能输出几百 KB，而面板只展示一个抽屉。
   */
  readonly truncated: boolean;
}

/** 切换结果。`previous` 供提示条写「已从 A 切换到 B」。 */
export interface GitSwitchResult {
  readonly branch: string;
  readonly previous: string | null;
}

// ─── 常量 ──────────────────────────────────────────────────────────────────

/**
 * 单次列举的分支上限。
 *
 * 2000 条已经覆盖几乎所有真实仓库（Linux 内核的分支数也不到它的一半），
 * 超出时宁可截断也不让一次面板刷新拉回几百 KB JSON。
 */
const MAX_BRANCHES = 2000;

/**
 * `for-each-ref` 的格式串。
 *
 * 用 `%00`（NUL）做字段分隔、`%0a`（换行）做记录分隔：分支名里可以有空格、点、
 * 斜杠，但不可能有 NUL。这比 `--format='%(a)|%(b)'` 用 `|` 分隔安全得多 ——
 * 分支名允许 `|` 吗？允许（`git check-ref-format` 只禁 `~^:?*[\` 与控制字符）。
 */
const FOR_EACH_REF_FORMAT = [
  '%(refname:short)',
  '%(objectname:short)',
  '%(upstream:short)',
  '%(upstream:track)',
  '%(HEAD)',
].join('%00');

const LIST_BRANCHES_ARGV: readonly string[] = [
  'for-each-ref',
  `--format=${FOR_EACH_REF_FORMAT}`,
  '--sort=-committerdate',
  `--count=${MAX_BRANCHES}`,
  'refs/heads/',
];

/**
 * 读当前分支的兜底路径（空仓库 / 分离 HEAD）。
 *
 * `for-each-ref` 的 `%(HEAD)` 在分离 HEAD 时对任何分支都不是 `*`，此时
 * 「当前分支」确实是 null —— 但**空仓库**（无 HEAD）也会得到同样的结果，
 * 而两者的 UI 文案不同（「（分离 HEAD）」vs「（无提交）」）。
 * `symbolic-ref --short HEAD` 能区分：空仓库它会给出尚未诞生的分支名
 * （如 `main`），分离 HEAD 则非 0 退出。
 */
const SYMBOLIC_REF_ARGV: readonly string[] = ['symbolic-ref', '--short', 'HEAD'];

/** 切换分支。`--` 之后不接路径：本函数只切分支，绝不动文件。 */
const SWITCH_ARGV: readonly string[] = ['switch'];

/** 校验失败时错误体里的占位 argv。 */
const CALLER_GUARD_ARGV: readonly string[] = ['branch-guard'];

// ─── 解析 ──────────────────────────────────────────────────────────────────

/**
 * 解析 `upstream:track` 的输出。
 *
 * 四种真实形态：
 *  - 空串 —— 有上游但完全同步（`[ahead 0, behind 0]` 不会打印出来）；
 *  - `[ahead 2]` / `[behind 1]` / `[ahead 2, behind 1]`；
 *  - `[gone]` —— 上游被删除；
 *  - 中文 locale 下的 `[领先 2]` / `[落后 1]`（执行器已钉 `LC_ALL=C`，这里仍兜一层）。
 *
 * 返回 `undefined` 表示「认不出」——**不要**退化成 `{ahead:0, behind:0}`，
 * 那会让 UI 把「不知道」画成「已同步」。
 */
export function parseUpstreamTrack(
  track: string,
): { ahead: number; behind: number; gone: boolean } | undefined {
  const trimmed = track.trim();
  if (trimmed.length === 0) {
    return { ahead: 0, behind: 0, gone: false };
  }
  if (trimmed.includes('gone')) {
    return { ahead: 0, behind: 0, gone: true };
  }
  const ahead = /(?:ahead|领先)\s+(\d+)/.exec(trimmed);
  const behind = /(?:behind|落后)\s+(\d+)/.exec(trimmed);
  if (ahead === null && behind === null) {
    return undefined;
  }
  return {
    ahead: ahead === null ? 0 : Number(ahead[1]),
    behind: behind === null ? 0 : Number(behind[1]),
    gone: false,
  };
}

/**
 * 解析 `for-each-ref` 的 NUL 分字段输出。
 *
 * 记录之间用换行分隔，字段之间用 NUL —— 因为**记录分隔符必须是换行**：
 * `for-each-ref` 每条记录后都写 `\n`，而字段内的 NUL 让「用换行切记录」变安全
 * （分支名不能含换行，`git check-ref-format` 会拒绝）。
 *
 * 空行（末尾多余换行）直接跳过。
 */
export function parseBranchList(stdout: string): GitBranchEntry[] {
  const branches: GitBranchEntry[] = [];
  for (const line of stdout.split('\n')) {
    if (line.length === 0) continue;
    const [name, commit, upstream, track, headMark] = line.split('\u0000');
    if (name === undefined || name.length === 0) continue;
    const entry: {
      name: string;
      commit: string;
      current: boolean;
      upstream?: string;
      ahead?: number;
      behind?: number;
      upstreamGone?: boolean;
    } = {
      name,
      commit: commit ?? '',
      current: headMark === '*',
    };
    if (upstream !== undefined && upstream.length > 0) {
      entry.upstream = upstream;
      const parsed = parseUpstreamTrack(track ?? '');
      if (parsed !== undefined) {
        entry.ahead = parsed.ahead;
        entry.behind = parsed.behind;
        if (parsed.gone) entry.upstreamGone = true;
      }
    }
    branches.push(entry);
  }
  return branches;
}

// ─── 读取 ──────────────────────────────────────────────────────────────────

/** 读当前分支；分离 HEAD 时返回 null。失败一律吞掉（这是纯展示信息）。 */
async function readCurrentBranch(runner: GitRunner, location: GitLocation): Promise<string | null> {
  try {
    const result = await runner.run(SYMBOLIC_REF_ARGV, { cwd: location.workTree });
    const name = result.stdout.trim();
    return name.length > 0 ? name : null;
  } catch {
    // 分离 HEAD（`symbolic-ref` 非 0 退出）与空仓库都会走到这里：
    // 前者正确结果是 null，后者下面会用 `%(HEAD)` 的结果兜底。
    return null;
  }
}

/**
 * 列出本地分支。
 *
 * `current` 的判定有两个来源，顺序不能反：
 *  1. `%(HEAD)` 为 `*` 的那一条（正常情况，能直接给出名字）；
 *  2. 都没有时用 `symbolic-ref --short HEAD`（空仓库：分支尚未诞生但名字已定）。
 *
 * 分离 HEAD 时两者都给不出名字 → `current` 为 null，UI 显示「（分离 HEAD）」。
 */
export async function listBranches(ctx: GitWriteContext): Promise<GitBranchList> {
  const result = await ctx.runner.run(LIST_BRANCHES_ARGV, {
    cwd: ctx.location.workTree,
  });
  const parsed = parseBranchList(result.stdout);

  const currentFromRef = parsed.find((branch) => branch.current)?.name ?? null;
  const current = currentFromRef ?? (await readCurrentBranch(ctx.runner, ctx.location));

  return {
    branches: parsed,
    current,
    truncated: parsed.length >= MAX_BRANCHES,
  };
}

// ─── 切换 ──────────────────────────────────────────────────────────────────

/**
 * 分支名合法性。
 *
 * 刻意**不复刻** `git check-ref-format` 的完整规则（那套规则有十几条、还随版本演进），
 * 只挡三类「明显是攻击或明显是笔误」的输入，其余交给 git 自己判断并把 stderr 透给用户：
 *
 *  - 以 `-` 开头：会被当成 `switch` 的选项（`--orphan` / `--detach` 等），这是真实风险；
 *  - 含空白或控制字符：不可能是合法分支名，且会污染日志；
 *  - 含 `..` / 以 `/` 开头或结尾 / 含 `//`：`git check-ref-format` 明确拒绝的形态。
 *
 * **不校验「分支是否存在」**：那需要额外一次 ref 查询，而 git 自己会给出
 * `fatal: invalid reference: xxx`，措辞比我们能编的更准。
 */
function assertSafeBranchName(name: string): void {
  const trimmed = name.trim();
  const reject = (reason: string): never => {
    // 用 `unknown` 是刻意的：它是「不是 git 说的，是我们自己拒绝的」。
    // 路由层会先看 `isCallerInputError` 把它落成 400，再考虑错误码映射 ——
    // 这条路径根本不该走到「git 失败」那一套 409 语义里。
    throw new GitCommandError(`分支名无效（${reason}）：${name}`, {
      argv: CALLER_GUARD_ARGV,
      code: 'unknown',
      exitCode: null,
      stderr: '',
    });
  };
  if (trimmed.length === 0) reject('不能为空');
  if (trimmed.startsWith('-')) reject('不能以 - 开头');
  // 空白 / 控制字符：**逐字符码判定**，不要写成含 `\u0000-\u001f` 的正则
  // （那会命中 ESLint 的 `no-control-regex`，`lint:eslint` 直接失败）。
  for (const ch of trimmed) {
    const code = ch.codePointAt(0);
    if (/\s/.test(ch) || (code !== undefined && code <= 0x1f)) {
      reject('不能含空白或控制字符');
    }
  }
  if (trimmed.includes('..')) reject('不能含 ..');
  if (trimmed.startsWith('/') || trimmed.endsWith('/')) reject('不能以 / 开头或结尾');
  if (trimmed.includes('//')) reject('不能含连续的 /');
}

/**
 * 切换到已存在的本地分支。
 *
 * **不创建分支**：`switch -c` 是另一个语义（会从当前 HEAD 派生新分支），把它混进
 * 「切换」里意味着用户点错一下就在仓库里多出一个分支。创建走 {@link createBranch}。
 *
 * 脏工作区被拒时，`GitCommandError.stderr` 里带着「哪个文件挡住了切换」——
 * 路由层必须把这段原文透给用户（`errors.ts` 的 `unknown` 文案已引导「查看下方原始
 * 错误输出」）。
 */
export async function switchBranch(ctx: GitWriteContext, branch: string): Promise<GitSwitchResult> {
  assertSafeBranchName(branch);

  const previous = (await listBranches(ctx)).current;
  const target = branch.trim();
  if (previous === target) {
    return { branch: target, previous };
  }

  await ctx.runner.run([...SWITCH_ARGV, target], { cwd: ctx.location.workTree });
  return { branch: target, previous };
}

/**
 * 从当前 HEAD 创建并切到新分支（`switch -c`）。
 *
 * 与 {@link switchBranch} 分开的理由见上：两者的失败语义不同 ——
 * 「切不过去」通常是脏工作区或分支不存在，而「建不出来」通常是重名。
 */
export async function createBranch(ctx: GitWriteContext, branch: string): Promise<GitSwitchResult> {
  assertSafeBranchName(branch);

  const previous = (await listBranches(ctx)).current;
  const target = branch.trim();

  await ctx.runner.run([...SWITCH_ARGV, '-c', target], { cwd: ctx.location.workTree });
  return { branch: target, previous };
}
