import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRandomUuid, createSessionsClient } from '@openAwork/web-client';
import { useAuthStore } from '../../stores/auth/auth.js';
import { recordReactUpdateSource } from '../../utils/log/react-commit-cascade.js';
import { stripOversizedInlineImageUrls } from './sanitize-input-image-parts.js';
import {
  isNonTerminalStreamErrorCode,
  NON_TERMINAL_STREAM_ERROR_CODES,
} from './stream-error-classification.js';

// 保持既有对外出口：错误码分类实现已下沉到纯模块，消费方仍可从本文件导入。
export { isNonTerminalStreamErrorCode, NON_TERMINAL_STREAM_ERROR_CODES };
import type {
  DialogueMode,
  InputImageContent,
  RunEvent,
  RunEventCursor,
  RunEventEnvelope,
  StreamCancellationSummary,
  StreamChunk,
  StreamDoneChunk,
  StreamThinkingChunk,
  StreamThinkingEndChunk,
  StreamThinkingStartChunk,
  StreamToolCallChunk,
  UpstreamStreamSummary,
} from '@openAwork/shared';

export interface StreamCallbacks {
  agentId?: string;
  dialogueMode?: DialogueMode;
  displayMessage?: string;
  inputParts?: InputImageContent[];
  providerId?: string;
  onEvent?: (event: RunEvent | StreamChunk) => void;
  /**
   * 正文增量。
   *
   * 第二个参数携带该增量所属的**轮次**（`round`），仅当网关能确定时存在：
   * attach 重放会把重放行的 `client_request_id`（`<req>:assistant:<n>`）解析成
   * 轮次号下发；实时流的增量没有派生后缀，因此 `round` 为 `undefined`。
   *
   * 消费侧必须把 `undefined` 当成「未知」并退回启发式，**不得**当成第 0 轮 ——
   * 否则实时输出会被误判成已提交轮而整段丢弃。
   */
  onDelta: (delta: string, event?: { round?: number }) => void;
  onThinkingStart?: (chunk: StreamThinkingStartChunk) => void;
  onThinkingDelta?: (chunk: StreamThinkingChunk) => void;
  onThinkingEnd?: (chunk: StreamThinkingEndChunk) => void;
  onToolCall?: (chunk: StreamToolCallChunk) => void;
  onDone: (
    stopReason?: StreamDoneChunk['stopReason'] | 'cancelled',
    agentId?: string,
    cancellation?: StreamCancellationSummary,
    upstreamSummary?: UpstreamStreamSummary,
  ) => void;
  onError: (code: string, message?: string, technicalDetail?: string) => void;
  /**
   * 需要上层确认后再决定「重连 / 收敛」。
   *
   * - `attach_stream_disconnected`：确实收到过事件后中断，属于真实断线，应提示并重连。
   * - `attach_stream_silent_close`：SSE 打开后**一个事件都没收到**就结束。EventSource
   *   无法区分「服务端回放完毕正常结束」与「网络中断」，这种情形更多是前者
   *   （游标已到末尾 / 网关立即 EOF），不应向用户报「连接中断」，只需静默确认。
   */
  onReconnectRequired?: (
    reason: 'attach_stream_disconnected' | 'attach_stream_silent_close',
    technicalDetail?: string,
  ) => void;
  model?: string;
  thinkingEnabled?: boolean;
  reasoningEffort?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  webSearchEnabled?: boolean;
  yoloMode?: boolean;
}

interface ThinkingChunkDispatchCallbacks {
  onEvent?: (event: RunEvent | StreamChunk) => void;
  onThinkingStart?: (chunk: StreamThinkingStartChunk) => void;
  onThinkingDelta?: (chunk: StreamThinkingChunk) => void;
  onThinkingEnd?: (chunk: StreamThinkingEndChunk) => void;
}

type GatewayErrorChunk = Extract<StreamChunk | RunEvent, { type: 'error' }>;

export interface GatewayClient {
  attachToActiveStream: (
    sessionId: string,
    callbacks: StreamCallbacks,
    localCursor?: number | null,
  ) => Promise<AttachActiveStreamResult>;
  /**
   * 幂等掐断本地 WS / SSE 传输，不通知网关停止 run。
   * 用于会话切换等纯客户端生命周期收尾（用户主动停止请用 `stopStream`）。
   *
   * 传 `onlySessionId` 时**只关属于该会话的传输**：当前传输已被别的会话接管时
   * 什么都不做（不关连接、不推进世代号）。收尾动作必须带这个作用域——否则
   * 「上一会话的 attach 传输清理」会把**刚建好的新会话首轮流**一起掐掉，而首轮
   * 消息此时可能还没发出去，界面就永远停在「等待接收」。
   */
  closeTransports: (options?: { onlySessionId?: string }) => void;
  /**
   * 清掉本地缓存的「当前活跃流」快照。
   *
   * 网关权威确认没有活跃流后必须调用：`activeGatewayStreamSessionId` 会一直指向
   * 当前会话，使 attach 判定永不进入终态（反复 attach → 关闭 → 再 attach）。
   */
  clearActiveStreamSnapshot: () => void;
  getActiveStreamClientRequestId: () => string | null;
  /**
   * 本端在**当前活跃流**上已消费到的最大 seq（无快照时为 null）。
   *
   * attach 中断后要把本地累积内容转存成恢复快照，必须一并带上这个游标 —— 否则下次
   * attach 会以为「本端什么都没有」而从 0 重放，把已经渲染过的正文再拼一遍。
   */
  getActiveStreamLastSeq: () => number | null;
  getActiveStreamSessionId: () => string | null;
  stream: (sessionId: string, message: string, callbacks: StreamCallbacks) => void;
  stopStream: () => Promise<boolean>;
}

export const STREAM_CLIENT_ERROR_MESSAGES = {
  attachInvalidPayload: '实时流数据解析失败。',
  sseInvalidPayload: 'SSE 数据解析失败。',
  wsInvalidPayload: 'WebSocket 数据解析失败。',
  /** 请求在发出去之前就被更新的世代接管：这是「没发出」，不是「跑失败」。 */
  streamNotSent: '本次消息没有发出，请重新发送。',
} as const;

/**
 * 取消码判定。网关在“取消”场景（用户停止 / 父会话级联中断 / 连接被新请求顶替）
 * 也会下发 `code: 'ABORTED'` 的 error chunk；它语义上是取消而不是失败。
 * 客户端必须把它归入 `done('cancelled')` 通道，否则页面会误报红色错误条、
 * 落一条 `[错误: ABORTED]` 气泡，并吞掉网关随后补发的取消摘要。
 */
export function isCancellationStreamCode(code: string): boolean {
  return code === 'ABORTED';
}

/** 取消态统一用户文案，避免把上游英文原始 message（如 `upstream stream aborted`）透传到界面。 */
export const CANCELLATION_STREAM_MESSAGE = '本次生成已取消。';

