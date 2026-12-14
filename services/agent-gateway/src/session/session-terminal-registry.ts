/**
 * Session terminal registry — single source of truth for every bash /
 * interactive_bash / background bash invocation in a chat session.
 *
 * Design contract (see .agentdocs/workflow/260512-session-terminal-tracking-spec.md):
 *
 *   - In-memory map holds the live `AbortController` so killTerminal() can
 *     trigger the same abort path as the session-wide stop button, but
 *     scoped to a single command.
 *   - SQLite persistence so the UI can render "recently exited terminals"
 *     after a gateway restart and so multi-tab clients fetching via
 *     `GET /sessions/:id/terminals` share a consistent view.
 *   - `appendTerminalOutput` is throttled (≥100ms) and emits
 *     `terminal_output` RunEvents through the existing
 *     `publishSessionRunEvent` channel.
 *
 * Lifecycle states are defined by SessionTerminalStatus in
 * `@openAwork/shared`:
 *
 *   running → exited | aborted | timeout | spawn_error | killed | stale
 *   (pseudo) tmux-spawned | tmux-killed   ← interactive_bash lifecycle
 *
 * The registry intentionally stays decoupled from `bash-tools.ts`
 * implementation details: callers hand us snapshots / status transitions,
 * we mirror them into SQLite and broadcast events.
 */

import { randomBytes } from 'node:crypto';
import type {
  RunEvent,
  SessionTerminalKind,
  SessionTerminalStatus,
  SessionTerminalSummary,
  StreamTerminalExitedChunk,
  StreamTerminalOutputChunk,
  StreamTerminalStartedChunk,
} from '@openAwork/shared';
import { isDbClosed, sqliteAll, sqliteGet, sqliteRun } from '../infra/db.js';
import { publishSessionRunEvent } from './session-run-events.js';
import { logGatewayWarn } from '../infra/gateway-logger.js';

/** Max bytes retained in `output_tail`. UTF-8 safe truncation enforced. */
export const TERMINAL_OUTPUT_TAIL_BYTES = 8 * 1024;

/**
 * 列表接口（`GET /sessions/:id/terminals`）返回的 `outputTail` 字符上限。
 *
 * 该接口是**轮询接口**（前端活跃期每 5s 拉一次），而 `output_tail` 单行最长
 * 8KB —— `limit=50` 时一次响应就是 ~400KB：SQLite 读、`JSON.stringify`（同步
 * 阻塞事件循环）、传输、前端 `JSON.parse` 与 50 个终端卡片的 DOM 重建全部被放大，
 * 多客户端叠加后会把网关事件循环压满，表现为其它请求排队超时。
 *
 * 完整输出有独立的、更合适的数据面：单终端详情 `GET /terminals/:id`、
 * 重连快照 `GET /terminals/:id/stream`、以及每终端 WS/SSE 实时流。列表只需要给
 * 卡片预览一小段尾巴，故在 SQL 层就裁掉，避免把整列读进 JS。
 *
 * SQLite 的 `substr()` 对 TEXT 按字符（而非字节）切片，天然不会切出半个 UTF-8
 * 码位，因此不需要在 JS 侧再做 `tailUtf8` 兜底。
 */
export const TERMINAL_LIST_TAIL_CHARS = 1024;

/** 列表接口单次返回的终端条数上限。 */
export const TERMINAL_LIST_MAX_LIMIT = 100;

/**
 * `listOwnedTerminalPids` 单次扫描上限。端口归属匹配只需覆盖实际在监听的
 * 终端数量（个位数到几十），给足冗余后封顶，避免异常账号把整表拉进内存。
 */
const OWNED_TERMINAL_PIDS_MAX_LIMIT = 500;

/**
 * 列表查询显式列清单。刻意不用 `SELECT *`：
 * `output_tail` 通过 `substr` 裁剪后单独取，其余列逐个列出，
 * 避免以后加列时无声地把大字段灌进每个轮询响应。
 */
const TERMINAL_LIST_COLUMNS = `
  terminal_id, session_id, user_id, client_request_id, tool_name, kind,
  command, description, name, cwd, pid, status, exit_code,
  started_at_ms, ended_at_ms, last_activity_ms, output_bytes_total,
  substr(output_tail, -${TERMINAL_LIST_TAIL_CHARS}) AS output_tail,
  output_path, metadata_json, pinned_at_ms
`;

/**
 * Max bytes retained in the per-terminal replay ring buffer. Reconnect
 * snapshots replay this whole buffer; the default of 512 KiB bounds memory
 * for long-lived terminals. Override via OPENAWORK_TERMINAL_RING_BUFFER_BYTES.
 */
export const TERMINAL_OUTPUT_RING_BYTES: number = resolveTerminalOutputRingBytes();

function resolveTerminalOutputRingBytes(): number {
  const DEFAULT_RING_BYTES = 512 * 1024;
  const raw = process.env['OPENAWORK_TERMINAL_RING_BUFFER_BYTES'];
  if (raw === undefined || raw === null || raw.trim() === '') return DEFAULT_RING_BYTES;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_RING_BYTES;
  return Math.floor(parsed);
}

/** Min interval between successive terminal_output broadcasts per terminal. */
const OUTPUT_EMIT_THROTTLE_MS = 100;

export interface SessionTerminalRecord extends SessionTerminalSummary {
  userId: string;
  metadata: Record<string, unknown>;
}

export interface RegisterTerminalInput {
  sessionId: string;
  userId: string;
  clientRequestId?: string;
  toolName: string;
  kind: SessionTerminalKind;
  command: string;
  description?: string;
  cwd: string;
  toolCallId?: string;
  initialStatus?: SessionTerminalStatus;
  metadata?: Record<string, unknown>;
  /**
   * Optional abort controller — killTerminal() calls `.abort()` on this
   * to propagate the kill request back into spawnAndCollect(). Not stored
   * in SQLite (process-local handle).
   */
  abortController?: AbortController;
  /**
   * Optional override of terminal_id — used for tmux pseudo-terminals
   * where we want the id to derive deterministically from the tmux
   * session name so kill-session can find it.
   */
  terminalId?: string;
}

interface ByteChunkBuffer {
  chunks: Buffer[];
  bytes: number;
}

interface LiveTerminalState {
  abortController?: AbortController;
  sessionId: string;
  clientRequestId?: string;
  /** Tail emitter throttle bookkeeping. */
  lastEmitMs: number;
  /** Last byte count emitted, so we can skip no-op emits. */
  lastEmittedBytes: number;
  /** Incremental text accumulated since the last broadcast (merged, ordered). */
  pendingDelta: string;
  /** Monotonic byte counter for the whole terminal lifetime (the `seq`). */
  totalBytes: number;
  /** Last legacy cumulative snapshot text; drives prefix-based delta extraction. */
  lastCumulativeText: string;
  /**
   * 有待落库的输出进度（字节数 / tail / 最近活动时间）。PTY 输出可能以每秒
   * 数千块到达，逐块同步写 SQLite 会占满事件循环；这里改成「攒到节流窗口再写」
   * （`flushEmit` 内），低延迟的 `notifyImmediateOutput` 分支仍保持逐块投递。
   */
  pendingPersist: boolean;
  /** Replay buffer holding the last TERMINAL_OUTPUT_RING_BYTES bytes. */
  ring: ByteChunkBuffer;
  /** Small buffer holding the last TERMINAL_OUTPUT_TAIL_BYTES bytes. */
  tail: ByteChunkBuffer;
  trailingTimer: NodeJS.Timeout | null;
  /** Process pid once known, for fallback kill path. */
  pid?: number;
  /**
   * 进程内终止钩子：给「进程不在本机」的终端（SSH 远程通道）用。
   *
   * `pid` 那条兜底路径的前提是进程属于网关本机 —— 远端进程的 pid 属于另一台
   * 主机，`process.kill(pid)` 要么 ESRCH，要么**误杀本机同号进程**。因此远端
   * 终端不写 pid，而是登记一个关闭自身通道的闭包，`killTerminal` 优先调用它。
   *
   * 只存在于内存（不落库）：它捕获的是当前进程内的 channel 句柄，跨重启即失效
   * ——与 `abortController` 同口径。
   */
  terminate?: () => void;
  /** Already-finalized terminals are pruned from this map. */
  closed: boolean;
}

