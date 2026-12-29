/**
 * 260515-team-phase-b · T-03
 *
 * Handoff 数据访问层 + 状态机 CRUD。
 *
 * 状态机：
 *
 *   pending  ──claim──▶  claimed  ──start──▶  running  ──complete──▶  completed
 *      │                    │                    │                       △
 *      │                    │                    │                       │
 *      │                    │                    └──fail──▶ failed       │
 *      │                    │                                            │
 *      └────────cancel──────┴────────cancel─────▶ cancelled              │
 *                                                                        │
 *      pending ◀──reclaim（崩溃恢复，超过 heartbeat timeout）──── claimed/running
 *
 * 设计要点：
 *   1. createHandoff 只产生 pending 记录，不立即创建子 session（T-04 Watcher 才负责）
 *   2. claimHandoff 是抢占式的：使用 `WHERE state='pending'` 单步 UPDATE
 *      避免多 worker 重复 claim；返回 `null` 表示已被别人 claim
 *   3. completeHandoff / failHandoff 必须从 running 状态过渡（非法过渡返回 false）
 *   4. cancelHandoff 是最强力的，从任意非终止状态都可以 cancel
 *   5. reclaimAbandoned 用于崩溃恢复（T-06 才用，先放在 store 里）
 *
 * 与 session 关系：
 *   - from_session_id：发起 handoff 的会话（必须存在）
 *   - to_session_id：接收 handoff 的子会话（claim 后由 Watcher 创建并填充）
 *
 * 不做的事（Phase C）：
 *   - payload_json 的标准化结构（dispatch_package）—— 当前裸文本透传
 *   - architecture review check 点
 *   - workflow 模板驱动的多步 handoff
 */

import { randomUUID } from 'node:crypto';
import { sqliteAll, sqliteGet, sqliteRun, sqliteRunWithChanges } from '../../infra/db.js';
import { logGatewayWarn } from '../../infra/gateway-logger.js';
import { buildSqlitePlaceholders } from '../../infra/sqlite-batch.js';
import { getBackgroundTaskScheduler } from '../runner/scheduler.js';
import { assertCanHandoffTo } from '../capability/layer-capabilities.js';
import { isGatewayInternalRequestKey } from './gateway-internal-request-key.js';
import {
  MAX_FAILED_HANDOFF_RETRY_COUNT,
  UNRECOVERABLE_FAILED_HANDOFF_REASON_PREFIXES,
  UNRECOVERABLE_FAILED_HANDOFF_REASON_SUBSTRINGS,
  computeAutoRetryAvailableAtMs,
  normalizeAvailableAtMs,
} from './handoff-retry-policy.js';

export type HandoffState = 'pending' | 'claimed' | 'running' | 'completed' | 'failed' | 'cancelled';

export type HandoffRoleLayer = 'user' | 'reception' | 'pm1' | 'pm2' | 'executor' | 'reviewer';

interface HandoffRow {
  id: string;
  user_id: string;
  from_session_id: string;
  from_role_layer: string;
  to_role_layer: string;
  to_session_id: string | null;
  payload_json: string;
  available_at_ms: number | null;
  result_json: string | null;
  state: string;
  claim_token: string | null;
  claimed_at: string | null;
  started_at: string | null;
  completed_at: string | null;
  failure_reason: string | null;
  retry_count: number;
  failed_retry_count: number;
  idempotency_key: string | null;
  client_request_id: string | null;
  paused: number;
  paused_at: string | null;
  paused_by_user_id: string | null;
  pause_reason: string | null;
  created_at: string;
  updated_at: string;
}

