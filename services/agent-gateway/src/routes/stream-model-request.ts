import {
  parsePercentageOverride,
  resolveCompactionThreshold,
  type CompactionBufferSetting,
} from '../compaction/compaction-parity-contract.js';
import { resolveEffectiveContextWindow } from '../compaction/context-window-resolver.js';
import { stripMediaPayloadsForEstimate } from '../compaction/media-payload-estimate.js';
import { createHash } from 'node:crypto';
import type { UnifiedMessage } from '../message/message-to-model-messages.js';
import {
  boundSubagentNotices,
  type NoticeBudgetDecisions,
} from '../message/subagent-notice-budget.js';
import { extractNativeSystemFromUnifiedMessages } from '../v2-runtime/upstream/native-message-bridge.js';

/** Fallback usage estimate for providers that do not report token counts. */
export function estimateTokensFromText(text: string | null | undefined): number {
  if (!text) return 0;
  return estimateTokensWithCjkWeight(text);
}

const CJK_CHAR = /[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF\u3000-\u303F]/gu;

/** Weight CJK characters as whole tokens; Latin text retains the historical ~4 chars/token ratio. */
export function estimateTokensWithCjkWeight(text: string): number {
  const cjkCount = (text.match(CJK_CHAR) ?? []).length;
  return Math.ceil(cjkCount + (text.length - cjkCount) / 4);
}

export function estimateModelMessagesTokens(messages: readonly unknown[]): number {
  if (!Array.isArray(messages) || messages.length === 0) return 0;
  let text = '';
  for (const message of messages) {
    try {
      const content = (message as { content?: unknown })?.content;
      text +=
        typeof content === 'string'
          ? content
          : JSON.stringify(stripMediaPayloadsForEstimate(content ?? ''));
    } catch {
      // A non-serializable message must not block the fallback usage estimate.
    }
  }
  return estimateTokensWithCjkWeight(text);
}

/** Estimate the complete provider request, including system prompts and tool schemas. */
export function estimateProviderRequestTokens(input: {
  readonly system: readonly unknown[];
  readonly messages: readonly unknown[];
  readonly tools: unknown;
}): number {
  try {
    return estimateTokensWithCjkWeight(JSON.stringify(stripMediaPayloadsForEstimate(input)));
  } catch {
    return estimateModelMessagesTokens([...input.system, ...input.messages]);
  }
}

export function createRequestShapeFingerprint(input: {
  readonly system: readonly unknown[];
  readonly tools: unknown;
}): string {
  return createHash('sha256').update(JSON.stringify(input)).digest('hex');
}

export function createMessagePrefixFingerprints(messages: readonly unknown[]): string[] {
  let prefix = createHash('sha256');
  const fingerprints: string[] = [];
  for (const message of messages) {
    let serialized: string;
    try {
      serialized = JSON.stringify(message);
    } catch {
      return [];
    }
    if (serialized === undefined) return [];
    prefix = prefix.copy().update(serialized);
    fingerprints.push(prefix.copy().digest('hex'));
  }
  return fingerprints;
}

/**
 * Conservative estimate used only by the subagent-notice budget.
 * This shares the CJK-aware estimate used by compaction thresholds.
 */
export function estimateProviderRequestTokensForBudget(input: {
  readonly system: readonly unknown[];
  readonly messages: readonly unknown[];
  readonly tools: unknown;
}): number {
  try {
    return estimateProviderRequestTokens(input);
  } catch {
    return estimateModelMessagesTokens([...input.system, ...input.messages]);
  }
}

export interface MeasuredUsageAnchor {
  readonly source?: 'provider' | 'estimated';
  readonly status?: 'final' | 'error' | 'streaming';
  readonly providerId?: string;
  readonly modelId?: string;
  readonly variant?: string;
  readonly agentId?: string;
  readonly inputTokens: number;
  readonly inputMessageCount?: number;
  readonly requestShape?: string;
  readonly messagePrefixShape?: string;
  readonly createdAt?: number;
}

interface MeasuredUsageInput {
  readonly anchors: readonly MeasuredUsageAnchor[];
  readonly current: {
    readonly providerId: string;
    readonly modelId: string;
    readonly variant?: string;
    readonly agentId?: string;
    readonly requestShape: string;
    readonly messagePrefixShapes: readonly string[];
  };
  readonly system: readonly unknown[];
  readonly messages: readonly unknown[];
  readonly tools: unknown;
}

