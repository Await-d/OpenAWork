import { createHash, randomUUID } from 'node:crypto';
import type {
  MemoryProposal,
  MemoryProposalAction,
  MemoryProposalOrigin,
  MemoryProposalPayload,
  MemoryProposalRelation,
  MemoryProposalStatus,
  MemoryReviewDecisionRecord,
  MemoryScope,
  MemorySourceProvenance,
} from '@openAwork/agent-core';
import {
  detectExactDuplicateGroups,
  detectValueConflicts,
  hasTransientContext,
  isProposalExpired,
  memoryProposalExpiry,
  memoryProposalPayloadFingerprint,
  memoryScopeKey,
  normalizeMemoryKey,
} from '@openAwork/agent-core';
import { sqliteAll, sqliteGet, sqliteRun, sqliteRunWithChanges } from '../../infra/db.js';
import { scanMemoryWriteContent } from '../memory-security-scanner.js';
import { getMemoryById, listActiveMemoriesForScope } from '../memory-store.js';
import { logGatewayWarn } from '../../infra/gateway-logger.js';

/**
 * 记忆提议存储（261101-记忆确认写入与周期整理）。
 *
 * `createMemoryProposal` 是产生正式提议的**唯一入口**，且**不是**写入正式记忆的入口——
 * 它只往 `memory_proposals` 落一行 pending。真正的写入由 `memory-commit-service.ts`
 * 在用户确认后执行。任何「自动抽取 / 模型工具 / 团队初始化」都必须经过这里。
 *
 * 拒绝优先：内容过安全扫描、临时语义过滤、重复抑制、去重全部在创建期完成，绝不把可疑
 * 内容先落库再靠确认期补救。
 */

export interface CreateMemoryProposalInput {
  userId: string;
  action: MemoryProposalAction;
  scope: MemoryScope;
  payload: MemoryProposalPayload;
  origin: MemoryProposalOrigin;
  reason?: string | null;
  confidence?: number | null;
  provenance?: MemorySourceProvenance | null;
  targetMemoryId?: string | null;
  expectedRevision?: number | null;
  /**
   * 产生该提议的会话。chat 页面的内联确认卡按此精确取「这次对话触发的提议」——
   * 只按 scope 过滤会把同用户其它会话的待确认一起拉进来，用户看到的是「我没在
   * 这个对话里说过这个」。渠道 / 维护任务 / 团队初始化没有会话，保持 null。
   */
  sourceSessionId?: string | null;
  /**
   * 落库状态，缺省 `pending`（待确认）。
   *
   * `deferred` = 候选池：来自非交互来源（渠道会话 / 定时任务 / 任务子会话 / 交接子会话）
   * 的候选不主动打扰用户——不进角标、不进通知、不出现在对话内联卡里，只能由用户在设置页
   * 主动翻看。用户在其中点「接受」时由确认路由先提拔成 `pending` 再走同一条提交路径
   * （见 `promoteDeferredMemoryProposal`）。
   */
  status?: 'pending' | 'deferred';
  now?: Date;
}

export type CreateMemoryProposalOutcome =
  'created' | 'suppressed' | 'duplicate' | 'unsafe' | 'transient' | 'invalid';

export interface CreateMemoryProposalResult {
  outcome: CreateMemoryProposalOutcome;
  proposal?: MemoryProposal;
  detail?: string;
}

interface MemoryProposalRow {
  id: string;
  user_id: string;
  action: string;
  scope_type: string;
  scope_id: string;
  target_memory_id: string | null;
  expected_revision: number | null;
  payload_json: string;
  payload_digest: string;
  reason: string | null;
  origin: string;
  confidence: number | null;
  source_json: string | null;
  source_session_id: string | null;
  dedupe_key: string | null;
  status: string;
  multi_item: number;
  created_at: string;
  expires_at: string;
  decided_at: string | null;
  decided_by: string | null;
  decision_note: string | null;
  result_memory_id: string | null;
  revision: number;
  notified_at: string | null;
}

