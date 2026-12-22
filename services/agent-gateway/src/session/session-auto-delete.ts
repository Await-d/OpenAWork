/**
 * 会话自动清理：删除「超过 N 天未活跃」的会话，并连带回收它们的日志与磁盘残留。
 *
 * 与 `session-retention-janitor.ts` 的分工必须分清：
 *
 *   - retention-janitor 只**收缩过程日志**（`session_run_events` / `session_entry`
 *     的旧 scope），会话本体一个字都不动 —— 它治理的是「单个会话内部的膨胀」。
 *   - 本模块删的是**整个会话**（含消息、日志、附件、任务图），治理的是「没人再看的
 *     会话一直占着空间」。
 *
 * ## 清理范围
 *
 * 数据库侧全部走既有外键级联（`message_v2` / `part_v2` / `session_messages` /
 * `session_run_events` / `session_entry` / `session_file_diffs` / 通知 / 审批记录 …），
 * 加上 `deleteSessionTree` 显式补的两张无外键表（`event_log` / `event_sequences`）
 * 与渠道作用域记忆。磁盘侧交给 `session-deletion-cleanup` 队列：工具输出 spill
 * （`tool-outputs/<sessionId>/`）、磁盘型产物（附件 / 截图）、文件备份副本、任务图。
 *
 * **绝不触碰工作区文件**：本模块只调 `deleteSessionTree`，它不执行任何文件回滚
 * （`workspace_review_revert` 是唯一会写工作区的路径，与本模块无关）。工作区里
 * 的代码改动与未提交文件保持原样，删除的只是「OpenAWork 自己记录的会话数据」。
 *
 * ## 五条硬护栏（任何一条缺失都会变成数据事故）
 *
 * 1. **只删静止的会话**：`state_status = 'idle'`，且没有新鲜运行线程、没有待处理
 *    的权限 / 提问。正在跑、等审批、等回答的会话一律不碰。
 * 2. **整树判定，不做局部删除**：会话树（父 + 子代理 / team 成员）是一个整体。
 *    树内任何一个节点仍活跃、或仍未到期，整棵树本轮跳过 —— 否则会留下悬空的
 *    `parentSessionId` 引用，前端点开子会话直接 404。
 * 3. **只从「父已不存在」的会话开始**：候选根要么本来就是根，要么是父会话已被删
 *    的孤儿；有活父会话的一律不作为候选（它们的生命周期跟着父会话走）。
 * 4. **三道上限**：单轮最多删 N 棵树 / M 个会话节点 / 扫描 K 个候选根。
 *    首次在积压库上跑时本模块会连续多轮才收敛，这是**有意设计** —— 一次删几十万行
 *    会把事件循环钉死。**扫描上限不可省**：真实库上的候选根大多会被树级判定跳过，
 *    只限「删」不限「扫」时一轮会把整个候选集翻完（几十万条旧会话就是几分钟长跑）。
 * 5. **默认关闭**：未显式配置 `OPENAWORK_SESSION_AUTO_DELETE_IDLE_DAYS` 时本模块
 *    完全不动手。删除用户数据的能力不该靠「默认值猜对了」来保证安全。
 *
 * ## 置顶（固定）豁免
 *
 * 用户在会话列表里置顶（固定）的会话不会进入清理候选：置顶列表就是服务端显示
 * 偏好里的 `pinnedSessions`（与前端置顶同一份数据）。树内任一节点被置顶，整棵树
 * 跳过 —— 与「整树判定」护栏一致，不能只留一个没有父会话的子会话。
 * 置顶记录缺失 / 损坏 / 字段不是数组时按「没有置顶」处理，不影响清理也不误豁免。
 *
 * ## 可先用 dry-run 验证
 *
 * `OPENAWORK_SESSION_AUTO_DELETE_DRY_RUN=1` 下只统计并打印将被删除的根会话，
 * 不写任何数据。建议先跑一轮确认数量与名单，再去掉该变量。
 */

