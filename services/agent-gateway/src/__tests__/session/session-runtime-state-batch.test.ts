/**
 * `reconcileSessionStateStatusBatch` 的语义等价性回归。
 *
 * 批量版存在的唯一理由是性能（把 N 会话 × 4~5 条同步 SQL 压成固定几次查询），因此这
 * 里断言两件事：
 *  1. 判定结果与单会话版逐个分支对齐（running / paused / idle / reset）；
 *  2. 它**不再**逐会话调用 `hasFreshSessionRuntimeThread` / `clearSessionRuntimeThreadIfPresent`
 *     —— 一旦有人把单会话版那套调回来，这里立刻失败。
 */

import type * as SessionRuntimeThreadStoreModule from '../../session/session-runtime-thread-store.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  clearSessionRuntimeThreadIfPresent: vi.fn(),
  getAnyInFlightStreamRequestForSession: vi.fn(),
  hasFreshSessionRuntimeThread: vi.fn(),
  sqliteAll: vi.fn(),
  sqliteGet: vi.fn(),
  sqliteRun: vi.fn(),
}));

vi.mock('../../infra/db.js', () => ({
  sqliteAll: mocks.sqliteAll,
  sqliteGet: mocks.sqliteGet,
  sqliteRun: mocks.sqliteRun,
}));

vi.mock('../../routes/stream-cancellation.js', () => ({
  getAnyInFlightStreamRequestForSession: mocks.getAnyInFlightStreamRequestForSession,
}));

// 用 importOriginal 保留真实常量：`SESSION_RUNTIME_THREAD_STALE_AFTER_MS` 是判定树的一部分，
// 若在这里硬编码一份副本，将来调常量时测试会静默失配（继续通过但与生产语义脱节）。
vi.mock('../../session/session-runtime-thread-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof SessionRuntimeThreadStoreModule>();
  return {
    ...actual,
    clearSessionRuntimeThreadIfPresent: mocks.clearSessionRuntimeThreadIfPresent,
    hasFreshSessionRuntimeThread: mocks.hasFreshSessionRuntimeThread,
  };
});

import { reconcileSessionStateStatusBatch } from '../../session/session-runtime-state.js';
import { SESSION_RUNTIME_THREAD_STALE_AFTER_MS } from '../../session/session-runtime-thread-store.js';

const USER_ID = 'u-batch-1';
const NOW_MS = 1_700_000_000_000;

interface FakeDb {
  /** 存在运行时线程行的会话，及其心跳时间。 */
  threadsBySession: Map<string, number>;
  /** 有 pending/deciding 权限请求的会话。 */
  pendingPermissionSessions: Set<string>;
  /** 有 pending/deciding 提问的会话。 */
  pendingQuestionSessions: Set<string>;
}

let fakeDb: FakeDb;
const writes: Array<{ sql: string; params: unknown[] }> = [];

function installSqliteAll(): void {
  mocks.sqliteAll.mockImplementation((sql: string) => {
    if (/FROM\s+session_runtime_threads/i.test(sql)) {
      return [...fakeDb.threadsBySession.entries()].map(([sessionId, heartbeatAtMs]) => ({
        session_id: sessionId,
        heartbeat_at_ms: heartbeatAtMs,
      }));
    }
    if (/FROM\s+permission_requests/i.test(sql)) {
      return [...fakeDb.pendingPermissionSessions].map((sessionId) => ({ session_id: sessionId }));
    }
    if (/FROM\s+question_requests/i.test(sql)) {
      return [...fakeDb.pendingQuestionSessions].map((sessionId) => ({ session_id: sessionId }));
    }
    return [];
  });
}

function updateCalls(): Array<{ sql: string; params: unknown[] }> {
  return writes.filter((write) => /^\s*UPDATE\s+sessions/i.test(write.sql));
}

function deleteCalls(): Array<{ sql: string; params: unknown[] }> {
  return writes.filter((write) => /FROM\s+session_runtime_threads/i.test(write.sql));
}

/** 取出某条 UPDATE 的目标状态与其绑定的会话 id 列表。 */
function updatedSessionsFor(status: string): string[] {
  return updateCalls()
    .filter((write) => write.params[0] === status)
    .flatMap((write) => write.params.slice(2) as string[]);
}

