import { useCallback, useMemo, useRef } from 'react';
import type { ChatMessage } from '../../../../components/conversation-runtime/messages/support.js';
import type { ChatRightPanelState } from '../../state/chat-stream-state.js';
import type { RecoveredActiveAssistantStream } from '../../../../components/conversation-runtime/stream/stream-recovery.js';

/**
 * 条目上限：只保留最近用过的几个会话视图。
 *
 * 原先为 10，而 ChatPage 在切会话时**不会 unmount**（同一条路由只换 params），
 * 所以这份缓存会在一次浏览中持续持有 N 个会话的完整消息数组（含工具输出全文）
 * 与流式快照。开 5～10 个会话来回切时会直接压到上限 —— 内存只增不减，切会话也越来越慢。
 * 降到 4 后，超出部分退化为「切回时重新拉取」（本来也是有限窗口的 recovery），
 * 换来的是明确的内存上界。
 */
const MAX_CACHE_SIZE = 4;

/**
 * 缓存的消息总条数预算。
 *
 * 单看条目数不够：一个 2000 条的长会话（每条含工具输出全文）可能比十个短会话还重。
 * 按总条数淘汰可以让「两三个长会话」先挤掉最旧的，而不是让四条长会话全部驻留。
 * 至少保留条目数 1（刚存进来的当前会话），因此不会把当前视图自己淘汰掉。
 */
const MAX_CACHED_MESSAGE_COUNT = 4000;

export interface SessionViewStreamingSnapshot {
  recoveredStream: RecoveredActiveAssistantStream;
  rightPanelState: ChatRightPanelState;
}

export interface SessionViewCacheEntry {
  messages: ChatMessage[];
  scrollTop: number;
  scrollHeight: number;
  /**
   * 离开该会话时视口距**真正底部**的距离（px）。
   *
   * 恢复定位用它而不是绝对 `scrollTop`：列表是「尾部窗口」（恢复时
   * `visibleMessageCount` 被重置为默认值）+ 虚拟化估算高度，两次进入的总高度
   * 并不相等，绝对位置在不同布局下语义会漂移。距底距离是相对量，恢复时按
   * 当场测量的高度换算，天然免疫布局差异——上次停在最新的会话，恢复后仍落在
   * 最新处并继续跟随。
   *
   * 拿不到滚动区时按 0 处理（视作「在最新处」）：切回该会话应当停在最新消息
   * 处，而不是停在顶部。
   */
  distanceFromBottom: number;
  timestamp: number;
  streamingSnapshot?: SessionViewStreamingSnapshot;
}

export interface SessionViewCacheReturn {
  save: (
    sessionId: string,
    messages: ChatMessage[],
    scrollRegion: HTMLDivElement | null,
    streamingSnapshot?: SessionViewStreamingSnapshot,
  ) => void;
  restore: (sessionId: string) => SessionViewCacheEntry | null;
  invalidate: (sessionId: string) => void;
}

/**
 * 缓存是否超出预算：条目数或消息总条数任一超限都算超。
 *
 * 逐条累加并在超预算时立刻返回，避免为「十条长会话」的极端情况做完整求和。
 */
function exceedsCacheBudget(cache: ReadonlyMap<string, SessionViewCacheEntry>): boolean {
  if (cache.size > MAX_CACHE_SIZE) return true;
  let totalMessages = 0;
  for (const entry of cache.values()) {
    totalMessages += entry.messages.length;
    if (totalMessages > MAX_CACHED_MESSAGE_COUNT) return true;
  }
  return false;
}

export function useSessionViewCache(): SessionViewCacheReturn {
  const cacheRef = useRef(new Map<string, SessionViewCacheEntry>());

  const save = useCallback(
    (
      sessionId: string,
      messages: ChatMessage[],
      scrollRegion: HTMLDivElement | null,
      streamingSnapshot?: SessionViewStreamingSnapshot,
    ) => {
      // Allow saving when there's at least messages OR an in-flight streaming snapshot.
      if (!sessionId || (messages.length === 0 && !streamingSnapshot)) return;

      const scrollTop = scrollRegion?.scrollTop ?? 0;
      const scrollHeight = scrollRegion?.scrollHeight ?? 0;
      const clientHeight = scrollRegion?.clientHeight ?? 0;
      const entry: SessionViewCacheEntry = {
        messages,
        scrollTop,
        scrollHeight,
        // 拿不到滚动区时按「在最新处」记录（0），恢复即贴底；按 0 距离而不是
        // 「不记录」是为了让恢复路径永远有一条明确裁决，不依赖缺省值语义。
        distanceFromBottom: scrollRegion ? Math.max(0, scrollHeight - clientHeight - scrollTop) : 0,
        timestamp: Date.now(),
        ...(streamingSnapshot ? { streamingSnapshot } : {}),
      };

      const cache = cacheRef.current;
      // Delete first to refresh insertion order
      cache.delete(sessionId);
      cache.set(sessionId, entry);

      // Evict oldest entries until both the entry count and the total message
      // budget are satisfied. 保留至少 1 条：刚存进来的当前会话不会被自己挤掉。
      while (cache.size > 1 && exceedsCacheBudget(cache)) {
        const firstKey = cache.keys().next().value;
        if (firstKey === undefined) break;
        cache.delete(firstKey);
      }
    },
    [],
  );

  const restore = useCallback((sessionId: string): SessionViewCacheEntry | null => {
    return cacheRef.current.get(sessionId) ?? null;
  }, []);

  const invalidate = useCallback((sessionId: string) => {
    cacheRef.current.delete(sessionId);
  }, []);

  return useMemo(() => ({ save, restore, invalidate }), [save, restore, invalidate]);
}
