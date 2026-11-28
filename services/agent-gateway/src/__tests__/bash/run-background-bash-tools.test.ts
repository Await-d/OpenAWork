/**
 * Background bash dispatcher coverage.
 *
 * Exercises the full lifecycle: spawn → poll via bash_output → kill
 * via bash_kill → post-kill status check. Real spawn so we can observe
 * that fire-and-forget + registry bookkeeping holds end to end.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as BgModule from '../../tools/run-background-bash-tools.js';
import type * as RegistryModule from '../../session/session-terminal-registry.js';

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

vi.mock('../../session/session-run-events.js', () => ({
  publishSessionRunEvent: vi.fn(),
}));

let dbModule: typeof DbModule;
let bg: typeof BgModule;
let registry: typeof RegistryModule;

const USER_ID = 'u-bg';
const SESSION_ID = 's-bg';
const OTHER_SESSION_ID = 's-bg-other';
/**
 * 免审批档（yolo）会话：执行层必须自己拒绝命令替换。
 *
 * ask 档会话不再在执行层拒绝——那里没有任何人看过这条命令，执行层拒绝会让
 * 审批链永远走不到弹窗；现在的分工是「ask 交权限阶梯逐次确认，免审批档执行层拒绝」。
 */
const YOLO_SESSION_ID = 's-bg-yolo';

let workdir: string;

function seed(): void {
  dbModule.sqliteRun("INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    'bg@example.com',
  ]);
  dbModule.sqliteRun(
    "INSERT OR IGNORE INTO sessions (id, user_id, title, metadata_json) VALUES (?, ?, 'demo', ?)",
    [SESSION_ID, USER_ID, JSON.stringify({ workingDirectory: workdir })],
  );
  dbModule.sqliteRun(
    "INSERT OR IGNORE INTO sessions (id, user_id, title, metadata_json) VALUES (?, ?, 'other', ?)",
    [OTHER_SESSION_ID, USER_ID, JSON.stringify({ workingDirectory: workdir })],
  );
  dbModule.sqliteRun(
    "INSERT OR IGNORE INTO sessions (id, user_id, title, metadata_json) VALUES (?, ?, 'yolo', ?)",
    [
      YOLO_SESSION_ID,
      USER_ID,
      JSON.stringify({ workingDirectory: workdir, permissionMode: 'yolo' }),
    ],
  );
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  bg = await import('../../tools/run-background-bash-tools.js');
  registry = await import('../../session/session-terminal-registry.js');
  await dbModule.connectDb();
  await dbModule.migrate();
  workdir = await mkdtemp(path.join(tmpdir(), 'openAwork-bg-bash-'));
  seed();
});

afterAll(async () => {
  await rm(workdir, { recursive: true, force: true });
  await dbModule.closeDb();
});

beforeEach(() => {
  registry.__resetSessionTerminalsForTest();
});

async function waitForStatus(
  terminalId: string,
  expected: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const row = registry.getTerminal(terminalId, USER_ID);
    if (row && row.status === expected) return;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  const actual = registry.getTerminal(terminalId, USER_ID)?.status ?? 'missing';
  throw new Error(`Timed out waiting for status=${expected}; actual=${actual}`);
}

/** 当前会话已登记的后台终端（含已结束行）。 */
function backgroundTerminals(): RegistryModule.SessionTerminalRecord[] {
  return registry
    .listSessionTerminals({ sessionId: SESSION_ID, userId: USER_ID, includeClosed: true })
    .filter((terminal) => terminal.kind === 'background');
}

