/**
 * 验证「多个客户端同时订阅同一条活跃流」时的扇出行为。
 *
 * 背景：用户报告「多端连接（多个页面 / 桌面端 + Web）时实时数据总有一端丢失」。
 * 网关侧有两套独立的订阅通道，必须分别验证：
 *   1. `GET /sessions/:id/stream/attach?clientRequestId=…`（聊天页 SSE）
 *   2. `GET /sessions/:id/stream/multi-attach`（团队页 SSE，跨 clientRequestId）
 *
 * 两者都建立在 `subscribeSessionRunEvents`（`Map<sessionId, Set<handler>>`）之上，
 * 本脚本用**真实 HTTP 连接**（而不是 `app.inject`）同时挂两条订阅，然后发布实时
 * 事件，断言两端收到完全相同的 seq 序列。若这里失败，说明网关的扇出本身有问题；
 * 若这里通过，则「某一端丢失」的原因在客户端（连接数上限 / attach 准入 / 渲染）。
 */
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import authPlugin from '../infra/auth.js';
import { closeDb, connectDb, migrate, sqliteRun } from '../infra/db.js';
import requestWorkflowPlugin from '../runtime/request-workflow.js';
import { streamRoutes } from '../routes/stream-routes-plugin.js';
import { sessionsRoutes } from '../routes/sessions.js';
import { publishSessionRunEvent } from '../session/session-run-events.js';
import { upsertSessionRuntimeThread } from '../session/session-runtime-thread-store.js';
import { assert, withTempEnv } from './task-verification-helpers.js';

interface SseProbe {
  readonly buffer: () => string;
  readonly close: () => void;
  readonly closed: () => boolean;
  readonly frameCount: () => number;
  readonly seqs: () => number[];
  readonly status: () => number;
  readonly waitForFrames: (count: number, timeoutMs: number) => Promise<void>;
}

function parseSseEnvelopes(body: string): Array<Record<string, unknown>> {
  return body
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim())
    .filter((line) => line.length > 0 && line !== '[DONE]')
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as Record<string, unknown>];
      } catch {
        return [];
      }
    });
}

function countDataFrames(body: string): Array<Record<string, unknown>> {
  return parseSseEnvelopes(body).filter((row) => typeof row['seq'] === 'number');
}

function openSseProbe(url: string): SseProbe {
  const controller = new AbortController();
  let buffer = '';
  let status = 0;
  let closed = false;
  let readError: unknown = null;

  void (async () => {
    try {
      const response = await fetch(url, { signal: controller.signal });
      status = response.status;
      if (!response.body) {
        closed = true;
        return;
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
      }
    } catch (error) {
      readError = error;
    } finally {
      closed = true;
    }
  })();

  const seqs = (): number[] =>
    countDataFrames(buffer).flatMap((row) => {
      const seq = row['seq'];
      return typeof seq === 'number' ? [seq] : [];
    });

  return {
    buffer: () => buffer,
    close: () => controller.abort(),
    closed: () => closed,
    frameCount: () => seqs().length,
    seqs,
    status: () => status,
    waitForFrames: async (count: number, timeoutMs: number): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (seqs().length >= count) return;
        if (readError) {
          // 非 Error 的拒绝值（字符串 / 对象）无法可靠 stringify，统一归一成固定文案。
          throw readError instanceof Error ? readError : new Error('SSE 读取失败');
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error(
        `等待 ${count} 帧超时（实际 ${seqs().length} 帧，status=${status}，closed=${closed}）`,
      );
    },
  };
}

