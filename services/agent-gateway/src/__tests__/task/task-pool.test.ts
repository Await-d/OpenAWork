import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as TaskPoolModule from '../../task/task-pool.js';

const dataDir = mkdtempSync(join(tmpdir(), 'openawork-task-pool-'));
const workspaceRoot = mkdtempSync(join(tmpdir(), 'openawork-task-pool-ws-'));

process.env['AI_API_BASE_URL'] = '';
process.env['AI_API_KEY'] = '';
process.env['AI_DEFAULT_MODEL'] = '';
process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'task-pool-test-secret-1234567890';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';
process.env['OPENAWORK_DATA_DIR'] = dataDir;
process.env['WORKSPACE_ACCESS_MODE'] = 'restricted';
process.env['WORKSPACE_ROOT'] = workspaceRoot;

const USER_ID = 'u-task-pool';
const OTHER_USER_ID = 'u-task-pool-other';
const SESSION_ID = 'sess-task-pool';
const OTHER_SESSION_ID = 'sess-task-pool-other';

let dbModule: typeof DbModule;
let taskPool: typeof TaskPoolModule;

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
  taskPool = await import('../../task/task-pool.js');
});

function seedUser(id: string): void {
  dbModule.sqliteRun("INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    id,
    `${id}@example.com`,
  ]);
}

function seedSession(id: string, userId: string, title = 'session'): void {
  dbModule.sqliteRun(
    "INSERT INTO sessions (id, user_id, title, metadata_json, state_status) VALUES (?, ?, ?, '{}', 'idle')",
    [id, userId, title],
  );
}

function insertHandoff(input: {
  id: string;
  userId?: string;
  state: string;
  paused?: number;
  payload?: Record<string, unknown>;
  secondsAgo: number;
}): void {
  dbModule.sqliteRun(
    `INSERT INTO handoff_records
       (id, user_id, from_session_id, from_role_layer, to_role_layer, to_session_id,
        payload_json, state, paused, updated_at)
     VALUES (?, ?, ?, 'pm2', 'executor', ?, ?, ?, ?, datetime('now', ?))`,
    [
      input.id,
      input.userId ?? USER_ID,
      SESSION_ID,
      SESSION_ID,
      JSON.stringify(input.payload ?? {}),
      input.state,
      input.paused ?? 0,
      `-${input.secondsAgo} seconds`,
    ],
  );
}

function insertDispatch(input: {
  id: string;
  userId?: string;
  title: string;
  updatedAtMs: number;
  confirmedAt?: number | null;
  attemptStatuses?: string[];
}): void {
  const owner = input.userId ?? USER_ID;
  dbModule.sqliteRun(
    `INSERT INTO dispatches
       (id, owner_user_id, title, request, excerpt, provider_id, model_id, draft_json,
        confirmed_at, created_at, updated_at)
     VALUES (?, ?, ?, 'req', 'excerpt', 'p', 'm', '[]', ?, ?, ?)`,
    [input.id, owner, input.title, input.confirmedAt ?? null, input.updatedAtMs, input.updatedAtMs],
  );
  (input.attemptStatuses ?? []).forEach((status, index) => {
    const itemId = `${input.id}-item-${index}`;
    dbModule.sqliteRun(
      `INSERT INTO dispatch_items (id, dispatch_id, ordinal, title, objective, acceptance, role)
       VALUES (?, ?, ?, 'item', 'obj', 'acc', 'review')`,
      [itemId, input.id, index],
    );
    dbModule.sqliteRun(
      `INSERT INTO dispatch_attempts
         (id, item_id, thread_id, number, kind, status, created_at)
       VALUES (?, ?, ?, 1, 'initial', ?, 0)`,
      [`${itemId}-attempt`, itemId, `${itemId}-thread`, status],
    );
  });
}

