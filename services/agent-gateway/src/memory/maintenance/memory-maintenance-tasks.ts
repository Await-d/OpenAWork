import type {
  MemoryEntry,
  MemoryJobKind,
  MemoryMaintenanceSummary,
  MemoryProposalAction,
  MemoryProposalPayload,
  MemoryScope,
} from '@openAwork/agent-core';
import {
  detectExactDuplicateGroups,
  detectTransientEntries,
  detectValueConflicts,
  memoryScopeKey,
} from '@openAwork/agent-core';
import { sqliteAll, sqliteGet, sqliteRun, sqliteTransaction } from '../../infra/db.js';
import { logGatewayWarn } from '../../infra/gateway-logger.js';
import { getMemoryById, listActiveMemoriesForScope, readMemorySettings } from '../memory-store.js';
import { commitMemoryProposal } from '../governance/memory-commit-service.js';
import {
  claimDueMemoryJob,
  completeMemoryJob,
  createMemoryMaintenanceReport,
  createMemoryJobOwnerId,
  enqueueMemoryJob,
  failMemoryJob,
  readMemoryMaintenanceState,
  recoverExpiredMemoryJobLeases,
  renewMemoryJobLease,
  writeMemoryMaintenanceState,
  type MemoryJobLease,
} from '../governance/memory-job-store.js';
import {
  createMemoryProposal,
  expireStaleMemoryProposals,
} from '../governance/memory-proposal-store.js';

/**
 * 周期整理任务（261101-记忆确认写入与周期整理）。
 *
 * 本模块是本期「防止后期记录错乱堆叠」的核心，但边界很窄、**完全确定性**：
 *   - 不调用任何大模型、不跑工具循环；
 *   - **绝不**直接创建 / 更新 / 删除正式记忆，只产出 `MemoryProposal` 供用户裁决；
 *   - 只做三类识别：完全重复、同键不同值（新旧冲突）、疑似临时信息。
 *
 * 三类任务：
 *   - `daily_patrol`（日巡检）：清过期提议 + 重复合并提议 + 临时归档提议 + 结构异常入 note；
 *   - `weekly_semantic`（周增量）：按 `changeWatermark` 取变化条目，**无变化直接跳过**，
 *     有变化时对该 scope 全部 active 条目跑冲突检测并生成报告；
 *   - `monthly_review`（月复核）：**分页有界**扫该 scope 全部 active 条目，只产出报告。
 */

// ── 预算上限（缺省值写死，可用 env 覆盖）─────────────────────────────────
/** 单次 tick 最多处理的 job 数。 */
const DEFAULT_MAX_JOBS = 5;
/** 单 scope 单轮最多产出的提议数（超出截断并记 note）。 */
const DEFAULT_MAX_PROPOSALS_PER_SCOPE = 50;
/** 单次 tick 的总预算（毫秒），每 job 之间检查；超时优雅停止。 */
const DEFAULT_TICK_BUDGET_MS = 8_000;
/** 月复核分页批大小。 */
const MONTHLY_PAGE_SIZE = 200;
/** 月复核最多扫描批数（超出记 note「分片未完成，下轮继续」）。 */
const MONTHLY_MAX_PAGES = 10;
/** `key` 长度上限，超出计入结构异常 note。 */
const MAX_KEY_LENGTH = 200;

