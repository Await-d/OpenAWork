/**
 * Bash tool — port of opencode's `packages/opencode/src/tool/bash.ts`.
 *
 * Behaviour mirrored from opencode:
 *   - Schema: `command` (required), `timeout` (ms, optional, default 120s),
 *     `workdir` (optional, defaults to workspace root), `description` (5-10
 *     word summary, required).
 *   - Description template loaded from `bash.txt` and parameterised with
 *     `${os}`, `${shell}`, `${chaining}`, `${maxLines}`, `${maxBytes}`.
 *   - Execution: `child_process.spawn(cmd, [], { shell })` (i.e. `<shell> -c
 *     <command>`). PowerShell goes through `-NoLogo -NoProfile
 *     -NonInteractive -Command` for environment isolation. **No `-l`** —
 *     the previous `bash -lc` form depended on user `~/.bashrc`/`~/.profile`
 *     and was both slow and unpredictable across machines.
 *   - Output handling: stdout & stderr merge into a bounded preview capture;
 *     complete output spills to a workspace-internal file after the
 *     model-facing limit is exceeded, and its path is returned for `read`/`grep`.
 *   - Three-way termination race: process `exit` vs `signal.aborted` vs
 *     `timeout`. Timeout / abort kill the child with SIGTERM, then SIGKILL
 *     after a grace period, and append a `<bash_metadata>` block to the
 *     final output explaining why so the model can recover (e.g. retry
 *     with a larger timeout).
 *
 * OpenAWork-specific increments preserved (no parity loss vs. opencode):
 *   - `validateWorkspacePath` enforces workdir is inside an allowed root
 *     when `WORKSPACE_ACCESS_RESTRICTED=true`.
 *   - `buildBashPermissionScope` returns an arity-aware permission scope
 *     (e.g. `git checkout *`) consumed by the gateway permission flow,
 *     filling the same role as opencode's `BashArity.prefix` + `ctx.ask({
 *     permission: "bash" })` path. opencode's tree-sitter AST scan for
 *     external-directory access (`scan.dirs` -> `external_directory`) is
 *     intentionally skipped here to avoid pulling in tree-sitter wasm; the
 *     existing permission scope + `validateWorkspacePath` cover the same
 *     invariant for OpenAWork's workspace model.
 *   - High-risk patterns still rejected before exec: bare `sudo`, environment
 *     hijacks (`PATH=`, `LD_*=`, `DYLD_*=`), and embedded newlines (opencode's
 *     bash.txt itself instructs the model not to use newlines as separators).
 *     Command substitution (`$()` / backticks) is rejected only where there is
 *     **no human approval channel** (yolo / team background / channel / cron /
 *     no session context); interactive sessions defer it to the permission
 *     ladder for per-command approval — see `bash-dynamic-evaluation-policy.ts`.
 */

import { spawn } from 'node:child_process';
import { promises as fsp, readFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { constants as osConstants } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StringDecoder } from 'node:string_decoder';
import type { ToolDefinition } from '@openAwork/agent-core';
import type { FileDiffContent, SessionTerminalKind } from '@openAwork/shared';
import { z } from 'zod';
import { bashCommandScope, splitShellStatements } from './bash-arity.js';
import { assertExecutorShellCommandAllowed } from './shell-write-scope-guard.js';
// 命令替换的执行期策略：能弹审批的会话交给权限阶梯逐次确认，其余场景在这里拒绝。
// 具体判定与会话档位相关，因此单独成模块（本文件已接近单文件行数上限）。
import { resolveBashDynamicEvaluationPolicy } from './bash-dynamic-evaluation-policy.js';
import {
  resolveShellChoiceForPlatform as resolveShellChoiceForPlatformBase,
  type ShellChoice,
  type ShellSelectionEnv,
  type ShellSelectionOptions,
} from './shell-choice.js';
import { BashOutputCapture, MAX_OUTPUT_BYTES, MAX_OUTPUT_LINES } from './bash-output-truncator.js';
import { WORKSPACE_ROOT } from '../infra/db.js';
import {
  appendTerminalOutputDelta,
  markTerminalExited,
  registerTerminal,
  setTerminalPid,
} from '../session/session-terminal-registry.js';
import {
  assertWorkspacePathSupportedByCurrentHost,
  isWorkspaceAbsolutePath,
  resolveWorkspaceEntryPath,
  validateWorkspacePath,
} from '../workspace/workspace-paths.js';
import {
  captureWorkspaceReconcileSnapshot,
  collectWorkspaceReconcileDiffs,
  type WorkspaceReconcileSnapshot,
} from '../workspace/workspace-reconcile.js';
import {
  assertSessionWorkingDirectory,
  getSessionWorkingDirectory,
  rewriteUnboundPlaceholderPath,
  validateSessionWorkspacePath,
} from '../workspace/workspace-safety.js';
import { withNonInteractiveEnv } from '../workspace/non-interactive-env.js';
import { logGatewayWarn } from '../infra/gateway-logger.js';

// Mirrors opencode's `DEFAULT_TIMEOUT = Flag.OPENCODE_EXPERIMENTAL_BASH_DEFAULT_TIMEOUT_MS || 2 * 60 * 1000`.
// We don't expose the experimental flag yet, but the env override hook keeps
// the door open for the same operator escape valve opencode provides.
export const DEFAULT_BASH_TIMEOUT_MS = (() => {
  const raw = process.env.OPENAWORK_EXPERIMENTAL_BASH_DEFAULT_TIMEOUT_MS;
  const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 2 * 60 * 1000;
})();

// Hard ceiling kept conservative to avoid runaway commands hogging a worker
// process slot. Models can still request the maximum explicitly.
// Exported so the model-visible JSON Schema in tool-definitions.ts can stay
// in sync with the actual runtime ceiling instead of hardcoding a stale copy.
export const MAX_BASH_TIMEOUT_MS = 30 * 60 * 1000;

const SIGKILL_GRACE_MS = 3_000;

/**
 * 将终止信号映射为 shell 习惯的 `128 + signalNumber`（如 SIGKILL → 137）。
 * 无信号号时退回 128，避免把被信号杀死的进程误报成普通 exit 1。
 */
export function resolveSignalExitCode(signal: NodeJS.Signals): number {
  const signalNumber = osConstants.signals[signal];
  return typeof signalNumber === 'number' ? 128 + signalNumber : 128;
}

/**
 * Patterns rejected before exec. We keep a deliberately *minimal* deny-list
 * compared to OpenAWork's previous implementation — opencode itself does
 * not reject `;`, `|`, `&`, `>`, `<` because its `bash.txt` description
 * explicitly teaches the model to use `&&` for sequential commands. The
 * remaining entries here cover host-process-wide risks that no permission
 * scope can roll back if the model misbehaves:
 *   - `sudo` / privilege escalation
 *   - `PATH=` / `LD_*=` / `DYLD_*=` env-hijacks that change subsequent tool
 *     resolution (OpenAWork tool sandbox shares the parent shell)
 *   - Backtick / `$()` command substitution (model could smuggle nested
 *     commands past the permission scope which is anchored on the literal
 *     command string). **Default `reject`**, but an interactive session may
 *     pass `dynamicEvaluation: 'defer-to-approval'` to hand it to the
 *     permission ladder (per-command human approval); sessions without an
 *     approval channel must never do so.
 *   - Embedded `\r` / `\n` (opencode's bash.txt: "DO NOT use newlines to
 *     separate commands")
 *
 * PowerShell differences (Windows default shell):
 *   - `` ` `` is the escape character (`n / `t / `" …), NOT command
 *     substitution. Blocking it makes ordinary format strings unusable.
 *   - Here-strings (`@'...'@` / `@"..."@`) and multi-statement scripts
 *     require real newlines. PowerShell 5.1 also lacks `&&`, so telling the
 *     model to "use && to chain" is actively wrong.
 *   - `$()` is PowerShell subexpression syntax and is already allowed when
 *     it does not look like bash-style substitution.
 */
