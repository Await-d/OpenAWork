/**
 * 首页会话列表 / 仪表盘里的「相对时间」文本。
 *
 * 为什么单独一个组件：相对文案必须在**行内**按本地时钟推进。首页的会话数据来自
 * `useSessions`，快照语义相等时会保留旧数组引用（不重渲染），把 `formatRelativeTime(...)`
 * 直接写在 `map` 里就会冻在「刚刚」——首页挂着不动时，半小时后它仍然显示「刚刚」。
 *
 * 档位用 `admin`（1 分钟内 10s / 1 小时内 30s / 24 小时内 5 分钟 / 更久按自然日）：
 * 这里展示的是 `N 分钟前` / `N 小时前` / `N 天前`，与会话管理页卡片同口径。
 */
import { useSessionTimeClock } from '../../hooks/session/use-session-time-clock.js';
import { formatRelativeTime } from './utils/session-grouping.js';

export function HomeRelativeTime({ value }: { value: string | null | undefined }) {
  const clockNow = useSessionTimeClock(value, 'admin');

  return <>{formatRelativeTime(value, clockNow)}</>;
}