import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { sqliteAll, sqliteGet } from '../infra/db.js';
import { logGatewayInfo, logGatewayWarn } from '../infra/gateway-logger.js';
import { isSqliteMalformedError } from '../infra/sqlite-error-utils.js';
import { buildSqlitePlaceholders, chunkSqliteBindValues } from '../infra/sqlite-batch.js';
import {
  acquireSessionDeletionCleanupWorker,
  scheduleSessionDeletionCleanup,
  type SessionDeletionCleanupWorkerHandle,
} from './session-deletion-cleanup.js';
import { loadSessionDeletionTree } from './session-deletion-tree.js';
import { SESSION_RUNTIME_THREAD_STALE_AFTER_MS } from './session-runtime-thread-store.js';
import { deleteSessionTree } from './session-tree-delete.js';
import { resolveTaskGraphProjectRootForDelete } from './session-delete-preparation.js';
import {
  loadUserDisplayPreferences,
  USER_DISPLAY_PREFERENCES_KEY,
} from '../user/user-display-preferences.js';
import {
  buildDefaultSessionAutoDeleteConfig,
  isSessionAutoDeleteHardDisabled,
  resolveSessionAutoDeleteConfigWithSource,
  SESSION_AUTO_DELETE_BOUNDS,
  type SessionAutoDeleteConfig,
} from './session-auto-delete-store.js';

export type { SessionAutoDeleteConfig };

/** dry-run 时日志里最多列出的根会话 id。 */
const DRY_RUN_PREVIEW_LIMIT = 20;

type SkipReason =
  | 'treeNotExpired'
  | 'treeNotIdle'
  | 'treePendingInteraction'
  | 'treeRuntimeThread'
  | 'treePinned'
  | 'treeVanished';

export interface SessionAutoDeleteSweepResult {
  /** 是否处于 dry-run。 */
  dryRun: boolean;
  /** 本次实际检查的候选根数量。 */
  scannedRoots: number;
  /**
   * 删除的会话树数量。**dry-run 下同样计数**，此时语义是「将会删除」——
   * 统计与真实删除共用同一套判定，不计数就等于 dry-run 什么都不告诉你。
   */
  deletedRoots: number;
  /** 删除的会话节点数量（树内所有节点累计；dry-run 下为「将会删除」）。 */
  deletedSessions: number;
  /** 按原因统计的跳过次数。 */
  skipped: Record<SkipReason, number>;
  /** 因达到单轮上限提前收尾（= 还有剩余待下轮处理）。 */
  exhausted: boolean;
  /** dry-run 时将被删除的根会话预览。 */
  previewSessionIds: string[];
}

/** 会话树校验所需的最小投影。 */
interface SessionTreeRow {
  id: string;
  state_status: string;
  updated_at: string;
}

/** 候选根投影。 */
interface SessionCandidateRoot {
  id: string;
  updated_at: string;
  user_id: string;
}

let disabledForTesting = false;
let intervalOverrideForTesting: ReturnType<typeof setInterval> | null = null;
let teamParentColumnCache: boolean | null = null;
/**
 * janitor 自己持有的清理 worker 所有权。
 *
 * sweep 只调 `scheduleSessionDeletionCleanup()`（没 owner 时是空操作），所以只要 janitor
 * 活着就必须持一份，否则「删完会话、磁盘残留没人收」。进程退出不释放也没关系：
 * 定时器都 `unref()`，进程结束后 worker 随进程一起消失。
 */
let cleanupWorkerOwner: SessionDeletionCleanupWorkerHandle | null = null;

function isAutoDeleteDisabled(): boolean {
  return disabledForTesting || isSessionAutoDeleteHardDisabled();
}

/**
 * 解析生效配置；`null` 表示「未启用」。
 *
 * 实现在 `session-auto-delete-store.ts`（**DB 优先、env 兜底**）。这里保留同名薄包装，
 * 是为了让 janitor / sweep / 既有测试都不必关心配置到底从哪来。
 */
export function resolveSessionAutoDeleteConfig(): SessionAutoDeleteConfig | null {
  return resolveSessionAutoDeleteConfigWithSource().config;
}

