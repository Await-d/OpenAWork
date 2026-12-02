import { parseServerTimestamp } from '@openAwork/shared';

/**
 * 会话时间的相对文案。
 *
 * `dateStr` 来自网关 `sessions.updated_at`（SQLite `datetime('now')`：UTC、无时区后缀），
 * 不能直接 `new Date(dateStr)`——那会按本地时区解释，东八区下算出「8 小时前」。
 *
 * `nowMs` 必须由调用方从 `useSessionTimeClock(..., 'admin')` 传进来，**不要**退回默认值：
 * 默认的 `Date.now()` 让这段文案变成「渲染期一次性求值」，而列表数据在快照语义相等时
 * 会保留旧数组引用（不重渲染），结果就是「刚刚」永远停在「刚刚」。
 */
export function relativeTime(dateStr: string, nowMs: number = Date.now()): string {
  const timestamp = parseServerTimestamp(dateStr);
  if (timestamp === null) return '—';
  const diff = nowMs - timestamp;
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return '刚刚';
  if (mins < 60) return `${mins}分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}小时前`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}天前`;
  const weeks = Math.floor(days / 7);
  if (weeks < 5) return `${weeks}周前`;
  return `${Math.floor(days / 30)}个月前`;
}

/**
 * 状态文案的唯一来源在 `utils/session/session-state-label.ts`。
 *
 * 这里只保留旧名字的转发（4 个调用点不必改）：`paused` 统一叫「等待处理」——
 * 它的语义是「等审批 / 等回答」，写成「已暂停」会被读成「用户主动暂停了」。
 */
export { formatSessionStateLabel as statusLabel } from '../../../utils/session/session-state-label.js';

export function statusDotColor(s: string): string {
  if (s === 'running') return 'var(--success)';
  if (s === 'error') return 'var(--danger)';
  if (s === 'paused') return 'var(--warning)';
  return 'var(--accent)';
}

export function statusBadgeBg(s: string): string {
  if (s === 'running') return 'var(--success-muted)';
  if (s === 'error') return 'var(--danger-muted)';
  if (s === 'paused') return 'var(--warning-muted)';
  return 'var(--accent-muted)';
}

export function statusBadgeFg(s: string): string {
  if (s === 'running') return 'var(--success)';
  if (s === 'error') return 'var(--danger)';
  if (s === 'paused') return 'var(--warning)';
  return 'var(--accent)';
}

export function isNestedInteractiveTarget(target: EventTarget | null): target is Element {
  return target instanceof Element && target.closest('button, input, textarea, select, a') !== null;
}
