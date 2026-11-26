import type { ChatMessage } from './message-model.js';
import { parseAssistantEventContent } from './card-codec.js';

/**
 * 「最新一条真正的助手回复」的判定。
 *
 * 事件卡（`type: 'assistant_event'`：权限申请 / 权限已响应 / 工具执行 / 压缩标记 /
 * 审计 …）虽然也是 `role: 'assistant'` 的消息，但它**不是回复正文**。若让它抢走
 * 「最新消息」身份，会连带触发一串同源症状：
 *
 * - 真正的回复不再是 `latest`，`CollapsibleAssistantContent` 把它当历史消息折叠
 *   （`FOLD_CHAR_THRESHOLD`），高度骤降；
 * - 「仅最新一条展示统计信息」（`metaLineScope: 'latest'`）挂到卡片上；
 * - 收尾时浏览器把骤降后的 `scrollTop` 钳上去，视口停在历史位置、自动跟随被挂起，
 *   用户看到的就是「对话结束后跳到历史、且最新回复不见了」，刷新后又正常
 *   （服务端顺序里定稿回复本来就是回合最后一条）。
 *
 * 这与「定稿消息必须落到回合末尾」（`streaming-message-merge.ts` 的
 * `placeAtTurnTail` 开关）是同一根因的两侧：位置侧保证顺序，身份侧保证即使顺序出现
 * 意外（实时 overlay、事件卡插队、快照对账），最新身份也不会被卡片夺走。
 *
 * 注意：本判定**不**排除 `status === 'streaming'`。残留在历史里仍标记为 streaming
 * 的助手消息（observe_only / 刷新后尚未 attach）仍应绘制流式光标，也就仍是最新。
 */
export function isAssistantReplyMessage(message: ChatMessage): boolean {
  if (message.role !== 'assistant') {
    return false;
  }
  return parseAssistantEventContent(message.content) === null;
}

/** 倒序找最后一条真正的助手回复 id；没有则返回 null。 */
export function resolveLatestAssistantReplyId(messages: readonly ChatMessage[]): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message === undefined) continue;
    if (isAssistantReplyMessage(message)) return message.id;
  }
  return null;
}
