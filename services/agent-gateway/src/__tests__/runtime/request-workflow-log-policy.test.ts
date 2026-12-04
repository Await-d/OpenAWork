/**
 * 落库策略的规则锁死。
 *
 * 这里断言的是**排障契约**：失败请求与慢请求在任何模式下都不能被「优化」掉，否则
 * 「线上出问题 → 日志表里查不到」会比写放大更糟。因此默认模式（`sampled`）的两条
 * 保留规则、以及 `all` / `off` 的覆盖语义都在这里钉住。
 */

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_REQUEST_WORKFLOW_LOG_SLOW_MS,
  MAX_REQUEST_WORKFLOW_LOG_SLOW_MS,
  decideRequestWorkflowLogPersistence,
  describeRequestWorkflowLogPolicy,
  resolveRequestWorkflowLogMode,
  resolveRequestWorkflowLogSlowThresholdMs,
} from '../../runtime/request-workflow-log-sampling.js';

describe('resolveRequestWorkflowLogMode', () => {
  it('缺省时为 sampled', () => {
    expect(resolveRequestWorkflowLogMode({})).toBe('sampled');
  });

  it.each(['all', 'ALL', '  all  ', '1', 'true', 'on'])('%s 解析为 all', (value) => {
    expect(resolveRequestWorkflowLogMode({ OPENAWORK_WORKFLOW_LOG: value })).toBe('all');
  });

  it.each(['off', 'OFF', '0', 'false', 'none'])('%s 解析为 off', (value) => {
    expect(resolveRequestWorkflowLogMode({ OPENAWORK_WORKFLOW_LOG: value })).toBe('off');
  });

  it('无法识别的取值回落到 sampled（不静默变成 all/off）', () => {
    expect(resolveRequestWorkflowLogMode({ OPENAWORK_WORKFLOW_LOG: 'verbose' })).toBe('sampled');
  });
});

describe('resolveRequestWorkflowLogSlowThresholdMs', () => {
  it('缺省时为 200ms', () => {
    expect(resolveRequestWorkflowLogSlowThresholdMs({})).toBe(DEFAULT_REQUEST_WORKFLOW_LOG_SLOW_MS);
  });

  it('合法正整数被采用', () => {
    expect(
      resolveRequestWorkflowLogSlowThresholdMs({ OPENAWORK_WORKFLOW_LOG_SLOW_MS: '500' }),
    ).toBe(500);
  });

  it.each(['0', '-1', 'abc', ''])('非法取值 %s 回落到默认值', (value) => {
    expect(
      resolveRequestWorkflowLogSlowThresholdMs({ OPENAWORK_WORKFLOW_LOG_SLOW_MS: value }),
    ).toBe(DEFAULT_REQUEST_WORKFLOW_LOG_SLOW_MS);
  });

  it('超过上限时被截断（否则等于关掉慢请求保留）', () => {
    expect(
      resolveRequestWorkflowLogSlowThresholdMs({ OPENAWORK_WORKFLOW_LOG_SLOW_MS: '999999' }),
    ).toBe(MAX_REQUEST_WORKFLOW_LOG_SLOW_MS);
  });
});

