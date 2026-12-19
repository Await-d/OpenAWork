import { ESTIMATED_IMAGE_TOKENS, buildUserInputFileIndexText } from '@openAwork/shared';
import type { ChatMessage } from './message-model.js';
import { estimateTokenCount } from './message-coercion.js';
import { parseInputImageAttachments } from './message-content.js';
import {
  createCompactionCardContent,
  parseAssistantEventContent,
  parseCompactionCardContent,
} from './card-codec.js';
import { parseAssistantTraceContent } from './trace-codec.js';

export type CompactionTranscriptSource = 'assistant_event' | 'card' | 'marker';
export type CompactionTranscriptPhase = 'completed' | 'failed' | 'started';

export interface CompactionTranscriptState {
  phase: CompactionTranscriptPhase;
  source: CompactionTranscriptSource;
  summary: string;
  tailStartMessageId?: string;
}

function compactionPhaseRank(phase: CompactionTranscriptPhase): number {
  if (phase === 'completed') return 3;
  if (phase === 'failed') return 2;
  return 1;
}

function parseCompactionTranscriptContent(content: string): CompactionTranscriptState | null {
  try {
    const parsed = JSON.parse(content) as {
      payload?: Record<string, unknown>;
      source?: unknown;
      type?: unknown;
    };
    const payload = parsed.payload ?? {};

    if (
      (parsed.source === 'openAwork' || parsed.source === 'openawork_internal') &&
      parsed.type === 'compaction_marker' &&
      typeof payload['summary'] === 'string'
    ) {
      return {
        phase: 'completed',
        source: 'marker',
        summary: payload['summary'],
        ...(typeof payload['tailStartMessageId'] === 'string'
          ? { tailStartMessageId: payload['tailStartMessageId'] }
          : {}),
      };
    }

    if (parsed.type === 'compaction' && typeof payload['summary'] === 'string') {
      return {
        phase:
          payload['phase'] === 'started' ||
          payload['phase'] === 'failed' ||
          payload['phase'] === 'completed'
            ? payload['phase']
            : 'completed',
        source: 'card',
        summary: payload['summary'],
      };
    }

    const assistantEvent = parseAssistantEventContent(content);
    if (assistantEvent?.kind === 'compaction') {
      return {
        phase:
          assistantEvent.status === 'running'
            ? 'started'
            : assistantEvent.status === 'error'
              ? 'failed'
              : 'completed',
        source: 'assistant_event',
        summary: assistantEvent.message,
      };
    }
  } catch {
    return null;
  }

  return null;
}

/**
 * 压缩状态 / 上下文 token 的按消息缓存。
 *
 * 这两个解析都会被「`messages` 每变化一次」的全表路径反复调用：
 * - `deduplicateCompactionMessages`、`shouldPreferHistoricalContextEstimate`、
 *   `shouldShowMessageInTranscript` 走 `readCompactionTranscriptState`；
 * - `messageInputTokens` 走 `estimateContextMessageTokens`。
 *
 * 其中 `parseAssistantTraceContent` / `JSON.parse` 作用在整段 content 上（含全部
 * 工具输出）。工具每执行完一条（`tool_result`）`messages` 就换一次引用，于是这些
 * 解析会对**整段历史**重跑一遍——长会话 + bash 长输出时，每次命令结束都是一次
 * 可感知的长任务。消息对象不可变（更新走新对象），因此按引用缓存安全。
 */
const compactionStateCache = new WeakMap<object, CompactionTranscriptState | null>();
const contextTokenCache = new WeakMap<object, number>();

function computeCompactionTranscriptState(
  message: Pick<ChatMessage, 'content' | 'role'>,
): CompactionTranscriptState | null {
  if (message.role !== 'assistant') {
    return null;
  }

  const direct = parseCompactionTranscriptContent(message.content);
  if (direct) {
    return direct;
  }

  const trace = parseAssistantTraceContent(message.content);
  if (trace && trace.text.trim().length > 0 && trace.text.trim() !== message.content.trim()) {
    return parseCompactionTranscriptContent(trace.text);
  }

  return null;
}

export function readCompactionTranscriptState(
  message: Pick<ChatMessage, 'content' | 'role'>,
): CompactionTranscriptState | null {
  const cached = compactionStateCache.get(message);
  if (cached !== undefined) {
    return cached;
  }

  const state = computeCompactionTranscriptState(message);
  compactionStateCache.set(message, state);
  return state;
}

/**
 * 判断消息内容是否是压缩消息（compaction）。
 * 用于在压缩消息上隐藏重试、收藏、点赞等操作按钮。
 */
export function isCompactionMessage(message: Pick<ChatMessage, 'content' | 'role'>): boolean {
  return readCompactionTranscriptState(message) !== null;
}

