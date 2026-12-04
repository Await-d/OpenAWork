import type { ToolDefinition } from '@openAwork/agent-core';
import type { Message, MessageContent } from '@openAwork/shared';
import { z } from 'zod';
import { sqliteAll, sqliteGet } from '../infra/db.js';
import { extractMessageText } from './session-message-store.js';
import { listSessionMessagesV2, v2ToV1Message } from '../message/message-v2-adapter.js';
import {
  tryMessageInfoFromRow,
  tryPartFromRow,
  type MessageV2Row,
  type PartV2Row,
} from '../message/message-v2-schema.js';
import { parseSessionMetadataJson } from './session-workspace-metadata.js';
import { listSessionTodoLanes } from '../tools/todo-tools.js';
import { listSessionFileDiffs } from './session-file-diff-store.js';
import { buildSessionFileChangesProjection } from './session-file-changes-projection.js';
import { getRunEventRunId, listSessionRunEvents } from './session-run-events.js';
import { listSessionSnapshots } from './session-snapshot-store.js';
import { logGatewayWarn } from '../infra/gateway-logger.js';
import {
  normalizeToolArgumentsForStorage,
  stringifyToolResultOutput,
} from '../tools/tool-result-contract.js';

interface SessionRow {
  id: string;
  metadata_json: string;
  state_status: string;
  title: string | null;
  created_at: string;
  updated_at: string;
}

interface SessionTranscriptRow {
  tool_name: string;
  request_id: string;
  is_error: number;
  duration_ms: number | null;
  created_at: string;
}

const MAX_FORMATTED_TOOL_PART_CHARS = 8_000;

/**
 * 摘要视图下每条消息正文的字符上限。
 *
 * `session_read` 默认只回最近若干条消息，并把每条长消息折叠到这个长度，
 * 避免一次调用把整段历史（历史上有单次 80 万字符的调用）灌进上下文。
 * 需要完整文本时显式传 `full: true`。
 */
const SESSION_READ_MESSAGE_PREVIEW_CHARS = 600;

/** `include_transcript` 的审计行上限，避免全量 audit_logs 一次性返回。 */
const SESSION_READ_TRANSCRIPT_ROW_LIMIT = 200;

/**
 * `session_read` 单次输出的字节预算（40 KiB）。
 *
 * 外层 `truncateToolOutput` 的模型视图上限是 50 KiB / 2000 行，但它是**纯 head-keep**：
 * 超限时从尾部硬切，而头部元信息（`Messages:` / `Pagination:`）会被完整保留 —— 于是
 * 「声称返回第 24–43 条」与「实际只看到前 6 条」并存，模型据此会误判自己已经读完，
 * 且 `Pagination` 还会说「已到最新」。
 *
 * 因此在本函数内先按字节预算逐条累加，让头部如实反映实际返回的范围，`Pagination`
 * 也基于真实边界给出续读参数。取值低于外层 50 KiB，是给头部元信息与截断提示留余量。
 */
const SESSION_READ_OUTPUT_BUDGET_BYTES = 40 * 1024;

/** 为 2000 行的外层模型视图上限预留头部和续读提示的行数。 */
const SESSION_READ_BODY_MAX_LINES = 1_900;

/**
 * `session_read` 的分页窗口。
 *
 * 序号是 **1-based 绝对序号**，与输出里的 `[Message N/M]` 完全对应（第 N 条 = 下标 N-1）。
 * `before` / `after` 都是**开区间**边界：`before` 表示「序号 < before」，`after` 表示
 * 「序号 > after」。越界值一律夹紧、不报错——模型据此翻页时算错一格不该让整次调用失败。
 */
export interface SessionReadWindow {
  /** 起始下标（0-based，含）。 */
  start: number;
  /** 结束下标（0-based，不含）。 */
  end: number;
  /** 本页是否已覆盖最早一条。 */
  atEarliest: boolean;
  /** 本页是否已覆盖最新一条。 */
  atLatest: boolean;
}

