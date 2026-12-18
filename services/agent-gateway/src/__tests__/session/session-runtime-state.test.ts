/**
 * 回归（会话状态不变量）：当会话存在活跃信号（在途流或新鲜运行时心跳）时，
 * reconcileSessionStateStatus 绝不能再返回持久化的过期 idle。
 * 这里用 vi.mock 隔离 DB / 在途流注册表 / 运行时心跳存储，保持测试无副作用。
 */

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

vi.mock('../../session/session-runtime-thread-store.js', () => ({
  clearSessionRuntimeThreadIfPresent: mocks.clearSessionRuntimeThreadIfPresent,
  hasFreshSessionRuntimeThread: mocks.hasFreshSessionRuntimeThread,
  // 批量对账的 collectRuntimeThreadPresence 会读这个阈值算「新鲜」边界。
  SESSION_RUNTIME_THREAD_STALE_AFTER_MS: 45_000,
}));

import {
  reconcileSessionStateStatus,
  reconcileSessionStateStatusBatch,
} from '../../session/session-runtime-state.js';

const SESSION_ID = 'sess-runtime-state-1';
const USER_ID = 'u-runtime-state-1';

interface FakeState {
  pendingPermissions: number;
  pendingQuestions: number;
  persistStatus: string | null;
  /** 是否仍在「刚派发」的宽限期内（决定 `isRecentlyDispatchedSession` 的结果）。 */
  recentlyDispatched: boolean;
  /** 是否存在超时的僵尸 `deciding` 行（决定前置存在性探测的结果）。 */
  staleDeciding: boolean;
}

const stateWrites: Array<{ sessionId: string; status: string; userId: string }> = [];

let state: FakeState;

function sqliteGetImpl(sql: string): unknown {
  // 守卫式存在性探测（`releaseStaleDecidingRecords` 的前置 SELECT）。必须先于下面
  // 按表名匹配的分支判断 —— 探测语句同样带表名。
  if (/^\s*SELECT\s+1\s+AS\s+id/i.test(sql)) {
    return state.staleDeciding ? { id: 'stale-1' } : undefined;
  }

  // 派发宽限期探测（`isRecentlyDispatchedSession`）。必须早于下面的 `FROM sessions`
  // 分支，否则会被当成一次 state_status 读取。
  if (/updated_at\s*>\s*datetime\('now',\s*\?\)/i.test(sql)) {
    return state.recentlyDispatched ? { id: SESSION_ID } : undefined;
  }

  if (/FROM\s+sessions/i.test(sql)) {
    return state.persistStatus === null ? undefined : { state_status: state.persistStatus };
  }

  if (/permission_requests/i.test(sql)) {
    return { count: state.pendingPermissions };
  }

  if (/question_requests/i.test(sql)) {
    return { count: state.pendingQuestions };
  }

  return undefined;
}

/** 回收僵尸 deciding 的 UPDATE —— 守卫生效时应为 0 条。 */
function staleReleaseUpdates(): unknown[][] {
  return mocks.sqliteRun.mock.calls.filter((call) => {
    const sql = String(call[0]);
    return /^UPDATE\s+(permission_requests|question_requests)/i.test(sql);
  });
}

function sqliteRunImpl(sql: string, params: unknown[] = []): void {
  const placeholderMatch = /UPDATE\s+sessions\s+SET\s+state_status\s*=\s*\?/i.exec(sql);
  if (placeholderMatch) {
    state.persistStatus = String(params[0]);
    stateWrites.push({
      sessionId: String(params[1]),
      status: String(params[0]),
      userId: String(params[2]),
    });
    return;
  }

  const inlineMatch = /UPDATE\s+sessions\s+SET\s+state_status\s*=\s*'([^']+)'/i.exec(sql);
  if (inlineMatch) {
    const status = inlineMatch[1] ?? '';
    state.persistStatus = status;
    stateWrites.push({
      sessionId: String(params[0]),
      status,
      userId: String(params[1]),
    });
  }
}

