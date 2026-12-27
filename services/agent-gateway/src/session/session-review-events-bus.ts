/**
 * 会话审查变更总线（in-process）。
 *
 * 为什么需要它：审查决定 / 块级回滚落库后，其他端（同一用户的另一个窗口、共享会话的
 * 协作者）没有任何通道能立刻知道「文件变更被处理了」——只能等 20s 兜底轮询或页面
 * 重新可见。这条总线把延迟压到毫秒级：收到脏标记的端重新拉一次 file-changes。
 *
 * 设计口径（与 `workspace-files-events-bus` / `composer-queue-events-bus` 同构）：
 *  - 纯发布订阅，**不持久化、不重放**。断线期间的事件必然丢失，一致性由 20s 轮询 /
 *    可见性刷新兜底。
 *  - 广播只是**脏标记**，不携带任何 diff 内容（只有 sessionId + reason）。
 *  - 按 `userId` 定向：owner 本人 + 该会话的共享接收者（`session_shares` 里能对上
 *    `users.email` 的账号）。用户之间互不可见，订阅方按 `userId` 过滤。
 */

import { sqliteAll } from '../infra/db.js';

export type SessionReviewChangeReason = 'review_decided' | 'block_reverted';

export interface SessionReviewChangedEvent {
  reason: SessionReviewChangeReason;
  sessionId: string;
  timestamp: number;
  type: 'session.review.changed';
  userId: string;
}

export type SessionReviewEventsListener = (event: SessionReviewChangedEvent) => void;

export interface SessionReviewEventsBusStats {
  listenerCount: number;
  listenerErrorCount: number;
  publishedCount: number;
}

class SessionReviewEventsBus {
  private listenerErrorCount = 0;
  private listeners = new Set<SessionReviewEventsListener>();
  private publishedCount = 0;

  publish(event: SessionReviewChangedEvent): void {
    this.publishedCount += 1;
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // 单个订阅者抛错不得让整条链断掉——在场其他客户端仍需收到事件。
        // 刻意不引 logger：本模块被 HTTP 写路由同步引用，避免请求路径上引入额外依赖。
        this.listenerErrorCount += 1;
      }
    }
  }

  subscribe(listener: SessionReviewEventsListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  stats(): SessionReviewEventsBusStats {
    return {
      listenerCount: this.listeners.size,
      listenerErrorCount: this.listenerErrorCount,
      publishedCount: this.publishedCount,
    };
  }

  /** 仅供测试 / 重启时清理用。运行时不要主动调用。 */
  __clearForTesting(): void {
    this.listeners.clear();
    this.listenerErrorCount = 0;
    this.publishedCount = 0;
  }
}

const bus = new SessionReviewEventsBus();

/**
 * 共享会话的接收者 userId 列表（按 `users.email` 对 `team_members.email` 匹配）。
 *
 * 只包含「有账号」的接收者：没有账号的成员本来也收不到任何实时帧。
 */
function listSharedSessionRecipientUserIds(sessionId: string): string[] {
  return sqliteAll<{ id: string }>(
    `SELECT DISTINCT u.id AS id
     FROM session_shares ss
     JOIN team_members tm ON tm.id = ss.member_id
     JOIN users u ON lower(u.email) = lower(tm.email)
     WHERE ss.session_id = ?`,
    [sessionId],
  ).map((row) => row.id);
}

/**
 * 发布一次「该会话的文件审查状态变了」脏标记。
 *
 * 投递对象 = 会话 owner + 共享接收者。owner 的 `userId` 由调用方传入（写入行也落在
 * 该用户名下），避免在这里再查一次库。
 */
export function publishSessionReviewChanged(input: {
  ownerUserId: string;
  reason: SessionReviewChangeReason;
  sessionId: string;
}): void {
  const ownerUserId = input.ownerUserId.trim();
  if (ownerUserId.length === 0 || input.sessionId.trim().length === 0) {
    return;
  }
  const recipients = new Set<string>([ownerUserId]);
  try {
    for (const userId of listSharedSessionRecipientUserIds(input.sessionId)) {
      if (typeof userId === 'string' && userId.length > 0) {
        recipients.add(userId);
      }
    }
  } catch {
    // 共享关系表读失败不能影响 owner 的脏标记——广播是尽力而为的优化。
  }
  const timestamp = Date.now();
  for (const userId of recipients) {
    bus.publish({
      reason: input.reason,
      sessionId: input.sessionId,
      timestamp,
      type: 'session.review.changed',
      userId,
    });
  }
}

export function subscribeToSessionReviewEvents(listener: SessionReviewEventsListener): () => void {
  return bus.subscribe(listener);
}

export function getSessionReviewEventsBusStats(): SessionReviewEventsBusStats {
  return bus.stats();
}

export function __clearSessionReviewEventsBusForTesting(): void {
  bus.__clearForTesting();
}
