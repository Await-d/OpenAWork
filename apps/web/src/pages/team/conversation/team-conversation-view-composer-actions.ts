/**
 * team-conversation-view-composer-actions · `<TeamConversationView/>` 的提交 / 重试 / 消息动作
 *
 * 三个 hook 都在 `<TeamConversationView/>` 的原始位置调用，分别承载：
 *   - `useTeamConversationViewComposerDispatch`：统一文本派发（inbound / stream 路由）
 *   - `useTeamConversationViewRetryActions`：停止 / 截断重发 / 编辑重试 / 模型与上下文挡位
 *   - `useTeamConversationViewEntryActions`：每条消息的 hover actions（复制 / 编辑重试 / 重试）
 */

import { useState, type Dispatch, type SetStateAction } from 'react';
import type { InputImageContent } from '@openAwork/shared';
import { createSessionsClient, isNoopRollbackReceipt } from '@openAwork/web-client';
import type { RollbackReceipt } from '@openAwork/web-client';
import { toast } from '../../../components/common/feedback/ToastNotification.js';
import { applyRollbackReceipt } from '../../../stores/team/rollback-tombstones.js';
import type { ChatRenderAction } from '../../../components/chat/message/chat-message-group-list.js';
import { copyExportToClipboard } from '../../../components/chat/message/message-export.js';
import { normalizeChatMessages } from '../../../components/conversation-runtime/messages/support.js';
import type { ChatMessage } from '../../../components/conversation-runtime/messages/support.js';
import { resolveTeamSubmitStrategy } from './submit/team-submit-router.js';
import { extractInputImageParts } from './team-conversation-input-parts.js';
import type {
  ConversationComposerExtras,
  HistoryEditPromptInput,
  RetryPromptInput,
} from './TeamConversationLayout.js';
import type { TeamConversationState } from './use-team-conversation-state.js';

export const TEAM_CONVERSATION_COMPOSER_EXTRAS: ConversationComposerExtras = {
  // chat-only image / skill / yolo / dialogueMode 仍然关闭——这些功能
  // 依赖 chat 专属管线（ChatPage 的 image-generation hook、skill drawer 等）。
  imageGeneration: false,
  skillRecommendation: false,
  permissionMode: false,
  dialogueModeToggle: false,
  // v1.5：放开这些通用对话能力，与 chat 体验对齐。
  multiSelect: true,
  bookmarks: true,
  promptTemplate: true,
  commandPalette: true,
  agentSwitch: true,
  // 语音输入与 chat 共用 UnifiedComposer 内部实现：转写文本填入输入框、录音作为
  // 附件随消息发送，最终仍走 team 自己的分层派发路由，无需额外接线。
  voice: true,
};

export function useTeamConversationViewComposerDispatch(input: { state: TeamConversationState }): {
  dispatchTeamText: (text: string, inputParts?: InputImageContent[]) => Promise<boolean>;
} {
  const { state } = input;

  // 去 useCallback 包装：编译器对函数表达式自动 memo（原 deps 只有 state）。
  // 函数体内含 try/catch，落地后需确认编译器确实接管（见文末风险清单）。
  const dispatchTeamText = async (
    text: string,
    inputParts?: InputImageContent[],
  ): Promise<boolean> => {
    // 每次新的派发尝试先清除上一轮的错误提示，避免旧错误遮挡新内容。
    state.setStreamError(null);
    const strategy = resolveTeamSubmitStrategy(state.roleLayer, state.substate);

    if (strategy.kind === 'inbound') {
      if (strategy.messageType === 'user_input') {
        // user_input 对 reception 根会话必须走 inbound：这是团队自动派发链的入口。
        // 若这里失败再偷偷回退到 stream，会把请求重新送回接待层自己回答，等于绕过
        // team-inbound → reception-orchestrator → pm1/... 整条分层链路。
        // clarifying 下的普通 composer 同样不应回退到 stream，否则会绕过 c runner。
        try {
          await state.submitInbound(strategy.messageType, {
            text,
            ...(inputParts?.length ? { inputParts } : {}),
          });
          await state.reload();
          // inbound 提交成功后，后端会 fire-and-forget 启动后台流
          // （reception-orchestrator 的 direct 路径调用 runSessionInBackground）。
          // 尝试 attach 到该后台流，以获取逐 token 的流式回复展示。
          // attach 失败（如走了 orchestrate 路径无活跃流）不会影响流程，
          // 前端仍会通过 team-events + 轮询刷新消息。
          // 使用 await 而非 void：确保 streamingRef.current 在返回前被设置，
          // 避免"快速双击回车→第二条消息绕过 streaming 守卫"的竞态。
          await state.attachToSessionStream();
          return true;
        } catch (err) {
          const message = err instanceof Error ? err.message : '提交输入失败';
          if (state.roleLayer === 'reception' || state.substate === 'clarifying') {
            console.warn('[TeamConversationView] team inbound submit failed:', message);
            state.setStreamError(
              state.substate === 'clarifying'
                ? `输入提交失败，请重试：${message}`
                : `需求提交失败，请重试：${message}`,
            );
            return false;
          }
          console.warn(
            '[TeamConversationView] user_input inbound submit failed, falling back to stream:',
            message,
          );
        }
      } else {
        console.warn(
          '[TeamConversationView] inbound messageType not yet supported:',
          strategy.messageType,
        );
      }
    }

    try {
      await state.startStream(text, inputParts ? { inputParts } : undefined);
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'stream 请求失败';
      state.setStreamError(message);
      return false;
    }
  };

  return { dispatchTeamText };
}

