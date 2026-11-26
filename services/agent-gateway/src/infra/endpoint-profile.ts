/**
 * 端点分段耗时画像（进程内、环形缓冲）。
 *
 * 为什么需要它：会话数一多，前端会同时常驻多条轮询（侧栏列表、运行态快照、
 * 终端面板、端口面板…）。只看全局 `/metrics` 的聚合直方图回答不了三个关键问题：
 * 「是列表 SQL 慢」「是逐会话运行时对账慢」「还是响应体太大」——而这三者对应的
 * 修法完全不同。这里给单个端点记录**分段耗时 + 输出体量**，用于建立可复现的基线，
 * 也用于改动前后做同口径对比。
 *
 * 设计约束：
 *  - 只有显式调用 `startEndpointProfile` 的端点才付出代价，默认零侵入；
 *  - 环形缓冲按端点各自封顶，内存占用不随请求量增长；
 *  - 计时一律用 `performance.now()`（单调时钟，不受系统时间调整影响，也不会
 *    消耗测试里对 `Date.now` 的 mock 队列）。
 */

/** 每个端点保留的样本上限。基线采集看的是近期分布，不需要全量历史。 */
export const ENDPOINT_PROFILE_MAX_SAMPLES_PER_ROUTE = 512;

/** 同时跟踪的端点上限，防止异常路径把 `route` 维度撑爆内存。 */
export const ENDPOINT_PROFILE_MAX_ROUTES = 64;

export interface EndpointProfileSample {
  readonly segments: Readonly<Record<string, number>>;
  readonly counts: Readonly<Record<string, number>>;
  readonly totalMs: number;
  readonly ok: boolean;
}

export interface EndpointMetricSummary {
  readonly samples: number;
  readonly p50: number;
  readonly p95: number;
  readonly max: number;
  readonly avg: number;
}

export interface EndpointProfileRouteSnapshot {
  readonly route: string;
  readonly sampleCount: number;
  readonly successCount: number;
  readonly failureCount: number;
  readonly totalMs: EndpointMetricSummary;
  readonly segments: Readonly<Record<string, EndpointMetricSummary>>;
  readonly counts: Readonly<Record<string, EndpointMetricSummary>>;
}

export interface EndpointProfileSnapshot {
  readonly routes: readonly EndpointProfileRouteSnapshot[];
}

export interface EndpointProfileRecorder {
  /** 包裹一段同步逻辑（典型：一次 SQLite 查询）并记录其耗时。异常时同样记账后抛出。 */
  readonly measure: <T>(segment: string, run: () => T) => T;
  /** 包裹一段异步逻辑并记录其耗时。异常时同样记账后抛出。 */
  readonly measureAsync: <T>(segment: string, run: () => Promise<T>) => Promise<T>;
  /** 直接记一段已经量好的耗时（调用方自己掌握起止点）。 */
  readonly note: (segment: string, durationMs: number) => void;
  /** 记录一个数值型指标（行数、响应字节数等），聚合时给出 sum / avg / max。 */
  readonly count: (field: string, value: number) => void;
  /** 收尾并写入环形缓冲。幂等：重复调用只有第一次生效。 */
  readonly finish: (ok?: boolean) => void;
}

interface RouteBucket {
  readonly samples: EndpointProfileSample[];
}

const routeBuckets = new Map<string, RouteBucket>();

function resolveMaxSamplesPerRoute(): number {
  const raw = globalThis.process?.env['OPENAWORK_ENDPOINT_PROFILE_SAMPLES'];
  const parsed = raw === undefined ? Number.NaN : Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return ENDPOINT_PROFILE_MAX_SAMPLES_PER_ROUTE;
  }
  return Math.min(parsed, 8_192);
}

