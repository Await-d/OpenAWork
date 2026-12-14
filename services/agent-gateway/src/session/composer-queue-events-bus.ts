/**
 * 待发队列变化总线（in-process）。
 *
 * 为什么需要它：待发队列（`session_composer_queue`）落在网关 SQLite 里，**服务端是唯一
 * 真相源**，但客户端过去没有任何订阅通道——只有「进入会话时水合」这一条读取路径。于是
 * A 端排队一条消息，B 端（同一会话、已打开）看不到它，直到 B 重新进会话才刷新；A 端移出
 * 一条，B 端的面板仍挂着它。
 *
 * 设计口径（与 `session-state-events-bus` / `notification-events-bus` 同构）：
 *   - 纯发布订阅，**不持久化、不重放**。断线期间的事件必然丢失，一致性由客户端**重新读
 *     全量队列**（`GET /sessions/:id/composer-queue`）兜底。
 *   - 广播只是**脏标记**，不携带任何队列内容（只有 sessionId + reason）。刻意不做增量
 *     协议：增量要做「谁的写入顺序是权威」的冲突消解，而队列本来就有 claim 租约与出队
 *     语义在管这些；把广播退化成「变了，你去读」能让「读到什么就是什么」这条不变量成立。
 *   - 订阅者自行按 `userId` 过滤（用户之间互不可见）。
 *   - **每条写路由成功后都必须发布**：漏一个发布点就是一次静默的跨端不同步（界面看起来
 *     正常，只是另一台设备永远慢一拍），排查时没有任何线索。
 */

export type ComposerQueueChangeReason =
  | 'attachments_bound'
  | 'claimed'
  | 'cleared'
  | 'enqueued'
  | 'removed'
  /** 用户调整了排队顺序（条目集合未变，仅先后次序变化）。 */
  | 'reordered';

export interface ComposerQueueChangedEvent {
  /** 变化的原因（诊断 / 客户端日志用；客户端一律按「脏标记」处理，不做分支）。 */
  reason: ComposerQueueChangeReason;
  sessionId: string;
  timestamp: number;
  type: 'composer_queue.changed';
  userId: string;
}

export type ComposerQueueEventsListener = (event: ComposerQueueChangedEvent) => void;

export interface ComposerQueueEventsBusStats {
  listenerCount: number;
  listenerErrorCount: number;
  publishedCount: number;
}

class ComposerQueueEventsBus {
  private listenerErrorCount = 0;
  private listeners = new Set<ComposerQueueEventsListener>();
  private publishedCount = 0;

  publish(event: ComposerQueueChangedEvent): void {
    this.publishedCount += 1;
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // 单个订阅者抛错不得让整条链断掉——在场的其他客户端仍需收到事件。
        // 这里刻意不引 logger：本模块被 HTTP 写路由同步引用，避免在请求路径上
        // 引入额外依赖（与 `session-state-events-bus` 同一取舍）。
        this.listenerErrorCount += 1;
      }
    }
  }

  subscribe(listener: ComposerQueueEventsListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  stats(): ComposerQueueEventsBusStats {
    return {
      listenerCount: this.listeners.size,
      listenerErrorCount: this.listenerErrorCount,
      publishedCount: this.publishedCount,
    };
  }

  /** 仅供测试 / 重启时清理用。运行时不要主动调用。 */
  __clearForTesting(): void {
    this.listeners.clear();
    this.listenerErrorCount = 0;
    this.publishedCount = 0;
  }
}

const bus = new ComposerQueueEventsBus();

export function publishComposerQueueChanged(event: ComposerQueueChangedEvent): void {
  bus.publish(event);
}

/**
 * 发布一次「队列变了」脏标记（补齐 `timestamp` 与 `type` 的便捷封装）。
 *
 * 收敛到这里而不是各调用方内联：`type` 字面量写错一处就是「客户端永远收不到该变化」，
 * 而 TypeScript 只能校验字面量类型、拦不住「忘了发」。HTTP 写路由与**服务端消费方**
 * （回合内插入 / 自动续跑）共用它，口径只有一份。
 *
 * ⚠️ 服务端消费也必须发：客户端面板的条目来自它自己水合出来的快照，只有收到脏标记才会
 * 重读。少了这一帧，条目就永远挂在面板上——而服务端早已把它出队（现场表现：消息明明
 * 发出去了，界面还显示「待发」，必须切会话 / 刷新才消失）。
 */
export function publishComposerQueueDirty(input: {
  reason: ComposerQueueChangeReason;
  sessionId: string;
  userId: string;
}): void {
  publishComposerQueueChanged({
    reason: input.reason,
    sessionId: input.sessionId,
    timestamp: Date.now(),
    type: 'composer_queue.changed',
    userId: input.userId,
  });
}

export function subscribeToComposerQueueEvents(listener: ComposerQueueEventsListener): () => void {
  return bus.subscribe(listener);
}

export function getComposerQueueEventsBusStats(): ComposerQueueEventsBusStats {
  return bus.stats();
}

export function __clearComposerQueueEventsBusForTesting(): void {
  bus.__clearForTesting();
}
