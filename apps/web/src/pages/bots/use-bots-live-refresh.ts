/**
 * Bots 页面实时刷新 hook。
 *
 * `/bots` 页此前只在「首次进入 / 切换 Bot / 用户操作」时各拉一次 REST，
 * 后台 Bot 活动（定时 / GitHub / webhook 触发器、Bot 请求唤醒、记忆整理、
 * Look around、群聊回复）完成后页面不会自动变化，用户必须刷新页面才能看到。
 *
 * 这里接上三条通道，把页面从「快照」变成「实时」：
 * 1. `/notification-events` WS 的 `notification.changed`（待办 / 巡检建议落库）；
 * 2. `session.state.changed`（后台 Bot 会话起轮 / 收尾，经 `session-list-events`
 *    转发，见 `subscribeSessionRunState`）；
 * 3. 可见期兜底轮询：仅在事件通道**未连接**（`notification-events` 处于
 *    closed / connecting / reconnecting）时启用；WS 正常时完全由事件驱动，
 *    不再每 10s 额外发一轮 5 个 REST。
 *
 * 只在「页面激活（keep-alive 缓存路由）且文档可见」时工作；回调经去抖，
 * 避免一轮 Bot 活动连续产生多次请求。注意这只是**快照级实时**，token 级流式
 * 输出仍然只在 `/chat/:sessionId` 会话页（SSE/WS attach）。
 */

import { useEffect, useRef, useState } from 'react';
import type { NotificationEventsStatus } from '@openAwork/web-client';
import { usePageActivation } from '../../components/common/routing/CachedRouteOutlet.js';
import { useAuthStore } from '../../stores/auth/auth.js';
import {
  connectNotificationEvents,
  disconnectNotificationEvents,
  getNotificationEventsStatus,
  subscribeNotificationEvents,
  subscribeNotificationEventsStatus,
} from '../../stores/notification-events.js';
import { subscribeSessionRunState } from '../../utils/session/session-list-events.js';

export const BOTS_LIVE_REFRESH_DEBOUNCE_MS = 800;
export const BOTS_LIVE_REFRESH_POLL_INTERVAL_MS = 10_000;

export function useBotsLiveRefresh(enabled: boolean, onRefresh: () => void): void {
  const pageActive = usePageActivation();
  const gatewayUrl = useAuthStore((state) => state.gatewayUrl);
  const token = useAuthStore((state) => state.accessToken);
  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;
  const active = enabled && pageActive;
  const [eventsStatus, setEventsStatus] = useState<NotificationEventsStatus>(
    getNotificationEventsStatus,
  );

  useEffect(() => {
    setEventsStatus(getNotificationEventsStatus());
    return subscribeNotificationEventsStatus(setEventsStatus);
  }, []);

  useEffect(() => {
    if (!active) {
      return undefined;
    }

    let disposed = false;
    let debounceTimer: number | null = null;

    const isVisible = (): boolean =>
      typeof document === 'undefined' || document.visibilityState === 'visible';

    const fire = (): void => {
      if (disposed || !isVisible()) return;
      onRefreshRef.current();
    };

    const schedule = (): void => {
      if (disposed || !isVisible()) return;
      if (debounceTimer !== null) {
        window.clearTimeout(debounceTimer);
      }
      debounceTimer = window.setTimeout(() => {
        debounceTimer = null;
        fire();
      }, BOTS_LIVE_REFRESH_DEBOUNCE_MS);
    };

    const handleVisibility = (): void => {
      if (isVisible()) schedule();
    };

    const unsubscribeNotifications = subscribeNotificationEvents({
      onChange: schedule,
      onSnapshot: schedule,
    });
    const unsubscribeRunState = subscribeSessionRunState(() => schedule());
    if (token && gatewayUrl) {
      // 引用计数共享连接：铃铛（NotificationCenter）也在用同一条 WS。
      connectNotificationEvents(gatewayUrl, token);
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibility);
    }

    return () => {
      disposed = true;
      if (debounceTimer !== null) {
        window.clearTimeout(debounceTimer);
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibility);
      }
      unsubscribeNotifications();
      unsubscribeRunState();
      if (token && gatewayUrl) {
        disconnectNotificationEvents();
      }
    };
  }, [active, gatewayUrl, token]);

  // 兜底轮询：事件通道已连接时不跑（Bots 页实时性由 WS 事件驱动，避免每 10s
  // 仍发 5 个 REST）；断开 / 重连中才按固定节拍兜底。拆成独立 effect 是为了
  // 不让 eventsStatus 变化触发上面 connect / disconnect 的订阅重跑。
  useEffect(() => {
    if (!active || eventsStatus === 'connected') {
      return undefined;
    }
    const pollTimer = window.setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        onRefreshRef.current();
      }
    }, BOTS_LIVE_REFRESH_POLL_INTERVAL_MS);
    return () => {
      window.clearInterval(pollTimer);
    };
  }, [active, eventsStatus]);
}
