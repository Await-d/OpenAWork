/**
 * 会话侧栏行的本地时钟（`row` 档位）。
 *
 * 实现见 `hooks/session/use-session-time-clock.ts`——那里是通用推进器，
 * 同时服务侧栏行（本档位）与会话管理页卡片（`admin` 档位，显示 `N小时前`）。
 *
 * 为什么侧栏要单独一个档位：侧栏在 ≥ 1 小时时展示的是 `HH:mm` / `昨天` / `周X` / 日期，
 * 只随自然日变化，没必要按小时唤醒；管理页那时还在显示 `N小时前`，需要小时级节拍。
 */
import type { SessionTimeInput } from '../../../utils/session/format-session-time.js';
import { useSessionTimeClock } from '../../../hooks/session/use-session-time-clock.js';

export {
  SESSION_TIME_CLOCK_FAST_MS as SESSION_ROW_CLOCK_FAST_MS,
  SESSION_TIME_CLOCK_MAX_IDLE_MS as SESSION_ROW_CLOCK_MAX_IDLE_MS,
  SESSION_TIME_CLOCK_MINUTE_MS as SESSION_ROW_CLOCK_MINUTE_MS,
  resolveSessionRowClockDelayMs,
} from '../../../hooks/session/use-session-time-clock.js';

/**
 * 返回本行用于格式化相对时间的「当前时刻」，按 `row` 档位推进。
 *
 * `value` 变化（会话有了新活动、`updated_at` 被推进）时立刻重算一次，
 * 不让新时间沿用旧 `now` 而短暂渲染成未来时间。
 */
export function useSessionRowClock(value: SessionTimeInput): Date {
  return useSessionTimeClock(value, 'row');
}