/**
 * 解析 `session_read` 的分页窗口。
 *
 * 都不传时保持历史行为（最近 `limit` 条）：尾部视图会随新消息增长而漂移，这是
 * 「看最新」的预期语义；`after` 从头部计数，对尾部追加天然稳定。
 *
 * 抽成纯函数是为了让边界（越界 / 空区间 / 单条）能脱离数据库单测。
 */
export function resolveSessionReadWindow(input: {
  total: number;
  limit: number;
  before?: number;
  after?: number;
}): SessionReadWindow {
  const total = Math.max(0, Math.trunc(input.total));
  const limit = Math.max(1, Math.trunc(input.limit));
  const clamp = (value: number, min: number, max: number): number =>
    Math.min(Math.max(value, min), max);

  // 1-based 序号 → 0-based 下标边界。
  const upperBound = input.before === undefined ? total : clamp(input.before - 1, 0, total);
  const lowerBound = input.after === undefined ? null : clamp(input.after, 0, total);

  // `after` 优先：从该点往后取 limit 条，再夹到 `before` 上界（两者都给时区间可能为空）。
  const start =
    lowerBound === null ? Math.max(0, upperBound - limit) : Math.min(lowerBound, upperBound);
  const end = lowerBound === null ? upperBound : Math.min(start + limit, upperBound);

  return { start, end, atEarliest: start <= 0, atLatest: end >= total };
}

/**
 * 分页续读提示。
 *
 * 直接给出**可照抄的参数**，而不是「还有更多」这类要模型自己换算下标的话：
 * 翻页本身已经够容易算错，不该再让它做一次心算。
 */
function buildSessionReadPaginationHint(
  range: { start: number; end: number },
  total: number,
): string {
  const parts: string[] = [];
  if (range.start > 0) {
    parts.push(`更早还有 ${range.start} 条 → 传 before=${range.start + 1}`);
  } else {
    parts.push('已到最早');
  }
  if (range.end < total) {
    parts.push(`更新还有 ${total - range.end} 条 → 传 after=${range.end}`);
  } else {
    parts.push('已到最新');
  }
  return `Pagination: ${parts.join(' ｜ ')}`;
}

const sessionListInputSchema = z.object({
  limit: z.number().int().min(1).max(100).optional(),
  from_date: z.string().optional(),
  to_date: z.string().optional(),
  project_path: z.string().optional(),
});

const sessionReadInputSchema = z.object({
  session_id: z.string().min(1),
  message_id: z.string().min(1).optional(),
  // 单条全文的正文偏移量（UTF-16），跟随输出提示续读。
  offset: z.number().int().min(0).optional(),
  include_todos: z.boolean().optional().default(false),
  include_transcript: z.boolean().optional().default(false),
  // 单页条数上限。默认 20；分页后不需要靠调大它来读长会话。
  limit: z.number().int().min(1).max(500).optional().default(20),
  // 默认折叠长消息（摘要视图）；显式传 true 才返回完整文本。
  full: z.boolean().optional().default(false),
  // 分页游标：序号是输出里 `[Message N/M]` 的 N（1-based 绝对序号）。
  // 越界值一律夹紧到合法区间，不报错——模型据此翻页时不该因为算错一格而失败。
  before: z.number().int().min(0).optional(),
  after: z.number().int().min(0).optional(),
});

const sessionSearchInputSchema = z.object({
  query: z.string().min(1),
  session_id: z.string().min(1).optional(),
  case_sensitive: z.boolean().optional().default(false),
  limit: z.number().int().min(1).max(100).optional().default(20),
});

const sessionInfoInputSchema = z.object({
  session_id: z.string().min(1),
});

export const sessionListToolDefinition: ToolDefinition<typeof sessionListInputSchema, z.ZodString> =
  {
    name: 'session_list',
    description: '列出所有 OpenAWork 会话，可选过滤。',
    inputSchema: sessionListInputSchema,
    outputSchema: z.string(),
    timeout: 30000,
    execute: async () => {
      throw new Error('session_list must execute through the gateway-managed sandbox path');
    },
  };

