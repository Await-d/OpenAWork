import { sqliteAll, sqliteGet } from '../../infra/db.js';
import { logGatewayWarn } from '../../infra/gateway-logger.js';
import { publishHandoffEvent } from '../bus/team-events-bus.js';
import { cancelSupersededFailedHandoffs, getHandoff } from '../store/handoff-store.js';
import { resolveTeamRootSessionId } from '../../team/team-resume-context.js';

/**
 * 用户重新发消息开启新一轮规划时，自动作废旧链路遗留的 failed handoff：
 * 保留失败原因用于诊断，但状态收敛为 cancelled，避免长期计入 runtime health
 * 的 handoff_failure，或被「一键重试可恢复失败」按旧 payload 误重派。
 */
export function supersedeFailedHandoffsForNewRound(input: {
  userId: string;
  receptionSessionId: string;
  clientRequestId: string;
}): void {
  try {
    const sessionRow = sqliteGet<{ metadata_json: string | null }>(
      `SELECT metadata_json FROM sessions WHERE id = ? AND user_id = ? LIMIT 1`,
      [input.receptionSessionId, input.userId],
    );
    const rootSessionId =
      resolveTeamRootSessionId({
        metadataJson: sessionRow?.metadata_json ?? null,
        sessionId: input.receptionSessionId,
        userId: input.userId,
      }) ?? input.receptionSessionId;
    const cancelledIds = cancelSupersededFailedHandoffs({
      userId: input.userId,
      rootSessionId,
      exceptClientRequestId: input.clientRequestId,
    });
    for (const handoffId of cancelledIds) {
      const record = getHandoff({ userId: input.userId, handoffId });
      if (!record) {
        continue;
      }
      publishHandoffEvent({
        type: 'handoff.cancelled',
        record,
        payload: { reason: 'superseded-by-new-round' },
      });
    }
  } catch (err) {
    logGatewayWarn(
      `[reception-orchestrator] 清理上一轮 failed handoff 失败：${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

/**
 * 检查 reception session 是否已有活跃的 handoff（pending/claimed/running）。
 * 有的话就跳过，避免一次输入触发多个并行 c 链路。
 */
export function hasActiveHandoffFor(receptionSessionId: string): boolean {
  // 只看 reception 自己发出的 handoff：下游 PM1→PM2 / executor 活跃时，
  // 用户「继续」或升级流程仍可创建续接 handoff（既有续接语义，见
  // `仅 executor handoff 活跃时，续接回溯历史 intake` 与「升级时从当前进度续接」）。
  const rows = sqliteAll<{ id: string }>(
    `SELECT id FROM handoff_records
     WHERE from_session_id = ?
       AND state IN ('pending', 'claimed', 'running')
     LIMIT 1`,
    [receptionSessionId],
  );
  return rows.length > 0;
}

/**
 * 检查 reception 会话的整个团队子树（pm1 / pm2 / executor / reviewer）是否还有
 * 活跃 handoff。用于阻止「新工作意图」在下游仍在执行时并行再起一条工作流。
 * 与 `hasActiveHandoffFor` 不同：后者只用于续接/升级既有工作的判断。
 */
export function hasActiveTeamWorkForReception(receptionSessionId: string): boolean {
  // 从活跃 handoff 的端点会话沿 parent 链向上回溯（UNION 去重同时防脏数据环）：
  // 若链路经过该 reception 会话，说明它的子树里仍有活跃工作。只遍历活跃端点，
  // 比从 reception 向下展开整棵会话树更省（该函数在每次入站编排时都会调用）。
  const rows = sqliteAll<{ id: string }>(
    `WITH RECURSIVE ancestors(id) AS (
       SELECT from_session_id FROM handoff_records
        WHERE state IN ('pending', 'claimed', 'running') AND from_session_id IS NOT NULL
       UNION
       SELECT to_session_id FROM handoff_records
        WHERE state IN ('pending', 'claimed', 'running') AND to_session_id IS NOT NULL
       UNION
       SELECT s.team_parent_session_id FROM sessions s
         JOIN ancestors a ON s.id = a.id
        WHERE s.team_parent_session_id IS NOT NULL
     )
     SELECT a.id FROM ancestors a WHERE a.id = ? LIMIT 1`,
    [receptionSessionId],
  );
  return rows.length > 0;
}

/**
 * 列出所有子树内仍有活跃 handoff 的 reception 会话 id，供入站投递调度器避免
 * 在下游任务仍在执行时把 deferred 的用户消息提前重投成第二条工作流。
 */
export function listReceptionSessionsWithActiveTeamWork(): string[] {
  const rows = sqliteAll<{ id: string }>(
    `WITH RECURSIVE ancestors(id) AS (
       SELECT from_session_id FROM handoff_records
        WHERE state IN ('pending', 'claimed', 'running') AND from_session_id IS NOT NULL
       UNION
       SELECT to_session_id FROM handoff_records
        WHERE state IN ('pending', 'claimed', 'running') AND to_session_id IS NOT NULL
       UNION
       SELECT s.team_parent_session_id FROM sessions s
         JOIN ancestors a ON s.id = a.id
        WHERE s.team_parent_session_id IS NOT NULL
     )
     SELECT DISTINCT s.id
       FROM ancestors a
       JOIN sessions s ON s.id = a.id
      WHERE s.role_layer = 'reception'`,
  );
  return rows.map((row) => row.id);
}
