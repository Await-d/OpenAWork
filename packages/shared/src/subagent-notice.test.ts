import { describe, expect, it } from 'vitest';
import type { Message } from '@openAwork/shared';
import {
  parseSubagentNotice,
  parseSyntheticNotice,
  stripSubagentTruncationMarker,
} from './subagent-notice.js';

function buildMessage(overrides: Partial<Message>): Message {
  return {
    id: 'msg-1',
    role: 'synthetic',
    content: [{ type: 'text', text: '子代理已完成 · 审计会话唤醒原语' }],
    createdAt: 1,
    description: '审计会话唤醒原语',
    metadata: {
      source: 'subagent',
      childID: 'child-1',
      agent: 'explore',
      state: 'done',
    },
    ...overrides,
  };
}

describe('parseSubagentNotice', () => {
  it('解析出完整的通知契约', () => {
    const notice = parseSubagentNotice(buildMessage({}));

    expect(notice).toMatchObject({
      id: 'msg-1',
      agent: 'explore',
      state: 'done',
      description: '审计会话唤醒原语',
      targetSessionId: 'child-1',
    });
    expect(notice?.text).toBe('子代理已完成 · 审计会话唤醒原语');
  });

  it('非 synthetic 角色一律返回 null', () => {
    for (const role of ['user', 'assistant', 'tool', 'system'] as const) {
      expect(parseSubagentNotice(buildMessage({ role }))).toBeNull();
    }
  });

  it('synthetic 但 metadata.source 不是 subagent 时返回 null', () => {
    expect(
      parseSubagentNotice(buildMessage({ metadata: { source: 'shell', state: 'done' } })),
    ).toBeNull();
    expect(parseSubagentNotice(buildMessage({ metadata: undefined }))).toBeNull();
    expect(parseSubagentNotice(buildMessage({ metadata: { childID: 'x' } }))).toBeNull();
  });

  it('state 缺失时回落 done，未知 state 也回落 done', () => {
    expect(
      parseSubagentNotice(buildMessage({ metadata: { source: 'subagent', childID: 'c' } }))?.state,
    ).toBe('done');
    expect(
      parseSubagentNotice(
        buildMessage({ metadata: { source: 'subagent', state: 'weird', childID: 'c' } }),
      )?.state,
    ).toBe('done');
  });

  it('failed / cancelled 正确映射', () => {
    expect(
      parseSubagentNotice(buildMessage({ metadata: { source: 'subagent', state: 'failed' } }))
        ?.state,
    ).toBe('failed');
    expect(
      parseSubagentNotice(buildMessage({ metadata: { source: 'subagent', state: 'cancelled' } }))
        ?.state,
    ).toBe('cancelled');
  });

  it('description 为空且非 failed 时不成形（对齐上游 isNotice）', () => {
    expect(parseSubagentNotice(buildMessage({ description: '' }))).toBeNull();
    expect(parseSubagentNotice(buildMessage({ description: '   ' }))).toBeNull();
  });

  it('failed 即使 description 为空也强制可见（对齐上游 timelineNoticeRequired）', () => {
    const notice = parseSubagentNotice(
      buildMessage({
        description: '',
        metadata: { source: 'subagent', state: 'failed', childID: 'child-9' },
      }),
    );

    expect(notice).not.toBeNull();
    expect(notice?.state).toBe('failed');
    expect(notice?.description).toBe('');
    expect(notice?.targetSessionId).toBe('child-9');
  });

  it('agent 与 childID 缺失时回退为中性占位且不可跳转', () => {
    const notice = parseSubagentNotice(
      buildMessage({ metadata: { source: 'subagent', state: 'done' } }),
    );

    expect(notice?.agent).toBe('子代理');
    expect(notice?.targetSessionId).toBeUndefined();
  });

  it('拼接多个 text part 作为正文，并忽略非 text part', () => {
    const notice = parseSubagentNotice(
      buildMessage({
        content: [
          { type: 'text', text: '第一段' },
          { type: 'input_image', artifactId: 'a-1' },
          { type: 'text', text: '第二段' },
        ],
      }),
    );

    expect(notice?.text).toBe('第一段\n第二段');
  });

  it('剥离 <subagent> 包裹，客户端拿到纯正文', () => {
    const notice = parseSubagentNotice(
      buildMessage({
        content: [
          {
            type: 'text',
            text: [
              '<subagent sessionID="child-1" state="done" description="审计会话唤醒原语">',
              '子代理已完成 · 审计会话唤醒原语',
              '</subagent>',
            ].join('\n'),
          },
        ],
      }),
    );

    expect(notice?.text).toBe('子代理已完成 · 审计会话唤醒原语');
  });

  it('无包裹时正文保持原样（兼容存量消息）', () => {
    const notice = parseSubagentNotice(buildMessage({}));
    expect(notice?.text).toBe('子代理已完成 · 审计会话唤醒原语');
  });
});

