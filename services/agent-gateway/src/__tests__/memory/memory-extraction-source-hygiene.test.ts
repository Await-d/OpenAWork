/**
 * 记忆抽取输入卫生回归。
 *
 * 背景：网关把能力说明 / 关键词提醒 / companion 提示 / **记忆注入块**写成 user 消息的
 * `synthetic: true` text part。这些内容一旦进入抽取输入，抽取器就会从系统提示和已注入的
 * 旧记忆里再抽一遍——`<user-memory>` 里的条目被当成用户新说的话重新提议，形成
 * 「记忆 → 注入 → 再抽取 → 新提议」的自我复制闭环，每轮都产出同一条待确认。
 */
import { describe, expect, it } from 'vitest';
import type { Message } from '@openAwork/shared';
import { buildMemoryExtractionTextFromMessages } from '../../memory/memory-runtime.js';

function userMessage(content: Message['content']): Message {
  return { id: 'm-user', role: 'user', content, createdAt: 1 };
}

describe('buildMemoryExtractionTextFromMessages', () => {
  it('跳过 synthetic part（网关注入的上下文不是用户说的话）', () => {
    const text = buildMemoryExtractionTextFromMessages([
      userMessage([
        {
          type: 'text',
          synthetic: true,
          text: '<system-reminder>\nMANDATORY: ALWAYS include load_skills=[]\n</system-reminder>',
        },
        { type: 'text', text: '以后都用中文回复' },
      ]),
    ]);

    expect(text).toBe('以后都用中文回复');
    expect(text).not.toContain('ALWAYS');
  });

  it('剥离没有 synthetic 标记的历史注入块（system-reminder / user-memory）', () => {
    const text = buildMemoryExtractionTextFromMessages([
      userMessage([
        {
          type: 'text',
          text: [
            '<system-reminder>',
            '<user-memory>',
            '- [instruction] user_instruction: 在每条回复中都使用。',
            '</user-memory>',
            '</system-reminder>',
            '',
            '以后统一用 vim',
          ].join('\n'),
        },
      ]),
    ]);

    expect(text).toBe('以后统一用 vim');
    expect(text).not.toContain('在每条回复中都使用');
  });

  it('剥离单独的 user-memory-rules 块', () => {
    const text = buildMemoryExtractionTextFromMessages([
      userMessage([
        {
          type: 'text',
          text: [
            '<user-memory-rules>',
            '- 提交规范: 一律用 conventional commits',
            '</user-memory-rules>',
            '',
            '以后每次提交都要带 scope',
          ].join('\n'),
        },
      ]),
    ]);

    expect(text).toBe('以后每次提交都要带 scope');
    expect(text).not.toContain('conventional commits');
  });

  it('只抽取 user 消息，assistant / tool 文本不参与', () => {
    const text = buildMemoryExtractionTextFromMessages([
      {
        id: 'm-assistant',
        role: 'assistant',
        content: [{ type: 'text', text: '以后都用 vim' }],
        createdAt: 2,
      },
      userMessage([{ type: 'text', text: '你好' }]),
    ]);

    expect(text).toBe('你好');
  });
});