/** 旧库可能没有 `team_parent_session_id` 列（见 `db.ts` 的 ensureColumn）。 */
function hasTeamParentColumn(): boolean {
  if (teamParentColumnCache === null) {
    const rows = sqliteAll<{ name: string }>('PRAGMA table_info(sessions)');
    teamParentColumnCache = rows.some((row) => row.name === 'team_parent_session_id');
  }
  return teamParentColumnCache;
}

/**
 * 解析「超过 idleDays 天未活跃」的截止时刻，格式与 `sessions.updated_at` 一致。
 *
 * 两边都是 SQLite 的 `YYYY-MM-DD HH:MM:SS`（UTC）文本，因此内存里直接字符串比较
 * 与 SQL 的 `datetime()` 比较等价；不要在 JS 侧用 `new Date()` 解析（见 AGENTS.md
 * 的「时间与时区」约定）。
 */
function resolveIdleCutoff(idleDays: number): string {
  const row = sqliteGet<{ cutoff: string }>("SELECT datetime('now', ?) AS cutoff", [
    `-${idleDays} days`,
  ]);
  if (!row) {
    throw new Error('无法解析会话自动清理的截止时间。');
  }
  return row.cutoff;
}

/**
 * 构造「这个会话没有活着的父会话」谓词。
 *
 * 用 `NOT EXISTS (SELECT 1 FROM sessions p WHERE p.id = <parent>)` 而不是
 * `parent IS NULL`：父会话已被删掉的孤儿同样要能被回收，否则它们永远留在库里
 * 占空间（外键不覆盖 `metadata.parentSessionId` 这条软引用）。
 */
function buildNoLiveParentPredicate(hasTeamParent: boolean): string {
  const metadataParent =
    "(CASE WHEN json_valid(s.metadata_json) THEN json_extract(s.metadata_json, '$.parentSessionId') END)";
  const clauses = [`NOT EXISTS (SELECT 1 FROM sessions p WHERE p.id = ${metadataParent})`];
  if (hasTeamParent) {
    clauses.push(
      "NOT EXISTS (SELECT 1 FROM sessions tp WHERE tp.id = s.team_parent_session_id AND s.team_parent_session_id <> '')",
    );
  }
  return clauses.join(' AND ');
}

/**
 * 构造「这个会话没有被用户置顶（固定）」谓词。
 *
 * 置顶列表存在 `user_settings` 的 `user_display_preferences_v1.pinnedSessions` 里，
 * 与 Web 端会话列表的「置顶」是同一份数据。被置顶的会话是用户明确表达「这条要
 * 一直留着」的意图，自动清理必须绕开它（根会话在候选 SQL 直接排除，连扫描都不
 * 发生；子节点由树级判定兜底）。
 *
 * JSON 损坏 / 字段缺失 / 不是数组一律视为「没有置顶」：不能因为一条坏掉的偏好
 * 记录卡住清理，也不能把脏值误当成豁免。
 */
function buildNotPinnedPredicate(): string {
  return `NOT EXISTS (
          SELECT 1 FROM user_settings us
           WHERE us.user_id = s.user_id
             AND us.key = '${USER_DISPLAY_PREFERENCES_KEY}'
             AND CASE
                   WHEN json_valid(us.value) THEN
                     CASE
                       WHEN json_type(us.value) = 'object' THEN
                         CASE
                           WHEN json_type(us.value, '$.pinnedSessions') = 'array' THEN
                             EXISTS (
                               SELECT 1 FROM json_each(us.value, '$.pinnedSessions') pin
                                WHERE pin.value = s.id
                             )
                           ELSE 0
                         END
                       ELSE 0
                     END
                   ELSE 0
                 END
        )`;
}

/**
 * 读取用户的置顶（固定）会话 id 集合。
 *
 * 走 `loadUserDisplayPreferences` 而不是手写 JSON 解析：那条路径带逐字段回收，
 * 与前端看到的数据口径一致。读不到 / 字段损坏时返回空集合（按「没有置顶」处理）。
 */
function loadPinnedSessionIds(userId: string): ReadonlySet<string> {
  const pinned = loadUserDisplayPreferences(userId)?.preferences.pinnedSessions ?? [];
  return new Set(pinned);
}

