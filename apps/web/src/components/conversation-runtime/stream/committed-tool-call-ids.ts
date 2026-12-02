import type { ChatMessage } from '../messages/support.js';
import { readAssistantTracePayload } from '../messages/support.js';

/** Collect tool call IDs already rendered in committed assistant messages. */
export function collectCommittedToolCallIds(messages: readonly ChatMessage[]): Set<string> {
  const toolCallIds = new Set<string>();

  for (const message of messages) {
    if (message.role !== 'assistant') continue;

    let foundInParts = false;
    for (const part of message.parts ?? []) {
      if (part.type !== 'tool' || !part.toolCallId) continue;
      toolCallIds.add(part.toolCallId);
      foundInParts = true;
    }
    if (foundInParts) continue;

    for (const toolCall of readAssistantTracePayload(message)?.toolCalls ?? []) {
      if (toolCall.toolCallId) toolCallIds.add(toolCall.toolCallId);
    }
  }

  return toolCallIds;
}
