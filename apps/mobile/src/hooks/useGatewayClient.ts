import { useRef, useEffect, useCallback } from 'react';
import type { DialogueMode, InputImageContent, RunEvent } from '@openAwork/shared';
import { createRandomUuid } from '@openAwork/web-client';
import { extractRuntimeTextDelta, extractRuntimeThinkingDelta } from '../chat/chat-message-content';
import {
  consumeAttachSseFrames,
  resolveAttachAfterSeq,
} from '../screens/chat-screen/stream-attach';
import type {
  AttachActiveStreamSnapshot,
  AttachDelivery,
} from '../screens/chat-screen/stream-attach';

export type ActivityEvent =
  | { kind: 'tool_start'; id: string; name: string }
  | {
      kind: 'tool_result';
      id: string;
      name: string;
      isError: boolean;
      output?: string;
      reason?: string;
    }
  | {
      kind: 'task_update';
      id: string;
      name: string;
      status: 'running' | 'done' | 'error';
      assignedAgent?: string;
      reason?: string;
      sessionId?: string;
      output?: string;
    };

export type StreamHandlers = {
  onDelta: (delta: string) => void;
  onDone: (stopReason: string) => void;
  onError: (code: string, message: string) => void;
  onConnected?: () => void;
  onActivity?: (event: ActivityEvent) => void;
  /**
   * 运行途中被插入的用户消息（待发队列「立刻发送」）。
   *
   * 与 `onDelta` 的方向相反——它属于**用户**，不属于助手输出。漏接这一条的表现是
   * 「模型开始回应一句界面上从没出现过的话」（`dispatchChunk` 没有匹配分支时静默丢弃）。
   *
   * `messageId` 是 `message_v2` 主键，消费方必须按它去重：同一轮重连 / 重放时，
   * 同一条消息可能被再次投递。
   */
  onUserMessage?: (event: { messageId: string; text: string; queueItemId?: string }) => void;
  onThinkingDelta?: (delta: string) => void;
};

export type StreamOptions = {
  agentId?: string;
  displayMessage?: string;
  dialogueMode?: DialogueMode;
  inputParts?: InputImageContent[];
  maxTokens?: number;
  model?: string;
  temperature?: number;
  yoloMode?: boolean;
};

/**
 * Upper bound on payloads buffered while the socket is not yet OPEN. The
 * buffer keeps sends fired during CONNECTING from being lost, but if the
 * gateway is unreachable the socket never opens and a chatty caller (rapid
 * retries, automated resends) would otherwise grow this array without limit
 * — an unbounded client-side memory leak. When the cap is exceeded we drop
 * the oldest queued payload (FIFO eviction): the most recent send intent is
 * the one worth keeping, and the stale head was already superseded.
 */
const MAX_PENDING_PAYLOADS = 64;

/**
 * 把一条 `RunEvent` 分派给流回调，返回 `true` 表示这是**终态**事件。
 *
 * 为什么提到模块级：WS 传输（`connect`）与 attach 传输（`attach`）消费的是同一个
 * `RunEvent` 联合，两个分支各自写一份 switch 必然漂移——新增一种事件（如
 * `user_message`）时改了 WS 忘了 attach，表现就是「自己发起的流正常、接入别人正在
 * 跑的流少一段内容」，而且两边都编译通过。分派规则只许有这一份。
 */
