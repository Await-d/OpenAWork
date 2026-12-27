import type { RunEvent, SessionContextRecord } from '@openAwork/shared';
import { sqliteAll, sqliteGet, sqliteRun } from '../infra/db.js';
import type { SessionTurnOutcomeValue } from './session-state-events-bus.js';

/**
 * 最近一轮的终态结果。
 *
 * 与 `state_status` **正交**：后者只表达「此刻在不在跑」，一轮失败后它照样回落到
 * `idle`，于是会话列表看不出「上一轮炸了」——用户只能看到「安静地停着」。
 * `last_turn_status` 专门承载这件事：
 *
 * - `completed`：正常跑完；
 * - `cancelled`：用户主动停止（不算失败，客户端可以只做弱提示）；
 * - `error`：失败（列表显示红色标识）；
 * - `null`：没有终态结果（新建会话 / 正在跑 / 等待审批）。
 *
 * 写点只有四处：起流时清空、成功收尾、cancelled 收尾、error 收尾。
 *
 * 取值域定义在 `session-state-events-bus.ts`（叶子模块）里，这里只做别名：
 * 广播事件要带上这一列，而本模块反过来要引广播函数，类型放在 bus 侧才不会成环。
 */
export type SessionTurnOutcome = SessionTurnOutcomeValue;

/**
 * 显式清除「上一轮失败」标识。
 *
 * **语义已经变了**：它过去由前端在「打开会话」时自动调用（看过就算处理），
 * 那会让红点被一次纯浏览抹掉。现在失败标识只在**用户真正发起新一轮对话**时消失
 * ——`markSessionTurnOutcome({ outcome: null })` 在起流路径上已经负责这件事，
 * 所以前端不再有任何自动调用方。
 *
 * 保留这个入口是为了「显式确认」这条能力本身（第三方客户端 / 脚本，或将来接一个
 * 手动「标记为已处理」按钮）：它比 `markSessionTurnOutcome` 更保守，只清 `error`，
 * `cancelled` / `completed` 不受影响。未命中行时 SQLite 不更新，因此**不会** bump
 * `gateway_revisions`——对一条没有失败的会话调用它不会让列表 304 失效。
 */
export function clearSessionTurnFailure(input: { sessionId: string; userId: string }): void {
  sqliteRun(
    "UPDATE sessions SET last_turn_status = NULL WHERE id = ? AND user_id = ? AND last_turn_status = 'error'",
    [input.sessionId, input.userId],
  );
}

/**
 * 记录 / 清空会话最近一轮的结果。
 *
 * 刻意**不**更新 `updated_at`：这一列的语义是「最后一次活动时间」，收尾路径上的
 * `setPersistedSessionStateStatus` 已经推进过它；在这里再推一次只会让「刚失败」看起来
 * 像「刚活跃」，而失败本身不该被当成活动。
 *
 * **调用顺序是硬约束**：凡是要广播状态的路径，本函数必须在
 * `setPersistedSessionStateStatus` **之前**调用。后者广播 `session.state.changed` 时
 * 会顺手读一次 `last_turn_status` 一并下发（客户端据此同步列表里的失败标识），顺序
 * 反了就会把上一拍的旧结果发出去——现场表现是「重试成功后红点闪回来」。
 */
export function markSessionTurnOutcome(input: {
  outcome: SessionTurnOutcome | null;
  sessionId: string;
  userId: string;
}): void {
  sqliteRun('UPDATE sessions SET last_turn_status = ? WHERE id = ? AND user_id = ?', [
    input.outcome,
    input.sessionId,
    input.userId,
  ]);
}
import type { SqliteBindableValue } from '../infra/sqlite-bind-params.js';
import { buildSqlitePlaceholders, chunkSqliteBindValues } from '../infra/sqlite-batch.js';
import { getAnyInFlightStreamRequestForSession } from '../routes/stream-cancellation.js';
import {
  clearSessionRuntimeThreadIfPresent,
  hasFreshSessionRuntimeThread,
  SESSION_RUNTIME_THREAD_STALE_AFTER_MS,
} from './session-runtime-thread-store.js';

export type PersistedSessionStateStatus = 'idle' | 'paused' | 'running';

interface CountRow {
  count: number;
}

interface SessionStateRow {
  state_status: string;
}