/** 键排序后的稳定序列化：同一逻辑内容无论键顺序如何，digest 一致。 */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const parts = keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`);
  return `{${parts.join(',')}}`;
}

/**
 * 提议载荷摘要。确认时用它比对「用户看到的」与「即将写入的」是否一致，防止确认与提交
 * 之间载荷被替换（TOCTOU）。规范化 JSON 保证键顺序不影响结果。
 */
export function computeMemoryProposalDigest(payload: MemoryProposalPayload): string {
  return createHash('sha256').update(stableStringify(payload), 'utf8').digest('hex');
}

function parsePayload(payloadJson: string): MemoryProposalPayload {
  try {
    const parsed: unknown = JSON.parse(payloadJson);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      // `MemoryProposalPayload` 全字段可选，因此 `object` 可直接返回，无需断言
      //（多余的断言会被 `@typescript-eslint/no-unnecessary-type-assertion` 拦下）。
      return parsed;
    }
  } catch (error) {
    logGatewayWarn(
      `[memory-proposal-store] payload_json 解析失败：${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  return {};
}

function rowToProposal(row: MemoryProposalRow): MemoryProposal {
  return {
    id: row.id,
    userId: row.user_id,
    action: row.action as MemoryProposalAction,
    scope: { type: row.scope_type as MemoryScope['type'], id: row.scope_id },
    targetMemoryId: row.target_memory_id,
    expectedRevision: row.expected_revision,
    payload: parsePayload(row.payload_json),
    payloadDigest: row.payload_digest,
    reason: row.reason,
    origin: row.origin as MemoryProposalOrigin,
    confidence: row.confidence,
    sourceSessionId: row.source_session_id ?? null,
    status: row.status as MemoryProposalStatus,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    decidedAt: row.decided_at,
    decidedBy: row.decided_by,
    decisionNote: row.decision_note,
    resultMemoryId: row.result_memory_id,
    revision: row.revision,
  };
}

/** 载荷里承载正文的字段对。 */
function payloadContents(payload: MemoryProposalPayload): { key: string; value: string } {
  return {
    key: payload.key ?? payload.name ?? '',
    value: payload.value ?? payload.body ?? '',
  };
}

/**
 * 内容指纹：type + 规范化正文。
 *
 * **刻意不含 key**：自动抽取的 key 后缀由「本 pattern 内第几个匹配」决定，会随上下文漂移
 * （`user_instruction` ↔ `user_instruction_1`），把 key 算进去等于让去重随机失效。
 * **也不含 workspaceRoot**：那是「写到哪个工作区」，不是「要问用户什么」。
 */
function memoryProposalContentFingerprint(payload: MemoryProposalPayload): string {
  const { value } = payloadContents(payload);
  return `${payload.type ?? 'fact'}:${normalizeMemoryKey(value)}`;
}

/** 同作用域内是否已有同 type + 同正文的 active 记忆（已生效的不再重复问）。 */
function hasActiveMemoryWithContent(
  userId: string,
  scope: MemoryScope,
  payload: MemoryProposalPayload,
): boolean {
  const { value } = payloadContents(payload);
  const normalizedValue = normalizeMemoryKey(value);
  if (normalizedValue.length === 0) {
    return false;
  }
  const type = payload.type ?? 'fact';
  return listActiveMemoriesForScope(userId, scope).some(
    (entry) => entry.type === type && normalizeMemoryKey(entry.value) === normalizedValue,
  );
}

/**
 * 载荷是否满足该动作的最低结构要求。
 *
 * `create` / `update` / `merge` / `rule` 需要可写入的正文；`archive` / `restore` 只改
 * 生命周期，正文可缺省（但要有目标条目）。
 */
function isPayloadStructurallyValid(
  action: MemoryProposalAction,
  payload: MemoryProposalPayload,
): boolean {
  const { key, value } = payloadContents(payload);
  switch (action) {
    case 'create':
    case 'update':
    case 'merge':
      return key.trim().length > 0 && value.trim().length > 0;
    case 'rule':
      return (payload.name ?? '').trim().length > 0 && (payload.body ?? '').trim().length > 0;
    case 'archive':
    case 'restore':
      return true;
    default:
      return false;
  }
}

function payloadIsUnsafe(payload: MemoryProposalPayload): string | null {
  const { key, value } = payloadContents(payload);
  const scanKey = scanMemoryWriteContent(key);
  if (!scanKey.ok) {
    return scanKey.reason ?? '内容安全扫描未通过';
  }
  const scanValue = scanMemoryWriteContent(value);
  if (!scanValue.ok) {
    return scanValue.reason ?? '内容安全扫描未通过';
  }
  return null;
}