const liveTerminals = new Map<string, LiveTerminalState>();

/**
 * 已结束终端的回放缓存。
 *
 * `markTerminalExited` 会把状态从 `liveTerminals` 摘掉（避免内存泄漏），但两类场景
 * 仍需要「退出前的输出」：① 用户在历史里重新打开一个已结束的终端；② 对已结束终端
 * 做原地重启（`reopenTerminal`）——重启后同一个 terminalId 上的历史回放必须还在，
 * 否则一重启就只剩 8KB 的 `output_tail`。
 *
 * 容量双闸：条数上限 `RETAINED_SNAPSHOT_MAX_COUNT`、总字节上限
 * `RETAINED_SNAPSHOT_MAX_BYTES`，都按插入顺序淘汰最旧的一条。`ring` 的 chunk 引用
 * 直接共享（Buffer 写入后不可变，只 push 新块），因此这里不会真的复制 512KB。
 */
const RETAINED_SNAPSHOT_MAX_COUNT = 50;
const RETAINED_SNAPSHOT_MAX_BYTES = 8 * 1024 * 1024;

interface RetainedSnapshot {
  ring: ByteChunkBuffer;
  tail: ByteChunkBuffer;
  totalBytes: number;
}

const retainedSnapshots = new Map<string, RetainedSnapshot>();

function cloneByteChunkBuffer(source: ByteChunkBuffer): ByteChunkBuffer {
  return { chunks: [...source.chunks], bytes: source.bytes };
}

/** 用持久化的 `output_tail` 给回放缓冲做种（跨网关重启后进程内 ring 已丢失）。 */
function seedByteChunkBufferFromText(text: string): ByteChunkBuffer {
  const buf = Buffer.from(text, 'utf-8');
  return { chunks: buf.length > 0 ? [buf] : [], bytes: buf.length };
}

/** 把退出终端的回放缓冲转存到有界缓存里（超出容量按插入顺序淘汰最旧项）。 */
function retainFinalSnapshot(terminalId: string, state: LiveTerminalState): void {
  retainedSnapshots.delete(terminalId);
  retainedSnapshots.set(terminalId, {
    ring: cloneByteChunkBuffer(state.ring),
    tail: cloneByteChunkBuffer(state.tail),
    totalBytes: state.totalBytes,
  });
  while (retainedSnapshots.size > RETAINED_SNAPSHOT_MAX_COUNT) {
    const oldest = retainedSnapshots.keys().next();
    if (oldest.done) break;
    retainedSnapshots.delete(oldest.value);
  }
  let retainedBytes = 0;
  for (const entry of retainedSnapshots.values()) retainedBytes += entry.ring.bytes;
  while (retainedBytes > RETAINED_SNAPSHOT_MAX_BYTES && retainedSnapshots.size > 1) {
    const oldest = retainedSnapshots.keys().next();
    if (oldest.done) break;
    retainedBytes -= retainedSnapshots.get(oldest.value)?.ring.bytes ?? 0;
    retainedSnapshots.delete(oldest.value);
  }
}

/**
 * One synchronously-dispatched output chunk on the low-latency branch.
 * `seq`/`outputBytesTotal` are `state.totalBytes` after this delta was
 * appended — the exact same cursor the throttled `terminal_output` RunEvent
 * carries, so both transports agree on ordering.
 */
export interface TerminalOutputChunk {
  seq: number;
  data: string;
  outputBytesTotal: number;
}

/**
 * Per-terminal in-process listeners that fire SYNCHRONOUSLY on every PTY
 * delta, bypassing the 100ms run-event throttle. This is the low-latency
 * branch used by the per-terminal WebSocket transport; RunEvents continue to
 * feed the drawer on their own schedule. The immediate channel exists ONLY to
 * bypass the throttle — it never replaces run-event emission.
 */
const immediateOutputListeners = new Map<string, Set<(chunk: TerminalOutputChunk) => void>>();

/**
 * Subscribe to a terminal's synchronous output channel. The returned thunk
 * removes the listener (idempotent). Listeners are also cleared when the
 * terminal exits / is deleted, so a subscriber that never unsubscribes still
 * cannot outlive the terminal.
 */
export function subscribeTerminalOutputImmediate(
  terminalId: string,
  listener: (chunk: TerminalOutputChunk) => void,
): () => void {
  const listeners = immediateOutputListeners.get(terminalId) ?? new Set();
  listeners.add(listener);
  immediateOutputListeners.set(terminalId, listeners);
  return () => {
    const current = immediateOutputListeners.get(terminalId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) immediateOutputListeners.delete(terminalId);
  };
}

function notifyImmediateOutput(terminalId: string, chunk: TerminalOutputChunk): void {
  const listeners = immediateOutputListeners.get(terminalId);
  if (!listeners || listeners.size === 0) return;
  // Snapshot before dispatch: a listener may unsubscribe itself mid-dispatch
  // (the WS teardown path), and iterating the live Set would then skip peers.
  for (const listener of [...listeners]) {
    try {
      listener(chunk);
    } catch (error) {
      // A listener failure must never break the PTY hot path.
      logGatewayWarn(
        '[session-terminal-registry] immediate output listener failed:',
        error instanceof Error ? error.message : String(error),
      );
    }
  }
}

function clearImmediateOutputListeners(terminalId: string): void {
  immediateOutputListeners.delete(terminalId);
}

function createByteChunkBuffer(): ByteChunkBuffer {
  return { chunks: [], bytes: 0 };
}

/**
 * Keeps the first retained byte on a UTF-8 code-point boundary after the
 * head has been dropped. `0b10xxxxxx` marks continuation bytes.
 */
function snapChunkHeadToUtf8Boundary(target: ByteChunkBuffer): void {
  const head = target.chunks[0];
  if (head === undefined || head.length === 0) return;
  let advance = 0;
  while (advance < head.length && (head[advance]! & 0b1100_0000) === 0b1000_0000) {
    advance += 1;
  }
  if (advance > 0) {
    target.chunks[0] = head.subarray(advance);
    target.bytes -= advance;
  }
}

function appendByteChunk(target: ByteChunkBuffer, chunk: Buffer, maxBytes: number): void {
  if (chunk.length === 0) return;
  target.chunks.push(chunk);
  target.bytes += chunk.length;
  while (target.bytes > maxBytes && target.chunks.length > 0) {
    const over = target.bytes - maxBytes;
    const head = target.chunks[0]!;
    if (head.length <= over) {
      target.chunks.shift();
      target.bytes -= head.length;
      continue;
    }
    let start = over;
    while (start < head.length && (head[start]! & 0b1100_0000) === 0b1000_0000) {
      start += 1;
    }
    target.chunks[0] = head.subarray(start);
    target.bytes -= start;
  }
  snapChunkHeadToUtf8Boundary(target);
}

