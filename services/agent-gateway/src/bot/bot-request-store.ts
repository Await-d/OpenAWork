/**
 * Bot 间对话请求存储层（P1 · 261221-Bot能力加强实施方案）。
 *
 * 对齐 Orca `bot_requests` 语义：
 * - 链深上限 4（`BOT_REQUEST_MAX_DEPTH`），超限拒绝 `bot_request_depth_exceeded`；
 * - 同 `[fromBotId, toBotId, kind, subject, body, fromSessionId]` 的 pending 请求去重；
 * - `question` / `handoff` 唤醒接收方 Bot（创建 bot 会话并后台运行），`status` 只落库；
 * - 回复只记录首次 outcome（answered），后续回复不覆盖；
 * - pending 超过 TTL（24h）惰性过期；
 * - 所有请求按 `owner_user_id` 隔离，并写 `team_audit_logs`。
 */

import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { sqliteAll, sqliteGet, sqliteRun, sqliteRunWithChanges } from '../infra/db.js';
import { logGatewayWarn } from '../infra/gateway-logger.js';
import { logTeamAudit } from '../team/team-audit-store.js';
import { getBotById, listBots, type BotRecord } from './bot-store.js';
import { createBotChatSession } from './bot-session.js';

export const BOT_REQUEST_KINDS = ['question', 'handoff', 'status'] as const;
export type BotRequestKind = (typeof BOT_REQUEST_KINDS)[number];
export const botRequestKindSchema = z.enum(BOT_REQUEST_KINDS);

export const BOT_REQUEST_STATUSES = ['pending', 'answered', 'expired', 'denied'] as const;
export type BotRequestStatus = (typeof BOT_REQUEST_STATUSES)[number];

export const BOT_REQUEST_DIRECTIONS = ['inbox', 'outbox'] as const;
export type BotRequestDirection = (typeof BOT_REQUEST_DIRECTIONS)[number];

/** 请求链深上限（对齐 Orca NESTED_WORKER_MAX_DEPTH_DEFAULT = 4）。 */
export const BOT_REQUEST_MAX_DEPTH = 4;
/** pending 请求的存活时间：24 小时。 */
export const BOT_REQUEST_TTL_MS = 24 * 60 * 60 * 1000;
const BOT_REQUEST_TTL_SQL_MODIFIER = `-${Math.floor(BOT_REQUEST_TTL_MS / 1000)} seconds`;

export type BotRequestErrorCode =
  'bot_request_not_found' | 'bot_request_depth_exceeded' | 'bot_request_denied';

/** 带类型错误码的 Bot 请求异常，路由层据此映射 404 / 400 / 403。 */
export class BotRequestError extends Error {
  readonly code: BotRequestErrorCode;

  constructor(code: BotRequestErrorCode, message: string) {
    super(message);
    this.name = 'BotRequestError';
    this.code = code;
  }
}

export interface BotRequestRecord {
  id: string;
  ownerUserId: string;
  fromBotId: string;
  toBotId: string;
  fromBotName: string | null;
  toBotName: string | null;
  kind: BotRequestKind;
  subject: string;
  body: string;
  chainDepth: number;
  parentRequestId: string | null;
  dedupeKey: string;
  status: BotRequestStatus;
  answer: string | null;
  answerSessionId: string | null;
  fromSessionId: string | null;
  createdAt: string;
  answeredAt: string | null;
}

interface BotRequestRow {
  id: string;
  owner_user_id: string;
  from_bot_id: string;
  to_bot_id: string;
  kind: BotRequestKind;
  subject: string;
  body: string;
  chain_depth: number;
  parent_request_id: string | null;
  dedupe_key: string;
  status: BotRequestStatus;
  answer: string | null;
  answer_session_id: string | null;
  from_session_id: string | null;
  created_at: string;
  answered_at: string | null;
  from_bot_name: string | null;
  to_bot_name: string | null;
}

/** 唤醒接收方时调用后台运行器的输入（与 `runSessionInBackground` 对齐）。 */
export interface BotRequestRunInput {
  userId: string;
  sessionId: string;
  requestData: Record<string, unknown>;
}

/** 可注入的后台运行器；测试用替身避免真正触发 LLM。 */
export type BotRequestRunner = (input: BotRequestRunInput) => Promise<unknown> | void;

let botRequestRunnerOverride: BotRequestRunner | null = null;

/** 测试用：覆盖默认的后台运行器（传 null 恢复）。 */
export function setBotRequestRunnerForTesting(runner: BotRequestRunner | null): void {
  botRequestRunnerOverride = runner;
}

