/**
 * Git 执行器 —— 所有 git 子进程的唯一加固出口
 * ──────────────────────────────────────────
 *
 * 背景：`workspace/workspace-review.ts` 直接 `execFile('git', …)`，由此产生三个
 * 可复现的缺陷：
 *
 *  1. **路径被转义**：`core.quotepath` 默认 true，非 ASCII 路径返回
 *     `"\344\270\255\346\226\207.txt"` 这样的 C 风格八进制转义 —— 既不可读，也不
 *     是真实路径，下游 `join()` 必然指向不存在的文件。
 *  2. **可能永久挂住**：没有超时，git 一旦卡在凭据提示 / 卡死的 hook / NFS 上，
 *     Promise 永不 settle，整个 HTTP 请求跟着挂住。
 *  3. **并发互撞**：没有互斥，两条命令同时抢 `.git/index.lock`，各自失败。
 *
 * 本模块是唯一的收口。契约（任何一条都不得为了「方便」放宽）：
 *
 *  - 每条命令前置 `GIT_SAFE_CONFIG_ARGS`（quotepath / autocrlf / longpaths）；
 *  - 环境变量以 `GIT_SAFE_ENV` **收尾**展开，调用方无法覆盖（禁交互 / 禁可选锁 / 固定 locale）；
 *  - `cwd` 必须是绝对路径；
 *  - stdin 一定被 `end()`（有内容则先写入），git 永远不会等输入；
 *  - 墙上时钟上限，超时 SIGTERM → 宽限期后 SIGKILL，绝不留下孤儿进程；
 *  - stdout / stderr 都有字节上限，避免大仓库把内存打爆；
 *  - 失败统一抛 `GitCommandError`，`code` 由纯函数 `classifyGitFailure` 给出，
 *    调用方（路由 / UI 空态）只读 `code`，不解析 stderr 文案。
 *
 * 串行化不在这里做：需要互斥时由调用方用 `locks.ts` 的 `withWorktreeLock` 包住
 * 「读 + 写」这一整段，而不是只包单条命令（否则仍会读到别人的中间态）。
 */

import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';

import { GitCommandError, isGitCommandError } from './types.js';
import type { GitErrorCode, GitRunOptions, GitRunResult, GitRunner } from './types.js';

// ─── 安全基线 ──────────────────────────────────────────────────────────────

/**
 * 每条 git 命令前置的 `-c` 配置对。
 *
 *  - `core.quotepath=false`：路径原样输出。默认 true 时 git 会把非 ASCII 字节转成
 *    `\344\270\255…` 形式的 C 风格转义，中文 / emoji 文件名全部变成不可用的字符串。
 *  - `core.autocrlf=false`：禁止行尾转换，保证 diff / 内容比较看到的是工作区真实字节。
 *  - `core.longpaths=true`：Windows 上允许超过 MAX_PATH 的路径。
 */
export const GIT_SAFE_CONFIG_ARGS: readonly string[] = Object.freeze([
  '-c',
  'core.quotepath=false',
  '-c',
  'core.autocrlf=false',
  '-c',
  'core.longpaths=true',
]);

/**
 * 环境变量安全基线：合并时**最后**展开，调用方无法覆盖。
 *
 *  - `GIT_TERMINAL_PROMPT=0`：绝不弹终端提示（否则会静默挂住等输入）。
 *  - `GIT_OPTIONAL_LOCKS=0`：`status` 这类只读命令不再抢 index 锁。
 *  - `GIT_EDITOR=true` / `GIT_PAGER=cat`：编辑器、分页器退化成 no-op。
 *  - `LC_ALL=C`：stderr 固定英文，`classifyGitFailure` 才能稳定分类。
 *
 * `PATH` / `HOME` 刻意**不在这里**：它们由 `{ ...process.env }` 继承 —— 不同平台、
 * 不同打包环境（桌面 Sidecar / 容器）路径都不一样，硬编码必然出错。
 */
export const GIT_SAFE_ENV: Readonly<Record<string, string>> = Object.freeze({
  GIT_TERMINAL_PROMPT: '0',
  GIT_OPTIONAL_LOCKS: '0',
  GIT_EDITOR: 'true',
  GIT_PAGER: 'cat',
  LC_ALL: 'C',
});

