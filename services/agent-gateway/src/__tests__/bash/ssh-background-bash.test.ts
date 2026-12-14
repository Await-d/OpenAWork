/**
 * SSH 远端后台 bash 派发覆盖。
 *
 * 这条路径与本地 `dispatchRunBashInBackground` 共用 `session_terminals` 注册表，
 * 但进程模型完全不同（远端 PTY channel 而不是本机 spawn），因此三类事故只有
 * 在这里才可能被测出来：
 *
 *   1. **pid 泄漏到本机**：远端 pid 若写进 registry，`killTerminal` 的
 *      `process.kill(pid)` 兜底会打到网关本机同号进程。
 *   2. **超时被误报成正常退出**：`terminalProcess.kill()` 会同步触发 `onExit`，
 *      收敛顺序反了就会让 `timeout` 变成 `exited`。
 *   3. **失败留下悬空行**：登记了行却返回错误，`bash_output` 永远读到 running。
 *
 * 用注入的 `SshService`（`setSshService`）+ 假 channel 跑，不碰真实 ssh2。
 */

import { EventEmitter } from 'node:events';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as BgModule from '../../tools/run-background-bash-tools.js';
import type * as SshBgModule from '../../tools/ssh-background-bash.js';
import type * as RegistryModule from '../../session/session-terminal-registry.js';
import type * as SshServiceModule from '../../ssh/ssh-service.js';
import type { SshRemoteExecutionContext } from '../../tools/ssh-remote-execution.js';

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

vi.mock('../../session/session-run-events.js', () => ({
  publishSessionRunEvent: vi.fn(),
}));

let dbModule: typeof DbModule;
let bg: typeof BgModule;
let sshBg: typeof SshBgModule;
let registry: typeof RegistryModule;
let sshServiceModule: typeof SshServiceModule;

const USER_ID = 'u-ssh-bg';
const SESSION_ID = 's-ssh-bg';
const CONNECTION_ID = 'conn-ssh-bg';
const BASE_DIR = '/home/deploy/app';

/**
 * 假 PTY channel：`attachSshTerminalProcess` 只用到这些成员。
 *
 * `stderr` 单独一个 EventEmitter 是协议要求（远端把 stderr 混在 PTY 里，但
 * ssh2 的 ClientChannel 仍然暴露 `stderr` 流，适配层两边都订阅）。
 */
class FakeChannel extends EventEmitter {
  readonly stderr = new EventEmitter();
  readonly writes: string[] = [];
  closed = false;
  ended = false;
  destroyed = false;
  resumed = false;

  write(data: string): boolean {
    this.writes.push(data);
    return true;
  }

  setWindow(): boolean {
    return true;
  }

  resume(): void {
    this.resumed = true;
  }

  end(): void {
    this.ended = true;
  }

  close(): void {
    this.closed = true;
  }

  destroy(): void {
    this.destroyed = true;
  }

  /** 模拟远端进程退出：先发 exit（带退出码）再发 close。 */
  emitExit(code: number | null, signal: string | null = null): void {
    this.emit('exit', code, signal);
    this.emit('close');
  }
}

interface FakeManagerOptions {
  status?: string;
  /** 让目录探测失败（模拟 workdir 不存在）。 */
  directoryCheckFails?: boolean;
  openTerminalFails?: boolean;
  withoutOpenTerminal?: boolean;
}

function createFakeManager(options: FakeManagerOptions = {}) {
  const channel = new FakeChannel();
  const execCalls: string[] = [];
  const manager = {
    getStatus: () => options.status ?? 'connected',
    execCommand: async (_id: string, command: string) => {
      execCalls.push(command);
      // `detectRemoteShell` 的两条探测：都不是 powershell / cmd → posix。
      if (command.includes('PSVersionTable')) {
        return { stdout: '', stderr: '', exitCode: 0, timedOut: false };
      }
      if (command.includes('COMSPEC')) {
        return { stdout: '/bin/sh', stderr: '', exitCode: 0, timedOut: false };
      }
      if (options.directoryCheckFails) {
        return {
          stdout: '',
          stderr: 'cd: No such file or directory',
          exitCode: 1,
          timedOut: false,
        };
      }
      return { stdout: '', stderr: '', exitCode: 0, timedOut: false };
    },
    openTerminal: options.withoutOpenTerminal
      ? undefined
      : async () => {
          if (options.openTerminalFails) throw new Error('channel open refused');
          return channel;
        },
  };
  return { manager, channel, execCalls };
}

function installSshService(manager: unknown): void {
  const service = {
    getConnection: (userId: string, connectionId: string) =>
      userId === USER_ID && connectionId === CONNECTION_ID
        ? { id: CONNECTION_ID, host: 'remote.example', username: 'deploy', port: 22 }
        : null,
    getManager: () => manager,
  };
  sshServiceModule.setSshService(service as never);
}