function dispatchRunEvent(chunk: RunEvent, handlers: StreamHandlers): boolean {
  if (chunk.type === 'text_delta') {
    handlers.onDelta(extractRuntimeTextDelta(chunk.delta));
  } else if (chunk.type === 'thinking_delta') {
    handlers.onThinkingDelta?.(extractRuntimeThinkingDelta(chunk.delta));
  } else if (chunk.type === 'user_message') {
    // 运行途中被插入的用户消息（待发队列「立刻发送」）。它属于**用户**方向，
    // 绝不能落到 `onDelta`（那会把用户的话当成助手输出去累加）。
    // 没有匹配分支时是被静默丢弃的 —— 这正是移动端「模型在回应一句界面上
    // 从没出现过的话」的成因。
    handlers.onUserMessage?.({
      messageId: chunk.messageId,
      text: chunk.text,
      ...(chunk.queueItemId ? { queueItemId: chunk.queueItemId } : {}),
    });
  } else if (chunk.type === 'done') {
    handlers.onDone(chunk.stopReason);
    return true;
  } else if (chunk.type === 'error') {
    handlers.onError(chunk.code, chunk.message);
    return true;
  } else if (chunk.type === 'tool_call_delta') {
    handlers.onActivity?.({
      kind: 'tool_start',
      id: chunk.toolCallId,
      name: chunk.toolName,
    });
  } else if (chunk.type === 'tool_result') {
    handlers.onActivity?.({
      kind: 'tool_result',
      id: chunk.toolCallId,
      name: chunk.toolName,
      isError: chunk.isError,
      reason: chunk.reason,
      output:
        typeof chunk.output === 'string'
          ? chunk.reason === 'timeout'
            ? `原因：超时 · ${chunk.output}`
            : chunk.output
          : chunk.reason === 'timeout'
            ? '原因：超时'
            : undefined,
    });
  } else if (chunk.type === 'task_update') {
    handlers.onActivity?.({
      kind: 'task_update',
      id: chunk.taskId,
      name: chunk.assignedAgent ? `@${chunk.assignedAgent} · ${chunk.label}` : chunk.label,
      status:
        chunk.status === 'done'
          ? 'done'
          : chunk.status === 'failed' || chunk.status === 'cancelled'
            ? 'error'
            : 'running',
      assignedAgent: chunk.assignedAgent,
      reason: chunk.reason,
      sessionId: chunk.sessionId,
      output:
        chunk.errorMessage ??
        chunk.result ??
        (chunk.reason === 'timeout' ? '子任务执行超时。' : undefined) ??
        (chunk.status === 'cancelled' ? '子任务已取消。' : undefined),
    });
  }
  return false;
}

/** attach 的入参。 */
export type AttachOptions = {
  /**
   * 网关 `/stream/active` 给出的活跃流。
   *
   * 同步必填（而不是让传输层自己再查一次）：调用方已经查过才能做接入判定，这里
   * 再查一遍既多一次往返，也会让「判定用的流」与「实际接入的流」可能不是同一条。
   */
  activeStream: AttachActiveStreamSnapshot;
  /** 显式覆盖排他游标（排障 / 测试用）；缺省由本地游标与高水位推导。 */
  afterSeq?: number;
};

export class MobileGatewayClient {
  private ws: WebSocket | null = null;
  private pendingPayloads: string[] = [];
  private gatewayUrl: string;
  private token: string;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;
  private maxReconnectAttempts = 5;
  private handlers: StreamHandlers | null = null;
  private currentSessionId: string | null = null;
  /**
   * True once a terminal chunk (`done` / `error`, including the synthetic
   * close error below) has been delivered for the CURRENT turn. Reset when a
   * new turn starts (`connect` / `send`). Guards `onclose` so a socket that
   * dies without a terminal chunk still surfaces exactly one terminal event
   * instead of leaving the chat UI spinner hanging forever.
   */
  private terminalDispatched = false;
  /** attach 读取器的取消句柄；与 WS 完全独立（两条传输互不影响）。 */
  private attachController: AbortController | null = null;
  /** attach 是否已交付过终态事件（`done` / `error`），供 EOF 分支决定要不要补 `onDone`。 */
  private attachTerminalDispatched = false;
  /**
   * 本端已消费到的游标，按 `clientRequestId` 归属（只保留最近一条）。
   *
   * 这是 attach 排他游标的唯一来源：换了一条请求就必须回到 `null`，否则会把上一条
   * 请求的 seq 当成这一条的进度，接入点之后的内容被静默跳过。
   */
  private attachCursor: { clientRequestId: string; lastSeq: number } | null = null;

  constructor(gatewayUrl: string, token: string) {
    this.gatewayUrl = gatewayUrl;
    this.token = token;
  }

