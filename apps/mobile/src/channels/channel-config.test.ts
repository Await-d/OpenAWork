import { describe, expect, it } from 'vitest';
import {
  buildChannelUpdatePayload,
  isTruthyChannelConfigFlag,
  readChannelConfigSnapshot,
} from './channel-config';

const BASE_CHANNEL = {
  id: 'chan-1',
  type: 'telegram',
  name: '测试渠道',
  enabled: true,
  config: { botToken: 'secret', requireMentionInGroup: 'true' },
  features: { autoReply: true, streamingReply: true, autoStart: false },
  permissions: {
    allowReadHome: false,
    readablePathPrefixes: ['/tmp/a'],
    allowWriteOutside: true,
    allowShell: false,
    allowSubAgents: true,
  },
  status: 'connected',
  diagnostics: { running: true },
  ownerUserId: 'user-1',
  createdAt: 1,
  updatedAt: 2,
};

describe('isTruthyChannelConfigFlag', () => {
  it('识别布尔与 truthy 字符串', () => {
    expect(isTruthyChannelConfigFlag(true)).toBe(true);
    expect(isTruthyChannelConfigFlag('true')).toBe(true);
    expect(isTruthyChannelConfigFlag(' TRUE ')).toBe(true);
    expect(isTruthyChannelConfigFlag('1')).toBe(true);
    expect(isTruthyChannelConfigFlag('yes')).toBe(true);
    expect(isTruthyChannelConfigFlag('on')).toBe(true);
  });

  it('其余值一律为 false', () => {
    expect(isTruthyChannelConfigFlag(false)).toBe(false);
    expect(isTruthyChannelConfigFlag('')).toBe(false);
    expect(isTruthyChannelConfigFlag('0')).toBe(false);
    expect(isTruthyChannelConfigFlag(undefined)).toBe(false);
    expect(isTruthyChannelConfigFlag(1)).toBe(false);
  });
});

describe('readChannelConfigSnapshot', () => {
  it('读取真实字段并补全缺失默认值', () => {
    expect(readChannelConfigSnapshot(BASE_CHANNEL)).toEqual({
      autoReply: true,
      requireMentionInGroup: true,
      allowReadHome: false,
      allowWriteOutside: true,
      allowShell: false,
      allowSubAgents: true,
    });
    expect(readChannelConfigSnapshot({})).toEqual({
      autoReply: false,
      requireMentionInGroup: false,
      allowReadHome: false,
      allowWriteOutside: false,
      allowShell: false,
      allowSubAgents: false,
    });
  });
});

describe('buildChannelUpdatePayload', () => {
  it('只改指定字段，同时保留完整基础字段与其他可选字段', () => {
    const payload = buildChannelUpdatePayload(
      { ...BASE_CHANNEL, persona: { resourceId: 'r1', title: '助手' } },
      { allowShell: true, requireMentionInGroup: false },
    );

    expect(payload).toMatchObject({
      type: 'telegram',
      name: '测试渠道',
      enabled: true,
      config: { botToken: 'secret' },
      features: { autoReply: true, streamingReply: true, autoStart: false },
      permissions: {
        allowReadHome: false,
        readablePathPrefixes: ['/tmp/a'],
        allowWriteOutside: true,
        allowShell: true,
        allowSubAgents: true,
      },
      persona: { resourceId: 'r1', title: '助手' },
    });
    expect(payload['config']).not.toHaveProperty('requireMentionInGroup');
    expect(payload).not.toHaveProperty('id');
    expect(payload).not.toHaveProperty('status');
    expect(payload).not.toHaveProperty('diagnostics');
  });

  it('群聊 @ 触发开启时写入字符串 true', () => {
    const payload = buildChannelUpdatePayload(BASE_CHANNEL, { requireMentionInGroup: true });
    expect(payload['config']).toEqual({
      botToken: 'secret',
      requireMentionInGroup: 'true',
    });
  });

  it('不修改的开关保持原值，缺失的 features/permissions 使用默认值', () => {
    const payload = buildChannelUpdatePayload(
      { id: 'c2', type: 'slack', name: 'Slack' },
      { autoReply: true },
    );
    expect(payload['features']).toEqual({
      autoReply: true,
      streamingReply: false,
      autoStart: false,
    });
    expect(payload['permissions']).toEqual({
      allowReadHome: false,
      readablePathPrefixes: [],
      allowWriteOutside: false,
      allowShell: false,
      allowSubAgents: false,
    });
    expect(payload['enabled']).toBe(true);
  });
});
