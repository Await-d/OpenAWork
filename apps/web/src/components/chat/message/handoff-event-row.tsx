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
}

const STATE_LABEL: Record<ChatHandoffEventState, string> = {
  pending: '待交接',
  claimed: '已领取',
  running: '进行中',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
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
  display: 'grid',
  gridTemplateColumns: '20px minmax(0, 1fr) auto',
  alignItems: 'center',
  gap: 8,
  padding: '8px 10px',
  border: '1px solid color-mix(in srgb, var(--accent) 18%, transparent)',
  borderRadius: 8,
  background: 'color-mix(in srgb, var(--accent) 6%, transparent)',
  fontSize: 11,
  lineHeight: 1.5,
};

const BODY_STYLE: CSSProperties = {
  minWidth: 0,
};

const TITLE_ROW_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'baseline',
  flexWrap: 'wrap',
  gap: 6,
};

const DETAIL_STYLE: CSSProperties = {
  marginTop: 2,
  whiteSpace: 'pre-wrap',
  wordBreak: 'break-word',
};

export function HandoffEventRow({ event }: { event: ChatHandoffEvent }): ReactElement {
  const color = STATE_COLOR[event.state] ?? 'var(--fg-muted)';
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
      <span aria-hidden="true" style={{ color, fontSize: 14, textAlign: 'center' }}>
        ↗
      </span>
      <div style={BODY_STYLE}>
        <div style={TITLE_ROW_STYLE}>
          <strong style={{ color: 'var(--fg-strong)', fontWeight: 600 }}>
            {event.fromLabel} → {event.toLabel}
          </strong>
          <span style={{ color, fontWeight: 600 }}>{label}</span>
        </div>
        {detail ? (
          <div
            style={{
              ...DETAIL_STYLE,
              color: event.state === 'failed' ? 'var(--danger)' : 'var(--fg-muted)',
            }}
          >
            {detail}
          </div>
        ) : null}
      </div>
    </div>
  );
}
