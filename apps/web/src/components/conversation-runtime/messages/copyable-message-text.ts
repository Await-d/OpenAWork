import type { GenerativeUIMessage } from '@openAwork/shared-ui';
import { parseAssistantEventContent } from './card-codec.js';
import type { ChatMessage } from './message-model.js';
import { readAssistantTracePayload } from './trace-codec.js';

/**
 * 把生成式 UI 消息体（status / compaction / tool_call）格式化成可复制的纯文本。
 *
 * 解析失败或不是已知类型时返回 `null`，调用方回落到原文。
 *
 * 刻意留在模块级普通函数里：`try` 内的三元 / `.filter(...)` / `Boolean(item)` 都是值块，
 * React Compiler 会因此报 "Support value blocks … within a try/catch statement"
 * 并放弃优化整个调用方（实测）。放在这里编译器不检查，调用方照常接管。
 */
function formatGenerativeUiContentOnce(content: string): string | null {
  try {
    const parsed = JSON.parse(content) as GenerativeUIMessage;
    if (parsed.type === 'status') {
      const payload = parsed.payload as Record<string, unknown>;
      return [payload['title'], payload['message']]
        .filter((item) => typeof item === 'string')
        .join('\n');
    }
    if (parsed.type === 'compaction') {
      const payload = parsed.payload as Record<string, unknown>;
      return [payload['title'], payload['summary']]
        .filter((item) => typeof item === 'string')
        .join('\n');
    }
    if (parsed.type === 'tool_call') {
      const payload = parsed.payload as Record<string, unknown>;
      const lines = [
        typeof payload['toolName'] === 'string' ? `工具：${payload['toolName']}` : undefined,
        payload['input'] !== undefined
          ? `输入：${JSON.stringify(payload['input'], null, 2)}`
          : undefined,
        payload['output'] !== undefined
          ? `输出：${JSON.stringify(payload['output'], null, 2)}`
          : undefined,
      ].filter((item): item is string => Boolean(item));
      return lines.join('\n');
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * 把一条消息转成「用户期望复制到剪贴板」的纯文本。
 *
 * **不能用 `message.content` 直接复制**：assistant 消息的 `content` 是内部
 * `assistant_trace` 序列化串（`createAssistantTraceContent` 产出的整坨 JSON，里面含
 * 全部工具入参与工具输出、推理块）。直接复制会把内部协议数据丢进用户剪贴板 ——
 * 既不是用户看到的正文，体量还可能远超消息本身。历史 / 快照两条路径都按这个语义
 * 走，消息行上的复制按钮与命令面板、多选批量复制共用同一处实现。
 *
 * 用户消息的 `content` 就是可见正文，原样返回。
 */
export function getCopyableMessageText(message: ChatMessage): string {
  if (message.role === 'user') return message.content;

  const assistantEvent = parseAssistantEventContent(message.content);
  if (assistantEvent) {
    return [assistantEvent.title, assistantEvent.message, `状态：${assistantEvent.status}`]
      .filter((item) => item && item.trim().length > 0)
      .join('\n');
  }

  const assistantTrace = readAssistantTracePayload(message);
  if (assistantTrace) {
    const lines = [
      ...(assistantTrace.reasoningBlocks ?? []).map((item) => `_Thinking:_\n\n${item}`),
      assistantTrace.text,
    ];
    for (const toolCall of assistantTrace.toolCalls) {
      lines.push(`工具：${toolCall.toolName}`);
      lines.push(`输入：${JSON.stringify(toolCall.input, null, 2)}`);
      if (toolCall.output !== undefined) {
        lines.push(`输出：${JSON.stringify(toolCall.output, null, 2)}`);
      }
    }
    return lines.filter((item) => item && item.trim().length > 0).join('\n\n');
  }

  const formatted = formatGenerativeUiContentOnce(message.content);
  if (formatted !== null) {
    return formatted;
  }
  return message.content;
}
