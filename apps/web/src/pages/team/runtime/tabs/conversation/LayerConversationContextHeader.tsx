import type { CSSProperties, ReactNode } from 'react';
import { getRoleLayerIdentity } from '../../data/role-layer-identity.js';

const HEADER_STYLE: CSSProperties = {
  display: 'grid',
  gap: 6,
  padding: '8px 12px',
  borderBottom: '1px solid color-mix(in srgb, var(--border-default) 24%, transparent)',
  background: 'color-mix(in srgb, var(--bg-overlay) 76%, var(--bg-base))',
  flexShrink: 0,
  minWidth: 0,
};

const TITLE_ROW_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  flexWrap: 'wrap',
  gap: 8,
  minWidth: 0,
};

const TITLE_STYLE: CSSProperties = {
  fontSize: 13,
  fontWeight: 700,
  color: 'var(--fg-strong)',
  minWidth: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
};

const BADGE_ROW_STYLE: CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  gap: 4,
  minWidth: 0,
};

const MODE_BADGE_STYLE: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 4,
  padding: '2px 8px',
  borderRadius: 999,
  border: '1px solid color-mix(in srgb, var(--accent) 24%, transparent)',
  background: 'color-mix(in srgb, var(--accent) 8%, transparent)',
  color: 'var(--accent)',
  fontSize: 10,
  fontWeight: 700,
  whiteSpace: 'nowrap',
};

const REUSE_BADGE_STYLE: CSSProperties = {
  ...MODE_BADGE_STYLE,
  border: '1px solid color-mix(in srgb, var(--warning) 24%, transparent)',
  background: 'color-mix(in srgb, var(--warning) 10%, transparent)',
  color: 'var(--warning)',
};

const CONTEXT_CHAIN_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  flexWrap: 'wrap',
  gap: '4px 6px',
  minWidth: 0,
};

const CONTEXT_GROUP_STYLE: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 5,
  minWidth: 0,
  maxWidth: '100%',
};

const CONTEXT_LABEL_STYLE: CSSProperties = {
  fontSize: 10,
  fontWeight: 700,
  letterSpacing: '0.02em',
  color: 'var(--fg-subtle)',
  whiteSpace: 'nowrap',
  flexShrink: 0,
};

const CONTEXT_BADGE_STYLE: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 4,
  fontSize: 10,
  fontWeight: 700,
  whiteSpace: 'nowrap',
  flexShrink: 0,
};

const CONTEXT_ARROW_STYLE: CSSProperties = {
  color: 'var(--fg-subtle)',
  fontSize: 11,
  flexShrink: 0,
};

const CONTEXT_TEXT_STYLE: CSSProperties = {
  fontSize: 11,
  fontWeight: 600,
  color: 'var(--fg-default)',
  lineHeight: 1.4,
  minWidth: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
};

const SESSION_ID_STYLE: CSSProperties = {
  fontSize: 10,
  color: 'var(--fg-muted)',
  fontVariantNumeric: 'tabular-nums',
  whiteSpace: 'nowrap',
  flexShrink: 0,
};

const ACTIONS_STYLE: CSSProperties = {
  flexShrink: 0,
  marginLeft: 'auto',
};

interface LayerConversationContextHeaderProps {
  actions?: ReactNode;
  fromRoleLayer?: string | null;
  fromSessionId?: string | null;
  fromSessionTitle?: string | null;
  modeBadge?: string | null;
  reuseBadge?: string | null;
  sessionId: string;
  sessionTitle?: string | null;
  title?: string | null;
  toRoleLayer?: string | null;
}

export function LayerConversationContextHeader({
  actions = null,
  fromRoleLayer = null,
  fromSessionId = null,
  fromSessionTitle = null,
  modeBadge = null,
  reuseBadge = null,
  sessionId,
  sessionTitle = null,
  title = null,
  toRoleLayer = null,
}: LayerConversationContextHeaderProps) {
  const fromIdentity = fromRoleLayer ? getRoleLayerIdentity(fromRoleLayer) : null;
  const toIdentity = toRoleLayer ? getRoleLayerIdentity(toRoleLayer) : null;
  const hasFromContext = Boolean(fromIdentity || fromSessionId);

  return (
    <div style={HEADER_STYLE}>
      <div style={TITLE_ROW_STYLE}>
        <strong style={TITLE_STYLE} title={title?.trim() || undefined}>
          {title?.trim() || '层级对话详情'}
        </strong>
        {modeBadge || reuseBadge ? (
          <div style={BADGE_ROW_STYLE}>
            {modeBadge ? <span style={MODE_BADGE_STYLE}>{modeBadge}</span> : null}
            {reuseBadge ? <span style={REUSE_BADGE_STYLE}>{reuseBadge}</span> : null}
          </div>
        ) : null}
        {actions ? <div style={ACTIONS_STYLE}>{actions}</div> : null}
      </div>

      <div style={CONTEXT_CHAIN_STYLE}>
        {hasFromContext ? (
          <>
            <span style={CONTEXT_GROUP_STYLE}>
              <span style={CONTEXT_LABEL_STYLE}>来源上下文</span>
              {fromIdentity ? (
                <span style={{ ...CONTEXT_BADGE_STYLE, color: fromIdentity.color }}>
                  {fromIdentity.icon} 来源 · {fromIdentity.label}
                </span>
              ) : null}
              {fromSessionId ? (
                <span style={CONTEXT_TEXT_STYLE} title={fromSessionTitle?.trim() || fromSessionId}>
                  {fromSessionTitle?.trim() || fromSessionId}
                </span>
              ) : null}
              {fromSessionId ? (
                <span style={SESSION_ID_STYLE}>session · {fromSessionId.slice(0, 8)}</span>
              ) : null}
            </span>
            <span aria-hidden style={CONTEXT_ARROW_STYLE}>
              →
            </span>
          </>
        ) : null}
        <span style={CONTEXT_GROUP_STYLE}>
          <span style={CONTEXT_LABEL_STYLE}>当前会话</span>
          {toIdentity ? (
            <span style={{ ...CONTEXT_BADGE_STYLE, color: toIdentity.color }}>
              {toIdentity.icon} 当前 · {toIdentity.label}
            </span>
          ) : null}
          <span style={CONTEXT_TEXT_STYLE} title={sessionTitle?.trim() || sessionId}>
            {sessionTitle?.trim() || sessionId}
          </span>
          <span style={SESSION_ID_STYLE}>session · {sessionId.slice(0, 8)}</span>
        </span>
      </div>
    </div>
  );
}