/**
 * 取一批候选根会话（按 `(updated_at, id)` keyset 翻页）。
 *
 * keyset 而非 OFFSET：处理过程中会删行，OFFSET 会随删除漂移、漏掉会话。
 * `updated_at` 只有秒级精度，同秒多条时必须靠 `id` 做稳定 tiebreaker。
 */
function loadCandidateRoots(input: {
  cutoff: string;
  after: { id: string; updatedAt: string } | null;
  limit: number;
  nowMs: number;
}): SessionCandidateRoot[] {
  const hasTeamParent = hasTeamParentColumn();
  const freshThreadAfterMs = input.nowMs - SESSION_RUNTIME_THREAD_STALE_AFTER_MS;
  const afterClause =
    input.after === null ? '' : 'AND (s.updated_at > ? OR (s.updated_at = ? AND s.id > ?))';
  const afterParams =
    input.after === null ? [] : [input.after.updatedAt, input.after.updatedAt, input.after.id];

  return sqliteAll<SessionCandidateRoot>(
    `SELECT s.id AS id, s.user_id AS user_id, s.updated_at AS updated_at
       FROM sessions s
      WHERE s.state_status = 'idle'
        AND s.updated_at < ?
        AND ${buildNoLiveParentPredicate(hasTeamParent)}
        AND ${buildNotPinnedPredicate()}
        AND NOT EXISTS (
          SELECT 1 FROM session_runtime_threads t
           WHERE t.session_id = s.id AND t.heartbeat_at_ms > ?
        )
        AND NOT EXISTS (
          SELECT 1 FROM permission_requests pr
           WHERE pr.session_id = s.id AND pr.status IN ('pending', 'deciding')
        )
        AND NOT EXISTS (
          SELECT 1 FROM question_requests qr
           WHERE qr.session_id = s.id AND qr.status IN ('pending', 'deciding')
        )
        ${afterClause}
      ORDER BY s.updated_at, s.id
      LIMIT ?`,
    [input.cutoff, freshThreadAfterMs, ...afterParams, input.limit],
  );
}

/** 树内是否存在待处理交互（批量查询，避免逐会话打两枪）。 */
function findTreePendingInteraction(sessionIds: readonly string[]): string | null {
  const queries = [
    "SELECT session_id AS id FROM permission_requests WHERE status IN ('pending', 'deciding') AND session_id IN",
    "SELECT session_id AS id FROM question_requests WHERE status IN ('pending', 'deciding') AND session_id IN",
  ];
  for (const prefix of queries) {
    for (const chunk of chunkSqliteBindValues(sessionIds, 0)) {
      const row = sqliteGet<{ id: string }>(
        `${prefix} (${buildSqlitePlaceholders(chunk.length)}) LIMIT 1`,
        chunk,
      );
      if (row) return row.id;
    }
  }
  return null;
}

/** 树内是否存在新鲜运行线程（批量查询）。 */
function findTreeRuntimeThread(sessionIds: readonly string[], nowMs: number): string | null {
  const freshThreadAfterMs = nowMs - SESSION_RUNTIME_THREAD_STALE_AFTER_MS;
  for (const chunk of chunkSqliteBindValues(sessionIds, 1)) {
    const row = sqliteGet<{ id: string }>(
      `SELECT session_id AS id FROM session_runtime_threads
        WHERE heartbeat_at_ms > ? AND session_id IN (${buildSqlitePlaceholders(chunk.length)})
        LIMIT 1`,
      [freshThreadAfterMs, ...chunk],
    );
    if (row) return row.id;
  }
  return null;
}

function emptySkipCounters(): Record<SkipReason, number> {
  return {
    treeNotExpired: 0,
    treeNotIdle: 0,
    treePendingInteraction: 0,
    treeRuntimeThread: 0,
    treePinned: 0,
    treeVanished: 0,
  };
}

/**
 * 执行一轮自动清理。可安全重复调用（幂等）；返回本轮记账。
 *
 * 失败策略与其它 janitor 一致：单棵树失败只告警并继续，`SQLITE_MALFORMED`（库损坏）
 * 则立刻中止整轮，避免在坏库上反复重试放大问题。
 */
