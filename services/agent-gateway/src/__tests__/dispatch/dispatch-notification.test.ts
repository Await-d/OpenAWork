import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { connectDb, migrate, sqliteAll, sqliteGet, sqliteRun } from '../../infra/db.js';
import { settleDispatchAttempt, type DispatchJob } from '../../dispatch/dispatch-queue.js';
import { notifyDispatchSettled } from '../../dispatch/dispatch-notification.js';
import { countPendingActionableNotifications } from '../../session/notification-store.js';
import { deleteSessionTree } from '../../session/session-tree-delete.js';

/**
 * 派工完成通知的契约。
 *
 * 三条不变量，任一条破掉都会造成用户可感知的缺陷：
 *
 * 1. **必须落在 `informational`**。若误判成 `actionable`，`pendingActionableCount`
 *    会把它算进铃铛红点，而 `reconcileActionableNotifications` 没有对应的
 *    `permission_requests` / `question_requests` 行可供对账，红点会一直亮到 TTL。
 * 2. **一个批次只播报一次**。5 项派工会结算 5 次；逐次播报等于刷屏。
 * 3. **文案要区分终态**。把全部失败说成「已完成」比不通知更糟。
 */
const owner = 'u-dispatch-notify';
const sessionId = 's-dispatch-notify';

beforeAll(async () => {
  await connectDb();
  await migrate();
  sqliteRun("INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    owner,
    `${owner}@example.test`,
  ]);
});

beforeEach(() => {
  sqliteRun('DELETE FROM notifications WHERE user_id = ?', [owner]);
  sqliteRun('DELETE FROM dispatches WHERE owner_user_id = ?', [owner]);
  sqliteRun('DELETE FROM sessions WHERE id = ?', [sessionId]);
  sqliteRun(
    "INSERT INTO sessions (id, user_id, title, metadata_json, created_at, updated_at) VALUES (?, ?, '会话', '{}', 1, 1)",
    [sessionId, owner],
  );
});

afterAll(() => {
  sqliteRun('DELETE FROM notifications WHERE user_id = ?', [owner]);
  sqliteRun('DELETE FROM dispatches WHERE owner_user_id = ?', [owner]);
  sqliteRun('DELETE FROM sessions WHERE id = ?', [sessionId]);
});

/** 造一条已确认的派工，带 `attemptCount` 个 queued attempt。返回 attempt id 列表。 */
function seedDispatch(attemptCount: number, originSessionId: string | null): string[] {
  const id = randomUUID();
  sqliteRun(
    `INSERT INTO dispatches (id, owner_user_id, title, request, excerpt, provider_id, model_id,
    draft_json, origin_session_id, confirmed_at, created_at, updated_at)
    VALUES (?, ?, '会议纪要分析', '请求', '摘录', 'p', 'm', '[]', ?, 1, 1, 1)`,
    [id, owner, originSessionId],
  );
  const attemptIds: string[] = [];
  for (let i = 0; i < attemptCount; i += 1) {
    const itemId = randomUUID();
    const attemptId = randomUUID();
    sqliteRun(
      `INSERT INTO dispatch_items (id, dispatch_id, ordinal, title, objective, acceptance, role)
      VALUES (?, ?, ?, ?, 'o', 'a', 'summarize')`,
      [itemId, id, i, `事项${i + 1}`],
    );
    sqliteRun(
      `INSERT INTO dispatch_attempts (id, item_id, thread_id, number, kind, status, created_at)
      VALUES (?, ?, ?, 1, 'initial', 'queued', 1)`,
      [attemptId, itemId, randomUUID()],
    );
    attemptIds.push(attemptId);
  }
  return attemptIds;
}

/** 把 attempt 置 running（模拟被调度器认领），构造一个可结算的 job。 */
function runningJob(attemptId: string): DispatchJob {
  sqliteRun("UPDATE dispatch_attempts SET status = 'running' WHERE id = ?", [attemptId]);
  const row = sqliteGet<DispatchJob>(
    `SELECT a.id, a.item_id AS itemId, a.thread_id AS threadId, a.kind, a.question,
    d.id AS dispatchId, d.owner_user_id AS owner, d.provider_id AS providerId,
    d.model_id AS modelId, d.request, d.excerpt,
    i.title, i.role, i.objective, i.acceptance
    FROM dispatch_attempts a JOIN dispatch_items i ON i.id = a.item_id
    JOIN dispatches d ON d.id = i.dispatch_id WHERE a.id = ?`,
    [attemptId],
  );
  if (!row) throw new Error('fixture 构造失败');
  return row;
}

function readNotifications() {
  return sqliteAll<{ kind: string; title: string; body: string; session_id: string | null }>(
    'SELECT kind, title, body, session_id FROM notifications WHERE user_id = ? ORDER BY rowid',
    [owner],
  );
}

