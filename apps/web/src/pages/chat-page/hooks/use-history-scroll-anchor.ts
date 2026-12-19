import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import type { Dispatch, MutableRefObject, RefObject, SetStateAction } from 'react';

import {
  captureScrollAnchor,
  restoreScrollAnchor,
  type ScrollAnchorSnapshot,
} from '../../../components/conversation-runtime/scroll/scroll-anchor.js';
import { writeRefCurrent } from '../../../utils/ref/ref-current.js';

import type { LoadEarlierHistory } from '../conversation/snapshot/session-history-pager.js';

const LOAD_MORE_MESSAGE_INCREMENT = 20;

/**
 * 自动续载的步长：比手动点击大得多。
 *
 * 自动续载只在「内容不足一屏」时兜底 —— 那种情形下这批消息大概率还会被合并段
 * 吞掉（290 条一轮的会话，20 条一批只换来同一行「执行了 N 次代码」），按 20
 * 一批会拖成十几次重渲染才填满视口。
 */
const AUTO_FILL_MESSAGE_INCREMENT = 80;

/** 单个会话自动续载的次数上限（同时避开 React 的嵌套更新上限）。 */
const AUTO_FILL_MAX_LOADS = 20;

type UseHistoryScrollAnchorDeps = {
  readonly armHistoryAnchor: () => void;
  readonly armHistoryAnchorImplRef: MutableRefObject<(() => void) | null>;
  readonly currentSessionId: string | null;
  readonly firstVisibleMessageId: string | null;
  readonly firstVisibleMessageIdRef: MutableRefObject<string | null>;
  readonly historyAnchorRestoreCancelRef: MutableRefObject<(() => void) | null>;
  /**
   * 还有多少历史没进渲染窗口（本地被分页裁掉的 + 服务端尚未拉取的）。
   * 自动续载用它判断「还有没有更早的消息可以补」。
   */
  readonly hiddenMessageCount: number;
  readonly lastAnchorMessageIdRef: MutableRefObject<string | null>;
  /** 写入「锚点时刻的可见消息 id」；由父组件回调完成写入，避免改 hook 参数。 */
  readonly setLastAnchorMessageId: (id: string | null) => void;
  readonly loadEarlierHistory: LoadEarlierHistory;
  readonly pendingHistoryAnchor: ScrollAnchorSnapshot | null;
  readonly sanitizedHistoricalMessagesLength: number;
  readonly scrollRegionRef: RefObject<HTMLDivElement | null>;
  readonly setPendingHistoryAnchor: (value: ScrollAnchorSnapshot | null) => void;
  readonly setPendingMessageScroll: (value: null) => void;
  readonly setVisibleMessageCount: Dispatch<SetStateAction<number>>;
  readonly visibleMessageCount: number | undefined;
};

/**
 * 头部插入历史消息时的滚动锚定：加载旧消息会往渲染列表头部插入内容，
 * 视口若不加锚定会被推离阅读位置。这里在插入前捕获「视口内最靠上的可见消息」，
 * 插入后在下一帧恢复。
 */
