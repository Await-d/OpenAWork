/**
 * SSH 远端后台 bash 派发。
 *
 * 绑定 SSH 连接的会话里，`run_bash_in_background` 不再是「本地 spawn + 本地
 * 进程句柄」，而是「远端 PTY channel + channel 级终止钩子」：
 *
 *   起 → `manager.openTerminal` 拿一条远端 PTY，写入 `cd <cwd> && <command>`。
 *        channel 的 data / exit 事件直接喂给 `session-terminal-registry` —— 与本地
 *        同一张表、同一套 `terminal_*` 事件，前端后台任务面板零改动。
 *   读 → `bash_output` 走 registry，与执行位置无关（无需远端版本）。
 *   杀 → registry 的 `setTerminalTerminator` 钩子关闭 channel，远端 shell 收到
 *        SIGHUP 带走前台子进程；`killTerminal` 因此绝不会走 `process.kill(pid)`
 *        兜底（那条路径只对「进程在网关本机」成立）。
 *
 * 四条不变量：
 *
 * 1. **绝不写 pid**（不调 `setTerminalPid`）：远端 pid 属于另一台主机，写进
 *    registry 会让 `killTerminal` 的 pid 兜底打到本机同号进程。
 * 2. **失败必须收敛成终态**：channel 建不起来 / 写入抛错时行不能停在 `running`
 *    （否则 `bash_output` 永远返回 running，模型无法自纠）。
 * 3. **终态只落一次**：`killTerminal` 已经 mark 过 `killed`，`onExit` 不得再用
 *    退出码覆盖它。本地路径靠 `signal.aborted` 判，这里靠 `settled` 标志。
 * 4. **超时先落终态、再关 channel**：`terminalProcess.kill()` 会同步触发 `onExit`，
 *    反过来写会让 `onExit` 抢先以 `exited` 收敛、`settle('timeout')` 随后空转，
 *    超时被误报成「正常退出」；而只 mark 不关会让远端进程变孤儿（PTY 一断 SIGHUP
 *    才带走前台子进程）。两步都不能少，顺序也不能反。
 *
 * 与本地路径的已知差异（不是缺陷，是远端 PTY 的固有形态）：
 *
 * - 输出尾巴包含远端 shell 的 prompt 与命令回显（PTY echo），本地路径只有进程
 *   自身的 stdout/stderr。
 * - 远端 Windows 主机（powershell / cmd）按各自行尾写入，但**退出码语义**只保证
 *   `exit` 无参数 = 最后一条命令的状态；cmd 下 `exit` 恒为 0，此时 `bash_output`
 *   的 exitCode 不可作为失败判据。
 */

import type { SSHConnectionManager } from '@openAwork/agent-core';
import { StringDecoder } from 'node:string_decoder';
import { logGatewayWarn } from '../infra/gateway-logger.js';
import {
  appendTerminalOutput,
  appendTerminalOutputDelta,
  getTerminal,
  listSessionTerminals,
  markTerminalExited,
  registerTerminal,
  setTerminalTerminator,
} from '../session/session-terminal-registry.js';
import { detectRemoteShell, remoteDirectoryCommand } from '../session/ssh-terminal-directory.js';
import { attachSshTerminalProcess } from '../session/ssh-terminal-process.js';
import { peekSshService } from '../ssh/ssh-service.js';
import { resolveBashDynamicEvaluationPolicy } from './bash-dynamic-evaluation-policy.js';
import { assertExecutorShellCommandAllowed } from './shell-write-scope-guard.js';
import { assertSafeShellCommand, deriveBashDescription } from './bash-tools.js';
import {
  DEFAULT_BACKGROUND_TIMEOUT_MS,
  MAX_ACTIVE_BACKGROUND_PER_SESSION,
  generateBackgroundTerminalId,
  runBackgroundBashInputSchema,
  type BackgroundBashDispatchContext,
  type BackgroundBashSpawnResult,
} from './run-background-bash-tools.js';
import { resolveRemotePath, type SshRemoteExecutionContext } from './ssh-remote-execution.js';

