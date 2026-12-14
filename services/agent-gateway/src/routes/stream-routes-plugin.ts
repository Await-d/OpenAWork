import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { RunEvent } from '@openAwork/shared';
import type { WebSocket } from '@fastify/websocket';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { WorkflowLogger, createRequestContext } from '@openAwork/logger';
import type { JwtPayload } from '../infra/auth.js';
import { requireAuth } from '../infra/auth.js';
import { sqliteGet } from '../infra/db.js';
import { logGatewayWarn } from '../infra/gateway-logger.js';
import { heldSessionCompactionCache } from '../compaction/held-session-compaction-cache.js';
import { writeAuditLog } from '../infra/audit-log.js';
import {
  handleStreamRequest,
  loadSessionContext,
  stopStreamSchema,
  createExternalStreamRequestSchema,
  createStreamErrorChunk,
} from './stream.js';
import { formatStreamRequestIssues } from './stream-request-issues.js';
import { encodeStreamEvent } from './stream-sse-encoder.js';
import {
  buildRunEventEnvelope,
  deriveRunEventBookend,
  isStreamEndingRunEvent,
} from '../session/run-event-envelope.js';
import {
  getRunEventRunId,
  getLatestSessionRunEventSeqByRequest,
  subscribeSessionRunEvents,
} from '../session/session-run-events.js';
import {
  createRunEventReplayReader,
  getLatestRequestRunEvent,
  type ReplayEvent,
} from '../session/session-run-event-replay.js';
import { runAttachEventStream } from './attach-event-stream.js';
import { RunEventSizeError } from '../session/run-event-size-budget.js';
import {
  clearSessionRuntimeThread,
  getFreshSessionRuntimeThread,
} from '../session/session-runtime-thread-store.js';
import {
  stopAnyInFlightStreamRequestForSession,
  stopInFlightStreamRequest,
  stopRuntimeExecutionHandleForSession,
} from './stream-cancellation.js';
import { reconcileSessionRuntime } from '../session/session-runtime-reconciler.js';
import { markSessionStoppedByUser } from '../session/session-stop-state.js';
import { expireActionableNotificationsForSession } from '../session/notification-store.js';
import {
  cancelPendingPermissionRequestsByClientRequest,
  cancelPendingPermissionRequestsForSession,
} from './permissions.js';
import {
  cancelPendingQuestionRequestsByClientRequest,
  cancelPendingQuestionRequestsForSession,
} from './questions.js';
import { installWsHeartbeat } from './ws-heartbeat.js';
import { withReplayRound } from '../session/replay-round.js';

export const STREAM_PLUGIN_ERROR_MESSAGES = {
  invalidJson: '请求数据不是合法 JSON。',
  invalidRequest: '请求参数无效。',
  requestedStreamInactive: '请求的流已不再处于活动状态。',
  sseClientDisconnected: '客户端在流式传输过程中断开 SSE 连接。',
  wsStreamError: 'WebSocket 流式响应处理中断，请稍后重试。',
  sseStreamError: 'SSE 流式响应处理中断，请稍后重试。',
} as const;

const streamAttachQuerySchema = z.object({
  afterSeq: z.coerce.number().int().min(0).default(0),
  clientRequestId: z.string().trim().min(1),
  token: z.string().trim().min(1),
});

/**
 * Multi-attach schema: does NOT require clientRequestId.
 * Auto-discovers the session's active runtime thread and subscribes to ALL
 * run events for that session, regardless of which clientRequestId produced them.
 * Used by the team multi-session SSE manager to stream every running layer's
 * output in real time.
 */
const streamMultiAttachQuerySchema = z.object({
  afterSeq: z.coerce.number().int().min(0).default(0),
  token: z.string().trim().min(1),
});

export function buildSseClientDisconnectedAuditLog(input: {
  clientRequestId: string;
  sessionId: string;
}) {
  return {
    sessionId: input.sessionId,
    category: 'route' as const,
    sourceName: 'SSE_CLIENT_DISCONNECTED',
    requestId: input.clientRequestId,
    output: {
      code: 'SSE_CLIENT_DISCONNECTED',
      message: STREAM_PLUGIN_ERROR_MESSAGES.sseClientDisconnected,
    },
    isError: false,
  };
}

function parseSseCursorFromLastEventId(
  lastEventId: string | undefined,
  clientRequestId: string,
): number | null {
  if (!lastEventId) {
    return null;
  }

  const separatorIndex = lastEventId.lastIndexOf(':');
  if (separatorIndex === -1) {
    return null;
  }

  const rawRequestId = lastEventId.slice(0, separatorIndex);
  const rawSeq = lastEventId.slice(separatorIndex + 1);
  if (rawRequestId !== clientRequestId) {
    return null;
  }

  const parsedSeq = Number.parseInt(rawSeq, 10);
  return Number.isFinite(parsedSeq) && parsedSeq >= 0 ? parsedSeq : null;
}

