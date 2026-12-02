import type { CompactionTokenEstimate, Message } from '@openAwork/shared';
import { sqliteRun, sqliteTransaction } from '../infra/db.js';
import { appendCompactionMarkerMessageV2 as appendCompactionMarkerMessage } from '../message/message-v2-adapter.js';
import { findToolPartByCallID, updatePart } from '../message/message-store-v2.js';
import type { ToolPart } from '../message/message-v2-schema.js';
import { mergeCompactionMetadata, readPersistedCompactionMemory } from './compaction-metadata.js';
import { isReactiveCompactSyntheticId } from './reactive-compact.js';
import {
  buildCompactionTokenEstimate,
  estimateCompactionHistoryTokens,
} from './compaction-token-estimate.js';
import { buildDurableCompactionSummary } from '../session/session-message-store.js';
import { stringifyToolResultOutput } from '../tools/tool-result-contract.js';

export type AutomaticProjectionKind = 'reactive' | 'tool_output';

export interface PersistCompactionProjectionInput {
  readonly clientRequestId: string;
  readonly kind: AutomaticProjectionKind;
  readonly metadataJson: string;
  readonly originalMessages: Message[];
  readonly projectedMessages: Message[];
  readonly round: number;
  readonly sessionId: string;
  readonly userId: string;
  readonly droppedMessages?: Message[];
  readonly truncatedCount?: number;
  /**
   * 额外写入会话 metadata 的键（与投影同一次 UPDATE 落库）。
   *
   * 目前唯一的消费方是终局兜底（`last-resort-compaction`）的「每请求一次」标记：
   * 它是**会话级**事实，必须与投影一起持久化，否则进程重启后同一个请求会在下一轮
   * 再吃掉一半历史。调用方只传自定义键，不得覆盖本函数自己维护的字段。
   */
  readonly extraMetadata?: Readonly<Record<string, unknown>>;
}

export interface PersistCompactionProjectionResult {
  readonly metadataJson: string;
  readonly summary: string;
  readonly historyTokenEstimate?: CompactionTokenEstimate;
  readonly signature?: string;
  readonly projectedMessages: Message[];
}

function assertNever(value: never): never {
  throw new Error(`Unexpected tool state: ${JSON.stringify(value)}`);
}

function projectToolPartOutput(part: ToolPart, output: string): ToolPart | null {
  switch (part.state.status) {
    case 'completed':
      return { ...part, state: { ...part.state, output } };
    case 'error':
      return { ...part, state: { ...part.state, error: output } };
    case 'pending':
    case 'running':
      return null;
    default:
      return assertNever(part.state);
  }
}

/**
 * 选出可以安全持久化的 tail 锚点。
 *
 * `reactiveCompactByTokenGap` 会在投影结果头部插入一条**只存在于内存**的合成
 * user 消息（`reactive-compact-marker-*`），它永远不落库。把这个 id 写进压缩
 * 标记后，`filterCompacted` 回放历史时找不到对应行，就会把本该保留的近期上下文
 * 整段丢掉 —— 模型只看到一份摘要，于是以为任务已收尾并开始「总结」。因此这里
 * 必须跳过合成 id，取第一条真实落库消息。
 */
function resolvePersistedTailStartMessageId(messages: Message[]): string | undefined {
  for (const message of messages) {
    if (isReactiveCompactSyntheticId(message.id)) continue;
    return message.id;
  }
  return undefined;
}

function persistToolOutputProjection(input: {
  readonly messages: Message[];
  readonly sessionId: string;
  readonly userId: string;
}): number {
  const projectedCallIds = new Set<string>();
  let updatedCount = 0;
  for (const message of input.messages) {
    for (const content of message.content) {
      if (content.type !== 'tool_result' || projectedCallIds.has(content.toolCallId)) {
        continue;
      }
      projectedCallIds.add(content.toolCallId);
      const part = findToolPartByCallID({
        callID: content.toolCallId,
        sessionId: input.sessionId,
      });
      if (!part || part.type !== 'tool') {
        continue;
      }
      const updated = projectToolPartOutput(part, stringifyToolResultOutput(content.output));
      if (!updated) {
        continue;
      }
      updatePart({ sessionId: input.sessionId, userId: input.userId, part: updated });
      updatedCount += 1;
    }
  }
  return updatedCount;
}

