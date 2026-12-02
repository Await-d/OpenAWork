/**
 * 原地重启契约测试（`restartPersistentTerminal` / `reopenTerminal`）。
 *
 * 真实 registry + 内存 SQLite，只把 `spawnTerminalProcess` 换成假进程：
 * 重启 = 「同一 terminalId 上重建 shell」，因此必须验证
 *   ① 行状态回到 running、exit_code / ended_at 清空；
 *   ② 退出前的回放缓冲接续（重连快照仍拿得到历史输出）——这是「保留状态」的核心；
 *   ③ 活着的终端、非持久终端（agent 一次性命令）、SSH 通道被明确拒绝。
 */

import type * as PtyBackend from '../../session/pty-backend.js';
import type * as DbModule from '../../infra/db.js';
import type * as RegistryModule from '../../session/session-terminal-registry.js';
import type * as PersistentTerminalsModule from '../../session/persistent-terminals.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

process.env['DATABASE_URL'] = ':memory:';

const fake = vi.hoisted(() => ({
  processes: [] as Array<{
    input: {
      cwd: string;
      shell: string;
      onData: (chunk: Uint8Array) => void;
      onExit: (code: number | null, signal: string | null) => void;
    };
    killed: boolean;
    written: string[];
  }>,
}));

vi.mock('../../session/pty-backend.js', async (original) => ({
  ...(await original<typeof PtyBackend>()),
  spawnTerminalProcess: (
    input: PtyBackend.SpawnTerminalProcessInput,
  ): PtyBackend.TerminalProcess => {
    const record = { input, killed: false, written: [] as string[] };
    fake.processes.push(record);
    return {
      pid: 4321,
      backend: 'pty',
      write(data: string) {
        record.written.push(data);
      },
      resize() {
        return true;
      },
      close() {
        record.killed = true;
      },
      kill() {
        record.killed = true;
      },
    };
  },
}));

let dbModule: typeof DbModule;
let registry: typeof RegistryModule;
let persistent: typeof PersistentTerminalsModule;

const USER_ID = 'u-restart';
const OTHER_USER_ID = 'u-restart-other';
const SESSION_ID = 's-restart';
const OTHER_SESSION_ID = 's-restart-other';
const CWD = '/tmp';

function seedUser(id: string, email: string): void {
  dbModule.sqliteRun("INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    id,
    email,
  ]);
}

function seedSession(sessionId: string, userId: string): void {
  dbModule.sqliteRun("INSERT OR IGNORE INTO sessions (id, user_id, title) VALUES (?, ?, 'demo')", [
    sessionId,
    userId,
  ]);
}

function spawn(): string {
  const result = persistent.spawnPersistentTerminal({
    sessionId: SESSION_ID,
    userId: USER_ID,
    cwd: CWD,
    source: 'user',
  });
  return result.terminal.terminalId;
}

function exitLatest(code = 1): void {
  const proc = fake.processes.at(-1);
  if (!proc) throw new Error('no fake process to exit');
  proc.input.onExit(code, null);
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  registry = await import('../../session/session-terminal-registry.js');
  persistent = await import('../../session/persistent-terminals.js');
  await dbModule.connectDb();
  await dbModule.migrate();
});

afterAll(async () => {
  persistent.__resetPersistentTerminalsForTest();
  await dbModule.closeDb();
});

beforeEach(() => {
  persistent.__resetPersistentTerminalsForTest();
  registry.__resetSessionTerminalsForTest();
  fake.processes.length = 0;
  dbModule.sqliteRun('DELETE FROM sessions');
  dbModule.sqliteRun('DELETE FROM users');
  seedUser(USER_ID, 'restart@example.com');
  seedUser(OTHER_USER_ID, 'restart-other@example.com');
  seedSession(SESSION_ID, USER_ID);
  seedSession(OTHER_SESSION_ID, OTHER_USER_ID);
});