  connect(sessionId: string, handlers: StreamHandlers): void {
    this.currentSessionId = sessionId;
    this.handlers = handlers;
    this.terminalDispatched = false;
    this.openConnection(sessionId);
  }

  private openConnection(sessionId: string): void {
    const protocol = this.gatewayUrl.startsWith('https') ? 'wss' : 'ws';
    const base = this.gatewayUrl.replace(/^https?/, protocol);
    const WebSocketWithOptions = WebSocket as unknown as {
      new (
        url: string,
        protocols?: string | string[],
        options?: { headers?: Record<string, string> },
      ): WebSocket;
    };
    this.ws = new WebSocketWithOptions(`${base}/sessions/${sessionId}/stream`, undefined, {
      headers: { Authorization: `Bearer ${this.token}` },
    });

    this.ws.onopen = () => {
      this.reconnectAttempts = 0;
      // Flush every payload queued while CONNECTING; a single-slot buffer
      // would drop all but the last when sends fire back-to-back.
      if (this.pendingPayloads.length > 0) {
        const queued = this.pendingPayloads;
        this.pendingPayloads = [];
        for (const payload of queued) {
          this.ws?.send(payload);
        }
      }
      this.handlers?.onConnected?.();
    };

    this.ws.onmessage = (ev) => {
      if (!this.handlers) return;
      let chunk: RunEvent;
      try {
        chunk = JSON.parse(ev.data as string) as RunEvent;
      } catch {
        // A malformed frame must not throw out of the WS event loop and
        // tear the socket down; surface it as a structured error instead.
        this.handlers.onError('WS_INVALID_PAYLOAD', 'WebSocket 数据解析失败。');
        return;
      }
      try {
        this.dispatchChunk(chunk);
      } catch {
        // A consumer handler (React state setter on an unmounted screen,
        // etc.) throwing must not break the connection.
        this.handlers.onError('WS_HANDLER_ERROR', '消息处理回调异常。');
      }
    };

    this.ws.onclose = (ev) => {
      // Reconnect only for an unclean drop while we still have budget AND a
      // live session to resume into (a manual disconnect() nulls
      // currentSessionId, so a late close never resurrects the socket).
      const willReconnect =
        !ev.wasClean &&
        this.reconnectAttempts < this.maxReconnectAttempts &&
        this.currentSessionId !== null;
      if (willReconnect) {
        const delay = Math.min(1000 * 2 ** this.reconnectAttempts, 30000);
        this.reconnectAttempts++;
        this.reconnectTimer = setTimeout(() => {
          if (this.currentSessionId) this.openConnection(this.currentSessionId);
        }, delay);
        return;
      }
      // No further reconnect: a server-initiated clean close mid-turn (1001
      // going-away) or an exhausted reconnect budget would otherwise leave
      // the consumer stranded on a non-terminal state (mobile never
      // re-attaches to the in-flight run). Surface exactly one synthetic
      // terminal error so the chat UI can settle. Skipped when a terminal
      // chunk / WS_ERROR already fired, or after a manual disconnect (which
      // nulls handlers).
      if (this.handlers && !this.terminalDispatched) {
        this.terminalDispatched = true;
        this.handlers.onError('WS_CLOSED', 'WebSocket 连接已关闭。');
      }
    };

    this.ws.onerror = () => {
      this.terminalDispatched = true;
      this.handlers?.onError('WS_ERROR', 'WebSocket connection error');
    };
  }

  private dispatchChunk(chunk: RunEvent): void {
    if (!this.handlers) return;
    // 分派规则只有模块级 `dispatchRunEvent` 一份（attach 也用它），这里只负责
    // 把「终态」记到 WS 自己的状态上，供 `onclose` 判断要不要补一次合成的终止事件。
    if (dispatchRunEvent(chunk, this.handlers)) {
      this.terminalDispatched = true;
    }
  }