const DISALLOWED_PATTERNS: ReadonlyArray<{
  pattern: RegExp;
  message: string;
  /** Skip this check entirely on PowerShell (semantics differ from bash). */
  powerShellExempt?: boolean;
  /**
   * 只检查「可展开文本」：POSIX 下单引号内是字面量（`printf 'sudo'` 不会执行 sudo，
   * `printf '$HOME'` 也不会展开），因此先屏蔽单引号内容再匹配，避免把写入文件 /
   * 测试数据的字符串当成真实调用。PowerShell 下不做屏蔽（语义不同）。
   */
  expandableOnly?: boolean;
  /**
   * 命令替换规则（`$()` / 反引号）。带此标记的条目会在
   * `dynamicEvaluation: 'defer-to-approval'` 时让位给权限阶梯：能弹审批的会话
   * 由人逐次确认，具体策略见 `bash-dynamic-evaluation-policy.ts`。
   */
  commandSubstitution?: boolean;
}> = [
  {
    pattern: /(?:^|\s)sudo(?:\s|$)/,
    message: 'sudo is not allowed in bash commands.',
    // 单引号内的 `sudo` 是字面量（例如 printf 写测试文件内容），不构成执行。
    expandableOnly: true,
  },
  {
    // 只拦「命令位置的赋值」：`PATH=/tmp ls`、`export PATH=…`、`env PATH=…`、
    // `FOO=1 PATH=… cmd`。旧正则 `(?:^|\s)PATH=` 会把 `echo PATH=$PATH` 这类
    // 普通参数文本也判成环境劫持（2026-12-29 排障包：模型查看 PATH 都被拒）。
    pattern:
      /(?:^|[;&|(]\s*|\b(?:export|env|then|do|else|elif|if|while|until|!)\s+|\b[A-Za-z_][A-Za-z0-9_]*=\S*\s+)(?:PATH|LD_[A-Z_]+|DYLD_[A-Z_]+)=/,
    message: 'Environment variable overrides for PATH/LD_*/DYLD_* are not allowed.',
    expandableOnly: true,
  },
  {
    pattern: /`/,
    message: 'Backtick command substitution is not allowed.',
    powerShellExempt: true,
    expandableOnly: true,
    commandSubstitution: true,
  },
  {
    pattern: /\$\(/,
    message: 'Command substitution `$(...)` is not allowed.',
    expandableOnly: true,
    commandSubstitution: true,
  },
  {
    pattern: /[\r\n]/,
    message:
      'Multi-line commands are not allowed; chain with && (bash/pwsh) or `; if ($?) { ... }` (Windows PowerShell 5.1). For multi-line logic, write a script file with the write tool and then run it with a single-line command. A workspace path such as `temp/<name>.py` is writable — `.gitignore` alone does not block writes (only `.agentignore` and built-in sensitive patterns do); avoid `/tmp` (outside the workspace).',
    powerShellExempt: true,
    /**
     * 只拦「充当命令分隔符」的换行，与 sudo / 命令替换同口径。
     *
     * POSIX 下引号内的换行是**字面量数据**（`printf 'a\nb'`、多行提交信息、写文件
     * 内容），不构成新命令；而引号外的换行与 `;` 完全等价。旧实现不屏蔽引号内容、
     * 拿原始命令串匹配，于是把数据换行也一并拒掉，把模型逼向 heredoc —— 而定界行
     * 本身就是换行，最后必然撞上这条守卫（`bash-tools.test.ts` 的「单引号内的 sudo
     * 是字面量」注释记的就是这条碰撞）。屏蔽后行为回到「只拒分隔符」。
     *
     * 边界：`maskShellSingleQuotedText` 只屏蔽单引号（与 sudo / 命令替换一致），
     * 因此双引号内的换行仍会被拒；这是刻意保留的保守边界，不要为了让
     * `printf "a\nb"` 通过去放宽共享的屏蔽函数——那会同时放开 sudo 与命令替换。
     */
    expandableOnly: true,
  },
];

interface ShellSafetyOptions {
  isPowerShell: boolean;
  shellName?: string;
  /**
   * 命令替换（`$()` / 反引号）的处理方式。
   *
   * - `'reject'`（默认）：执行前直接拒绝。没有会话上下文、或该会话没有人工
   *   审批通道时的唯一安全选择。
   * - `'defer-to-approval'`：放行给权限阶梯，由人逐次审批。只允许由
   *   `resolveBashDynamicEvaluationPolicy` 判定为交互式会话时传入——调用点
   *   不得自行决定，否则等于绕过整条审批链。
   */
  dynamicEvaluation?: 'reject' | 'defer-to-approval';
}

export function assertSafeShellCommand(command: string, options: ShellSafetyOptions): void {
  const hasPosixQuoting =
    !options.isPowerShell &&
    (options.shellName === undefined || /^(?:ba|da|a|z|k)?sh(?:\.exe)?$/.test(options.shellName));
  const expandableCommand = hasPosixQuoting ? maskShellSingleQuotedText(command) : command;
  const deferDynamicEvaluation = options.dynamicEvaluation === 'defer-to-approval';
  for (const {
    pattern,
    message,
    powerShellExempt,
    expandableOnly,
    commandSubstitution,
  } of DISALLOWED_PATTERNS) {
    if (options.isPowerShell && powerShellExempt) {
      continue;
    }
    if (deferDynamicEvaluation && commandSubstitution) {
      continue;
    }
    if (
      options.isPowerShell &&
      pattern.source === '\\$\\(' &&
      !looksLikeBashCommandSubstitution(command)
    ) {
      continue;
    }
    if (pattern.test(expandableOnly ? expandableCommand : command)) throw new Error(message);
  }
}

/**
 * Single-quoted arguments are literal data (e.g. JS passed to `bun -e`).
 * Track double quotes and escapes so an escaped apostrophe cannot hide a
 * later substitution. Expansions, special quotes and array subscripts have
 * additional shell-dependent rules; keep the raw checks for those contexts.
 * Keep all other text intact; the deny-list checks that need real execution rows
 * (`sudo` / command substitution) read the masked text above, while the rest keep
 * using raw input.
 */
function maskShellSingleQuotedText(command: string): string {
  let quote: 'single' | 'double' | undefined;
  const characters = [...command];
  for (let index = 0; index < characters.length; index += 1) {
    const character = characters[index];
    const next = characters[index + 1];
    if (quote === 'single') {
      characters[index] = ' ';
      if (character === "'") {
        quote = undefined;
      }
      continue;
    }
    if (character === '\\') {
      if (quote !== 'double' || (next !== undefined && '$`"\\\n'.includes(next))) {
        index += 1;
      }
    } else if (character === '"') {
      quote = quote === 'double' ? undefined : 'double';
    } else if (
      (character === '$' &&
        (next === '{' ||
          next === '[' ||
          (quote === undefined && (next === "'" || next === '"')))) ||
      (quote === undefined && (character === '[' || (character === '(' && next === '(')))
    ) {
      return command;
    } else if (quote === undefined && character === "'") {
      quote = 'single';
      characters[index] = ' ';
    }
  }
  return characters.join('');
}

function looksLikeBashCommandSubstitution(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed.includes('$(')) {
    return false;
  }

  const bashSubstitutionPrefix =
    /(?:^|[;&|<>]\s*|\b(?:echo|printf|cat|ls|pwd|git|pnpm|npm|node|python|pytest|bun|sh|bash)\s+)\$\(/u;
  return bashSubstitutionPrefix.test(trimmed);
}

const bashInputSchema = z.object({
  command: z.string().min(1).describe('要执行的命令'),
  timeout: z
    .number()
    .int()
    .positive()
    .max(MAX_BASH_TIMEOUT_MS)
    .optional()
    .describe(
      `可选超时（毫秒），默认 ${DEFAULT_BASH_TIMEOUT_MS}，最大 ${MAX_BASH_TIMEOUT_MS / 60_000} 分钟`,
    ),
  workdir: z
    .string()
    .min(1)
    .optional()
    .describe(
      "命令执行的工作目录，默认为当前会话的工作目录。请使用该参数而不是 'cd'——每次调用都是独立进程，cd 不会保留到下一次。",
    ),
  description: z
    .string()
    .min(1)
    .optional()
    .describe(
      '可选：用 5–10 个字说明这条命令做什么，便于审计和回放；省略时会用 command 前缀自动生成。示例：`git status` → 查看工作树状态；`npm install` → 安装 npm 依赖。',
    ),
});

/**
 * Compute a short fallback description from the command itself when the
 * model omits the `description` field. Used both at the storage layer
 * (so `runBashCommand` always has a non-empty description to record)
 * and at terminal-registration time.
 *
 * The heuristic: take the first non-empty line, then clip to 50 chars
 * with an ellipsis, wrapped as `运行 \`...\``. Anything more elaborate
 * would just duplicate the `command` field that the audit log already
 * captures verbatim.
 */
export function deriveBashDescription(command: string): string {
  const firstLine = command.split('\n')[0]?.trim() ?? '';
  if (firstLine.length === 0) {
    return '执行 bash 命令';
  }
  const clipped = firstLine.length > 50 ? `${firstLine.slice(0, 50)}…` : firstLine;
  return `运行 \`${clipped}\``;
}

export type BashInput = z.infer<typeof bashInputSchema>;

/**
 * 远端执行标识（SSH 通道）。
 *
 * 存在的唯一理由是**给前端一个不需要解析文案的结构化来源**：`<bash_metadata>` 里那句
 * `[ssh] executed on root@host:22 (cwd: /)` 是写给模型看的（模型需要知道自己不在本机），
 * 但它是英文机器格式 + 包在 XML 标签里，直接铺给用户既难读、也让人误以为是命令的真实输出。
 *
 * 有了这个字段，前端就可以把整块 `<bash_metadata>` 从展示内容里剥掉，同时仍然能显示
 * 「这条命令跑在哪台机器上」——那恰恰是改防火墙 / 动远端配置时最不能丢的信息。
 *
 * `label` 由网关拼（`user@host:port`），前端不再各自拼一遍：端口省略、用户名省略这些
 * 规则只该有一份实现。
 */
const bashRemoteTargetSchema = z.object({
  host: z.string(),
  /** 展示用标签（`root@192.168.123.3:22`）。 */
  label: z.string(),
  port: z.number().int().optional(),
  username: z.string().optional(),
  /** 远端工作目录（与 `cwd` 同值，但语义上属于这台机器，排除混淆）。 */
  workdir: z.string().optional(),
});

const bashOutputSchema = z.object({
  command: z.string(),
  description: z.string(),
  cwd: z.string(),
  exitCode: z.number().int(),
  // `kind` mirrors opencode's `<bash_metadata>` discrimination: 'exit' is
  // a normal process exit, 'timeout' / 'aborted' explain why the child was
  // killed, 'spawn_error' means we never got past spawn (ENOENT, EACCES…).
  kind: z.enum(['exit', 'timeout', 'aborted', 'spawn_error']),
  output: z.string(),
  /** SSH 远程执行时存在；本地执行恒为 undefined。 */
  remote: bashRemoteTargetSchema.optional(),
  truncated: z.boolean(),
  /**
   * 退出码 1 属于「正常语义」（grep / rg / git grep 未匹配、diff 有差异）时为 true。
   *
   * 这是「退出码 1 不是失败」的**权威判定**（由 `isBenignExitOne` 算出），有三个
   * 消费方：① 模型可见的 `<bash_metadata>` 提示（`buildBenignExitHint`）；② 排障包
   * （`apps/web/src/pages/settings/devtools/devtools-troubleshoot-bundle.ts` 的
   * `classifyIssue`）据此把这类记录与真失败分开，不再计入「需人工判断」；
   * ③ **`isError` 判定**——`handlers/bash.ts` 与 `ssh-remote-execution.ts` 都按
   * `exitCode !== 0 && !benignExit` 收口。
   *
   * 漏掉第 ③ 条会让同一条命令拿到两个相反结论：顶层 `ls | grep x` 带着
   * `benignExit: true`、排障包判成「语义正常」，而 `run_code` 的 `invokeTool` 见
   * `isError === true` 直接抛错，把整段编排脚本打断（模型写的「grep 没匹配就换条
   * 路」因此必然失败）。
   *
   * 判据本身仍收窄在 `BENIGN_EXIT_ONE_COMMANDS` / `GIT_DIFF_EXIT_FLAGS` 上——
   * 只有这几类命令的退出码 1 才算良性，其余命令的退出码 1 仍是真失败。
   */
  benignExit: z.boolean().optional(),
  /**
   * 终止子进程的信号（`SIGTERM` / `SIGKILL` / `SIGINT`…）。
   *
   * 与 `benignExit` 同一思路：把「命令为什么没跑完」做成**结构化字段**，供排障包
   * （`apps/web/src/pages/settings/devtools/devtools-troubleshoot-bundle.ts` 的
   * `classifyIssue`）判定，而不是让下游去解析 `<bash_metadata>` 文案。
   *
   * 为什么必须单独给字段：超时 / abort 分别以 `kind: 'timeout' | 'aborted'` 结算，
   * 但**进程组外部的 SIGTERM**（`killTerminal` 的兜底 `process.kill(-pid, 'SIGTERM')`、
   * 会话停止、关闭终端）走的是 `close` 事件先到的那条路径——`kind` 仍是 `'exit'`、
   * `exitCode` 是 `128 + signalNumber`（SIGTERM → 143），只看 `kind` 区分不出
   * 「被中途打断」与「正常退出」，这类记录会被排障面板计入「需人工判断」。
   */
  signal: z.string().optional(),
  outputPath: z.string().optional(),
  terminalId: z.string().optional(),
  // FileDiffContent (declared in @openAwork/shared) has many optional fields
  // that are workspace-internal. We intentionally do **not** repeat its
  // shape here so this schema stays decoupled from the shared interface;
  // the `BashExecutionResult` type below narrows `diffs` back to the precise
  // `FileDiffContent[]` for downstream consumers.
  diffs: z.array(z.unknown()).optional(),
});

