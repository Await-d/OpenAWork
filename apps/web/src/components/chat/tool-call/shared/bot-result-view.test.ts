import { describe, expect, it } from 'vitest';
import { buildBotResultView } from './bot-result-view.js';

const REQUEST = {
  id: 'req-1',
  fromBotId: 'bot-a',
  toBotId: 'bot-b',
  fromBotName: '甲助手',
  toBotName: '乙助手',
  kind: 'question',
  subject: '检查构建',
  body: '请检查最新构建状态',
  chainDepth: 2,
  status: 'pending',
  answer: null,
  createdAt: '2026-12-21 08:00:00',
};

describe('buildBotResultView', () => {
  it('bot_ask / bot_reply 生成请求行卡并带状态徽章与提示', () => {
    const askView = buildBotResultView('bot_ask', {
      ok: true,
      duplicate: true,
      request: REQUEST,
    });
    expect(askView?.note).toContain('重复请求');
    const row = askView?.groups?.[0]?.rows[0];
    expect(row?.title).toBe('检查构建');
    expect(row?.badges?.map((badge) => badge.label)).toEqual(['提问', '待处理']);
    expect(row?.meta).toEqual(['来自 甲助手', '→ 乙助手', '链深 2']);
    expect(askView?.footnote).toBe('请求 ID：req-1');

    const replyView = buildBotResultView('bot_reply', {
      ok: true,
      alreadyAnswered: true,
      request: { ...REQUEST, status: 'answered', answer: '已修复' },
    });
    expect(replyView?.note).toContain('此前已回复');
    expect(replyView?.groups?.[0]?.rows[0]?.description).toBe('回复：已修复');
  });

  it('bot_inbox 生成列表；失败或非法输出返回 null', () => {
    const inbox = buildBotResultView('bot_inbox', { ok: true, requests: [REQUEST] });
    expect(inbox?.note).toBe('共 1 条收件请求');
    expect(inbox?.groups?.[0]?.count).toBe(1);
    expect(inbox?.groups?.[0]?.rows[0]?.title).toBe('检查构建');

    expect(buildBotResultView('bot_ask', { ok: false, error: 'boom' })).toBeNull();
    expect(buildBotResultView('bot_ask', { ok: true })).toBeNull();
    expect(buildBotResultView('bot_inbox', { ok: true, requests: 'bad' })).toBeNull();
    expect(buildBotResultView('unknown', { ok: true })).toBeNull();
  });
});