/**
 * 创建正式提议。返回 `created` 时提议已落库（pending）；其余情形均**未落库**或
 * 已存在同内容 pending（`duplicate`）。
 */
export function createMemoryProposal(input: CreateMemoryProposalInput): CreateMemoryProposalResult {
  const now = input.now ?? new Date();
  const payload = input.payload;
  const target = input.targetMemoryId
    ? getMemoryById(input.userId, input.targetMemoryId)
    : undefined;
  const frozenRevision = input.expectedRevision ?? target?.revision ?? null;

  if (!isPayloadStructurallyValid(input.action, payload)) {
    return { outcome: 'invalid', detail: '载荷缺少该动作必需的字段' };
  }

  const unsafeReason = payloadIsUnsafe(payload);
  if (unsafeReason !== null) {
    return { outcome: 'unsafe', detail: unsafeReason };
  }

  // 临时语义过滤：堵的是「要不要把一次性信息**记下来**」，故只作用于会**引入正文**的动作
  // （create / update / rule）。archive / restore / merge 方向相反——它们是在**清理 / 归并**
  // 已存内容，payload 里的 key/value 恰恰因为含「临时 / 今天 / 报错」等词才需要归档，若一并
  // 过滤，维护任务的归档提议将永远建不出来。用户主动要求记录（manual_extract / tool）同样
  // 不因临时词丢弃，仍进入确认流程。
  //
  // 已知边界（有意保留，勿加分支）：`update` 仍在过滤范围内，故「同键不同值冲突裁决」提议若
  // 其 value 恰好含临时词也会被判为 transient。这类条目会由同轮日巡检的
  // `detectTransientEntries` 命中并改走 `archive` 提议，用户仍会看到并处置——即冲突裁决语义
  // 被归档通道部分吸收，非彻底无感。收窄为「payload 与目标现值不同才过滤」需要在过滤期读库，
  // 复杂度收益不划算，故不实现。
  const introducesContent =
    input.action === 'create' || input.action === 'update' || input.action === 'rule';
  // 用户主动发起的来源一律不看临时词：
  //   - `manual_extract` / `tool`：会话里用户点抽取、模型按用户要求调用工具；
  //   - `api`：用户在设置页/界面里显式提交（含「新增规则」）。
  // 只有**自动积累**的来源（auto_extract / channel / maintenance / team_init）才被
  // 临时语义挡掉——那正是用户要避免的「临时操作被记成长期记录」。
  // 反例（曾踩到）：用户在界面上建一条名为「临时规矩」的规则，若走临时词过滤会被静默
  // 丢弃且只回 400，用户看到的是「莫名其妙的失败」。
  const userInitiated =
    input.origin === 'manual_extract' || input.origin === 'tool' || input.origin === 'api';
  if (introducesContent && !userInitiated) {
    const { key, value } = payloadContents(payload);
    if (hasTransientContext(`${key}\n${value}`)) {
      return { outcome: 'transient', detail: '内容含一次性/临时语义，不生成提议' };
    }
  }

  // 抑制（「别再反复问我」）只作用于**自动积累**的来源。
  //
  // 用户主动发起的来源必须豁免：拒绝过一次不等于永久放弃，用户之后主动、显式地再提交
  // 同一内容属于新的明确指令。若一并抑制，用户会拿到一个无法解释的失败（接口 400、
  // 界面无条目）且没有任何自助解除途径——这比「多问一次」糟糕得多。
  // （与上面临时语义过滤的豁免集合刻意保持一致。）
  const fingerprint = memoryProposalPayloadFingerprint(payload);
  if (!userInitiated && hasMemoryReviewDecision(input.userId, input.scope, fingerprint)) {
    return { outcome: 'suppressed', detail: '同内容已被用户拒绝或保留原状' };
  }

  const contentFingerprint = memoryProposalContentFingerprint(payload);

  // 同作用域已有同内容待确认 → 不再重复问（**只对 `create`**）。
  //
  // 这条读后判重不靠 `dedupe_key`：去重键的算法已改（不再含 key 后缀与 `workspaceRoot`），
  // 升级前落库的 pending 行用的还是旧键——只靠唯一索引会让升级后对存量待确认内容再问
  // 一遍。按内容指纹回扫同作用域的 pending 行（走 `idx_memory_proposals_scope`，单作用域
  // 通常个位数），新旧键一律命中。
  //
  // 只查 `create`：`update` / `merge` 的语义是「把这份正文写到某个目标条目」，同正文在不同
  // target 上是两件事（目标不同、expectedRevision 不同），必须由 `dedupe_key` 里的
  // action + targetMemoryId 区分，不能按内容合并。
  // 只查 `pending`，刻意不看 `deferred`：候选池与待确认面向不同处置路径，用户主动抽取时
  // 新建一条待确认是被允许的（见下方 `deferred` 分支注释）。
  if (!userInitiated && input.action === 'create') {
    const existing = findPendingProposalByContentInScope(
      input.userId,
      input.scope,
      contentFingerprint,
    );
    if (existing) {
      return { outcome: 'duplicate', proposal: existing, detail: '已有同内容待确认提议' };
    }
  }

  // 已生效的内容不再重复询问：同作用域里已有 active 且同 type + 正文的记忆时，自动抽取
  // 再抽到同一句就是纯噪声（历史库里 100+ 条被拒提议主要来自这里）。
  if (
    !userInitiated &&
    input.action === 'create' &&
    hasActiveMemoryWithContent(input.userId, input.scope, payload)
  ) {
    return { outcome: 'duplicate', detail: '同内容已在正式记忆中生效' };
  }

  const payloadJson = JSON.stringify(payload);
  const payloadDigest = computeMemoryProposalDigest(payload);
  // 去重键只看「这条提议要问用户什么」：内容指纹不含 key 后缀漂移、不含 workspaceRoot。
  // 作用域仍留在键里——不同作用域的记忆本来就是各自独立的（同正文可以同时存在于个人与
  // 项目作用域），跨作用域合并属于另一回事。
  const dedupeKey = createHash('sha256')
    .update(
      JSON.stringify([
        input.scope.type,
        input.scope.id,
        input.action,
        input.targetMemoryId ?? null,
        frozenRevision,
        contentFingerprint,
      ]),
    )
    .digest('hex');
  const expiresAt = memoryProposalExpiry(now);
  const id = randomUUID();
  const createdAt = now.toISOString();
  const status = input.status ?? 'pending';

  // 待确认（pending）的去重表达为「唯一索引 + INSERT OR IGNORE」：部分唯一索引
  // `idx_memory_proposals_pending_dedupe` 只覆盖 `status = 'pending'`，冲突即说明已有同内容
  // 待确认提议，回读返回。**pending 路径保持原样**——「候选池里已有一条、待确认里又出现同
  // 内容」仍然允许（两者面向不同的处置路径）。
  //
  // 候选池（deferred）另走下面的「读后判重」：渠道会话每轮抽一次、定时任务每跑一次抽一次，
  // 同一事实会在候选池里堆成 N 行（旧行为），而 `deferred` 不在这条唯一索引的覆盖范围内。
  // 之所以不用「再加一条 `status = 'deferred'` 的部分唯一索引」：
  //
  //   1. 那是**建索引迁移**。已上线的库里 `memory_proposals` 几乎必然堆着同 `dedupe_key` 的
  //      deferred 行（正是本 bug 的产出物），`CREATE UNIQUE INDEX` 会在迁移阶段直接失败，必须先
  //      设计「保留哪一条、删掉其余」的回填方案，风险与收益完全不匹配；
  //   2. 读后判重在这里没有竞态窗口：`bun:sqlite` 是同步 API、网关是单进程，读与写之间不存在
  //      `await`，不会插进第二个调用方的同类写入。
  //
  // 后续可选（follow-up，非必须）：存量 deferred 行被自然消化干净后，把这段换成
  // `deferred` 部分唯一索引 + `INSERT OR IGNORE`，语义等价且少一次读。
  if (status === 'deferred') {
    const existing = findOpenProposalByDedupeKey(input.userId, dedupeKey);
    if (existing) {
      return {
        outcome: 'duplicate',
        proposal: existing,
        detail: '候选池或待确认中已有同内容提议',
      };
    }
  }

  const changes = sqliteRunWithChanges(
    `INSERT OR IGNORE INTO memory_proposals (
       id, user_id, action, scope_type, scope_id, target_memory_id, expected_revision,
       payload_json, payload_digest, reason, origin, confidence, source_json,
       source_session_id, dedupe_key,
       status, multi_item, created_at, expires_at, revision, notified_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 1, NULL)`,
    [
      id,
      input.userId,
      input.action,
      input.scope.type,
      input.scope.id,
      input.targetMemoryId ?? null,
      frozenRevision,
      payloadJson,
      payloadDigest,
      input.reason ?? null,
      input.origin,
      input.confidence ?? null,
      input.provenance ? JSON.stringify(input.provenance) : null,
      input.sourceSessionId ?? null,
      dedupeKey,
      status,
      createdAt,
      expiresAt,
    ],
  );

  if (changes === 0) {
    const existing = findPendingProposalByDedupeKey(input.userId, dedupeKey);
    return {
      outcome: 'duplicate',
      proposal: existing ?? undefined,
      detail: '已有同内容待确认提议',
    };
  }

  const created = getMemoryProposal(input.userId, id);
  return { outcome: 'created', proposal: created };
}