function byteChunkText(target: ByteChunkBuffer): string {
  if (target.chunks.length === 0) return '';
  const head = target.chunks[0]!;
  if (target.chunks.length === 1) return head.toString('utf-8');
  return Buffer.concat(target.chunks, target.bytes).toString('utf-8');
}

interface SessionTerminalRow {
  terminal_id: string;
  session_id: string;
  user_id: string;
  client_request_id: string | null;
  tool_name: string;
  kind: string;
  command: string;
  description: string | null;
  name: string | null;
  cwd: string;
  pid: number | null;
  status: string;
  exit_code: number | null;
  started_at_ms: number;
  ended_at_ms: number | null;
  last_activity_ms: number;
  output_bytes_total: number;
  output_tail: string;
  output_path: string | null;
  metadata_json: string;
  pinned_at_ms: number | null;
}

function rowToRecord(row: SessionTerminalRow): SessionTerminalRecord {
  let metadata: Record<string, unknown> = {};
  try {
    metadata = JSON.parse(row.metadata_json) as Record<string, unknown>;
  } catch {
    metadata = {};
  }
  return {
    terminalId: row.terminal_id,
    sessionId: row.session_id,
    userId: row.user_id,
    ...(row.client_request_id ? { clientRequestId: row.client_request_id } : {}),
    toolName: row.tool_name,
    kind: row.kind as SessionTerminalKind,
    command: row.command,
    ...(row.description ? { description: row.description } : {}),
    ...(row.name ? { name: row.name } : {}),
    cwd: row.cwd,
    ...(row.pid !== null ? { pid: row.pid } : {}),
    status: row.status as SessionTerminalStatus,
    ...(row.exit_code !== null ? { exitCode: row.exit_code } : {}),
    startedAtMs: row.started_at_ms,
    ...(row.ended_at_ms !== null ? { endedAtMs: row.ended_at_ms } : {}),
    lastActivityMs: row.last_activity_ms,
    outputBytesTotal: row.output_bytes_total,
    outputTail: row.output_tail,
    ...(row.output_path ? { outputPath: row.output_path } : {}),
    ...(row.pinned_at_ms !== null ? { pinned: true, pinnedAtMs: row.pinned_at_ms } : {}),
    metadata,
  };
}

function toSummary(record: SessionTerminalRecord): SessionTerminalSummary {
  const { userId: _u, metadata: _m, ...summary } = record;
  return summary;
}

/**
 * Returns the tail (last N bytes) of `text`, snapped to a valid utf-8
 * boundary. Used to keep `output_tail` ≤ TERMINAL_OUTPUT_TAIL_BYTES even
 * when the live partial output snapshot is much larger.
 */
function tailUtf8(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf-8');
  if (buf.length <= maxBytes) return text;
  // Move start forward until we land on a continuation-byte boundary
  // (high bits 10xxxxxx are continuation bytes — we want to start at
  // a non-continuation byte).
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start]! & 0b1100_0000) === 0b1000_0000) {
    start += 1;
  }
  return buf.subarray(start).toString('utf-8');
}

function generateTerminalId(): string {
  return `term_${randomBytes(8).toString('hex')}`;
}

/**
 * 终端归属：用户手动新建，还是 agent 工具产生。
 *
 * 单一事实来源——`toPublicTerminal`（REST 响应）与 `terminal_started` 事件都用它，
 * 两处各写一份迟早出现「列表里是我的终端、事件推来的却是 agent 终端」。
 *
 * 判据保守优先：`metadata.source` 是 `spawnPersistentTerminal` 写入的权威值；
 * 老行没有该字段时，只有「常驻 + `quick_terminal`」才算用户的 —— agent 的一次性
 * bash 命令不写 `persistent`，不会被误判。
 */
export function resolveTerminalSource(record: {
  toolName: string;
  metadata: Record<string, unknown>;
}): 'agent' | 'user' {
  const raw = record.metadata['source'];
  if (raw === 'agent') return 'agent';
  if (raw === 'user') return 'user';
  if (record.metadata['persistent'] === true && record.toolName === 'quick_terminal') return 'user';
  return 'agent';
}

function isTerminalClosed(status: SessionTerminalStatus): boolean {
  return (
    status === 'exited' ||
    status === 'aborted' ||
    status === 'timeout' ||
    status === 'spawn_error' ||
    status === 'killed' ||
    status === 'stale' ||
    status === 'tmux-killed'
  );
}

function emitRunEvent(
  sessionId: string,
  clientRequestId: string | undefined,
  event: RunEvent,
): void {
  try {
    publishSessionRunEvent(sessionId, event, clientRequestId ? { clientRequestId } : undefined);
  } catch (error) {
    // Never let a publish failure cascade into the bash tool's hot path.
    logGatewayWarn(
      '[session-terminal-registry] publishSessionRunEvent failed:',
      error instanceof Error ? error.message : String(error),
    );
  }
}

/**
 * Inserts a new terminal row and registers the live abort controller.
 * If `terminalId` is provided and already exists, the call upserts the
 * row (idempotent for tmux pseudo-terminals re-registered on resume).
 */
export function registerTerminal(input: RegisterTerminalInput): SessionTerminalRecord {
  const now = Date.now();
  const terminalId = input.terminalId ?? generateTerminalId();
  const initialStatus: SessionTerminalStatus = input.initialStatus ?? 'running';

  const existing = sqliteGet<SessionTerminalRow>(
    'SELECT * FROM session_terminals WHERE terminal_id = ?',
    [terminalId],
  );
  if (existing) {
    // Idempotent upsert path: only refresh mutable fields, keep started_at.
    sqliteRun(
      `UPDATE session_terminals
       SET status = ?, last_activity_ms = ?, command = ?, cwd = ?,
           description = ?, metadata_json = ?
       WHERE terminal_id = ?`,
      [
        initialStatus,
        now,
        input.command,
        input.cwd,
        input.description ?? null,
        JSON.stringify(input.metadata ?? {}),
        terminalId,
      ],
    );
  } else {
    sqliteRun(
      `INSERT INTO session_terminals
         (terminal_id, session_id, user_id, client_request_id, tool_name, kind,
          command, description, cwd, pid, status, exit_code,
          started_at_ms, ended_at_ms, last_activity_ms,
          output_bytes_total, output_tail, output_path, metadata_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?, NULL, ?, 0, '', NULL, ?)`,
      [
        terminalId,
        input.sessionId,
        input.userId,
        input.clientRequestId ?? null,
        input.toolName,
        input.kind,
        input.command,
        input.description ?? null,
        input.cwd,
        initialStatus,
        now,
        now,
        JSON.stringify(input.metadata ?? {}),
      ],
    );
  }

  const state: LiveTerminalState = {
    ...(input.abortController ? { abortController: input.abortController } : {}),
    sessionId: input.sessionId,
    ...(input.clientRequestId ? { clientRequestId: input.clientRequestId } : {}),
    lastEmitMs: 0,
    lastEmittedBytes: 0,
    pendingDelta: '',
    totalBytes: 0,
    lastCumulativeText: '',
    pendingPersist: false,
    ring: createByteChunkBuffer(),
    tail: createByteChunkBuffer(),
    trailingTimer: null,
    closed: isTerminalClosed(initialStatus),
  };
  liveTerminals.set(terminalId, state);

  const record: SessionTerminalRecord = {
    terminalId,
    sessionId: input.sessionId,
    userId: input.userId,
    ...(input.clientRequestId ? { clientRequestId: input.clientRequestId } : {}),
    toolName: input.toolName,
    kind: input.kind,
    command: input.command,
    ...(input.description ? { description: input.description } : {}),
    cwd: input.cwd,
    status: initialStatus,
    startedAtMs: now,
    lastActivityMs: now,
    outputBytesTotal: 0,
    outputTail: '',
    metadata: input.metadata ?? {},
  };

  const startedChunk: StreamTerminalStartedChunk = {
    type: 'terminal_started',
    terminalId,
    sessionId: input.sessionId,
    toolName: input.toolName,
    kind: input.kind,
    command: input.command,
    ...(input.description ? { description: input.description } : {}),
    cwd: input.cwd,
    startedAtMs: now,
    ...(input.clientRequestId ? { clientRequestId: input.clientRequestId } : {}),
    ...(input.toolCallId ? { toolCallId: input.toolCallId } : {}),
    // 归属随事件下发：客户端先按事件在本地建行，缺这两个字段会把「用户刚建的
    // 终端」判成 agent 终端（排序被顶到后面、分组折叠），用户以为没建成功。
    source: resolveTerminalSource({ toolName: input.toolName, metadata: input.metadata ?? {} }),
    ...(input.metadata?.['persistent'] === true ? { persistent: true } : {}),
    occurredAt: now,
  };
  emitRunEvent(input.sessionId, input.clientRequestId, startedChunk);

  // If we registered as already-closed (e.g. tmux-spawned which we treat
  // as an instant lifecycle marker), emit the exit event immediately
  // so the frontend can render the closed-state row without waiting.
  if (state.closed) {
    const exited: StreamTerminalExitedChunk = {
      type: 'terminal_exited',
      terminalId,
      status: initialStatus,
      endedAtMs: now,
      occurredAt: now,
    };
    sqliteRun('UPDATE session_terminals SET ended_at_ms = ? WHERE terminal_id = ?', [
      now,
      terminalId,
    ]);
    record.endedAtMs = now;
    emitRunEvent(input.sessionId, input.clientRequestId, exited);
  }

  return record;
}

