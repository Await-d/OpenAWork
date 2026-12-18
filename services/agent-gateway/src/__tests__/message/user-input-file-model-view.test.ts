import { describe, expect, it } from 'vitest';
import { toModelMessages } from '../../message/message-to-model-messages.js';
import {
  buildUserInputFileIndexText,
  USER_INPUT_FILE_METADATA_KEY,
  type UserInputFileMeta,
} from '../../message/user-input-file-reference.js';
import type { MessageID, MessageWithParts, PartID } from '../../message/message-v2-schema.js';

function asMessageId(value: string): MessageID {
  return value as MessageID;
}

function asPartId(value: string): PartID {
  return value as PartID;
}

function userMessage(text: string, metadata?: Record<string, unknown>): MessageWithParts {
  const messageID = asMessageId('message-user-1');
  return {
    info: {
      id: messageID,
      sessionID: 'session-1',
      role: 'user',
      time: { created: 1 },
    },
    parts: [
      {
        id: asPartId('part-user-1'),
        sessionID: 'session-1',
        messageID,
        type: 'text',
        text,
        ...(metadata ? { metadata } : {}),
      },
    ],
  };
}

const FILE_META: UserInputFileMeta = {
  path: '.openAwork/user-input/user-input-0123456789abcdef.md',
  chars: 12000,
  bytes: 14000,
  lines: 320,
  sha256: '0123456789abcdef'.repeat(4),
  preview: '需求总览：帮我分析这份日志',
  outline: ['# 需求总览', '## 第 1 节'],
};

const LONG_TEXT = '用户原始长文本，'.repeat(2000);

describe('用户长输入文件索引 · 模型视图', () => {
  it('带 userInputFile 元数据时，模型只看到文件索引而不是原文', () => {
    const messages = toModelMessages([
      userMessage(LONG_TEXT, { [USER_INPUT_FILE_METADATA_KEY]: FILE_META }),
    ]);

    expect(messages).toHaveLength(1);
    const [first] = messages;
    expect(first?.role).toBe('user');
    if (first?.role !== 'user') return;
    expect(first.content).toBe(buildUserInputFileIndexText(FILE_META));
    expect(first.content).toContain(FILE_META.path);
    expect(first.content).not.toContain('用户原始长文本');
  });

  it('没有元数据时保持原文不变', () => {
    const messages = toModelMessages([userMessage(LONG_TEXT)]);
    const [first] = messages;
    expect(first?.role).toBe('user');
    if (first?.role !== 'user') return;
    expect(first.content).toBe(LONG_TEXT);
  });

  it('元数据损坏时降级回原文，绝不把用户输入渲染成空白', () => {
    const messages = toModelMessages([
      userMessage(LONG_TEXT, { [USER_INPUT_FILE_METADATA_KEY]: { path: '', chars: 1 } }),
    ]);
    const [first] = messages;
    expect(first?.role).toBe('user');
    if (first?.role !== 'user') return;
    expect(first.content).toBe(LONG_TEXT);
  });

  it('索引文本逐字节稳定（同一份元数据渲染结果完全相同）', () => {
    const once = toModelMessages([
      userMessage(LONG_TEXT, { [USER_INPUT_FILE_METADATA_KEY]: FILE_META }),
    ]);
    const twice = toModelMessages([
      userMessage(LONG_TEXT, { [USER_INPUT_FILE_METADATA_KEY]: FILE_META }),
    ]);
    expect(JSON.stringify(once)).toBe(JSON.stringify(twice));
  });
});