export type BashExecutionResult = Omit<z.infer<typeof bashOutputSchema>, 'diffs'> & {
  diffs?: FileDiffContent[];
};

// ---------- Permission scope ----------

/**
 * Builds a bash permission scope string anchored on the command's verb
 * arity. Mirrors opencode's `BashArity.prefix(tokens).join(" ") + " *"`
 * exactly via OpenAWork's existing `bashCommandScope` helper.
 */
export function buildBashPermissionScope(input: BashInput): string {
  return bashCommandScope(input.command);
}

// ---------- Description template loading ----------

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * `bash.txt` is shipped alongside the compiled JS. We try the source-tree
 * location first (development), then fall back to the dist-relative copy
 * (production). Identical placeholders to opencode's bash.txt:
 *   `${os}`, `${shell}`, `${chaining}`, `${maxLines}`, `${maxBytes}`.
 */
function loadDescriptionTemplate(): string {
  const candidates = [
    path.join(__dirname, 'bash.txt'),
    path.join(__dirname, '..', 'bash.txt'),
    path.join(__dirname, '..', '..', 'src', 'bash.txt'),
  ];
  for (const candidate of candidates) {
    try {
      return readFileSync(candidate, 'utf-8');
    } catch {
      // try the next candidate
    }
  }
  // Fallback: a terse stub so the tool stays usable even if the template
  // file is missing (e.g. broken bundle). The model still sees enough to
  // know how to call it.
  return '执行给定的 bash 命令。使用 `workdir` 参数代替 `cd`。`description` 请用 5-10 个词说明。';
}

const RAW_DESCRIPTION_TEMPLATE = loadDescriptionTemplate();

function renderDescription(): string {
  const shellChoice = pickShell();
  const shellName = path
    .basename(shellChoice.shell)
    .toLowerCase()
    .replace(/\.exe$/, '');
  // 只在渲染时注入：bash.txt 是跨平台模板，讲不了 Windows 盘符写法。
  // Unix 工具不存在的事 bash.txt 已写过，这里不重复。
  const powerShellPathRule =
    'Windows 路径写 `E:\\Projects\\x`，**不要**写 `/e/Projects/x`（会被解析成 `E:\\e\\Projects\\x`）；优先用 `workdir` 而不是 `cd`。';
  // powershell.exe (5.1) 与 pwsh.exe (7+) 都是 isPowerShell，但只有 5.1 缺 &&。
  const chaining = shellChoice.isPowerShell
    ? shellName === 'pwsh'
      ? [
          '当前是 PowerShell 7 (pwsh)：',
          '1) 有依赖的串行命令可用 `&&`，或拆成多次 bash 调用。',
          '2) 反引号 `` ` `` 是转义符（如 `` `n `` / `` `t `` / `` `" ``），不是 bash 命令替换。',
          '3) 多行内容优先用 here-string：`@\'...\'@ | Set-Content ...`；也可用 `python -c "..."` 单行脚本。',
          '4) “不要用换行分隔命令”只约束 bash；PowerShell 下换行不会被守卫拒绝。',
          '5) 串行命令之间只写 `;`，**不要**写裸 `&`——那是后台 Job 运算符，会把命令丢进后台并立刻返回一张作业表。',
          '6) 没有 `/dev/null`：丢弃 stderr 用 `2>$null`（写 `2>/dev/null` 会尝试去建 `<盘符>\\dev\\null` 文件）。',
          `7) ${powerShellPathRule}`,
        ].join(' ')
      : [
          '当前是 Windows PowerShell 5.1：',
          "1) 不支持 '&&'。有依赖的串行命令请拆成多次 bash 调用，或用 `cmd1; if ($?) { cmd2 }`。",
          '2) 反引号 `` ` `` 是转义符（如 `` `n `` / `` `t `` / `` `" ``），不是 bash 命令替换。',
          '3) 多行内容优先用 here-string：`@\'...\'@ | Set-Content ...`；也可用 `python -c "..."` 单行脚本。',
          '4) 可设 OPENAWORK_WINDOWS_SHELL=pwsh.exe 切到 PowerShell 7（支持 &&）。',
          '5) “不要用换行分隔命令”只约束 bash；PowerShell 下换行不会被守卫拒绝。',
          '6) 串行命令之间只写 `;`，**不要**写裸 `&`——那是后台 Job 运算符，会把命令丢进后台并立刻返回一张作业表。',
          '7) 没有 `/dev/null`：丢弃 stderr 用 `2>$null`（写 `2>/dev/null` 会尝试去建 `<盘符>\\dev\\null` 文件）。',
          `8) ${powerShellPathRule}`,
        ].join(' ')
    : '命令之间有依赖、必须串行时，请在同一次 bash 调用中用 \'&&\' 连接（例如 `git add . && git commit -m "message" && git push`）。例如某一步必须在另一步之前完成（如 cp 之前先 mkdir、git 操作之前先 write、git commit 之前先 git add），应该串行运行。';
  const osLabel =
    process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'Linux';
  return RAW_DESCRIPTION_TEMPLATE.replaceAll('${os}', `${osLabel}（${process.platform}）`)
    .replaceAll('${shell}', shellName)
    .replaceAll('${chaining}', chaining)
    .replaceAll('${maxLines}', String(MAX_OUTPUT_LINES))
    .replaceAll('${maxBytes}', String(MAX_OUTPUT_BYTES));
}

// ---------- Shell selection ----------

export function resolveShellChoiceForPlatform(
  platform: NodeJS.Platform,
  env: ShellSelectionEnv = process.env,
  options: ShellSelectionOptions = {},
): ShellChoice {
  return resolveShellChoiceForPlatformBase(platform, env, options);
}

function pickShell(): ShellChoice {
  return resolveShellChoiceForPlatform(process.platform, process.env);
}

// ---------- workdir resolution ----------

async function resolveBashWorkdir(
  workdir: string | undefined,
  sessionId?: string,
): Promise<string> {
  let candidate: string;
  let validation: ReturnType<typeof validateSessionWorkspacePath> | null;

  if (sessionId) {
    const sessionWorkingDirectory = assertSessionWorkingDirectory(sessionId);
    // 未绑定 + 显式盘符根/占位路径：改写到桌面默认目录；已绑定绝不改写。
    const requested = rewriteUnboundPlaceholderPath(sessionId, workdir ?? sessionWorkingDirectory);
    // 相对 workdir（"." / "sub/dir"）以会话工作目录为基准解析为绝对路径；
    // 越界解析失败仍按既有的 outside-session-workspace 语义拒绝，绝不静默接受。
    if (isWorkspaceAbsolutePath(requested)) {
      candidate = requested;
    } else {
      const resolvedRelative = resolveWorkspaceEntryPath(requested, sessionWorkingDirectory);
      if (!resolvedRelative) {
        throw new Error(
          `Workdir is outside current session workspace: ${requested} (session workspace: ${sessionWorkingDirectory})`,
        );
      }
      candidate = resolvedRelative;
    }
    validation = validateSessionWorkspacePath({ path: candidate, sessionId });
  } else {
    // 无会话上下文时相对 workdir 以全局 WORKSPACE_ROOT 为基准解析，与
    // `resolveUnscopedWorkspacePath` 保持一致；越界仍由下方 forbidden 分支拒绝。
    candidate = workdir
      ? isWorkspaceAbsolutePath(workdir)
        ? workdir
        : (resolveWorkspaceEntryPath(workdir, WORKSPACE_ROOT) ?? workdir)
      : WORKSPACE_ROOT;
    validation = null;
  }

  assertWorkspacePathSupportedByCurrentHost(candidate);

  const safe = validation?.ok
    ? validation.safePath
    : validation
      ? null
      : validateWorkspacePath(candidate);
  if (!safe) {
    if (validation?.ok === false && validation.reason === 'outside-session-workspace') {
      const workingDirectory =
        typeof sessionId === 'string' ? getSessionWorkingDirectory(sessionId) : null;
      throw new Error(
        workingDirectory
          ? `Workdir is outside current session workspace: ${candidate} (session workspace: ${workingDirectory})`
          : `Workdir is outside current session workspace: ${candidate}`,
      );
    }
    throw new Error(
      `Forbidden workspace path: ${candidate}. Provide an absolute path inside an allowed workspace root.`,
    );
  }
  try {
    const info = await stat(safe);
    if (!info.isDirectory()) {
      throw new Error(`Workdir is not a directory: ${safe}`);
    }
  } catch (error) {
    if (
      error instanceof Error &&
      'code' in error &&
      (error as NodeJS.ErrnoException).code === 'ENOENT'
    ) {
      throw new Error(`Workdir does not exist: ${safe}`);
    }
    throw error;
  }
  return safe;
}

/**
 * bash 调用的准入校验：shell 选择 → 命令守卫 → workdir 解析。
 *
 * 单独导出是为了让 `run_bash_in_background` 能在**返回 terminalId 之前**跑完这
 * 三步。终端登记发生在 `runBashCommand` 内部、且排在这三步之后，一旦这里被拒
 * 绝（命令含 `$()` / 反引号 / 多行 / sudo，或 workdir 越界 / 不存在），registry
 * 里就永远不会出现该 terminalId 的行；而模型已经拿到「启动成功 + id」，随后
 * `bash_output` 只能读到「terminal_id 不存在或不属于当前用户」——既误导又无法
 * 自纠（2026-10-12 线上排障命中的就是这条路径）。
 */
export async function resolveBashPreflight(
  input: BashInput,
  sessionId?: string,
): Promise<BashPreflight> {
  const shellChoice = pickShell();
  assertSafeShellCommand(input.command, {
    isPowerShell: shellChoice.isPowerShell,
    shellName: shellChoice.name,
    // 交互式会话把命令替换交给审批流程（权限阶梯会强制逐次确认、且只认精确
    // scope 的批准）；yolo / team 后台 / 渠道 / cron 仍在这里直接拒绝。
    dynamicEvaluation: resolveBashDynamicEvaluationPolicy(sessionId),
  });
  const cwd = await resolveBashWorkdir(input.workdir, sessionId);
  assertExecutorShellCommandAllowed({
    sessionId,
    command: input.command,
    workdir: cwd,
    workspaceRoot: sessionId ? (getSessionWorkingDirectory(sessionId) ?? cwd) : cwd,
  });
  return { cwd, shellChoice };
}