  /**
   * 接入**已在网关运行**的回合（`GET /sessions/:id/stream/attach`）。
   *
   * 与 `connect` 的分工：`connect` 是本端发消息、自己开一条 WS；`attach` 是本端中途
   * 加入一条已经在跑的流（App 切到后台、网络断开、用户离开又回来）。缺了它，移动端在
   * 这些场景下只能看到一个「什么都没在发生」的界面——而网关那边回合仍在跑。
   *
   * 为什么不用 EventSource：React Native 没有这个全局；RN 自带的 `fetch` 是 XHR 实现、
   * `response.body` 不能流式读，因此必须用 `expo/fetch`（原生流式 fetch），并延迟导入
   * （它在模块顶层就 requireNativeModule，纯逻辑测试加载不了）。
   */
  async attach(sessionId: string, handlers: StreamHandlers, options: AttachOptions): Promise<void> {
    // 单通道：重复接入会让同一批事件被两套回调各消费一遍（正文整段翻倍）。
    this.abortAttach();

    const controller = new AbortController();
    this.attachController = controller;
    this.attachTerminalDispatched = false;

    const { activeStream } = options;
    const localLastSeq =
      this.attachCursor !== null &&
      this.attachCursor.clientRequestId === activeStream.clientRequestId
        ? this.attachCursor.lastSeq
        : null;
    const afterSeq =
      options.afterSeq ??
      resolveAttachAfterSeq({ activeStreamLastSeq: activeStream.lastSeq, localLastSeq });
    // 先记下游标：即便一条事件都还没到又重连了一次，也从这里续，而不是从 0 重放。
    this.attachCursor = { clientRequestId: activeStream.clientRequestId, lastSeq: afterSeq };

    const params = new URLSearchParams({
      afterSeq: String(afterSeq),
      clientRequestId: activeStream.clientRequestId,
      token: this.token,
    });
    const url = `${this.gatewayUrl}/sessions/${sessionId}/stream/attach?${params.toString()}`;

    try {
      const expoFetch = await import('expo/fetch');
      const response = await expoFetch.fetch(url, {
        headers: { Accept: 'text/event-stream' },
        signal: controller.signal,
      });
      if (!response.ok) {
        // 409 = 网关判定「请求的流已不再活动」：回合刚好结束，属正常终态，不刷红条
        //（调用方接入前已经查过 activeStream，这里只是竞态）。其余状态码是真故障。
        if (response.status !== 409) {
          handlers.onError('ATTACH_REJECTED', `接入实时流失败（HTTP ${response.status}）。`);
        }
        this.abortAttach();
        return;
      }
      const body = response.body;
      if (!body) {
        handlers.onError('ATTACH_STREAM_UNAVAILABLE', '当前网络环境无法读取实时流。');
        this.abortAttach();
        return;
      }

      const decoder = new TextDecoder();
      const reader = body.getReader();
      let buffer = '';
      // 连接建立后才通知上层：占位气泡与忙态放在 `onConnected` 里建，接入失败就不会
      // 留下一个永远空转的助手气泡。
      handlers.onConnected?.();

      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const parsed = consumeAttachSseFrames(buffer);
        buffer = parsed.rest;
        for (const delivery of parsed.deliveries) {
          if (this.deliverAttachedEvent(delivery, activeStream.clientRequestId, handlers)) {
            // 终态：网关可能仍挂着连接等心跳，本端没必要再读。
            this.abortAttach();
            return;
          }
        }
      }

      // 服务端正常 EOF（重放完 `attach-replay-end` 后关闭，或本轮刚终结）。不当错误，
      // 但要补一次 `onDone` 让占位气泡定稿——否则上层的「运行中」永远停在 true，
      // 输入框再也发不出消息。
      if (!this.attachTerminalDispatched) {
        this.attachTerminalDispatched = true;
        handlers.onDone('completed');
      }
      this.abortAttach();
    } catch {
      // 主动 detach 会让 `read()` 抛错：那是正常收尾，不是故障。
      if (controller.signal.aborted) return;
      // 其余情况（网络中断 / 消费方回调抛错）必须把读取器关掉：连接挂着却再没人读它，
      // 就是一条会静默涨的内存 + 网络占用。
      this.abortAttach();
      handlers.onError('ATTACH_STREAM_DISCONNECTED', '实时流连接已中断，请重新进入会话。');
    }
  }

  /** 掐断 attach 读取器（不影响 WS 连接）。 */
  detach(): void {
    this.abortAttach();
  }

  private abortAttach(): void {
    const controller = this.attachController;
    this.attachController = null;
    if (controller !== null) {
      controller.abort();
    }
  }

  /**
   * 交付一条 attach 事件，返回 `true` 表示终态。
   *
   * 排他游标在这里收口：`seq <= 本地游标` 的行是「本端已经有的边界行」，重连时网关
   * 仍可能补发它；不丢弃就会把同一段正文 / 思考再拼一遍。
   */
  private deliverAttachedEvent(
    delivery: AttachDelivery,
    clientRequestId: string,
    handlers: StreamHandlers,
  ): boolean {
    if (delivery.seq !== null) {
      const cursor = this.attachCursor;
      if (
        cursor !== null &&
        cursor.clientRequestId === clientRequestId &&
        delivery.seq <= cursor.lastSeq
      ) {
        return false;
      }
      this.attachCursor = {
        clientRequestId,
        lastSeq: Math.max(cursor?.lastSeq ?? 0, delivery.seq),
      };
    }
    const terminal = dispatchRunEvent(delivery.event, handlers);
    if (terminal) {
      this.attachTerminalDispatched = true;
    }
    return terminal;
  }

  send(message: string, options: StreamOptions = {}): void {
    // A send begins a new turn; allow onclose to surface a terminal event again.
    this.terminalDispatched = false;
    const agentId = options.agentId?.trim() || undefined;
    const dialogueMode = options.dialogueMode;
    const payload = JSON.stringify({
      ...(agentId ? { agentId } : {}),
      clientRequestId: createRandomUuid(),
      ...(options.displayMessage ? { displayMessage: options.displayMessage } : {}),
      ...(dialogueMode ? { dialogueMode } : {}),
      ...(options.inputParts ? { inputParts: options.inputParts } : {}),
      ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
      ...(options.model ? { model: options.model } : {}),
      ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
      message,
      ...(options.yoloMode !== undefined ? { yoloMode: options.yoloMode } : {}),
    });

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(payload);
      return;
    }

    this.pendingPayloads.push(payload);
    // Evict oldest entries if the socket stayed un-OPEN long enough to
    // overflow the buffer (gateway unreachable / never connected).
    while (this.pendingPayloads.length > MAX_PENDING_PAYLOADS) {
      this.pendingPayloads.shift();
    }
  }

  disconnect(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.ws?.close(1000, 'user disconnect');
    this.ws = null;
    this.handlers = null;
    this.currentSessionId = null;
    this.pendingPayloads = [];
    // attach 是另一条独立的读取器：只掐 WS 会把它连 AbortController 一起泄漏，
    // 屏幕卸载后仍在往已卸载的回调里写（useGatewayClient 的 cleanup 走的就是这里）。
    this.abortAttach();
  }

  get isConnected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }
}

export function useGatewayClient(gatewayUrl: string, token: string | null) {
  const clientRef = useRef<MobileGatewayClient | null>(null);

  useEffect(() => {
    if (!token) return;
    clientRef.current = new MobileGatewayClient(gatewayUrl, token);
    return () => {
      clientRef.current?.disconnect();
      clientRef.current = null;
    };
  }, [gatewayUrl, token]);

  const stream = useCallback(
    (sessionId: string, message: string, handlers: StreamHandlers, options: StreamOptions = {}) => {
      const client = clientRef.current;
      if (!client) return;
      client.connect(sessionId, handlers);
      client.send(message, options);
    },
    [],
  );

  const disconnect = useCallback(() => {
    clientRef.current?.disconnect();
  }, []);

  /** 接入已在运行的回合；结果通过 handlers 的 onConnected / onError 表达。 */
  const attach = useCallback(
    (sessionId: string, handlers: StreamHandlers, options: AttachOptions) => {
      void clientRef.current?.attach(sessionId, handlers, options);
    },
    [],
  );

  const detach = useCallback(() => {
    clientRef.current?.detach();
  }, []);

  return { stream, disconnect, attach, detach };
}
