/**
 * hook 命令的执行器。
 *
 * 只做一件很小的事：把一段命令交给系统 shell 跑，喂 JSON 到 stdin，限时收工，把
 * stdout / stderr 收回来。**不做任何语义判断**（谁该拒绝、谁该告警都在 `dispatcher.ts`），
 * 这样「怎么跑」和「跑完怎么解释」可以分别测试。
 *
 * 五条硬约束：
 *   1. **必须有超时**，超时用 SIGKILL 杀**进程组**——只杀 `sh` 会留下它派生的子进程
 *      （`sh -c 'sleep 600'` 的 `sleep` 是 `sh` 的子进程），网关侧看起来已经收工，机器上却
 *      还在跑。POSIX 用 `detached: true` + `process.kill(-pid)` 实现。
 *   2. **输出必须有上限**（默认 8 KiB / 流）。一个 `cat` 了整个 node_modules 的 hook 不该
 *      把网关内存撑爆；超限后**继续读但丢弃**，不暂停管道（暂停会让子进程阻塞在 write 上，
 *      于是它永远不退出，超时反而变成唯一出路）。
 *   3. **stdin 写失败不能影响结果**。hook 不读 stdin 时会 EPIPE，那是用户脚本的正常写法。
 *   4. **永不 reject**。所有失败路径都折进返回值，调用方（dispatcher）只需要看结果。
 *   5. **cwd 固定在工作区根**（有工作区时），让 `./scripts/lint.sh` 这类相对路径写法可用。
 */

import { spawn } from 'node:child_process';
import { logGatewayWarn } from '../infra/gateway-logger.js';
import { expandEnvVariables } from './env-expand.js';
import { type HookPayload, serializeHookPayload } from './payload.js';
import type { HookEvent, HookRunResult } from './types.js';

/** 单条流（stdout / stderr）保留的最大字节数。 */
export const MAX_HOOK_OUTPUT_BYTES = 8 * 1024;

/** 截断标记，附在超限输出末尾，让用户在日志里能看出「这里被砍了」。 */
const TRUNCATION_MARKER = '\n…[hook output truncated]';

const IS_WINDOWS = process.platform === 'win32';

export interface RunHookCommandInput {
  /** 命令原文；`${VAR}` 会先展开。 */
  readonly command: string;
  /** 超时（毫秒）。由 `config.ts` 保证落在 `[1000, 600000]`。 */
  readonly timeoutMs: number;
  /** 送到 stdin 的载荷。 */
  readonly payload: HookPayload;
  /** 工作目录（通常是工作区根）。不存在时回落到进程 cwd。 */
  readonly cwd?: string | null;
  /** 事件名，用于注入 `OPENAWORK_HOOK_EVENT` 等环境变量。 */
  readonly event: HookEvent;
  /** hook 名，用于注入 `OPENAWORK_HOOK_NAME`。 */
  readonly hookName: string;
  readonly sessionId?: string | null;
  readonly workspaceRoot?: string | null;
  /** 调用方取消（例如整轮被停止）时连带杀掉 hook。 */
  readonly signal?: AbortSignal;
  /** 覆盖 `process.env`（测试用）。 */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** 覆盖输出上限（测试用）。 */
  readonly maxOutputBytes?: number;
}

interface CaptureState {
  chunks: Buffer[];
  bytes: number;
  truncated: boolean;
}

function createCapture(): CaptureState {
  return { chunks: [], bytes: 0, truncated: false };
}

function appendChunk(state: CaptureState, chunk: Buffer, limit: number): void {
  if (state.bytes >= limit) {
    state.truncated = true;
    return;
  }
  const remaining = limit - state.bytes;
  if (chunk.length <= remaining) {
    state.chunks.push(chunk);
    state.bytes += chunk.length;
    return;
  }
  state.chunks.push(chunk.subarray(0, remaining));
  state.bytes += remaining;
  state.truncated = true;
}

function captureToString(state: CaptureState): string {
  const text = Buffer.concat(state.chunks).toString('utf8');
  return state.truncated ? `${text}${TRUNCATION_MARKER}` : text;
}

/** 构造 hook 进程的环境变量：进程环境 + 本次事件的身份信息。 */
function buildHookEnv(input: RunHookCommandInput): Record<string, string | undefined> {
  const base = input.env ?? process.env;
  const env: Record<string, string | undefined> = { ...base };
  env['OPENAWORK_HOOK_EVENT'] = input.event;
  env['OPENAWORK_HOOK_NAME'] = input.hookName;
  if (input.sessionId) env['OPENAWORK_SESSION_ID'] = input.sessionId;
  if (input.workspaceRoot) {
    env['OPENAWORK_WORKSPACE_ROOT'] = input.workspaceRoot;
    // Cursor / Claude Code 的既有约定：脚本里用 `$CLAUDE_PROJECT_DIR` 定位项目根。
    // 复用同一个变量名，让用户从 `.cursor/hooks.json` 搬过来的脚本不用改。
    env['CLAUDE_PROJECT_DIR'] = input.workspaceRoot;
  }
  return env;
}

