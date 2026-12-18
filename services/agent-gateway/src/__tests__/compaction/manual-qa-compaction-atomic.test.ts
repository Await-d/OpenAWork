import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CommandExecutionResult } from '@openAwork/shared';
import Fastify from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendSessionMessageV2, listSessionMessagesV2 } from '../../message/message-v2-adapter.js';
import { microcompactMessages } from '../../compaction/microcompact.js';
import type { UnifiedMessage } from '../../message/message-to-model-messages.js';
import * as db from '../../infra/db.js';
import authPlugin from '../../infra/auth.js';
import requestWorkflowPlugin from '../../runtime/request-workflow.js';
import { commandsRoutes } from '../../routes/commands.js';
import { taskManager } from '../../routes/command-executors.js';
import * as busy from '../../session/compaction-session-busy.js';
import * as compaction from '../../session/session-compaction.js';
import { withTaskGraphMutex } from '../../task/task-graph-mutex.js';
import * as graphRoot from '../../task/task-graph-root.js';

const USER_ID = 'manual-qa-compaction-user';
const SESSION_ID = 'manual-qa-compaction-session';

type StoredRow = {
  readonly data: string;
  readonly id: string;
  readonly message_id: string | null;
};

type StoredRowBytes = {
  readonly data: Buffer;
  readonly id: string;
  readonly message_id: string | null;
};

let previousDatabasePath: string | undefined;
let temporaryDatabaseDirectory = '';

function snapshot(table: 'message_v2' | 'part_v2'): StoredRowBytes[] {
  const columns = table === 'part_v2' ? 'id, message_id, data' : 'id, NULL AS message_id, data';
  return db
    .sqliteAll<StoredRow>(`SELECT ${columns} FROM ${table} WHERE session_id = ? ORDER BY id`, [
      SESSION_ID,
    ])
    .map((row) => ({ ...row, data: Buffer.from(row.data, 'utf8') }));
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
    'manual qa compaction atomic',
    '{}',
  ]);
}

const app = Fastify();
const clientMessage = {
  id: 'recent',
  role: 'user',
  content: [{ type: 'text', text: '保留近期消息' }],
  createdAt: 1,
};

async function runManualCommand(messages = [clientMessage]) {
  const token = app.jwt.sign({ sub: USER_ID, email: `${USER_ID}@example.test` });
  const response = await app.inject({
    method: 'POST',
    url: `/sessions/${SESSION_ID}/commands/execute`,
    headers: { authorization: `Bearer ${token}` },
    payload: { commandId: 'slash-compact', messages },
  });
  expect(response.statusCode, response.body).toBe(200);
  return response.json<{ result: CommandExecutionResult }>().result;
}

beforeAll(async () => {
  previousDatabasePath = process.env['OPENAWORK_DATABASE_PATH'];
  temporaryDatabaseDirectory = await mkdtemp(join(tmpdir(), 'openawork-task-2-atomic-'));
  await db.closeDb();
  process.env['OPENAWORK_DATABASE_PATH'] = join(temporaryDatabaseDirectory, 'gateway.sqlite');
  await db.connectDb();
  await db.migrate();
  await app.register(requestWorkflowPlugin);
  await app.register(authPlugin);
  await app.register(commandsRoutes);
});

beforeEach(() => {
  seedSession();
  vi.spyOn(graphRoot, 'resolveTaskGraphProjectRoot').mockReturnValue(temporaryDatabaseDirectory);
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await app.close();
  await db.closeDb();
  if (previousDatabasePath === undefined) {
    delete process.env['OPENAWORK_DATABASE_PATH'];
  } else {
    process.env['OPENAWORK_DATABASE_PATH'] = previousDatabasePath;
  }
  await rm(temporaryDatabaseDirectory, { force: true, recursive: true });
  await db.connectDb();
});