// ---------- Process orchestration ----------

/**
 * Tracking metadata threaded into `runBashCommand` so the session-wide
 * terminal registry can record this invocation, broadcast `terminal_*`
 * RunEvents, and allow targeted kill from the UI without aborting the
 * whole LLM turn.
 *
 * Foreground bash and background bash both go through this same path; the
 * `kind` discriminates which sandbox dispatch produced the call.
 */
export interface BashRunTracking {
  sessionId: string;
  userId: string;
  clientRequestId?: string;
  toolCallId?: string;
  toolName: string;
  kind: SessionTerminalKind;
  description?: string;
  /**
   * Optional abort controller that `killTerminal()` will `.abort()` to
   * terminate this specific run. When provided, the caller is also
   * expected to pass `signal: abortController.signal` so the existing
   * abort path picks it up.
   */
  abortController?: AbortController;
  /**
   * Optional pre-allocated terminalId. Used by `run_bash_in_background`
   * so it can return the id to the model *before* `runBashCommand`
   * begins, allowing the model's follow-up `bash_output(terminalId)`
   * call to look the registry up by id.
   */
  terminalId?: string;
  /**
   * Optional metadata persisted on the registry row (e.g. background
   * timeout, originating tool args).
   */
  metadata?: Record<string, unknown>;
}

export interface BashPreflight {
  /** 校验通过后的工作目录（绝对路径，已完成会话工作区边界判定）。 */
  cwd: string;
  /** 本次调用选定的 shell；执行必须与校验用同一个，避免两次选择漂移。 */
  shellChoice: ShellChoice;
}

interface RunOptions {
  signal?: AbortSignal;
  sessionId?: string;
  /**
   * Optional callback fired with the *current accumulated* stdout+stderr
   * snapshot as the child writes more output. Throttled internally so
   * even a chatty `dd if=/dev/zero | head -c 10MB` won't spam the caller
   * (and, indirectly, the SSE stream). Only fires while the process is
   * still running; the final value lands in the resolved `rawOutput`.
   */
  onPartialOutput?: (text: string) => void;
  /**
   * Session terminal tracking. When provided, the bash invocation is
   * registered into `session-terminal-registry` for the lifetime of the
   * process, so the UI can observe it and the user can kill it
   * individually without aborting the LLM stream.
   */
  tracking?: BashRunTracking;
  /**
   * 已完成的前置校验结果。调用方（`run_bash_in_background`）必须在返回
   * terminalId 之前先跑 {@link resolveBashPreflight} 做准入，把同一份结果传给
   * 这里执行，避免重复 stat / 重复选择 shell。
   */
  preflight?: BashPreflight;
}

interface SpawnOutcome {
  kind: 'exit' | 'timeout' | 'aborted' | 'spawn_error';
  code: number;
  rawOutput: string;
  capturedOutput: Awaited<ReturnType<BashOutputCapture['finish']>>;
  spawnError?: Error;
  /** POSIX 信号名，仅在子进程被信号终止时出现。 */
  signal?: NodeJS.Signals;
}

/**
 * Spawn the command under the chosen shell, stream-merge stdout+stderr,
 * and resolve once the process ends or one of the termination conditions
 * (timeout / abort) fires. Output capture keeps a bounded preview and spills
 * complete output once it exceeds the model-facing limit.
 */
function spawnAndCollect(
  command: string,
  cwd: string,
  timeoutMs: number,
  externalSignal: AbortSignal | undefined,
  onPartialOutput: ((text: string) => void) | undefined,
  onPidAssigned?: (pid: number | undefined) => void,
  shellChoice?: ShellChoice,
  trackingTerminalId?: string,
): Promise<SpawnOutcome> {
  return new Promise((resolve) => {
    const choice = shellChoice ?? pickShell();
    const args = choice.isPowerShell
      ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command]
      : [];
    const spawnTarget = choice.isPowerShell ? choice.shell : command;
    const spawnArgs = choice.isPowerShell ? args : [];

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(spawnTarget, spawnArgs, {
        cwd,
        // Non-interactive git env (GIT_EDITOR / GIT_PAGER / GIT_TERMINAL_PROMPT …)
        // goes through the child `env` rather than a `VAR=value cmd` prefix:
        // the prefix form is POSIX-only syntax and PowerShell parses it as an
        // executable name, which broke every git command on Windows.
        env: withNonInteractiveEnv(),
        // For non-PowerShell platforms, hand the command string to the
        // configured shell exactly as opencode does
        // (`ChildProcess.make(command, [], { shell, ... })`). Critically
        // there is **no** `-l` here — the previous `bash -lc` invocation
        // forced a login shell (loading user .bashrc / .profile), which
        // made command behaviour depend on the host machine. Node's
        // `{ shell: '/bin/bash' }` is equivalent to `bash -c <cmd>`.
        shell: choice.isPowerShell ? false : choice.shell,
        stdio: ['ignore', 'pipe', 'pipe'],
        // detached lets us kill the entire process group on POSIX so that
        // child shells (e.g. `npm run dev` -> node) get cleaned up too.
        detached: process.platform !== 'win32',
      });
    } catch (error) {
      resolve({
        kind: 'spawn_error',
        code: 1,
        rawOutput: '',
        capturedOutput: { content: '', rawOutput: '', truncated: false },
        spawnError: error instanceof Error ? error : new Error(String(error)),
      });
      return;
    }

    // Notify the registry of the child's pid as soon as spawn succeeds so
    // the UI can render it before the first chunk of output arrives.
    if (onPidAssigned) {
      try {
        onPidAssigned(child.pid);
      } catch {
        /* swallow — never fail the tool because of a tracking hook */
      }
    }

    let exited = false;
    // `exited` 表示结果已结算；`processClosed` 表示子进程真的结束了。
    // 二者必须分开：超时/中止会在进程退出前就返回结果，若复用同一个标志，
    // SIGKILL 兜底会因为 `exited === true` 而永远不触发。
    let processClosed = false;
    let escalationHandle: NodeJS.Timeout | null = null;
    let kind: SpawnOutcome['kind'] = 'exit';
    const capture = new BashOutputCapture();
    const registryDecoder = trackingTerminalId ? new StringDecoder('utf8') : undefined;
    let capturePending = Promise.resolve();
    let captureFinalized: Promise<Awaited<ReturnType<BashOutputCapture['finish']>>> | undefined;
    let timeoutHandle: NodeJS.Timeout | null = null;

    // Throttle partial output emission: at most one snapshot every
    // PARTIAL_THROTTLE_MS so a chatty `find /` won't flood the SSE
    // channel. A trailing timer ensures the very last chunk is delivered
    // even if it arrives within the throttle window.
    const PARTIAL_THROTTLE_MS = 80;
    let lastEmitMs = 0;
    let trailingTimer: NodeJS.Timeout | null = null;
    const emitPartial = () => {
      if (!onPartialOutput || exited) return;
      lastEmitMs = Date.now();
      onPartialOutput(capture.livePreview());
    };
    const scheduleEmit = () => {
      if (!onPartialOutput) return;
      const now = Date.now();
      const elapsed = now - lastEmitMs;
      if (elapsed >= PARTIAL_THROTTLE_MS) {
        if (trailingTimer) {
          clearTimeout(trailingTimer);
          trailingTimer = null;
        }
        emitPartial();
        return;
      }
      if (trailingTimer) return; // already scheduled
      trailingTimer = setTimeout(() => {
        trailingTimer = null;
        emitPartial();
      }, PARTIAL_THROTTLE_MS - elapsed);
    };

    let captureStopped = false;
    const appendRegistryDelta = (delta: string) => {
      if (!trackingTerminalId || !delta) return;
      try {
        appendTerminalOutputDelta(trackingTerminalId, delta);
      } catch {
        /* swallow — terminal tracking must not disrupt the output stream */
      }
    };
    const flushRegistryDecoder = () => {
      if (registryDecoder) appendRegistryDelta(registryDecoder.end());
    };
    const appendChunk = (chunk: Buffer) => {
      if (captureStopped) return;
      const pendingWrite = capture.append(chunk);
      if (registryDecoder) appendRegistryDelta(registryDecoder.write(chunk));
      if (pendingWrite) {
        child.stdout?.pause();
        child.stderr?.pause();
        capturePending = capturePending
          .then(() => pendingWrite)
          .finally(() => {
            if (!processClosed) {
              child.stdout?.resume();
              child.stderr?.resume();
            }
          });
      }
      scheduleEmit();
    };

    child.stdout?.on('data', (chunk: Buffer) => appendChunk(chunk));
    child.stderr?.on('data', (chunk: Buffer) => appendChunk(chunk));

    function onAbort(): void {
      if (exited) return;
      terminateWithEscalation();
      finalize('aborted', 130);
    }

    /**
     * SIGTERM 只是请求；捕获/忽略 TERM 的命令必须靠 SIGKILL 兜底。
     * 升级计时器只受 `processClosed` 约束，不能复用 `exited`——超时/中止
     * 会在进程真正退出前结算结果，复用 `exited` 会让兜底永远不执行。
     */
    function terminateWithEscalation(): void {
      if (processClosed) return;
      killTree('SIGTERM');
      // killTree 可能同步触发 close（测试替身/极端平台实现），再确认一次。
      if (processClosed || escalationHandle) return;
      escalationHandle = setTimeout(() => {
        escalationHandle = null;
        if (!processClosed) {
          killTree('SIGKILL');
        }
      }, SIGKILL_GRACE_MS);
      escalationHandle.unref?.();
    }

    function clearEscalation(): void {
      if (escalationHandle) {
        clearTimeout(escalationHandle);
        escalationHandle = null;
      }
    }

    const cleanup = () => {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
        timeoutHandle = null;
      }
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onAbort);
      }
    };

    const finalize = (next: SpawnOutcome['kind'], code: number, signal?: NodeJS.Signals) => {
      if (exited) return;
      exited = true;
      captureStopped = true;
      flushRegistryDecoder();
      kind = next;
      cleanup();
      // Cancel any pending trailing partial emit — the final value will
      // arrive via the resolved `rawOutput` path; sending one more
      // partial after that would race with the completion event.
      if (trailingTimer) {
        clearTimeout(trailingTimer);
        trailingTimer = null;
      }
      // Wait for buffered output and spill writes before closing the capture.
      captureFinalized ??= Promise.resolve().then(async () => {
        await capturePending;
        return capture.finish();
      });
      void captureFinalized.then(
        (captured) => {
          resolve({
            kind,
            code,
            rawOutput: captured.rawOutput,
            capturedOutput: captured,
            ...(signal ? { signal } : {}),
          });
        },
        (error: unknown) => {
          logGatewayWarn('[bash] Failed to finalize command output capture', { error });
          resolve({
            kind,
            code,
            rawOutput: capture.livePreview(),
            capturedOutput: {
              content: capture.livePreview(),
              rawOutput: capture.livePreview(),
              truncated: false,
            },
            ...(signal ? { signal } : {}),
          });
        },
      );
    };

    const killTree = (signal: NodeJS.Signals) => {
      if (!child.pid) return;
      try {
        if (process.platform === 'win32') {
          const killer = spawn('taskkill', ['/pid', String(child.pid), '/f', '/t'], {
            stdio: 'ignore',
            windowsHide: true,
          });
          // taskkill's async 'error' event (missing binary / PATH) would
          // otherwise surface as an unhandled exception and crash the gateway.
          killer.on('error', () => {
            /* best-effort kill */
          });
        } else {
          process.kill(-child.pid, signal);
        }
      } catch {
        try {
          child.kill(signal);
        } catch {
          // best-effort
        }
      }
    };

    timeoutHandle = setTimeout(() => {
      if (exited) return;
      terminateWithEscalation();
      finalize('timeout', 124);
    }, timeoutMs);

    if (externalSignal) {
      if (externalSignal.aborted) {
        onAbort();
      } else {
        externalSignal.addEventListener('abort', onAbort, { once: true });
      }
    }

    child.on('error', (error) => {
      processClosed = true;
      clearEscalation();
      cleanup();
      if (exited) return;
      exited = true;
      captureStopped = true;
      flushRegistryDecoder();
      captureFinalized ??= Promise.resolve().then(async () => {
        await capturePending;
        return capture.finish();
      });
      void captureFinalized.then(
        (captured) => {
          resolve({
            kind: 'spawn_error',
            code: 1,
            rawOutput: captured.rawOutput,
            capturedOutput: captured,
            spawnError: error,
          });
        },
        (captureError: unknown) => {
          logGatewayWarn('[bash] Failed to finalize command output capture', { captureError });
          const rawOutput = capture.livePreview();
          resolve({
            kind: 'spawn_error',
            code: 1,
            rawOutput,
            capturedOutput: { content: rawOutput, rawOutput, truncated: false },
            spawnError: error,
          });
        },
      );
    });

    child.on('close', (code, signal) => {
      processClosed = true;
      clearEscalation();
      if (exited) return;
      const exitCode = typeof code === 'number' ? code : signal ? resolveSignalExitCode(signal) : 1;
      finalize('exit', exitCode, signal ?? undefined);
    });
  });
}

