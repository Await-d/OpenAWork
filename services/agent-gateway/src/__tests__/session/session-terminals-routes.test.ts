/**
 * HTTP coverage for `/sessions/:sessionId/terminals` routes.
 *
 * Uses Fastify inject + the real auth + DB stack so the path enforces
 * session ownership and returns rows the registry actually wrote.
 */

import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunEvent } from '@openAwork/shared';
import type * as DbModule from '../../infra/db.js';
import type * as AuthModule from '../../infra/auth.js';
import type * as RequestWorkflowModule from '../../runtime/request-workflow.js';
import type * as SessionTerminalsRoutesModule from '../../routes/session-terminals.js';
import type * as RegistryModule from '../../session/session-terminal-registry.js';
import type * as RunEventsModule from '../../session/session-run-events.js';
import type * as PersistentTerminalsModule from '../../session/persistent-terminals.js';
import { detectTerminalBackend } from '../../session/pty-backend.js';
import { listPublicShellProfiles } from '../../session/shell-profiles.js';

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

const raceWindow = vi.hoisted(() => ({
  listeners: new Map<string, Set<(event: unknown) => void>>(),
  onSnapshot: undefined as (() => void) | undefined,
}));

vi.mock('../../session/session-run-events.js', () => ({
  publishSessionRunEvent: (sessionId: string, event: unknown) => {
    const listeners = raceWindow.listeners.get(sessionId);
    if (!listeners) return;
    for (const listener of listeners) listener(event);
  },
  subscribeSessionRunEvents: (sessionId: string, listener: (event: unknown) => void) => {
    let listeners = raceWindow.listeners.get(sessionId);
    if (!listeners) {
      listeners = new Set();
      raceWindow.listeners.set(sessionId, listeners);
    }
    listeners.add(listener);
    return () => {
      listeners?.delete(listener);
    };
  },
}));

vi.mock('../../session/session-terminal-registry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof RegistryModule>();
  return {
    ...actual,
    getTerminalOutputSnapshot: (terminalId: string) => {
      raceWindow.onSnapshot?.();
      return actual.getTerminalOutputSnapshot(terminalId);
    },
  };
});

/**
 * Spawn spy. The shell-profile contract is that a client-supplied string may
 * never become an executable, so these tests assert BOTH the response contract
 * and the fact that `spawnPersistentTerminal` was not reached at all for a
 * rejected id. The real implementation is replaced because spawning would
 * start a live PTY shell in the test process.
 */
const spawnSpy = vi.hoisted(() => ({
  calls: [] as Array<{
    sessionId: string;
    userId: string;
    cwd: string;
    shellProfileId?: string;
  }>,
  impl: undefined as
    | ((input: {
        sessionId: string;
        userId: string;
        cwd: string;
        shellProfileId?: string;
      }) => unknown)
    | undefined,
}));

vi.mock('../../session/persistent-terminals.js', async (importOriginal) => {
  const actual = await importOriginal<typeof PersistentTerminalsModule>();
  return {
    ...actual,
    spawnPersistentTerminal: (input: {
      sessionId: string;
      userId: string;
      cwd: string;
      shellProfileId?: string;
    }) => {
      spawnSpy.calls.push(input);
      if (spawnSpy.impl === undefined) {
        throw new Error('spawnPersistentTerminal test impl not configured');
      }
      return spawnSpy.impl(input);
    },
  };
});

let dbModule: typeof DbModule;
let authPlugin: typeof AuthModule.default;
let requestWorkflowPlugin: typeof RequestWorkflowModule.default;
let sessionTerminalsRoutes: typeof SessionTerminalsRoutesModule.sessionTerminalsRoutes;
let registry: typeof RegistryModule;
let runEvents: typeof RunEventsModule;

const USER_ID = 'u-term-route';
const OTHER_USER_ID = 'u-term-route-other';
const SESSION_ID = 's-term-route';
const OTHER_SESSION_ID = 's-term-route-other';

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

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify();
  await app.register(requestWorkflowPlugin);
  await app.register(authPlugin);
  await app.register(sessionTerminalsRoutes);
  await app.ready();
  return app;
}

function bearer(app: FastifyInstance, userId = USER_ID): string {
  const token = app.jwt.sign({ sub: userId, email: `${userId}@example.com` });
  return `Bearer ${token}`;
}

