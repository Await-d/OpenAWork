/**
 * 团队页文件变更 / 源代码管理 tab 的刷新信号。
 *
 * 变更面板需要「何时重新拉取文件变更」的统一口径，本 hook 把它收敛成一个自增
 * 的 `revision` 计数，消费方（`TeamFileChangesTab`）把它与本地 mutation tick 相加
 * 后传给共享层的 `useReviewPanelFileChanges` / `ReviewPanelTab`。
 *
 * 触发源：
 *   1. 会话切换（`sessionId` 变化，忽略首次挂载）
 *   2. 会话运行态从 running / paused 落回非运行态（一轮结束，文件可能已变化）
 *   3. 页面回到前台（`visibilitychange` → visible）
 *   4. 通知通道的 `workspace.files.changed` 事件（按 workspaceRoot 过滤，300ms 去抖）
 *   5. 通知通道的 `session.review.changed` 事件（按 sessionId 过滤）：其他端提交的审查
 *      决定 / 块回滚即时刷新，不再等 20s 轮询
 *   6. `enabled` 期间的 20s 兜底轮询
 *
 * 所有监听器 / 定时器在卸载或依赖变化时清理，不留下悬挂回调。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { subscribeNotificationEvents } from '../../../../stores/notification-events.js';

/** 兜底轮询间隔（ms）。 */
export const REVISION_POLL_MS = 20_000;

/** 工作区文件变化事件的去抖窗口（ms）。 */
export const WORKSPACE_FILES_CHANGED_DEBOUNCE_MS = 300;

const BUSY_SESSION_STATUSES: ReadonlySet<string> = new Set(['running', 'paused']);

function isBusySessionStatus(status: string | null): boolean {
  return status !== null && BUSY_SESSION_STATUSES.has(status);
}

export interface UseTeamReviewRevisionInput {
  readonly enabled: boolean;
  readonly sessionId: string | null;
  readonly workspacePath: string | null;
  readonly sessionStatus: string | null;
}

export function useTeamReviewRevision({
  enabled,
  sessionId,
  workspacePath,
  sessionStatus,
}: UseTeamReviewRevisionInput): number {
  const [revision, setRevision] = useState(0);
  const bump = useCallback(() => {
    setRevision((previous) => previous + 1);
  }, []);

  // 1. 会话切换：忽略首次挂载（ref 以当前 sessionId 初始化）。
  const previousSessionIdRef = useRef(sessionId);
  useEffect(() => {
    const previousSessionId = previousSessionIdRef.current;
    previousSessionIdRef.current = sessionId;
    if (!enabled || previousSessionId === sessionId) {
      return;
    }
    bump();
  }, [bump, enabled, sessionId]);

  // 2. 运行态从 running / paused 落回非运行态。
  const previousSessionStatusRef = useRef(sessionStatus);
  useEffect(() => {
    const previousStatus = previousSessionStatusRef.current;
    previousSessionStatusRef.current = sessionStatus;
    if (!enabled) {
      return;
    }
    if (isBusySessionStatus(previousStatus) && !isBusySessionStatus(sessionStatus)) {
      bump();
    }
  }, [bump, enabled, sessionStatus]);

  // 3. 页面回到前台。
  useEffect(() => {
    if (!enabled || typeof document === 'undefined') {
      return undefined;
    }
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        bump();
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange);
  }, [bump, enabled]);

  // 4. 工作区文件变化事件：按 workspaceRoot 过滤 + 300ms 去抖。
  useEffect(() => {
    if (!enabled || !workspacePath) {
      return undefined;
    }
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    const unsubscribe = subscribeNotificationEvents({
      onWorkspaceFilesChanged: (event) => {
        if (event.workspaceRoot !== workspacePath) {
          return;
        }
        if (debounceTimer !== null) {
          clearTimeout(debounceTimer);
        }
        debounceTimer = setTimeout(() => {
          debounceTimer = null;
          bump();
        }, WORKSPACE_FILES_CHANGED_DEBOUNCE_MS);
      },
    });
    return () => {
      unsubscribe();
      if (debounceTimer !== null) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
    };
  }, [bump, enabled, workspacePath]);

  // 5. 审查决定 / 块回滚广播：同会话的其他端（含共享协作者）提交后即时刷新。
  useEffect(() => {
    if (!enabled || !sessionId) {
      return undefined;
    }
    const unsubscribe = subscribeNotificationEvents({
      onSessionReviewChanged: (event) => {
        if (event.sessionId !== sessionId) {
          return;
        }
        bump();
      },
    });
    return unsubscribe;
  }, [bump, enabled, sessionId]);

  // 6. enabled 期间 20s 兜底轮询。
  useEffect(() => {
    if (!enabled) {
      return undefined;
    }
    const intervalTimer = setInterval(bump, REVISION_POLL_MS);
    return () => clearInterval(intervalTimer);
  }, [bump, enabled]);

  return revision;
}