describe('restartPersistentTerminal', () => {
  it('把已结束的持久终端原地重启回 running，并保留退出前的回放缓冲', () => {
    const terminalId = spawn();
    registry.appendTerminalOutputDelta(terminalId, 'hello ');
    registry.appendTerminalOutputDelta(terminalId, 'world');
    exitLatest(1);

    const before = registry.getTerminal(terminalId, USER_ID);
    expect(before?.status).toBe('exited');
    expect(before?.exitCode).toBe(1);

    const result = persistent.restartPersistentTerminal({
      sessionId: SESSION_ID,
      userId: USER_ID,
      terminalId,
    });

    expect(result.ok).toBe(true);
    expect(result.terminal?.terminalId).toBe(terminalId);
    expect(result.terminal?.status).toBe('running');
    expect(result.terminal?.exitCode).toBeUndefined();
    expect(result.terminal?.endedAtMs).toBeUndefined();

    const after = registry.getTerminal(terminalId, USER_ID);
    expect(after?.status).toBe('running');
    expect(after?.pid).toBe(4321);

    // 回放缓冲接续：同一 terminalId 的快照里仍能看到退出前的输出。
    const snapshot = registry.getTerminalOutputSnapshot(terminalId);
    expect(snapshot?.data).toContain('hello world');
    expect(snapshot?.outputBytesTotal).toBeGreaterThan(0);
  });

  it('仍在运行的终端拒绝重启（不误杀活进程）', () => {
    const terminalId = spawn();
    const result = persistent.restartPersistentTerminal({
      sessionId: SESSION_ID,
      userId: USER_ID,
      terminalId,
    });
    expect(result.ok).toBe(false);
    expect(result.error).toBe('terminal_running');
  });

  /**
   * 后端能力（`backend` / `interactive`）是**进程**属性，而重启换的就是进程。
   * 历史行可能是旧运行时（Node / 管道后端）留下的 `interactive:false`，重启后若不
   * 刷新元数据，路由层 `toPublicTerminal` 会继续回报降级 —— 前端的降级提示条与
   * 「一键修复」入口就永远消不掉（现场：终端明明已经是真 PTY，界面一直说不能用）。
   */
  it('重启必须刷新后端能力元数据（历史 pipe 行救回后不再谎报降级）', () => {
    const terminalId = spawn();
    exitLatest(0);
    dbModule.sqliteRun('UPDATE session_terminals SET metadata_json = ? WHERE terminal_id = ?', [
      JSON.stringify({
        persistent: true,
        source: 'user',
        shell: '/bin/bash',
        backend: 'pipe',
        interactive: false,
      }),
      terminalId,
    ]);
    expect(registry.getTerminal(terminalId, USER_ID)?.metadata['interactive']).toBe(false);

    const result = persistent.restartPersistentTerminal({
      sessionId: SESSION_ID,
      userId: USER_ID,
      terminalId,
    });

    expect(result.ok).toBe(true);
    // 假进程的 backend 是 'pty'：元数据必须跟着新进程走。
    expect(result.terminal?.metadata['backend']).toBe('pty');
    expect(result.terminal?.metadata['interactive']).toBe(true);
    // 其余元数据不得被重启冲掉。
    expect(result.terminal?.metadata['source']).toBe('user');
    expect(result.terminal?.metadata['transport']).toBe('local');
  });

  it('非持久终端（agent 一次性命令）拒绝重启', () => {
    const record = registry.registerTerminal({
      sessionId: SESSION_ID,
      userId: USER_ID,
      toolName: 'bash',
      kind: 'foreground',
      command: 'npm test',
      cwd: CWD,
    });
    registry.markTerminalExited({ terminalId: record.terminalId, status: 'exited', exitCode: 1 });

    const result = persistent.restartPersistentTerminal({
      sessionId: SESSION_ID,
      userId: USER_ID,
      terminalId: record.terminalId,
    });
    expect(result.ok).toBe(false);
    expect(result.error).toBe('terminal_not_restartable');
  });

  it('SSH 通道的终端拒绝重启（channel 已随连接消失）', () => {
    const record = registry.registerTerminal({
      sessionId: SESSION_ID,
      userId: USER_ID,
      toolName: 'quick_terminal',
      kind: 'foreground',
      command: '(交互终端)',
      cwd: CWD,
      metadata: { persistent: true, transport: 'ssh' },
    });
    registry.markTerminalExited({ terminalId: record.terminalId, status: 'exited' });

    const result = persistent.restartPersistentTerminal({
      sessionId: SESSION_ID,
      userId: USER_ID,
      terminalId: record.terminalId,
    });
    expect(result.ok).toBe(false);
    expect(result.error).toBe('terminal_not_restartable');
  });

  it('别的用户 / 别的会话的终端一律 not_found', () => {
    const terminalId = spawn();
    exitLatest(0);

    expect(
      persistent.restartPersistentTerminal({
        sessionId: SESSION_ID,
        userId: OTHER_USER_ID,
        terminalId,
      }).error,
    ).toBe('terminal_not_found');

    expect(
      persistent.restartPersistentTerminal({
        sessionId: OTHER_SESSION_ID,
        userId: USER_ID,
        terminalId,
      }).error,
    ).toBe('terminal_not_found');
  });
});