/**
 * 「刚派发」的宽限期（秒）。
 *
 * 子代理派发后到执行体真正起来之间有一个空窗：会话已被写成 `running`（配额与 UI
 * 都需要它，见 `handlers/delegation.ts` 的说明），但后台路径的起流被
 * `setTimeout(..., 0)` 推迟、前台路径也要先过一次任务图加载，此刻既没有在途流、
 * 也没有 `session_runtime_threads` 心跳。
 *
 * 对账若把这种会话当成「无活跃信号 + 非 idle」的异常残留清理，会顺手把子任务标成
 * 失败——现场是子代理 0 条消息、创建后 200ms 内报「子代理续跑失败。」，而那次
 * statusCode 是 reconciler 硬编码的 500，并非真实 HTTP 响应。
 *
 * 60s 覆盖任何正常启动（含并发排队、冷启动时的模型 / Provider 解析，以及首响应
 * 重试前的准备）；对真僵尸只是把清理推迟一个窗口——它们本来也要等下一次列表刷新
 * 才会被扫到。
 */
export const SESSION_DISPATCH_GRACE_SECONDS = 60;

const DECIDING_INTERACTION_TIMEOUT_SQL = "datetime('now', '-10 minutes')";
export const DECIDING_INTERACTION_TIMEOUT_MS = 10 * 60 * 1000;

export interface SessionRuntimeReconciliationResult {
  previousStatus: PersistedSessionStateStatus | null;
  sessionContext: SessionContextRecord | null;
  status: PersistedSessionStateStatus | null;
  wasReset: boolean;
  /**
   * 本次协调是否真的 UPDATE 过 `sessions` 行（`state_status` / `updated_at`）。
   *
   * 读侧据此跳过「协调后重查该行」：`false` 时 `sessions` 行未被本次协调触碰，
   * 重新 SELECT 必然拿回与调用方手里那一行等价的结果。批量读路径（`/recovery`
   * 会按会话 + 全部祖先/子孙各调一次协调）靠这个标记把纯冗余的 SELECT 消掉。
   */
  sessionRowChanged: boolean;
}

export type SessionInteractionRunEvent = Extract<
  RunEvent,
  {
    type: 'permission_asked' | 'permission_replied' | 'question_asked' | 'question_replied';
  }
>;

export function resolveSessionInteractionStateUpdate(event: SessionInteractionRunEvent): {
  shouldKeepPausedState: boolean;
  status: PersistedSessionStateStatus;
} {
  switch (event.type) {
    case 'permission_asked':
    case 'question_asked': {
      return {
        shouldKeepPausedState: true,
        status: 'paused',
      };
    }
    case 'permission_replied': {
      return {
        shouldKeepPausedState: false,
        status: event.decision === 'reject' ? 'idle' : 'running',
      };
    }
    case 'question_replied': {
      return {
        shouldKeepPausedState: false,
        status: event.status === 'dismissed' ? 'idle' : 'running',
      };
    }
  }
}

export function toSessionContextStatus(
  status: PersistedSessionStateStatus | null,
): SessionContextRecord['status'] {
  if (status === 'running') {
    return 'busy';
  }
  if (status === 'paused') {
    return 'paused';
  }
  return 'idle';
}

export function buildSessionContextRecord(input: {
  clientSurface?: string;
  currentRunId?: string;
  parentSessionId?: string;
  planRef?: string;
  revision?: number;
  rootSessionId?: string;
  sessionId: string;
  status: PersistedSessionStateStatus | null;
  updatedAt?: number;
}): SessionContextRecord {
  return {
    sessionId: input.sessionId,
    ...(input.parentSessionId ? { parentSessionId: input.parentSessionId } : {}),
    ...(input.rootSessionId ? { rootSessionId: input.rootSessionId } : {}),
    status: toSessionContextStatus(input.status),
    ...(input.currentRunId ? { currentRunId: input.currentRunId } : {}),
    ...(input.planRef ? { planRef: input.planRef } : {}),
    ...(input.clientSurface ? { clientSurface: input.clientSurface } : {}),
    revision: input.revision ?? 0,
    updatedAt: input.updatedAt ?? Date.now(),
  };
}

function normalizePersistedSessionStateStatus(value: string): PersistedSessionStateStatus {
  if (value === 'running' || value === 'paused') {
    return value;
  }

  return 'idle';
}

