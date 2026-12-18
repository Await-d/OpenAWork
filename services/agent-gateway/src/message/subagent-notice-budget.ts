import { createHash } from 'node:crypto';
import { isTaskToolName } from '../task/task-tools.js';
import type {
  SyntheticMessageUnified,
  ToolResultMessage,
  UnifiedMessage,
} from './message-to-model-messages.js';
import { buildToolOutputReferenceIdentity } from './tool-output-reference.js';

const TASK_RESULT_HEADER =
  /^task_id: ([^\n]+)（如需继续本任务可用来 resume）\n\n(<subagent sessionID="([^"\n]+)" state="(completed|error|cancelled)">)\n/u;

function readTaskCompletion(message: ToolResultMessage) {
  if (!message.toolName || !isTaskToolName(message.toolName)) return undefined;
  let output: { sessionId?: unknown; message?: unknown; result?: unknown; errorMessage?: unknown };
  try {
    output = JSON.parse(message.content);
  } catch {
    return undefined;
  }
  if (!output || typeof output.message !== 'string') return undefined;
  const header = TASK_RESULT_HEADER.exec(output.message);
  const closing = '\n</subagent>';
  if (
    !header ||
    header[1] !== header[3] ||
    header[3] !== output.sessionId ||
    !output.message.endsWith(closing)
  ) {
    return undefined;
  }
  const body = output.message.slice(header[0].length, -closing.length);
  return { output, header: header[0], closing, childId: header[3], state: header[4], body };
}

function deduplicateTaskResult(
  message: ToolResultMessage,
  { output, body }: NonNullable<ReturnType<typeof readTaskCompletion>>,
): ToolResultMessage {
  const deduplicated = { ...output };
  if (typeof output.result === 'string' && output.result.trim() === body)
    delete deduplicated.result;
  if (typeof output.errorMessage === 'string' && output.errorMessage.trim() === body) {
    delete deduplicated.errorMessage;
  }
  if (deduplicated.result === output.result && deduplicated.errorMessage === output.errorMessage)
    return message;
  return { ...message, content: JSON.stringify(deduplicated) };
}

// Both envelopes are written by the gateway: `formatSubagentNoticeText`
// (task/task-job-delivery.ts) and `buildCronNoticeText` (cron/delivery.ts).
// They share `syntheticKind: 'subagent-notice'`, so matching only `<subagent>`
// would leave cron results free to overflow the window.
const NOTICE_ENVELOPE = /^(<(subagent|cron)\b(?:"[^"\r\n]*"|[^">\r\n])*>)\n/u;
const SUBAGENT_NOTICE_ATTRIBUTES =
  /^<subagent sessionID="([^"\r\n]+)" state="(completed|error|cancelled)"(?: description="[^"\r\n]*")?>$/u;
const OMITTED_NOTICE_BODY =
  'Summary omitted for context budget. Read the full result with session_read.';

function estimateNoticeTokens(content: string): number {
  // Leave room for the native message wrapper, JSON escapes and dense CJK text.
  return Math.ceil((Buffer.byteLength(JSON.stringify(content), 'utf8') + 64) / 2);
}

/** Keep the envelope's own attributes (state / job / description) so the task stays identifiable. */
function buildOmittedNotice(
  message: SyntheticMessageUnified,
  openTag: string,
  tag: string,
): string {
  const location = message.noticeLocation;
  const body =
    tag === 'subagent' && location
      ? `Summary omitted for context budget. Read the exact notice with session_read(${JSON.stringify(
          {
            session_id: location.sessionId,
            message_id: location.messageId,
            full: true,
          },
        )}).`
      : OMITTED_NOTICE_BODY;
  return `${openTag}\n${body}\n</${tag}>`;
}

// Only record budget decisions, never the body. Reapply them by identity, not by
// array position: a notice can disappear and one DB turn can emit many messages.
export type NoticeBudgetDecisions = Map<string, 'reference' | 'drop'>;