function buildSshContext(): SshRemoteExecutionContext {
  return {
    sessionId: SESSION_ID,
    boundSessionId: SESSION_ID,
    connectionId: CONNECTION_ID,
    host: 'remote.example',
    username: 'deploy',
    port: 22,
    baseDir: BASE_DIR,
    proxy: {} as SshRemoteExecutionContext['proxy'],
  };
}

function seed(): void {
  dbModule.sqliteRun("INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    'ssh-bg@example.com',
  ]);
  dbModule.sqliteRun(
    "INSERT OR IGNORE INTO sessions (id, user_id, title, metadata_json) VALUES (?, ?, 'ssh-bg', ?)",
    [SESSION_ID, USER_ID, JSON.stringify({ workingDirectory: BASE_DIR })],
  );
}

async function dispatch(
  rawInput: Record<string, unknown>,
): Promise<Awaited<ReturnType<typeof sshBg.dispatchRemoteRunBashInBackground>>> {
  return sshBg.dispatchRemoteRunBashInBackground({
    context: { sessionId: SESSION_ID, userId: USER_ID, toolCallId: 'call-1' },
    ssh: buildSshContext(),
    rawInput,
  });
}

async function waitForStatus(
  terminalId: string,
  expected: string,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const row = registry.getTerminal(terminalId, USER_ID);
    if (row?.status === expected) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const actual = registry.getTerminal(terminalId, USER_ID)?.status;
  throw new Error(`等待状态 ${expected} 超时，实际为 ${String(actual)}`);
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  bg = await import('../../tools/run-background-bash-tools.js');
  sshBg = await import('../../tools/ssh-background-bash.js');
  registry = await import('../../session/session-terminal-registry.js');
  sshServiceModule = await import('../../ssh/ssh-service.js');
  await dbModule.connectDb();
  await dbModule.migrate();
  seed();
});

afterAll(async () => {
  sshServiceModule.setSshService(null as never);
  await dbModule.closeDb();
});

beforeEach(() => {
  registry.__resetSessionTerminalsForTest();
});

