import { sqliteAll, sqliteGet, sqliteRun } from '../../infra/db.js';
import { findStaleHeartbeatCutoffIso, touchSessionHeartbeatIfStale } from '../bus/heartbeat.js';
import { reconcilePm2QualityReview } from './pm2-quality-review-reconciler.js';
import { logGatewayError, logGatewayWarn } from '../../infra/gateway-logger.js';
import { recordTeamRuntimeIncident } from '../../team/team-runtime-diagnostics-store.js';

/** PM2 质量评审扫描的默认最小间隔（2s，远快于其 30s 重试窗口又避免 100ms 级空转）。 */
export const DEFAULT_PM2_QUALITY_REVIEW_SWEEP_INTERVAL_MS = 2_000;

/**
 * 把 PM2 质量评审扫描节流成按间隔执行的调度器（首次调用立即执行）。
 * 状态封装在闭包里，watcher 只需持有一个函数引用，避免主文件膨胀。
 */
export function createPm2QualityReviewSweeper(intervalMs: number): () => Promise<void> {
  let lastSweepAt = 0;
  return async () => {
    const nowMs = Date.now();
    if (nowMs - lastSweepAt < intervalMs) return;
    // 先记录时刻再 await：本次扫描较慢时，后续 tick 也不要在执行期间重复进入。
    lastSweepAt = nowMs;
    await reconcilePendingPm2QualityReviews();
  };
}

/**
 * 扫描 `running` 的 PM2 handoff 并驱动质量评审 / 保活心跳。
 *
 * 该函数由 watcher 以节流后的频率调用（不再跟随 100ms tick 逐拍执行）：
 * 其内部对每个候选都会做 `reconcilePm2QualityReview`（多次 SELECT）与心跳维护，
 * 10Hz 调用在空闲团队页轮询叠加时全是重复查询。
 */
