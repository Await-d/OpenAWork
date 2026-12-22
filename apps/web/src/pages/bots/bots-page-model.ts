import type {
  BotHomeItemView,
  BotRequestDirection,
  BotRequestKind,
  BotRequestStatus,
  BotRequestView,
  BotStatus,
  BotTriggerType,
  BotView,
  BotWhoCanAskSubjectType,
  CreateBotTriggerInput,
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

export const BOT_REQUEST_KIND_LABELS: Record<BotRequestKind, string> = {
  question: '提问',
  handoff: '交接',
  status: '状态同步',
};

export const BOT_REQUEST_STATUS_LABELS: Record<BotRequestStatus, string> = {
  pending: '待处理',
  answered: '已回复',
  expired: '已过期',
  denied: '已拒绝',
};

export const BOT_REQUEST_DIRECTION_LABELS: Record<BotRequestDirection, string> = {
  inbox: '收件箱',
  outbox: '发件箱',
};

export const BOT_HOME_COLUMNS = [
  { key: 'needsYou', title: 'Needs you', tone: 'danger' },
  { key: 'inProgress', title: 'In progress', tone: 'accent' },
  { key: 'planned', title: 'Planned', tone: 'muted' },
  { key: 'closed', title: 'Closed', tone: 'muted' },
] as const;

/** 解析 GitHub 触发器的事件列表（逗号 / 中文逗号 / 换行分隔，去重并保持顺序）。 */
export function parseBotTriggerEvents(raw: string): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(/[,，\n]+/)) {
    const event = part.trim();
    if (!event || seen.has(event)) continue;
    seen.add(event);
    result.push(event);
  }
  return result;
}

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
  if (type === 'github') {
    const repo = typeof config['repo'] === 'string' && config['repo'] ? config['repo'] : '?';
    const events = Array.isArray(config['events'])
      ? config['events'].filter((event): event is string => typeof event === 'string')
      : [];
    const eventsText = events.length > 0 ? events.join(', ') : '未配置事件';
    const hasTemplate =
      typeof config['promptTemplate'] === 'string' && config['promptTemplate'].trim().length > 0;
    return `${repo} · ${eventsText}${hasTemplate ? ' · 自定义 prompt' : ''}`;
  }
  if (type === 'webhook') {
    const hasSecret = typeof config['secret'] === 'string' && config['secret'].trim().length > 0;
    const hasTemplate =
      typeof config['promptTemplate'] === 'string' && config['promptTemplate'].trim().length > 0;
    return `${hasSecret ? '密钥已配置' : '未配置密钥'}${hasTemplate ? ' · 自定义 prompt' : ''}`;
  }
  try {
    return JSON.stringify(config);
  } catch {
    return '';
  }
}

export interface BotTriggerFormState {
  type: BotTriggerType;
  channelId: string;
  chatId: string;
  requireMention: boolean;
  schedulePrompt: string;
  scheduleKind: 'every' | 'cron' | 'at';
  scheduleEvery: string;
  scheduleExpr: string;
  scheduleTz: string;
  scheduleAt: string;
  githubRepo: string;
  githubEvents: string;
  githubPromptTemplate: string;
  webhookSecret: string;
  webhookPromptTemplate: string;
}

/** 把触发器表单状态收敛为 POST /bots/:botId/triggers 的请求体；非法输入抛出中文可读错误。 */
export function buildBotTriggerCreateInput(form: BotTriggerFormState): CreateBotTriggerInput {
  if (form.type === 'channel') {
    if (!form.channelId.trim()) throw new Error('请填写渠道 ID。');
    return {
      type: 'channel',
      config: {
        channelId: form.channelId.trim(),
        ...(form.chatId.trim() ? { chatId: form.chatId.trim() } : {}),
        requireMention: form.requireMention,
      },
    };
  }
  if (form.type === 'schedule') {
    if (!form.schedulePrompt.trim()) throw new Error('请填写定时任务 prompt。');
    return {
      type: 'schedule',
      config: {
        prompt: form.schedulePrompt.trim(),
        scheduleKind: form.scheduleKind,
        ...(form.scheduleKind === 'every'
          ? { scheduleEvery: Number(form.scheduleEvery) }
          : form.scheduleKind === 'cron'
            ? { scheduleExpr: form.scheduleExpr, scheduleTz: form.scheduleTz }
            : { scheduleAt: new Date(form.scheduleAt).getTime() }),
      },
    };
  }
  if (form.type === 'github') {
    const repo = form.githubRepo.trim();
    if (!repo) throw new Error('请填写 GitHub 仓库（owner/repo）。');
    const events = parseBotTriggerEvents(form.githubEvents);
    if (events.length === 0) throw new Error('请至少填写一个 GitHub 事件。');
    const promptTemplate = form.githubPromptTemplate.trim();
    return {
      type: 'github',
      config: {
        repo,
        events,
        ...(promptTemplate ? { promptTemplate } : {}),
      },
    };
  }
  const secret = form.webhookSecret.trim();
  if (!secret) throw new Error('请填写 Webhook 密钥。');
  const promptTemplate = form.webhookPromptTemplate.trim();
  return {
    type: 'webhook',
    config: {
      secret,
      ...(promptTemplate ? { promptTemplate } : {}),
    },
  };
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

/** 仅启用状态的 Bot 可以发起 Home Chat（与后端 409 bot_not_active 判定一致）。 */
export function canStartBotChat(bot: Pick<BotView, 'status'>): boolean {
  return bot.status === 'active';
}

/** Home Chat 创建成功后的跳转地址。 */
export function buildBotChatRoute(sessionId: string): string {
  return `/chat/${sessionId}`;
}

/** 发起对话失败时的展示文案：优先透出服务端 / 客户端可读原因。 */
export function formatBotChatErrorMessage(cause: unknown): string {
  if (cause instanceof Error && cause.message.trim().length > 0) {
    return cause.message;
  }
  return '发起 Bot 对话失败。';
}

/** 展示请求的对端 Bot 名称（缺失时回退 id）。 */
export function formatBotRequestPeer(
  request: Pick<BotRequestView, 'fromBotId' | 'fromBotName' | 'toBotId' | 'toBotName'>,
  direction: BotRequestDirection,
): string {
  if (direction === 'inbox') {
    return request.fromBotName ?? request.fromBotId;
  }
  return request.toBotName ?? request.toBotId;
}

/**
 * 把用户填写的目标 Bot（名称或 ID）解析为请求体字段：
 * 命中已有 Bot 的 ID 优先按 ID，其次按名称；未命中时按名称提交，由后端返回可读错误。
 */
export function resolveBotRequestTarget(
  rawTarget: string,
  bots: readonly BotView[],
): { toBotId?: string; toBotName?: string } | null {
  const target = rawTarget.trim();
  if (!target) return null;
  const byId = bots.find((bot) => bot.id === target);
  if (byId) return { toBotId: byId.id };
  const byName = bots.find((bot) => bot.name === target);
  if (byName) return { toBotName: byName.name };
  return { toBotName: target };
}

/** 切换群聊室创建表单里的 Bot 勾选状态。 */
export function toggleBotGroupSelection(selected: readonly string[], botId: string): string[] {
  return selected.includes(botId)
    ? selected.filter((item) => item !== botId)
    : [...selected, botId];
}