export function boundSubagentNotices(
  messages: UnifiedMessage[],
  resolveBudget: (baseline: UnifiedMessage[], hasOrdinaryToolOutputs: boolean) => number,
  estimateToolOutputTokens?: (content: string) => number,
  projection?:
    { record: NoticeBudgetDecisions } | { replay: ReadonlyMap<string, 'reference' | 'drop'> },
): UnifiedMessage[] {
  let hasOrdinaryToolOutputs = false;
  const terminalByCall = new Map<string, NonNullable<ReturnType<typeof readTaskCompletion>>>();
  const toolCompletions = new Map<
    number,
    { full: ToolResultMessage; reference: ToolResultMessage; cost: number }
  >();
  const notices: Array<{
    index: number;
    message: SyntheticMessageUnified;
    openTag: string;
    tag: string;
    cost: number;
  }> = [];
  const deduplicated = messages.map((message, index) => {
    if (message.role === 'tool') {
      const completion = readTaskCompletion(message);
      if (!completion) {
        if (estimateToolOutputTokens && message.content.length >= 500) {
          const args = JSON.stringify(buildToolOutputReferenceIdentity(message.toolCallId));
          const content = `Tool output omitted for context budget. Read it with read_tool_output(${args}).`;
          const cost =
            estimateToolOutputTokens(message.content) - estimateToolOutputTokens(content) + 1;
          if (cost > 1) {
            hasOrdinaryToolOutputs = true;
            toolCompletions.set(index, { full: message, reference: { ...message, content }, cost });
          }
        }
        return message;
      }
      terminalByCall.set(message.toolCallId, completion);
      const full = deduplicateTaskResult(message, completion);
      const { output, header, closing } = completion;
      const args = JSON.stringify(buildToolOutputReferenceIdentity(message.toolCallId));
      const compacted = {
        ...output,
        message: `${header}Summary omitted for context budget. Read the exact output with read_tool_output(${args}).${closing}`,
      };
      delete compacted.result;
      delete compacted.errorMessage;
      const content = JSON.stringify(compacted);
      const cost = estimateNoticeTokens(full.content) - estimateNoticeTokens(content);
      if (cost > 0) toolCompletions.set(index, { full, reference: { ...message, content }, cost });
      return full;
    }
    if (message.role !== 'synthetic' || message.syntheticKind !== 'subagent-notice') return message;
    const envelope = NOTICE_ENVELOPE.exec(message.content);
    const openTag = envelope?.[1];
    const tag = envelope?.[2];
    const closing = `\n</${tag}>`;
    if (!envelope || !openTag || !tag || !message.content.endsWith(closing)) return message;
    // The notice can refer to a result already present earlier in this request.
    const completion = message.sourceToolCallId && terminalByCall.get(message.sourceToolCallId);
    const attributes = SUBAGENT_NOTICE_ATTRIBUTES.exec(openTag);
    if (
      completion &&
      attributes &&
      completion.childId === attributes[1] &&
      completion.state === attributes[2] &&
      completion.body === message.content.slice(envelope[0].length, -closing.length)
    ) {
      message = {
        ...message,
        content: `${openTag}\nSee the result of the associated subagent tool call.\n</${tag}>`,
      };
    }
    notices.push({ index, message, openTag, tag, cost: estimateNoticeTokens(message.content) });
    return message;
  });
  if (deduplicated.some((message, index) => message !== messages[index])) messages = deduplicated;
  if (notices.length === 0 && toolCompletions.size === 0) return messages;

  // Cron and legacy notices have no location. Distinguish repeated identical
  // notices, because the budget retains the newest occurrences first.
  const noticeKeys = new Map<number, string>();
  if (projection) {
    const occurrences = new Map<string, number>();
    for (const { index, message } of notices) {
      if (message.noticeLocation) {
        noticeKeys.set(index, `notice:${message.noticeLocation.messageId}`);
      } else {
        const digest = createHash('sha256').update(message.content).digest('hex');
        const occurrence = occurrences.get(digest) ?? 0;
        occurrences.set(digest, occurrence + 1);
        noticeKeys.set(index, `legacy:${digest}:${occurrence}`);
      }
    }
  }
  const budgetKey = (message: UnifiedMessage, index: number) =>
    message.role === 'tool' ? `tool:${message.toolCallId}` : noticeKeys.get(index);
  if (projection && 'replay' in projection) {
    const noticeByIndex = new Map(notices.map((notice) => [notice.index, notice]));
    return messages.flatMap((message, index) => {
      const key = budgetKey(message, index);
      const decision = key && projection.replay.get(key);
      if (!decision) return [message];
      const notice = noticeByIndex.get(index);
      if (notice) {
        if (decision === 'drop') return [];
        return [
          { ...message, content: buildOmittedNotice(notice.message, notice.openTag, notice.tag) },
        ];
      }
      return [toolCompletions.get(index)?.reference ?? message];
    });
  }
  const noticeIndices = new Set(notices.map((notice) => notice.index));
  // Tool results cannot be dropped. Count their references in the ordinary
  // request so there is always one result for every retained tool call.
  const baseline = messages.flatMap((message, index) =>
    noticeIndices.has(index) ? [] : [toolCompletions.get(index)?.reference ?? message],
  );
  let remaining = resolveBudget(baseline, hasOrdinaryToolOutputs);
  const totalCost =
    notices.reduce((sum, notice) => sum + notice.cost, 0) +
    [...toolCompletions.values()].reduce((sum, completion) => sum + completion.cost, 0);
  if (totalCost <= remaining) return messages;

  const selected = new Map<number, { message: UnifiedMessage; cost: number }>();
  const newestFirst = notices.reverse();
  // Preserve task identities before spending any budget on summary text.
  for (const { index, message, openTag, tag, cost: fullCost } of newestFirst) {
    const content = buildOmittedNotice(message, openTag, tag);
    const cost = estimateNoticeTokens(content);
    const reference =
      cost < fullCost ? { message: { ...message, content }, cost } : { message, cost: fullCost };
    if (reference.cost > remaining) continue;
    selected.set(index, reference);
    remaining -= reference.cost;
  }
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const completion = toolCompletions.get(index);
    if (!completion) continue;
    if (completion.cost <= remaining) {
      remaining -= completion.cost;
      selected.set(index, { message: completion.full, cost: completion.cost });
    } else {
      selected.set(index, { message: completion.reference, cost: 0 });
    }
  }
  for (const { index, message, cost } of newestFirst) {
    const reference = selected.get(index);
    if (!reference || cost - reference.cost > remaining) continue;
    remaining -= cost - reference.cost;
    selected.set(index, { message, cost });
  }
  return messages.flatMap((message, index) => {
    const replacement = selected.get(index);
    const drop = !replacement && noticeIndices.has(index);
    if (projection && (drop || (replacement && replacement.message !== message))) {
      const key = budgetKey(message, index);
      if (key) projection.record.set(key, drop ? 'drop' : 'reference');
    }
    return drop ? [] : [replacement?.message ?? message];
  });
}
