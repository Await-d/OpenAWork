// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { renderHook } from '@testing-library/react';

import { CHAT_LATEST_RESTORE_TOLERANCE_PX } from '../../../../components/conversation-runtime/scroll/scroll-constants.js';
import type { ChatMessage } from '../../../../components/conversation-runtime/messages/support.js';
import { useSessionViewCache } from './use-session-view-cache.js';

const MESSAGE_FIXTURE: ChatMessage = { content: 'hello', id: 'm-1', role: 'user' };

/** jsdom 不做布局：三个只读几何量必须显式定义才能被测量代码读到。 */
function createScrollRegion(input: {
  clientHeight: number;
  scrollHeight: number;
  scrollTop: number;
}): HTMLDivElement {
  const region = document.createElement('div');
  Object.defineProperty(region, 'clientHeight', { configurable: true, value: input.clientHeight });
  Object.defineProperty(region, 'scrollHeight', { configurable: true, value: input.scrollHeight });
  Object.defineProperty(region, 'scrollTop', {
    configurable: true,
    value: input.scrollTop,
    writable: true,
  });
  return region;
}

describe('useSessionViewCache', () => {
  it('round-trip 保留 streamingSnapshot 里的 upstreamSummary', () => {
    const { result } = renderHook(() => useSessionViewCache());

    result.current.save('session-1', [], null, {
      recoveredStream: {
        lastSeq: 3,
        messageId: 'm-1',
        parts: [],
        startedAt: 100,
        text: 'hello',
        thinkingBlocks: [],
        toolCalls: [],
        upstreamRoute: {
          modelId: 'gpt-5.4',
          providerId: 'openai-fast',
        },
        usage: null,
        upstreamSummary: {
          stopReason: 'cancelled',
          textDeltaCount: 4,
          reasoningDeltaCount: 1,
          toolCallDeltaCount: 0,
          sawDone: false,
          sawError: false,
          stalled: false,
        },
      },
      rightPanelState: {
        planTasks: [],
        agentEvents: [],
        planHistory: [],
        dagNodes: [],
        dagEdges: [],
        toolCalls: [],
        upstreamSummaries: [],
        compactions: [],
        currentGoal: '',
      },
    });

    const restored = result.current.restore('session-1');
    expect(restored?.streamingSnapshot?.recoveredStream.upstreamSummary).toEqual({
      stopReason: 'cancelled',
      textDeltaCount: 4,
      reasoningDeltaCount: 1,
      toolCallDeltaCount: 0,
      sawDone: false,
      sawError: false,
      stalled: false,
    });
    expect(restored?.streamingSnapshot?.recoveredStream.upstreamRoute).toEqual({
      modelId: 'gpt-5.4',
      providerId: 'openai-fast',
    });
  });

  it('停在最新处（末条消息贴视口底、仅剩 spacer）记录的距离落在贴底容差内', () => {
    const { result } = renderHook(() => useSessionViewCache());

    // 总高 2000 − 视口 600 − 位置 1320 = 80：恰好是底部 spacer 的阅读位。
    result.current.save(
      'session-1',
      [MESSAGE_FIXTURE],
      createScrollRegion({ clientHeight: 600, scrollHeight: 2000, scrollTop: 1320 }),
    );

    const restored = result.current.restore('session-1');
    expect(restored?.distanceFromBottom).toBe(80);
    // 该距离必须被判定为「在最新处」：否则切回会话会按旧布局的绝对位置恢复，
    // 落在中部并把跟随挂起（「切换会话后停在第一条消息处」的成因）。
    expect(restored!.distanceFromBottom).toBeLessThanOrEqual(CHAT_LATEST_RESTORE_TOLERANCE_PX);
  });

  it('停在历史中部记录的距离超出贴底容差，恢复阅读位置而不是贴底', () => {
    const { result } = renderHook(() => useSessionViewCache());

    // 总高 2000 − 视口 600 − 位置 400 = 1000：用户明确翻到了历史里。
    result.current.save(
      'session-1',
      [MESSAGE_FIXTURE],
      createScrollRegion({ clientHeight: 600, scrollHeight: 2000, scrollTop: 400 }),
    );

    const restored = result.current.restore('session-1');
    expect(restored!.distanceFromBottom).toBeGreaterThan(CHAT_LATEST_RESTORE_TOLERANCE_PX);
  });

  it('总量为负（内容比视口短）时距离按 0 记录，不会被钳成负数', () => {
    const { result } = renderHook(() => useSessionViewCache());

    result.current.save(
      'session-1',
      [MESSAGE_FIXTURE],
      createScrollRegion({ clientHeight: 800, scrollHeight: 300, scrollTop: 0 }),
    );

    expect(result.current.restore('session-1')?.distanceFromBottom).toBe(0);
  });

  it('拿不到滚动区时按 0 记录：切回该会话应当停在最新处', () => {
    const { result } = renderHook(() => useSessionViewCache());

    result.current.save('session-1', [MESSAGE_FIXTURE], null);

    expect(result.current.restore('session-1')?.distanceFromBottom).toBe(0);
  });

  it('条目数超上限时淘汰最旧的会话视图', () => {
    const { result } = renderHook(() => useSessionViewCache());

    // 上限是 4：连续存入 6 个会话后，最早的两个应当被挤掉。
    for (let index = 0; index < 6; index += 1) {
      result.current.save(`session-${index}`, [MESSAGE_FIXTURE], null);
    }

    expect(result.current.restore('session-0')).toBeNull();
    expect(result.current.restore('session-1')).toBeNull();
    expect(result.current.restore('session-2')).not.toBeNull();
    expect(result.current.restore('session-5')).not.toBeNull();
  });

  it('消息总条数超预算时淘汰最旧条目（长会话先被挤掉）', () => {
    const { result } = renderHook(() => useSessionViewCache());
    // 每条会话 1500 条：两条就已超过 4000 条预算，必须淘汰最旧的那条。
    const longSession = Array.from({ length: 1500 }, (_, index) => ({
      ...MESSAGE_FIXTURE,
      id: `m-${index}`,
    }));

    result.current.save('long-a', longSession, null);
    result.current.save('long-b', longSession, null);
    result.current.save('long-c', longSession, null);

    // 淘汰后只剩最新两条的一部分（预算 4000 → 最多容纳两条 1500 条）。
    expect(result.current.restore('long-a')).toBeNull();
    expect(result.current.restore('long-c')).not.toBeNull();
    // 当前会话永不被自己挤掉：即使单条就超预算，也保留它。
    const oversize = Array.from({ length: 5000 }, (_, index) => ({
      ...MESSAGE_FIXTURE,
      id: `big-${index}`,
    }));
    result.current.save('huge', oversize, null);
    expect(result.current.restore('huge')).not.toBeNull();
  });

  /**
   * 条数预算管不住字节：4000 条里只要有一条带整文件快照，实际占用就能到几十 MB
   * （实测单条消息曾占 22 MiB 对象 + 25 MiB UTF-16 字符串）。这几条用例锁住
   * 「按 `content` 字符体量淘汰」这条独立判据。
   */
  it('字符体量超预算时淘汰最旧条目（条数很少但每条很重）', () => {
    const { result } = renderHook(() => useSessionViewCache());
    // 每条 3M 字符：三条合计 9M 超过 8M 预算，但条数只有 3（远低于 4000 条上限）。
    const heavyMessage = (id: string): ChatMessage => ({
      content: 'x'.repeat(3_000_000),
      id,
      role: 'assistant',
    });

    result.current.save('heavy-a', [heavyMessage('a')], null);
    result.current.save('heavy-b', [heavyMessage('b')], null);
    expect(result.current.restore('heavy-a')).not.toBeNull();

    result.current.save('heavy-c', [heavyMessage('c')], null);

    // 9M > 8M：最旧的 heavy-a 被挤掉，其余保留。
    expect(result.current.restore('heavy-a')).toBeNull();
    expect(result.current.restore('heavy-b')).not.toBeNull();
    expect(result.current.restore('heavy-c')).not.toBeNull();
  });

  /**
   * 「单个会话自身超过**总预算**」与「超过**单条目上限**」是两件事，行为刻意不同：
   * - 略超总预算但仍低于单条目上限 ⇒ **保留**（当前视图不能被自己挤掉）；
   * - 超过单条目上限 ⇒ **根本不缓存**（切走即释放）。
   *
   * 后者是针对「大会话把标签页压到 GB 级」的取舍：实测一个刚跑过大量工具调用的
   * 活跃会话，`/recovery` 的 10 轮窗口出口瘦身后仍有 17–24 MiB，一份就吃掉整个
   * 预算，而切回本来也要重建整棵渲染树 —— 缓存收益极低、代价极高。
   */
  it('单会话超过单条目上限时不缓存（切走即释放）', () => {
    const { result } = renderHook(() => useSessionViewCache());
    // 单条目上限是总预算的一半（4M 字符）；6M 已超过。
    const oversize = [{ content: 'y'.repeat(6_000_000), id: 'huge', role: 'assistant' as const }];

    result.current.save('huge', oversize, null);

    expect(result.current.restore('huge')).toBeNull();
  });

  it('同一会话先小后大时，旧的小条目要被清掉而不是留在缓存里', () => {
    const { result } = renderHook(() => useSessionViewCache());
    result.current.save('grow', [{ content: 'small', id: 'a', role: 'assistant' as const }], null);
    expect(result.current.restore('grow')).not.toBeNull();

    // 同一个会话长到超过单条目上限：此前缓存的那份必须一起释放。
    result.current.save(
      'grow',
      [{ content: 'z'.repeat(6_000_000), id: 'b', role: 'assistant' as const }],
      null,
    );

    expect(result.current.restore('grow')).toBeNull();
  });

  it('略超总预算但仍低于单条目上限时保留当前会话（不被自己挤掉）', () => {
    const { result } = renderHook(() => useSessionViewCache());
    // 每条 3M（< 4M 单条目上限）：三条合计 9M 超过 8M 总预算，淘汰最旧的，
    // 但**刚存进来的**那条必须留下。
    const heavy = (id: string) => [
      { content: 'w'.repeat(3_000_000), id, role: 'assistant' as const },
    ];

    result.current.save('mid-a', heavy('a'), null);
    result.current.save('mid-b', heavy('b'), null);
    result.current.save('mid-c', heavy('c'), null);

    expect(result.current.restore('mid-a')).toBeNull();
    expect(result.current.restore('mid-c')).not.toBeNull();
  });

  it('轻量会话之间不受字符预算影响（不会误淘汰）', () => {
    const { result } = renderHook(() => useSessionViewCache());

    for (let index = 0; index < 4; index += 1) {
      result.current.save(`light-${index}`, [MESSAGE_FIXTURE], null);
    }

    // 4 条 × 5 字符 = 20 字符，远低于 8M 预算：全部保留（只受条目数上限约束）。
    for (let index = 0; index < 4; index += 1) {
      expect(result.current.restore(`light-${index}`)).not.toBeNull();
    }
  });
});
