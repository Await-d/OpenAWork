/**
 * Bounded in-memory cache for summaries prepared ahead of a compaction boundary.
 * This module deliberately has no persistence or session-busy dependencies.
 */

export interface HeldSummarySignature {
  history: string;
  tail: string;
  model: string;
  config: string;
}

/** 进行中的预生成被中断的原因。**只用于观测**，不改变中断语义。 */
export type HeldFlightCancelReason = 'superseded' | 'invalidated' | 'capacity';

/**
 * 同会话签名变化时如何处理**在飞**的预生成。
 *
 * - `abort`（默认）：立即中断在飞的上游请求。省配额，但上游侧看到的是「连接被
 *   客户端关闭」——记一次 `client_cancelled`，已生成的 token 白烧且不计费。
 * - `detach`：解除登记但**不中断**，让已经付过钱的请求跑完；结果因 `isCurrent`
 *   为 false 被丢弃（不写缓存）。
 *
 * 为什么需要 `detach`：预生成签名含历史哈希，而保留尾部预算随 `usedTokens` 每轮
 * 漂移 —— 签名会在每一轮都变。`abort` 语义下这就退化成「每轮发一次、每轮被掐断」，
 * 请求永远跑不完。调用方（`held-session-compaction-cache`）配合节流器使用 `detach`，
 * 让单次往返有机会完成。
 *
 * **`invalidated` / `capacity` 永远 abort**：那两条是真正的资源回收（会话被删、
 * 缓存被撑爆），留着在飞请求只会让泄漏更严重。
 */
export type HeldFlightSupersedeMode = 'abort' | 'detach';

export interface HeldSummaryCacheOptions {
  capacity?: number;
  ttlMs?: number;
  failureCooldownMs?: number;
  now?: () => number;
  /**
   * 签名变化时是否中断在飞 flight。默认 `abort`（保持既有语义）。
   * 只有 `superseded` 受它影响，见 `HeldFlightSupersedeMode`。
   */
  supersedeInFlight?: HeldFlightSupersedeMode;
  /**
   * 进行中的预生成被中断时回调。
   *
   * 为什么需要：被中断的 flight 对调用方只表现为「promise resolve null」，而上游侧
   * 看到的是连接被关闭 —— 现象正是「上游还没返回完整内容就被取消」。这条路径此前
   * 完全静默，排查时无法与「预算超时」「用户停止」区分。
   *
   * 回调内的异常会被吞掉：观测失败不得反过来影响中断本身。
   */
  onFlightCancelled?: (input: { sessionId: string; reason: HeldFlightCancelReason }) => void;
}

interface CacheEntry<T> {
  signature: HeldSummarySignature;
  value: T;
  expiresAt: number;
}

interface FailureEntry {
  signature: HeldSummarySignature;
  expiresAt: number;
}

interface Flight<T> {
  signature: HeldSummarySignature;
  generation: number;
  controller: AbortController;
  promise: Promise<T | null>;
}

const DEFAULT_CAPACITY = 64;
const DEFAULT_TTL_MS = 60_000;
const DEFAULT_FAILURE_COOLDOWN_MS = 5_000;

function sameSignature(left: HeldSummarySignature, right: HeldSummarySignature): boolean {
  return (
    left.history === right.history &&
    left.tail === right.tail &&
    left.model === right.model &&
    left.config === right.config
  );
}

/** True while the remaining context budget is within the proactive lead window. */
export function isWithinCompactionLeadWindow(
  remainingTokens: number,
  leadWindowTokens: number,
): boolean {
  return (
    Number.isFinite(remainingTokens) &&
    Number.isFinite(leadWindowTokens) &&
    remainingTokens >= 0 &&
    leadWindowTokens >= 0 &&
    remainingTokens <= leadWindowTokens
  );
}

/**
 * Owns held summaries, failures, and per-session preparation flights.
 * `prepare` coalesces only requests with the same complete signature; stale,
 * invalidated, or aborted work resolves to null and is never cached.
 */
export class HeldSummaryCache<T> {
  private readonly entries = new Map<string, CacheEntry<T>>();
  private readonly failures = new Map<string, FailureEntry>();
  private readonly flights = new Map<string, Flight<T>>();
  private readonly activeGenerations = new Map<string, number>();
  private generationCounter = 0;
  private readonly capacity: number;
  private readonly ttlMs: number;
  private readonly failureCooldownMs: number;
  private readonly now: () => number;
  private readonly supersedeInFlight: HeldFlightSupersedeMode;
  private readonly onFlightCancelled:
    ((input: { sessionId: string; reason: HeldFlightCancelReason }) => void) | undefined;

  constructor(options: HeldSummaryCacheOptions = {}) {
    this.capacity = Math.max(1, Math.floor(options.capacity ?? DEFAULT_CAPACITY));
    this.ttlMs = Math.max(0, options.ttlMs ?? DEFAULT_TTL_MS);
    this.failureCooldownMs = Math.max(0, options.failureCooldownMs ?? DEFAULT_FAILURE_COOLDOWN_MS);
    this.now = options.now ?? Date.now;
    this.supersedeInFlight = options.supersedeInFlight ?? 'abort';
    this.onFlightCancelled = options.onFlightCancelled;
  }

