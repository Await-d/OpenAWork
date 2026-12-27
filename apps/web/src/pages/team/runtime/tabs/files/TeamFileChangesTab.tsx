/**
 * 团队页「文件变更」tab。
 *
 * 复用共享层 `components/session-review/review` 的审查面板：
 *   - owner 会话走默认的会话 file-changes 端点与团队 owner 能力集；
 *   - 共享会话走共享只读端点（`getSharedFileChanges`），能力由共享权限推导；
 *   - 共享 `operate` 额外注入写实现（`reviewSharedFileChange` / `revertSharedFileContent`），
 *     数据仍按会话 owner 落库。
 *
 * 本组件只负责装配：状态（changeScope / diffViewMode / 本地 mutation tick）、
 * 作用域到数据加载器 / 能力集的映射，以及把刷新信号（外部 revision + 本地 tick）
 * 传给共享 hook 与面板。
 */

import { useMemo, useState, type CSSProperties } from 'react';
import { createSessionsClient, type SessionFileChangesProjection } from '@openAwork/web-client';
import { ReviewPanelTab } from '../../../../../components/session-review/review/ReviewPanelTab.js';
import {
  TEAM_OWNER_REVIEW_CAPABILITIES,
  resolveSharedReviewCapabilities,
  type ReviewPanelCapabilities,
} from '../../../../../components/session-review/review/review-panel-capabilities.js';
import type {
  ChangeScope,
  DiffViewMode,
} from '../../../../../components/session-review/review/review-panel-model.js';
import { useReviewPanelFileChanges } from '../../../../../components/session-review/review/use-review-panel-file-changes.js';
import type { TeamChangeScope } from '../../data/team-change-access.js';
import type { ReviewPanelReviewFileChange } from '../../../../../components/session-review/review/use-review-panel-file-actions.js';
import type { ReviewPanelRevertFileContent } from '../../../../../components/session-review/review/use-review-panel-block-revert.js';

export interface TeamFileChangesTabProps {
  readonly gatewayUrl: string | null;
  readonly token: string | null;
  readonly scope: TeamChangeScope;
  readonly revision: number;
}

const FLEX_COLUMN_STYLE: CSSProperties = {
  flex: 1,
  minHeight: 0,
  display: 'flex',
  flexDirection: 'column',
  overflow: 'hidden',
};

const EMPTY_MESSAGE_STYLE: CSSProperties = {
  flex: 1,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  padding: 24,
  color: 'var(--fg-muted)',
  fontSize: 12,
};

type LoadFileChanges = (
  token: string,
  sessionId: string,
  options: { includeText: boolean; signal: AbortSignal },
) => Promise<SessionFileChangesProjection>;

export function TeamFileChangesTab({
  gatewayUrl,
  token,
  scope,
  revision,
}: TeamFileChangesTabProps) {
  if (gatewayUrl === null) {
    return (
      <div role="status" style={EMPTY_MESSAGE_STYLE}>
        未连接到网关，无法查看文件变更。
      </div>
    );
  }
  return (
    <TeamFileChangesTabContent
      gatewayUrl={gatewayUrl}
      token={token}
      scope={scope}
      revision={revision}
    />
  );
}

function TeamFileChangesTabContent({
  gatewayUrl,
  token,
  scope,
  revision,
}: TeamFileChangesTabProps & { readonly gatewayUrl: string }) {
  const [changeScope, setChangeScope] = useState<ChangeScope>('all');
  const [diffViewMode, setDiffViewMode] = useState<DiffViewMode>('unified');
  const [localTick, setLocalTick] = useState(0);

  const loadFileChanges = useMemo<LoadFileChanges | undefined>(() => {
    if (scope.access.kind !== 'shared') {
      return undefined;
    }
    const sessionsClient = createSessionsClient(gatewayUrl);
    return (loadToken, sessionId, options) =>
      sessionsClient.getSharedFileChanges(loadToken, sessionId, options);
    // 只依赖 kind：`scope.access` 是对象，每次 teamChangeScope 重算（如 20s 轮询刷新
    // data.sessions）都会换身份 → 会让 useReviewPanelFileChanges 的 effect 多跑一次。
  }, [gatewayUrl, scope.access.kind]);

  const effectiveRevision = revision + localTick;
  const sharedPermission = scope.access.kind === 'shared' ? scope.access.permission : null;

  // 共享 `operate` 的写实现：未授权时留空，面板仍按只读渲染（capabilities 也关着）。
  const reviewFileChange = useMemo<ReviewPanelReviewFileChange | undefined>(() => {
    if (sharedPermission !== 'operate') {
      return undefined;
    }
    const sessionsClient = createSessionsClient(gatewayUrl);
    return (submitToken, sessionId, input) =>
      sessionsClient.reviewSharedFileChange(submitToken, sessionId, input);
  }, [gatewayUrl, sharedPermission]);

  const revertFileContent = useMemo<ReviewPanelRevertFileContent | undefined>(() => {
    if (sharedPermission !== 'operate') {
      return undefined;
    }
    const sessionsClient = createSessionsClient(gatewayUrl);
    return (submitToken, sessionId, input) =>
      sessionsClient.revertSharedFileContent(submitToken, sessionId, input);
  }, [gatewayUrl, sharedPermission]);

  const state = useReviewPanelFileChanges({
    gatewayUrl,
    opened: true,
    revision: effectiveRevision,
    sessionId: scope.sessionId,
    token,
    loadFileChanges,
  });

  const capabilities: ReviewPanelCapabilities =
    scope.access.kind === 'owner'
      ? TEAM_OWNER_REVIEW_CAPABILITIES
      : resolveSharedReviewCapabilities(scope.access.permission);

  return (
    <div style={FLEX_COLUMN_STYLE}>
      <ReviewPanelTab
        changeScope={changeScope}
        diffViewMode={diffViewMode}
        gatewayUrl={gatewayUrl}
        onChangeScope={setChangeScope}
        onChangeViewMode={setDiffViewMode}
        onReviewMutated={() => setLocalTick((tick) => tick + 1)}
        {...(reviewFileChange !== undefined ? { reviewFileChange } : {})}
        {...(revertFileContent !== undefined ? { revertFileContent } : {})}
        revision={effectiveRevision}
        sessionId={scope.sessionId}
        state={state}
        token={token}
        capabilities={capabilities}
      />
    </div>
  );
}
