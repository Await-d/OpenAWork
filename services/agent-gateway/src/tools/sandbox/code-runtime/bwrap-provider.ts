/**
 * 基于 bubblewrap 的执行基底 —— 这是**真正的隔离边界**，不是命名上的边界。
 *
 * 与 `node:vm` 的关系：vm 只能挡住手滑，挡不住
 * `this.constructor.constructor('return process')()`。这里换成独立进程 + 用户命名空间 +
 * 只读根，逃逸面从「一个已知技巧」变成「内核洞」。
 *
 * ## 一个必须知道的行为差异
 *
 * 沙箱里**不挂载工作区**，cwd 是私有 tmpfs。代码不能直接 `readFile` / `writeFile`，
 * 只能走 `tools.read` / `tools.write`（受审批约束）。这是有意的：
 * 子调用本来就转发回宿主执行，文件操作从不需要代码自己有权限；
 * 而一旦挂载工作区，代码就能绕过审批直接读写磁盘 —— 沙箱的收益立刻归零。
 *
 * ## 剖面（默认拒绝）
 *
 * 整个根只读 → tmpfs 盖掉敏感目录 → 把运行时目录单独挂回来 → `/tmp` 私有可写。
 * 忘了挂的路径一律只读，不会因为漏挂而变成可写；网络由 `--unshare-all` 禁掉。
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import type { Readable, Writable } from 'node:stream';

import type { CodeRuntimeProvider, CodeRuntimeRunInput, CodeRuntimeRunResult } from './types.js';

/**
 * 子进程入口源码。
 *
 * 用**源码字符串 + `--eval`** 而不是文件路径：网关会被 `bun build --compile` 编成单文件
 * 产物，那时文件系统里根本没有我们的 `.mjs`。
 *
 * 协议：父 → 子走 fd 3，子 → 父走 fd 4，换行分隔 JSON。用户代码的 `console` 被劫持成
 * 日志帧，所以 stdout 不参与协议。用户代码本身经**引导帧**传入（不是字符串拼接进源码），
 * 因此代码里的引号、反引号、换行都不需要转义。
 */
const ENTRY_SOURCE = `
import { readSync, writeSync } from 'node:fs';

const scratch = Buffer.alloc(65536);

function makeReader(fd) {
  let queue = Buffer.alloc(0);
  return function readLine() {
    for (;;) {
      const index = queue.indexOf(10);
      if (index >= 0) {
        const line = queue.subarray(0, index).toString('utf8');
        queue = queue.subarray(index + 1);
        return line;
      }
      const read = readSync(fd, scratch, 0, scratch.length, null);
      if (read <= 0) return '';
      queue = Buffer.concat([queue, scratch.subarray(0, read)]);
    }
  };
}

const readFrame = makeReader(3);

function send(frame) {
  writeSync(4, JSON.stringify(frame) + '\\n');
}

let nextCallId = 1;

function callTool(name, params) {
  const id = nextCallId++;
  send({ t: 'call', id, tool: name, params: params === undefined ? {} : params });
  for (;;) {
    const line = readFrame();
    if (line.length === 0) {
      throw new Error('沙箱与宿主之间的通道已关闭。');
    }
    let frame;
    try {
      frame = JSON.parse(line);
    } catch {
      continue;
    }
    if (frame.t !== 'result' || frame.id !== id) continue;
    if (frame.ok) return frame.value;
    throw new Error(typeof frame.error === 'string' ? frame.error : '子调用失败。');
  }
}

const tools = new Proxy({}, {
  get(_target, property) {
    if (typeof property !== 'string') return undefined;
    if (property === 'then') return undefined;
    if (property === 'call') {
      return (name, params) => callTool(String(name), params);
    }
    return (params) => callTool(property, params);
  },
});

function describe(value) {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function emitLog(level, args) {
  send({ t: 'log', level, text: args.map(describe).join(' ') });
}

const sandboxConsole = {
  log: (...args) => emitLog('info', args),
  info: (...args) => emitLog('info', args),
  warn: (...args) => emitLog('warn', args),
  error: (...args) => emitLog('error', args),
};

async function main() {
  const bootstrap = JSON.parse(readFrame());
  const code = typeof bootstrap.code === 'string' ? bootstrap.code : '';
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

  let value;
  try {
    const fn = new AsyncFunction('tools', 'console', code);
    value = await fn(tools, sandboxConsole);
  } catch (error) {
    send({
      t: 'error',
      kind: 'exception',
      message: error instanceof Error ? error.message : String(error),
    });
    return;
  }

  const payload = { t: 'done', value: value === undefined ? null : value };
  try {
    JSON.stringify(payload);
  } catch (error) {
    send({
      t: 'error',
      kind: 'invalid-output',
      message:
        'return 的值无法序列化（含循环引用或 BigInt）：' +
        (error instanceof Error ? error.message : String(error)),
    });
    return;
  }
  send(payload);
}

await main();
`;