export const sessionReadToolDefinition: ToolDefinition<typeof sessionReadInputSchema, z.ZodString> =
  {
    name: 'session_read',
    description:
      '读取 OpenAWork 会话的消息与历史。可用 message_id 精确读取一条；传 full: true 读取全文，长消息按输出头部提示传 offset 续读。默认返回最近 20 条消息并折叠长文本。会话分页使用 before / after（值是 [Message N/M] 的 N），输出头部的 Pagination 行会给出下一步参数。',
    inputSchema: sessionReadInputSchema,
    outputSchema: z.string(),
    timeout: 30000,
    execute: async () => {
      throw new Error('session_read must execute through the gateway-managed sandbox path');
    },
  };

export const sessionSearchToolDefinition: ToolDefinition<
  typeof sessionSearchInputSchema,
  z.ZodString
> = {
  name: 'session_search',
  description: '在 OpenAWork 会话消息中搜索内容。',
  inputSchema: sessionSearchInputSchema,
  outputSchema: z.string(),
  timeout: 30000,
  execute: async () => {
    throw new Error('session_search must execute through the gateway-managed sandbox path');
  },
};

export const sessionInfoToolDefinition: ToolDefinition<typeof sessionInfoInputSchema, z.ZodString> =
  {
    name: 'session_info',
    description: '获取某个 OpenAWork 会话的元数据与统计信息。',
    inputSchema: sessionInfoInputSchema,
    outputSchema: z.string(),
    timeout: 30000,
    execute: async () => {
      throw new Error('session_info must execute through the gateway-managed sandbox path');
    },
  };

function formatDate(value: string | number | undefined): string {
  if (value === undefined) {
    return 'unknown';
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return 'unknown';
  }
  return date.toISOString();
}

/**
 * 行头括号内的附加限定词（合成通知专用）。
 *
 * 刻意放进**括号内、时间之后**，而不是角色之后：客户端的行头正则要求
 * 「角色 + 可选括号」收尾（见 `apps/web/src/components/chat/tool-call/shared/session-read-view.ts`
 * 的 `ENTRY_HEAD`）。加在角色之后会让旧客户端整行失配、这条通知从 UI 直接消失；
 * 放进括号最坏只是旧客户端解析不出时间（留空），消息本身不丢。
 *
 * 输出形态：` · subagent · scout · failed`（来源 · 来源名 · 非正常状态）。
 */
function buildNoticeSuffix(message: Message): string {
  if (message.role !== 'synthetic') return '';
  const metadata = message.metadata;
  if (!metadata || typeof metadata !== 'object') return '';

  const source = Reflect.get(metadata, 'source');
  if (typeof source !== 'string' || source.trim().length === 0) return '';

  const parts = [source.trim()];
  const agent = Reflect.get(metadata, 'agent');
  if (typeof agent === 'string' && agent.trim().length > 0) parts.push(agent.trim());
  // `done` 是常态，不占位；只有失败 / 取消才值得标出来。
  const state = Reflect.get(metadata, 'state');
  if (typeof state === 'string' && state.length > 0 && state !== 'done') parts.push(state);

  return ` · ${parts.join(' · ')}`;
}

/**
 * 通道会话的来源行。
 *
 * 通道来源是**会话级**属性——消息上没有通道字段，`channelMessageId` 只保存最新一条
 * （见 `channels/channel-session-store.ts`），无法回溯历史。所以这里只能说
 * 「这个会话来自哪个通道」，说不出「哪几条消息来自通道」。
 */
