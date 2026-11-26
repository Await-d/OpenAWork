/**
 * stream-takeover.ts — 「同一轮已在别处跑」时接管事件流
 *
 * 为什么需要这个模块：
 *
 * 客户端的主链路是 WS（`GET /sessions/:id/stream`），WS 一断就回退到
 * `GET /sessions/:id/stream/sse`，**携带同一个 `clientRequestId`**。网关此时
 * `reserveInFlightStreamRequest` 返回 `owner === false`（单飞锁已被那条还活着的
 * 执行持有）。修复前这里只有一句 `await reservation.execution`——也就是**等整轮
 * 跑完**才重放，等待期间除 10s 一次的心跳 `: keepalive` 之外什么都没有。
 *
 * 于是只要 WS 在一轮长工具执行（bash 跑几分钟 / 等审批 / 长思考）期间断一次，
 * 界面就会停在「命令执行中」完全静默，直到整轮结束才一次性刷出全部内容；用户唯一
 * 的出路是整页刷新（刷新走 recovery 快照，所以立刻正常）。这就是「连续对话几分钟
 * 后卡在执行命令上、刷新才好」的直接成因。
 *
 * 本模块把这段等待改成真正的**接管**：先同步重放游标之后已落库的事件，再订阅
 * `session_run_events` 把实时事件按 seq 顺序转发，直到本轮出现终态 bookend 或
 * 那条执行自己 settle。
 *
 * 两条实现不变量：
 * - **重放与订阅之间不得有 await**：两者都是同步操作，Node 单线程下不会插入别的
 *   publish，因此既不会漏事件，也不需要缓冲区去重（事后再补一次重放的写法会让同一
 *   批事件被转发两遍，客户端只能靠 eventId 兜底）。
 * - **只有 `bookend.terminal === true` 才算本轮结束**：`done: tool_use` 是
 *   `tool_handoff`（terminal=false），同一 `clientRequestId` 的下一轮马上就接着跑，
 *   在这里收尾会把工具调用之后的全部输出再次丢掉。
 */

import type { RunEvent } from '@openAwork/shared';
import { deriveRunEventBookend } from '../session/run-event-envelope.js';
import {
  subscribeSessionRunEvents,
  type PublishRunEventMeta,
} from '../session/session-run-events.js';
import { replayPersistedAssistantResponse } from './stream-replay.js';
import {
  toStreamStopReason,
  type HandleStreamResult,
  type StreamStopReason,
} from './stream-types.js';

export interface InFlightStreamTakeoverInput {
  /** 客户端已消费到的游标（`afterSeq`），接管从它之后开始。 */
  afterSeq: number;
  clientRequestId: string;
  /** 那条已经在跑的执行的 settle 信号（`reserveInFlightStreamRequest` 的 execution）。 */
  execution: Promise<{ statusCode: number }>;
  runId: string;
  sessionId: string;
  /** 客户端断开信号；省略时只由「本轮终结 / 执行 settle」收尾。 */
  signal?: AbortSignal;
  userId: string;
  writeChunk: (chunk: RunEvent) => void;
}

function resolveBookendStopReason(event: RunEvent): StreamStopReason {
  const bookend = deriveRunEventBookend(event);
  if (!bookend) return 'end_turn';
  if (bookend.kind === 'run_failed') return 'error';
  // `interaction_wait` / `interaction_resumed` 两个变体没有 `stopReason`，
  // 它们也都不是终态；走到这里只能是兜底，按正常收尾处理。
  if (!('stopReason' in bookend)) return 'end_turn';
  return toStreamStopReason(bookend.stopReason) ?? 'end_turn';
}

function isTerminalEvent(event: RunEvent): boolean {
  return deriveRunEventBookend(event)?.terminal === true;
}

/**
 * 重放游标之后已落库的事件；返回 `null` 表示「这一轮还没终结，需要继续等实时事件」。
 */
function replayPersistedTail(input: InFlightStreamTakeoverInput): HandleStreamResult | null {
  const stopReason = replayPersistedAssistantResponse({
    afterSeq: input.afterSeq,
    clientRequestId: input.clientRequestId,
    runId: input.runId,
    sessionId: input.sessionId,
    userId: input.userId,
    writeChunk: input.writeChunk,
  });
  if (stopReason === false) return null;
  return { statusCode: 200, stopReason };
}

/**
 * 接管一条正在别处运行的流：重放 + 订阅，直到本轮终结。
 *
 * 返回的 `statusCode` 恒为 200（除非执行本身 reject），因为事件已经按原顺序转发
 * 给客户端了；真正的失败信息在 `error` 事件里，客户端据此渲染错误条。
 */
export function takeoverInFlightStream(
  input: InFlightStreamTakeoverInput,
): Promise<HandleStreamResult> {
  // 先同步补齐历史：若这一轮在我们建立连接之前就已经跑完，这里直接拿到终态。
  const replayed = replayPersistedTail(input);
  if (replayed) return Promise.resolve(replayed);

  return new Promise<HandleStreamResult>((resolve) => {
    let settled = false;
    let lastSeq = Math.max(0, input.afterSeq);
    let unsubscribe: (() => void) | null = null;

    const finish = (result: HandleStreamResult): void => {
      if (settled) return;
      settled = true;
      unsubscribe?.();
      unsubscribe = null;
      input.signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };

    const onAbort = (): void => {
      finish({ statusCode: 200, stopReason: 'cancelled' });
    };

    const forward = (event: RunEvent, meta: PublishRunEventMeta | undefined): void => {
      if (settled) return;
      const seq = typeof meta?.seq === 'number' ? meta.seq : null;
      if (seq !== null) {
        // `afterSeq` 是排他游标：重放已覆盖的行不再转发，避免 thinking/text 被累加两遍。
        if (seq <= lastSeq) return;
        lastSeq = seq;
      }
      // 与 `stream.ts` 的 `emitChunk` 同一写法：条件展开才能同时满足 union 里
      // 带 / 不带 `cursor` 的两种 chunk 形状。
      input.writeChunk({
        ...event,
        ...(seq === null ? {} : { cursor: { clientRequestId: input.clientRequestId, seq } }),
      });
      if (isTerminalEvent(event)) {
        finish({ statusCode: 200, stopReason: resolveBookendStopReason(event) });
      }
    };

    // 重放与订阅之间没有 await：单线程下不会插进别的 publish，既不会漏也不会重。
    unsubscribe = subscribeSessionRunEvents(input.sessionId, (event, meta) => {
      // 只接管本请求的事件；同一会话里别的 clientRequestId（比如另一条并发轮次、
      // 子代理唤醒）不属于这条连接。
      if (
        typeof meta?.clientRequestId === 'string' &&
        meta.clientRequestId.length > 0 &&
        meta.clientRequestId !== input.clientRequestId
      ) {
        return;
      }
      forward(event, meta);
    });

    if (input.signal) {
      if (input.signal.aborted) {
        finish({ statusCode: 200, stopReason: 'cancelled' });
        return;
      }
      input.signal.addEventListener('abort', onAbort, { once: true });
    }

    // 执行 settle = 这一轮彻底结束（含「终态事件没能发出来」的异常路径）。
    // 此时再同步重放一次游标之后的内容，把收尾事件补齐，避免连接悬空到客户端超时。
    void input.execution.then(
      () => {
        if (settled) return;
        const tail = replayPersistedTail({ ...input, afterSeq: lastSeq });
        finish(tail ?? { statusCode: 200 });
      },
      () => {
        // 执行本身 reject：事件里通常已有 error，这里只做连接收尾。
        finish({ statusCode: 500 });
      },
    );
  });
}
