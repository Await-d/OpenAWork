import type { RunEvent } from '@openAwork/shared';
import type { Dispatch, SetStateAction } from 'react';
import type { ChatMessage } from '../../../../components/conversation-runtime/messages/support.js';
import { estimateTokenCount } from '../../../../components/conversation-runtime/messages/support.js';
import { notifyQueuedMessageSteeringApplied } from '../../../../utils/chat/composer-queue-events.js';

export interface ApplyStreamUserMessageInput {
  event: Extract<RunEvent, { type: 'user_message' }>;
  sessionId: string;
  setMessages: Dispatch<SetStateAction<ChatMessage[]>>;
}

/**
 * 把「运行途中被插入的用户消息」（待发队列的「立刻发送」）落到本地转录。
 *
 * 为什么必须显式处理
 * ----
 * 网关在**当前回合的工具调用边界**把这条消息写进 `message_v2` 并立即广播
 * （`session/composer-queue-steering.ts` + `stream.ts` 的
 * `applyComposerQueueSteeringInsertion`），同时**已经把它从队列里出队**。
 *
 * chat 端有两条独立的流消费路径（`run-send-message.ts` 的 `onEvent` 与
 * `run-session-attach-effect.ts` 的 `onEvent`），它们**不共用**
 * `conversation-runtime/stream/use-conversation-stream.ts`（那个 hook 只有 team 用）。
 * 因此两边都必须调用本函数，否则：
 *
 * - 模型会开始回应一句界面上从未出现过的用户消息；
 * - 队列面板会一直显示那条待发行 —— 服务端早已出队，只有刷新后水合才消失。
 *
 * 幂等：`messageId` 就是 `message_v2` 主键，快照先到时本地已有同 id，直接跳过。
 */
export function applyStreamUserMessage(input: ApplyStreamUserMessageInput): void {
  const { event, sessionId, setMessages } = input;
  setMessages((previous) =>
    previous.some((message) => message.id === event.messageId)
      ? previous
      : [
          ...previous,
          {
            id: event.messageId,
            role: 'user',
            content: event.text,
            rawContent: event.text.length > 0 ? [{ type: 'text' as const, text: event.text }] : [],
            createdAt: event.occurredAt ?? Date.now(),
            tokenEstimate: estimateTokenCount(event.text),
            status: 'completed',
          },
        ],
  );
  if (event.queueItemId) {
    notifyQueuedMessageSteeringApplied({ itemId: event.queueItemId, sessionId });
  }
}
