import { describe, expect, it } from 'vitest';
import { estimateTokenCount } from './message-coercion.js';
import { estimateContextMessageTokens } from './compaction.js';
import { normalizeChatMessages } from './normalize-chat-messages.js';

const FILE_META = {
  path: '.openAwork/user-input/user-input-0123456789abcdef.md',
  chars: 12000,
  bytes: 14000,
  lines: 320,
  sha256: '0123456789abcdef'.repeat(4),
  preview: '需求总览：帮我分析这份日志',
  outline: ['# 需求总览', '## 第 1 节'],
};

const LONG_TEXT = '用户原始长文本，'.repeat(2000);

describe('用户长输入文件索引 · 客户端', () => {
  it('normalizeChatMessages 从 text part 的 metadata 提取 userInputFile，正文仍是原文', () => {
    const [message] = normalizeChatMessages([
      {
        id: 'm-user-long',
        role: 'user',
        content: [
          {
            type: 'text',
            text: LONG_TEXT,
            metadata: { userInputFile: FILE_META },
          },
        ],
      },
    ]);

    expect(message?.userInputFile).toEqual(FILE_META);
    expect(message?.content).toBe(LONG_TEXT);
  });

  it('元数据缺失 / 损坏时不影响普通消息', () => {
    const [plain] = normalizeChatMessages([
      { id: 'm-plain', role: 'user', content: [{ type: 'text', text: '你好' }] },
    ]);
    expect(plain?.userInputFile).toBeUndefined();

    const [broken] = normalizeChatMessages([
      {
        id: 'm-broken',
        role: 'user',
        content: [{ type: 'text', text: '你好', metadata: { userInputFile: { path: '' } } }],
      },
    ]);
    expect(broken?.userInputFile).toBeUndefined();
  });

  it('上下文用量按索引文本估算，而不是按原文长度', () => {
    const [message] = normalizeChatMessages([
      {
        id: 'm-user-long',
        role: 'user',
        content: [{ type: 'text', text: LONG_TEXT, metadata: { userInputFile: FILE_META } }],
      },
    ]);
    if (!message) throw new Error('missing message');

    const estimated = estimateContextMessageTokens(message);
    const rawEstimate = estimateTokenCount(LONG_TEXT);
    expect(estimated).toBeLessThan(1000);
    expect(estimated * 5).toBeLessThan(rawEstimate);
  });
});
