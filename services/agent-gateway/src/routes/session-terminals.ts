import { z } from 'zod';
/**
 * Session terminal routes — REST surface for the
 * `session_terminals` registry. Powers the chat-page "running terminals"
 * drawer and exposes a kill button so a user can stop an individual
 * bash invocation without aborting the whole LLM run.
 *
 * Routes:
 *   GET    /sessions/:sessionId/terminals?status=running|all&limit=50
 *   GET    /sessions/:sessionId/terminals/:terminalId
 *   POST   /sessions/:sessionId/terminals/:terminalId/kill
 *   POST   /sessions/:sessionId/terminals/:terminalId/pin      ← 固定 / 取消固定
 *   POST   /sessions/:sessionId/terminals/close-all            ← 服务端全量批量操作（mode: close / kill-active / purge-closed）
 *   DELETE /sessions/:sessionId/terminals/:terminalId  (only closed rows)
 *
 * Access control: all endpoints require auth; we also verify the
 * terminal row belongs to both the calling user AND the path session,
 * so a session-id swap can't expose another user's terminals.
 */

import { spawnSessionTerminal } from '../session/spawn-session-terminal.js';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { WebSocket } from '@fastify/websocket';
import type { RunEvent, SessionTerminalStatus } from '@openAwork/shared';
import type { JwtPayload } from '../infra/auth.js';
import { requireAuth } from '../infra/auth.js';
import { sqliteGet } from '../infra/db.js';
import {
  closePersistentTerminal,
  isPersistentTerminal,
  resizeTerminal,
  restartPersistentTerminal,
  writeStdinToTerminal,
} from '../session/persistent-terminals.js';
import { detectTerminalBackend, type TerminalBackendKind } from '../session/pty-backend.js';
import {
  InvalidShellProfileError,
  listPublicShellProfiles,
  resolveShellProfile,
  shellProfileLabelForId,
} from '../session/shell-profiles.js';
import { subscribeSessionRunEvents } from '../session/session-run-events.js';
import { isBatchTargetForMode, type TerminalBatchMode } from '../session/terminal-batch-targets.js';
import { createSseClientChannel } from './sse-client-channel.js';
import { installWsHeartbeat } from './ws-heartbeat.js';
import type { TerminalOutputChunk } from '../session/session-terminal-registry.js';
import {
  deleteTerminalRecord,
  getTerminal,
  getTerminalOutputSnapshot,
  killTerminal,
  listSessionTerminalBatchTargets,
  listSessionTerminals,
  renameTerminal,
  resolveTerminalSource,
  setTerminalPinned,
  subscribeTerminalOutputImmediate,
  TERMINAL_LIST_MAX_LIMIT,
} from '../session/session-terminal-registry.js';

interface SessionOwnerRow {
  user_id: string;
}

type SessionTerminalErrorCode =
  | 'unauthorized'
  | 'session_not_found'
  | 'terminal_not_found'
  | 'terminal_running'
  | 'terminal_already_running'
  | 'terminal_not_restartable'
  | 'spawn_failed'
  | 'restart_failed'
  | 'terminal_not_persistent'
  | 'invalid_body'
  | 'invalid_shell_profile';

const SESSION_TERMINAL_ERROR_MESSAGES: Record<
  Exclude<SessionTerminalErrorCode, 'spawn_failed' | 'restart_failed'>,
  string
> = {
  invalid_body: '请求体参数无效。',
  invalid_shell_profile: '指定的 Shell 配置不存在或不可用。',
  session_not_found: '目标会话不存在。',
  terminal_not_found: '目标终端不存在。',
  terminal_not_persistent: '该终端是 agent 的一次性命令，不支持继续输入。',
  terminal_running: '终端仍在运行，请先终止后再删除记录。',
  terminal_already_running: '终端仍在运行，无需重启。',
  terminal_not_restartable: '该终端不支持原地重启（一次性命令、tmux 或 SSH 通道）。',
  unauthorized: '未授权或登录已失效。',
};

function terminalErrorPayload(
  code: SessionTerminalErrorCode,
  message?: string,
): { error: SessionTerminalErrorCode; message: string } {
  if (code === 'spawn_failed' || code === 'restart_failed') {
    return {
      error: code,
      message:
        message && message.trim().length > 0
          ? message
          : code === 'spawn_failed'
            ? '创建终端失败。'
            : '重启终端失败。',
    };
  }
  return {
    error: code,
    message: SESSION_TERMINAL_ERROR_MESSAGES[code],
  };
}

function ensureSessionOwnedByUser(sessionId: string, userId: string): boolean {
  const row = sqliteGet<SessionOwnerRow>('SELECT user_id FROM sessions WHERE id = ? LIMIT 1', [
    sessionId,
  ]);
  return row?.user_id === userId;
}

/**
 * Resolve the terminal's process backend for the public payload.
 *
 * `persistent-terminals` records `metadata.backend` at spawn time. Rows from
 * other producers (or older writes) carry no metadata, so fall back to probing
 * the current runtime. `metadata` itself is never exposed — it may hold
 * server-only fields.
 */
function resolvePublicBackend(record: { metadata: Record<string, unknown> }): TerminalBackendKind {
  const fromMetadata = record.metadata['backend'];
  if (fromMetadata === 'pty' || fromMetadata === 'pipe') return fromMetadata;
  return detectTerminalBackend().kind;
}

