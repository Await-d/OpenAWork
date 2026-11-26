/**
 * use-stick-to-bottom · 滚动容器「贴底跟随」hook
 *
 * 背景：team 右侧面板从「单条合并时间线」改为「角色窗口墙」后，一屏内会同时存在
 * 多个独立滚动的消息窗。每个窗都需要同一套行为：
 *   1. 新内容到达时自动贴底 —— 流式输出必须跟着走；
 *   2. 用户一旦手动上滚就立刻停止抢滚动 —— 正在读历史时被拽回底部是最烦的交互；
 *   3. 用户自己滚回底部附近后，自动跟随重新生效。
 *
 * 这套逻辑原先内联在 TeamMultiLayerFeed 里（只服务单一滚动容器）。多窗之后必须收敛成
 * 一份实现，否则会被复制 N 份，且各窗行为迟早不一致。
 */

import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { scrollElementToBottom } from '../../../../utils/dom/scroll.js';

/** 距底部多少像素以内视为「用户仍在底部」。 */
const DEFAULT_BOTTOM_THRESHOLD_PX = 48;

export interface StickToBottomResult {
  /** 当前是否处于自动跟随状态。false 表示用户已手动上滚，跟随暂停。 */
  pinned: boolean;
  /** 强制贴底并恢复自动跟随。 */
  pinToBottom: () => void;
}

/**
 * @param ref       滚动容器
 * @param signature 内容签名 —— 变化即视为有新内容产出，触发贴底跟随
 * @param enabled   false 时完全关闭自动跟随
 */
export function useStickToBottom<T extends HTMLElement>(
  ref: RefObject<T | null>,
  signature: string,
  enabled = true,
): StickToBottomResult {
  const pinnedRef = useRef(true);
  const [pinned, setPinned] = useState(true);

  const pinToBottom = useCallback(() => {
    const element = ref.current;
    if (!element) return;
    // `ref` 是 hook 参数：直接写 element.scrollTop 会被 React Compiler 判为
    // 「修改 hook 参数」并放弃优化本 hook（见 utils/dom/scroll.ts）。
    scrollElementToBottom(element);
    pinnedRef.current = true;
    setPinned(true);
  }, [ref]);

  // 用户滚动：重新判定是否仍贴底。只在状态真正翻转时才 setState，避免滚动期间高频重渲染。
  useEffect(() => {
    const element = ref.current;
    if (!element) return;

    const handleScroll = () => {
      const distanceToBottom = element.scrollHeight - element.scrollTop - element.clientHeight;
      const nearBottom = distanceToBottom <= DEFAULT_BOTTOM_THRESHOLD_PX;
      if (nearBottom === pinnedRef.current) return;
      pinnedRef.current = nearBottom;
      setPinned(nearBottom);
    };

    element.addEventListener('scroll', handleScroll, { passive: true });
    return () => element.removeEventListener('scroll', handleScroll);
  }, [ref]);

  // 内容变化：仅在跟随状态下贴底。
  useEffect(() => {
    if (!enabled || !pinnedRef.current) return;
    const element = ref.current;
    if (!element) return;

    let cancelled = false;
    const frames: number[] = [];
    const scrollToBottom = () => {
      if (!cancelled) element.scrollTop = element.scrollHeight;
    };
    // 两段 rAF：等本轮 DOM 提交完成后再量高度，避免追不上异步渲染的 markdown。
    frames.push(
      requestAnimationFrame(() => {
        scrollToBottom();
        frames.push(requestAnimationFrame(scrollToBottom));
      }),
    );

    return () => {
      cancelled = true;
      frames.forEach((frame) => cancelAnimationFrame(frame));
    };
  }, [enabled, ref, signature]);

  /**
   * 内容**迟到增长**的兜底：只靠上面两段 rAF 会在真实渲染链路上失手。
   *
   * 卡片正文走 `MarkdownMessageContent`，代码块高亮 / 表格 / 图片都是提交之后再
   * 异步补上的。两段 rAF 量到的是「骨架高度」，`scrollTop` 因此落在一个偏小的
   * 位置；等内容真正撑高，视口就停在中间——用户看到的是被截断的旧内容，
   * 表现为「展开卡片看不到最新消息 / 必须手动往下滚」。
   *
   * 这里用 MutationObserver 盯住内容变化，在下一帧再贴一次底。它只在
   * `pinnedRef` 为真（用户没有上滚离开）时才写 `scrollTop`，
   * 所以不会把正在读历史的用户拽回底部。
   */
  useEffect(() => {
    // 折叠态不滚动：既没有可滚动区，也不该按帧响应 mutation（折叠卡只显示一行，
    // 但流式期间那一行每个 token 都在变）。
    if (!enabled) return undefined;
    const element = ref.current;
    if (!element) return undefined;
    if (typeof MutationObserver === 'undefined') return undefined;

    let frame: number | null = null;
    const observer = new MutationObserver(() => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        if (!pinnedRef.current) return;
        element.scrollTop = element.scrollHeight;
      });
    });
    observer.observe(element, { childList: true, characterData: true, subtree: true });

    return () => {
      observer.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [enabled, ref]);

  return { pinned, pinToBottom };
}