export function formatGatewayStreamErrorMessage(
  code: string,
  message?: string,
  technicalDetail?: string,
): string {
  const normalizedMessage = message?.trim();
  const normalizedTechnicalDetail = technicalDetail?.trim();
  const appendTechnicalDetail = (baseMessage: string): string =>
    normalizedTechnicalDetail && normalizedTechnicalDetail !== baseMessage
      ? `${baseMessage}\n\n技术详情：${normalizedTechnicalDetail}`
      : baseMessage;

  if (isCancellationStreamCode(code)) {
    return appendTechnicalDetail(CANCELLATION_STREAM_MESSAGE);
  }

  if (normalizedMessage) {
    return appendTechnicalDetail(normalizedMessage);
  }

  const fallbackMessage = (() => {
    switch (code) {
      case 'REQUEST_REPLAY_FAILED':
        return '请求重放失败。';
      case 'SESSION_ALREADY_RUNNING':
        return '当前会话已有请求正在运行。';
      case 'MODEL_ERROR':
        return '模型响应失败，请稍后重试。';
      case 'STREAM_ERROR':
        return '流式响应处理中断，请稍后重试。';
      case 'V2_UPSTREAM_ERROR':
        return '上游模型服务暂时不可用，请稍后重试。';
      case 'WS_STREAM_ERROR':
        return 'WebSocket 流式响应处理中断，请稍后重试。';
      case 'SSE_STREAM_ERROR':
        return 'SSE 流式响应处理中断，请稍后重试。';
      case 'ATTACH_STREAM_DISCONNECTED':
        return '实时流连接已断开。';
      case 'ATTACH_STREAM_INVALID_PAYLOAD':
        return STREAM_CLIENT_ERROR_MESSAGES.attachInvalidPayload;
      case 'SSE_INVALID_PAYLOAD':
        return STREAM_CLIENT_ERROR_MESSAGES.sseInvalidPayload;
      case 'WS_INVALID_PAYLOAD':
        return STREAM_CLIENT_ERROR_MESSAGES.wsInvalidPayload;
      case 'SSE_ERROR':
        return 'SSE 连接异常。';
      case 'WS_ERROR':
        return 'WebSocket 连接异常。';
      case 'STREAM_NOT_SENT':
        return STREAM_CLIENT_ERROR_MESSAGES.streamNotSent;
      default:
        return code;
    }
  })();
  return appendTechnicalDetail(fallbackMessage);
}

export function describeSseConnectionFailure(input: {
  gatewayUrl: string;
  sessionId: string;
  opened?: boolean;
  attempts?: number;
}): string {
  let gateway = input.gatewayUrl;
  try {
    gateway = new URL(input.gatewayUrl).origin;
  } catch {
    // 配置页会自行校验地址；这里保留输入值使连接错误仍可定位。
  }
  const phase = input.opened ? '流式传输过程中' : '收到 SSE 响应前';
  const retryNote =
    input.attempts && input.attempts > 0 ? `已自动重连 ${input.attempts} 次仍未成功。` : '';
  return `连接在${phase}中断。Gateway：${gateway}；会话：${input.sessionId}。${retryNote}浏览器没有提供底层失败原因。`;
}

export interface ActiveStreamSnapshot {
  clientRequestId: string;
  lastSeq: number;
  sessionId: string;
  startedAt: number;
  transport: 'attach-sse' | 'sse' | 'ws';
}

// WS/SSE 提交和停止 HTTP 请求走不同连接，后者可能先到网关。
const EARLY_STOP_RETRY_DELAYS_MS = [100, 250, 500, 1000] as const;

export interface AttachEventSourceLike {
  /**
   * 可选：仅用于接收网关的具名事件（`attach-replay-end`）。
   *
   * 声明成可选是因为测试替身与部分运行时只实现了四个 `on*` 句柄；调用点必须先
   * 判空再订阅，缺失时退化为「没有正常结束信号」的旧判定。
   */
  addEventListener?: (type: string, listener: (event: MessageEvent) => void) => void;
  close: EventSource['close'];
  onerror: EventSource['onerror'];
  onmessage: EventSource['onmessage'];
  onopen: EventSource['onopen'];
}

export interface AttachableActiveStream {
  clientRequestId: string;
  lastSeq: number;
  sessionId: string;
  startedAtMs: number;
}

export interface AttachActiveStreamConnectionOptions {
  signal?: AbortSignal | undefined;
  activeStream: AttachableActiveStream;
  callbacks: StreamCallbacks;
  createEventSource?: (url: string) => AttachEventSourceLike;
  gatewayUrl: string;
  getCurrentActiveRequest: () => ActiveStreamSnapshot | null;
  getCurrentEventSource: () => AttachEventSourceLike | null;
  isStopRequested: () => boolean;
  requestedAfterSeq: number;
  sessionId: string;
  setCurrentEventSource: (eventSource: AttachEventSourceLike | null) => void;
  syncActiveRequest: (snapshot: ActiveStreamSnapshot | null) => void;
  token: string;
  clearCallbacks: () => void;
  resetStopRequested: () => void;
}

export interface AttachActiveStreamSessionOptions {
  signal?: AbortSignal | undefined;
  isCurrentAttempt?: () => boolean;
  callbacks: StreamCallbacks;
  clearCallbacks: () => void;
  closeExistingTransports: () => void;
  connectEventSource?: (options: AttachActiveStreamConnectionOptions) => Promise<boolean>;
  gatewayUrl: string;
  getCurrentActiveRequest: () => ActiveStreamSnapshot | null;
  getCurrentEventSource: () => AttachEventSourceLike | null;
  hasOpenTransports: () => boolean;
  isStopRequested: () => boolean;
  /**
   * 本地恢复快照覆盖到的最大 run event seq（`RecoveredActiveAssistantStream.lastSeq`）。
   *
   * attach 用它作为排他游标补齐「接入前的内容」：没有它，attach 只能从网关最新 seq
   * 接（另一端起轮时本端从回复中段开始显示）。省略 / null 表示本端没有任何本轮内容，
   * 此时游标退回 0 整轮重放。
   */
  localCursor?: number | null;
  resetStopRequested: () => void;
  sessionId: string;
  sessionsClient: {
    getActiveStream: (
      token: string,
      sessionId: string,
      options?: { signal?: AbortSignal | undefined },
    ) => Promise<AttachableActiveStream | null>;
  };
  setCallbacks: (callbacks: StreamCallbacks) => void;
  setCurrentEventSource: (eventSource: AttachEventSourceLike | null) => void;
  syncActiveRequest: (snapshot: ActiveStreamSnapshot | null) => void;
  token: string;
}

