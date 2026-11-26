// @vitest-environment jsdom

/**
 * `closeTransports` 的作用域语义 + 「请求没发出去必须报错」不变量。
 *
 * 背景（真实缺陷）：新建会话的首条消息只在 `ws.onopen` 里 dispatch。若在上一个
 * 会话 attach 传输的收尾动作里无作用域地掐断传输，世代号会被推进，`onopen`
 * 于是静默 return：消息没发出去、`settled` 仍为 false、界面永远停在「等待接收」，
 * 而网关连一条用户消息都没有（刷新后对话是空的）。这两条一起守住：
 *
 * 1. 带 `onlySessionId` 的收尾**不得**动已属于别的会话的传输；
 * 2. 真的被作废时，必须走 `STREAM_NOT_SENT`，不能静默。
 */
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '../../stores/auth/auth.js';
import { useGatewayClient } from './useGatewayClient.js';

class MockWebSocket {
  static instances: MockWebSocket[] = [];
  static readonly OPEN = 1;
  static readonly CLOSED = 3;

  onclose: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onopen: (() => void) | null = null;
  readyState = MockWebSocket.OPEN;
  sentPayloads: string[] = [];

  constructor(_url: string) {
    MockWebSocket.instances.push(this);
  }

  send(payload: string) {
    this.sentPayloads.push(payload);
  }

  close() {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.();
  }
}

let previousAuthState: ReturnType<typeof useAuthStore.getState>;

beforeEach(() => {
  previousAuthState = useAuthStore.getState();
  sessionStorage.clear();
  vi.stubGlobal('WebSocket', MockWebSocket);
  useAuthStore.setState({
    accessToken: 'token-test',
    gatewayUrl: 'https://gw.test',
    tokenExpiresAt: null,
  });
});

afterEach(() => {
  cleanup();
  useAuthStore.setState(previousAuthState, true);
  sessionStorage.clear();
  MockWebSocket.instances.length = 0;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('useGatewayClient 传输收尾作用域', () => {
  it('带 onlySessionId 的收尾不动已属于别的会话的传输，首条消息照常发出', () => {
    const onError = vi.fn();
    const { result } = renderHook(() => useGatewayClient('token-test'));

    act(() => {
      result.current.stream('session-new', '首条消息', {
        onDelta: vi.fn(),
        onDone: vi.fn(),
        onError,
      });
      // 上一会话的 attach 收尾（本意是关 A 的传输）不能把 B 刚开的流作废。
      result.current.closeTransports({ onlySessionId: 'session-old' });
      const ws = MockWebSocket.instances[0];
      ws?.onopen?.();
      expect(ws?.sentPayloads).toHaveLength(1);
      expect(JSON.parse(ws?.sentPayloads[0] ?? '{}')).toEqual(
        expect.objectContaining({ message: '首条消息' }),
      );
    });

    expect(onError).not.toHaveBeenCalled();
  });

  it('不带作用域的收尾确实会作废未发出的请求，并显式报 STREAM_NOT_SENT', () => {
    const onError = vi.fn();
    const { result } = renderHook(() => useGatewayClient('token-test'));

    act(() => {
      result.current.stream('session-new', '首条消息', {
        onDelta: vi.fn(),
        onDone: vi.fn(),
        onError,
      });
      // 模拟「世代号在 onopen 之前被推进」：连接被关闭且 payload 从未发出。
      result.current.closeTransports();
    });

    expect(MockWebSocket.instances[0]?.sentPayloads).toEqual([]);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0]).toBe('STREAM_NOT_SENT');
  });

  it('已经发出的请求被接管时保持静默（由新世代续接，不冒充失败）', () => {
    const onError = vi.fn();
    const { result } = renderHook(() => useGatewayClient('token-test'));

    act(() => {
      result.current.stream('session-new', '首条消息', {
        onDelta: vi.fn(),
        onDone: vi.fn(),
        onError,
      });
      MockWebSocket.instances[0]?.onopen?.();
      result.current.closeTransports();
    });

    expect(MockWebSocket.instances[0]?.sentPayloads).toHaveLength(1);
    expect(onError).not.toHaveBeenCalled();
  });
});