export function useTeamConversationViewRetryActions(input: {
  composerEnabled: boolean;
  dispatchTeamText: (text: string, inputParts?: InputImageContent[]) => Promise<boolean>;
  gatewayUrl: string;
  /** 「查看变更快照」入口（回退成功 toast 的 action）。 */
  onOpenChangesPanel?: () => void;
  sessionId: string;
  state: TeamConversationState;
  token: string | null;
}): {
  findRetrySource: (
    messageId: string,
  ) => { id: string; text: string; inputParts?: InputImageContent[] } | null;
  handleComposerModelSelect: (providerId: string, modelId: string) => Promise<void>;
  /** 模型弹层里的「刷新模型列表」：重拉一次 provider / 模型目录。 */
  handleRefreshProviders: () => Promise<void>;
  /** 模型目录刷新进行中。 */
  providersRefreshing: boolean;
  handleContextWindowOverrideChange: (value: number | undefined) => Promise<void>;
  handleContinueHistoryEdit: (text: string, editedInputParts?: InputImageContent[]) => void;
  handleResendHistoryEdit: (text: string, editedInputParts?: InputImageContent[]) => void;
  handleRetryCurrent: () => void;
  handleStopStream: () => Promise<void>;
  historyEditPrompt: HistoryEditPromptInput | null;
  retryPrompt: RetryPromptInput | null;
  setHistoryEditPrompt: Dispatch<SetStateAction<HistoryEditPromptInput | null>>;
  setRetryPrompt: Dispatch<SetStateAction<RetryPromptInput | null>>;
} {
  const {
    composerEnabled,
    dispatchTeamText,
    gatewayUrl,
    onOpenChangesPanel,
    sessionId,
    state,
    token,
  } = input;

  // 去 useCallback：只在停止按钮事件里调用；保留手写 memo 会让编译器报
  // 「Existing memoization could not be preserved」而放弃优化整个 hook。
  const handleStopStream = async () => {
    if (!composerEnabled) return;
    await state.stopStream();
  };

  // team 之前把这些全接成 noop；这里补上真实实现：
  //   - 编辑重发（user 消息）：截断到该消息之前 → 用新文本重新 startStream
  //   - 重试（assistant 消息）：回溯到最近的 user 消息 → 截断 → 重发其文本
  // 截断走 sessionsClient.truncateMessages（与 chat 同一后端端点）。
  // team 暂不支持「新建会话重试 / 分支」（无分支会话概念），因此不再向弹窗暴露
  // 对应入口，只保留「当前会话重发 / 追加到末尾」两种真实可用动作。
  const [historyEditPrompt, setHistoryEditPrompt] = useState<HistoryEditPromptInput | null>(null);
  const [retryPrompt, setRetryPrompt] = useState<RetryPromptInput | null>(null);

  // 去 useCallback 包装：编译器自动 memo（原 deps 等价）。函数体内含 try/catch，
  // 落地后需确认编译器确实接管（见文末风险清单）。
  const truncateAndResend = async (
    sourceMessageId: string,
    text: string,
    inputParts?: InputImageContent[],
  ) => {
    // 流式中不允许重试/编辑重发（与正常提交一致的 busy 保护）。
    if (state.streaming) {
      state.setStreamError('正在生成回复，请等待当前回复完成后再重试。');
      return;
    }
    if (!gatewayUrl || !token) {
      state.setStreamError('会话连接未就绪，无法回退并重发。');
      return;
    }
    let rollbackReceipt: RollbackReceipt | null = null;
    try {
      const sessionsClient = createSessionsClient(gatewayUrl);
      const { messages: remaining, rollback } = await sessionsClient.truncateMessages(
        token,
        sessionId,
        sourceMessageId,
      );
      rollbackReceipt = rollback;
      // 回执 = 作废窗口：晚到的 WS 事件不能把被回退回合的团队记录复活。
      if (rollback) {
        applyRollbackReceipt(rollback);
      }
      state.setMessages(normalizeChatMessages(remaining));
    } catch (err) {
      // 截断失败必须中止：消息没删成功却继续重发会让回合进入不一致状态。
      const message = err instanceof Error ? err.message : '截断失败';
      console.warn('[TeamConversationView] truncate failed, aborting resend:', message);
      state.setStreamError(`回退失败，已取消重发：${message}`);
      return;
    }
    // 旧回合的过程时间线与流错误不再属于当前视图。
    state.setRunEvents([]);
    state.setStreamError(null);
    // 回退结果必须可见（产品要求不得静默），但文案要按**实际**结果区分：
    // 空操作回执（定位不到目标消息 / 幂等重放）一条都没删，此时宣称「后续内容已清除」
    // 会让用户以为旧回合没了，随后出现的重复回答无从解释。
    if (isNoopRollbackReceipt(rollbackReceipt)) {
      toast('没有可回退的内容，旧回复仍保留', 'warning');
    } else {
      toast(
        '已回退到所选消息，后续内容已清除',
        'success',
        undefined,
        onOpenChangesPanel
          ? { action: { label: '查看变更快照', onClick: onOpenChangesPanel } }
          : undefined,
      );
    }
    // 重发也走统一路由（与正常提交一致，避免在 clarifying 环节误绕过 inbound）。
    await dispatchTeamText(text, inputParts);
    // startStream 路径不会自行 reload：主动补一次快照 resync，否则过程时间线残留。
    void state.reload();
  };

  // 去 useCallback：三个都只在弹窗事件里调用。注意 handleResendHistoryEdit /
  // handleContinueHistoryEdit 会进入 TeamConversationLayout 的 groupsWithHistoryEdit
  // useMemo deps（TeamConversationLayout.tsx:560-595），身份漂移只让该 memo 失效。
  const handleResendHistoryEdit = (text: string, editedInputParts?: InputImageContent[]) => {
    if (!historyEditPrompt) return;
    void truncateAndResend(historyEditPrompt.messageId, text, editedInputParts);
    setHistoryEditPrompt(null);
  };

  const handleContinueHistoryEdit = (text: string, editedInputParts?: InputImageContent[]) => {
    // 「追加到末尾」：不截断，直接作为新一条发送（同样走统一路由）。
    void dispatchTeamText(text, editedInputParts);
    setHistoryEditPrompt(null);
  };

  const handleRetryCurrent = () => {
    if (!retryPrompt) return;
    void truncateAndResend(
      retryPrompt.messageId,
      retryPrompt.text,
      retryPrompt.inputParts as InputImageContent[] | undefined,
    );
    setRetryPrompt(null);
  };

  // 去 useCallback：都是 composer 控件的异步事件回调（下游只当 onClick/onSelect 用，
  // UnifiedComposer.tsx:688-693 / :715 未进任何 effect deps）。
  const handleComposerModelSelect = async (providerId: string, modelId: string) => {
    state.setActiveProviderId(providerId);
    state.setActiveModelId(modelId);
  };

  const [providersRefreshing, setProvidersRefreshing] = useState(false);

  /**
   * 模型弹层里的「刷新模型列表」。
   *
   * `state.providers` 是进页面时抓取的快照；用户在设置页增删 / 启停模型后不重载整页
   * 就一直是旧目录。`state.loadProviders()` 内部已自行消化失败（保留旧目录并写
   * `providersError`），因此这里只需按序置位 / 复位，不需要 try/catch。
   */
  const handleRefreshProviders = async () => {
    if (providersRefreshing) return;
    setProvidersRefreshing(true);
    await state.loadProviders();
    setProvidersRefreshing(false);
  };

  /**
   * 上下文挡位（「自动压缩上下文」）写入。
   *
   * 挡位是**会话级**设置：写会话 metadata 的 `contextWindowOverride`，
   * 不再改 `user_settings.providers`（那是该用户下所有会话共享的默认值——
   * 在某个会话里改会连带所有用同一模型的会话）。
   * 显式 `undefined` 落库为 `null`，网关按「显式 null = 清除本会话覆盖」处理，
   * 随后回退模型级 / 模型 preset。
   */
  const handleContextWindowOverrideChange = async (value: number | undefined) => {
    if (!token || !state.sessionId) {
      throw new Error('当前会话尚未准备好，无法保存上下文挡位。');
    }
    await createSessionsClient(gatewayUrl).updateMetadata(token, state.sessionId, {
      contextWindowOverride: value ?? null,
    });
    state.setSessionContextWindowOverride(value);
  };

  // 找某条消息对应的「重试源」：assistant 消息 → 向上回溯到最近 user 消息。
  // 去 useCallback：本函数只被下一个 hook 的 buildEntryActions 在点击回调里调用，
  // 其身份只影响 buildEntryActions 的自动 memo（不再有手写依赖数组要同步）。
  const findRetrySource = (
    messageId: string,
  ): { id: string; text: string; inputParts?: InputImageContent[] } | null => {
    const idx = state.messages.findIndex((m) => m.id === messageId);
    if (idx < 0) return null;
    for (let i = idx; i >= 0; i--) {
      const m = state.messages[i];
      if (m && m.role === 'user') {
        const inputParts = extractInputImageParts(m.rawContent);
        return { id: m.id, text: m.content, ...(inputParts?.length ? { inputParts } : {}) };
      }
    }
    return null;
  };

  return {
    findRetrySource,
    handleComposerModelSelect,
    handleRefreshProviders,
    providersRefreshing,
    handleContextWindowOverrideChange,
    handleContinueHistoryEdit,
    handleResendHistoryEdit,
    handleRetryCurrent,
    handleStopStream,
    historyEditPrompt,
    retryPrompt,
    setHistoryEditPrompt,
    setRetryPrompt,
  };
}

