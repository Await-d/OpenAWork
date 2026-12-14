import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { makeGatewayMetrics } from '../../infra/gateway-metrics.js';

describe('gateway metrics', () => {
  it('records responses and exposes a stable Prometheus snapshot', async () => {
    const metrics = makeGatewayMetrics({ namePrefix: 'openawork_test_gateway' });

    await Effect.runPromise(metrics.recordResponse(201, 12));
    await Effect.runPromise(metrics.recordResponse(500, 30));

    const snapshot = await Effect.runPromise(metrics.snapshot);

    expect(snapshot.requestCount.count).toBe(2);
    expect(snapshot.responseDuration.count).toBe(2);
    expect(snapshot.responseDuration.sum).toBe(42);
    expect(snapshot.responseStatuses).toEqual({ '201': 1, '500': 1 });

    const exposition = await Effect.runPromise(metrics.prometheus);
    expect(exposition).toContain('openawork_test_gateway_requests_total 2');
    expect(exposition).toContain('openawork_test_gateway_response_status_total{status="500"} 1');
    expect(exposition).toContain('openawork_test_gateway_response_duration_ms_sum 42');
  });

  describe('per-route duration histogram', () => {
    const prefix = 'openawork_test_gateway';

    it('按路由模板累计，桶是累计值（Prometheus le 口径）', async () => {
      const metrics = makeGatewayMetrics({ namePrefix: prefix });

      metrics.recordRouteResponse('/sessions/:id/stream/active', 12);
      metrics.recordRouteResponse('/sessions/:id/stream/active', 300);
      metrics.recordRouteResponse('/sessions', 3);

      const exposition = await Effect.runPromise(metrics.prometheus);
      const line = (route: string, suffix: string) =>
        `${prefix}_route_response_duration_ms_${suffix}{route="${route}"`;

      // 12ms：≤25 及以上的所有桶都应含它；300ms：≤250 的桶不含、≤500 起才含。
      expect(exposition).toContain(`${line('/sessions/:id/stream/active', 'bucket')},le="25"} 1`);
      expect(exposition).toContain(`${line('/sessions/:id/stream/active', 'bucket')},le="250"} 1`);
      expect(exposition).toContain(`${line('/sessions/:id/stream/active', 'bucket')},le="500"} 2`);
      expect(exposition).toContain(`${line('/sessions/:id/stream/active', 'bucket')},le="+Inf"} 2`);
      expect(exposition).toContain(`${line('/sessions/:id/stream/active', 'count')}} 2`);
      expect(exposition).toContain(`${line('/sessions/:id/stream/active', 'sum')}} 312`);
      expect(exposition).toContain(`${line('/sessions', 'count')}} 1`);
    });

    it('没有路由模板（404 / 未匹配）落 __unmatched__，不写空标签', async () => {
      const metrics = makeGatewayMetrics({ namePrefix: prefix });

      metrics.recordRouteResponse(undefined, 5);
      metrics.recordRouteResponse('   ', 5);

      const exposition = await Effect.runPromise(metrics.prometheus);
      expect(exposition).toContain(
        `${prefix}_route_response_duration_ms_count{route="__unmatched__"} 2`,
      );
    });

    it('未记录过任何路由时不输出该指标（保持 /metrics 干净）', async () => {
      const metrics = makeGatewayMetrics({ namePrefix: prefix });

      await Effect.runPromise(metrics.recordResponse(200, 1));

      const exposition = await Effect.runPromise(metrics.prometheus);
      expect(exposition).not.toContain('route_response_duration_ms');
    });

    it('序列上限之外的未知路由汇聚到 __other__，已有序列继续累计', async () => {
      const metrics = makeGatewayMetrics({ namePrefix: prefix });
      const overflowRoute = '/synthetic/overflowed';

      for (let index = 0; index < 256; index += 1) {
        metrics.recordRouteResponse(`/synthetic/${index}`, 1);
      }
      metrics.recordRouteResponse(overflowRoute, 2);
      metrics.recordRouteResponse('/synthetic/0', 3);

      const exposition = await Effect.runPromise(metrics.prometheus);
      expect(exposition).toContain(
        `${prefix}_route_response_duration_ms_count{route="__other__"} 1`,
      );
      expect(exposition).not.toContain(`route="${overflowRoute}"`);
      expect(exposition).toContain(
        `${prefix}_route_response_duration_ms_count{route="/synthetic/0"} 2`,
      );
    });
  });
});