function resetState(): void {
  registry.__resetSessionTerminalsForTest();
  raceWindow.listeners.clear();
  raceWindow.onSnapshot = undefined;
  dbModule.sqliteRun('DELETE FROM sessions');
  dbModule.sqliteRun('DELETE FROM users');
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  authPlugin = (await import('../../infra/auth.js')).default;
  requestWorkflowPlugin = (await import('../../runtime/request-workflow.js')).default;
  sessionTerminalsRoutes = (await import('../../routes/session-terminals.js'))
    .sessionTerminalsRoutes;
  registry = await import('../../session/session-terminal-registry.js');
  runEvents = await import('../../session/session-run-events.js');
  await dbModule.connectDb();
  await dbModule.migrate();
});

afterAll(async () => {
  await dbModule.closeDb();
});

beforeEach(() => {
  resetState();
  seedUser(USER_ID, 'a@example.com');
  seedUser(OTHER_USER_ID, 'b@example.com');
  seedSession(SESSION_ID, USER_ID);
  seedSession(OTHER_SESSION_ID, OTHER_USER_ID);
  spawnSpy.calls.length = 0;
  spawnSpy.impl = (input) => {
    const row = registry.registerTerminal({
      sessionId: input.sessionId,
      userId: input.userId,
      toolName: 'bash',
      kind: 'foreground',
      command: 'shell',
      cwd: input.cwd,
      metadata: {
        backend: 'pty',
        ...(input.shellProfileId !== undefined ? { shellProfileId: input.shellProfileId } : {}),
      },
    });
    return { terminal: row };
  };
});