/**
 * Record the OS pid for a terminal once the spawned process is alive.
 * The pid is used by killTerminal as a fallback when the abortController
 * path fails to terminate the process.
 */
export function setTerminalPid(terminalId: string, pid: number | undefined): void {
  const state = liveTerminals.get(terminalId);
  if (!state) return;
  state.pid = pid;
  sqliteRun('UPDATE session_terminals SET pid = ? WHERE terminal_id = ?', [
    pid ?? null,
    terminalId,
  ]);
}

/**
 * 登记「非本机进程」终端的终止钩子（当前唯一调用方是 SSH 远端后台 bash）。
 *
 * 与 `setTerminalPid` 互斥：远端终端**不得**写 pid。两者同时存在时
 * `killTerminal` 只走钩子，绝不会拿远端 pid 去 `process.kill` 本机。
 */
export function setTerminalTerminator(
  terminalId: string,
  terminate: (() => void) | undefined,
): void {
  const state = liveTerminals.get(terminalId);
  if (!state) return;
  if (terminate === undefined) {
    delete state.terminate;
    return;
  }
  state.terminate = terminate;
}

/**
 * Append a fully-decoded increment to the ring/tail buffers, bump the
 * monotonic byte counter, persist the fresh tail, and schedule a throttled
 * broadcast. Throttled windows merge multiple deltas into one ordered chunk.
 */
function appendDeltaInternal(terminalId: string, state: LiveTerminalState, delta: Buffer): void {
  if (delta.length === 0) return;
  state.totalBytes += delta.length;
  appendByteChunk(state.ring, delta, TERMINAL_OUTPUT_RING_BYTES);
  appendByteChunk(state.tail, delta, TERMINAL_OUTPUT_TAIL_BYTES);
  const deltaText = delta.toString('utf-8');
  state.pendingDelta =
    state.pendingDelta.length === 0 ? deltaText : `${state.pendingDelta}${deltaText}`;

  // Fire the synchronous (unthrottled) branch AFTER `totalBytes` advanced so
  // `seq` matches the run-event cursor exactly. `data` is precisely the text
  // appended to `pendingDelta` for this delta.
  notifyImmediateOutput(terminalId, {
    seq: state.totalBytes,
    data: deltaText,
    outputBytesTotal: state.totalBytes,
  });

  // 逐块同步写库会在高输出 PTY（yes / cat 大文件 / 构建日志）上把事件循环
  // 占满（每个数据块一次 `sqliteRun`）。改为标记待落库，由节流窗口
  // （`flushEmit`，≤OUTPUT_EMIT_THROTTLE_MS）统一写一次；退出时由
  // `markTerminalExited` 写最终值。
  state.pendingPersist = true;

  scheduleEmit(terminalId, state);
}

/** 把节流窗口内累积的输出进度落一次库（幂等、可重入）。 */
function persistTerminalProgress(terminalId: string, state: LiveTerminalState): void {
  if (!state.pendingPersist) {
    return;
  }
  state.pendingPersist = false;
  sqliteRun(
    `UPDATE session_terminals
       SET output_bytes_total = MAX(output_bytes_total, ?),
           output_tail = ?,
           last_activity_ms = ?
     WHERE terminal_id = ?`,
    [state.totalBytes, byteChunkText(state.tail), Date.now(), terminalId],
  );
}

function flushEmit(terminalId: string, state: LiveTerminalState): void {
  if (state.closed) return;
  const hasNewOutput = state.pendingDelta.length > 0 || state.totalBytes !== state.lastEmittedBytes;
  if (hasNewOutput) {
    state.lastEmitMs = Date.now();
    state.lastEmittedBytes = state.totalBytes;
    const chunk: StreamTerminalOutputChunk = {
      type: 'terminal_output',
      terminalId,
      seq: state.totalBytes,
      data: state.pendingDelta,
      outputTail: byteChunkText(state.tail),
      outputBytesTotal: state.totalBytes,
      occurredAt: state.lastEmitMs,
    };
    state.pendingDelta = '';
    emitRunEvent(state.sessionId, state.clientRequestId, chunk);
  }
  // 与广播同频落库：无论本窗口是否有新广播，都把待写进度写一次。
  persistTerminalProgress(terminalId, state);
}

function scheduleEmit(terminalId: string, state: LiveTerminalState): void {
  const elapsed = Date.now() - state.lastEmitMs;
  if (elapsed >= OUTPUT_EMIT_THROTTLE_MS) {
    if (state.trailingTimer) {
      clearTimeout(state.trailingTimer);
      state.trailingTimer = null;
    }
    flushEmit(terminalId, state);
    return;
  }
  if (state.trailingTimer) return; // already scheduled
  state.trailingTimer = setTimeout(() => {
    state.trailingTimer = null;
    flushEmit(terminalId, state);
  }, OUTPUT_EMIT_THROTTLE_MS - elapsed);
}

/**
 * PTY incremental path. `delta` is the text produced by this chunk only;
 * it is appended to the ring buffer, the byte counter (`seq`) advances and
 * a throttled `terminal_output` broadcast is scheduled.
 */
export function appendTerminalOutputDelta(terminalId: string, delta: string): void {
  const state = liveTerminals.get(terminalId);
  if (!state || state.closed) return;
  appendDeltaInternal(terminalId, state, Buffer.from(delta, 'utf-8'));
}

/**
 * Legacy cumulative path (still called by bash-tools). `snapshot` is the
 * cumulative stdout+stderr text since process start; we internally diff it
 * against the previous snapshot by string prefix to obtain the appended text
 * and route it through the incremental path above. If the snapshot does not
 * extend the previous one (new process / reset / divergent prefix) the whole
 * snapshot is re-sent.
 */
