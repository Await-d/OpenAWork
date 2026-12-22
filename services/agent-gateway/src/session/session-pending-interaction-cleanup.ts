/**
 * 会话待处理交互（权限审批 / 提问）的按会话清理原语。
 *
 * 叶子模块：只依赖 infra / session 事件与 permission contract，**不依赖任何路由模块**
 * （`routes/permissions.ts` 静态导入 `routes/stream.ts`，后者又经 tool-sandbox 回到
 * 任务后台层——把原语留在路由里会让 `task-background.ts` 陷入运行时环）。
 *
 * 供 `stop-child-sessions`、单任务取消路由与 `cancelBackgroundTaskEntry` 共用，
 * 语义与原先定义在 routes 中的实现完全一致：把该会话 `pending` / `deciding` 的
 * 权限请求置为 `rejected`、提问请求置为 `dismissed`，并逐条发布对应事件。
 */

import { sqliteAll, sqliteGet, sqliteRunWithChanges } from '../infra/db.js';
import { parsePermissionRequestClientRequestId } from '../permission/permission-contract.js';
import { createPermissionRepliedEvent } from './session-permission-events.js';
import { createQuestionRepliedEvent } from './session-question-events.js';
import { publishSessionRunEvent } from './session-run-events.js';

interface PendingInteractionRequestRow {
  id: string;
  request_payload_json: string | null;
}

function sessionOwnedByUser(sessionId: string, userId: string): boolean {
  const row = sqliteGet<{ id: string }>(
    'SELECT id FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
    [sessionId, userId],
  );
  return Boolean(row);
}

function parseQuestionRequestClientRequestId(payloadJson: string | null): string | null {
  if (!payloadJson) {
    return null;
  }
  try {
    const parsed = JSON.parse(payloadJson) as Record<string, unknown>;
    return typeof parsed['clientRequestId'] === 'string' ? parsed['clientRequestId'] : null;
  } catch {
    return null;
  }
}

/**
 * 按会话把 pending/deciding 权限请求置为终态（rejected）——停止 / 取消子代理专用原语。
 *
 * 与 `cancelPendingPermissionRequestsByClientRequest` 的区别（因此不可复用）：
 * - 不做回合筛选，直接清扫该会话全部待处理权限请求；
 * - `deciding`（父代理自动决策进行中）也必须一并作废，否则被停止的子会话会永远停在 paused；
 * - 不触碰 team resume 注册（停止子代理不等价于回退回合）。
 *
 * 返回被置终态的请求数；无匹配行时返回 0（重复调用幂等）。
 */
export function cancelPendingPermissionRequestsForSession(input: {
  sessionId: string;
  userId: string;
}): number {
  if (!sessionOwnedByUser(input.sessionId, input.userId)) {
    return 0;
  }

  const requests = sqliteAll<PendingInteractionRequestRow>(
    `SELECT id, request_payload_json
       FROM permission_requests
      WHERE session_id = ? AND status IN ('pending', 'deciding')
      ORDER BY created_at ASC`,
    [input.sessionId],
  );

  let transitionedCount = 0;
  for (const request of requests) {
    const changes = sqliteRunWithChanges(
      `UPDATE permission_requests
          SET status = 'rejected', decision = 'reject', updated_at = datetime('now')
        WHERE id = ? AND session_id = ? AND status IN ('pending', 'deciding')`,
      [request.id, input.sessionId],
    );
    if (changes === 0) {
      continue;
    }

    transitionedCount += changes;
    const requestClientRequestId = parsePermissionRequestClientRequestId(
      request.request_payload_json,
    );
    publishSessionRunEvent(
      input.sessionId,
      createPermissionRepliedEvent({ requestId: request.id, decision: 'reject' }),
      requestClientRequestId ? { clientRequestId: requestClientRequestId } : undefined,
    );
  }

  return transitionedCount;
}

/**
 * 按会话把 pending/deciding 提问请求置为终态（dismissed）——停止 / 取消子代理专用原语。
 *
 * 与 `cancelPendingQuestionRequestsByClientRequest` 的区别（因此不可复用）：
 * - 不做回合筛选，直接清扫该会话全部待处理提问请求；
 * - `deciding`（父代理自动决策进行中）也必须一并作废，否则被停止的子会话会永远停在 paused；
 * - 不触动 team resume 注册（停止子代理不等价于回退回合）。
 *
 * 返回被置终态的请求数；无匹配行时返回 0（重复调用幂等）。
 */
export function cancelPendingQuestionRequestsForSession(input: {
  sessionId: string;
  userId: string;
}): number {
  const requests = sqliteAll<PendingInteractionRequestRow>(
    `SELECT id, request_payload_json
       FROM question_requests
      WHERE session_id = ? AND user_id = ? AND status IN ('pending', 'deciding')
      ORDER BY created_at ASC`,
    [input.sessionId, input.userId],
  );

  let transitionedCount = 0;
  for (const request of requests) {
    const changes = sqliteRunWithChanges(
      `UPDATE question_requests
          SET status = 'dismissed', updated_at = datetime('now')
        WHERE id = ? AND session_id = ? AND status IN ('pending', 'deciding')`,
      [request.id, input.sessionId],
    );
    if (changes === 0) {
      continue;
    }

    transitionedCount += changes;
    const requestClientRequestId = parseQuestionRequestClientRequestId(
      request.request_payload_json,
    );
    publishSessionRunEvent(
      input.sessionId,
      createQuestionRepliedEvent({ requestId: request.id, status: 'dismissed' }),
      requestClientRequestId ? { clientRequestId: requestClientRequestId } : undefined,
    );
  }

  return transitionedCount;
}
