/**
 * 子代理注入延续 + 停止清理的回归覆盖：
 *   - 回合结束但队列里还有注入消息时，finalizeChildTaskRun 不结算任务，落一条 user 消息
 *     并调用 continueSessionFromHistory 续跑（steering 优先，其余 FIFO），直到队列清空。
 *   - 续跑轮若停在权限 / 提问，审批后的 reconcileResumedTaskChildSession 必须认得
 *     注入请求键并继续结算（不能被 taskChildRequestId 不匹配挡掉）。
 *   - 失败 / 取消结算会清空剩余注入队列；cancelBackgroundTaskEntry 还会写 terminalReason、
 *     作废 pending 交互。
 */
import { rmSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const continueSessionFromHistoryMock = vi.hoisted(() => vi.fn());

vi.mock('../../routes/stream-runtime.js', () => ({
  continueSessionFromHistory: continueSessionFromHistoryMock,
}));

import * as db from '../../infra/db.js';
import { appendSessionMessageV2, listSessionMessagesV2 } from '../../message/message-v2-adapter.js';
import {
  countComposerQueueItems,
  enqueueComposerQueueItem,
  listComposerQueueItems,
  setComposerQueueItemDeliveryMode,
} from '../../session/composer-queue-store.js';
import { buildSubagentInjectionItemId } from '../../tools/sandbox/child-session.js';

const USER_ID = 'u-subagent-lifecycle';
const PARENT_ID = 'sess-subagent-lifecycle-parent';
const CHILD_ID = 'sess-subagent-lifecycle-child';
const CHILD_CANCEL_ID = 'sess-subagent-lifecycle-cancel-child';

let tempDir = '';

function seedUserAndSessions(): void {
  db.sqliteRun('DELETE FROM permission_requests', []);
  db.sqliteRun('DELETE FROM question_requests', []);
  db.sqliteRun('DELETE FROM session_composer_queue', []);
  db.sqliteRun('DELETE FROM sessions', []);
  db.sqliteRun('DELETE FROM users', []);
  db.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    'subagent-lifecycle@example.com',
  ]);
  db.sqliteRun(
    `INSERT INTO sessions (id, user_id, title, metadata_json, state_status)
     VALUES (?, ?, 'parent', ?, 'running')`,
    [PARENT_ID, USER_ID, JSON.stringify({ workingDirectory: tempDir })],
  );
  db.sqliteRun(
    `INSERT INTO sessions (id, user_id, title, metadata_json, state_status)
     VALUES (?, ?, 'child', ?, 'running')`,
    [
      CHILD_ID,
      USER_ID,
      JSON.stringify({
        parentSessionId: PARENT_ID,
        createdByTool: 'task',
        taskChildRequestId: 'req-child-1',
        taskCategory: 'general',
      }),
    ],
  );
  db.sqliteRun(
    `INSERT INTO sessions (id, user_id, title, metadata_json, state_status)
     VALUES (?, ?, 'cancel-child', ?, 'paused')`,
    [CHILD_CANCEL_ID, USER_ID, JSON.stringify({ createdByTool: 'task' })],
  );
}

beforeAll(async () => {
  process.env['DATABASE_URL'] = ':memory:';
  tempDir = await mkdtemp(join(tmpdir(), 'openawork-subagent-lifecycle-'));
  await db.connectDb();
  await db.migrate();
}, 60_000);

beforeEach(() => {
  seedUserAndSessions();
  // 每个用例从干净任务图开始，避免同 sessionId 的历史任务干扰 findTaskBySessionId。
  rmSync(join(tempDir, '.agentdocs'), { recursive: true, force: true });
  continueSessionFromHistoryMock.mockReset();
});

afterAll(async () => {
  await db.closeDb();
  await rm(tempDir, { force: true, recursive: true });
});

async function seedRunningChildTask(sessionId: string) {
  const { AgentTaskManagerImpl } = await import('@openAwork/agent-core');
  const { resolveTaskGraphProjectRoot } = await import('../../task/task-graph-root.js');
  const manager = new AgentTaskManagerImpl();
  const graphRoot = resolveTaskGraphProjectRoot(PARENT_ID);
  const graph = await manager.loadOrCreate(graphRoot, PARENT_ID);
  const task = manager.addTask(graph, {
    title: '子任务',
    description: '注入 / 停止测试',
    status: 'pending',
    blockedBy: [],
    sessionId,
    priority: 'medium',
    tags: [],
  });
  manager.startTask(graph, task.id);
  await manager.save(graph);
  return { graph, graphRoot, manager, task };
}

function enqueueInjection(input: {
  childSessionId?: string;
  itemId: string;
  steering?: boolean;
  text: string;
}): void {
  const childSessionId = input.childSessionId ?? CHILD_ID;
  enqueueComposerQueueItem({
    attachmentItems: [],
    enqueuedAt: 1,
    itemId: input.itemId,
    requiresAttachmentRebind: false,
    sessionId: childSessionId,
    text: input.text,
    userId: USER_ID,
  });
  if (input.steering) {
    setComposerQueueItemDeliveryMode({
      deliveryMode: 'steering',
      itemId: input.itemId,
      sessionId: childSessionId,
      userId: USER_ID,
    });
  }
}

