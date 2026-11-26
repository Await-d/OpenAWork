/**
 * `useGatewayStatus` 的共享 store 不变量。
 *
 * 这个 hook 的价值全在「多消费方共享一份状态与一个定时器」上，而这些性质
 * 用类型检查看不出来，只能断言：
 * 1. 多个组件订阅同一网关时只发一次探活；
 * 2. 无网关地址时不探活、直接 offline；
 * 3. 探活失败降级 offline（不抛错）；
 * 4. 全部卸载后再挂载，仍能发起新一轮探活（在飞标志不会把后续探活卡死）。
 *
 * 用例之间靠 `cleanup()` 让订阅者归零进而 `stopProbing()`，使模块级单例回到
 * 「无网关地址」的干净态；因此不依赖用例顺序。
 */
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, renderHook, waitFor } from '@testing-library/react';

const checkMock = vi.fn();

vi.mock('@openAwork/web-client', () => ({
  createHealthClient: () => ({ check: checkMock }),
}));

const GATEWAY = 'https://gw.test';

// 必须静态导入：store 是模块级单例，动态 import + resetModules 会让被测 hook 与
// renderHook 各自加载一份 React 实例。
import { useGatewayStatus } from './use-gateway-status.js';

beforeEach(() => {
  checkMock.mockReset();
  checkMock.mockResolvedValue(true);
});

afterEach(() => {
  cleanup();
});

describe('useGatewayStatus — 共享探活 store', () => {
  it('多个消费方共享同一次探活，不会各发一份', async () => {
    const first = renderHook(() => useGatewayStatus(GATEWAY));
    const second = renderHook(() => useGatewayStatus(GATEWAY));

    await waitFor(() => {
      expect(checkMock).toHaveBeenCalledTimes(1);
    });

    expect(first.result.current).toBe('online');
    expect(second.result.current).toBe('online');
  });

  it('网关地址为空时直接 offline，且从不探活', () => {
    const { result } = renderHook(() => useGatewayStatus(''));

    expect(result.current).toBe('offline');
    expect(checkMock).not.toHaveBeenCalled();
  });

  it('探活失败降级为 offline，不向调用方抛错', async () => {
    checkMock.mockRejectedValue(new Error('network down'));

    const { result } = renderHook(() => useGatewayStatus(GATEWAY));

    await waitFor(() => {
      expect(result.current).toBe('offline');
    });
  });

  it('探活返回 false 时同样归为 offline', async () => {
    checkMock.mockResolvedValue(false);

    const { result } = renderHook(() => useGatewayStatus(GATEWAY));

    await waitFor(() => {
      expect(result.current).toBe('offline');
    });
  });

  it('全部卸载后重新挂载，仍会发起新一轮探活（在飞标志不会卡死）', async () => {
    const first = renderHook(() => useGatewayStatus(GATEWAY));
    await waitFor(() => {
      expect(checkMock).toHaveBeenCalledTimes(1);
    });

    first.unmount();
    checkMock.mockClear();

    const second = renderHook(() => useGatewayStatus(GATEWAY));
    await waitFor(() => {
      expect(checkMock).toHaveBeenCalledTimes(1);
    });
    expect(second.result.current).toBe('online');
  });
});