beforeEach(() => {
  writes.length = 0;
  fakeDb = {
    threadsBySession: new Map(),
    pendingPermissionSessions: new Set(),
    pendingQuestionSessions: new Set(),
  };
  mocks.sqliteAll.mockReset();
  mocks.sqliteGet.mockReset();
  mocks.sqliteRun.mockReset();
  mocks.clearSessionRuntimeThreadIfPresent.mockReset();
  mocks.hasFreshSessionRuntimeThread.mockReset();
  mocks.getAnyInFlightStreamRequestForSession.mockReset();
  mocks.getAnyInFlightStreamRequestForSession.mockReturnValue(undefined);
  installSqliteAll();
  mocks.sqliteRun.mockImplementation((sql: string, params: unknown[]) => {
    writes.push({ sql, params });
  });
});

describe('reconcileSessionStateStatusBatch', () => {
  it('空输入不发出任何查询或写入', () => {
    const result = reconcileSessionStateStatusBatch({
      nowMs: NOW_MS,
      sessions: [],
      userId: USER_ID,
    });

    expect(result.changedSessionIds).toEqual([]);
    expect(result.resetSessionIds).toEqual([]);
    expect(mocks.sqliteAll).not.toHaveBeenCalled();
    expect(mocks.sqliteRun).not.toHaveBeenCalled();
  });

  it('有在途流且持久化为 idle → 批量提升为 running', () => {
    mocks.getAnyInFlightStreamRequestForSession.mockImplementation(
      (input: { sessionId: string }) =>
        input.sessionId === 'sess-live' ? { clientRequestId: 'req-1' } : undefined,
    );

    const result = reconcileSessionStateStatusBatch({
      nowMs: NOW_MS,
      sessions: [
        { sessionId: 'sess-live', stateStatus: 'idle' },
        { sessionId: 'sess-idle', stateStatus: 'idle' },
      ],
      userId: USER_ID,
    });

    expect(updatedSessionsFor('running')).toEqual(['sess-live']);
    expect(result.changedSessionIds).toEqual(['sess-live']);
    expect(result.resetSessionIds).toEqual([]);
  });

  it('有新鲜心跳 + 待办 → 优先判 paused', () => {
    fakeDb.threadsBySession.set('sess-live', NOW_MS - 1_000);
    fakeDb.pendingQuestionSessions.add('sess-live');

    const result = reconcileSessionStateStatusBatch({
      nowMs: NOW_MS,
      sessions: [{ sessionId: 'sess-live', stateStatus: 'running' }],
      userId: USER_ID,
    });

    expect(updatedSessionsFor('paused')).toEqual(['sess-live']);
    expect(result.changedSessionIds).toEqual(['sess-live']);
  });

  it('有活跃信号且持久化已是 running → 不产生写事务', () => {
    fakeDb.threadsBySession.set('sess-live', NOW_MS - 1_000);

    const result = reconcileSessionStateStatusBatch({
      nowMs: NOW_MS,
      sessions: [{ sessionId: 'sess-live', stateStatus: 'running' }],
      userId: USER_ID,
    });

    expect(updateCalls()).toEqual([]);
    expect(deleteCalls()).toEqual([]);
    expect(result.changedSessionIds).toEqual([]);
  });

  it('无活跃信号但有 pending 权限请求 → 判 paused 并清理残留线程行', () => {
    fakeDb.pendingPermissionSessions.add('sess-paused');
    fakeDb.threadsBySession.set('sess-paused', NOW_MS - 60_000);

    const result = reconcileSessionStateStatusBatch({
      nowMs: NOW_MS,
      sessions: [{ sessionId: 'sess-paused', stateStatus: 'idle' }],
      userId: USER_ID,
    });

    expect(updatedSessionsFor('paused')).toEqual(['sess-paused']);
    expect(deleteCalls()).toHaveLength(1);
    expect(deleteCalls()[0]?.params).toEqual([USER_ID, 'sess-paused']);
    expect(result.changedSessionIds).toEqual(['sess-paused']);
  });

  it('无活跃信号 + pending + 持久化已 paused → 只清残留线程行，不写 sessions', () => {
    fakeDb.pendingPermissionSessions.add('sess-paused');
    fakeDb.threadsBySession.set('sess-paused', NOW_MS - 60_000);

    const result = reconcileSessionStateStatusBatch({
      nowMs: NOW_MS,
      sessions: [{ sessionId: 'sess-paused', stateStatus: 'paused' }],
      userId: USER_ID,
    });

    expect(updateCalls()).toEqual([]);
    expect(deleteCalls()).toHaveLength(1);
    expect(result.changedSessionIds).toEqual([]);
  });

  it('无活跃信号 + 无待办 + 已 idle → 完全不写（常态路径）', () => {
    const result = reconcileSessionStateStatusBatch({
      nowMs: NOW_MS,
      sessions: [
        { sessionId: 'sess-a', stateStatus: 'idle' },
        { sessionId: 'sess-b', stateStatus: 'idle' },
      ],
      userId: USER_ID,
    });

    expect(updateCalls()).toEqual([]);
    expect(deleteCalls()).toEqual([]);
    expect(result.changedSessionIds).toEqual([]);
    expect(result.resetSessionIds).toEqual([]);
  });

  it('无活跃信号 + 无待办 + 持久态非 idle → 重置为 idle 并回报 resetSessionIds', () => {
    fakeDb.threadsBySession.set('sess-stale', NOW_MS - 60_000);

    const result = reconcileSessionStateStatusBatch({
      nowMs: NOW_MS,
      sessions: [{ sessionId: 'sess-stale', stateStatus: 'running' }],
      userId: USER_ID,
    });

    expect(updatedSessionsFor('idle')).toEqual(['sess-stale']);
    expect(deleteCalls()).toHaveLength(1);
    expect(result.resetSessionIds).toEqual(['sess-stale']);
    expect(result.changedSessionIds).toEqual(['sess-stale']);
  });

  it('心跳已过期（超过 stale 阈值）视为无活跃信号', () => {
    fakeDb.threadsBySession.set('sess-stale', NOW_MS - SESSION_RUNTIME_THREAD_STALE_AFTER_MS - 1);

    const result = reconcileSessionStateStatusBatch({
      nowMs: NOW_MS,
      sessions: [{ sessionId: 'sess-stale', stateStatus: 'running' }],
      userId: USER_ID,
    });

    expect(updatedSessionsFor('idle')).toEqual(['sess-stale']);
    expect(result.resetSessionIds).toEqual(['sess-stale']);
  });

  it('按目标状态分组，同一状态只发一条 UPDATE', () => {
    mocks.getAnyInFlightStreamRequestForSession.mockImplementation(
      (input: { sessionId: string }) =>
        input.sessionId.startsWith('live') ? { clientRequestId: 'req' } : undefined,
    );
    fakeDb.pendingPermissionSessions.add('live-pending');
    fakeDb.pendingPermissionSessions.add('idle-pending');
    fakeDb.threadsBySession.set('stale-running', NOW_MS - 60_000);

    const result = reconcileSessionStateStatusBatch({
      nowMs: NOW_MS,
      sessions: [
        { sessionId: 'live-plain', stateStatus: 'idle' },
        { sessionId: 'live-pending', stateStatus: 'running' },
        { sessionId: 'idle-pending', stateStatus: 'idle' },
        { sessionId: 'stale-running', stateStatus: 'running' },
      ],
      userId: USER_ID,
    });

    // running / paused / idle 各一条，正好 3 条写事务（原实现会是 3 条 + N 次探测）。
    expect(updateCalls()).toHaveLength(3);
    expect(updatedSessionsFor('running')).toEqual(['live-plain']);
    expect(updatedSessionsFor('paused')).toEqual(['live-pending', 'idle-pending']);
    expect(updatedSessionsFor('idle')).toEqual(['stale-running']);
    expect(result.changedSessionIds).toHaveLength(4);
    expect(result.resetSessionIds).toEqual(['stale-running']);
  });

  it('不逐会话回落到单会话版的两个 helper（防 N+1 回潮）', () => {
    fakeDb.threadsBySession.set('sess-a', NOW_MS - 1_000);
    fakeDb.pendingPermissionSessions.add('sess-b');

    reconcileSessionStateStatusBatch({
      nowMs: NOW_MS,
      sessions: [
        { sessionId: 'sess-a', stateStatus: 'running' },
        { sessionId: 'sess-b', stateStatus: 'idle' },
      ],
      userId: USER_ID,
    });

    expect(mocks.hasFreshSessionRuntimeThread).not.toHaveBeenCalled();
    expect(mocks.clearSessionRuntimeThreadIfPresent).not.toHaveBeenCalled();
  });
});