describe('reopenTerminal', () => {
  it('已删除的终端行无法重开', () => {
    const terminalId = spawn();
    exitLatest(0);
    registry.deleteTerminalRecord({ terminalId, userId: USER_ID });

    const result = registry.reopenTerminal({ terminalId, userId: USER_ID });
    expect(result.ok).toBe(false);
    expect(result.error).toBe('terminal_not_found');
  });

  it('跨网关重启（stale、无进程内缓存）时用持久化 output_tail 做种', () => {
    const terminalId = spawn();
    registry.appendTerminalOutputDelta(terminalId, 'stale-history');
    exitLatest(0);
    // 模拟启动对账 + 进程重启：行变 stale，进程内回放缓存已随内存丢失。
    dbModule.sqliteRun("UPDATE session_terminals SET status = 'stale' WHERE terminal_id = ?", [
      terminalId,
    ]);
    registry.__clearRetainedSnapshotsForTest();

    const reopened = registry.reopenTerminal({ terminalId, userId: USER_ID });
    expect(reopened.ok).toBe(true);

    const snapshot = registry.getTerminalOutputSnapshot(terminalId);
    expect(snapshot?.data).toContain('stale-history');
  });

  it('重开时 seq 不归零（增量去重不会把历史当新输出）', () => {
    const terminalId = spawn();
    registry.appendTerminalOutputDelta(terminalId, 'abc');
    exitLatest(0);

    const reopened = registry.reopenTerminal({ terminalId, userId: USER_ID });
    expect(reopened.ok).toBe(true);

    const snapshot = registry.getTerminalOutputSnapshot(terminalId);
    expect(snapshot?.seq).toBe(3);
  });
});

/**
 * 「关闭」必须在**响应返回前**就落好终态。
 *
 * 现场缺陷：点了 tab 右键的「关闭其他 / 关闭全部」，tab 条上还剩着没关掉。
 *
 * 链路是：`/close` → `closePersistentTerminal` 只发信号就返回 → 客户端拿到 200 后
 * **立刻**重新拉快照 → 那一刻行还是 `running`，而前端的可见集合（活终端 + 已结束但
 * 保留的前台终端）照常把它渲染回 tab 条 → 要等下一次兜底轮询（10~20s）才消失。
 * 批量关闭是并发多个 `/close`，全部落在退出回调之前，于是「一个都没关掉」。
 *
 * 这些用例**刻意不推进** fake 的 `onExit`：终态若只靠退出回调，这里就会读到
 * `running` —— 那正是缺陷本身。
 */