// ---------- Public entry ----------

export async function runBashCommand(
  input: BashInput,
  options: RunOptions = {},
): Promise<BashExecutionResult> {
  // 准入校验与执行必须共用同一份结果（shell 选择 + cwd）。调用方若已提前跑过
  // （见 `resolveBashPreflight` 的注释），这里直接复用，避免二次 stat 与两次
  // 选择 shell 之间的漂移。
  const preflight = options.preflight ?? (await resolveBashPreflight(input, options.sessionId));
  const { cwd, shellChoice } = preflight;
  const timeoutMs = input.timeout ?? DEFAULT_BASH_TIMEOUT_MS;
  // Many models (especially smaller / non-Claude variants) skip the
  // `description` field even though the tool schema requests it. We
  // synthesize a short fallback from the command itself so the audit
  // trail and the terminal registry never end up with an empty
  // description, and we don't fail the call at the schema gate.
  const effectiveDescription = input.description ?? deriveBashDescription(input.command);

  // Register the terminal up-front if tracking is requested. This lets
  // the UI render an in-flight row even before any output arrives, and
  // gives `killTerminal` an abortController handle for targeted cancel.
  let trackingTerminalId: string | undefined;
  if (options.tracking) {
    const registered = registerTerminal({
      sessionId: options.tracking.sessionId,
      userId: options.tracking.userId,
      ...(options.tracking.clientRequestId
        ? { clientRequestId: options.tracking.clientRequestId }
        : {}),
      ...(options.tracking.toolCallId ? { toolCallId: options.tracking.toolCallId } : {}),
      toolName: options.tracking.toolName,
      kind: options.tracking.kind,
      command: input.command,
      description: effectiveDescription,
      cwd,
      ...(options.tracking.abortController
        ? { abortController: options.tracking.abortController }
        : {}),
      ...(options.tracking.terminalId ? { terminalId: options.tracking.terminalId } : {}),
      ...(options.tracking.metadata ? { metadata: options.tracking.metadata } : {}),
    });
    trackingTerminalId = registered.terminalId;
  }

  // Snapshot files in the workspace before exec so we can compute diffs
  // produced by the command (kept identical to the prior implementation).
  // collectWorkspaceReconcileDiffs needs both `before` and `after` snapshots
  // — we capture `after` post-exec.
  let beforeSnapshot: WorkspaceReconcileSnapshot | undefined;
  try {
    beforeSnapshot = await captureWorkspaceReconcileSnapshot(cwd);
  } catch {
    beforeSnapshot = undefined;
  }

  // When tracking is on, wrap the user-supplied onPartialOutput so the
  // registry sees every snapshot the model would see. The original
  // callback (e.g. the batch tool live preview) still fires unchanged.
  const wrappedPartialOutput = options.onPartialOutput;

  const onPidAssigned =
    trackingTerminalId !== undefined
      ? (pid: number | undefined) => setTerminalPid(trackingTerminalId, pid)
      : undefined;

  const outcome = await spawnAndCollect(
    input.command,
    cwd,
    timeoutMs,
    options.signal,
    wrappedPartialOutput,
    onPidAssigned,
    shellChoice,
    trackingTerminalId,
  );

  let diffs: FileDiffContent[] | undefined;
  if (beforeSnapshot) {
    try {
      const afterSnapshot = await captureWorkspaceReconcileSnapshot(cwd);
      diffs = await collectWorkspaceReconcileDiffs({
        workspaceRoot: cwd,
        before: beforeSnapshot,
        after: afterSnapshot,
      });
    } catch {
      diffs = undefined;
    }
  }

  // Combined-stream output was captured before any rolling-window bytes were discarded.
  const truncated = outcome.capturedOutput;

  // <bash_metadata> footer mirrors opencode's run() epilogue: append a
  // structured note when the run was killed by timeout / abort or never
  // started, so the model can recover with a different timeout / fix the
  // command. opencode wraps these in `<bash_metadata>...</bash_metadata>`;
  // we keep the same tag for parity.
  const metadataLines: string[] = [];
  if (outcome.kind === 'timeout') {
    metadataLines.push(
      `bash tool terminated command after exceeding timeout ${timeoutMs} ms. If this command is expected to take longer and is not waiting for interactive input, retry with a larger timeout value in milliseconds.`,
    );
  }
  if (outcome.kind === 'aborted') {
    metadataLines.push('User aborted the command');
  }
  if (outcome.kind === 'spawn_error') {
    const reason = outcome.spawnError?.message ?? 'unknown spawn error';
    metadataLines.push(`bash tool failed to spawn the command: ${reason}`);
  }
  if (outcome.signal) {
    metadataLines.push(
      `Process terminated by signal ${outcome.signal} (exit code ${outcome.code}).`,
    );
  }
  const shellCompatibilityHint = buildShellCompatibilityHint({
    cwd,
    command: input.command,
    output: outcome.rawOutput,
    exitCode: outcome.kind === 'exit' ? outcome.code : undefined,
    shellChoice,
  });
  if (shellCompatibilityHint) {
    metadataLines.push(shellCompatibilityHint);
  }
  const packageManagerHint = buildPackageManagerHint({
    cwd,
    output: outcome.rawOutput,
  });
  if (packageManagerHint) {
    metadataLines.push(packageManagerHint);
  }
  // 同一份判定喂两个出口：模型可见的 `<bash_metadata>` 提示，以及结构化的
  // `benignExit` 字段。两处各写一份判定迟早会错位（有提示没字段 / 有字段没提示）。
  const benignExitInput: BenignExitInput = {
    command: input.command,
    exitCode: outcome.code,
    kind: outcome.kind,
    isPowerShell: shellChoice.isPowerShell,
    // 退出码 2 的成因只能从 stderr 原文读出来（正则语法错误 / 路径不可用 / 选项
    // 错误共用同一个退出码）。漏传这一项会让 `buildPartialFailureHint` 回落到
    // 中性文案——不会说错，但也帮不上模型定位。
    output: outcome.rawOutput,
  };
  const benignExit = isBenignExitOne(benignExitInput);
  const benignExitHint = benignExit ? buildBenignExitHint(benignExitInput) : null;
  if (benignExitHint) {
    metadataLines.push(benignExitHint);
  } else {
    // 退出码 2 与「stderr 被抑制」是**两个独立事实**，可以同时成立：
    // `grep a b 2>/dev/null` 既可能部分路径不存在（2），也可能把真正的错误原因
    // 丢掉了。两条提示都要给，不要写成互斥分支。
    const partialFailureHint = buildPartialFailureHint(benignExitInput);
    if (partialFailureHint) {
      metadataLines.push(partialFailureHint);
    }
    // 良性退出码 1 与「stderr 被抑制」的提示互斥：grep 无匹配时
    // 再加“去掉 2>/dev/null”只会把模型引向错误方向。
    const suppressedStderrHint = buildSuppressedStderrHint({
      command: input.command,
      exitCode: outcome.code,
      kind: outcome.kind,
    });
    if (suppressedStderrHint) {
      metadataLines.push(suppressedStderrHint);
    }
  }
  // ESM / CommonJS 互操作错误与上面几条互不影响：它解释的是「脚本为什么跑不起来」，
  // 而不是退出码语义。放在最后，让最具体的错误解释紧贴输出。
  const esmRequireHint = buildEsmRequireHint({
    output: outcome.rawOutput,
    exitCode: outcome.code,
    kind: outcome.kind,
  });
  if (esmRequireHint) {
    metadataLines.push(esmRequireHint);
  }

  let finalOutput = truncated.content || '(no output)';
  if (metadataLines.length > 0) {
    finalOutput += `\n\n<bash_metadata>\n${metadataLines.join('\n')}\n</bash_metadata>`;
  }

  // Finalize the registry row: the spawn outcome's `kind` is already in
  // sync with the registry status taxonomy ('exit' → 'exited',
  // 'aborted'/'timeout'/'spawn_error' map 1:1).
  if (trackingTerminalId !== undefined) {
    const finalStatus =
      outcome.kind === 'exit'
        ? 'exited'
        : outcome.kind === 'aborted'
          ? 'aborted'
          : outcome.kind === 'timeout'
            ? 'timeout'
            : 'spawn_error';
    try {
      markTerminalExited({
        terminalId: trackingTerminalId,
        status: finalStatus,
        exitCode: outcome.code,
        ...(truncated.outputPath ? { outputPath: truncated.outputPath } : {}),
        finalSnapshot: outcome.rawOutput,
      });
    } catch {
      /* swallow — registry must never break the tool result */
    }
  }

  const result: BashExecutionResult = {
    command: input.command,
    description: effectiveDescription,
    cwd,
    exitCode: outcome.code,
    kind: outcome.kind,
    output: finalOutput,
    truncated: truncated.truncated,
    ...(benignExit ? { benignExit: true } : {}),
    ...(outcome.signal ? { signal: outcome.signal } : {}),
    ...(trackingTerminalId ? { terminalId: trackingTerminalId } : {}),
    ...(truncated.outputPath ? { outputPath: truncated.outputPath } : {}),
    ...(diffs && diffs.length > 0 ? { diffs } : {}),
  };
  return result;
}

