import type { UnifiedMessage } from './message-to-model-messages.js';

// Both envelopes are written by the gateway: `formatSubagentNoticeText`
// (task/task-job-delivery.ts) and `buildCronNoticeText` (cron/delivery.ts).
// They share `syntheticKind: 'subagent-notice'`, so matching only `<subagent>`
// would leave cron results free to overflow the window.
const NOTICE_ENVELOPE = /^(<(subagent|cron)\b[^>\r\n]*>)\n/u;
const OMITTED_NOTICE_BODY =
  'Summary omitted for context budget. Read the full result with session_read.';

function estimateNoticeTokens(content: string): number {
  // Leave room for the native message wrapper, JSON escapes and dense CJK text.
  return Math.ceil((Buffer.byteLength(JSON.stringify(content), 'utf8') + 64) / 2);
}

/** Keep the envelope's own attributes (state / job / description) so the task stays identifiable. */
function buildOmittedNotice(openTag: string, tag: string): string {
  return `${openTag}\n${OMITTED_NOTICE_BODY}\n</${tag}>`;
}

export function boundSubagentNotices(
  messages: UnifiedMessage[],
  resolveBudget: (ordinaryMessages: UnifiedMessage[]) => number,
): UnifiedMessage[] {
  const notices = messages.flatMap((message, index) => {
    if (message.role !== 'synthetic' || message.syntheticKind !== 'subagent-notice') return [];
    const envelope = NOTICE_ENVELOPE.exec(message.content);
    const openTag = envelope?.[1];
    const tag = envelope?.[2];
    if (!openTag || !tag || !message.content.endsWith(`\n</${tag}>`)) return [];
    return [{ index, message, openTag, tag, cost: estimateNoticeTokens(message.content) }];
  });
  if (notices.length === 0) return messages;

  const noticeIndices = new Set(notices.map((notice) => notice.index));
  let remaining = resolveBudget(messages.filter((_, index) => !noticeIndices.has(index)));
  if (notices.reduce((sum, notice) => sum + notice.cost, 0) <= remaining) return messages;

  const selected = new Map<number, { message: UnifiedMessage; cost: number }>();
  const newestFirst = notices.reverse();
  // Preserve task identities before spending any budget on summary text.
  for (const { index, message, openTag, tag, cost: fullCost } of newestFirst) {
    const content = buildOmittedNotice(openTag, tag);
    const cost = estimateNoticeTokens(content);
    const reference =
      cost < fullCost ? { message: { ...message, content }, cost } : { message, cost: fullCost };
    if (reference.cost > remaining) continue;
    selected.set(index, reference);
    remaining -= reference.cost;
  }
  for (const { index, message, cost } of newestFirst) {
    const reference = selected.get(index);
    if (!reference || cost - reference.cost > remaining) continue;
    remaining -= cost - reference.cost;
    selected.set(index, { message, cost });
  }
  return messages.flatMap((message, index) => {
    if (!noticeIndices.has(index)) return [message];
    const replacement = selected.get(index);
    return replacement ? [replacement.message] : [];
  });
}
