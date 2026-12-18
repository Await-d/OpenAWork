import { randomUUID } from 'node:crypto';
import { logGatewayWarn } from '../infra/gateway-logger.js';
import {
  createNotification,
  expireSessionCheckpointBlockedNotificationsForSession,
  SESSION_CHECKPOINT_BLOCKED_NOTIFICATION_EVENT_TYPE,
} from './notification-store.js';
import type { SessionCheckpointRecord } from './session-workspace-metadata.js';

function buildDedupeKey(sessionId: string): string {
  return `${SESSION_CHECKPOINT_BLOCKED_NOTIFICATION_EVENT_TYPE}:${sessionId}`;
}

/**
 * 把 checkpoint 的 blocked 状态同步到铃铛。
 *
 * 只有 `blocked` 进 actionable；其他阶段只是进度播报，不占红点。收口有两条：
 * 离开 blocked（这里显式 expire）与会话终止（通用 `expireActionableNotificationsForSession`）。
 *
 * 本函数跑在 checkpoint 主写入路径上，**任何失败都只能 warn**：提醒是附属品，
 * 不能反过来让 agent 的进度上报失败。
 */
export function syncSessionCheckpointBlockedNotification(input: {
  checkpoint: SessionCheckpointRecord;
  sessionId: string;
  userId: string;
}): void {
  try {
    if (input.checkpoint.phase !== 'blocked') {
      expireSessionCheckpointBlockedNotificationsForSession({
        sessionId: input.sessionId,
        userId: input.userId,
      });
      return;
    }

    const blockedReason = input.checkpoint.blockedReason?.trim() || '未说明原因';
    createNotification({
      body: `当前进展：${input.checkpoint.note}\n阻塞原因：${blockedReason}\n回到会话处理后再继续。`,
      dedupeKey: buildDedupeKey(input.sessionId),
      eventType: SESSION_CHECKPOINT_BLOCKED_NOTIFICATION_EVENT_TYPE,
      id: randomUUID(),
      kind: 'actionable',
      sessionId: input.sessionId,
      title: '会话受阻，需要你处理',
      userId: input.userId,
    });
  } catch (error) {
    logGatewayWarn(
      `[session-checkpoint] 同步受阻提醒失败（session=${input.sessionId}）：${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}