/**
 * 杀掉整个进程组。
 *
 * `detached: true` 让子进程成为新进程组的组长（pgid = pid），因此 `-pid` 指向整组。
 * 组杀失败（进程已退出 / 平台不支持）时退回单进程 kill——两条都失败说明它已经没了。
 */
function killChildTree(pid: number | undefined): void {
  if (pid === undefined) return;
  if (!IS_WINDOWS) {
    try {
      process.kill(-pid, 'SIGKILL');
      return;
    } catch {
      // 进程组已不存在（正常竞态），继续走单进程 kill 兜底。
    }
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // 进程已退出：超时与正常退出撞在一起，属正常竞态，无需记录。
  }
}

/** 执行一条 hook 命令。永不 reject。 */
export function runHookCommand(input: RunHookCommandInput): Promise<HookRunResult> {
  const limit = input.maxOutputBytes ?? MAX_HOOK_OUTPUT_BYTES;
  const expanded = expandEnvVariables(input.command, input.env ?? process.env);
  const stdinPayload = serializeHookPayload(input.payload) ?? '{}';

  return new Promise<HookRunResult>((resolve) => {
    const stdout = createCapture();
    const stderr = createCapture();
    let settled = false;
    let timedOut = false;
    let timer: NodeJS.Timeout | null = null;

    const finish = (result: HookRunResult): void => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      input.signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };

    const shell = IS_WINDOWS ? (process.env['COMSPEC'] ?? 'cmd.exe') : '/bin/sh';
    const shellArgs = IS_WINDOWS ? ['/c', expanded] : ['-c', expanded];

    let child;
    try {
      child = spawn(shell, shellArgs, {
        cwd: input.cwd ?? undefined,
        env: buildHookEnv(input),
        stdio: ['pipe', 'pipe', 'pipe'],
        // POSIX 上新进程组：超时时可以整组杀，避免留下孙进程。
        detached: !IS_WINDOWS,
        windowsHide: true,
      });
    } catch (error) {
      finish({
        exitCode: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        spawnError: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    const onAbort = (): void => {
      killChildTree(child.pid);
    };

    child.stdout?.on('data', (chunk: Buffer) => appendChunk(stdout, chunk, limit));
    child.stderr?.on('data', (chunk: Buffer) => appendChunk(stderr, chunk, limit));

    // stdin 写失败（EPIPE）是用户脚本「不读 stdin」的正常结果，不是错误。
    child.stdin?.on('error', () => undefined);
    try {
      child.stdin?.end(stdinPayload);
    } catch (error) {
      logGatewayWarn('[hooks] 写入 hook stdin 失败，继续执行', {
        hookName: input.hookName,
        event: input.event,
        errorMessage: error instanceof Error ? error.message : String(error),
      });
    }

    child.on('error', (error: Error) => {
      finish({
        exitCode: null,
        stdout: captureToString(stdout),
        stderr: captureToString(stderr),
        timedOut,
        spawnError: error.message,
      });
    });

    child.on('close', (code: number | null, signalName: NodeJS.Signals | null) => {
      if (timedOut) {
        finish({
          exitCode: null,
          stdout: captureToString(stdout),
          stderr: captureToString(stderr),
          timedOut: true,
        });
        return;
      }
      // 被外部 abort 杀掉：同样按「非正常结束」上报，`timedOut` 保持 false，
      // 让 dispatcher 能区分「用户停了」与「hook 自己超时」。
      finish({
        exitCode: code,
        stdout: captureToString(stdout),
        stderr: captureToString(stderr),
        timedOut: false,
        ...(signalName === null ? {} : { spawnError: `hook 被信号 ${signalName} 终止` }),
      });
    });

    timer = setTimeout(
      () => {
        timedOut = true;
        killChildTree(child.pid);
      },
      Math.max(1, input.timeoutMs),
    );
    // 不要因为一个 hook 的超时定时器把进程钉住（网关关闭时尤其重要）。
    timer.unref?.();

    if (input.signal) {
      if (input.signal.aborted) {
        onAbort();
      } else {
        input.signal.addEventListener('abort', onAbort, { once: true });
      }
    }
  });
}