function findPendingProposalByDedupeKey(
  userId: string,
  dedupeKey: string,
): MemoryProposal | undefined {
  const row = sqliteGet<MemoryProposalRow>(
    `SELECT * FROM memory_proposals
     WHERE user_id = ? AND dedupe_key = ? AND status = 'pending'
     ORDER BY created_at DESC LIMIT 1`,
    [userId, dedupeKey],
  );
  return row ? rowToProposal(row) : undefined;
}

/** 同作用域内按内容指纹找待确认提议（兼容升级前用旧去重键写入的行）。 */
function findPendingProposalByContentInScope(
  userId: string,
  scope: MemoryScope,
  contentFingerprint: string,
): MemoryProposal | undefined {
  const rows = sqliteAll<MemoryProposalRow>(
    `SELECT * FROM memory_proposals
     WHERE user_id = ? AND scope_type = ? AND scope_id = ? AND status = 'pending'
     ORDER BY created_at DESC
     LIMIT ?`,
    [userId, scope.type, scope.id, OPEN_PROPOSAL_SCAN_LIMIT],
  );
  for (const row of rows) {
    const proposal = rowToProposal(row);
    if (memoryProposalContentFingerprint(proposal.payload) === contentFingerprint) {
      return proposal;
    }
  }
  return undefined;
}

