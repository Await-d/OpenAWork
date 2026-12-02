import { describe, expect, it } from 'vitest';
import {
  consumeAttachSseFrames,
  parseAttachSseFrame,
  resolveAttachAfterSeq,
  shouldAttachToActiveStream,
} from './stream-attach';

const ACTIVE_STREAM = {
  clientRequestId: 'req-1',
  lastSeq: 42,
  sessionId: 'session-1',
};

/** 网关 `buildAttachRunEnvelope` 的真实形态：`{ seq, payload: { event, ... } }`。 */
function envelope(seq: number, event: Record<string, unknown>): string {
  return `data: ${JSON.stringify({
    aggregateId: 'req-1',
    aggregateType: 'run',
    eventId: `req-1:evt:${seq}`,
    payload: { clientRequestId: 'req-1', deliveryState: 'delivered', event },
    seq,
    timestamp: 1_700_000_000_000,
    version: 1,
  })}\n\n`;
}

describe('shouldAttachToActiveStream', () => {
  const base = {
    activeStream: ACTIVE_STREAM,
    hasLocalStream: false,
    isPageActive: true,
    sessionId: 'session-1',
  };

  it('活跃流属于当前会话且在前台时才接入', () => {
    expect(shouldAttachToActiveStream(base)).toBe(true);
  });

  it('没有活跃流时不接入（否则 attach 只会拿到 409）', () => {
    expect(shouldAttachToActiveStream({ ...base, activeStream: null })).toBe(false);
  });

  it('活跃流属于别的会话时不接入（否则会把别人的内容追加进当前转录）', () => {
    expect(shouldAttachToActiveStream({ ...base, sessionId: 'session-2' })).toBe(false);
  });

  it('App 在后台时不建连接（RN 会掐掉后台网络，接了也立刻断）', () => {
    expect(shouldAttachToActiveStream({ ...base, isPageActive: false })).toBe(false);
  });

  it('hasLocalStream 不参与判定——它只影响游标', () => {
    expect(shouldAttachToActiveStream({ ...base, hasLocalStream: true })).toBe(true);
  });
});

describe('resolveAttachAfterSeq', () => {
  it('本端什么都没有时从 0 开始（整轮重放，宁可重复不可缺失）', () => {
    expect(resolveAttachAfterSeq({ activeStreamLastSeq: 42, localLastSeq: null })).toBe(0);
  });

  it('取 min(本地已消费, 网关高水位)', () => {
    expect(resolveAttachAfterSeq({ activeStreamLastSeq: 42, localLastSeq: 10 })).toBe(10);
  });

  it('本地游标超过高水位时收敛到高水位（绝不让网关以为「你已经有了」）', () => {
    expect(resolveAttachAfterSeq({ activeStreamLastSeq: 42, localLastSeq: 100 })).toBe(42);
  });

  it('本地游标为 0 是合法值，不是「没有」', () => {
    expect(resolveAttachAfterSeq({ activeStreamLastSeq: 42, localLastSeq: 0 })).toBe(0);
  });

  it('非法高水位按 0 处理，结果仍不为负', () => {
    expect(resolveAttachAfterSeq({ activeStreamLastSeq: Number.NaN, localLastSeq: 7 })).toBe(0);
    expect(resolveAttachAfterSeq({ activeStreamLastSeq: -5, localLastSeq: 7 })).toBe(0);
  });
});

describe('parseAttachSseFrame', () => {
  it('从 envelope 里取出 seq 与 payload.event', () => {
    const delivery = parseAttachSseFrame(
      'data: {"seq": 3, "payload": {"event": {"type": "text_delta", "delta": "你好"}}}',
    );
    expect(delivery?.seq).toBe(3);
    expect(delivery?.event).toEqual({ type: 'text_delta', delta: '你好' });
  });

  it('跳过 [DONE] 哨兵', () => {
    expect(parseAttachSseFrame('data: [DONE]')).toBeNull();
  });

  it('跳过控制帧（attach-replay-end 没有 seq，也不是事件）', () => {
    expect(parseAttachSseFrame('event: attach-replay-end\ndata: {"replayedCount":2}')).toBeNull();
  });

  it('忽略非 data 行（id / retry / 注释）', () => {
    expect(parseAttachSseFrame('id: req-1:5\nretry: 1000\n: keep-alive')).toBeNull();
  });

  it('坏帧不抛错，只返回 null（一条畸形帧不得中断整条实时流）', () => {
    expect(parseAttachSseFrame('data: {not json')).toBeNull();
    expect(parseAttachSseFrame('data: 123')).toBeNull();
    expect(parseAttachSseFrame('data: null')).toBeNull();
  });

  it('裸 chunk（无 envelope 外壳）也照常交付，seq 为 null', () => {
    const delivery = parseAttachSseFrame('data: {"type":"done","stopReason":"completed"}');
    expect(delivery?.seq).toBeNull();
    expect(delivery?.event).toEqual({ type: 'done', stopReason: 'completed' });
  });

  it('envelope 里的 event 不是对象时不交付（避免把控制帧当事件）', () => {
    expect(parseAttachSseFrame('data: {"seq": 9, "payload": {"event": null}}')).toBeNull();
    expect(parseAttachSseFrame('data: {"seq": 9, "payload": {}}')).toBeNull();
  });
});

describe('consumeAttachSseFrames', () => {
  it('一次分片里的多帧全部解析', () => {
    const result = consumeAttachSseFrames(
      envelope(1, { type: 'text_delta', delta: 'A' }) +
        envelope(2, { type: 'text_delta', delta: 'B' }),
    );
    expect(result.deliveries.map((delivery) => delivery.seq)).toEqual([1, 2]);
    expect(result.rest).toBe('');
  });

  it('半帧留在 rest 里，与下一次分片拼起来才解析', () => {
    const full = envelope(1, { type: 'text_delta', delta: 'hello' });
    const splitAt = 12;
    const first = consumeAttachSseFrames(full.slice(0, splitAt));
    expect(first.deliveries).toHaveLength(0);
    expect(first.rest).toBe(full.slice(0, splitAt));

    const second = consumeAttachSseFrames(first.rest + full.slice(splitAt));
    expect(second.deliveries).toHaveLength(1);
    expect(second.deliveries[0]?.event).toEqual({ type: 'text_delta', delta: 'hello' });
    expect(second.rest).toBe('');
  });

  it('\\r\\n 行尾同样能切出帧（不归一化就会永远攒在缓冲区里）', () => {
    const crlf = envelope(7, { type: 'text_delta', delta: 'x' }).replace(/\n/g, '\r\n');
    const result = consumeAttachSseFrames(crlf);
    expect(result.deliveries.map((delivery) => delivery.seq)).toEqual([7]);
  });

  it('夹在中间的 [DONE] 与坏帧不阻塞后续事件', () => {
    const result = consumeAttachSseFrames(
      `${envelope(1, { type: 'text_delta', delta: 'A' })}data: [DONE]\n\ndata: {oops\n\n${envelope(
        2,
        {
          type: 'text_delta',
          delta: 'B',
        },
      )}`,
    );
    expect(result.deliveries.map((delivery) => delivery.seq)).toEqual([1, 2]);
  });

  it('空分片不产生交付，rest 为空串', () => {
    const result = consumeAttachSseFrames('');
    expect(result.deliveries).toHaveLength(0);
    expect(result.rest).toBe('');
  });

  it('心跳注释帧不产生交付', () => {
    const result = consumeAttachSseFrames(': ping\n\n');
    expect(result.deliveries).toHaveLength(0);
    expect(result.rest).toBe('');
  });
});
