// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import { useRef, useState } from 'react';
import { useChatStopActiveMessage } from './use-chat-stop-active-message.js';

interface StopActiveStreamResultLike {
  stopped: boolean;
  stoppedVia: 'in_flight' | 'runtime_handle' | null;
  staleRuntimeThread: boolean;
}

const stopActiveStream = vi.fn<(...args: unknown[]) => Promise<StopActiveStreamResultLike>>();

/** 网关 stop-active 的默认「停住了」结果；按需覆盖单项。 */
const sessionStopped = (
  overrides: Partial<StopActiveStreamResultLike> = {},
): StopActiveStreamResultLike => ({
  stopped: true,
  stoppedVia: 'in_flight',
  staleRuntimeThread: false,
  ...overrides,
});

vi.mock('@openAwork/web-client', () => ({
  createSessionsClient: vi.fn(() => ({ stopActiveStream })),
}));

afterEach(() => {
  cleanup();
  stopActiveStream.mockReset();
});

function renderStopHook(overrides: Partial<Parameters<typeof useChatStopActiveMessage>[0]> = {}) {
  const loadCurrentSessionSnapshot = vi.fn(async () => undefined);
  const requestSessionListRefresh = vi.fn();
  const logger = { error: vi.fn(), warn: vi.fn() };
  const client = { stopStream: vi.fn(async () => true) };

  const hook = renderHook(() => {
    const currentSessionViewRef = useRef({ epoch: 7 });
    const pendingStreamRevealFrameRef = useRef<number | null>(null);
    const streamRevealTargetRef = useRef('');
    const streamRevealVisibleRef = useRef('hello');
    const streamRevealTargetCodePointsRef = useRef<string[]>([]);
    const streamRevealVisibleCodePointCountRef = useRef(0);
    const streamRevealNextAllowedAtRef = useRef(0);
    const stoppingStreamRef = useRef(false);
    const [stoppingStream, setStoppingStream] = useState(false);
    const [streamError, setStreamError] = useState<string | null>('old');

    return {
      state: { stoppingStream, streamError, stoppingStreamRef, streamRevealTargetRef },
      switchSessionView: (epoch: number) => {
        currentSessionViewRef.current = { epoch };
        stoppingStreamRef.current = false;
        setStoppingStream(false);
      },
      api: useChatStopActiveMessage({
        client,
        currentSessionId: 's1',
        gatewayUrl: 'https://gw.test',
        token: 'tok',
        stopCapability: 'best_effort',
        stoppingStream,
        streaming: false,
        initialTurnLimit: 10,
        currentSessionViewRef,
        pendingStreamRevealFrameRef,
        streamRevealTargetRef,
        streamRevealVisibleRef,
        streamRevealTargetCodePointsRef,
        streamRevealVisibleCodePointCountRef,
        streamRevealNextAllowedAtRef,
        stoppingStreamRef,
        setStoppingStream,
        setStreamError,
        loadCurrentSessionSnapshot,
        requestSessionListRefresh,
        logger,
        ...overrides,
      }),
    };
  });

  return { hook, loadCurrentSessionSnapshot, requestSessionListRefresh, logger, client };
}