export function useHistoryScrollAnchor(deps: UseHistoryScrollAnchorDeps) {
  const {
    armHistoryAnchor,
    armHistoryAnchorImplRef,
    currentSessionId,
    firstVisibleMessageId,
    firstVisibleMessageIdRef,
    historyAnchorRestoreCancelRef,
    hiddenMessageCount,
    lastAnchorMessageIdRef,
    setLastAnchorMessageId,
    loadEarlierHistory,
    pendingHistoryAnchor,
    sanitizedHistoricalMessagesLength,
    scrollRegionRef,
    setPendingHistoryAnchor,
    setPendingMessageScroll,
    setVisibleMessageCount,
    visibleMessageCount,
  } = deps;

  /** 捕获当前滚动锚点：视口内最靠上的一条可见消息 + 滚动区几何。 */
  const captureHistoryScrollAnchor = useCallback((): ScrollAnchorSnapshot => {
    const region = scrollRegionRef.current;
    const messageId = firstVisibleMessageIdRef.current;
    const anchorElement =
      messageId !== null && region !== null
        ? region.querySelector<HTMLElement>(`[data-message-id="${messageId}"]`)
        : null;
    return captureScrollAnchor(region, anchorElement);
  }, [firstVisibleMessageIdRef, scrollRegionRef]);

  /**
   * 武装头部插入锚点：记录加载前的阅读位置快照。同时挂到
   * `armHistoryAnchorImplRef`，让更早定义的 `ensureMessageVisible` 也能通过
   * `armHistoryAnchor` 稳定引用（ref 转发，无 TDZ 问题）。
   */
  const armHistoryAnchorImpl = useCallback((): void => {
    // 目前只有「加载更早」两条路径调用（按钮 / onNearTop）。历史跳转与搜索走
    // `pendingMessageScroll` 粗滚动，不再武装锚点，否则会互相覆盖。
    setLastAnchorMessageId(firstVisibleMessageIdRef.current);
    setPendingHistoryAnchor(captureHistoryScrollAnchor());
  }, [
    captureHistoryScrollAnchor,
    firstVisibleMessageIdRef,
    lastAnchorMessageIdRef,
    setLastAnchorMessageId,
    setPendingHistoryAnchor,
  ]);

  useEffect(() => {
    // `armHistoryAnchorImplRef` 由父组件创建并传入（属参数），直接赋值会被 React
    // Compiler 判为 "Mutating component props or hook arguments"，让整个 hook
    // 静默退出优化。写入收进模块函数，时机与语义不变。
    writeRefCurrent(armHistoryAnchorImplRef, armHistoryAnchorImpl);
  }, [armHistoryAnchorImpl, armHistoryAnchorImplRef]);

  const loadingRef = useRef<Promise<unknown> | null>(null);
  useEffect(() => {
    loadingRef.current = null;
  }, [currentSessionId]);

  /**
   * 加载本地隐藏消息或下一页历史，并保持阅读位置。
   *
   * `increment` 只给自动续载放宽步长用；手动点击 / 上滑触发一律走默认 20 条。
   */
  const handleLoadEarlierMessages = useCallback(
    (increment: number = LOAD_MORE_MESSAGE_INCREMENT): void => {
      const localHidden =
        sanitizedHistoricalMessagesLength -
        (visibleMessageCount ?? sanitizedHistoricalMessagesLength);
      if (localHidden > 0) {
        armHistoryAnchor();
        setVisibleMessageCount((prev) => prev + increment);
        return;
      }
      if (!currentSessionId || loadingRef.current !== null) return;
      armHistoryAnchor();
      const request = loadEarlierHistory();
      loadingRef.current = request;
      void request
        .then((result) => {
          if (result === null || loadingRef.current !== request) return;
          setVisibleMessageCount((prev) => prev + increment);
        })
        .catch(() => undefined)
        .finally(() => {
          if (loadingRef.current === request) loadingRef.current = null;
        });
    },
    [
      armHistoryAnchor,
      currentSessionId,
      loadEarlierHistory,
      sanitizedHistoricalMessagesLength,
      setVisibleMessageCount,
      visibleMessageCount,
    ],
  );

  useEffect(() => {
    // 会话切换：旧会话的待恢复锚点必须丢弃，不能落到新会话的滚动区上。
    // `historyAnchorRestoreCancelRef` 由父组件创建并传入（属参数），直接写会被
    // React Compiler 判为 "Mutating component props or hook arguments"。
    historyAnchorRestoreCancelRef.current?.();
    writeRefCurrent(historyAnchorRestoreCancelRef, null);
    setPendingHistoryAnchor(null);
    setPendingMessageScroll(null);
    setLastAnchorMessageId(null);
  }, [
    currentSessionId,
    historyAnchorRestoreCancelRef,
    lastAnchorMessageIdRef,
    setLastAnchorMessageId,
    setPendingHistoryAnchor,
    setPendingMessageScroll,
  ]);

  // 卸载时清理悬挂的恢复 rAF。
  useEffect(() => {
    return () => {
      historyAnchorRestoreCancelRef.current?.();
      writeRefCurrent(historyAnchorRestoreCancelRef, null);
    };
  }, [historyAnchorRestoreCancelRef]);

  // 「恢复视口」：旧消息落入窗口后（`firstVisibleMessageId` 相对锚点时刻变化），
  // 在下一帧把视口恢复到加载前的阅读位置。layout effect 保证恢复先于绘制落地。
  useLayoutEffect(() => {
    if (pendingHistoryAnchor === null) return;
    if (firstVisibleMessageId === lastAnchorMessageIdRef.current) return;

    const anchorSnapshot = pendingHistoryAnchor;
    // 先取消上一次仍未落地的恢复，再排新的；**不能**把 cancel 作为 effect 的
    // 返回值——setState 会触发重渲染，cleanup 会在 rAF 落地前把它取消掉。
    historyAnchorRestoreCancelRef.current?.();
    writeRefCurrent(
      historyAnchorRestoreCancelRef,
      restoreScrollAnchor(scrollRegionRef.current, anchorSnapshot, (): Element | null => {
        const messageRegion = scrollRegionRef.current;
        if (messageRegion === null || lastAnchorMessageIdRef.current === null) return null;
        return messageRegion.querySelector<HTMLElement>(
          `[data-message-id="${lastAnchorMessageIdRef.current}"]`,
        );
      }),
    );
    setPendingHistoryAnchor(null);
  }, [
    firstVisibleMessageId,
    historyAnchorRestoreCancelRef,
    lastAnchorMessageIdRef,
    setLastAnchorMessageId,
    pendingHistoryAnchor,
    scrollRegionRef,
    setPendingHistoryAnchor,
  ]);

  // ─── 内容不足一屏时的自动续载 ─────────────────────────────────────────
  // 「简洁」档把整轮过程合并成一行后，默认可见窗口（最近 20 条消息）可能只渲染出
  // 一行高：滚动区没有可滚动余量 → `onNearTop` 永远不会触发，用户只能反复点
  // 「加载更早的 20 条消息」才能看到前面的消息（尤其是那一轮的用户消息）。
  // 这里在「还有隐藏历史 + 内容不足一屏」时自动续载，直到填满视口 / 没有更多
  // 历史 / 达到单会话上限。
  const autoFillLoadsRef = useRef(0);
  const autoFillSessionRef = useRef<string | null>(null);

  useLayoutEffect(() => {
    // 会话切换：自动续载的次数预算按会话重新计。必须在这里清（而不是另起
    // 一个 effect）—— layout effect 先于 passive effect 执行，另起一个只会在
    // 补完一轮之后才把预算清零。
    if (autoFillSessionRef.current !== currentSessionId) {
      autoFillSessionRef.current = currentSessionId;
      autoFillLoadsRef.current = 0;
    }
    if (hiddenMessageCount <= 0) return;
    const region = scrollRegionRef.current;
    if (region === null || region.clientHeight <= 0) return;
    // 还有滚动余量 → 交给上滑 `onNearTop`（以及用户手动点击按钮）。
    if (region.scrollHeight > region.clientHeight + 1) return;
    if (autoFillLoadsRef.current >= AUTO_FILL_MAX_LOADS) return;
    autoFillLoadsRef.current += 1;
    handleLoadEarlierMessages(AUTO_FILL_MESSAGE_INCREMENT);
  }, [currentSessionId, handleLoadEarlierMessages, hiddenMessageCount, scrollRegionRef]);

  return { handleLoadEarlierMessages };
}
