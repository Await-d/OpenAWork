/**
 * 画布 tab 内容 · 真实数据接线
 *
 * 左侧是方案 2 工作流画布（TeamWorkflowBoard），右侧是同一主会话的对话面板
 * （TeamConversationView，复用同一份消息流 / composer）。画布层级消息由
 * TeamConversationView 通过 `onLayerMessagesChange` 上报真实 LayerMessages；
 * 团队动态、handoff、诊断、任务看板均来自 team runtime 真实数据。
 */

import { useCallback, useMemo, useState, type CSSProperties } from 'react';
import type { HandoffEntry, LayerNode } from '../../../../../stores/team/team-events.js';
import type { LayerMessages } from '../../../conversation/extras/team-layer-messages.js';
import type { AgentTeamsSidebarTeam, AgentTeamsTaskLane } from '../../data/team-runtime-types.js';
import { collectSessionScope } from '../../data/team-runtime-session-scope.js';
import { useTeamRuntimeReferenceViewData } from '../../data/team-runtime-reference-data.js';
import { parseTeamRosterSlots } from '../../data/team-roster-slots.js';
import { TeamWorkflowBoard } from '../../shell/controls/TeamWorkflowBoard.js';
import { buildTeamWorkflowBoardModel } from '../../shell/controls/team-workflow-board-model.js';
import {
  TEAM_WORKFLOW_DYNAMIC_ENTRY_LIMIT,
  buildWorkflowEntriesFromHandoffs,
} from '../../shell/controls/team-workflow-canvas-model.js';
import { useTeamDynamicEntries } from '../../shell/controls/use-team-dynamic-entries.js';
import { TeamChatDock } from '../../shared/TeamChatDock.js';
import { useTeamChatDock, type TeamChatDockOptions } from '../../shared/use-team-chat-dock.js';

const EMPTY_LAYER_NODES: readonly LayerNode[] = [];
/** 画布视图对话面板布局配置：与 3D 视图共用 useTeamChatDock，仅阈值与存储前缀不同。 */
const CHAT_DOCK_OPTIONS: TeamChatDockOptions = {
  storagePrefix: 'teamV2.workflowCanvas',
  dockMinWidth: 1200,
  defaultWidth: 520,
  minWidth: 360,
  maxWidth: 780,
  minMainWidth: 560,
  overlayGap: 16,
};

export interface WorkflowCanvasTabProps {
  /** 动态事件 / 节点作用域根会话 id。 */
  readonly scopeSessionId: string | null;
  /** 团队主会话（接待层）id；画布视图右侧对话面板复用该会话。 */
  readonly receptionSessionId: string | null;
  /** 当前作用域内全部 handoff（节点状态 + 执行明细推导）。 */
  readonly handoffs: readonly HandoffEntry[];
  /** 失败诊断输入（与旧 ErrorDiagnosticsPanel 同口径）。 */
  readonly failedHandoffs: readonly HandoffEntry[];
  readonly selectedTeam: AgentTeamsSidebarTeam | null;
  readonly layerNodes?: readonly LayerNode[];
  readonly taskLanes?: readonly AgentTeamsTaskLane[];
  readonly onRetryFailed?: () => void;
  readonly retrying?: boolean;
  readonly onDismissFailed?: (handoffIds: readonly string[]) => void;
  readonly dismissingHandoffIds?: readonly string[];
  readonly composerEnabled: boolean;
  readonly classicWorkbench?: boolean;
  readonly onOpenSession?: (sessionId: string) => void;
  readonly onBackToConversation: () => void;
}

export function WorkflowCanvasTab({
  scopeSessionId,
  receptionSessionId,
  handoffs,
  failedHandoffs,
  selectedTeam,
  layerNodes,
  taskLanes,
  onRetryFailed,
  retrying,
  onDismissFailed,
  dismissingHandoffIds,
  composerEnabled,
  classicWorkbench = false,
  onOpenSession,
  onBackToConversation,
}: WorkflowCanvasTabProps) {
  const chatDock = useTeamChatDock<HTMLElement>(CHAT_DOCK_OPTIONS);
  const [layerMessages, setLayerMessages] = useState<readonly LayerMessages[]>([]);
  const { sessions } = useTeamRuntimeReferenceViewData();
  // 团队编制（根会话 metadata.teamDefinition.memberSlots）：每层的权威成员名单
  const rosterSlots = useMemo(
    () => parseTeamRosterSlots(sessions, receptionSessionId),
    [receptionSessionId, sessions],
  );
  const liveEntries = useTeamDynamicEntries(scopeSessionId, TEAM_WORKFLOW_DYNAMIC_ENTRY_LIMIT);
  const entries = useMemo(() => {
    if (liveEntries.length > 0) {
      return liveEntries;
    }
    return buildWorkflowEntriesFromHandoffs(handoffs, TEAM_WORKFLOW_DYNAMIC_ENTRY_LIMIT);
  }, [handoffs, liveEntries]);

  const scopedLayerNodes = useMemo(() => {
    if (!layerNodes || layerNodes.length === 0 || !scopeSessionId) {
      return EMPTY_LAYER_NODES;
    }
    const scope = collectSessionScope(scopeSessionId, layerNodes);
    const filtered = layerNodes.filter((node) => scope.has(node.sessionId));
    return filtered.length > 0 ? filtered : EMPTY_LAYER_NODES;
  }, [layerNodes, scopeSessionId]);

  const boardModel = useMemo(
    () =>
      buildTeamWorkflowBoardModel({
        entries,
        handoffs,
        failedHandoffs,
        selectedTeam,
        layerNodes: scopedLayerNodes,
        layerMessages,
        taskLanes,
        rosterSlots,
      }),
    [
      entries,
      failedHandoffs,
      handoffs,
      layerMessages,
      rosterSlots,
      scopedLayerNodes,
      selectedTeam,
      taskLanes,
    ],
  );

  const handleLayerMessagesChange = useCallback((layers: LayerMessages[]) => {
    setLayerMessages(layers);
  }, []);

  return (
    <section
      ref={chatDock.containerRef}
      className="team-wfb-tab"
      data-chat-layout={chatDock.docked ? 'docked' : 'overlay'}
      style={{ '--team-chat-width': `${chatDock.effectiveWidth}px` } as CSSProperties}
      aria-label="团队工作流画布视图"
    >
      <div className="team-wfb-tab__board">
        <TeamWorkflowBoard
          model={boardModel}
          onRetryFailed={onRetryFailed}
          retrying={retrying}
          onDismissFailed={onDismissFailed}
          dismissingHandoffIds={dismissingHandoffIds}
          onBackToConversation={onBackToConversation}
          hudExtra={
            receptionSessionId && !chatDock.visible ? (
              <button type="button" className="team-wfb-chat-toggle" onClick={chatDock.open}>
                显示对话
              </button>
            ) : null
          }
        />
      </div>
      <TeamChatDock
        dock={chatDock}
        sessionId={receptionSessionId}
        ariaLabel="画布内对话"
        composerEnabled={composerEnabled}
        classicWorkbench={classicWorkbench}
        compactCurrentState={boardModel.totalFailed > 0}
        onOpenSession={onOpenSession}
        onLayerMessagesChange={handleLayerMessagesChange}
      />
    </section>
  );
}