function toFiniteNonNegative(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/** nearest-rank 分位，避免插值带来的「看起来比实际更好」的乐观读数。 */
function quantile(sortedAsc: readonly number[], ratio: number): number {
  if (sortedAsc.length === 0) {
    return 0;
  }
  const rank = Math.ceil(ratio * sortedAsc.length);
  const index = Math.min(Math.max(rank - 1, 0), sortedAsc.length - 1);
  return sortedAsc[index] ?? 0;
}

function summarize(values: readonly number[]): EndpointMetricSummary {
  if (values.length === 0) {
    return { samples: 0, p50: 0, p95: 0, max: 0, avg: 0 };
  }
  const sorted = [...values].sort((left, right) => left - right);
  let sum = 0;
  for (const value of sorted) {
    sum += value;
  }
  return {
    samples: sorted.length,
    p50: quantile(sorted, 0.5),
    p95: quantile(sorted, 0.95),
    max: sorted[sorted.length - 1] ?? 0,
    avg: Math.round(sum / sorted.length),
  };
}

function bucketFor(route: string): RouteBucket | null {
  const existing = routeBuckets.get(route);
  if (existing) {
    return existing;
  }
  if (routeBuckets.size >= ENDPOINT_PROFILE_MAX_ROUTES) {
    return null;
  }
  const created: RouteBucket = { samples: [] };
  routeBuckets.set(route, created);
  return created;
}

function appendSample(route: string, sample: EndpointProfileSample): void {
  const bucket = bucketFor(route);
  if (!bucket) {
    return;
  }
  bucket.samples.push(sample);
  const maxSamples = resolveMaxSamplesPerRoute();
  if (bucket.samples.length > maxSamples) {
    bucket.samples.splice(0, bucket.samples.length - maxSamples);
  }
}

/**
 * 开始一次端点画像。返回的 recorder 必须调用 `finish()`，否则该次请求不会进入
 * 环形缓冲（`flushRequestWorkflow` 之前提前 return 的路径本就不该被计入）。
 */
export function startEndpointProfile(route: string): EndpointProfileRecorder {
  const startedAt = performance.now();
  const segments: Record<string, number> = {};
  const counts: Record<string, number> = {};
  let finished = false;

  const commit = (ok: boolean): void => {
    if (finished) {
      return;
    }
    finished = true;
    appendSample(route, {
      segments: { ...segments },
      counts: { ...counts },
      totalMs: toFiniteNonNegative(performance.now() - startedAt),
      ok,
    });
  };

  return {
    measure: <T>(segment: string, run: () => T): T => {
      const stepStartedAt = performance.now();
      try {
        return run();
      } finally {
        segments[segment] = (segments[segment] ?? 0) + (performance.now() - stepStartedAt);
      }
    },
    measureAsync: async <T>(segment: string, run: () => Promise<T>): Promise<T> => {
      const stepStartedAt = performance.now();
      try {
        return await run();
      } finally {
        segments[segment] = (segments[segment] ?? 0) + (performance.now() - stepStartedAt);
      }
    },
    note: (segment: string, durationMs: number): void => {
      segments[segment] = (segments[segment] ?? 0) + toFiniteNonNegative(durationMs);
    },
    count: (field: string, value: number): void => {
      counts[field] = (counts[field] ?? 0) + toFiniteNonNegative(value);
    },
    finish: (ok = true): void => {
      commit(ok);
    },
  };
}

function readSegmentValues(
  samples: readonly EndpointProfileSample[],
  pick: (sample: EndpointProfileSample) => Readonly<Record<string, number>>,
): Map<string, number[]> {
  const collected = new Map<string, number[]>();
  for (const sample of samples) {
    for (const [name, value] of Object.entries(pick(sample))) {
      const bucket = collected.get(name);
      if (bucket) {
        bucket.push(value);
      } else {
        collected.set(name, [value]);
      }
    }
  }
  return collected;
}

function summarizeByName(collected: Map<string, number[]>): Record<string, EndpointMetricSummary> {
  const summary: Record<string, EndpointMetricSummary> = {};
  for (const [name, values] of collected) {
    summary[name] = summarize(values);
  }
  return summary;
}

export function snapshotEndpointProfile(): EndpointProfileSnapshot {
  const routes: EndpointProfileRouteSnapshot[] = [];
  for (const [route, bucket] of routeBuckets) {
    const samples = bucket.samples;
    const successCount = samples.filter((sample) => sample.ok).length;
    routes.push({
      route,
      sampleCount: samples.length,
      successCount,
      failureCount: samples.length - successCount,
      totalMs: summarize(samples.map((sample) => sample.totalMs)),
      segments: summarizeByName(readSegmentValues(samples, (sample) => sample.segments)),
      counts: summarizeByName(readSegmentValues(samples, (sample) => sample.counts)),
    });
  }
  routes.sort((left, right) => right.sampleCount - left.sampleCount);
  return { routes };
}

export function resetEndpointProfile(): void {
  routeBuckets.clear();
}

/** 仅供测试：绕过环境变量直接控制每端点样本上限。 */
export function __resetEndpointProfileForTesting(): void {
  routeBuckets.clear();
}
