import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentTaskManagerImpl } from '@openAwork/agent-core';
import type * as DbModule from '../../infra/db.js';
import type * as TaskJobModule from '../../task/task-job.js';
import type * as TaskJobRecoveryModule from '../../task/task-job-recovery.js';

interface ContinueSessionInput {
  clientRequestId?: string;
  sessionId?: string;
  userId?: string;
}

const mocks = vi.hoisted(() => ({
  continueSessionFromHistory: vi.fn(async (_input: ContinueSessionInput) => ({ statusCode: 200 })),
  getAnyInFlightStreamRequestForSession: vi.fn(
    () => undefined as undefined | { clientRequestId: string },
  ),
  reconcileResumedTaskChildSession: vi.fn(async () => undefined),
  stopInFlightStreamRequest: vi.fn(async () => true),
}));

vi.mock('../../routes/stream-runtime.js', () => ({
  continueSessionFromHistory: mocks.continueSessionFromHistory,
}));

vi.mock('../../routes/stream-cancellation.js', () => ({
  getAnyInFlightStreamRequestForSession: mocks.getAnyInFlightStreamRequestForSession,
  stopInFlightStreamRequest: mocks.stopInFlightStreamRequest,
}));

// 续跑的结算走 `tool-sandbox` 的动态 import；这里拦掉整条沙箱依赖链，
// 只断言「结算被以正确口径调用」——那是本改动的契约面。
vi.mock('../../tools/tool-sandbox.js', () => ({
  reconcileResumedTaskChildSession: mocks.reconcileResumedTaskChildSession,
}));

process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'task-job-recovery-resume-test-secret-1234567890';

let dbModule: typeof DbModule;
let taskJob: typeof TaskJobModule;
let recovery: typeof TaskJobRecoveryModule;

const USER_ID = 'u-task-job-resume';
const PARENT_SESSION_ID = 'sess-resume-parent';
const CHILD_SESSION_ID = 'sess-resume-child';
const CHILD_REQUEST_ID = 'child-request-1';
const NOTIFICATION_ID = `task-job:${CHILD_REQUEST_ID}`;
const TEST_ROOT = join(tmpdir(), `openawork-task-job-resume-${process.pid}`);
process.env['WORKSPACE_ROOT'] = TEST_ROOT;
process.env['OPENAWORK_DATA_DIR'] = join(TEST_ROOT, 'data');

function seedSessions(input: {
  childMetadata?: Record<string, unknown>;
  childStatus?: string;
}): void {
  dbModule.sqliteRun(
    `INSERT OR REPLACE INTO sessions (id, user_id, messages_json, state_status, metadata_json, title)
     VALUES (?, ?, '[]', 'idle', '{}', ?)`,
    [PARENT_SESSION_ID, USER_ID, PARENT_SESSION_ID],
  );
  dbModule.sqliteRun(
    `INSERT OR REPLACE INTO sessions (id, user_id, messages_json, state_status, metadata_json, title)
     VALUES (?, ?, '[]', ?, ?, ?)`,
    [
      CHILD_SESSION_ID,
      USER_ID,
      input.childStatus ?? 'running',
      JSON.stringify({
        parentSessionId: PARENT_SESSION_ID,
        createdByTool: 'task',
        taskChildRequestId: CHILD_REQUEST_ID,
        ...input.childMetadata,
      }),
      CHILD_SESSION_ID,
    ],
  );
}

/** 模拟「重启前已持久化、状态仍是 running」的一条子代理作业。 */
function seedRunningJob(): void {
  taskJob.start({
    id: CHILD_SESSION_ID,
    title: '重启续跑',
    recovery: {
      kind: 'subagent',
      parentSessionId: PARENT_SESSION_ID,
      childSessionId: CHILD_SESSION_ID,
      agent: 'explore',
      description: '重启续跑',
      childClientRequestId: CHILD_REQUEST_ID,
    },
    notificationId: NOTIFICATION_ID,
  });
  taskJob.background(CHILD_SESSION_ID);
  // 模拟进程重启：内存注册表清空，只剩持久化记录（status 仍是 running）。
  taskJob.resetTaskJobsForTests();
}