/**
 * Resolve whether the terminal has a real interactive backend (PTY).
 *
 * Newer rows record `metadata.interactive` at spawn time (the per-process
 * backend, so SSH channels stay `true` even on a pipe-degraded gateway).
 * Rows without it fall back to the same rule the capability probe uses:
 * `pty ⇒ interactive`, `pipe (or probe) ⇒ not interactive`.
 */
function resolvePublicInteractive(record: { metadata: Record<string, unknown> }): boolean {
  const fromMetadata = record.metadata['interactive'];
  if (typeof fromMetadata === 'boolean') return fromMetadata;
  return resolvePublicBackend(record) === 'pty';
}

/**
 * Project the persisted `shellProfileId` into a path-free `{ id, label }`.
 * The label is derived purely from the opaque id, so no `metadata` (which may
 * hold the server-only shell path) is ever exposed.
 */
function resolvePublicShell(record: {
  metadata: Record<string, unknown>;
}): { id: string; label: string } | undefined {
  const id = record.metadata['shellProfileId'];
  if (typeof id !== 'string' || id.length === 0) return undefined;
  return { id, label: shellProfileLabelForId(id) };
}

/** Strip server-only fields before returning a terminal to the client. */
function toPublicTerminal(record: ReturnType<typeof getTerminal> & object) {
  // 加法扩展（D7）：前端需要 `supportsResize` 才能知道 pipe 后端下 resize
  // 是 no-op，从而跳过无意义请求并提示「当前运行时不支持调整尺寸」。
  // `interactive` 同步暴露后端是否具备真实 PTY，前端据此决定要不要伪装
  // 交互式提示符（pipe 后端只能执行命令，不提供行编辑 / TUI）。
  const backend = resolvePublicBackend(record);
  const interactive = resolvePublicInteractive(record);
  const shell = resolvePublicShell(record);
  return {
    terminalId: record.terminalId,
    sessionId: record.sessionId,
    ...(record.clientRequestId ? { clientRequestId: record.clientRequestId } : {}),
    toolName: record.toolName,
    kind: record.kind,
    command: record.command,
    ...(record.description ? { description: record.description } : {}),
    ...('name' in record && record.name ? { name: record.name } : {}),
    cwd: record.cwd,
    ...(record.pid !== undefined ? { pid: record.pid } : {}),
    status: record.status,
    ...(record.exitCode !== undefined ? { exitCode: record.exitCode } : {}),
    startedAtMs: record.startedAtMs,
    ...(record.endedAtMs !== undefined ? { endedAtMs: record.endedAtMs } : {}),
    lastActivityMs: record.lastActivityMs,
    outputBytesTotal: record.outputBytesTotal,
    outputTail: record.outputTail,
    ...(record.outputPath ? { outputPath: record.outputPath } : {}),
    backend,
    supportsResize: backend === 'pty',
    interactive,
    // 归属与常驻标记：前端据 `source` 决定排序 / 分组 / 标识，据
    // `persistent` 决定是否提供输入与「重启」入口（agent 一次性命令两者皆无）。
    // 判据收在 registry 的 `resolveTerminalSource`，与 `terminal_started` 事件同源。
    source: resolveTerminalSource(record),
    ...(record.metadata['persistent'] === true ? { persistent: true } : {}),
    ...(shell ? { shell } : {}),
    // 固定标记：前端据此把 tab 置顶、并在批量关闭后能解释「为什么它没被关掉」。
    // 只下发 `true`（与 `persistent` 同口径），省略即「未固定」。
    ...(record.pinned === true ? { pinned: true } : {}),
  };
}

/** WS close code for auth / ownership failures on the terminal transport. */
const WS_TERMINAL_UNAUTHORIZED_CLOSE_CODE = 4401;

/** Parse the optional client cursor from the query string; 0 when absent/invalid. */
function parseAfterSeq(value: string | undefined): number {
  if (value === undefined) return 0;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/** Best-effort text-frame send; never throws on a dead / closing socket. */
function sendWsFrame(socket: WebSocket, payload: unknown): void {
  if (socket.readyState !== socket.OPEN) return;
  try {
    socket.send(JSON.stringify(payload));
  } catch {
    // Socket died between the readyState check and send. The 'close' / 'error'
    // handler runs the teardown.
  }
}

function closeWsSocket(socket: WebSocket, code: number, reason?: string): void {
  try {
    socket.close(code, reason);
  } catch {
    // Already closing / destroyed — nothing to do.
  }
}

interface TerminalWsClientFrame {
  type?: unknown;
  data?: unknown;
  cols?: unknown;
  rows?: unknown;
}

/**
 * Client→server frames. Malformed / unknown frames are ignored (the frozen
 * protocol is strict). `input` reuses the HTTP stdin-write path and `resize`
 * the resize path, so both transports share one implementation.
 */
function handleTerminalWsClientFrame(raw: string, socket: WebSocket, terminalId: string): void {
  const text = raw.trim();
  if (text.length === 0) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    sendWsFrame(socket, { type: 'error', code: 'invalid_frame', message: '无法解析客户端帧。' });
    return;
  }
  if (parsed === null || typeof parsed !== 'object') return;
  const frame = parsed as TerminalWsClientFrame;

  if (frame.type === 'input') {
    if (typeof frame.data !== 'string') return;
    const result = writeStdinToTerminal(terminalId, frame.data);
    if (!result.ok) {
      sendWsFrame(socket, {
        type: 'error',
        code: result.error ?? 'stdin_failed',
        message:
          result.error === 'terminal_not_persistent'
            ? SESSION_TERMINAL_ERROR_MESSAGES.terminal_not_persistent
            : '写入终端失败。',
      });
    }
    return;
  }

  if (frame.type === 'resize') {
    const cols =
      typeof frame.cols === 'number' && Number.isFinite(frame.cols)
        ? Math.max(1, Math.floor(frame.cols))
        : 80;
    const rows =
      typeof frame.rows === 'number' && Number.isFinite(frame.rows)
        ? Math.max(1, Math.floor(frame.rows))
        : 24;
    resizeTerminal({ terminalId, cols, rows });
    return;
  }

  if (frame.type === 'ping') {
    sendWsFrame(socket, { type: 'pong' });
    return;
  }
  // Unknown frame types are ignored.
}