function seed(input: {
  pendingPermissions?: number;
  pendingQuestions?: number;
  persistStatus: string | null;
  recentlyDispatched?: boolean;
  staleDeciding?: boolean;
  streamInFlight: boolean;
  threadFresh: boolean;
}): void {
  state = {
    pendingPermissions: input.pendingPermissions ?? 0,
    pendingQuestions: input.pendingQuestions ?? 0,
    persistStatus: input.persistStatus,
    recentlyDispatched: input.recentlyDispatched ?? false,
    staleDeciding: input.staleDeciding ?? false,
  };
  stateWrites.length = 0;
  mocks.getAnyInFlightStreamRequestForSession.mockReturnValue(
    input.streamInFlight ? { clientRequestId: 'req-live' } : undefined,
  );
  mocks.hasFreshSessionRuntimeThread.mockReturnValue(input.threadFresh);
}

beforeEach(() => {
  mocks.clearSessionRuntimeThreadIfPresent.mockReset();
  mocks.getAnyInFlightStreamRequestForSession.mockReset();
  mocks.hasFreshSessionRuntimeThread.mockReset();
  mocks.sqliteAll.mockReset();
  mocks.sqliteAll.mockImplementation(() => []);
  mocks.sqliteGet.mockReset();
  mocks.sqliteRun.mockReset();
  mocks.sqliteGet.mockImplementation((sql: string) => sqliteGetImpl(sql));
  mocks.sqliteRun.mockImplementation((sql: string, params: unknown[] = []) =>
    sqliteRunImpl(sql, params),
  );
});

describe('reconcileSessionStateStatus 活跃信号不变量', () => {
  it('存在新鲜运行时心跳且持久化为 idle 时，应返回 running 并回写数据库', () => {
    seed({ persistStatus: 'idle', streamInFlight: false, threadFresh: true });

    const result = reconcileSessionStateStatus({ sessionId: SESSION_ID, userId: USER_ID });

    expect(result.previousStatus).toBe('idle');
    expect(result.status).toBe('running');
    expect(result.wasReset).toBe(false);
    expect(result.sessionContext?.status).toBe('busy');
    expect(state.persistStatus).toBe('running');
    expect(stateWrites).toEqual([{ sessionId: SESSION_ID, status: 'running', userId: USER_ID }]);
  });

  it('存在在途流且有 pending 权限请求时，应返回 paused 并回写数据库', () => {
    seed({
      pendingPermissions: 1,
      persistStatus: 'idle',
      streamInFlight: true,
      threadFresh: false,
    });

    const result = reconcileSessionStateStatus({ sessionId: SESSION_ID, userId: USER_ID });

    expect(result.previousStatus).toBe('idle');
    expect(result.status).toBe('paused');
    expect(result.wasReset).toBe(false);
    expect(result.sessionContext?.status).toBe('paused');
    expect(state.persistStatus).toBe('paused');
    expect(stateWrites).toEqual([{ sessionId: SESSION_ID, status: 'paused', userId: USER_ID }]);
  });

  it('存在在途流且持久化已是 running 时，应保持 running 且无需回写', () => {
    seed({ persistStatus: 'running', streamInFlight: true, threadFresh: false });

    const result = reconcileSessionStateStatus({ sessionId: SESSION_ID, userId: USER_ID });

    expect(result.previousStatus).toBe('running');
    expect(result.status).toBe('running');
    expect(result.wasReset).toBe(false);
    expect(state.persistStatus).toBe('running');
    expect(stateWrites).toEqual([]);
  });

  it('无活跃信号且无待处理交互时，running 应回退为 idle 并标记 wasReset', () => {
    seed({ persistStatus: 'running', streamInFlight: false, threadFresh: false });

    const result = reconcileSessionStateStatus({ sessionId: SESSION_ID, userId: USER_ID });

    expect(result.previousStatus).toBe('running');
    expect(result.status).toBe('idle');
    expect(result.wasReset).toBe(true);
    expect(result.sessionContext?.status).toBe('idle');
    expect(state.persistStatus).toBe('idle');
    expect(stateWrites).toEqual([{ sessionId: SESSION_ID, status: 'idle', userId: USER_ID }]);
  });

  it('无活跃信号且持久态已是 idle 时保持静默（终态会话不该被反复改写）', () => {
    // idle 是终态：既不写库，也不能回报 wasReset（那会顺手把子任务标成失败）。
    seed({ persistStatus: 'idle', streamInFlight: false, threadFresh: false });

    const result = reconcileSessionStateStatus({ sessionId: SESSION_ID, userId: USER_ID });

    expect(result.status).toBe('idle');
    expect(result.wasReset).toBe(false);
    expect(result.sessionRowChanged).toBe(false);
    expect(stateWrites).toEqual([]);
  });

  it('无活跃信号但存在 pending 交互时，应保持 paused 分支行为', () => {
    seed({ pendingQuestions: 1, persistStatus: 'idle', streamInFlight: false, threadFresh: false });

    const result = reconcileSessionStateStatus({ sessionId: SESSION_ID, userId: USER_ID });

    expect(result.status).toBe('paused');
    expect(result.wasReset).toBe(false);
    expect(state.persistStatus).toBe('paused');
    expect(stateWrites).toEqual([{ sessionId: SESSION_ID, status: 'paused', userId: USER_ID }]);
  });

  it('刚派发的 running 会话在宽限期内不得被判成异常残留', () => {
    // 现场回归：派发写入 running 后，后台起流被 setTimeout 推迟，此刻既无在途流
    // 也无心跳。宽限期把这种会话认作「执行体还没起来」，保持原状。
    seed({
      persistStatus: 'running',
      recentlyDispatched: true,
      streamInFlight: false,
      threadFresh: false,
    });

    const result = reconcileSessionStateStatus({ sessionId: SESSION_ID, userId: USER_ID });

    expect(result.status).toBe('running');
    expect(result.wasReset).toBe(false);
    expect(result.sessionRowChanged).toBe(false);
    expect(stateWrites).toEqual([]);
  });

  it('超出宽限期的 running 会话照旧重置（真僵尸不受宽限期保护）', () => {
    seed({
      persistStatus: 'running',
      recentlyDispatched: false,
      streamInFlight: false,
      threadFresh: false,
    });

    const result = reconcileSessionStateStatus({ sessionId: SESSION_ID, userId: USER_ID });

    expect(result.wasReset).toBe(true);
    expect(state.persistStatus).toBe('idle');
  });

  it('宽限期只保护 running：paused 且无待办交互应立即重置为 idle', () => {
    seed({
      persistStatus: 'paused',
      recentlyDispatched: true,
      streamInFlight: false,
      threadFresh: false,
    });

    const result = reconcileSessionStateStatus({ sessionId: SESSION_ID, userId: USER_ID });

    expect(result.wasReset).toBe(true);
    expect(result.status).toBe('idle');
    expect(state.persistStatus).toBe('idle');
  });
});