/**
 * §0.153: client-side WS liveness probe for the live chat stream.
 *
 * The chat WS (`stream()` below) reconnects via SSE fallback on `onclose` /
 * `onerror`, but a HALF-OPEN socket (server vanished with no FIN — laptop
 * sleep, NAT/idle drop, network partition) never fires either, so the browser
 * holds the socket OPEN for the OS TCP timeout (minutes, sometimes never) and
 * the chat spinner hangs. The gateway answers an app-level `{type:'ping'}`
 * with `pong` (§0.153 route branch), so the client pings on an interval and,
 * once the server has gone silent past a tolerance window, closes the socket
 * — which triggers the existing (idempotent, clientRequestId-deduped) SSE
 * fallback. Mirrors mobile §0.147 / team-events §0.150.
 */
const CHAT_WS_CLIENT_PING_INTERVAL_MS = 15_000;
const CHAT_WS_CLIENT_LIVENESS_TIMEOUT_MS = 40_000;

/**
 * Pure decision for one chat-WS liveness tick. `ping` keeps the socket primed;
 * `reconnect` means the server has gone silent past the tolerance window, so
 * the caller must tear the socket down and let the SSE fallback take over.
 * Exported for unit testing.
 */
export function resolveChatWsLivenessAction(input: {
  msSinceLastServerActivity: number;
  livenessTimeoutMs?: number;
}): 'ping' | 'reconnect' {
  const timeout = input.livenessTimeoutMs ?? CHAT_WS_CLIENT_LIVENESS_TIMEOUT_MS;
  return input.msSinceLastServerActivity > timeout ? 'reconnect' : 'ping';
}

/**
 * SSE 回退的有界重试预算。EventSource 对非 200 响应（401/404/409）不会自动
 * 重连；网络类错误虽然浏览器会自行重连，但 URL 里的 token 与 afterSeq 都是
 * 旧值。因此统一由客户端做「刷新 token → 带最新游标重开」的退避重试，避免
 * 一次瞬时抖动（网关重启、休眠唤醒、token 轮换）就向用户抛「SSE 连接异常」。
 */
export const SSE_FALLBACK_RETRY_DELAYS_MS = [1_000, 2_000, 4_000] as const;

/** 打开 SSE 回退前，access token 距过期不足该阈值就先刷新，避免 401 硬失败。 */
export const SSE_TOKEN_REFRESH_MARGIN_MS = 60_000;

/**
 * 解析打开 SSE 回退时应使用的最新 token。
 *
 * `stream()` 闭包里的 token 是用户点击发送那一刻的值；长回合（思考 / 工具执行
 * 超过 access token 有效期）中 WS 掉线回退 SSE 时它可能已经过期，而 EventSource
 * 对 401 是硬失败（不重连），表现为「连接在收到 SSE 响应前中断」。
 * 因此回退打开前统一从认证 store 取最新 token，临近过期先走单飞刷新。
 */
export async function resolveFreshStreamToken(fallbackToken: string | null): Promise<string> {
  const authState = useAuthStore.getState();
  const currentToken = authState.accessToken ?? fallbackToken ?? '';
  if (!authState.refreshToken) {
    return currentToken;
  }
  const expiresAt = authState.tokenExpiresAt;
  if (expiresAt !== null && expiresAt - Date.now() > SSE_TOKEN_REFRESH_MARGIN_MS) {
    return currentToken;
  }
  await authState.refreshAccessToken();
  return useAuthStore.getState().accessToken ?? currentToken;
}

export type AttachStreamCloseAction =
  'open_failed' | 'cancelled' | 'silent_close' | 'reconnect_required';

/**
 * 判定 attach SSE 关闭的语义。
 *
 * 关键点：EventSource 对「服务端正常关闭响应（EOF）」与「网络中断」**都**只触发
 * `onerror`，浏览器无法区分。此前实现只要 `opened` 过且不是用户停止，就一律判为
 * `reconnect_required`，于是「网关回放完历史后立即结束响应」会被前端当成断线：
 * 立刻弹「连接中断」，再重连、再结束，形成用户看到的「老是断开」。
 *
 * 这里用**是否真的收到过有效事件**来分档：
 * - 0 事件 → `silent_close`：静默交给上层确认活跃流，不报错、不提示；
 * - 收到过事件后断开 → `reconnect_required`：真实中断，需要提示 + 重连。
 */
export {
  attachActiveStreamSession,
  classifyAttachStreamError,
  connectAttachEventSource,
  createGatewayEventSource,
  safeParseGatewayEventData,
} from './gateway-attach-stream.js';
import type { AttachActiveStreamResult } from './gateway-attach-stream.js';
import {
  attachActiveStreamSession,
  classifyAttachStreamError,
  connectAttachEventSource,
  createGatewayEventSource,
  safeParseGatewayEventData,
} from './gateway-attach-stream.js';

export function isRunEventEnvelope(value: unknown): value is RunEventEnvelope {
  if (!value || typeof value !== 'object') {
    return false;
  }

  const record = value as Record<string, unknown>;
  const payload = record['payload'];
  return (
    record['aggregateType'] === 'run' &&
    typeof record['seq'] === 'number' &&
    payload !== null &&
    typeof payload === 'object' &&
    'event' in (payload as Record<string, unknown>)
  );
}

function extractRuntimeTextDelta(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((item) => extractRuntimeTextDelta(item)).join('');
  }

  if (!value || typeof value !== 'object') {
    return '';
  }

  const record = value as Record<string, unknown>;
  const candidates = [record['text'], record['content'], record['markdown'], record['value']];
  return candidates.map((item) => extractRuntimeTextDelta(item)).join('');
}

function readGatewayEventId(value: unknown): string | null {
  if (!value || typeof value !== 'object') {
    return null;
  }

  const eventId = (value as { eventId?: unknown }).eventId;
  return typeof eventId === 'string' && eventId.length > 0 ? eventId : null;
}

function readGatewayCursor(value: unknown): RunEventCursor | null {
  if (!value || typeof value !== 'object') {
    return null;
  }

  const cursor = (value as { cursor?: unknown }).cursor;
  if (!cursor || typeof cursor !== 'object') {
    return null;
  }

  const clientRequestId = (cursor as { clientRequestId?: unknown }).clientRequestId;
  const seq = (cursor as { seq?: unknown }).seq;
  if (
    typeof clientRequestId !== 'string' ||
    clientRequestId.length === 0 ||
    typeof seq !== 'number' ||
    !Number.isSafeInteger(seq) ||
    seq < 1
  ) {
    return null;
  }

  return { clientRequestId, seq };
}

/**
 * 去重身份的最大记录数。Set 只增不减，长会话下会无界增长；这里用 FIFO 淘汰最旧
 * 记录。窗口只需覆盖「一次传输内的重放范围」，因此远大于任何真实的重放间隔。
 */
const MAX_TRACKED_DELIVERY_IDS = 4096;

function rememberDeliveredIdentity(deliveredEventIds: Set<string>, identity: string): void {
  deliveredEventIds.add(identity);
  if (deliveredEventIds.size > MAX_TRACKED_DELIVERY_IDS) {
    const oldest = deliveredEventIds.values().next();
    if (!oldest.done) {
      deliveredEventIds.delete(oldest.value);
    }
  }
}

