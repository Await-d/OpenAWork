/**
 * attach 的排他游标（`afterSeq`）三源优先级。
 *
 * 游标必须表达「**本端**已经拥有到哪个 seq」，而不是「网关最新 seq」：
 * 1. 本页活跃流快照（sessionStorage）—— 本端发起过 / attach 过这条流；
 * 2. 本地恢复快照游标（`localCursor`）—— 本页刚用 /recovery 重建过本轮内容；
 * 3. 0 —— 本端既无快照也无恢复内容，从本轮第一条开始补。
 *
 * 旧实现用 `activeStream.lastSeq` 兜底，等于「网关产到哪就当我已读到哪」：另一端起轮
 * 时本端没有任何本轮内容却从最新 seq 接，接入前的正文与工具卡整段丢失（用户看到回复
 * 从中间开始）。反过来，新标签页打开正在跑的会话时若无条件用 0，而 recovery 已经重建
 * 出内容，同一段内容就会被拼两遍。两组用例分别锁住这两个方向。
 */
import { describe, expect, it, vi } from 'vitest';

import { attachActiveStreamSession } from './gateway-attach-stream.js';
import type {
  ActiveStreamSnapshot,
  AttachableActiveStream,
  AttachActiveStreamConnectionOptions,
  AttachActiveStreamSessionOptions,
  AttachEventSourceLike,
} from './useGatewayClient.js';

const SESSION_ID = 'session-cursor';

function makeActiveStream(overrides?: Partial<AttachableActiveStream>): AttachableActiveStream {
  return {
    clientRequestId: 'req-1',
    lastSeq: 20,
    sessionId: SESSION_ID,
    startedAtMs: 1_000,
    ...overrides,
  };
}

function makeSnapshot(overrides?: Partial<ActiveStreamSnapshot>): ActiveStreamSnapshot {
  return {
    clientRequestId: 'req-1',
    lastSeq: 7,
    sessionId: SESSION_ID,
    startedAt: 1_000,
    transport: 'attach-sse',
    ...overrides,
  };
}

/** 跑一次 attach，返回实际下发给 SSE 的 afterSeq（以及 syncActiveRequest 收到的快照）。 */
async function runAttach(input: {
  activeStream?: AttachableActiveStream | null;
  existingSnapshot?: ActiveStreamSnapshot | null;
  localCursor?: number | null;
}): Promise<{ requestedAfterSeq: number; syncedLastSeq: number | null }> {
  let currentActiveRequest: ActiveStreamSnapshot | null = input.existingSnapshot ?? null;
  let requestedAfterSeq = -1;

  const options: AttachActiveStreamSessionOptions = {
    callbacks: { onDelta: vi.fn(), onDone: vi.fn(), onError: vi.fn() },
    clearCallbacks: vi.fn(),
    closeExistingTransports: vi.fn(),
    connectEventSource: async (connection: AttachActiveStreamConnectionOptions) => {
      requestedAfterSeq = connection.requestedAfterSeq;
      return true;
    },
    gatewayUrl: 'https://gw.test',
    getCurrentActiveRequest: () => currentActiveRequest,
    getCurrentEventSource: () => null as AttachEventSourceLike | null,
    hasOpenTransports: () => false,
    isStopRequested: () => false,
    resetStopRequested: vi.fn(),
    sessionId: SESSION_ID,
    sessionsClient: {
      // 未显式给出时用默认活跃流：否则 attach 会走 no_active_stream 分支，
      // 断言 afterSeq 的用例全都拿不到 connectEventSource 的入参。
      getActiveStream: async () =>
        input.activeStream === undefined ? makeActiveStream() : input.activeStream,
    },
    setCallbacks: vi.fn(),
    setCurrentEventSource: vi.fn(),
    syncActiveRequest: (snapshot) => {
      currentActiveRequest = snapshot;
    },
    token: 'token-test',
    ...(input.localCursor === undefined ? {} : { localCursor: input.localCursor }),
  };

  const result = await attachActiveStreamSession(options);
  expect(result).toEqual({ status: 'attached' });
  return { requestedAfterSeq, syncedLastSeq: currentActiveRequest?.lastSeq ?? null };
}

describe('attachActiveStreamSession — 三源游标优先级', () => {
  it('本页有同一 clientRequestId 的快照时以它为准（既有语义不变）', async () => {
    const { requestedAfterSeq } = await runAttach({
      existingSnapshot: makeSnapshot({ lastSeq: 7 }),
      // 恢复游标更小也不该被采用：快照才是「本端已消费到哪」的权威。
      localCursor: 3,
    });

    expect(requestedAfterSeq).toBe(7);
  });

  it('快照的 lastSeq 超过服务端高水位时按高水位收敛', async () => {
    const { requestedAfterSeq } = await runAttach({
      existingSnapshot: makeSnapshot({ lastSeq: 99 }),
      activeStream: makeActiveStream({ lastSeq: 20 }),
    });

    expect(requestedAfterSeq).toBe(20);
  });

  it('本页没有该流快照时用本地恢复游标（另一端起轮 / 新标签页）', async () => {
    const { requestedAfterSeq } = await runAttach({
      existingSnapshot: null,
      localCursor: 12,
    });

    // 关键回归：绝不能是 activeStream.lastSeq（20），那会跳过 seq 13~20 的内容。
    expect(requestedAfterSeq).toBe(12);
  });

  it('本地恢复游标同样按服务端高水位收敛', async () => {
    const { requestedAfterSeq } = await runAttach({
      existingSnapshot: null,
      localCursor: 64,
      activeStream: makeActiveStream({ lastSeq: 20 }),
    });

    expect(requestedAfterSeq).toBe(20);
  });

  it('快照属于别的 clientRequestId（同会话换了请求）时退回本地恢复游标', async () => {
    const { requestedAfterSeq } = await runAttach({
      existingSnapshot: makeSnapshot({ clientRequestId: 'req-old', lastSeq: 7 }),
      localCursor: 5,
    });

    expect(requestedAfterSeq).toBe(5);
  });

  it('快照属于别的会话时退回本地恢复游标', async () => {
    const { requestedAfterSeq } = await runAttach({
      existingSnapshot: makeSnapshot({ sessionId: 'session-other', lastSeq: 7 }),
      localCursor: 2,
    });

    expect(requestedAfterSeq).toBe(2);
  });

  it('既无快照也无恢复内容时从 0 整轮重放', async () => {
    const { requestedAfterSeq } = await runAttach({
      existingSnapshot: null,
      localCursor: null,
    });

    expect(requestedAfterSeq).toBe(0);
  });

  it('未传 localCursor 等价于「本端没有任何本轮内容」', async () => {
    const { requestedAfterSeq } = await runAttach({ existingSnapshot: null });

    expect(requestedAfterSeq).toBe(0);
  });

  it('本地恢复游标为 0（重建出内容但 seq 尚为 0）时仍是 0，不退化成高水位', async () => {
    const { requestedAfterSeq } = await runAttach({
      existingSnapshot: null,
      localCursor: 0,
    });

    expect(requestedAfterSeq).toBe(0);
  });

  it('下发给 SSE 的游标同时写进活跃流快照，供下一次重连续接', async () => {
    const { requestedAfterSeq, syncedLastSeq } = await runAttach({
      existingSnapshot: null,
      localCursor: 12,
    });

    expect(requestedAfterSeq).toBe(12);
    expect(syncedLastSeq).toBe(12);
  });
});
