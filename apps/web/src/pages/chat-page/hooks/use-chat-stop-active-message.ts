import { useCallback } from 'react';
import { createSessionsClient } from '@openAwork/web-client';
import { writeRefCurrent } from '../../../utils/ref/ref-current.js';
import type { SessionsClientWithActiveStop } from '../conversation/render/chat-page-utils.js';

export interface UseChatStopActiveMessageOptions {
  client: { stopStream: () => Promise<boolean> };
  currentSessionId: string | null;
  gatewayUrl: string;
  token: string | null;
  stopCapability: 'none' | 'precise' | 'best_effort' | 'observe_only';
  stoppingStream: boolean;
  streaming: boolean;
  initialTurnLimit: number;
  currentSessionViewRef: React.MutableRefObject<{ epoch: number }>;
  pendingStreamRevealFrameRef: React.MutableRefObject<number | null>;
  streamRevealTargetRef: React.MutableRefObject<string>;
  streamRevealVisibleRef: React.MutableRefObject<string>;
  streamRevealTargetCodePointsRef: React.MutableRefObject<string[]>;
  streamRevealVisibleCodePointCountRef: React.MutableRefObject<number>;
  streamRevealNextAllowedAtRef: React.MutableRefObject<number>;
  stoppingStreamRef: React.MutableRefObject<boolean>;
  setStoppingStream: React.Dispatch<React.SetStateAction<boolean>>;
  setStreamError: React.Dispatch<React.SetStateAction<string | null>>;
  loadCurrentSessionSnapshot: (
    sessionId: string,
    options?: { expectedSessionViewEpoch?: number; messageLimit?: number },
  ) => Promise<unknown>;
  requestSessionListRefresh: () => void;
  logger: {
    error: (message: string, error?: unknown) => void;
    warn: (message: string, context?: unknown) => void;
  };
}

/**
 * 停止当前对话运行的统一包装：run 全流程留在 try 内，catch 交给 onError（无 finally）。
 *
 * 必须留在模块级：try 内的逻辑 / 三元 / Boolean(...) 都是值块，会让编译器报
 * "Support value blocks ... within a try/catch statement" 并放弃优化整个 hook（实测）。
 * 语义逐字照搬。
 */
async function runStopActiveMessageOnce(ctx: {
  onError: (error: unknown) => void;
  run: () => Promise<void>;
}): Promise<void> {
  try {
    await ctx.run();
  } catch (error) {
    ctx.onError(error);
  }
}