async function seedRunningTask(): Promise<string> {
  const { resolveTaskGraphProjectRoot } = await import('../../task/task-graph-root.js');
  const manager = new AgentTaskManagerImpl();
  const root = resolveTaskGraphProjectRoot(PARENT_SESSION_ID);
  const graph = await manager.loadOrCreate(root, PARENT_SESSION_ID);
  const task = manager.addTask(graph, {
    title: '重启续跑',
    status: 'running',
    blockedBy: [],
    priority: 'medium',
    sessionId: CHILD_SESSION_ID,
    tags: [],
  });
  await manager.save(graph);
  return task.id;
}

async function readTask(taskId: string) {
  const { resolveTaskGraphProjectRoot } = await import('../../task/task-graph-root.js');
  const manager = new AgentTaskManagerImpl();
  const graph = await manager.loadOrCreate(
    resolveTaskGraphProjectRoot(PARENT_SESSION_ID),
    PARENT_SESSION_ID,
  );
  return graph.tasks[taskId];
}

beforeAll(async () => {
  mkdirSync(TEST_ROOT, { recursive: true });
  writeFileSync(join(TEST_ROOT, 'pnpm-workspace.yaml'), 'packages: []\n');
  vi.resetModules();
  dbModule = await import('../../infra/db.js');
  taskJob = await import('../../task/task-job.js');
  recovery = await import('../../task/task-job-recovery.js');
  await dbModule.connectDb();
  await dbModule.migrate();
  dbModule.sqliteRun('INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, ?, ?)', [
    USER_ID,
    'task-job-resume@example.test',
    'x',
  ]);
});

afterAll(async () => {
  await dbModule.closeDb();
  rmSync(TEST_ROOT, { recursive: true, force: true });
});

afterEach(() => {
  // 首活超时是进程级 env：用例之间必须还原，否则会串到其它用例的判定里。
  delete process.env['OPENAWORK_TASK_CHILD_FIRST_RESPONSE_TIMEOUT_MS'];
});

beforeEach(() => {
  rmSync(join(TEST_ROOT, '.agentdocs'), { recursive: true, force: true });
  mocks.continueSessionFromHistory.mockClear();
  mocks.continueSessionFromHistory.mockImplementation(async () => ({ statusCode: 200 }));
  mocks.getAnyInFlightStreamRequestForSession.mockReset();
  mocks.getAnyInFlightStreamRequestForSession.mockReturnValue(undefined);
  mocks.reconcileResumedTaskChildSession.mockClear();
  mocks.stopInFlightStreamRequest.mockClear();
  taskJob.resetTaskJobsForTests();
  dbModule.sqliteRun('DELETE FROM task_jobs');
  dbModule.sqliteRun('DELETE FROM part_v2');
  dbModule.sqliteRun('DELETE FROM message_v2');
  dbModule.sqliteRun('DELETE FROM session_messages');
  dbModule.sqliteRun('DELETE FROM sessions');
});