describe('manual QA compaction atomicity', () => {
  it.each([false, true])(
    '手动压缩无新增内容（保留尾部=%s）成功且不写压缩标记',
    async (keepTail) => {
      const metadataJson = JSON.stringify({
        lastCompactionLlmSummary: 'prior anchor',
        consecutiveCompactionFailures: 3,
      });
      db.sqliteRun('UPDATE sessions SET metadata_json = ? WHERE id = ?', [
        metadataJson,
        SESSION_ID,
      ]);
      const execute = vi.spyOn(compaction, 'executeSessionCompaction');
      const messages = keepTail ? [clientMessage] : [];
      const result = await runManualCommand(messages);
      expect(execute).toHaveBeenCalledWith(expect.objectContaining({ messages, metadataJson }));
      expect(result.card).toMatchObject({ type: 'compaction', summary: '没有新增可压缩内容。' });
      expect(result.events).toContainEqual(
        expect.objectContaining({
          phase: 'completed',
          compactedMessages: 0,
          representedMessages: 0,
        }),
      );
      expect(result.events).not.toContainEqual(expect.objectContaining({ phase: 'failed' }));
      expect(
        db.sqliteGet<{ metadata_json: string }>('SELECT metadata_json FROM sessions WHERE id = ?', [
          SESSION_ID,
        ])?.metadata_json,
      ).toBe(metadataJson);
      // Run events may append an assistant event message; none may be a durable compaction marker.
      expect(
        JSON.stringify(listSessionMessagesV2({ sessionId: SESSION_ID, userId: USER_ID })),
      ).not.toContain('compaction_marker');
    },
  );

  it('租约取得前刚落库的子任务回传和元数据优先于客户端快照', async () => {
    const metadataJson = JSON.stringify({ lastCompactionLlmSummary: '最新锚点' });
    const acquire = busy.acquireCompactionSessionBusy;
    vi.spyOn(busy, 'acquireCompactionSessionBusy').mockImplementationOnce((scope) => {
      appendSessionMessageV2({
        ...scope,
        role: 'synthetic',
        content: [{ type: 'text', text: '子任务刚完成' }],
      });
      db.sqliteRun('UPDATE sessions SET metadata_json = ? WHERE id = ?', [
        metadataJson,
        SESSION_ID,
      ]);
      return acquire(scope);
    });
    const execute = vi.spyOn(compaction, 'executeSessionCompaction');
    await runManualCommand();
    expect(execute.mock.calls[0]?.[0]).toMatchObject({
      metadataJson,
      messages: [{ role: 'synthetic', content: [{ type: 'text', text: '子任务刚完成' }] }],
    });
  });

  it('模型等待期间允许同图子任务结算，压缩结束后两个任务的结果均保留', async () => {
    const load = () => taskManager.loadOrCreate(temporaryDatabaseDirectory, SESSION_ID);
    const initial = await load();
    const child = taskManager.addTask(initial, {
      title: '并发子任务',
      status: 'running',
      blockedBy: [],
      priority: 'medium',
      tags: ['subagent'],
    });
    await taskManager.save(initial);
    vi.spyOn(compaction, 'executeSessionCompaction').mockImplementationOnce(async () => {
      await withTaskGraphMutex(SESSION_ID, async () => {
        const graph = await load();
        taskManager.completeTask(graph, child.id, '子任务结果');
        await taskManager.save(graph);
      });
      return { summary: '压缩结果', durableSummary: null, metadata: {}, metadataJson: '{}' };
    });
    const result = await runManualCommand();
    const graph = await load();
    expect(graph.tasks[child.id]).toMatchObject({ status: 'completed', result: '子任务结果' });
    const command = result.events.find((event) => event.type === 'task_update');
    expect(command).toMatchObject({ status: 'done' });
    expect(graph.tasks[command!.taskId]).toMatchObject({
      status: 'completed',
      result: '压缩结果',
      tags: ['command', 'compaction'],
    });
  });

  it('只改渲染输入，file-backed SQLite message_v2 与 part_v2 原始字节在重载后保持不变', async () => {
    appendSessionMessageV2({
      sessionId: SESSION_ID,
      userId: USER_ID,
      role: 'assistant',
      content: [
        {
          type: 'tool_call',
          toolCallId: 'manual-qa-tool',
          toolName: 'read_file',
          input: { path: 'atomic.ts' },
        },
      ],
      clientRequestId: 'manual-qa-assistant',
      modelID: 'stub-model',
      providerID: 'custom',
    });
    appendSessionMessageV2({
      sessionId: SESSION_ID,
      userId: USER_ID,
      role: 'tool',
      content: [
        {
          type: 'tool_result',
          toolCallId: 'manual-qa-tool',
          toolName: 'read_file',
          output: 'durable output '.repeat(30),
          isError: false,
        },
      ],
      clientRequestId: 'manual-qa-tool-result',
    });

    const beforeMessages = snapshot('message_v2');
    const beforeParts = snapshot('part_v2');
    const modelMessages: UnifiedMessage[] = [
      {
        role: 'tool',
        toolCallId: 'manual-qa-tool',
        toolName: 'read_file',
        content: 'durable output '.repeat(30),
      },
      {
        role: 'tool',
        toolCallId: 'manual-qa-tool-recent',
        toolName: 'read_file',
        content: 'recent output '.repeat(30),
      },
    ];

    const compacted = microcompactMessages(modelMessages, {
      triggerThreshold: 0,
      keepRecent: 1,
    });

    expect(compacted.trigger).toBe('none');
    expect(compacted.messages).toEqual(modelMessages);

    await db.closeDb();
    await db.connectDb();

    expect(listSessionMessagesV2({ sessionId: SESSION_ID, userId: USER_ID })).toHaveLength(1);
    expect(snapshot('message_v2')).toEqual(beforeMessages);
    expect(snapshot('part_v2')).toEqual(beforeParts);
  });
});
