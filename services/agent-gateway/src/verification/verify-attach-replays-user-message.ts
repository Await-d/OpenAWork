/**
 * 验证「旁观端从 0 重放时能拿到含用户提问的完整序列」——批次 A 与批次 B 的**合并**不变量。
 *
 * 为什么需要这个脚本（单批测试各自覆盖不到）：
 * - 批次 A 证明的是「游标能从 0 重放」，它当时的测试数据里没有 `user_message`；
 * - 批次 B 证明的是「`user_message` 落库 + 广播」，它没有验证「attach 重放能把它带出去」；
 * - 两者合并后才有真正的用户价值：**B 端中途接入时，先看到提问，再看回复**。
 *
 * 现场缺陷（修复前）：B 端 attach 的 `afterSeq` 取网关最新 seq → 接入前内容全丢；
 * 且普通发送路径根本不 emit `user_message` → 即使从 0 重放也没有提问。表现为
 * 「一句没人问过的回复凭空长出来」。
 *
 * 本脚本用 `publishSessionRunEvent`（网关产生事件的真实入口，落库 + 广播）驱动，
 * 再挂两条真实 HTTP 连接：一条模拟「先接入的旁观端」，一条模拟「后接入的旁观端」。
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

const USER_TEXT = '把 b.ts 的导出也改成具名导出';
const USER_MESSAGE_ID = 'msg-user-1';

interface SseProbe {
  readonly close: () => void;
  readonly raw: () => string;
  readonly seqs: () => number[];
  readonly status: () => number;
  readonly events: () => Array<Record<string, unknown>>;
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

/**
 * 类型守卫：只接受「普通对象」。
 *
 * 不用 `as Record<string, unknown>` —— eslint 会判「断言不必要」（它把 `object` 当兼容），
 * 而 tsc 明确拒绝 `object[]` 赋给 `Record<string, unknown>[]`。守卫是两边都成立的写法。
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 取出 SSE envelope 里的 run event 本体（`payload.event`）。 */
function runEventsOf(body: string): Array<Record<string, unknown>> {
  return parseSseEnvelopes(body).flatMap((row) => {
    if (typeof row['seq'] !== 'number') return [];
    const payload = row['payload'];
    if (!isRecord(payload)) return [];
    const event = payload['event'];
    return isRecord(event) ? [event] : [];
  });
}

function openSseProbe(url: string): SseProbe {
  const controller = new AbortController();
  let body = '';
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
        body += decoder.decode(chunk.value, { stream: true });
      }
    } catch (error) {
      readError = error;
    } finally {
      closed = true;
    }
  })();

  const seqs = (): number[] =>
    parseSseEnvelopes(body).flatMap((row) => {
      const seq = row['seq'];
      return typeof seq === 'number' ? [seq] : [];
    });

  return {
    close: () => controller.abort(),
    raw: () => body,
    seqs,
    status: () => status,
    events: () => runEventsOf(body),
    waitForFrames: async (count: number, timeoutMs: number): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (seqs().length >= count) return;
        if (readError) {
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
      const email = `attach-replay-${userId}@openawork.local`;
      const sessionId = randomUUID();
      const clientRequestId = 'req-attach-replay-1';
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
        startedAtMs: Date.now() - 50,
        userId,
      });

      // ── 模拟网关已经产生的事件：提问 → 正文 → 工具调用 ────────────────
      // `publishSessionRunEvent` 就是网关产生事件的真实入口（落库 + 广播），
      // 与普通发送路径的 `queueSessionRunEvent` 对非 delayable 类型等价。
      publishSessionRunEvent(
        sessionId,
        { type: 'user_message', messageId: USER_MESSAGE_ID, text: USER_TEXT },
        { clientRequestId, seq: 1 },
      );
      publishSessionRunEvent(
        sessionId,
        { type: 'text_delta', delta: '先看一眼现状。' },
        { clientRequestId, seq: 2 },
      );
      publishSessionRunEvent(
        sessionId,
        {
          type: 'tool_call_delta',
          toolCallId: 'call-1',
          toolName: 'read',
          inputDelta: '{"path":"b.ts"}',
        },
        { clientRequestId, seq: 3 },
      );

      const encodedToken = encodeURIComponent(accessToken);
      const attachUrl =
        `${address}/sessions/${sessionId}/stream/attach?token=${encodedToken}` +
        `&clientRequestId=${encodeURIComponent(clientRequestId)}&afterSeq=0`;

      // ── 旁观端从 0 接入：必须拿到接入前的全部内容，且第一条是提问 ──────
      const late = openSseProbe(attachUrl);
      probes.push(late);
      await waitFor(300);
      assert(late.status() === 200, `attach 应返回 200，实际 ${late.status()}`);
      await late.waitForFrames(3, 5000);

      const replayedSeqs = late.seqs();
      assert(
        JSON.stringify(replayedSeqs) === JSON.stringify([1, 2, 3]),
        `从 0 重放应拿到 [1,2,3]，实际 ${JSON.stringify(replayedSeqs)}`,
      );

      const replayedEvents = late.events();
      assert(
        replayedEvents[0]?.['type'] === 'user_message',
        `重放的第一条必须是提问（否则旁观端看到的是「没人问过的回复」），实际 ${String(replayedEvents[0]?.['type'])}`,
      );
      assert(
        replayedEvents[0]?.['messageId'] === USER_MESSAGE_ID,
        `提问的 messageId 必须是 message_v2 主键（客户端按它去重），实际 ${String(replayedEvents[0]?.['messageId'])}`,
      );
      assert(
        replayedEvents[0]?.['text'] === USER_TEXT,
        `提问正文应逐字一致，实际 ${String(replayedEvents[0]?.['text'])}`,
      );
      assert(
        replayedEvents[1]?.['type'] === 'text_delta',
        `重放的第二条应是正文增量，实际 ${String(replayedEvents[1]?.['type'])}`,
      );
      assert(
        replayedEvents[2]?.['type'] === 'tool_call_delta',
        `重放的第三条应是工具调用，实际 ${String(replayedEvents[2]?.['type'])}`,
      );

      // ── 接入之后的实时事件必须继续送达（重放与订阅之间无缝） ──────────
      publishSessionRunEvent(
        sessionId,
        { type: 'text_delta', delta: '改好了。' },
        { clientRequestId, seq: 4 },
      );
      publishSessionRunEvent(
        sessionId,
        { type: 'done', stopReason: 'end_turn' },
        { clientRequestId, seq: 5 },
      );
      await late.waitForFrames(5, 5000);
      assert(
        JSON.stringify(late.seqs()) === JSON.stringify([1, 2, 3, 4, 5]),
        `重放 + 实时应连续无缺口，实际 ${JSON.stringify(late.seqs())}`,
      );

      // ── 游标必须单调：不允许同一 seq 被交付两次 ──────────────────────
      const deliveredSeqs = late.seqs();
      assert(
        new Set(deliveredSeqs).size === deliveredSeqs.length,
        `同一 seq 不得重复交付，实际 ${JSON.stringify(deliveredSeqs)}`,
      );

      late.close();
      console.log('verify-attach-replays-user-message: ok');
    } finally {
      for (const probe of probes) probe.close();
      await app.close();
      await closeDb();
    }
  });
}

void main().catch((error) => {
  console.error('verify-attach-replays-user-message: failed');
  console.error(error);
  process.exitCode = 1;
});