export async function runSessionAutoDeleteSweep(
  override: Partial<SessionAutoDeleteConfig> = {},
): Promise<SessionAutoDeleteSweepResult> {
  const result: SessionAutoDeleteSweepResult = {
    dryRun: false,
    scannedRoots: 0,
    deletedRoots: 0,
    deletedSessions: 0,
    skipped: emptySkipCounters(),
    exhausted: false,
    previewSessionIds: [],
  };

  const config = resolveSessionAutoDeleteConfig();
  if (config === null && override.idleDays === undefined) return result;
  if (isAutoDeleteDisabled()) return result;
  // 未配置但带了 `idleDays`（设置页的「预览」/「立即运行」）时，用安全默认值打底：
  // 没明确说「不要 dry-run」就按 dry-run 走，避免一次误点直接删数据。
  const effective: SessionAutoDeleteConfig = {
    ...(config ?? buildDefaultSessionAutoDeleteConfig()),
    ...override,
  };
  result.dryRun = effective.dryRun;

  const cutoff = resolveIdleCutoff(effective.idleDays);
  const hasTeamParent = hasTeamParentColumn();
  let after: { id: string; updatedAt: string } | null = null;
  // 一轮 sweep 内按用户缓存置顶集合：同一用户的候选根共享一次读取，
  // 但每轮重新读 —— 用户在 sweep 期间取消置顶要能在下一轮立刻生效。
  const pinnedSessionIdsByUser = new Map<string, ReadonlySet<string>>();
  const getPinnedSessionIds = (userId: string): ReadonlySet<string> => {
    let pinned = pinnedSessionIdsByUser.get(userId);
    if (pinned === undefined) {
      pinned = loadPinnedSessionIds(userId);
      pinnedSessionIdsByUser.set(userId, pinned);
    }
    return pinned;
  };

  while (
    result.deletedRoots < effective.maxRootsPerSweep &&
    result.deletedSessions < effective.maxSessionsPerSweep &&
    result.scannedRoots < effective.maxScannedRootsPerSweep
  ) {
    const remainingRoots = effective.maxRootsPerSweep - result.deletedRoots;
    const limit = Math.min(effective.batchSize, remainingRoots);
    const candidates = loadCandidateRoots({
      cutoff,
      after,
      limit,
      nowMs: Date.now(),
    });
    if (candidates.length === 0) {
      // 候选集翻到底：本轮自然收尾，不存在「还有剩余」。
      return result;
    }

    for (const candidate of candidates) {
      if (
        result.deletedRoots >= effective.maxRootsPerSweep ||
        result.deletedSessions >= effective.maxSessionsPerSweep ||
        result.scannedRoots >= effective.maxScannedRootsPerSweep
      ) {
        result.exhausted = true;
        return result;
      }

      result.scannedRoots += 1;
      after = { id: candidate.id, updatedAt: candidate.updated_at };

      // 加载整棵树：父 + 子代理 / team 成员必须作为一个整体判定与删除。
      let tree: SessionTreeRow[];
      try {
        tree = loadSessionDeletionTree<SessionTreeRow>({
          columns: 'id, state_status, updated_at',
          rootSessionId: candidate.id,
          userId: candidate.user_id,
          hasTeamParentColumn: hasTeamParent,
        });
      } catch (error) {
        if (isSqliteMalformedError(error)) {
          logGatewayWarn('[session-auto-delete] sweep aborted on malformed database', {
            error: error instanceof Error ? error.message : String(error),
            rootSessionId: candidate.id,
          });
          return result;
        }
        logGatewayWarn('[session-auto-delete] failed to load session tree', {
          error: error instanceof Error ? error.message : String(error),
          rootSessionId: candidate.id,
        });
        continue;
      }

      if (tree.length === 0) {
        // 扫描与加载之间被手动删除：不算失败。
        result.skipped.treeVanished += 1;
        continue;
      }

      const pinned = getPinnedSessionIds(candidate.user_id);
      if (tree.some((session) => pinned.has(session.id))) {
        result.skipped.treePinned += 1;
        continue;
      }

      const notExpired = tree.find((session) => session.updated_at >= cutoff);
      if (notExpired) {
        result.skipped.treeNotExpired += 1;
        continue;
      }
      const notIdle = tree.find((session) => session.state_status !== 'idle');
      if (notIdle) {
        result.skipped.treeNotIdle += 1;
        continue;
      }
      const sessionIds = tree.map((session) => session.id);
      const nowMs = Date.now();
      if (findTreeRuntimeThread(sessionIds, nowMs) !== null) {
        result.skipped.treeRuntimeThread += 1;
        continue;
      }
      if (findTreePendingInteraction(sessionIds) !== null) {
        result.skipped.treePendingInteraction += 1;
        continue;
      }

      // 剩余预算不足以容纳整棵树时停在这里，下轮再处理（绝不半棵树地删）。
      if (result.deletedSessions + tree.length > effective.maxSessionsPerSweep) {
        result.exhausted = true;
        return result;
      }

      if (effective.dryRun) {
        result.deletedRoots += 1;
        result.deletedSessions += tree.length;
        if (result.previewSessionIds.length < DRY_RUN_PREVIEW_LIMIT) {
          result.previewSessionIds.push(candidate.id);
        }
        continue;
      }

      try {
        deleteSessionTree({
          sessions: tree.map(({ id }) => ({
            id,
            taskGraphProjectRoot: resolveTaskGraphProjectRootForDelete(id),
          })),
          userId: candidate.user_id,
        });
      } catch (error) {
        if (isSqliteMalformedError(error)) {
          logGatewayWarn('[session-auto-delete] sweep aborted on malformed database', {
            error: error instanceof Error ? error.message : String(error),
            rootSessionId: candidate.id,
          });
          return result;
        }
        logGatewayWarn('[session-auto-delete] failed to delete session tree', {
          error: error instanceof Error ? error.message : String(error),
          rootSessionId: candidate.id,
        });
        continue;
      }

      result.deletedRoots += 1;
      result.deletedSessions += tree.length;
      // 磁盘回收是异步队列：每删完一棵树就推进一次，避免积压到进程退出才跑。
      // 只有「本进程里有清理 worker 的 owner」（路由 / janitor）时才推进；
      // 没有 owner 时队列行保持原样，下次启动时消费 —— 它是持久化的，不会丢。
      scheduleSessionDeletionCleanup();
    }

    // 批量之间让出事件循环：sweep 走的是同步 SQLite，没有这个让出点就是一段长阻塞。
    await yieldToEventLoop();
  }

  result.exhausted = true;
  return result;
}

