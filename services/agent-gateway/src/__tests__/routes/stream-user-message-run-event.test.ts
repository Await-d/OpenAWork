/**
 * 回归：普通发送路径必须把用户轮写进 run event 日志（落库 + 广播）。
 *
 * 现场缺陷（多端实时同步 ②）：
 *   同一会话被两个端同时打开时，A 端发消息，B 端在整轮跑完之前**看不到那条提问** ——
 *   界面表现为「一句没人问过的回复凭空长出来」。根因是普通发送路径只写 `message_v2`、
 *   不产生任何 run event，于是 B 端的 attach 重放里根本没有这条提问（刷新走
 *   `/recovery` 快照所以立刻正常，丢的是实时性）。
 *
 * 本用例跑真实的 `handleStreamRequest`（上游是本地 HTTP SSE 桩），锁四条不变量：
 *   1. `session_run_events` 里确实有一条 `user_message`，且 `messageId` 就是
 *      `message_v2` 主键（客户端按它去重）；
 *   2. 这条事件的正文等于用户发的正文；
 *   3. **发起端不收这条事件**（`writeChunk` 里没有 `user_message`）——发起端在发送瞬间
 *      已经用本地有序 id 乐观插过气泡，收到会追加成第二条；
 *   4. 不产生 `role='assistant'` 的镜像消息（用户的话不得被当成助手说的）。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  getSessionMessageByRequestId,
  listSessionMessagesV2,
} from '../../message/message-v2-adapter.js';
import { closeDb, connectDb, migrate, sqliteRun } from '../../infra/db.js';
import {
  handleStreamRequest,
  loadSessionContext,
  streamRequestSchema,
} from '../../routes/stream.js';
import { listSessionRunEventsByRequest } from '../../session/session-run-events.js';
import type { RunEvent } from '@openAwork/shared';
import {
  createSseBody,
  startHttpSseStub,
  type HttpSseStub,
} from '../compaction/task-5-http-stub.fixture.js';

const USER_ID = 'stream-user-message-run-event-user';
const SESSION_ID = 'stream-user-message-run-event-session';
const MODEL_ID = 'stream-user-message-run-event-model';
const PROVIDER_ID = 'stream-user-message-run-event-provider';
const CLIENT_REQUEST_ID = 'stream-user-message-run-event-request';
const USER_TEXT = '把 b.ts 的导出也改成具名导出';

let upstream: HttpSseStub;
let previousAllowInsecureLocalhost: string | undefined;

function seedUserAndProvider(): void {
  const now = new Date().toISOString();
  sqliteRun('DELETE FROM sessions WHERE id = ?', [SESSION_ID]);
  sqliteRun('DELETE FROM users WHERE id = ?', [USER_ID]);
  sqliteRun('INSERT INTO users (id, email, password_hash) VALUES (?, ?, ?)', [
    USER_ID,
    `${USER_ID}@test`,
    'x',
  ]);
  sqliteRun('INSERT INTO sessions (id, user_id, title, metadata_json) VALUES (?, ?, ?, ?)', [
    SESSION_ID,
    USER_ID,
    'user_message run event',
    '{}',
  ]);
  sqliteRun(
    `INSERT INTO user_settings (user_id, key, value) VALUES (?, 'providers', ?)
     ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
    [
      USER_ID,
      JSON.stringify([
        {
          id: PROVIDER_ID,
          type: 'custom',
          name: 'user_message run event local HTTP',
          enabled: true,
          baseUrl: upstream.baseUrl,
          apiKey: 'user-message-run-event-key',
          defaultModels: [
            {
              id: MODEL_ID,
              label: 'user_message run event model',
              enabled: true,
              contextWindow: 200_000,
              maxOutputTokens: 256,
              supportsTools: true,
            },
          ],
          createdAt: now,
          updatedAt: now,
        },
      ]),
    ],
  );
  sqliteRun(
    `INSERT INTO user_settings (user_id, key, value) VALUES (?, 'active_selection', ?)
     ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
    [
      USER_ID,
      JSON.stringify({
        chat: { providerId: PROVIDER_ID, modelId: MODEL_ID },
        fast: { providerId: PROVIDER_ID, modelId: MODEL_ID },
      }),
    ],
  );
}

async function runOneTurn(): Promise<{ chunks: RunEvent[] }> {
  const sessionContext = loadSessionContext(SESSION_ID, USER_ID);
  if (!sessionContext) {
    throw new Error('会话上下文未能从 SQLite 重载');
  }
  const chunks: RunEvent[] = [];
  await handleStreamRequest({
    headers: {},
    ip: '127.0.0.1',
    method: 'POST',
    path: `/sessions/${SESSION_ID}/stream`,
    requestData: streamRequestSchema.parse({
      clientRequestId: CLIENT_REQUEST_ID,
      message: USER_TEXT,
      model: MODEL_ID,
      providerId: PROVIDER_ID,
      maxTokens: 64,
      temperature: 0,
    }),
    sessionContext,
    sessionId: SESSION_ID,
    transport: 'SSE',
    user: { email: `${USER_ID}@test`, sub: USER_ID },
    writeChunk: (chunk: RunEvent) => {
      chunks.push(chunk);
    },
  });
  return { chunks };
}

beforeAll(async () => {
  previousAllowInsecureLocalhost = process.env['OPENAWORK_ALLOW_INSECURE_LOCALHOST_PROVIDER'];
  process.env['OPENAWORK_ALLOW_INSECURE_LOCALHOST_PROVIDER'] = '1';
  await connectDb();
  await migrate();
  upstream = await startHttpSseStub();
});

beforeEach(() => {
  upstream.requests.length = 0;
  upstream.enqueue({
    body: createSseBody('已改好 b.ts 的导出。'),
    contentType: 'text/event-stream',
    status: 200,
  });
  seedUserAndProvider();
});

afterAll(async () => {
  await upstream.close();
  await closeDb();
  if (previousAllowInsecureLocalhost === undefined) {
    delete process.env['OPENAWORK_ALLOW_INSECURE_LOCALHOST_PROVIDER'];
  } else {
    process.env['OPENAWORK_ALLOW_INSECURE_LOCALHOST_PROVIDER'] = previousAllowInsecureLocalhost;
  }
});

describe('普通发送路径的 user_message run event', { timeout: 30_000 }, () => {
  it('落库一条 user_message，messageId 等于 message_v2 主键，且不写回发起连接', async () => {
    const { chunks } = await runOneTurn();

    const persistedUser = getSessionMessageByRequestId({
      clientRequestId: CLIENT_REQUEST_ID,
      role: 'user',
      sessionId: SESSION_ID,
      userId: USER_ID,
    });
    expect(persistedUser).not.toBeNull();
    const persistedUserMessageId = persistedUser?.message.id ?? '';
    expect(persistedUserMessageId.length).toBeGreaterThan(0);

    const userMessageEvents = listSessionRunEventsByRequest({
      clientRequestId: CLIENT_REQUEST_ID,
      sessionId: SESSION_ID,
    }).filter((event): event is Extract<RunEvent, { type: 'user_message' }> => {
      return event.type === 'user_message';
    });

    // 只允许一条：重放时重复插入会让另一端看到两条一样的提问。
    expect(userMessageEvents).toHaveLength(1);
    expect(userMessageEvents[0]?.messageId).toBe(persistedUserMessageId);
    expect(userMessageEvents[0]?.text).toBe(USER_TEXT);
    // 普通发送路径不得带 `queueItemId`（那是待发队列「立刻发送」的专属字段）。
    expect(userMessageEvents[0]?.queueItemId).toBeUndefined();

    // 发起端不收这条事件：它在发送瞬间已经乐观插入过气泡，收到就是第二条。
    expect(chunks.some((chunk) => chunk.type === 'user_message')).toBe(false);
  });

  it('不把用户轮镜像成 assistant 消息', async () => {
    await runOneTurn();

    const messages = listSessionMessagesV2({ sessionId: SESSION_ID, userId: USER_ID });
    const assistantMirrors = messages.filter(
      (message) =>
        message.role === 'assistant' &&
        message.content.some((part) => part.type === 'text' && part.text.includes(USER_TEXT)),
    );

    expect(assistantMirrors).toHaveLength(0);
  });
});