/**
 * 回收「僵尸 deciding」：父代理已 claim 成 `deciding` 却中途崩掉（进程被杀、异常
 * 抛出、连接断开）的请求，超过 10 分钟没人推进就退回 `pending`。
 *
 * 这不是可选的清理，而是**用户可恢复性**的一部分：权限 pending 列表接口与恢复读模型
 * 现在都包含 `deciding`（展示为「正在裁决」），但一条没被回收的僵尸记录会让会话
 * 被判为 paused、却一直停在「正在裁决」无法操作。所以超过 10 分钟仍要退回
 * `pending` 交还用户处理。提问侧 pending 列表仍只认 `pending`，僵尸 `deciding`
 * 不回收同样会让提问弹窗空着。
 *
 * 代价意识：它**只允许在写路径或按批量的低频路径调用**。历史上它被塞进
 * `hasPendingSessionInteraction`（而后者在 `/sessions` 列表里对每条会话各调一次），
 * 于是「读一次会话列表」会变成 N×2 个写事务去抢 SQLite 写锁——而列表本身被侧栏
 * 30s 轮询一次，是纯放大器。读路径已改为纯读，释放改由这些调用点显式承担：
 *   - `releaseStaleDecidingSessionRecordsForUser`：批量路由入口，一次覆盖该用户全部会话
 *   - pending 列表接口：用户真正要看待办的地方
 *   - `reconcileSessionStateStatus`（默认开启）：启动对账与 remediation 的修复路径
 *   - task 自动决策入口（`task-parent-auto-decision.ts` 自带等价 SQL）
 */
function releaseStaleDecidingRecords(
  table: 'permission_requests' | 'question_requests',
  where: string,
  params: SqliteBindableValue[],
): void {
  const stalePredicate = `status = 'deciding' AND updated_at < ${DECIDING_INTERACTION_TIMEOUT_SQL}`;

  // 前置存在性探测，与 `clearSessionRuntimeThreadIfPresent` 同构：
  // 「没有僵尸 deciding」是压倒性的常态，而 UPDATE 即使影响 0 行也要开写事务抢 WAL
  // 写锁。`/status` 有 1s 与 3s 两条轮询，节流窗口内每个客户端仍会各发一次这组写；
  // 网关是 bun 单进程 + 同步 `bun:sqlite` + `busy_timeout=5000`（见 `infra/db.ts`），
  // 撞锁期间整个事件循环连同所有在途请求一起冻结。先判存在，把常态降级为纯读；
  // 确有僵尸时才执行原 UPDATE，对外语义完全不变（无行时 UPDATE 本就是 no-op）。
  // `SELECT 1 AS id` 的列值恒为整数 1；这里只用作存在性标记，不参与任何比较。
  const hasStale = sqliteGet<{ id: number }>(
    `SELECT 1 AS id FROM ${table} WHERE ${stalePredicate} AND ${where} LIMIT 1`,
    params,
  );
  if (hasStale === undefined) {
    return;
  }

  sqliteRun(
    `UPDATE ${table}
       SET status = 'pending', updated_at = datetime('now')
     WHERE ${stalePredicate} AND ${where}`,
    params,
  );
}

/**
 * 释放单个会话的僵尸 deciding。
 *
 * **刻意不导出**：它唯一的生产调用方是同文件的 `reconcileSessionStateStatus`（即
 * 「协调」语义本身），导出等于邀请在读路径上顺手调用——而那正是本次要消除的写放大。
 * 批量入口用 `releaseStaleDecidingSessionRecordsForUser`。
 */
function releaseStaleDecidingSessionRecords(sessionId: string): void {
  releaseStaleDecidingRecords('permission_requests', 'session_id = ?', [sessionId]);
  releaseStaleDecidingRecords('question_requests', 'session_id = ?', [sessionId]);
}

/**
 * 一次覆盖该用户**所有**会话的僵尸 deciding——批量路由入口用它把 N 次写降到 2 次。
 *
 * 范围是当前批次的超集，因此语义只更强不会更弱：多释放的那些会话本来就有僵尸，
 * 而它们在客户端 pending 列表里同样不可见。
 */
export function releaseStaleDecidingSessionRecordsForUser(userId: string): void {
  const owned = 'session_id IN (SELECT id FROM sessions WHERE user_id = ?)';
  releaseStaleDecidingRecords('permission_requests', owned, [userId]);
  releaseStaleDecidingRecords('question_requests', owned, [userId]);
}