/**
 * 事件投递的唯一身份，用于跨 WS/SSE/attach 重放去重。
 *
 * 网关为 run 内事件注入 `eventId`（`${runId}:evt:${seq}`），但并非每个 chunk 都带
 * 它。此前 `eventId` 缺失时去重被整段跳过，于是 WS→SSE 回退或 attach 重放会把
 * 同一段正文再喂一次——而 `onDelta` 是无条件累加（`onThinkingDelta` 尚有 delivery
 * key 兜底），直接表现为「同一段话出现两遍」。这里在缺失时用 cursor 合成稳定身份，
 * 与 attach 路径的 `run-seq:` 语义保持一致。
 *
 * 只有既无 `eventId` 又无 cursor 的 chunk 无法去重：这类 unscoped 事件不写入
 * run events 表，attach 的 `afterSeq` 不会重放它们。
 */
export function readGatewayDeliveryIdentity(value: unknown): string | null {
  const eventId = readGatewayEventId(value);
  if (eventId) {
    return eventId;
  }
  const cursor = readGatewayCursor(value);
  return cursor ? `run-seq:${cursor.clientRequestId}:${cursor.seq}` : null;
}

function isThinkingDeltaChunk(value: unknown): value is StreamThinkingChunk {
  if (!value || typeof value !== 'object') {
    return false;
  }

  const record = value as Record<string, unknown>;
  return record['type'] === 'thinking_delta' && typeof record['delta'] === 'string';
}

function isThinkingEndChunk(value: unknown): value is StreamThinkingEndChunk {
  if (!value || typeof value !== 'object') {
    return false;
  }

  const record = value as Record<string, unknown>;
  return record['type'] === 'thinking_end';
}

function isThinkingStartChunk(value: unknown): value is StreamThinkingStartChunk {
  if (!value || typeof value !== 'object') {
    return false;
  }

  const record = value as Record<string, unknown>;
  return record['type'] === 'thinking_start';
}

export function dispatchThinkingChunk(
  callbacks: ThinkingChunkDispatchCallbacks,
  chunk: StreamThinkingChunk,
): void {
  callbacks.onThinkingDelta?.({
    ...chunk,
    delta: extractRuntimeTextDelta(chunk.delta),
  });
  callbacks.onEvent?.(chunk);
}

export function dispatchThinkingEndChunk(
  callbacks: ThinkingChunkDispatchCallbacks,
  chunk: StreamThinkingEndChunk,
): void {
  callbacks.onThinkingEnd?.(chunk);
  callbacks.onEvent?.(chunk);
}

export function dispatchThinkingStartChunk(
  callbacks: ThinkingChunkDispatchCallbacks,
  chunk: StreamThinkingStartChunk,
): void {
  callbacks.onThinkingStart?.(chunk);
  callbacks.onEvent?.(chunk);
}

export function createGatewayChunkDispatcher(input: {
  callbacks: StreamCallbacks;
  deliveredEventIds?: Set<string>;
  isSettled: () => boolean;
  onDoneChunk: (chunk: StreamDoneChunk) => void;
  onErrorChunk: (chunk: GatewayErrorChunk) => void;
}): (chunk: StreamChunk | RunEvent) => void {
  const { callbacks, deliveredEventIds, isSettled, onDoneChunk, onErrorChunk } = input;

  return (chunk) => {
    if (isSettled()) return;

    const deliveryIdentity = readGatewayDeliveryIdentity(chunk);
    if (deliveryIdentity && deliveredEventIds) {
      if (deliveredEventIds.has(deliveryIdentity)) {
        return;
      }
      rememberDeliveredIdentity(deliveredEventIds, deliveryIdentity);
    }

    if (isThinkingStartChunk(chunk)) {
      dispatchThinkingStartChunk(callbacks, chunk);
      return;
    }
    if (isThinkingDeltaChunk(chunk)) {
      dispatchThinkingChunk(callbacks, chunk);
      return;
    }
    if (isThinkingEndChunk(chunk)) {
      dispatchThinkingEndChunk(callbacks, chunk);
      return;
    }

    switch (chunk.type) {
      case 'text_delta': {
        // 只在网关确实给出轮次时才传第二个参数：实时流没有派生后缀、`round` 为
        // `undefined`，此时必须保持 `onDelta(delta)` 的**原样调用**（连 `undefined`
        // 都不多传）——多传一个实参就会改变所有既有调用方看到的参数个数。
        const deltaText = extractRuntimeTextDelta(chunk.delta);
        if (chunk.round === undefined) {
          callbacks.onDelta(deltaText);
        } else {
          callbacks.onDelta(deltaText, { round: chunk.round });
        }
        return;
      }
      case 'tool_call_delta':
        callbacks.onToolCall?.(chunk);
        callbacks.onEvent?.(chunk);
        return;
      case 'done':
        onDoneChunk(chunk);
        return;
      case 'error':
        onErrorChunk(chunk);
        return;
      case 'run_accepted':
        // 受理确认没有专属回调，与其它信息性事件一样走 `onEvent`。这里显式列出是为了
        // 让「协议里确实有这条」在分发处可见——否则它会被 `default` 静默吞掉，将来协议
        // 里写错 type 也会同样安静地消失，只剩「界面没反应」这个表象。
        callbacks.onEvent?.(chunk);
        return;
      default:
        callbacks.onEvent?.(chunk);
        return;
    }
  };
}

function getActiveStreamStorageKey(): string {
  const email = useAuthStore.getState().email?.trim().toLowerCase() ?? 'anonymous';
  return `openAwork-active-stream:${email}`;
}

function readPersistedActiveStreamSnapshot(): ActiveStreamSnapshot | null {
  if (typeof window === 'undefined') {
    return null;
  }

  const rawValue = window.sessionStorage.getItem(getActiveStreamStorageKey());
  if (!rawValue) {
    return null;
  }

  try {
    const parsed = JSON.parse(rawValue) as Record<string, unknown>;
    if (
      typeof parsed['clientRequestId'] !== 'string' ||
      (parsed['lastSeq'] !== undefined && typeof parsed['lastSeq'] !== 'number') ||
      typeof parsed['sessionId'] !== 'string' ||
      typeof parsed['startedAt'] !== 'number'
    ) {
      window.sessionStorage.removeItem(getActiveStreamStorageKey());
      return null;
    }

    return {
      clientRequestId: parsed['clientRequestId'],
      lastSeq: typeof parsed['lastSeq'] === 'number' ? parsed['lastSeq'] : 0,
      sessionId: parsed['sessionId'],
      startedAt: parsed['startedAt'],
      transport:
        parsed['transport'] === 'attach-sse' || parsed['transport'] === 'sse'
          ? parsed['transport']
          : 'ws',
    };
  } catch {
    window.sessionStorage.removeItem(getActiveStreamStorageKey());
    return null;
  }
}

export function readPersistedActiveStreamSessionId(): string | null {
  return readPersistedActiveStreamSnapshot()?.sessionId ?? null;
}