export function appendTerminalOutput(terminalId: string, snapshot: string): void {
  const state = liveTerminals.get(terminalId);
  if (!state || state.closed) return;
  const previous = state.lastCumulativeText;
  if (snapshot === previous) return;
  state.lastCumulativeText = snapshot;
  if (!snapshot.startsWith(previous)) {
    appendDeltaInternal(terminalId, state, Buffer.from(snapshot, 'utf-8'));
    return;
  }
  const delta = snapshot.slice(previous.length);
  if (delta.length === 0) return;
  appendDeltaInternal(terminalId, state, Buffer.from(delta, 'utf-8'));
}

/**
 * Reconnect snapshot: the whole retained ring buffer plus the current
 * monotonic `seq`. Returns null when the terminal is no longer live (the
 * route then falls back to the persisted `outputTail`).
 */
export function getTerminalOutputSnapshot(
  terminalId: string,
): { seq: number; data: string; outputBytesTotal: number } | null {
  const state = liveTerminals.get(terminalId);
  if (state) {
    return {
      seq: state.totalBytes,
      data: byteChunkText(state.ring),
      outputBytesTotal: state.totalBytes,
    };
  }
  // 已结束终端：回放缓存里仍留着退出前的 ring（见 `retainedSnapshots`）。
  // 缓存已被淘汰时返回 null，路由层回落到持久化的 `outputTail`。
  const retained = retainedSnapshots.get(terminalId);
  if (!retained) return null;
  return {
    seq: retained.totalBytes,
    data: byteChunkText(retained.ring),
    outputBytesTotal: retained.totalBytes,
  };
}

export interface MarkTerminalExitedInput {
  terminalId: string;
  status: SessionTerminalStatus;
  exitCode?: number;
  outputPath?: string;
  finalSnapshot?: string;
}

/**
 * Finalize a terminal. After this call the in-memory state is cleared
 * (no more terminal_output emissions) and the row in `session_terminals`
 * reflects the final status / exit code / output path.
 */
export function markTerminalExited(input: MarkTerminalExitedInput): void {
  const state = liveTerminals.get(input.terminalId);
  const now = Date.now();
  // No output can follow an exit, so drop the low-latency subscribers here
  // rather than waiting for their own teardown to run.
  clearImmediateOutputListeners(input.terminalId);

  // 关闭流程中晚到的终态：`onClose` 的 terminals 步骤只发信号，真正的 onExit 回调要等
  // 进程退出（SIGKILL 兜底还有 500ms），那时 `closeDb()` 早已执行——落库必然抛
  // `Cannot use a closed database`，而这条路径在 pipe / bun-pty 后端是**事件监听里抛**，
  // 会变成 uncaughtException（`OPENAWORK_EXIT_ON_UNCAUGHT=1` 时干净停服直接变退出码 1）。
  // 内存态照常收尾（回放缓冲、监听器），只跳过落库与事件广播；行里的 `running` 由下次
  // 启动的 `reconcileStaleRunningTerminalsAtBoot` 收敛。
  const persistent = !isDbClosed();

  let finalTail: string | undefined;
  let finalBytes: number | undefined;
  if (input.finalSnapshot !== undefined) {
    finalBytes = Buffer.byteLength(input.finalSnapshot, 'utf-8');
    finalTail = tailUtf8(input.finalSnapshot, TERMINAL_OUTPUT_TAIL_BYTES);
  } else if (state) {
    // 输出进度是「节流落库」的：退出时用内存态补写最终值，避免 DB 里的
    // output_tail / output_bytes_total 停在最后一个节流窗口。
    finalBytes = state.totalBytes;
    finalTail = byteChunkText(state.tail);
  }

  if (persistent) {
    sqliteRun(
      `UPDATE session_terminals
         SET status = ?, exit_code = ?, ended_at_ms = ?, last_activity_ms = ?,
             output_path = COALESCE(?, output_path),
             output_tail = COALESCE(?, output_tail),
             output_bytes_total = CASE
               WHEN ? IS NULL THEN output_bytes_total
               ELSE MAX(output_bytes_total, ?)
             END
       WHERE terminal_id = ?`,
      [
        input.status,
        input.exitCode ?? null,
        now,
        now,
        input.outputPath ?? null,
        finalTail ?? null,
        finalBytes ?? null,
        finalBytes ?? null,
        input.terminalId,
      ],
    );
  }

  if (state) {
    state.closed = true;
    state.pendingPersist = false;
    if (state.trailingTimer) {
      clearTimeout(state.trailingTimer);
      state.trailingTimer = null;
    }
    state.pendingDelta = '';
    // 退出前把回放缓冲转存到有界缓存：已结束终端被重新打开 / 原地重启时
    // 仍要能回放完整历史（见 `retainedSnapshots` 的注释）。
    retainFinalSnapshot(input.terminalId, state);
    // Keep the entry in liveTerminals for one tick so a late
    // appendTerminalOutput from spawnAndCollect drains as a no-op.
    setImmediate(() => liveTerminals.delete(input.terminalId));
  }

  if (!persistent) return;

  const row = sqliteGet<{ session_id: string; client_request_id: string | null }>(
    'SELECT session_id, client_request_id FROM session_terminals WHERE terminal_id = ?',
    [input.terminalId],
  );
  if (!row) return;

  const chunk: StreamTerminalExitedChunk = {
    type: 'terminal_exited',
    terminalId: input.terminalId,
    status: input.status,
    ...(input.exitCode !== undefined ? { exitCode: input.exitCode } : {}),
    endedAtMs: now,
    occurredAt: now,
  };
  emitRunEvent(row.session_id, row.client_request_id ?? undefined, chunk);
}

export interface ListSessionTerminalsInput {
  sessionId: string;
  userId: string;
  /** When false, only returns rows whose status === 'running'. Defaults to true. */
  includeClosed?: boolean;
  limit?: number;
  /**
   * `outputTail` 字符上限。省略时用 `TERMINAL_LIST_TAIL_CHARS`（列表预览用的
   * 小尾巴）；传 `TERMINAL_OUTPUT_TAIL_BYTES` 量级的值可取回完整尾巴。
   * 仅影响 `outputTail` 字段，`outputBytesTotal` 始终是完整累计字节数。
   */
  tailChars?: number;
}

export function listSessionTerminals(input: ListSessionTerminalsInput): SessionTerminalRecord[] {
  const includeClosed = input.includeClosed !== false;
  const limit = Math.max(1, Math.min(TERMINAL_LIST_MAX_LIMIT, input.limit ?? 50));
  const tailChars = Math.max(0, Math.floor(input.tailChars ?? TERMINAL_LIST_TAIL_CHARS));
  const baseQuery = `SELECT ${TERMINAL_LIST_COLUMNS} FROM session_terminals
                     WHERE session_id = ? AND user_id = ?`;
  // "Active" terminals include `running` (foreground/background bash
  // still streaming output) and `tmux-spawned` (live tmux sessions we
  // don't own a pid for but which exist outside our process).
  //
  // **固定项必须在这里置顶，不能只靠前端排序**：本接口有取数上限（`limit`，
  // 前端固定传 50），只在前端排会让一个「很老但被固定」的终端被挤出这一页、
  // 彻底从界面上消失 —— 固定就失去了意义。SQLite 在 DESC 里把 NULL 排最后，
  // 因此 `pinned_at_ms DESC` 天然得到「固定项在前（固定时刻新→旧），其余按
  // 启动时间新→旧」。
  const orderBy = 'ORDER BY pinned_at_ms DESC, started_at_ms DESC LIMIT ?';
  const finalQuery = includeClosed
    ? `${baseQuery} ${orderBy}`
    : `${baseQuery} AND status IN ('running','tmux-spawned') ${orderBy}`;
  const rows = sqliteAll<SessionTerminalRow>(finalQuery, [input.sessionId, input.userId, limit]);
  if (tailChars >= TERMINAL_OUTPUT_TAIL_BYTES) {
    return rows.map(rowToRecord);
  }
  // 列表默认按 `TERMINAL_LIST_TAIL_CHARS` 裁剪；这里再按调用方要求做一次
  // UTF-8 安全的字符级截断（SQL 侧 substr 已保证码位完整，此处只裁字符数）。
  return rows.map((row) =>
    rowToRecord(
      row.output_tail.length > tailChars
        ? { ...row, output_tail: row.output_tail.slice(-tailChars) }
        : row,
    ),
  );
}