const BOT_REQUEST_SELECT = `
  SELECT r.id, r.owner_user_id, r.from_bot_id, r.to_bot_id, r.kind, r.subject, r.body,
         r.chain_depth, r.parent_request_id, r.dedupe_key, r.status, r.answer,
         r.answer_session_id, r.from_session_id, r.created_at, r.answered_at,
         fb.name AS from_bot_name, tb.name AS to_bot_name
    FROM bot_requests r
    LEFT JOIN bots fb ON fb.id = r.from_bot_id
    LEFT JOIN bots tb ON tb.id = r.to_bot_id
`;

function rowToBotRequest(row: BotRequestRow): BotRequestRecord {
  return {
    id: row.id,
    ownerUserId: row.owner_user_id,
    fromBotId: row.from_bot_id,
    toBotId: row.to_bot_id,
    fromBotName: row.from_bot_name,
    toBotName: row.to_bot_name,
    kind: row.kind,
    subject: row.subject,
    body: row.body,
    chainDepth: row.chain_depth,
    parentRequestId: row.parent_request_id,
    dedupeKey: row.dedupe_key,
    status: row.status,
    answer: row.answer,
    answerSessionId: row.answer_session_id,
    fromSessionId: row.from_session_id,
    createdAt: row.created_at,
    answeredAt: row.answered_at,
  };
}

function logBotRequestAudit(input: {
  action: 'bot_request_sent' | 'bot_request_answered' | 'bot_request_denied';
  ownerUserId: string;
  requestId: string;
  summary: string;
  detail: string;
  sessionId?: string | null;
}): void {
  try {
    logTeamAudit({
      action: input.action,
      actorUserId: input.ownerUserId,
      detail: input.detail,
      entityId: input.requestId,
      entityType: 'bot_request',
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      summary: input.summary,
      userId: input.ownerUserId,
    });
  } catch (error) {
    logGatewayWarn('[bot-request] 审计写入失败（不阻断请求）', {
      action: input.action,
      requestId: input.requestId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function logBotRequestDenied(input: {
  ownerUserId: string;
  entityId: string;
  summary: string;
  detail: string;
  sessionId?: string | null;
}): void {
  logBotRequestAudit({
    action: 'bot_request_denied',
    ownerUserId: input.ownerUserId,
    requestId: input.entityId,
    summary: input.summary,
    detail: input.detail,
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
  });
}

/** 惰性过期：把该账号下超过 TTL 的 pending 请求标记为 expired，返回变更行数。 */
export function expireStaleBotRequests(ownerUserId: string): number {
  return sqliteRunWithChanges(
    `UPDATE bot_requests
        SET status = 'expired'
      WHERE owner_user_id = ?
        AND status = 'pending'
        AND created_at <= datetime('now', ?)`,
    [ownerUserId, BOT_REQUEST_TTL_SQL_MODIFIER],
  );
}

function selectBotRequestById(ownerUserId: string, requestId: string): BotRequestRecord | null {
  const row = sqliteGet<BotRequestRow>(
    `${BOT_REQUEST_SELECT} WHERE r.id = ? AND r.owner_user_id = ? LIMIT 1`,
    [requestId, ownerUserId],
  );
  return row ? rowToBotRequest(row) : null;
}

/** 计算去重键：sha256([fromBotId, toBotId, kind, subject, body, fromSessionId ?? ''])。 */
export function computeBotRequestDedupeKey(input: {
  fromBotId: string;
  toBotId: string;
  kind: BotRequestKind;
  subject: string;
  body: string;
  fromSessionId?: string | null;
}): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        input.fromBotId,
        input.toBotId,
        input.kind,
        input.subject,
        input.body,
        input.fromSessionId ?? '',
      ]),
    )
    .digest('hex');
}

/**
 * 在 owner 范围内解析目标 Bot（支持 toBotId / toBotName）。
 *
 * - 目标 id 不存在 → `bot_request_not_found`；
 * - 目标 id 存在但跨 owner / 同名歧义 / 未提供目标 → `bot_request_denied`。
 */