/** 沙箱内的固定工作目录（私有 tmpfs，不挂载工作区）。 */
const SANDBOX_CWD = '/tmp';

/** 异常退出时附带最近几行即可；完整日志由调用方按自己的预算收集。 */
const RECENT_LOG_LIMIT = 5;
const RECENT_LOG_MAX_CHARS = 500;

/** 被 tmpfs 覆盖的敏感目录。 */
const MASKED_DIRS = ['/home', '/root', '/run', '/tmp'] as const;

export interface BwrapProviderOptions {
  /** bwrap 可执行文件路径；默认在 PATH 上找 `bwrap`。 */
  readonly bwrapPath?: string;
  /** 运行时路径；默认 `process.execPath`（网关自己的运行时，不依赖 PATH）。 */
  readonly runtimePath?: string;
  /** 额外的只读挂载（默认无 —— 沙箱不需要工作区访问）。 */
  readonly extraReadOnlyBinds?: readonly string[];
  /** 进程启动 + 运行时冷启动的额外预算，默认 3s。 */
  readonly startupGraceMs?: number;
}

/**
 * 在 PATH 上定位 bwrap。
 *
 * 显式判定而不是「spawn 一次看看」：可用性要在装配期就知道，
 * 否则第一次 `run_code` 才会以「工具执行失败」的形态暴露部署问题。
 */
