import type { DispatchDetail } from '@openAwork/shared';
import { sqliteGet } from '../infra/db.js';
import { logGatewayWarn } from '../infra/gateway-logger.js';
import { createNotification } from '../session/notification-store.js';
import { getDispatch } from './dispatch-store.js';

/**
 * 派工批次进入终态时写一条信息类通知。
 *
 * ## 为什么是 `informational`
 *
 * `resolveNotificationKind` 只把 `permission_asked` / `question_asked` 判为
 * `actionable`，其余一律 `informational` —— 与派工语义正合：结果播报是「告诉你
 * 跑完了」，不需要用户在铃铛里做动作。**故意不传 `kind`**：一旦显式传
 * `'actionable'`，`pendingActionableCount` 会把派工算进红点，而
 * `reconcileActionableNotifications` 又找不到对应的 `permission_requests` /
 * `question_requests` 行去消解它 —— 红点会一直亮到 TTL 过期。
 *
 * ## 为什么用 `dedupeKey`
 *
 * 批次可能被「重试 → 再跑一遍 → 再次全部终态」重复触达，且 `flushSettlements`
 * 在写库失败时会重试同一条结算。`dedupeKey = dispatch:<id>:done` 让同一派工的
 * 完成播报在**未读期间**只有一条（`createNotification` 命中即 upsert 刷新内容）。
 *
 * ## 失败只告警
 *
 * 通知是呈现层。写不进去时派工状态本身已经落库、页面轮询照样能看到结果，
 * 没有理由让一次通知失败去影响结算流程。
 */
export function notifyDispatchSettled(owner: string, dispatchId: string): void {
  let detail: DispatchDetail;
  try {
    detail = getDispatch(owner, dispatchId);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    logGatewayWarn(`[dispatch] 读取派工状态失败，跳过完成通知 dispatch=${dispatchId}：${reason}`);
    return;
  }

  // 草稿不该出现在这里（草稿没有 attempt、不会结算），但防御性跳过：
  // 给未确认的草稿播报「已完成」是纯误导。
  if (detail.status === 'draft') return;

  try {
    createNotification({
      id: `dispatch:${detail.id}:done`,
      userId: owner,
      // 来源会话可能已被删除。`notifications.session_id` 是
      // `REFERENCES sessions(id) ON DELETE CASCADE`，挂一个不存在的会话 id 会直接
      // 触发外键失败、整条通知写不进去。这里退化为「无锤点的总览通知」，
      // 而不是让通知消失——用户仍需要知道这批派工结束了。
      sessionId: resolveLiveSessionId(detail.originSessionId),
      eventType: DISPATCH_SETTLED_EVENT_TYPE,
      dedupeKey: `dispatch:${detail.id}:done`,
      title: buildTitle(detail),
      body: buildBody(detail),
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    logGatewayWarn(`[dispatch] 完成通知写入失败 dispatch=${dispatchId}：${reason}`);
  }
}

/**
 * 只回传仍然存在的会话 id。
 *
 * 见上方调用点注释：`notifications.session_id` 有外键，指向已删会话会让整条插入失败。
 * 查询失败时同样回 `null`（宁可不带锤点，也不要丢掉通知本身）。
 */
function resolveLiveSessionId(originSessionId: string | null | undefined): string | null {
  if (!originSessionId) return null;
  try {
    const row = sqliteGet<{ id: string }>('SELECT id FROM sessions WHERE id = ? LIMIT 1', [
      originSessionId,
    ]);
    return row ? originSessionId : null;
  } catch {
    return null;
  }
}

/**
 * 事件类型。不进 `ACTIONABLE_EVENT_TYPES`，因此天然是 `informational`。
 * 也不在 `NOTIFICATION_PREFERENCE_EVENT_TYPES` 里 —— 派工偏好开关属于后续阶段，
 * 当前按默认偏好播报。
 */
export const DISPATCH_SETTLED_EVENT_TYPE = 'dispatch_settled';

/** 标题要能一眼看出「成没成」，所以三种终态各有措辞，不做统一「已结束」。 */
function buildTitle(detail: DispatchDetail): string {
  switch (detail.status) {
    case 'succeeded':
      return `派工已完成：${detail.title}`;
    case 'partial':
      return `派工部分完成：${detail.title}`;
    case 'cancelled':
      return `派工已取消：${detail.title}`;
    case 'failed':
      return `派工失败：${detail.title}`;
    case 'interrupted':
      return `派工被中断：${detail.title}`;
    default:
      // running / queued 不该走到这里（终态才播报），保留兜底文案而不是抛错。
      return `派工状态更新：${detail.title}`;
  }
}

/**
 * 正文带上可核对的逐项统计。
 *
 * 只给「N/M 项完成」是不够的 —— 部分完成时用户最想知道「哪几项没成」，
 * 所以补一句失败项标题。标题超长时截断并计数，避免通知体无限膨胀。
 */
function buildBody(detail: DispatchDetail): string {
  const total = detail.total;
  const succeeded = detail.succeeded;
  const summary = `${succeeded}/${total} 个事项成功`;
  const failedTitles = detail.items
    .filter(({ attempts }) => {
      const latest = attempts[0];
      return latest !== undefined && latest.status !== 'succeeded';
    })
    .map(({ title }) => title);
  if (failedTitles.length === 0) return `${summary}，结果可在派工页查看。`;
  const shown = failedTitles.slice(0, 3).join('、');
  const rest = failedTitles.length > 3 ? ` 等 ${failedTitles.length} 项` : '';
  return `${summary}；未成功：${shown}${rest}。可在派工页重试。`;
}
