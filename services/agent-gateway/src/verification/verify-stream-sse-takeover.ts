/**
 * verify-stream-sse-takeover.ts — 验收「同一轮已在跑时，SSE 回退能否实时续接」
 *
 * 复现的用户现象：
 *   1. 主链路的 WS 在长工具执行期间断开（网络抖动 / 唤醒 / 代理）；
 *   2. 前端 `ws.onclose` → `startSse()` 用**同一 clientRequestId** 回退到
 *      `GET /sessions/:id/stream/sse`；
 *   3. 网关此时对该 clientRequestId 已有在跑的 execution（`owner === false`），
 *      `handleStreamRequest` 会 `await reservation.execution`——也就是**等整轮跑完**
 *      才重放。等待期间只有 10s 一次的心跳 `: keepalive`，**没有任何 run event**；
 *   4. 用户在界面上看到的就是「命令还在执行、之后什么都没有」，只能整页刷新
 *      （刷新走 recovery 快照，所以立刻正常）。
 *
 * 本脚本断言的是第 3 步：**同一轮在跑时，SSE 回退必须在等待期间实时收到新事件**。
 * 修复前该断言失败（收到 0 个 run event）；修复后必须通过。
 *
 * 断言策略：占住单飞锁 → 建 SSE → 等待期间 publish 一条 `tool_result`
 * （正是「命令执行完了」那一刻网关会做的事）→ 观察 2.5s 内是否收到它。
 * 心跳是 10s 一次，因此这 2.5s 窗口内除 run event 之外不会有任何帧，
 * 「收到 tool_result」只可能来自实时续接。
 */

import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import authPlugin from '../infra/auth.js';
import { closeDb, connectDb, migrate, sqliteRun } from '../infra/db.js';
import requestWorkflowPlugin from '../runtime/request-workflow.js';
import { reserveInFlightStreamRequest } from '../routes/stream-cancellation.js';
import { streamRoutes } from '../routes/stream-routes-plugin.js';
import { sessionsRoutes } from '../routes/sessions.js';
import { publishSessionRunEvent } from '../session/session-run-events.js';
import { assert, withTempEnv } from './task-verification-helpers.js';

const TAKEOVER_TOOL_CALL_ID = 'call-sse-takeover-1';
/** 等待窗口：必须显著小于 10s 心跳，否则无法区分「实时续接」与「心跳」以外的东西。 */
const OBSERVE_WINDOW_MS = 2_500;
/** publish 工具结果的时刻（连接建立后的一小段延迟，模拟「命令刚好跑完」）。 */
const PUBLISH_DELAY_MS = 600;

async function collectStreamText(input: {
  controller: AbortController;
  response: Response;
  windowMs: number;
}): Promise<string> {
  const body = input.response.body;
  assert(body !== null, 'SSE 响应应当有 body');
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  const timer = setTimeout(() => input.controller.abort(), input.windowMs);
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += decoder.decode(chunk.value, { stream: true });
    }
  } catch (error) {
    // 观测窗口用 abort 收尾，属于预期路径；其余错误必须暴露出来。
    if (!(error instanceof Error) || error.name !== 'AbortError') {
      throw error;
    }
  } finally {
    clearTimeout(timer);
  }
  return text;
}

function step(label: string): void {
  if (process.env['VERIFY_TRACE'] === '1') {
    process.stderr.write(`[sse-takeover] ${label}\n`);
  }
}

async function main(): Promise<void> {
  await withTempEnv({ DATABASE_URL: ':memory:' }, async () => {
    step('connecting db');
    await connectDb();
    step('migrating');
    await migrate();
    step('migrated');

    const app = Fastify();
    await app.register(requestWorkflowPlugin);
    await app.register(authPlugin);
    await app.register(sessionsRoutes);
    await app.register(streamRoutes);
    await app.ready();

    const userId = randomUUID();
    const email = `sse-takeover-${userId}@openawork.local`;
    const sessionId = randomUUID();
    const clientRequestId = 'req-sse-takeover-1';
    const accessToken = app.jwt.sign({ sub: userId, email });

    let resolveHeld: ((value: { statusCode: number }) => void) | null = null;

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

      // 模拟「主链路（WS）已经持有这一轮的单飞锁，并且还在跑」。
      // execution 永不自行 resolve —— 由本脚本在收尾时手动 resolve。
      const held = reserveInFlightStreamRequest({ clientRequestId, sessionId, userId });
      assert(held.owner === true, '首次登记应成为 owner');
      resolveHeld = held.resolve;

      step('listening');
      await app.listen({ host: '127.0.0.1', port: 0 });
      step('listened');
      const address = app.server.address();
      assert(address !== null && typeof address === 'object', 'Fastify 应当已绑定到具体端口');
      const url =
        `http://127.0.0.1:${address.port}/sessions/${sessionId}/stream/sse` +
        `?token=${encodeURIComponent(accessToken)}` +
        `&clientRequestId=${encodeURIComponent(clientRequestId)}` +
        '&afterSeq=0&message=hello&model=default';

      const controller = new AbortController();
      step(`fetching ${url}`);
      const response = await fetch(url, { signal: controller.signal });
      step(`fetched status=${response.status}`);
      assert(response.status === 200, `SSE 应握手成功，实际 ${response.status}`);

      // 连接已建立（响应头已下发），此刻主链路仍在跑 → 网关进入 owner=false 等待。
      await new Promise<void>((resolve) => setTimeout(resolve, PUBLISH_DELAY_MS));

      // 「命令执行完了」：网关在工具收尾时会 publish 这条事件。
      publishSessionRunEvent(
        sessionId,
        {
          type: 'tool_result',
          clientRequestId,
          toolCallId: TAKEOVER_TOOL_CALL_ID,
          toolName: 'bash',
          isError: false,
          output: { ok: true },
          eventId: 'run-sse-takeover:evt:1',
          occurredAt: Date.now(),
        },
        { clientRequestId, seq: 1 },
      );

      step('collecting stream text');
      const text = await collectStreamText({
        controller,
        response,
        windowMs: OBSERVE_WINDOW_MS,
      });
      step(`collected ${text.length} chars: ${JSON.stringify(text)}`);
      controller.abort();

      assert(
        text.includes(TAKEOVER_TOOL_CALL_ID),
        [
          'SSE 回退在「同一轮仍在跑」期间没有收到任何实时事件。',
          `等待 ${OBSERVE_WINDOW_MS}ms 内实际收到：${JSON.stringify(text.slice(0, 400))}`,
          '期望：网关在 owner=false 的等待期就订阅 run events 并转发，',
          '而不是 await 整轮结束再重放（后者会让长工具执行期间界面完全静默，',
          '用户只能整页刷新）。',
        ].join('\n'),
      );
    } finally {
      step('cleaning up');
      resolveHeld?.({ statusCode: 200 });
      // 那条「在跑」的执行在本脚本里是人为占位的，真实流程中它会自己收尾；验收脚本
      // 不等它（无上游凭据时可能永远不结束），给 close 一个有界收尾。
      void app.close().catch(() => undefined);
      await new Promise<void>((resolve) => setTimeout(resolve, 200));
      await closeDb();
    }
  });
}

void main().then(
  () => {
    console.log('[verify-stream-sse-takeover] OK');
  },
  (error: unknown) => {
    console.error('[verify-stream-sse-takeover] FAILED');
    console.error(error);
    process.exitCode = 1;
  },
);
