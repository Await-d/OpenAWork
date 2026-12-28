/**
 * team-conversation-view-top-bar · `<TeamConversationView/>` 默认 topBar 插槽
 *
 * classic 工作台直接透传外层 topBar；否则：
 *   - 接待层：运行正常 / 已完成 / 断连 → 一行式 `TeamRunStateBanner`；
 *     出现失败 / 等待回答澄清 / 长时间无进展 → `TeamCurrentStateCard`（当前步骤与卡点）；
 *   - 其它层：`TeamSubstateProgressBar`（卡住时下方补一张 `TeamCurrentStateCard`）。
 * 右侧挂待处理交互 chip 与视图模式切换。
 */

import type { CSSProperties, ReactNode } from 'react';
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

const ACTION_ONLY_TOP_ROW_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'flex-end',
  flexShrink: 0,
  padding: '4px clamp(10px, 3vw, 32px)',
};

export interface TeamConversationViewTopBarProps {
  activePendingPermissionCount: number;
  clarificationPendingCount: number;
  classicWorkbench: boolean;
  /** 紧凑嵌入（画布右侧对话面板）：隐藏单栏 / 分层并排切换，只保留主对话。 */
  compact?: boolean;
  /** 外层顶栏（如 TeamTabBar）已接管视图切换时，隐藏内置的切换按钮。 */
  showViewModeToggle?: boolean;
  /** 当前步骤 / 卡点卡是否仍由顶栏渲染；移到 composer footer 后由外层传 false。 */
  showCurrentStateCard?: boolean;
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
  /** 手机端状态横幅 / 子状态栏右侧的运行控制（如暂停全部 / 恢复全部）。 */
  runStateActions?: ReactNode;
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
  showViewModeToggle = true,
  showCurrentStateCard = true,
  compactCurrentState = false,
  currentState,
  diagnostics,
  dualDisabled,
  multiLayerMode,
  onFocusPendingInteraction,
  onMultiLayerModeChange,
  onViewModeChange,
  roleLayer,
  runStateActions,
  sessionId,
  sessionStateStatus,
  substate,
  topBar,
  viewMode,
}: TeamConversationViewTopBarProps) {
  // `topBar={null}` 表示调用方显式隐藏顶栏（只读嵌入场景）；undefined 才回落默认顶栏。
  if (topBar === null) {
    return null;
  }
  if (classicWorkbench) {
    return topBar ?? null;
  }

  const blockedState = isTeamCurrentStateBlocked(currentState) ? currentState! : null;
  // 等待澄清 / 确认 / 审批属于过渡态，压成单行避免顶部卡占用过多高度；
  // 失败与停滞仍保留完整原因 / 下一步 / 阶段进度。
  const compactStateCard = compactCurrentState || blockedState?.tone === 'waiting';

  const hasPendingInteraction = activePendingPermissionCount > 0 || clarificationPendingCount > 0;
  const showToggle = !compact && showViewModeToggle;
  const hasRightSlot = hasPendingInteraction || showToggle || Boolean(runStateActions);
  const rightSlot = hasRightSlot ? (
    <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
      <TeamPendingInteractionChip
        pendingPermissionCount={activePendingPermissionCount}
        pendingClarificationCount={clarificationPendingCount}
        onClick={onFocusPendingInteraction}
      />
      {showToggle ? (
        <TeamViewModeToggle
          viewMode={viewMode}
          multiLayerMode={multiLayerMode}
          dualDisabled={dualDisabled}
          onViewModeChange={onViewModeChange}
          onMultiLayerModeChange={onMultiLayerModeChange}
        />
      ) : null}
      {runStateActions}
    </div>
  ) : null;

  if (topBar) {
    return topBar;
  }

  if (roleLayer === 'reception') {
    if (blockedState) {
      if (showCurrentStateCard) {
        return (
          <TeamCurrentStateCard
            state={blockedState}
            rightSlot={rightSlot}
            onFocusPendingInteraction={onFocusPendingInteraction}
            compact={compactStateCard}
          />
        );
      }
      // 当前状态卡已移到 composer footer：顶栏只需保留右侧操作区（待处理交互 chip /
      // 视图切换），不能回退到可能返回 null 的 TeamRunStateBanner 把整条顶栏一起吃掉。
      if (!rightSlot) {
        return null;
      }
      return (
        <div style={ACTION_ONLY_TOP_ROW_STYLE} data-testid="team-top-bar-actions-only">
          {rightSlot}
        </div>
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

  if (!roleLayer) {
    // 会话元数据尚未加载 / 无 roleLayer 时，子状态进度条不会渲染；
    // 手机端仍需保留运行控制（暂停 / 恢复）入口。
    if (!runStateActions) return null;
    return (
      <div style={ACTION_ONLY_TOP_ROW_STYLE} data-testid="team-top-bar-actions-only">
        {rightSlot}
      </div>
    );
  }

  return (
    <>
      <TeamSubstateProgressBar
        roleLayer={roleLayer}
        substate={substate}
        stateStatus={sessionStateStatus}
        sessionId={sessionId}
        rightSlot={rightSlot}
      />
      {blockedState && showCurrentStateCard ? (
        <TeamCurrentStateCard
          state={blockedState}
          onFocusPendingInteraction={onFocusPendingInteraction}
          compact={compactStateCard}
        />
      ) : null}
    </>
  );
}