describe('重启续跑被中断的子代理', () => {
  it('running 子会话按新 requestId 续跑，并用旧 requestId 结算', async () => {
    seedSessions({});
    seedRunningJob();
    const taskId = await seedRunningTask();

    const summary = await recovery.recoverPendingTaskDeliveries();

    expect(summary.resumed).toBe(1);

    // 续跑是 fire-and-forget（不阻塞启动扫描），断言必须等它真正发起。
    await vi.waitFor(() => {
      expect(mocks.continueSessionFromHistory).toHaveBeenCalledWith(
        expect.objectContaining({
          clientRequestId: `task-resume:${CHILD_SESSION_ID}:1`,
          sessionId: CHILD_SESSION_ID,
          userId: USER_ID,
        }),
      );
    });
    expect(mocks.continueSessionFromHistory).toHaveBeenCalledTimes(1);

    // 续跑的结算沿用 job 上的旧 requestId：它同时是 finalize 守卫与通知身份。
    await vi.waitFor(() => {
      expect(mocks.reconcileResumedTaskChildSession).toHaveBeenCalledWith(
        expect.objectContaining({
          childSessionId: CHILD_SESSION_ID,
          clientRequestId: CHILD_REQUEST_ID,
          pendingInteraction: false,
          statusCode: 200,
        }),
      );
    });

    // 续跑期间任务不得被提前判死，也不得重复投通知。
    expect((await readTask(taskId))?.status).toBe('running');
    expect(dbModule.sqliteGet('SELECT id FROM message_v2 WHERE id = ?', [NOTIFICATION_ID])).toBe(
      undefined,
    );
  });

  it('续跑在首活窗口内未启动时按超时结算，并停掉在途请求', async () => {
    process.env['OPENAWORK_TASK_CHILD_FIRST_RESPONSE_TIMEOUT_MS'] = '20';
    seedSessions({});
    seedRunningJob();
    await seedRunningTask();
    // 模拟「受理之前就卡住」：既不回调 onStarted，也不产生任何事件，延迟后才返回 200。
    mocks.continueSessionFromHistory.mockImplementation(
      async () =>
        await new Promise<{ statusCode: number }>((resolve) => {
          setTimeout(() => resolve({ statusCode: 200 }), 80);
        }),
    );

    const summary = await recovery.recoverPendingTaskDeliveries();
    expect(summary.resumed).toBe(1);

    await vi.waitFor(
      () => {
        expect(mocks.reconcileResumedTaskChildSession).toHaveBeenCalledWith(
          expect.objectContaining({ statusCode: 504 }),
        );
      },
      { timeout: 3000 },
    );
    expect(mocks.stopInFlightStreamRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        clientRequestId: `task-resume:${CHILD_SESSION_ID}:1`,
        sessionId: CHILD_SESSION_ID,
      }),
    );
  });

  it('续跑次数耗尽后回落终态：判失败并投 error 通知', async () => {
    seedSessions({ childMetadata: { taskResumeAttempts: 3 } });
    seedRunningJob();
    const taskId = await seedRunningTask();

    const summary = await recovery.recoverPendingTaskDeliveries();

    expect(summary.resumed).toBe(0);
    expect(
      mocks.continueSessionFromHistory.mock.calls.some((call) =>
        String((call[0] as { clientRequestId?: string }).clientRequestId).startsWith(
          'task-resume:',
        ),
      ),
    ).toBe(false);
    expect((await readTask(taskId))?.status).toBe('failed');
    const notice = dbModule.sqliteGet<{ data: string }>(
      'SELECT data FROM message_v2 WHERE id = ?',
      [NOTIFICATION_ID],
    );
    expect(notice?.data).toContain('failed');
  });

  it('待审批暂停的子代理不续跑也不判死', async () => {
    seedSessions({ childStatus: 'paused' });
    seedRunningJob();
    const taskId = await seedRunningTask();

    const summary = await recovery.recoverPendingTaskDeliveries();

    expect(summary.resumed).toBe(0);
    expect(summary.skipped).toBe(1);
    expect(mocks.continueSessionFromHistory).not.toHaveBeenCalled();
    expect((await readTask(taskId))?.status).toBe('running');
  });

  it('旧派发 + paused 仍会投出历史通知（不被 paused 早退吞掉）', async () => {
    seedSessions({
      childStatus: 'paused',
      childMetadata: { taskChildRequestId: 'newer-dispatch' },
    });
    seedRunningJob();
    await seedRunningTask();

    const summary = await recovery.recoverPendingTaskDeliveries();

    expect(summary.resumed).toBe(0);
    const notice = dbModule.sqliteGet<{ data: string }>(
      'SELECT data FROM message_v2 WHERE id = ?',
      [NOTIFICATION_ID],
    );
    expect(notice?.data).toContain('failed');
  });

  it('旧派发的运行记录不续跑（仍走只投通知的分支）', async () => {
    seedSessions({ childMetadata: { taskChildRequestId: 'newer-dispatch' } });
    seedRunningJob();
    const taskId = await seedRunningTask();

    const summary = await recovery.recoverPendingTaskDeliveries();

    expect(summary.resumed).toBe(0);
    // 旧派发仍会投一条 failed 通知并唤醒父会话——那是一次正常的
    // `continueSessionFromHistory`，只是**不得**是续跑请求。
    expect(
      mocks.continueSessionFromHistory.mock.calls.some((call) =>
        String((call[0] as { clientRequestId?: string }).clientRequestId).startsWith(
          'task-resume:',
        ),
      ),
    ).toBe(false);
    expect((await readTask(taskId))?.status).toBe('running');
  });
});
