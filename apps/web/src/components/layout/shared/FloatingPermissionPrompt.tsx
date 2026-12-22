/**
 * Self-contained floating permission prompt.
 *
 * All permission-related state (pendingPermissions, reply status, error) lives
 * inside this component so that state changes here do NOT trigger a re-render
 * of the parent Layout (which contains the entire app route tree). This is the
 * primary fix for the page-wide lag that occurred when the permission popup
 * appeared — previously, `setPendingPermission` in Layout caused the 6000-line
 * ChatPage and all other children to re-render.
 *
 * 同一会话的多条待审批请求（批量工具 `batch` / `run_code`，或一轮里并行多个
 * 工具调用）会合并成一个弹窗展示，避免「批准一个又弹一个」的重复弹窗；单条
 * 请求仍走完整的 `PermissionPrompt`（带授权范围三档选择）。
 */

import { useState, useEffect, useCallback, useRef } from 'react';
import { useNavigate, useLocation } from 'react-router';
import {
  PermissionPrompt,
  resolveAlwaysScopeSelection,
  resolveScopeLevelPatterns,
} from '@openAwork/shared-ui';
import type { AlwaysScopeLevel, PermissionDecision } from '@openAwork/shared-ui';
import { createPermissionsClient, createSessionsClient } from '@openAwork/web-client';
import type { NotificationRecord, PendingPermissionRequest } from '@openAwork/web-client';
import { useAuthStore } from '../../../stores/auth/auth.js';
import { toolDisplayName } from '../../chat/tool-call/shared/tool-call-presentation.js';
import {
  connectNotificationEvents,
  disconnectNotificationEvents,
  requestNotificationEventsSnapshot,
  subscribeNotificationEvents,
} from '../../../stores/notification-events.js';
import {
  getSessionPendingInteractionSnapshot,
  requestCurrentSessionRefresh,
  requestSessionListRefresh,
  subscribeSessionPendingPermission,
} from '../../../utils/session/session-list-events.js';
import type { SessionPendingPermissionState } from '../../../utils/permission/pending-permission-state.js';
import { toSessionPendingPermissionStates } from '../../../utils/permission/pending-permission-state.js';
import { matchPendingPermissionForNotification } from '../../../utils/permission/permission-notification.js';
import {
  isPermissionReplyAlreadyHandled,
  replyPermissionRequest,
  resolvePermissionReplyError,
} from '../../../utils/permission/permission-reply.js';
import { resolvePermissionAlwaysOverride } from '../../../utils/permission/permission-scope.js';
import { toast } from '../../common/feedback/ToastNotification.js';
import { BatchPermissionPrompt } from './BatchPermissionPrompt.js';

/**
 * Callback to notify the parent Layout about pending permission state
 * changes — used only for the NavRail indicator dot, which is a trivial
 * boolean and does not warrant a full re-render of the Layout tree.
 */
export interface FloatingPermissionPromptProps {
  onPendingChange?: (hasPending: boolean) => void;
}

interface FloatingPermissionSessionTarget {
  route: string;
  sessionTitle?: string;
}

interface FloatingPermissionDecision {
  decision: PermissionDecision;
  requestId: string;
}

const EMPTY_PENDING_PERMISSIONS: SessionPendingPermissionState[] = [];

