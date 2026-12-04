import { useCallback, useMemo, useRef } from 'react';
import type { ChatMessage } from '../../../../components/conversation-runtime/messages/support.js';
import type { ChatRightPanelState } from '../../state/chat-stream-state.js';
import type { RecoveredActiveAssistantStream } from '../../../../components/conversation-runtime/stream/stream-recovery.js';

/**
 * 条目上限：只保留最近用过的几个会话视图。
 *
 * ChatPage 在切会话时**不会 unmount**（同一条路由只换 params），所以这份缓存会在
 * 一次浏览中持续持有 N 个会话的完整消息数组（含工具输出全文）与流式快照。
 * 该值从 10 降到 4，现在再降到 3：缓存命中的收益只是「省掉一次 `/recovery` 往返 +
 * 一次骨架屏」，而切回本来就要重建整棵渲染树（数百条消息 + 工具卡），因此**多留
 * 一个会话的边际收益很低，边际成本却是一整份转录**。超出部分退化为「切回时重新
 * 拉取」（recovery 自己也有 10 轮窗口），换来的是明确的内存上界。
 */
const MAX_CACHE_SIZE = 3;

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

/**
 * 条目空闲多久后视为失效（惰性淘汰，**不挂定时器**）。
 *
 * 上面的三条预算都只约束「同时驻留多少」，管不住「驻留多久」：开着标签页把三个
 * 中等会话切一遍然后放着不动，这三份转录会一直占着内存直到用户切到别的路由或刷新。
 * 而缓存的全部价值就是「切走 → 马上切回」这一小段时间——超过几分钟没回来，用户
 * 再切回来时本来也要重新拉 recovery 才能看到最新内容（缓存命中同样会立刻被
 * `invalidate` 掉并触发一次全量快照）。
 *
 * 判据是**惰性**的：只在 `save` / `restore` 时顺带清理。刻意不挂 `setInterval`——
 * 这是纯优化缓存，为它引入后台任务既无必要，也会让「切回时是否重新加载」变成
 * 一个依赖定时器精度的不可预期行为。
 */
const MAX_CACHE_IDLE_MS = 5 * 60 * 1000;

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
   * 该条目的字符体量 = `messages[].content.length` 之和 **+** 流式快照的估算体量。
   *
   * 在 `save` 时算一次并存下来，而不是每次预算判定都重算：预算判定在淘汰
   * 循环里每轮都要跑，重算会退化成「淘汰一次遍历全表一遍」。
   *
   * **它总是完整估算**：超限（含遍历跑不完）的条目根本不会进缓存，所以这里
   * 不会出现 `CharEstimate.exhausted` 那种下界值——总预算累加因此不会被低估。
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

/**
 * 估算一组消息的字符体量（`content` 是每条消息的 trace 序列化）。
 *
 * 只量 `content`、**不量 `rawContent`**：后者是同一份内容反序列化出来的对象，
 * 量它等于双算，而 `content` 是「这条消息有多重」最廉价且单调的信号。代价是
 * 估算值是**下界**（对象自身的开销不在内）——配合单条上限使用已经足够，因为
 * 它只需要在「小得可以缓存」与「大到不该缓存」之间分开。
 */
function estimateContentChars(messages: readonly ChatMessage[]): number {
  let total = 0;
  for (const message of messages) {
    total += message.content.length;
  }
  return total;
}

interface CharEstimate {
  /** 累计的字符串长度（`exhausted` 为 true 时只是**下界**）。 */
  chars: number;
  /**
   * 遍历是否因**节点上限**而中止。
   *
   * 为 true 时 `chars` 只是下界，调用方**必须按超限处理**：结构复杂度到这个量级
   * 本身就说明这份快照不该进缓存，而不是「它恰好很轻」。早先的实现直接返回
   * 偏低值，于是一个「海量短字符串」的超大快照会被当成小条目缓存下来——那正是
   * 这条判据要防的东西。
   */
  exhausted: boolean;
}

/**
 * 有界估算一组未知结构的字符体量（累计字符串长度）。
 *
 * 遍历用**显式栈**而不是递归：快照里嵌套很深（part → input → 多层参数对象），
 * 递归会爆栈。也正因为是显式栈，**不需要深度上限**——真正要防的是「遍历工作量
 * 失控」，而那是节点数的事；加一个深度上限只会让深层结构静默低估。
 *
 * 两个退出点：
 * - `charBudget`：累计已超预算就立即返回。调用方只关心「是否超限」，而大会话
 *   正是最需要快速判定的场景（实测活跃会话的单条快照可达 17–24 MiB）。
 *   实测（934 part × 18KB 的快照）：命中预算时只访问 2211 个节点 / **1.16ms**，
 *   而不带预算的完整遍历要跑完 934 个 part——这条提前退出是主要的性能保障；
 * - `MAX_NODES`：防「海量短字符串 / 数字」的病态结构把遍历拖长。命中时返回
 *   `exhausted: true`，**不得**当作真实体量使用（见 `CharEstimate`）。
 *   取 10 万：真实快照在命中预算前只用到 2～3 千个节点（普通会话 639、
 *   轻量会话 152），留了 30 倍以上余量；而 30 万元素的数组实测要 27ms，
 *   这个上限把最坏开销压在 ~14ms。
 *
 * `seen` 按对象身份去重，因此同一个 `output` 对象被两处引用时只计一次。
 */
