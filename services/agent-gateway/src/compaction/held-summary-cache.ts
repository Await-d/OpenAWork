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

export interface HeldSummaryCacheOptions {
  capacity?: number;
  ttlMs?: number;
  failureCooldownMs?: number;
  now?: () => number;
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

  constructor(options: HeldSummaryCacheOptions = {}) {
    this.capacity = Math.max(1, Math.floor(options.capacity ?? DEFAULT_CAPACITY));
    this.ttlMs = Math.max(0, options.ttlMs ?? DEFAULT_TTL_MS);
    this.failureCooldownMs = Math.max(0, options.failureCooldownMs ?? DEFAULT_FAILURE_COOLDOWN_MS);
    this.now = options.now ?? Date.now;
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
    if (existing) this.cancelFlight(sessionId);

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
    this.cancelFlight(sessionId);
  }

  private cancelFlight(sessionId: string): void {
    const flight = this.flights.get(sessionId);
    if (flight) {
      this.flights.delete(sessionId);
      this.activeGenerations.delete(sessionId);
      flight.controller.abort();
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
    }
  }
}
