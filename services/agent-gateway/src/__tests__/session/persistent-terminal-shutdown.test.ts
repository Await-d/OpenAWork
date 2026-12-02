/**
 * Regression: 网关关闭时必须主动收掉持久终端。
 *
 * 为什么需要这条：PTY 的 master 端在网关进程里，进程**正常退出**时内核会向对应会话发
 * SIGHUP；但撞 `TimeoutStopSec` 被 SIGKILL 时不会走这条路径，残留的 shell 会留在
 * cgroup 里变成「重启后既看不见也关不掉」的孤儿。`killAllPersistentTerminals()` 是
 * onClose 里的唯一清理入口，它一旦被删或退化成只处理部分条目，孤儿就会静默回归。
 *
 * 用注入的 `processFactory` 代替真实 spawn：既不碰 `node:child_process`（避免给随机
 * pid 发信号），也能确定性地断言 kill 次数与「已退出条目不再重复 kill」。
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as PersistentTerminalsModule from '../../session/persistent-terminals.js';
import type { SpawnTerminalProcessInput, TerminalProcess } from '../../session/pty-backend.js';

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

vi.mock('../../session/session-run-events.js', () => ({
  publishSessionRunEvent: vi.fn(),
}));

let dbModule: typeof DbModule;
let mod: typeof PersistentTerminalsModule;

const USER_ID = 'u-term-shutdown';
const SESSION_ID = 's-term-shutdown';

interface FakeHandle {
  input: SpawnTerminalProcessInput;
  kills: number;
  closes: number;
}

/**
 * `pid` 决定「进程是否仍存活」：`killAllPersistentTerminals` 只在确认存活时才把条目
 * 标成用户主动关闭（→ 终态 `killed`）；pid 已消失说明它自己退出了，保持 `exited`。
 *
 * 默认用当前测试进程的 pid（`process.kill(process.pid, 0)` 必然成功 ≡ 还活着）。
 * **必须用 `'pid' in options` 判定**：若写成 `pid: number | undefined = process.pid`，
 * 显式传 `undefined` 会触发默认值（JS 默认参数只在 undefined 时生效），
 * 「模拟进程已消失」的用例会静默变成「进程还活着」。
 */
function makeFactory(
  handles: FakeHandle[],
  options: { pid?: number | undefined } = {},
): (input: SpawnTerminalProcessInput) => TerminalProcess {
  const pid = 'pid' in options ? options.pid : process.pid;
  return (input: SpawnTerminalProcessInput): TerminalProcess => {
    const handle: FakeHandle = { input, kills: 0, closes: 0 };
    handles.push(handle);
    return {
      pid,
      backend: 'pipe',
      write: () => undefined,
      resize: () => false,
      close: () => {
        handle.closes += 1;
      },
      kill: () => {
        handle.kills += 1;
      },
    };
  };
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.connectDb();
  await dbModule.migrate();
  mod = await import('../../session/persistent-terminals.js');
});

beforeEach(() => {
  dbModule.sqliteRun("INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    'shutdown@example.com',
  ]);
  dbModule.sqliteRun("INSERT OR IGNORE INTO sessions (id, user_id, title) VALUES (?, ?, 'demo')", [
    SESSION_ID,
    USER_ID,
  ]);
  mod.__resetPersistentTerminalsForTest();
});

afterEach(() => {
  mod.__resetPersistentTerminalsForTest();
});

afterAll(async () => {
  await dbModule.closeDb();
});

describe('killAllPersistentTerminals', () => {
  it('终止所有存活终端并返回数量', () => {
    const handles: FakeHandle[] = [];
    const processFactory = makeFactory(handles);

    mod.spawnPersistentTerminal({
      processFactory,
      sessionId: SESSION_ID,
      userId: USER_ID,
      cwd: '/tmp',
      source: 'user',
    });
    mod.spawnPersistentTerminal({
      processFactory,
      sessionId: SESSION_ID,
      userId: USER_ID,
      cwd: '/tmp',
      source: 'user',
    });

    expect(handles).toHaveLength(2);

    const killed = mod.killAllPersistentTerminals();

    expect(killed).toBe(2);
    expect(handles.map((handle) => handle.kills)).toEqual([1, 1]);
  });

  it('已退出的终端不再重复 kill', () => {
    const handles: FakeHandle[] = [];
    const processFactory = makeFactory(handles);

    mod.spawnPersistentTerminal({
      processFactory,
      sessionId: SESSION_ID,
      userId: USER_ID,
      cwd: '/tmp',
      source: 'user',
    });

    // 模拟 shell 自行退出：退出回调会摘表并把条目标成 closed。
    handles[0]?.input.onExit(0, null);

    expect(mod.killAllPersistentTerminals()).toBe(0);
    expect(handles[0]?.kills).toBe(0);
  });

  it('关闭时把终端行收敛为 killed（不是 exited）', () => {
    const handles: FakeHandle[] = [];
    const processFactory = makeFactory(handles);

    const spawned = mod.spawnPersistentTerminal({
      processFactory,
      sessionId: SESSION_ID,
      userId: USER_ID,
      cwd: '/tmp',
      source: 'user',
    });

    mod.killAllPersistentTerminals();
    // kill 之后进程退出：退出回调读取 userInitiatedClose，判定为 killed。
    handles[0]?.input.onExit(null, 'SIGTERM');

    const stored = dbModule.sqliteGet<{ status: string }>(
      'SELECT status FROM session_terminals WHERE terminal_id = ?',
      [spawned.terminal.terminalId],
    );
    expect(stored?.status).toBe('killed');
  });

  it('pid 已消失的条目保持 exited（不能把自然退出记成被杀）', () => {
    const handles: FakeHandle[] = [];
    // pid 缺失 → isTerminalProcessAlive 判为「不存活」→ 不置 userInitiatedClose。
    const processFactory = makeFactory(handles, { pid: undefined });

    const spawned = mod.spawnPersistentTerminal({
      processFactory,
      sessionId: SESSION_ID,
      userId: USER_ID,
      cwd: '/tmp',
      source: 'user',
    });

    mod.killAllPersistentTerminals();
    handles[0]?.input.onExit(0, null);

    const stored = dbModule.sqliteGet<{ status: string }>(
      'SELECT status FROM session_terminals WHERE terminal_id = ?',
      [spawned.terminal.terminalId],
    );
    expect(stored?.status).toBe('exited');
  });
});
