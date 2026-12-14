import type { CSSProperties } from 'react';
import type { SshConnectionLabelMap } from '../../../hooks/workspace/useSshConnectionLabels.js';

export interface WorkspaceSshBadgeProps {
  /** 会话组 / 会话绑定的 SSH 连接 id；为空表示本地工作区，不渲染标识。 */
  connectionId: string | null;
  connections: SshConnectionLabelMap;
  /** 是否展示连接名。窄侧栏只展示 `SSH`，宽列表可追加连接名。 */
  showConnectionName?: boolean;
  /**
   * 徽标宽度上限（px）。
   *
   * 侧栏最窄只有 244px，分组标题（`flex: 1`）与徽标（`flexShrink: 0`）在同一行
   * 争宽度：别名不做上限时会吃掉整行，把工作区名压成省略号。需要徽标让位的地方
   * 传一个更小的值，让省略先落在别名上——完整信息仍在 `title` 悬浮提示里。
   */
  maxWidth?: number;
}

/** 徽标默认宽度上限：宽列表里别名最多占 160px，超出省略。 */
const DEFAULT_MAX_WIDTH = 160;

/** 连接状态 → 状态点颜色。语义沿用全局 token，不引入硬编码色值。 */
const STATUS_COLOR: Record<string, string> = {
  connected: 'var(--success)',
  connecting: 'var(--warning)',
  error: 'var(--danger)',
  disconnected: 'var(--fg-muted)',
};

const BADGE_STYLE: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 4,
  flexShrink: 0,
  padding: '1px 6px',
  borderRadius: 999,
  border: '1px solid color-mix(in oklch, var(--aux) 30%, transparent)',
  background: 'color-mix(in oklch, var(--aux) 12%, transparent)',
  color: 'var(--aux)',
  fontSize: 10,
  fontWeight: 700,
  lineHeight: '16px',
  letterSpacing: '0.02em',
  whiteSpace: 'nowrap',
};

const LABEL_STYLE: CSSProperties = {
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  minWidth: 0,
};

/**
 * SSH 远程工作区标识。
 *
 * 会话列表里远端目录与同名本地目录仅靠路径无法区分，用一枚 `SSH` 徽标
 * 显式标注来源；连接名取自 SSH 连接列表，未加载到时退化为纯 `SSH`，
 * 保证「是否远端」这一信息在任何情况下都可辨识。
 *
 * 连接名在同一台机器上有多个连接时才是真正的区分依据（`SSH` 两个字都一样），
 * 所以凡是空间允许的列表都要开 `showConnectionName`。
 */
export function WorkspaceSshBadge({
  connectionId,
  connections,
  showConnectionName = false,
  maxWidth = DEFAULT_MAX_WIDTH,
}: WorkspaceSshBadgeProps) {
  if (!connectionId) {
    return null;
  }

  const connection = connections.get(connectionId);
  const statusColor = connection ? (STATUS_COLOR[connection.status] ?? 'var(--fg-muted)') : null;
  const label = connection?.label ?? '';
  const title = connection
    ? `SSH 远程工作区 · ${connection.label}（${connection.endpoint}）`
    : 'SSH 远程工作区';

  return (
    <span style={{ ...BADGE_STYLE, maxWidth }} title={title} data-ssh-connection-id={connectionId}>
      <svg
        width="10"
        height="10"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        style={{ flexShrink: 0 }}
      >
        <polyline points="4 17 10 11 4 5" />
        <line x1="12" y1="19" x2="20" y2="19" />
      </svg>
      <span style={LABEL_STYLE}>{showConnectionName && label ? `SSH · ${label}` : 'SSH'}</span>
      {statusColor && (
        <span
          aria-hidden="true"
          style={{
            width: 5,
            height: 5,
            borderRadius: '50%',
            background: statusColor,
            flexShrink: 0,
          }}
        />
      )}
    </span>
  );
}