export function resolveMeasuredRequestContext(input: MeasuredUsageInput):
  | {
      readonly inputTokens: number;
      readonly cycleStartTokens: number;
      readonly anchorCreatedAt?: number;
    }
  | undefined {
  const candidates = input.anchors.filter(
    (candidate) =>
      candidate.source === 'provider' &&
      candidate.status === 'final' &&
      candidate.providerId === input.current.providerId &&
      candidate.modelId === input.current.modelId &&
      candidate.variant === input.current.variant &&
      candidate.agentId === input.current.agentId &&
      candidate.requestShape === input.current.requestShape &&
      Number.isInteger(candidate.inputMessageCount) &&
      (candidate.inputMessageCount ?? Number.MAX_SAFE_INTEGER) <= input.messages.length &&
      candidate.messagePrefixShape !== undefined &&
      candidate.messagePrefixShape ===
        input.current.messagePrefixShapes[(candidate.inputMessageCount ?? 0) - 1] &&
      Number.isFinite(candidate.inputTokens) &&
      candidate.inputTokens > 0,
  );
  const first = candidates[0];
  const anchor = candidates.reduce<MeasuredUsageAnchor | undefined>(
    (latest, candidate) =>
      latest === undefined || (candidate.inputMessageCount ?? 0) >= (latest.inputMessageCount ?? 0)
        ? candidate
        : latest,
    undefined,
  );
  if (!first || !anchor || anchor.inputMessageCount === undefined) return undefined;

  return {
    cycleStartTokens: first.inputTokens,
    anchorCreatedAt: anchor.createdAt,
    inputTokens:
      anchor.inputTokens +
      estimateProviderRequestTokens({
        system: [],
        messages: input.messages.slice(anchor.inputMessageCount),
        tools: [],
      }),
  };
}

/** Return a measured input total plus the estimated messages after its exact prompt-shape anchor. */
export function estimateRequestTokensFromMeasuredAnchor(
  input: MeasuredUsageInput,
): number | undefined {
  return resolveMeasuredRequestContext(input)?.inputTokens;
}

function estimateToolOutputTokens(content: string): number {
  return estimateTokensWithCjkWeight(JSON.stringify(stripMediaPayloadsForEstimate(content)));
}

export function buildBudgetedModelRequest(input: {
  budgetDecisions?: NoticeBudgetDecisions;
  replayBudget?: ReadonlyMap<string, 'reference' | 'drop'>;
  onConverted?: (message: UnifiedMessage) => void;
  hasCompactionPreflight?: boolean;
  messages: UnifiedMessage[];
  tools: unknown;
  userId: string;
  route: {
    model: string;
    contextWindow?: number;
    contextWindowOverride?: number;
    maxOutputTokens?: number;
    maxTokens?: number;
    autoCompactThresholdRatio?: number;
  };
  compactionBuffer?: CompactionBufferSetting;
}): ReturnType<typeof extractNativeSystemFromUnifiedMessages> {
  const { route } = input;
  const bounded = boundSubagentNotices(
    input.messages,
    (baseline, hasOrdinaryToolOutputs) => {
      const contextWindow = resolveEffectiveContextWindow(
        input.userId,
        route.model,
        route.contextWindow,
        route.contextWindowOverride,
      );
      const { effectiveContextWindow, autoCompactThreshold } = resolveCompactionThreshold({
        modelContextWindow: contextWindow,
        modelMaxOutputTokens: route.maxOutputTokens,
        autoCompactThresholdRatio: route.autoCompactThresholdRatio,
        autoCompactBuffer: input.compactionBuffer,
        autoCompactPercentOverride: parsePercentageOverride(
          process.env['CLAUDE_AUTOCOMPACT_PCT_OVERRIDE'],
        ),
      });
      const inputLimit = Math.min(
        effectiveContextWindow,
        contextWindow - (route.maxTokens ?? 0),
        // 有预检时交给预检决定是否压缩，避免在软阈值前先改写已缓存的历史。
        hasOrdinaryToolOutputs && !input.hasCompactionPreflight
          ? autoCompactThreshold
          : contextWindow,
      );
      const headroom = Math.min(2_048, Math.ceil(contextWindow * 0.02));
      const baselineTokens = estimateProviderRequestTokensForBudget({
        ...extractNativeSystemFromUnifiedMessages(baseline),
        tools: input.tools,
      });
      return Math.max(0, inputLimit - headroom - baselineTokens);
    },
    estimateToolOutputTokens,
    input.replayBudget
      ? { replay: input.replayBudget }
      : input.budgetDecisions
        ? { record: input.budgetDecisions }
        : undefined,
  );

  // Keep leading system prompts in the native client's dedicated system slot.
  return extractNativeSystemFromUnifiedMessages(bounded, input.onConverted);
}