describe('dispatchRemoteRunBashInBackground', () => {
  it('起在远端 PTY 上：登记 background 行、写 cd + 命令 + exit，且不写 pid', async () => {
    const { manager, channel } = createFakeManager();
    installSshService(manager);

    const result = await dispatch({ command: 'bun run dev' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const row = registry.getTerminal(result.output.terminalId, USER_ID);
    expect(row).not.toBeNull();
    expect(row?.kind).toBe('background');
    expect(row?.status).toBe('running');
    expect(row?.toolName).toBe('run_bash_in_background');
    expect(row?.cwd).toBe(BASE_DIR);
    // transport 标记让持久终端的「重启」入口拒绝这条行。
    expect(row?.metadata['transport']).toBe('ssh');
    // 远端 pid 属于另一台主机：写进来会让 killTerminal 打到本机同号进程。
    expect(row?.pid).toBeUndefined();

    // 首帧输出不能丢：channel 在 attach 后才 resume。
    expect(channel.resumed).toBe(true);
    expect(channel.writes).toHaveLength(1);
    expect(channel.writes[0]).toContain(`cd -- '${BASE_DIR}'`);
    expect(channel.writes[0]).toContain('bun run dev');
    expect(channel.writes[0]).toContain('exit');
  });

  it('远端输出进 registry 的 outputTail，自然退出落 exited + exitCode', async () => {
    const { manager, channel } = createFakeManager();
    installSshService(manager);

    const result = await dispatch({ command: 'echo hello' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    channel.emit('data', Buffer.from('hello\n', 'utf-8'));
    channel.emitExit(0);

    await waitForStatus(result.output.terminalId, 'exited');
    const row = registry.getTerminal(result.output.terminalId, USER_ID);
    expect(row?.outputTail).toContain('hello');
    expect(row?.exitCode).toBe(0);
  });

  /**
   * 回归：PTY 输出是字节流，一个多字节 UTF-8 字符会跨 chunk 边界。逐块
   * `toString('utf-8')` 会把半个字符解成 U+FFFD（中文日志 / 中文路径 / emoji
   * 直接乱码）。本地两条路径都用跨块解码器，远端必须同口径。
   */
  it('多字节 UTF-8 跨 chunk 边界不乱码', async () => {
    const { manager, channel } = createFakeManager();
    installSshService(manager);

    const result = await dispatch({ command: 'echo 中文' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const bytes = Buffer.from('构建完成 ✅\n', 'utf-8');
    // 切在第一个汉字中间：「构」占 3 字节，前 2 字节单独成块。
    channel.emit('data', bytes.subarray(0, 2));
    channel.emit('data', bytes.subarray(2));
    channel.emitExit(0);

    await waitForStatus(result.output.terminalId, 'exited');
    const row = registry.getTerminal(result.output.terminalId, USER_ID);
    expect(row?.outputTail).toContain('构建完成 ✅');
    expect(row?.outputTail).not.toContain('\uFFFD');
  });

  it('bash_kill 走 terminate 钩子：关 channel 并落 killed，不碰本机进程', async () => {
    const { manager, channel } = createFakeManager();
    installSshService(manager);

    const result = await dispatch({ command: 'bun run dev' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const killed = registry.killTerminal({
      terminalId: result.output.terminalId,
      userId: USER_ID,
    });
    expect(killed).toEqual({ found: true, alreadyClosed: false, killed: true });
    expect(channel.closed).toBe(true);
    // 钩子已置 settled，随后到达的 onExit 不得把 killed 覆盖成 exited。
    channel.emitExit(null);
    const row = registry.getTerminal(result.output.terminalId, USER_ID);
    expect(row?.status).toBe('killed');
  });

  /**
   * 回归：`terminalProcess.kill()` 会同步触发 `onExit`。收敛顺序若写成
   * 「先 kill 再 settle('timeout')」，`onExit` 会抢先以 `exited` 收敛，
   * 超时被误报成正常退出 —— `bash_output` 里既看不到 timeout 也没有 exitCode。
   */
  it('超时落 timeout（不被 kill 触发的 onExit 覆盖成 exited）', async () => {
    const { manager } = createFakeManager();
    installSshService(manager);

    const result = await dispatch({ command: 'sleep 600', timeout: 30 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    await waitForStatus(result.output.terminalId, 'timeout');
    const row = registry.getTerminal(result.output.terminalId, USER_ID);
    expect(row?.status).toBe('timeout');
    // 超时不是「正常退出」，不得带退出码。
    expect(row?.exitCode).toBeUndefined();
  });

  it('workdir 不可访问时在返回 terminalId 之前失败，且不登记终端', async () => {
    const { manager } = createFakeManager({ directoryCheckFails: true });
    installSshService(manager);

    const before = registry.listSessionTerminals({
      sessionId: SESSION_ID,
      userId: USER_ID,
      includeClosed: true,
      limit: 200,
    }).length;

    const result = await dispatch({ command: 'bun run dev', workdir: '/nope/missing' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('不可访问');

    const after = registry.listSessionTerminals({
      sessionId: SESSION_ID,
      userId: USER_ID,
      includeClosed: true,
      limit: 200,
    }).length;
    expect(after).toBe(before);
  });

  it('连接未 connected / openTerminal 不可用 / PTY 打不开 一律拒绝且不登记终端', async () => {
    const cases: Array<[string, ReturnType<typeof createFakeManager>['manager']]> = [
      ['disconnected', createFakeManager({ status: 'disconnected' }).manager],
      ['no-open-terminal', createFakeManager({ withoutOpenTerminal: true }).manager],
      ['open-fails', createFakeManager({ openTerminalFails: true }).manager],
    ];
    for (const [label, manager] of cases) {
      installSshService(manager);
      const result = await dispatch({ command: 'bun run dev' });
      expect(result.ok, label).toBe(false);
      const rows = registry.listSessionTerminals({
        sessionId: SESSION_ID,
        userId: USER_ID,
        includeClosed: true,
        limit: 200,
      });
      expect(rows, label).toHaveLength(0);
    }
  });

  it('命令守卫与本地同口径：sudo 在远端后台同样被拒', async () => {
    const { manager } = createFakeManager();
    installSshService(manager);

    const result = await dispatch({ command: 'sudo rm -rf /' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('sudo');
  });

  it('并发上限与本地同表同口径：达到上限后拒绝新命令', async () => {
    const { manager } = createFakeManager();
    installSshService(manager);

    for (let i = 0; i < bg.MAX_ACTIVE_BACKGROUND_PER_SESSION; i += 1) {
      const ok = await dispatch({ command: `sleep ${i}` });
      expect(ok.ok).toBe(true);
    }

    const overflow = await dispatch({ command: 'sleep 99' });
    expect(overflow.ok).toBe(false);
    if (overflow.ok) return;
    expect(overflow.error).toContain('上限');
  });

  /**
   * 网关重启后，远端后台行的 PTY channel 随进程消失，行不能永远停在 `running`
   * —— 否则 `bash_output` 读到一个「在跑」的终端，而它其实早就不存在了。
   *
   * 收敛走的是既有的 boot 清扫（`reconcileStaleRunningTerminalsAtBoot`），远端行与
   * 本地行同表同口径：不需要为 SSH 单独写一套。这条测试钉住这个共用路径。
   */
  it('网关重启后远端 running 行收敛为 stale，不停在 running', async () => {
    const { manager } = createFakeManager();
    installSshService(manager);

    const result = await dispatch({ command: 'bun run dev' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(registry.getTerminal(result.output.terminalId, USER_ID)?.status).toBe('running');

    const swept = registry.reconcileStaleRunningTerminalsAtBoot();
    expect(swept).toBeGreaterThanOrEqual(1);

    const row = registry.getTerminal(result.output.terminalId, USER_ID);
    expect(row?.status).toBe('stale');
    // transport 标记必须保留：重启后的排障要能分辨这条是远端行。
    expect(row?.metadata['transport']).toBe('ssh');
  });
});
