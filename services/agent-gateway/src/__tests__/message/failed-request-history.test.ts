import { describe, expect, it } from 'vitest';
import {
  readModelHistoryContext,
  toModelMessages,
} from '../../message/message-to-model-messages.js';
import type { MessageID, MessageWithParts, PartID } from '../../message/message-v2-schema.js';

function asMessageId(value: string): MessageID {
  return value as MessageID;
}

function asPartId(value: string): PartID {
  return value as PartID;
}

function userMessage(id: string, clientRequestId: string, text: string): MessageWithParts {
  const messageId = asMessageId(id);
  return {
    info: {
      id: messageId,
      sessionID: 'session-1',
      role: 'user',
      clientRequestId,
      time: { created: 1 },
    },
    parts: [
      {
        id: asPartId(`${id}-text`),
        sessionID: 'session-1',
        messageID: messageId,
        type: 'text',
        text,
      },
    ],
  };
}

function assistantMessage(input: {
  id: string;
  clientRequestId: string;
  status?: 'final' | 'error';
  text?: string;
  toolCall?: { callID: string; output: string };
}): MessageWithParts {
  const messageId = asMessageId(input.id);
  const parts: MessageWithParts['parts'] = [];
  if (input.text !== undefined) {
    parts.push({
      id: asPartId(`${input.id}-text`),
      sessionID: 'session-1',
      messageID: messageId,
      type: 'text',
      text: input.text,
    });
  }
  if (input.toolCall) {
    parts.push({
      id: asPartId(`${input.id}-tool`),
      sessionID: 'session-1',
      messageID: messageId,
      type: 'tool',
      tool: 'read',
      callID: input.toolCall.callID,
      state: {
        status: 'completed',
        input: { path: 'example.txt' },
        title: 'Read',
        metadata: {},
        output: input.toolCall.output,
        time: { start: 1, end: 2 },
      },
    });
  }
  return {
    info: {
      id: messageId,
      sessionID: 'session-1',
      role: 'assistant',
      clientRequestId: input.clientRequestId,
      status: input.status ?? 'final',
      time: { created: 1 },
      finish: 'stop',
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    parts,
  };
}

describe('failedRequestBaseIds 终轮判定', () => {
  it('error 消息之后同一请求仍有新中间轮时，不把整族中间轮从模型上下文剔除', () => {
    // 现场形态：请求运行中客户端上报 SSE_ERROR，落了一条 base 请求的 error 消息；
    // 同一请求随后继续跑出 assistant:2。若仍按「整请求失败」过滤，模型每轮只会
    // 看到用户消息并重复第一次 read 调用，直到无限循环。
    const history: MessageWithParts[] = [
      userMessage('u1', 'req-1', '请分析排障上下文'),
      assistantMessage({
        id: 'a1',
        clientRequestId: 'req-1:assistant:1',
        text: '先读文件',
        toolCall: { callID: 'call-1', output: 'file content' },
      }),
      assistantMessage({
        id: 'err1',
        clientRequestId: 'req-1',
        status: 'error',
        text: '[错误: SSE_ERROR] SSE 连接异常。',
      }),
      assistantMessage({
        id: 'a2',
        clientRequestId: 'req-1:assistant:2',
        text: '继续分析',
      }),
    ];

    const context = readModelHistoryContext(history);
    expect([...context.failedRequestBaseIds]).toEqual([]);

    const modelMessages = toModelMessages(history);
    expect(modelMessages).toEqual([
      { role: 'user', content: '请分析排障上下文' },
      {
        role: 'assistant',
        content: '先读文件',
        toolCalls: [{ id: 'call-1', name: 'read', arguments: '{"path":"example.txt"}' }],
      },
      { role: 'tool', toolCallId: 'call-1', toolName: 'read', content: 'file content' },
      { role: 'assistant', content: '继续分析' },
    ]);
  });

  it('终轮 error 时仍整请求跳过中间轮与工具结果（既有契约）', () => {
    const history: MessageWithParts[] = [
      userMessage('u1', 'req-1', '请分析排障上下文'),
      assistantMessage({
        id: 'a1',
        clientRequestId: 'req-1:assistant:1',
        text: '先读文件',
        toolCall: { callID: 'call-1', output: 'file content' },
      }),
      assistantMessage({
        id: 'err1',
        clientRequestId: 'req-1',
        status: 'error',
        text: '[错误: UPSTREAM_502] 上游失败',
      }),
    ];

    const context = readModelHistoryContext(history);
    expect([...context.failedRequestBaseIds]).toEqual(['req-1']);

    expect(toModelMessages(history)).toEqual([{ role: 'user', content: '请分析排障上下文' }]);
  });

  it('同一请求中间出现多条 error 消息时，只按最后一条 assistant 消息判定', () => {
    const history: MessageWithParts[] = [
      userMessage('u1', 'req-1', '请分析排障上下文'),
      assistantMessage({
        id: 'err1',
        clientRequestId: 'req-1',
        status: 'error',
        text: '[错误: SSE_ERROR] SSE 连接异常。',
      }),
      assistantMessage({
        id: 'a2',
        clientRequestId: 'req-1:assistant:2',
        text: '继续分析',
      }),
    ];

    const context = readModelHistoryContext(history);
    expect([...context.failedRequestBaseIds]).toEqual([]);
  });
});
