import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const scheduleComposerQueueAutoRun = vi.hoisted(() => vi.fn());

vi.mock('../../session/composer-queue-auto-run.js', () => ({
  scheduleComposerQueueAutoRun,
}));

import * as db from '../../infra/db.js';
import {
  clearInFlightStreamRequest,
  getAnyInFlightStreamRequestForSession,
  registerInFlightStreamRequest,
  stopAnyInFlightStreamRequestForSession,
} from '../../routes/stream-cancellation.js';
import { acquireCompactionSessionBusy } from '../../session/compaction-session-busy.js';
import { reconcileSessionStateStatus } from '../../session/session-runtime-state.js';

const USER_ID = 'compaction-busy-user';
const SESSION_ID = 'compaction-busy-session';

let previousDatabasePath: string | undefined;
let temporaryDatabaseDirectory = '';

function readStateStatus(): string | null {
  return (
    db.sqliteGet<{ state_status: string }>('SELECT state_status FROM sessions WHERE id = ?', [
      SESSION_ID,
    ])?.state_status ?? null
  );
}

function seedSession(): void {
  db.sqliteRun('DELETE FROM sessions WHERE id = ?', [SESSION_ID]);
  db.sqliteRun('DELETE FROM users WHERE id = ?', [USER_ID]);
  db.sqliteRun('INSERT INTO users (id, email, password_hash) VALUES (?, ?, ?)', [
    USER_ID,
    `${USER_ID}@example.test`,
    'test',
  ]);
  db.sqliteRun('INSERT INTO sessions (id, user_id, title, metadata_json) VALUES (?, ?, ?, ?)', [
    SESSION_ID,
    USER_ID,
    'compaction session busy',
    '{}',
  ]);
}

beforeAll(async () => {
  previousDatabasePath = process.env['OPENAWORK_DATABASE_PATH'];
  temporaryDatabaseDirectory = await mkdtemp(join(tmpdir(), 'openawork-compaction-busy-'));
  await db.closeDb();
  process.env['OPENAWORK_DATABASE_PATH'] = join(temporaryDatabaseDirectory, 'gateway.sqlite');
  await db.connectDb();
  await db.migrate();
});

beforeEach(() => {
  seedSession();
  scheduleComposerQueueAutoRun.mockClear();
});

afterAll(async () => {
  await db.closeDb();
  if (previousDatabasePath === undefined) {
    delete process.env['OPENAWORK_DATABASE_PATH'];
  } else {
    process.env['OPENAWORK_DATABASE_PATH'] = previousDatabasePath;
  }
  await rm(temporaryDatabaseDirectory, { force: true, recursive: true });
  await db.connectDb();
});