/** 单条 git 命令的默认墙上时钟上限。 */
export const DEFAULT_GIT_TIMEOUT_MS = 30_000;

/** stdout 默认上限 4 MiB：porcelain / numstat 这类输出远达不到这个量级。 */
const DEFAULT_MAX_STDOUT_BYTES = 4 * 1024 * 1024;
/** stderr 默认上限 64 KiB，超限只保留尾部（hook 日志可能很长，头部没价值）。 */
const DEFAULT_MAX_STDERR_BYTES = 64 * 1024;
/** 错误 `message` 里保留的 stderr 尾部字符数，保证日志可读。 */
const ERROR_STDERR_TAIL_CHARS = 2 * 1024;
/** SIGTERM → SIGKILL 的宽限期：给 git 一点时间清理 index.lock。 */
const KILL_GRACE_MS = 250;

// ─── 失败分类（纯函数，路由 / 测试可直接复用） ─────────────────────────────

/** hook 相关：`.husky` / `lint-staged` / `pre-commit` 的失败都归到这里。 */
const HOOK_FAILURE_MARKERS: readonly string[] = [
  'hook declined',
  'pre-commit',
  '.husky',
  'lint-staged',
  'husky -',
];

/** 索引锁：`Unable to create '…/index.lock': File exists.` 是典型文案。 */
const INDEX_LOCK_MARKERS: readonly string[] = ['index.lock', 'file exists'];

const NOT_A_REPO_MARKERS: readonly string[] = ['not a git repository', 'not a git repo'];

/** 空仓库 / 无 HEAD：UI 要显示「还没有任何提交」，不能当成仓库损坏。 */
const NO_HEAD_MARKERS: readonly string[] = [
  "could not resolve 'head'",
  "ambiguous argument 'head'",
  'fatal: bad revision',
];

const AUTH_MARKERS: readonly string[] = [
  'authentication failed',
  'could not read username',
  'terminal prompts disabled',
  'permission denied (publickey)',
  // 「读不到远端」：git 把「无凭据 / 无权限 / SSH 连不上」统一收敛成这句话
  // （`fatal: Could not read from remote repository.`）。归到 `unknown` 会让面板
  // 显示「服务器错误」，而用户唯一能做的动作其实是检查凭据 / 仓库权限 —— 所以
  // 与 `auth_required` 同档（回归：`__tests__/workspace/git/remote.test.ts`）。
  'could not read from remote repository',
];

const REPO_CORRUPT_MARKERS: readonly string[] = [
  'not a valid object name',
  'loose object',
  'corrupt',
  'bad object',
];

const UNSUPPORTED_MARKERS: readonly string[] = [
  'unknown option',
  'is not a git command',
  'unsupported',
];

function containsAny(haystack: string, needles: readonly string[]): boolean {
  return needles.some((needle) => haystack.includes(needle));
}

/**
 * 把执行失败归类成 UI 空态可直接消费的 `GitErrorCode`。
 *
 * 判定顺序有意义：`hook_failed` / `index_locked` 必须**先于**通用规则 ——
 * pre-commit hook 的日志里会夹带 `error: bad object …`、`File exists` 之类的字样，
 * 先判通用规则会把「hook 拒绝提交」误报成「仓库损坏」。
 *
 * `argv` 与 `exitCode` 目前只用于签名完备（未来需要按子命令细分时才有用），
 * 分类本身只依赖 stderr 文案；`LC_ALL=C` 保证了文案稳定。
 */
export function classifyGitFailure(input: {
  readonly argv: readonly string[];
  readonly exitCode: number | null;
  readonly stderr: string;
}): GitErrorCode {
  const stderr = input.stderr.toLowerCase();

  if (containsAny(stderr, HOOK_FAILURE_MARKERS)) return 'hook_failed';
  if (containsAny(stderr, INDEX_LOCK_MARKERS)) return 'index_locked';

  if (containsAny(stderr, NOT_A_REPO_MARKERS)) return 'not_a_repo';
  // `unknown revision` 单独出现不足以下结论（可能是别的 ref），必须同时提到 HEAD。
  if (containsAny(stderr, NO_HEAD_MARKERS)) return 'no_head';
  if (stderr.includes('unknown revision') && stderr.includes('head')) return 'no_head';

  if (containsAny(stderr, AUTH_MARKERS)) return 'auth_required';
  if (containsAny(stderr, REPO_CORRUPT_MARKERS)) return 'repo_corrupt';
  if (containsAny(stderr, UNSUPPORTED_MARKERS)) return 'unsupported_git_version';

  // 「分支已存在」是**产品状态**而不是故障：用户换个名字即可。
  // 归到 `unknown` 会让路由层把它当未知故障 rethrow 成 500，面板只能显示
  // 「服务器错误」——而真正需要告诉用户的是「这个名字被占了」。
  // git 的文案是 `fatal: a branch named X already exists`（switch -c）。
  if (stderr.includes('already exists')) return 'branch_exists';

  return 'unknown';
}

