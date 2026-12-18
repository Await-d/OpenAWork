import type {
  BotHomeItemView,
  BotStatus,
  BotTriggerType,
  BotWhoCanAskSubjectType,
} from '@openAwork/web-client';

export const BOT_STATUS_LABELS: Record<BotStatus, string> = {
  active: '启用',
  paused: '暂停',
  archived: '归档',
};

export const BOT_TRIGGER_TYPE_LABELS: Record<BotTriggerType, string> = {
  channel: '渠道',
  schedule: '定时',
  github: 'GitHub',
  webhook: 'Webhook',
};

export const BOT_WHO_CAN_ASK_LABELS: Record<BotWhoCanAskSubjectType, string> = {
  owner: '仅创建者',
  anyone: '任何人',
  user: '指定用户',
  role: '团队角色',
  team: '团队/工作区',
};

export const BOT_HOME_COLUMNS = [
  { key: 'needsYou', title: 'Needs you', tone: 'danger' },
  { key: 'inProgress', title: 'In progress', tone: 'accent' },
  { key: 'planned', title: 'Planned', tone: 'muted' },
  { key: 'closed', title: 'Closed', tone: 'muted' },
] as const;

export function formatBotTriggerConfig(
  type: BotTriggerType,
  config: Record<string, unknown>,
): string {
  if (type === 'channel') {
    const channelId = typeof config['channelId'] === 'string' ? config['channelId'] : '?';
    const chatId = typeof config['chatId'] === 'string' ? config['chatId'] : null;
    const mention = config['requireMention'] === true ? ' · 需 @bot' : '';
    return `${channelId}${chatId ? ` / ${chatId}` : ''}${mention}`;
  }
  if (type === 'schedule') {
    const kind = typeof config['scheduleKind'] === 'string' ? config['scheduleKind'] : '?';
    const cronJobId = typeof config['cronJobId'] === 'string' ? config['cronJobId'] : null;
    return `${kind}${cronJobId ? ` · job ${cronJobId.slice(0, 8)}…` : ''}`;
  }
  try {
    return JSON.stringify(config);
  } catch {
    return '';
  }
}

export function botHomeItemBadge(item: BotHomeItemView): string {
  if (item.kind === 'notification') return '待办';
  if (item.kind === 'task') return '任务';
  return '会话';
}

export function countBotHomeItems(home: {
  needsYou: BotHomeItemView[];
  inProgress: BotHomeItemView[];
  planned: BotHomeItemView[];
  closed: BotHomeItemView[];
}): number {
  return home.needsYou.length + home.inProgress.length + home.planned.length + home.closed.length;
}
