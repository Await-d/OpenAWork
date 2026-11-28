/**
 * ChatPage 重试与历史编辑域 hook（域 E · Phase E）
 *
 * 聚合"重试 / 编辑历史消息"的状态与操作：
 * - `retryPrompt` / `historyEditPrompt` 交互状态
 * - `handleRetryInCurrentSession`：在当前会话截断后重发
 * - `handleEditResendInCurrentSession`：编辑后截断重发
 * - `handleRetryInNewSession`：分支到新会话后重发
 * - 内部工具：`truncateSessionMessagesInPlace`、`trimMessagesFromSource`
 *
 * 设计原则：
 *   1. 本 hook 不拥有 `sendMessage` / `createBranchSessionFromMessage` —
 *      它们由调用方注入（域 B 暴露后可改为从 B 导入）。
 *   2. `setMessages` / `resetStreamState` / `setStreamError` 同样注入。
 *   3. 交互状态（`retryPrompt` / `historyEditPrompt`）的 setter 也暴露,
 *      因为 `useChatMessageActions` 需要它们来触发编辑或重试。
 *
 * @see docs/architecture/chat-page-split-plan.md 域 E
 */

import type { InputImageContent, Message } from '@openAwork/shared';
import { createSessionsClient, isNoopRollbackReceipt } from '@openAwork/web-client';
import type { RollbackReceipt, SessionTruncateMessagesResult } from '@openAwork/web-client';
import { toast } from '../../../components/common/feedback/ToastNotification.js';
import type { ChatMessage } from '../../../components/conversation-runtime/messages/support.js';
import { normalizeChatMessages } from '../../../components/conversation-runtime/messages/support.js';
import { filterTranscriptMessages } from '../../../components/conversation-runtime/messages/transcript-visibility.js';
import { applyRollbackReceipt } from '../../../stores/team/rollback-tombstones.js';
import type { HistoryEditPrompt, RetryPrompt } from './use-chat-message-actions.js';

export interface UseChatRetryAndEditOptions {
  gatewayUrl: string;
  token: string | null;
  currentSessionId: string | null;
  messages: ChatMessage[];
  setMessages: React.Dispatch<React.SetStateAction<ChatMessage[]>>;
  resetStreamState: () => void;
  setStreamError: React.Dispatch<React.SetStateAction<string | null>>;
  /**
   * 实时读取当前活跃会话 id（读 ref，不受渲染闭包快照影响）。
   *
   * 回退重发中间隔着一次 truncate 网络往返；若期间用户切换了会话，
   * 闭包里的 `currentSessionId` 会变成过期值，必须用本回调判定是否已切换。
   */
  getActiveSessionId: () => string | null;
  /** 重试弹窗状态（由父组件拥有,因为 useChatMessageActions 也需要 setter）。 */
  retryPrompt: RetryPrompt | null;
  setRetryPrompt: React.Dispatch<React.SetStateAction<RetryPrompt | null>>;
  /** 编辑弹窗状态（由父组件拥有,因为 useChatMessageActions 也需要 setter）。 */
  historyEditPrompt: HistoryEditPrompt | null;
  /**
   * 发送消息的核心函数（域 B 暴露）。
   * 重试 / 编辑后截断消息列表,然后调用此函数重新发送。
   */
  sendMessage: (
    text: string,
    options?: {
      existingInputParts?: InputImageContent[];
      forcedSessionId?: string;
    },
  ) => Promise<unknown>;
  /**
   * 从当前消息创建分支会话（域 A 暴露）。
   * 用于"在新会话中重试"场景。
   */
  createBranchSessionFromMessage: (
    text: string,
    sourceMessageId: string,
    inputParts?: InputImageContent[],
  ) => Promise<string | undefined>;
  /**
   * 回退成功后的「查看文件变更」入口（可选）。缺省时 toast 不带操作按钮。
   */
  onOpenFileChangesPanel?: () => void;
  /**
   * 回退成功（截断生效）后的派生状态清理钩子：调用方据此摘掉属于被作废回合的
   * 子代理展示（子会话 / 任务 / 完成通知）。receipt 为 null（旧网关）时不得猜测删除。
   */
  onRollbackApplied?: (receipt: RollbackReceipt | null) => void;
}

export interface ChatRetryAndEdit {
  // ─── 操作 ────────────────────────────────────────────────────────────
  /** 在当前会话中截断到源消息后重发。 */
  handleRetryInCurrentSession: () => Promise<void>;
  /** 编辑后截断到源消息后重发。 */
  handleEditResendInCurrentSession: (
    text: string,
    sourceMessageId: string,
    editedInputParts?: InputImageContent[],
  ) => Promise<void>;
  /** 分支到新会话后重发。 */
  handleRetryInNewSession: () => Promise<void>;