export function useTeamConversationViewEntryActions(input: {
  composerEnabled: boolean;
  findRetrySource: (
    messageId: string,
  ) => { id: string; text: string; inputParts?: InputImageContent[] } | null;
  readOnly: boolean;
  setHistoryEditPrompt: Dispatch<SetStateAction<HistoryEditPromptInput | null>>;
  setRetryPrompt: Dispatch<SetStateAction<RetryPromptInput | null>>;
}): { buildEntryActions: (message: ChatMessage) => ChatRenderAction[] } {
  const { composerEnabled, findRetrySource, readOnly, setHistoryEditPrompt, setRetryPrompt } =
    input;

  // 去 useCallback：原 deps 只列了 [composerEnabled, findRetrySource, readOnly]，而函数体
  // 还读了从 input 传进来的 setRetryPrompt / setHistoryEditPrompt（props 形状的值，编译器
  // 不认它们是稳定 setter）—— 这最可能就是本 hook 报
  // "Existing memoization could not be preserved" 的原因。去包装后由编译器自行推导依赖。
  const buildEntryActions = (message: ChatMessage): ChatRenderAction[] => {
    if (readOnly) {
      return [];
    }
    const actions: ChatRenderAction[] = [
      {
        id: 'copy',
        label: '复制',
        title: '复制此消息',
        onClick: () => {
          void copyExportToClipboard([message], 'text');
        },
      },
    ];
    if (composerEnabled) {
      if (message.role === 'user') {
        actions.push({
          id: 'edit-retry',
          label: '编辑重试',
          title: '编辑这条消息并从此处重新发送',
          onClick: () => {
            const inputParts = extractInputImageParts(message.rawContent);
            setRetryPrompt(null);
            setHistoryEditPrompt({
              messageId: message.id,
              text: message.content,
              ...(inputParts && inputParts.length > 0 ? { inputParts } : {}),
            });
          },
        });
      } else if (message.role === 'assistant') {
        actions.push({
          id: 'retry',
          label: '重试',
          title: '从最近一条用户消息重新生成',
          onClick: () => {
            const src = findRetrySource(message.id);
            if (!src) return;
            setHistoryEditPrompt(null);
            setRetryPrompt({
              messageId: src.id,
              text: src.text,
              ...(src.inputParts ? { inputParts: src.inputParts } : {}),
            });
          },
        });
      }
    }
    return actions;
  };

  return { buildEntryActions };
}