export function findBwrapBinary(bwrapPath = 'bwrap'): string | null {
  if (isAbsolute(bwrapPath)) return existsSync(bwrapPath) ? bwrapPath : null;
  const pathValue = process.env['PATH'] ?? '';
  for (const dir of pathValue.split(delimiter)) {
    if (dir.length === 0) continue;
    const candidate = join(dir, bwrapPath);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** 运行时所在目录 —— 不在系统路径下的运行时（bun / fnm / nvm）全靠这一条挂回来。 */
export function resolveRuntimeDir(runtimePath: string): string {
  const index = runtimePath.lastIndexOf('/');
  return index <= 0 ? '/' : runtimePath.slice(0, index);
}

/**
 * 构造 bwrap 参数。
 *
 * 单独抽出来是为了**可测**：绑定剖面的正确性不该只能靠「跑一次看看」来验证。
 */
export function buildBwrapArgs(input: {
  readonly runtimePath: string;
  readonly extraReadOnlyBinds?: readonly string[];
  readonly runtimeArgs: readonly string[];
}): string[] {
  const runtimeDir = resolveRuntimeDir(input.runtimePath);
  const args = [
    // 用户命名空间 + PID / IPC / UTS / 网络 / Cgroup 全隔离；父进程死则一起死。
    '--unshare-all',
    '--die-with-parent',
    '--new-session',
    // 默认拒绝：整棵根树只读。
    '--ro-bind',
    '/',
    '/',
    '--dev',
    '/dev',
    '--proc',
    '/proc',
  ];

  for (const dir of MASKED_DIRS) {
    args.push('--tmpfs', dir);
  }

  // 运行时可能在 /home 下（bun / fnm / nvm），而 /home 已被 tmpfs 盖住 —— 必须挂回来。
  // 只挂运行时目录本身：它的兄弟目录（~/.ssh 之类）依然是空 tmpfs。
  if (runtimeDir.startsWith('/home') || runtimeDir.startsWith('/root')) {
    args.push('--ro-bind', runtimeDir, runtimeDir);
  }

  for (const bind of input.extraReadOnlyBinds ?? []) {
    args.push('--ro-bind', bind, bind);
  }

  args.push('--chdir', SANDBOX_CWD, '--', input.runtimePath, ...input.runtimeArgs);
  return args;
}

/** 不同运行时的 `--eval` 旗标不同：bun 直接跑，node 要声明模块类型才能用顶层 await。 */
export function resolveEvalArgs(runtimePath: string, source: string): string[] {
  const name = runtimePath.slice(runtimePath.lastIndexOf('/') + 1);
  if (name.startsWith('bun')) return ['--eval', source];
  return ['--input-type=module', '--eval', source];
}

interface ProtocolFrame {
  readonly t?: string;
  readonly id?: number;
  readonly tool?: string;
  readonly params?: unknown;
  readonly ok?: boolean;
  readonly value?: unknown;
  readonly error?: unknown;
  readonly level?: string;
  readonly text?: string;
  readonly message?: string;
}

function splitFrames(state: { buffer: string }, chunk: string): ProtocolFrame[] {
  state.buffer += chunk;
  const frames: ProtocolFrame[] = [];
  for (;;) {
    const index = state.buffer.indexOf('\n');
    if (index < 0) return frames;
    const line = state.buffer.slice(0, index).trim();
    state.buffer = state.buffer.slice(index + 1);
    if (line.length === 0) continue;
    try {
      frames.push(JSON.parse(line) as ProtocolFrame);
    } catch {
      // 一行一帧，单个坏帧跳过即可，不该毒死整条通道。
      continue;
    }
  }
}

/**
 * 创建 bwrap 执行基底。
 *
 * `isSecurityBoundary: true` 的前提是**每次执行都真的跑在 bwrap 里**，所以这里没有
 * 「bwrap 不可用就退回 vm」的分支：起不来就报错，由上层以 `exception` 呈现。
 * 悄悄降级会让沙箱变成一个安慰剂 —— 而安慰剂比没有更危险。
 */
export function createBwrapCodeRuntimeProvider(
  options: BwrapProviderOptions = {},
): CodeRuntimeProvider {
  const runtimePath = options.runtimePath ?? process.execPath;

  return {
    id: 'bwrap',
    isSecurityBoundary: true,
    run(input: CodeRuntimeRunInput): Promise<CodeRuntimeRunResult> {
      return new Promise<CodeRuntimeRunResult>((resolve) => {
        const bwrapBinary = findBwrapBinary(options.bwrapPath);
        if (bwrapBinary === null) {
          resolve({
            error:
              '本机找不到 bubblewrap（bwrap）。这是执行基底 bwrap 的硬依赖，' +
              '不会退回进程内 vm —— 那等于没有沙箱。请安装 bubblewrap 或改用 node-vm。',
            failure: 'exception',
          });
          return;
        }

        const args = buildBwrapArgs({
          runtimePath,
          ...(options.extraReadOnlyBinds === undefined
            ? {}
            : { extraReadOnlyBinds: options.extraReadOnlyBinds }),
          runtimeArgs: resolveEvalArgs(runtimePath, ENTRY_SOURCE),
        });

        const child = spawn(bwrapBinary, args, {
          stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
          // bwrap 默认会把自己的环境原样带进 sandbox；网关环境可能含 JWT / Provider 密钥。
          // 执行文件与 bwrap 都使用绝对路径，PTC 不需要继承任何宿主环境变量。
          env: {},
        });

        const logs: string[] = [];
        const appendRecentLog = (text: string): void => {
          logs.push(text.slice(0, RECENT_LOG_MAX_CHARS));
          if (logs.length > RECENT_LOG_LIMIT) logs.shift();
        };
        const frameState = { buffer: '' };
        let settled = false;
        let timedOut = false;
        let doneValue: unknown;
        let sawDone = false;
        let failure: CodeRuntimeRunResult['failure'];
        let errorMessage: string | undefined;

        const finish = (): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (failure !== undefined) {
            resolve({ error: errorMessage ?? '执行失败。', failure });
            return;
          }
          if (sawDone) {
            resolve({ value: doneValue });
            return;
          }
          const tail = logs.slice(-5).join('\n');
          const suffix = tail.length > 0 ? `\n最近输出：\n${tail}` : '';
          resolve({
            error: `沙箱子进程未返回结果就退出了（退出码 ${String(child.exitCode)}）。${suffix}`,
            failure: 'exception',
          });
        };

        const timer = setTimeout(
          () => {
            timedOut = true;
            failure = 'timeout';
            errorMessage = `执行超过 ${input.timeoutMs}ms 被终止。`;
            input.onTimeout();
            // SIGKILL 而不是 SIGTERM：用户代码可以装 SIGTERM 处理器拖延退出。
            child.kill('SIGKILL');
          },
          input.timeoutMs + (options.startupGraceMs ?? 3000),
        );

        child.stdio[2]?.on('data', (chunk: Buffer) => {
          const text = chunk.toString('utf8').trim();
          if (text.length > 0) appendRecentLog(text);
        });

        const protocolIn = (child.stdio[4] ?? null) as Readable | null;
        const protocolOut = (child.stdio[3] ?? null) as Writable | null;

        if (protocolIn === null || protocolOut === null) {
          failure = 'exception';
          errorMessage = '无法建立沙箱协议通道（stdio[3] / stdio[4] 不可用）。';
          child.kill('SIGKILL');
          finish();
          return;
        }

        const reply = (frame: unknown): void => {
          if (settled) return;
          protocolOut.write(`${JSON.stringify(frame)}\n`);
        };

        // 引导帧：把用户代码作为数据传进去，避免拼接进源码后的转义问题。
        protocolOut.write(`${JSON.stringify({ code: input.code })}\n`);

        protocolIn.on('data', (chunk: Buffer) => {
          for (const frame of splitFrames(frameState, chunk.toString('utf8'))) {
            if (frame.t === 'call' && frame.id !== undefined) {
              const callId = frame.id;
              const toolName = typeof frame.tool === 'string' ? frame.tool : '';
              void (async () => {
                if (input.invokeTool === undefined) {
                  reply({ t: 'result', id: callId, ok: false, error: '宿主未提供工具桥。' });
                  return;
                }
                try {
                  const value = await input.invokeTool(toolName, frame.params);
                  reply({ t: 'result', id: callId, ok: true, value: value ?? null });
                } catch (error) {
                  reply({
                    t: 'result',
                    id: callId,
                    ok: false,
                    error: error instanceof Error ? error.message : String(error),
                  });
                }
              })();
              continue;
            }

            if (frame.t === 'log') {
              const level = frame.level ?? 'info';
              const text = frame.text ?? '';
              appendRecentLog(`[${level}] ${text}`);
              input.onLog?.(level, text);
              continue;
            }

            if (frame.t === 'done') {
              sawDone = true;
              doneValue = frame.value;
              continue;
            }

            if (frame.t === 'error') {
              failure = 'exception';
              errorMessage = typeof frame.message === 'string' ? frame.message : '沙箱内执行失败。';
            }
          }
        });

        child.on('error', (error) => {
          failure = 'exception';
          errorMessage = `无法启动沙箱（${bwrapBinary}）：${error.message}`;
          finish();
        });

        child.on('exit', () => {
          if (timedOut) failure = 'timeout';
          finish();
        });
      });
    },
  };
}