describe('finalizeChildTaskRun — 注入消息延续', () => {
  it('回合结束按 steering 优先消费队列并续跑，队列清空后才结算任务', async () => {
    const { finalizeChildTaskRunSafely } = await import('../../tools/sandbox/task-background.js');
    const { graphRoot, manager, task } = await seedRunningChildTask(CHILD_ID);

    const queuedItemId = buildSubagentInjectionItemId({
      childSessionId: CHILD_ID,
      toolCallId: 'inject-queued',
    });
    const steerItemId = buildSubagentInjectionItemId({
      childSessionId: CHILD_ID,
      toolCallId: 'inject-steer',
    });
    enqueueInjection({ itemId: queuedItemId, text: '普通排队注入' });
    enqueueInjection({ itemId: steerItemId, steering: true, text: '立刻注入' });

    const childCalls: Array<{ clientRequestId: string; sessionId: string }> = [];
    continueSessionFromHistoryMock.mockImplementation(
      async (input: { clientRequestId: string; sessionId: string }) => {
        if (input.sessionId === CHILD_ID) {
          childCalls.push(input);
          appendSessionMessageV2({
            sessionId: CHILD_ID,
            userId: USER_ID,
            role: 'assistant',
            clientRequestId: input.clientRequestId,
            content: [{ type: 'text', text: `reply:${input.clientRequestId}` }],
          });
        }
        return { statusCode: 200, stopReason: 'end_turn' };
      },
    );

    await finalizeChildTaskRunSafely({
      assignedAgent: 'explore',
      childSessionId: CHILD_ID,
      childClientRequestId: 'req-child-1',
      childTaskId: task.id,
      parentSessionId: PARENT_ID,
      taskManager: manager,
      taskTitle: task.title,
      userId: USER_ID,
      result: { statusCode: 200, pendingInteraction: false, summary: '第一轮结束' },
    });

    expect(childCalls.map((call) => call.clientRequestId)).toEqual([steerItemId, queuedItemId]);
    expect(countComposerQueueItems({ sessionId: CHILD_ID, userId: USER_ID })).toBe(0);
    expect(listComposerQueueItems({ sessionId: CHILD_ID, userId: USER_ID })).toEqual([]);

    const history = listSessionMessagesV2({ sessionId: CHILD_ID, userId: USER_ID });
    const userTexts = history
      .filter((message) => message.role === 'user')
      .map((message) =>
        message.content
          .filter((part) => part.type === 'text')
          .map((part) => (part.type === 'text' ? part.text : ''))
          .join(''),
      );
    expect(userTexts).toEqual(['立刻注入', '普通排队注入']);

    const reloaded = await manager.loadOrCreate(graphRoot, PARENT_ID);
    expect(reloaded.tasks[task.id]?.status).toBe('completed');
    const stateStatus = db.sqliteGet<{ state_status: string }>(
      'SELECT state_status FROM sessions WHERE id = ?',
      [CHILD_ID],
    )?.state_status;
    expect(stateStatus).toBe('idle');
  });

  it('续跑轮停在权限审批后，reconcile 用注入请求键仍能继续消费队列并结算', async () => {
    const { finalizeChildTaskRunSafely } = await import('../../tools/sandbox/task-background.js');
    const { reconcileResumedTaskChildSession } =
      await import('../../tools/sandbox/task-background.js');
    const { graphRoot, manager, task } = await seedRunningChildTask(CHILD_ID);

    const firstItemId = buildSubagentInjectionItemId({
      childSessionId: CHILD_ID,
      toolCallId: 'inject-pause',
    });
    const secondItemId = buildSubagentInjectionItemId({
      childSessionId: CHILD_ID,
      toolCallId: 'inject-after',
    });
    enqueueInjection({ itemId: firstItemId, steering: true, text: '第一条注入' });
    enqueueInjection({ itemId: secondItemId, text: '审批后继续注入' });

    const childCalls: Array<{ clientRequestId: string; sessionId: string }> = [];
    continueSessionFromHistoryMock.mockImplementation(
      async (input: { clientRequestId: string; sessionId: string }) => {
        if (input.sessionId === CHILD_ID) {
          childCalls.push(input);
          if (input.clientRequestId === firstItemId) {
            return { statusCode: 200, stopReason: 'tool_permission' };
          }
          appendSessionMessageV2({
            sessionId: CHILD_ID,
            userId: USER_ID,
            role: 'assistant',
            clientRequestId: input.clientRequestId,
            content: [{ type: 'text', text: '续跑完成' }],
          });
        }
        return { statusCode: 200, stopReason: 'end_turn' };
      },
    );

    await finalizeChildTaskRunSafely({
      assignedAgent: 'explore',
      childSessionId: CHILD_ID,
      childClientRequestId: 'req-child-1',
      childTaskId: task.id,
      parentSessionId: PARENT_ID,
      taskManager: manager,
      taskTitle: task.title,
      userId: USER_ID,
      result: { statusCode: 200, pendingInteraction: false, summary: '第一轮结束' },
    });

    expect(childCalls.map((call) => call.clientRequestId)).toEqual([firstItemId]);
    expect(countComposerQueueItems({ sessionId: CHILD_ID, userId: USER_ID })).toBe(1);
    expect(
      db.sqliteGet<{ state_status: string }>('SELECT state_status FROM sessions WHERE id = ?', [
        CHILD_ID,
      ])?.state_status,
    ).toBe('paused');

    await reconcileResumedTaskChildSession({
      childSessionId: CHILD_ID,
      clientRequestId: firstItemId,
      pendingInteraction: false,
      statusCode: 200,
      userId: USER_ID,
    });

    expect(childCalls.map((call) => call.clientRequestId)).toEqual([firstItemId, secondItemId]);
    expect(countComposerQueueItems({ sessionId: CHILD_ID, userId: USER_ID })).toBe(0);
    const reloaded = await manager.loadOrCreate(graphRoot, PARENT_ID);
    expect(reloaded.tasks[task.id]?.status).toBe('completed');
  });

  it('回合失败结算时清空未消费的注入队列', async () => {
    const { finalizeChildTaskRunSafely } = await import('../../tools/sandbox/task-background.js');
    const { graphRoot, manager, task } = await seedRunningChildTask(CHILD_ID);
    const itemId = buildSubagentInjectionItemId({
      childSessionId: CHILD_ID,
      toolCallId: 'inject-stale',
    });
    enqueueInjection({ itemId, text: '失败后不应残留' });

    await finalizeChildTaskRunSafely({
      assignedAgent: 'explore',
      childSessionId: CHILD_ID,
      childClientRequestId: 'req-child-1',
      childTaskId: task.id,
      parentSessionId: PARENT_ID,
      taskManager: manager,
      taskTitle: task.title,
      userId: USER_ID,
      result: { statusCode: 500, pendingInteraction: false, summary: '上游失败' },
    });

    expect(countComposerQueueItems({ sessionId: CHILD_ID, userId: USER_ID })).toBe(0);
    const reloaded = await manager.loadOrCreate(graphRoot, PARENT_ID);
    expect(reloaded.tasks[task.id]?.status).toBe('failed');
  });
});

