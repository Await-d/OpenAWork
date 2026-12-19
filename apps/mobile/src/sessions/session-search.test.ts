import { describe, expect, it } from 'vitest';
import { mapSessionSearchResults } from './session-search';

describe('mapSessionSearchResults', () => {
  it('保留有效命中并补齐缺失标题与摘要', () => {
    expect(
      mapSessionSearchResults([
        {
          createdAtMs: 1,
          messageId: 'm1',
          role: 'user',
          sessionId: 's1',
          snippet: '  登录重试  ',
          title: '  修复登录  ',
          updatedAt: '2026-12-19T00:00:00Z',
        },
        {
          createdAtMs: 2,
          messageId: 'm2',
          role: 'assistant',
          sessionId: 's2',
          snippet: '   ',
          title: '',
          updatedAt: '2026-12-19T00:00:00Z',
        },
      ]),
    ).toEqual([
      {
        id: 's1:m1',
        messageId: 'm1',
        role: 'user',
        sessionId: 's1',
        snippet: '登录重试',
        title: '修复登录',
        updatedAt: '2026-12-19T00:00:00Z',
      },
      {
        id: 's2:m2',
        messageId: 'm2',
        role: 'assistant',
        sessionId: 's2',
        snippet: '匹配到会话消息',
        title: '未命名会话',
        updatedAt: '2026-12-19T00:00:00Z',
      },
    ]);
  });

  it('丢弃无 sessionId 的条目，并按会话+消息去重', () => {
    const base = {
      createdAtMs: 1,
      messageId: 'same',
      role: 'user',
      snippet: '命中',
      title: '会话',
      updatedAt: 'now',
    };
    const results = mapSessionSearchResults([
      { ...base, sessionId: 's1' },
      { ...base, sessionId: 's1' },
      { ...base, sessionId: '   ' },
      { ...base, messageId: '', sessionId: 's2', snippet: '不同' },
    ]);
    expect(results.map((item) => item.id)).toEqual(['s1:same', 's2:不同']);
  });

  it('空响应返回空数组', () => {
    expect(mapSessionSearchResults(null)).toEqual([]);
    expect(mapSessionSearchResults(undefined)).toEqual([]);
  });
});