function buildChannelSourceLine(metadata: Record<string, unknown>): string | null {
  if (metadata['source'] !== 'channel') return null;

  const parts = ['channel'];
  const channel = metadata['channel'];
  if (channel !== null && typeof channel === 'object') {
    const type = Reflect.get(channel, 'type');
    if (typeof type === 'string' && type.trim().length > 0) parts.push(type.trim());
  }
  const chatId = metadata['channelChatId'];
  if (typeof chatId === 'string' && chatId.trim().length > 0) parts.push(chatId.trim());

  return `Source: ${parts.join(' · ')}`;
}

function formatMessageParts(message: Message): string {
  return message.content
    .map((content: MessageContent) => {
      const contentType = Reflect.get(content, 'type');
      if (contentType === 'text') {
        const text = Reflect.get(content, 'text');
        return typeof text === 'string' ? text : '';
      }
      if (contentType === 'tool_call') {
        const toolName = Reflect.get(content, 'toolName');
        const toolInput = Reflect.get(content, 'input');
        const normalizedInput = truncateText(
          normalizeToolArgumentsForStorage(toolInput ?? {}),
          MAX_FORMATTED_TOOL_PART_CHARS,
        );
        return `[tool_call] ${typeof toolName === 'string' ? toolName : ''} ${normalizedInput}`;
      }
      if (contentType === 'tool_result') {
        const output = Reflect.get(content, 'output');
        const normalizedOutput = truncateText(
          stringifyToolResultOutput(output),
          MAX_FORMATTED_TOOL_PART_CHARS,
        );
        return `[tool_result] ${normalizedOutput}`;
      }
      if (contentType === 'reasoning') {
        const text = Reflect.get(content, 'text');
        return typeof text === 'string' ? text : '';
      }
      if (contentType === 'modified_files_summary') {
        const title = Reflect.get(content, 'title');
        const summary = Reflect.get(content, 'summary');
        return `${typeof title === 'string' ? title : ''}: ${typeof summary === 'string' ? summary : ''}`;
      }
      return '';
    })
    .join('\n');
}

function listUserSessions(userId: string): SessionRow[] {
  return sqliteAll<SessionRow>(
    `SELECT id, metadata_json, state_status, title, created_at, updated_at
     FROM sessions
     WHERE user_id = ?
     ORDER BY updated_at DESC, created_at DESC`,
    [userId],
  );
}

function getUserSession(userId: string, sessionId: string): SessionRow | null {
  return (
    sqliteGet<SessionRow>(
      `SELECT id, metadata_json, state_status, title, created_at, updated_at
       FROM sessions
       WHERE id = ? AND user_id = ?
       LIMIT 1`,
      [sessionId, userId],
    ) ?? null
  );
}

function sessionMatchesProjectPath(session: SessionRow, projectPath: string | undefined): boolean {
  if (!projectPath) {
    return true;
  }
  const metadata = parseSessionMetadataJson(session.metadata_json);
  const workingDirectory =
    typeof metadata['workingDirectory'] === 'string' ? metadata['workingDirectory'] : '';
  return workingDirectory === projectPath || workingDirectory.startsWith(`${projectPath}/`);
}

function sessionWithinDateRange(
  session: SessionRow,
  fromDate: string | undefined,
  toDate: string | undefined,
): boolean {
  const updatedAt = Date.parse(session.updated_at);
  if (Number.isNaN(updatedAt)) {
    return true;
  }
  if (fromDate) {
    const from = Date.parse(fromDate);
    if (!Number.isNaN(from) && updatedAt < from) {
      return false;
    }
  }
  if (toDate) {
    const to = Date.parse(toDate);
    if (!Number.isNaN(to) && updatedAt > to) {
      return false;
    }
  }
  return true;
}

function truncateText(value: string, maxLength = 120): string {
  return value.length > maxLength ? `${value.slice(0, maxLength - 1)}…` : value;
}

function countChildSessions(userId: string, sessionId: string): number {
  return sqliteAll<{ id: string; metadata_json: string }>(
    `SELECT id, metadata_json FROM sessions WHERE user_id = ?`,
    [userId],
  ).filter((row) => parseSessionMetadataJson(row.metadata_json)['parentSessionId'] === sessionId)
    .length;
}

