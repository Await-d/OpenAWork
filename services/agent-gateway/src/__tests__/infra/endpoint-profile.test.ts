import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __resetEndpointProfileForTesting,
  resetEndpointProfile,
  snapshotEndpointProfile,
  startEndpointProfile,
} from '../../infra/endpoint-profile.js';

function findRoute(route: string) {
  return snapshotEndpointProfile().routes.find((item) => item.route === route) ?? null;
}

describe('endpoint profile', () => {
  beforeEach(() => {
    __resetEndpointProfileForTesting();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    __resetEndpointProfileForTesting();
  });

  it('未调用 finish 的请求不进入画像', () => {
    const recorder = startEndpointProfile('demo.route');
    recorder.note('sql', 10);

    expect(findRoute('demo.route')).toBeNull();
  });

  it('finish 后按 route 聚合分段耗时与计数', () => {
    const first = startEndpointProfile('demo.route');
    first.note('sql', 10);
    first.count('rows', 20);
    first.finish();

    const second = startEndpointProfile('demo.route');
    second.note('sql', 30);
    second.count('rows', 40);
    second.finish();

    const route = findRoute('demo.route');
    expect(route).not.toBeNull();
    expect(route?.sampleCount).toBe(2);
    expect(route?.successCount).toBe(2);
    expect(route?.failureCount).toBe(0);
    expect(route?.segments['sql']?.p50).toBe(10);
    expect(route?.segments['sql']?.max).toBe(30);
    expect(route?.segments['sql']?.avg).toBe(20);
    // counts 是**每次请求内累加**，聚合时给出跨样本分布。
    expect(route?.counts['rows']?.p50).toBe(20);
    expect(route?.counts['rows']?.max).toBe(40);
  });

  it('同样本内多次 note 同一分段会累加', () => {
    const recorder = startEndpointProfile('demo.route');
    recorder.note('sql', 10);
    recorder.note('sql', 15);
    recorder.finish();

    expect(findRoute('demo.route')?.segments['sql']?.p50).toBe(25);
  });

  it('finish 是幂等的，重复调用不会重复计入样本', () => {
    const recorder = startEndpointProfile('demo.route');
    recorder.note('sql', 5);
    recorder.finish();
    recorder.finish(false);

    const route = findRoute('demo.route');
    expect(route?.sampleCount).toBe(1);
    expect(route?.failureCount).toBe(0);
  });

  it('finish(false) 记为失败样本', () => {
    const recorder = startEndpointProfile('demo.route');
    recorder.finish(false);

    expect(findRoute('demo.route')?.failureCount).toBe(1);
  });

  it('measure 在抛错时仍记账并原样抛出', () => {
    const recorder = startEndpointProfile('demo.route');
    expect(() =>
      recorder.measure('boom', () => {
        throw new Error('expected');
      }),
    ).toThrow('expected');
    recorder.finish(false);

    expect(findRoute('demo.route')?.segments['boom']).toBeDefined();
  });

  it('measureAsync 在 reject 时仍记账并原样抛出', async () => {
    const recorder = startEndpointProfile('demo.route');
    await expect(
      recorder.measureAsync('boom', async () => {
        throw new Error('expected');
      }),
    ).rejects.toThrow('expected');
    recorder.finish(false);

    expect(findRoute('demo.route')?.segments['boom']).toBeDefined();
  });

  it('非法耗时被归一为 0，不会污染分位', () => {
    const recorder = startEndpointProfile('demo.route');
    recorder.note('sql', Number.NaN);
    recorder.note('sql', -5);
    recorder.finish();

    expect(findRoute('demo.route')?.segments['sql']?.p50).toBe(0);
  });

  it('每个路由的样本数受 OPENAWORK_ENDPOINT_PROFILE_SAMPLES 约束', () => {
    vi.stubEnv('OPENAWORK_ENDPOINT_PROFILE_SAMPLES', '2');
    for (const value of [10, 20, 30]) {
      const recorder = startEndpointProfile('demo.route');
      recorder.note('sql', value);
      recorder.finish();
    }

    const route = findRoute('demo.route');
    expect(route?.sampleCount).toBe(2);
    // 淘汰的是最早那条（10），保留 20 / 30。
    expect(route?.segments['sql']?.p50).toBe(20);
    expect(route?.segments['sql']?.max).toBe(30);
  });

  it('resetEndpointProfile 清空所有路由', () => {
    const recorder = startEndpointProfile('demo.route');
    recorder.finish();

    resetEndpointProfile();

    expect(snapshotEndpointProfile().routes).toHaveLength(0);
  });

  it('按样本数降序返回路由', () => {
    for (let index = 0; index < 3; index += 1) {
      startEndpointProfile('hot.route').finish();
    }
    startEndpointProfile('cold.route').finish();

    expect(snapshotEndpointProfile().routes.map((item) => item.route)).toEqual([
      'hot.route',
      'cold.route',
    ]);
  });
});
