/**
 * 团队页「源代码」tab。
 *
 * 只有 owner 会话才提供本地 git 源代码管理；共享会话是只读的远端视图，
 * 不提供源代码管理（不挂载 SourceControlPanel，也不发任何 git 请求）。
 */

import type { CSSProperties, ReactNode } from 'react';
import { SourceControlPanel } from '../../../../../components/session-review/source-control/SourceControlPanel.js';
import type { TeamChangeScope } from '../../data/team-change-access.js';

export interface TeamSourceControlTabProps {
  readonly gatewayUrl: string | null;
  readonly token: string | null;
  readonly scope: TeamChangeScope;
}

const FLEX_COLUMN_STYLE: CSSProperties = {
  flex: 1,
  minHeight: 0,
  display: 'flex',
  flexDirection: 'column',
  overflow: 'hidden',
};

const MESSAGE_STYLE: CSSProperties = {
  flex: 1,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  padding: 24,
  color: 'var(--fg-muted)',
  fontSize: 12,
};

function StatusMessage({ children }: { readonly children: ReactNode }) {
  return (
    <div role="status" style={MESSAGE_STYLE}>
      {children}
    </div>
  );
}

export function TeamSourceControlTab({ gatewayUrl, token, scope }: TeamSourceControlTabProps) {
  if (scope.access.kind === 'shared') {
    return <StatusMessage>共享会话不提供源代码管理。</StatusMessage>;
  }

  if (!gatewayUrl || !token) {
    return <StatusMessage>未连接到网关，无法使用源代码管理。</StatusMessage>;
  }

  if (!scope.workspacePath) {
    return <StatusMessage>当前会话未绑定工作区，无法使用源代码管理。</StatusMessage>;
  }

  return (
    <div style={FLEX_COLUMN_STYLE}>
      <SourceControlPanel
        enabled
        gatewayUrl={gatewayUrl}
        token={token}
        workspacePath={scope.workspacePath}
      />
    </div>
  );
}
