import { describe, expect, it } from 'vitest';
import {
  formatNetworkTypeLabel,
  MAX_AUTO_RECONNECT_ATTEMPTS,
  resolveReconnectDelayMs,
  summarizeGatewayReconnect,
} from './reconnect-state';

describe('resolveReconnectDelayMs', () => {
  it('按重试次数返回递增等待并夹到最后一档', () => {
    expect(resolveReconnectDelayMs(0)).toBe(1_500);
    expect(resolveReconnectDelayMs(1)).toBe(1_500);
    expect(resolveReconnectDelayMs(2)).toBe(3_000);
    expect(resolveReconnectDelayMs(3)).toBe(6_000);
    expect(resolveReconnectDelayMs(5)).toBe(15_000);
    expect(resolveReconnectDelayMs(99)).toBe(15_000);
  });
});

describe('summarizeGatewayReconnect', () => {
  const now = 100_000;

  it('设备离线时提示等待网络而不是消耗重连次数', () => {
    expect(
      summarizeGatewayReconnect(
        {
          checking: false,
          internetConnected: false,
          nextRetryAt: null,
          reachable: null,
          retryAttempt: 0,
        },
        now,
      ),
    ).toEqual({
      title: '等待设备网络',
      detail: 'Wi-Fi 或蜂窝数据恢复后会自动重新检查 Gateway。',
      attemptText: null,
      waitSeconds: null,
    });
  });

  it('检查中、已连接与未检查状态文案', () => {
    expect(
      summarizeGatewayReconnect(
        {
          checking: true,
          internetConnected: true,
          nextRetryAt: null,
          reachable: false,
          retryAttempt: 2,
        },
        now,
      ),
    ).toEqual({
      title: '正在自动重连',
      detail: '正在验证当前网关地址是否可达。',
      attemptText: '第 2 / 5 次',
      waitSeconds: null,
    });
    expect(
      summarizeGatewayReconnect(
        {
          checking: false,
          internetConnected: true,
          nextRetryAt: null,
          reachable: true,
          retryAttempt: 0,
        },
        now,
      ).title,
    ).toBe('连接正常');
    expect(
      summarizeGatewayReconnect(
        {
          checking: false,
          internetConnected: true,
          nextRetryAt: null,
          reachable: null,
          retryAttempt: 0,
        },
        now,
      ).title,
    ).toBe('等待检查');
  });

  it('自动重连等待时计算倒计时与尝试次数', () => {
    expect(
      summarizeGatewayReconnect(
        {
          checking: false,
          internetConnected: true,
          nextRetryAt: now + 2_300,
          reachable: false,
          retryAttempt: 2,
        },
        now,
      ),
    ).toEqual({
      title: '等待自动重连',
      detail: '将在 3 秒后发起第 2 次重试。',
      attemptText: '第 2 / 5 次',
      waitSeconds: 3,
    });
    expect(
      summarizeGatewayReconnect(
        {
          checking: false,
          internetConnected: true,
          nextRetryAt: null,
          reachable: false,
          retryAttempt: MAX_AUTO_RECONNECT_ATTEMPTS,
        },
        now,
      ).title,
    ).toBe('自动重连已暂停');
    expect(
      summarizeGatewayReconnect(
        {
          checking: false,
          internetConnected: true,
          nextRetryAt: null,
          reachable: false,
          retryAttempt: 0,
        },
        now,
      ),
    ).toMatchObject({ title: 'Gateway 不可达', attemptText: null });
  });
});

describe('formatNetworkTypeLabel', () => {
  it('映射设备网络类型', () => {
    expect(formatNetworkTypeLabel('wifi')).toBe('Wi-Fi');
    expect(formatNetworkTypeLabel('cellular')).toBe('蜂窝数据');
    expect(formatNetworkTypeLabel('ethernet')).toBe('有线网络');
    expect(formatNetworkTypeLabel('')).toBe('未知类型');
  });
});
