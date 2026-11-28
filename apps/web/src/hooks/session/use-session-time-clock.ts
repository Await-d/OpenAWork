/**
 * 会话时间文案的本地时钟（通用推进器）。
 *
 * 背景：会话的相对时间（`刚刚` / `N分钟前` / `N小时前` / `昨天` …）是纯函数算出来的，
 * 只在组件重渲染那一刻取值。而会话数据可能很久不变——列表刷新在快照语义相等时
 * **保留旧数组引用**（`useSessions` 的 `isSessionListSemanticallyEqual`）⇒ 不重渲染，
 * 于是「刚刚」会一直停在「刚刚」，直到用户 hover / 切会话才突然跳一下。
 *
 * 这里按「展示档位的粒度」给每一行 / 每一张卡片配一个自适应定时器，只在文案真会变时唤醒。
 * 刻意**不做全局共享时钟**：共享时钟会让整列在同一帧一起重渲染，行级 timer 天然错峰。
 *
 * 两个使用场景的档位不同，用 `SessionTimeClockProfile` 区分：
 *
 * - `row`（会话侧栏行，`formatSessionTime`）：1 分钟内 10s；1 小时内 30s；
 *   更久显示 `HH:mm` / `昨天` / `周X` / 日期，只随自然日变化 ⇒ 等到下一个本地零点（封顶 30 分钟）。
 * - `admin`（会话管理页卡片，`relativeTime`）：1 分钟内 10s；1 小时内 30s；
 *   24 小时内显示 `N小时前` ⇒ 5 分钟；更久显示 `N天前` / `N周前` / `N个月前`，
 *   按自然日推进即可（同样封顶 30 分钟，比 24h 边界最多晚一小时，对「天」级文案无感）。
 *
 * 时间不可解析时不排定时器（文案由各处的格式化函数自行返回空串 / 占位符）。
 */
import { useEffect, useState } from 'react';
import {
  resolveSessionTimeDate,
  type SessionTimeInput,
} from '../../utils/session/format-session-time.js';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** 相对档位（`刚刚`）的重算节拍。 */
export const SESSION_TIME_CLOCK_FAST_MS = 10_000;

/** 分钟档位（`N分钟前`）的重算节拍。 */
export const SESSION_TIME_CLOCK_MINUTE_MS = 30_000;

/** 小时档位（`N小时前`）的重算节拍：跨过整小时边界后最多 5 分钟就能反映。 */
export const SESSION_TIME_CLOCK_HOUR_MS = 5 * MINUTE_MS;

/** 日以上档位的唤醒上限：文案按自然日变化，每半小时复查一次已经足够。 */
export const SESSION_TIME_CLOCK_MAX_IDLE_MS = 30 * MINUTE_MS;

/** 下限：避免 0ms 延迟把自己排成忙循环。 */
const MIN_DELAY_MS = 1_000;

export type SessionTimeClockProfile = 'row' | 'admin';

function startOfNextDayMs(nowMs: number): number {
  const now = new Date(nowMs);
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
}

function resolveDayScaleDelayMs(nowMs: number): number {
  return Math.min(
    Math.max(startOfNextDayMs(nowMs) - nowMs, MIN_DELAY_MS),
    SESSION_TIME_CLOCK_MAX_IDLE_MS,
  );
}

/**
 * 档位 → 下一次重算延迟（ms）；时间不可解析时返回 `null`（不排定时器）。
 *
 * `hourScaleDelayMs` 是「1 小时 ~ 24 小时」这一段的节拍：侧栏行在该段显示 `HH:mm`
 * （只随自然日变）传 `null`；管理页显示 `N小时前` 传小时级节拍。
 */
function resolveDelayMs(
  value: SessionTimeInput,
  nowMs: number,
  hourScaleDelayMs: number | null,
): number | null {
  const target = resolveSessionTimeDate(value);
  if (!target) {
    return null;
  }

  const ageMs = nowMs - target.getTime();
  // 服务端时间略超前（本机时钟漂移 / 同秒内写入）时按相对档位复查：
  // 若返回远期延迟，这一行会一直显示「刚刚」直到下一次列表刷新。
  if (ageMs < 0) {
    return SESSION_TIME_CLOCK_FAST_MS;
  }
  if (ageMs < MINUTE_MS) {
    return SESSION_TIME_CLOCK_FAST_MS;
  }
  if (ageMs < HOUR_MS) {
    return SESSION_TIME_CLOCK_MINUTE_MS;
  }
  if (hourScaleDelayMs !== null && ageMs < DAY_MS) {
    return hourScaleDelayMs;
  }

  return resolveDayScaleDelayMs(nowMs);
}

/** 会话侧栏行：≥ 1 小时显示 `HH:mm` / `昨天` / `周X` / 日期，只随自然日变化。 */
export function resolveSessionRowClockDelayMs(
  value: SessionTimeInput,
  nowMs: number,
): number | null {
  return resolveDelayMs(value, nowMs, null);
}

/** 会话管理页卡片：≥ 1 小时显示 `N小时前` / `N天前` / `N周前`，需要小时级重算。 */
export function resolveSessionAdminClockDelayMs(
  value: SessionTimeInput,
  nowMs: number,
): number | null {
  return resolveDelayMs(value, nowMs, SESSION_TIME_CLOCK_HOUR_MS);
}

/**
 * 返回本次渲染用于格式化相对时间的「当前时刻」，按档位推进。
 *
 * `value` 变化（会话有了新活动、`updated_at` 被推进）时立刻重算一次，
 * 不让新时间沿用旧 `now` 而短暂渲染成未来时间。
 *
 * 两个 `resolve*DelayMs` 必须是**模块级稳定引用**（它们本身就是），若改成内联箭头函数
 * 传入会让 effect 每次渲染重跑。
 */
export function useSessionTimeClock(
  value: SessionTimeInput,
  profile: SessionTimeClockProfile = 'row',
): Date {
  const [now, setNow] = useState(() => new Date());
  const resolveDelayMsForProfile =
    profile === 'admin' ? resolveSessionAdminClockDelayMs : resolveSessionRowClockDelayMs;

  useEffect(() => {
    setNow(new Date());
    const initialDelayMs = resolveDelayMsForProfile(value, Date.now());
    if (initialDelayMs === null) {
      return;
    }

    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const scheduleNext = (delayMs: number): void => {
      timer = setTimeout(() => {
        if (disposed) {
          return;
        }
        setNow(new Date());
        const nextDelayMs = resolveDelayMsForProfile(value, Date.now());
        if (nextDelayMs !== null) {
          scheduleNext(nextDelayMs);
        }
      }, delayMs);
    };

    scheduleNext(initialDelayMs);

    return () => {
      disposed = true;
      if (timer !== null) {
        clearTimeout(timer);
      }
    };
  }, [resolveDelayMsForProfile, value]);

  return now;
}
