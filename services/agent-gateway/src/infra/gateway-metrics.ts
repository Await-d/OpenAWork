import { Effect, Metric } from 'effect';

const DEFAULT_NAME_PREFIX = 'openawork_gateway';
const RESPONSE_DURATION_BOUNDARIES = [
  1, 5, 10, 25, 50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000,
] as const;

/** 未命中任何路由（404 / Fastify 没有 route 模板）时的兜底桶名。 */
const UNMATCHED_ROUTE_LABEL = '__unmatched__';

/** 路由序列溢出后的汇聚桶：宁可丢区分度，也不要让 `/metrics` 序列爆炸。 */
const OVERFLOW_ROUTE_LABEL = '__other__';

/**
 * 每路由直方图的序列上限。
 *
 * 路由键取 Fastify 的**模板**（`request.routeOptions.url`，如
 * `/sessions/:id/stream/active`），天然是静态有限集；上限只用来兜住「将来有人把
 * 带参数的真实 URL 写进来」的意外——溢出统一落到 `__other__`，已存在的序列继续累计。
 */
const MAX_ROUTE_SERIES = 256;

interface RouteDurationSeries {
  /** 与 `RESPONSE_DURATION_BOUNDARIES` 等长，值是「≤ 该边界」的**累计**计数。 */
  readonly buckets: number[];
  count: number;
  sum: number;
}

export interface GatewayMetricsOptions {
  readonly namePrefix?: string;
}

export interface GatewayMetricsSnapshot {
  readonly requestCount: Metric.CounterState<number>;
  readonly responseDuration: Metric.HistogramState;
  readonly responseStatuses: Readonly<Record<string, number>>;
}

export interface GatewayMetrics {
  readonly recordResponse: (statusCode: number, durationMs: number) => Effect.Effect<void>;
  /**
   * 记一条**按路由模板**的响应时长样本。
   *
   * 为什么需要：全局 `response_duration_ms` 分不清「是谁慢」——常驻 SSE 与几 MB 的
   * 快照响应会把 p99 拉满，而真正要回答的问题是「`/sessions/:id/stream/active`
   * 这种点查端点到底慢不慢」。没有路由维度时只能靠猜。
   */
  readonly recordRouteResponse: (route: string | undefined, durationMs: number) => void;
  readonly snapshot: Effect.Effect<GatewayMetricsSnapshot>;
  readonly prometheus: Effect.Effect<string>;
}

function normaliseNamePrefix(value: string | undefined): string {
  const normalised = (value ?? DEFAULT_NAME_PREFIX).trim().replace(/[^a-zA-Z0-9_]/g, '_');
  return normalised.length > 0 ? normalised : DEFAULT_NAME_PREFIX;
}

function normaliseDuration(durationMs: number): number {
  return Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0;
}

function normaliseStatus(statusCode: number): string {
  return Number.isInteger(statusCode) && statusCode >= 100 ? String(statusCode) : 'unknown';
}

function normaliseRouteLabel(route: string | undefined): string {
  const trimmed = typeof route === 'string' ? route.trim() : '';
  return trimmed.length > 0 ? trimmed : UNMATCHED_ROUTE_LABEL;
}

/** Prometheus 文本格式的标签值转义（`\` / `"` / 换行）。 */
function escapeLabelValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

function createRouteDurationSeries(): RouteDurationSeries {
  return { buckets: RESPONSE_DURATION_BOUNDARIES.map(() => 0), count: 0, sum: 0 };
}

/**
 * 记一次样本，语义与 Effect histogram 对齐：`buckets[i]` 是「≤ 第 i 个边界」的累计
 * 计数（Prometheus `le` 口径），`sum` 是毫秒总和，`+Inf` 桶取 `count`。
 */
function recordRouteDurationSample(series: RouteDurationSeries, durationMs: number): void {
  series.count += 1;
  series.sum += durationMs;
  for (const [index, boundary] of RESPONSE_DURATION_BOUNDARIES.entries()) {
    if (durationMs <= boundary) {
      series.buckets[index] = (series.buckets[index] ?? 0) + 1;
    }
  }
}

function renderRouteDurations(
  prefix: string,
  routeDurations: ReadonlyMap<string, RouteDurationSeries>,
): string[] {
  if (routeDurations.size === 0) {
    return [];
  }
  const metricName = `${prefix}_route_response_duration_ms`;
  const lines = [
    `# HELP ${metricName} HTTP response duration in milliseconds grouped by route template.`,
    `# TYPE ${metricName} histogram`,
  ];
  // 稳定顺序：同一份数据两次抓取的行序必须一致，否则快照断言与人工 diff 都在抖。
  const entries = [...routeDurations.entries()].sort(([left], [right]) =>
    left.localeCompare(right),
  );
  for (const [route, series] of entries) {
    const labels = `{route="${escapeLabelValue(route)}"`;
    for (const [index, boundary] of RESPONSE_DURATION_BOUNDARIES.entries()) {
      lines.push(`${metricName}_bucket${labels},le="${boundary}"} ${series.buckets[index] ?? 0}`);
    }
    lines.push(`${metricName}_bucket${labels},le="+Inf"} ${series.count}`);
    lines.push(`${metricName}_count${labels}} ${series.count}`);
    lines.push(`${metricName}_sum${labels}} ${series.sum}`);
  }
  return lines;
}