export async function reconcilePendingPm2QualityReviews(): Promise<void> {
  const candidates = sqliteAll<{ id: string; user_id: string; to_session_id: string | null }>(
    `SELECT id, user_id, to_session_id
       FROM handoff_records
      WHERE state = 'running' AND to_role_layer = 'pm2'`,
  ).map((row) => ({
    handoffId: row.id,
    userId: row.user_id,
    toSessionId: row.to_session_id,
  }));
  for (const candidate of candidates) {
    // §0.148: a pm2 handoff stays `running` while its e/f/g children work,
    // but the pm2 runner's own `run` has already returned — so nothing else
    // refreshes the pm2 session heartbeat. Only the streaming path writes
    // heartbeats; pm2 uses non-streaming LLM calls. Without this touch the
    // crash-recovery reclaim (which treats a stale / NULL last_heartbeat as
    // abandoned) re-pends a perfectly healthy pm2 that is merely awaiting its
    // children — duplicating the whole d→e/f/g dispatch. A genuine
    // watcher/process crash stops these ticks, so the heartbeat then goes
    // stale and recovery correctly reclaims on restart.
    if (candidate.toSessionId) {
      try {
        // 不能每 tick 无条件 UPDATE：100ms tick 会以 10Hz 递增 sessions revision
        // （触发器 trg_sessions_revision_update 无条件 +1），使列表 ETag 持续失效。
        touchSessionHeartbeatIfStale(candidate.toSessionId);
      } catch {
        /* best-effort liveness ping */
      }
    }
    // Per-candidate resilience: reconcilePm2QualityReview can reject (its
    // own catch handler does SQLite + audit work that may throw). This loop
    // runs at the tail of tickOnce, so one poison pm2 review used to abort
    // the whole sweep — starving every other pending quality review AND
    // rejecting the entire tick. Isolate per candidate so the rest of the
    // pending pm2 reviews still reconcile this tick.
    try {
      await reconcilePm2QualityReview({
        pm2HandoffId: candidate.handoffId,
        userId: candidate.userId,
      });
    } catch (err) {
      logGatewayError(
        `[watcher] pm2 质量评审 ${candidate.handoffId} 协调失败，跳过该条继续本轮：${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }
}

/**
 * Reception awaiting_downstream 死锁兜底扫描。
 *
 * 找出所有 substate='awaiting_downstream' 的 reception session，检查其下游子树
 * （沿 team_parent_session_id 递归）是否还有任何**存活**（非终止）的 handoff：
 *   - 还有存活 handoff → 下游仍在跑，跳过（正常）。
 *   - 无任何存活 handoff（全 completed/failed/cancelled，或压根没派生出 handoff）
 *     → 下游链已彻底结束却没驱动 reception 复位 → 死锁。重置 substate 为 idle，
 *     并写一条 assistant 消息告知用户最终结果（若有失败/取消则提示可重试）。
 *
 * 每条 reception 独立 try/catch，单条出错不影响其余。
 */
export async function reconcileStuckReceptionSessions(): Promise<void> {
  // 年龄护栏：只处理已在 awaiting_downstream 停留超过 15 秒的 reception。
  // pm1→pm2 等自动链切换之间存在「上游已 completed、下游尚未创建」的
  // 微秒级窗口；15 秒已远超链切换延迟，但不会让用户在下游全部终止后等太久。
  // 原为 60s（heartbeatStaleAfterMs），但实际体验中太长导致用户看到卡顿。
  const RECEPTION_STUCK_CUTOFF_MS = 15_000;
  const cutoffIso = findStaleHeartbeatCutoffIso(RECEPTION_STUCK_CUTOFF_MS);
  const stuck = sqliteAll<{ id: string; user_id: string }>(
    `SELECT id, user_id
       FROM sessions
      WHERE role_layer = 'reception'
        AND substate = 'awaiting_downstream'
        AND (substate_updated_at IS NULL OR substate_updated_at < ?)`,
    [cutoffIso],
  );
  if (stuck.length === 0) return;

  const { setSubstate } = await import('../store/substate-store.js');

  for (const reception of stuck) {
    try {
      // 子树里（不含 reception 自身）所有存活 handoff 计数。reception 自己不会有
      // to/from 之外的 handoff；这里用 session 树覆盖 pm1/pm2/executor/reviewer。
      // NOTE: `+child.user_id`（一元加号）用来阻止 SQLite 对 user_id 选
      // idx_sessions_user_updated —— 否则每层递归都会扫描该用户全部 session
      //（树大时 40–100ms）；禁用后走 idx_sessions_team_parent，约 1.5ms。
      const liveRow = sqliteGet<{ c: number }>(
        `WITH RECURSIVE session_tree(id) AS (
           SELECT id FROM sessions WHERE id = ? AND user_id = ?
           UNION ALL
           SELECT child.id FROM sessions child
             JOIN session_tree tree ON child.team_parent_session_id = tree.id
            WHERE +child.user_id = ?
         )
         SELECT COUNT(*) AS c
           FROM handoff_records h
          WHERE h.user_id = ?
            AND h.state NOT IN ('completed', 'failed', 'cancelled')
            AND (
              h.from_session_id IN (SELECT id FROM session_tree)
              OR h.to_session_id IN (SELECT id FROM session_tree)
            )`,
        [reception.id, reception.user_id, reception.user_id, reception.user_id],
      );
      const liveCount = liveRow?.c ?? 0;
      if (liveCount > 0) {
        // 下游仍在跑，正常等待。
        continue;
      }

      // 子树是否产生过 handoff（用于区分「从未派发」与「派发后全终止」）。
      const terminalRow = sqliteGet<{ total: number; failedOrCancelled: number }>(
        `WITH RECURSIVE session_tree(id) AS (
           SELECT id FROM sessions WHERE id = ? AND user_id = ?
           UNION ALL
           SELECT child.id FROM sessions child
             JOIN session_tree tree ON child.team_parent_session_id = tree.id
            WHERE +child.user_id = ?
         )
         SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN h.state IN ('failed', 'cancelled') THEN 1 ELSE 0 END) AS failedOrCancelled
         FROM handoff_records h
        WHERE h.user_id = ?
          AND (
            h.from_session_id IN (SELECT id FROM session_tree)
            OR h.to_session_id IN (SELECT id FROM session_tree)
          )`,
        [reception.id, reception.user_id, reception.user_id, reception.user_id],
      );
      const total = terminalRow?.total ?? 0;
      const failedOrCancelled = terminalRow?.failedOrCancelled ?? 0;

      // 重置 reception substate，解除前端死锁。
      setSubstate({
        sessionId: reception.id,
        substate: 'idle',
        userId: reception.user_id,
        roleLayer: 'reception',
      });
      sqliteRun(
        `UPDATE sessions
            SET state_status = 'idle',
                updated_at = datetime('now')
          WHERE id = ? AND user_id = ?`,
        [reception.id, reception.user_id],
      );

      // 写一条用户可见反馈（只在「派发过但全部终止」且含失败/取消时提示重试，
      // 避免对正常完成的任务也刷无谓提示）。
      if (total > 0 && failedOrCancelled > 0) {
        try {
          const { appendSessionMessageV2 } = await import('../../message/message-v2-adapter.js');
          appendSessionMessageV2({
            sessionId: reception.id,
            userId: reception.user_id,
            role: 'assistant',
            agentId: 'interaction-agent',
            content: [
              {
                type: 'text',
                text: '团队的下游任务已全部结束，但其中有失败或被取消的环节，任务未能正常完成。你可以查看详情后重试或调整需求。',
              },
            ],
            clientRequestId: null,
          });
        } catch (ackErr) {
          logGatewayWarn(
            `[watcher] reception 死锁兜底反馈写入失败（${reception.id}）：${ackErr instanceof Error ? ackErr.message : String(ackErr)}`,
          );
        }
        recordTeamRuntimeIncident({
          category: 'handoff_failure',
          code: 'reception-awaiting-downstream-deadlock',
          context: { receptionSessionId: reception.id, totalHandoffs: total, failedOrCancelled },
          message: 'reception 停在 awaiting_downstream 但下游链已全部终止',
          severity: 'warning',
          timestamp: Date.now(),
          userId: reception.user_id,
        });
      }
    } catch (err) {
      logGatewayWarn(
        `[watcher] reception ${reception.id} awaiting_downstream 兜底失败，跳过：${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }
}
