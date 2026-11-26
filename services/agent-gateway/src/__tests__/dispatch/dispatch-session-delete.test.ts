import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectDb, migrate, sqliteGet, sqliteRun } from '../../infra/db.js';
import { cancelDispatchesForSessions } from '../../dispatch/dispatch-store.js';
import { dispatchScheduler } from '../../dispatch/dispatch-scheduler.js';
import { deleteSessionTree } from '../../session/session-tree-delete.js';

/**
 * 会话删除必须收口该会话发起的派工。
 *
 * ## 为什么需要这组测试
 *
 * `dispatches.origin_session_id` 是**普通 TEXT 列、没有外键**（见
 * `infra/dispatch-migration.ts`），所以删会话不会级联删派工。不加收口时，
 * 用户删掉会话、卡片随之消失，但：
 *
 * 1. `queued` 的 attempt 仍会被 `claimDispatchJob` 认领 → 内容照样送上游计价；
 * 2. `running` 的 attempt 已发出的 fetch 不会被中断 → token 继续烧。
 *
 * 这是「界面已删除、后台还在花钱」的静默浪费，只能靠测试锁住。
 *
 * ## 断言的边界
 *
 * 这里验证的是**数据库状态与中断调用**，不是真实上游 abort。真实 abort 行为
 * 已由 `verification/verify-dispatch-cancel-e2e.ts` 用真链路覆盖（结论：abort 确实
 * 关掉连接、取消后并发槽立即释放），两者互补。
 */
const owner = 'u-dispatch-delete';
const sessionId = 's-dispatch-delete';
const otherSessionId = 's-dispatch-delete-other';

beforeAll(async () => {
  await connectDb();
  await migrate();
  sqliteRun("INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    owner,
    `${owner}@example.test`,
  ]);
});

beforeEach(() => {
  sqliteRun('DELETE FROM dispatches WHERE owner_user_id = ?', [owner]);
  sqliteRun('DELETE FROM sessions WHERE id IN (?, ?)', [sessionId, otherSessionId]);
  sqliteRun(
    "INSERT INTO sessions (id, user_id, title, metadata_json, created_at, updated_at) VALUES (?, ?, '会话', '{}', 1, 1)",
    [sessionId, owner],
  );
  seedDispatch(sessionId);
});

afterAll(() => {
  sqliteRun('DELETE FROM dispatches WHERE owner_user_id = ?', [owner]);
  sqliteRun('DELETE FROM sessions WHERE id IN (?, ?)', [sessionId, otherSessionId]);
});

/** 造一条已确认、带单个 attempt 的派工；返回 attempt id。 */
function seedDispatch(originSessionId: string, status: 'queued' | 'running' = 'queued'): string {
  const id = randomUUID();
  const itemId = randomUUID();
  const attemptId = randomUUID();
  sqliteRun(
    `INSERT INTO dispatches (id, owner_user_id, title, request, excerpt, provider_id, model_id,
    draft_json, origin_session_id, confirmed_at, created_at, updated_at)
    VALUES (?, ?, '标题', '请求', '摘录', 'p', 'm', ?, ?, 1, 1, 1)`,
    [
      id,
      owner,
      JSON.stringify([{ title: 't', objective: 'o', acceptance: 'a', role: 'summarize' }]),
      originSessionId,
    ],
  );
  sqliteRun(
    `INSERT INTO dispatch_items (id, dispatch_id, ordinal, title, objective, acceptance, role)
    VALUES (?, ?, 0, 't', 'o', 'a', 'summarize')`,
    [itemId, id],
  );
  sqliteRun(
    `INSERT INTO dispatch_attempts (id, item_id, thread_id, number, kind, status, created_at)
    VALUES (?, ?, ?, 1, 'initial', ?, 1)`,
    [attemptId, itemId, randomUUID(), status],
  );
  return attemptId;
}

function statusOf(attemptId: string) {
  return sqliteGet<{ status: string; stop: number; finishedAt: number | null }>(
    'SELECT status, stop_requested AS stop, finished_at AS finishedAt FROM dispatch_attempts WHERE id = ?',
    [attemptId],
  );
}

describe('cancelDispatchesForSessions', () => {
  it('把 queued 置 cancelled 并返回空的中断列表（没有在途请求要打断）', () => {
    const attemptId = seedDispatch(sessionId, 'queued');
    const running = cancelDispatchesForSessions([sessionId]);
    expect(running).toEqual([]);
    expect(statusOf(attemptId)).toMatchObject({ status: 'cancelled', stop: 1 });
    expect(statusOf(attemptId)?.finishedAt).not.toBeNull();
  });

  it('running 置 cancelled，并把 attempt id 交给调用方去中断真实上游请求', () => {
    const attemptId = seedDispatch(sessionId, 'running');
    expect(cancelDispatchesForSessions([sessionId])).toEqual([attemptId]);
    expect(statusOf(attemptId)).toMatchObject({ status: 'cancelled', stop: 1 });
  });

  it('只收口该会话的派工，不碰别处仍在跑的', () => {
    const mine = seedDispatch(sessionId, 'running');
    const others = seedDispatch(otherSessionId, 'running');
    expect(cancelDispatchesForSessions([sessionId])).toEqual([mine]);
    expect(statusOf(others)).toMatchObject({ status: 'running', stop: 0 });
  });

  it('已终态的 attempt 不被改写', () => {
    const attemptId = seedDispatch(sessionId, 'queued');
    sqliteRun("UPDATE dispatch_attempts SET status = 'succeeded', result = '已完成' WHERE id = ?", [
      attemptId,
    ]);
    expect(cancelDispatchesForSessions([sessionId])).toEqual([]);
    const row = sqliteGet<{ status: string; result: string }>(
      'SELECT status, result FROM dispatch_attempts WHERE id = ?',
      [attemptId],
    );
    expect(row).toEqual({ status: 'succeeded', result: '已完成' });
  });

  it('空输入直接返回，不产生 SQL', () => {
    expect(cancelDispatchesForSessions([])).toEqual([]);
  });
});

describe('deleteSessionTree', () => {
  it('删会话后该派工不再可被认领（队列里没有活跃 attempt）', () => {
    const attemptId = seedDispatch(sessionId, 'queued');
    deleteSessionTree({ sessions: [{ id: sessionId, taskGraphProjectRoot: null }], userId: owner });
    expect(statusOf(attemptId)?.status).toBe('cancelled');
    expect(
      sqliteGet<{ n: number }>(
        "SELECT COUNT(*) AS n FROM dispatch_attempts WHERE status IN ('queued', 'running')",
      ),
    ).toEqual({ n: 0 });
  });

  it('在途派工被要求中断上游请求', () => {
    const attemptId = seedDispatch(sessionId, 'running');
    const cancel = vi.spyOn(dispatchScheduler, 'cancel').mockImplementation(() => undefined);
    deleteSessionTree({ sessions: [{ id: sessionId, taskGraphProjectRoot: null }], userId: owner });
    expect(cancel).toHaveBeenCalledWith(attemptId);
    cancel.mockRestore();
  });

  it('没有活跃派工时不会调用中断（避免无谓副作用）', () => {
    seedDispatch(sessionId, 'queued');
    const cancel = vi.spyOn(dispatchScheduler, 'cancel').mockImplementation(() => undefined);
    deleteSessionTree({ sessions: [{ id: sessionId, taskGraphProjectRoot: null }], userId: owner });
    expect(cancel).not.toHaveBeenCalled();
    cancel.mockRestore();
  });
});