describe('closePersistentTerminal 的终态时点', () => {
  it('返回时行必须已是 killed（不能等退出回调）', () => {
    const terminalId = spawn();
    expect(registry.getTerminal(terminalId, USER_ID)?.status).toBe('running');

    const result = persistent.closePersistentTerminal(terminalId);

    expect(result).toMatchObject({ ok: true });
    // 关键断言：不推进 onExit 也要读到 killed。
    expect(registry.getTerminal(terminalId, USER_ID)?.status).toBe('killed');
  });

  it('退出回调晚到不会把状态改回 exited（用户主动关闭语义保持）', () => {
    const terminalId = spawn();
    persistent.closePersistentTerminal(terminalId);

    exitLatest(0);

    // `userInitiatedClose` 让 onExit 走 `killed`；两次写入幂等。
    expect(registry.getTerminal(terminalId, USER_ID)?.status).toBe('killed');
  });
});

/**
 * 固定终端（`session_terminals.pinned_at_ms`）。
 *
 * 为什么固定必须落库而不是「客户端排个序」：它的两个可见效果都要跨刷新 / 跨端一致 ——
 *   ① 列表置顶：`listSessionTerminals` 的 ORDER BY 带 `pinned_at_ms DESC`，因此**即使
 *      列表接口有取数上限**（前端传 50、硬上限 100），固定项也不会被挤出那一页；
 *   ② 批量关闭豁免：`listSessionTerminalBatchTargets` 把 `pinned` 带出来，
 *      `/terminals/close-all` 据此跳过。
 * 只在客户端做，固定项被挤出那一页后就「凭空消失」，而用户以为它被固定保护着。
 */
describe('终端固定态', () => {
  it('固定项在列表里置顶，即使它比别的终端创建得更早', () => {
    const olderId = spawn();
    const newerId = spawn();

    const pinned = registry.setTerminalPinned({
      terminalId: olderId,
      userId: USER_ID,
      pinned: true,
    });
    expect(pinned.found).toBe(true);

    const list = registry.listSessionTerminals({
      sessionId: SESSION_ID,
      userId: USER_ID,
      includeClosed: true,
      limit: 50,
    });
    // 缺省排序是「最新在前」，固定把更早创建的那个顶到最前。
    expect(list.map((row) => row.terminalId)).toEqual([olderId, newerId]);
  });

  it('批量关闭的目标集合带出 pinned（close-all 据此跳过固定项）', () => {
    const pinnedId = spawn();
    const plainId = spawn();
    registry.setTerminalPinned({ terminalId: pinnedId, userId: USER_ID, pinned: true });

    const targets = registry.listSessionTerminalBatchTargets({
      sessionId: SESSION_ID,
      userId: USER_ID,
    });
    // 只比 id 与 pinned：kind / status 的取值属于别的契约，这里不该被顺带钉住。
    expect(targets.map((target) => ({ id: target.terminalId, pinned: target.pinned }))).toEqual([
      { id: pinnedId, pinned: true },
      { id: plainId, pinned: false },
    ]);
  });

  it('重复固定不翻排序（保留首次时间戳），取消固定清空两个字段', () => {
    const terminalId = spawn();
    registry.setTerminalPinned({ terminalId, userId: USER_ID, pinned: true });
    const firstAt = registry.getTerminal(terminalId, USER_ID)?.pinnedAtMs;
    expect(typeof firstAt).toBe('number');

    // `COALESCE`：已固定时保留原时间戳 —— 重复点「固定」不该把置顶次序洗牌。
    registry.setTerminalPinned({ terminalId, userId: USER_ID, pinned: true });
    expect(registry.getTerminal(terminalId, USER_ID)?.pinnedAtMs).toBe(firstAt);

    registry.setTerminalPinned({ terminalId, userId: USER_ID, pinned: false });
    const after = registry.getTerminal(terminalId, USER_ID);
    expect(after?.pinned).toBeUndefined();
    expect(after?.pinnedAtMs).toBeUndefined();
  });

  it('别人的终端固定不了（归属校验在 registry 层就挡住）', () => {
    const terminalId = spawn();

    const result = registry.setTerminalPinned({
      terminalId,
      userId: OTHER_USER_ID,
      pinned: true,
    });

    expect(result.found).toBe(false);
    expect(registry.getTerminal(terminalId, USER_ID)?.pinned).toBeUndefined();
  });
});