function persistActiveStreamSnapshot(snapshot: ActiveStreamSnapshot | null): void {
  if (typeof window === 'undefined') {
    return;
  }

  const storageKey = getActiveStreamStorageKey();
  if (!snapshot) {
    window.sessionStorage.removeItem(storageKey);
    return;
  }

  window.sessionStorage.setItem(storageKey, JSON.stringify(snapshot));
}

export function useGatewayClient(token: string | null): GatewayClient {
  const initialActiveRequest = readPersistedActiveStreamSnapshot();
  const wsRef = useRef<WebSocket | null>(null);
  const sseRef = useRef<EventSource | null>(null);
  const callbacksRef = useRef<StreamCallbacks | null>(null);
  const activeRequestRef = useRef<ActiveStreamSnapshot | null>(initialActiveRequest);
  const [activeStreamSessionId, setActiveStreamSessionId] = useState<string | null>(
    initialActiveRequest?.sessionId ?? null,
  );
  const stopRequestedRef = useRef(false);
  // Monotonically increasing generation counter. Every stream() and
  // closeExistingTransports() call bumps this. WS/SSE error handlers
  // capture the value at creation time and bail out when it no longer
  // matches, preventing stale fallback attempts from racing with a
  // newer stream or attach flow.
  const streamGenerationRef = useRef(0);
  const localStreamSendRef = useRef<{
    clientRequestId: string;
    dispatched: boolean;
    stopConfirmed: boolean;
    isSettled: () => boolean;
    cancel: () => void;
    resumeFallback: () => void;
  } | null>(null);
  // SSE 回退的有界重连定时器。跨 stream() 生命周期持有，确保新消息 / attach
  // 接管时能取消上一条流遗留的重试，而不是让旧闭包静默重开连接。
  const sseRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const attachControllerRef = useRef<AbortController | null>(null);
  const streamProbeCleanupRef = useRef<(() => void) | null>(null);

  const clearSseRetryTimer = useCallback(() => {
    if (sseRetryTimerRef.current !== null) {
      clearTimeout(sseRetryTimerRef.current);
      sseRetryTimerRef.current = null;
    }
  }, []);

  /**
   * 幂等地掐断本地 WS / SSE 传输，并让所有在途的 WS 世代失效。
   *
   * 与 `stopStream` 的区别：本方法**只**关闭浏览器侧的连接并作废世代号，
   * 不通知网关停止 run —— 因此适合作为「切换会话 / 组件卸载」这类
   * 纯客户端生命周期收尾使用。用户主动停止仍必须走 `stopStream`。
   *
   * 会话切换时必须显式调用：attach 传输的唯一关闭点原本内嵌在
   * `attachToActiveStream` 内部（只在新 attach 发起时触发），切到
   * 不需要 attach 的会话时旧 EventSource 会永久泄漏，并继续触发
   * `requestSessionListRefresh()` 造成「幽灵 /sessions」。
   */
  const closeTransports = useCallback(
    (options?: { onlySessionId?: string }) => {
      const onlySessionId = options?.onlySessionId;
      if (onlySessionId !== undefined) {
        // 作用域化收尾：只关「确实属于该会话」的传输。
        //
        // `activeRequestRef` 是**同步真相**（不受 React 提交时机影响），因此这里能
        // 可靠区分「要收尾的旧会话传输」与「别的会话刚开的新流」。判定为已属于
        // 别的会话时直接返回：既不关连接也不推进世代号，避免把一条尚未 dispatch
        // 的消息静默作废（消息没发出去 + 界面永久等待 + 服务端零记录）。
        // 归属未知（快照为空）时保持原行为：一律关闭，宁可多关不留泄漏。
        const ownerSessionId = activeRequestRef.current?.sessionId ?? null;
        if (ownerSessionId !== null && ownerSessionId !== onlySessionId) return;
      }
      streamGenerationRef.current += 1;
      localStreamSendRef.current = null;
      attachControllerRef.current?.abort();
      attachControllerRef.current = null;
      streamProbeCleanupRef.current?.();
      streamProbeCleanupRef.current = null;
      clearSseRetryTimer();
      wsRef.current?.close();
      sseRef.current?.close();
      wsRef.current = null;
      sseRef.current = null;
    },
    [clearSseRetryTimer],
  );

  useEffect(() => () => closeTransports(), [closeTransports]);

  const syncActiveRequest = useCallback((snapshot: ActiveStreamSnapshot | null) => {
    const previousSessionId = activeRequestRef.current?.sessionId ?? null;
    const nextSessionId = snapshot?.sessionId ?? null;
    recordReactUpdateSource(
      'gateway.syncActiveRequest',
      `sessionChanged=${previousSessionId !== nextSessionId} transport=${snapshot?.transport ?? 'none'}`,
    );
    activeRequestRef.current = snapshot;
    if (previousSessionId !== nextSessionId) setActiveStreamSessionId(nextSessionId);
    persistActiveStreamSnapshot(snapshot);
  }, []);

  const attachToActiveStream = useCallback(
    async (
      sessionId: string,
      callbacks: StreamCallbacks,
      localCursor?: number | null,
    ): Promise<AttachActiveStreamResult> => {
      if (!token) {
        return { status: 'transport_failed' };
      }

      const gatewayUrl = useAuthStore.getState().gatewayUrl;
      const sessionsClient = createSessionsClient(gatewayUrl);
      recordReactUpdateSource('gateway.attachToActiveStream', 'start');
      closeTransports();
      const attachGeneration = streamGenerationRef.current;
      const controller = new AbortController();
      attachControllerRef.current = controller;
      return await attachActiveStreamSession({
        signal: controller.signal,
        isCurrentAttempt: () =>
          !controller.signal.aborted && streamGenerationRef.current === attachGeneration,
        callbacks,
        clearCallbacks: () => {
          callbacksRef.current = null;
        },
        closeExistingTransports: () => {
          console.log('[ATTACH] closeExistingTransports gen:', streamGenerationRef.current);
        },
        gatewayUrl,
        getCurrentActiveRequest: () => activeRequestRef.current,
        getCurrentEventSource: () => sseRef.current,
        hasOpenTransports: () => Boolean(wsRef.current || sseRef.current),
        isStopRequested: () => stopRequestedRef.current,
        localCursor: localCursor ?? null,
        resetStopRequested: () => {
          stopRequestedRef.current = false;
        },
        sessionId,
        sessionsClient,
        setCallbacks: (nextCallbacks) => {
          callbacksRef.current = nextCallbacks;
        },
        setCurrentEventSource: (eventSource) => {
          sseRef.current = eventSource as EventSource | null;
        },
        syncActiveRequest,
        token: token ?? '',
      });
    },
    [closeTransports, token],
  );

  const stopStream = useCallback(async (): Promise<boolean> => {
    const activeRequest = activeRequestRef.current;
    if (!activeRequest || !token) {
      return false;
    }

    const localSend = localStreamSendRef.current;
    const ownsSend = localSend?.clientRequestId === activeRequest.clientRequestId;
    if (ownsSend && !localSend.dispatched) {
      localSend.cancel();
      return true;
    }

    // 用户已明确停止：取消待触发的 SSE 自动重连，避免停止后又被重试拉活。
    if (!ownsSend) clearSseRetryTimer();
    stopRequestedRef.current = true;
    const gatewayUrl = useAuthStore.getState().gatewayUrl;
    const sessionsClient = createSessionsClient(gatewayUrl);
    const generation = streamGenerationRef.current;
    const stillOwnsRequest = () =>
      streamGenerationRef.current === generation &&
      activeRequestRef.current?.clientRequestId === activeRequest.clientRequestId;
    const requestStop = () =>
      sessionsClient.stopStream(token, activeRequest.sessionId, activeRequest.clientRequestId);
    let stopped = false;
    try {
      stopped = await requestStop();
      if (ownsSend && activeRequest.lastSeq === 0) {
        // 停止绑定原请求；切换会话仅放弃本地传输，不撤销停止意图。
        for (const delay of EARLY_STOP_RETRY_DELAYS_MS) {
          if (stopped || localSend.isSettled()) break;
          await new Promise<void>((resolve) => setTimeout(resolve, delay));
          if (localSend.isSettled()) break;
          stopped = await requestStop();
        }
      }

      // 失去本地流的控制权不代表网关已停止；也不能用旧回包清理新流。
      if (!stillOwnsRequest()) {
        return (
          stopped ||
          (ownsSend && localSend.isSettled()) ||
          (streamGenerationRef.current === generation && activeRequestRef.current === null)
        );
      }
      if (ownsSend) {
        if (stopped) {
          localSend.stopConfirmed = true;
          clearSseRetryTimer();
          if (!wsRef.current && !sseRef.current) localSend.cancel();
        }
      } else if (!stopped || (!wsRef.current && !sseRef.current)) {
        syncActiveRequest(null);
        stopRequestedRef.current = false;
        callbacksRef.current = null;
      }

      return stopped;
    } finally {
      // 网关未确认停止时保留本地句柄，用户仍可以重试精确停止。
      if (!stopped && stillOwnsRequest()) {
        stopRequestedRef.current = false;
        if (ownsSend) localSend.resumeFallback();
      }
    }
  }, [clearSseRetryTimer, syncActiveRequest, token]);

  const getActiveStreamSessionId = useCallback((): string | null => {
    return activeStreamSessionId;
  }, [activeStreamSessionId]);

  const getActiveStreamClientRequestId = useCallback((): string | null => {
    return activeRequestRef.current?.clientRequestId ?? null;
  }, []);

  const getActiveStreamLastSeq = useCallback((): number | null => {
    return activeRequestRef.current?.lastSeq ?? null;
  }, []);

  const stream = useCallback(
    (sessionId: string, message: string, callbacks: StreamCallbacks) => {
      closeTransports();
      callbacksRef.current = callbacks;
      const streamGeneration = streamGenerationRef.current;

      const gatewayUrl = useAuthStore.getState().gatewayUrl;
      const clientRequestId = createRandomUuid();
      syncActiveRequest({
        clientRequestId,
        lastSeq: 0,
        sessionId,
        startedAt: Date.now(),
        transport: 'ws',
      });
      stopRequestedRef.current = false;
      const model = callbacks.model ?? 'default';
      const agentId = callbacks.agentId?.trim() || undefined;
      const providerId = callbacks.providerId;
      const displayMessage = callbacks.displayMessage;
      const dialogueMode = callbacks.dialogueMode;
      const thinkingEnabled = callbacks.thinkingEnabled;
      const reasoningEffort = callbacks.reasoningEffort;
      const webSearchEnabled = callbacks.webSearchEnabled === true;
      const yoloMode = callbacks.yoloMode === true;
      const inputParts = callbacks.inputParts
        ? stripOversizedInlineImageUrls(callbacks.inputParts)
        : undefined;
      const wsBase = gatewayUrl.replace(/^https/, 'wss').replace(/^http/, 'ws');
      const wsUrl = `${wsBase}/sessions/${sessionId}/stream?token=${encodeURIComponent(token ?? '')}`;

      wsRef.current?.close();
      sseRef.current?.close();
      clearSseRetryTimer();

      let settled = false;
      let fallbackStarted = false;
      let fallbackDeferredByStop = false;
      // SSE 回退的有界重连状态（见 SSE_FALLBACK_RETRY_DELAYS_MS 注释）。
      let sseAttempt = 0;
      let sseOpened = false;
      const deliveredEventIds = new Set<string>();
      // §0.153: chat-WS half-open liveness probe state (scoped to this stream).
      let livenessTimer: ReturnType<typeof setInterval> | null = null;
      let lastServerActivityAt = 0;
      /**
       * 服务端是否回过一次 `pong`。
       *
       * 只用于诊断：为空说明「心跳探针从未被服务端确认」，此时 40s 静默超时关闭
       * 属于**误判断开**（服务端只是不会回 pong），而不是真的半开连接。下次再出现
       * 「老是断开」时，打印这一项就能区分是网络问题还是协议对端缺失。
       */
      let pongReceived = false;
      const stopLivenessProbe = () => {
        if (livenessTimer) {
          clearInterval(livenessTimer);
          livenessTimer = null;
        }
      };

      const cleanup = () => {
        stopLivenessProbe();
        clearSseRetryTimer();
        wsRef.current?.close();
        sseRef.current?.close();
        wsRef.current = null;
        sseRef.current = null;
        callbacksRef.current = null;
        localStreamSendRef.current = null;
        syncActiveRequest(null);
        stopRequestedRef.current = false;
      };

      const localSend = {
        clientRequestId,
        dispatched: false,
        stopConfirmed: false,
        isSettled: () => settled,
        cancel: () => {
          settled = true;
          cleanup();
          callbacks.onDone('cancelled');
        },
        resumeFallback: () => {
          if (!fallbackDeferredByStop) return;
          fallbackDeferredByStop = false;
          startSse();
        },
      };
      localStreamSendRef.current = localSend;

      /**
       * 「请求在发出去之前就被更新的世代接管」的兜底。
       *
       * payload 只在 `ws.onopen` 里发。若在 `new WebSocket()` → `onopen` 之间世代号
       * 被推进（`closeTransports()`，典型来源是上一个会话 attach 传输的收尾），旧实现
       * 在 onopen / startSse 里静默 `return`：消息没发出去、`settled` 仍为 false、界面
       * 永远停在「等待接收」，而网关连一条用户消息都没有（刷新后对话是空的）。
       * 「没发出去」是必须让用户知道的状态，不能静默吞掉。
       *
       * 只在 `localSend.dispatched === false` 时上报：已发出的请求由新世代（attach /
       * 重放）负责续接，冒充错误会把正常接管显示成失败。这里也不做 `cleanup()`——
       * 传输与活跃流快照此刻可能已归新世代，不能反手清掉。
       */
      const failUndispatchedRequest = (): boolean => {
        if (settled || localSend.dispatched) return false;
        if (streamGenerationRef.current === streamGeneration) return false;
        // 用户已主动停止：走停止收尾，不额外报错。
        if (stopRequestedRef.current) return false;
        settled = true;
        stopLivenessProbe();
        callbacks.onError(
          'STREAM_NOT_SENT',
          STREAM_CLIENT_ERROR_MESSAGES.streamNotSent,
          `stream generation ${streamGeneration} superseded by ${streamGenerationRef.current} before dispatch`,
        );
        return true;
      };

      const dispatchChunk = createGatewayChunkDispatcher({
        callbacks,
        deliveredEventIds,
        isSettled: () => settled,
        onDoneChunk: (chunk) => {
          settled = true;
          cleanup();
          callbacks.onEvent?.(chunk);
          callbacks.onDone(
            chunk.stopReason,
            chunk.agentId,
            chunk.cancellation,
            chunk.upstreamSummary,
          );
        },
        onErrorChunk: (chunk) => {
          // 流内非终态错误（如单次工具调用被上游丢弃）：只透传提示，不结算、不断连，
          // 让后续 delta / tool_call / done 照常渲染。按终态处理会把仍在后台运行的
          // 会话误显示为「已结束」，后续内容只能靠刷新后 attach 补齐。
          if (isNonTerminalStreamErrorCode(chunk.code)) {
            callbacks.onEvent?.(chunk);
            return;
          }
          settled = true;
          cleanup();
          if (isCancellationStreamCode(chunk.code)) {
            const cancelledChunk: StreamDoneChunk = {
              type: 'done',
              stopReason: 'cancelled',
              ...(chunk.upstreamSummary ? { upstreamSummary: chunk.upstreamSummary } : {}),
            };
            callbacks.onEvent?.(cancelledChunk);
            callbacks.onDone('cancelled', undefined, undefined, chunk.upstreamSummary);
            return;
          }
          callbacks.onEvent?.(chunk);
          callbacks.onError(chunk.code, chunk.message, chunk.technicalDetail);
        },
      });
      const handleChunk = (chunk: StreamChunk | RunEvent) => {
        if (settled || streamGenerationRef.current !== streamGeneration) return;
        const cursor = readGatewayCursor(chunk);
        const activeRequest = activeRequestRef.current;
        if (
          cursor &&
          activeRequest?.clientRequestId === cursor.clientRequestId &&
          cursor.seq > activeRequest.lastSeq
        ) {
          // 在事件分发前推进游标。分发会触发 React 更新甚至页面重挂载，
          // 若此时仍保存 0，新的 attach 会从头重放已展示的 thinking/tool/text。
          syncActiveRequest({
            ...activeRequest,
            lastSeq: cursor.seq,
          });
        }
        dispatchChunk(chunk);
      };

      const startSse = () => {
        if (fallbackStarted || settled) {
          console.log(
            '[STREAM] startSse skipped: fallback=',
            fallbackStarted,
            'settled=',
            settled,
            'gen=',
            streamGeneration,
            'current=',
            streamGenerationRef.current,
          );
          return;
        }
        if (streamGenerationRef.current !== streamGeneration) {
          console.log(
            '[STREAM] startSse skipped: fallback=',
            fallbackStarted,
            'settled=',
            settled,
            'gen=',
            streamGeneration,
            'current=',
            streamGenerationRef.current,
          );
          // 世代号已变：要么请求已发出（交给新世代续接），要么根本没发出。
          // 后者必须显式结算成错误，不能静默放弃回退。
          failUndispatchedRequest();
          return;
        }
        if (stopRequestedRef.current) {
          fallbackDeferredByStop = true;
          return;
        }
        fallbackStarted = true;
        void (async () => {
          // 回退打开前取最新 token（必要时单飞刷新），避免长回合里闭包 token
          // 过期导致 EventSource 401 硬失败——那会直接抛「SSE 连接异常」。
          const sseToken = await resolveFreshStreamToken(token);
          // token 解析（可能包含一次刷新网络往返）期间流可能已被接管 / 停止：
          // 快照被清空或已指向别的 clientRequestId 时不得再打开回退连接，
          // 否则停止后的会话会被重新拉活、并从头重放已展示的事件。
          if (
            settled ||
            streamGenerationRef.current !== streamGeneration ||
            activeRequestRef.current?.clientRequestId !== clientRequestId
          ) {
            return;
          }
          if (stopRequestedRef.current) {
            fallbackStarted = false;
            fallbackDeferredByStop = true;
            return;
          }
          console.log(
            '[STREAM] startSse fallback initiated for session',
            sessionId,
            'attempt=',
            sseAttempt,
          );
          const requestedAfterSeq =
            activeRequestRef.current?.clientRequestId === clientRequestId
              ? activeRequestRef.current.lastSeq
              : 0;
          if (activeRequestRef.current) {
            syncActiveRequest({
              ...activeRequestRef.current,
              transport: 'sse',
            });
          }
          const params = new URLSearchParams({
            ...(agentId ? { agentId } : {}),
            ...(dialogueMode ? { dialogueMode } : {}),
            ...(displayMessage ? { displayMessage } : {}),
            ...(inputParts ? { inputParts: JSON.stringify(inputParts) } : {}),
            message,
            model,
            ...(providerId ? { providerId } : {}),
            clientRequestId,
            afterSeq: String(requestedAfterSeq),
            token: sseToken,
            webSearchEnabled: webSearchEnabled ? '1' : '0',
            yoloMode: yoloMode ? '1' : '0',
            ...(thinkingEnabled !== undefined
              ? { thinkingEnabled: thinkingEnabled ? '1' : '0' }
              : {}),
            ...(reasoningEffort ? { reasoningEffort } : {}),
          });
          const es = new EventSource(
            `${gatewayUrl}/sessions/${sessionId}/stream/sse?${params.toString()}`,
          );
          localSend.dispatched = true;
          sseRef.current = es;
          es.onopen = () => {
            sseOpened = true;
          };
          es.onmessage = (event) => {
            const chunk = safeParseGatewayEventData<StreamChunk | RunEvent>({
              rawData: event.data as string,
              invalidCode: 'SSE_INVALID_PAYLOAD',
              invalidMessage: STREAM_CLIENT_ERROR_MESSAGES.sseInvalidPayload,
              onError: (code, message) => {
                if (!settled && streamGenerationRef.current === streamGeneration) {
                  settled = true;
                  cleanup();
                  callbacks.onError(code, message);
                }
              },
            });
            if (!chunk) {
              return;
            }
            handleChunk(chunk);
          };
          es.onerror = () => {
            console.log(
              '[STREAM] SSE onerror: settled=',
              settled,
              'gen=',
              streamGeneration,
              'current=',
              streamGenerationRef.current,
              'stopReq=',
              stopRequestedRef.current,
              'attempt=',
              sseAttempt,
            );
            if (settled || streamGenerationRef.current !== streamGeneration) {
              return;
            }
            // 统一由下面的退避重试接管重连：浏览器对已关闭的 EventSource
            // 不会再自动重连，而重连必须携带新 token 与最新 afterSeq 游标
            // （网关支持按 clientRequestId + afterSeq 重放，不会重复执行）。
            es.close();
            if (sseRef.current === es) {
              sseRef.current = null;
            }
            if (stopRequestedRef.current) {
              if (localSend.stopConfirmed) localSend.cancel();
              else {
                fallbackStarted = false;
                fallbackDeferredByStop = true;
              }
              return;
            }
            // 同一次失败的连接可能派发多次 onerror（浏览器重连尝试）；已排期
            // 重试时直接忽略，避免覆盖定时器引用造成重复重连。
            if (sseRetryTimerRef.current !== null) {
              return;
            }
            const retryDelay = SSE_FALLBACK_RETRY_DELAYS_MS[sseAttempt];
            if (retryDelay !== undefined) {
              sseAttempt += 1;
              sseRetryTimerRef.current = setTimeout(() => {
                sseRetryTimerRef.current = null;
                fallbackStarted = false;
                startSse();
              }, retryDelay);
              return;
            }
            settled = true;
            cleanup();
            callbacks.onError(
              'SSE_ERROR',
              'SSE 连接异常。',
              describeSseConnectionFailure({
                attempts: sseAttempt,
                gatewayUrl,
                opened: sseOpened,
                sessionId,
              }),
            );
          };
        })();
      };

      try {
        const ws = new WebSocket(wsUrl);
        wsRef.current = ws;

        ws.onopen = () => {
          if (settled || fallbackStarted) {
            return;
          }
          if (failUndispatchedRequest()) {
            // 这条 socket 已无人认领：关闭，别留孤儿连接。
            try {
              ws.close();
            } catch {
              /* already closing/closed */
            }
            return;
          }
          ws.send(
            JSON.stringify({
              ...(agentId ? { agentId } : {}),
              ...(dialogueMode ? { dialogueMode } : {}),
              ...(displayMessage ? { displayMessage } : {}),
              ...(inputParts ? { inputParts } : {}),
              message,
              model,
              ...(providerId ? { providerId } : {}),
              clientRequestId,
              ...(thinkingEnabled !== undefined ? { thinkingEnabled } : {}),
              ...(reasoningEffort ? { reasoningEffort } : {}),
              webSearchEnabled,
              yoloMode,
            }),
          );
          localSend.dispatched = true;
          // §0.153: arm the half-open liveness probe. The server answers our
          // `{type:'ping'}` with `pong` and emits chunks during a live turn;
          // if NOTHING arrives within the tolerance window the socket is
          // presumed half-open (server vanished without a FIN) and we close it
          lastServerActivityAt = Date.now();
          stopLivenessProbe();
          livenessTimer = setInterval(() => {
            if (settled || streamGenerationRef.current !== streamGeneration) {
              stopLivenessProbe();
              return;
            }
            if (ws.readyState !== WebSocket.OPEN) return;
            const action = resolveChatWsLivenessAction({
              msSinceLastServerActivity: Date.now() - lastServerActivityAt,
            });
            if (action === 'reconnect') {
              // Server silent past tolerance → presume half-open. Closing runs
              // the onclose handler, which falls back to SSE (idempotent).
              console.warn('[STREAM] WS liveness timeout, closing socket', {
                msSinceLastServerActivity: Date.now() - lastServerActivityAt,
                pongReceived,
                sessionId,
              });
              stopLivenessProbe();
              try {
                ws.close();
              } catch {
                /* already closing/closed */
              }
              return;
            }
            try {
              ws.send(JSON.stringify({ type: 'ping' }));
            } catch {
              stopLivenessProbe();
              try {
                ws.close();
              } catch {
                /* noop */
              }
            }
          }, CHAT_WS_CLIENT_PING_INTERVAL_MS);
        };

        ws.onmessage = (event) => {
          // Any frame proves the server is alive — refresh the watchdog.
          lastServerActivityAt = Date.now();
          const chunk = safeParseGatewayEventData<StreamChunk | RunEvent>({
            rawData: event.data as string,
            invalidCode: 'WS_INVALID_PAYLOAD',
            invalidMessage: STREAM_CLIENT_ERROR_MESSAGES.wsInvalidPayload,
            onError: (code, message) => {
              if (!settled && streamGenerationRef.current === streamGeneration) {
                settled = true;
                cleanup();
                callbacks.onError(code, message);
              }
            },
          });
          if (!chunk) {
            return;
          }
          // §0.153: swallow the liveness `pong` (it already refreshed activity
          // above) so it is never forwarded to consumers as a stream event.
          if ((chunk as { type?: unknown }).type === 'pong') {
            pongReceived = true;
            return;
          }
          handleChunk(chunk);
        };

        ws.onerror = () => {
          console.log(
            '[STREAM] WS onerror: gen=',
            streamGeneration,
            'current=',
            streamGenerationRef.current,
          );
          ws.close();
          if (streamGenerationRef.current === streamGeneration) {
            startSse();
            return;
          }
          // 握手失败 + 世代号已变：onclose 也会命中同一判定，这里显式兜一次，
          // 避免部分浏览器在 CONNECTING 阶段 close 时不派发 onclose。
          failUndispatchedRequest();
        };

        ws.onclose = () => {
          console.log(
            '[STREAM] WS onclose: settled=',
            settled,
            'gen=',
            streamGeneration,
            'current=',
            streamGenerationRef.current,
            'stopReq=',
            stopRequestedRef.current,
          );
          if (settled) {
            return;
          }
          // 世代号已变：本流要么已发出（新世代负责续接），要么就此被丢弃。
          // 后者必须显式报错，否则界面会一直停在「等待接收」。
          if (streamGenerationRef.current !== streamGeneration) {
            failUndispatchedRequest();
            return;
          }
          stopLivenessProbe();
          if (wsRef.current === ws) wsRef.current = null;
          if (stopRequestedRef.current) {
            if (localSend.stopConfirmed) localSend.cancel();
            else startSse();
            return;
          }
          startSse();
        };
      } catch {
        startSse();
      }
    },
    [clearSseRetryTimer, closeTransports, syncActiveRequest, token],
  );

  return useMemo(
    () => ({
      attachToActiveStream,
      clearActiveStreamSnapshot: () => syncActiveRequest(null),
      closeTransports,
      getActiveStreamClientRequestId,
      getActiveStreamLastSeq,
      getActiveStreamSessionId,
      stream,
      stopStream,
    }),
    [
      attachToActiveStream,
      closeTransports,
      getActiveStreamClientRequestId,
      getActiveStreamLastSeq,
      getActiveStreamSessionId,
      stream,
      stopStream,
      syncActiveRequest,
    ],
  );
}