export function resolveBotTarget(input: {
  ownerUserId: string;
  toBotId?: string;
  toBotName?: string;
}): BotRecord {
  const toBotId = input.toBotId?.trim();
  if (toBotId) {
    const ownerRow = sqliteGet<{ owner_user_id: string }>(
      'SELECT owner_user_id FROM bots WHERE id = ? LIMIT 1',
      [toBotId],
    );
    if (!ownerRow) {
      throw new BotRequestError('bot_request_not_found', '目标 Bot 不存在。');
    }
    if (ownerRow.owner_user_id !== input.ownerUserId) {
      logBotRequestDenied({
        ownerUserId: input.ownerUserId,
        entityId: toBotId,
        summary: '拒绝跨账号的 Bot 请求',
        detail: `reason=cross_owner;toBotId=${toBotId}`,
      });
      throw new BotRequestError('bot_request_denied', '目标 Bot 不属于当前账号。');
    }
    const bot = getBotById(input.ownerUserId, toBotId);
    if (!bot) {
      throw new BotRequestError('bot_request_not_found', '目标 Bot 不存在。');
    }
    if (bot.status !== 'active') {
      logBotRequestDenied({
        ownerUserId: input.ownerUserId,
        entityId: bot.id,
        summary: '拒绝向非 active 的 Bot 发送请求',
        detail: `reason=target_inactive;toBotId=${bot.id};status=${bot.status}`,
      });
      throw new BotRequestError(
        'bot_request_denied',
        `目标 Bot「${bot.name}」当前不可用（${bot.status}）。`,
      );
    }
    return bot;
  }

  const toBotName = input.toBotName?.trim();
  if (toBotName) {
    const matches = listBots(input.ownerUserId).filter((bot) => bot.name === toBotName);
    if (matches.length === 0) {
      throw new BotRequestError('bot_request_not_found', '目标 Bot 不存在。');
    }
    if (matches.length > 1) {
      logBotRequestDenied({
        ownerUserId: input.ownerUserId,
        entityId: toBotName,
        summary: '拒绝歧义的 Bot 请求',
        detail: `reason=ambiguous_name;toBotName=${toBotName}`,
      });
      throw new BotRequestError(
        'bot_request_denied',
        `存在多个名为「${toBotName}」的 Bot，请改用 toBotId。`,
      );
    }
    const [match] = matches;
    if (!match) {
      throw new BotRequestError('bot_request_not_found', '目标 Bot 不存在。');
    }
    if (match.status !== 'active') {
      logBotRequestDenied({
        ownerUserId: input.ownerUserId,
        entityId: match.id,
        summary: '拒绝向非 active 的 Bot 发送请求',
        detail: `reason=target_inactive;toBotId=${match.id};status=${match.status}`,
      });
      throw new BotRequestError(
        'bot_request_denied',
        `目标 Bot「${match.name}」当前不可用（${match.status}）。`,
      );
    }
    return match;
  }

  logBotRequestDenied({
    ownerUserId: input.ownerUserId,
    entityId: 'unknown',
    summary: '拒绝无效的 Bot 请求',
    detail: 'reason=missing_target',
  });
  throw new BotRequestError('bot_request_denied', '必须提供目标 Bot 的 id 或名称。');
}

/** 按单个引用解析目标 Bot：先按 id（任意 owner 以识别跨 owner），再按同 owner 名称。 */
export function resolveBotReference(input: { ownerUserId: string; reference: string }): BotRecord {
  const reference = input.reference.trim();
  if (!reference) {
    throw new BotRequestError('bot_request_denied', '必须提供目标 Bot 的 id 或名称。');
  }
  const ownerRow = sqliteGet<{ owner_user_id: string }>(
    'SELECT owner_user_id FROM bots WHERE id = ? LIMIT 1',
    [reference],
  );
  if (ownerRow) {
    if (ownerRow.owner_user_id !== input.ownerUserId) {
      logBotRequestDenied({
        ownerUserId: input.ownerUserId,
        entityId: reference,
        summary: '拒绝跨账号的 Bot 请求',
        detail: `reason=cross_owner;toBotId=${reference}`,
      });
      throw new BotRequestError('bot_request_denied', '目标 Bot 不属于当前账号。');
    }
    const bot = getBotById(input.ownerUserId, reference);
    if (bot) {
      return bot;
    }
  }
  return resolveBotTarget({ ownerUserId: input.ownerUserId, toBotName: reference });
}

export interface CreateBotRequestInput {
  ownerUserId: string;
  fromBotId: string;
  toBotId: string;
  kind: BotRequestKind;
  subject: string;
  body: string;
  fromSessionId?: string;
  parentRequestId?: string;
  skipWakeup?: boolean;
  /** 可选注入的后台运行器（优先级高于全局测试覆盖）。 */
  runner?: BotRequestRunner;
}