const OPEN_PROPOSAL_SCAN_LIMIT = 500;

/**
 * 找「仍未处置」的同内容提议（`pending` 或 `deferred`）。
 *
 * 只给候选池（`deferred`）的创建路径用：两者对用户是同一件事的两种呈现——`pending` 是
 * 「已摆到待确认里等你点」，`deferred` 是「先收着，你想看再看」。任一存在就说明这份内容
 * 已经有一行在库里，再落一行同样是重复。**方向刻意不对称**：`pending` 的创建路径仍只与
 * `pending` 相撞（部分唯一索引的语义），所以「候选池里已有一条、用户主动抽取又建一条待
 * 确认」依然允许——那是用户显式动作，不该被静默吞掉。
 */
function findOpenProposalByDedupeKey(
  userId: string,
  dedupeKey: string,
): MemoryProposal | undefined {
  const row = sqliteGet<MemoryProposalRow>(
    `SELECT * FROM memory_proposals
     WHERE user_id = ? AND dedupe_key = ? AND status IN ('pending', 'deferred')
     ORDER BY created_at DESC LIMIT 1`,
    [userId, dedupeKey],
  );
  return row ? rowToProposal(row) : undefined;
}

export function getMemoryProposal(userId: string, proposalId: string): MemoryProposal | undefined {
  const row = sqliteGet<MemoryProposalRow>(
    'SELECT * FROM memory_proposals WHERE id = ? AND user_id = ? LIMIT 1',
    [proposalId, userId],
  );
  return row ? rowToProposal(row) : undefined;
}

