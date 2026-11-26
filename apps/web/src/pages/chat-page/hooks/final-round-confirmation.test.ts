// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import {
  confirmFinalRoundPersisted,
  hasRenderableRoundContent,
  shouldRequestFinalRoundConfirmation,
  snapshotContainsRequestFinalRound,
} from './final-round-confirmation.js';
import { normalizeChatMessages } from '../../../components/conversation-runtime/messages/support.js';

function message(overrides: {
  id: string;
  requestId?: string;
  role?: 'user' | 'assistant';
  text?: string;
}) {
  return {
    id: overrides.id,
    role: overrides.role ?? 'assistant',
    content: [{ type: 'text' as const, text: overrides.text ?? '' }],
    ...(overrides.requestId ? { clientRequestId: overrides.requestId } : {}),
  };
}

describe('hasRenderableRoundContent', () => {
  it('本轮跑过工具即视为有内容', () => {
    expect(
      hasRenderableRoundContent({
        accumulatedSegments: 1,
        accumulatedText: '',
        accumulatedThinking: '',
        liveToolCallCount: 1,
      }),
    ).toBe(true);
  });

  it('本轮只收到思考也算有内容', () => {
    expect(
      hasRenderableRoundContent({
        accumulatedSegments: 0,
        accumulatedText: '',
        accumulatedThinking: '想了想',
        liveToolCallCount: 0,
      }),
    ).toBe(true);
  });

  it('本轮正文、思考、工具、分段全空时判为空（bash 之后正文整段丢失的形态）', () => {
    expect(
      hasRenderableRoundContent({
        accumulatedSegments: 0,
        accumulatedText: '   ',
        accumulatedThinking: '',
        liveToolCallCount: 0,
      }),
    ).toBe(false);
  });
});

describe('shouldRequestFinalRoundConfirmation', () => {
  it('正常收尾但本轮为空 → 需要确认（要修的那个形态）', () => {
    expect(
      shouldRequestFinalRoundConfirmation({
        stopReason: 'end_turn',
        wasCancelled: false,
        roundHasRenderableContent: false,
      }),
    ).toBe(true);
  });

  it('本轮有内容 → 不需要确认', () => {
    expect(
      shouldRequestFinalRoundConfirmation({
        stopReason: 'end_turn',
        wasCancelled: false,
        roundHasRenderableContent: true,
      }),
    ).toBe(false);
  });

  it('用户主动停止 → 不需要确认', () => {
    expect(
      shouldRequestFinalRoundConfirmation({
        stopReason: 'cancelled',
        wasCancelled: true,
        roundHasRenderableContent: false,
      }),
    ).toBe(false);
  });

  it('error 终态即使本轮为空也要定稿（错误不能靠确认链吞掉）', () => {
    expect(
      shouldRequestFinalRoundConfirmation({
        stopReason: 'error',
        wasCancelled: false,
        roundHasRenderableContent: false,
      }),
    ).toBe(false);
  });
});

describe('snapshotContainsRequestFinalRound', () => {
  it('只认裸 clientRequestId 的助手消息', () => {
    const messages = normalizeChatMessages([
      message({ id: 'u', role: 'user', requestId: 'req', text: '跑一下 bash' }),
      message({ id: 'a1', requestId: 'req:assistant:1' }),
      message({ id: 'a2', requestId: 'req', text: '总结' }),
    ]);
    expect(snapshotContainsRequestFinalRound(messages, 'req')).toBe(true);
  });

  it('中间轮（:assistant:N）不算终轮', () => {
    const messages = normalizeChatMessages([
      message({ id: 'u', role: 'user', requestId: 'req', text: '跑一下 bash' }),
      message({ id: 'a1', requestId: 'req:assistant:1' }),
    ]);
    expect(snapshotContainsRequestFinalRound(messages, 'req')).toBe(false);
  });

  it('用户消息与自己同 id 也不能冒充终轮', () => {
    const messages = normalizeChatMessages([
      message({ id: 'u', role: 'user', requestId: 'req', text: '跑一下 bash' }),
    ]);
    expect(snapshotContainsRequestFinalRound(messages, 'req')).toBe(false);
  });

  it.each([null, undefined, '', '   '])('请求 id 为 %s 时一律无法确认', (requestId) => {
    const messages = normalizeChatMessages([message({ id: 'a2', requestId: 'req', text: '总结' })]);
    expect(snapshotContainsRequestFinalRound(messages, requestId)).toBe(false);
  });
});