export interface CreateBotRequestResult {
  duplicate: boolean;
  request: BotRequestRecord;
}

function buildBotRequestWakeupMessage(request: BotRequestRecord, fromBot: BotRecord): string {
  return `[bot_request:${request.id}] from=@${fromBot.name} kind=${request.kind}\nsubject: ${request.subject}\n\n${request.body}\n\n请使用 bot_reply 工具回复该请求（requestId=${request.id}）。`;
}

async function defaultBotRequestRunner(input: BotRequestRunInput): Promise<void> {
  // 动态导入避免 bot/ 与 routes/stream-runtime 之间的静态循环与测试期重依赖。
  const { runSessionInBackground } = await import('../routes/stream-runtime.js');
  const result = await runSessionInBackground({
    userId: input.userId,
    sessionId: input.sessionId,
    requestData: input.requestData,
  });
  // 回合以 error 收尾时抛出，交给调用方记录日志并让请求不长期悬在 pending。
  if (result.stopReason === 'error') {
    throw new Error(result.errorSummary ?? '接收方 Bot 回合执行失败');
  }
}

async function wakeBotRequestRecipient(input: {
  ownerUserId: string;
  request: BotRequestRecord;
  fromBot: BotRecord;
  toBot: BotRecord;
  runner?: BotRequestRunner;
}): Promise<void> {
  const sessionId = createBotChatSession({
    ownerUserId: input.ownerUserId,
    bot: input.toBot,
    source: 'bot-request',
    extraMetadata: { botRequestId: input.request.id },
  });
  const runner = input.runner ?? botRequestRunnerOverride ?? defaultBotRequestRunner;
  await runner({
    userId: input.ownerUserId,
    sessionId,
    requestData: {
      clientRequestId: `bot-request:${input.request.id}`,
      message: buildBotRequestWakeupMessage(input.request, input.fromBot),
    },
  });
}