/**
 * 高频读路径(`/status`、`/recovery`)专用的按用户节流版本。
 *
 * 批量释放本身幂等(只有超时僵尸才会被改),但这两个端点在会话活跃时以 1.8–3s 轮询,
 * 每次都执行 2 条 `UPDATE`(permission_requests / question_requests),等于把写事务挂在
 * 高频轮询上抢 SQLite 写锁——正是本模块注释反复警告的写放大。
 *
 * 释放有一个**对外可见**的效果:把僵尸从 `deciding` 改回 `pending`,从而可能进入
 * `/status` / `/recovery` 的 pending 列表。因此节流的代价是「僵尸最多晚一个窗口
 * (10s)浮现为可操作待办」,相对于 10 分钟的僵尸判定阈值可忽略;而判定口径
 * (`hasPendingSessionInteraction`)本就含 `deciding`,不受释放时机影响。需要即时释放的
 * 入口(pending 列表接口、启动对账、非节流的批量路由)仍走
 * `releaseStaleDecidingSessionRecordsForUser`。
 */
const STALE_DECIDING_RELEASE_THROTTLE_MS = 10_000;
/**
 * 上限兜底:窗口内的活跃用户数理论上有限,但 Map 只增不减会随用户数无界增长。
 * 超过上限时先清理已过期条目,仍超则按插入顺序淘汰最早的条目(最旧的那批本来就
 * 即将过期,重建代价可忽略)。
 */
const STALE_DECIDING_RELEASE_THROTTLE_MAX_USERS = 5_000;
const lastBulkReleaseAtByUser = new Map<string, number>();

export function releaseStaleDecidingSessionRecordsForUserThrottled(userId: string): void {
  const nowMs = Date.now();
  const lastAt = lastBulkReleaseAtByUser.get(userId);
  if (lastAt !== undefined && nowMs - lastAt < STALE_DECIDING_RELEASE_THROTTLE_MS) {
    return;
  }

  lastBulkReleaseAtByUser.set(userId, nowMs);
  if (lastBulkReleaseAtByUser.size > STALE_DECIDING_RELEASE_THROTTLE_MAX_USERS) {
    for (const [trackedUserId, trackedAt] of lastBulkReleaseAtByUser) {
      if (nowMs - trackedAt >= STALE_DECIDING_RELEASE_THROTTLE_MS) {
        lastBulkReleaseAtByUser.delete(trackedUserId);
      }
    }
    for (const oldestUserId of lastBulkReleaseAtByUser.keys()) {
      if (lastBulkReleaseAtByUser.size <= STALE_DECIDING_RELEASE_THROTTLE_MAX_USERS) {
        break;
      }
      lastBulkReleaseAtByUser.delete(oldestUserId);
    }
  }

  releaseStaleDecidingSessionRecordsForUser(userId);
}

function countPendingSessionRecords(
  table: 'permission_requests' | 'question_requests',
  sessionId: string,
): number {
  return (
    sqliteGet<CountRow>(
      `SELECT COUNT(1) AS count FROM ${table} WHERE session_id = ? AND status IN ('pending', 'deciding')`,
      [sessionId],
    )?.count ?? 0
  );
}

/**
 * 会话是否存在未处理的交互（权限 / 提问）。
 *
 * **纯读**：判定口径刻意把 `deciding` 也算作未处理（见上），所以调用它之前是否回收过
 * 僵尸 `deciding` 都不影响返回值。这让本函数可以被放进 `/sessions` 列表那种对每条
 * 会话调用一次的读路径，而不必担心写放大。需要修复僵尸状态时，请显式调用上面的
 * `releaseStaleDeciding*`。
 */
export function hasPendingSessionInteraction(sessionId: string): boolean {
  return (
    countPendingSessionRecords('permission_requests', sessionId) > 0 ||
    countPendingSessionRecords('question_requests', sessionId) > 0
  );
}

function resolveLiveSessionStateStatus(
  previousStatus: PersistedSessionStateStatus,
  sessionId: string,
): PersistedSessionStateStatus {
  if (hasPendingSessionInteraction(sessionId)) {
    return 'paused';
  }

  if (previousStatus === 'idle') {
    return 'running';
  }

  return previousStatus;
}