type TerminalStatus = Parameters<typeof markTerminalExited>[0]['status'];

/** 远端 PTY 的初始窗口；后台命令没有交互需求，给一个能容下进度条的尺寸。 */
const REMOTE_PTY_COLS = 120;
const REMOTE_PTY_ROWS = 30;

/** 远端 workdir 存在性探测的超时（与 `spawn-session-terminal` 同口径）。 */
const REMOTE_DIRECTORY_CHECK_TIMEOUT_MS = 10_000;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatTargetLabel(context: SshRemoteExecutionContext): string {
  const user = context.username.length > 0 ? `${context.username}@` : '';
  return `${user}${context.host}:${context.port}`;
}

/**
 * 远端后台 bash 的入口。契约与 `dispatchRunBashInBackground` 一致：
 * 成功立刻返回 terminalId（命令已在远端跑起来），失败把**真实原因**同步交回
 * 模型 —— 绝不在没有终端行的情况下返回一个 id。
 */
export async function dispatchRemoteRunBashInBackground(input: {
  context: BackgroundBashDispatchContext;
  ssh: SshRemoteExecutionContext;
  rawInput: unknown;
}): Promise<{ ok: true; output: BackgroundBashSpawnResult } | { ok: false; error: string }> {
  const parsed = runBackgroundBashInputSchema.safeParse(input.rawInput);
  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues.map((i) => i.message).join('; '),
    };
  }

  // 与本地同一道命令守卫：后台命令不因为「跑在远端」就放宽。
  // 远端固定 POSIX / powershell / cmd，这里按 posix 校验（命令替换的放行口径仍由
  // 会话档位决定，与前台 `bash` 完全一致）。
  try {
    assertSafeShellCommand(parsed.data.command, {
      isPowerShell: false,
      shellName: 'sh',
      dynamicEvaluation: resolveBashDynamicEvaluationPolicy(input.context.sessionId),
    });
  } catch (error) {
    return { ok: false, error: `后台命令未启动：${errorMessage(error)}` };
  }

  // 与本地同一个并发上限：远端 PTY 同样是主机资源，且 registry 是同一张表。
  const running = listSessionTerminals({
    sessionId: input.context.sessionId,
    userId: input.context.userId,
    includeClosed: false,
    limit: 200,
  }).filter((t) => t.kind === 'background');
  if (running.length >= MAX_ACTIVE_BACKGROUND_PER_SESSION) {
    return {
      ok: false,
      error: `当前会话后台 bash 数量已达上限 (${MAX_ACTIVE_BACKGROUND_PER_SESSION})。请等待已有任务退出或先调 bash_kill。`,
    };
  }

  const service = peekSshService();
  const connection = service?.getConnection(input.context.userId, input.ssh.connectionId);
  if (!service || !connection) {
    return { ok: false, error: 'SSH 连接不存在或不属于当前用户，后台命令未启动。' };
  }
  const manager: SSHConnectionManager = service.getManager();
  if (manager.getStatus(input.ssh.connectionId) !== 'connected') {
    return { ok: false, error: 'SSH 连接已断开，后台命令未启动。请先恢复连接后重试。' };
  }
  if (!manager.openTerminal) {
    return { ok: false, error: 'SSH 连接不支持交互终端（openTerminal 不可用），后台命令未启动。' };
  }

  const workdir = resolveRemotePath(input.ssh, parsed.data.workdir ?? input.ssh.baseDir);
  try {
    assertExecutorShellCommandAllowed({
      sessionId: input.context.sessionId,
      command: parsed.data.command,
      workdir,
      workspaceRoot: input.ssh.baseDir,
      canonicalize: false,
    });
  } catch (error) {
    return { ok: false, error: `后台命令未启动：${errorMessage(error)}` };
  }

  // workdir 存在性必须在**返回 terminalId 之前**校验：终端一旦登记、模型就拿到
  // id，随后 `bash_output` 只能读到一句 `cd: No such file or directory`，既误导
  // 又无法自纠（本地 `resolveBashPreflight` 同一个理由）。
  let shell: Awaited<ReturnType<typeof detectRemoteShell>>;
  let directory: ReturnType<typeof remoteDirectoryCommand>;
  try {
    shell = await detectRemoteShell(manager, input.ssh.connectionId);
    directory = remoteDirectoryCommand(shell, workdir);
    const checked = await manager.execCommand(input.ssh.connectionId, directory.command, {
      timeoutMs: REMOTE_DIRECTORY_CHECK_TIMEOUT_MS,
    });
    if (checked.timedOut || checked.exitCode !== 0) {
      return {
        ok: false,
        error: [
          `远端工作目录 ${workdir} 不可访问，后台命令未启动。`,
          checked.timedOut ? '目录检查超时。' : checked.stderr.trim(),
          '请先确认目录路径（如 `ls -d <path>`），或改用 workdir 传入已存在的目录。',
        ].join(' '),
      };
    }
  } catch (error) {
    return { ok: false, error: `后台命令未启动：${errorMessage(error)}` };
  }

  let channel: Awaited<ReturnType<NonNullable<SSHConnectionManager['openTerminal']>>>;
  try {
    channel = await manager.openTerminal(input.ssh.connectionId, {
      cols: REMOTE_PTY_COLS,
      rows: REMOTE_PTY_ROWS,
    });
  } catch (error) {
    return { ok: false, error: `远端 PTY 打开失败，后台命令未启动：${errorMessage(error)}` };
  }

  const terminalId = generateBackgroundTerminalId();
  const abortController = new AbortController();
  const timeoutMs = parsed.data.timeout ?? DEFAULT_BACKGROUND_TIMEOUT_MS;
  const description = parsed.data.description ?? deriveBashDescription(parsed.data.command);

  // 先登记再 attach：`attachSshTerminalProcess` 在 microtask 里 resume channel，
  // 登记必须已经存在，否则首屏输出会丢（与 `persistent-terminals` 同序）。
  // `transport: 'ssh'` 让持久终端的「重启」入口拒绝这条行 —— agent 的一次性命令
  // 不该被用户手动重启成另一个 shell。
  registerTerminal({
    sessionId: input.context.sessionId,
    userId: input.context.userId,
    toolName: 'run_bash_in_background',
    kind: 'background',
    command: parsed.data.command,
    description,
    cwd: directory.cwd,
    terminalId,
    abortController,
    initialStatus: 'running',
    ...(input.context.clientRequestId ? { clientRequestId: input.context.clientRequestId } : {}),
    ...(input.context.toolCallId ? { toolCallId: input.context.toolCallId } : {}),
    metadata: {
      transport: 'ssh',
      host: formatTargetLabel(input.ssh),
      timeoutMs,
    },
  });

  let settled = false;
  let timeoutTimer: NodeJS.Timeout | undefined;
  const settle = (status: TerminalStatus, exitCode?: number): void => {
    if (settled) return;
    settled = true;
    if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
    markTerminalExited({
      terminalId,
      status,
      ...(exitCode !== undefined ? { exitCode } : {}),
    });
  };

  const lineEnd = shell === 'posix' ? '\n' : '\r\n';
  // `exit` 无参数 = 以最后一条命令的退出状态退出（POSIX sh / zsh / fish 同语义），
  // 因此 channel 的 exit 事件带回的就是**命令本身**的退出码，不需要 sentinel 或
  // `echo $?` 解析。
  const script = `${directory.command}${parsed.data.command}${lineEnd}exit${lineEnd}`;

  // PTY 输出是**字节流**：一个多字节 UTF-8 字符会跨 chunk 边界（`中` = 3 字节，
  // 完全可能被切在两块里）。逐块 `toString('utf-8')` 会把半个字符解成 U+FFFD ——
  // 中文日志 / 中文路径 / emoji 直接乱码。本地两条路径都用跨块解码器
  // （`bash-tools` 的 `registryDecoder`、`persistent-terminals` 的 `entry.decoder`），
  // 这里必须同口径；终态前还要 `end()` 刷出最后一个不完整字符。
  const decoder = new StringDecoder('utf8');

  const terminalProcess = attachSshTerminalProcess(channel, {
    // SSH 通道不使用 shell/args/cwd/env（远端 shell 已由 openTerminal 起好），
    // 但 `SpawnTerminalProcessInput` 要求这四项，传占位值。
    shell: '',
    args: [],
    cwd: directory.cwd,
    env: {},
    cols: REMOTE_PTY_COLS,
    rows: REMOTE_PTY_ROWS,
    onData: (chunk) => {
      const text = decoder.write(Buffer.from(chunk));
      if (text.length > 0) appendTerminalOutputDelta(terminalId, text);
    },
    onExit: (code) => {
      const tail = decoder.end();
      if (tail.length > 0) appendTerminalOutputDelta(terminalId, tail);
      settle(abortController.signal.aborted ? 'killed' : 'exited', code ?? undefined);
    },
    onError: (error) => {
      const tail = decoder.end();
      if (tail.length > 0) appendTerminalOutputDelta(terminalId, tail);
      appendTerminalOutput(terminalId, `[ssh-background] 通道错误：${error.message}\n`);
      settle('spawn_error');
    },
  });

  timeoutTimer = setTimeout(() => {
    // **先落终态、再关 channel**：`terminalProcess.kill()` 会同步触发 `onExit`
    // （`attachSshTerminalProcess` 的 `kill` = `channel.close()` + `finish()`），
    // 反过来写会让 `onExit` 抢先以 `exited` 收敛，`settle('timeout')` 随后空转 ——
    // 超时就被误报成「正常退出」，`bash_output` 里既看不到 `timeout` 也没有 exitCode。
    // 只 mark 不关会让远端进程变孤儿（PTY 一断 SIGHUP 才带走前台子进程），两步都不能少。
    settle('timeout');
    try {
      terminalProcess.kill();
    } catch (error) {
      logGatewayWarn('[ssh-background] timeout close failed:', errorMessage(error));
    }
  }, timeoutMs);
  timeoutTimer.unref();

  // 终止钩子：`killTerminal` 只负责关通道 + 把行标 `killed`。这里额外把
  // `settled` 置位，防止随后的 onExit 用退出码把 `killed` 覆盖成 `exited`。
  setTerminalTerminator(terminalId, () => {
    settled = true;
    if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
    try {
      terminalProcess.kill();
    } catch (error) {
      logGatewayWarn('[ssh-background] terminate hook failed:', errorMessage(error));
    }
  });

  try {
    terminalProcess.write(script);
  } catch (error) {
    const reason = errorMessage(error);
    appendTerminalOutput(terminalId, `[ssh-background] 命令写入失败：${reason}\n`);
    // 同超时路径：先收敛终态再关通道，且**必须**关 —— 否则这条已登记的行背后
    // 会留下一个没人持有句柄的远端 PTY，`bash_kill` 再也碰不到它。
    settle('spawn_error');
    try {
      terminalProcess.kill();
    } catch (killError) {
      logGatewayWarn('[ssh-background] write-failure close failed:', errorMessage(killError));
    }
    return { ok: false, error: `后台命令未启动：${reason}` };
  }

  const record = getTerminal(terminalId, input.context.userId);
  return {
    ok: true,
    output: {
      terminalId,
      status: record?.status ?? 'running',
      startedAtMs: record?.startedAtMs ?? Date.now(),
      command: parsed.data.command,
      cwd: directory.cwd,
    },
  };
}