  // ─── 工具回调（也可被外部使用） ────────────────────────────────────────
  /**
   * 调用后端截断消息列表（inclusive）。
   *
   * 返回完整结果（含回执）而不是只回消息列表：调用方必须据回执判断「这次到底删了
   * 东西没有」，否则空操作（定位不到目标消息 / 幂等重放）也会被当成回退成功。
   */
  truncateSessionMessagesInPlace: (
    sessionId: string,
    messageId: string,
    messageText?: string,
  ) => Promise<SessionTruncateMessagesResult>;
  /** 本地截断消息列表到 sourceMessageId 之前。 */
  trimMessagesFromSource: <TMessage extends { id: string }>(
    sourceMessages: TMessage[],
    sourceMessageId: string,
  ) => TMessage[];
}

export function useChatRetryAndEdit(options: UseChatRetryAndEditOptions): ChatRetryAndEdit {
  const {
    gatewayUrl,
    token,
    currentSessionId,
    messages,
    setMessages,
    resetStreamState,
    setStreamError,
    getActiveSessionId,
    retryPrompt,
    setRetryPrompt,
    historyEditPrompt,
    sendMessage,
    createBranchSessionFromMessage,
    onOpenFileChangesPanel,
    onRollbackApplied,
  } = options;

  /**
   * 回退（截断）完成后的可见反馈：toast + 「查看文件变更」入口。
   *
   * 产品要求回退不得静默完成，但**不得无条件宣称「后续内容已清除」**：网关在
   * 「定位不到目标消息 / 幂等重放」时会返回 `applied: false` 的空操作回执，此时
   * 一条消息都没删。两种结果必须分开告知，否则用户会以为旧回合已被清空，
   * 随后出现的重复回答也就无从解释。
   */
  const notifyRollbackApplied = (rollback: RollbackReceipt | null) => {
    if (isNoopRollbackReceipt(rollback)) {
      toast('没有可回退的内容，旧回复仍保留', 'warning');
      return;
    }
    toast(
      '已回退到所选消息，后续内容已清除',
      'success',
      undefined,
      onOpenFileChangesPanel
        ? { action: { label: '查看文件变更', onClick: onOpenFileChangesPanel } }
        : undefined,
    );
  };

  /**
   * truncate 期间用户切换了会话时的提示。
   *
   * 截断已在服务端生效（不可撤销），但重发必须中止：否则 sendMessage 会按
   * 当前视图所属的会话把回复写进新会话，造成跨会话串写。
   */
  const notifyResendAbandonedBySessionSwitch = () => {
    toast('已回退到所选消息；因已切换会话，本次重发已取消', 'warning');
  };

  // 本 hook 的回调一律是**普通箭头函数**，不要再包 useCallback。
  //
  // 手写 useCallback 会让 React Compiler 报
  // "Existing memoization could not be preserved" 并放弃优化整个 hook
  // （实测本文件因此 1 个函数脱靶）。编译器会按真实依赖自动 memoize，
  // 引用稳定性与原手写依赖数组等价。注意两个 handler 里「跨 await 前钉死
  // targetSessionId」的会话一致性逻辑与 memo 无关，勿顺车改动。

  // ── 工具回调 ──────────────────────────────────────────────────────────
  const truncateSessionMessagesInPlace = async (
    sessionId: string,
    messageId: string,
    messageText?: string,
  ): Promise<SessionTruncateMessagesResult> => {
    if (!token) return { messages: [], rollback: null };
    const result = await createSessionsClient(gatewayUrl).truncateMessages(
      token,
      sessionId,
      messageId,
      {
        inclusive: true,
        ...(messageText !== undefined ? { messageText } : {}),
      },
    );
    // ChatPage 也可能承载 team 会话：回执是作废窗口的载体，登记后晚到的
    // team 事件才会在读取期被过滤（多端幂等失效）。
    if (result.rollback) {
      applyRollbackReceipt(result.rollback);
    }
    // 派生状态清理：摘掉属于被作废回合的子代理展示（子会话 / 任务 / 完成通知）。
    // 空操作回执不代表任何回合被作废，不能拿它去删派生展示。
    if (!isNoopRollbackReceipt(result.rollback)) {
      onRollbackApplied?.(result.rollback);
    }
    return result;
  };

  const trimMessagesFromSource = <TMessage extends { id: string }>(
    sourceMessages: TMessage[],
    sourceMessageId: string,
  ): TMessage[] => {
    const sourceIndex = sourceMessages.findIndex((message) => message.id === sourceMessageId);
    return sourceIndex >= 0 ? sourceMessages.slice(0, sourceIndex) : sourceMessages;
  };

  // ── 重试 / 编辑操作 ───────────────────────────────────────────────────
  const handleRetryInCurrentSession = async () => {
    if (!retryPrompt) return;
    if (!currentSessionId || !token) return;
    // 目标会话必须在第一个 await 之前钉死：truncate / setMessages / sendMessage
    // 三者必须始终落在同一个会话上，否则切换会话后会把回复写进新会话。
    const targetSessionId = currentSessionId;
    let truncated: SessionTruncateMessagesResult;
    try {
      truncated = await truncateSessionMessagesInPlace(
        targetSessionId,
        retryPrompt.sourceMessageId,
        retryPrompt.text,
      );
    } catch (err) {
      // 网关在截断失败时会中止（消息未删成功却继续重发会造成回合不一致）。
      // 调用方以 void 调用本函数，这里必须兜住 rejection 并给出可见错误。
      const message = err instanceof Error ? err.message : '截断失败';
      console.warn('[useChatRetryAndEdit] truncate failed, aborting resend:', message);
      setStreamError(`回退失败，已取消重发：${message}`);
      return;
    }
    if (getActiveSessionId() !== targetSessionId) {
      setRetryPrompt(null);
      notifyResendAbandonedBySessionSwitch();
      return;
    }
    notifyRollbackApplied(truncated.rollback);
    // 空操作回执（服务端一条都没删）时**不得**用本地截断覆盖列表：那会把旧回合从界面上
    // 假删掉，刚提示完「旧回复仍保留」就自相矛盾（刷新后它又会回来）。保持原样，
    // 让重发落在末尾，界面与服务端就一致。
    if (!isNoopRollbackReceipt(truncated.rollback)) {
      const normalizedRemainingMessages = filterTranscriptMessages(
        normalizeChatMessages(truncated.messages),
      );
      const fallbackMessages = trimMessagesFromSource(messages, retryPrompt.sourceMessageId);
      const sourceFoundLocally =
        messages.findIndex((message) => message.id === retryPrompt.sourceMessageId) >= 0;
      const nextMessages = sourceFoundLocally
        ? fallbackMessages
        : normalizedRemainingMessages.length > 0
          ? normalizedRemainingMessages
          : fallbackMessages;
      setMessages(nextMessages);
    }
    resetStreamState();
    setStreamError(null);
    await sendMessage(retryPrompt.text, {
      ...(retryPrompt.inputParts ? { existingInputParts: retryPrompt.inputParts } : {}),
      forcedSessionId: targetSessionId,
    });
    setRetryPrompt(null);
  };

  const handleEditResendInCurrentSession = async (
    text: string,
    sourceMessageId: string,
    editedInputParts?: InputImageContent[],
  ) => {
    if (!currentSessionId || !token) return;
    // 同 handleRetryInCurrentSession：先钉死目标会话，再跨 await。
    const targetSessionId = currentSessionId;
    const sourceMessage = messages.find((message) => message.id === sourceMessageId);
    let truncated: SessionTruncateMessagesResult;
    try {
      truncated = await truncateSessionMessagesInPlace(
        targetSessionId,
        sourceMessageId,
        sourceMessage?.content,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : '截断失败';
      console.warn('[useChatRetryAndEdit] truncate failed, aborting resend:', message);
      setStreamError(`回退失败，已取消重发：${message}`);
      return;
    }
    if (getActiveSessionId() !== targetSessionId) {
      notifyResendAbandonedBySessionSwitch();
      return;
    }
    notifyRollbackApplied(truncated.rollback);
    // 同 handleRetryInCurrentSession：空操作不得本地假删，列表保持原样。
    if (!isNoopRollbackReceipt(truncated.rollback)) {
      const normalizedRemainingMessages = filterTranscriptMessages(
        normalizeChatMessages(truncated.messages),
      );
      const fallbackMessages = trimMessagesFromSource(messages, sourceMessageId);
      const sourceFoundLocally =
        messages.findIndex((message) => message.id === sourceMessageId) >= 0;
      const nextMessages = sourceFoundLocally
        ? fallbackMessages
        : normalizedRemainingMessages.length > 0
          ? normalizedRemainingMessages
          : fallbackMessages;
      setMessages(nextMessages);
    }
    resetStreamState();
    setStreamError(null);
    const effectiveInputParts = editedInputParts ?? historyEditPrompt?.inputParts;
    await sendMessage(text, {
      ...(effectiveInputParts && effectiveInputParts.length > 0
        ? { existingInputParts: effectiveInputParts }
        : {}),
      forcedSessionId: targetSessionId,
    });
  };

  const handleRetryInNewSession = async () => {
    if (!retryPrompt) return;
    if (retryPrompt.inputParts && retryPrompt.inputParts.length > 0) {
      await createBranchSessionFromMessage(
        retryPrompt.text,
        retryPrompt.sourceMessageId,
        retryPrompt.inputParts,
      );
    } else {
      const branchSessionId = await createBranchSessionFromMessage(
        retryPrompt.text,
        retryPrompt.sourceMessageId,
      );
      if (!branchSessionId) return;
      await sendMessage(retryPrompt.text, { forcedSessionId: branchSessionId });
    }
    setRetryPrompt(null);
  };

  return {
    handleRetryInCurrentSession,
    handleEditResendInCurrentSession,
    handleRetryInNewSession,

    truncateSessionMessagesInPlace,
    trimMessagesFromSource,
  };
}