function buildAttachRunEnvelope(input: { clientRequestId: string; event: RunEvent; seq: number }) {
  return buildRunEventEnvelope({
    aggregateId: getRunEventRunId(input.event) ?? input.clientRequestId,
    aggregateType: 'run',
    clientRequestId: input.clientRequestId,
    cursor: {
      clientRequestId: input.clientRequestId,
      seq: input.seq,
    },
    event: input.event,
    outputOffset: input.seq,
    seq: input.seq,
    timestamp: input.event.occurredAt ?? Date.now(),
  });
}

/**
 * Build an SSE envelope for multi-attach. Unlike buildAttachRunEnvelope, this
 * does not require a known clientRequestId — it uses whatever meta is available
 * from the event, or falls back to a synthetic id. The seq is the global
 * per-session row id (not per-clientRequestId), which is what the multi-attach
 * subscriber receives.
 */
function buildMultiAttachRunEnvelope(input: {
  event: RunEvent;
  seq: number;
  clientRequestId?: string;
}) {
  const clientRequestId = input.clientRequestId ?? getRunEventRunId(input.event) ?? 'multi-attach';
  return buildRunEventEnvelope({
    aggregateId: getRunEventRunId(input.event) ?? clientRequestId,
    aggregateType: 'run',
    clientRequestId,
    cursor: {
      clientRequestId,
      seq: input.seq,
    },
    event: input.event,
    outputOffset: input.seq,
    seq: input.seq,
    timestamp: input.event.occurredAt ?? Date.now(),
  });
}