function renderPrometheus(
  prefix: string,
  snapshot: GatewayMetricsSnapshot,
  routeDurations: ReadonlyMap<string, RouteDurationSeries>,
): string {
  const statusMetricName = `${prefix}_response_status`;
  const durationMetricName = `${prefix}_response_duration_ms`;
  const lines = [
    `# HELP ${prefix}_requests_total Total HTTP requests handled by the gateway.`,
    `# TYPE ${prefix}_requests_total counter`,
    `${prefix}_requests_total ${snapshot.requestCount.count}`,
    `# HELP ${statusMetricName}_total HTTP responses grouped by status code.`,
    `# TYPE ${statusMetricName}_total counter`,
    ...Object.entries(snapshot.responseStatuses).map(
      ([status, count]) => `${statusMetricName}_total{status="${status}"} ${count}`,
    ),
    `# HELP ${durationMetricName} HTTP response duration in milliseconds.`,
    `# TYPE ${durationMetricName} histogram`,
    ...snapshot.responseDuration.buckets.map(
      ([boundary, count]) => `${durationMetricName}_bucket{le="${boundary}"} ${count}`,
    ),
    `${durationMetricName}_bucket{le="+Inf"} ${snapshot.responseDuration.count}`,
    `${durationMetricName}_count ${snapshot.responseDuration.count}`,
    `${durationMetricName}_sum ${snapshot.responseDuration.sum}`,
    ...renderRouteDurations(prefix, routeDurations),
    '',
  ];
  return lines.join('\n');
}

export function makeGatewayMetrics(options: GatewayMetricsOptions = {}): GatewayMetrics {
  const prefix = normaliseNamePrefix(options.namePrefix);
  const requestCount = Metric.counter(`${prefix}_requests`, {
    description: 'Total HTTP requests handled by the gateway.',
    incremental: true,
  });
  const responseDuration = Metric.histogram(`${prefix}_response_duration_ms`, {
    description: 'HTTP response duration in milliseconds.',
    boundaries: RESPONSE_DURATION_BOUNDARIES,
  });
  const responseStatus = Metric.frequency(`${prefix}_response_status`);

  // 每路由序列用普通 Map，不用 `Metric.tagged`：tag 是在**更新时**才绑定的，渲染侧
  // 枚举不出「出现过哪些 tag」，而 `/metrics` 需要遍历输出。代价是这份计数不走
  // Effect 的 Metric 注册表，`snapshot` 也不包含它——它只服务于 Prometheus 文本。
  const routeDurations = new Map<string, RouteDurationSeries>();

  const recordRouteResponse = (route: string | undefined, durationMs: number): void => {
    const key = normaliseRouteLabel(route);
    const sample = normaliseDuration(durationMs);
    const existing = routeDurations.get(key);
    if (existing !== undefined) {
      recordRouteDurationSample(existing, sample);
      return;
    }
    if (routeDurations.size >= MAX_ROUTE_SERIES) {
      const overflow = routeDurations.get(OVERFLOW_ROUTE_LABEL) ?? createRouteDurationSeries();
      routeDurations.set(OVERFLOW_ROUTE_LABEL, overflow);
      recordRouteDurationSample(overflow, sample);
      return;
    }
    const created = createRouteDurationSeries();
    routeDurations.set(key, created);
    recordRouteDurationSample(created, sample);
  };

  const recordResponse = (statusCode: number, durationMs: number): Effect.Effect<void> =>
    Effect.gen(function* () {
      yield* Metric.update(1)(requestCount);
      yield* Metric.update(normaliseDuration(durationMs))(responseDuration);
      yield* Metric.update(normaliseStatus(statusCode))(responseStatus);
    });

  const snapshot = Effect.gen(function* () {
    const requestState = yield* Metric.value(requestCount);
    const durationState = yield* Metric.value(responseDuration);
    const statusState = yield* Metric.value(responseStatus);
    return {
      requestCount: requestState,
      responseDuration: durationState,
      responseStatuses: Object.fromEntries(statusState.occurrences.entries()),
    } satisfies GatewayMetricsSnapshot;
  });

  return {
    recordResponse,
    recordRouteResponse,
    snapshot,
    prometheus: snapshot.pipe(
      Effect.map((value) => renderPrometheus(prefix, value, routeDurations)),
    ),
  };
}