describe('GET /sessions/:sessionId/terminals', () => {
  it('rejects unauthenticated callers', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'GET',
      url: `/sessions/${SESSION_ID}/terminals`,
    });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({
      error: '未授权或登录已失效。',
    });
    await app.close();
  });

  it('returns 404 when the caller does not own the session', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'GET',
      url: `/sessions/${OTHER_SESSION_ID}/terminals`,
      headers: { authorization: bearer(app) },
    });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it('lists terminals for the calling user', async () => {
    registry.registerTerminal({
      sessionId: SESSION_ID,
      userId: USER_ID,
      toolName: 'bash',
      kind: 'foreground',
      command: 'echo a',
      cwd: '/tmp',
    });
    registry.registerTerminal({
      sessionId: SESSION_ID,
      userId: USER_ID,
      toolName: 'bash',
      kind: 'foreground',
      command: 'echo b',
      cwd: '/tmp',
    });
    const app = await buildApp();
    const res = await app.inject({
      method: 'GET',
      url: `/sessions/${SESSION_ID}/terminals`,
      headers: { authorization: bearer(app) },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { terminals: unknown[] };
    expect(body.terminals).toHaveLength(2);
    await app.close();
  });

  it('honours status=running filter', async () => {
    const running = registry.registerTerminal({
      sessionId: SESSION_ID,
      userId: USER_ID,
      toolName: 'bash',
      kind: 'foreground',
      command: 'sleep 1',
      cwd: '/tmp',
    });
    const closed = registry.registerTerminal({
      sessionId: SESSION_ID,
      userId: USER_ID,
      toolName: 'bash',
      kind: 'foreground',
      command: 'echo done',
      cwd: '/tmp',
    });
    registry.markTerminalExited({
      terminalId: closed.terminalId,
      status: 'exited',
      exitCode: 0,
    });
    const app = await buildApp();
    const res = await app.inject({
      method: 'GET',
      url: `/sessions/${SESSION_ID}/terminals?status=running`,
      headers: { authorization: bearer(app) },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { terminals: Array<{ terminalId: string }> };
    expect(body.terminals.map((t) => t.terminalId)).toEqual([running.terminalId]);
    await app.close();
  });
});

describe('GET /sessions/:sessionId/terminals/:terminalId', () => {
  it('returns 404 for a terminal in a different session', async () => {
    const record = registry.registerTerminal({
      sessionId: OTHER_SESSION_ID,
      userId: OTHER_USER_ID,
      toolName: 'bash',
      kind: 'foreground',
      command: 'echo other',
      cwd: '/tmp',
    });
    const app = await buildApp();
    const res = await app.inject({
      method: 'GET',
      url: `/sessions/${SESSION_ID}/terminals/${record.terminalId}`,
      headers: { authorization: bearer(app) },
    });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it('公共载荷加法暴露 backend/supportsResize/interactive，且不泄漏 metadata', async () => {
    const ptyRow = registry.registerTerminal({
      sessionId: SESSION_ID,
      userId: USER_ID,
      toolName: 'bash',
      kind: 'foreground',
      command: 'pty row',
      cwd: '/tmp',
      metadata: { backend: 'pty', serverOnly: 'secret' },
    });
    const legacyRow = registry.registerTerminal({
      sessionId: SESSION_ID,
      userId: USER_ID,
      toolName: 'bash',
      kind: 'foreground',
      command: 'legacy row',
      cwd: '/tmp',
    });
    const app = await buildApp();

    const ptyRes = await app.inject({
      method: 'GET',
      url: `/sessions/${SESSION_ID}/terminals/${ptyRow.terminalId}`,
      headers: { authorization: bearer(app) },
    });
    expect(ptyRes.statusCode).toBe(200);
    const ptyTerminal = (ptyRes.json() as { terminal: Record<string, unknown> }).terminal;
    // 既有字段保持不变 + 三个加法字段存在。
    expect(ptyTerminal).toMatchObject({
      terminalId: ptyRow.terminalId,
      sessionId: SESSION_ID,
      toolName: 'bash',
      kind: 'foreground',
      command: 'pty row',
      cwd: '/tmp',
      status: 'running',
      outputBytesTotal: 0,
      outputTail: '',
      backend: 'pty',
      supportsResize: true,
      interactive: true,
    });
    expect(ptyTerminal).not.toHaveProperty('metadata');

    const legacyRes = await app.inject({
      method: 'GET',
      url: `/sessions/${SESSION_ID}/terminals/${legacyRow.terminalId}`,
      headers: { authorization: bearer(app) },
    });
    expect(legacyRes.statusCode).toBe(200);
    const legacyTerminal = (legacyRes.json() as { terminal: Record<string, unknown> }).terminal;
    // 没有 metadata.backend 的存量行按运行时探测兜底（vitest/Node → pipe）。
    expect(legacyTerminal['backend']).toBe(detectTerminalBackend().kind);
    expect(legacyTerminal['supportsResize']).toBe(detectTerminalBackend().kind === 'pty');
    expect(legacyTerminal['interactive']).toBe(detectTerminalBackend().kind === 'pty');
    await app.close();
  });
});

describe('POST /sessions/:sessionId/terminals/:terminalId/kill', () => {
  it('triggers the abort controller and returns the updated row', async () => {
    const ac = new AbortController();
    const record = registry.registerTerminal({
      sessionId: SESSION_ID,
      userId: USER_ID,
      toolName: 'bash',
      kind: 'foreground',
      command: 'sleep 5',
      cwd: '/tmp',
      abortController: ac,
    });
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/sessions/${SESSION_ID}/terminals/${record.terminalId}/kill`,
      headers: { authorization: bearer(app) },
    });
    expect(res.statusCode).toBe(200);
    expect(ac.signal.aborted).toBe(true);
    const body = res.json() as {
      result: { found: boolean; killed: boolean };
      terminal: { terminalId: string } | null;
    };
    expect(body.result).toMatchObject({ found: true, killed: true });
    expect(body.terminal?.terminalId).toBe(record.terminalId);
    await app.close();
  });

  it('returns 404 for a terminal owned by another session', async () => {
    const record = registry.registerTerminal({
      sessionId: OTHER_SESSION_ID,
      userId: OTHER_USER_ID,
      toolName: 'bash',
      kind: 'foreground',
      command: 'sleep 1',
      cwd: '/tmp',
    });
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/sessions/${SESSION_ID}/terminals/${record.terminalId}/kill`,
      headers: { authorization: bearer(app) },
    });
    expect(res.statusCode).toBe(404);
    await app.close();
  });
});

describe('DELETE /sessions/:sessionId/terminals/:terminalId', () => {
  it('refuses to delete a running terminal', async () => {
    const record = registry.registerTerminal({
      sessionId: SESSION_ID,
      userId: USER_ID,
      toolName: 'bash',
      kind: 'foreground',
      command: 'sleep 5',
      cwd: '/tmp',
    });
    const app = await buildApp();
    const res = await app.inject({
      method: 'DELETE',
      url: `/sessions/${SESSION_ID}/terminals/${record.terminalId}`,
      headers: { authorization: bearer(app) },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({
      error: 'terminal_running',
      message: '终端仍在运行，请先终止后再删除记录。',
    });
    await app.close();
  });

  it('deletes a closed terminal', async () => {
    const record = registry.registerTerminal({
      sessionId: SESSION_ID,
      userId: USER_ID,
      toolName: 'bash',
      kind: 'foreground',
      command: 'echo done',
      cwd: '/tmp',
    });
    registry.markTerminalExited({
      terminalId: record.terminalId,
      status: 'exited',
      exitCode: 0,
    });
    const app = await buildApp();
    const res = await app.inject({
      method: 'DELETE',
      url: `/sessions/${SESSION_ID}/terminals/${record.terminalId}`,
      headers: { authorization: bearer(app) },
    });
    expect(res.statusCode).toBe(200);
    expect(registry.getTerminal(record.terminalId, USER_ID)).toBeNull();
    await app.close();
  });

  it('stdin 写入到一次性终端时返回中文 message，同时保留错误码', async () => {
    const record = registry.registerTerminal({
      sessionId: SESSION_ID,
      userId: USER_ID,
      toolName: 'bash',
      kind: 'foreground',
      command: 'echo once',
      cwd: '/tmp',
    });
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/sessions/${SESSION_ID}/terminals/${record.terminalId}/stdin`,
      headers: {
        authorization: bearer(app),
        'content-type': 'application/json',
      },
      payload: { data: 'ls\n' },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({
      error: 'terminal_not_persistent',
      message: '该终端是 agent 的一次性命令，不支持继续输入。',
    });
    await app.close();
  });
});

interface SseEvent {
  event: string;
  data: string;
}

function parseSseBlock(block: string): SseEvent | undefined {
  let event = '';
  const dataLines: string[] = [];
  for (const line of block.split('\n')) {
    if (line.startsWith('event:')) event = line.slice('event:'.length).trim();
    else if (line.startsWith('data:')) dataLines.push(line.slice('data:'.length).trimStart());
  }
  if (event.length === 0) return undefined;
  return { event, data: dataLines.join('\n') };
}

async function readSseEvents(
  body: ReadableStream<Uint8Array> | null,
  count: number,
): Promise<SseEvent[]> {
  if (body === null) throw new Error('SSE response has no body');
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const events: SseEvent[] = [];
  let buffer = '';
  while (events.length < count) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let separator = buffer.indexOf('\n\n');
    while (separator !== -1 && events.length < count) {
      const block = buffer.slice(0, separator);
      buffer = buffer.slice(separator + 2);
      const parsed = parseSseBlock(block);
      if (parsed !== undefined) events.push(parsed);
      separator = buffer.indexOf('\n\n');
    }
  }
  await reader.cancel();
  return events;
}

describe('GET /sessions/:sessionId/terminals/:terminalId/stream', () => {
  it('快照与订阅之间的竞态窗口内产生的事件不丢且顺序正确', async () => {
    const record = registry.registerTerminal({
      sessionId: SESSION_ID,
      userId: USER_ID,
      toolName: 'bash',
      kind: 'foreground',
      command: 'sleep 5',
      cwd: '/tmp',
    });
    const app = await buildApp();
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const token = app.jwt.sign({ sub: USER_ID, email: `${USER_ID}@example.com` });

    const raceData = 'race-window-output';
    const raceSeq = 7;
    // Fires synchronously from inside getTerminalOutputSnapshot, i.e. exactly
    // in the gap between the snapshot being captured and the subscription
    // becoming active in the buggy ordering.
    raceWindow.onSnapshot = () => {
      const event: RunEvent = {
        type: 'terminal_output',
        terminalId: record.terminalId,
        seq: raceSeq,
        data: raceData,
        outputTail: raceData,
        outputBytesTotal: raceSeq,
        occurredAt: Date.now(),
      };
      runEvents.publishSessionRunEvent(SESSION_ID, event);
    };

    const controller = new AbortController();
    const response = await fetch(
      `${address}/sessions/${SESSION_ID}/terminals/${record.terminalId}/stream?token=${encodeURIComponent(token)}`,
      { signal: controller.signal },
    );
    expect(response.status).toBe(200);
    const events = await readSseEvents(response.body, 2);
    controller.abort();
    await app.close();

    expect(events[0]?.event).toBe('snapshot');
    expect(events[1]?.event).toBe('output');
    const outputPayload = JSON.parse(events[1]!.data) as { terminalId: string; data?: string };
    expect(outputPayload.terminalId).toBe(record.terminalId);
    expect(outputPayload.data).toBe(raceData);
    const occurrences = events.filter(
      (entry) =>
        entry.event === 'output' && (JSON.parse(entry.data) as { data?: string }).data === raceData,
    );
    expect(occurrences).toHaveLength(1);
  });
});

describe('POST /sessions/:sessionId/terminals（shell profile）', () => {
  it('未指定 profile：照旧创建，公共载荷不含 shell，且不泄漏 metadata', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/sessions/${SESSION_ID}/terminals`,
      headers: { authorization: bearer(app) },
      payload: { description: 'plain' },
    });
    expect(res.statusCode).toBe(200);
    const terminal = (res.json() as { terminal: Record<string, unknown> }).terminal;
    expect(terminal).not.toHaveProperty('shell');
    expect(terminal).not.toHaveProperty('metadata');
    // spawnSpy 的记录带 metadata.backend='pty' → 公共载荷 interactive=true。
    expect(terminal['interactive']).toBe(true);
    expect(spawnSpy.calls).toHaveLength(1);
    expect(spawnSpy.calls[0]).toMatchObject({
      sessionId: SESSION_ID,
      userId: USER_ID,
      source: 'user',
    });
    expect(spawnSpy.calls[0]).not.toHaveProperty('shellProfileId');
    await app.close();
  });

  it('指定合法 profile：透传服务端规范化 id，并以 {id,label} 加法暴露', async () => {
    const [profile] = listPublicShellProfiles(process.platform, process.env);
    expect(profile).toBeDefined();
    if (profile === undefined) return;
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/sessions/${SESSION_ID}/terminals`,
      headers: { authorization: bearer(app) },
      payload: { shellProfileId: profile.id },
    });
    expect(res.statusCode).toBe(200);
    const terminal = (res.json() as { terminal: Record<string, unknown> }).terminal;
    expect(terminal['shell']).toEqual({ id: profile.id, label: profile.label });
    expect(terminal).not.toHaveProperty('metadata');
    expect(spawnSpy.calls[0]).toMatchObject({ shellProfileId: profile.id });
    await app.close();
  });

  it('安全回归：路径形态 / 含参数 / 未知 id 一律 400，且绝不触达 spawn', async () => {
    const app = await buildApp();
    const rejectedIds = [
      '/bin/evil',
      '../../bin/sh',
      'C:\\Windows\\evil.exe',
      'bash -c whoami',
      'definitely-not-a-shell',
    ];
    for (const rejected of rejectedIds) {
      const res = await app.inject({
        method: 'POST',
        url: `/sessions/${SESSION_ID}/terminals`,
        headers: { authorization: bearer(app) },
        payload: { shellProfileId: rejected },
      });
      expect(res.statusCode, `应拒绝 ${rejected}`).toBe(400);
      expect(res.json(), `应拒绝 ${rejected}`).toMatchObject({ error: 'invalid_shell_profile' });
    }
    expect(spawnSpy.calls).toHaveLength(0);
    await app.close();
  });

  it('非字符串 / 空白 shellProfileId 一律 400，且绝不触达 spawn', async () => {
    const app = await buildApp();
    const rejectedValues: unknown[] = [42, null, true, '', '   ', { id: 'bash' }, ['bash']];
    for (const rejected of rejectedValues) {
      const res = await app.inject({
        method: 'POST',
        url: `/sessions/${SESSION_ID}/terminals`,
        headers: { authorization: bearer(app) },
        payload: { shellProfileId: rejected },
      });
      expect(res.statusCode, `应拒绝 ${JSON.stringify(rejected)}`).toBe(400);
    }
    expect(spawnSpy.calls).toHaveLength(0);
    await app.close();
  });
});

describe('GET /terminals/shell-profiles', () => {
  it('rejects unauthenticated callers', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/terminals/shell-profiles' });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it('返回 {id,label,isDefault}，且载荷里不含任何文件系统路径', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'GET',
      url: '/terminals/shell-profiles',
      headers: { authorization: bearer(app) },
    });
    expect(res.statusCode).toBe(200);
    const { profiles } = res.json() as { profiles: Array<Record<string, unknown>> };
    expect(Array.isArray(profiles)).toBe(true);
    for (const profile of profiles) {
      expect(profile).not.toHaveProperty('shell');
      expect(profile).not.toHaveProperty('metadata');
      expect(String(profile['id'])).not.toMatch(/[\\/]/);
      expect(String(profile['label'])).not.toMatch(/[\\/]/);
    }
    expect(profiles.filter((profile) => profile['isDefault'] === true).length).toBeLessThanOrEqual(
      1,
    );
  });
});

/**
 * 「关闭」在服务端必须自己判断该走哪条路。
 *
 * 前端按**本地快照**的状态分流（活终端 `/close`、已结束 `DELETE`），而本地快照可能
 * 比网关落后一拍 —— 进程恰好在用户点关闭之前自己退出时，前端仍会发 `/close`。
 * 旧实现在那种情况下让 `closePersistentTerminal` 命中「进程已关闭」的早退分支，
 * 行保持 `exited`；而前端的可见集合刻意保留已结束终端（供原地重启），于是下一轮
 * reload 又把它渲染回来 —— 现场就是「点了关闭，终端又回来了」。
 *
 * 因此 close 路由对**已终态**的行直接删记录。这里锁住两条分流，并确认活终端的
 * 行为没有被顺手改掉（仍走 kill/close，不删记录）。
 */
describe('POST /sessions/:sessionId/terminals/:terminalId/close', () => {
  it('已终态的行直接删记录（关闭 = 丢弃，而不是把行留在保留集合里）', async () => {
    const record = registry.registerTerminal({
      sessionId: SESSION_ID,
      userId: USER_ID,
      toolName: 'quick_terminal',
      kind: 'foreground',
      command: '(交互终端)',
      cwd: '/tmp',
      initialStatus: 'exited',
      metadata: { persistent: true, source: 'user' },
    });
    expect(registry.getTerminal(record.terminalId, USER_ID)).not.toBeNull();

    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/sessions/${SESSION_ID}/terminals/${record.terminalId}/close`,
      headers: { authorization: bearer(app) },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, discarded: true });
    // 关键断言：行真的没了。留着它下一轮 `GET /terminals` 会把它重新渲染出来。
    expect(registry.getTerminal(record.terminalId, USER_ID)).toBeNull();
    await app.close();
  });

  it('stale（网关重启遗留）同样按已终态处理', async () => {
    const record = registry.registerTerminal({
      sessionId: SESSION_ID,
      userId: USER_ID,
      toolName: 'quick_terminal',
      kind: 'foreground',
      command: '(交互终端)',
      cwd: '/tmp',
      initialStatus: 'stale',
      metadata: { persistent: true, source: 'user' },
    });

    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/sessions/${SESSION_ID}/terminals/${record.terminalId}/close`,
      headers: { authorization: bearer(app) },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ discarded: true });
    expect(registry.getTerminal(record.terminalId, USER_ID)).toBeNull();
    await app.close();
  });

  it('活终端仍走 kill 路径，行保留（终态由退出回调落库）', async () => {
    const record = registry.registerTerminal({
      sessionId: SESSION_ID,
      userId: USER_ID,
      toolName: 'bash',
      kind: 'foreground',
      command: 'sleep 5',
      cwd: '/tmp',
    });

    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/sessions/${SESSION_ID}/terminals/${record.terminalId}/close`,
      headers: { authorization: bearer(app) },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, discarded: false });
    // 行必须还在：活终端的收尾要靠退出回调写 `killed`，这里删掉会丢终态。
    const row = registry.getTerminal(record.terminalId, USER_ID);
    expect(row).not.toBeNull();
    expect(row?.status).not.toBe('exited');
    await app.close();
  });

  it('不存在的终端返回 404（不误删别的会话的行）', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/sessions/${SESSION_ID}/terminals/term-does-not-exist/close`,
      headers: { authorization: bearer(app) },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ error: 'terminal_not_found' });
    await app.close();
  });
});