export function reconcileSessionStateStatus(input: {
  nowMs?: number;
  /**
   * 是否顺带回收该会话的僵尸 `deciding`。默认 true——reconcile 本身就是「修正状态」
   * 的语义，启动对账（`reconcileAllSessionRuntimes`）与 remediation 接口都依赖这一步真正
   * 把 `deciding` 改回 `pending`。
   *
   * 批量读路径（`/sessions` 列表、`/recovery`、`/status` 等）必须传 false：它们对子树里
   * 每条会话各调一次 reconcile，在这里回收会把一次列表请求变成 N×2 个写事务。它们改为
   * 在入口调一次 `releaseStaleDecidingSessionRecordsForUser`。
   */
  releaseStaleDeciding?: boolean;
  /**
   * 跳过「刚派发」宽限期。
   *
   * 启动对账（`reconcileAllSessionRuntimes`）与停止路径必须传 true：它们处理的是
   * 「已经确定没有执行体」的会话，宽限期会把崩溃遗留的 `running` 留在原地、继续
   * 占用子代理名额（`__tests__/task/subagent-limits-boot-reconcile.test.ts` 钉的
   * 正是这条不变量）。运行期的高频对账（`/sessions`、`/status`、`/recovery`）保持
   * 默认 false——那里才是「刚派发、执行体还没起来」需要保护的地方。
   */
  skipDispatchGrace?: boolean;
  sessionId: string;
  userId: string;
}): SessionRuntimeReconciliationResult {
  if (input.releaseStaleDeciding !== false) {
    releaseStaleDecidingSessionRecords(input.sessionId);
  }

  const row = sqliteGet<SessionStateRow>(
    'SELECT state_status FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
    [input.sessionId, input.userId],
  );
  if (!row) {
    return {
      previousStatus: null,
      sessionContext: null,
      status: null,
      wasReset: false,
      sessionRowChanged: false,
    };
  }

  const previousStatus = normalizePersistedSessionStateStatus(row.state_status);

  // 说明：子任务取消链路（tool-sandbox.ts:5335-5343）会先写入 state_status='idle'
  // 再中止仍在内存中的流，导致「持久化 idle」与「活跃流」自相矛盾。只要存在在途流或
  // 新鲜的运行时心跳，就以实时状态为准，并在与持久值不一致时立即回写，避免返回过期 idle。
  const hasLiveSignal =
    getAnyInFlightStreamRequestForSession({
      sessionId: input.sessionId,
      userId: input.userId,
    }) !== undefined ||
    hasFreshSessionRuntimeThread({
      nowMs: input.nowMs,
      sessionId: input.sessionId,
      userId: input.userId,
    });

  if (hasLiveSignal) {
    const desiredStatus = resolveLiveSessionStateStatus(previousStatus, input.sessionId);
    const changed = desiredStatus !== previousStatus;
    if (changed) {
      sqliteRun(
        "UPDATE sessions SET state_status = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?",
        [desiredStatus, input.sessionId, input.userId],
      );
    }

    return {
      previousStatus,
      sessionContext: buildSessionContextRecord({
        sessionId: input.sessionId,
        status: desiredStatus,
      }),
      status: desiredStatus,
      wasReset: false,
      sessionRowChanged: changed,
    };
  }

  if (hasPendingSessionInteraction(input.sessionId)) {
    // 守卫式清理：走到这里说明既无 in-flight 流也无新鲜心跳，正常情况下那行早已被
    // stream 的 `finally` 删掉，DELETE 会命中 0 行却仍要抢一次 WAL 写锁。见
    // `clearSessionRuntimeThreadIfPresent` 的说明。
    clearSessionRuntimeThreadIfPresent({ sessionId: input.sessionId, userId: input.userId });
    const pausedChanged = previousStatus !== 'paused';
    if (pausedChanged) {
      sqliteRun(
        "UPDATE sessions SET state_status = 'paused', updated_at = datetime('now') WHERE id = ? AND user_id = ?",
        [input.sessionId, input.userId],
      );
    }

    return {
      previousStatus,
      sessionContext: buildSessionContextRecord({ sessionId: input.sessionId, status: 'paused' }),
      status: 'paused',
      wasReset: false,
      sessionRowChanged: pausedChanged,
    };
  }

  if (previousStatus === 'idle') {
    clearSessionRuntimeThreadIfPresent({ sessionId: input.sessionId, userId: input.userId });
    return {
      previousStatus,
      sessionContext: buildSessionContextRecord({
        sessionId: input.sessionId,
        status: previousStatus,
      }),
      status: previousStatus,
      wasReset: false,
      // 只清 session_runtime_threads 行，sessions 行未被触碰。
      sessionRowChanged: false,
    };
  }

  // 「刚派发」的会话保持原状：`running` 是派发方的意图，执行体还没起来。
  // 宽限期内既不改写也不判残留；超期仍无信号才落到下面的清理分支。
  // 只保护 `running`：`paused` 但已无待办交互属于失配残留（例如待办刚被移除），
  // 应立刻收敛回 `idle`，否则会卡住删除等「必须全部空闲」的入口。
  if (
    input.skipDispatchGrace !== true &&
    previousStatus === 'running' &&
    isRecentlyDispatchedSession({ sessionId: input.sessionId, userId: input.userId })
  ) {
    return {
      previousStatus,
      sessionContext: buildSessionContextRecord({
        sessionId: input.sessionId,
        status: previousStatus,
      }),
      status: previousStatus,
      wasReset: false,
      sessionRowChanged: false,
    };
  }

  clearSessionRuntimeThreadIfPresent({ sessionId: input.sessionId, userId: input.userId });
  sqliteRun(
    "UPDATE sessions SET state_status = 'idle', updated_at = datetime('now') WHERE id = ? AND user_id = ?",
    [input.sessionId, input.userId],
  );
  return {
    previousStatus,
    sessionContext: buildSessionContextRecord({ sessionId: input.sessionId, status: 'idle' }),
    status: 'idle',
    wasReset: true,
    sessionRowChanged: true,
  };
}