export interface HandoffRecord {
  id: string;
  userId: string;
  fromSessionId: string;
  fromRoleLayer: HandoffRoleLayer;
  toRoleLayer: HandoffRoleLayer;
  toSessionId: string | null;
  payload: unknown;
  resultJson?: unknown;
  state: HandoffState;
  claimToken: string | null;
  claimedAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  failureReason: string | null;
  retryCount: number;
  idempotencyKey: string | null;
  /** 发起本 handoff 的聊天回合键（显式传入或从父 handoff 继承）；NULL = "不可归因的历史"。 */
  clientRequestId: string | null;
  paused: boolean;
  pausedAt: string | null;
  pausedByUserId: string | null;
  pauseReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export type ReviewDispositionAction = 'redispatch' | 'return-to-c' | 'escalate-to-user';
export type ReviewDispositionStatus = 'handled' | 'pending';

export interface ReviewDispositionRecord {
  action: ReviewDispositionAction;
  reason: string;
  status: ReviewDispositionStatus;
  updatedAtMs: number;
}

export interface EffectiveReviewDispositionRecord extends ReviewDispositionRecord {
  source: 'structured' | 'failure-reason';
}

// 重试策略已拆到 `./handoff-retry-policy.js`（2026-11-03）；此处再导出以保持既有 import 不变。
export {
  MAX_FAILED_HANDOFF_RETRY_COUNT,
  computeAutoRetryAvailableAtMs,
  computeAutoRetryDelayMs,
} from './handoff-retry-policy.js';

function parsePayload(json: string | null | undefined): unknown {
  if (!json) {
    return null;
  }
  try {
    return JSON.parse(json);
  } catch (_err) {
    void _err;
    return null;
  }
}

function mapRow(row: HandoffRow): HandoffRecord {
  return {
    id: row.id,
    userId: row.user_id,
    fromSessionId: row.from_session_id,
    fromRoleLayer: row.from_role_layer as HandoffRoleLayer,
    toRoleLayer: row.to_role_layer as HandoffRoleLayer,
    toSessionId: row.to_session_id,
    payload: parsePayload(row.payload_json),
    resultJson: parsePayload(row.result_json),
    state: row.state as HandoffState,
    claimToken: row.claim_token,
    claimedAt: row.claimed_at,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    failureReason: row.failure_reason,
    retryCount: row.retry_count,
    idempotencyKey: row.idempotency_key,
    clientRequestId: row.client_request_id ?? null,
    paused: row.paused === 1,
    pausedAt: row.paused_at,
    pausedByUserId: row.paused_by_user_id,
    pauseReason: row.pause_reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function scrubHandledReviewDispositionPayload(payload: unknown): unknown {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return payload;
  }
  const record = { ...(payload as Record<string, unknown>) };
  delete record['reviewDisposition'];
  delete record['reviewDispositionHandledAction'];
  delete record['reviewDispositionHandledAt'];
  return record;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function getReviewDispositionFromPayload(payload: unknown): ReviewDispositionRecord | null {
  if (!isRecord(payload)) {
    return null;
  }
  const raw = payload['reviewDisposition'];
  if (!isRecord(raw)) {
    return null;
  }
  if (
    (raw['action'] === 'redispatch' ||
      raw['action'] === 'return-to-c' ||
      raw['action'] === 'escalate-to-user') &&
    typeof raw['reason'] === 'string' &&
    (raw['status'] === 'pending' || raw['status'] === 'handled') &&
    typeof raw['updatedAtMs'] === 'number'
  ) {
    return {
      action: raw['action'],
      reason: raw['reason'],
      status: raw['status'],
      updatedAtMs: raw['updatedAtMs'],
    };
  }
  return null;
}

export function getReviewDispositionFromPayloadJson(
  payloadJson: string | null | undefined,
): ReviewDispositionRecord | null {
  if (!payloadJson) {
    return null;
  }
  return getReviewDispositionFromPayload(parsePayload(payloadJson));
}

export function mergeReviewDispositionIntoPayload(
  payload: unknown,
  disposition: ReviewDispositionRecord,
): Record<string, unknown> {
  const base = isRecord(payload) ? { ...payload } : {};
  base['reviewDisposition'] = disposition;
  return base;
}

export function inferReviewDispositionFromFailureReason(
  failureReason: string | null | undefined,
): EffectiveReviewDispositionRecord | null {
  if (!failureReason) {
    return null;
  }

  // 规划型失败 → 退回 PM1 重新生成 spec/plan/tasks
  const returnToCPrefixes = [
    'Spec Review 未通过',
    'Planning Contract 未通过',
    'Constitution Check 硬门禁未通过',
    'Architecture Review 未通过',
  ];
  if (returnToCPrefixes.some((prefix) => failureReason.startsWith(prefix))) {
    return {
      action: 'return-to-c',
      reason: failureReason,
      source: 'failure-reason',
      status: 'pending',
      updatedAtMs: 0,
    };
  }

  if (failureReason.includes('需要用户介入')) {
    return {
      action: 'escalate-to-user',
      reason: failureReason,
      source: 'failure-reason',
      status: 'pending',
      updatedAtMs: 0,
    };
  }
  if (
    failureReason.startsWith('quality-review-degraded-summary-failed:') ||
    failureReason.startsWith('Quality Review 未通过')
  ) {
    return {
      action: 'redispatch',
      reason: failureReason,
      source: 'failure-reason',
      status: 'pending',
      updatedAtMs: 0,
    };
  }
  return null;
}

export function getEffectiveReviewDispositionFromPayload(
  payload: unknown,
  failureReason: string | null | undefined,
): EffectiveReviewDispositionRecord | null {
  const structured = getReviewDispositionFromPayload(payload);
  if (structured) {
    return {
      ...structured,
      source: 'structured',
    };
  }
  return inferReviewDispositionFromFailureReason(failureReason);
}

export function getEffectiveReviewDispositionFromPayloadJson(
  payloadJson: string | null | undefined,
  failureReason: string | null | undefined,
): EffectiveReviewDispositionRecord | null {
  return getEffectiveReviewDispositionFromPayload(parsePayload(payloadJson ?? null), failureReason);
}

export function isHandledReviewFailurePayload(payload: unknown): boolean {
  const reviewDisposition = getReviewDispositionFromPayload(payload);
  if (reviewDisposition?.status === 'handled') {
    return true;
  }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return false;
  }
  const record = payload as Record<string, unknown>;
  return (
    typeof record['reviewDispositionHandledAt'] === 'number' ||
    typeof record['reviewDispositionHandledAt'] === 'string'
  );
}

export function isHandledReviewFailurePayloadJson(payloadJson: string | null | undefined): boolean {
  if (!payloadJson) {
    return false;
  }
  return isHandledReviewFailurePayload(parsePayload(payloadJson));
}

// ─── Create ─────────────────────────────────────────────────────────────────

export interface CreateHandoffInput {
  userId: string;
  fromSessionId: string;
  fromRoleLayer: HandoffRoleLayer;
  toRoleLayer: HandoffRoleLayer;
  payload?: unknown;
  idempotencyKey?: string | null;
  notBeforeMs?: number | null;
  /** 发起本 handoff 的聊天回合键；缺失时从父 handoff 继承，仍不可得则落 NULL。 */
  clientRequestId?: string | null;
}

// 网关内部请求键注册表已拆到 `./gateway-internal-request-key.js`（2026-11-03）；
// 此处再导出以保持既有 import（守卫脚本 / session / routes / cron 等）不变。
export {
  GATEWAY_INTERNAL_REQUEST_KEY_SHAPES,
  isGatewayInternalRequestKey,
} from './gateway-internal-request-key.js';
export type { GatewayInternalRequestKeyShape } from './gateway-internal-request-key.js';

/**
 * 解析「某 session 当前归属的发起回合键」，严格优先序：
 *   1. 调用方传入的**自身回合键**（非空、且非网关内部后台键）→ 直接采用。
 *      用户直接向团队子会话发消息时走这一支：新回合的用量 / 审计 / 子孙 handoff
 *      必须归到该消息自己的回合键，否则回退这条消息时清不掉它们。
 *   2. 否则继承 `to_session_id = sessionId` 的**活跃**父 handoff 的 `client_request_id`。
 *      网关内部后台键走这一支：子层执行属于派发它的父回合。
 *   3. 都没有 → 后台键在无活跃父 handoff 时仍是该会话自己的请求键（reception
 *      的 `reception:<uuid>` 兜底依赖它）；其余返回 null（不伪造）。
 *
 * 继承判定与回退删除口径一致：`to_session_id = sessionId`（由 `startHandoff` 派发时
 * 写入），state ∈ (pending, claimed, running)，按
 * `COALESCE(started_at, created_at) DESC, rowid DESC` 取最近一条（`created_at` 只有
 * 秒级精度，rowid 兜底同秒并列）。终态（completed / failed / cancelled）**不参与**：
 * 终态父 handoff 属于上一回合，在新回合的 handoff 还在 pending/claimed（`to_session_id`
 * 尚未写入）时，取终态会把新回合的用量 / 审计 / 子孙 handoff 错误归属到旧回合。
 */
export function resolveSessionTurnClientRequestId(
  sessionId: string,
  ownClientRequestId?: string | null,
): string | null {
  const own = ownClientRequestId?.trim();
  if (own && own.length > 0 && !isGatewayInternalRequestKey(own)) {
    return own;
  }

  const row = sqliteGet<{ client_request_id: string | null }>(
    `SELECT client_request_id
       FROM handoff_records
      WHERE to_session_id = ?
        AND state IN ('pending', 'claimed', 'running')
        AND client_request_id IS NOT NULL
        AND TRIM(client_request_id) <> ''
      ORDER BY COALESCE(started_at, created_at) DESC, rowid DESC
      LIMIT 1`,
    [sessionId],
  );
  if (row?.client_request_id) {
    return row.client_request_id;
  }
  return own && own.length > 0 ? own : null;
}

/**
 * 回合键解析顺序：会话自身真实回合键 → 活跃父 handoff 继承 → 内部运行键兜底 → NULL。
 *
 * 继承：子层 handoff 的 `fromSessionId` 是被父 handoff 派发出来的 session，
 * 其 `to_session_id = fromSessionId` 的**活跃**（pending/claimed/running）父 handoff
 * 即当前回合的来源；父的回合键来自更上一层继承，最终收敛到 reception 发起回合的
 * 用户 `clientRequestId`。终态父 handoff 不参与（见 `resolveSessionTurnClientRequestId`）。
 */
function resolveHandoffTurnClientRequestId(input: CreateHandoffInput): string | null {
  return resolveSessionTurnClientRequestId(input.fromSessionId, input.clientRequestId);
}

export function createHandoff(input: CreateHandoffInput): HandoffRecord {
  // L1.4 Guard #1: 检查 fromRoleLayer → toRoleLayer 是否在 capability matrix 中
  // 违反 → 抛 LayerCapabilityViolationError（caller 自行处理）+ audit log
  assertCanHandoffTo({
    fromRoleLayer: input.fromRoleLayer,
    toRoleLayer: input.toRoleLayer,
    userId: input.userId,
    fromSessionId: input.fromSessionId,
  });

  if (input.idempotencyKey) {
    const existing = sqliteGet<HandoffRow>(
      `SELECT * FROM handoff_records
       WHERE user_id = ? AND idempotency_key = ?
       LIMIT 1`,
      [input.userId, input.idempotencyKey],
    );
    if (existing) {
      return mapRow(existing);
    }
  }

  const id = randomUUID();
  const payloadJson = JSON.stringify(input.payload ?? {});
  const availableAtMs = normalizeAvailableAtMs(input.notBeforeMs);
  const clientRequestId = resolveHandoffTurnClientRequestId(input);
  sqliteRun(
    `INSERT INTO handoff_records (
       id, user_id, from_session_id, from_role_layer, to_role_layer,
       payload_json, available_at_ms, state, retry_count, idempotency_key,
       client_request_id
     ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)`,
    [
      id,
      input.userId,
      input.fromSessionId,
      input.fromRoleLayer,
      input.toRoleLayer,
      payloadJson,
      availableAtMs,
      input.idempotencyKey ?? null,
      clientRequestId,
    ],
  );
  const row = sqliteGet<HandoffRow>(`SELECT * FROM handoff_records WHERE id = ? LIMIT 1`, [id]);
  if (!row) {
    throw new Error('Failed to read back handoff after insert');
  }
  return mapRow(row);
}

/**
 * 按回合删除 handoff 记录：归属判定与 listHandoffsBySession 一致
 * （from/to 任一命中给定会话集合），并同时精确匹配回合键集合与 user_id。
 *
 * 会话集合 × 回合键集合按笛卡尔积删除，等价于逐 (会话, 回合) 对调用；
 * 单语句把回退事务内的语句数从 O(会话数 × 回合数) 降为 1。空集合删除 0 行。
 * 返回删除总行数。
 */
export function deleteHandoffsByClientRequest(input: {
  userId: string;
  sessionIds: readonly string[];
  clientRequestIds: readonly string[];
}): number {
  if (input.sessionIds.length === 0 || input.clientRequestIds.length === 0) {
    return 0;
  }
  const requestPlaceholders = buildSqlitePlaceholders(input.clientRequestIds.length);
  const sessionPlaceholders = buildSqlitePlaceholders(input.sessionIds.length);
  return sqliteRunWithChanges(
    `DELETE FROM handoff_records
      WHERE user_id = ?
        AND client_request_id IN (${requestPlaceholders})
        AND (from_session_id IN (${sessionPlaceholders}) OR to_session_id IN (${sessionPlaceholders}))`,
    [input.userId, ...input.clientRequestIds, ...input.sessionIds, ...input.sessionIds],
  );
}

// ─── Read ───────────────────────────────────────────────────────────────────

export function getHandoff(input: {
  userId: string;
  handoffId: string;
}): HandoffRecord | undefined {
  const row = sqliteGet<HandoffRow>(
    `SELECT * FROM handoff_records WHERE id = ? AND user_id = ? LIMIT 1`,
    [input.handoffId, input.userId],
  );
  return row ? mapRow(row) : undefined;
}

/**
 * 系统内部 (watcher / recovery) 用的按 id 查询。
 * 不做 userId 过滤——只在受信任的 server 内代码调用，**禁止**暴露给路由。
 */
export function getHandoffById(handoffId: string): HandoffRecord | undefined {
  const row = sqliteGet<HandoffRow>(`SELECT * FROM handoff_records WHERE id = ? LIMIT 1`, [
    handoffId,
  ]);
  return row ? mapRow(row) : undefined;
}

/**
 * 待执行队列的有界分页读取（T-21）。
 *
 * `after` 为上一批最后一条的 `(createdAt, id)` 游标：调用方按批推进即可遍历
 * 整条队列，而不是每轮都从队首重扫同一批被依赖/满额阻塞的记录——那种固定扫描
 * 会让排在第 limit 条之后、实际已就绪的任务永远取不到。`id` 参与排序与比较是为了
 * 给同一秒创建的记录一个稳定且唯一的位置，不能只按 `created_at` 分页。
 */
export function listPendingHandoffs(
  limit = 50,
  after?: { createdAt: string; id: string },
): HandoffRecord[] {
  const nowMs = Date.now();
  const rows = after
    ? sqliteAll<HandoffRow>(
        `SELECT * FROM handoff_records
     WHERE state = 'pending'
       AND paused = 0
       AND (available_at_ms IS NULL OR available_at_ms <= ?)
       AND (created_at > ? OR (created_at = ? AND id > ?))
     ORDER BY created_at ASC, id ASC
     LIMIT ?`,
        [nowMs, after.createdAt, after.createdAt, after.id, limit],
      )
    : sqliteAll<HandoffRow>(
        `SELECT * FROM handoff_records
     WHERE state = 'pending'
       AND paused = 0
       AND (available_at_ms IS NULL OR available_at_ms <= ?)
     ORDER BY created_at ASC, id ASC
     LIMIT ?`,
        [nowMs, limit],
      );
  return rows.map(mapRow);
}

/**
 * §0.159: cap on returned rows for {@link listHandoffsBySession}.
 *
 * The route handler `GET /team/sessions/:sessionId/handoffs` JSON-serialises
 * the entire result over the wire, and a long-running team session
 * (a→b→c→pm1→pm2→reviewers fan-out over many rounds) can easily produce
 * hundreds-to-thousands of rows. Without a cap that turns into an unbounded
 * SQL scan + JSON payload + memory spike on the gateway. Default 200 (4×
 * `listPendingHandoffs`'s pending cap, generous enough that any realistic
 * session keeps its full window). `OPENAWORK_LIST_HANDOFFS_BY_SESSION_MAX`
 * lets ops tune it without a redeploy; hard ceiling 500.
 *
 * Selecting the *latest* N keeps the payload focused on the actively
 * interesting handoffs while the older tail can be paged separately if a
 * future endpoint needs it.
 */
const DEFAULT_LIST_HANDOFFS_BY_SESSION_LIMIT = 200;
const MAX_LIST_HANDOFFS_BY_SESSION_LIMIT = 500;

function resolveListHandoffsBySessionCap(requested: number | undefined): number {
  const envRaw = globalThis.process?.env['OPENAWORK_LIST_HANDOFFS_BY_SESSION_MAX'];
  const envCeiling =
    envRaw && Number.isFinite(Number(envRaw)) && Number(envRaw) > 0
      ? Math.min(Math.floor(Number(envRaw)), MAX_LIST_HANDOFFS_BY_SESSION_LIMIT)
      : MAX_LIST_HANDOFFS_BY_SESSION_LIMIT;
  if (requested === undefined || !Number.isFinite(requested) || requested <= 0) {
    return Math.min(DEFAULT_LIST_HANDOFFS_BY_SESSION_LIMIT, envCeiling);
  }
  return Math.min(Math.floor(requested), envCeiling);
}

export function listHandoffsBySession(input: {
  userId: string;
  sessionId: string;
  /** §0.159: optional cap. Default 200, ceiling 500. */
  limit?: number;
}): HandoffRecord[] {
  const cap = resolveListHandoffsBySessionCap(input.limit);
  const rows = sqliteAll<HandoffRow>(
    `SELECT * FROM (
       SELECT * FROM handoff_records
        WHERE user_id = ? AND (from_session_id = ? OR to_session_id = ?)
        ORDER BY created_at DESC, id DESC
        LIMIT ?
     ) AS recent
     ORDER BY created_at ASC, id ASC`,
    [input.userId, input.sessionId, input.sessionId, cap],
  );
  return rows.map(mapRow);
}

// ─── State transitions ──────────────────────────────────────────────────────

/**
 * 抢占式 claim：单步 UPDATE 把 pending 推到 claimed，并写入 claim_token。
 * 同一 handoff 多个 worker 竞争时，只有一个会拿到 token；其他返回 null。
 */
export function claimHandoff(input: {
  handoffId: string;
  claimToken: string;
  maxActiveExecutionHandoffs?: number;
}): HandoffRecord | null {
  // 团队执行层的实际并发由独立团队池（`maxActiveTeamExecutors`）控制；
  // 这里保留 16 作为安全硬顶，避免异常调度绕开并发上限。并发计数按用户隔离：
  // 不同用户的团队互不占槽（否则多团队 / 多用户场景会互相饿死）。
  const requestedLimit = input.maxActiveExecutionHandoffs ?? 16;
  const executionLimit =
    Number.isSafeInteger(requestedLimit) && requestedLimit > 0 ? requestedLimit : 16;
  const ownerRow = sqliteGet<{ user_id: string }>(
    `SELECT user_id FROM handoff_records WHERE id = ? LIMIT 1`,
    [input.handoffId],
  );
  if (!ownerRow) return null;
  sqliteRun(
    `UPDATE handoff_records
       SET state = 'claimed',
           claim_token = ?,
           claimed_at = datetime('now'),
           available_at_ms = NULL,
           updated_at = datetime('now')
     WHERE id = ? AND state = 'pending' AND paused = 0
       AND (
         to_role_layer NOT IN ('executor', 'reviewer')
         OR (
           SELECT COUNT(*) FROM handoff_records AS active
           WHERE active.user_id = ?
             AND active.to_role_layer IN ('executor', 'reviewer')
             AND active.state IN ('claimed', 'running')
         ) < ?
       )`,
    [input.claimToken, input.handoffId, ownerRow.user_id, executionLimit],
  );
  // SQLite 无返回行数；通过回读判断是否成功
  const row = sqliteGet<HandoffRow>(`SELECT * FROM handoff_records WHERE id = ? LIMIT 1`, [
    input.handoffId,
  ]);
  if (!row) return null;
  if (row.state !== 'claimed' || row.claim_token !== input.claimToken) {
    return null;
  }
  return mapRow(row);
}

/**
 * 标记 handoff 进入 running 状态，并把子会话 id 关联进来。
 * 必须从 claimed 过渡。
 */
export function startHandoff(input: {
  handoffId: string;
  claimToken: string;
  toSessionId: string;
}): boolean {
  const row = sqliteGet<HandoffRow>(
    `SELECT state, claim_token FROM handoff_records WHERE id = ? LIMIT 1`,
    [input.handoffId],
  );
  if (!row || row.state !== 'claimed' || row.claim_token !== input.claimToken) {
    return false;
  }
  sqliteRun(
    `UPDATE handoff_records
       SET state = 'running',
           to_session_id = ?,
           started_at = datetime('now'),
           updated_at = datetime('now')
     WHERE id = ? AND claim_token = ? AND state = 'claimed'`,
    [input.toSessionId, input.handoffId, input.claimToken],
  );
  return true;
}

export function completeHandoff(input: { handoffId: string; claimToken: string }): boolean {
  const row = sqliteGet<HandoffRow>(
    `SELECT state, claim_token FROM handoff_records WHERE id = ? LIMIT 1`,
    [input.handoffId],
  );
  if (!row || row.state !== 'running' || row.claim_token !== input.claimToken) {
    return false;
  }
  sqliteRun(
    `UPDATE handoff_records
       SET state = 'completed',
           completed_at = datetime('now'),
           updated_at = datetime('now')
     WHERE id = ? AND claim_token = ? AND state = 'running'`,
    [input.handoffId, input.claimToken],
  );
  return true;
}

export function failHandoff(input: {
  handoffId: string;
  claimToken: string;
  reason: string;
}): boolean {
  const row = sqliteGet<HandoffRow>(
    `SELECT state, claim_token FROM handoff_records WHERE id = ? LIMIT 1`,
    [input.handoffId],
  );
  if (!row || row.state !== 'running' || row.claim_token !== input.claimToken) {
    return false;
  }
  sqliteRun(
    `UPDATE handoff_records
       SET state = 'failed',
           failure_reason = ?,
           completed_at = datetime('now'),
           updated_at = datetime('now')
     WHERE id = ? AND claim_token = ? AND state = 'running'`,
    [input.reason, input.handoffId, input.claimToken],
  );
  return true;
}

export function completeRunningHandoffById(handoffId: string): boolean {
  const row = sqliteGet<HandoffRow>(`SELECT state FROM handoff_records WHERE id = ? LIMIT 1`, [
    handoffId,
  ]);
  if (!row || row.state !== 'running') {
    return false;
  }
  sqliteRun(
    `UPDATE handoff_records
       SET state = 'completed',
           completed_at = datetime('now'),
           updated_at = datetime('now')
     WHERE id = ? AND state = 'running'`,
    [handoffId],
  );
  return true;
}

export function failRunningHandoffById(input: { handoffId: string; reason: string }): boolean {
  const row = sqliteGet<HandoffRow>(`SELECT state FROM handoff_records WHERE id = ? LIMIT 1`, [
    input.handoffId,
  ]);
  if (!row || row.state !== 'running') {
    return false;
  }
  sqliteRun(
    `UPDATE handoff_records
       SET state = 'failed',
           failure_reason = ?,
           completed_at = datetime('now'),
           updated_at = datetime('now')
     WHERE id = ? AND state = 'running'`,
    [input.reason, input.handoffId],
  );
  return true;
}

export function retryRunningHandoffById(handoffId: string): boolean {
  const row = sqliteGet<HandoffRow>(`SELECT * FROM handoff_records WHERE id = ? LIMIT 1`, [
    handoffId,
  ]);
  if (!row || row.state !== 'running') {
    return false;
  }
  const payloadJson = JSON.stringify(
    scrubHandledReviewDispositionPayload(parsePayload(row.payload_json)),
  );
  // 重派期间必须把上一轮派发清单移出当前 dispatchedHandoffIds 并关闭
  // qualityReviewPending：否则 PM2 重新 running / 正在 dispatch 新子任务前，
  // 恢复扫描会把 result_json 里上一轮的终态子任务当作「全部完成」再次触发
  // 质量评审 → retryRunningHandoffById 二次重置 → 两个批次重复派发。
  // 上一轮 ID 保留在 previousDispatchedHandoffIds 供 pm2-runner 复用已完成任务。
  let nextResultJson = row.result_json;
  const parsedResult = parsePayload(row.result_json);
  if (isRecord(parsedResult)) {
    const nextResult = { ...parsedResult };
    const dispatched = nextResult['dispatchedHandoffIds'];
    if (Array.isArray(dispatched) && dispatched.length > 0) {
      nextResult['previousDispatchedHandoffIds'] = dispatched;
    }
    delete nextResult['dispatchedHandoffIds'];
    nextResult['qualityReviewPending'] = false;
    nextResultJson = JSON.stringify(nextResult);
  }
  const availableAtMs = computeAutoRetryAvailableAtMs(row.retry_count + 1);
  sqliteRun(
    `UPDATE handoff_records
       SET state = 'pending',
           failure_reason = NULL,
           claim_token = NULL,
           claimed_at = NULL,
           started_at = NULL,
           completed_at = NULL,
           to_session_id = NULL,
           payload_json = ?,
           result_json = ?,
           available_at_ms = ?,
           retry_count = retry_count + 1,
           updated_at = datetime('now')
     WHERE id = ? AND state = 'running'`,
    [payloadJson, nextResultJson, availableAtMs, handoffId],
  );
  return true;
}

/**
 * 用户主动 cancel：从任意非终止状态都允许过渡到 cancelled。
 * 终态失败（failed）不走本函数——由 dismissFailedHandoff 关闭。
 */
export function cancelHandoff(input: { userId: string; handoffId: string }): boolean {
  const row = sqliteGet<HandoffRow>(
    `SELECT state FROM handoff_records WHERE id = ? AND user_id = ? LIMIT 1`,
    [input.handoffId, input.userId],
  );
  if (!row) return false;
  if (row.state === 'completed' || row.state === 'failed' || row.state === 'cancelled') {
    return false;
  }
  sqliteRun(
    `UPDATE handoff_records
       SET state = 'cancelled',
           completed_at = datetime('now'),
           updated_at = datetime('now')
     WHERE id = ? AND user_id = ?`,
    [input.handoffId, input.userId],
  );
  // 立即中止该 handoff 正在执行的 watcher 任务（PM1/PM2 的非流式规划调用通过
  // taskRunner signal 中止上游请求；不再等 LLM 返回后才静默结束）。
  try {
    getBackgroundTaskScheduler().cancel(`handoff:${input.handoffId}`);
  } catch (err) {
    logGatewayWarn(
      `[handoff-store] cancel 中止调度任务失败（${input.handoffId}）：${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  return true;
}

/**
 * 新一轮用户输入开启新一轮规划时，自动关闭同一会话树中上一代遗留的 failed handoff。
 *
 * 失败记录保留用于诊断（failure_reason 不清空），但状态转为 cancelled 后：
 *   - 不再计入 runtime health 的 handoff_failure（否则旧链路失败会让会话永久 critical）
 *   - 不再被「重试可恢复失败」remediation 命中（否则会按旧 payload 复活已废弃任务）
 *
 * 仅清理与本次请求不同的 client_request_id（新回合的失败属于当前链路，留给正常诊断流程）。
 * 返回实际被改为 cancelled 的 handoff id 列表。
 */
export function cancelSupersededFailedHandoffs(input: {
  userId: string;
  rootSessionId: string;
  exceptClientRequestId?: string | null;
}): string[] {
  const exceptClientRequestId = input.exceptClientRequestId?.trim() || null;
  const rows = sqliteAll<{ id: string; to_session_id: string | null }>(
    `WITH RECURSIVE session_tree(id, depth, path) AS (
       SELECT id, 0, char(31) || id || char(31)
         FROM sessions
        WHERE id = ? AND user_id = ?
       UNION ALL
       SELECT child.id, tree.depth + 1, tree.path || child.id || char(31)
         FROM sessions child
         JOIN session_tree tree ON child.team_parent_session_id = tree.id
        WHERE +child.user_id = ?
          AND tree.depth < 16
          AND instr(tree.path, char(31) || child.id || char(31)) = 0
     )
     SELECT id, to_session_id
       FROM handoff_records
      WHERE user_id = ?
        AND state = 'failed'
        AND (? IS NULL OR client_request_id IS NULL OR client_request_id <> ?)
        AND (
          from_session_id IN (SELECT id FROM session_tree)
          OR to_session_id IN (SELECT id FROM session_tree)
        )`,
    [
      input.rootSessionId,
      input.userId,
      input.userId,
      input.userId,
      exceptClientRequestId,
      exceptClientRequestId,
    ],
  );
  const cancelledIds: string[] = [];
  const failedSessionIds = new Set<string>();
  for (const row of rows) {
    const changed = sqliteRunWithChanges(
      `UPDATE handoff_records
          SET state = 'cancelled',
              updated_at = datetime('now')
        WHERE id = ? AND user_id = ? AND state = 'failed'`,
      [row.id, input.userId],
    );
    if (changed > 0) {
      cancelledIds.push(row.id);
      if (row.to_session_id) {
        failedSessionIds.add(row.to_session_id);
      }
    }
  }
  for (const sessionId of failedSessionIds) {
    sqliteRun(
      `UPDATE sessions
          SET substate = 'cancelled',
              substate_updated_at = datetime('now')
        WHERE id = ? AND user_id = ? AND substate = 'failed'`,
      [sessionId, input.userId],
    );
  }
  return cancelledIds;
}

/**
 * 自动化流程已接管/替代的失败 handoff（如 PM2 质量评审判定 redispatch 后重派），
 * 把失败的子 handoff 收敛为 cancelled —— 失败原因保留，但不再长期污染 runtime health。
 */
export function autoDismissFailedHandoffs(input: {
  userId: string;
  handoffIds: readonly string[];
}): string[] {
  const uniqueIds = Array.from(
    new Set(input.handoffIds.filter((id) => typeof id === 'string' && id.length > 0)),
  );
  const cancelledIds: string[] = [];
  for (const handoffId of uniqueIds) {
    const row = sqliteGet<{ to_session_id: string | null; state: string }>(
      `SELECT state, to_session_id FROM handoff_records WHERE id = ? AND user_id = ? LIMIT 1`,
      [handoffId, input.userId],
    );
    if (!row || row.state !== 'failed') {
      continue;
    }
    const changed = sqliteRunWithChanges(
      `UPDATE handoff_records
          SET state = 'cancelled',
              updated_at = datetime('now')
        WHERE id = ? AND user_id = ? AND state = 'failed'`,
      [handoffId, input.userId],
    );
    if (changed > 0) {
      cancelledIds.push(handoffId);
      if (row.to_session_id) {
        sqliteRun(
          `UPDATE sessions
              SET substate = 'cancelled',
                  substate_updated_at = datetime('now')
            WHERE id = ? AND user_id = ? AND substate = 'failed'`,
          [row.to_session_id, input.userId],
        );
      }
    }
  }
  return cancelledIds;
}

/**
 * 历史遗留清理：旧版本把「上游被取消」导致的依赖阻塞记成 failed
 * （`blocked-by-dependency:dependency-cancelled:*`），这类记录不再可重试，
 * 但留在 failed 会持续计入 runtime health / 显示为未处理失败。由 watcher
 * recovery tick 周期性收敛为 cancelled（保留 failure_reason）。
 */
export function dismissLegacyDependencyCancelledHandoffs(): number {
  const rows = sqliteAll<{ id: string; to_session_id: string | null; user_id: string }>(
    `SELECT id, to_session_id, user_id
       FROM handoff_records
      WHERE state = 'failed'
        AND failure_reason LIKE 'blocked-by-dependency:dependency-cancelled:%'`,
  );
  let dismissed = 0;
  for (const row of rows) {
    const changed = sqliteRunWithChanges(
      `UPDATE handoff_records
          SET state = 'cancelled',
              updated_at = datetime('now')
        WHERE id = ? AND user_id = ? AND state = 'failed'`,
      [row.id, row.user_id],
    );
    if (changed === 0) {
      continue;
    }
    dismissed += 1;
    if (row.to_session_id) {
      sqliteRun(
        `UPDATE sessions
            SET substate = 'cancelled',
                substate_updated_at = datetime('now')
          WHERE id = ? AND user_id = ? AND substate = 'failed'`,
        [row.to_session_id, row.user_id],
      );
    }
  }
  return dismissed;
}

/**
 * 该用户当前仍有 PM2 裁决者的 pm2 会话集合：这些会话上存在 state='running' 的 pm2 派发，
 * executor / reviewer 的失败会由 PM2 质量评审统一处置，用户不得抢先关闭。
 * 判定口径与 watcher 的评审裁决门保持一致（仅 'running'）；按 user_id 限定，
 * 避免把其它用户的 pm2 会话当成自己的裁决者（会话 id 虽为 UUID，但不应依赖其唯一性）。
 */
export function listRunningPm2AdjudicatorSessionIds(userId: string): ReadonlySet<string> {
  const rows = sqliteAll<{ to_session_id: string | null }>(
    `SELECT DISTINCT to_session_id FROM handoff_records
      WHERE user_id = ? AND to_role_layer = 'pm2' AND state = 'running'
        AND to_session_id IS NOT NULL`,
    [userId],
  );
  return new Set(rows.flatMap((row) => (row.to_session_id ? [row.to_session_id] : [])));
}

/**
 * 失败派发是否可由用户「关闭」。这是唯一判定源：
 * dismissFailedHandoff 与运行时投影 / 事件下发必须都走它，避免前后端两份规则漂移。
 *
 * 规则：
 * 1. 仅 state='failed'；
 * 2. 仍可重试的失败不可关闭 —— 原因层面可恢复且重试预算（failed_retry_count）尚未耗尽时，
 *    关闭会抢走重试机会；一旦原因不可恢复或预算耗尽，失败就收敛为可关闭的终态；
 * 3. executor / reviewer 仅在 PM2 已无法裁决（其父会话上没有 running 的 pm2 派发）时才可关闭；
 * 4. 其余层级（如 pm1 规划失败）只要不可再重试即可关闭。
 */
export function isDismissableFailedHandoff(input: {
  state: string;
  toRoleLayer: string;
  failureReason?: string | null;
  payloadJson?: string | null;
  fromSessionId?: string | null;
  runningPm2SessionIds: ReadonlySet<string>;
  failedRetryCount: number;
  maxRetry?: number;
}): boolean {
  if (input.state !== 'failed') return false;
  if (
    isRecoverableFailedHandoff({
      failureReason: input.failureReason,
      payloadJson: input.payloadJson,
      toRoleLayer: input.toRoleLayer,
    }) &&
    input.failedRetryCount < (input.maxRetry ?? MAX_FAILED_HANDOFF_RETRY_COUNT)
  ) {
    return false; // 仍可重试 → 不允许提前关闭（重试机会不该被用户或系统抢走）
  }
  if (input.toRoleLayer === 'executor' || input.toRoleLayer === 'reviewer') {
    const orphaned = !input.fromSessionId || !input.runningPm2SessionIds.has(input.fromSessionId);
    return orphaned;
  }
  return true;
}

/**
 * 用户主动「关闭」一条已失败且无自动恢复路径的派发：failed → cancelled。
 *
 * 与 cancelHandoff 的区别：cancelHandoff 面向非终止态（运行中的派发），本函数专门
 * 处理终态失败（例如 pm1 `planning-generation-failed: …；需要用户介入` 这类被
 * 判定不可自动恢复的失败），让用户能清掉永久挂着的失败诊断。
 *
 * 仍可重试的失败（原因层面可恢复且重试预算未耗尽）由自动补救重试
 * （team-runtime-remediation-policy）接管，用户提前关闭会抢走重试机会，因此显式拒绝；
 * 预算耗尽后失败不再可重试，转为可关闭终态。
 *
 * executor / reviewer 子派发的失败由 PM2 质量评审统一决策（重派 / 退回 PM1 / 接管），
 * 仅当 PM2 已无法裁决——其父会话上没有 state='running' 的 pm2 派发（判定口径与
 * watcher 的评审裁决门一致），即子派发已「孤立」时才允许用户关闭。判定统一走
 * isDismissableFailedHandoff，保证与运行时投影给出的可关闭状态一致。
 *
 * 返回值反映 UPDATE 是否真正命中并修改了行：并发场景下（例如同时 retry 把状态
 * 翻回 pending，或重复 dismiss 已 cancelled 的记录）返回 false，调用方不应据此
 * 发布 handoff.cancelled 事件。
 */
export function dismissFailedHandoff(input: { userId: string; handoffId: string }): boolean {
  const row = sqliteGet<HandoffRow>(
    `SELECT state, to_role_layer, failure_reason, payload_json, from_session_id, failed_retry_count
       FROM handoff_records WHERE id = ? AND user_id = ? LIMIT 1`,
    [input.handoffId, input.userId],
  );
  if (!row) return false;
  const dismissable = isDismissableFailedHandoff({
    state: row.state,
    toRoleLayer: row.to_role_layer,
    failureReason: row.failure_reason,
    payloadJson: row.payload_json,
    fromSessionId: row.from_session_id,
    runningPm2SessionIds: listRunningPm2AdjudicatorSessionIds(input.userId),
    failedRetryCount: row.failed_retry_count,
  });
  if (!dismissable) return false;
  const changed = sqliteRunWithChanges(
    `UPDATE handoff_records
        SET state = 'cancelled',
            updated_at = datetime('now')
      WHERE id = ? AND user_id = ? AND state = 'failed'`,
    [input.handoffId, input.userId],
  );
  return changed > 0;
}

export function pauseHandoff(input: {
  userId: string;
  handoffId: string;
  reason?: string | null;
}): boolean {
  const row = sqliteGet<HandoffRow>(
    `SELECT state, paused FROM handoff_records WHERE id = ? AND user_id = ? LIMIT 1`,
    [input.handoffId, input.userId],
  );
  if (!row) return false;
  if (row.state === 'completed' || row.state === 'failed' || row.state === 'cancelled') {
    return false;
  }
  if (row.paused === 1) {
    return false;
  }
  sqliteRun(
    `UPDATE handoff_records
           SET paused = 1,
               paused_at = datetime('now'),
               paused_by_user_id = ?,
               pause_reason = ?,
               updated_at = datetime('now')
         WHERE id = ? AND user_id = ? AND state NOT IN ('completed', 'failed', 'cancelled')`,
    [input.userId, input.reason ?? null, input.handoffId, input.userId],
  );
  return true;
}

export function resumeHandoff(input: { userId: string; handoffId: string }): boolean {
  const row = sqliteGet<HandoffRow>(
    `SELECT state, paused FROM handoff_records WHERE id = ? AND user_id = ? LIMIT 1`,
    [input.handoffId, input.userId],
  );
  if (!row) return false;
  if (row.state === 'completed' || row.state === 'failed' || row.state === 'cancelled') {
    return false;
  }
  if (row.paused !== 1) {
    return false;
  }
  sqliteRun(
    `UPDATE handoff_records
           SET paused = 0,
               paused_at = NULL,
               paused_by_user_id = NULL,
               pause_reason = NULL,
               crash_retry_count = 0,
               updated_at = datetime('now')
         WHERE id = ? AND user_id = ? AND paused = 1 AND state NOT IN ('completed', 'failed', 'cancelled')`,
    [input.handoffId, input.userId],
  );
  return true;
}

/**
 * 把一条原因层面可恢复的 failed 派发退回 pending，供用户 / 客户端补救重试。
 *
 * 重试预算：failed_retry_count 是独立于 retry_count 的失败重试计数器。retry_count 由
 * nextPlanningRound / PM1 自动规划返工上限消费，不能挪作他用；本函数用 failed_retry_count
 * 给「原因可恢复但实际注定失败」的派发设上限，达到 MAX_FAILED_HANDOFF_RETRY_COUNT 后
 * 返回 false，让失败收敛为可关闭的终态，避免无限重试持续消耗额度。
 */
export function retryFailedHandoff(input: { userId: string; handoffId: string }): boolean {
  const row = sqliteGet<HandoffRow>(
    `SELECT state, to_role_layer, failure_reason, payload_json, failed_retry_count
       FROM handoff_records WHERE id = ? AND user_id = ? LIMIT 1`,
    [input.handoffId, input.userId],
  );
  if (!row) return false;
  if (row.state !== 'failed') {
    return false;
  }
  if (row.failed_retry_count >= MAX_FAILED_HANDOFF_RETRY_COUNT) {
    return false;
  }
  if (
    !isRecoverableFailedHandoff({
      failureReason: row.failure_reason,
      payloadJson: row.payload_json,
      toRoleLayer: row.to_role_layer,
    })
  ) {
    return false;
  }
  const payloadJson = JSON.stringify(
    scrubHandledReviewDispositionPayload(parsePayload(row.payload_json)),
  );
  sqliteRun(
    `UPDATE handoff_records
       SET state = 'pending',
           failure_reason = NULL,
           claim_token = NULL,
           claimed_at = NULL,
           started_at = NULL,
           completed_at = NULL,
           to_session_id = NULL,
           payload_json = ?,
           available_at_ms = NULL,
           failed_retry_count = failed_retry_count + 1,
           crash_retry_count = 0,
           updated_at = datetime('now')
     WHERE id = ? AND user_id = ? AND state = 'failed'`,
    [payloadJson, input.handoffId, input.userId],
  );
  return true;
}

export function isRecoverableFailedHandoffReason(
  failureReason: string | null | undefined,
): boolean {
  if (!failureReason) {
    return true;
  }

  if (
    UNRECOVERABLE_FAILED_HANDOFF_REASON_PREFIXES.some((prefix) => failureReason.startsWith(prefix))
  ) {
    return false;
  }

  if (
    UNRECOVERABLE_FAILED_HANDOFF_REASON_SUBSTRINGS.some((keyword) =>
      failureReason.includes(keyword),
    )
  ) {
    return false;
  }

  return true;
}

export function isRecoverableFailedHandoff(input: {
  failureReason: string | null | undefined;
  payload?: unknown;
  payloadJson?: string | null | undefined;
  toRoleLayer?: string | null | undefined;
}): boolean {
  if (input.toRoleLayer === 'pm2') {
    const effectiveDisposition =
      input.payload !== undefined
        ? getEffectiveReviewDispositionFromPayload(input.payload, input.failureReason)
        : getEffectiveReviewDispositionFromPayloadJson(input.payloadJson, input.failureReason);
    if (effectiveDisposition?.action === 'redispatch') {
      return true;
    }
    if (
      effectiveDisposition?.action === 'return-to-c' ||
      effectiveDisposition?.action === 'escalate-to-user'
    ) {
      return false;
    }
  }

  return isRecoverableFailedHandoffReason(input.failureReason);
}

/**
 * 崩溃恢复：把"claimed/running 但 heartbeat 超时"的 handoff 退回 pending，
 * retry_count + 1。返回被恢复的记录数。
 *
 * 由 watcher / recovery 模块在 T-04/T-06 中调用，本模块只提供原子操作。
 */
/**
 * Reclaim 阶段产物：包含每条处理过的记录及其结果。
 * watcher 用 reclaimedIds 发 'handoff.reclaimed' 事件，failedIds 发 'handoff.failed'。
 */
export interface ReclaimResult {
  /** 被退回 pending 的 handoff id（retry_count+1） */
  reclaimedIds: string[];
  /** 因达到 maxRetry 被改 failed 的 handoff id */
  failedIds: string[];
}

/**
 * 已派发子任务、只是在等 e/f/g 完成的 PM2 父 handoff 不能被墙钟守卫强制失败。
 * 它可能合法地等待子任务数小时（含网关重启/机器休眠后恢复的派发结果），
 * 子任务自身有各自的心跳与墙钟守卫；父 handoff 的进度由质量评审 reconciler 驱动。
 */
function hasDispatchedChildHandoffs(resultJson: string | null | undefined): boolean {
  if (!resultJson) {
    return false;
  }
  try {
    const parsed = JSON.parse(resultJson) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return false;
    }
    const ids = (parsed as Record<string, unknown>)['dispatchedHandoffIds'];
    return Array.isArray(ids) && ids.some((id) => typeof id === 'string' && id.length > 0);
  } catch {
    return false;
  }
}

export function reclaimAbandonedHandoffs(input: {
  staleHeartbeatBeforeIso: string;
  maxRetry: number;
  /**
   * #8 Doom-loop 防御：一些 handoff（典型如执行层陷入"工具失败→重试→再失败"
   * 死循环）会持续刷新心跳但永远跑不完。此时按心跳判定永远不会触发 reclaim。
   * 给一个**绝对墙钟超时**：handoff 进入 running/claimed 后超过此 ISO 时刻仍
   * 未结束的，即使心跳新鲜也直接 force-fail，避免无限占用资源 + 卡前端进度。
   * 不传则关闭此守卫（保持向后兼容）。
   */
  runningStartedBeforeIso?: string | undefined;
}): ReclaimResult {
  // 通过 to_session_id JOIN sessions.last_heartbeat 判断是否过期。
  // 超过 maxRetry 的 handoff 直接 fail 而不是无限重试。
  // 多 gateway 共享 SQLite 时，SELECT 与 UPDATE 之间另一进程可能已经 reclaim +
  // 重新 claim 同一条记录。因此 SELECT 读下当时的 claim_token / state / to_session_id
  // 作为乐观锁快照，UPDATE 必须带全部条件并用 changes 判定是否真的命中，
  // 绝不能用「WHERE id AND state IN」把别人刚接手的新运行误打回 pending。
  const stale = sqliteAll<{
    id: string;
    retry_count: number;
    state: string;
    claim_token: string | null;
    to_session_id: string | null;
  }>(
    `SELECT h.id, h.retry_count, h.state, h.claim_token, h.to_session_id
     FROM handoff_records h
     LEFT JOIN sessions s ON s.id = h.to_session_id
     WHERE h.state IN ('claimed', 'running')
       AND (
         s.last_heartbeat IS NULL
         OR s.last_heartbeat < ?
       )`,
    [input.staleHeartbeatBeforeIso],
  );

  const reclaimedIds: string[] = [];
  const failedIds: string[] = [];
  for (const row of stale) {
    if (row.retry_count >= input.maxRetry) {
      const changes = sqliteRunWithChanges(
        `UPDATE handoff_records
           SET state = 'failed',
               failure_reason = 'heartbeat-timeout-max-retry-exceeded',
               completed_at = datetime('now'),
               updated_at = datetime('now')
         WHERE id = ?
           AND state = ?
           AND claim_token IS ?
           AND to_session_id IS ?`,
        [row.id, row.state, row.claim_token, row.to_session_id],
      );
      if (changes === 1) failedIds.push(row.id);
    } else {
      const availableAtMs = computeAutoRetryAvailableAtMs(row.retry_count + 1);
      const changes = sqliteRunWithChanges(
        `UPDATE handoff_records
           SET state = 'pending',
               claim_token = NULL,
               claimed_at = NULL,
               started_at = NULL,
               available_at_ms = ?,
               retry_count = retry_count + 1,
               updated_at = datetime('now')
         WHERE id = ?
           AND state = ?
           AND claim_token IS ?
           AND to_session_id IS ?`,
        [availableAtMs, row.id, row.state, row.claim_token, row.to_session_id],
      );
      if (changes === 1) reclaimedIds.push(row.id);
    }
  }

  // #8 doom-loop 强制失败：心跳还在但 started_at 已超过墙钟阈值的 handoff 直接 fail。
  // 不重试（这是已知的"持续在错却假装活着"模式，重试只会复制问题）。失败的去重：
  // 已经被前一段标 failed 的不重复处理。
  if (input.runningStartedBeforeIso) {
    const stuckRows = sqliteAll<{
      id: string;
      state: string;
      claim_token: string | null;
      to_session_id: string | null;
      to_role_layer: string;
      result_json: string | null;
    }>(
      `SELECT id, state, claim_token, to_session_id, to_role_layer, result_json
         FROM handoff_records
        WHERE state IN ('claimed','running')
          AND started_at IS NOT NULL
          AND started_at < ?`,
      [input.runningStartedBeforeIso],
    );
    for (const stuckRow of stuckRows) {
      if (failedIds.includes(stuckRow.id) || reclaimedIds.includes(stuckRow.id)) {
        continue;
      }
      // 已派发子任务的 PM2 父 handoff 处于「等待下游」而非死循环：即使
      // re-claim 后 started_at 很旧也不能按墙钟强杀（否则网关重启/休眠恢复后
      // 会把仍在推进的整条任务链的父 handoff 误判为 doom-loop）。
      if (stuckRow.to_role_layer === 'pm2' && hasDispatchedChildHandoffs(stuckRow.result_json)) {
        continue;
      }
      // 同心跳分支：WHERE 带读取时的 state/claim_token/to_session_id 快照，
      // 若另一进程在此期间 reclaim 并重新 claim/start（新 token 或新 session），
      // 这条 UPDATE 是 no-op（changes=0），不得计入 failedIds。
      const changes = sqliteRunWithChanges(
        `UPDATE handoff_records
           SET state = 'failed',
               failure_reason = 'doom-loop-wallclock-timeout',
               completed_at = datetime('now'),
               updated_at = datetime('now')
         WHERE id = ?
           AND state = ?
           AND claim_token IS ?
           AND to_session_id IS ?`,
        [stuckRow.id, stuckRow.state, stuckRow.claim_token, stuckRow.to_session_id],
      );
      if (changes === 1) failedIds.push(stuckRow.id);
    }
  }

  return { reclaimedIds, failedIds };
}
