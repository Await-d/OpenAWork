/**
 * 只读嵌入会话的外部刷新信号（轻量事件总线，不触发 React 渲染）。
 *
 * 主对话（TeamConversationView）持续接收团队事件 / 轮询 / 子会话流式更新，
 * 并通过 OfficeThreeCanvas 通知同 session 的只读视图（如 3D 成员对话面板）
 * 按节流节奏刷新快照，避免只读视图自己再开一份定时轮询。
 */

type SessionActivityListener = () => void;

const listenersBySession = new Map<string, Set<SessionActivityListener>>();

/** 通知某个会话有新的外部活动（消息 / 流式 / 生命周期变化）。 */
export function notifySessionExternalActivity(sessionId: string): void {
  if (!sessionId) return;
  const listeners = listenersBySession.get(sessionId);
  if (!listeners || listeners.size === 0) return;
  for (const listener of Array.from(listeners)) listener();
}

/** 订阅某个会话的外部活动；返回取消订阅函数。 */
export function subscribeSessionExternalActivity(
  sessionId: string,
  listener: SessionActivityListener,
): () => void {
  if (!sessionId) return () => {};
  let listeners = listenersBySession.get(sessionId);
  if (!listeners) {
    listeners = new Set();
    listenersBySession.set(sessionId, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = listenersBySession.get(sessionId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) listenersBySession.delete(sessionId);
  };
}