export function persistCompactionProjection(
  input: PersistCompactionProjectionInput,
): PersistCompactionProjectionResult {
  const summaryMessages =
    input.kind === 'reactive'
      ? (input.droppedMessages ?? input.originalMessages.slice(0, -input.projectedMessages.length))
      : input.originalMessages;
  const durableSummary =
    summaryMessages.length > 0
      ? buildDurableCompactionSummary({
          existingMemory: readPersistedCompactionMemory(input.metadataJson),
          messages: summaryMessages,
          recentMessagesKept: input.projectedMessages.length,
          trigger: 'automatic',
        })
      : null;
  const summary =
    input.kind === 'reactive'
      ? (durableSummary?.structuredSummary ?? '上下文超限后已丢弃较早对话轮次。')
      : `上下文超限后已持久化 ${input.truncatedCount ?? 0} 个工具输出截断。`;
  const metadata = {
    ...mergeCompactionMetadata(input.metadataJson, {
      ...(durableSummary?.persistedMemory
        ? { persistedMemory: durableSummary.persistedMemory }
        : {}),
      omittedMessages: durableSummary?.totalRepresentedMessages ?? 0,
      recentMessagesKept: input.projectedMessages.length,
      ...(durableSummary?.signature ? { signature: durableSummary.signature } : {}),
      summary,
      trigger: 'automatic',
    }),
    // 投影是零 LLM 的应急降级，摘要正文只是一份结构化流水账。若把它写进
    // `lastCompactionLlmSummary`，下一次真正的 LLM 压缩就会把它当作锚点摘要
    // 续写，于是「当前工作 / 下一步」在多轮压缩中逐次丢失，最终退化成只会
    // 总结历史。这里改用独立键记录，保留上一份 LLM 摘要作为锚点。
    lastCompactionDerivedSummary: summary,
    lastCompactionSource: input.kind,
    consecutiveCompactionFailures: 0,
    ...(input.extraMetadata ?? {}),
  };
  const metadataJson = JSON.stringify(metadata);

  const historyTokenEstimate = sqliteTransaction(() => {
    const before = estimateCompactionHistoryTokens(input);
    if (input.kind === 'tool_output') {
      persistToolOutputProjection({
        messages: input.projectedMessages,
        sessionId: input.sessionId,
        userId: input.userId,
      });
    }
    sqliteRun(
      "UPDATE sessions SET metadata_json = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?",
      [metadataJson, input.sessionId, input.userId],
    );
    if (input.kind === 'reactive' && durableSummary) {
      const tailStartMessageId = resolvePersistedTailStartMessageId(input.projectedMessages);
      appendCompactionMarkerMessage({
        clientRequestId: `compaction-marker:${input.clientRequestId}:${input.round}:${durableSummary.signature}`,
        persistedMemory: durableSummary.persistedMemory,
        sessionId: input.sessionId,
        signature: durableSummary.signature,
        summary,
        trigger: 'automatic',
        omittedMessages: durableSummary.totalRepresentedMessages,
        userId: input.userId,
        ...(tailStartMessageId ? { tailStartMessageId } : {}),
      });
    }
    return buildCompactionTokenEstimate(before, () => estimateCompactionHistoryTokens(input));
  });

  return {
    metadataJson,
    projectedMessages: input.projectedMessages,
    summary,
    ...(historyTokenEstimate ? { historyTokenEstimate } : {}),
    ...(durableSummary?.signature ? { signature: durableSummary.signature } : {}),
  };
}
