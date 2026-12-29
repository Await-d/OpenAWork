import { useEffect, useState, type CSSProperties, type ReactElement } from 'react';

export type ChatHandoffEventState =
  'pending' | 'claimed' | 'running' | 'completed' | 'failed' | 'cancelled';

export interface ChatHandoffEvent {
  id: string;
  fromLabel: string;
  toLabel: string;
  state: ChatHandoffEventState;
  summary: string | null;
  failureReason: string | null;
  /** 目标层主配色（CSS 变量）；有值时整行按层级区分，失败仍保留危险色。 */
  toLayerColor?: string | null;
  /** 开始处理时间（毫秒）：进入 claimed/running 的时间，缺失时回退到创建时间。 */
  startedAt?: number | null;
  /** 结束时间（毫秒）：进入终态（completed/failed/cancelled）的时间。 */
  endedAt?: number | null;
  /** 领取/处理该任务的成员展示名（角色实例 displayName）。 */
  claimedByLabel?: string | null;
}

const STATE_LABEL: Record<ChatHandoffEventState, string> = {
  pending: '待交接',
  claimed: '已领取',
  running: '进行中',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
};

const STATE_ICON: Record<ChatHandoffEventState, string> = {
  pending: '○',
  claimed: '◐',
  running: '◔',
  completed: '✅',
  failed: '❌',
  cancelled: '⊘',
};

const STATE_COLOR: Record<ChatHandoffEventState, string> = {
  pending: 'var(--warning)',
  claimed: 'var(--accent)',
  running: 'var(--accent)',
  completed: 'var(--success)',
  failed: 'var(--danger)',
  cancelled: 'var(--fg-muted)',
};

const LIVE_STATES = new Set<ChatHandoffEventState>(['claimed', 'running']);
const TERMINAL_STATES = new Set<ChatHandoffEventState>(['completed', 'failed', 'cancelled']);

/** 处理耗时展示：不足 1 秒 / N 秒 / N 分 [M 秒] / N 小时 [M 分]。 */
export function formatHandoffDuration(durationMs: number): string {
  const safeMs = Number.isFinite(durationMs) ? Math.max(0, durationMs) : 0;
  if (safeMs < 1_000) {
    return '不足 1 秒';
  }
  const totalSeconds = Math.floor(safeMs / 1_000);
  if (totalSeconds < 60) {
    return `${String(totalSeconds)} 秒`;
  }
  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (totalMinutes < 60) {
    return seconds > 0
      ? `${String(totalMinutes)} 分 ${String(seconds)} 秒`
      : `${String(totalMinutes)} 分`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes > 0 ? `${String(hours)} 小时 ${String(minutes)} 分` : `${String(hours)} 小时`;
}

function useLiveNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) {
      return undefined;
    }
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

function readTimestamp(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

const ROW_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  minWidth: 0,
  padding: '5px 10px',
  border: '1px solid color-mix(in srgb, var(--accent) 18%, transparent)',
  borderRadius: 8,
  background: 'color-mix(in srgb, var(--accent) 6%, transparent)',
  fontSize: 11,
  lineHeight: 1.5,
};

const ICON_STYLE: CSSProperties = {
  flexShrink: 0,
  width: 16,
  textAlign: 'center',
  fontSize: 13,
  lineHeight: 1,
};

const BODY_STYLE: CSSProperties = {
  flex: 1,
  minWidth: 0,
  display: 'flex',
  alignItems: 'baseline',
  gap: 6,
  whiteSpace: 'nowrap',
  overflow: 'hidden',
};

const TITLE_STYLE: CSSProperties = {
  flexShrink: 0,
  color: 'var(--fg-strong)',
  fontWeight: 600,
};

const STATE_STYLE: CSSProperties = {
  flexShrink: 0,
  fontWeight: 600,
};

const DETAIL_STYLE: CSSProperties = {
  flex: 1,
  minWidth: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
};

const META_STYLE: CSSProperties = {
  flexShrink: 0,
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  whiteSpace: 'nowrap',
  fontVariantNumeric: 'tabular-nums',
};

const META_ITEM_STYLE: CSSProperties = {
  color: 'var(--fg-muted)',
  fontSize: 10.5,
  lineHeight: 1.4,
};

export function HandoffEventRow({ event }: { event: ChatHandoffEvent }): ReactElement {
  const statusColor = STATE_COLOR[event.state] ?? 'var(--fg-muted)';
  const color = event.state === 'failed' ? statusColor : (event.toLayerColor ?? statusColor);
  const label = STATE_LABEL[event.state] ?? event.state;
  const detail =
    event.state === 'failed'
      ? (event.failureReason ?? event.summary)
      : (event.summary ?? event.failureReason);
  const live = LIVE_STATES.has(event.state);
  const terminal = TERMINAL_STATES.has(event.state);
  const now = useLiveNow(live);
  const startedAt = readTimestamp(event.startedAt);
  const endedAt = readTimestamp(event.endedAt);
  let durationMs: number | null = null;
  if (startedAt !== null) {
    if (live) {
      durationMs = Math.max(0, now - startedAt);
    } else if (terminal && endedAt !== null) {
      durationMs = Math.max(0, endedAt - startedAt);
    }
  }
  const durationText = durationMs === null ? null : formatHandoffDuration(durationMs);
  const claimedBy = event.claimedByLabel?.trim() || null;
  // 领取人缺失或与目标层同名时不再重复展示「领取：<层名>」——标题已有「→ <层名>」。
  const claimantLabel =
    event.state === 'pending' || !claimedBy || claimedBy === event.toLabel ? null : claimedBy;

  return (
    <div
      className="handoff-event"
      data-handoff-state={event.state}
      style={{
        ...ROW_STYLE,
        borderColor: `color-mix(in srgb, ${color} 24%, transparent)`,
        background: `color-mix(in srgb, ${color} 6%, transparent)`,
      }}
    >
      <span aria-hidden="true" style={{ ...ICON_STYLE, color }}>
        {STATE_ICON[event.state] ?? '•'}
      </span>
      <div style={BODY_STYLE}>
        <strong style={TITLE_STYLE}>
          {event.fromLabel} → {event.toLabel}
        </strong>
        <span style={{ ...STATE_STYLE, color: statusColor }}>{label}</span>
        {detail ? (
          <span
            title={detail}
            style={{
              ...DETAIL_STYLE,
              color: event.state === 'failed' ? 'var(--danger)' : 'var(--fg-muted)',
            }}
          >
            {detail}
          </span>
        ) : null}
      </div>
      {claimantLabel || durationText ? (
        <div style={META_STYLE}>
          {claimantLabel ? (
            <span
              data-handoff-claimed-by={claimantLabel}
              title={`领取处理的成员：${claimantLabel}`}
              style={META_ITEM_STYLE}
            >
              领取：{claimantLabel}
            </span>
          ) : null}
          {durationText ? (
            <span
              data-handoff-duration={live ? 'running' : 'terminal'}
              title={
                live
                  ? `开始处理于 ${new Date(startedAt ?? 0).toLocaleTimeString('zh-CN', { hour12: false })}，已处理 ${durationText}`
                  : `本次处理耗时 ${durationText}`
              }
              style={{
                ...META_ITEM_STYLE,
                ...(live ? { color: statusColor } : null),
              }}
            >
              {live ? '已用 ' : '耗时 '}
              {durationText}
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