/**
 * 批量版是 `/sessions` 列表的实际入口（也就是本次事故的现场），宽限期必须同口径生效。
 */
describe('reconcileSessionStateStatusBatch 的派发宽限期', () => {
  const FRESH_ID = 'sess-fresh-dispatch';
  const STALE_ID = 'sess-stale-zombie';

  function seedBatch(input: { freshSessionIds: readonly string[]; persistStatus: string }): void {
    seed({ persistStatus: input.persistStatus, streamInFlight: false, threadFresh: false });
    mocks.sqliteAll.mockImplementation((sql: string) => {
      if (/FROM\s+session_runtime_threads/i.test(sql)) {
        return [];
      }
      if (/FROM\s+(permission_requests|question_requests)/i.test(sql)) {
        return [];
      }
      if (/updated_at\s*>\s*datetime\('now',\s*\?\)/i.test(sql)) {
        return input.freshSessionIds.map((id) => ({ id }));
      }
      return [];
    });
  }

  it('宽限期内的 running 会话不得进入 resetSessionIds', () => {
    seedBatch({ freshSessionIds: [FRESH_ID], persistStatus: 'running' });

    const result = reconcileSessionStateStatusBatch({
      sessions: [{ sessionId: FRESH_ID, stateStatus: 'running' }],
      userId: USER_ID,
    });

    expect(result.resetSessionIds).toEqual([]);
    expect(result.changedSessionIds).toEqual([]);
  });

  it('超出宽限期的 running 会话照旧进入 resetSessionIds', () => {
    seedBatch({ freshSessionIds: [], persistStatus: 'running' });

    const result = reconcileSessionStateStatusBatch({
      sessions: [{ sessionId: STALE_ID, stateStatus: 'running' }],
      userId: USER_ID,
    });

    expect(result.resetSessionIds).toEqual([STALE_ID]);
    expect(result.changedSessionIds).toEqual([STALE_ID]);
  });

  it('同批混合：只放行宽限期内的那个，另一个照旧重置', () => {
    seedBatch({ freshSessionIds: [FRESH_ID], persistStatus: 'running' });

    const result = reconcileSessionStateStatusBatch({
      sessions: [
        { sessionId: FRESH_ID, stateStatus: 'running' },
        { sessionId: STALE_ID, stateStatus: 'running' },
      ],
      userId: USER_ID,
    });

    expect(result.resetSessionIds).toEqual([STALE_ID]);
    expect(result.changedSessionIds).toEqual([STALE_ID]);
  });

  it('宽限期只保护 running：paused 且无待办交互仍立即进入 resetSessionIds', () => {
    seedBatch({ freshSessionIds: [FRESH_ID], persistStatus: 'paused' });

    const result = reconcileSessionStateStatusBatch({
      sessions: [{ sessionId: FRESH_ID, stateStatus: 'paused' }],
      userId: USER_ID,
    });

    expect(result.resetSessionIds).toEqual([FRESH_ID]);
    expect(result.changedSessionIds).toEqual([FRESH_ID]);
  });
});

