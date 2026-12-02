/**
 * Persistent terminal manager — runs long-lived shells (`bash -i` on the PTY
 * backend, a plain shell on the non-interactive pipe backend, or PowerShell
 * on Windows) that the user can keep typing into after the agent finished its
 * initial command. Sits next to `bash-tools.ts` (one-shot agent commands) and
 * `interactive-bash-tools.ts` (tmux-only) but solves a different need:
 * an editor-style integrated terminal.
 *
 * Lifecycle:
 *   spawn() → status='running'
 *           → status flips between 'running' (active stdout) and 'idle'
 *             (no output for >300ms, prompt visible, ready for input)
 *           → close() / process exit / abort → 'exited' | 'killed'
 *
 * Backend selection is delegated to `pty-backend.ts`: on Bun we allocate a real
 * PTY — via Bun's native `terminal` API on POSIX, and via the `bun-pty` package
 * on Windows (Bun's own Terminal API is POSIX-only) — so `isatty(0)`,
 * `vim`/`top`/`htop` and resize-aware TUIs work. Under Node, or when the PTY
 * module is unavailable, we degrade to piped stdio (input / output still flow,
 * but resize is a no-op).
 */

import { StringDecoder } from 'node:string_decoder';
import {
  getTerminal,
  getTerminalOutputSnapshot,
  markTerminalExited,
  registerTerminal,
  reopenTerminal,
  setTerminalPid,
  appendTerminalOutputDelta,
  type SessionTerminalRecord,
} from './session-terminal-registry.js';
import {
  spawnTerminalProcess,
  type TerminalProcess,
  type SpawnTerminalProcessInput,
} from './pty-backend.js';
import { resolveShellChoiceForPlatform } from '../tools/shell-choice.js';
import { resolveShellForSpawn } from './shell-profiles.js';

interface PersistentEntry {
  terminalId: string;
  sessionId: string;
  userId: string;
  process: TerminalProcess;
  cwd: string;
  /** Decodes PTY bytes across chunk boundaries so multi-byte runes survive. */
  decoder: StringDecoder;
  /** True after we've emitted the exit event to the registry. */
  closed: boolean;
  /**
   * True when the user explicitly hit "close" / kill — distinguishes
   * a graceful exit (`exited`) from a deliberate teardown (`killed`)
   * even though both end up triggering the same SIGTERM path.
   */
  userInitiatedClose: boolean;
}

const persistentByTerminalId = new Map<string, PersistentEntry>();

/** Initial PTY geometry; the frontend immediately sends a fit-resize. */
const DEFAULT_TERMINAL_COLS = 80;
const DEFAULT_TERMINAL_ROWS = 24;

/**
 * Upper bound on how long `initialCommand` waits for the shell to become
 * ready. The first output chunk flushes it earlier; a plain non-interactive
 * shell prints no prompt, so without this fallback the command would never
 * run on the pipe backend.
 */
const INITIAL_COMMAND_READY_TIMEOUT_MS = 150;

/**
 * Per-session cap on concurrently-live persistent terminals. Each spawn holds
 * a real child process plus two OS pipes and an in-memory buffer; without a
 * ceiling a buggy frontend retry loop (or a malicious client) hammering
 * `POST /sessions/:id/terminals` could spawn shells without bound and exhaust
 * the host's PIDs / file descriptors. The default is generous for legitimate
 * multi-pane use; tune via `OPENAWORK_MAX_PERSISTENT_TERMINALS_PER_SESSION`
 * (<=0 disables the cap).
 */
const DEFAULT_MAX_PERSISTENT_TERMINALS_PER_SESSION = 20;

/** Raised by {@link spawnPersistentTerminal} when the per-session cap is hit. */
export class PersistentTerminalLimitError extends Error {
  readonly limit: number;
  readonly sessionId: string;
  constructor(sessionId: string, limit: number) {
    super(
      `session ${sessionId} already has the maximum of ${limit} live terminals; ` +
        'close an existing terminal before opening another',
    );
    this.name = 'PersistentTerminalLimitError';
    this.limit = limit;
    this.sessionId = sessionId;
  }
}

