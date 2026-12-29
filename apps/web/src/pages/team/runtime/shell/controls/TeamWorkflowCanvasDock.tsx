/**
 * 团队工作流画布 · 数据接线容器
 *
 * 把「团队动态事件流（useTeamDynamicEntries）」与外部注入的 handoff / 诊断回调
 * 合并后交给纯展示组件 TeamWorkflowCanvas。放在页面装配层（TeamPageMiddleArea）
 * 的对话尾部 slot，吸收原来 ConversationArea 里的 TeamDynamicStrip 与
 * TeamPageMiddleArea 里的 ErrorDiagnosticsPanel。
 */

import { useMemo } from 'react';
import type { HandoffEntry, LayerNode } from '../../../../../stores/team/team-events.js';
import type { AgentTeamsSidebarTeam } from '../../data/team-runtime-types.js';
import type { LayerMessages } from '../../../conversation/extras/team-layer-messages.js';
import { collectSessionScope } from '../../data/team-runtime-session-scope.js';
import { TeamWorkflowCanvas } from './TeamWorkflowCanvas.js';
import {
  TEAM_WORKFLOW_DYNAMIC_ENTRY_LIMIT,
  buildWorkflowEntriesFromHandoffs,
} from './team-workflow-canvas-model.js';
import { useTeamDynamicEntries } from './use-team-dynamic-entries.js';

const EMPTY_LAYER_NODES: readonly LayerNode[] = [];

export interface TeamWorkflowCanvasDockProps {
  /** 动态事件的作用域根会话 id（缺省时不展示动态）。 */
  readonly scopeSessionId: string | null;
  /** 当前作用域内全部 handoff（节点状态推导 + 失败诊断输入）。 */
  readonly handoffs: readonly HandoffEntry[];
  /** 交给错误诊断模型的失败输入；非诊断场景传空数组即可（如 classic 模式）。 */
  readonly failedHandoffs: readonly HandoffEntry[];
  readonly selectedTeam: AgentTeamsSidebarTeam | null;
  readonly layerNodes?: readonly LayerNode[];
  readonly onRetryFailed?: () => void;
  readonly retrying?: boolean;
  readonly onDismissFailed?: (handoffIds: readonly string[]) => void;
  readonly dismissingHandoffIds?: readonly string[];
  readonly onOpenCanvas?: () => void;
  readonly layerMessages?: readonly LayerMessages[];
}

export function TeamWorkflowCanvasDock({
  scopeSessionId,
  handoffs,
  failedHandoffs,
  selectedTeam,
  layerNodes,
  onRetryFailed,
  retrying,
  onDismissFailed,
  dismissingHandoffIds,
  onOpenCanvas,
  layerMessages = [],
}: TeamWorkflowCanvasDockProps) {
  const liveEntries = useTeamDynamicEntries(scopeSessionId, TEAM_WORKFLOW_DYNAMIC_ENTRY_LIMIT);
  // 没有实时动态事件（如刷新后只有 runtime 快照）时，用当前作用域 handoff 快照兜底，
  // 保证画布仍有 ticker / 团队动态抽屉，与设计稿一致而不是只有节点的空壳。
  const entries = useMemo(() => {
    if (liveEntries.length > 0) {
      return liveEntries;
    }
    return buildWorkflowEntriesFromHandoffs(handoffs, TEAM_WORKFLOW_DYNAMIC_ENTRY_LIMIT);
  }, [handoffs, liveEntries]);
  // layerNodes 来自全局 store（含其它工作区 / 团队的 session），必须按当前会话作用域过滤，
  // 否则其它团队的 running 节点会把本团队的节点点亮、甚至凭空撑出画布。
  const scopedLayerNodes = useMemo(() => {
    if (!layerNodes || layerNodes.length === 0 || !scopeSessionId) {
      return EMPTY_LAYER_NODES;
    }
    const scope = collectSessionScope(scopeSessionId, layerNodes);
    const filtered = layerNodes.filter((node) => scope.has(node.sessionId));
    return filtered.length > 0 ? filtered : EMPTY_LAYER_NODES;
  }, [layerNodes, scopeSessionId]);
  return (
    <TeamWorkflowCanvas
      entries={entries}
      handoffs={handoffs}
      failedHandoffs={failedHandoffs}
      selectedTeam={selectedTeam}
      layerNodes={scopedLayerNodes}
      onRetryFailed={onRetryFailed}
      retrying={retrying}
      onDismissFailed={onDismissFailed}
      dismissingHandoffIds={dismissingHandoffIds}
      onOpenCanvas={onOpenCanvas}
      layerMessages={layerMessages}
    />
  );
}
