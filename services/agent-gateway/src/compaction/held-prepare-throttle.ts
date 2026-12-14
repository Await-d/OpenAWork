/**
 * held 预生成的**会话级节流器**。
 *
 * 为什么必须有它：预生成挂在 `beforeUpstreamCall` 上（`round === 1 || 上一轮用过工具`
 * 即触发），而 `resolveAutomaticPreserveRecentTokens` 的入参含 `usedTokens` —— 每轮
 * 上下文都在长，保留尾部预算跟着变，`keepBoundary` 随之后移，`prefixMessages` 就变，
 * 预生成签名跟着变。结果是：**每一轮都算出一个「新」签名**，`HeldSummaryCache` 只好
 * 把上一轮在飞的上游请求顶掉（`superseded`）再发一次。
 *
 * 一次压缩 LLM 往返要 40~60s，而 agent 一轮工具往返只有 20~40s —— 请求永远跑不完，
 * 上游侧看到的现象就是「同一会话反复收到整份历史，且每次都在生成中途被断开」。
 * 这条链路烧掉的上游 token 全额由平台承担（失败请求不计费）。
 *
 * 节流口径：**同一会话在 `minIntervalMs` 内最多发起一次预生成**。取 120s 的理由是
 * 「大于一次压缩的典型耗时（40~60s）+ 一次工具往返」，让请求有机会跑完并把结果
 * 落进 `HeldSummaryCache`（TTL 必须不小于这个间隔，见 `held-session-compaction-cache`）。
 *
 * 环境变量 `OPENAWORK_COMPACTION_PREPARE_MIN_INTERVAL_MS`：
 * - 正整数：覆盖默认间隔；
 * - `0`：**显式关闭节流**（排障用，会退回「每轮都发」的旧行为）；
 * - 其余（空串 / 负数 / 小数 / 非数字）：回退默认值 —— 那说明这一项没被有意配置。
 *   这里刻意不做「越界夹取」：间隔没有硬上限，配多大都是运维的合法意图。
 */

const DEFAULT_MIN_INTERVAL_MS = 120_000;

/**
 * 上限只用于**防止 session 数量把 Map 撑爆**，不是业务语义。
 * 256 个会话的「上次预生成时刻」各占一个 number，代价可忽略。
 */
const DEFAULT_CAPACITY = 256;

export interface HeldPrepareThrottleOptions {
  /** 最小间隔（毫秒）。`0` 表示不节流。 */
  readonly minIntervalMs?: number;
  readonly capacity?: number;
  /** 注入时钟，测试用。 */
  readonly now?: () => number;
}

function resolveMinIntervalMs(): number {
  const raw = process.env['OPENAWORK_COMPACTION_PREPARE_MIN_INTERVAL_MS']?.trim() ?? '';
  if (raw === '0') return 0;
  const parsed = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return DEFAULT_MIN_INTERVAL_MS;
  return parsed;
}

export class HeldPrepareThrottle {
  private readonly lastPreparedAt = new Map<string, number>();
  private readonly minIntervalMs: number;
  private readonly capacity: number;
  private readonly now: () => number;

  constructor(options: HeldPrepareThrottleOptions = {}) {
    const configured = options.minIntervalMs ?? resolveMinIntervalMs();
    this.minIntervalMs = Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : 0;
    const capacity = options.capacity ?? DEFAULT_CAPACITY;
    this.capacity =
      Number.isFinite(capacity) && capacity > 0 ? Math.floor(capacity) : DEFAULT_CAPACITY;
    this.now = options.now ?? Date.now;
  }

  /**
   * 尝试占用一次预生成配额。
   *
   * 返回 `true` 表示可以发起；`false` 表示距上次发起还没到最小间隔，**本轮直接跳过**。
   * 跳过是静默的：它在 45%~70% 窗口区间里每轮都会发生，打日志只会淹没真正的异常。
   */
  tryAcquire(sessionId: string): boolean {
    if (this.minIntervalMs <= 0) return true;
    const now = this.now();
    const last = this.lastPreparedAt.get(sessionId);
    if (last !== undefined && now - last < this.minIntervalMs) return false;
    // 重插到末尾，维持 LRU 顺序（Map 迭代顺序 = 插入顺序）。
    this.lastPreparedAt.delete(sessionId);
    this.lastPreparedAt.set(sessionId, now);
    this.evictOverflow();
    return true;
  }

  /** 会话被删除 / 压缩已提交时清掉配额，让下一次进入 lead 窗口能立即预生成。 */
  reset(sessionId: string): void {
    this.lastPreparedAt.delete(sessionId);
  }

  clear(): void {
    this.lastPreparedAt.clear();
  }

  private evictOverflow(): void {
    while (this.lastPreparedAt.size > this.capacity) {
      const oldest = this.lastPreparedAt.keys().next().value;
      if (oldest === undefined) return;
      this.lastPreparedAt.delete(oldest);
    }
  }
}

/** 进程级单例：预生成配额天然是「每个会话每进程」的语义。 */
export const heldPrepareThrottle = new HeldPrepareThrottle();

export { DEFAULT_MIN_INTERVAL_MS };