describe('decideRequestWorkflowLogPersistence', () => {
  const sampled = { mode: 'sampled' as const, slowThresholdMs: 200 };

  it('sampled：失败请求必须落库', () => {
    expect(
      decideRequestWorkflowLogPersistence({ ...sampled, durationMs: 1, statusCode: 500 }),
    ).toEqual({ persist: true, reason: 'error-status' });
  });

  it('sampled：4xx 同样必须落库', () => {
    expect(
      decideRequestWorkflowLogPersistence({ ...sampled, durationMs: 1, statusCode: 401 }),
    ).toEqual({ persist: true, reason: 'error-status' });
  });

  it('sampled：达到阈值的慢请求落库（边界含等于）', () => {
    expect(
      decideRequestWorkflowLogPersistence({ ...sampled, durationMs: 200, statusCode: 200 }),
    ).toEqual({ persist: true, reason: 'slow' });
  });

  it('sampled：又快又成功的请求不落库', () => {
    expect(
      decideRequestWorkflowLogPersistence({ ...sampled, durationMs: 199, statusCode: 200 }),
    ).toEqual({ persist: false, reason: 'sampled-out' });
  });

  it('sampled：非有限耗时按 0 处理，不会被误判为慢请求', () => {
    expect(
      decideRequestWorkflowLogPersistence({
        ...sampled,
        durationMs: Number.NaN,
        statusCode: 200,
      }),
    ).toEqual({ persist: false, reason: 'sampled-out' });
  });

  /**
   * 499 = 客户端在响应写回前关掉连接。
   *
   * 它不是服务端失败：SPA 切会话 / effect 清理 / 取消轮询都会走到这里。按
   * `error-status` 落库意味着**每次切换会话**都写一行 `request_workflow_logs`
   * （同步 bun:sqlite，与 run-event 抢 WAL 写锁），并把噪声顶进排障面板。
   */
  it('sampled：499 不按失败落库（客户端断开不是服务端故障）', () => {
    expect(
      decideRequestWorkflowLogPersistence({ ...sampled, durationMs: 155, statusCode: 499 }),
    ).toEqual({ persist: false, reason: 'client-closed' });
  });

  it('sampled：慢的 499 仍按慢请求落库（服务端慢到客户端放弃才是真问题）', () => {
    expect(
      decideRequestWorkflowLogPersistence({ ...sampled, durationMs: 5_000, statusCode: 499 }),
    ).toEqual({ persist: true, reason: 'slow' });
  });

  it('sampled：499 的例外不外溢，相邻 4xx 仍按失败落库', () => {
    expect(
      decideRequestWorkflowLogPersistence({ ...sampled, durationMs: 1, statusCode: 498 }),
    ).toEqual({ persist: true, reason: 'error-status' });
    expect(
      decideRequestWorkflowLogPersistence({ ...sampled, durationMs: 1, statusCode: 500 }),
    ).toEqual({ persist: true, reason: 'error-status' });
  });

  it('all：任意请求都落库', () => {
    expect(
      decideRequestWorkflowLogPersistence({
        durationMs: 1,
        mode: 'all',
        slowThresholdMs: 200,
        statusCode: 200,
      }),
    ).toEqual({ persist: true, reason: 'mode-all' });
  });

  it('off：连失败请求也不落库（显式关闭优先于一切）', () => {
    expect(
      decideRequestWorkflowLogPersistence({
        durationMs: 9_999,
        mode: 'off',
        slowThresholdMs: 200,
        statusCode: 500,
      }),
    ).toEqual({ persist: false, reason: 'mode-off' });
  });
});

describe('describeRequestWorkflowLogPolicy', () => {
  it('默认策略明确表达「留失败、留慢请求、不记全量」', () => {
    expect(describeRequestWorkflowLogPolicy({})).toEqual({
      mode: 'sampled',
      slowThresholdMs: DEFAULT_REQUEST_WORKFLOW_LOG_SLOW_MS,
      persistsAllRequests: false,
      persistsFailedRequests: true,
      persistsSlowRequests: true,
    });
  });

  it('off 模式下三项全为 false', () => {
    expect(describeRequestWorkflowLogPolicy({ OPENAWORK_WORKFLOW_LOG: 'off' })).toMatchObject({
      mode: 'off',
      persistsAllRequests: false,
      persistsFailedRequests: false,
      persistsSlowRequests: false,
    });
  });

  it('all 模式下三项全为 true', () => {
    expect(describeRequestWorkflowLogPolicy({ OPENAWORK_WORKFLOW_LOG: 'all' })).toMatchObject({
      mode: 'all',
      persistsAllRequests: true,
      persistsFailedRequests: true,
      persistsSlowRequests: true,
    });
  });
});