/**
 * 写锁防护不变量：`/status`（3s）与 `/recovery`（1s）会以秒级频率走进本文件。
 * 回收僵尸 `deciding` 的 UPDATE 在「无僵尸」时命中 0 行，而 SQLite 的 UPDATE 即使
 * 影响 0 行也要开写事务抢 WAL 写锁——网关是 bun 单进程 + 同步 `bun:sqlite` +
 * `busy_timeout=5000`，撞锁期间整个事件循环连同所有在途请求一起冻结，最长 5s。
 *
 * 这正是「工具权限申请期间 `/status` 偶发挂起」的成因，故必须有断言钉住。
 */
describe('reconcileSessionStateStatus 的写锁防护', () => {
  it('无僵尸 deciding 时只读不写，不发出任何回收 UPDATE', () => {
    seed({
      pendingPermissions: 1,
      persistStatus: 'paused',
      staleDeciding: false,
      streamInFlight: false,
      threadFresh: false,
    });

    reconcileSessionStateStatus({ sessionId: SESSION_ID, userId: USER_ID });

    expect(staleReleaseUpdates()).toEqual([]);
  });

  it('存在僵尸 deciding 时照常回收两张表', () => {
    seed({
      pendingPermissions: 1,
      persistStatus: 'paused',
      staleDeciding: true,
      streamInFlight: false,
      threadFresh: false,
    });

    reconcileSessionStateStatus({ sessionId: SESSION_ID, userId: USER_ID });

    const updatedTables = staleReleaseUpdates().map((call) => String(call[0]));
    expect(updatedTables).toHaveLength(2);
    expect(updatedTables[0]).toMatch(/UPDATE\s+permission_requests/i);
    expect(updatedTables[1]).toMatch(/UPDATE\s+question_requests/i);
  });

  it('回收 UPDATE 仍以 status=deciding 且超时的僵尸行为条件，不放宽口径', () => {
    seed({
      persistStatus: 'idle',
      staleDeciding: true,
      streamInFlight: false,
      threadFresh: false,
    });

    reconcileSessionStateStatus({ sessionId: SESSION_ID, userId: USER_ID });

    for (const call of staleReleaseUpdates()) {
      const sql = String(call[0]);
      expect(sql).toMatch(/status\s*=\s*'deciding'/i);
      expect(sql).toMatch(/updated_at\s*<\s*datetime\('now',\s*'-10 minutes'\)/i);
      expect(sql).toMatch(/SET\s+status\s*=\s*'pending'/i);
    }
  });
});