describe('useChatStopActiveMessage', () => {
  it('best_effort 停止失败时会刷新快照并写入错误', async () => {
    stopActiveStream.mockResolvedValue(sessionStopped({ stopped: false, stoppedVia: null }));
    const { hook, loadCurrentSessionSnapshot, requestSessionListRefresh, client } =
      renderStopHook();

    await act(async () => {
      await hook.result.current.api.stopActiveMessage();
    });

    expect(loadCurrentSessionSnapshot).toHaveBeenCalledWith('s1', {
      expectedSessionViewEpoch: 7,
      messageLimit: 10,
    });
    expect(requestSessionListRefresh).not.toHaveBeenCalled();
    expect(hook.result.current.state.streamError).toBe(
      '当前会话没有可停止的活动运行，正在刷新状态。',
    );
    expect(hook.result.current.state.stoppingStream).toBe(false);
    expect(hook.result.current.state.stoppingStreamRef.current).toBe(false);
    // 会话级通道已经是权威：不得再多打一次本地精确停止（回退只属于 precise）。
    expect(client.stopStream).not.toHaveBeenCalled();
  });

  it('precise 停止异常时会记录日志并回填错误', async () => {
    const error = new Error('boom');
    const { hook, logger, client } = renderStopHook({ stopCapability: 'precise', streaming: true });
    client.stopStream.mockRejectedValue(error);

    await act(async () => {
      await hook.result.current.api.stopActiveMessage();
    });

    expect(logger.error).toHaveBeenCalledWith('stop stream failed', error);
    expect(hook.result.current.state.streamError).toBe('boom');
    expect(hook.result.current.state.stoppingStreamRef.current).toBe(false);
  });

  /**
   * 「刚创建的会话立刻点停止 → 提示句柄失效 → 必须刷新才能停」的回归。
   *
   * 首轮请求刚发出时本地句柄可能不可用（请求尚未在网关登记 / 快照被收尾清掉 /
   * 本地 clientRequestId 与网关在飞请求不再对应），而网关侧的运行仍在继续。
   * 精确停止失败必须回退到会话级停止，而不是把内部记账问题当成用户可见的失败。
   */
  it('precise 停止失败时回退到会话级停止，成功后不报错并刷新快照', async () => {
    stopActiveStream.mockResolvedValue(sessionStopped());
    const { hook, client, logger, loadCurrentSessionSnapshot, requestSessionListRefresh } =
      renderStopHook({ stopCapability: 'precise', streaming: true });
    client.stopStream.mockResolvedValue(false);

    await act(async () => {
      await hook.result.current.api.stopActiveMessage();
    });

    expect(client.stopStream).toHaveBeenCalledTimes(1);
    expect(stopActiveStream).toHaveBeenCalledWith('tok', 's1');
    expect(logger.warn).toHaveBeenCalledWith(
      'precise stop failed; fell back to session-scoped stop',
      { sessionId: 's1', sessionScopedStopped: true, sessionStopAttempted: true },
    );
    // 回退成功同样算「停住了」：不写错误、复位 stopping、并做一次快照对账。
    expect(hook.result.current.state.streamError).toBeNull();
    expect(hook.result.current.state.stoppingStream).toBe(false);
    expect(hook.result.current.state.stoppingStreamRef.current).toBe(false);
    expect(loadCurrentSessionSnapshot).toHaveBeenCalledWith('s1', {
      expectedSessionViewEpoch: 7,
      messageLimit: 10,
    });
    expect(requestSessionListRefresh).toHaveBeenCalledTimes(1);
  });

  it('精确与会话级都停不下时才提示「没有可停止的活动运行」', async () => {
    stopActiveStream.mockResolvedValue(sessionStopped({ stopped: false, stoppedVia: null }));
    const { hook, client, logger, loadCurrentSessionSnapshot } = renderStopHook({
      stopCapability: 'precise',
      streaming: true,
    });
    client.stopStream.mockResolvedValue(false);

    await act(async () => {
      await hook.result.current.api.stopActiveMessage();
    });

    expect(stopActiveStream).toHaveBeenCalledWith('tok', 's1');
    expect(logger.warn).toHaveBeenCalledWith(
      'precise stop failed; fell back to session-scoped stop',
      { sessionId: 's1', sessionScopedStopped: false, sessionStopAttempted: true },
    );
    expect(hook.result.current.state.streamError).toBe(
      '当前会话没有可停止的活动运行，正在刷新状态。',
    );
    expect(hook.result.current.state.stoppingStream).toBe(false);
    expect(loadCurrentSessionSnapshot).toHaveBeenCalledWith('s1', {
      expectedSessionViewEpoch: 7,
      messageLimit: 10,
    });
  });

  it('precise 停止成功时不做多余的会话级请求', async () => {
    const { hook, client } = renderStopHook({ stopCapability: 'precise', streaming: true });
    client.stopStream.mockResolvedValue(true);

    await act(async () => {
      await hook.result.current.api.stopActiveMessage();
    });

    expect(client.stopStream).toHaveBeenCalledTimes(1);
    expect(stopActiveStream).not.toHaveBeenCalled();
    expect(hook.result.current.state.streamError).toBeNull();
  });

  it('切走会话后仍会停掉发起时的会话，但丢弃界面状态写入', async () => {
    stopActiveStream.mockResolvedValue(sessionStopped());
    const { hook, client, loadCurrentSessionSnapshot, requestSessionListRefresh } = renderStopHook({
      stopCapability: 'precise',
      streaming: true,
    });
    let finishPreciseStop: (() => void) | undefined;
    client.stopStream.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          finishPreciseStop = () => resolve(false);
        }),
    );

    let result: Promise<void> | undefined;
    act(() => {
      result = hook.result.current.api.stopActiveMessage();
    });
    act(() => {
      hook.result.current.switchSessionView(9);
    });
    await act(async () => {
      finishPreciseStop?.();
      await result;
    });

    // 停止意图属于**发起时**那个会话：回退必须照常发给 s1，不能被「已切走」吞掉——
    // 吞掉就是「用户以为自己停过了，旧会话却在后台继续跑」。
    expect(stopActiveStream).toHaveBeenCalledWith('tok', 's1');
    // 但界面状态属于新会话视图：错误 / 快照刷新 / 列表刷新一律不许写。
    expect(hook.result.current.state.streamError).toBeNull();
    expect(loadCurrentSessionSnapshot).not.toHaveBeenCalled();
    expect(requestSessionListRefresh).not.toHaveBeenCalled();
  });

  it.each(['rejected', 'not-stopped', 'stopped'] as const)(
    '切换会话后忽略旧停止结果：%s',
    async (outcome) => {
      const { client, hook, loadCurrentSessionSnapshot, requestSessionListRefresh } =
        renderStopHook({
          stopCapability: 'precise',
        });
      let finishOldStop: (() => void) | undefined;
      let finishNewStop: (() => void) | undefined;
      client.stopStream
        .mockImplementationOnce(
          () =>
            new Promise<boolean>((resolve, reject) => {
              finishOldStop = () => {
                if (outcome === 'rejected') reject(new Error('旧请求失败'));
                else resolve(outcome === 'stopped');
              };
            }),
        )
        .mockImplementationOnce(
          () =>
            new Promise<boolean>((resolve) => {
              finishNewStop = () => resolve(true);
            }),
        );

      let oldResult: Promise<void> | undefined;
      let newResult: Promise<void> | undefined;
      act(() => {
        oldResult = hook.result.current.api.stopActiveMessage();
        hook.result.current.switchSessionView(8);
      });
      act(() => {
        newResult = hook.result.current.api.stopActiveMessage();
      });
      expect(client.stopStream).toHaveBeenCalledTimes(2);
      await act(async () => {
        finishOldStop?.();
        await oldResult;
      });

      expect(hook.result.current.state.stoppingStream).toBe(true);
      expect(hook.result.current.state.stoppingStreamRef.current).toBe(true);
      expect(hook.result.current.state.streamError).toBeNull();
      expect(loadCurrentSessionSnapshot).not.toHaveBeenCalled();
      expect(requestSessionListRefresh).not.toHaveBeenCalled();

      await act(async () => {
        finishNewStop?.();
        await newResult;
      });
      expect(hook.result.current.state.stoppingStream).toBe(false);
    },
  );

  /**
   * 缺会话 / 凭证时**一条请求都不发**，文案必须指向真实原因。
   *
   * 旧实现用 Boolean(currentSessionId && token && ...) 把「本端没发请求」与
   * 「网关说没有可停的运行」折叠成同一个 false，用户看到的永远是后者。
   */
  it('缺少 token 时不发请求，并报「会话尚未就绪」而非「没有可停止的活动运行」', async () => {
    const { hook, logger } = renderStopHook({ token: null });

    await act(async () => {
      await hook.result.current.api.stopActiveMessage();
    });

    expect(stopActiveStream).not.toHaveBeenCalled();
    expect(hook.result.current.state.streamError).toBe(
      '会话尚未就绪（缺少会话或登录凭证），请刷新后重试。',
    );
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('会话级停止命中线程级句柄时留痕（内存表未命中的唯一可观测证据）', async () => {
    stopActiveStream.mockResolvedValue(sessionStopped({ stoppedVia: 'runtime_handle' }));
    const { hook, logger } = renderStopHook();

    await act(async () => {
      await hook.result.current.api.stopActiveMessage();
    });

    expect(logger.warn).toHaveBeenCalledWith(
      'session-scoped stop hit runtime handle (in-flight table missed)',
      { sessionId: 's1' },
    );
    expect(hook.result.current.state.streamError).toBeNull();
  });

  it('网关只清理残留运行标记时如实提示，而不是当成正常停止', async () => {
    stopActiveStream.mockResolvedValue(sessionStopped({ staleRuntimeThread: true }));
    const { hook, requestSessionListRefresh } = renderStopHook();

    await act(async () => {
      await hook.result.current.api.stopActiveMessage();
    });

    expect(requestSessionListRefresh).toHaveBeenCalledTimes(1);
    expect(hook.result.current.state.streamError).toBe(
      '已清理该会话的残留运行标记；若内容仍在增长，请刷新页面。',
    );
  });
});
