/**
 * 会话运行态变化总线（in-process）。
 *
 * 为什么需要它：`setPersistedSessionStateStatus` 是**唯一**的会话状态写入口
 * （25+ 个调用点：起流、工具边界、收尾、审批 / 提问暂停、审批后续跑、
 * handoff watcher 等）。它过去只写 SQLite，客户端因此只能靠
 * `SESSION_LIST_REVALIDATE_INTERVAL_MS`（15s）的兜底轮询感知「别的端 /
 * 网关侧起的轮」——待发队列 auto-run、定时任务、渠道消息、子代理唤醒都在
 * 网关侧起轮，客户端完全收不到通知，侧栏最长 15 秒后才从「已停止」变「活跃」。
 *
 * 契约（与 `notification-events-bus` 同构）：
 *   - 纯发布订阅，**不持久化、不重放**。重放 / 对账由 `GET /sessions` 快照承担。
 *   - **只在状态真的变化时发布**：调用方负责与旧值比较。这个函数每轮会被调用
 *     多次（起流、每个工具边界、收尾），不去重会把通道刷成噪声。
 *   - 订阅者自行按 `userId` 过滤（用户之间互不可见）。
 */

export type SessionStateStatusValue = 'idle' | 'running' | 'paused';

/**
 * 最近一轮的终态结果（`sessions.last_turn_status` 的取值域）。
 *
 * 类型放在这个叶子模块里而不是 `session-runtime-state.ts`：后者需要 import 本模块
 * 的广播函数，反向再 import 类型就成环。`session-runtime-state.ts` 仍对外导出同名
 * 类型（re-export），既有调用方不受影响。
 */
export type SessionTurnOutcomeValue = 'completed' | 'cancelled' | 'error';

export interface SessionStateChangedEvent {
  sessionId: string;
  /**
   * 广播这一拍该会话的 `last_turn_status`。
   *
   * **为什么必须随帧下发**：客户端列表的失败标识判据是
   * 「`state_status === 'idle'` 且 `last_turn_status === 'error'`」。只推
   * `stateStatus` 时，用户重试一轮成功、收尾回落 `idle` 的那一刻，客户端本地那份
   * `last_turn_status` 仍是上一次的 `error` —— 红点会**闪回来**，直到下一次
   * `GET /sessions` 快照（15s 级）才被纠正。把这一列并进同一帧，收尾即同步。
   *
   * `null` 表示「没有终态结果」（新建会话 / 正在跑 / 等待审批）。
   */
  lastTurnStatus: SessionTurnOutcomeValue | null;
  /** 变化后的状态（**不是**旧值）。 */
  stateStatus: SessionStateStatusValue;
  timestamp: number;
  type: 'session.state.changed';
  userId: string;
}

export type SessionStateEventsListener = (event: SessionStateChangedEvent) => void;

export interface SessionStateEventsBusStats {
  listenerCount: number;
  listenerErrorCount: number;
  publishedCount: number;
}

class SessionStateEventsBus {
  private listenerErrorCount = 0;
  private listeners = new Set<SessionStateEventsListener>();
  private publishedCount = 0;

  publish(event: SessionStateChangedEvent): void {
    this.publishedCount += 1;
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // 单个订阅者抛错不得让整条链断掉——在场的其他客户端仍需收到事件。
        // 这里刻意不引 logger：本模块被 stream.ts 的写路径同步引用，
        // 避免在状态写入链路上引入额外依赖。
        this.listenerErrorCount += 1;
      }
    }
  }

  subscribe(listener: SessionStateEventsListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  stats(): SessionStateEventsBusStats {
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

const bus = new SessionStateEventsBus();

export function publishSessionStateChangedEvent(event: SessionStateChangedEvent): void {
  bus.publish(event);
}

export function subscribeToSessionStateEvents(listener: SessionStateEventsListener): () => void {
  return bus.subscribe(listener);
}

export function getSessionStateEventsBusStats(): SessionStateEventsBusStats {
  return bus.stats();
}

export function __clearSessionStateEventsBusForTesting(): void {
  bus.__clearForTesting();
}
