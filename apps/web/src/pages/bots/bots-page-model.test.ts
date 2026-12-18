import { describe, expect, it } from 'vitest';
import { botHomeItemBadge, countBotHomeItems, formatBotTriggerConfig } from './bots-page-model.js';

describe('bots-page-model', () => {
  it('格式化渠道 / 定时触发配置', () => {
    expect(
      formatBotTriggerConfig('channel', {
        channelId: 'ch-1',
        chatId: 'chat-1',
        requireMention: true,
      }),
    ).toBe('ch-1 / chat-1 · 需 @bot');
    expect(
      formatBotTriggerConfig('schedule', { scheduleKind: 'cron', cronJobId: 'job-12345678' }),
    ).toBe('cron · job job-1234…');
  });

  it('Home 徽标与总计数', () => {
    const item = {
      kind: 'notification' as const,
      id: 'n1',
      title: '需要批准',
      status: 'unread',
      updatedAt: '',
      sessionId: null,
    };
    expect(botHomeItemBadge(item)).toBe('待办');
    expect(botHomeItemBadge({ ...item, kind: 'task', id: 't1' })).toBe('任务');
    expect(
      countBotHomeItems({
        needsYou: [item],
        inProgress: [item, item],
        planned: [],
        closed: [item],
      }),
    ).toBe(4);
  });
});
