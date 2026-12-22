import { describe, expect, it } from 'vitest';
import {
  BOT_REQUEST_DIRECTION_LABELS,
  BOT_REQUEST_KIND_LABELS,
  BOT_REQUEST_STATUS_LABELS,
  botHomeItemBadge,
  buildBotChatRoute,
  buildBotTriggerCreateInput,
  canStartBotChat,
  countBotHomeItems,
  formatBotChatErrorMessage,
  formatBotRequestPeer,
  formatBotTriggerConfig,
  parseBotTriggerEvents,
  resolveBotRequestTarget,
  toggleBotGroupSelection,
  type BotTriggerFormState,
} from './bots-page-model.js';

function makeTriggerForm(overrides: Partial<BotTriggerFormState> = {}): BotTriggerFormState {
  return {
    type: 'github',
    channelId: '',
    chatId: '',
    requireMention: true,
    schedulePrompt: '',
    scheduleKind: 'every',
    scheduleEvery: '3600000',
    scheduleExpr: '0 9 * * *',
    scheduleTz: 'Asia/Shanghai',
    scheduleAt: '',
    githubRepo: '',
    githubEvents: '',
    githubPromptTemplate: '',
    webhookSecret: '',
    webhookPromptTemplate: '',
    ...overrides,
  };
}

const BOT_A = {
  id: 'bot-a',
  ownerUserId: 'u-1',
  name: '值班助手',
  avatar: null,
  purpose: '',
  persona: '',
  memory: '',
  agentId: null,
  providerId: null,
  workspaceRoot: null,
  status: 'active' as const,
  createdAt: '',
  updatedAt: '',
};

describe('bots-page-model', () => {
  it('格式化渠道 / 定时 / GitHub / Webhook 触发配置', () => {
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
    expect(
      formatBotTriggerConfig('github', {
        repo: 'acme/app',
        events: ['push', 'pull_request.opened'],
        promptTemplate: '检查 PR',
      }),
    ).toBe('acme/app · push, pull_request.opened · 自定义 prompt');
    expect(formatBotTriggerConfig('github', { repo: 'acme/app' })).toBe('acme/app · 未配置事件');
    expect(formatBotTriggerConfig('webhook', { secret: 's-1' })).toBe('密钥已配置');
    expect(formatBotTriggerConfig('webhook', { secret: '' })).toBe('未配置密钥');
    expect(formatBotTriggerConfig('webhook', { secret: 's-1', promptTemplate: 'hi' })).toBe(
      '密钥已配置 · 自定义 prompt',
    );
  });

  it('解析 GitHub 事件列表：逗号分隔、去重并保持顺序', () => {
    expect(parseBotTriggerEvents('push, pull_request.opened， push , ,issues.opened')).toEqual([
      'push',
      'pull_request.opened',
      'issues.opened',
    ]);
    expect(parseBotTriggerEvents('   ')).toEqual([]);
  });

  it('构建 GitHub / Webhook 触发器输入并校验必填项', () => {
    expect(
      buildBotTriggerCreateInput(
        makeTriggerForm({
          githubRepo: ' acme/app ',
          githubEvents: 'push, issues.opened',
          githubPromptTemplate: ' 检查 {{event}} ',
        }),
      ),
    ).toEqual({
      type: 'github',
      config: {
        repo: 'acme/app',
        events: ['push', 'issues.opened'],
        promptTemplate: '检查 {{event}}',
      },
    });
    expect(
      buildBotTriggerCreateInput(makeTriggerForm({ type: 'webhook', webhookSecret: 'secret-1' })),
    ).toEqual({
      type: 'webhook',
      config: { secret: 'secret-1' },
    });
    expect(() => buildBotTriggerCreateInput(makeTriggerForm({ githubRepo: 'acme/app' }))).toThrow(
      '至少填写一个 GitHub 事件',
    );
    expect(() => buildBotTriggerCreateInput(makeTriggerForm({ githubRepo: '' }))).toThrow(
      '请填写 GitHub 仓库',
    );
    expect(() =>
      buildBotTriggerCreateInput(makeTriggerForm({ type: 'webhook', webhookSecret: '' })),
    ).toThrow('请填写 Webhook 密钥');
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

  it('Home Chat 入口判定、路由与错误文案', () => {
    expect(canStartBotChat({ status: 'active' })).toBe(true);
    expect(canStartBotChat({ status: 'paused' })).toBe(false);
    expect(canStartBotChat({ status: 'archived' })).toBe(false);
    expect(buildBotChatRoute('session-9')).toBe('/chat/session-9');
    expect(formatBotChatErrorMessage(new Error('Bot 当前不可用。'))).toBe('Bot 当前不可用。');
    expect(formatBotChatErrorMessage(null)).toBe('发起 Bot 对话失败。');
  });

  it('请求标签、对端展示与目标解析', () => {
    expect(BOT_REQUEST_KIND_LABELS.question).toBe('提问');
    expect(BOT_REQUEST_KIND_LABELS.handoff).toBe('交接');
    expect(BOT_REQUEST_KIND_LABELS.status).toBe('状态同步');
    expect(BOT_REQUEST_STATUS_LABELS.pending).toBe('待处理');
    expect(BOT_REQUEST_STATUS_LABELS.answered).toBe('已回复');
    expect(BOT_REQUEST_DIRECTION_LABELS.inbox).toBe('收件箱');
    expect(BOT_REQUEST_DIRECTION_LABELS.outbox).toBe('发件箱');

    const request = {
      fromBotId: 'bot-a',
      fromBotName: '值班助手',
      toBotId: 'bot-b',
      toBotName: null,
    };
    expect(formatBotRequestPeer(request, 'inbox')).toBe('值班助手');
    expect(formatBotRequestPeer(request, 'outbox')).toBe('bot-b');
    expect(formatBotRequestPeer({ ...request, fromBotName: null }, 'inbox')).toBe('bot-a');

    expect(resolveBotRequestTarget(' bot-a ', [BOT_A])).toEqual({ toBotId: 'bot-a' });
    expect(resolveBotRequestTarget('值班助手', [BOT_A])).toEqual({ toBotName: '值班助手' });
    expect(resolveBotRequestTarget('未知 Bot', [BOT_A])).toEqual({ toBotName: '未知 Bot' });
    expect(resolveBotRequestTarget('   ', [BOT_A])).toBeNull();
  });

  it('切换群聊室成员勾选状态', () => {
    expect(toggleBotGroupSelection([], 'bot-a')).toEqual(['bot-a']);
    expect(toggleBotGroupSelection(['bot-a'], 'bot-b')).toEqual(['bot-a', 'bot-b']);
    expect(toggleBotGroupSelection(['bot-a', 'bot-b'], 'bot-a')).toEqual(['bot-b']);
  });
});