export async function streamRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    '/sessions/:id/stream/stop',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const body = stopStreamSchema.safeParse(request.body);
      if (!body.success) {
        return reply.status(400).send({ error: '请求参数无效。', issues: body.error.issues });
      }

      const sessionId = (request.params as { id: string }).id;
      const sessionRow = sqliteGet<{ id: string }>(
        'SELECT id FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
        [sessionId, user.sub],
      );
      if (!sessionRow) {
        return reply.status(404).send({ error: '目标会话不存在。' });
      }

      const stopped = await stopInFlightStreamRequest({
        clientRequestId: body.data.clientRequestId,
        sessionId,
        userId: user.sub,
      });
      // 用户主动停止：在这里直接落标记，不依赖 `stream.ts` 的 abort catch——
      // 无在飞流时（`stopped === 0`）catch 根本不会执行，而那种场景恰恰是
      // 「会话已空闲时点停止，随后子代理完成把它重新拉起来」。
      markSessionStoppedByUser({ sessionId, userId: user.sub });
      // 停止 = 这一回合整段断掉：连带作废本回合的待审批 / 待回答交互。
      // 只中止流、不清理 pending 时，reconcile 会因为 pending 交互把会话永久
      // 留在 paused（现象：停止后审批卡仍挂着，停止与审批互相卡住）。
      const cancelledPermissions = cancelPendingPermissionRequestsByClientRequest({
        clientRequestId: body.data.clientRequestId,
        sessionId,
        userId: user.sub,
      });
      const cancelledQuestions = cancelPendingQuestionRequestsByClientRequest({
        clientRequestId: body.data.clientRequestId,
        sessionId,
        userId: user.sub,
      });
      if (cancelledPermissions > 0 || cancelledQuestions > 0) {
        expireActionableNotificationsForSession({ sessionId, userId: user.sub });
      }
      // 作废交互后把状态收敛回真实值：无在途流 + 无 pending ⇒ idle。
      // 停止路径必须跳过「刚派发」宽限期：宽限期会把刚 abort 的会话继续留在 paused。
      await reconcileSessionRuntime({
        sessionId,
        userId: user.sub,
        skipDispatchGrace: true,
      });
      return reply.status(200).send({ stopped, cancelledPermissions, cancelledQuestions });
    },
  );

  app.get(
    '/sessions/:id/stream/active',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const sessionId = (request.params as { id: string }).id;
      const sessionRow = sqliteGet<{ id: string }>(
        'SELECT id FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
        [sessionId, user.sub],
      );
      if (!sessionRow) {
        return reply.status(404).send({ error: '目标会话不存在。' });
      }

      const activeThread = getFreshSessionRuntimeThread({ sessionId, userId: user.sub });
      if (!activeThread) {
        return reply.status(200).send({ active: null });
      }

      return reply.status(200).send({
        active: {
          clientRequestId: activeThread.clientRequestId,
          heartbeatAtMs: activeThread.heartbeatAtMs,
          // 只读路径：`/stream/active` 是 attach 断线复核时的高频读，不该为了
          // ≤50ms 的新鲜度在 GET 里开写事务——`flushSessionRunEventQueue` 会和
          // 正在流式输出的回合抢同一把 WAL 写锁（单进程 + 同步 `bun:sqlite`，
          // 撞锁期间整个事件循环停摆）。这里要的只是**安全下界**：游标偏小
          // 最多让客户端重收几条已见过的 seq（按 seq 去重，幂等），绝不会少收；
          // attach 自身的重放路径在算窗口前会 flush（read-your-writes 仍在）。
          lastSeq: getLatestSessionRunEventSeqByRequest({
            flush: false,
            sessionId,
            clientRequestId: activeThread.clientRequestId,
          }),
          sessionId: activeThread.sessionId,
          startedAtMs: activeThread.startedAtMs,
        },
      });
    },
  );

  app.post(
    '/sessions/:id/stream/stop-active',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const sessionId = (request.params as { id: string }).id;
      const sessionRow = sqliteGet<{ id: string }>(
        'SELECT id FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
        [sessionId, user.sub],
      );
      if (!sessionRow) {
        return reply.status(404).send({ error: '目标会话不存在。' });
      }

      let stopped = await stopAnyInFlightStreamRequestForSession({
        sessionId,
        userId: user.sub,
      });
      /**
       * 第二级判据：线程级执行句柄。
       *
       * 第一级只认 inFlightStreamRequests（进程内 Map），而前端显示「运行中 / 可停止」
       * 的依据是 /stream/active 读的 session_runtime_threads（DB + 心跳）。两份真相源一旦
       * 不一致，就会出现「内容还在增长、界面显示可停止、点停止却回 stopped:false」，且前端
       * 没有任何备用停止通道（「重新同步」走的也是本端点）。
       *
       * 因此内存表 miss 时必须再按 sessionId + userId 找一次线程级句柄 —— 它与运行线程
       * 同生命周期登记，命中即代表**确实有一条运行**，能真 abort，不是只改状态。
       */
      let stoppedVia: 'in_flight' | 'runtime_handle' | null = stopped ? 'in_flight' : null;
      /**
       * 线程表说「在跑」但本进程没有任何执行引用（进程重启后的残留行 / 由别的进程驱动）。
       * 这时只能清掉线程标记把状态收敛回 idle，必须如实告诉前端「没找到可中断的执行」，
       * 不能让 UI 把它显示成一次正常的停止。
       */
      let staleRuntimeThread = false;
      if (!stopped) {
        stopped = await stopRuntimeExecutionHandleForSession({ sessionId, userId: user.sub });
        if (stopped) {
          stoppedVia = 'runtime_handle';
          logGatewayWarn('stop-active 内存表未命中，已按线程级句柄中断运行', { sessionId });
        } else if (getFreshSessionRuntimeThread({ sessionId, userId: user.sub })) {
          clearSessionRuntimeThread({ sessionId, userId: user.sub });
          staleRuntimeThread = true;
          logGatewayWarn('stop-active 未找到可中断的执行引用，仅清理了残留运行线程标记', {
            sessionId,
          });
        }
      }
      heldSessionCompactionCache.invalidate(sessionId);
      // 同 `/stream/stop`：无在飞流时也要抑制后续子代理唤醒。
      markSessionStoppedByUser({ sessionId, userId: user.sub });
      // 整会话停止：连带作废该会话全部待审批 / 待回答交互。否则 reconcile 会因为
      // pending 交互把会话留在 paused——「停止」与「审批」互相卡住。
      const cancelledPermissions = cancelPendingPermissionRequestsForSession({
        sessionId,
        userId: user.sub,
      });
      const cancelledQuestions = cancelPendingQuestionRequestsForSession({
        sessionId,
        userId: user.sub,
      });
      if (cancelledPermissions > 0 || cancelledQuestions > 0) {
        expireActionableNotificationsForSession({ sessionId, userId: user.sub });
      }
      // No in-flight request found — the stream may have ended without cleaning
      // up state_status；有在途流时刚停止的流也已结算。两种情况都在这里把
      // 状态收敛回真实值（无在途流 + 无 pending ⇒ idle），前端可直接恢复。
      // 停止路径必须跳过「刚派发」宽限期：宽限期会把刚 abort 的会话继续留在 paused。
      await reconcileSessionRuntime({
        sessionId,
        userId: user.sub,
        skipDispatchGrace: true,
      });

      return reply.status(200).send({
        stopped,
        stoppedVia,
        staleRuntimeThread,
        cancelledPermissions,
        cancelledQuestions,
      });
    },
  );

  app.get(
    '/sessions/:id/stream',
    { websocket: true },
    async (socket: WebSocket, request: FastifyRequest) => {
      const connectionLogger = new WorkflowLogger();
      const connectionContext = createRequestContext(
        'WS',
        `/sessions/${(request.params as { id: string }).id}/stream`,
        request.headers,
        request.ip,
      );
      const connectionStep = connectionLogger.start('stream.socket.connect');
      const authStep = connectionLogger.startChild(connectionStep, 'stream.socket.auth');
      const queryToken = (request.query as Record<string, string>)['token'];
      const authHeader = request.headers['authorization'];
      const headerToken =
        typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
          ? authHeader.slice('Bearer '.length).trim()
          : undefined;
      const authToken = headerToken || queryToken;
      let user: JwtPayload | null = null;
      if (authToken) {
        try {
          user = request.server.jwt.verify<JwtPayload>(authToken);
        } catch {
          connectionLogger.fail(authStep, 'unauthorized');
          connectionLogger.fail(connectionStep, 'unauthorized');
          connectionLogger.flush(connectionContext, 401);
          safeSendWs(socket, {
            type: 'error',
            code: 'UNAUTHORIZED',
            message: '未授权或登录已失效。',
          });
          safeCloseWs(socket, 1008);
          return;
        }
      } else {
        connectionLogger.fail(authStep, 'unauthorized');
        connectionLogger.fail(connectionStep, 'unauthorized');
        connectionLogger.flush(connectionContext, 401);
        safeSendWs(socket, {
          type: 'error',
          code: 'UNAUTHORIZED',
          message: '未授权或登录已失效。',
        });
        safeCloseWs(socket, 1008);
        return;
      }
      connectionLogger.succeed(authStep);
      const { id: sessionId } = request.params as { id: string };

      const sessionStep = connectionLogger.startChild(
        connectionStep,
        'stream.socket.session-check',
        undefined,
        { sessionId },
      );
      const sessionRow = sqliteGet<{ id: string }>(
        'SELECT id FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
        [sessionId, user.sub],
      );
      if (!sessionRow) {
        connectionLogger.fail(sessionStep, 'session not found');
        connectionLogger.fail(connectionStep, 'session not found');
        connectionLogger.flush(connectionContext, 404);
        safeSendWs(socket, {
          type: 'error',
          code: 'SESSION_NOT_FOUND',
          message: '目标会话不存在。',
        });
        safeCloseWs(socket, 1008);
        return;
      }
      connectionLogger.succeed(sessionStep);
      connectionLogger.succeed(connectionStep, undefined, { sessionId });
      connectionLogger.flush(connectionContext, 101);

      // Track socket close state so safeWriteChunk stops writing to the
      // closed socket. We intentionally do NOT abort in-flight stream
      // executions — they continue running in the background so all events
      // are persisted. The client can reconnect via the attach endpoint.
      let socketClosed = false;
      // Liveness probe: a half-open WS (peer vanished without a FIN — sleep,
      // NAT timeout, network partition) never fires 'close', so without this
      // the socket + its run-event subscription would linger for the process
      // lifetime. The probe terminates a peer that stops answering pongs,
      // which then triggers the normal 'close' teardown below.
      const stopHeartbeat = installWsHeartbeat(socket);
      socket.on('close', () => {
        stopHeartbeat();
        if (socketClosed) return;
        socketClosed = true;
        console.log(
          '[WS_CLOSE] socket closed for session',
          sessionId,
          '— stream continues in background',
        );
      });

      socket.on('message', (raw: Buffer | string) => {
        void (async () => {
          const requestRunId = randomUUID();
          const wl = new WorkflowLogger();
          const ctx = createRequestContext(
            'WS',
            `/sessions/${sessionId}/stream`,
            request.headers,
            request.ip,
          );

          const text = raw.toString();
          let parsed: unknown;
          const stepRoute = wl.start('stream.message.handle', undefined, { sessionId });
          const stepParse = wl.startChild(stepRoute, 'stream.parse');
          try {
            parsed = JSON.parse(text);
          } catch {
            wl.fail(stepParse, 'invalid JSON');
            wl.fail(stepRoute, 'invalid JSON');
            wl.flush(ctx, 400);
            safeSendWs(
              socket,
              createStreamErrorChunk(
                'INVALID_JSON',
                STREAM_PLUGIN_ERROR_MESSAGES.invalidJson,
                requestRunId,
              ),
            );
            return;
          }

          // §0.153: application-level liveness ping. The client stream probe
          // sends `{type:'ping'}` on an interval to detect a half-open socket
          // (server vanished without a FIN — sleep / NAT / partition); answer
          // with `pong` so a healthy-but-quiet turn (a long tool run emitting
          // no chunks) keeps the client's watchdog primed and is NOT torn down.
          // Handled before `streamRequestSchema.safeParse` so a ping is never
          // misclassified as an INVALID_REQUEST. A stray `pong` is ignored.
          if (parsed && typeof parsed === 'object') {
            const ctrl = (parsed as { type?: unknown }).type;
            if (ctrl === 'ping') {
              wl.succeed(stepParse);
              wl.succeed(stepRoute, undefined, { control: 'ping' });
              safeSendWs(socket, { type: 'pong', timestamp: Date.now() });
              return;
            }
            if (ctrl === 'pong') {
              wl.succeed(stepParse);
              wl.succeed(stepRoute, undefined, { control: 'pong' });
              return;
            }
          }

          const body = createExternalStreamRequestSchema().safeParse(parsed);
          if (!body.success) {
            wl.fail(stepParse, 'invalid request schema');
            wl.fail(stepRoute, 'invalid request schema');
            wl.flush(ctx, 400);
            safeSendWs(socket, {
              ...createStreamErrorChunk(
                'INVALID_REQUEST',
                STREAM_PLUGIN_ERROR_MESSAGES.invalidRequest,
                requestRunId,
                undefined,
                undefined,
                formatStreamRequestIssues(body.error.issues),
              ),
              issues: body.error.issues,
            });
            return;
          }
          wl.succeed(stepParse);

          const stepSession = wl.startChild(stepRoute, 'stream.session-check', undefined, {
            sessionId,
          });

          const sessionContext = loadSessionContext(sessionId, user.sub);
          if (!sessionContext) {
            wl.fail(stepSession, 'session not found');
            wl.fail(stepRoute, 'session not found');
            wl.flush(ctx, 404);
            safeSendWs(socket, {
              type: 'error',
              code: 'SESSION_NOT_FOUND',
              message: '目标会话不存在。',
            });
            return;
          }
          wl.succeed(stepSession);

          if (socketClosed) {
            return;
          }

          // ws library: readyState 1 === OPEN. Skip writes once the socket has
          // started closing so we don't throw and bring down the message handler.
          const safeWriteChunk = (chunk: RunEvent) => {
            if (socketClosed || socket.readyState !== 1) return;
            if (!safeSendWs(socket, chunk)) {
              // Mark socket as gone so subsequent writes are skipped.
              socketClosed = true;
            }
          };

          try {
            const streamResult = await handleStreamRequest({
              method: 'WS',
              path: `/sessions/${sessionId}/stream`,
              headers: request.headers,
              ip: request.ip,
              requestData: body.data,
              sessionContext,
              sessionId,
              transport: 'WS',
              user,
              writeChunk: safeWriteChunk,
            });
            if (streamResult.statusCode >= 400) {
              wl.fail(stepRoute, 'stream request completed with error status', {
                agentId: body.data.agentId ?? 'none',
                sessionId,
                clientRequestId: body.data.clientRequestId,
                statusCode: streamResult.statusCode,
              });
              wl.flush(ctx, streamResult.statusCode);
            } else {
              wl.succeed(stepRoute, undefined, {
                agentId: body.data.agentId ?? 'none',
                sessionId,
                clientRequestId: body.data.clientRequestId,
              });
              wl.flush(ctx, streamResult.statusCode);
            }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            wl.fail(stepRoute, message, {
              agentId: body.data.agentId ?? 'none',
              sessionId,
              clientRequestId: body.data.clientRequestId,
            });
            writeAuditLog({
              sessionId,
              category: 'route',
              sourceName: 'WS_STREAM_ERROR',
              requestId: body.data.clientRequestId,
              output: {
                message: STREAM_PLUGIN_ERROR_MESSAGES.wsStreamError,
                code: 'WS_STREAM_ERROR',
                technicalDetail: message,
              },
            });
            safeWriteChunk(
              createStreamErrorChunk(
                'WS_STREAM_ERROR',
                STREAM_PLUGIN_ERROR_MESSAGES.wsStreamError,
                requestRunId,
                undefined,
                body.data.clientRequestId,
                message,
              ),
            );
            wl.flush(ctx, 500);
          }
        })().catch((error: unknown) => {
          request.log.error({ err: error }, 'WebSocket 请求校验失败。');
          safeSendWs(socket, {
            type: 'error',
            code: 'WS_STREAM_ERROR',
            message: STREAM_PLUGIN_ERROR_MESSAGES.wsStreamError,
          });
        });
      });
    },
  );

  app.get('/sessions/:id/stream/sse', async (request: FastifyRequest, reply: FastifyReply) => {
    const wl = new WorkflowLogger();
    const ctx = createRequestContext(request.method, request.url, request.headers, request.ip);
    const routeStep = wl.start('stream.sse.connect');
    const authStep = wl.startChild(routeStep, 'stream.sse.auth');
    const rawQuery = request.query as Record<string, string>;
    const sseToken = rawQuery['token'];
    let user: JwtPayload;
    try {
      user = request.server.jwt.verify<JwtPayload>(sseToken ?? '');
    } catch {
      wl.fail(authStep, 'unauthorized');
      wl.fail(routeStep, 'unauthorized');
      wl.flush(ctx, 401);
      return reply.status(401).send({ error: '未授权或登录已失效。' });
    }
    wl.succeed(authStep);
    const { id: sessionId } = request.params as { id: string };
    const parseStep = wl.startChild(routeStep, 'stream.sse.parse-query', undefined, { sessionId });
    const query = createExternalStreamRequestSchema().safeParse(request.query);

    if (!query.success) {
      wl.fail(parseStep, 'invalid query');
      wl.fail(routeStep, 'invalid query');
      wl.flush(ctx, 400);
      return reply.status(400).send({ error: '查询参数无效。', issues: query.error.issues });
    }
    wl.succeed(parseStep);

    const stepSession = wl.startChild(routeStep, 'stream.sse.session-check', undefined, {
      sessionId,
    });
    const sessionContext = loadSessionContext(sessionId, user.sub);
    if (!sessionContext) {
      wl.fail(stepSession, 'session not found');
      wl.fail(routeStep, 'session not found');
      wl.flush(ctx, 404);
      return reply.status(404).send({ error: '目标会话不存在。' });
    }
    wl.succeed(stepSession);

    // Track client disconnect so safeWriteChunk stops writing to the
    // closed socket. We intentionally do NOT abort the in-flight stream
    // execution — it continues running in the background so all events
    // are persisted. The client can reconnect via the attach endpoint
    // after a page refresh or session switch. Explicit stop requests
    // still work through stopInFlightStreamRequest.
    let clientClosed = false;
    let streamingStarted = false;
    const onClientClose = () => {
      if (clientClosed) return;
      clientClosed = true;
      if (streamingStarted) {
        writeAuditLog(
          buildSseClientDisconnectedAuditLog({
            clientRequestId: query.data.clientRequestId,
            sessionId,
          }),
        );
      }
    };
    request.raw.on('close', onClientClose);

    const requestOrigin = request.headers['origin'] ?? '*';
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Access-Control-Allow-Origin': requestOrigin,
      'Access-Control-Allow-Credentials': 'true',
      Vary: 'Origin',
    });
    streamingStarted = true;

    // Heartbeat keeps proxies (nginx/Cloudflare/dev) from silently dropping the
    // connection during long thinking phases where no chunks are emitted.
    const heartbeat = setInterval(() => {
      if (clientClosed) return;
      if (!safeWriteReplyRaw(reply, ': keepalive\n\n')) {
        onClientClose();
      }
    }, 10_000);

    const safeWriteChunk = (chunk: RunEvent) => {
      if (clientClosed) return;
      if (!safeWriteReplyRaw(reply, encodeStreamEvent(chunk))) {
        // Mark client as gone so subsequent writes are skipped.
        onClientClose();
      }
    };

    try {
      const streamResult = await handleStreamRequest({
        method: request.method,
        path: request.url,
        headers: request.headers,
        ip: request.ip,
        requestData: query.data,
        sessionContext,
        sessionId,
        transport: 'SSE',
        user,
        writeChunk: safeWriteChunk,
      });
      if (streamResult.statusCode >= 400) {
        wl.fail(routeStep, 'stream request completed with error status', {
          agentId: query.data.agentId ?? 'none',
          clientRequestId: query.data.clientRequestId,
          sessionId,
          statusCode: streamResult.statusCode,
        });
        wl.flush(ctx, streamResult.statusCode);
      } else {
        wl.succeed(routeStep, undefined, {
          agentId: query.data.agentId ?? 'none',
          clientRequestId: query.data.clientRequestId,
          sessionId,
        });
        wl.flush(ctx, streamResult.statusCode);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      wl.fail(routeStep, message, {
        agentId: query.data.agentId ?? 'none',
        clientRequestId: query.data.clientRequestId,
        sessionId,
      });
      writeAuditLog({
        sessionId,
        category: 'route',
        sourceName: 'SSE_STREAM_ERROR',
        requestId: query.data.clientRequestId,
        output: {
          message: STREAM_PLUGIN_ERROR_MESSAGES.sseStreamError,
          code: 'SSE_STREAM_ERROR',
          technicalDetail: message,
        },
      });
      safeWriteChunk(
        createStreamErrorChunk(
          'SSE_STREAM_ERROR',
          STREAM_PLUGIN_ERROR_MESSAGES.sseStreamError,
          randomUUID(),
          undefined,
          query.data.clientRequestId,
          message,
        ),
      );
      wl.flush(ctx, 500);
    } finally {
      clearInterval(heartbeat);
      request.raw.off('close', onClientClose);
      safeEndReplyRaw(reply);
    }
  });

  app.get('/sessions/:id/stream/attach', async (request: FastifyRequest, reply: FastifyReply) => {
    const wl = new WorkflowLogger();
    const ctx = createRequestContext(request.method, request.url, request.headers, request.ip);
    const routeStep = wl.start('stream.attach.connect');
    const authStep = wl.startChild(routeStep, 'stream.attach.auth');
    const rawQuery = request.query as Record<string, string>;
    const attachToken = rawQuery['token'];
    let user: JwtPayload;
    try {
      user = request.server.jwt.verify<JwtPayload>(attachToken ?? '');
    } catch {
      wl.fail(authStep, 'unauthorized');
      wl.fail(routeStep, 'unauthorized');
      wl.flush(ctx, 401);
      return reply.status(401).send({ error: '未授权或登录已失效。' });
    }
    wl.succeed(authStep);

    const { id: sessionId } = request.params as { id: string };
    const parseStep = wl.startChild(routeStep, 'stream.attach.parse-query', undefined, {
      sessionId,
    });
    const query = streamAttachQuerySchema.safeParse(request.query);
    if (!query.success) {
      wl.fail(parseStep, 'invalid query');
      wl.fail(routeStep, 'invalid query');
      wl.flush(ctx, 400);
      return reply.status(400).send({ error: '查询参数无效。', issues: query.error.issues });
    }
    wl.succeed(parseStep);

    const sessionStep = wl.startChild(routeStep, 'stream.attach.session-check', undefined, {
      sessionId,
    });
    const sessionRow = sqliteGet<{ id: string }>(
      'SELECT id FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
      [sessionId, user.sub],
    );
    if (!sessionRow) {
      wl.fail(sessionStep, 'session not found');
      wl.fail(routeStep, 'session not found');
      wl.flush(ctx, 404);
      return reply.status(404).send({ error: '目标会话不存在。' });
    }
    wl.succeed(sessionStep);

    const currentActiveThread = getFreshSessionRuntimeThread({ sessionId, userId: user.sub });
    const isRequestedRequestActive =
      currentActiveThread?.clientRequestId === query.data.clientRequestId;
    let canReplayRequestedRequestToTerminal = false;
    if (!isRequestedRequestActive) {
      try {
        const latest = await getLatestRequestRunEvent(sessionId, query.data.clientRequestId);
        canReplayRequestedRequestToTerminal = latest
          ? deriveRunEventBookend(latest)?.terminal === true
          : false;
      } catch (error) {
        if (!(error instanceof RunEventSizeError)) throw error;
        wl.fail(routeStep, 'run event size budget exceeded');
        wl.flush(ctx, 413);
        return reply.status(413).send({ code: 'ATTACH_EVENT_TOO_LARGE', error: error.message });
      }
    }
    if (request.raw.aborted || reply.raw.destroyed) return;

    if (!isRequestedRequestActive && !canReplayRequestedRequestToTerminal) {
      wl.fail(routeStep, 'attach request mismatch', {
        activeClientRequestId: currentActiveThread?.clientRequestId ?? 'none',
        requestedClientRequestId: query.data.clientRequestId,
        sessionId,
      });
      wl.flush(ctx, 409);
      return reply.status(409).send({
        activeClientRequestId: currentActiveThread?.clientRequestId ?? null,
        error: STREAM_PLUGIN_ERROR_MESSAGES.requestedStreamInactive,
      });
    }

    const afterSeq =
      parseSseCursorFromLastEventId(
        request.headers['last-event-id'] as string | undefined,
        query.data.clientRequestId,
      ) ?? query.data.afterSeq;

    const attachOrigin = request.headers['origin'] ?? '*';
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Access-Control-Allow-Origin': attachOrigin,
      'Access-Control-Allow-Credentials': 'true',
      Vary: 'Origin',
    });
    // `retry: 1000` 改到下面的「确实会挂起订阅」分支再下发，理由见该处注释。

    const attachedAtMs = Date.now();
    const result = await runAttachEventStream({
      request,
      reply,
      after: afterSeq,
      createReader: () =>
        createRunEventReplayReader({ sessionId, clientRequestId: query.data.clientRequestId }),
      ...(isRequestedRequestActive
        ? {
            initialFrames: 'retry: 1000\n\n',
            subscribe: (emit: (event: ReplayEvent) => void) =>
              subscribeSessionRunEvents(sessionId, (event, meta) => {
                if (
                  meta?.clientRequestId === query.data.clientRequestId &&
                  typeof meta.seq === 'number'
                ) {
                  emit({ event, cursor: meta.seq, clientRequestId: meta.clientRequestId });
                }
              }),
            endsStream: ({ event }: ReplayEvent) => isStreamEndingRunEvent(event),
          }
        : {}),
      encode: ({ event, cursor, clientRequestId }) => {
        const replayedEvent = withReplayRound(event, clientRequestId);
        const envelope = buildAttachRunEnvelope({
          clientRequestId: query.data.clientRequestId,
          // 用**重放行**自带的 clientRequestId（可能是 `<req>:assistant:<n>`）解析轮次，
          // 而不是 query 里的请求 base——后者没有派生后缀，永远解析不出轮次。
          event: replayedEvent,
          seq: cursor,
        });
        return `id: ${query.data.clientRequestId}:${cursor}\ndata: ${JSON.stringify(envelope)}\n\n`;
      },
      endFrame: (replayedCount) =>
        `event: attach-replay-end\ndata: ${JSON.stringify({ replayedCount })}\n\n`,
    });
    wl.succeed(routeStep, undefined, {
      attached: isRequestedRequestActive,
      clientRequestId: query.data.clientRequestId,
      closeReason: result.reason,
      elapsedMs: Date.now() - attachedAtMs,
      lastSeq: result.lastCursor,
      replayedCount: result.replayedCount,
      sessionId,
    });
    wl.flush(ctx, 200);
  });

  // ─── Multi-Attach SSE endpoint ─────────────────────────────────────
  // Like /sessions/:id/stream/attach, but does NOT require clientRequestId.
  // Auto-discovers the session's active runtime thread, replays recent events
  // (all clientRequestIds), then subscribes to ALL live run events for this
  // session. Used by the team multi-session SSE manager to stream every
  // running layer's output in real time without knowing each layer's
  // clientRequestId in advance.
  app.get(
    '/sessions/:id/stream/multi-attach',
    async (request: FastifyRequest, reply: FastifyReply) => {
      const wl = new WorkflowLogger();
      const ctx = createRequestContext(request.method, request.url, request.headers, request.ip);
      const routeStep = wl.start('stream.multi-attach.connect');
      const authStep = wl.startChild(routeStep, 'stream.multi-attach.auth');
      const rawQuery = request.query as Record<string, string>;
      const multiAttachToken = rawQuery['token'];
      let user: JwtPayload;
      try {
        user = request.server.jwt.verify<JwtPayload>(multiAttachToken ?? '');
      } catch {
        wl.fail(authStep, 'unauthorized');
        wl.fail(routeStep, 'unauthorized');
        wl.flush(ctx, 401);
        return reply.status(401).send({ error: '未授权或登录已失效。' });
      }
      wl.succeed(authStep);

      const { id: sessionId } = request.params as { id: string };
      const parseStep = wl.startChild(routeStep, 'stream.multi-attach.parse-query', undefined, {
        sessionId,
      });
      const query = streamMultiAttachQuerySchema.safeParse(request.query);
      if (!query.success) {
        wl.fail(parseStep, 'invalid query');
        wl.fail(routeStep, 'invalid query');
        wl.flush(ctx, 400);
        return reply.status(400).send({ error: '查询参数无效。', issues: query.error.issues });
      }
      wl.succeed(parseStep);

      const sessionStep = wl.startChild(routeStep, 'stream.multi-attach.session-check', undefined, {
        sessionId,
      });
      const sessionRow = sqliteGet<{ id: string }>(
        'SELECT id FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
        [sessionId, user.sub],
      );
      if (!sessionRow) {
        wl.fail(sessionStep, 'session not found');
        wl.fail(routeStep, 'session not found');
        wl.flush(ctx, 404);
        return reply.status(404).send({ error: '目标会话不存在。' });
      }
      wl.succeed(sessionStep);

      // Check if there's an active runtime thread (stream is live right now).
      const currentActiveThread = getFreshSessionRuntimeThread({
        sessionId,
        userId: user.sub,
      });

      const attachOrigin = request.headers['origin'] ?? '*';
      reply.raw.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
        'Access-Control-Allow-Origin': attachOrigin,
        'Access-Control-Allow-Credentials': 'true',
        Vary: 'Origin',
      });
      const result = await runAttachEventStream({
        request,
        reply,
        after: query.data.afterSeq,
        createReader: () => createRunEventReplayReader({ sessionId }),
        initialFrames: `retry: 1000\n\ndata: ${JSON.stringify({
          type: 'multi-attach:status',
          sessionId,
          activeClientRequestId: currentActiveThread?.clientRequestId ?? null,
        })}\n\n`,
        subscribe: (emit) =>
          subscribeSessionRunEvents(sessionId, (event, meta) => {
            if (typeof meta?.rowId === 'number') {
              emit({ event, cursor: meta.rowId, clientRequestId: meta.clientRequestId });
            }
          }),
        encode: ({ event, cursor, clientRequestId }) =>
          `id: ${cursor}\ndata: ${JSON.stringify(
            buildMultiAttachRunEnvelope({
              event: withReplayRound(event, clientRequestId),
              seq: cursor,
              clientRequestId,
            }),
          )}\n\n`,
        ...(!currentActiveThread
          ? {
              endWhenEmpty: `data: ${JSON.stringify({ type: 'multi-attach:no-active-stream', sessionId })}\n\n`,
            }
          : {}),
      });
      wl.succeed(routeStep, undefined, {
        attached: true,
        sessionId,
        replayedCount: result.replayedCount,
        closeReason: result.reason,
        hasActiveThread: Boolean(currentActiveThread),
      });
      wl.flush(ctx, 200);
    },
  );
}

function safeSendWs(socket: WebSocket, payload: unknown): boolean {
  try {
    socket.send(JSON.stringify(payload));
    return true;
  } catch (_sendErr) {
    void _sendErr;
    return false;
  }
}

function safeCloseWs(socket: WebSocket, code: number, reason?: string): void {
  try {
    socket.close(code, reason);
  } catch (_closeErr) {
    void _closeErr;
  }
}

function safeWriteReplyRaw(reply: FastifyReply, payload: string): boolean {
  try {
    reply.raw.write(payload);
    return true;
  } catch (_writeErr) {
    void _writeErr;
    return false;
  }
}

function safeEndReplyRaw(reply: FastifyReply): void {
  try {
    reply.raw.end();
  } catch (_endErr) {
    void _endErr;
  }
}
