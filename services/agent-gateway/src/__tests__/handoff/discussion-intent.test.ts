import { describe, expect, it } from 'vitest';
import {
  classifyDiscussionIntent,
  isBareConfirmationIntent,
} from '../../handoff/capability/discussion-intent.js';

describe('discussion-intent', () => {
  it('识别方案讨论、设计咨询、如何实现与先不实施', () => {
    for (const intent of [
      '我们讨论一下这个方案',
      '设计一个更合理的团队会话分层方案',
      '如何实现 OAuth 登录？',
      '评估一下这个架构的可行性',
      '先聊聊怎么改，不要动手实现',
      '先不实施，只讨论方案',
      '讨论一下这个功能的风险和取舍',
    ]) {
      expect(classifyDiscussionIntent(intent).isDiscussion, intent).toBe(true);
    }
  });

  it('普通解释类问题不误判为方案讨论', () => {
    expect(classifyDiscussionIntent('为什么最近这个页面很卡？').isDiscussion).toBe(false);
    expect(classifyDiscussionIntent('了解一下当前项目').isDiscussion).toBe(false);
    expect(classifyDiscussionIntent('什么是 OAuth 2.0').isDiscussion).toBe(false);
  });

  it('实施指令带「不要修改某文件」约束时仍判为实施，不误伤', () => {
    expect(classifyDiscussionIntent('帮我实现登录页面，不要修改现有接口').isDiscussion).toBe(false);
    expect(classifyDiscussionIntent('先不改数据库，帮我实现登录功能').isDiscussion).toBe(false);
    expect(classifyDiscussionIntent('先不要实现，先讨论一下方案').isDiscussion).toBe(true);
    expect(classifyDiscussionIntent('只讨论，不要改代码').isDiscussion).toBe(true);
    expect(classifyDiscussionIntent('实现方案').isDiscussion).toBe(false);
  });

  it('裸确认识别：仅纯确认短句命中，带动作词不算', () => {
    for (const intent of ['对', '可以', '没问题', '确认', '同意！']) {
      expect(isBareConfirmationIntent(intent), intent).toBe(true);
    }
    for (const intent of ['确认执行', '开始实施', '对，帮我实现登录', '可以按这个方案开始']) {
      expect(isBareConfirmationIntent(intent), intent).toBe(false);
    }
  });

  it('明确实施指令不被误判为讨论', () => {
    for (const intent of [
      '帮我实现这个方案',
      '按这个方案开始实施',
      '开始实施',
      '确认执行',
      '修复这个 bug',
      '重构一下这个后端模块',
      '帮我设计一个登录页面',
      '把这个配置改成生产值',
    ]) {
      expect(classifyDiscussionIntent(intent).isDiscussion, intent).toBe(false);
    }
  });
});
