import { buildUserInputFileIndexText, type RunEvent } from '@openAwork/shared';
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
  const userInputFile = event.userInputFile;
  // 长输入落盘后模型看到的是文件索引而不是原文：本地 token 估算与气泡都按索引口径。
  const tokenEstimate = userInputFile
    ? estimateTokenCount(buildUserInputFileIndexText(userInputFile))
    : estimateTokenCount(event.text);
  setMessages((previous) => {
    if (previous.some((message) => message.id === event.messageId)) {
      return previous;
    }

    // 发起端乐观气泡的「认领」（否则重连后会出现第二条一样的气泡）。
    //
    // 发送瞬间本地已经插过一条用户气泡，id 是 `makeOrderedMessageId()` 生成的本地有序
    // id（`start-standard-chat-stream.ts`），与 `message_v2` 主键**必然不同**。这条
    // `user_message` 平时不会回到发起端（网关只广播给 attach 订阅者），但一旦本端断线
    // 重连、attach 从本地游标之后重放，它就会被送回来 —— 上面的精确 id 去重挡不住，
    // 结果是同一条消息渲染两次。
    //
    // 判据刻意收得很窄，避免把「两条真实且内容相同的消息」合并成一条：
    // - 只有**最后一条**是用户消息且正文逐字相同才认领（发起端的乐观气泡必然在末尾：
    //   助手内容此时还在流式状态里，不进 `messages`）；
    // - 该条**没有 `clientRequestId`** 才认领 —— 乐观插入（`start-standard-chat-stream.ts`）
    //   不带该字段，而 `/recovery` 归一化出来的历史消息一定带（`normalizeChatMessages`
    //   透传 `message_v2.client_request_id`）。少了这一条，连续两条同文本消息（如两次
    //   「继续」）且第二条来自待发队列 auto-run 时，会把**上一条历史消息**的 id 改掉。
    // - 事件**不带 `queueItemId`** 才认领 —— 带该字段的是待发队列「立刻发送」插入的
    //   另一条真实消息，即使正文相同也必须单独成一条。
    const last = previous.at(-1);
    if (
      !event.queueItemId &&
      last !== undefined &&
      last.role === 'user' &&
      last.id !== event.messageId &&
      last.clientRequestId === undefined &&
      last.content === event.text
    ) {
      return previous.map((message, index) =>
        index === previous.length - 1
          ? {
              ...message,
              id: event.messageId,
              tokenEstimate,
              ...(userInputFile ? { userInputFile } : {}),
              ...(userInputFile
                ? {
                    rawContent: [
                      {
                        type: 'text' as const,
                        text: event.text,
                        metadata: { userInputFile },
                      },
                    ],
                  }
                : {}),
            }
          : message,
      );
    }

    return [
      ...previous,
      {
        id: event.messageId,
        role: 'user',
        content: event.text,
        ...(userInputFile ? { userInputFile } : {}),
        rawContent:
          event.text.length > 0
            ? [
                {
                  type: 'text' as const,
                  text: event.text,
                  ...(userInputFile ? { metadata: { userInputFile } } : {}),
                },
              ]
            : [],
        createdAt: event.occurredAt ?? Date.now(),
        tokenEstimate,
        status: 'completed',
      },
    ];
  });
  if (event.queueItemId) {
    notifyQueuedMessageSteeringApplied({ itemId: event.queueItemId, sessionId });
  }
}