/** 一轮 sweep 的记账（设置页要显示「上次跑了什么」）。 */
export interface SessionAutoDeleteSweepOutcome {
  result: SessionAutoDeleteSweepResult;
  trigger: 'startup' | 'interval' | 'manual';
  /** 本轮实际使用的保留天数（配置可能在中途被改，记账要留当时的值）。 */
  idleDays: number;
  /** 结束时刻，带时区 ISO。 */
  finishedAt: string;
}

/**
 * 进行中的 sweep。
 *
 * 存在两个硬理由：① **不并发跑两轮** —— 两轮 sweep 会各自 `loadCandidateRoots`
 * 再各自删，第二次的候选集可能包含第一次刚删过的会话（加载时还在、删除时已消失），
 * 白跑一趟还刷一堆 `treeVanished`；② 设置页要能回答「现在是不是正在跑」，
 * 否则用户连点两次「立即运行」会得到两份互相矛盾的统计。
 */
let sweepInFlight: Promise<SessionAutoDeleteSweepOutcome> | null = null;
let lastSweepOutcome: SessionAutoDeleteSweepOutcome | null = null;
/** 已应用的定时器配置指纹（见 `applySessionAutoDeleteSchedule`）。 */
let appliedScheduleSignature = 'off';
let activeTimers: {
  startTimer: ReturnType<typeof setTimeout>;
  interval: ReturnType<typeof setInterval>;
} | null = null;

/** 是否有一轮 sweep 正在执行。 */
export function isSessionAutoDeleteSweepRunning(): boolean {
  return sweepInFlight !== null;
}

