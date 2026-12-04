import type { Message } from '@openAwork/shared';

const INTERNAL_CLIENT_REQUEST_ID_KEY = '__openAworkClientRequestId';

function isAssistantUiEventText(value: string): boolean {
  const normalized = value.trim();
  if (!normalized.startsWith('{') || !normalized.endsWith('}')) {
    return false;
  }

  try {
    const parsed = JSON.parse(normalized) as { source?: unknown; type?: unknown };
    return parsed.type === 'assistant_event' && parsed.source === 'openawork_internal';
  } catch {
    return false;
  }
}

function extractMessageText(message: Message): string {
  return message.content
    .filter(
      (content): content is Extract<Message['content'][number], { type: 'text' }> =>
        content.type === 'text',
    )
    .map((content) => content.text)
    .join('\n')
    .trim();
}

function isIgnorableAssistantUiEventMessage(message: Message): boolean {
  if (message.role !== 'assistant' || message.content.length === 0) {
    return false;
  }

  let hasUiEvent = false;
  const onlyUiEventsOrWhitespace = message.content.every((content) => {
    if (content.type !== 'text') {
      return false;
    }

    const text = content.text.trim();
    if (text.length === 0) return true;
    if (!isAssistantUiEventTextForMessage(text, message)) return false;
    hasUiEvent = true;
    return true;
  });
  return onlyUiEventsOrWhitespace && hasUiEvent;
}

function isAssistantUiEventTextForMessage(value: string, message: Message): boolean {
  if (isAssistantUiEventText(value)) {
    return true;
  }

  const clientRequestId = (message as Message & { [INTERNAL_CLIENT_REQUEST_ID_KEY]?: unknown })[
    INTERNAL_CLIENT_REQUEST_ID_KEY
  ];
  if (typeof clientRequestId !== 'string') {
    return false;
  }

  if (
    !clientRequestId.startsWith('assistant_event:') &&
    !clientRequestId.startsWith('task-reminder:')
  ) {
    return false;
  }

  const normalized = value.trim();
  if (!normalized.startsWith('{') || !normalized.endsWith('}')) {
    return false;
  }

  try {
    const parsed = JSON.parse(normalized) as { type?: unknown };
    return parsed.type === 'assistant_event';
  } catch {
    return false;
  }
}

function normalizeExtractedChildSummary(value: string): string {
  return value.replace(/^\[(?:错误|Error):\s*[^\]]+\]\s*/iu, '').trim();
}

/**
 * 调用方传入本轮请求的消息。先选中最后一条已完成的真实 assistant 消息，
 * 再提取正文。该条没有正文时，结果为空。
 */
const RECENT_MESSAGE_SCAN_LIMIT = 20;

export function extractLatestChildSessionSummary(messages: Message[]): string {
  const recent = messages.slice(-RECENT_MESSAGE_SCAN_LIMIT);
  for (let index = recent.length - 1; index >= 0; index -= 1) {
    const message = recent[index];
    if (!message || message.role !== 'assistant') {
      continue;
    }

    if (isIgnorableAssistantUiEventMessage(message)) {
      continue;
    }

    return normalizeExtractedChildSummary(extractMessageText(message));
  }

  return '';
}