type TerminalWsBufferedFrame =
  | { kind: 'output'; chunk: TerminalOutputChunk }
  | { kind: 'exit'; status: SessionTerminalStatus; exitCode?: number };

export async function sessionTerminalsRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/sessions/:sessionId/terminals',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload | undefined;
      if (!user?.sub) return reply.code(401).send(terminalErrorPayload('unauthorized'));
      const { sessionId } = request.params as { sessionId: string };
      if (!ensureSessionOwnedByUser(sessionId, user.sub)) {
        return reply.code(404).send(terminalErrorPayload('session_not_found'));
      }
      const query = request.query as { status?: string; limit?: string };
      const includeClosed = query.status !== 'running';
      // limit 在路由层就夹到 [1, TERMINAL_LIST_MAX_LIMIT]：这个接口是轮询接口，
      // 上限必须由服务端兜住，不能只依赖 store 层（store 还会再夹一次）。
      const parsedLimit = query.limit !== undefined ? Number.parseInt(String(query.limit), 10) : 50;
      const limit = Number.isFinite(parsedLimit)
        ? Math.max(1, Math.min(TERMINAL_LIST_MAX_LIMIT, parsedLimit))
        : 50;
      const terminals = listSessionTerminals({
        sessionId,
        userId: user.sub,
        includeClosed,
        limit,
      });
      return reply.send({ terminals: terminals.map(toPublicTerminal) });
    },
  );

  app.get(
    '/sessions/:sessionId/terminals/:terminalId',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload | undefined;
      if (!user?.sub) return reply.code(401).send(terminalErrorPayload('unauthorized'));
      const { sessionId, terminalId } = request.params as {
        sessionId: string;
        terminalId: string;
      };
      if (!ensureSessionOwnedByUser(sessionId, user.sub)) {
        return reply.code(404).send(terminalErrorPayload('session_not_found'));
      }
      const record = getTerminal(terminalId, user.sub);
      if (!record || record.sessionId !== sessionId) {
        return reply.code(404).send(terminalErrorPayload('terminal_not_found'));
      }
      return reply.send({ terminal: toPublicTerminal(record) });
    },
  );

  app.post(
    '/sessions/:sessionId/terminals/:terminalId/kill',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload | undefined;
      if (!user?.sub) return reply.code(401).send(terminalErrorPayload('unauthorized'));
      const { sessionId, terminalId } = request.params as {
        sessionId: string;
        terminalId: string;
      };
      if (!ensureSessionOwnedByUser(sessionId, user.sub)) {
        return reply.code(404).send(terminalErrorPayload('session_not_found'));
      }
      const record = getTerminal(terminalId, user.sub);
      if (!record || record.sessionId !== sessionId) {
        return reply.code(404).send(terminalErrorPayload('terminal_not_found'));
      }
      const result = killTerminal({ terminalId, userId: user.sub });
      // Re-read so the response reflects whatever final status the
      // registry settled on (e.g. running → killed or aborted).
      const updated = getTerminal(terminalId, user.sub);
      return reply.send({
        result,
        terminal: updated ? toPublicTerminal(updated) : null,
      });
    },
  );

  app.delete(
    '/sessions/:sessionId/terminals/:terminalId',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload | undefined;
      if (!user?.sub) return reply.code(401).send(terminalErrorPayload('unauthorized'));
      const { sessionId, terminalId } = request.params as {
        sessionId: string;
        terminalId: string;
      };
      if (!ensureSessionOwnedByUser(sessionId, user.sub)) {
        return reply.code(404).send(terminalErrorPayload('session_not_found'));
      }
      const record = getTerminal(terminalId, user.sub);
      if (!record || record.sessionId !== sessionId) {
        return reply.code(404).send(terminalErrorPayload('terminal_not_found'));
      }
      const result = deleteTerminalRecord({ terminalId, userId: user.sub });
      if (result.refusedRunning) {
        return reply.code(409).send(terminalErrorPayload('terminal_running'));
      }
      return reply.send({ deleted: result.deleted });
    },
  );

  /**
   * PATCH /sessions/:sessionId/terminals/:terminalId
   * Rename a terminal — sets a user-defined display name for the tab.
   * Pass `{ name: null }` or `{ name: "" }` to clear and revert to
   * auto-naming.
   */
  app.patch(
    '/sessions/:sessionId/terminals/:terminalId',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload | undefined;
      if (!user?.sub) return reply.code(401).send(terminalErrorPayload('unauthorized'));
      const { sessionId, terminalId } = request.params as {
        sessionId: string;
        terminalId: string;
      };
      if (!ensureSessionOwnedByUser(sessionId, user.sub)) {
        return reply.code(404).send(terminalErrorPayload('session_not_found'));
      }
      const record = getTerminal(terminalId, user.sub);
      if (!record || record.sessionId !== sessionId) {
        return reply.code(404).send(terminalErrorPayload('terminal_not_found'));
      }
      const body = (request.body ?? {}) as { name?: string | null };
      const name = typeof body.name === 'string' ? body.name : null;
      const result = renameTerminal({ terminalId, userId: user.sub, name });
      const updated = getTerminal(terminalId, user.sub);
      return reply.send({
        renamed: result.renamed,
        terminal: updated ? toPublicTerminal(updated) : null,
      });
    },
  );

  /**
   * GET /terminals/shell-profiles
   * Host-level allowlist of shells a client may request when creating a
   * terminal. Returns only `{ id, label, isDefault }` — never a path.
   */
  app.get(
    '/terminals/shell-profiles',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload | undefined;
      if (!user?.sub) return reply.code(401).send(terminalErrorPayload('unauthorized'));
      const profiles = listPublicShellProfiles(process.platform, process.env);
      return reply.send({ profiles });
    },
  );

  /**
   * POST /sessions/:sessionId/terminals
   * Create a new user-driven persistent terminal. The terminal stays
   * open across requests; the user's keystrokes go through the stdin
   * endpoint below and output is streamed via the SSE endpoint.
   */
  app.post(
    '/sessions/:sessionId/terminals',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload | undefined;
      if (!user?.sub) return reply.code(401).send(terminalErrorPayload('unauthorized'));
      const { sessionId } = request.params as { sessionId: string };
      if (!ensureSessionOwnedByUser(sessionId, user.sub)) {
        return reply.code(404).send(terminalErrorPayload('session_not_found'));
      }
      const parsedBody = z
        .object({
          cwd: z.string().max(4096).optional(),
          initialCommand: z.string().max(65536).optional(),
          description: z.string().max(2048).optional(),
          shellProfileId: z.unknown().optional(),
        })
        .safeParse(request.body ?? {});
      if (!parsedBody.success) return reply.code(400).send(terminalErrorPayload('invalid_body'));
      const body = parsedBody.data;
      const cwd = typeof body.cwd === 'string' && body.cwd.trim().length > 0 ? body.cwd : '';

      // The client supplies ONLY an opaque id. We validate it against the live
      // allowlist and forward the server-canonical id onward — a path-like or
      // unknown value is rejected here before spawn is ever reached.
      let shellProfileId: string | undefined;
      if (body.shellProfileId !== undefined) {
        if (typeof body.shellProfileId !== 'string') {
          return reply.code(400).send(terminalErrorPayload('invalid_shell_profile'));
        }
        const candidate = body.shellProfileId.trim();
        if (candidate.length === 0) {
          return reply.code(400).send(terminalErrorPayload('invalid_shell_profile'));
        }
        const profile = resolveShellProfile(candidate, process.platform, process.env);
        if (profile === undefined) {
          return reply.code(400).send(terminalErrorPayload('invalid_shell_profile'));
        }
        shellProfileId = profile.id;
      }

      try {
        const result = await spawnSessionTerminal({
          sessionId,
          userId: user.sub,
          cwd,
          source: 'user',
          ...(body.initialCommand ? { initialCommand: body.initialCommand } : {}),
          ...(body.description ? { description: body.description } : {}),
          ...(shellProfileId !== undefined ? { shellProfileId } : {}),
        });
        return reply.send({ terminal: toPublicTerminal(result.terminal) });
      } catch (error) {
        if (error instanceof InvalidShellProfileError) {
          return reply.code(400).send(terminalErrorPayload('invalid_shell_profile'));
        }
        return reply
          .code(500)
          .send(
            terminalErrorPayload(
              'spawn_failed',
              error instanceof Error ? error.message : String(error),
            ),
          );
      }
    },
  );

  /**
   * POST /sessions/:sessionId/terminals/:terminalId/stdin
   * Write user-typed bytes into a persistent shell's stdin. The frontend
   * sends raw key sequences (including '\r' for Enter); the shell does
   * its own line editing.
   */
  app.post(
    '/sessions/:sessionId/terminals/:terminalId/stdin',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload | undefined;
      if (!user?.sub) return reply.code(401).send(terminalErrorPayload('unauthorized'));
      const { sessionId, terminalId } = request.params as {
        sessionId: string;
        terminalId: string;
      };
      if (!ensureSessionOwnedByUser(sessionId, user.sub)) {
        return reply.code(404).send(terminalErrorPayload('session_not_found'));
      }
      const record = getTerminal(terminalId, user.sub);
      if (!record || record.sessionId !== sessionId) {
        return reply.code(404).send(terminalErrorPayload('terminal_not_found'));
      }
      if (!isPersistentTerminal(terminalId)) {
        return reply.code(409).send(terminalErrorPayload('terminal_not_persistent'));
      }
      const body = (request.body ?? {}) as { data?: string };
      if (typeof body.data !== 'string') {
        return reply.code(400).send(terminalErrorPayload('invalid_body'));
      }
      const result = writeStdinToTerminal(terminalId, body.data);
      if (!result.ok) return reply.code(409).send(result);
      return reply.send({ ok: true });
    },
  );

  /**
   * POST /sessions/:sessionId/terminals/:terminalId/resize
   * xterm fit-addon resize events. Applied by the PTY backend; the pipe
   * backend accepts the call but cannot resize.
   */
  app.post(
    '/sessions/:sessionId/terminals/:terminalId/resize',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload | undefined;
      if (!user?.sub) return reply.code(401).send(terminalErrorPayload('unauthorized'));
      const { sessionId, terminalId } = request.params as {
        sessionId: string;
        terminalId: string;
      };
      if (!ensureSessionOwnedByUser(sessionId, user.sub)) {
        return reply.code(404).send(terminalErrorPayload('session_not_found'));
      }
      const record = getTerminal(terminalId, user.sub);
      if (!record || record.sessionId !== sessionId) {
        return reply.code(404).send(terminalErrorPayload('terminal_not_found'));
      }
      const body = (request.body ?? {}) as { cols?: number; rows?: number };
      const cols = Number.isFinite(body.cols) ? Math.max(1, Math.floor(body.cols ?? 80)) : 80;
      const rows = Number.isFinite(body.rows) ? Math.max(1, Math.floor(body.rows ?? 24)) : 24;
      resizeTerminal({ terminalId, cols, rows });
      return reply.send({ ok: true });
    },
  );

  /**
   * POST /sessions/:sessionId/terminals/:terminalId/close
   * User-initiated close of a persistent terminal — equivalent to
   * "I'm done with this tab". For non-persistent terminals this falls
   * back to the kill path.
   *
   * **已终态的行直接删记录，不走 close。** 前端按本地快照的状态分流，而本地快照
   * 可能比网关落后一拍（`terminal_exited` 事件丢失、或进程恰好在点关闭之前自己退出）。
   * 那种情况下 `closePersistentTerminal` 会命中「进程已关闭」的早退分支，行保持
   * `exited` —— 而前端的可见集合刻意保留已结束终端（供原地重启），于是下一轮 reload
   * 又把它渲染回来，用户看到的就是「关不掉 / 关了又回来」。
   *
   * 服务端在这里成为权威：终态行的「关闭」语义就是丢弃这条记录。这与
   * `DELETE /terminals/:id` 的语义一致，区别只在于用户不必自己判断该用哪个。
   */
  app.post(
    '/sessions/:sessionId/terminals/:terminalId/close',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload | undefined;
      if (!user?.sub) return reply.code(401).send(terminalErrorPayload('unauthorized'));
      const { sessionId, terminalId } = request.params as {
        sessionId: string;
        terminalId: string;
      };
      if (!ensureSessionOwnedByUser(sessionId, user.sub)) {
        return reply.code(404).send(terminalErrorPayload('session_not_found'));
      }
      const record = getTerminal(terminalId, user.sub);
      if (!record || record.sessionId !== sessionId) {
        return reply.code(404).send(terminalErrorPayload('terminal_not_found'));
      }
      const isActive = record.status === 'running' || record.status === 'tmux-spawned';
      if (!isActive) {
        // 已终态：没有进程可关，关闭 = 丢弃记录。
        const discarded = deleteTerminalRecord({ terminalId, userId: user.sub });
        // `deleted` 本身就是 boolean（`deleteTerminalRecord` 的返回契约），不是行数。
        return reply.send({ ok: true, discarded: discarded.deleted });
      }
      if (isPersistentTerminal(terminalId)) {
        closePersistentTerminal(terminalId);
      } else {
        killTerminal({ terminalId, userId: user.sub });
      }
      return reply.send({ ok: true, discarded: false });
    },
  );

  /**
   * POST /sessions/:sessionId/terminals/:terminalId/pin
   * 固定 / 取消固定一个终端（body `{ pinned: boolean }`）。
   *
   * 「固定」= 用户在 tab 条上一直要看得见它。两处行为由此派生，都由服务端保证：
   *   ① **列表置顶**：`listSessionTerminals` 的排序带 `pinned_at_ms DESC`，因此
   *      即使列表接口有取数上限（前端传 50），固定项也不会被挤掉；
   *   ② **免批量关闭**：`close-all` 默认跳过固定项。
   *
   * 单个 × 关闭仍然生效 —— 显式点关闭优先于固定。
   */
  app.post(
    '/sessions/:sessionId/terminals/:terminalId/pin',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload | undefined;
      if (!user?.sub) return reply.code(401).send(terminalErrorPayload('unauthorized'));
      const { sessionId, terminalId } = request.params as {
        sessionId: string;
        terminalId: string;
      };
      if (!ensureSessionOwnedByUser(sessionId, user.sub)) {
        return reply.code(404).send(terminalErrorPayload('session_not_found'));
      }
      const record = getTerminal(terminalId, user.sub);
      if (!record || record.sessionId !== sessionId) {
        return reply.code(404).send(terminalErrorPayload('terminal_not_found'));
      }
      const body = (request.body ?? {}) as { pinned?: unknown };
      if (typeof body.pinned !== 'boolean') {
        return reply.code(400).send(terminalErrorPayload('invalid_body'));
      }
      const result = setTerminalPinned({
        terminalId,
        userId: user.sub,
        pinned: body.pinned,
      });
      const updated = getTerminal(terminalId, user.sub);
      return reply.send({
        pinned: updated?.pinned === true,
        terminal: updated ? toPublicTerminal(updated) : null,
        ...(result.found ? {} : { found: false }),
      });
    },
  );

  /**
   * POST /sessions/:sessionId/terminals/close-all
   *
   * 终端批量操作的**服务端全量**入口（`mode` 决定目标集与动作，见 `TerminalBatchMode`）。
   *
   * 为什么必须由服务端遍历，而不是客户端传 id 列表：列表接口有取数上限
   * （前端固定 `limit: 50`、硬上限 `TERMINAL_LIST_MAX_LIMIT`），客户端拿到的
   * 只是「最近 50 条」。拿它当目标集合，被挤出这一页的终端永远进不了批量操作 ——
   * 现场表现正是「点了关闭全部，tab 条上还有没关掉的」。
   *
   * 两种收窄方式同时支持：`onlyIds`（管理面板带筛选时的显式目标集合）与
   * `keepIds`（「关闭其他」保留被右键的那一个）。
   *
   * **固定项对三种 mode 一律豁免**（除非显式 `includePinned`）：固定的语义是
   * 「我要求它一直在」，而批量操作是顺手动作；要动固定的那个走单条 × / 🗑。
   * 重复跳过项一律收进 `kept`，客户端才能解释「为什么还剩这几个」。
   */
  app.post(
    '/sessions/:sessionId/terminals/close-all',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload | undefined;
      if (!user?.sub) return reply.code(401).send(terminalErrorPayload('unauthorized'));
      const { sessionId } = request.params as { sessionId: string };
      if (!ensureSessionOwnedByUser(sessionId, user.sub)) {
        return reply.code(404).send(terminalErrorPayload('session_not_found'));
      }
      const parsed = z
        .object({
          mode: z.enum(['close', 'kill-active', 'purge-closed']).optional(),
          /**
           * 显式目标集合（存在则**只**处理这些）。
           *
           * 管理面板的批量按钮带筛选：用户筛出「npm」再点「终止全部活跃」，
           * 预期是停掉筛出来的那几个，而不是全部。不传 = 按 mode 全量。
           */
          onlyIds: z.array(z.string().min(1).max(200)).max(500).optional(),
          keepIds: z.array(z.string().min(1).max(200)).max(500).optional(),
          includePinned: z.boolean().optional(),
        })
        .safeParse(request.body ?? {});
      if (!parsed.success) return reply.code(400).send(terminalErrorPayload('invalid_body'));
      const mode: TerminalBatchMode = parsed.data.mode ?? 'close';
      const only = parsed.data.onlyIds === undefined ? null : new Set(parsed.data.onlyIds);
      const keep = new Set(parsed.data.keepIds ?? []);
      const includePinned = parsed.data.includePinned === true;

      const all = listSessionTerminalBatchTargets({ sessionId, userId: user.sub });
      // 先按 mode / onlyIds 圈出候选，再按 pinned / keepIds 分流 ——
      // 两个过滤阶段分开，`kept` 才能准确回答「为什么这几个没动」。
      const candidates = all.filter(
        (target) =>
          isBatchTargetForMode(target, mode) && (only === null || only.has(target.terminalId)),
      );
      const targets: typeof candidates = [];
      const kept: string[] = [];
      for (const target of candidates) {
        // 固定项对**三种 mode 一律**豁免：固定的语义是「我要求它一直在」，
        // 而「终止全部 / 清理全部」是批量顺手动作。要动固定的那个，走单条 × 或 🗑 ——
        // 显式单条操作优先于固定，这也是 tab 条 × 与菜单「固定」并存的同一口径。
        if (keep.has(target.terminalId) || (!includePinned && target.pinned)) {
          kept.push(target.terminalId);
          continue;
        }
        targets.push(target);
      }

      const closed: string[] = [];
      const failed: Array<{ terminalId: string; message: string }> = [];
      // 三个底层操作都是同步的（better-sqlite3 / 发信号），串行执行即可：
      // 并发不会更快，反而会放大单次请求期间的 CPU/句柄峰值。
      for (const target of targets) {
        const isActive = target.status === 'running' || target.status === 'tmux-spawned';
        try {
          if (mode === 'purge-closed') {
            deleteTerminalRecord({ terminalId: target.terminalId, userId: user.sub });
          } else if (mode === 'kill-active') {
            // 强杀：与单个 🗑 同语义（不删记录、不做优雅收尾）。
            killTerminal({ terminalId: target.terminalId, userId: user.sub });
          } else if (!isActive) {
            // `close` 模式的已终态行：关闭 = 丢弃记录（与单条 `/close` 的分支同语义）。
            deleteTerminalRecord({ terminalId: target.terminalId, userId: user.sub });
          } else if (isPersistentTerminal(target.terminalId)) {
            closePersistentTerminal(target.terminalId);
          } else {
            killTerminal({ terminalId: target.terminalId, userId: user.sub });
          }
          closed.push(target.terminalId);
        } catch (error) {
          failed.push({
            terminalId: target.terminalId,
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }

      return reply.send({
        closed,
        kept,
        failed,
        // 本次 mode + 筛选范围内的候选总数（含被固定 / keepIds 跳过的）。
        total: candidates.length,
      });
    },
  );

  /**
   * POST /sessions/:sessionId/terminals/:terminalId/restart
   *
   * 原地重启一个**已结束**的持久终端：terminalId 不变，行状态回到 `running`，
   * 退出前的回放缓冲继续保留。已结束的终端不再自动从面板消失（那是「程序挂了
   * 终端也没了」的旧行为），用户在这里手动把它救回来。
   *
   * 拒绝语义（详见 `restartPersistentTerminal`）：活着的终端 409
   * `terminal_already_running`；一次性命令 / tmux / SSH 通道 409
   * `terminal_not_restartable`。
   */
  app.post(
    '/sessions/:sessionId/terminals/:terminalId/restart',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload | undefined;
      if (!user?.sub) return reply.code(401).send(terminalErrorPayload('unauthorized'));
      const { sessionId, terminalId } = request.params as {
        sessionId: string;
        terminalId: string;
      };
      if (!ensureSessionOwnedByUser(sessionId, user.sub)) {
        return reply.code(404).send(terminalErrorPayload('session_not_found'));
      }
      const result = restartPersistentTerminal({ sessionId, userId: user.sub, terminalId });
      if (!result.ok) {
        if (result.error === 'terminal_not_found') {
          return reply.code(404).send(terminalErrorPayload('terminal_not_found'));
        }
        if (result.error === 'terminal_running') {
          return reply.code(409).send(terminalErrorPayload('terminal_already_running'));
        }
        if (result.error === 'terminal_not_restartable') {
          return reply.code(409).send(terminalErrorPayload('terminal_not_restartable'));
        }
        return reply.code(500).send(terminalErrorPayload('restart_failed', result.message ?? ''));
      }
      if (result.terminal === undefined) {
        return reply.code(500).send(terminalErrorPayload('restart_failed', ''));
      }
      return reply.send({ terminal: toPublicTerminal(result.terminal) });
    },
  );

  /**
   * GET /sessions/:sessionId/terminals/:terminalId/stream
   * Server-Sent Events stream filtered to a single terminal. SSE can't
   * send Authorization headers so we accept `?token=<jwt>`, mirroring
   * `/mcp/events`.
   */
  app.get(
    '/sessions/:sessionId/terminals/:terminalId/stream',
    async (request: FastifyRequest, reply: FastifyReply) => {
      const rawQuery = (request.query as Record<string, string | undefined>) ?? {};
      const sseToken = rawQuery['token'];
      let user: JwtPayload;
      try {
        user = request.server.jwt.verify<JwtPayload>(sseToken ?? '');
      } catch {
        return reply.code(401).send(terminalErrorPayload('unauthorized'));
      }
      const { sessionId, terminalId } = request.params as {
        sessionId: string;
        terminalId: string;
      };
      if (!ensureSessionOwnedByUser(sessionId, user.sub)) {
        return reply.code(404).send(terminalErrorPayload('session_not_found'));
      }
      const record = getTerminal(terminalId, user.sub);
      if (!record || record.sessionId !== sessionId) {
        return reply.code(404).send(terminalErrorPayload('terminal_not_found'));
      }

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
      reply.raw.write('retry: 1000\n\n');

      return new Promise<void>((resolve) => {
        // The channel collapses three independent teardown triggers — TCP
        // 'close', a failed SSE write (half-open / broken pipe that may never
        // emit 'close'), and explicit close — into one idempotent teardown. A
        // failed write tears the run-event subscription + heartbeat down
        // immediately instead of merely flagging closed, so a half-open socket
        // can't leak a module-level listener and a zombie heartbeat for the
        // process lifetime. Mirrors `/mcp/events`.
        const channel = createSseClientChannel({
          rawWrite: (chunk) => reply.raw.write(chunk),
          rawEnd: () => reply.raw.end(),
        });

        const onClose = (): void => {
          channel.close();
        };
        channel.addTeardown(() => request.raw.off('close', onClose));
        channel.addTeardown(resolve);

        const safeWrite = (eventName: string, data: unknown): void => {
          channel.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
        };

        const writeTerminalEvent = (event: RunEvent): void => {
          if (event.type === 'terminal_output' && event.terminalId === terminalId) {
            safeWrite('output', event);
            return;
          }
          if (event.type === 'terminal_exited' && event.terminalId === terminalId) {
            safeWrite('exited', event);
          }
        };

        // Subscribe BEFORE emitting the snapshot so no output produced in the
        // gap is lost. With the incremental `seq` stream an event dropped here
        // would never self-heal (unlike the old cumulative tail diff). Events
        // arriving before the snapshot is on the wire are buffered in arrival
        // order and flushed afterwards; the client de-dupes `seq <= lastSeq`.
        const buffered: RunEvent[] = [];
        let snapshotWritten = false;
        const unsubscribe = subscribeSessionRunEvents(sessionId, (event) => {
          if (event.type !== 'terminal_output' && event.type !== 'terminal_exited') return;
          if (event.terminalId !== terminalId) return;
          if (!snapshotWritten) {
            buffered.push(event);
            return;
          }
          writeTerminalEvent(event);
        });
        // Register immediately: if the snapshot write below tears the channel
        // down, the subscription is still unregistered.
        channel.addTeardown(unsubscribe);

        // Initial snapshot so xterm has output to render immediately. `data`
        // carries the whole replay ring buffer; `seq` is its byte cursor so
        // the client can drop duplicate incremental chunks after reconnect.
        const snapshot = getTerminalOutputSnapshot(terminalId);
        safeWrite('snapshot', {
          terminalId: record.terminalId,
          seq: snapshot?.seq ?? 0,
          data: snapshot?.data ?? record.outputTail,
          outputBytesTotal: snapshot?.outputBytesTotal ?? record.outputBytesTotal,
          status: record.status,
        });

        snapshotWritten = true;
        for (const event of buffered) {
          writeTerminalEvent(event);
        }
        buffered.length = 0;

        const heartbeat = setInterval(() => {
          channel.write(': keepalive\n\n');
        }, 25_000);
        channel.addTeardown(() => clearInterval(heartbeat));

        request.raw.on('close', onClose);
      });
    },
  );

  /**
   * GET /sessions/:sessionId/terminals/:terminalId/ws
   *
   * ADDITIVE per-terminal WebSocket transport: input and output share one
   * connection. Output is pushed from the registry's synchronous immediate
   * channel (no 100ms output throttle / ~50ms run-event batching), so keystroke
   * echo is not batched. Auth mirrors the SSE route via `?token=` (a WS client
   * cannot set an Authorization header); any auth / ownership failure closes
   * with 4401 before subscribing. The SSE route and POST stdin/resize remain
   * the untouched fallback.
   */
  app.get(
    '/sessions/:sessionId/terminals/:terminalId/ws',
    { websocket: true },
    async (socket: WebSocket, request: FastifyRequest) => {
      const rawQuery = (request.query as Record<string, string | undefined>) ?? {};
      const authHeader = request.headers['authorization'];
      const headerToken =
        typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
          ? authHeader.slice('Bearer '.length).trim()
          : undefined;
      const authToken = headerToken || rawQuery['token'];

      let user: JwtPayload;
      try {
        user = request.server.jwt.verify<JwtPayload>(authToken ?? '');
      } catch {
        sendWsFrame(socket, {
          type: 'error',
          code: 'unauthorized',
          message: SESSION_TERMINAL_ERROR_MESSAGES.unauthorized,
        });
        closeWsSocket(socket, WS_TERMINAL_UNAUTHORIZED_CLOSE_CODE, 'unauthorized');
        return;
      }

      const { sessionId, terminalId } = request.params as {
        sessionId: string;
        terminalId: string;
      };
      if (!ensureSessionOwnedByUser(sessionId, user.sub)) {
        sendWsFrame(socket, {
          type: 'error',
          code: 'session_not_found',
          message: SESSION_TERMINAL_ERROR_MESSAGES.session_not_found,
        });
        closeWsSocket(socket, WS_TERMINAL_UNAUTHORIZED_CLOSE_CODE, 'session_not_found');
        return;
      }
      const record = getTerminal(terminalId, user.sub);
      if (!record || record.sessionId !== sessionId) {
        sendWsFrame(socket, {
          type: 'error',
          code: 'terminal_not_found',
          message: SESSION_TERMINAL_ERROR_MESSAGES.terminal_not_found,
        });
        closeWsSocket(socket, WS_TERMINAL_UNAUTHORIZED_CLOSE_CODE, 'terminal_not_found');
        return;
      }

      const stopHeartbeat = installWsHeartbeat(socket);
      let closed = false;
      let snapshotSent = false;
      // Highest `seq` already written to the socket; bounds the snapshot flush.
      let lastSentSeq = 0;
      const buffered: TerminalWsBufferedFrame[] = [];

      const sendOutput = (chunk: TerminalOutputChunk): void => {
        if (chunk.seq <= lastSentSeq) return; // already covered by the snapshot
        lastSentSeq = chunk.seq;
        sendWsFrame(socket, {
          type: 'output',
          terminalId,
          seq: chunk.seq,
          data: chunk.data,
          outputBytesTotal: chunk.outputBytesTotal,
        });
      };

      const sendExit = (status: SessionTerminalStatus, exitCode: number | undefined): void => {
        sendWsFrame(socket, {
          type: 'exit',
          terminalId,
          status,
          ...(exitCode !== undefined ? { exitCode } : {}),
        });
      };

      // Subscribe to the immediate channel BEFORE reading the snapshot so no
      // delta produced in the gap is lost. Events arriving first are buffered
      // in arrival order and flushed after the snapshot; chunks with
      // `seq <= snapshot.seq` are dropped as duplicates.
      const unsubscribeOutput = subscribeTerminalOutputImmediate(terminalId, (chunk) => {
        if (!snapshotSent) {
          buffered.push({ kind: 'output', chunk });
          return;
        }
        sendOutput(chunk);
      });

      // Exit arrives on the run-event channel (the immediate channel carries
      // output only), mirroring the SSE route.
      const unsubscribeExit = subscribeSessionRunEvents(sessionId, (event) => {
        if (event.type !== 'terminal_exited' || event.terminalId !== terminalId) return;
        if (!snapshotSent) {
          buffered.push({
            kind: 'exit',
            status: event.status,
            ...(event.exitCode !== undefined ? { exitCode: event.exitCode } : {}),
          });
          return;
        }
        sendExit(event.status, event.exitCode);
        closeWsSocket(socket, 1000, 'terminal exited');
      });

      const cleanup = (): void => {
        if (closed) return;
        closed = true;
        stopHeartbeat();
        unsubscribeOutput();
        unsubscribeExit();
      };

      socket.on('message', (data: Buffer) => {
        handleTerminalWsClientFrame(data.toString(), socket, terminalId);
      });
      socket.on('close', () => cleanup());
      socket.on('error', () => cleanup());

      const snapshot = getTerminalOutputSnapshot(terminalId);
      // The client may report a cursor it has already rendered (`afterSeq`);
      // combined with the snapshot cursor, anything at or below this watermark
      // is a duplicate. Under normal reconnect behavior `afterSeq <= snapshot.seq`,
      // so this reduces to the snapshot's own `seq`.
      lastSentSeq = Math.max(snapshot?.seq ?? 0, parseAfterSeq(rawQuery['afterSeq']));
      sendWsFrame(socket, {
        type: 'snapshot',
        terminalId: record.terminalId,
        seq: snapshot?.seq ?? 0,
        data: snapshot?.data ?? record.outputTail,
        outputBytesTotal: snapshot?.outputBytesTotal ?? record.outputBytesTotal,
        status: record.status,
        interactive: resolvePublicInteractive(record),
      });
      snapshotSent = true;

      for (const frame of buffered) {
        if (frame.kind === 'output') {
          sendOutput(frame.chunk);
          continue;
        }
        sendExit(frame.status, frame.exitCode);
        closeWsSocket(socket, 1000, 'terminal exited');
      }
      buffered.length = 0;
    },
  );
}