describe('cancelBackgroundTaskEntry — 停止清理', () => {
  it('取消任务会写 terminalReason、作废 pending 交互并清空注入队列', async () => {
    const { cancelBackgroundTaskEntry } = await import('../../tools/sandbox/task-background.js');
    const { graph, manager, task } = await seedRunningChildTask(CHILD_CANCEL_ID);

    db.sqliteRun(
      `INSERT INTO permission_requests
        (id, session_id, tool_name, scope, reason, risk_level, preview_action, request_payload_json, expires_at, always_json, status)
       VALUES (?, ?, 'bash', 'ls', 'inspect', 'medium', 'ls', NULL, NULL, NULL, 'pending')`,
      ['perm-cancel-1', CHILD_CANCEL_ID],
    );
    db.sqliteRun(
      `INSERT INTO question_requests
        (id, session_id, user_id, tool_name, title, questions_json, answer_json, request_payload_json, expires_at, status)
       VALUES (?, ?, ?, 'AskUserQuestion', '继续？', '[]', NULL, NULL, NULL, 'pending')`,
      ['q-cancel-1', CHILD_CANCEL_ID, USER_ID],
    );
    enqueueInjection({
      childSessionId: CHILD_CANCEL_ID,
      itemId: buildSubagentInjectionItemId({
        childSessionId: CHILD_CANCEL_ID,
        toolCallId: 'inject-cancel',
      }),
      text: '待注入消息',
    });

    const result = await cancelBackgroundTaskEntry({
      graph,
      graphSessionId: PARENT_ID,
      taskManager: manager,
      taskId: task.id,
      userId: USER_ID,
    });

    expect(result?.status).toBe('cancelled');
    expect(result?.stopped).toBe(false);
    expect(
      db.sqliteGet<{ status: string; decision: string | null }>(
        'SELECT status, decision FROM permission_requests WHERE id = ?',
        ['perm-cancel-1'],
      ),
    ).toEqual({ status: 'rejected', decision: 'reject' });
    expect(
      db.sqliteGet<{ status: string }>('SELECT status FROM question_requests WHERE id = ?', [
        'q-cancel-1',
      ])?.status,
    ).toBe('dismissed');
    expect(countComposerQueueItems({ sessionId: CHILD_CANCEL_ID, userId: USER_ID })).toBe(0);

    const childRow = db.sqliteGet<{ state_status: string; metadata_json: string }>(
      'SELECT state_status, metadata_json FROM sessions WHERE id = ?',
      [CHILD_CANCEL_ID],
    );
    expect(childRow?.state_status).toBe('idle');
    expect(JSON.parse(childRow?.metadata_json ?? '{}')).toMatchObject({
      terminalReason: 'cancelled',
    });
  });
});
