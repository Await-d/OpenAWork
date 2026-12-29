/**
 * reception-supersede — 中止在途团队链路，为「用户新观点取代旧方案」让路。
 *
 * 与 `session/session-turn-rollback.ts` 的区别：回退是**硬删**该回合消息与团队记录；
 * 这里只做**取消**——旧 handoff 收敛为 `cancelled`（保留审计与失败原因），下游会话
 * 注入 cancel_signal + 停流 + 置 cancelled + 作废待审批/待回答，让正在执行的 LLM
 * 回合在下一个 round 边界收尾，然后 reception 可以立刻按新意图重新编排。
 *
 * 根会话（reception）**不注入 cancel_signal**：它马上要进入新一轮编排，残留的
 * pending cancel_signal 会被 inbound-delivery-dispatcher 的「控制信号优先」门控挡住，
 * 导致新输入延迟甚至看起来没反应。根会话只停掉可能仍在跑的流并作废待处理交互。
 */

import { cancelTeamRuntimeTree } from '../../team/team-runtime-control-store.js';
import { getHandoff } from '../store/handoff-store.js';
import { submitInboundMessage } from '../store/inbound-store.js';
import { setSubstate } from '../store/substate-store.js';
import { publishHandoffEvent } from '../bus/team-events-bus.js';
import { logTeamAudit } from '../../team/team-audit-store.js';
import { stopAllInFlightStreamRequestsForSession } from '../../routes/stream-cancellation.js';
import {
  cancelPendingPermissionRequestsForSession,
  cancelPendingQuestionRequestsForSession,
} from '../../session/session-pending-interaction-cleanup.js';
import { expireActionableNotificationsForSession } from '../../session/notification-store.js';
import { logGatewayWarn } from '../../infra/gateway-logger.js';

export type SupersedeActiveTeamWorkReason = 'superseded-by-new-intent' | 'cancelled-by-user';

export interface SupersedeActiveTeamWorkResult {
  cancelledHandoffIds: string[];
  treeSessionIds: string[];
  cancelledPermissions: number;
  cancelledQuestions: number;
}

export async function supersedeActiveTeamWork(input: {
  userId: string;
  receptionSessionId: string;
  reason: SupersedeActiveTeamWorkReason;
  clientRequestId?: string | null;
}): Promise<SupersedeActiveTeamWorkResult | null> {
  const tree = cancelTeamRuntimeTree({
    rootSessionId: input.receptionSessionId,
    userId: input.userId,
  });
  if (!tree) {
    return null;
  }

  const rootSessionId = input.receptionSessionId;
  let cancelledPermissions = 0;
  let cancelledQuestions = 0;

  // 只处理「本次真的被取消的 handoff 的目标会话」+ 根会话：不能把树里早已完成
  // 的历史层会话也置成 cancelled（会污染 UI，还会让旧会话上残留无 TTL 的
  // cancel_signal；虽然它们因 substate=cancelled 不再被复用，仍是不必要的副作用）。
  const cancelledRecords = tree.cancelledHandoffIds
    .map((handoffId) => getHandoff({ userId: input.userId, handoffId }))
    .filter((record): record is NonNullable<typeof record> => record !== null);
  const affectedSessionIds = new Set<string>([rootSessionId]);
  for (const record of cancelledRecords) {
    if (record.toSessionId) {
      affectedSessionIds.add(record.toSessionId);
    }
  }
  const orderedSessionIds = [
    ...tree.treeSessionIds.filter((sessionId) => affectedSessionIds.has(sessionId)),
    ...[...affectedSessionIds].filter((sessionId) => !tree.treeSessionIds.includes(sessionId)),
  ];

  for (const sessionId of orderedSessionIds) {
    const isRoot = sessionId === rootSessionId;
    if (!isRoot) {
      try {
        submitInboundMessage({
          userId: input.userId,
          toSessionId: sessionId,
          fromRoleLayer: 'system',
          messageType: 'cancel_signal',
          payload: { reason: input.reason, rootSessionId },
        });
      } catch (err) {
        logGatewayWarn(
          `[reception-supersede] cancel_signal 注入失败（${sessionId}）：${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
    try {
      await stopAllInFlightStreamRequestsForSession({ sessionId, userId: input.userId });
    } catch (err) {
      logGatewayWarn(
        `[reception-supersede] 停流失败（${sessionId}）：${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    if (!isRoot) {
      try {
        setSubstate({ sessionId, substate: 'cancelled', userId: input.userId });
      } catch (err) {
        logGatewayWarn(
          `[reception-supersede] setSubstate('cancelled') 失败（${sessionId}）：${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }

    const permissions = cancelPendingPermissionRequestsForSession({
      sessionId,
      userId: input.userId,
    });
    const questions = cancelPendingQuestionRequestsForSession({
      sessionId,
      userId: input.userId,
    });
    cancelledPermissions += permissions;
    cancelledQuestions += questions;
    if (permissions > 0 || questions > 0) {
      try {
        expireActionableNotificationsForSession({ sessionId, userId: input.userId });
      } catch (err) {
        logGatewayWarn(
          `[reception-supersede] 待办通知收口失败（${sessionId}）：${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
  }

  for (const record of cancelledRecords) {
    publishHandoffEvent({
      type: 'handoff.cancelled',
      record,
      payload: { reason: input.reason },
    });
  }

  try {
    logTeamAudit({
      action: 'handoff_control',
      actorUserId: input.userId,
      clientRequestId: input.clientRequestId ?? null,
      detail: JSON.stringify({
        action: 'supersede-active-work',
        rootSessionId,
        reason: input.reason,
        cancelledHandoffIds: tree.cancelledHandoffIds,
        treeSessionIds: tree.treeSessionIds,
        cancelledPermissions,
        cancelledQuestions,
      }),
      entityId: rootSessionId,
      entityType: 'session',
      sessionId: rootSessionId,
      summary: `supersede active work: root=${rootSessionId.slice(0, 8)} handoffs=${tree.cancelledHandoffIds.length} sessions=${tree.treeSessionIds.length}`,
      userId: input.userId,
    });
  } catch (err) {
    logGatewayWarn(
      `[reception-supersede] 审计日志写入失败（不阻塞）：${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }

  return {
    cancelledHandoffIds: tree.cancelledHandoffIds,
    treeSessionIds: tree.treeSessionIds,
    cancelledPermissions,
    cancelledQuestions,
  };
}
