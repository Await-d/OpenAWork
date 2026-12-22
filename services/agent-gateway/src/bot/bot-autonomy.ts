/**
 * Bot 记忆与自治（P4 · 261221-Bot能力加强实施方案）。
 *
 * - 自动记忆整理（memory upkeep）：生成整理提示词、应用整理结果并保留历史版本；
 * - 只读巡检（look around）：生成只读巡检会话，产出 informational 建议通知；
 * - 分配唤醒（assign）：把通知 / 任务池条目作为上下文分配给 Bot 并唤醒会话。
 *
 * 后台执行统一走可注入 runner（默认 `runSessionInBackground`），同一 Bot 的
 * upkeep / look around 用模块级 Set 做单飞，避免定时与手动触发并发跑两轮。
 */

import { randomUUID } from 'node:crypto';
import { sqliteGet } from '../infra/db.js';
import { logGatewayWarn } from '../infra/gateway-logger.js';
import { listSessionMessagesV2 } from '../message/message-v2-adapter.js';
import { createNotification } from '../session/notification-store.js';
import { logTeamAudit } from '../team/team-audit-store.js';
import { createBotChatSession } from './bot-session.js';
import { getBotById, updateBotMemory, type BotRecord } from './bot-store.js';
import { BOT_MEMORY_MAX_CHARS, saveBotMemoryRevision } from './bot-memory-store.js';

export { BOT_MEMORY_MAX_CHARS };

export type BotAutonomyErrorCode =
  'bot_not_found' | 'bot_not_active' | 'bot_assign_target_not_found' | 'bot_memory_too_long';

/** Bot 自治操作的可识别错误（路由层据此映射 HTTP 状态码）。 */
export class BotAutonomyError extends Error {
  readonly code: BotAutonomyErrorCode;

  constructor(code: BotAutonomyErrorCode, message: string) {
    super(message);
    this.name = 'BotAutonomyError';
    this.code = code;
  }
}

export interface BotAutonomyRunnerInput {
  sessionId: string;
  userId: string;
  requestData: { clientRequestId: string; message: string };
}

export type BotAutonomyRunner = (input: BotAutonomyRunnerInput) => Promise<unknown> | void;

export type BotAutonomyRunResult =
  { ok: true; sessionId: string } | { ok: false; reason: 'already_running' };

export type BotAssignKind = 'notification' | 'task';

export interface BotAssignTarget {
  kind: BotAssignKind;
  id: string;
  title: string;
  status: string;
  detail: string;
  sessionId: string | null;
}

const memoryUpkeepInFlight = new Set<string>();
const lookAroundInFlight = new Set<string>();
const assignInFlight = new Set<string>();
let runnerOverride: BotAutonomyRunner | null = null;

/** 测试用：覆盖后台 runner（传 null 恢复默认 runSessionInBackground）。 */
export function __setBotAutonomyRunnerForTesting(runner: BotAutonomyRunner | null): void {
  runnerOverride = runner;
}

/** 测试用：清空单飞状态。 */
export function __resetBotAutonomyInFlightForTesting(): void {
  memoryUpkeepInFlight.clear();
  lookAroundInFlight.clear();
  assignInFlight.clear();
}

async function defaultBotAutonomyRunner(input: BotAutonomyRunnerInput): Promise<void> {
  // 动态 import：stream-runtime 反向依赖链较长，避免模块初始化阶段成环。
  const { runSessionInBackground } = await import('../routes/stream-runtime.js');
  const result = await runSessionInBackground({
    requestData: input.requestData,
    sessionId: input.sessionId,
    userId: input.userId,
  });
  if (result.stopReason === 'error') {
    throw new Error(result.errorSummary ?? '后台自治回合执行失败');
  }
}

function resolveRunner(runner?: BotAutonomyRunner): BotAutonomyRunner {
  return runner ?? runnerOverride ?? defaultBotAutonomyRunner;
}