/** 上一轮 sweep 的结果（进程内；重启后为空）。 */
export function getLastSessionAutoDeleteSweep(): SessionAutoDeleteSweepOutcome | null {
  return lastSweepOutcome;
}

function resolveEffectiveIdleDays(override: Partial<SessionAutoDeleteConfig>): number {
  if (override.idleDays !== undefined) return override.idleDays;
  return resolveSessionAutoDeleteConfig()?.idleDays ?? SESSION_AUTO_DELETE_BOUNDS.idleDays.default;
}

function logSweepOutcome(outcome: SessionAutoDeleteSweepOutcome): void {
  const { result, trigger } = outcome;
  // 定时触发且什么都没扫到时不打日志：默认 6 小时一轮、一年 1460 条空记录没有价值。
  if (result.scannedRoots === 0 && trigger !== 'manual') return;
  const fields = {
    trigger,
    idleDays: outcome.idleDays,
    ...result,
  };
  if (result.dryRun) {
    logGatewayInfo('[session-auto-delete] dry-run 结果（未删除任何数据）', fields);
    return;
  }
  if (trigger === 'manual' || result.deletedSessions > 0 || result.skipped.treeNotExpired > 0) {
    logGatewayInfo('[session-auto-delete] sweep finished', fields);
  }
}

/** 执行一轮并记账。已在跑时复用那一轮（不并发）。 */
async function executeSweep(input: {
  trigger: SessionAutoDeleteSweepOutcome['trigger'];
  override: Partial<SessionAutoDeleteConfig>;
}): Promise<SessionAutoDeleteSweepOutcome> {
  const running = sweepInFlight;
  if (running !== null) return running;

  const idleDays = resolveEffectiveIdleDays(input.override);
  const promise = (async () => {
    const result = await runSessionAutoDeleteSweep(input.override);
    const outcome: SessionAutoDeleteSweepOutcome = {
      result,
      trigger: input.trigger,
      idleDays,
      finishedAt: new Date().toISOString(),
    };
    lastSweepOutcome = outcome;
    return outcome;
  })();
  sweepInFlight = promise;
  try {
    return await promise;
  } finally {
    sweepInFlight = null;
  }
}

/** fire-and-forget 包装：定时器回调里绝不能留下 unhandled rejection。 */
async function runSweepSafely(trigger: 'startup' | 'interval'): Promise<void> {
  try {
    if (resolveSessionAutoDeleteConfig() === null) return;
    const outcome = await executeSweep({ trigger, override: {} });
    logSweepOutcome(outcome);
  } catch (error) {
    logGatewayWarn('[session-auto-delete] sweep failed', {
      error: error instanceof Error ? error.message : String(error),
      trigger,
    });
  }
}

/**
 * 手动触发一轮（设置页的「预览」与「立即执行一次」共用）。
 *
 * 与定时触发走**同一条** `executeSweep`：判定、上限、日志全部一致，
 * 差别只有 `trigger` 记账与 `override`（页面上的 dry-run / 天数）。
 * 因此「预览说会删 3 棵树」与「真的删了 3 棵树」不会因为两条代码路径而漂移。
 */
export async function runSessionAutoDeleteSweepNow(
  override: Partial<SessionAutoDeleteConfig> = {},
): Promise<SessionAutoDeleteSweepOutcome> {
  const outcome = await executeSweep({ trigger: 'manual', override });
  logSweepOutcome(outcome);
  return outcome;
}

function resolveScheduleSignature(config: SessionAutoDeleteConfig | null): string {
  if (config === null) return 'off';
  return `on:${config.intervalMs}:${config.startDelayMs}`;
}

function clearActiveTimers(): void {
  if (activeTimers === null) return;
  clearTimeout(activeTimers.startTimer);
  clearInterval(activeTimers.interval);
  activeTimers = null;
}

