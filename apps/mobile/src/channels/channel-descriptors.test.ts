import { describe, expect, it } from 'vitest';
import {
  buildChannelCreatePayload,
  parseChannelDescriptors,
  type ChannelDescriptorView,
} from './channel-descriptors';

describe('parseChannelDescriptors', () => {
  it('归一化字段与工具默认值', () => {
    const [descriptor] = parseChannelDescriptors([
      {
        type: 'telegram',
        displayName: 'Telegram Bot',
        description: '轮询更新',
        category: 'international',
        configSchema: [
          { key: 'token', label: 'Bot Token', type: 'secret', required: true },
          { key: 'botUsername', label: 'Bot Username', type: 'text' },
        ],
        tools: [
          { key: 'agent', defaultEnabled: true },
          { key: 'danger', defaultEnabled: false },
        ],
      },
    ]);
    expect(descriptor).toEqual({
      type: 'telegram',
      displayName: 'Telegram Bot',
      description: '轮询更新',
      category: 'international',
      configSchema: [
        { key: 'token', label: 'Bot Token', required: true, secret: true },
        { key: 'botUsername', label: 'Bot Username', required: false, secret: false },
      ],
      tools: [
        { key: 'agent', defaultEnabled: true },
        { key: 'danger', defaultEnabled: false },
      ],
    });
  });

  it('过滤脏条目并容忍缺失数组', () => {
    expect(parseChannelDescriptors(null)).toEqual([]);
    expect(parseChannelDescriptors([null, { displayName: '无类型' }])).toEqual([]);
    expect(parseChannelDescriptors([{ type: 'slack' }])).toEqual([
      {
        type: 'slack',
        displayName: 'slack',
        description: '',
        category: 'custom',
        configSchema: [],
        tools: [],
      },
    ]);
  });
});

describe('buildChannelCreatePayload', () => {
  const descriptor: ChannelDescriptorView = {
    type: 'telegram',
    displayName: 'Telegram Bot',
    description: '',
    category: 'international',
    configSchema: [],
    tools: [
      { key: 'agent', defaultEnabled: true },
      { key: 'danger', defaultEnabled: false },
    ],
  };

  it('生成包含默认特性与权限的完整创建 payload', () => {
    const payload = buildChannelCreatePayload({
      descriptor,
      name: '  我的机器人 ',
      config: { token: 'abc', empty: '' },
    });
    expect(payload).toMatchObject({
      type: 'telegram',
      name: '我的机器人',
      enabled: true,
      config: { token: 'abc', empty: '' },
      replyLanguage: 'zh-CN',
      features: { autoReply: true, streamingReply: true, autoStart: true },
      tools: { agent: true },
      permissions: {
        allowReadHome: false,
        readablePathPrefixes: [],
        allowWriteOutside: false,
        allowShell: false,
        allowSubAgents: true,
      },
      subscriptions: [],
    });
  });

  it('只保留默认启用的工具', () => {
    const payload = buildChannelCreatePayload({
      descriptor,
      name: 'x',
      config: {},
    });
    expect(payload['tools']).toEqual({ agent: true });
  });
});
