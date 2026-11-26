import { describe, expect, it } from 'vitest';
import { createAssistantTraceContent } from '@openAwork/shared';
import type { ChatMessage } from './message-model.js';
import { getCopyableMessageText } from './copyable-message-text.js';

/**
 * 复制到剪贴板的内容必须是**用户看到的正文**。
 *
 * 回归背景：消息行曾经直接复制 `message.content`，而 assistant 消息的
 * `content` 是 `{"type":"assistant_trace",...}` 内部序列化串，里面还含
 * 每个工具调用的完整入参与输出 —— 粘出来是一大坨协议数据。
 */

function assistantMessage(content: string, extra: Partial<ChatMessage> = {}): ChatMessage {
  return { id: 'msg-1', role: 'assistant', content, ...extra };
}

describe('getCopyableMessageText', () => {
  it('用户消息原样返回正文', () => {
    const message: ChatMessage = { id: 'msg-1', role: 'user', content: '帮我看看这个 bug' };
    expect(getCopyableMessageText(message)).toBe('帮我看看这个 bug');
  });

  it('纯文本助手回复返回正文', () => {
    expect(getCopyableMessageText(assistantMessage('这是一段纯文本回复'))).toBe(
      '这是一段纯文本回复',
    );
  });

  it('assistant_trace 序列化串被解析成正文，不透出内部协议结构', () => {
    const content = createAssistantTraceContent({
      text: '这里是模型说的话',
      toolCalls: [
        {
          kind: 'tool',
          toolCallId: 'call_1',
          toolName: 'bash',
          input: { command: 'ls -la' },
          output: { stdout: 'file.txt' },
        },
      ],
    });

    const copied = getCopyableMessageText(assistantMessage(content));

    expect(copied).toContain('这里是模型说的话');
    expect(copied).toContain('工具：bash');
    expect(copied).not.toContain('assistant_trace');
    expect(copied).not.toContain('"toolCallId"');
  });

  it('推理块以 _Thinking:_ 前缀保留，与历史行为一致', () => {
    const content = createAssistantTraceContent({
      text: '结论',
      toolCalls: [],
      reasoningBlocks: ['先想一下'],
    });

    const copied = getCopyableMessageText(assistantMessage(content));

    expect(copied).toContain('_Thinking:_');
    expect(copied).toContain('先想一下');
    expect(copied).toContain('结论');
  });

  it('状态卡片只复制可读文案，不复制 JSON', () => {
    const message = assistantMessage(
      JSON.stringify({ type: 'status', payload: { title: '已停止', message: '用户手动停止' } }),
    );

    expect(getCopyableMessageText(message)).toBe('已停止\n用户手动停止');
  });
});
