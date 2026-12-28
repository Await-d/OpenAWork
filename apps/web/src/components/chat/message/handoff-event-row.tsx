import type { CSSProperties, ReactElement } from 'react';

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

export function HandoffEventRow({ event }: { event: ChatHandoffEvent }): ReactElement {
  const statusColor = STATE_COLOR[event.state] ?? 'var(--fg-muted)';
  const color = event.state === 'failed' ? statusColor : (event.toLayerColor ?? statusColor);
  const label = STATE_LABEL[event.state] ?? event.state;
  const detail =
    event.state === 'failed'
      ? (event.failureReason ?? event.summary)
      : (event.summary ?? event.failureReason);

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
    </div>
  );
}