export function listSessionTerminalSummaries(
  input: ListSessionTerminalsInput,
): SessionTerminalSummary[] {
  return listSessionTerminals(input).map(toSummary);
}

/**
 * 服务端批量关闭用的**全量**枚举（刻意不走列表接口的 `limit`）。
 *
 * 为什么必须单独一个函数：列表接口有取数上限（前端固定传 50、硬上限
 * `TERMINAL_LIST_MAX_LIMIT`），而「关闭其他终端 / 关闭全部终端」的目标必须是该会话
 * 里的所有可见终端。拿「已加载的那一页」当目标集合，被挤出前 50 条的那些就永远
 * 关不掉 —— 现场表现正是「点了关闭全部，列表里还有没关掉的，跟分页展示有关」。
 *
 * 只取批量操作用得到的列，且**不取 `output_tail`**：这些行接下来就会被
 * close / kill / delete，把 8KB 尾巴读进内存纯属浪费。
 *
 * 规模上界：走 `(session_id, user_id, pinned_at_ms DESC, started_at_ms DESC)` 索引，
 * 单会话的终端数量是「几十到几百」量级（agent 一次性命令会累积），全量枚举可接受。
 */
export function listSessionTerminalBatchTargets(input: {
  sessionId: string;
  userId: string;
}): Array<{
  terminalId: string;
  kind: SessionTerminalKind;
  status: SessionTerminalStatus;
  pinned: boolean;
}> {
  const rows = sqliteAll<{
    terminal_id: string;
    kind: string;
    status: string;
    pinned_at_ms: number | null;
  }>(
    `SELECT terminal_id, kind, status, pinned_at_ms FROM session_terminals
      WHERE session_id = ? AND user_id = ?
      ORDER BY pinned_at_ms DESC, started_at_ms DESC`,
    [input.sessionId, input.userId],
  );
  return rows.map((row) => ({
    terminalId: row.terminal_id,
    kind: row.kind as SessionTerminalKind,
    status: row.status as SessionTerminalStatus,
    pinned: row.pinned_at_ms !== null,
  }));
}

/**
 * 固定 / 取消固定一个终端。
 *
 * `pinned_at_ms` 同时表达「是否固定」与「固定次序」：重复点「固定」不会刷新时刻
 * （`COALESCE` 保留首次值），否则多点一次 tab 就会跳位。取消固定置 NULL，列表排序
 * 自动回落成按 `started_at_ms`。
 *
 * 权限/归属由调用方校验（`getTerminal` 带 `userId`），这里只写行。
 */
export function setTerminalPinned(input: { terminalId: string; userId: string; pinned: boolean }): {
  found: boolean;
  record?: SessionTerminalRecord;
} {
  const record = getTerminal(input.terminalId, input.userId);
  if (!record) return { found: false };
  if (input.pinned) {
    sqliteRun(
      'UPDATE session_terminals SET pinned_at_ms = COALESCE(pinned_at_ms, ?) WHERE terminal_id = ? AND user_id = ?',
      [Date.now(), input.terminalId, input.userId],
    );
  } else {
    sqliteRun(
      'UPDATE session_terminals SET pinned_at_ms = NULL WHERE terminal_id = ? AND user_id = ?',
      [input.terminalId, input.userId],
    );
  }
  return { found: true, record: getTerminal(input.terminalId, input.userId) ?? record };
}

/**
 * 该用户当前「活着且有 pid」的终端 —— 供只读端口枚举做归属匹配。
 *
 * 只取 `running` / `idle`：`markTerminalExited` 不会清掉 pid 列，已结束行的 pid
 * 可能早被系统复用给无关进程，用陈旧 pid 匹配会给出错误归属（指向错误终端）。
 * `tmux-spawned` 没有本网关持有的 pid，天然不会出现在结果里。
 * 与 `ports/listening-ports.ts` 的注入契约结构同形（路由层接线，由 TS 校验）。
 */
export function listOwnedTerminalPids(userId: string): Array<{
  pid: number;
  sessionId: string;
  terminalId: string;
}> {
  // 上界保护：这张表按 user 累积且 `user_id` 之前无索引，一次异常活跃的账号能
  // 扫出整表行数并把 pid 全量拉进内存。端口归属匹配只需最新的若干条即可。
  const rows = sqliteAll<{ pid: number | null; session_id: string; terminal_id: string }>(
    `SELECT pid, session_id, terminal_id FROM session_terminals
      WHERE user_id = ? AND pid IS NOT NULL AND pid > 0
        AND status IN ('running', 'idle')
      ORDER BY started_at_ms DESC
      LIMIT ${OWNED_TERMINAL_PIDS_MAX_LIMIT}`,
    [userId],
  );
  const result: Array<{ pid: number; sessionId: string; terminalId: string }> = [];
  for (const row of rows) {
    if (row.pid === null || !Number.isInteger(row.pid) || row.pid <= 0) continue;
    result.push({ pid: row.pid, sessionId: row.session_id, terminalId: row.terminal_id });
  }
  return result;
}

export function getTerminal(terminalId: string, userId: string): SessionTerminalRecord | null {
  const row = sqliteGet<SessionTerminalRow>(
    'SELECT * FROM session_terminals WHERE terminal_id = ? AND user_id = ?',
    [terminalId, userId],
  );
  if (!row) return null;
  const record = rowToRecord(row);
  const state = liveTerminals.get(terminalId);
  if (!state) {
    return record;
  }
  // 输出进度是节流落库的（见 `appendDeltaInternal`）：读取时用内存态覆盖这两个
  // 字段，保证调用方拿到的始终是最新值（DB 行最多滞后一个节流窗口）。
  return {
    ...record,
    outputBytesTotal: Math.max(record.outputBytesTotal, state.totalBytes),
    outputTail: byteChunkText(state.tail) || record.outputTail,
  };
}

export type ReopenTerminalError =
  'terminal_not_found' | 'terminal_running' | 'terminal_not_reopenable';

export interface ReopenTerminalInput {
  terminalId: string;
  userId: string;
  /** 新进程的控制器：killTerminal() 仍需能打断重启后的进程。 */
  abortController?: AbortController;
  /**
   * 覆盖写回 `metadata_json`（可选）。
   *
   * 为什么需要：重启是「换一个**新进程**」——后端能力（`backend` / `interactive`）
   * 由新进程决定，可能与原行记录的不同。历史行可能是管道后端留下的
   * `interactive:false`，而当前运行时已能起真 PTY；不刷新这份元数据，`toPublicTerminal`
   * 会一直按旧值回报「降级」，前端降级提示条与「一键修复」入口就永远不会消失。
   */
  metadata?: Record<string, unknown>;
}

