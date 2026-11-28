import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { runAttachEventStream } from '../../routes/attach-event-stream.js';
import type { ReplayEvent } from '../../session/session-run-event-replay.js';
import { RUN_EVENT_MAX_BYTES } from '../../session/run-event-size-budget.js';

const event = (cursor: number): ReplayEvent => ({
  event: { type: 'text_delta', delta: String(cursor) },
  cursor,
  clientRequestId: 'request',
});
function harness() {
  const response = Object.assign(new EventEmitter(), {
    destroyed: false,
    writableEnded: false,
    write: vi.fn((_frame: string) => true),
    end: vi.fn(() => {
      response.writableEnded = true;
    }),
    destroy: vi.fn(() => {
      response.destroyed = true;
    }),
  });
  const request = Object.assign(new EventEmitter(), { aborted: false });
  const encode = (entry: ReplayEvent) =>
    `id: ${entry.cursor}\ndata: ${JSON.stringify(entry.event)}\n\n`;
  return {
    response,
    request,
    input: {
      reply: { raw: response } as unknown as FastifyReply,
      request: { raw: request } as unknown as FastifyRequest,
      after: 0,
      encode,
    },
  };
}
afterEach(() => vi.useRealTimers());

describe('attach event stream pump', () => {
  /**
   * 超限事件必须**跳过**，而不是终结整条流。
   *
   * 历史行为是置 `sizeFailure` 并结束连接，于是该轮之后的所有输出全部丢失，
   * 而且超限行永久留在 `session_run_events` 里 —— 之后每次重连都会在同一条上
   * 失败，用户只能整页刷新。典型来源是带截图 base64 的 `tool_result`（一张 1MB
   * 的图就超预算），把它当成「致命错误」等于让一张截图废掉整轮的实时通道。
   *
   * 现在的不变量：不编码、不写错误帧、不取消订阅、游标只推进到真正送达的事件上。
   */
  it('skips an oversized live event and keeps delivering later events', async () => {
    const h = harness();
    const encode = vi.fn(h.input.encode);
    const unsubscribe = vi.fn();
    let emit: ((entry: ReplayEvent) => void) | undefined;
    const pending = runAttachEventStream({
      ...h.input,
      encode,
      createReader: () => () => ({ events: [], nextCursor: 0, more: false }),
      subscribe: (callback) => {
        emit = callback;
        return unsubscribe;
      },
      endsStream: (entry) => entry.cursor === 2,
    });
    await Promise.resolve();

    emit?.({
      ...event(1),
      event: { type: 'text_delta', delta: 'x'.repeat(RUN_EVENT_MAX_BYTES + 1) },
    });
    await Promise.resolve();
    // 超预算的事件连编码都不该走到。
    expect(encode).not.toHaveBeenCalled();
    // 跳过 ≠ 终止：订阅仍在，流还在等后续事件。
    expect(unsubscribe).not.toHaveBeenCalled();

    emit?.(event(2));
    const result = await pending;
    expect(result).toMatchObject({ reason: 'terminal_event', lastCursor: 2 });
    const frames = h.response.write.mock.calls.map(([frame]) => frame).join('');
    expect(frames).toContain('id: 2');
    expect(frames).not.toContain('ATTACH_EVENT_TOO_LARGE');
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  /** 同上：重放里的超限行也要跳过，继续把后续行送到客户端。 */
  it('skips an oversized replay row instead of ending the stream', async () => {
    const h = harness();
    const result = await runAttachEventStream({
      ...h.input,
      createReader: () => () => ({
        events: [
          {
            ...event(1),
            event: { type: 'text_delta', delta: 'x'.repeat(RUN_EVENT_MAX_BYTES + 1) },
          },
          event(2),
        ],
        nextCursor: 2,
        more: false,
      }),
      endFrame: () => 'event: attach-replay-end\n\n',
    });

    expect(result).toMatchObject({ reason: 'replay_complete', lastCursor: 2 });
    const frames = h.response.write.mock.calls.map(([frame]) => frame).join('');
    expect(frames).toContain('id: 2');
    expect(frames).not.toContain('id: 1');
    expect(frames).toContain('attach-replay-end');
    expect(frames).not.toContain('ATTACH_EVENT_TOO_LARGE');
  });

  it('yields between replay pages and deduplicates concurrent live events', async () => {
    const h = harness();
    let emit: ((entry: ReplayEvent) => void) | undefined;
    let page = 0;
    const unsubscribe = vi.fn();
    const read = vi.fn(() => {
      page += 1;
      if (page === 1) {
        setImmediate(() => {
          emit?.(event(2));
          emit?.(event(3));
        });
        return { events: [event(1)], nextCursor: 1, more: true };
      }
      return { events: [event(2)], nextCursor: 2, more: false };
    });
    const result = await runAttachEventStream({
      ...h.input,
      createReader: () => read,
      subscribe: (callback) => {
        emit = callback;
        return unsubscribe;
      },
      endsStream: (entry) => entry.cursor === 3,
    });
    expect(h.response.write.mock.calls.map(([frame]) => frame.match(/id: (\d+)/)?.[1])).toEqual([
      '1',
      '2',
      '3',
    ]);
    expect(result).toMatchObject({ reason: 'terminal_event', lastCursor: 3 });
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(h.response.listenerCount('close')).toBe(0);
    expect(h.request.listenerCount('aborted')).toBe(0);
  });

  it('write=false waits for drain without resending or treating it as failure', async () => {
    const h = harness();
    h.response.write.mockReturnValueOnce(false);
    const pending = runAttachEventStream({
      ...h.input,
      createReader: () => () => ({ events: [event(1), event(2)], nextCursor: 2, more: false }),
    });
    expect(h.response.write).toHaveBeenCalledTimes(1);
    h.response.emit('drain');
    expect(await pending).toMatchObject({ reason: 'replay_complete', lastCursor: 2 });
    expect(h.response.write).toHaveBeenCalledTimes(2);
    expect(h.response.listenerCount('drain')).toBe(0);
  });

  it.each(['close', 'error'] as const)(
    'response %s cancels backpressure and unsubscribes without another query',
    async (kind) => {
      const h = harness();
      const unsubscribe = vi.fn();
      h.response.write.mockReturnValue(false);
      const read = vi.fn(() => ({ events: [event(1)], nextCursor: 1, more: true }));
      const pending = runAttachEventStream({
        ...h.input,
        createReader: () => read,
        subscribe: () => unsubscribe,
      });
      h.response.emit(kind);
      const result = await pending;
      expect(result.reason).toBe(kind === 'close' ? 'client_closed' : 'response_error');
      expect(read).toHaveBeenCalledOnce();
      expect(unsubscribe).toHaveBeenCalledOnce();
      expect(h.response.listenerCount('drain')).toBe(0);
      expect(h.response.listenerCount('error')).toBe(0);
    },
  );

  it('drain timeout ends only the stalled subscription', async () => {
    vi.useFakeTimers();
    const h = harness();
    const unsubscribe = vi.fn();
    h.response.write.mockReturnValue(false);
    const pending = runAttachEventStream({
      ...h.input,
      createReader: () => () => ({ events: [event(1)], nextCursor: 1, more: false }),
      subscribe: () => unsubscribe,
    });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await pending).toMatchObject({ reason: 'backpressure_timeout' });
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a replay read exception releases the listener and heartbeat lifecycle', async () => {
    const h = harness();
    const unsubscribe = vi.fn();
    const result = await runAttachEventStream({
      ...h.input,
      subscribe: () => unsubscribe,
      createReader: () => {
        throw new Error('read failed');
      },
    });
    expect(result.reason).toBe('replay_failed');
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(h.response.end).toHaveBeenCalledOnce();
  });

  it('bounds live buffering while replay is blocked on a slow client', async () => {
    const h = harness();
    let emit: ((entry: ReplayEvent) => void) | undefined;
    const unsubscribe = vi.fn();
    h.response.write.mockReturnValue(false);
    const pending = runAttachEventStream({
      ...h.input,
      createReader: () => () => ({ events: [event(1)], nextCursor: 1, more: false }),
      subscribe: (callback) => {
        emit = callback;
        return unsubscribe;
      },
    });
    for (let index = 2; index < 2100; index += 1) emit?.(event(index));
    expect(await pending).toMatchObject({ reason: 'pending_overflow' });
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(h.response.write).toHaveBeenCalledOnce();
  });
});
