/**
 * verify-stream-attach-oversize-skip.ts — 单条超限事件不得终止整条 attach 流
 *
 * 复现的缺陷（修复前）：
 *   `session_run_events` 里存在一条 payload > `RUN_EVENT_MAX_BYTES`（1MB）的事件时，
 *   重放读取器会抛 `RunEventSizeError`，`/stream/attach` 直接回 413
 *   `ATTACH_EVENT_TOO_LARGE` 并结束连接。由于那条行**永久留在库里**，该 `clientRequestId`
 *   的每一次重连都会在同一条上失败——这一轮之后的所有输出（正文、工具结果、done）
 *   再也接不上，用户只能整页刷新（走 message_v2 快照）才能看到结果。
 *
 * 修复后的契约：
 *   1. 超限事件被**跳过**（游标必须推进，否则重放原地打转）；
 *   2. 它之后的事件照常送达，包括终态 `done`；
 *   3. 原始 payload **不被删除、不被改写**（跳过 ≠ 丢弃事实记录）。
 *
 * 典型超限来源：带截图 base64 附件的 `tool_result`（一张 1MB 的图就足以超预算）。
 */

import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import authPlugin from '../infra/auth.js';
import { closeDb, connectDb, migrate, sqliteGet, sqliteRun } from '../infra/db.js';
import requestWorkflowPlugin from '../runtime/request-workflow.js';
import { streamRoutes } from '../routes/stream-routes-plugin.js';
import { sessionsRoutes } from '../routes/sessions.js';
import { RUN_EVENT_MAX_BYTES } from '../session/run-event-size-budget.js';
import { upsertSessionRuntimeThread } from '../session/session-runtime-thread-store.js';
import { assert, withTempEnv } from './task-verification-helpers.js';

const CLIENT_REQUEST_ID = 'req-oversize-skip-1';
/** 超限事件的样本片段，用来断言它既没被送出、也没被写坏。 */
const OVERSIZE_MARKER = 'oversize-marker-';
const OVERSIZE_DELTA = `${OVERSIZE_MARKER}${'x'.repeat(RUN_EVENT_MAX_BYTES)}`;

function resolveEventType(payload: unknown): string {
  if (typeof payload !== 'object' || payload === null) return 'unknown';
  const type = (payload as { type?: unknown }).type;
  return typeof type === 'string' ? type : 'unknown';
}

function seedRunEvent(input: {
  payload: unknown;
  seq: number;
  sessionId: string;
  userId: string;
}): void {
  sqliteRun(
    `INSERT INTO session_run_events (session_id, user_id, client_request_id, seq, event_type, occurred_at_ms, payload_json)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      input.sessionId,
      input.userId,
      CLIENT_REQUEST_ID,
      input.seq,
      resolveEventType(input.payload),
      input.seq,
      JSON.stringify(input.payload),
    ],
  );
}

async function main(): Promise<void> {
  await withTempEnv({ DATABASE_URL: ':memory:' }, async () => {
    await connectDb();
    await migrate();

    const app = Fastify();
    await app.register(requestWorkflowPlugin);
    await app.register(authPlugin);
    await app.register(sessionsRoutes);
    await app.register(streamRoutes);
    await app.ready();

    const userId = randomUUID();
    const email = `oversize-skip-${userId}@openawork.local`;
    const sessionId = randomUUID();
    const accessToken = app.jwt.sign({ sub: userId, email });

    try {
      sqliteRun('INSERT INTO users (id, email, password_hash) VALUES (?, ?, ?)', [
        userId,
        email,
        'hash',
      ]);
      sqliteRun(
        `INSERT INTO sessions (id, user_id, messages_json, metadata_json, state_status)
         VALUES (?, ?, '[]', '{}', 'running')`,
        [sessionId, userId],
      );
      upsertSessionRuntimeThread({
        clientRequestId: CLIENT_REQUEST_ID,
        heartbeatAtMs: Date.now(),
        sessionId,
        startedAtMs: Date.now() - 1_000,
        userId,
      });

      seedRunEvent({
        payload: { type: 'text_delta', delta: 'before' },
        seq: 1,
        sessionId,
        userId,
      });
      seedRunEvent({
        payload: { type: 'text_delta', delta: OVERSIZE_DELTA },
        seq: 2,
        sessionId,
        userId,
      });
      seedRunEvent({
        payload: { type: 'done', stopReason: 'end_turn' },
        seq: 3,
        sessionId,
        userId,
      });

      const response = await app.inject({
        method: 'GET',
        url:
          `/sessions/${sessionId}/stream/attach?token=${encodeURIComponent(accessToken)}` +
          `&clientRequestId=${encodeURIComponent(CLIENT_REQUEST_ID)}&afterSeq=0`,
      });

      assert(
        response.statusCode === 200,
        `attach 不应因单条超限事件失败，实际 ${response.statusCode}: ${response.body.slice(0, 200)}`,
      );
      assert(
        !response.body.includes('ATTACH_EVENT_TOO_LARGE'),
        'attach 不应再返回 ATTACH_EVENT_TOO_LARGE',
      );
      assert(
        !response.body.includes(OVERSIZE_MARKER),
        '超限事件本身不应被送出（预算的意义就是不让它过线）',
      );
      assert(response.body.includes('"seq":1'), '超限事件之前的事件必须照常送达');
      assert(
        response.body.includes('"seq":3'),
        '超限事件之后的事件必须照常送达（修复前这里会整条流断掉）',
      );
      assert(
        response.body.includes('"type":"done"'),
        '终态 done 必须能越过超限事件送达，否则客户端永远等不到收尾',
      );
      // 这一轮以 `done` 结束，attach 走的是 `terminal_event` 收尾，因此**不会**
      // 再发 `attach-replay-end`（那是「纯重放完毕」的标记）。

      const stored = sqliteGet<{ payload_json: string }>(
        'SELECT payload_json FROM session_run_events WHERE session_id = ? AND seq = 2',
        [sessionId],
      );
      assert(stored !== undefined, '超限事件的原始行必须仍然存在（跳过 ≠ 删除）');
      assert(stored.payload_json.includes(OVERSIZE_MARKER), '超限事件的原始 payload 必须原样保留');

      console.log('verify-stream-attach-oversize-skip: ok');
    } finally {
      await app.close();
      await closeDb();
    }
  });
}

void main().catch((error: unknown) => {
  console.error('verify-stream-attach-oversize-skip: failed');
  console.error(error);
  process.exitCode = 1;
});