describe('confirmFinalRoundPersisted', () => {
  const sleep = () => Promise.resolve();

  it('第一档还没落库、第二档确认到就不再多问', async () => {
    const snapshots = [
      normalizeChatMessages([message({ id: 'a1', requestId: 'req:assistant:1' })]),
      normalizeChatMessages([
        message({ id: 'a1', requestId: 'req:assistant:1' }),
        message({ id: 'a2', requestId: 'req', text: '总结' }),
      ]),
    ];
    let call = 0;
    const loadSnapshot = vi.fn(
      async (onSnapshot: (messages: ReturnType<typeof normalizeChatMessages>) => void) => {
        onSnapshot(snapshots[call] ?? []);
        call += 1;
      },
    );

    const result = await confirmFinalRoundPersisted({
      clientRequestId: 'req',
      delaysMs: [800, 2000, 5000],
      isStillCurrent: () => true,
      loadSnapshot,
      sleep,
    });

    expect(result).toEqual({ attempts: 2, confirmed: true });
    expect(loadSnapshot).toHaveBeenCalledTimes(2);
  });

  it('退避用尽仍未见终轮时放弃且不抛错', async () => {
    const loadSnapshot = vi.fn(async (onSnapshot: (messages: unknown[]) => void) => {
      onSnapshot([]);
    });
    const result = await confirmFinalRoundPersisted({
      clientRequestId: 'req',
      delaysMs: [800, 2000],
      isStillCurrent: () => true,
      loadSnapshot: loadSnapshot as never,
      sleep,
    });
    expect(result).toEqual({ attempts: 2, confirmed: false });
  });

  it('默认 sleep（真实 setTimeout）也能串起多档重试', async () => {
    const loadSnapshot = vi.fn(async (onSnapshot: (messages: unknown[]) => void) => {
      onSnapshot([]);
    });
    const result = await confirmFinalRoundPersisted({
      clientRequestId: 'req',
      delaysMs: [1, 1],
      isStillCurrent: () => true,
      loadSnapshot: loadSnapshot as never,
    });
    expect(result).toEqual({ attempts: 2, confirmed: false });
    expect(loadSnapshot).toHaveBeenCalledTimes(2);
  });

  it('会话已切走时立即停手，不再发起快照请求', async () => {
    const loadSnapshot = vi.fn();
    const result = await confirmFinalRoundPersisted({
      clientRequestId: 'req',
      delaysMs: [800],
      isStillCurrent: () => false,
      loadSnapshot,
      sleep,
    });
    expect(result).toEqual({ attempts: 0, confirmed: false });
    expect(loadSnapshot).not.toHaveBeenCalled();
  });

  it('单档请求失败不终结整链，仍试完剩余档', async () => {
    const loadSnapshot = vi.fn(async () => {
      throw new Error('gateway down');
    });
    const result = await confirmFinalRoundPersisted({
      clientRequestId: 'req',
      delaysMs: [800, 2000, 5000],
      isStillCurrent: () => true,
      loadSnapshot,
      sleep,
    });
    expect(result).toEqual({ attempts: 3, confirmed: false });
    expect(loadSnapshot).toHaveBeenCalledTimes(3);
  });

  it('第一档超时、第二档命中时仍算确认成功（抖动不得等于放弃）', async () => {
    let call = 0;
    const loadSnapshot = vi.fn(
      async (onSnapshot: (messages: ReturnType<typeof normalizeChatMessages>) => void) => {
        call += 1;
        if (call === 1) {
          throw new Error('The operation was aborted due to timeout');
        }
        onSnapshot(normalizeChatMessages([message({ id: 'a2', requestId: 'req', text: '总结' })]));
      },
    );

    const result = await confirmFinalRoundPersisted({
      clientRequestId: 'req',
      delaysMs: [800, 2000, 5000],
      isStillCurrent: () => true,
      loadSnapshot,
      sleep,
    });

    expect(result).toEqual({ attempts: 2, confirmed: true });
    expect(loadSnapshot).toHaveBeenCalledTimes(2);
  });

  it('请求 id 缺失时不发起任何请求', async () => {
    const loadSnapshot = vi.fn();
    const result = await confirmFinalRoundPersisted({
      clientRequestId: null,
      isStillCurrent: () => true,
      loadSnapshot,
      sleep,
    });
    expect(result).toEqual({ attempts: 0, confirmed: false });
    expect(loadSnapshot).not.toHaveBeenCalled();
  });
});