/**
 * 把候选池里的提议提拔为待确认（`deferred` → `pending`）。
 *
 * 用途只有一处：用户**主动**在设置页的候选池里点接受 / 拒绝时，先把它挪进待确认，再由
 * 同一条提交路径消费。这样提交器（`commitMemoryProposal` / `rejectMemoryProposal`）的
 * 「只消费 pending」不变量完全不用放宽——候选池的「不打扰」与提交器的「只认 pending」
 * 两个约束因此可以同时成立。
 *
 * **提拔即续期**（与状态翻转在同一条 UPDATE 里）：候选池按设计就是**长期留存**的数据
 *（`expireStaleMemoryProposals` 刻意不碰 `deferred`，见其注释），用户可能隔很久才回来确认。
 * 若只翻状态不续期，`expires_at` 仍是创建时的 7 天 TTL，紧接着的授权门
 * `canConfirmMemoryProposal` 会以「已过期」回 403——而那一行此时**已经被改成 `pending`**：
 * 用户凭空得到一条自己没申请过的待确认（从候选池消失、又冒到「待确认」里），且点不动。
 * 语义上提拔就等于「此刻重新发起一次确认」，因此续期到 `now + TTL`，而不是把过期说成无权。
 *
 * `UPDATE OR IGNORE`：提拔可能撞上部分唯一索引 `idx_memory_proposals_pending_dedupe`
 * （待确认里已存在同 `dedupe_key` 的行）。撞索引时整条 UPDATE 被跳过、本行保持 `deferred`
 * 且不抛错（`expires_at` 也不会被改），函数返回 `null`，由调用方回 409 让用户去「待确认」
 * 里处理那条已有的。
 */
export function promoteDeferredMemoryProposal(
  userId: string,
  proposalId: string,
  now: Date = new Date(),
): MemoryProposal | null {
  // 续期与翻转必须原子：分两步会留下「已 pending、却仍是旧 expires_at」的中间态，正好落进
  // 上面那个 403 陷阱。
  const expiresAt = memoryProposalExpiry(now);
  sqliteRunWithChanges(
    `UPDATE OR IGNORE memory_proposals SET status = 'pending', expires_at = ?
     WHERE id = ? AND user_id = ? AND status = 'deferred'`,
    [expiresAt, proposalId, userId],
  );
  // 回读在 UPDATE 之后：授权门要判的就是**提拔后**这一行（pending + 新 expires_at）。
  const current = getMemoryProposal(userId, proposalId);
  if (!current || current.status === 'deferred') {
    return null;
  }
  return current;
}

export function listMemoryProposals(
  userId: string,
  filter?: {
    status?: readonly MemoryProposalStatus[];
    scope?: MemoryScope;
    /** 只取「由该会话触发」的提议（chat 内联确认卡）。 */
    sessionId?: string;
    limit?: number;
    offset?: number;
  },
): MemoryProposal[] {
  const conditions: string[] = ['user_id = ?'];
  const params: Array<string | number | null> = [userId];
  if (filter?.status && filter.status.length > 0) {
    conditions.push(`status IN (${filter.status.map(() => '?').join(', ')})`);
    params.push(...filter.status);
  }
  if (filter?.scope) {
    conditions.push('scope_type = ?', 'scope_id = ?');
    params.push(filter.scope.type, filter.scope.id);
  }
  if (filter?.sessionId) {
    conditions.push('source_session_id = ?');
    params.push(filter.sessionId);
  }
  const limit = filter?.limit ?? 100;
  const offset = filter?.offset ?? 0;
  const rows = sqliteAll<MemoryProposalRow>(
    `SELECT * FROM memory_proposals WHERE ${conditions.join(' AND ')} ORDER BY created_at DESC, id ASC LIMIT ? OFFSET ?`,
    [...params, limit, offset],
  );
  return rows.map(rowToProposal);
}

/**
 * 按状态统计提议数（`user_id` + `status` 两个条件，与 `listMemoryProposals` 同一口径）。
 *
 * 之所以泛化而不是各写一份 SQL：设置页的页签角标与「已显示 N / 共 M 条」必须与列表的
 * 过滤条件完全一致，两处各写一份 `WHERE` 是最容易悄悄走偏的地方。
 */
export function countMemoryProposalsByStatus(userId: string, status: MemoryProposalStatus): number {
  const row = sqliteGet<{ count: number }>(
    'SELECT COUNT(*) AS count FROM memory_proposals WHERE user_id = ? AND status = ?',
    [userId, status],
  );
  return row?.count ?? 0;
}

/** 待确认提议数（用于界面上「N 条待确认」角标与通知节流）。 */
export function countPendingMemoryProposals(userId: string): number {
  return countMemoryProposalsByStatus(userId, 'pending');
}