  get(sessionId: string, signature: HeldSummarySignature): T | undefined {
    const entry = this.entries.get(sessionId);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(sessionId);
      return undefined;
    }
    if (!sameSignature(entry.signature, signature)) return undefined;
    this.entries.delete(sessionId);
    this.entries.set(sessionId, entry);
    return entry.value;
  }

  getCandidate(sessionId: string): { signature: HeldSummarySignature; value: T } | undefined {
    const entry = this.entries.get(sessionId);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(sessionId);
      return undefined;
    }
    this.entries.delete(sessionId);
    this.entries.set(sessionId, entry);
    return { signature: { ...entry.signature }, value: entry.value };
  }

  async prepare(
    sessionId: string,
    signature: HeldSummarySignature,
    prepareSummary: (signal: AbortSignal) => Promise<T | null>,
  ): Promise<T | null> {
    const cached = this.get(sessionId, signature);
    if (cached !== undefined) return cached;

    const existing = this.flights.get(sessionId);
    if (existing && sameSignature(existing.signature, signature)) return existing.promise;
    if (existing) {
      this.cancelFlight(sessionId, 'superseded', { abort: this.supersedeInFlight === 'abort' });
    }

    const failure = this.failures.get(sessionId);
    if (failure && failure.expiresAt > this.now() && sameSignature(failure.signature, signature)) {
      this.failures.delete(sessionId);
      this.failures.set(sessionId, failure);
      return null;
    }
    if (failure) this.failures.delete(sessionId);

    const generation = ++this.generationCounter;
    const controller = new AbortController();
    const flight: Flight<T> = {
      signature: { ...signature },
      generation,
      controller,
      promise: Promise.resolve(null),
    };
    flight.promise = Promise.resolve()
      .then(() => prepareSummary(controller.signal))
      .then(
        (value) => {
          if (!this.isCurrent(sessionId, flight)) return null;
          if (value !== null && this.ttlMs > 0) {
            this.entries.delete(sessionId);
            this.entries.set(sessionId, {
              signature: { ...signature },
              value,
              expiresAt: this.now() + this.ttlMs,
            });
            this.evictOverflow();
          }
          return value;
        },
        (error: unknown) => {
          if (!this.isCurrent(sessionId, flight)) return null;
          if (!controller.signal.aborted && this.failureCooldownMs > 0) {
            this.failures.set(sessionId, {
              signature: { ...signature },
              expiresAt: this.now() + this.failureCooldownMs,
            });
            this.evictFailureOverflow();
          }
          throw error;
        },
      )
      .finally(() => {
        if (this.flights.get(sessionId) === flight) {
          this.flights.delete(sessionId);
          this.activeGenerations.delete(sessionId);
        }
      });
    this.flights.set(sessionId, flight);
    this.activeGenerations.set(sessionId, generation);
    this.evictFlightOverflow();
    return flight.promise;
  }

  /** Invalidate cached data and fence/cancel any outstanding preparation. */
  invalidate(sessionId: string): void {
    this.entries.delete(sessionId);
    this.failures.delete(sessionId);
    this.cancelFlight(sessionId, 'invalidated');
  }

  /**
   * 解除一个 flight 的登记。
   *
   * `abort: false` 时**不中断**在飞请求（见 `HeldFlightSupersedeMode.detach`）：
   * flight 从 `flights` 移除后，`isCurrent` 会返回 false，其结果自然被丢弃。
   */
  private cancelFlight(
    sessionId: string,
    reason: HeldFlightCancelReason,
    options: { readonly abort?: boolean } = {},
  ): void {
    const flight = this.flights.get(sessionId);
    if (flight) {
      this.flights.delete(sessionId);
      this.activeGenerations.delete(sessionId);
      if (options.abort !== false) flight.controller.abort();
      this.reportCancelled(sessionId, reason);
    }
  }

  private reportCancelled(sessionId: string, reason: HeldFlightCancelReason): void {
    try {
      this.onFlightCancelled?.({ sessionId, reason });
    } catch {
      // 观测是增强项：回调抛错不得影响中断本身。
    }
  }

  clear(): void {
    for (const sessionId of new Set([
      ...this.entries.keys(),
      ...this.failures.keys(),
      ...this.flights.keys(),
    ])) {
      this.invalidate(sessionId);
    }
  }

  private isCurrent(sessionId: string, flight: Flight<T>): boolean {
    return (
      this.flights.get(sessionId) === flight &&
      this.activeGenerations.get(sessionId) === flight.generation &&
      !flight.controller.signal.aborted
    );
  }

  private evictOverflow(): void {
    while (this.entries.size > this.capacity) {
      const oldestSessionId = this.entries.keys().next().value;
      if (oldestSessionId === undefined) return;
      this.entries.delete(oldestSessionId);
    }
  }

  private evictFailureOverflow(): void {
    while (this.failures.size > this.capacity) {
      const oldestSessionId = this.failures.keys().next().value;
      if (oldestSessionId === undefined) return;
      this.failures.delete(oldestSessionId);
    }
  }

  private evictFlightOverflow(): void {
    while (this.flights.size > this.capacity) {
      const oldestSessionId = this.flights.keys().next().value;
      if (oldestSessionId === undefined) return;
      const oldestFlight = this.flights.get(oldestSessionId);
      this.flights.delete(oldestSessionId);
      this.activeGenerations.delete(oldestSessionId);
      oldestFlight?.controller.abort();
      // 容量驱逐会中断一个**已在飞**的上游调用（而不是等它跑完再丢弃结果）。
      // 中断本身是对的（资源保护），但必须留痕，否则这条路径在日志里不可见。
      if (oldestFlight) this.reportCancelled(oldestSessionId, 'capacity');
    }
  }
}