describe('notifyDispatchSettled', () => {
  it('落 informational，且不计入待处理红点', () => {
    const attemptId = seedDispatch(1, sessionId)[0] as string;
    settleDispatchAttempt(runningJob(attemptId), { result: '结果' });
    notifyDispatchSettled(owner, readDispatchId(attemptId));

    const rows = readNotifications();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.kind).toBe('informational');
    // 这是关键断言：派工绝不能让铃铛亮起来。
    expect(countPendingActionableNotifications(owner)).toBe(0);
  });

  it('带上来源会话，便于从通知跳回时间线', () => {
    const attemptId = seedDispatch(1, sessionId)[0] as string;
    settleDispatchAttempt(runningJob(attemptId), { result: '结果' });
    notifyDispatchSettled(owner, readDispatchId(attemptId));
    expect(readNotifications()[0]?.session_id).toBe(sessionId);
  });

  it('从独立页面发起的派工（无来源会话）也能播报', () => {
    const attemptId = seedDispatch(1, null)[0] as string;
    settleDispatchAttempt(runningJob(attemptId), { result: '结果' });
    notifyDispatchSettled(owner, readDispatchId(attemptId));
    const rows = readNotifications();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.session_id).toBeNull();
  });

  it('全部成功时给出 N/N 且不列失败项', () => {
    const attemptId = seedDispatch(1, sessionId)[0] as string;
    settleDispatchAttempt(runningJob(attemptId), { result: '结果' });
    notifyDispatchSettled(owner, readDispatchId(attemptId));
    const row = readNotifications()[0];
    expect(row?.title).toBe('派工已完成：会议纪要分析');
    expect(row?.body).toBe('1/1 个事项成功，结果可在派工页查看。');
  });

  it('全部失败时标题不说「已完成」，正文点名失败事项', () => {
    const attemptId = seedDispatch(1, sessionId)[0] as string;
    settleDispatchAttempt(runningJob(attemptId), { error: 'generation-failed' });
    notifyDispatchSettled(owner, readDispatchId(attemptId));
    const row = readNotifications()[0];
    expect(row?.title).toBe('派工失败：会议纪要分析');
    expect(row?.body).toContain('未成功：事项1');
  });

  it('部分完成时标题为「部分完成」', () => {
    const [first, second] = seedDispatch(2, sessionId) as [string, string];
    settleDispatchAttempt(runningJob(first), { result: '结果' });
    settleDispatchAttempt(runningJob(second), { error: 'generation-failed' });
    notifyDispatchSettled(owner, readDispatchId(first));
    const row = readNotifications()[0];
    expect(row?.title).toBe('派工部分完成：会议纪要分析');
    expect(row?.body).toContain('1/2 个事项成功');
  });

  it('重复播报只保留一条（dedupe），重试不刷屏', () => {
    const attemptId = seedDispatch(1, sessionId)[0] as string;
    const job = runningJob(attemptId);
    settleDispatchAttempt(job, { result: '结果' });
    const dispatchId = readDispatchId(attemptId);
    notifyDispatchSettled(owner, dispatchId);
    notifyDispatchSettled(owner, dispatchId);
    notifyDispatchSettled(owner, dispatchId);
    expect(readNotifications()).toHaveLength(1);
  });

  it('草稿不播报（未确认的派工不该说「已完成」）', () => {
    // 草稿必须 confirmed_at 为 NULL，且 draft_json 能被 dispatchPlan 解析
    // （getDispatch 在草稿分支会 readDraft）。
    const draftId = randomUUID();
    sqliteRun(
      `INSERT INTO dispatches (id, owner_user_id, title, request, excerpt, provider_id, model_id,
      draft_json, origin_session_id, confirmed_at, created_at, updated_at)
      VALUES (?, ?, '草稿', '请求', '摘录', 'p', 'm', ?, ?, NULL, 1, 1)`,
      [
        draftId,
        owner,
        JSON.stringify([{ title: 't', objective: 'o', acceptance: 'a', role: 'summarize' }]),
        sessionId,
      ],
    );
    notifyDispatchSettled(owner, draftId);
    expect(readNotifications()).toHaveLength(0);
  });

  it('会话删除后仍可播报（来源会话已不存在，回落到无锚点）', () => {
    const attemptId = seedDispatch(1, sessionId)[0] as string;
    const dispatchId = readDispatchId(attemptId);
    // 删会话会把派工置 cancelled，但记录本身保留（origin_session_id 无外键）。
    deleteSessionTree({ sessions: [{ id: sessionId, taskGraphProjectRoot: null }], userId: owner });
    notifyDispatchSettled(owner, dispatchId);
    const rows = readNotifications();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.title).toBe('派工已取消：会议纪要分析');
  });
});

describe('settleDispatchAttempt 的终态边沿', () => {
  it('还有排队项时返回 false —— 不播报中间态', () => {
    const [first, second] = seedDispatch(2, sessionId) as [string, string];
    expect(settleDispatchAttempt(runningJob(first), { result: '结果' })).toBe(false);
    expect(settleDispatchAttempt(runningJob(second), { result: '结果' })).toBe(true);
  });

  it('单项派工结算即终态', () => {
    const attemptId = seedDispatch(1, sessionId)[0] as string;
    expect(settleDispatchAttempt(runningJob(attemptId), { result: '结果' })).toBe(true);
  });
});

function readDispatchId(attemptId: string): string {
  const row = sqliteGet<{ dispatchId: string }>(
    `SELECT i.dispatch_id AS dispatchId FROM dispatch_attempts a
    JOIN dispatch_items i ON i.id = a.item_id WHERE a.id = ?`,
    [attemptId],
  );
  if (!row) throw new Error('fixture 缺少 dispatch');
  return row.dispatchId;
}
