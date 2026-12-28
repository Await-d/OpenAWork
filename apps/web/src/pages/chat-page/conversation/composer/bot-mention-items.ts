import type { BotView } from '@openAwork/web-client';
import type { MentionItem } from '../../../../components/conversation-runtime/messages/support.js';

/**
 * 把当前用户的 Bot 列表转成 `@` 菜单候选。
 *
 * - 只保留启用中的 Bot：后端只对 active Bot 做 `@name` 绑定与鉴权，展示不可用的
 *   Bot 会让用户选中后收到 409 / 静默失败。
 * - 名称、id 与职责做大小写不敏感匹配；空查询时展示全部启用中的 Bot。
 * - `insertText` 带尾随空格，与文件提及保持一致，避免继续输入时粘连。
 */
export function buildBotMentionItems(bots: readonly BotView[], query: string): MentionItem[] {
  const normalizedQuery = query.trim().toLowerCase();
  return bots
    .filter((bot) => bot.status === 'active')
    .filter((bot) => {
      if (normalizedQuery.length === 0) return true;
      return `${bot.name} ${bot.id} ${bot.purpose}`.toLowerCase().includes(normalizedQuery);
    })
    .map((bot) => {
      const purpose = bot.purpose.trim();
      return {
        id: `bot:${bot.id}`,
        kind: 'mention',
        source: 'bot',
        label: bot.name,
        description: purpose.length > 0 ? `Bot · ${purpose}` : 'Bot',
        insertText: `@${bot.name} `,
      };
    });
}