function readPositiveIntEnv(name: string, fallback: number): number {
  const raw = globalThis.process?.env[name];
  if (raw === undefined || raw === null || raw.trim() === '') {
    return fallback;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return Math.floor(parsed);
}

export function resolveMaxJobsPerTick(): number {
  return readPositiveIntEnv('MEMORY_MAINTENANCE_MAX_JOBS', DEFAULT_MAX_JOBS);
}

export function resolveMaxProposalsPerScope(): number {
  return readPositiveIntEnv('MEMORY_MAINTENANCE_MAX_PROPOSALS', DEFAULT_MAX_PROPOSALS_PER_SCOPE);
}

export function resolveTickBudgetMs(): number {
  return readPositiveIntEnv('MEMORY_MAINTENANCE_TICK_BUDGET_MS', DEFAULT_TICK_BUDGET_MS);
}

interface MemoryScopeRow {
  scope_type: string;
  scope_id: string;
}

interface MemoryUserIdRow {
  user_id: string;
}

const VALID_SCOPE_TYPES = new Set(['user', 'workspace', 'team', 'channel_chat']);

function parseScope(scopeType: string, scopeId: string): MemoryScope | null {
  if (!VALID_SCOPE_TYPES.has(scopeType) || scopeId.length === 0) {
    return null;
  }
  return { type: scopeType as MemoryScope['type'], id: scopeId };
}

// ── 周期键（UTC 日期）──────────────────────────────────────────────────
function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/** UTC 日键 `YYYY-MM-DD`。 */
export function utcDayKey(now: Date): string {
  return `${now.getUTCFullYear()}-${pad2(now.getUTCMonth() + 1)}-${pad2(now.getUTCDate())}`;
}

/** UTC 周键 `YYYY-Www`（ISO 周，周一为起点）。 */
export function utcWeekKey(now: Date): string {
  const target = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  // ISO：周四决定所属年份。把 target 移到本周四。
  const dayOfWeek = target.getUTCDay() === 0 ? 7 : target.getUTCDay();
  target.setUTCDate(target.getUTCDate() + 4 - dayOfWeek);
  const isoYear = target.getUTCFullYear();
  const yearStart = new Date(Date.UTC(isoYear, 0, 1));
  const week = Math.ceil(((target.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${isoYear}-W${pad2(week)}`;
}

/** UTC 月键 `YYYY-MM`。 */
export function utcMonthKey(now: Date): string {
  return `${now.getUTCFullYear()}-${pad2(now.getUTCMonth() + 1)}`;
}

/** 当期起点（UTC）：日 = 当天 00:00、周 = 本周一 00:00、月 = 当月 1 日 00:00。 */
function periodStart(kind: MemoryJobKind, now: Date): Date {
  if (kind === 'daily_patrol') {
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  }
  if (kind === 'monthly_review') {
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  }
  // weekly：回退到本周一。
  const dayOfWeek = now.getUTCDay() === 0 ? 7 : now.getUTCDay();
  const monday = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - (dayOfWeek - 1)),
  );
  return monday;
}

function periodKeyFor(kind: MemoryJobKind, now: Date): string {
  if (kind === 'daily_patrol') {
    return utcDayKey(now);
  }
  if (kind === 'weekly_semantic') {
    return utcWeekKey(now);
  }
  return utcMonthKey(now);
}

/**
 * 规划当期整理任务。
 *
 * 用户列表从 `memories` 表 distinct `user_id` 取（**不**遍历 users 表）：没有正式
 * 记忆的用户不产生任务。去重靠 `enqueueMemoryJob` 的 `(kind, scope_key, period_key)`
 * 唯一索引，同日重复调用是 no-op。返回本轮真正入队的 job 数（重复入队不算）。
 */
export function planMemoryMaintenanceJobs(input: {
  now: Date;
  userIds: readonly string[];
}): number {
  const userIds = input.userIds.length > 0 ? input.userIds : listMemoryUserIds();
  let enqueued = 0;
  for (const userId of userIds) {
    const scopes = listScopesWithMemories(userId);
    for (const scope of scopes) {
      for (const kind of ['daily_patrol', 'weekly_semantic', 'monthly_review'] as const) {
        enqueued += enqueueIfAbsent({
          userId,
          kind,
          scope,
          periodKey: periodKeyFor(kind, input.now),
          dueAt: periodStart(kind, input.now).toISOString(),
          now: input.now,
        });
      }
    }
  }
  return enqueued;
}

/** 入队并回执「是否真的新增了行」——重复入队（唯一索引冲突）返回 0。 */
function enqueueIfAbsent(input: {
  userId: string;
  kind: MemoryJobKind;
  scope: MemoryScope;
  periodKey: string;
  dueAt: string;
  now: Date;
}): number {
  const scopeKey = memoryScopeKey(input.scope);
  const before = countJobsForPeriod(input.userId, input.kind, scopeKey, input.periodKey);
  enqueueMemoryJob(input);
  const after = countJobsForPeriod(input.userId, input.kind, scopeKey, input.periodKey);
  return after > before ? 1 : 0;
}

function countJobsForPeriod(
  userId: string,
  kind: MemoryJobKind,
  scopeKey: string,
  periodKey: string,
): number {
  const row = sqliteAll<{ n: number }>(
    'SELECT COUNT(*) AS n FROM memory_jobs WHERE user_id = ? AND kind = ? AND scope_key = ? AND period_key = ?',
    [userId, kind, scopeKey, periodKey],
  );
  return row[0]?.n ?? 0;
}

/** distinct `user_id`（只统计有正式记忆的用户）。 */
function listMemoryUserIds(): string[] {
  const rows = sqliteAll<MemoryUserIdRow>('SELECT DISTINCT user_id FROM memories');
  return rows.map((row) => row.user_id);
}

/** 某用户存在正式记忆的作用域列表（distinct）。 */
function listScopesWithMemories(userId: string): MemoryScope[] {
  const rows = sqliteAll<MemoryScopeRow>(
    `SELECT DISTINCT scope_type, scope_id FROM memories
      WHERE user_id = ? AND scope_type IS NOT NULL AND scope_id IS NOT NULL`,
    [userId],
  );
  const scopes: MemoryScope[] = [];
  for (const row of rows) {
    const scope = parseScope(row.scope_type, row.scope_id);
    if (scope) {
      scopes.push(scope);
    }
  }
  return scopes;
}

// ── 摘要构造 ───────────────────────────────────────────────────────────
function emptySummary(kind: MemoryJobKind, scope: MemoryScope): MemoryMaintenanceSummary {
  return {
    kind,
    scope,
    checked: 0,
    proposalsCreated: 0,
    expiredProposals: 0,
    autoApplied: 0,
    duplicates: 0,
    conflicts: 0,
    transient: 0,
    notes: [],
  };
}

// ── 提议生成（截断受单 scope 上限约束）─────────────────────────────────
interface ProposalBudget {
  remaining: number;
  truncated: boolean;
}

function payloadFromEntry(entry: MemoryEntry): MemoryProposalPayload {
  return {
    type: entry.type,
    key: entry.key,
    value: entry.value,
    priority: entry.priority,
    confidence: entry.confidence,
    roleLayers: entry.roleLayers,
    workspaceRoot: entry.workspaceRoot,
    teamWorkspaceId: entry.teamWorkspaceId,
  };
}

/** 一次 `proposeWithinBudget` 的结果：是否真的新增，以及新增行的 id / 动作。 */
interface ProposalCreation {
  created: boolean;
  /** 仅当 `created` 为真且能回读该行时存在；自动应用需要它作幂等键。 */
  proposalId: string | null;
  action: MemoryProposalAction;
}

/** 生成一条提议并回执结果（超预算即截断、不抛错）；只有 `created` 才算新增。 */
function proposeWithinBudget(
  budget: ProposalBudget,
  input: Parameters<typeof createMemoryProposal>[0],
): ProposalCreation {
  const action = input.action;
  if (budget.remaining <= 0) {
    budget.truncated = true;
    return { created: false, proposalId: null, action };
  }
  const result = createMemoryProposal(input);
  budget.remaining -= 1;
  if (result.outcome === 'created') {
    return { created: true, proposalId: result.proposal?.id ?? null, action };
  }
  // 未真正新增：把预算还回去，避免因重复项提前截断后续真实提议。
  budget.remaining += 1;
  return { created: false, proposalId: null, action };
}

// ── 低风险整理自动应用 ─────────────────────────────────────────────────
/**
 * 允许「免确认直接生效」的整理动作**白名单**。
 *
 * 只有维护任务自己产出的两类动作入选，它们的共同点是**不引入新内容**且**可回滚**：
 *   - `merge`：完全重复的条目把后来者标为 `superseded`，原文与来源都保留；
 *   - `archive`：疑似临时 / 过期条目归档（`enabled = false` + `lifecycle = 'archived'`），
 *     不删行、可回滚。
 *
 * 刻意写成白名单而不是「排除 update」的黑名单：将来新增动作（例如 `delete`）默认落在
 * 白名单之外，不会被静默地自动执行。冲突裁决（`update`）、新增（`create`）、规则（`rule`）
 * 与恢复（`restore`）永远需要用户确认。
 */
export const AUTO_APPLICABLE_MAINTENANCE_ACTIONS: ReadonlySet<MemoryProposalAction> =
  new Set<MemoryProposalAction>(['merge', 'archive']);

/** 自动应用的执行者标识，写进 `memory_proposals.decided_by` 与 revision 的 `actor_id`。 */
const AUTO_APPLY_DECIDED_BY = 'system:auto-apply';

/**
 * 自动应用的决策备注，与用户手写的备注区分开。
 *
 * 注意它只是**备注**：`merge` 的 `decision_note` 会被提交器写成合并说明（「重复条目已被 X 替代」，
 * 它信息量更大），因此「这条是系统自动应用的」唯一权威标记是 `decided_by = 'system:auto-apply'`，
 * 界面与审计都应以它为准，不要按备注文案判定。
 */
const AUTO_APPLY_NOTE = '低风险整理自动应用';

/**
 * 一次整理运行内的自动应用策略。
 *
 * 设置**每次运行只读一次**（按 scope / job），不按提议逐条查库——否则一个 50 条提议的
 * 日巡检会多出 50 次 `user_settings` 查询。
 */
interface SafeApplyPolicy {
  userId: string;
  enabled: boolean;
  now: Date;
}

/**
 * 读一次设置得出本轮策略。
 *
 * 要求 `settings.enabled === true`：整体记忆系统关掉时连整理任务都不该改动正式记忆
 * （与 `runMemorySemanticAnalysis` 的判定保持同口径）。
 */
function resolveSafeApplyPolicy(userId: string, now: Date): SafeApplyPolicy {
  const settings = readMemorySettings(userId);
  return {
    userId,
    enabled: settings.enabled === true && settings.autoApplySafeMaintenance === true,
    now,
  };
}

/**
 * 尝试立即提交一条刚创建的低风险提议；返回是否真的生效。
 *
 * **失败绝不上抛**：整理任务的价值在于「能跑完并留下报告」，一条提议应用失败只应让它留在
 * `pending` 等用户手动确认，因此两种失败都记 warn 并返回 `false`：
 *   1. `commitMemoryProposal` 返回 `ok: false`（版本冲突 / 目标已变 / 安全扫描不过等）；
 *   2. 它在事务内抛错（写 revision 失败等），事务已回滚。
 *
 * 注意：`commitMemoryProposal` 自带事务，本函数**不得**在已有事务内调用——嵌套时
 * `sqliteTransaction` 会退化为直通，抛错就没有回滚点，会把整个 job 一起废掉。
 * 目前唯一调用链是 `dispatchJob` → 三个 summary 构造函数，均在事务之外。
 */
function tryAutoApplySafeProposal(policy: SafeApplyPolicy, creation: ProposalCreation): boolean {
  if (!policy.enabled || creation.proposalId === null) {
    return false;
  }
  if (!AUTO_APPLICABLE_MAINTENANCE_ACTIONS.has(creation.action)) {
    return false;
  }
  try {
    const result = commitMemoryProposal({
      userId: policy.userId,
      proposalId: creation.proposalId,
      decidedBy: AUTO_APPLY_DECIDED_BY,
      actorKind: 'maintenance',
      note: AUTO_APPLY_NOTE,
      now: policy.now,
    });
    if (!result.ok) {
      logGatewayWarn('[memory-maintenance] 低风险提议自动应用未生效，已保留为待确认', {
        proposalId: creation.proposalId,
        action: creation.action,
        error: result.error ?? '未知原因',
      });
      return false;
    }
    return true;
  } catch (error) {
    logGatewayWarn('[memory-maintenance] 低风险提议自动应用异常，已保留为待确认', {
      proposalId: creation.proposalId,
      action: creation.action,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/**
 * 记账一条刚创建的提议：`proposalsCreated` 与 `autoApplied` **同时**计数。
 *
 * 两个计数语义不同、不可互相替代：报告要同时说明「产出多少条建议」与「其中多少条没
 * 打扰用户」。自动应用失败或动作不在白名单时只记 `proposalsCreated`（提议仍在库中，
 * 等用户确认）。
 */
function recordCreatedProposal(
  summary: MemoryMaintenanceSummary,
  policy: SafeApplyPolicy,
  creation: ProposalCreation,
): void {
  if (!creation.created) {
    return;
  }
  summary.proposalsCreated += 1;
  if (tryAutoApplySafeProposal(policy, creation)) {
    summary.autoApplied += 1;
  }
}

/**
 * 日巡检摘要（确定性）：① 清过期提议；② 完全重复 → merge 提议（**只提议**）；
 * ③ 疑似临时信息 → archive 提议；④ 结构异常（空 value / 超长 key）只入 notes。
 */
export function buildDailyPatrolSummary(
  userId: string,
  scope: MemoryScope,
  now: Date,
): MemoryMaintenanceSummary {
  const summary = emptySummary('daily_patrol', scope);
  summary.expiredProposals = expireStaleMemoryProposals(now);
  // 设置每次运行只读一次，不按提议逐条查库。
  const policy = resolveSafeApplyPolicy(userId, now);

  const entries = listActiveMemoriesForScope(userId, scope);
  summary.checked = entries.length;

  const budget: ProposalBudget = { remaining: resolveMaxProposalsPerScope(), truncated: false };

  for (const group of detectExactDuplicateGroups(entries)) {
    summary.duplicates += group.entries.length - 1;
    const keeper = group.entries[0];
    if (!keeper) continue;
    // 保留第一条（列表序稳定），对其余生成合并提议。
    for (let i = 1; i < group.entries.length; i += 1) {
      const entry = group.entries[i];
      if (entry === undefined) {
        continue;
      }
      const created = proposeWithinBudget(budget, {
        userId,
        action: 'merge',
        scope,
        payload: {
          ...payloadFromEntry(entry),
          mergeIntoId: keeper.id,
          dependencies: [keeper, entry].map((item) => ({
            memoryId: item.id,
            revision: item.revision,
          })),
        },
        origin: 'maintenance',
        targetMemoryId: entry.id,
        expectedRevision: entry.revision,
        reason: `保留 ${keeper.key}（${keeper.id}），将本重复条目标记为已替代；双方来源与历史保留`,
        now,
      });
      recordCreatedProposal(summary, policy, created);
    }
  }

  for (const entry of detectTransientEntries(entries)) {
    summary.transient += 1;
    const created = proposeWithinBudget(budget, {
      userId,
      action: 'archive',
      scope,
      payload: payloadFromEntry(entry),
      origin: 'maintenance',
      targetMemoryId: entry.id,
      expectedRevision: entry.revision,
      reason: '疑似一次性/临时信息',
      now,
    });
    recordCreatedProposal(summary, policy, created);
  }

  const structural = collectStructuralAnomalies(entries);
  if (structural.length > 0) {
    summary.notes.push(...structural);
  }
  if (budget.truncated) {
    summary.notes.push(`提议数达单轮上限（${resolveMaxProposalsPerScope()}），已截断`);
  }
  return summary;
}

/** 结构异常：空 value / 超长 key。只记 note，不生成提议（避免噪音）。 */
function collectStructuralAnomalies(entries: readonly MemoryEntry[]): string[] {
  const notes: string[] = [];
  let emptyValue = 0;
  let longKey = 0;
  for (const entry of entries) {
    if (entry.value.trim().length === 0) {
      emptyValue += 1;
    }
    if (entry.key.length > MAX_KEY_LENGTH) {
      longKey += 1;
    }
  }
  if (emptyValue > 0) {
    notes.push(`${emptyValue} 条记忆 value 为空，需人工检查`);
  }
  if (longKey > 0) {
    notes.push(`${longKey} 条记忆 key 超长（> ${MAX_KEY_LENGTH}），需人工检查`);
  }
  return notes;
}

/**
 * 周增量摘要。**无变化直接跳过**（不产生提议、不写报告）。有变化时对该 scope 内
 * 全部 active 条目跑 `detectValueConflicts`，每组生成 `update` 提议并带上两边完整
 * 内容供用户裁决——**绝不**按 `updatedAt` / `confidence` 自动覆盖。
 */
export function buildIncrementalSummary(
  userId: string,
  scope: MemoryScope,
  sinceChangeSeq: number,
  now: Date,
): { summary: MemoryMaintenanceSummary; watermark: number } {
  const summary = emptySummary('weekly_semantic', scope);
  const changed = sqliteAll<{ change_seq: number }>(
    `SELECT change_seq FROM memories WHERE user_id = ? AND scope_type = ? AND scope_id = ?
      AND change_seq > ? ORDER BY change_seq ASC LIMIT 1000`,
    [userId, scope.type, scope.id, sinceChangeSeq],
  );
  const maxChangeSeq = changed.reduce(
    (max, entry) => Math.max(max, entry.change_seq),
    sinceChangeSeq,
  );

  if (changed.length === 0) {
    // 无变化：watermark 不变，summary.checked 保持 0，调用方据此跳过。
    return { summary, watermark: sinceChangeSeq };
  }

  const entries = listActiveMemoriesForScope(userId, scope);
  summary.checked = entries.length;

  // 周增量只产出 `update`（冲突）提议——冲突永不自作主张，白名单天然把它挡在门外；
  // 这里仍统一走 `recordCreatedProposal`，让「能否自动应用」只有白名单一个裁决处。
  const policy = resolveSafeApplyPolicy(userId, now);

  const budget: ProposalBudget = { remaining: resolveMaxProposalsPerScope(), truncated: false };
  const groups = detectValueConflicts(entries);
  for (const group of groups) {
    summary.conflicts += 1;
    const distinctValues = Array.from(new Set(group.entries.map((entry) => entry.value)));
    const contentDigest = group.entries
      .map((entry) => `【${entry.key}】=${entry.value}`)
      .join(' ／ ');
    // 目标取列表第一条；不改写任何值，只把两条完整内容写进 payload/reason。
    const target = group.entries[0];
    if (target === undefined) {
      continue;
    }
    const created = proposeWithinBudget(budget, {
      userId,
      action: 'update',
      scope,
      payload: {
        ...payloadFromEntry(target),
        value: distinctValues[0] ?? target.value,
        dependencies: group.entries.map((item) => ({ memoryId: item.id, revision: item.revision })),
      },
      origin: 'maintenance',
      targetMemoryId: target.id,
      expectedRevision: target.revision,
      reason: `同键存在不同取值，可能是新旧冲突，请裁决：${contentDigest}`,
      now,
    });
    recordCreatedProposal(summary, policy, created);
  }

  const structural = collectStructuralAnomalies(entries);
  if (structural.length > 0) {
    summary.notes.push(...structural);
  }
  if (budget.truncated) {
    summary.notes.push(`提议数达单轮上限（${resolveMaxProposalsPerScope()}），已截断`);
  }
  return { summary, watermark: maxChangeSeq };
}

/**
 * 月复核摘要：分页有界扫该 scope 全部 active 条目（每批 200，至多 10 批），只做三类
 * 识别并汇总成报告；提议总数不超过上限（超出截断并记 note）。
 */
export function buildMonthlyReviewSummary(
  userId: string,
  scope: MemoryScope,
  now: Date,
): MemoryMaintenanceSummary {
  const summary = emptySummary('monthly_review', scope);
  const policy = resolveSafeApplyPolicy(userId, now);
  const budget: ProposalBudget = { remaining: resolveMaxProposalsPerScope(), truncated: false };

  const collected: MemoryEntry[] = [];
  let offset = 0;
  let pages = 0;
  let pageIncomplete = false;
  for (; pages < MONTHLY_MAX_PAGES; pages += 1) {
    const page = listActiveMemoriesForScopePaged(userId, scope, MONTHLY_PAGE_SIZE, offset);
    collected.push(...page);
    if (page.length < MONTHLY_PAGE_SIZE) {
      pageIncomplete = false;
      break;
    }
    offset += MONTHLY_PAGE_SIZE;
    pageIncomplete = true;
  }

  summary.checked = collected.length;

  for (const group of detectExactDuplicateGroups(collected)) {
    summary.duplicates += group.entries.length - 1;
  }
  summary.conflicts = detectValueConflicts(collected).length;
  const transient = detectTransientEntries(collected);
  summary.transient = transient.length;

  // 月复核只产出「重复合并」与「临时归档」两类低风险提醒，冲突交由周增量处理。
  for (const group of detectExactDuplicateGroups(collected)) {
    const keeper = group.entries[0];
    if (!keeper) continue;
    for (let i = 1; i < group.entries.length; i += 1) {
      const entry = group.entries[i];
      if (entry === undefined) {
        continue;
      }
      const created = proposeWithinBudget(budget, {
        userId,
        action: 'merge',
        scope,
        payload: {
          ...payloadFromEntry(entry),
          mergeIntoId: keeper.id,
          dependencies: [keeper, entry].map((item) => ({
            memoryId: item.id,
            revision: item.revision,
          })),
        },
        origin: 'maintenance',
        targetMemoryId: entry.id,
        expectedRevision: entry.revision,
        reason: `月度复核：保留 ${keeper.key}（${keeper.id}），将本重复条目标记为已替代`,
        now,
      });
      recordCreatedProposal(summary, policy, created);
    }
  }
  for (const entry of transient) {
    const created = proposeWithinBudget(budget, {
      userId,
      action: 'archive',
      scope,
      payload: payloadFromEntry(entry),
      origin: 'maintenance',
      targetMemoryId: entry.id,
      expectedRevision: entry.revision,
      reason: '月度复核：疑似一次性/临时信息',
      now,
    });
    recordCreatedProposal(summary, policy, created);
  }

  const structural = collectStructuralAnomalies(collected);
  if (structural.length > 0) {
    summary.notes.push(...structural);
  }
  if (pageIncomplete) {
    summary.notes.push('分片未完成，下轮继续');
  }
  if (budget.truncated) {
    summary.notes.push(`提议数达单轮上限（${resolveMaxProposalsPerScope()}），已截断`);
  }
  return summary;
}

/** 分页取某 scope 的 active 条目：先 LIMIT/OFFSET 拿当页 id，再经 point query 映射。 */
function listActiveMemoriesForScopePaged(
  userId: string,
  scope: MemoryScope,
  limit: number,
  offset: number,
): MemoryEntry[] {
  const rows = sqliteAll<{ id: string }>(
    `SELECT id FROM memories
      WHERE user_id = ? AND scope_type = ? AND scope_id = ? AND enabled = 1 AND lifecycle = 'active'
      ORDER BY priority DESC, confidence DESC, key ASC, id ASC
      LIMIT ? OFFSET ?`,
    [userId, scope.type, scope.id, limit, offset],
  );
  const entries: MemoryEntry[] = [];
  for (const row of rows) {
    const entry = getMemoryById(userId, row.id);
    if (entry) {
      entries.push(entry);
    }
  }
  return entries;
}

export interface MemoryMaintenanceRunInput {
  now?: Date;
  owner: string;
  maxJobs?: number;
}

export interface MemoryMaintenanceRunResult {
  claimed: number;
  completed: number;
  failed: number;
  summaries: MemoryMaintenanceSummary[];
}

/**
 * 跑一轮整理 tick。
 *
 * 流程：回收过期租约 → 循环领取到期 job → 按 kind 分派 → 处理中续租 → 成功
 * `completeMemoryJob` + 写状态 + 落报告；异常 `failMemoryJob` 并记 warn。
 * 纪律：任何单个 job 的异常都不得中断整个 tick；每 job 之间检查总预算并优雅停止；
 * 无变化的周增量不写报告、不推水位。
 */
export async function runMemoryMaintenanceTick(
  input: MemoryMaintenanceRunInput,
): Promise<MemoryMaintenanceRunResult> {
  const now = input.now ?? new Date();
  const maxJobs = input.maxJobs ?? resolveMaxJobsPerTick();
  const budgetMs = resolveTickBudgetMs();
  // 用墙钟测「本轮已耗时」，而不是 `now` 业务时间：`now` 可注入、与真实耗时不同轴。
  // 首个 job 前不检查（保证至少跑一个），之后每 job 之间检查一次。
  const startedAt = Date.now();

  recoverExpiredMemoryJobLeases(now);

  const result: MemoryMaintenanceRunResult = { claimed: 0, completed: 0, failed: 0, summaries: [] };

  for (let i = 0; i < maxJobs; i += 1) {
    if (i > 0 && Date.now() - startedAt >= budgetMs) {
      logGatewayWarn('[memory-maintenance] 单轮预算耗尽，优雅停止', { processed: i });
      break;
    }

    const lease = claimDueMemoryJob({ owner: input.owner, now });
    if (lease === null) {
      break;
    }
    result.claimed += 1;
    await processLeasedJob(lease, now, result);
  }

  return result;
}

async function processLeasedJob(
  lease: MemoryJobLease,
  now: Date,
  result: MemoryMaintenanceRunResult,
): Promise<void> {
  try {
    // 处理中续租，避免长任务在默认 5 分钟租约内被判过期。
    renewMemoryJobLease(lease, now);

    const outcome = dispatchJob(lease, now);
    if (lease.kind !== 'daily_patrol') {
      const { runMemorySemanticAnalysis } = await import('./memory-semantic-maintenance.js');
      try {
        const semantic = await runMemorySemanticAnalysis({
          userId: lease.userId,
          scope: lease.scope,
          now,
        });
        if (!semantic.skipped) {
          outcome.skip = false;
          outcome.summary ??= emptySummary(lease.kind, lease.scope);
          // 模型给出的建议**永不自动应用**（即使动作是 `archive`）：语义整理是「可能错」
          // 的判断，不属于「确定性低风险」，必须逐条由用户确认。故只计数、不进
          // `tryAutoApplySafeProposal`。
          outcome.summary.proposalsCreated += semantic.proposed;
          outcome.summary.notes.push(semantic.note);
        }
      } catch {
        logGatewayWarn('[memory-maintenance] 语义分析失败；确定性检查结果保留，下一周期重试');
      }
    }
    if (outcome.skip) {
      // 无变化：不写报告，但任务本身算成功完成。
      completeMemoryJob(lease, now);
      result.completed += 1;
      return;
    }

    sqliteTransaction(() => {
      if (!completeMemoryJob(lease, now)) throw new Error('整理任务租约已失效');
      if (outcome.summary) {
        createMemoryMaintenanceReport({
          userId: lease.userId,
          jobId: lease.jobId,
          scope: lease.scope,
          summary: outcome.summary,
          watermark: outcome.watermark ?? 0,
          now,
        });
      }
      if (lease.kind === 'weekly_semantic' && outcome.watermark !== undefined) {
        sqliteRun(
          `INSERT INTO memory_scope_watermarks(user_id, scope_key, change_watermark)
          VALUES (?, ?, ?) ON CONFLICT(user_id, scope_key)
          DO UPDATE SET change_watermark = MAX(change_watermark, excluded.change_watermark)`,
          [lease.userId, memoryScopeKey(lease.scope), outcome.watermark],
        );
        writeMemoryMaintenanceState(
          lease.userId,
          { lastSemanticAt: now.toISOString(), changeWatermark: outcome.watermark },
          now,
        );
      }
    });
    if (outcome.summary) result.summaries.push(outcome.summary);
    result.completed += 1;
  } catch (error) {
    result.failed += 1;
    const message = error instanceof Error ? error.message : String(error);
    logGatewayWarn(`[memory-maintenance] job 处理失败：${message}`, {
      jobId: lease.jobId,
      kind: lease.kind,
      scope: memoryScopeKey(lease.scope),
    });
    failMemoryJob(lease, message, now);
  }
}

interface JobOutcome {
  skip: boolean;
  summary?: MemoryMaintenanceSummary;
  watermark?: number;
}

function dispatchJob(lease: MemoryJobLease, now: Date): JobOutcome {
  switch (lease.kind) {
    case 'daily_patrol': {
      const summary = buildDailyPatrolSummary(lease.userId, lease.scope, now);
      writeMemoryMaintenanceState(lease.userId, { lastPatrolAt: now.toISOString() }, now);
      return {
        skip: false,
        summary,
        watermark: readMemoryMaintenanceState(lease.userId).changeWatermark,
      };
    }
    case 'weekly_semantic': {
      const state = sqliteGet<{ change_watermark: number }>(
        'SELECT change_watermark FROM memory_scope_watermarks WHERE user_id = ? AND scope_key = ?',
        [lease.userId, memoryScopeKey(lease.scope)],
      );
      const { summary, watermark } = buildIncrementalSummary(
        lease.userId,
        lease.scope,
        state?.change_watermark ?? 0,
        now,
      );
      if (summary.checked === 0) {
        // 无变化：不产生提议、不写报告、不动水位。
        return { skip: true };
      }
      return { skip: false, summary, watermark };
    }
    case 'monthly_review': {
      const summary = buildMonthlyReviewSummary(lease.userId, lease.scope, now);
      writeMemoryMaintenanceState(lease.userId, { lastReviewAt: now.toISOString() }, now);
      return {
        skip: false,
        summary,
        watermark: readMemoryMaintenanceState(lease.userId).changeWatermark,
      };
    }
    default: {
      // 未知 kind：不该出现（DB 约束 + 类型），保守跳过而不是抛错拖垮 tick。
      logGatewayWarn('[memory-maintenance] 未知 job kind，已跳过', { kind: lease.kind });
      return { skip: true };
    }
  }
}

/** 供测试与调度器复用的 owner id 工厂（每次调用唯一）。 */
export { createMemoryJobOwnerId };