/**
 * 压缩事件的**跨来源身份**（`compaction:<runId>`）。
 *
 * 同一次压缩在两侧的 id 不同源：本地流式插入的那条 id 是
 * `assistant_event:compaction:<runId>`（前端自己铸的），服务端持久化的是 `msg_xxx`
 * 加 `clientRequestId: assistant_event:compaction:<runId>`。因此任何**按 id** 认亲的
 * 逻辑都认不出它们是同一条 —— `snapshot-reconciliation` 的快照对账就是一例（会把
 * 服务端那份当成「全新消息」插到转录最前，压缩提示因此跑到会话最顶部）。
 *
 * 返回 null 表示这条消息不是压缩事件，或它是上游持久化 marker（marker 是模型侧
 * 边界，客户端不渲染，也不参与对账）。
 */
export function resolveCompactionTranscriptIdentity(message: ChatMessage): string | null {
  const state = readCompactionTranscriptState(message);
  if (!state || state.source === 'marker') {
    return null;
  }

  const clientRequestId = message.clientRequestId?.trim() ?? '';
  if (clientRequestId.startsWith('assistant_event:compaction:')) {
    return clientRequestId.slice('assistant_event:'.length);
  }

  const legacyEventMatch = clientRequestId.match(
    /^assistant_event:(.+):compaction:(?:started|completed|failed|request-failed)$/,
  );
  if (legacyEventMatch?.[1]) {
    return `compaction:${legacyEventMatch[1]}`;
  }

  if (message.id.startsWith('assistant_event:compaction:')) {
    return message.id.slice('assistant_event:'.length);
  }

  return null;
}

export function deduplicateCompactionMessages(messages: ChatMessage[]): ChatMessage[] {
  if (messages.length < 2) {
    return messages;
  }

  const result: ChatMessage[] = [];
  const indexByIdentity = new Map<string, number>();
  for (const message of messages) {
    const identity = resolveCompactionTranscriptIdentity(message);
    if (!identity) {
      result.push(message);
      continue;
    }

    const existingIndex = indexByIdentity.get(identity);
    if (existingIndex === undefined) {
      indexByIdentity.set(identity, result.length);
      result.push(message);
      continue;
    }

    const existing = result[existingIndex];
    const nextState = readCompactionTranscriptState(message);
    const existingState = existing ? readCompactionTranscriptState(existing) : null;
    if (
      existing &&
      nextState &&
      (!existingState ||
        compactionPhaseRank(nextState.phase) >= compactionPhaseRank(existingState.phase))
    ) {
      result[existingIndex] = message;
    }
  }

  return result;
}

export function filterChatMessagesForContext(messages: ChatMessage[]): ChatMessage[] {
  if (messages.length === 0) {
    return messages;
  }

  const deduplicatedMessages = deduplicateCompactionMessages(messages);
  let markerIndex = -1;
  let markerState: CompactionTranscriptState | null = null;
  for (let index = deduplicatedMessages.length - 1; index >= 0; index -= 1) {
    const state = readCompactionTranscriptState(deduplicatedMessages[index]!);
    if (state?.source === 'marker' && state.phase === 'completed') {
      markerIndex = index;
      markerState = state;
      break;
    }
  }

  if (markerIndex >= 0) {
    const tailIndex = markerState?.tailStartMessageId
      ? deduplicatedMessages.findIndex((message) => message.id === markerState?.tailStartMessageId)
      : -1;
    const messagesAfterMarker = deduplicatedMessages.slice(markerIndex + 1).filter((message) => {
      const state = readCompactionTranscriptState(message);
      // The persisted marker is the model-facing compaction summary. Any
      // assistant-event/card copy after it is display-only and must not be
      // counted or sent a second time.
      return state?.source !== 'assistant_event' && state?.source !== 'card';
    });
    if (tailIndex >= 0 && tailIndex <= markerIndex) {
      return [
        deduplicatedMessages[markerIndex]!,
        ...deduplicatedMessages.slice(tailIndex, markerIndex),
        ...messagesAfterMarker,
      ];
    }
    return [deduplicatedMessages[markerIndex]!, ...messagesAfterMarker];
  }

  for (let index = deduplicatedMessages.length - 1; index >= 0; index -= 1) {
    const state = readCompactionTranscriptState(deduplicatedMessages[index]!);
    if (state?.phase === 'completed') {
      return deduplicatedMessages.slice(index);
    }
  }

  return deduplicatedMessages;
}

export function estimateContextMessageTokens(message: ChatMessage): number {
  const cached = contextTokenCache.get(message);
  if (cached !== undefined) {
    return cached;
  }

  const tokens = computeContextMessageTokens(message);
  contextTokenCache.set(message, tokens);
  return tokens;
}