/**
 * 按当前配置重建定时器。**配置热生效的唯一入口**。
 *
 * 设置页保存后调它即可，不需要重启网关（重启会打断正在跑的会话）。
 *
 * 三条不变量：
 * 1. **签名不变就不动** —— 每次保存都重建会让 `startDelayMs` 的倒计时重置，
 *    用户连点两次「保存」就等于把首次清理无限往后推。
 * 2. **关掉时必须释放 worker 所有权** —— 没有 sweep 会再 `schedule`，
 *    留着 owner 只是让清理 worker 空转。
 * 3. **两个定时器都 `unref()`** —— 桌面端 sidecar 与脚本化启动依赖
 *    「没有其它活动时进程可自然退出」，后台维护定时器不该把进程钉住。
 */
export function applySessionAutoDeleteSchedule(): void {
  if (disabledForTesting) return;
  // 测试模式自己管定时器，别让真实 schedule 插进来。
  if (intervalOverrideForTesting !== null) return;

  const { config, source } = resolveSessionAutoDeleteConfigWithSource();
  const signature = resolveScheduleSignature(config);
  if (signature === appliedScheduleSignature) return;
  appliedScheduleSignature = signature;
  clearActiveTimers();

  if (config === null) {
    void cleanupWorkerOwner?.release();
    cleanupWorkerOwner = null;
    logGatewayInfo('[session-auto-delete] 自动清理已停用', { source });
    return;
  }

  const startTimer = setTimeout(() => {
    void runSweepSafely('startup');
  }, config.startDelayMs);
  startTimer.unref?.();

  const interval = setInterval(() => {
    void runSweepSafely('interval');
  }, config.intervalMs);
  interval.unref?.();

  activeTimers = { startTimer, interval };
  cleanupWorkerOwner ??= acquireSessionDeletionCleanupWorker();

  logGatewayInfo('[session-auto-delete] 已启用自动清理', {
    source,
    idleDays: config.idleDays,
    dryRun: config.dryRun,
    intervalHours: Math.round(config.intervalMs / 3_600_000),
    maxRootsPerSweep: config.maxRootsPerSweep,
    maxSessionsPerSweep: config.maxSessionsPerSweep,
    maxScannedRootsPerSweep: config.maxScannedRootsPerSweep,
    startDelayMs: config.startDelayMs,
  });
}

/**
 * 注册周期性 sweep（应在 `app.listen` 成功之后调用）。
 *
 * 未启用时**不注册任何定时器** —— 一个永远空转的 interval 只会让人误以为
 * 清理已经在跑。后续在设置页开启时由 `applySessionAutoDeleteSchedule()` 补上。
 */
export function startSessionAutoDeleteJanitor(): void {
  if (isAutoDeleteDisabled()) return;
  applySessionAutoDeleteSchedule();
  if (appliedScheduleSignature === 'off') {
    logGatewayInfo(
      '[session-auto-delete] 未启用：可在「设置 → 存储与清理」开启，或设置 OPENAWORK_SESSION_AUTO_DELETE_IDLE_DAYS',
    );
  }
}

/** Test-only: 跳过启动延迟，直接注册 interval（并且只注册一次）。 */
export function __startSessionAutoDeleteJanitorForTesting(intervalMs: number): void {
  if (intervalOverrideForTesting !== null) return;
  intervalOverrideForTesting = setInterval(() => {
    void runSweepSafely('interval');
  }, intervalMs);
  intervalOverrideForTesting.unref?.();
}

/** Test-only: 清理定时器并恢复默认开关。 */
export function __stopSessionAutoDeleteJanitorForTesting(): void {
  if (intervalOverrideForTesting !== null) {
    clearInterval(intervalOverrideForTesting);
    intervalOverrideForTesting = null;
  }
  clearActiveTimers();
  appliedScheduleSignature = 'off';
  lastSweepOutcome = null;
  // 在跑的那一轮无法取消（它已进入同步 SQLite 循环），只能丢掉引用：
  // 测试用例自己保证调用时机，遗留 promise 的结算不会影响下一个用例。
  sweepInFlight = null;
  void cleanupWorkerOwner?.release();
  cleanupWorkerOwner = null;
  disabledForTesting = false;
  teamParentColumnCache = null;
}

/** Test-only: 直接停用 sweep（不启动定时器）。 */
export function __setSessionAutoDeleteDisabledForTesting(disabled: boolean): void {
  disabledForTesting = disabled;
}