function requireActiveBot(ownerUserId: string, botId: string): BotRecord {
  const bot = getBotById(ownerUserId, botId);
  if (!bot) {
    throw new BotAutonomyError('bot_not_found', '目标 Bot 不存在。');
  }
  if (bot.status !== 'active') {
    throw new BotAutonomyError('bot_not_active', 'Bot 当前不可用。');
  }
  return bot;
}

/**
 * 启动后台 runner 并把异常 / 清理都收口。
 *
 * runner 为 fire-and-forget：请求立即返回 sessionId，失败只记 warn，不产生未处理 rejection。
 */
function launchRunner(
  runner: BotAutonomyRunner,
  input: BotAutonomyRunnerInput,
  cleanup: () => void,
  label: string,
  onSuccess?: () => void,
): void {
  let pending: Promise<unknown>;
  try {
    pending = Promise.resolve(runner(input));
  } catch (error) {
    cleanup();
    throw error;
  }
  void pending
    .then(
      () => {
        if (!onSuccess) return;
        try {
          onSuccess();
        } catch (error) {
          logGatewayWarn(`[bot-autonomy] ${label}后处理失败`, {
            sessionId: input.sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      },
      (error: unknown) => {
        logGatewayWarn(`[bot-autonomy] ${label}后台执行失败`, {
          sessionId: input.sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      },
    )
    .finally(() => {
      cleanup();
    });
}

function logBotAutonomyAudit(input: {
  action: 'bot_memory_upkeep' | 'bot_assign';
  botId: string;
  ownerUserId: string;
  summary: string;
  detail?: string;
  sessionId?: string | null;
}): void {
  try {
    logTeamAudit({
      action: input.action,
      actorUserId: input.ownerUserId,
      entityId: input.botId,
      entityType: 'bot',
      summary: input.summary,
      userId: input.ownerUserId,
      ...(input.detail ? { detail: input.detail } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    });
  } catch (error) {
    logGatewayWarn('[bot-autonomy] 审计写入失败（不阻断请求）', {
      botId: input.botId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** 生成记忆整理提示词：必须通过 bot_memory_replace 工具写回记忆。 */
export function buildMemoryUpkeepPrompt(bot: BotRecord): string {
  const lines = [
    `你是数字同事「${bot.name}」。现在请执行一次记忆整理（Memory Upkeep）。`,
    '',
    '任务：回顾你最近的工作（会话、任务、用户偏好与长期事实），把仍然重要的信息整理成更新后的 MEMORY.md。',
    '',
    '要求：',
    '1. 保持简洁，只保留长期有价值的事实、偏好、约定与未完成事项；删除过时或重复内容。',
    '2. 不要编造未发生的事实；不确定的信息不要写入。',
    '3. 必须调用 bot_memory_replace 工具把整理后的记忆写回：memory 传完整 MEMORY.md 全文（Markdown），reason 简述本次整理要点。',
    '4. 只有 bot_memory_replace 调用成功才算完成；不要在回复正文里输出完整 MEMORY.md，也不要只把记忆写在回复里。',
    '5. 写回成功后，用 1-2 句中文向用户总结本次整理的变化。',
    `6. 记忆长度不超过 ${BOT_MEMORY_MAX_CHARS} 字符。`,
  ];
  if (bot.purpose.trim()) {
    lines.push('', `当前职责：${bot.purpose.trim()}`);
  }
  if (bot.memory.trim()) {
    lines.push('', '当前 MEMORY.md：', bot.memory.trim());
  }
  return lines.join('\n');
}

/**
 * 应用一次记忆整理结果：先保存旧记忆历史，再覆盖 bots.memory，并写审计。
 *
 * 记忆未变化时不产生历史版本（避免无意义噪音）。
 */
export function applyMemoryUpkeepResult(input: {
  ownerUserId: string;
  botId: string;
  memory: string;
  reason: string;
}): BotRecord {
  if (input.memory.length > BOT_MEMORY_MAX_CHARS) {
    throw new BotAutonomyError(
      'bot_memory_too_long',
      `Bot 记忆长度不能超过 ${BOT_MEMORY_MAX_CHARS} 字符。`,
    );
  }
  const bot = getBotById(input.ownerUserId, input.botId);
  if (!bot) {
    throw new BotAutonomyError('bot_not_found', '目标 Bot 不存在。');
  }
  const reason = input.reason.trim() || '自动整理记忆';
  if (bot.memory !== input.memory) {
    saveBotMemoryRevision({
      ownerUserId: input.ownerUserId,
      botId: input.botId,
      memory: bot.memory,
      reason: `整理前快照：${reason}`,
    });
  }
  const updated = updateBotMemory(input.ownerUserId, input.botId, input.memory);
  if (!updated) {
    throw new BotAutonomyError('bot_not_found', '目标 Bot 不存在。');
  }
  logBotAutonomyAudit({
    action: 'bot_memory_upkeep',
    botId: input.botId,
    ownerUserId: input.ownerUserId,
    summary: `记忆整理完成：${bot.name}`,
    detail: `reason=${reason}; chars=${bot.memory.length}->${input.memory.length}`,
  });
  return updated;
}

/** 触发一次记忆整理会话（单飞；后台执行）。 */
export async function runBotMemoryUpkeep(input: {
  ownerUserId: string;
  botId: string;
  reason?: string;
  runner?: BotAutonomyRunner;
}): Promise<BotAutonomyRunResult> {
  if (memoryUpkeepInFlight.has(input.botId)) {
    return { ok: false, reason: 'already_running' };
  }
  const bot = requireActiveBot(input.ownerUserId, input.botId);
  memoryUpkeepInFlight.add(bot.id);
  try {
    const sessionId = createBotChatSession({
      ownerUserId: input.ownerUserId,
      bot,
      source: 'memory-upkeep',
      title: `${bot.name} · 记忆整理`,
    });
    launchRunner(
      resolveRunner(input.runner),
      {
        sessionId,
        userId: input.ownerUserId,
        requestData: {
          clientRequestId: `bot-memory-upkeep:${bot.id}:${sessionId}`,
          message: buildMemoryUpkeepPrompt(bot),
        },
      },
      () => {
        memoryUpkeepInFlight.delete(bot.id);
      },
      '记忆整理',
    );
    const reason = (input.reason ?? '').trim() || '手动触发';
    logBotAutonomyAudit({
      action: 'bot_memory_upkeep',
      botId: bot.id,
      ownerUserId: input.ownerUserId,
      sessionId,
      summary: `触发记忆整理：${bot.name}`,
      detail: `reason=${reason}; sessionId=${sessionId}`,
    });
    return { ok: true, sessionId };
  } catch (error) {
    memoryUpkeepInFlight.delete(bot.id);
    throw error;
  }
}

/** 生成只读巡检提示词：禁止任何写操作，只输出建议。 */
export function buildLookAroundPrompt(bot: BotRecord): string {
  const lines = [
    `你是数字同事「${bot.name}」。现在请执行一次只读巡检（Look around）。`,
    '',
    '请查看与你相关的待办通知、任务池中的进行中 / 阻塞任务，以及最近会话的进展，找出需要用户关注或可以主动跟进的事项。',
    '',
    '严格约束：',
    '1. 只读：不要修改任何文件，不要发送消息，不要创建 / 更新 / 删除任务、通知或配置。',
    '2. 只基于你看到的事实提出建议，不要编造。',
    '3. 用简洁的中文输出 1-5 条建议；每条包含「建议」「依据」「下一步」。',
    '4. 如果没有值得建议的内容，只输出「暂无需要关注的建议」。',
  ];
  if (bot.purpose.trim()) {
    lines.push('', `职责：${bot.purpose.trim()}`);
  }
  return lines.join('\n');
}

/** 把巡检建议写成 informational 通知（不进铃铛红点）。 */
export function createBotLookAroundSuggestion(input: {
  ownerUserId: string;
  botId: string;
  title: string;
  body: string;
}): { id: string } {
  const bot = getBotById(input.ownerUserId, input.botId);
  if (!bot) {
    throw new BotAutonomyError('bot_not_found', '目标 Bot 不存在。');
  }
  const id = randomUUID();
  const title = input.title.trim().slice(0, 200) || `${bot.name} 巡检建议`;
  createNotification({
    id,
    userId: input.ownerUserId,
    sessionId: null,
    eventType: 'bot_look_around',
    kind: 'informational',
    title,
    body: input.body,
  });
  return { id };
}

const BOT_LOOK_AROUND_NO_SUGGESTION = '暂无需要关注的建议';
const BOT_LOOK_AROUND_NOTIFICATION_BODY_MAX_CHARS = 8000;

function extractLastAssistantText(input: { sessionId: string; userId: string }): string {
  const messages = listSessionMessagesV2({
    sessionId: input.sessionId,
    userId: input.userId,
  });
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || message.role !== 'assistant') continue;
    const chunks: string[] = [];
    for (const part of message.content) {
      if (part.type === 'text' && part.text.trim()) {
        chunks.push(part.text.trim());
      }
    }
    const text = chunks.join('\n').trim();
    if (text) return text;
  }
  return '';
}

/** 触发一次只读巡检会话（单飞；后台执行；完成后把建议写成 informational 通知）。 */
export async function runBotLookAround(input: {
  ownerUserId: string;
  botId: string;
  runner?: BotAutonomyRunner;
}): Promise<BotAutonomyRunResult> {
  if (lookAroundInFlight.has(input.botId)) {
    return { ok: false, reason: 'already_running' };
  }
  const bot = requireActiveBot(input.ownerUserId, input.botId);
  lookAroundInFlight.add(bot.id);
  try {
    const sessionId = createBotChatSession({
      ownerUserId: input.ownerUserId,
      bot,
      source: 'look-around',
      title: `${bot.name} · 巡检`,
    });
    launchRunner(
      resolveRunner(input.runner),
      {
        sessionId,
        userId: input.ownerUserId,
        requestData: {
          clientRequestId: `bot-look-around:${bot.id}:${sessionId}`,
          message: buildLookAroundPrompt(bot),
        },
      },
      () => {
        lookAroundInFlight.delete(bot.id);
      },
      '巡检',
      () => {
        const text = extractLastAssistantText({ sessionId, userId: input.ownerUserId });
        if (!text) return;
        if (text.replace(/[。.!！\s]+$/g, '') === BOT_LOOK_AROUND_NO_SUGGESTION) return;
        createBotLookAroundSuggestion({
          ownerUserId: input.ownerUserId,
          botId: bot.id,
          title: `${bot.name} 巡检建议`,
          body: text.slice(0, BOT_LOOK_AROUND_NOTIFICATION_BODY_MAX_CHARS),
        });
      },
    );
    return { ok: true, sessionId };
  } catch (error) {
    lookAroundInFlight.delete(bot.id);
    throw error;
  }
}

function parseJsonRecord(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function readNonEmptyString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

interface NotificationAssignRow {
  id: string;
  title: string;
  body: string;
  event_type: string;
  kind: string;
  status: string;
  session_id: string | null;
}

function loadNotificationAssignTarget(ownerUserId: string, id: string): BotAssignTarget | null {
  const row = sqliteGet<NotificationAssignRow>(
    `SELECT id, title, body, event_type, kind, status, session_id
       FROM notifications
      WHERE id = ? AND user_id = ?
      LIMIT 1`,
    [id, ownerUserId],
  );
  if (!row) return null;
  const header = `事件类型：${row.event_type}；通知类型：${row.kind}`;
  const body = row.body.trim();
  return {
    kind: 'notification',
    id: row.id,
    title: row.title,
    status: row.status,
    detail: body ? `${header}\n${body}` : header,
    sessionId: row.session_id,
  };
}

type TaskPoolKind = 'handoff' | 'dispatch' | 'subagent';

interface HandoffAssignRow {
  id: string;
  state: string;
  paused: number;
  from_session_id: string;
  to_session_id: string | null;
  payload_json: string;
}

interface DispatchAssignRow {
  id: string;
  title: string;
  request: string;
  excerpt: string;
  origin_session_id: string | null;
  confirmed_at: number | null;
}

interface SubagentAssignRow {
  id: string;
  status: string;
  output: string | null;
  error: string | null;
  recovery_json: string;
  session_title: string | null;
}

interface TaskAssignTarget extends BotAssignTarget {
  taskKind: TaskPoolKind;
}

function loadHandoffAssignTarget(ownerUserId: string, id: string): TaskAssignTarget | null {
  const row = sqliteGet<HandoffAssignRow>(
    `SELECT id, state, paused, from_session_id, to_session_id, payload_json
       FROM handoff_records
      WHERE id = ? AND user_id = ?
      LIMIT 1`,
    [id, ownerUserId],
  );
  if (!row) return null;
  const payload = parseJsonRecord(row.payload_json);
  const goal = readNonEmptyString(payload['goal']) || readNonEmptyString(payload['summary']);
  const title = goal || readNonEmptyString(payload['title']) || `交接任务 ${row.id.slice(0, 8)}`;
  const detail = goal || row.payload_json.trim().slice(0, 8000);
  return {
    kind: 'task',
    taskKind: 'handoff',
    id: row.id,
    title,
    status: row.paused === 1 ? 'paused' : row.state,
    detail,
    sessionId: row.to_session_id ?? row.from_session_id,
  };
}

function loadDispatchAssignTarget(ownerUserId: string, id: string): TaskAssignTarget | null {
  const row = sqliteGet<DispatchAssignRow>(
    `SELECT id, title, request, excerpt, origin_session_id, confirmed_at
       FROM dispatches
      WHERE id = ? AND owner_user_id = ?
      LIMIT 1`,
    [id, ownerUserId],
  );
  if (!row) return null;
  const detail = row.excerpt.trim() || row.request.trim();
  return {
    kind: 'task',
    taskKind: 'dispatch',
    id: row.id,
    title: row.title,
    status: row.confirmed_at === null ? 'draft' : 'confirmed',
    detail: detail.slice(0, 8000),
    sessionId: row.origin_session_id,
  };
}

function loadSubagentAssignTarget(ownerUserId: string, id: string): TaskAssignTarget | null {
  const row = sqliteGet<SubagentAssignRow>(
    `SELECT t.id, t.status, t.output, t.error, t.recovery_json, s.title AS session_title
       FROM task_jobs t
       JOIN sessions s ON s.id = t.id
      WHERE t.id = ? AND s.user_id = ?
      LIMIT 1`,
    [id, ownerUserId],
  );
  if (!row) return null;
  const recovery = parseJsonRecord(row.recovery_json);
  const description = readNonEmptyString(recovery['description']);
  const sessionTitle = (row.session_title ?? '').trim();
  const title = description || sessionTitle || `子代理 ${row.id.slice(0, 8)}`;
  const detail = (row.error ?? '').trim() || (row.output ?? '').trim();
  return {
    kind: 'task',
    taskKind: 'subagent',
    id: row.id,
    title,
    status: row.status,
    detail: detail.slice(0, 8000),
    sessionId: row.id,
  };
}

function lookupTaskCandidate(
  ownerUserId: string,
  kind: TaskPoolKind,
  id: string,
): TaskAssignTarget | null {
  if (kind === 'handoff') return loadHandoffAssignTarget(ownerUserId, id);
  if (kind === 'dispatch') return loadDispatchAssignTarget(ownerUserId, id);
  return loadSubagentAssignTarget(ownerUserId, id);
}

/** 支持任务池原始 id 或 Bot Home 的 `${kind}:${id}` 复合 id。 */
function findTaskAssignTarget(ownerUserId: string, rawId: string): TaskAssignTarget | null {
  const trimmed = rawId.trim();
  const separator = trimmed.indexOf(':');
  if (separator > 0) {
    const prefix = trimmed.slice(0, separator);
    const rest = trimmed.slice(separator + 1);
    if (prefix === 'handoff' || prefix === 'dispatch' || prefix === 'subagent') {
      return rest ? lookupTaskCandidate(ownerUserId, prefix, rest) : null;
    }
  }
  const handoff = lookupTaskCandidate(ownerUserId, 'handoff', trimmed);
  if (handoff) return handoff;
  const dispatch = lookupTaskCandidate(ownerUserId, 'dispatch', trimmed);
  if (dispatch) return dispatch;
  return lookupTaskCandidate(ownerUserId, 'subagent', trimmed);
}

function buildAssignMessage(bot: BotRecord, target: BotAssignTarget): string {
  const label = target.kind === 'notification' ? '通知' : '任务';
  const lines = [
    `你是数字同事「${bot.name}」。有一项${label}已分配给你，请跟进处理。`,
    '',
    `- 类型：${label}`,
    `- ID：${target.id}`,
    `- 标题：${target.title}`,
    `- 状态：${target.status}`,
  ];
  if (target.sessionId) {
    lines.push(`- 关联会话：${target.sessionId}`);
  }
  if (target.detail.trim()) {
    lines.push('', '详情：', target.detail.trim());
  }
  lines.push('', '请先阅读相关上下文，再给出处理结果或下一步建议；如需用户确认，请明确说明。');
  return lines.join('\n');
}

/** 把通知 / 任务池条目分配给 Bot：创建带上下文的会话并唤醒执行，写 bot_assign 审计。 */
export async function assignItemToBot(input: {
  ownerUserId: string;
  botId: string;
  kind: BotAssignKind;
  id: string;
  runner?: BotAutonomyRunner;
}): Promise<BotAutonomyRunResult> {
  const bot = requireActiveBot(input.ownerUserId, input.botId);
  const flightKey = `${bot.id}:${input.kind}:${input.id}`;
  if (assignInFlight.has(flightKey)) {
    return { ok: false, reason: 'already_running' };
  }
  const target =
    input.kind === 'notification'
      ? loadNotificationAssignTarget(input.ownerUserId, input.id)
      : findTaskAssignTarget(input.ownerUserId, input.id);
  if (!target) {
    throw new BotAutonomyError('bot_assign_target_not_found', '分配目标不存在。');
  }
  assignInFlight.add(flightKey);
  try {
    const label = target.kind === 'notification' ? '通知' : '任务';
    const sessionId = createBotChatSession({
      ownerUserId: input.ownerUserId,
      bot,
      source: 'assign',
      title: `处理${label}：${target.title.slice(0, 60)}`,
    });
    launchRunner(
      resolveRunner(input.runner),
      {
        sessionId,
        userId: input.ownerUserId,
        requestData: {
          clientRequestId: `bot-assign:${bot.id}:${sessionId}`,
          message: buildAssignMessage(bot, target),
        },
      },
      () => {
        assignInFlight.delete(flightKey);
      },
      '分配唤醒',
    );
    logBotAutonomyAudit({
      action: 'bot_assign',
      botId: bot.id,
      ownerUserId: input.ownerUserId,
      sessionId,
      summary: `分配${label}给 Bot：${target.title}`,
      detail: `kind=${target.kind}; id=${target.id}; sessionId=${sessionId}`,
    });
    return { ok: true, sessionId };
  } catch (error) {
    assignInFlight.delete(flightKey);
    throw error;
  }
}