export function useChatStopActiveMessage(options: UseChatStopActiveMessageOptions) {
  const {
    client,
    currentSessionId,
    gatewayUrl,
    token,
    stopCapability,
    stoppingStream,
    streaming,
    initialTurnLimit,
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
  } = options;

  const stopActiveMessage = useCallback(async () => {
    if (stopCapability === 'none' || stoppingStream) {
      return;
    }

    // 本 hook 的 ref 全部由调用方（ChatPage 共享 ref 池）创建后作为参数传入，
    // 直接写 .current 会被 React Compiler 判为「修改 hook 参数」并放弃优化整个
    // hook——写入统一走收敛函数（见 utils/ref/ref-current.ts）。
    writeRefCurrent(stoppingStreamRef, true);
    const stopSessionViewEpoch = currentSessionViewRef.current.epoch;
    if (pendingStreamRevealFrameRef.current !== null) {
      cancelAnimationFrame(pendingStreamRevealFrameRef.current);
      writeRefCurrent(pendingStreamRevealFrameRef, null);
    }
    writeRefCurrent(streamRevealTargetRef, streamRevealVisibleRef.current);
    const targetCodePoints = Array.from(streamRevealVisibleRef.current);
    writeRefCurrent(streamRevealTargetCodePointsRef, targetCodePoints);
    writeRefCurrent(streamRevealVisibleCodePointCountRef, targetCodePoints.length);
    writeRefCurrent(streamRevealNextAllowedAtRef, 0);
    setStoppingStream(true);
    setStreamError(null);
    await runStopActiveMessageOnce({
      onError: (error) => {
        logger.error('stop stream failed', error);
        if (currentSessionViewRef.current.epoch !== stopSessionViewEpoch) return;
        writeRefCurrent(stoppingStreamRef, false);
        setStoppingStream(false);
        setStreamError(error instanceof Error ? error.message : '停止对话失败');
      },
      run: async () => {
        const sessionsClient = createSessionsClient(gatewayUrl) as SessionsClientWithActiveStop;
        /**
         * 会话级停止：按 `sessionId + userId` 收敛该会话的**全部**在飞请求，
         * 不依赖本端持有的 `clientRequestId`。
         */
        const stopBySession = async (): Promise<
          { attempted: false } | { attempted: true; staleRuntimeThread: boolean; stopped: boolean }
        > => {
          if (!currentSessionId || !token) {
            return { attempted: false };
          }
          const result = await sessionsClient.stopActiveStream(token, currentSessionId);
          if (result.stoppedVia === 'runtime_handle') {
            // 内存表未命中、靠线程级句柄停住的：必须留痕，否则下次同类反馈无从定位。
            logger.warn('session-scoped stop hit runtime handle (in-flight table missed)', {
              sessionId: currentSessionId,
            });
          }
          return {
            attempted: true,
            staleRuntimeThread: result.staleRuntimeThread,
            stopped: result.stopped,
          };
        };
        const useRemoteStop = stopCapability === 'best_effort' || stopCapability === 'observe_only';
        let stopped = false;
        let stoppedBySession = useRemoteStop;
        /** 本端是否真的向网关发过会话级停止请求（false = 缺会话 id / 登录凭证）。 */
        let sessionStopAttempted = true;
        /** 网关只清理了残留运行标记（线程表说在跑，但没有任何可中断的执行引用）。 */
        let staleRuntimeThread = false;
        const applySessionStopResult = (
          attempt:
            | { attempted: false }
            | { attempted: true; staleRuntimeThread: boolean; stopped: boolean },
        ): void => {
          sessionStopAttempted = attempt.attempted;
          if (!attempt.attempted) {
            stopped = false;
            return;
          }
          stopped = attempt.stopped;
          staleRuntimeThread = attempt.staleRuntimeThread;
        };
        if (useRemoteStop) {
          applySessionStopResult(await stopBySession());
        } else {
          stopped = await client.stopStream();
          if (!stopped) {
            /**
             * 精确停止失败必须回退到会话级停止，**不得**直接把「句柄失效」摊给用户。
             *
             * 本地句柄（`activeRequestRef` + `localSend`）只是**本端记账**：它可能因为
             * 「首轮请求尚未登记到网关 / 活跃流快照已被收尾清掉 / 本地请求 id 与网关
             * 在飞请求不再对应」而不可用，而网关侧的运行仍在继续。此时用户唯一的出路
             * 是刷新页面重新 attach —— 刷新后停止能力降级成会话级，于是又能停。这正是
             * 「刚创建的会话立刻点停止 → 提示句柄失效 → 必须刷新才能停」的现场反馈。
             *
             * 用户的意图是「停掉这个会话的这一轮」，用哪条通道去停是实现细节：会话级
             * 停止恰好覆盖本端记账失真的全部形态。只有两条通道都停不下（网关确实没有
             * 在飞请求）才算真的没得停，那时给出的文案才是准确的。
             */
            applySessionStopResult(await stopBySession());
            stoppedBySession = stopped;
            logger.warn('precise stop failed; fell back to session-scoped stop', {
              sessionId: currentSessionId,
              sessionScopedStopped: stopped,
              sessionStopAttempted,
            });
          }
        }
        if (currentSessionViewRef.current.epoch !== stopSessionViewEpoch) return;
        if (!stopped) {
          writeRefCurrent(stoppingStreamRef, false);
          setStoppingStream(false);
          void (currentSessionId
            ? loadCurrentSessionSnapshot(currentSessionId, {
                expectedSessionViewEpoch: stopSessionViewEpoch,
                messageLimit: initialTurnLimit,
              }).catch(() => undefined)
            : Promise.resolve());
          // 会话级停止是权威判据：它也说没有在飞请求 ⇒ 真的没有可停的运行。
          setStreamError(
            sessionStopAttempted
              ? '当前会话没有可停止的活动运行，正在刷新状态。'
              : '会话尚未就绪（缺少会话或登录凭证），请刷新后重试。',
          );
          return;
        }

        if (stoppedBySession || !streaming) {
          writeRefCurrent(stoppingStreamRef, false);
          setStoppingStream(false);
          void (currentSessionId
            ? loadCurrentSessionSnapshot(currentSessionId, {
                expectedSessionViewEpoch: stopSessionViewEpoch,
                messageLimit: initialTurnLimit,
              }).catch(() => undefined)
            : Promise.resolve());
          requestSessionListRefresh();
          if (staleRuntimeThread) {
            // 网关只清理了残留运行标记：实际执行可能仍在别的进程里继续，
            // 必须如实告知，不能让界面显示成一次正常的停止。
            setStreamError('已清理该会话的残留运行标记；若内容仍在增长，请刷新页面。');
          }
        }
      },
    });
  }, [
    client,
    currentSessionId,
    currentSessionViewRef,
    gatewayUrl,
    initialTurnLimit,
    loadCurrentSessionSnapshot,
    logger,
    pendingStreamRevealFrameRef,
    requestSessionListRefresh,
    setStoppingStream,
    setStreamError,
    stopCapability,
    stoppingStream,
    stoppingStreamRef,
    streamRevealNextAllowedAtRef,
    streamRevealTargetCodePointsRef,
    streamRevealTargetRef,
    streamRevealVisibleCodePointCountRef,
    streamRevealVisibleRef,
    streaming,
    token,
  ]);

  return { stopActiveMessage };
}