export interface ReopenTerminalResult {
  ok: boolean;
  error?: ReopenTerminalError;
  record?: SessionTerminalRecord;
}

/**
 * 把一个**已结束**的持久终端原地重开：同一 terminalId 改回 `running`，
 * 输出回放缓冲（`retainedSnapshots`）接续给新 state，`started_at` 保持不变。
 *
 * 调用方（`restartPersistentTerminal`）负责真正起进程；本函数只做状态与回放
 * 缓冲的交接，因此「状态回 running」与「首块新输出」之间的窗口会丢极少量输出 ——
 * 与新建终端时 `registerTerminal` 先于首块输出属同一类边界。
 *
 * 拒绝的两类：行不存在（terminal_not_found）；仍在运行的终端
 * （terminal_running —— 必须先 kill / close 再重启，避免误杀活进程）。
 */
export function reopenTerminal(input: ReopenTerminalInput): ReopenTerminalResult {
  const row = sqliteGet<SessionTerminalRow>(
    'SELECT * FROM session_terminals WHERE terminal_id = ? AND user_id = ?',
    [input.terminalId, input.userId],
  );
  if (!row) return { ok: false, error: 'terminal_not_found' };
  const status = row.status as SessionTerminalStatus;
  const live = liveTerminals.get(input.terminalId);
  if ((live !== undefined && !live.closed) || !isTerminalClosed(status)) {
    return { ok: false, error: 'terminal_running' };
  }
  if (row.kind !== 'foreground' || status === 'tmux-killed') {
    return { ok: false, error: 'terminal_not_reopenable' };
  }

  const retained = retainedSnapshots.get(input.terminalId);
  const now = Date.now();
  sqliteRun(
    `UPDATE session_terminals
        SET status = 'running', exit_code = NULL, ended_at_ms = NULL,
            last_activity_ms = ?, pid = NULL
      WHERE terminal_id = ? AND user_id = ?`,
    [now, input.terminalId, input.userId],
  );
  // 后端能力属于**进程**属性，重启换的就是进程 —— 不刷新这份元数据，
  // `toPublicTerminal` 会一直按旧值回报 `interactive:false`（历史管道后端行
  // 即使已经用真 PTY 重启，界面也还挂着「降级终端」提示）。
  if (input.metadata !== undefined) {
    sqliteRun(
      'UPDATE session_terminals SET metadata_json = ? WHERE terminal_id = ? AND user_id = ?',
      [JSON.stringify(input.metadata), input.terminalId, input.userId],
    );
  }

  const state: LiveTerminalState = {
    ...(input.abortController ? { abortController: input.abortController } : {}),
    sessionId: row.session_id,
    ...(row.client_request_id ? { clientRequestId: row.client_request_id } : {}),
    // 历史字节数继续沿用：seq 保持单调，重连时的增量去重不会把旧内容当新输出。
    lastEmitMs: now,
    lastEmittedBytes: retained?.totalBytes ?? row.output_bytes_total,
    pendingDelta: '',
    totalBytes: retained?.totalBytes ?? row.output_bytes_total,
    lastCumulativeText: '',
    pendingPersist: false,
    // 跨网关重启（`stale`）时进程内 ring 已随内存丢失，用持久化的 `output_tail`
    // 做种，至少能回放最后 8KB；否则重启后屏幕会是全空。
    ring: retained
      ? cloneByteChunkBuffer(retained.ring)
      : seedByteChunkBufferFromText(row.output_tail),
    tail: retained
      ? cloneByteChunkBuffer(retained.tail)
      : seedByteChunkBufferFromText(row.output_tail),
    trailingTimer: null,
    closed: false,
  };
  liveTerminals.set(input.terminalId, state);
  retainedSnapshots.delete(input.terminalId);

  const record = rowToRecord({
    ...row,
    status: 'running',
    exit_code: null,
    ended_at_ms: null,
    last_activity_ms: now,
    pid: null,
    // 返回值必须带**新**能力快照：调用方（`restartPersistentTerminal`）会把这条
    // record 直接回给路由，沿用 row 里的旧 metadata 会让「重启后仍是降级」继续上报。
    ...(input.metadata !== undefined ? { metadata_json: JSON.stringify(input.metadata) } : {}),
  });

  const startedChunk: StreamTerminalStartedChunk = {
    type: 'terminal_started',
    terminalId: input.terminalId,
    sessionId: row.session_id,
    toolName: row.tool_name,
    kind: row.kind,
    command: row.command,
    ...(row.description ? { description: row.description } : {}),
    cwd: row.cwd,
    startedAtMs: row.started_at_ms,
    ...(row.client_request_id ? { clientRequestId: row.client_request_id } : {}),
    // 与 `registerTerminal` 同源：重开的事件也要带归属，否则客户端重建本地行时
    // 会把用户的终端判成 agent 终端。
    source: resolveTerminalSource(record),
    ...(record.metadata['persistent'] === true ? { persistent: true } : {}),
    occurredAt: now,
  };
  emitRunEvent(row.session_id, row.client_request_id ?? undefined, startedChunk);

  return { ok: true, record };
}

export interface KillTerminalResult {
  found: boolean;
  alreadyClosed: boolean;
  killed: boolean;
}

/**
 * 「终止」路径补 SIGKILL 的延迟。
 *
 * 为什么不是 3 秒（`pty-backend` 的 `scheduleSigkill` 默认值）：交互式 shell
 * **会忽略 SIGTERM** —— 实测 `bash -i` 在 PTY 里收到进程组 SIGTERM 后 5 秒仍然
 * 存活（前台 `sleep` 也一起忽略），只有 SIGKILL 能结束它。旧实现把 SIGKILL 放在
 * 3 秒后，用户点「终止」等不到那一刻，观感就是「按了没反应」。
 *
 * 400ms 足够让遵守 SIGTERM 的程序（vim / htop 会保存状态）走完退出路径，
 * 又不至于让用户觉得卡住。
 */
const TERMINAL_SIGKILL_DELAY_MS = 400;

/**
 * 向终端的进程树发信号。返回是否至少成功发出了一次信号。
 *
 * 优先发**进程组**（负 pid）：PTY 子进程由 `Bun.spawn(cmd, { terminal })` 创建，
 * 实测它是进程组组长（`pgid === pid`），一次信号能带走 shell 与它的前台子进程。
 * 但 `record.pid` 可能是网关重启前留下的旧 pid（不是组长、甚至已被回收），
 * 此时负 pid 会抛 ESRCH —— 必须回退到单 pid，否则整次终止静默失效。
 */