/**
 * 把到期的 pending 提议置为 expired，并**清空候选正文**以减少敏感残留。
 *
 * 保留 `reason`（审计需要），只把 `payload_json` 置为 `'{}'`。返回处理条数。
 */
export function expireStaleMemoryProposals(now: Date): number {
  const nowIso = now.toISOString();
  return sqliteRunWithChanges(
    `UPDATE memory_proposals
     SET status = 'expired', payload_json = '{}', decided_at = ?
     WHERE status = 'pending' AND expires_at <= ?`,
    [nowIso, nowIso],
  );
}

/** 标记提议已通知（渠道 / 界面），供后续节流与去重通知。 */
export function markMemoryProposalsNotified(proposalIds: readonly string[]): void {
  if (proposalIds.length === 0) {
    return;
  }
  const nowIso = new Date().toISOString();
  for (const proposalId of proposalIds) {
    sqliteRun('UPDATE memory_proposals SET notified_at = ? WHERE id = ?', [nowIso, proposalId]);
  }
}

/**
 * 找出提议 payload 在同作用域正式记忆里的重复 / 冲突关系。
 *
 * `supersedes` 只对 `merge` 动作、且有目标条目时给出——表示这条提议将覆盖该目标。
 */
export function listMemoryProposalRelations(
  userId: string,
  proposal: MemoryProposal,
): MemoryProposalRelation[] {
  const entries = listActiveMemoriesForScope(userId, proposal.scope);
  const relations: MemoryProposalRelation[] = [];
  const payloadKey = `${proposal.payload.type ?? 'fact'}:${normalizeMemoryKey(
    proposal.payload.key ?? proposal.payload.name ?? '',
  )}`;

  for (const group of detectExactDuplicateGroups(entries)) {
    if (group.normalizedKey !== payloadKey) {
      continue;
    }
    const payloadValue = normalizeMemoryKey(proposal.payload.value ?? proposal.payload.body ?? '');
    for (const entry of group.entries) {
      if (normalizeMemoryKey(entry.value) === payloadValue) {
        relations.push({
          kind: 'duplicate',
          memoryId: entry.id,
          key: entry.key,
          value: entry.value,
        });
      }
    }
  }

  for (const group of detectValueConflicts(entries)) {
    if (group.normalizedKey !== payloadKey) {
      continue;
    }
    for (const entry of group.entries) {
      relations.push({
        kind: 'conflict',
        memoryId: entry.id,
        key: entry.key,
        value: entry.value,
      });
    }
  }

  if (proposal.action === 'merge' && proposal.targetMemoryId) {
    const target = entries.find((entry) => entry.id === proposal.targetMemoryId);
    if (target) {
      relations.push({
        kind: 'supersedes',
        memoryId: target.id,
        key: target.key,
        value: target.value,
      });
    }
  }

  return relations;
}

/** 记录「保留原状 / 已拒绝」决策：同内容不再重复询问。 */
export function recordMemoryReviewDecision(input: MemoryReviewDecisionRecord): void {
  sqliteRun(
    `INSERT INTO memory_review_decisions (id, user_id, scope_type, scope_id, fingerprint, decision, decided_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL, datetime('now'))
     ON CONFLICT(user_id, scope_type, scope_id, fingerprint)
     DO UPDATE SET decision = excluded.decision, created_at = excluded.created_at`,
    [
      randomUUID(),
      input.userId,
      input.scope.type,
      input.scope.id,
      input.fingerprint,
      input.decision,
    ],
  );
}

export function hasMemoryReviewDecision(
  userId: string,
  scope: MemoryScope,
  fingerprint: string,
): boolean {
  const row = sqliteGet<{ id: string }>(
    `SELECT id FROM memory_review_decisions
     WHERE user_id = ? AND scope_type = ? AND scope_id = ? AND fingerprint = ?
     LIMIT 1`,
    [userId, scope.type, scope.id, fingerprint],
  );
  return row !== undefined;
}

/** 导出作用域键工具，避免调用方各处重复拼装。 */
export function proposalScopeKey(scope: MemoryScope): string {
  return memoryScopeKey(scope);
}

/** 提议是否过期（薄封装，便于调用方统一从此模块导入）。 */
export function isMemoryProposalExpired(proposal: MemoryProposal, now: Date): boolean {
  return isProposalExpired(proposal.expiresAt, now);
}
