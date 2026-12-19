import { act, cleanup, renderHook } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  HistoryPageResult,
  LoadEarlierHistory,
} from '../conversation/snapshot/session-history-pager.js';
import { useHistoryScrollAnchor } from './use-history-scroll-anchor.js';

/** 滚动区的几何替身：自动续载只看 `clientHeight` / `scrollHeight`。 */
type FakeScrollRegion = { clientHeight: number; scrollHeight: number };

type RenderHistoryAnchorOptions = {
  /** 本地完整消息条数（`sanitizedHistoricalMessagesLength`）。 */
  localLength?: number;
  /** 还没进渲染窗口的历史条数。 */
  hiddenMessageCount?: number;
  /** 滚动区；`null` 表示尚未挂载（自动续载必须不动作）。 */
  scrollRegion?: FakeScrollRegion | null;
  /** 每次「武装锚点」时的副作用（测试模拟「续载后内容变高」）。 */
  onArmHistoryAnchor?: () => void;
};

function renderHistoryAnchor(
  loadEarlierHistory: LoadEarlierHistory,
  options: RenderHistoryAnchorOptions = {},
) {
  const {
    localLength = 20,
    hiddenMessageCount = 0,
    scrollRegion = null,
    onArmHistoryAnchor,
  } = options;
  const armHistoryAnchor = vi.fn(() => onArmHistoryAnchor?.());
  const hook = renderHook(
    ({ sessionId }: { sessionId: string }) => {
      const [visibleMessageCount, setVisibleMessageCount] = useState(20);
      const controller = useHistoryScrollAnchor({
        armHistoryAnchor,
        armHistoryAnchorImplRef: { current: null },
        currentSessionId: sessionId,
        firstVisibleMessageId: 'first',
        firstVisibleMessageIdRef: { current: 'first' },
        historyAnchorRestoreCancelRef: { current: null },
        hiddenMessageCount,
        lastAnchorMessageIdRef: { current: null },
        setLastAnchorMessageId: vi.fn(),
        loadEarlierHistory,
        pendingHistoryAnchor: null,
        sanitizedHistoricalMessagesLength: localLength,
        scrollRegionRef: { current: scrollRegion as unknown as HTMLDivElement | null },
        setPendingHistoryAnchor: vi.fn(),
        setPendingMessageScroll: vi.fn(),
        setVisibleMessageCount,
        visibleMessageCount,
      });
      return { ...controller, visibleMessageCount };
    },
    { initialProps: { sessionId: 'a' } },
  );
  return { hook, armHistoryAnchor };
}

afterEach(cleanup);

describe('useHistoryScrollAnchor pagination', () => {
  it('还有本地隐藏消息时只扩窗', () => {
    const load = vi.fn<LoadEarlierHistory>();
    const { hook, armHistoryAnchor } = renderHistoryAnchor(load, { localLength: 50 });
    act(() => {
      hook.result.current.handleLoadEarlierMessages();
    });
    expect(load).not.toHaveBeenCalled();
    expect(armHistoryAnchor).toHaveBeenCalledOnce();
    expect(hook.result.current.visibleMessageCount).toBe(40);
  });

  it('连续触发只加载一次，完成后只扩窗一次', async () => {
    let resolve: ((value: HistoryPageResult | null) => void) | undefined;
    const load = vi.fn<LoadEarlierHistory>(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const { hook } = renderHistoryAnchor(load);
    act(() => {
      hook.result.current.handleLoadEarlierMessages();
      hook.result.current.handleLoadEarlierMessages();
    });
    expect(load).toHaveBeenCalledOnce();
    await act(async () => {
      resolve?.({ messages: [], more: true });
    });
    expect(hook.result.current.visibleMessageCount).toBe(40);
  });

  it('切换会话后旧请求不再扩窗', async () => {
    let resolve: ((value: HistoryPageResult | null) => void) | undefined;
    const load = vi.fn<LoadEarlierHistory>(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const { hook } = renderHistoryAnchor(load);
    act(() => {
      hook.result.current.handleLoadEarlierMessages();
    });
    hook.rerender({ sessionId: 'b' });
    await act(async () => {
      resolve?.({ messages: [], more: false });
    });
    expect(hook.result.current.visibleMessageCount).toBe(20);
  });
});

describe('useHistoryScrollAnchor 自动续载', () => {
  it('内容不足一屏且还有隐藏历史时自动续载，填满视口即停', () => {
    // 第一次续载后内容就能撑出滚动条：自动续载必须就此收手，不能无限补。
    const scrollRegion: FakeScrollRegion = { clientHeight: 600, scrollHeight: 320 };
    const { hook, armHistoryAnchor } = renderHistoryAnchor(vi.fn<LoadEarlierHistory>(), {
      localLength: 1000,
      hiddenMessageCount: 980,
      scrollRegion,
      onArmHistoryAnchor: () => {
        scrollRegion.scrollHeight = 1400;
      },
    });

    expect(armHistoryAnchor).toHaveBeenCalledOnce();
    expect(hook.result.current.visibleMessageCount).toBe(100);
  });

  it('内容已有滚动余量时不自动续载', () => {
    const { hook, armHistoryAnchor } = renderHistoryAnchor(vi.fn<LoadEarlierHistory>(), {
      localLength: 1000,
      hiddenMessageCount: 980,
      scrollRegion: { clientHeight: 600, scrollHeight: 1200 },
    });

    expect(armHistoryAnchor).not.toHaveBeenCalled();
    expect(hook.result.current.visibleMessageCount).toBe(20);
  });

  it('没有隐藏历史时不自动续载', () => {
    const { hook, armHistoryAnchor } = renderHistoryAnchor(vi.fn<LoadEarlierHistory>(), {
      localLength: 20,
      hiddenMessageCount: 0,
      scrollRegion: { clientHeight: 600, scrollHeight: 300 },
    });

    expect(armHistoryAnchor).not.toHaveBeenCalled();
    expect(hook.result.current.visibleMessageCount).toBe(20);
  });

  it('自动续载有单会话次数上限，达到后不再扩窗', () => {
    // 一直填不满视口（整轮被合并成一行）时不能无限续载。
    const { hook, armHistoryAnchor } = renderHistoryAnchor(vi.fn<LoadEarlierHistory>(), {
      localLength: 5000,
      hiddenMessageCount: 4980,
      scrollRegion: { clientHeight: 600, scrollHeight: 320 },
    });

    const capped = hook.result.current.visibleMessageCount;
    expect(capped).toBeGreaterThan(20);
    expect(armHistoryAnchor).toHaveBeenCalledTimes(20);

    hook.rerender({ sessionId: 'a' });
    expect(hook.result.current.visibleMessageCount).toBe(capped);
    expect(armHistoryAnchor).toHaveBeenCalledTimes(20);
  });
});