function signalTerminalProcessTree(pid: number, signal: NodeJS.Signals): boolean {
  if (process.platform === 'win32') {
    // Windows 没有进程组信号语义；`process.kill(pid)` 已是最好的尽力而为。
    try {
      process.kill(pid, signal);
      return true;
    } catch {
      return false;
    }
  }
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    try {
      process.kill(pid, signal);
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * Attempt to kill a terminal.
 *
 * 三条不变量（旧实现同时踩了三条，现场表现是「点终止完全没反应」）：
 *
 * 1. **`abortController.abort()` 不等于「进程收到了信号」**——它只是让等待方
 *    提前退出。旧实现把 abort 计入 `triggered`，于是后面的「没发出去也要落终态」
 *    分支被跳过，行状态永远停在 `running`，前端拿到的 `terminal` 也是 running。
 * 2. **必须落终态**：用户点了终止，无论信号有没有发出去，行都必须变成 `killed`。
 *    真正的进程退出会由 spawn 管线的 exit handler 再标一次（同样 `killed`，幂等）。
 * 3. **SIGTERM 之后要短延迟补 SIGKILL**：交互式 shell 忽略 SIGTERM（见
 *    `TERMINAL_SIGKILL_DELAY_MS` 注释），只发 SIGTERM 等于没杀。
 */
export function killTerminal(input: { terminalId: string; userId: string }): KillTerminalResult {
  const record = getTerminal(input.terminalId, input.userId);
  if (!record) return { found: false, alreadyClosed: false, killed: false };
  if (isTerminalClosed(record.status)) {
    return { found: true, alreadyClosed: true, killed: false };
  }
  const state = liveTerminals.get(input.terminalId);
  // abort 只负责让等待方退出；exit handler 依据 `signal.aborted` 把自然退出
  // 标成 `killed`，所以这一步仍要保留。
  if (state?.abortController && !state.abortController.signal.aborted) {
    try {
      state.abortController.abort();
    } catch {
      /* 已经 abort 过，忽略 */
    }
  }
  // 非本机进程（SSH 远端通道）：`record.pid` / `state.pid` 指的是**另一台主机**
  // 上的进程号，走下面的 `process.kill` 只会 ESRCH，或者更糟 —— 撞上本机同号进程
  // 把它误杀。远端终端一律登记 `terminate` 钩子（关闭自己的 channel），此处优先
  // 调用它并直接收尾，绝不进入 pid 分支。
  if (state?.terminate !== undefined) {
    try {
      state.terminate();
    } catch (error) {
      // 钩子失败（连接已断 / channel 已 destroy）不影响终态收敛：行必须变
      // `killed`，否则界面永远停在 running。
      logGatewayWarn(
        '[session-terminal-registry] remote terminate hook failed:',
        error instanceof Error ? error.message : String(error),
      );
    }
    markTerminalExited({ terminalId: input.terminalId, status: 'killed' });
    return { found: true, alreadyClosed: false, killed: true };
  }
  const pid = state?.pid ?? record.pid;
  const signalSent =
    pid !== undefined && pid > 0 ? signalTerminalProcessTree(pid, 'SIGTERM') : false;
  if (signalSent && pid !== undefined && pid > 0) {
    // 交互式 shell 忽略 SIGTERM：短延迟后必须补 SIGKILL，否则进程一直活着。
    const sigkillTimer = setTimeout(() => {
      signalTerminalProcessTree(pid, 'SIGKILL');
    }, TERMINAL_SIGKILL_DELAY_MS);
    sigkillTimer.unref();
  }
  // tmux 伪终端没有我们拥有的进程，状态就是唯一可观察的结果。
  if (record.kind === 'tmux' && !signalSent) {
    markTerminalExited({ terminalId: input.terminalId, status: 'tmux-killed' });
    return { found: true, alreadyClosed: false, killed: true };
  }
  // 关键：无条件落终态。信号发没发出去都不能让行继续显示 running ——
  // 那正是「点了终止、界面毫无变化」的来源。
  markTerminalExited({ terminalId: input.terminalId, status: 'killed' });
  return { found: true, alreadyClosed: false, killed: true };
}

/**
 * Boot-time cleanup. Rows still flagged `running` after a gateway
 * restart point at processes that died with the previous instance; we
 * mark them `stale` so the UI doesn't show ghost terminals.
 *
 * Returns the number of rows updated.
 */
export function reconcileStaleRunningTerminalsAtBoot(): number {
  const now = Date.now();
  const rows = sqliteAll<{ terminal_id: string }>(
    `SELECT terminal_id FROM session_terminals WHERE status = 'running'`,
  );
  let staleCount = 0;
  for (const row of rows) {
    // Per-row resilience: one row's UPDATE throwing (DB lock / disk error)
    // must not abort the rest of the sweep — that would leave the remaining
    // ghost terminals stuck showing `running` in the UI after a restart. This
    // runs at boot, so isolate per row + warn, and return the ACTUAL number of
    // rows flipped to `stale` rather than the planned row count. (§0.104 class.)
    try {
      sqliteRun(
        `UPDATE session_terminals
           SET status = 'stale',
               ended_at_ms = COALESCE(ended_at_ms, ?),
               last_activity_ms = ?
         WHERE terminal_id = ?`,
        [now, now, row.terminal_id],
      );
      staleCount += 1;
    } catch (error) {
      logGatewayWarn(
        `[session-terminals] boot 期标记陈旧终端失败，已跳过：${row.terminal_id}：${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
  return staleCount;
}

export function deleteTerminalRecord(input: { terminalId: string; userId: string }): {
  found: boolean;
  deleted: boolean;
  refusedRunning: boolean;
} {
  const record = getTerminal(input.terminalId, input.userId);
  if (!record) return { found: false, deleted: false, refusedRunning: false };
  // Refuse to delete rows that still represent something live. For bash
  // that's `running`; for interactive_bash pseudo-terminals it's
  // `tmux-spawned` (the underlying tmux session is still out there).
  if (record.status === 'running' || record.status === 'tmux-spawned') {
    return { found: true, deleted: false, refusedRunning: true };
  }
  sqliteRun('DELETE FROM session_terminals WHERE terminal_id = ? AND user_id = ?', [
    input.terminalId,
    input.userId,
  ]);
  // The row is gone, so no further output will be produced — release any
  // low-latency subscribers that outlived the teardown, and drop the retained
  // replay buffer（已删除的终端不该继续占着 512KB 内存）。
  clearImmediateOutputListeners(input.terminalId);
  retainedSnapshots.delete(input.terminalId);
  return { found: true, deleted: true, refusedRunning: false };
}

/**
 * Rename a terminal — sets the user-defined display name. Pass `null`
 * or empty string to clear the custom name and revert to auto-naming.
 */
export function renameTerminal(input: {
  terminalId: string;
  userId: string;
  name: string | null;
}): { found: boolean; renamed: boolean } {
  const record = getTerminal(input.terminalId, input.userId);
  if (!record) return { found: false, renamed: false };
  const sanitized =
    input.name && input.name.trim().length > 0 ? input.name.trim().slice(0, 64) : null;
  sqliteRun('UPDATE session_terminals SET name = ? WHERE terminal_id = ? AND user_id = ?', [
    sanitized,
    input.terminalId,
    input.userId,
  ]);
  return { found: true, renamed: true };
}

/** Test hook — clears the in-memory map and DB rows. */
export function __resetSessionTerminalsForTest(): void {
  for (const state of liveTerminals.values()) {
    if (state.trailingTimer) clearTimeout(state.trailingTimer);
  }
  liveTerminals.clear();
  immediateOutputListeners.clear();
  retainedSnapshots.clear();
  try {
    sqliteRun('DELETE FROM session_terminals');
  } catch {
    /* DB not initialized — ignore for unit tests that mock sqlite. */
  }
}

/** Test hook — 模拟「网关重启后进程内回放缓存为空」，用于覆盖 `stale` 做种路径。 */
export function __clearRetainedSnapshotsForTest(): void {
  retainedSnapshots.clear();
}

/** Test hook — exposes the in-memory map size. */
export function __liveTerminalCountForTest(): number {
  return liveTerminals.size;
}

/**
 * Test hook — number of live immediate-output listeners, either for one
 * terminal or summed across all terminals. Proves the WS route releases its
 * subscription on close.
 */
export function __immediateOutputListenerCountForTest(terminalId?: string): number {
  if (terminalId !== undefined) {
    return immediateOutputListeners.get(terminalId)?.size ?? 0;
  }
  let total = 0;
  for (const listeners of immediateOutputListeners.values()) total += listeners.size;
  return total;
}
