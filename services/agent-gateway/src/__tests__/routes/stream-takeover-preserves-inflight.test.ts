/**
 * 回归：in-flight 接管（`reservation.owner === false`）不得清空本轮工件。
 *
 * 现场（2026-12-25 会话 6271ac8f…）：WS 在 82s 的 bash 工具执行期间断开，前端按设计
 * 用同一 `clientRequestId` 回退 `/stream/sse`，网关 `owner === false` 走接管。旧实现
 * 在接管前调用 `clearStaleReplayRequestArtifacts`，而多轮工具调用中间态的最后一个
 * bookend 正是 `done: tool_use`（`tool_handoff`，`replayable: false`）→ 被误判成
 * 「陈旧请求」→ 删掉本轮 19 条 assistant/tool 消息 + run events，模型下一轮丢掉工具
 * 结果从头重做。
 *
 * 本测试锁住不变量：`owner === false` 的接管请求不得删除本轮已有的消息 / run events。
 */
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import authPlugin from '../../infra/auth.js';
import { closeDb, connectDb, migrate, sqliteAll, sqliteRun } from '../../infra/db.js';
import { appendSessionMessageV2 } from '../../message/message-v2-adapter.js';
import requestWorkflowPlugin from '../../runtime/request-workflow.js';
import {
  clearInFlightStreamRequest,
  reserveInFlightStreamRequest,
} from '../../routes/stream-cancellation.js';
import { streamRoutes } from '../../routes/stream-routes-plugin.js';
import { persistSessionRunEventForRequest } from '../../session/session-run-events.js';
import { buildToolResultContent } from '../../tools/tool-result-contract.js';

process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'stream-takeover-preserves-inflight-test-secret-1234567890';
process.env['AI_API_KEY'] = 'test-key';
process.env['AI_API_BASE_URL'] = 'https://unit-test.invalid/v1';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

const USER_ID = 'u-stream-takeover-preserve';
const SESSION_ID = 'sess-stream-takeover-preserve';
const CLIENT_REQUEST_ID = 'req-stream-takeover-preserve';
const TOOL_CALL_ID = 'call-stream-takeover-preserve';

let app: FastifyInstance;

async function buildApp(): Promise<FastifyInstance> {
  const instance = Fastify();
  await instance.register(websocket);
  await instance.register(requestWorkflowPlugin);
  await instance.register(authPlugin);
  await instance.register(streamRoutes);
  await instance.ready();
  return instance;
}

beforeAll(async () => {
  await connectDb();
  await migrate();
  app = await buildApp();
});

beforeEach(() => {
  sqliteRun('DELETE FROM session_run_events', []);
  sqliteRun('DELETE FROM session_messages', []);
  sqliteRun('DELETE FROM message_v2', []);
  sqliteRun('DELETE FROM part_v2', []);
  sqliteRun('DELETE FROM session_entry', []);
  sqliteRun('DELETE FROM event_log', []);
  sqliteRun('DELETE FROM sessions', []);
  sqliteRun('DELETE FROM users', []);
  sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    `${USER_ID}@example.com`,
  ]);
  sqliteRun(
    `INSERT INTO sessions (id, user_id, messages_json, metadata_json, state_status)
     VALUES (?, ?, '[]', '{}', 'running')`,
    [SESSION_ID, USER_ID],
  );
});

afterAll(async () => {
  await app.close();
  await closeDb();
});

describe('stream SSE takeover preserves in-flight turn artifacts', () => {
  it('owner=false 接管时不得清掉 in-flight 回合的消息与 run events', async () => {
    const held = reserveInFlightStreamRequest({
      clientRequestId: CLIENT_REQUEST_ID,
      sessionId: SESSION_ID,
      userId: USER_ID,
    });
    expect(held.owner).toBe(true);

    try {
      // 模拟多轮工具调用中间态：最后一条持久事件是 done:tool_use（bookend 为
      // tool_handoff / replayable:false），并已有本轮产出的 assistant/tool 消息。
      persistSessionRunEventForRequest(
        SESSION_ID,
        {
          type: 'done',
          stopReason: 'tool_use',
          eventId: 'evt-takeover-tool-use',
          runId: randomUUID(),
          occurredAt: Date.now(),
        },
        { clientRequestId: CLIENT_REQUEST_ID, seq: 1 },
      );
      appendSessionMessageV2({
        sessionId: SESSION_ID,
        userId: USER_ID,
        role: 'assistant',
        clientRequestId: `${CLIENT_REQUEST_ID}:assistant:1`,
        status: 'final',
        content: [{ type: 'text', text: '第一轮复查结果' }],
      });
      appendSessionMessageV2({
        sessionId: SESSION_ID,
        userId: USER_ID,
        role: 'tool',
        clientRequestId: `${CLIENT_REQUEST_ID}:tool:${TOOL_CALL_ID}`,
        replaceExisting: true,
        content: [
          buildToolResultContent({
            toolCallId: TOOL_CALL_ID,
            toolName: 'bash',
            clientRequestId: CLIENT_REQUEST_ID,
            output: { ok: true },
            isError: false,
          }),
        ],
      });

      const token = app.jwt.sign({ sub: USER_ID, email: `${USER_ID}@example.com` });
      const url =
        `/sessions/${SESSION_ID}/stream/sse?message=${encodeURIComponent('继续')}` +
        `&clientRequestId=${encodeURIComponent(CLIENT_REQUEST_ID)}` +
        `&token=${encodeURIComponent(token)}`;

      // SSE 回退：同 clientRequestId 已在跑 → owner=false 接管（不是新起一轮）。
      const responsePromise = app.inject({ method: 'GET', url });
      await new Promise((resolve) => setTimeout(resolve, 300));

      const messages = sqliteAll<{ id: string }>('SELECT id FROM message_v2 WHERE session_id = ?', [
        SESSION_ID,
      ]);
      expect(messages.length).toBeGreaterThanOrEqual(2);

      const runEvents = sqliteAll<{ seq: number }>(
        'SELECT seq FROM session_run_events WHERE session_id = ? AND client_request_id = ?',
        [SESSION_ID, CLIENT_REQUEST_ID],
      );
      expect(runEvents.length).toBe(1);

      const removedEvents = sqliteAll<{ id: string }>(
        "SELECT id FROM event_log WHERE aggregate_id = ? AND type = 'message.removed'",
        [SESSION_ID],
      );
      expect(removedEvents.length).toBe(0);

      // 收尾：让在跑的 execution settle，接管流结束。
      held.resolve({ statusCode: 200 });
      const response = await responsePromise;
      expect(response.statusCode).toBe(200);

      // settle 之后也不得清（清理只属于「下一次 owner 请求」的失败终态判定）。
      const messagesAfter = sqliteAll<{ id: string }>(
        'SELECT id FROM message_v2 WHERE session_id = ?',
        [SESSION_ID],
      );
      expect(messagesAfter.length).toBeGreaterThanOrEqual(2);
    } finally {
      clearInFlightStreamRequest({
        clientRequestId: CLIENT_REQUEST_ID,
        execution: held.execution,
        sessionId: SESSION_ID,
      });
    }
  });
});