describe('压缩占用会话（compaction-session-busy）', () => {
  it('实际结算先更新任务图，父会话任务卡、工具结果和通知都等快照释放', async () => {
    const { AgentTaskManagerImpl } = await import('@openAwork/agent-core');
    const { finalizeChildTaskRunSafely } = await import('../../tools/sandbox/task-background.js');
    const { beginCompactionSnapshot } =
      await import('../../compaction/compaction-write-barrier.js');
    const { appendSessionMessageV2, listSessionMessagesV2 } =
      await import('../../message/message-v2-adapter.js');
    const scope = { sessionId: SESSION_ID, userId: USER_ID };
    const childSessionId = 'compaction-busy-child';
    db.sqliteRun('INSERT INTO sessions (id, user_id, title, metadata_json) VALUES (?, ?, ?, ?)', [
      childSessionId,
      USER_ID,
      'child',
      '{}',
    ]);
    db.sqliteRun("UPDATE sessions SET state_status = 'running' WHERE id = ?", [SESSION_ID]);
    const manager = new AgentTaskManagerImpl();
    const load = manager.loadOrCreate.bind(manager);
    vi.spyOn(manager, 'loadOrCreate').mockImplementation(() =>
      load(temporaryDatabaseDirectory, SESSION_ID),
    );
    const graph = await load(temporaryDatabaseDirectory, SESSION_ID);
    const task = manager.addTask(graph, {
      title: '子任务',
      description: '压缩期间结算',
      status: 'pending',
      blockedBy: [],
      sessionId: childSessionId,
      priority: 'medium',
      tags: [],
    });
    manager.startTask(graph, task.id);
    await manager.save(graph);
    const parentToolReference = { clientRequestId: 'delegation', toolCallId: 'call-child' };
    appendSessionMessageV2({
      ...scope,
      role: 'assistant',
      clientRequestId: parentToolReference.clientRequestId,
      content: [{ type: 'tool_call', toolCallId: 'call-child', toolName: 'task', input: {} }],
    });
    const before = listSessionMessagesV2(scope);
    const release = beginCompactionSnapshot(scope);
    try {
      await finalizeChildTaskRunSafely({
        assignedAgent: 'explore',
        childSessionId,
        childTaskId: task.id,
        parentToolReference,
        parentSessionId: SESSION_ID,
        taskManager: manager,
        taskTitle: task.title,
        userId: USER_ID,
        result: { statusCode: 200, pendingInteraction: false, summary: 'child-final-text' },
      });
      expect((await load(temporaryDatabaseDirectory, SESSION_ID)).tasks[task.id]?.status).toBe(
        'completed',
      );
      expect(listSessionMessagesV2(scope)).toEqual(before);
      expect(release()).toBe(true);
      const history = listSessionMessagesV2(scope);
      expect(history.filter((m) => m.role === 'synthetic')).toHaveLength(1);
      expect(history.some((m) => m.content.some((p) => p.type === 'tool_result'))).toBe(true);
      expect(JSON.stringify(history)).toContain('assistant_event');
      expect(JSON.stringify(history)).toContain('child-final-text');
    } finally {
      release();
      db.sqliteRun('DELETE FROM sessions WHERE id = ?', [childSessionId]);
    }
  });

  it('压缩时实时广播子任务结算，任务卡只在释放后写入一次且不触发模型重载', async () => {
    const { beginCompactionSnapshot } =
      await import('../../compaction/compaction-write-barrier.js');
    const { buildTaskUpdateEvent } = await import('../../tools/sandbox/child-session.js');
    const { publishSessionRunEvent, subscribeSessionRunEvents } =
      await import('../../session/session-run-events.js');
    const { listSessionMessagesV2 } = await import('../../message/message-v2-adapter.js');
    const scope = { sessionId: SESSION_ID, userId: USER_ID };
    const event = buildTaskUpdateEvent({
      assignedAgent: 'explore',
      childSessionId: 'child',
      parentSessionId: SESSION_ID,
      result: 'child-event-result',
      status: 'done',
      taskId: 'task-child',
      taskTitle: '测试委派',
    });
    const onEvent = vi.fn();
    const unsubscribe = subscribeSessionRunEvents(SESSION_ID, onEvent);
    const release = beginCompactionSnapshot(scope);
    try {
      publishSessionRunEvent(SESSION_ID, event);
      publishSessionRunEvent(SESSION_ID, { ...event });
      expect(onEvent).toHaveBeenCalledTimes(2);
      expect(listSessionMessagesV2(scope)).toHaveLength(0);
      expect(release()).toBe(false);
      const history = listSessionMessagesV2(scope);
      expect(history).toHaveLength(1);
      expect(JSON.stringify(history)).toContain('child-event-result');
    } finally {
      unsubscribe();
      release();
    }
  });

  it('压缩期间不修改工具结果或注入子代理通知，释放后一次性补投', async () => {
    const { deliverTaskCompletion } = await import('../../task/task-job-delivery.js');
    const { syncParentTaskToolResult } = await import('../../tools/sandbox/child-session.js');
    const { appendSessionMessageV2, listSessionMessagesV2 } =
      await import('../../message/message-v2-adapter.js');
    const session = { sessionId: SESSION_ID, userId: USER_ID };
    const history = () => listSessionMessagesV2(session);
    const reference = { clientRequestId: 'delegation', toolCallId: 'call-child' };
    appendSessionMessageV2({
      ...session,
      role: 'assistant',
      clientRequestId: reference.clientRequestId,
      content: [
        { type: 'tool_call', toolCallId: reference.toolCallId, toolName: 'subagent', input: {} },
      ],
    });
    const before = history();
    const lease = acquireCompactionSessionBusy({
      ...session,
      clientRequestId: 'compact-children',
    })!;
    const notice = {
      userId: USER_ID,
      parentSessionId: SESSION_ID,
      childSessionId: 'child',
      notificationId: 'task-job:compacting',
      agent: 'explore',
      state: 'done' as const,
      resume: false,
      text: 'completed-child-notice',
    };
    try {
      syncParentTaskToolResult({
        parentToolReference: reference,
        parentSessionId: SESSION_ID,
        assignedAgent: 'explore',
        result: 'completed-child-output',
        sessionId: 'child',
        status: 'done',
        taskId: 'task-child',
        userId: USER_ID,
      });
      await deliverTaskCompletion(notice);
      await deliverTaskCompletion(notice);
      expect(history()).toEqual(before);
    } finally {
      lease.finish();
    }
    lease.finish();
    expect(JSON.stringify(history())).toContain('completed-child-output');
    expect(history().filter((message) => message.id === notice.notificationId)).toHaveLength(1);
    expect(JSON.stringify(history())).toContain(notice.text);
  });

  it('占用期间会话被标记为 running，且 in-flight 注册表可查到占位', () => {
    const lease = acquireCompactionSessionBusy({
      clientRequestId: `compaction:${SESSION_ID}:exec-1`,
      sessionId: SESSION_ID,
      userId: USER_ID,
    });

    expect(lease).not.toBeNull();
    // `/stream` 的准入、队列 claim、auto-run 读的都是这张表 —— 有占位就等于
    // 「会话已被占用」，新消息会被拒（前端据此入队等待）。
    expect(
      getAnyInFlightStreamRequestForSession({ sessionId: SESSION_ID, userId: USER_ID }),
    ).toBeDefined();
    expect(readStateStatus()).toBe('running');

    lease?.finish();
  });

  it('已有在途回合时不发放租约（压缩不与回合并发）', () => {
    const abortController = new AbortController();
    const execution = new Promise<{ statusCode: number }>(() => undefined);
    registerInFlightStreamRequest({
      abortController,
      clientRequestId: 'stream-in-flight',
      execution,
      sessionId: SESSION_ID,
      userId: USER_ID,
    });

    const lease = acquireCompactionSessionBusy({
      clientRequestId: `compaction:${SESSION_ID}:exec-2`,
      sessionId: SESSION_ID,
      userId: USER_ID,
    });

    expect(lease).toBeNull();

    clearInFlightStreamRequest({
      clientRequestId: 'stream-in-flight',
      execution,
      sessionId: SESSION_ID,
    });
  });

  it('finish 释放占位、状态回到 idle，并触发一次待发队列续跑', () => {
    const lease = acquireCompactionSessionBusy({
      clientRequestId: `compaction:${SESSION_ID}:exec-3`,
      sessionId: SESSION_ID,
      userId: USER_ID,
    });
    expect(lease).not.toBeNull();

    lease?.finish();

    expect(
      getAnyInFlightStreamRequestForSession({ sessionId: SESSION_ID, userId: USER_ID }),
    ).toBeUndefined();
    expect(readStateStatus()).toBe('idle');
    // 压缩期间用户按 Enter 排进队列的消息靠这一步发出：客户端只在「该会话被打开」时
    // flush，用户切走后没有第二个驱动源。
    expect(scheduleComposerQueueAutoRun).toHaveBeenCalledTimes(1);
    expect(scheduleComposerQueueAutoRun).toHaveBeenCalledWith({
      sessionId: SESSION_ID,
      userId: USER_ID,
    });
  });

  it('finish 幂等：重复调用不会再触发一次续跑', () => {
    const lease = acquireCompactionSessionBusy({
      clientRequestId: `compaction:${SESSION_ID}:exec-4`,
      sessionId: SESSION_ID,
      userId: USER_ID,
    });

    lease?.finish();
    lease?.finish();

    expect(scheduleComposerQueueAutoRun).toHaveBeenCalledTimes(1);
  });

  it('停止按钮 abort 占位后，压缩侧能从 signal 感知并回滚', async () => {
    const lease = acquireCompactionSessionBusy({
      clientRequestId: `compaction:${SESSION_ID}:exec-5`,
      sessionId: SESSION_ID,
      userId: USER_ID,
    });
    expect(lease).not.toBeNull();
    expect(lease?.signal.aborted).toBe(false);

    const stopPromise = stopAnyInFlightStreamRequestForSession({
      sessionId: SESSION_ID,
      userId: USER_ID,
    });

    // `abort()` 是同步的：停止请求一发出，压缩侧下一个检查点（`throwIfCancelled`）
    // 就能读到，随后抛 `AbortError` 让事务回滚。
    expect(lease?.signal.aborted).toBe(true);

    // 真实链路里压缩抛错后由 `executeCompactCommand` 的 finally 交还占用，停止路由则
    // await 那次结算来确认收敛（否则「停止」会一直挂着）。这里按同样顺序模拟。
    lease?.finish();
    expect(await stopPromise).toBe(true);
  });

  it('占用期间的 running 不会被状态对账打回 idle', () => {
    const lease = acquireCompactionSessionBusy({
      clientRequestId: `compaction:${SESSION_ID}:exec-6`,
      sessionId: SESSION_ID,
      userId: USER_ID,
    });

    // 前端在 running 时以 1s / 3s 两条轮询打 `/status`，而 `/status` 每次都会走
    // `reconcileSessionStateStatus`。若这里的 running 被对账回收，前端立刻退回
    // 「空闲」，按 Enter 又会直接发送 —— 本缺陷会以另一种形态复发。
    const reconciliation = reconcileSessionStateStatus({
      releaseStaleDeciding: false,
      sessionId: SESSION_ID,
      userId: USER_ID,
    });

    expect(reconciliation.status).toBe('running');
    expect(reconciliation.wasReset).toBe(false);
    expect(readStateStatus()).toBe('running');

    lease?.finish();
  });
});