// ─── 内部辅助 ──────────────────────────────────────────────────────────────

/** 命令的可读形式（只用于日志 / 错误体）。 */
function formatArgv(argv: readonly string[]): string {
  return `git ${argv.join(' ')}`;
}

/** 只保留尾部，避免超长 stderr / hook 日志把错误体撑爆。 */
function truncateTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `…${text.slice(text.length - maxChars)}`;
}

/**
 * 合并环境变量：`{ ...process.env, ...options.env, ...GIT_SAFE_ENV }`。
 *
 * 顺序即语义 —— 安全基线最后展开，调用方**无法**把 `GIT_TERMINAL_PROMPT` 改回 1。
 * `undefined` 值一律丢弃（Node 会把它写成字面量 "undefined"，污染子进程环境）。
 */
function buildEnv(
  extra: Readonly<Record<string, string | undefined>> | undefined,
): Record<string, string> {
  const merged: Record<string, string | undefined> = { ...process.env, ...extra, ...GIT_SAFE_ENV };
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(merged)) {
    if (value === undefined) continue;
    env[key] = value;
  }
  return env;
}

// ─── 执行器实现 ────────────────────────────────────────────────────────────

/** `SpawnGitRunner` 的构造参数。 */
export interface SpawnGitRunnerOptions {
  /** git 可执行文件路径；测试可指向替身脚本（用于稳定复现超时 / 大输出等路径）。 */
  readonly gitBinary?: string;
  /**
   * 默认墙上时钟上限（毫秒）；单次调用可用 `GitRunOptions.timeoutMs` 覆盖。
   *
   * 必须为正数：非正值会被 `setTimeout` 当成「立刻到点」，即**立即超时**。
   * 这是刻意不用 `shadow-git-store.ts` 里 `<=0 表示不限制` 的宽松解释 ——
   * 超时是防挂死的底线，不允许调用方无意中用 `0` 把它关掉。
   */
  readonly defaultTimeoutMs?: number;
}

/**
 * 基于 `child_process.spawn` 的 `GitRunner` 实现。
 *
 * 之所以不用 `execFile`：需要把 stdin 显式 `end()`、需要按字节截断 stdout/stderr、
 * 需要「SIGTERM → 宽限期 → SIGKILL」的两段式清理 —— 这三件事 `execFile` 都给不了。
 */
export class SpawnGitRunner implements GitRunner {
  private readonly gitBinary: string;
  private readonly defaultTimeoutMs: number;

  constructor(options: SpawnGitRunnerOptions = {}) {
    this.gitBinary = options.gitBinary ?? 'git';
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  }