/**
 * 会话是否仍在「刚派发」的宽限期内（按 `sessions.updated_at`）。
 *
 * 为什么用 `updated_at` 而不是 `created_at`：resume 既有子会话时 `created_at` 很旧，
 * 但派发照样会推进 `updated_at`，它才是「最近一次被派发」的近似。任何其它 bump
 * （重命名、发消息）只会让真僵尸晚一点被清理，不影响正确性。
 *
 * 只在「无活跃信号 + 持久态非 idle」这条罕见分支上调用，因此是一次额外的同表查询；
 * 批量版见 `collectRecentlyDispatchedSessionIds`（只对候选集合查）。
 */
function isRecentlyDispatchedSession(input: { sessionId: string; userId: string }): boolean {
  const row = sqliteGet<{ id: string }>(
    `SELECT id FROM sessions
      WHERE id = ? AND user_id = ? AND updated_at > datetime('now', ?)
      LIMIT 1`,
    [input.sessionId, input.userId, `-${SESSION_DISPATCH_GRACE_SECONDS} seconds`],
  );
  return row !== undefined;
}

/** 批量版的 `isRecentlyDispatchedSession`：只对 `toIdleSessionIds` 候选集合查。 */
function collectRecentlyDispatchedSessionIds(input: {
  sessionIds: readonly string[];
  userId: string;
}): ReadonlySet<string> {
  const recent = new Set<string>();
  for (const batch of chunkSqliteBindValues(input.sessionIds)) {
    const placeholders = buildSqlitePlaceholders(batch.length, ', ');
    const rows = sqliteAll<{ id: string }>(
      `SELECT id FROM sessions
        WHERE user_id = ? AND id IN (${placeholders}) AND updated_at > datetime('now', ?)`,
      [input.userId, ...batch, `-${SESSION_DISPATCH_GRACE_SECONDS} seconds`],
    );
    for (const row of rows) {
      recent.add(row.id);
    }
  }
  return recent;
}

/**
 * 批量对账的输入行。`stateStatus` 由调用方在列表 SELECT 里一并读出——正是本次
 * 请求即将返回给客户端的那一行的持久值，因此不需要再为每条会话重查一次
 * `SELECT state_status`。
 */
export interface SessionRuntimeBatchCandidate {
  readonly sessionId: string;
  readonly stateStatus: string;
}

export interface SessionRuntimeStateBatchResult {
  /** 本次真正 UPDATE 过 `sessions` 行的会话（调用方据此决定要不要重查这几行）。 */
  readonly changedSessionIds: readonly string[];
  /**
   * 需要调用方接着走 `reconcileResumedTaskChildSession` 的会话 —— 对应单会话版的
   * `wasReset: true` 分支。正常运行时这里应当是空的（无活跃信号 + 无待办 + 持久态
   * 仍非 idle 属于异常残留），所以逐个 `await` 的代价可以忽略。
   */
  readonly resetSessionIds: readonly string[];
}

function collectRuntimeThreadPresence(input: {
  nowMs: number;
  sessionIds: readonly string[];
  userId: string;
}): { readonly existing: ReadonlySet<string>; readonly fresh: ReadonlySet<string> } {
  const existing = new Set<string>();
  const fresh = new Set<string>();
  const freshAfterMs = input.nowMs - SESSION_RUNTIME_THREAD_STALE_AFTER_MS;
  for (const batch of chunkSqliteBindValues(input.sessionIds)) {
    const placeholders = buildSqlitePlaceholders(batch.length, ', ');
    const rows = sqliteAll<{ heartbeat_at_ms: number; session_id: string }>(
      `SELECT session_id, heartbeat_at_ms
         FROM session_runtime_threads
        WHERE user_id = ? AND session_id IN (${placeholders})`,
      [input.userId, ...batch],
    );
    for (const row of rows) {
      existing.add(row.session_id);
      if (row.heartbeat_at_ms >= freshAfterMs) {
        fresh.add(row.session_id);
      }
    }
  }
  return { existing, fresh };
}