function resolveMaxPersistentTerminalsPerSession(): number {
  const raw = process.env['OPENAWORK_MAX_PERSISTENT_TERMINALS_PER_SESSION'];
  if (raw === undefined || raw === null || raw.trim() === '') {
    return DEFAULT_MAX_PERSISTENT_TERMINALS_PER_SESSION;
  }
  const parsed = Number(raw);
  // Non-positive / NaN means "cap disabled", matching sibling dead-switch envs.
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.floor(parsed);
}

/** Count live (not-yet-closed) persistent terminals for a session. */
function countLivePersistentTerminals(sessionId: string): number {
  let count = 0;
  for (const entry of persistentByTerminalId.values()) {
    if (entry.sessionId === sessionId && !entry.closed) count += 1;
  }
  return count;
}

function getShell(): { shell: string; args: string[] } {
  const choice = resolveShellChoiceForPlatform(process.platform, process.env);
  if (choice.isPowerShell) {
    return { shell: choice.shell, args: ['-NoLogo', '-NoProfile'] };
  }
  // Non-login shell — `-i` is kept even on the pipe backend: it preserves line
  // editing / echo, and the shell still reads piped stdin.
  return { shell: choice.shell, args: ['-i'] };
}

/**
 * Resolve the shell for a spawn. The client only ever supplies an opaque
 * `shellProfileId`; the executable and argv both come from the server-side
 * allowlist (`shell-profiles.ts`). `resolveShellForSpawn` throws a typed
 * `InvalidShellProfileError` for an unknown id, so spawn is never reached.
 */
function resolveSpawnShell(shellProfileId: string | undefined): {
  shell: string;
  args: string[];
  shellProfileId?: string;
} {
  const fallback = getShell();
  return resolveShellForSpawn({
    ...(shellProfileId !== undefined ? { shellProfileId } : {}),
    platform: process.platform,
    env: process.env,
    defaultShell: fallback.shell,
    defaultArgs: fallback.args,
    onFallback: ({ requestedId, missingShell }) => {
      console.warn(
        `[persistent-terminals] shell profile '${requestedId}' resolved to missing executable '${missingShell}'; falling back to the default shell`,
      );
    },
  });
}

function terminalSnapshotText(terminalId: string): string {
  return getTerminalOutputSnapshot(terminalId)?.data ?? '';
}

export interface SpawnPersistentTerminalInput {
  /** 仅由服务端注入；SSH 通道复用持久终端的注册、限额与输入输出生命周期。 */
  processFactory?: (input: SpawnTerminalProcessInput) => TerminalProcess;
  sessionId: string;
  userId: string;
  cwd: string;
  /** Optional initial command piped into stdin once the shell is ready. */
  initialCommand?: string;
  /** Marks this row as user-created vs agent-created. */
  source: 'agent' | 'user';
  toolName?: string;
  description?: string;
  /**
   * Opaque server-allowlisted shell profile id. Absent → today's default
   * shell. Clients must never supply a shell path, argv or env.
   */
  shellProfileId?: string;
  /**
   * 内部字段：在**已有**终端行上原地重启（同一 terminalId）。
   *
   * 只有 `restartPersistentTerminal` 会设置它；路由层永远不直接传，
   * 因为「哪些行可重启」的判定（kind / 状态 / SSH 通道）必须留在服务端。
   */
  reopenTerminalId?: string;
}

export interface SpawnPersistentTerminalResult {
  terminal: SessionTerminalRecord;
}