  /**
   * 跑一条 git 命令。
   *
   * 只有退出码为 0 时才 resolve；非 0 一律抛 `GitCommandError`（`code` 已分类）。
   */
  run(argv: readonly string[], options: GitRunOptions): Promise<GitRunResult> {
    if (!isAbsolute(options.cwd)) {
      return Promise.reject(
        new GitCommandError(
          `git 执行目录必须是绝对路径，收到 "${options.cwd}"。` +
            `相对路径会随进程 cwd 漂移（桌面端 / 容器里尤其危险），请先解析成绝对路径。` +
            `命令：${formatArgv(argv)}`,
          { argv, code: 'unknown', exitCode: null },
        ),
      );
    }

    const args = [...GIT_SAFE_CONFIG_ARGS, ...argv];
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    const maxStdoutBytes = options.maxStdoutBytes ?? DEFAULT_MAX_STDOUT_BYTES;
    const maxStderrBytes = options.maxStderrBytes ?? DEFAULT_MAX_STDERR_BYTES;
    const env = buildEnv(options.env);

    return new Promise<GitRunResult>((resolve, reject) => {
      const child = spawn(this.gitBinary, args, {
        cwd: options.cwd,
        env,
        // 三路都用管道：stdin 由我们显式关闭，stdout/stderr 需要自己累计 + 截断。
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });

      let settled = false;
      let closed = false;

      const stdoutChunks: Buffer[] = [];
      let stdoutBytes = 0;
      // stderr 只保留尾部：滚动丢弃头部，避免 O(n) 的无界增长。
      const stderrChunks: Buffer[] = [];
      let stderrBytes = 0;

      let deadlineTimer: NodeJS.Timeout | undefined;
      let graceTimer: NodeJS.Timeout | undefined;

      const collectStdout = (): string => Buffer.concat(stdoutChunks).toString('utf8');

      const collectStderr = (): string => {
        const buffer = Buffer.concat(stderrChunks);
        const tail =
          buffer.length > maxStderrBytes ? buffer.subarray(buffer.length - maxStderrBytes) : buffer;
        return tail.toString('utf8');
      };

      const clearDeadline = (): void => {
        if (deadlineTimer !== undefined) {
          clearTimeout(deadlineTimer);
          deadlineTimer = undefined;
        }
      };

      const clearGrace = (): void => {
        if (graceTimer !== undefined) {
          clearTimeout(graceTimer);
          graceTimer = undefined;
        }
      };

      const onTimeout = (): void => {
        if (settled || closed) return;
        settled = true;
        clearDeadline();
        // 先礼后兵：SIGTERM 给 git 收拾 index.lock 的机会，宽限期后强杀。
        // 注意 graceTimer **不 unref 之外的清理**：即使下面已经 reject，也必须有
        // 一个兜底把子进程打死，否则会留下孤儿 git 进程。
        child.kill('SIGTERM');
        graceTimer = setTimeout(() => {
          if (closed) return;
          child.kill('SIGKILL');
        }, KILL_GRACE_MS);
        graceTimer.unref();
        reject(
          new GitCommandError(
            `git 命令超时（上限 ${timeoutMs}ms，已发送 SIGTERM，${KILL_GRACE_MS}ms 后强杀）。` +
              `常见原因：等待凭据输入、hook 卡死、index.lock 争抢、网络文件系统卡住。` +
              `命令：${formatArgv(argv)}`,
            { argv, code: 'timeout', exitCode: null },
          ),
        );
      };

      child.stdout?.on('data', (chunk: Buffer) => {
        // 超限后继续消费但丢弃：不消费会让子进程写满管道被阻塞，命令永远不退出。
        // 截断语义由调用方承担（porcelain / `-z` 记录可能被切成半个），
        // 因此这里不额外返回 truncated 标记 —— 契约见 types.ts。
        if (stdoutBytes >= maxStdoutBytes) return;
        const remaining = maxStdoutBytes - stdoutBytes;
        const slice = chunk.length <= remaining ? chunk : chunk.subarray(0, remaining);
        stdoutChunks.push(slice);
        stdoutBytes += slice.length;
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        stderrChunks.push(chunk);
        stderrBytes += chunk.length;
        while (stderrChunks.length > 1) {
          const head = stderrChunks[0];
          if (head === undefined) break;
          if (stderrBytes - head.length < maxStderrBytes) break;
          stderrChunks.shift();
          stderrBytes -= head.length;
        }
      });

      child.on('error', (error: Error) => {
        if (settled) return;
        settled = true;
        clearDeadline();
        clearGrace();
        const errno = error as NodeJS.ErrnoException;
        const code: GitErrorCode = errno.code === 'ENOENT' ? 'git_missing' : 'unknown';
        reject(
          new GitCommandError(
            code === 'git_missing'
              ? `找不到 git 可执行文件 "${this.gitBinary}"。请安装 git 并确认它在 PATH 上` +
                  `（Windows 通常在 Git for Windows 的 cmd 目录）。命令：${formatArgv(argv)}`
              : `启动 git 进程失败：${error.message}。命令：${formatArgv(argv)}`,
            { argv, code, exitCode: null, originalError: error },
          ),
        );
      });

      child.on('close', (code: number | null) => {
        closed = true;
        clearDeadline();
        clearGrace();
        if (settled) return;
        settled = true;

        const stderr = collectStderr();
        if (code === 0) {
          // 退出码为 0 是唯一成功路径；`GitRunResult.exitCode` 因此恒为 0，
          // 保留该字段是为了 `GitRunner` 契约完整（未来 `--exit-code` 类调用可能用到）。
          resolve({ stdout: collectStdout(), stderr, exitCode: 0 });
          return;
        }

        const classified = classifyGitFailure({ argv, exitCode: code, stderr });
        const stderrTail = truncateTail(stderr, ERROR_STDERR_TAIL_CHARS).trim();
        const exitLabel = code === null ? '被信号终止' : `退出码 ${code}`;
        reject(
          new GitCommandError(
            `git 命令失败（${exitLabel}，${classified}）：${formatArgv(argv)}` +
              (stderrTail.length > 0 ? `；stderr：${stderrTail}` : ''),
            { argv, code: classified, exitCode: code, stderr },
          ),
        );
      });

      // stdin 一定要关：不关时 git 会一直等输入（`commit -F -`、`hash-object --stdin`
      // 之类），表现是「命令永远不返回」。
      // 另外必须挂 'error' 监听：子进程可能先退出（参数错误 / 命令不存在），此时写入
      // 会触发 EPIPE，未处理的 'error' 事件会直接打崩进程；真实原因由退出码表达。
      const stdin = child.stdin;
      if (stdin !== null) {
        stdin.on('error', () => undefined);
        if (options.stdin !== undefined) {
          stdin.end(options.stdin);
        } else {
          stdin.end();
        }
      }

      deadlineTimer = setTimeout(onTimeout, timeoutMs);
      deadlineTimer.unref();
    });
  }
}