export function createBotRequest(input: CreateBotRequestInput): CreateBotRequestResult {
  expireStaleBotRequests(input.ownerUserId);

  // 发件 Bot 必须存在且归属当前账号。
  const fromOwnership = sqliteGet<{ owner_user_id: string }>(
    'SELECT owner_user_id FROM bots WHERE id = ? LIMIT 1',
    [input.fromBotId],
  );
  if (!fromOwnership) {
    throw new BotRequestError('bot_request_not_found', '发件 Bot 不存在。');
  }
  if (fromOwnership.owner_user_id !== input.ownerUserId) {
    logBotRequestDenied({
      ownerUserId: input.ownerUserId,
      entityId: input.fromBotId,
      summary: '拒绝跨账号的 Bot 请求',
      detail: `reason=from_cross_owner;fromBotId=${input.fromBotId}`,
      ...(input.fromSessionId ? { sessionId: input.fromSessionId } : {}),
    });
    throw new BotRequestError('bot_request_denied', '发件 Bot 不属于当前账号。');
  }
  const fromBot = getBotById(input.ownerUserId, input.fromBotId);
  if (!fromBot) {
    throw new BotRequestError('bot_request_not_found', '发件 Bot 不存在。');
  }
  if (fromBot.status !== 'active') {
    logBotRequestDenied({
      ownerUserId: input.ownerUserId,
      entityId: fromBot.id,
      summary: '拒绝非 active 的 Bot 发送请求',
      detail: `reason=from_inactive;fromBotId=${fromBot.id};status=${fromBot.status}`,
      ...(input.fromSessionId ? { sessionId: input.fromSessionId } : {}),
    });
    throw new BotRequestError(
      'bot_request_denied',
      `发件 Bot「${fromBot.name}」当前不可用（${fromBot.status}）。`,
    );
  }

  // 目标 Bot 必须同 owner（跨 owner / 无效目标拒绝）。
  const toBot = resolveBotTarget({ ownerUserId: input.ownerUserId, toBotId: input.toBotId });
  if (toBot.id === fromBot.id) {
    logBotRequestDenied({
      ownerUserId: input.ownerUserId,
      entityId: fromBot.id,
      summary: '拒绝 Bot 向自己发送请求',
      detail: `reason=self_request;fromBotId=${fromBot.id}`,
      ...(input.fromSessionId ? { sessionId: input.fromSessionId } : {}),
    });
    throw new BotRequestError('bot_request_denied', 'Bot 不能向自己发送请求。');
  }

  const kindParsed = botRequestKindSchema.safeParse(input.kind);
  if (!kindParsed.success) {
    throw new BotRequestError('bot_request_denied', '不支持的 Bot 请求类型。');
  }
  const kind = kindParsed.data;

  // 链深：有父请求时 parent.chain_depth + 1，否则 1；超过上限拒绝。
  let chainDepth = 1;
  let parentRequestId: string | null = null;
  if (input.parentRequestId) {
    const parentRow = sqliteGet<{ owner_user_id: string; chain_depth: number; to_bot_id: string }>(
      'SELECT owner_user_id, chain_depth, to_bot_id FROM bot_requests WHERE id = ? LIMIT 1',
      [input.parentRequestId],
    );
    if (!parentRow) {
      throw new BotRequestError('bot_request_not_found', '父请求不存在。');
    }
    if (parentRow.owner_user_id !== input.ownerUserId) {
      logBotRequestDenied({
        ownerUserId: input.ownerUserId,
        entityId: input.parentRequestId,
        summary: '拒绝跨账号的 Bot 请求链',
        detail: `reason=parent_cross_owner;parentRequestId=${input.parentRequestId}`,
        ...(input.fromSessionId ? { sessionId: input.fromSessionId } : {}),
      });
      throw new BotRequestError('bot_request_denied', '父请求不属于当前账号。');
    }
    // 只有父请求的接收方才能在其下继续发起子请求（保证链深真实反映调用链）。
    if (parentRow.to_bot_id !== input.fromBotId) {
      logBotRequestDenied({
        ownerUserId: input.ownerUserId,
        entityId: input.parentRequestId,
        summary: '拒绝伪造父请求的 Bot 请求链',
        detail: `reason=parent_not_recipient;parentRequestId=${input.parentRequestId};fromBotId=${input.fromBotId};parentToBotId=${parentRow.to_bot_id}`,
        ...(input.fromSessionId ? { sessionId: input.fromSessionId } : {}),
      });
      throw new BotRequestError('bot_request_denied', '父请求的接收方不是当前发件 Bot。');
    }
    chainDepth = parentRow.chain_depth + 1;
    parentRequestId = input.parentRequestId;
  }
  if (chainDepth > BOT_REQUEST_MAX_DEPTH) {
    throw new BotRequestError(
      'bot_request_depth_exceeded',
      `Bot 请求链深超过上限（最多 ${BOT_REQUEST_MAX_DEPTH} 层）。`,
    );
  }

  const subject = input.subject.trim();
  const body = input.body;
  const dedupeKey = computeBotRequestDedupeKey({
    fromBotId: fromBot.id,
    toBotId: toBot.id,
    kind,
    subject,
    body,
    fromSessionId: input.fromSessionId ?? null,
  });

  // 同 dedupe_key 的 pending 请求直接返回，不重复落库 / 唤醒。
  const existingRow = sqliteGet<BotRequestRow>(
    `${BOT_REQUEST_SELECT}
      WHERE r.owner_user_id = ? AND r.dedupe_key = ? AND r.status = 'pending'
      ORDER BY r.created_at ASC, r.rowid ASC
      LIMIT 1`,
    [input.ownerUserId, dedupeKey],
  );
  if (existingRow) {
    return { duplicate: true, request: rowToBotRequest(existingRow) };
  }

  const id = randomUUID();
  sqliteRun(
    `INSERT INTO bot_requests
       (id, owner_user_id, from_bot_id, to_bot_id, kind, subject, body, chain_depth,
        parent_request_id, dedupe_key, status, from_session_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
    [
      id,
      input.ownerUserId,
      fromBot.id,
      toBot.id,
      kind,
      subject,
      body,
      chainDepth,
      parentRequestId,
      dedupeKey,
      input.fromSessionId ?? null,
    ],
  );
  const request = selectBotRequestById(input.ownerUserId, id);
  if (!request) {
    throw new BotRequestError('bot_request_not_found', 'Bot 请求创建失败。');
  }

  logBotRequestAudit({
    action: 'bot_request_sent',
    ownerUserId: input.ownerUserId,
    requestId: request.id,
    summary: `Bot「${fromBot.name}」向「${toBot.name}」发送 ${kind} 请求`,
    detail: `kind=${kind};fromBotId=${fromBot.id};toBotId=${toBot.id};chainDepth=${chainDepth}${
      parentRequestId ? `;parentRequestId=${parentRequestId}` : ''
    }`,
    sessionId: input.fromSessionId ?? null,
  });

  // 只有 question / handoff 唤醒接收方；status 只落库展示。
  if (kind !== 'status' && input.skipWakeup !== true) {
    void wakeBotRequestRecipient({
      ownerUserId: input.ownerUserId,
      request,
      fromBot,
      toBot,
      ...(input.runner ? { runner: input.runner } : {}),
    }).catch((error: unknown) => {
      logGatewayWarn('[bot-request] 唤醒接收方 Bot 失败', {
        requestId: request.id,
        toBotId: toBot.id,
        error: error instanceof Error ? error.message : String(error),
      });
      // 唤醒失败后不再保持 pending（否则会在收件箱悬停 24 小时直到 TTL 过期）。
      sqliteRunWithChanges(
        `UPDATE bot_requests SET status = 'expired'
          WHERE id = ? AND owner_user_id = ? AND status = 'pending'`,
        [request.id, input.ownerUserId],
      );
    });
  }

  return { duplicate: false, request };
}

export interface AnswerBotRequestInput {
  ownerUserId: string;
  botId: string;
  requestId: string;
  body: string;
}

export interface AnswerBotRequestResult {
  request: BotRequestRecord;
  alreadyAnswered: boolean;
}

export function answerBotRequest(input: AnswerBotRequestInput): AnswerBotRequestResult {
  expireStaleBotRequests(input.ownerUserId);

  const existing = selectBotRequestById(input.ownerUserId, input.requestId);
  if (!existing) {
    throw new BotRequestError('bot_request_not_found', 'Bot 请求不存在。');
  }
  if (existing.toBotId !== input.botId) {
    logBotRequestDenied({
      ownerUserId: input.ownerUserId,
      entityId: existing.id,
      summary: '拒绝非接收方的 Bot 回复',
      detail: `reason=not_recipient;botId=${input.botId};toBotId=${existing.toBotId}`,
    });
    throw new BotRequestError('bot_request_denied', '只有接收方 Bot 可以回复该请求。');
  }
  // 只记录首次 outcome：answered / expired / denied 均不再覆盖。
  if (existing.status !== 'pending') {
    return { request: existing, alreadyAnswered: true };
  }

  const changed = sqliteRunWithChanges(
    `UPDATE bot_requests
        SET status = 'answered', answer = ?, answered_at = datetime('now')
      WHERE id = ? AND owner_user_id = ? AND status = 'pending'`,
    [input.body, existing.id, input.ownerUserId],
  );
  const updated = selectBotRequestById(input.ownerUserId, existing.id);
  if (!updated) {
    throw new BotRequestError('bot_request_not_found', 'Bot 请求不存在。');
  }
  if (changed === 0) {
    return { request: updated, alreadyAnswered: true };
  }

  logBotRequestAudit({
    action: 'bot_request_answered',
    ownerUserId: input.ownerUserId,
    requestId: updated.id,
    summary: `Bot 回复了 ${updated.kind} 请求`,
    detail: `kind=${updated.kind};fromBotId=${updated.fromBotId};toBotId=${updated.toBotId}`,
    sessionId: updated.fromSessionId,
  });
  return { request: updated, alreadyAnswered: false };
}

export interface ListBotRequestsInput {
  ownerUserId: string;
  botId: string;
  direction?: BotRequestDirection;
  status?: BotRequestStatus;
  limit?: number;
}

export function listBotRequests(input: ListBotRequestsInput): BotRequestRecord[] {
  expireStaleBotRequests(input.ownerUserId);

  const direction: BotRequestDirection = input.direction === 'outbox' ? 'outbox' : 'inbox';
  const limit = Math.min(100, Math.max(1, input.limit ?? 100));
  const params: Array<string | number> = [input.ownerUserId, input.botId];
  let sql = `${BOT_REQUEST_SELECT}
    WHERE r.owner_user_id = ? AND ${direction === 'inbox' ? 'r.to_bot_id' : 'r.from_bot_id'} = ?`;
  if (input.status) {
    sql += ' AND r.status = ?';
    params.push(input.status);
  }
  sql += ' ORDER BY r.created_at DESC, r.rowid DESC LIMIT ?';
  params.push(limit);

  return sqliteAll<BotRequestRow>(sql, params).map(rowToBotRequest);
}

export function getBotRequest(input: {
  ownerUserId: string;
  requestId: string;
}): BotRequestRecord | null {
  expireStaleBotRequests(input.ownerUserId);
  return selectBotRequestById(input.ownerUserId, input.requestId);
}
