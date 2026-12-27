/**
 * team-conversation-view-top-bar · `<TeamConversationView/>` 默认 topBar 插槽
 *
 * classic 工作台直接透传外层 topBar；否则：
 *   - 接待层：运行正常 / 已完成 / 断连 → 一行式 `TeamRunStateBanner`；
 *     出现失败 / 等待回答澄清 / 长时间无进展 → `TeamCurrentStateCard`（当前步骤与卡点）；
 *   - 其它层：`TeamSubstateProgressBar`（卡住时下方补一张 `TeamCurrentStateCard`）。
 * 右侧挂待处理交互 chip 与视图模式切换。
 */

import type { ReactNode } from 'react';
import type { TeamRuntimeDiagnostics } from '@openAwork/web-client';
import type { SessionStateStatus } from '../../../components/conversation-runtime/session/session-runtime.js';
import { TeamCurrentStateCard } from './extras/TeamCurrentStateCard.js';
import { TeamRunStateBanner } from './extras/TeamRunStateBanner.js';
import { TeamPendingInteractionChip } from './extras/TeamPendingInteractionChip.js';
import { TeamSubstateProgressBar } from './extras/TeamSubstateProgressBar.js';
import {
  TeamViewModeToggle,
  type MultiLayerViewMode,
  type ViewMode,
} from './extras/TeamViewModeToggle.js';
import { isTeamCurrentStateBlocked, type TeamCurrentState } from './extras/team-current-state.js';

export interface TeamConversationViewTopBarProps {
  activePendingPermissionCount: number;
  clarificationPendingCount: number;
  classicWorkbench: boolean;
  /** 紧凑嵌入（画布右侧对话面板）：隐藏单栏 / 分层并排切换，只保留主对话。 */
  compact?: boolean;
  /**
   * 紧凑当前状态卡：只保留单行状态，隐藏原因 / 下一步 / 阶段进度。
   * 工作流画布已接管失败与动态详情时由外层开启，避免顶部卡与底部画布重复占位。
   */
  compactCurrentState?: boolean;
  /** 当前步骤 / 卡点聚合（由 `<TeamConversationView/>` 计算）。 */
  currentState?: TeamCurrentState | null;
  diagnostics: TeamRuntimeDiagnostics | undefined;
  dualDisabled: boolean;
  multiLayerMode: MultiLayerViewMode;
  onFocusPendingInteraction: () => void;
  onMultiLayerModeChange: (mode: MultiLayerViewMode) => void;
  onViewModeChange: (mode: ViewMode) => void;
  roleLayer: string | null;
  sessionId: string;
  sessionStateStatus: SessionStateStatus | null;
  substate: string | null;
  topBar?: ReactNode;
  viewMode: ViewMode;
}

export function TeamConversationViewTopBar({
  activePendingPermissionCount,
  clarificationPendingCount,
  classicWorkbench,
  compact = false,
  compactCurrentState = false,
  currentState,
  diagnostics,
  dualDisabled,
  multiLayerMode,
  onFocusPendingInteraction,
  onMultiLayerModeChange,
  onViewModeChange,
  roleLayer,
  sessionId,
  sessionStateStatus,
  substate,
  topBar,
  viewMode,
}: TeamConversationViewTopBarProps) {
  if (classicWorkbench) {
    return topBar ?? null;
  }

  const blockedState = isTeamCurrentStateBlocked(currentState) ? currentState! : null;

  const hasPendingInteraction = activePendingPermissionCount > 0 || clarificationPendingCount > 0;
  const rightSlot =
    hasPendingInteraction || !compact ? (
      <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
        <TeamPendingInteractionChip
          pendingPermissionCount={activePendingPermissionCount}
          pendingClarificationCount={clarificationPendingCount}
          onClick={onFocusPendingInteraction}
        />
        {compact ? null : (
          <TeamViewModeToggle
            viewMode={viewMode}
            multiLayerMode={multiLayerMode}
            dualDisabled={dualDisabled}
            onViewModeChange={onViewModeChange}
            onMultiLayerModeChange={onMultiLayerModeChange}
          />
        )}
      </div>
    ) : null;

  if (topBar) {
    return topBar;
  }

  if (roleLayer === 'reception') {
    if (blockedState) {
      return (
        <TeamCurrentStateCard
          state={blockedState}
          rightSlot={rightSlot}
          onFocusPendingInteraction={onFocusPendingInteraction}
          compact={compactCurrentState}
        />
      );
    }
    return (
      <TeamRunStateBanner
        diagnostics={diagnostics}
        receptionStateStatus={sessionStateStatus}
        sessionId={sessionId}
        rightSlot={rightSlot}
      />
    );
  }

  return (
    <>
      <TeamSubstateProgressBar
        roleLayer={roleLayer}
        substate={substate}
        stateStatus={sessionStateStatus}
        rightSlot={rightSlot}
      />
      {blockedState ? (
        <TeamCurrentStateCard
          state={blockedState}
          onFocusPendingInteraction={onFocusPendingInteraction}
          compact={compactCurrentState}
        />
      ) : null}
    </>
  );
}