describe('dispatchRunBashInBackground', () => {
  it.skipIf(process.platform === 'win32')('后台执行单引号内的模板字符串', async () => {
    const result = await bg.dispatchRunBashInBackground({
      context: { sessionId: SESSION_ID, userId: USER_ID },
      rawInput: {
        command: "node -e 'console.log(`template-${1 + 1}`)'",
        description: '验证后台模板字符串',
        workdir,
      },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected ok');
    await waitForStatus(result.output.terminalId, 'exited');
    const row = registry.getTerminal(result.output.terminalId, USER_ID);
    expect(row?.exitCode).toBe(0);
    expect(row?.outputTail).toContain('template-2');
  });

  it.each([
    'printf \'%s\' "${v:-"\'$(printf PROBE)\'"}"',
    'printf \'%s\' "${v:-"\'`printf PROBE`\'"}"',
    "printf '%s' $'a\\'$(printf PROBE) # '",
    "a['$(printf PROBE >&2; printf 0)']=x",
    "a['`printf PROBE >&2; printf 0`']=x",
  ])('免审批（yolo）会拒绝复杂引号内的命令替换且不登记终端：%s', async (command) => {
    const result = await bg.dispatchRunBashInBackground({
      context: { sessionId: YOLO_SESSION_ID, userId: USER_ID },
      rawInput: { command, description: '验证命令替换拦截', workdir },
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected rejection');
    expect(result.error).toMatch(/[Cc]ommand substitution/);
    // 该会话名下不得留下任何终端行；用 listing 而非只查 SESSION_ID，
    // 以免断言写错作用域时静默通过。
    expect(
      registry.listSessionTerminals({
        sessionId: YOLO_SESSION_ID,
        userId: USER_ID,
        includeClosed: true,
      }),
    ).toEqual([]);
  });

  it('ask 会社交给审批流程：执行层不再二次拦截命令替换', async () => {
    // 生产路径上 `dispatchRunBashInBackground` 只会在权限批准之后被调用；
    // 这里锁的是「执行层不再把命令替换当成绝对禁区」——否则 ask 档用户
    // 永远看不到审批弹窗，只能拿到一条错误。
    //
    // 用 OTHER_SESSION_ID 而非 SESSION_ID：这条会真的 spawn 一个后台终端，
    // 而本文件多处用 `backgroundTerminals()`（只查 SESSION_ID）断言「没有登记」。
    const result = await bg.dispatchRunBashInBackground({
      context: { sessionId: OTHER_SESSION_ID, userId: USER_ID },
      rawInput: {
        command: 'printf \'%s\' "$(printf PROBE)"',
        description: '验证分档',
        workdir,
      },
    });
    expect(result.ok === false ? result.error : '').not.toMatch(/[Cc]ommand substitution/);
  });

  it('returns a terminalId immediately and the command exits on its own', async () => {
    const result = await bg.dispatchRunBashInBackground({
      context: { sessionId: SESSION_ID, userId: USER_ID },
      rawInput: {
        command: 'echo bg-probe-ok',
        description: 'bg probe',
        workdir,
      },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected ok');
    expect(result.output.terminalId).toMatch(/^term_/);
    expect(result.output.command).toBe('echo bg-probe-ok');

    await waitForStatus(result.output.terminalId, 'exited');
    const row = registry.getTerminal(result.output.terminalId, USER_ID);
    expect(row?.outputTail).toContain('bg-probe-ok');
    expect(row?.exitCode).toBe(0);
  });

  it('rejects when the per-session active background ceiling is hit', async () => {
    // Register 8 dummy active background rows (the default max).
    const live: string[] = [];
    for (let i = 0; i < 8; i += 1) {
      const r = registry.registerTerminal({
        sessionId: SESSION_ID,
        userId: USER_ID,
        toolName: 'run_bash_in_background',
        kind: 'background',
        command: `sleep ${i}`,
        cwd: workdir,
      });
      live.push(r.terminalId);
    }
    const result = await bg.dispatchRunBashInBackground({
      context: { sessionId: SESSION_ID, userId: USER_ID },
      rawInput: {
        command: 'echo should-not-spawn',
        description: 'ceiling probe',
        workdir,
      },
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected rejection');
    expect(result.error).toContain('上限');
  });

  // 回归（2026-10-12 线上排障）：准入校验发生在 registerTerminal 之前，若此时
  // 被拒绝却仍返回 ok + terminalId，registry 里永远不会有这一行，模型随后
  // bash_output 只能读到「terminal_id 不存在或不属于当前用户」——既误导又无法
  // 自纠。准入失败必须在返回前同步暴露原因，且不得产出悬空 id。
  it('workdir 越界时立即失败，不返回悬空的 terminalId', async () => {
    const outsideWorkspace = path.dirname(workdir);
    const result = await bg.dispatchRunBashInBackground({
      context: { sessionId: SESSION_ID, userId: USER_ID },
      rawInput: {
        command: 'echo should-not-spawn',
        description: 'outside workdir probe',
        workdir: outsideWorkspace,
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected rejection');
    // 文案契约：必须带上会话工作区，模型才能据此自我纠正。
    expect(result.error).toContain('outside current session workspace');
    expect(result.error).toContain(`(session workspace: ${workdir})`);
    expect(backgroundTerminals()).toEqual([]);
  });

  it('命令被守卫拒绝时立即失败，不返回悬空的 terminalId', async () => {
    const result = await bg.dispatchRunBashInBackground({
      context: { sessionId: SESSION_ID, userId: USER_ID },
      rawInput: {
        command: 'sudo echo should-not-spawn',
        description: 'guarded command probe',
        workdir,
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected rejection');
    expect(result.error).toContain('sudo is not allowed');
    expect(backgroundTerminals()).toEqual([]);
  });
});

describe('dispatchBashOutput', () => {
  it('returns a 404-ish error for unknown terminalId', () => {
    const result = bg.dispatchBashOutput({
      context: { sessionId: SESSION_ID, userId: USER_ID },
      rawInput: { terminal_id: 'term_does_not_exist' },
    });
    expect(result.ok).toBe(false);
  });

  it('refuses cross-session terminal lookup', async () => {
    const spawn = await bg.dispatchRunBashInBackground({
      context: { sessionId: SESSION_ID, userId: USER_ID },
      rawInput: { command: 'echo cross-probe', description: 'cross', workdir },
    });
    if (!spawn.ok) throw new Error('spawn failed');
    await waitForStatus(spawn.output.terminalId, 'exited');
    const result = bg.dispatchBashOutput({
      context: { sessionId: OTHER_SESSION_ID, userId: USER_ID },
      rawInput: { terminal_id: spawn.output.terminalId },
    });
    expect(result.ok).toBe(false);
  });

  it('returns the latest outputTail and status for a known terminal', async () => {
    const spawn = await bg.dispatchRunBashInBackground({
      context: { sessionId: SESSION_ID, userId: USER_ID },
      rawInput: { command: 'echo live-probe', description: 'live', workdir },
    });
    if (!spawn.ok) throw new Error('spawn failed');
    await waitForStatus(spawn.output.terminalId, 'exited');
    const out = bg.dispatchBashOutput({
      context: { sessionId: SESSION_ID, userId: USER_ID },
      rawInput: { terminal_id: spawn.output.terminalId },
    });
    expect(out.ok).toBe(true);
    if (!out.ok) throw new Error('expected ok');
    expect(out.output.status).toBe('exited');
    expect(out.output.exitCode).toBe(0);
    expect(out.output.outputTail).toContain('live-probe');
  });
});

describe('dispatchBashKill', () => {
  it('跨会话或跨用户查询与停止均不能影响原终端', async () => {
    const spawn = await bg.dispatchRunBashInBackground({
      context: { sessionId: SESSION_ID, userId: USER_ID },
      rawInput: { command: 'sleep 5', description: 'ownership probe', workdir },
    });
    if (!spawn.ok) throw new Error('spawn failed');
    const rawInput = { terminal_id: spawn.output.terminalId };
    try {
      for (const context of [
        { sessionId: OTHER_SESSION_ID, userId: USER_ID },
        { sessionId: SESSION_ID, userId: 'another-user' },
      ]) {
        expect(bg.dispatchBashOutput({ context, rawInput }).ok).toBe(false);
        const stopped = bg.dispatchBashKill({ context, rawInput });
        if (stopped.ok) {
          expect(stopped.output.found).toBe(false);
          expect(stopped.output.killed).toBe(false);
        }
        const ownOutput = bg.dispatchBashOutput({
          context: { sessionId: SESSION_ID, userId: USER_ID },
          rawInput,
        });
        expect(ownOutput.ok).toBe(true);
        if (ownOutput.ok) expect(ownOutput.output.status).toBe('running');
      }
    } finally {
      bg.dispatchBashKill({
        context: { sessionId: SESSION_ID, userId: USER_ID },
        rawInput,
      });
    }
  });

  it('kills a running background terminal and reports killed=true', async () => {
    const spawn = await bg.dispatchRunBashInBackground({
      context: { sessionId: SESSION_ID, userId: USER_ID },
      rawInput: { command: 'sleep 5', description: 'long probe', workdir },
    });
    if (!spawn.ok) throw new Error('spawn failed');
    // Let spawn actually establish so the abortController wires up.
    await new Promise((resolve) => setTimeout(resolve, 80));
    const killed = bg.dispatchBashKill({
      context: { sessionId: SESSION_ID, userId: USER_ID },
      rawInput: { terminal_id: spawn.output.terminalId },
    });
    expect(killed.ok).toBe(true);
    if (!killed.ok) throw new Error('expected ok');
    expect(killed.output.found).toBe(true);
    expect(killed.output.killed).toBe(true);

    // The underlying spawn resolution flips the row to aborted.
    await waitForStatus(spawn.output.terminalId, 'aborted');
  });

  it('reports found=false for unknown terminalId', () => {
    const result = bg.dispatchBashKill({
      context: { sessionId: SESSION_ID, userId: USER_ID },
      rawInput: { terminal_id: 'term_does_not_exist' },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected ok');
    expect(result.output.found).toBe(false);
  });
});