describe('parseSyntheticNotice · 定时任务结果投递', () => {
  function cronMessage(): Message {
    return buildMessage({
      id: 'cron-msg-1',
      content: [
        {
          type: 'text',
          text: ['<cron sessionID="exec-1" job="每日新闻">', '今天有三条要闻。', '</cron>'].join(
            '\n',
          ),
        },
      ],
      description: '定时任务',
      metadata: {
        source: 'cron',
        childID: 'exec-1',
        agent: '每日新闻',
        state: 'done',
      },
    });
  }

  it('识别 source cron，并汇出 source / targetSessionId', () => {
    const notice = parseSyntheticNotice(cronMessage());
    expect(notice).toMatchObject({
      source: 'cron',
      agent: '每日新闻',
      state: 'done',
      description: '定时任务',
      targetSessionId: 'exec-1',
    });
  });

  it('剥离 <cron> 包裹（否则原始标签会漏到正文里）', () => {
    // 回归：`stripSubagentNoticeWrapper` 最初只匹配 `<subagent>`，
    // cron 正文会带着 `<cron sessionID=…>` 原样显示给用户。
    expect(parseSyntheticNotice(cronMessage())?.text).toBe('今天有三条要闻。');
  });

  it('旧的 parseSubagentNotice 会丢弃 cron 通知（故调用方须用新函数）', () => {
    expect(parseSubagentNotice(cronMessage())).toBeNull();
  });
});

describe('网关截断标记', () => {
  const MARKER = '[子代理完成通知过长，已截断 — 完整内容见子会话 sessionID: child-1]';

  it('剥离正文末尾的标记，并汇出子会话 id', () => {
    const result = stripSubagentTruncationMarker(`正文前段\n\n${MARKER}`);

    expect(result.text).toBe('正文前段');
    expect(result.truncation).toEqual({ sessionId: 'child-1' });
  });

  it('没有标记时原样返回，不产生 truncated', () => {
    const result = stripSubagentTruncationMarker('普通正文');

    expect(result.text).toBe('普通正文');
    expect(result.truncation).toBeUndefined();
  });

  it('正文中段出现同款字样不误剥（只认末尾）', () => {
    const text = `${MARKER}\n\n后面还有正文`;
    const result = stripSubagentTruncationMarker(text);

    expect(result.text).toBe(text);
    expect(result.truncation).toBeUndefined();
  });

  it('真实网关形态（<subagent> 外壳内）解析后正文不含标记、truncated 可跳转', () => {
    const notice = parseSyntheticNotice(
      buildMessage({
        content: [
          {
            type: 'text',
            text: [
              '<subagent sessionID="child-1" state="completed" description="审计会话唤醒原语">',
              `正文前段\n\n${MARKER}`,
              '</subagent>',
            ].join('\n'),
          },
        ],
      }),
    );

    expect(notice?.text).toBe('正文前段');
    expect(notice?.text).not.toContain('已截断');
    expect(notice?.truncated).toEqual({ sessionId: 'child-1' });
    expect(notice?.targetSessionId).toBe('child-1');
  });

  it('未截断的通知不带 truncated（UI 不渲染提示条）', () => {
    expect(parseSyntheticNotice(buildMessage({}))?.truncated).toBeUndefined();
  });
});