function listSessionTranscriptRows(userId: string, sessionId: string): SessionTranscriptRow[] {
  return sqliteAll<SessionTranscriptRow>(
    `SELECT audit_logs.tool_name, audit_logs.request_id, audit_logs.is_error, audit_logs.duration_ms, audit_logs.created_at
     FROM audit_logs
     INNER JOIN sessions ON sessions.id = audit_logs.session_id
     WHERE sessions.user_id = ? AND audit_logs.session_id = ?
     ORDER BY audit_logs.created_at ASC`,
    [userId, sessionId],
  );
}

async function loadSessionRuntimeStatus(input: { sessionId: string; userId: string }) {
  const { reconcileSessionRuntime } = await import('./session-runtime-reconciler.js');
  return reconcileSessionRuntime(input);
}

export async function runSessionListTool(
  userId: string,
  input: z.infer<typeof sessionListInputSchema>,
): Promise<string> {
  const sessions = listUserSessions(userId)
    .filter((session) => sessionMatchesProjectPath(session, input.project_path))
    .filter((session) => sessionWithinDateRange(session, input.from_date, input.to_date));
  const limited = input.limit ? sessions.slice(0, input.limit) : sessions;
  if (limited.length === 0) {
    return 'No sessions found.';
  }

  const rows = await Promise.all(
    // Per-session resilience: one session whose runtime reconciliation (DB
    // writes + finalizeChildTaskRun) or message read throws must not reject
    // the WHOLE `session_list` tool and blank the agent's entire listing.
    // Fall back to the cheap persisted `state_status` column for that row,
    // mirroring the batch `reconcileAllSessionRuntimes` which collects
    // `failedSessionIds` instead of aborting.
    limited.map(async (session) => {
      try {
        const messageCount = listSessionMessagesV2({ sessionId: session.id, userId }).length;
        const runtime = await loadSessionRuntimeStatus({ sessionId: session.id, userId });
        return `| ${session.id} | ${messageCount} | ${formatDate(session.created_at)} | ${formatDate(session.updated_at)} | ${runtime.status ?? session.state_status} | ${truncateText(session.title ?? '')} |`;
      } catch (error) {
        logGatewayWarn(
          `[session-manager] session_list 行 ${session.id} 运行时状态读取失败，降级为持久状态：${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        return `| ${session.id} | ? | ${formatDate(session.created_at)} | ${formatDate(session.updated_at)} | ${session.state_status} | ${truncateText(session.title ?? '')} |`;
      }
    }),
  );

  return [
    '| Session ID | Messages | First | Last | Status | Title |',
    '| --- | ---: | --- | --- | --- | --- |',
    ...rows,
  ].join('\n');
}

function readSessionMessageById(
  userId: string,
  session: SessionRow,
  messageId: string,
  full: boolean,
  offset = 0,
): string {
  // 按主键精确命中，同时保留会话列表读取使用的两层范围。
  const row = sqliteGet<MessageV2Row>(
    'SELECT * FROM message_v2 WHERE id = ? AND session_id = ? AND user_id = ?',
    [messageId, session.id, userId],
  );
  const info = row ? tryMessageInfoFromRow(row) : null;
  if (!info) return `Message not found: ${messageId}`;

  const parts = sqliteAll<PartV2Row>(
    'SELECT * FROM part_v2 WHERE message_id = ? AND session_id = ? AND user_id = ? ORDER BY id ASC',
    [info.id, session.id, userId],
  ).flatMap((partRow) => {
    const part = tryPartFromRow(partRow);
    return part ? [part] : [];
  });
  const message = v2ToV1Message({ info, parts });
  const body = formatMessageParts(message);
  let page = truncateText(body, SESSION_READ_MESSAGE_PREVIEW_CHARS);
  let hint = page !== body ? '需要完整文本时传 full: true。' : '';
  if (full) {
    let start = Math.min(offset, body.length);
    // 容忍手填游标落在代理对中间，续读提示生成的游标总是完整字符的边界。
    if (start > 0 && (body.codePointAt(start - 1) ?? 0) > 0xffff) start -= 1;
    let end = start;
    let bytes = 0;
    let lines = 1;
    for (const char of body.slice(start)) {
      bytes += Buffer.byteLength(char, 'utf8');
      if (char === '\n') lines += 1;
      if (bytes > SESSION_READ_OUTPUT_BUDGET_BYTES || lines > SESSION_READ_BODY_MAX_LINES) break;
      end += char.length;
    }
    page = body.slice(start, end);
    hint =
      end < body.length
        ? `当前仅返回部分正文，续读请调用 session_read(${JSON.stringify({ session_id: session.id, message_id: messageId, full: true, offset: end })})。`
        : '';
  }

  const channelSource = buildChannelSourceLine(parseSessionMetadataJson(session.metadata_json));
  return [
    `Session: ${session.id}`,
    ...(channelSource ? [channelSource] : []),
    'Messages: 1（按 ID 读取）',
    ...(hint ? [`提示：${hint}`] : []),
    '',
    `[Message 1/1] ${message.role} (${formatDate(message.createdAt)}${buildNoticeSuffix(message)})`,
    page || '(empty)',
  ].join('\n');
}

export function runSessionReadTool(
  userId: string,
  input: z.infer<typeof sessionReadInputSchema>,
): string {
  const session = getUserSession(userId, input.session_id);
  if (!session) {
    return `Session not found: ${input.session_id}`;
  }
  if (input.message_id !== undefined) {
    return readSessionMessageById(userId, session, input.message_id, input.full, input.offset);
  }

  const allMessages = listSessionMessagesV2({ sessionId: session.id, userId });
  const total = allMessages.length;
  // 默认摘要视图：只取最近 limit 条；before / after 支持往前 / 往后翻页。
  const window = resolveSessionReadWindow({
    total,
    limit: input.limit,
    before: input.before,
    after: input.after,
  });
  const sliced = allMessages.slice(window.start, window.end);

  // 先按字节预算逐条装配正文，再回填头部：头部（Messages / Pagination）必须描述
  // **实际返回的范围**，否则外层 head-keep 截断后会留下「声称第 24–43 条、实际
  // 只有前 6 条」的自相矛盾输出（详见 SESSION_READ_OUTPUT_BUDGET_BYTES）。
  const bodyBlocks: string[] = [];
  let emitted = 0;
  let budgetUsed = 0;
  for (const message of sliced) {
    const header = `[Message ${window.start + emitted + 1}/${total}] ${message.role} (${formatDate(message.createdAt)}${buildNoticeSuffix(message)})`;
    const rawBody = formatMessageParts(message).trim();
    const body =
      rawBody.length === 0
        ? '(empty)'
        : input.full
          ? rawBody
          : truncateText(rawBody, SESSION_READ_MESSAGE_PREVIEW_CHARS);
    const block = `${header}\n${body}\n`;
    const blockBytes = Buffer.byteLength(block, 'utf8');
    // 至少返回一条：单条自身就超预算时也要给出内容，否则模型拿到空页无从判断。
    if (emitted > 0 && budgetUsed + blockBytes > SESSION_READ_OUTPUT_BUDGET_BYTES) break;
    bodyBlocks.push(block);
    budgetUsed += blockBytes;
    emitted += 1;
  }
  const emittedEnd = window.start + emitted;
  const budgetTruncated = emittedEnd < window.end;

  const paged = input.before !== undefined || input.after !== undefined;
  // 全量覆盖且未分页时不加后缀（旧行为）；否则如实写出实际返回的区间。
  const coversEverything = !paged && window.start === 0 && emittedEnd === total;
  const coverage = coversEverything
    ? ''
    : emitted === 0
      ? '（本页为空）'
      : paged
        ? `（显示第 ${window.start + 1}–${emittedEnd} 条）`
        : `（仅显示最近 ${emitted} 条，即第 ${window.start + 1}–${emittedEnd} 条）`;
  const hintParts: string[] = [];
  if (!input.full) {
    hintParts.push(
      `默认折叠长消息（每条约 ${SESSION_READ_MESSAGE_PREVIEW_CHARS} 字符）；需要完整文本时传 full: true。`,
    );
  }
  if (budgetTruncated) {
    hintParts.push(
      `本页候选 ${window.end - window.start} 条，超出单次输出预算（${Math.floor(SESSION_READ_OUTPUT_BUDGET_BYTES / 1024)} KiB），已返回前 ${emitted} 条；按 Pagination 继续或减小 limit。`,
    );
  }
  const channelSource = buildChannelSourceLine(parseSessionMetadataJson(session.metadata_json));
  const lines = [
    `Session: ${session.id}`,
    ...(channelSource ? [channelSource] : []),
    `Messages: ${total}${coverage}`,
    // 分页提示必须留在**消息之前**：客户端 `applyMetaLine` 只认
    // Session / Messages / Date Range / Source / 提示 五个前缀，不认识的头部行会被
    // 静默丢弃；而放到消息之后会被当成最后一条消息的正文（`current.lines.push`），
    // 把转录内容污染掉。
    ...(total > 0
      ? [buildSessionReadPaginationHint({ start: window.start, end: emittedEnd }, total)]
      : []),
    `Date Range: ${formatDate(session.created_at)} to ${formatDate(session.updated_at)}`,
    ...(hintParts.length > 0 ? [`提示：${hintParts.join(' ')}`] : []),
    '',
    ...bodyBlocks,
  ];

  if (input.include_todos) {
    const lanes = listSessionTodoLanes(session.id);
    lines.push('Todos:');
    lines.push(JSON.stringify(lanes, null, 2));
    lines.push('');
  }

  if (input.include_transcript) {
    lines.push('Transcript:');
    const transcriptRows = listSessionTranscriptRows(userId, session.id);
    const visibleTranscriptRows = transcriptRows.slice(0, SESSION_READ_TRANSCRIPT_ROW_LIMIT);
    if (visibleTranscriptRows.length === 0) {
      lines.push('(empty)');
    } else {
      visibleTranscriptRows.forEach((row, index) => {
        lines.push(
          `${index + 1}. [${formatDate(row.created_at)}] ${row.tool_name} · ${row.is_error === 1 ? 'error' : 'ok'}${row.duration_ms !== null ? ` · ${row.duration_ms}ms` : ''} · ${row.request_id}`,
        );
      });
      if (transcriptRows.length > visibleTranscriptRows.length) {
        lines.push(
          `…（仅显示前 ${visibleTranscriptRows.length} 条，共 ${transcriptRows.length} 条）`,
        );
      }
    }
    const runEvents = listSessionRunEvents(session.id);
    if (runEvents.length > 0) {
      lines.push('Run Events:');
      runEvents.slice(0, 50).forEach((event, index) => {
        const runId = getRunEventRunId(event);
        lines.push(
          `${index + 1}. [${formatDate(event.occurredAt)}] ${event.type}${runId ? ` · ${runId}` : ''}${event.eventId ? ` · ${event.eventId}` : ''}`,
        );
      });
    }
  }

  const fileDiffs = listSessionFileDiffs({ sessionId: session.id, userId });
  const snapshots = listSessionSnapshots({ sessionId: session.id, userId });
  const fileChanges = buildSessionFileChangesProjection({ fileDiffs, snapshots });
  if (fileChanges.summary.totalFileDiffs > 0) {
    lines.push('Debug File Diffs:');
    fileChanges.fileDiffs.slice(0, 20).forEach((diff) => {
      lines.push(
        `- ${diff.file} (+${diff.additions} / -${diff.deletions}) · guarantee=${diff.guaranteeLevel ?? 'unknown'} · source=${diff.sourceKind ?? 'unknown'}`,
      );
    });
  }
  if (fileChanges.summary.snapshotCount > 0) {
    lines.push('Debug Snapshots:');
    fileChanges.snapshots.slice(0, 20).forEach((snapshot) => {
      lines.push(
        `- ${snapshot.snapshotRef} · scope=${snapshot.scopeKind} · files=${snapshot.summary.files} · +${snapshot.summary.additions} / -${snapshot.summary.deletions} · weakest=${snapshot.summary.guaranteeLevel ?? 'unknown'}`,
      );
    });
  }

  return lines.join('\n').trim();
}

export function runSessionSearchTool(
  userId: string,
  input: z.infer<typeof sessionSearchInputSchema>,
): string {
  const sessions = input.session_id
    ? [getUserSession(userId, input.session_id)].filter(Boolean)
    : listUserSessions(userId);
  const query = input.case_sensitive ? input.query : input.query.toLowerCase();
  const results: string[] = [];

  for (const session of sessions) {
    if (!session) {
      continue;
    }
    const messages = listSessionMessagesV2({ sessionId: session.id, userId });
    for (const message of messages) {
      const text = extractMessageText(message);
      const haystack = input.case_sensitive ? text : text.toLowerCase();
      if (!haystack.includes(query)) {
        continue;
      }
      results.push(
        `[${session.id}] Message ${message.id} (${message.role})\n${truncateText(text.replace(/\s+/g, ' '), 220)}`,
      );
      if (results.length >= input.limit) {
        break;
      }
    }
    if (results.length >= input.limit) {
      break;
    }
  }

  if (results.length === 0) {
    return 'No matches found.';
  }

  return `Found ${results.length} matches:\n\n${results.join('\n\n')}`;
}

export async function runSessionInfoTool(
  userId: string,
  input: z.infer<typeof sessionInfoInputSchema>,
): Promise<string> {
  const session = getUserSession(userId, input.session_id);
  if (!session) {
    return `Session not found: ${input.session_id}`;
  }

  const messages = listSessionMessagesV2({ sessionId: session.id, userId });
  const lanes = listSessionTodoLanes(session.id);
  const metadata = parseSessionMetadataJson(session.metadata_json);
  const fileDiffs = listSessionFileDiffs({ sessionId: session.id, userId });
  const snapshots = listSessionSnapshots({ sessionId: session.id, userId });
  const fileChanges = buildSessionFileChangesProjection({ fileDiffs, snapshots });
  const firstMessage = messages[0];
  const lastMessage = messages.at(-1);
  const runtime = await loadSessionRuntimeStatus({ sessionId: session.id, userId });
  return [
    `Session ID: ${session.id}`,
    `Messages: ${messages.length}`,
    `Date Range: ${formatDate(firstMessage?.createdAt ?? session.created_at)} to ${formatDate(lastMessage?.createdAt ?? session.updated_at)}`,
    `Status: ${runtime.status ?? session.state_status}`,
    `Has Todos: ${lanes.main.length + lanes.temp.length > 0 ? 'Yes' : 'No'} (${lanes.main.length + lanes.temp.length} items)`,
    `File Diffs: ${fileChanges.summary.totalFileDiffs}`,
    `Snapshots: ${fileChanges.summary.snapshotCount}`,
    `Weakest Guarantee: ${fileChanges.summary.weakestGuaranteeLevel ?? 'unknown'}`,
    `Sources: ${fileChanges.summary.sourceKinds.join(', ') || 'none'}`,
    `Latest Snapshot: ${fileChanges.summary.latestSnapshotRef ?? 'None'}`,
    `Children: ${countChildSessions(userId, session.id)}`,
    `Parent Session: ${typeof metadata['parentSessionId'] === 'string' ? metadata['parentSessionId'] : 'None'}`,
  ].join('\n');
}