function estimateUnknownChars(roots: readonly unknown[], charBudget: number): CharEstimate {
  const MAX_NODES = 100_000;
  const seen = new WeakSet<object>();
  const stack: unknown[] = [...roots];
  let total = 0;
  let visited = 0;
  while (stack.length > 0) {
    visited += 1;
    if (visited > MAX_NODES) return { chars: total, exhausted: true };
    const value = stack.pop();
    if (typeof value === 'string') {
      total += value.length;
      if (total > charBudget) return { chars: total, exhausted: false };
      continue;
    }
    if (value === null || typeof value !== 'object') continue;
    if (seen.has(value)) continue;
    seen.add(value);
    const children: unknown[] = Array.isArray(value)
      ? value
      : Object.values(value as Record<string, unknown>);
    for (const child of children) {
      stack.push(child);
    }
  }
  return { chars: total, exhausted: false };
}

/**
 * 估算流式快照的字符体量。
 *
 * 快照里有两大块**不在 `messages` 里**的持有量，此前完全不受单条上限约束：
 * - `recoveredStream.parts` / `text` / `thinkingBlocks`：正在流式的那一条消息还没落进
 *   `messages`，这份是它唯一的持有者；
 * - `rightPanelState.toolCalls[].input` / `output` / `attachments`：工具输出全文与
 *   `computer_use` 的截图 base64。
 *
 * 两者放进**同一次**遍历（共享 `WeakSet`）：`getToolCallCards` 只重建外层卡片对象，
 * 卡片里的 `output` 与 tool part 的 `output` 是同一个引用，共享引用因此只计一次。
 * 仍有重复的部分只会让估算偏高，方向是安全的（宁可不缓存，也不撑爆内存）。
 */
function estimateStreamingSnapshotChars(
  snapshot: SessionViewStreamingSnapshot,
  charBudget: number,
): CharEstimate {
  return estimateUnknownChars([snapshot.recoveredStream, snapshot.rightPanelState], charBudget);
}

/**
 * 惰性清理空闲超时的条目。
 *
 * 只在 `save` / `restore` 时顺带跑一遍（理由见 `MAX_CACHE_IDLE_MS`）：
 * 不挂定时器，也就不会出现「放着不动的标签页自己跑一个后台任务」。
 */
function pruneIdleEntries(cache: Map<string, SessionViewCacheEntry>, now: number): void {
  for (const [sessionId, entry] of cache) {
    if (now - entry.timestamp > MAX_CACHE_IDLE_MS) {
      cache.delete(sessionId);
    }
  }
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

      const now = Date.now();
      pruneIdleEntries(cacheRef.current, now);

      // 单条上限必须把流式快照算进来：一个「消息很小、工具输出巨大」的会话，
      // 其快照可能比 `messages` 还重，只量 messages 等于对它完全不设防。
      // 消息本身已超限时不必再估快照（判定已经成立），省掉一次无意义的深走。
      const messageChars = estimateContentChars(messages);
      let contentChars = messageChars;
      // 快照结构复杂到跑不完遍历时**同样不缓存**：那时 `chars` 只是下界，
      // 拿它做判断会把一个超大快照当成小条目留下。
      let snapshotExhausted = false;
      if (streamingSnapshot && messageChars <= MAX_CACHED_SINGLE_ENTRY_CONTENT_CHARS) {
        const estimate = estimateStreamingSnapshotChars(
          streamingSnapshot,
          MAX_CACHED_SINGLE_ENTRY_CONTENT_CHARS - messageChars,
        );
        contentChars = messageChars + estimate.chars;
        snapshotExhausted = estimate.exhausted;
      }
      // 大会话不缓存：一份就能吃掉整个预算，而切回本来也要重建渲染树。
      // 注意要**先把已有条目清掉**——否则上一次（体量还小时）存进去的旧条目
      // 会留在缓存里继续占着内存，而这个会话已经不该被缓存了。
      if (snapshotExhausted || contentChars > MAX_CACHED_SINGLE_ENTRY_CONTENT_CHARS) {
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
        timestamp: now,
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
    const entry = cacheRef.current.get(sessionId);
    if (!entry) return null;
    // 空闲超时：切走太久没回来，这份快照的命中价值已经低于它占的内存。
    // 惰性判定（而不是等下一次 `save` 才清）——否则「放着不动 + 只切回这一个」
    // 的场景永远不会触发清理。
    if (Date.now() - entry.timestamp > MAX_CACHE_IDLE_MS) {
      cacheRef.current.delete(sessionId);
      return null;
    }
    return entry;
  }, []);

  const invalidate = useCallback((sessionId: string) => {
    cacheRef.current.delete(sessionId);
  }, []);

  return useMemo(() => ({ save, restore, invalidate }), [save, restore, invalidate]);
}