/** 与 `hasPendingSessionInteraction` 同口径（含 `deciding`），但用一次 GROUP BY 覆盖整批。 */
function collectPendingInteractionSessionIds(input: {
  sessionIds: readonly string[];
}): ReadonlySet<string> {
  const pending = new Set<string>();
  for (const table of ['permission_requests', 'question_requests'] as const) {
    for (const batch of chunkSqliteBindValues(input.sessionIds)) {
      const placeholders = buildSqlitePlaceholders(batch.length, ', ');
      const rows = sqliteAll<{ session_id: string }>(
        `SELECT DISTINCT session_id FROM ${table}
          WHERE session_id IN (${placeholders}) AND status IN ('pending', 'deciding')`,
        batch,
      );
      for (const row of rows) {
        pending.add(row.session_id);
      }
    }
  }
  return pending;
}

function applyBatchStateStatusUpdate(input: {
  sessionIds: readonly string[];
  status: PersistedSessionStateStatus;
  userId: string;
}): void {
  for (const batch of chunkSqliteBindValues(input.sessionIds)) {
    const placeholders = buildSqlitePlaceholders(batch.length, ', ');
    sqliteRun(
      `UPDATE sessions
          SET state_status = ?, updated_at = datetime('now')
        WHERE user_id = ? AND id IN (${placeholders})`,
      [input.status, input.userId, ...batch],
    );
  }
}

function deleteRuntimeThreadsInBatch(input: {
  sessionIds: readonly string[];
  userId: string;
}): void {
  for (const batch of chunkSqliteBindValues(input.sessionIds)) {
    const placeholders = buildSqlitePlaceholders(batch.length, ', ');
    sqliteRun(
      `DELETE FROM session_runtime_threads WHERE user_id = ? AND session_id IN (${placeholders})`,
      [input.userId, ...batch],
    );
  }
}

/**
 * 批量版的会话运行时对账。
 *
 * 为什么必须批量：单会话版 `reconcileSessionStateStatus` 对每条会话要跑 4~5 条同步
 * SQL（读 `state_status`、读新鲜心跳、两条 pending COUNT、可能的守卫 DELETE / UPDATE）。
 * `/sessions` 列表按 `limit=100` 常态化轮询，`Promise.all(sessions.map(...))` 在
 * **同步** `bun:sqlite` 上并不会并行，等价于 300~500 次串行同步往返全压在事件循环上
 * —— 会话越多越慢，正是「5 个以上就卡」的乘数之一。
 *
 * 这里把三段**读**压成固定的 3+2 次查询（心跳一次、两张交互表各一次，超 900 绑定
 * 参数时按 `chunkSqliteBindValues` 分片），再在内存里复刻单会话版的判定树，最后只对
 * **确实变化**的行做批量 UPDATE。绝大多数会话在一轮里什么都不变，写事务数量趋近 0。
 *
 * 语义等价性（与 `reconcileSessionStateStatus` 逐分支对齐）：
 *  - 有活跃信号 → 待办优先判 `paused`，否则 `idle` 升 `running`、其余保持；
 *  - 无活跃信号 → 先清残留 thread 行（守卫式，仅清实际存在的）；
 *    有待办 → `paused`；持久态已 `idle` → 不动；否则重置为 `idle` 并回报 `resetSessionIds`。
 *
 * **不做僵尸 `deciding` 回收**：批量读路径的调用方必须先用
 * `releaseStaleDecidingSessionRecordsForUser` 一次性覆盖该用户全部会话（`/sessions`
 * 列表本就在调用前做了这一步）。在这里逐会话回收会把一次列表请求重新变回 N×2 个写事务。
 */
