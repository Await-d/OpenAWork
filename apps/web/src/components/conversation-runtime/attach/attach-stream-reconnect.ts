import type { ModifiedFilesSummaryContent } from '@openAwork/shared';
import type { UpstreamStreamSummary } from '@openAwork/shared';
import type { AttachRetryVerdict } from './attach-stream-eligibility.js';
import type { SessionStateStatus } from '../../conversation-runtime/session/session-runtime.js';
import type { RecoveredActiveAssistantStream } from '../../conversation-runtime/stream/stream-recovery.js';
import type { ChatBackendUsageSnapshot } from '../../conversation-runtime/stream/stream-usage.js';
import type { StreamingThinkingBlock } from '../../conversation-runtime/stream/streaming-thinking.js';
import type {
  AssistantTraceToolCall,
  ChatMessagePart,
} from '../../conversation-runtime/messages/support.js';

export interface InterruptedAttachStreamState {
  accumulatedText: string;
  accumulatedThinkingBlocks: StreamingThinkingBlock[];
  accumulatedUsage: ChatBackendUsageSnapshot | null;
  attachStateInitialized: boolean;
  currentAssistantStreamMessageId: string | null;
  parts: ChatMessagePart[];
  recoveredModifiedFilesSummary?: ModifiedFilesSummaryContent;
  requestStartedAt: number;
  toolCalls: AssistantTraceToolCall[];
  latestUpstreamSummary?: UpstreamStreamSummary | null;
  /**
   * 本端已消费到的最大 run event seq（`getActiveStreamLastSeq()`）。
   *
   * 中断时本地累积的内容要转存成恢复快照，游标必须一起带上：下次 attach 用它作排他
   * 游标，只补断线期间产生的事件。缺了它就是「本地已有全文 + 从 0 重放一遍」——
   * 用户看到同一段正文出现两次。
   */
  lastDeliveredSeq?: number | null;
}

export interface InterruptedAttachStreamActions {
  cancelPendingRevealAnimation: () => void;
  clearCurrentAssistantStreamMessageId: () => void;
  clearStreamingBuffers: () => void;
  getActiveSessionId: () => string | null;
  isCurrentSessionRequest: (sessionId: string, expectedEpoch: number) => boolean;
  loadCurrentSessionSnapshot: (
    sessionId: string,
    options: { expectedSessionViewEpoch: number },
  ) => Promise<void>;
  requestSessionListRefresh: () => void;
  resetAttachAttempt: () => void;
  resetRevealState: () => void;
  scheduleAttachRetry: (input: {
    beforeRetry?: () => AttachRetryVerdict | boolean | void;
    delayMs: number;
    sessionId: string;
  }) => void;
  setActiveStreamFirstTokenLatencyMs: (value: number | null) => void;
  setActiveStreamStartedAt: (value: number | null) => void;
  setRecoveredStreamSnapshot: (value: RecoveredActiveAssistantStream) => void;
  setSessionStateStatus: (value: SessionStateStatus) => void;
  setStoppingStream: (value: boolean) => void;
  setStreaming: (value: boolean) => void;
}

export interface InterruptedAttachStreamInput {
  actions: InterruptedAttachStreamActions;
  attachSessionViewEpoch: number;
  /**
   * 本次重连的基础延迟。默认固定 400ms，**不适合反复中断的场景**：
   * `scheduleAttachRetry` 的退避基数会在每次 attach 成功后被 `cancelAttachRetry`
   * 清零，所以恒定传 400ms 会让「attach → 收到事件 → 又断开」退化成 400ms 死循环，
   * 且每轮都会全量重载一次会话快照（几秒内把主线程占满，页面卡死）。
   * 调用方应传入**由自身失败计数推导**的递增延迟。
   */
  retryDelayMs?: number;
  sessionId: string;
  state: InterruptedAttachStreamState;
}

const INTERRUPTED_ATTACH_RETRY_DELAY_MS = 400;

export function handleInterruptedAttachStream(input: InterruptedAttachStreamInput): void {
  const { actions, attachSessionViewEpoch, retryDelayMs, sessionId, state } = input;

  // 只有关注点切到别的会话才放弃；同一会话但 epoch 已推进（重连自身的恢复
  // 副作用会导致视图代次变化）必须继续重挂，epoch 由 attach effect 重新读取。
  if (actions.getActiveSessionId() !== sessionId) {
    return;
  }

  if (state.attachStateInitialized) {
    actions.cancelPendingRevealAnimation();
    actions.resetRevealState();
    actions.setRecoveredStreamSnapshot({
      lastSeq: state.lastDeliveredSeq ?? null,
      messageId: state.currentAssistantStreamMessageId,
      parts: state.parts,
      ...(state.recoveredModifiedFilesSummary
        ? { modifiedFilesSummary: state.recoveredModifiedFilesSummary }
        : {}),
      startedAt: state.requestStartedAt,
      text: state.accumulatedText,
      thinkingBlocks: state.accumulatedThinkingBlocks,
      toolCalls: state.toolCalls,
      usage: state.accumulatedUsage,
      ...(state.latestUpstreamSummary ? { upstreamSummary: state.latestUpstreamSummary } : {}),
    });
    actions.clearStreamingBuffers();
    actions.setStreaming(false);
    actions.setStoppingStream(false);
    actions.setActiveStreamStartedAt(null);
    actions.setActiveStreamFirstTokenLatencyMs(null);
    actions.clearCurrentAssistantStreamMessageId();
  }

  actions.setSessionStateStatus('running');
  actions.scheduleAttachRetry({
    delayMs: retryDelayMs ?? INTERRUPTED_ATTACH_RETRY_DELAY_MS,
    sessionId,
    beforeRetry: () => {
      if (actions.getActiveSessionId() !== sessionId) {
        return 'abort';
      }

      actions.resetAttachAttempt();
      return 'proceed';
    },
  });
  void actions
    .loadCurrentSessionSnapshot(sessionId, {
      expectedSessionViewEpoch: attachSessionViewEpoch,
    })
    .catch(() => undefined);
  actions.requestSessionListRefresh();
}

export { INTERRUPTED_ATTACH_RETRY_DELAY_MS };