async function waitFor(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function main(): Promise<void> {
  await withTempEnv({ DATABASE_URL: ':memory:' }, async () => {
    await connectDb();
    await migrate();

    const app = Fastify();
    await app.register(websocket);
    await app.register(requestWorkflowPlugin);
    await app.register(authPlugin);
    await app.register(sessionsRoutes);
    await app.register(streamRoutes);
    await app.ready();

    const probes: SseProbe[] = [];
    try {
      const address = await app.listen({ host: '127.0.0.1', port: 0 });
      const userId = randomUUID();
      const email = `fanout-${userId}@openawork.local`;
      const sessionId = randomUUID();
      const clientRequestId = 'req-fanout-1';
      const startedAtMs = Date.now() - 50;
      const accessToken = app.jwt.sign({ sub: userId, email });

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
        clientRequestId,
        heartbeatAtMs: Date.now(),
        sessionId,
        startedAtMs,
        userId,
      });

      const encodedToken = encodeURIComponent(accessToken);
      const attachUrl =
        `${address}/sessions/${sessionId}/stream/attach?token=${encodedToken}` +
        `&clientRequestId=${encodeURIComponent(clientRequestId)}&afterSeq=0`;

      // ── 场景 1：两个客户端同时 attach 同一条活跃流（聊天页 SSE） ──
      const first = openSseProbe(attachUrl);
      const second = openSseProbe(attachUrl);
      probes.push(first, second);
      await waitFor(300);
      assert(first.status() === 200, `第一个 attach 连接应返回 200，实际 ${first.status()}`);
      assert(second.status() === 200, `第二个 attach 连接应返回 200，实际 ${second.status()}`);

      for (let seq = 1; seq <= 5; seq += 1) {
        publishSessionRunEvent(
          sessionId,
          { type: 'text_delta', delta: `片段${seq}`, eventId: `fanout:evt:${seq}` },
          { clientRequestId, seq },
        );
      }

      await first.waitForFrames(5, 5000);
      await second.waitForFrames(5, 5000);
      const firstSeqs = first.seqs();
      const secondSeqs = second.seqs();
      assert(
        JSON.stringify(firstSeqs) === JSON.stringify([1, 2, 3, 4, 5]),
        `第一个连接应收到 [1..5]，实际 ${JSON.stringify(firstSeqs)}`,
      );
      assert(
        JSON.stringify(secondSeqs) === JSON.stringify([1, 2, 3, 4, 5]),
        `第二个连接应收到 [1..5]，实际 ${JSON.stringify(secondSeqs)}`,
      );

      // 一端主动断开，不得影响另一端继续收流。
      second.close();
      await waitFor(150);
      publishSessionRunEvent(
        sessionId,
        { type: 'text_delta', delta: '片段6', eventId: 'fanout:evt:6' },
        { clientRequestId, seq: 6 },
      );
      await first.waitForFrames(6, 5000);
      assert(
        JSON.stringify(first.seqs()) === JSON.stringify([1, 2, 3, 4, 5, 6]),
        `对端断开后第一个连接应继续收到 seq 6，实际 ${JSON.stringify(first.seqs())}`,
      );

      // 终态事件应让两端都正常收尾（这里只剩第一条连接）。
      publishSessionRunEvent(
        sessionId,
        { type: 'done', stopReason: 'end_turn', eventId: 'fanout:evt:7' },
        { clientRequestId, seq: 7 },
      );
      await first.waitForFrames(7, 5000);
      first.close();

      // ── 场景 2：两个客户端同时 multi-attach（团队页 SSE，跨 clientRequestId） ──
      const multiUrl = `${address}/sessions/${sessionId}/stream/multi-attach?token=${encodedToken}&afterSeq=0`;
      const multiFirst = openSseProbe(multiUrl);
      const multiSecond = openSseProbe(multiUrl);
      probes.push(multiFirst, multiSecond);
      await waitFor(300);
      assert(
        multiFirst.status() === 200,
        `第一个 multi-attach 连接应返回 200，实际 ${multiFirst.status()}`,
      );
      assert(
        multiSecond.status() === 200,
        `第二个 multi-attach 连接应返回 200，实际 ${multiSecond.status()}`,
      );
      await multiFirst.waitForFrames(7, 5000);
      await multiSecond.waitForFrames(7, 5000);

      for (let seq = 8; seq <= 10; seq += 1) {
        publishSessionRunEvent(
          sessionId,
          { type: 'text_delta', delta: `片段${seq}`, eventId: `fanout:evt:${seq}` },
          { clientRequestId, seq },
        );
      }
      await multiFirst.waitForFrames(10, 5000);
      await multiSecond.waitForFrames(10, 5000);
      assert(
        JSON.stringify(multiFirst.seqs()) === JSON.stringify([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]),
        `第一个 multi-attach 应收到 [1..10]，实际 ${JSON.stringify(multiFirst.seqs())}`,
      );
      assert(
        JSON.stringify(multiSecond.seqs()) === JSON.stringify([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]),
        `第二个 multi-attach 应收到 [1..10]，实际 ${JSON.stringify(multiSecond.seqs())}`,
      );

      multiFirst.close();
      multiSecond.close();
      console.log('verify-stream-multi-client-fanout: ok');
    } finally {
      for (const probe of probes) probe.close();
      await app.close();
      await closeDb();
    }
  });
}

void main().catch((error) => {
  console.error('verify-stream-multi-client-fanout: failed');
  console.error(error);
  process.exitCode = 1;
});