export function reconcileSessionStateStatusBatch(input: {
  nowMs?: number;
  sessions: readonly SessionRuntimeBatchCandidate[];
  userId: string;
  /**
   * 是否保留已过期的 `session_runtime_threads` 行。默认 false（正常对账会清理残留线程行）。
   *
   * 团队运行时读接口（`/team/runtime`、`/team/workspaces/:id/runtime`）传 true：那里的
   * 陈旧线程行是 `stale-runtime-threads` 告警 / remediation 的输入，不能因为一次 GET
   * 就被顺手删掉；读接口只需要把 `sessions.state_status` 收敛到真实状态。
   */
  preserveRuntimeThreads?: boolean;
}): SessionRuntimeStateBatchResult {
  if (input.sessions.length === 0) {
    return { changedSessionIds: [], resetSessionIds: [] };
  }

  const nowMs = input.nowMs ?? Date.now();
  const sessionIds = input.sessions.map((session) => session.sessionId);
  const threads = collectRuntimeThreadPresence({ nowMs, sessionIds, userId: input.userId });
  const pendingSessionIds = collectPendingInteractionSessionIds({ sessionIds });

  const toIdleSessionIds: string[] = [];
  const toIdleRunningSessionIds: string[] = [];
  const toPausedSessionIds: string[] = [];
  const toRunningSessionIds: string[] = [];
  const clearThreadSessionIds: string[] = [];

  for (const session of input.sessions) {
    const previousStatus = normalizePersistedSessionStateStatus(session.stateStatus);
    const hasLiveSignal =
      getAnyInFlightStreamRequestForSession({
        sessionId: session.sessionId,
        userId: input.userId,
      }) !== undefined || threads.fresh.has(session.sessionId);
    const hasPending = pendingSessionIds.has(session.sessionId);

    if (hasLiveSignal) {
      // 与 `resolveLiveSessionStateStatus` 同义：待办优先判 paused，否则 idle 升 running，
      // 其余保持原状。保持原状时**必须跳过**，否则会给已经 running 的会话白发一条
      // UPDATE —— 那正是单会话版靠 `changed` 判断消掉的写放大。
      const desiredStatus = hasPending
        ? 'paused'
        : previousStatus === 'idle'
          ? 'running'
          : previousStatus;
      if (desiredStatus === previousStatus) {
        continue;
      }
      if (desiredStatus === 'paused') {
        toPausedSessionIds.push(session.sessionId);
      } else {
        toRunningSessionIds.push(session.sessionId);
      }
      continue;
    }

    if (threads.existing.has(session.sessionId)) {
      clearThreadSessionIds.push(session.sessionId);
    }

    if (hasPending) {
      if (previousStatus !== 'paused') {
        toPausedSessionIds.push(session.sessionId);
      }
      continue;
    }

    if (previousStatus === 'idle') {
      continue;
    }

    toIdleSessionIds.push(session.sessionId);
    if (previousStatus === 'running') {
      toIdleRunningSessionIds.push(session.sessionId);
    }
  }

  // 宽限期内的「running 但无信号」是「刚派发、执行体还没起来」，不是残留：
  // 从重置候选里剔除，保持原状（不改写、不回报 resetSessionIds）。
  // 只对 `running` 生效：`paused` 且无待办交互属于失配残留，应立即重置为 `idle`。
  if (toIdleRunningSessionIds.length > 0) {
    const recentlyDispatched = collectRecentlyDispatchedSessionIds({
      sessionIds: toIdleRunningSessionIds,
      userId: input.userId,
    });
    if (recentlyDispatched.size > 0) {
      for (let index = toIdleSessionIds.length - 1; index >= 0; index -= 1) {
        const candidate = toIdleSessionIds[index];
        if (candidate !== undefined && recentlyDispatched.has(candidate)) {
          toIdleSessionIds.splice(index, 1);
        }
      }
    }
  }

  if (clearThreadSessionIds.length > 0 && input.preserveRuntimeThreads !== true) {
    deleteRuntimeThreadsInBatch({ sessionIds: clearThreadSessionIds, userId: input.userId });
  }
  if (toRunningSessionIds.length > 0) {
    applyBatchStateStatusUpdate({
      sessionIds: toRunningSessionIds,
      status: 'running',
      userId: input.userId,
    });
  }
  if (toPausedSessionIds.length > 0) {
    applyBatchStateStatusUpdate({
      sessionIds: toPausedSessionIds,
      status: 'paused',
      userId: input.userId,
    });
  }
  if (toIdleSessionIds.length > 0) {
    applyBatchStateStatusUpdate({
      sessionIds: toIdleSessionIds,
      status: 'idle',
      userId: input.userId,
    });
  }

  return {
    changedSessionIds: [...toRunningSessionIds, ...toPausedSessionIds, ...toIdleSessionIds],
    resetSessionIds: [...toIdleSessionIds],
  };
}