/** Exported for unit tests; used by runBashCommand metadata footer. */
export function buildShellCompatibilityHint(input: {
  cwd: string;
  /** 原始命令；用于识别 PowerShell 会曲解的写法（如 `cd /e/...`）。 */
  command?: string;
  output: string;
  /** 正常退出时的退出码；缺失表示超时 / 中止 / 启动失败。 */
  exitCode?: number;
  shellChoice: ShellChoice;
}): string | null {
  if (!input.shellChoice.isPowerShell) {
    return null;
  }

  // PS 5.1 没有 &&：这一条会掩盖后续所有报错，命中即返回。
  // 解析器报错是本地化的，中文 Windows 上是「“&&”不是此版本中的有效语句分隔符」。
  if (
    /The token '&&' is not a valid statement separator|不是此版本中的有效语句分隔符/.test(
      input.output,
    )
  ) {
    return "PowerShell 5.1 不支持 '&&'：拆成多次 bash 调用，或用 `cmd1; if ($?) { cmd2 }`；也可设 OPENAWORK_WINDOWS_SHELL=pwsh.exe 切到 PowerShell 7。";
  }

  // 一次调用经常同时踩多个坑（`cd /e/... && grep ...` = 路径被曲解 + 命令不存在）。
  // 只报第一条会让模型修好一个、下一轮再撞另一个，所以全部收集后逐行输出。
  const hints = [
    detectMsysStylePath({ cwd: input.cwd, command: input.command, exitCode: input.exitCode }),
    detectMissingUnixTool(input.output),
    detectPowerShellParameterError(input.output),
    detectDevNullRedirect(input.output),
    detectBackgroundJobLeak(input.output),
    detectSilentFailure({ output: input.output, exitCode: input.exitCode }),
    buildPowerShellParserHint(input),
  ].filter((hint): hint is string => hint !== null);

  return hints.length > 0 ? hints.join('\n') : null;
}

const POWERSHELL_COMMAND_NOT_FOUND =
  /术语\s*'(?<cmd>[^']+)'\s*不会被识别|(?<cmd2>'[^']+')\s+is not recognized as an internal or external command/;

/**
 * PowerShell 默认没有 `grep` / `ls`(这里是Get-ChildItem 别名) / `find` / `sed` /
 * `awk` 这类 Unix 命令，模型却经常照着 bash 的习惯写。命中时给出专用工具替代方案，
 * 否则模型会把「命令不存在」当成「项目里没有这个东西」继续走偏。
 */
function detectMissingUnixTool(output: string): string | null {
  const match = POWERSHELL_COMMAND_NOT_FOUND.exec(output);
  if (!match) {
    return null;
  }
  const command = (match.groups?.['cmd'] ?? match.groups?.['cmd2'] ?? '').trim();
  // `find . -type f \( -name "*.ts" \)` 里 PowerShell 把 `-name` 当成了命令名。
  // 真实原因仍是「整条 Unix 命令都不存在」，别再教模型「找不到 -name 命令」。
  if (command.startsWith('-')) {
    return `PowerShell 把 \`${command}\` 当成了命令名——它是 Unix 风格的选项，不是命令，说明整条 Unix 命令在 Windows 上不存在。内容搜索用 Grep、找文件用 Glob、读文件用 Read。`;
  }
  return `PowerShell 找不到命令 ${command}：Windows 不带 Unix CLI 工具。优先用工具（内容搜索 Grep、找文件 Glob、读文件 Read），或 PowerShell 原生命令（Select-String / Get-ChildItem / Get-Content）。`;
}

/** `2>/dev/null` 在 PowerShell 里被解析成 `2> /dev/null`（向 E:\dev\null 写文件）。 */
function detectDevNullRedirect(output: string): string | null {
  if (!/(?:Out-File|Could not find a (?:part of the )?path)[^\r\n]*dev[\\/]null/i.test(output)) {
    return null;
  }
  return 'PowerShell 没有 /dev/null：`2>/dev/null` 会被解析成向 <盘符>\\dev\\null 写文件。丢弃 stderr 用 `2>$null`，或直接省略——工具已单独收集 stderr。';
}

/**
 * 裸 `&` 在 PowerShell 里是后台 Job 运算符：`cmd1 & cmd2` 不报错、立刻返回一张
 * 作业表，真正的输出还没跑出来。这类失败最难自查，必须显式提示。
 */
function detectBackgroundJobLeak(output: string): string | null {
  if (!/(?:PSJobTypeName\s*:?\s*BackgroundJob|\bJob\d+\s+BackgroundJob\b)/i.test(output)) {
    return null;
  }
  return 'PowerShell 里裸 `&` 是后台 Job 运算符：`cmd1 & cmd2` 会把 cmd2 丢进后台并立刻返回作业表，看起来像"什么都没执行"。串行请用 `;`，有依赖用 `; if ($?) { ... }`（PS 5.1）或 `&&`（pwsh）。';
}

/**
 * MSYS / WSL 风格路径：`cd /e/01.Projects/x`、`cd /mnt/c/Users/x`。
 *
 * PowerShell 不认盘符别名，`/e/01.Projects/x` 会被解析成「当前驱动器根 + e\」，
 * 即 `E:\e\01.Projects\x`（多一层 `e\`），于是报“找不到路径”。模型只会看到
 * 一个自己没写过的路径，通常想不到是斜杠形式导致的（2026-10-21 排障里 22 条
 * 诊断有 8 条栽在这里）。
 */