function computeContextMessageTokens(message: ChatMessage): number {
  const compaction = readCompactionTranscriptState(message);
  if (compaction) {
    if (compaction.phase !== 'completed') {
      return 0;
    }
    return estimateTokenCount(`What did we do so far?\n\n${compaction.summary}`);
  }

  // 用户长输入自动落盘后，模型实际看到的是文件索引而不是原文：上下文用量必须与
  // 模型视图同口径，否则用量条按原文长度虚高（用户会以为「原文还是发出去了」）。
  if (message.role === 'user' && message.userInputFile) {
    return (
      estimateTokenCount(buildUserInputFileIndexText(message.userInputFile)) +
      estimateMediaTokens(message)
    );
  }

  if (message.role === 'assistant') {
    if (parseAssistantEventContent(message.content)) {
      return 0;
    }

    try {
      const parsed = JSON.parse(message.content) as { type?: unknown };
      if (
        parsed.type === 'status' ||
        parsed.type === 'tool_call' ||
        parsed.type === 'form' ||
        parsed.type === 'table' ||
        parsed.type === 'chart' ||
        parsed.type === 'approval' ||
        parsed.type === 'code_diff'
      ) {
        return 0;
      }
    } catch {
      // Plain assistant text and assistant traces continue below.
    }
  }

  const textTokens = message.tokenEstimate ?? estimateTokenCount(message.content);
  return textTokens + estimateMediaTokens(message);
}

/**
 * 消息里**媒体 part** 的 token 成本（图片 / 音频 / 视频）。
 *
 * 媒体按**个数**计费而不是按编码长度：上游对每个 media part 收一个近似固定的
 * token 数（OpenAI `detail:high` ≈ 1100、Anthropic ≈ 1600），与 base64 字节数无关。
 * 不收这一段会让「1 张图 / 1 段音频 = 0 token」。
 *
 * **三种媒体同价**：网关的 `estimateMessageTokens`（`compaction-tail-budget.ts`）
 * 把 `input_image` / `input_audio` / `input_video` 一起归到 `MEDIA_PAYLOAD_CHARS`，
 * 客户端必须逐字对齐。两类入口都要数，缺一即单边低估：
 * - 顶层 `input_image` / `input_audio` / `input_video` 各计一个；
 * - `tool_result.attachments`（`computer_use` 截图、`read` 读图）每项计一个。
 *
 * 判定直接用 `item.type`（与 `parseInputImageContent` 内部同一口径）：三种媒体
 * 无法用一个只认 image 的 helper 覆盖，硬拆成两套判定反而会漏。
 *
 * 常量与网关共用 `@openAwork/shared` 的 `ESTIMATED_IMAGE_TOKENS`——名字沿用历史的
 * image，实际覆盖全部媒体类型。
 *
 * **已知近似**：音频（按秒计价）与视频（按帧计价）的真实成本与图片不同，网关统一
 * 按图片上限计是刻意的粗估；客户端跟随而**不是**自行「算得更准」，否则两侧口径
 * 又会分叉。
 *
 * **不变量**：`message.tokenEstimate` 只含文本（`thinking + text`），**不得**让它
 * 开始包含媒体，否则这里会双算。
 */
function estimateMediaTokens(message: ChatMessage): number {
  if (!Array.isArray(message.rawContent)) {
    return 0;
  }

  let mediaCount = 0;
  for (const item of message.rawContent) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    switch (item.type) {
      case 'input_image':
      case 'input_audio':
      case 'input_video':
        mediaCount += 1;
        break;
      case 'tool_result':
        mediaCount += parseInputImageAttachments(item.attachments)?.length ?? 0;
        break;
      default:
        break;
    }
  }
  return mediaCount * ESTIMATED_IMAGE_TOKENS;
}

export function extractNestedCompactionCardContent(content: string): string | null {
  const directCard = parseCompactionCardContent(content);
  if (directCard) {
    return directCard;
  }

  const assistantEvent = parseAssistantEventContent(content);
  if (assistantEvent?.kind === 'compaction') {
    return createCompactionCardContent({
      title: assistantEvent.title.trim() || 'compact',
      summary: assistantEvent.message,
      trigger: 'automatic',
      phase:
        assistantEvent.status === 'running'
          ? 'started'
          : assistantEvent.status === 'error'
            ? 'failed'
            : 'completed',
    });
  }

  const trace = parseAssistantTraceContent(content);
  if (!trace) {
    return null;
  }

  const nested = trace.text.trim();
  if (nested.length === 0 || nested === content.trim()) {
    return null;
  }

  return parseCompactionCardContent(nested);
}