/** 共享实例：仓库内绝大多数调用点直接用这个。 */
export const defaultGitRunner: GitRunner = new SpawnGitRunner();

// ─── 版本探测 ──────────────────────────────────────────────────────────────

/** `git version 2.39.5 (Apple Git-154)` → 2.39.5；patch 缺省（`2.39`）时按 0 处理。 */
const VERSION_PATTERN = /(\d+)\.(\d+)(?:\.(\d+))?/;

/**
 * 探测 git 版本，用于「功能是否可用」的门控（例如 `switch` 需要 ≥ 2.23）。
 *
 * 失败语义：拿不到二进制 → `git_missing`；输出不可解析 → `unknown`
 * （后者通常意味着 PATH 上的 `git` 不是官方实现，需要用户自查，不能静默降级）。
 */
export async function probeGitVersion(
  runner: GitRunner = defaultGitRunner,
  cwd: string = process.cwd(),
): Promise<{ major: number; minor: number; patch: number; raw: string }> {
  let stdout: string;
  try {
    const result = await runner.run(['version'], { cwd });
    stdout = result.stdout;
  } catch (error) {
    // 执行器已经给出分类错误（git_missing / timeout / …），原样上报，不要二次包装。
    if (isGitCommandError(error)) throw error;
    const errno = error as NodeJS.ErrnoException;
    const code: GitErrorCode = errno.code === 'ENOENT' ? 'git_missing' : 'unknown';
    throw new GitCommandError(`探测 git 版本失败：${String(error)}`, {
      argv: ['version'],
      code,
      exitCode: null,
      originalError: error,
    });
  }

  const raw = (stdout.trim().split('\n')[0] ?? '').trim();
  const match = VERSION_PATTERN.exec(raw);
  const majorText = match?.[1];
  const minorText = match?.[2];
  if (majorText === undefined || minorText === undefined) {
    throw new GitCommandError(
      `无法解析 git 版本号：${raw.length > 0 ? raw : '（输出为空）'}。` +
        `请确认 PATH 上的 git 是可用的官方实现（如 Git for Windows / 系统包管理器安装的 git）。`,
      { argv: ['version'], code: 'unknown', exitCode: 0, stderr: stdout },
    );
  }

  return {
    major: Number(majorText),
    minor: Number(minorText),
    patch: Number(match?.[3] ?? '0'),
    raw,
  };
}