function insertSubagent(input: {
  id: string;
  userId?: string;
  status: string;
  description: string;
  secondsAgo: number;
  output?: string;
}): void {
  const owner = input.userId ?? USER_ID;
  seedSession(input.id, owner, 'child session');
  dbModule.sqliteRun(
    `INSERT INTO task_jobs (id, notification_id, recovery_json, status, output, updated_at)
     VALUES (?, ?, ?, ?, ?, datetime('now', ?))`,
    [
      input.id,
      `notif-${input.id}`,
      JSON.stringify({
        agent: 'codex',
        childSessionId: input.id,
        description: input.description,
        kind: 'subagent',
        parentSessionId: SESSION_ID,
      }),
      input.status,
      input.output ?? null,
      `-${input.secondsAgo} seconds`,
    ],
  );
}

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM task_jobs');
  dbModule.sqliteRun('DELETE FROM dispatch_attempts');
  dbModule.sqliteRun('DELETE FROM dispatch_items');
  dbModule.sqliteRun('DELETE FROM dispatches');
  dbModule.sqliteRun('DELETE FROM handoff_records');
  dbModule.sqliteRun('DELETE FROM sessions');
  dbModule.sqliteRun('DELETE FROM users');
  seedUser(USER_ID);
  seedUser(OTHER_USER_ID);
  seedSession(SESSION_ID, USER_ID);
  seedSession(OTHER_SESSION_ID, OTHER_USER_ID);
});

describe('task-pool status mapping', () => {
  it('handoff / dispatch / subagent 状态归一', () => {
    expect(taskPool.mapHandoffStatus('running', false)).toBe('running');
    expect(taskPool.mapHandoffStatus('pending', true)).toBe('blocked');
    expect(taskPool.mapHandoffStatus('completed', true)).toBe('completed');

    expect(taskPool.mapDispatchStatus('draft')).toBe('pending');
    expect(taskPool.mapDispatchStatus('queued')).toBe('pending');
    expect(taskPool.mapDispatchStatus('running')).toBe('running');
    expect(taskPool.mapDispatchStatus('partial')).toBe('running');
    expect(taskPool.mapDispatchStatus('succeeded')).toBe('completed');
    expect(taskPool.mapDispatchStatus('interrupted')).toBe('failed');
    expect(taskPool.mapDispatchStatus('cancelled')).toBe('cancelled');

    expect(taskPool.mapSubagentStatus('error')).toBe('failed');
    expect(taskPool.mapSubagentStatus('completed')).toBe('completed');
  });

  it('非法游标解码返回 null', () => {
    expect(taskPool.decodeTaskPoolCursor('not-base64!')).toBeNull();
    expect(taskPool.decodeTaskPoolCursor(Buffer.from('{}').toString('base64url'))).toBeNull();
  });
});