export function spawnPersistentTerminal(
  input: SpawnPersistentTerminalInput,
): SpawnPersistentTerminalResult {
  // Enforce the per-session concurrency cap before spawning so a runaway
  // caller can't exhaust host processes / file descriptors. Checked against
  // the live in-memory entries (exited/killed terminals are removed from the
  // map), so closed terminals never count against the budget.
  const maxPerSession = resolveMaxPersistentTerminalsPerSession();
  if (maxPerSession > 0 && countLivePersistentTerminals(input.sessionId) >= maxPerSession) {
    throw new PersistentTerminalLimitError(input.sessionId, maxPerSession);
  }

  const resolvedShell = input.processFactory
    ? { shell: '(remote default)', args: [], shellProfileId: undefined }
    : resolveSpawnShell(input.shellProfileId);
  const { shell, args } = resolvedShell;
  const abortController = new AbortController();
  const decoder = new StringDecoder('utf8');
  const initialCommand = input.initialCommand?.trim() ?? '';
  let entry: PersistentEntry | undefined;

  // Shell-ready gate for `initialCommand`: writing it synchronously races the
  // shell's own startup (and a plain shell may not have consumed any input
  // yet). Flush on the first output chunk, with a bounded fallback timer for
  // shells that print no prompt — exactly once, cleared on exit/error.
  let initialCommandWritten = false;
  let initialCommandTimer: NodeJS.Timeout | undefined;
  let terminalProcess: TerminalProcess | undefined;

  const clearInitialCommandTimer = (): void => {
    if (initialCommandTimer !== undefined) {
      clearTimeout(initialCommandTimer);
      initialCommandTimer = undefined;
    }
  };

  const flushInitialCommandOnce = (): void => {
    if (initialCommandWritten || initialCommand.length === 0 || terminalProcess === undefined) {
      return;
    }
    initialCommandWritten = true;
    clearInitialCommandTimer();
    // 用 `\r`（Enter 的字节）而不是 `\n`：真实 PTY 上 `\r` 才是「回车」
    // （POSIX 侧由 tty 的 ICRNL 兜底，Windows ConPTY 直接吃 `\r`）；管道后端在
    // win32 会把行结束符规范成 `\r\n`，POSIX 交互式 shell 也接受裸 `\r`。
    terminalProcess.write(`${initialCommand}\r`);
  };

  const onData = (chunk: Uint8Array): void => {
    flushInitialCommandOnce();
    if (entry === undefined) return;
    const text = entry.decoder.write(Buffer.from(chunk));
    if (text.length > 0) appendTerminalOutputDelta(entry.terminalId, text);
  };

  const onError = (error: Error): void => {
    clearInitialCommandTimer();
    if (entry === undefined || entry.closed) return;
    entry.closed = true;
    persistentByTerminalId.delete(entry.terminalId);
    markTerminalExited({
      terminalId: entry.terminalId,
      status: 'spawn_error',
      finalSnapshot: `${terminalSnapshotText(entry.terminalId)}\n[spawn error] ${error.message}`,
    });
  };

  const onExit = (code: number | null, signal: string | null): void => {
    clearInitialCommandTimer();
    if (entry === undefined || entry.closed) return;
    entry.closed = true;
    persistentByTerminalId.delete(entry.terminalId);
    const exitCode = code ?? (signal ? 128 : 0);
    // 'killed' covers both kill API calls (which abort the controller)
    // and user-initiated panel close. 'exited' is the natural shell
    // exit (Ctrl-D, `exit`, parent terminated).
    const wasKilled = abortController.signal.aborted || entry.userInitiatedClose;
    markTerminalExited({
      terminalId: entry.terminalId,
      status: wasKilled ? 'killed' : 'exited',
      exitCode,
      finalSnapshot: terminalSnapshotText(entry.terminalId),
    });
  };

  try {
    terminalProcess = (input.processFactory ?? spawnTerminalProcess)({
      shell,
      args,
      cwd: input.cwd,
      env: {
        ...process.env,
        TERM: 'xterm-256color',
        COLUMNS: String(DEFAULT_TERMINAL_COLS),
        LINES: String(DEFAULT_TERMINAL_ROWS),
      },
      cols: DEFAULT_TERMINAL_COLS,
      rows: DEFAULT_TERMINAL_ROWS,
      onData,
      onExit,
      onError,
    });
  } catch (error) {
    // spawn can throw synchronously for an invalid cwd / shell. Re-throw
    // with a readable message so the route can surface it to the user
    // instead of crashing the request handler.
    throw new Error(
      `Failed to spawn shell '${shell}' in '${input.cwd}': ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  const spawnedProcess = terminalProcess;

  const labelCommand =
    initialCommand.length > 0
      ? initialCommand
      : input.source === 'user'
        ? '(交互终端)'
        : '(持久终端)';

  /**
   * 本次 spawn 的后端能力快照。新建与原地重启都要写这份数据（重启是换进程，
   * 能力随之变化），因此提到两处之前统一构造。
   */
  const spawnMetadata: Record<string, unknown> = {
    persistent: true,
    source: input.source,
    shell,
    ...(resolvedShell.shellProfileId ? { shellProfileId: resolvedShell.shellProfileId } : {}),
    backend: spawnedProcess.backend,
    // SSH channels report `pty` (a real remote PTY) even when the local
    // probe degraded to pipes, so the per-process backend is the honest
    // source for interactivity.
    interactive: spawnedProcess.backend === 'pty',
    // 本地 vs SSH 通道：SSH 终端的 channel 随连接生命周期存在，进程消失后
    // 无法原地重启（需要重新走 openTerminal），据此在重启入口拒绝。
    transport: input.processFactory ? 'ssh' : 'local',
  };

  const record =
    input.reopenTerminalId !== undefined
      ? reopenExistingOrThrow(
          input.reopenTerminalId,
          input.userId,
          abortController,
          spawnedProcess,
          spawnMetadata,
        )
      : registerTerminal({
          sessionId: input.sessionId,
          userId: input.userId,
          toolName: input.toolName ?? (input.source === 'user' ? 'quick_terminal' : 'bash'),
          kind: 'foreground',
          command: labelCommand,
          ...(input.description ? { description: input.description } : {}),
          cwd: input.cwd,
          initialStatus: 'running',
          abortController,
          metadata: spawnMetadata,
        });

  entry = {
    terminalId: record.terminalId,
    sessionId: input.sessionId,
    userId: input.userId,
    process: spawnedProcess,
    cwd: input.cwd,
    decoder,
    closed: false,
    userInitiatedClose: false,
  };
  persistentByTerminalId.set(record.terminalId, entry);

  abortController.signal.addEventListener(
    'abort',
    () => {
      spawnedProcess.kill();
    },
    { once: true },
  );
  setTerminalPid(record.terminalId, spawnedProcess.pid);

  if (initialCommand.length > 0) {
    initialCommandTimer = setTimeout(() => {
      initialCommandTimer = undefined;
      flushInitialCommandOnce();
    }, INITIAL_COMMAND_READY_TIMEOUT_MS);
  }

  return { terminal: record };
}

export interface WriteStdinResult {
  ok: boolean;
  error?: string;
}

export function writeStdinToTerminal(terminalId: string, data: string): WriteStdinResult {
  const entry = persistentByTerminalId.get(terminalId);
  if (!entry) return { ok: false, error: 'terminal_not_persistent' };
  if (entry.closed) return { ok: false, error: 'terminal_closed' };
  try {
    entry.process.write(data);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export interface ResizeTerminalInput {
  terminalId: string;
  cols: number;
  rows: number;
}

/**
 * Dispatches a resize to the terminal process. The PTY backend applies it
 * and the shell receives SIGWINCH; the pipe backend is a no-op. Always
 * reports `ok: true` for a known terminal so the frontend fit-addon can
 * call it without branching on the backend.
 */
export function resizeTerminal(input: ResizeTerminalInput): { ok: boolean } {
  const entry = persistentByTerminalId.get(input.terminalId);
  if (entry !== undefined && !entry.closed) {
    entry.process.resize(input.cols, input.rows);
  }
  return { ok: true };
}

export function isPersistentTerminal(terminalId: string): boolean {
  return persistentByTerminalId.has(terminalId);
}

export interface ClosePersistentTerminalResult {
  ok: boolean;
  error?: string;
}

export function closePersistentTerminal(terminalId: string): ClosePersistentTerminalResult {
  const entry = persistentByTerminalId.get(terminalId);
  if (!entry) return { ok: false, error: 'terminal_not_persistent' };
  if (entry.closed) {
    // 走到这里意味着**内存与 DB 分叉**：entry 说进程已收尾，而路由层刚查到的行
    // 仍是活跃态（路由层只对 `running` / `tmux-spawned` 的行调本函数，见
    // `routes/session-terminals.ts` 的 close 分支）。
    //
    // 「进程已退出但行还是 running」的现场表现就是「点了关闭，终端又回来了」——
    // 行停在 `exited` 而前端的可见集合刻意保留已结束终端（供原地重启），下一轮
    // reload 又把它渲染回来。这里补一次终态写入把它收敛成 `killed`（不在保留集合
    // 里），让「关闭」这个用户意图真正落库。真正的分流收口在路由层，本分支只是
    // 幂等兜底。
    markTerminalExited({ terminalId, status: 'killed' });
    return { ok: true };
  }
  // Mark before tearing down so the exit handler labels the row
  // 'killed' instead of 'exited'.
  entry.userInitiatedClose = true;
  entry.process.close();
  entry.process.kill();
  /**
   * **同步**落终态 —— 不能只靠退出回调。
   *
   * `process.close()/kill()` 只是发信号，真正的 `onExit` 要等进程退出（SIGKILL 兜底
   * 还有 500ms）才跑。而 `/close` 路由不等它，客户端拿到 200 后**立刻**重新拉快照：
   * 那一刻行还是 `running`，而前端可见集合（活终端 + 已结束但保留的前台终端）照常
   * 把它渲染回 tab 条 —— 表现就是「点了关闭，终端还在」，要等下一次兜底轮询
   * （10~20s）才消失。批量关闭（关闭其他 / 关闭全部）是并发多个 `/close`，同样
   * 全部落在退出回调之前，所以「没有一个关掉」。
   *
   * 与 `killTerminal` 的口径一致（见 `session-terminal-registry.ts` 那里同一理由的
   * 注释：「无条件落终态……那正是『点了终止、界面毫无变化』的来源」）。
   *
   * 幂等：退出回调稍后仍会带 `finalSnapshot` 再写一次，而 `markTerminalExited` 是
   * `UPDATE` + `COALESCE/MAX`，状态只会保持 `killed`（`userInitiatedClose` 已置位），
   * 输出快照不会被写小。
   */
  markTerminalExited({ terminalId, status: 'killed' });
  return { ok: true };
}

/**
 * 原地重启的注册侧收尾：把行改回 running 并接续回放缓冲。
 *
 * 失败时把刚 spawn 的进程杀掉再抛 —— 否则一个「状态没改成功但进程已起来」的
 * 孤儿 shell 会一直挂在会话上（用户既看不到它，也关不掉）。
 *
 * `metadata` 必须传**新进程**的后端能力：历史行可能记录着管道后端的
 * `interactive: false`，而这次重启起的是真 PTY。不刷新的话路由层 `toPublicTerminal`
 * 会一直回报降级，前端的降级提示条与「一键修复」入口就永远消不掉。
 */
function reopenExistingOrThrow(
  terminalId: string,
  userId: string,
  abortController: AbortController,
  spawnedProcess: TerminalProcess,
  metadata: Record<string, unknown>,
): SessionTerminalRecord {
  const reopened = reopenTerminal({ terminalId, userId, abortController, metadata });
  if (!reopened.ok || reopened.record === undefined) {
    try {
      spawnedProcess.kill();
    } catch (_error) {
      // 进程可能已经在 spawn 阶段自行退出，kill 失败无需处理。
    }
    throw new Error(
      `Failed to reopen terminal '${terminalId}': ${reopened.error ?? 'unknown_error'}`,
    );
  }
  return reopened.record;
}

export type RestartPersistentTerminalError =
  'terminal_not_found' | 'terminal_running' | 'terminal_not_restartable' | 'restart_failed';

export interface RestartPersistentTerminalInput {
  sessionId: string;
  userId: string;
  terminalId: string;
}

export interface RestartPersistentTerminalResult {
  ok: boolean;
  error?: RestartPersistentTerminalError;
  message?: string;
  terminal?: SessionTerminalRecord;
}

/**
 * 原地重启一个**已结束**的持久终端（同一 terminalId、同一份回放缓冲）。
 *
 * 语义边界：
 *   - 进程仍在跑 → 拒绝（`terminal_running`）。重启是「把已结束的标签救回来」，
 *     不是「热替换活进程」；活进程请用 kill/close。
 *   - 非 `foreground`（agent 的一次性命令、tmux 伪终端）→ 拒绝
 *     （`terminal_not_restartable`）：它们没有可继续的 shell。
 *   - SSH 通道（`metadata.transport === 'ssh'`）→ 拒绝：channel 已随连接消失，
 *     重建要走 `spawnSessionTerminal` 的 SSH 分支，不能在这里直接起本地 shell。
 *   - 终端行不存在 / 不属于该用户 → `terminal_not_found`。
 */
export function restartPersistentTerminal(
  input: RestartPersistentTerminalInput,
): RestartPersistentTerminalResult {
  const live = persistentByTerminalId.get(input.terminalId);
  if (live !== undefined && !live.closed) {
    return { ok: false, error: 'terminal_running' };
  }

  const record = getTerminal(input.terminalId, input.userId);
  if (!record || record.sessionId !== input.sessionId) {
    return { ok: false, error: 'terminal_not_found' };
  }
  // `transport` 是本轮新增字段；在此之前创建的 SSH 终端行没有它，因此再用
  // `metadata.shell === '(remote default)'` 兜底（`spawnSessionTerminal` 的 SSH
  // 分支就是用这个占位 shell 注册的）——否则会静默把远程终端「重启」成本地 shell。
  const isSshTerminal =
    record.metadata['transport'] === 'ssh' || record.metadata['shell'] === '(remote default)';
  if (record.metadata['persistent'] !== true || isSshTerminal) {
    return { ok: false, error: 'terminal_not_restartable' };
  }

  const source = record.metadata['source'] === 'agent' ? 'agent' : 'user';
  const shellProfileId =
    typeof record.metadata['shellProfileId'] === 'string'
      ? record.metadata['shellProfileId']
      : undefined;

  try {
    const result = spawnPersistentTerminal({
      sessionId: record.sessionId,
      userId: input.userId,
      cwd: record.cwd,
      source,
      ...(shellProfileId !== undefined ? { shellProfileId } : {}),
      reopenTerminalId: input.terminalId,
    });
    return { ok: true, terminal: result.terminal };
  } catch (error) {
    return {
      ok: false,
      error: 'restart_failed',
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * 进程是否仍存活（pid 可能是进程组组长，`kill(pid, 0)` 对两种情况都成立）。
 *
 * pid 缺失（SSH 通道）时一律按「未知 → 不算存活」处理：宁可把终态记成 `exited`
 * （事实是连接断了），也不要在没发信号的情况下标成用户主动 `killed`。
 */
function isTerminalProcessAlive(pid: number | undefined): boolean {
  if (pid === undefined || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * 关闭时终止所有仍存活的持久终端（终端面板里的 shell 及其前台命令）。
 *
 * 为什么必须在 onClose 里主动做：PTY 的 master 端在网关进程里，进程**正常退出**时内核
 * 会向对应会话发 SIGHUP；但被 systemd SIGKILL（撞 `TimeoutStopSec`）时不会走这条路径，
 * 残留的 shell 会留在 cgroup 里成为「重启后既看不见也关不掉」的孤儿。主动 SIGTERM
 * （SIGKILL 兜底由 `pty-backend` 的 `scheduleSigkill` 负责）能让它们干净退出。
 *
 * `userInitiatedClose` 只在**确认进程仍存活**时才置位：pid 已经消失说明它是自己退出的、
 * 只是 exit 事件还没派发，那种情况保持 `exited` 才是事实（否则会把自然退出记成被杀）。
 *
 * 不在这里清空 `persistentByTerminalId`：退出回调（`onExit`）负责摘表并落终态，提前清表
 * 会让终态丢失。返回被终止的数量，供关闭日志记录。
 */
export function killAllPersistentTerminals(): number {
  let killed = 0;
  for (const entry of persistentByTerminalId.values()) {
    if (entry.closed) continue;
    if (isTerminalProcessAlive(entry.process.pid)) {
      // 标成用户主动关闭，让 markTerminalExited 记 `killed` 而不是 `exited`。
      entry.userInitiatedClose = true;
    }
    try {
      entry.process.kill();
      killed += 1;
    } catch {
      /* 进程可能已自行退出；退出回调会把记录收敛掉 */
    }
  }
  return killed;
}

/** Test hook — kills every persistent process. */
export function __resetPersistentTerminalsForTest(): void {
  for (const entry of persistentByTerminalId.values()) {
    try {
      entry.process.kill();
    } catch {
      /* ignore */
    }
  }
  persistentByTerminalId.clear();
}