function stringArraysEqual(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  const left = a ?? [];
  const right = b ?? [];
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function arePendingPermissionStatesEqual(
  a: SessionPendingPermissionState,
  b: SessionPendingPermissionState,
): boolean {
  return (
    a.requestId === b.requestId &&
    a.targetSessionId === b.targetSessionId &&
    a.toolName === b.toolName &&
    a.scope === b.scope &&
    a.reason === b.reason &&
    a.riskLevel === b.riskLevel &&
    a.previewAction === b.previewAction &&
    a.codePreview === b.codePreview &&
    a.sessionTitle === b.sessionTitle &&
    stringArraysEqual(a.always, b.always) &&
    JSON.stringify(a.alwaysGroups ?? []) === JSON.stringify(b.alwaysGroups ?? [])
  );
}

function arePendingPermissionListsEqual(
  a: readonly SessionPendingPermissionState[],
  b: readonly SessionPendingPermissionState[],
): boolean {
  return (
    a.length === b.length &&
    a.every((item, index) => arePendingPermissionStatesEqual(item, b[index]!))
  );
}

/**
 * 稳定合并列表顺序：保留当前列表中仍存在条目的相对顺序，新出现的条目按服务端
 * 返回顺序追加到末尾。
 *
 * ChatPage 的流式列表是「新→旧」，而 `listPending` 返回「旧→新」；不做稳定化时，
 * 每次审批后的同步都会把列表整体翻转，弹窗里的条目会无端跳动。
 */
function stabilizePendingPermissionOrder(
  previous: readonly SessionPendingPermissionState[],
  next: readonly SessionPendingPermissionState[],
): SessionPendingPermissionState[] {
  if (previous.length === 0) return [...next];
  const nextById = new Map(next.map((item) => [item.requestId, item]));
  const ordered: SessionPendingPermissionState[] = [];
  for (const item of previous) {
    const updated = nextById.get(item.requestId);
    if (!updated) continue;
    ordered.push(updated);
    nextById.delete(item.requestId);
  }
  for (const item of next) {
    if (!nextById.has(item.requestId)) continue;
    ordered.push(item);
    nextById.delete(item.requestId);
  }
  return ordered;
}

/**
 * 合并旧列表里已解析出的会话标题：外部发布的新列表不带 `sessionTitle`，
 * 直接替换会让已解析出的标题闪烁消失。
 */
function preserveResolvedSessionTitles(
  previous: readonly SessionPendingPermissionState[],
  next: readonly SessionPendingPermissionState[],
): SessionPendingPermissionState[] {
  const previousById = new Map(previous.map((item) => [item.requestId, item]));
  return next.map((item) => {
    if (item.sessionTitle) return item;
    const title = previousById.get(item.requestId)?.sessionTitle;
    return title ? { ...item, sessionTitle: title } : item;
  });
}

function resolveSessionNavigationTarget(input: {
  metadataJson?: string;
  roleLayer?: string | null;
  sessionId: string;
  title?: string;
}): FloatingPermissionSessionTarget {
  if (typeof input.roleLayer === 'string' && input.roleLayer.trim().length > 0) {
    try {
      const parsed = input.metadataJson
        ? (JSON.parse(input.metadataJson) as Record<string, unknown>)
        : null;
      const teamWorkspaceId =
        typeof parsed?.['teamWorkspaceId'] === 'string' ? parsed['teamWorkspaceId'] : null;
      if (teamWorkspaceId && teamWorkspaceId.trim().length > 0) {
        return {
          route: `/team/${teamWorkspaceId}?sessionId=${encodeURIComponent(input.sessionId)}`,
          ...(input.title?.trim() ? { sessionTitle: input.title.trim() } : {}),
        };
      }
    } catch {
      // ignore malformed metadata and fall through to chat route
    }
  }

  return {
    route: `/chat/${input.sessionId}`,
    ...(input.title?.trim() ? { sessionTitle: input.title.trim() } : {}),
  };
}

/**
 * 快照里是否真的存在「等待权限」待办。
 *
 * 用于把「切换会话的 null 广播」变成零成本操作:缓存里没有任何待审批项时,切换会话
 * 只是「无事发生」,连一次 WS 快照往返都可以省掉——这正是「不再每次切会话就发请求」的落点。
 */
function hasPendingPermissionNotification(notifications: readonly NotificationRecord[]): boolean {
  return notifications.some(
    (notification) =>
      notification.eventType === 'permission_asked' && Boolean(notification.sessionId),
  );
}

/**
 * 悬浮权限卡片决策的统一包装：`run` 全流程留在 try 内，catch 交给 `onError`，finally 收尾。
 *
 * 必须留在模块级：React Compiler 1.0.0 不支持 `try/catch` 的 finally 子句，也不支持 try 内的
 * 值块（`...(cond ? … : {})`、三元）。语义逐字照搬。
 */
async function runFloatingPermissionDecisionOnce(ctx: {
  onError: (error: unknown) => void;
  onFinally: () => void;
  run: () => Promise<void>;
}): Promise<void> {
  try {
    await ctx.run();
  } catch (error) {
    ctx.onError(error);
  } finally {
    ctx.onFinally();
  }
}

/**
 * 逐条提交同一批权限请求的决策。
 *
 * 串行而非并发：同一会话的 `reply` 会触发续跑与级联放行/拒绝，并发提交会让
 * 网关的级联逻辑互相踩踏（后到的请求可能刚好被前一条级联处理掉）。先处理的
 * 「拒绝」会在网关级联拒绝其余 pending，后续请求返回 409 属预期结果，按成功
 * 处理并继续；只有真正的网络 / 服务端错误才记为失败。
 */
async function replyPermissionRequestsInBatch(ctx: {
  accessToken: string;
  decision: 'once' | 'reject';
  gatewayUrl: string;
  onResolved: (requestId: string) => void;
  permissions: readonly SessionPendingPermissionState[];
  sessionId: string;
}): Promise<void> {
  let firstError: unknown = null;
  for (const permission of ctx.permissions) {
    try {
      await replyPermissionRequest({
        decision: ctx.decision,
        requestId: permission.requestId,
        gatewayUrl: ctx.gatewayUrl,
        sessionId: ctx.sessionId,
        token: ctx.accessToken,
      });
      ctx.onResolved(permission.requestId);
    } catch (error) {
      if (isPermissionReplyAlreadyHandled(error)) {
        ctx.onResolved(permission.requestId);
        continue;
      }
      if (firstError === null) {
        firstError = error;
      }
    }
  }
  if (firstError !== null) {
    throw firstError;
  }
}

export function FloatingPermissionPrompt({ onPendingChange }: FloatingPermissionPromptProps) {
  const accessToken = useAuthStore((s) => s.accessToken);
  const gatewayUrl = useAuthStore((s) => s.gatewayUrl);
  const navigate = useNavigate();
  const location = useLocation();
  const currentChatSessionId = location.pathname.split('/chat/')[1]?.split('/')[0] ?? null;

  const [pendingPermissions, setPendingPermissions] =
    useState<SessionPendingPermissionState[]>(EMPTY_PENDING_PERMISSIONS);
  const [replyPendingDecision, setReplyPendingDecision] =
    useState<FloatingPermissionDecision | null>(null);
  const [batchPendingDecision, setBatchPendingDecision] = useState<'once' | 'reject' | null>(null);
  const [replyError, setReplyError] = useState<string | null>(null);
  const [sessionTarget, setSessionTarget] = useState<FloatingPermissionSessionTarget | null>(null);

  const pendingPermissionsRef = useRef<SessionPendingPermissionState[]>(EMPTY_PENDING_PERMISSIONS);
  /**
   * 本地已明确处理掉的请求（requestId → sessionId；成功回复 / 404 / 409 关闭）。
   *
   * 审批后对齐 `listPending` 是异步的：请求在途期间到达又被处理掉的条目，不在
   * 发起时的 `startIds` 里，却可能出现在稍后返回的旧响应里。没有这份记录，旧
   * 响应会把已处理条目重新弹回弹窗。服务端确认不再包含该 id 后即清理，避免无限增长；
   * 记录 sessionId 使清理只作用于该会话自己的响应，不误删其它会话的已处理记录。
   */
  const locallyResolvedRequestIdsRef = useRef<Map<string, string>>(new Map());
  const sessionTargetRef = useRef<FloatingPermissionSessionTarget | null>(null);
  const sessionTargetSessionIdRef = useRef<string | null>(null);
  const resolvingSessionTargetForRef = useRef<string | null>(null);
  /**
   * 最近一次 WS 快照里的通知列表(握手 / 重连 / 脏事件后主动索要都会刷新它)。
   *
   * 待审批恢复一律读这里,不再走 `GET /notifications?view=pending`——于是切换会话这条
   * 高频路径在「无事发生」时零网络往返,有变化时也走 WS 而非 HTTP。
   */
  const snapshotNotificationsRef = useRef<readonly NotificationRecord[]>([]);

  const resolveSessionTarget = useCallback(
    (sessionId: string) => {
      if (!accessToken) return;
      if (resolvingSessionTargetForRef.current === sessionId) return;
      if (sessionTargetRef.current && sessionTargetSessionIdRef.current === sessionId) return;
      resolvingSessionTargetForRef.current = sessionId;
      createSessionsClient(gatewayUrl)
        .get(accessToken, sessionId)
        .then((session) => {
          if (resolvingSessionTargetForRef.current === sessionId) {
            resolvingSessionTargetForRef.current = null;
          }
          if (pendingPermissionsRef.current[0]?.targetSessionId !== sessionId) {
            return;
          }
          const navigationTarget = resolveSessionNavigationTarget({
            sessionId,
            title: session?.title,
            roleLayer: session?.role_layer,
            metadataJson: session?.metadata_json,
          });
          sessionTargetRef.current = navigationTarget;
          sessionTargetSessionIdRef.current = sessionId;
          setSessionTarget(navigationTarget);
          if (!navigationTarget.sessionTitle) {
            return;
          }
          const next = pendingPermissionsRef.current.map((item) =>
            item.targetSessionId === sessionId && !item.sessionTitle
              ? { ...item, sessionTitle: navigationTarget.sessionTitle }
              : item,
          );
          if (!arePendingPermissionListsEqual(pendingPermissionsRef.current, next)) {
            pendingPermissionsRef.current = next;
            setPendingPermissions(next);
          }
        })
        .catch(() => {
          if (resolvingSessionTargetForRef.current === sessionId) {
            resolvingSessionTargetForRef.current = null;
          }
        });
    },
    [accessToken, gatewayUrl],
  );

  const updatePendingPermissions = useCallback(
    (incoming: SessionPendingPermissionState[]) => {
      const current = pendingPermissionsRef.current;
      // 本地已明确处理掉的请求不能被任何路径（广播 / 同步 / 握手恢复）写回列表。
      const resolvedIds = locallyResolvedRequestIdsRef.current;
      const filteredIncoming =
        resolvedIds.size > 0
          ? incoming.filter((item) => !resolvedIds.has(item.requestId))
          : incoming;
      const merged = preserveResolvedSessionTitles(
        current,
        stabilizePendingPermissionOrder(current, filteredIncoming),
      );
      if (arePendingPermissionListsEqual(current, merged)) {
        const firstExisting = merged[0];
        if (firstExisting && !sessionTargetRef.current) {
          resolveSessionTarget(firstExisting.targetSessionId);
        }
        return;
      }

      const previousSessionId = current[0]?.targetSessionId ?? null;
      const nextSessionId = merged[0]?.targetSessionId ?? null;
      pendingPermissionsRef.current = merged;
      setPendingPermissions(merged);

      if (merged.length === 0) {
        setReplyPendingDecision(null);
        setBatchPendingDecision(null);
        setReplyError(null);
        sessionTargetRef.current = null;
        sessionTargetSessionIdRef.current = null;
        setSessionTarget(null);
        return;
      }

      setReplyPendingDecision((active) =>
        active && merged.some((item) => item.requestId === active.requestId) ? active : null,
      );

      if (previousSessionId !== nextSessionId) {
        sessionTargetRef.current = null;
        sessionTargetSessionIdRef.current = null;
        setSessionTarget(null);
      }

      const first = merged[0];
      if (first) {
        resolveSessionTarget(first.targetSessionId);
      }
    },
    [resolveSessionTarget],
  );

  const removePendingPermission = useCallback(
    (requestId: string, sessionId: string) => {
      // 先记录再判断是否还在列表里：条目可能已被外部广播先移除，但本地回复已经
      // 确认（成功 / 404 / 409），后续迟到的旧响应同样不能把它弹回来。
      locallyResolvedRequestIdsRef.current.set(requestId, sessionId);
      const current = pendingPermissionsRef.current;
      if (!current.some((item) => item.requestId === requestId)) {
        return;
      }
      updatePendingPermissions(current.filter((item) => item.requestId !== requestId));
    },
    [updatePendingPermissions],
  );

  /**
   * 审批后拉一次该会话的权威待审批列表，对齐级联结果（同类别被覆盖的 pending
   * 请求会随「本会话允许 / 拒绝」一起被网关处理）。
   *
   * 本地已清空时直接跳过：此时没有可对齐的条目，也避免切走会话后迟到的响应把
   * 旧会话的请求重新弹出来。
   */
  const syncPendingPermissionsForSession = useCallback(
    async (sessionId: string): Promise<void> => {
      if (!accessToken) return;
      const remaining = pendingPermissionsRef.current;
      if (remaining.length === 0) return;
      if (remaining[0]?.targetSessionId !== sessionId) return;
      const requests = await createPermissionsClient(gatewayUrl).listPending(
        accessToken,
        sessionId,
      );
      if ((pendingPermissionsRef.current[0]?.targetSessionId ?? null) !== sessionId) {
        return;
      }
      // 请求在途期间可能已有新 pending 到达，或用户已处理掉部分条目：
      // 保留新出现的条目，不把本地刚移除的条目用旧响应重新弹回来。
      const startIds = new Set(remaining.map((item) => item.requestId));
      const current = pendingPermissionsRef.current;
      const currentIds = new Set(current.map((item) => item.requestId));
      const resolvedIds = locallyResolvedRequestIdsRef.current;
      const serverStates = toSessionPendingPermissionStates(requests).filter(
        (item) =>
          !resolvedIds.has(item.requestId) &&
          !(startIds.has(item.requestId) && !currentIds.has(item.requestId)),
      );
      for (const [requestId, resolvedSessionId] of [...resolvedIds]) {
        if (
          resolvedSessionId === sessionId &&
          !requests.some((request) => request.requestId === requestId)
        ) {
          resolvedIds.delete(requestId);
        }
      }
      const newlyArrived = current.filter((item) => !startIds.has(item.requestId));
      updatePendingPermissions([...serverStates, ...newlyArrived]);
    },
    [accessToken, gatewayUrl, updatePendingPermissions],
  );

  // Notify parent about pending state changes (for indicator dot)
  const prevHasPendingRef = useRef(false);
  useEffect(() => {
    const hasPending = pendingPermissions.length > 0;
    if (hasPending !== prevHasPendingRef.current) {
      prevHasPendingRef.current = hasPending;
      onPendingChange?.(hasPending);
    }
  }, [pendingPermissions, onPendingChange]);

  // Subscribe to permission events
  useEffect(() => {
    if (!accessToken) {
      // 登出即清空 WS 快照缓存,避免换账号后拿上一个账号的旧列表做「是否需要索要快照」的判断。
      snapshotNotificationsRef.current = [];
      updatePendingPermissions([]);
      return;
    }

    const snapshot = getSessionPendingInteractionSnapshot();
    const snapshotList = snapshot.pendingPermissionsBySession
      ? Array.from(snapshot.pendingPermissionsBySession.values())[0]
      : undefined;
    const snapshotFirst = Array.from(snapshot.pendingPermissionBySession.values())[0];
    const initialPendingPermissions =
      snapshotList && snapshotList.length > 0 ? snapshotList : snapshotFirst ? [snapshotFirst] : [];
    if (initialPendingPermissions.length > 0) {
      updatePendingPermissions(initialPendingPermissions);
    }

    let cancelled = false;
    const permissionsClient = createPermissionsClient(gatewayUrl);
    /**
     * 在途的 `hydrateFromUnreadNotifications` Promise,用于并发去重。
     *
     * 一次审批动作会同时点燃两条触发路径(`subscribeSessionPendingPermission` 的 null
     * 广播 + WS `onChange` 的落库事件),两者并发进入时守卫都还没生效;复用同一个在途
     * Promise 可把并发的 `listPending` 压成一次。
     */
    let hydrationInFlight: Promise<void> | null = null;

    /**
     * 从 WS 快照的通知列表里恢复待审批项。
     *
     * 数据只来自 WS:`seed` 是本次快照,缺省则读 `snapshotNotificationsRef` 中的最近快照,
     * 因此「刚连上就能弹出待审批」与「切换会话后恢复」都不需要额外一次 HTTP。
     */
    const hydrateFromUnreadNotifications = async (
      seed?: readonly NotificationRecord[],
    ): Promise<void> => {
      if (pendingPermissionsRef.current.length > 0) {
        return;
      }
      // 已有一次 hydrate 在途:复用它,避免并发重复发起 listPending。
      if (hydrationInFlight) {
        return hydrationInFlight;
      }

      const run = async (): Promise<void> => {
        const notifications = seed ?? snapshotNotificationsRef.current;
        if (cancelled || pendingPermissionsRef.current.length > 0) {
          return;
        }

        // 同一会话的多条 `permission_asked` 通知可能指向同一批 pending 请求；
        // 按会话缓存一次 `listPending`，避免重复请求，但不能跳过同会话的后续
        // 通知——第一条通知对应的请求可能已被处理，第二条才对应仍在等待的请求。
        const pendingRequestsBySession = new Map<string, PendingPermissionRequest[]>();
        for (const notification of notifications) {
          if (notification.eventType !== 'permission_asked') {
            continue;
          }
          const notificationSessionId = notification.sessionId;
          if (!notificationSessionId) {
            continue;
          }

          let pendingRequests = pendingRequestsBySession.get(notificationSessionId);
          if (!pendingRequests) {
            pendingRequests = await permissionsClient.listPending(
              accessToken,
              notificationSessionId,
            );
            pendingRequestsBySession.set(notificationSessionId, pendingRequests);
          }
          if (cancelled || pendingPermissionsRef.current.length > 0) {
            return;
          }

          const matched = matchPendingPermissionForNotification(notification, pendingRequests);
          if (!matched) {
            continue;
          }

          // 恢复前剔除本地已明确处理掉的请求：`listPending` 响应可能早于审批落库，
          // 直接把旧列表写回会让刚关闭的弹窗重新弹出。
          const resolvedIds = locallyResolvedRequestIdsRef.current;
          for (const [requestId, resolvedSessionId] of [...resolvedIds]) {
            if (
              resolvedSessionId === notificationSessionId &&
              !pendingRequests.some((request) => request.requestId === requestId)
            ) {
              resolvedIds.delete(requestId);
            }
          }
          const restored = toSessionPendingPermissionStates(pendingRequests).filter(
            (item) => !resolvedIds.has(item.requestId),
          );
          if (restored.length === 0) {
            continue;
          }

          // 批量工具 / 同轮多工具调用会在同一会话同时产生多条待审批请求：
          // 一次恢复该会话的全部 pending，而不是只恢复第一条、批准后再弹下一条。
          updatePendingPermissions(restored);
          return;
        }
      };

      hydrationInFlight = run().finally(() => {
        hydrationInFlight = null;
      });
      return hydrationInFlight;
    };

    connectNotificationEvents(gatewayUrl, accessToken);

    const unsubscribePendingPermission = subscribeSessionPendingPermission(
      (_sessionId, permission, permissions) => {
        const nextPermissions =
          Array.isArray(permissions) && permissions.length > 0
            ? permissions
            : permission
              ? [permission]
              : [];
        updatePendingPermissions(nextPermissions);
        if (
          nextPermissions.length === 0 &&
          hasPendingPermissionNotification(snapshotNotificationsRef.current)
        ) {
          // 切换会话 / 待办清空时广播 null。只有当 WS 快照里确实还存在待审批项时才需要行动,
          // 否则这是一次「无事发生」的切换,连一次 WS 往返都不必发。有则向 WS 再要一份最新
          // 快照——绝不读可能已过期的本地缓存,也绝不发 HTTP,避免把刚处理完的审批又弹回来。
          requestNotificationEventsSnapshot();
        }
      },
    );

    // 通知数据只走 WS:落库事件只带「脏标记 + 权威红点数」,列表内容由快照交付。
    const unsubscribeEvents = subscribeNotificationEvents({
      onChange: () => {
        requestNotificationEventsSnapshot();
      },
      // 握手 / 每次重连 / 每次主动索要后的全量快照——落缓存并直接复用,无需任何 HTTP。
      onSnapshot: (snapshot) => {
        snapshotNotificationsRef.current = snapshot.notifications;
        void hydrateFromUnreadNotifications(snapshot.notifications).catch(() => undefined);
      },
    });

    return () => {
      cancelled = true;
      unsubscribeEvents();
      unsubscribePendingPermission();
      disconnectNotificationEvents();
    };
  }, [accessToken, gatewayUrl, updatePendingPermissions]);

  const refreshAfterPermissionDecision = useCallback(
    (targetSessionId: string) => {
      if (currentChatSessionId) {
        requestCurrentSessionRefresh(currentChatSessionId);
      }
      requestCurrentSessionRefresh(targetSessionId);
      requestSessionListRefresh();
      window.setTimeout(() => {
        if (currentChatSessionId) {
          requestCurrentSessionRefresh(currentChatSessionId);
        }
        requestCurrentSessionRefresh(targetSessionId);
        requestSessionListRefresh();
      }, 2000);
    },
    [currentChatSessionId],
  );

  const handleDecision = useCallback(
    async (requestId: string, decision: PermissionDecision, scopeLevel?: AlwaysScopeLevel) => {
      const permission = pendingPermissionsRef.current.find((item) => item.requestId === requestId);
      if (!accessToken || !permission) {
        return;
      }

      const targetSessionId = permission.targetSessionId;
      const fallbackAlwaysOverride = resolvePermissionAlwaysOverride(permission);
      const defaultScopePatterns =
        decision === 'once' || decision === 'reject'
          ? []
          : resolveScopeLevelPatterns(
              resolveAlwaysScopeSelection(
                permission.previewAction,
                permission.scope,
                permission.always,
                undefined,
                permission.alwaysGroups,
              ).selectedLevel,
            );
      const alwaysOverride =
        defaultScopePatterns.length > 0 ? defaultScopePatterns : fallbackAlwaysOverride;
      setReplyPendingDecision({ decision, requestId });
      setReplyError(null);

      // try/catch/finally 下沉到模块级 `runFloatingPermissionDecisionOnce`（见其注释）。
      await runFloatingPermissionDecisionOnce({
        onError: (error) => {
          const resolved = resolvePermissionReplyError(error);
          if (resolved.dismissPrompt) {
            removePendingPermission(requestId, targetSessionId);
            toast(resolved.toastMessage ?? resolved.inlineMessage, 'warning', 4200);
            refreshAfterPermissionDecision(targetSessionId);
            // 404 / 409 往往意味着该请求已被处理（含网关级联）；拉一次权威列表对齐。
            void syncPendingPermissionsForSession(targetSessionId).catch(() => undefined);
          } else {
            setReplyError(resolved.inlineMessage);
          }
        },
        onFinally: () => {
          setReplyPendingDecision(null);
        },
        run: async () => {
          await replyPermissionRequest({
            ...(decision !== 'once' && decision !== 'reject'
              ? {
                  alwaysOverride: scopeLevel
                    ? resolveScopeLevelPatterns(scopeLevel)
                    : alwaysOverride,
                }
              : {}),
            decision,
            requestId,
            gatewayUrl,
            sessionId: targetSessionId,
            token: accessToken,
          });
          removePendingPermission(requestId, targetSessionId);
          refreshAfterPermissionDecision(targetSessionId);
          // 「本会话允许」/「拒绝」会级联处理同会话里被覆盖的其余 pending 请求；
          // 拉一次权威列表对齐本地合并列表，避免残留已被处理的条目。
          void syncPendingPermissionsForSession(targetSessionId).catch(() => undefined);
        },
      });
    },
    [
      accessToken,
      gatewayUrl,
      refreshAfterPermissionDecision,
      removePendingPermission,
      syncPendingPermissionsForSession,
    ],
  );

  const handleBatchDecision = useCallback(
    async (decision: 'once' | 'reject') => {
      const targets = pendingPermissionsRef.current;
      const targetSessionId = targets[0]?.targetSessionId;
      if (!accessToken || !targetSessionId || targets.length === 0) {
        return;
      }

      setBatchPendingDecision(decision);
      setReplyError(null);

      await runFloatingPermissionDecisionOnce({
        onError: (error) => {
          const resolved = resolvePermissionReplyError(error);
          if (resolved.dismissPrompt) {
            toast(resolved.toastMessage ?? resolved.inlineMessage, 'warning', 4200);
            refreshAfterPermissionDecision(targetSessionId);
          } else {
            setReplyError(resolved.inlineMessage);
          }
          void syncPendingPermissionsForSession(targetSessionId).catch(() => undefined);
        },
        onFinally: () => {
          setBatchPendingDecision(null);
        },
        run: async () => {
          await replyPermissionRequestsInBatch({
            accessToken,
            decision,
            gatewayUrl,
            onResolved: (resolvedRequestId) =>
              removePendingPermission(resolvedRequestId, targetSessionId),
            permissions: targets,
            sessionId: targetSessionId,
          });
          refreshAfterPermissionDecision(targetSessionId);
          // 批量拒绝会在网关级联拒绝同会话其余 pending；批量提交期间若有新请求
          // 到达并已被级联处理，同样需要一次权威列表对齐。
          void syncPendingPermissionsForSession(targetSessionId).catch(() => undefined);
        },
      });
    },
    [
      accessToken,
      gatewayUrl,
      refreshAfterPermissionDecision,
      removePendingPermission,
      syncPendingPermissionsForSession,
    ],
  );

  if (pendingPermissions.length === 0) return null;

  const firstPermission = pendingPermissions[0]!;
  const promptStyle = {
    position: 'fixed' as const,
    top: 56,
    right: 16,
    width: 440,
    zIndex: 500,
    animation: 'permissionSlideIn 0.25s ease forwards',
  };
  const navigateToSession = sessionTarget?.route
    ? () => {
        navigate(sessionTarget.route);
      }
    : undefined;

  if (pendingPermissions.length > 1) {
    return (
      <BatchPermissionPrompt
        permissions={pendingPermissions}
        pendingDecision={replyPendingDecision}
        batchPendingDecision={batchPendingDecision}
        errorMessage={replyError ?? undefined}
        sessionTitle={firstPermission.sessionTitle}
        onNavigateToSession={navigateToSession}
        onDecide={(requestId, decision) => {
          void handleDecision(requestId, decision);
        }}
        onBatchDecide={(decision) => {
          void handleBatchDecision(decision);
        }}
        style={promptStyle}
      />
    );
  }

  return (
    <PermissionPrompt
      key={firstPermission.requestId}
      requestId={firstPermission.requestId}
      toolName={toolDisplayName(firstPermission.toolName)}
      scope={firstPermission.scope}
      reason={firstPermission.reason}
      riskLevel={firstPermission.riskLevel}
      previewAction={firstPermission.previewAction}
      codePreview={firstPermission.codePreview}
      always={firstPermission.always}
      alwaysGroups={firstPermission.alwaysGroups}
      pendingDecision={
        batchPendingDecision !== null
          ? batchPendingDecision
          : replyPendingDecision?.requestId === firstPermission.requestId
            ? replyPendingDecision.decision
            : null
      }
      errorMessage={replyError ?? undefined}
      onDecide={(
        requestId: string,
        decision: PermissionDecision,
        scopeLevel?: AlwaysScopeLevel,
      ) => {
        void handleDecision(requestId, decision, scopeLevel);
      }}
      sessionTitle={firstPermission.sessionTitle}
      onNavigateToSession={navigateToSession}
      style={promptStyle}
    />
  );
}
