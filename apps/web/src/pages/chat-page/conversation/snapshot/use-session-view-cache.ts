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

/**
 * 缓存的**字符体量**预算（按 `message.content` 累计）。
 *
 * 条数预算管不住字节：4000 条里只要有一条带整文件快照，实际占用就能到几十 MB
 * （实测单条消息在渲染进程里曾占 22 MiB 对象 + 25 MiB UTF-16 字符串）。条数
 * 相同、体量差两个数量级时，条数预算是失效的。
 *
 * 取 `message.content.length` 作代理：`content` 是这条消息的 trace 序列化
 * （正文 + 每个工具的 output 全在里面），是「这条消息有多重」最廉价且单调的
 * 信号；真去序列化整个对象来量字节会把切会话变成一次全量遍历。
 *
 * 8M 字符（UTF-16 下约 16 MiB）大约相当于 2～3 个最大的真实会话。**淘汰的
 * 代价只是「切回时重新拉一次 recovery」**——缓存本来就是纯优化，而 recovery
 * 自己也有 10 轮窗口，因此宁可淘汰得早一点。
 */
const MAX_CACHED_CONTENT_CHARS = 8_000_000;

/**
 * 单个会话条目的体量上限；超过就**不缓存**（切走即释放）。
 *
 * 这是针对「大会话把标签页压到 GB 级」的取舍。实测一个刚跑过大量工具调用的
 * 活跃会话，`/recovery` 的 10 轮窗口在出口瘦身后仍有 **17–24 MiB**（934 个 part，
 * 每个约 18 KB，全部是真实 stdout / 工具结果，不是冗余）。这类会话：
 * - **缓存收益极低**：切回时本来就要重建整棵渲染树（数百条消息 + 工具卡），
 *   省下的只是那一次 HTTP 往返；
 * - **代价极高**：一份就能吃掉整个 8M 字符预算，`MAX_CACHED_MESSAGE_COUNT`
 *   与 `MAX_CACHE_SIZE` 都拦不住它（条数少、条目少，但每份极重）。
 *
 * 取总预算的一半：保证「一个大会话不会把整个缓存挤空」，同时给小会话留下
 * 至少两份的空间。被跳过的会话走正常加载路径（显示 skeleton），行为与缓存
 * 未命中一致。
 */
const MAX_CACHED_SINGLE_ENTRY_CONTENT_CHARS = MAX_CACHED_CONTENT_CHARS / 2;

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
  /**
   * 该条目的字符体量（`messages[].content.length` 之和）。
   *
   * 在 `save` 时算一次并存下来，而不是每次预算判定都重算：预算判定在淘汰
   * 循环里每轮都要跑，重算会退化成「淘汰一次遍历全表一遍」。
   */
  contentChars: number;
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
 * 缓存是否超出预算：条目数 / 消息总条数 / 字符体量，任一超限都算超。
 *
 * 逐项累加并在超预算时立刻返回，避免为「十条长会话」的极端情况做完整求和。
 * 字符体量取 `entry.contentChars`（`save` 时已算好），不再重算消息内容。
 */
function exceedsCacheBudget(cache: ReadonlyMap<string, SessionViewCacheEntry>): boolean {
  if (cache.size > MAX_CACHE_SIZE) return true;
  let totalMessages = 0;
  let totalChars = 0;
  for (const entry of cache.values()) {
    totalMessages += entry.messages.length;
    if (totalMessages > MAX_CACHED_MESSAGE_COUNT) return true;
    totalChars += entry.contentChars;
    if (totalChars > MAX_CACHED_CONTENT_CHARS) return true;
  }
  return false;
}

/** 估算一组消息的字符体量（`content` 是每条消息的 trace 序列化）。 */
function estimateContentChars(messages: readonly ChatMessage[]): number {
  let total = 0;
  for (const message of messages) {
    total += message.content.length;
  }
  return total;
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

      const contentChars = estimateContentChars(messages);
      // 大会话不缓存：一份就能吃掉整个预算，而切回本来也要重建渲染树。
      // 注意要**先把已有条目清掉**——否则上一次（体量还小时）存进去的旧条目
      // 会留在缓存里继续占着内存，而这个会话已经不该被缓存了。
      if (contentChars > MAX_CACHED_SINGLE_ENTRY_CONTENT_CHARS) {
        cacheRef.current.delete(sessionId);
        return;
      }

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
        contentChars,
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