describe('listTaskPool', () => {
  it('合并三个来源、按更新时间和 kind/id 稳定排序，并只返回当前用户', () => {
    insertHandoff({
      id: 'handoff-1',
      payload: {
        dependencyHandoffIds: ['handoff-dep'],
        goal: '实现任务池',
        ownedPaths: ['services/agent-gateway/src/task'],
      },
      secondsAgo: 30,
      state: 'running',
    });
    insertDispatch({
      attemptStatuses: ['succeeded'],
      confirmedAt: 1,
      id: 'dispatch-1',
      title: '批处理',
      updatedAtMs: Date.now() - 20_000,
    });
    insertSubagent({
      description: '后台子代理',
      id: 'subagent-child-1',
      output: 'done',
      secondsAgo: 10,
      status: 'completed',
    });
    insertHandoff({
      id: 'handoff-other',
      secondsAgo: 1,
      state: 'pending',
      userId: OTHER_USER_ID,
    });

    const result = taskPool.listTaskPool({ limit: 10, userId: USER_ID });

    expect(result.items.map((item) => item.id)).toEqual([
      'subagent-child-1',
      'dispatch-1',
      'handoff-1',
    ]);
    expect(result.items[2]).toMatchObject({
      dependsOn: ['handoff-dep'],
      kind: 'handoff',
      ownedPaths: ['services/agent-gateway/src/task'],
      rawStatus: 'running',
      status: 'running',
      title: '实现任务池',
    });
    expect(result.items[1]).toMatchObject({
      kind: 'dispatch',
      rawStatus: 'succeeded',
      sessionId: null,
      status: 'completed',
    });
    expect(result.items[0]).toMatchObject({
      kind: 'subagent',
      parentSessionId: SESSION_ID,
      resultPreview: 'done',
      sessionId: 'subagent-child-1',
      status: 'completed',
    });
  });

  it('游标分页不重不漏', () => {
    insertHandoff({ id: 'h-1', secondsAgo: 40, state: 'pending' });
    insertHandoff({ id: 'h-2', secondsAgo: 30, state: 'running' });
    insertHandoff({ id: 'h-3', secondsAgo: 20, state: 'completed' });

    const first = taskPool.listTaskPool({ limit: 2, userId: USER_ID });
    expect(first.items).toHaveLength(2);
    expect(first.nextCursor).not.toBeNull();

    const cursor = taskPool.decodeTaskPoolCursor(first.nextCursor ?? '');
    expect(cursor).not.toBeNull();
    const second = taskPool.listTaskPool({
      cursor: cursor ?? undefined,
      limit: 2,
      userId: USER_ID,
    });

    expect([...first.items, ...second.items].map((item) => item.id)).toEqual(['h-3', 'h-2', 'h-1']);
    expect(second.nextCursor).toBeNull();
  });

  it('按 kind / status 过滤，并统计各来源数量', () => {
    insertHandoff({ id: 'h-blocked', paused: 1, secondsAgo: 30, state: 'pending' });
    insertDispatch({
      attemptStatuses: ['failed'],
      confirmedAt: 1,
      id: 'd-failed',
      title: '失败派工',
      updatedAtMs: Date.now() - 20_000,
    });
    insertSubagent({
      description: '子代理',
      id: 's-running',
      secondsAgo: 10,
      status: 'running',
    });

    expect(
      taskPool
        .listTaskPool({ kind: 'handoff', limit: 10, userId: USER_ID })
        .items.map((item) => item.id),
    ).toEqual(['h-blocked']);
    expect(
      taskPool
        .listTaskPool({ limit: 10, status: 'blocked', userId: USER_ID })
        .items.map((item) => item.id),
    ).toEqual(['h-blocked']);

    expect(taskPool.countTaskPoolSources(USER_ID)).toEqual({
      dispatch: 1,
      handoff: 1,
      subagent: 1,
    });
  });

  it('状态过滤分页不会因较新的非匹配记录而饿死较旧的匹配记录', () => {
    for (let index = 0; index < 10; index += 1) {
      insertHandoff({
        id: `h-running-${index}`,
        secondsAgo: 10 + index,
        state: 'running',
      });
    }
    insertHandoff({ id: 'h-pending-old', secondsAgo: 120, state: 'pending' });

    const result = taskPool.listTaskPool({ limit: 1, status: 'pending', userId: USER_ID });

    expect(result.items.map((item) => item.id)).toEqual(['h-pending-old']);
    expect(result.nextCursor).toBeNull();
  });

  it('派工单状态过滤在 SQL 侧与状态归一一致，且不会饿死较旧匹配项', () => {
    const now = Date.now();
    insertDispatch({
      confirmedAt: null,
      id: 'd-draft',
      title: '草稿',
      updatedAtMs: now - 80_000,
    });
    insertDispatch({
      attemptStatuses: ['queued'],
      confirmedAt: 1,
      id: 'd-queued',
      title: '排队',
      updatedAtMs: now - 70_000,
    });
    insertDispatch({
      attemptStatuses: ['running'],
      confirmedAt: 1,
      id: 'd-running',
      title: '运行中',
      updatedAtMs: now - 60_000,
    });
    insertDispatch({
      attemptStatuses: ['succeeded', 'failed'],
      confirmedAt: 1,
      id: 'd-partial',
      title: '部分成功',
      updatedAtMs: now - 50_000,
    });
    insertDispatch({
      attemptStatuses: ['succeeded'],
      confirmedAt: 1,
      id: 'd-succeeded',
      title: '成功',
      updatedAtMs: now - 40_000,
    });
    insertDispatch({
      attemptStatuses: ['interrupted'],
      confirmedAt: 1,
      id: 'd-interrupted',
      title: '中断',
      updatedAtMs: now - 30_000,
    });
    insertDispatch({
      attemptStatuses: ['cancelled'],
      confirmedAt: 1,
      id: 'd-cancelled',
      title: '取消',
      updatedAtMs: now - 20_000,
    });
    for (let index = 0; index < 10; index += 1) {
      insertDispatch({
        attemptStatuses: ['running'],
        confirmedAt: 1,
        id: `d-running-new-${index}`,
        title: `新运行 ${index}`,
        updatedAtMs: now - index * 1000,
      });
    }
    insertDispatch({
      attemptStatuses: ['failed'],
      confirmedAt: 1,
      id: 'd-failed-old',
      title: '旧失败',
      updatedAtMs: now - 200_000,
    });

    const idsFor = (status: TaskPoolModule.TaskPoolStatusBucket, limit = 100): string[] =>
      taskPool
        .listTaskPool({ kind: 'dispatch', limit, status, userId: USER_ID })
        .items.map((item) => item.id);

    expect(idsFor('pending')).toEqual(['d-queued', 'd-draft']);
    expect(idsFor('running')).toContain('d-running');
    expect(idsFor('running')).toContain('d-partial');
    expect(idsFor('completed')).toEqual(['d-succeeded']);
    expect(idsFor('failed')).toEqual(['d-interrupted', 'd-failed-old']);
    expect(idsFor('cancelled')).toEqual(['d-cancelled']);
    expect(idsFor('blocked')).toEqual([]);

    const starved = taskPool.listTaskPool({
      kind: 'dispatch',
      limit: 1,
      status: 'failed',
      userId: USER_ID,
    });
    expect(starved.items.map((item) => item.id)).toEqual(['d-interrupted']);
    expect(starved.nextCursor).not.toBeNull();

    const failedCursor = taskPool.decodeTaskPoolCursor(starved.nextCursor ?? '');
    const nextFailed = taskPool.listTaskPool({
      cursor: failedCursor ?? undefined,
      kind: 'dispatch',
      limit: 1,
      status: 'failed',
      userId: USER_ID,
    });
    expect(nextFailed.items.map((item) => item.id)).toEqual(['d-failed-old']);
    expect(nextFailed.nextCursor).toBeNull();
  });

  it('过滤后的满页 / 空页 nextCursor 准确', () => {
    for (let index = 0; index < 10; index += 1) {
      insertHandoff({
        id: `h-nonmatch-${index}`,
        secondsAgo: 5 + index,
        state: 'running',
      });
    }
    insertHandoff({ id: 'h-pending-1', secondsAgo: 50, state: 'pending' });
    insertHandoff({ id: 'h-pending-2', secondsAgo: 60, state: 'pending' });
    insertHandoff({ id: 'h-pending-3', secondsAgo: 70, state: 'pending' });

    const first = taskPool.listTaskPool({ limit: 2, status: 'pending', userId: USER_ID });
    expect(first.items.map((item) => item.id)).toEqual(['h-pending-1', 'h-pending-2']);
    expect(first.nextCursor).not.toBeNull();

    const next = taskPool.listTaskPool({
      cursor: taskPool.decodeTaskPoolCursor(first.nextCursor ?? '') ?? undefined,
      limit: 2,
      status: 'pending',
      userId: USER_ID,
    });
    expect(next.items.map((item) => item.id)).toEqual(['h-pending-3']);
    expect(next.nextCursor).toBeNull();

    const exact = taskPool.listTaskPool({ limit: 3, status: 'pending', userId: USER_ID });
    expect(exact.items).toHaveLength(3);
    expect(exact.nextCursor).toBeNull();

    const empty = taskPool.listTaskPool({ limit: 2, status: 'blocked', userId: USER_ID });
    expect(empty.items).toEqual([]);
    expect(empty.nextCursor).toBeNull();
  });

  it('子代理状态过滤与状态归一一致', () => {
    insertSubagent({
      description: '运行中',
      id: 's-run',
      secondsAgo: 10,
      status: 'running',
    });
    insertSubagent({
      description: '完成',
      id: 's-done',
      secondsAgo: 20,
      status: 'completed',
    });
    insertSubagent({
      description: '失败',
      id: 's-error',
      secondsAgo: 30,
      status: 'error',
    });
    insertSubagent({
      description: '取消',
      id: 's-cancel',
      secondsAgo: 40,
      status: 'cancelled',
    });
    insertSubagent({
      description: '待处理',
      id: 's-pending',
      secondsAgo: 50,
      status: 'queued',
    });

    const idsFor = (status: TaskPoolModule.TaskPoolStatusBucket): string[] =>
      taskPool
        .listTaskPool({ kind: 'subagent', limit: 10, status, userId: USER_ID })
        .items.map((item) => item.id);

    expect(idsFor('running')).toEqual(['s-run']);
    expect(idsFor('completed')).toEqual(['s-done']);
    expect(idsFor('failed')).toEqual(['s-error']);
    expect(idsFor('cancelled')).toEqual(['s-cancel']);
    expect(idsFor('pending')).toEqual(['s-pending']);
    expect(idsFor('blocked')).toEqual([]);
  });
});