const MSYS_DRIVE_PATH =
  /(?:^|[;&|]\s*)(?:cd|chdir|set-location|sl|pushd)\s+["'`]?\/(?:mnt\/)?(?<drive>[A-Za-z])\/(?<rest>[^"'`;&|\r\n]*)/u;

function detectMsysStylePath(input: {
  cwd: string;
  command?: string;
  exitCode?: number;
}): string | null {
  // 只在真的失败时提示：极少数机器上 `E:\e\...` 确实存在，那时不该打扰。
  if (!input.command || input.exitCode === undefined || input.exitCode === 0) {
    return null;
  }
  const match = MSYS_DRIVE_PATH.exec(input.command);
  if (!match) {
    return null;
  }
  const drive = match.groups?.['drive']?.toUpperCase() ?? 'C';
  const rest = (match.groups?.['rest'] ?? '').replace(/[/\\]+$/, '');
  const cwdDrive = /^([A-Za-z]):[\\/]/.exec(input.cwd)?.[1]?.toUpperCase() ?? drive;
  const windowsPath = rest.length > 0 ? `${drive}:\\${rest.split('/').join('\\')}` : `${drive}:\\`;
  const misresolved =
    rest.length > 0
      ? `${cwdDrive}:\\${drive.toLowerCase()}\\${rest.split('/').join('\\')}`
      : `${cwdDrive}:\\${drive.toLowerCase()}`;
  return [
    `路径用了 MSYS 写法：\`/${drive.toLowerCase()}/${rest}\` 被 PowerShell 解析成 \`${misresolved}\`，所以报“找不到路径”。`,
    `Windows 下写成 \`${windowsPath}\`，或直接把该目录放进 \`workdir\`。`,
  ].join('');
}

/**
 * PowerShell cmdlet 只吃命名参数（`-Force` / `-Recurse` / `-Name`），模型却常把
 * bash 短选项整条搬过来（`ls -la`、`rm -rf`）。这时报的是“找不到与参数名称 'la'
 * 匹配的参数”，与 Unix 的语义完全对不上，需要点名替换写法。
 */
const PS_UNKNOWN_PARAMETER =
  /找不到与参数名称\s*['"`]?(?<zh>[^'"`\r\n:]+?)['"`]?\s*匹配的参数|A parameter cannot be found that matches parameter name\s*['"`](?<en>[^'"`\r\n]+)['"`]/i;
const PS_PARAMETER_SET_ERROR = /无法使用指定的命名参数解析参数集|Parameter set cannot be resolved/i;

function detectPowerShellParameterError(output: string): string | null {
  const unknown = PS_UNKNOWN_PARAMETER.exec(output);
  if (unknown) {
    const raw = (unknown.groups?.['zh'] ?? unknown.groups?.['en'] ?? '').trim();
    const param = raw.startsWith('-') ? raw : `-${raw}`;
    return [
      `PowerShell cmdlet 只认命名参数：\`${param}\` 是 Unix 短选项，不是有效参数。`,
      '对照：`ls -la`→`Get-ChildItem -Force`；`rm -rf x`→`Remove-Item -Recurse -Force x`；`cp -r a b`→`Copy-Item -Recurse a b`。',
      '只列目录用 Glob 更稳。',
    ].join('');
  }
  if (PS_PARAMETER_SET_ERROR.test(output)) {
    return '这是参数集冲突（`Measure-Object -Line -Sum` 不能同时用）：拆成两次调用，或改用 Select-String / Read 统计。';
  }
  return null;
}

/**
 * 非零退出且输出为空：唯一线索被剥走了，模型只能瞎猜。
 *
 * 首要成因**不是**报错，而是 PowerShell 的退出码语义：`-Command` 的进程退出码
 * 取自最后一条语句的 `$?`，`Select-String` / `Where-Object` 没有匹配时 `$?` 为
 * false，于是「零输出 + 退出码 1」。把它说成"引号写错"会让模型去改根本不存在的
 * 语法问题（2026-10-21 第 3 条正是这种）。
 */
function detectSilentFailure(input: { output: string; exitCode?: number }): string | null {
  if (input.exitCode === undefined || input.exitCode === 0) {
    return null;
  }
  if (input.output.trim().length > 0) {
    return null;
  }
  return [
    `命令退出码为 ${input.exitCode}，但没有任何 stdout / stderr 输出。`,
    'PowerShell 的退出码取自最后一条语句的 $?：筛选类 cmdlet（Select-String / Where-Object）',
    '没有匹配时就是这个表现，属于正常结果而非失败。',
    '若命令里嵌套了双引号，注意 `\\` 不是转义符——改用单引号包 pattern，或直接用 Grep 工具。',
  ].join('');
}

/**
 * 仅在明确是 PowerShell 解析器错误时提示，避免把业务脚本 stderr 里的
 * "Unexpected token" / 通用 ParserError 误判成 shell 语法问题。
 *
 * PS 5.1 / pwsh 的 `-Command` 常输出精简格式（`ParserError:` + `Line |` + `~~~`），
 * 既没有 `CategoryInfo` 也没有 `FullyQualifiedErrorId`，旧规则整条漏检。
 */
function buildPowerShellParserHint(input: {
  cwd: string;
  output: string;
  shellChoice: ShellChoice;
}): string | null {
  const hasParserLabel = /ParserError\s*:/i.test(input.output);
  const hasSourceLocation =
    /At line:\d+ char:\d+/i.test(input.output) ||
    /^Line\s*\|\s*$/m.test(input.output) ||
    /^\s*\|\s*[~^]+\s*$/m.test(input.output);

  const looksLikePowerShellParserError =
    /CategoryInfo\s*:\s*ParserError/i.test(input.output) ||
    /FullyQualifiedErrorId\s*:\s*(?:UnexpectedToken|MissingEndParenthesis|TerminatorExpectedAtEndOfString|InvalidEndOfLine|MissingFileSpecification)/i.test(
      input.output,
    ) ||
    (hasParserLabel && hasSourceLocation) ||
    (hasSourceLocation &&
      /(?:Unexpected token|The string is missing the terminator|Missing closing)/i.test(
        input.output,
      ));

  if (!looksLikePowerShellParserError) {
    return null;
  }

  const shellLabel = input.shellChoice.name.replace(/\.exe$/i, '');
  const chainHint =
    shellLabel === 'pwsh'
      ? '串行依赖可用 `&&`，或拆成多次 bash 调用。'
      : '串行依赖用 `; if ($?) { ... }`（PS 5.1）或安装 pwsh 后用 &&。';
  return `这是 PowerShell 语法错误（${input.shellChoice.name}），不是命令执行失败：多行内容用 here-string，双引号内嵌双引号要转义或改单引号；反引号是转义符不是命令替换。${chainHint}`;
}

function buildPackageManagerHint(input: { cwd: string; output: string }): string | null {
  if (input.output.includes('ERR_PNPM_NO_IMPORTER_MANIFEST_FOUND')) {
    return `当前目录 ${input.cwd} 下没有 pnpm importer manifest。请把 workdir 指到包含 package.json / package.json5 / package.yaml / pnpm-workspace.yaml 的目录后重试。`;
  }
  return null;
}

/**
 * 命令把 stderr 丢进「空设备」的写法:POSIX `/dev/null`、PowerShell `$null`、cmd `nul`。
 * 覆盖 `2>/dev/null`、`&>/dev/null`、`>/dev/null 2>&1`、`2>$null`、`2>nul`。
 */
const SUPPRESSED_STDERR_REDIRECT =
  /(?:&>>?|2>>?|\*>)\s*(?:\/dev\/null|\$null|nul)\b|>>?\s*\/dev\/null\s+2>&1\b/i;

/**
 * 退出码 1 在下列命令里是正常语义（未匹配 / 存在差异），不是执行失败。
 * 只在命令起始位置或 shell 分隔符后匹配，避免命中 `--grep` 之类的参数。
 */
const BENIGN_EXIT_ONE_COMMANDS = /(?:^|[;&|]\s*)(?:grep|rg|git\s+grep|diff|cmp)\b/u;
const GIT_DIFF_EXIT_FLAGS = /(?:^|[;&|]\s*)git\s+diff\b[^;&|]*\s--(?:exit-code|quiet)\b/u;

/**
 * 退出码 2 在下列命令里表示「部分输入有问题」——**有错误，但 stdout 可能仍有结果**。
 *
 * 只覆盖多输入搜索类命令：`grep` / `rg` / `git grep` 传多个路径时，任一路径不存在
 * 就会以 2 退出，而其余路径的匹配结果照常写进 stdout。`diff` / `cmp` 的 2 是真正的
 * 致命错误（文件读不到就没有可比对象），不在此列。
 */
const PARTIAL_FAILURE_EXIT_TWO_COMMANDS = /(?:^|[;&|]\s*)(?:grep|rg|git\s+grep)\b/u;

/**
 * grep / rg 退出码 2 的成因。
 *
 * 三种成因共用一个退出码，**只有 stderr 原文能区分**；把原因说死成任何一种都会
 * 把排查方向带偏。2026-12-04 排障现场就是反例——`grep -n 'setGroupNodes([])' f.ts`
 * 因空字符类报 `Unmatched [`，而提示写的是「有输入路径不存在或不可读」，模型据此
 * 去核对一个确实存在的文件，白烧一轮。
 */
type PartialFailureCause = 'regex' | 'path' | 'option' | 'unknown';

/**
 * 正则语法错误的 stderr 特征。
 *
 * GNU grep 打 `Unmatched [` / `Unmatched ( or \(` / `Invalid regular expression` /
 * `Invalid range end` / `Invalid back reference` / `Trailing backslash`；
 * BSD grep（macOS）打 `brackets ([ ]) not balanced` / `invalid repetition count(s)`；
 * ripgrep 打 `regex parse error`。三套都收，不按实现分叉。
 */
const REGEX_SYNTAX_ERROR_PATTERNS: readonly RegExp[] = [
  /Unmatched\s+[[(){}]/u,
  /Invalid regular expression/iu,
  /Invalid range end/iu,
  /Invalid character class/iu,
  /Invalid back reference/iu,
  /Trailing backslash/iu,
  /Invalid preceding regular expression/iu,
  /regex parse error/iu,
  /not balanced/iu,
  /invalid repetition count/iu,
  /empty \(sub\)expression/iu,
];

/** 输入路径不可用的 stderr 特征（GNU / BSD / ripgrep 共用这几句）。 */
const MISSING_PATH_PATTERNS: readonly RegExp[] = [
  /No such file or directory/iu,
  /cannot access/iu,
  /Is a directory/iu,
  /Permission denied/iu,
];

/** 选项 / 参数不被支持的 stderr 特征。 */
const BAD_OPTION_PATTERNS: readonly RegExp[] = [
  /unrecognized option/iu,
  /invalid option/iu,
  /unknown option/iu,
  /invalid argument/iu,
];

/**
 * 按 stderr 原文归类退出码 2 的成因。
 *
 * 判定顺序是 `option → regex → path`：选项错误会让命令根本跑不起来（GNU grep 打
 * usage 后直接退出），此时 pattern 里的元字符还没被编译，先判它才不会把
 * `grep --bogus '[' x` 归成正则问题。
 *
 * 拿不到 output（未接线 / 空输出）时返回 `unknown`——给中性文案，不猜原因。
 */
function classifyPartialFailureOutput(output: string | undefined): PartialFailureCause {
  if (output === undefined || output.length === 0) {
    return 'unknown';
  }
  if (BAD_OPTION_PATTERNS.some((pattern) => pattern.test(output))) {
    return 'option';
  }
  if (REGEX_SYNTAX_ERROR_PATTERNS.some((pattern) => pattern.test(output))) {
    return 'regex';
  }
  if (MISSING_PATH_PATTERNS.some((pattern) => pattern.test(output))) {
    return 'path';
  }
  return 'unknown';
}

/** 「退出码 1 = 正常语义」判定的入参。 */
export interface BenignExitInput {
  command: string;
  exitCode: number;
  kind: BashExecutionResult['kind'];
  /** 当前 shell 是否为 PowerShell；为 true 时退出码 1 不具“未匹配”语义。 */
  isPowerShell?: boolean;
  /**
   * 命令的原始输出（stdout + stderr 合并，**不含** `<bash_metadata>`）。
   *
   * 退出码 2 的原因不止一种——pattern 正则语法错误、输入路径不存在、选项不被支持
   * 都以 2 退出。只有读到 stderr 原文才能区分（见 `classifyPartialFailureOutput`）；
   * 缺席时 `buildPartialFailureHint` 回落到中性文案，**不猜**具体成因。
   *
   * 退出码 1 的判定（`isBenignExitOne`）不读该字段：那一档的语义只由命令名决定。
   */
  output?: string;
}

/**
 * 退出码 1 是否属于「未匹配 / 存在差异」这种正常语义。
 *
 * 与 {@link buildBenignExitHint} 共用同一判定：提示只写给模型看，排障包读的是
 * 结构化字段 `BashExecutionResult.benignExit`。
 *
 * PowerShell 下必须整条跳过：`grep` / `diff` / `cmp` 都不是内置命令，命令
 * 不存在同样以 1 退出。此时再说“通常表示未匹配，不是执行失败”，会和同一段
 * metadata 里 `detectMissingUnixTool` 的“找不到命令 grep”直接矛盾，把模型
 * 推向“grep 跑了但没匹配”的错误结论（2026-10-21 排障里连续踩了 8 次）。
 */
export function isBenignExitOne(input: BenignExitInput): boolean {
  if (input.kind !== 'exit' || input.exitCode !== 1) {
    return false;
  }
  if (input.isPowerShell) {
    return false;
  }
  return BENIGN_EXIT_ONE_COMMANDS.test(input.command) || GIT_DIFF_EXIT_FLAGS.test(input.command);
}

/**
 * 为 `grep` / `rg` / `git grep` / `diff` / `cmp` 的退出码 1 追加解释。
 *
 * 只负责**模型可见的文案**（`<bash_metadata>`）；结构化的 `isError` 由调用方按
 * `exitCode !== 0 && !benignExit` 收口（见 `benignExit` 字段的注释）。两处共用
 * `isBenignExitOne`，不要在这里再判一次。
 */
export function buildBenignExitHint(input: BenignExitInput): string | null {
  if (!isBenignExitOne(input)) {
    return null;
  }
  return [
    '命令退出码为 1；对 grep / rg / git grep / diff / cmp 来说，这通常表示',
    '“未匹配”或“存在差异”，不是执行失败。若预期有匹配，请检查 pattern、路径或比较对象。',
  ].join('');
}

/**
 * 为 `grep` / `rg` / `git grep` 的退出码 2 追加解释，**按 stderr 原文分叉成因**。
 *
 * 退出码语义是 0=有匹配 / 1=无匹配 / 2=有错误。而「有错误」至少有三种互不相干的
 * 来源：pattern 正则语法错误、输入路径不可用、选项不被支持。它们要的修法完全不同
 * （改 pattern / 改路径 / 改 flag），所以**不能只说一种**。
 *
 * 这一档必须走 `isError` 分支（`exitCode !== 0 && !benignExit`，`isBenignExitOne`
 * 只覆盖退出码 1），模型本来只收到一句「工具返回错误」；把成因说错比不说更糟——
 * 2026-12-04 现场：`grep -n 'setGroupNodes([])' f.ts` 报 `Unmatched [`（空字符类），
 * 而提示断言「有输入路径不存在或不可读」，模型据此去核对一个确实存在的文件。
 *
 * **不得**把退出码 2 判成 benign：它确实有错误，只是错误范围可能局限在部分输入。
 * `__tests__/tools/benign-exit-iserror.test.ts` 已把「退出码 2 仍是失败」钉死，
 * 这里只补模型可见的解释，不改 `isError`。
 */
export function buildPartialFailureHint(input: BenignExitInput): string | null {
  if (input.kind !== 'exit' || input.exitCode !== 2) {
    return null;
  }
  // PowerShell 下 grep / rg 不是内置命令，退出码 2 的含义完全不同（命令不存在
  // 通常是 1，但解析错误也是别的值），与 `isBenignExitOne` 同口径整条跳过。
  if (input.isPowerShell) {
    return null;
  }
  if (!PARTIAL_FAILURE_EXIT_TWO_COMMANDS.test(input.command)) {
    return null;
  }
  switch (classifyPartialFailureOutput(input.output)) {
    case 'regex':
      return [
        '命令退出码为 2；grep / rg 报的是**正则语法错误**，不是路径问题。',
        'pattern 按正则解释：()[]{}.*+?|^$ 都是元字符，匹配字面量要转义',
        '（`\\(` 匹配左括号，`\\[\\]` 匹配一对空方括号）；想表达「任一」写成 `(a|b|c)`。',
        '要按纯文本搜索，用 `grep -F` / `rg -F`。',
      ].join('');
    case 'option':
      return [
        '命令退出码为 2；grep / rg 报的是**选项 / 参数错误**',
        '（不是“没有匹配”，也不是路径问题）。',
        '同一个 flag 在不同实现（GNU grep / BSD grep / ripgrep）上不一定都支持，',
        '请按上面的 stderr 原文核对后再重试。',
      ].join('');
    case 'path':
      return [
        '命令退出码为 2；对 grep / rg 来说，这表示**有输入路径不存在或不可读**',
        '（不是“没有匹配”，那是退出码 1）。',
        'stdout 中可能仍包含其余路径的匹配结果；请先确认列出的路径都存在，',
        '或用 glob 找到真实文件名后再搜。',
      ].join('');
    default:
      return [
        '命令退出码为 2；对 grep / rg 来说，2 表示**执行过程中有错误**',
        '（不是“没有匹配”，那是退出码 1）。',
        '常见成因有三种：pattern 正则语法错误、输入路径不可用、选项不被支持。',
        'stdout 中可能仍包含其余路径的匹配结果；',
        '请按上面的 stderr 原文判断该改 pattern、改路径还是改 flag。',
      ].join('');
  }
}

/**
 * 退出码由**最后一段**简单命令决定（`a ; b` → b、`a | b` → b、`a && b` 成功时 → b），
 * 所以只看这一段的重定向。
 *
 * 按整串匹配会把「前置子命令顺手 `2>/dev/null`」误判成「失败原因被丢弃」——实测
 * 5 条排障记录都是这种形态：抑制属于 `sing-box check` / `nslookup`，真正的非零
 * 退出码来自末尾的 `grep -c`（匹配到 0 行）。模型收到那句提示后会去重跑一条
 * stderr 根本没被抑制的命令，白花一轮。
 *
 * `a && b` 里 a 失败时退出码其实来自 a，此处会漏报一次——这是有意的取舍：漏报
 * 只是少一句提示，误报会把排查方向带偏。
 */
function hasSuppressedStderrOnExitStatement(command: string): boolean {
  const statements = splitShellStatements(command);
  const exitStatement = statements.at(-1) ?? command;
  return SUPPRESSED_STDERR_REDIRECT.test(exitStatement);
}

/**
 * `cmd 2>/dev/null` 会把命令唯一能解释「为什么退出码非零」的 stderr 一并丢弃,
 * 结果只剩一份看起来正常(或残缺)的 stdout 配一个非零退出码——典型如 `du` 遍历到
 * 无权读取的子目录 / 不存在的路径时仍打印其余目标,却以 1 退出。此时模型很容易把
 * 真实失败误读成「工具误报」,故显式提示去掉抑制重定向。
 *
 * 三条互斥 / 收窄判据，缺一条就会变成噪音或假话：
 *
 * 1. **良性退出码优先**：`grep` 未匹配（退出码 1）已经有解释，再说「失败原因被
 *    丢弃」会让模型去追一个不存在的 stderr。本地调用点用 `else` 保证过，但 SSH
 *    远端路径是独立装配的，判定必须收在本函数内才两侧一致。
 * 2. **只看决定退出码的那一段**：见 {@link hasSuppressedStderrOnExitStatement}。
 * 3. **`kind` 必须是 `exit`**：超时 / 中止有自己的解释文案。
 */
export function buildSuppressedStderrHint(input: {
  command: string;
  exitCode: number;
  kind: BashExecutionResult['kind'];
  /** 与 {@link isBenignExitOne} 同口径：PowerShell 下退出码 1 不具「未匹配」语义。 */
  isPowerShell?: boolean;
}): string | null {
  if (input.kind !== 'exit' || input.exitCode === 0) {
    return null;
  }
  if (isBenignExitOne(input)) {
    return null;
  }
  if (!hasSuppressedStderrOnExitStatement(input.command)) {
    return null;
  }
  return [
    `命令退出码为 ${input.exitCode},但 stderr 已被重定向到空设备(如 2>/dev/null)——`,
    '唯一能说明失败原因的错误输出被丢弃,当前 stdout 可能只是本次运行的残存结果。',
    '请去掉 stderr 抑制后重试(如改为 `2>&1 | tail -n 20`),',
    '或先用 `[ -e <path> ]` 判断路径是否存在再统计。',
  ].join(' ');
}

/**
 * Node 在 ESM 项目里执行 CommonJS 脚本时给出的固定错误文案。
 *
 * 判据用**固定文案**而不是「命令里有 node」：错误由 Node 自己打印，与命令写法
 * 无关（`node script.js` / `node -e` / 经 `npx` 都会命中）；误报方向只是多一句
 * 提示，不会改 `isError`。
 */
const ESM_REQUIRE_ERROR = /require is not defined in ES module scope/u;

/**
 * `node` 在 `"type": "module"` 的项目里执行 CommonJS 脚本时的提示。
 *
 * 现场（2026-12-02 排障）：模型写了 `const fs = require('fs')` 的 `.js` 脚本，
 * node 以 `ReferenceError: require is not defined in ES module scope` 退出。
 * 错误文案本身已经说清原因，但模型往往只看到「命令失败」就重试同一个写法，
 * 因此把「怎么改」补进 metadata，省掉一轮无效重试。
 *
 * 三条判据：① `kind === 'exit'`（超时 / 中止有自己的解释）；② 退出码非零
 * （正常退出时输出里出现这句话，例如 `grep` 日志，不应触发）；③ 命中固定文案。
 */
export function buildEsmRequireHint(input: {
  output: string;
  exitCode: number;
  kind: BashExecutionResult['kind'];
}): string | null {
  if (input.kind !== 'exit' || input.exitCode === 0) {
    return null;
  }
  if (!ESM_REQUIRE_ERROR.test(input.output)) {
    return null;
  }
  return [
    '脚本被当作 ES module 执行（项目 package.json 含 "type": "module"），因此 `require` 不可用。',
    '改用 `import ... from ...`，或把脚本命名为 `.cjs`，',
    '或用 `node --input-type=commonjs` 显式声明 CommonJS。',
  ].join('');
}

// ---------- Tool registration ----------

export const bashToolDefinition: ToolDefinition<typeof bashInputSchema, typeof bashOutputSchema> = {
  name: 'bash',
  description: renderDescription(),
  inputSchema: bashInputSchema,
  outputSchema: bashOutputSchema,
  timeout: MAX_BASH_TIMEOUT_MS,
  execute: async () => {
    throw new Error('bash must execute through the gateway-managed sandbox path');
  },
};

// Re-export so callers (e.g. the truncation cleanup task or tests) have a
// single import surface. NOTE: `TRUNCATION_DIR` is @deprecated for actual
// file lookups — it's a static, single-workspace-root path that can diverge
// from where files are really written. Use `resolveWritableTruncationDir()`
// (from bash-output-truncator.js) for any real read/write/existence check.
export { TRUNCATION_DIR, listTruncationDirCandidates } from './bash-output-truncator.js';

// Best-effort directory cleanup on module load. Keeps truncation directories
// from ballooning across long-running gateway processes. Mirrors opencode's
// `Truncate.cleanup()` retention loop, simplified: drop files older than 7
// days across every candidate dir (workspace / data / tmp). Runs in the
// background; failures are swallowed because the next write recreates dirs.
const TRUNCATION_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
void (async () => {
  const { listTruncationDirCandidates: listDirs } = await import('./bash-output-truncator.js');
  const cutoff = Date.now() - TRUNCATION_RETENTION_MS;
  for (const dir of listDirs()) {
    try {
      const entries = await fsp.readdir(dir);
      await Promise.all(
        entries
          .filter((name) => name.startsWith('bash_'))
          .map(async (name) => {
            const file = path.join(dir, name);
            try {
              const info = await stat(file);
              if (info.mtimeMs < cutoff) {
                await fsp.rm(file).catch((error: unknown) => {
                  if (process.env['OPENAWORK_DEBUG_TRUNCATION_CLEANUP'] === '1') {
                    logGatewayWarn('Failed to remove stale bash truncation file', { error, file });
                  }
                });
              }
            } catch {
              // ignore
            }
          }),
      );
    } catch {
      // directory missing or unreadable — nothing to clean up
    }
  }
})();
