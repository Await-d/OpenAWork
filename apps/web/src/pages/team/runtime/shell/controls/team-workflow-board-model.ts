/**
 * 团队工作流画布（画布视图）· 纯数据模型
 *
 * 在已有 `team-workflow-canvas-model`（节点状态 / 错误诊断 / 摘要）之上，
 * 为画布视图补齐「各层级自己的信息」：
 *   - 层级消息：来自 TeamConversationView 上报的真实 LayerMessages（多实例合并、
 *     流式占位标记为实时）；无消息时回退到该层动态摘要；
 *   - 层级诊断：把可见失败按 toRoleLayer 归到各自层级；会话级失败（无 handoff
 *     级失败、只有 team.taskFailed）统一挂到规划层，避免简报静默消失；
 *   - 执行明细：执行层取任务看板卡片（todo / doing / review），其余层级取
 *     指向该层的 handoff 状态；无 handoff 时回退到该层动态。
 *
 * 只有团队动态是全局的（entries 原样交给画布的全局面板）。全部为纯函数。
 */

import { parseServerTimestamp } from '@openAwork/shared';
import type {
  HandoffEntry,
  HandoffState,
  LayerNode,
} from '../../../../../stores/team/team-events.js';
import type { LayerMessages } from '../../../conversation/extras/team-layer-messages.js';
import { getTeamMessagePreviewText } from '../../../conversation/extras/team-message-content.js';
import type { AgentTeamsSidebarTeam, AgentTeamsTaskLane } from '../../data/team-runtime-types.js';
import { getRoleLayerIdentity } from '../../data/role-layer-identity.js';
import { resolveDisplayRosterLayer } from '../../../../../stores/team/team-layer-display.js';
import { resolveSpecialtyLabel, type TeamRosterSlot } from '../../data/team-roster-slots.js';
import type { TeamDynamicEntry } from './team-dynamic-events.js';
import {
  buildTeamWorkflowCanvasModel,
  buildWorkflowErrorGroups,
  collectWorkflowDismissableHandoffIds,
  getWorkflowLayer,
  resolveTeamDynamicEntryLayer,
  type TeamWorkflowCanvasModel,
  type WorkflowDiagnosticsModel,
  type WorkflowErrorGroup,
  type WorkflowFailureItem,
  type WorkflowLayerId,
  type WorkflowNodeModel,
  type WorkflowNodeSession,
  type WorkflowNodeStatus,
} from './team-workflow-canvas-model.js';

export type WorkflowBoardTone = 'sky' | 'lilac' | 'amber' | 'mint' | 'slate';

export const WORKFLOW_BOARD_TONES: Readonly<Record<WorkflowLayerId, WorkflowBoardTone>> = {
  reception: 'sky',
  pm1: 'lilac',
  pm2: 'amber',
  executor: 'mint',
  tester: 'sky',
  reviewer: 'slate',
};

export interface WorkflowBoardMessage {
  readonly id: string;
  readonly time: string;
  readonly author: string;
  readonly role: 'user' | 'agent';
  readonly tag: string;
  readonly text: string;
  readonly live?: boolean;
}

export interface WorkflowBoardDetailRow {
  readonly id: string;
  readonly label: string;
  readonly status: WorkflowNodeStatus;
  readonly progress: number;
  readonly meta?: string;
}

export interface WorkflowBoardLayerDiagnostics {
  readonly groups: readonly WorkflowErrorGroup[];
  readonly items: readonly WorkflowFailureItem[];
  readonly dismissableIds: readonly string[];
  readonly count: number;
}

/** 层级成员：团队编制（rosterSlots）为权威名单，按 personaKey 合并该成员的运行时会话。 */
export interface WorkflowBoardMember {
  /** personaKey（编制/会话共享）或会话/编制回退 id，用于渲染 key。 */
  readonly id: string;
  readonly name: string;
  /** 角色专长（来自团队编制，如 前端 / 后端）；会话未命中编制时为空。 */
  readonly role: string | null;
  readonly state: HandoffState | 'idle';
  readonly stateLabel: string;
  readonly active: boolean;
  readonly substateLabel: string | null;
  readonly title?: string;
  /** 合并到该成员的会话数（同一 personaKey 的多个会话归为一名成员）。 */
  readonly sessionCount: number;
  /** 关联的会话 id（用于展示短 id / 排障）。 */
  readonly sessionIds: readonly string[];
  /** 该成员的详细对话（时间正序，保留完整正文，上限 60 条；含流式实时消息）。 */
  readonly messages: readonly WorkflowBoardMessage[];
  readonly messageCount: number;
  /** 是否有正在流式输出的实时消息。 */
  readonly streaming: boolean;
}

export interface WorkflowBoardLayerCard {
  readonly layer: WorkflowLayerId;
  readonly label: string;
  readonly shortLabel: string;
  readonly roleLabel: string;
  readonly description: string;
  readonly tone: WorkflowBoardTone;
  readonly status: WorkflowNodeStatus;
  readonly statusText: string;
  readonly failureCount: number;
  /** 全部层级消息（上限 20 条，时间正序）；卡片取末尾 2 条预览。 */
  readonly messages: readonly WorkflowBoardMessage[];
  readonly messageCount: number;
  readonly details: readonly WorkflowBoardDetailRow[];
  readonly diagnostics: WorkflowBoardLayerDiagnostics;
  readonly recentEntries: readonly TeamDynamicEntry[];
  /** 该层级下的成员（活跃优先，其次按状态流转顺序）。 */
  readonly members: readonly WorkflowBoardMember[];
  readonly activeMemberCount: number;
}

export interface TeamWorkflowBoardModel {
  readonly layers: readonly WorkflowBoardLayerCard[];
  readonly entries: readonly TeamDynamicEntry[];
  readonly canvasModel: TeamWorkflowCanvasModel;
  readonly totalFailed: number;
  readonly hasRetryableFailure: boolean;
  readonly failedLayerId: WorkflowLayerId | null;
}

export interface BuildTeamWorkflowBoardModelInput {
  readonly entries: readonly TeamDynamicEntry[];
  readonly handoffs?: readonly HandoffEntry[];
  readonly failedHandoffs?: readonly HandoffEntry[];
  readonly selectedTeam: AgentTeamsSidebarTeam | null;
  readonly layerNodes?: readonly LayerNode[];
  readonly layerMessages?: readonly LayerMessages[];
  readonly taskLanes?: readonly AgentTeamsTaskLane[];
  /** 团队编制（根会话 metadata.teamDefinition.memberSlots）：每层的权威成员名单。 */
  readonly rosterSlots?: readonly TeamRosterSlot[];
}

const BOARD_MESSAGE_LIMIT = 20;
const BOARD_DETAIL_LIMIT = 4;
/** 单个成员详细对话保留的消息条数上限（时间正序，超出保留最新）。 */
const MEMBER_MESSAGE_LIMIT = 60;
/** 成员详细对话单条正文长度上限（保留完整段落，仅防御超长消息）。 */
const MEMBER_MESSAGE_TEXT_LIMIT = 2000;

function formatClockTime(value: number | string | undefined): string {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return new Date(value).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = parseServerTimestamp(value);
    if (parsed !== null) {
      return new Date(parsed).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
    }
  }
  return '--:--';
}

function progressForStatus(status: WorkflowNodeStatus): number {
  if (status === 'done') {
    return 100;
  }
  if (status === 'running') {
    return 60;
  }
  return 0;
}

function mapHandoffDetailStatus(state: HandoffState | undefined): WorkflowNodeStatus {
  switch (state) {
    case 'completed':
      return 'done';
    case 'failed':
      return 'failed';
    case 'running':
    case 'claimed':
      return 'running';
    case 'pending':
      return 'waiting';
    default:
      return 'idle';
  }
}

function collectLayerMessages(input: {
  layerId: WorkflowLayerId;
  layerMessages: readonly LayerMessages[];
  entries: readonly TeamDynamicEntry[];
}): { messages: WorkflowBoardMessage[]; messageCount: number } {
  const layerDef = getWorkflowLayer(input.layerId);
  const messages: WorkflowBoardMessage[] = [];
  for (const instance of input.layerMessages) {
    if (instance.layer !== input.layerId) {
      continue;
    }
    const author = instance.displayName?.trim() || layerDef.label;
    const sessionId = instance.sessionIds[0] ?? input.layerId;
    instance.messages.forEach((message, index) => {
      const role = message.role === 'user' ? 'user' : 'agent';
      const live = message.status === 'streaming';
      messages.push({
        id: `${sessionId}-${message.id || index}`,
        time: formatClockTime(message.createdAt),
        author: role === 'user' ? '你' : author,
        role,
        tag: role === 'user' ? '提问' : live ? '实时' : '消息',
        text: getTeamMessagePreviewText(message, 160),
        ...(live ? { live: true } : {}),
      });
    });
    if (instance.streamingMessage) {
      messages.push({
        id: `streaming-${sessionId}`,
        time: formatClockTime(instance.streamingMessage.createdAt),
        author,
        role: 'agent',
        tag: '实时',
        text: getTeamMessagePreviewText(instance.streamingMessage, 160),
        live: true,
      });
    }
  }
  if (messages.length === 0) {
    const layerEntries = input.entries
      .filter((entry) => resolveTeamDynamicEntryLayer(entry) === input.layerId)
      .slice(0, 2)
      .reverse();
    for (const entry of layerEntries) {
      messages.push({
        id: `entry-${entry.id}`,
        time: entry.timeLabel,
        author: layerDef.label,
        role: 'agent',
        tag: '动态',
        text: `${entry.title} · ${entry.summary}`,
      });
    }
  }
  const capped = messages.slice(-BOARD_MESSAGE_LIMIT);
  return { messages: capped, messageCount: Math.max(messages.length, capped.length) };
}

function buildExecutorDetails(
  layerId: WorkflowLayerId,
  handoffs: readonly HandoffEntry[],
  taskLanes: readonly AgentTeamsTaskLane[],
): WorkflowBoardDetailRow[] {
  const laneCards = taskLanes.flatMap((lane) =>
    lane.cards.map((card) => ({ laneId: lane.id, card })),
  );
  if (laneCards.length > 0) {
    return laneCards.slice(0, 6).map(({ laneId, card }) => {
      const status: WorkflowNodeStatus =
        laneId === 'review' ? 'done' : laneId === 'doing' ? 'running' : 'waiting';
      return {
        id: `task-${card.id}`,
        label: card.title,
        status,
        progress: progressForStatus(status),
        meta: card.assignee,
      };
    });
  }
  return buildHandoffDetails(layerId, handoffs);
}

function buildHandoffDetails(
  layerId: WorkflowLayerId,
  handoffs: readonly HandoffEntry[],
): WorkflowBoardDetailRow[] {
  const relevant =
    layerId === 'reception'
      ? handoffs.filter((handoff) => handoff.fromRoleLayer === 'reception')
      : handoffs.filter((handoff) => handoff.toRoleLayer === layerId);
  const sorted = relevant.toSorted((left, right) => right.updatedAt - left.updatedAt);
  return sorted.slice(0, BOARD_DETAIL_LIMIT).map((handoff) => {
    const from = getRoleLayerIdentity(handoff.fromRoleLayer);
    const to = getRoleLayerIdentity(handoff.toRoleLayer);
    const summary = handoff.summary?.trim() || handoff.failureReason?.trim();
    const status = mapHandoffDetailStatus(handoff.state);
    return {
      id: `handoff-${handoff.id}`,
      label: summary || `${from.short} → ${to.short}`,
      status,
      progress: progressForStatus(status),
    };
  });
}

function buildDetailsForLayer(input: {
  layerId: WorkflowLayerId;
  handoffs: readonly HandoffEntry[];
  taskLanes: readonly AgentTeamsTaskLane[];
  entries: readonly TeamDynamicEntry[];
}): WorkflowBoardDetailRow[] {
  const rows =
    input.layerId === 'executor'
      ? buildExecutorDetails(input.layerId, input.handoffs, input.taskLanes)
      : buildHandoffDetails(input.layerId, input.handoffs);
  if (rows.length > 0) {
    return rows;
  }
  const layerEntries = input.entries
    .filter((entry) => resolveTeamDynamicEntryLayer(entry) === input.layerId)
    .slice(0, 2)
    .reverse();
  return layerEntries.map((entry) => {
    const status: WorkflowNodeStatus =
      entry.tone === 'success'
        ? 'done'
        : entry.tone === 'danger'
          ? 'failed'
          : entry.tone === 'warning'
            ? 'waiting'
            : 'running';
    return {
      id: `entry-${entry.id}`,
      label: `${entry.title} · ${entry.summary}`,
      status,
      progress: progressForStatus(status),
    };
  });
}

function buildLayerDiagnostics(
  layerId: WorkflowLayerId,
  diagnostics: WorkflowDiagnosticsModel,
): WorkflowBoardLayerDiagnostics {
  // 会话级兜底失败（无 handoff 级失败，仅 team.taskFailed）没有具体层级，
  // 统一归到规划层展示，与旧错误简报的「会话级」口径保持可见性。
  // 分组必须直接沿用 diagnostics.groups（含 session-level 条目），否则详情浮层会静默为空。
  if (layerId === 'pm1' && diagnostics.totalFailed > 0 && diagnostics.failedLayerId === null) {
    return {
      groups: diagnostics.groups,
      items: diagnostics.groups.flatMap((group) => group.items),
      dismissableIds: diagnostics.dismissableHandoffIds,
      count: diagnostics.totalFailed,
    };
  }
  const layerFailedHandoffs = diagnostics.visibleFailedHandoffs.filter(
    (handoff) => handoff.toRoleLayer === layerId,
  );
  const groups =
    layerFailedHandoffs.length > 0 ? buildWorkflowErrorGroups(layerFailedHandoffs) : [];
  const items = groups.flatMap((group) => group.items);
  const dismissableIds = collectWorkflowDismissableHandoffIds(layerFailedHandoffs);
  return { groups, items, dismissableIds, count: layerFailedHandoffs.length };
}

/** 活跃成员口径：正在执行 / 已认领（等待接手属于排队态，不计入活跃）。 */
function isActiveMemberState(state: HandoffState | 'idle'): boolean {
  return state === 'running' || state === 'claimed';
}

const MEMBER_STATE_ORDER: Record<HandoffState | 'idle', number> = {
  running: 0,
  claimed: 1,
  pending: 2,
  failed: 3,
  completed: 4,
  cancelled: 5,
  idle: 6,
};

interface LayerMemberDraft {
  id: string;
  name: string;
  nameLocked: boolean;
  role: string | null;
  state: HandoffState | 'idle';
  stateLabel: string;
  substateLabel: string | null;
  title?: string;
  sessionIds: string[];
}

function buildLayerMembers(input: {
  readonly layerId: WorkflowLayerId;
  readonly sessions: readonly WorkflowNodeSession[];
  readonly rosterSlots: readonly TeamRosterSlot[];
  readonly layerMessages: readonly LayerMessages[];
}): WorkflowBoardMember[] {
  const layerDef = getWorkflowLayer(input.layerId);
  const drafts = new Map<string, LayerMemberDraft>();
  const order: string[] = [];
  const addDraft = (draft: LayerMemberDraft): void => {
    drafts.set(draft.id, draft);
    order.push(draft.id);
  };

  // 1 · 团队编制是成员名单的权威来源：先按编制顺序落座（尚无会话时显示待命）
  for (const slot of input.rosterSlots) {
    if (resolveDisplayRosterLayer(slot) !== input.layerId) {
      continue;
    }
    const personaKey = slot.personaKey?.trim();
    const id = personaKey ? `persona:${personaKey}` : `roster:${slot.id}`;
    if (drafts.has(id)) {
      continue;
    }
    const specialty = resolveSpecialtyLabel(slot.specialty);
    const displayName = slot.displayName?.trim();
    addDraft({
      id,
      name: displayName || specialty || layerDef.label,
      nameLocked: Boolean(displayName),
      role: specialty || null,
      state: 'idle',
      stateLabel: '待命',
      substateLabel: null,
      sessionIds: [],
    });
  }

  // 2 · 运行时会话按 personaKey 合并到编制成员；未命中编制的会话作为额外成员追加
  const sessionToMember = new Map<string, string>();
  for (const session of input.sessions) {
    const personaKey = session.personaKey?.trim();
    const id = personaKey ? `persona:${personaKey}` : `session:${session.sessionId}`;
    const existing = drafts.get(id);
    if (!existing) {
      addDraft({
        id,
        name: session.label,
        nameLocked: false,
        role: null,
        state: session.state,
        stateLabel: session.stateLabel,
        substateLabel: session.substateLabel,
        ...(session.title ? { title: session.title } : {}),
        sessionIds: [session.sessionId],
      });
      sessionToMember.set(session.sessionId, id);
      continue;
    }
    existing.sessionIds.push(session.sessionId);
    sessionToMember.set(session.sessionId, id);
    // 同一成员的多个会话：保留更活跃的状态，任务/子状态取活跃会话
    const nextPriority = MEMBER_STATE_ORDER[session.state];
    const currentPriority = MEMBER_STATE_ORDER[existing.state];
    if (nextPriority < currentPriority) {
      existing.state = session.state;
      existing.stateLabel = session.stateLabel;
      existing.substateLabel = session.substateLabel;
      if (session.title) {
        existing.title = session.title;
      } else {
        delete existing.title;
      }
      if (!existing.nameLocked && session.label) {
        existing.name = session.label;
      }
    } else if (nextPriority === currentPriority) {
      if (!existing.title && session.title) {
        existing.title = session.title;
      }
      if (!existing.substateLabel && session.substateLabel) {
        existing.substateLabel = session.substateLabel;
      }
    }
  }

  // 3 · 把各会话实例的消息按 sessionId 归到成员名下，拼出每个成员的详细对话
  const sessionLayerById = new Map(
    input.sessions.map((session) => [session.sessionId, session.roleLayer] as const),
  );
  const messageBuckets = new Map<
    string,
    Array<{
      readonly createdAt: number;
      readonly order: number;
      readonly message: WorkflowBoardMessage;
    }>
  >();
  const streamingBuckets = new Map<string, WorkflowBoardMessage[]>();
  let messageOrder = 0;
  for (const instance of input.layerMessages) {
    const matchedSessionLayer = instance.sessionIds
      .map((sessionId) => sessionLayerById.get(sessionId))
      .find((layer): layer is NonNullable<typeof layer> => layer != null);
    if ((matchedSessionLayer ?? instance.layer) !== input.layerId) {
      continue;
    }
    let targetId = instance.sessionIds
      .map((sessionId) => sessionToMember.get(sessionId))
      .find((id): id is string => Boolean(id));
    if (!targetId) {
      // 兜底：会话不在 layerNodes（例如刚创建）时按显示名匹配同层成员
      const displayName = instance.displayName?.trim();
      if (displayName) {
        targetId = order.find((draftId) => drafts.get(draftId)?.name === displayName);
      }
    }
    if (!targetId) {
      continue;
    }
    const author = instance.displayName?.trim() || layerDef.label;
    const bucket = messageBuckets.get(targetId) ?? [];
    messageBuckets.set(targetId, bucket);
    for (const message of instance.messages) {
      const role = message.role === 'user' ? 'user' : 'agent';
      const live = message.status === 'streaming';
      const createdAt = typeof message.createdAt === 'number' ? message.createdAt : 0;
      bucket.push({
        createdAt,
        order: messageOrder++,
        message: {
          id: `${instance.sessionIds[0] ?? targetId}-${message.id || messageOrder}`,
          time: formatClockTime(message.createdAt),
          author: role === 'user' ? '你' : author,
          role,
          tag: role === 'user' ? '提问' : live ? '实时' : '消息',
          text: getTeamMessagePreviewText(message, MEMBER_MESSAGE_TEXT_LIMIT),
          ...(live ? { live: true } : {}),
        },
      });
    }
    if (instance.streamingMessage) {
      const streaming = instance.streamingMessage;
      const list = streamingBuckets.get(targetId) ?? [];
      list.push({
        id: `member-streaming-${targetId}`,
        time: formatClockTime(streaming.createdAt),
        author,
        role: 'agent',
        tag: '实时',
        text: getTeamMessagePreviewText(streaming, MEMBER_MESSAGE_TEXT_LIMIT),
        live: true,
      });
      streamingBuckets.set(targetId, list);
    }
  }

  return order
    .map((id) => drafts.get(id)!)
    .map((draft) => {
      const bucket = [...(messageBuckets.get(draft.id) ?? [])].sort(
        (left, right) => left.createdAt - right.createdAt || left.order - right.order,
      );
      const streaming = streamingBuckets.get(draft.id) ?? [];
      const allMessages = [...bucket.map((item) => item.message), ...streaming];
      const messages = allMessages.slice(-MEMBER_MESSAGE_LIMIT);
      return {
        id: draft.id,
        name: draft.name,
        role: draft.role,
        state: draft.state,
        stateLabel: draft.stateLabel,
        active: isActiveMemberState(draft.state),
        substateLabel: draft.substateLabel,
        ...(draft.title ? { title: draft.title } : {}),
        sessionCount: draft.sessionIds.length,
        sessionIds: draft.sessionIds,
        messages,
        messageCount: allMessages.length,
        streaming: messages.some((message) => message.live === true),
      };
    })
    .toSorted((left, right) => MEMBER_STATE_ORDER[left.state] - MEMBER_STATE_ORDER[right.state]);
}

function buildLayerCard(input: {
  node: WorkflowNodeModel;
  entries: readonly TeamDynamicEntry[];
  handoffs: readonly HandoffEntry[];
  taskLanes: readonly AgentTeamsTaskLane[];
  layerMessages: readonly LayerMessages[];
  diagnostics: WorkflowDiagnosticsModel;
  rosterSlots: readonly TeamRosterSlot[];
}): WorkflowBoardLayerCard {
  const layerId = input.node.id;
  const layerDef = getWorkflowLayer(layerId);
  const { messages, messageCount } = collectLayerMessages({
    layerId,
    layerMessages: input.layerMessages,
    entries: input.entries,
  });
  const details = buildDetailsForLayer({
    layerId,
    handoffs: input.handoffs,
    taskLanes: input.taskLanes,
    entries: input.entries,
  });
  const diagnostics = buildLayerDiagnostics(layerId, input.diagnostics);
  const members = buildLayerMembers({
    layerId,
    sessions: input.node.sessions,
    rosterSlots: input.rosterSlots,
    layerMessages: input.layerMessages,
  });
  const sessionFallback =
    layerId === 'pm1' &&
    input.diagnostics.totalFailed > 0 &&
    input.diagnostics.failedLayerId === null;
  const status: WorkflowNodeStatus =
    sessionFallback && diagnostics.count > 0 ? 'failed' : input.node.status;
  const failureCount = diagnostics.count || input.node.failureCount;
  const statusText =
    status === 'failed' && failureCount > 0
      ? `阻塞 · ${failureCount} 项失败`
      : input.node.statusText;
  return {
    layer: layerId,
    label: input.node.label,
    shortLabel: layerDef.shortLabel,
    roleLabel: input.node.roleLabel,
    description: input.node.description,
    tone: WORKFLOW_BOARD_TONES[layerId],
    status,
    statusText,
    failureCount,
    messages,
    messageCount,
    details,
    diagnostics,
    recentEntries: input.node.recentEntries,
    members,
    activeMemberCount: members.filter((member) => member.active).length,
  };
}

export function buildTeamWorkflowBoardModel(
  input: BuildTeamWorkflowBoardModelInput,
): TeamWorkflowBoardModel {
  const handoffs = input.handoffs ?? [];
  const layerNodes = input.layerNodes ?? [];
  const layerMessages = input.layerMessages ?? [];
  const taskLanes = input.taskLanes ?? [];
  const rosterSlots = input.rosterSlots ?? [];
  const canvasModel = buildTeamWorkflowCanvasModel({
    entries: input.entries,
    handoffs,
    failedHandoffs: input.failedHandoffs ?? [],
    selectedTeam: input.selectedTeam,
    layerNodes,
  });
  const layers = canvasModel.nodes.map((node) =>
    buildLayerCard({
      node,
      entries: input.entries,
      handoffs,
      taskLanes,
      layerMessages,
      diagnostics: canvasModel.diagnostics,
      rosterSlots,
    }),
  );
  return {
    layers,
    entries: input.entries,
    canvasModel,
    totalFailed: canvasModel.diagnostics.totalFailed,
    hasRetryableFailure: canvasModel.diagnostics.hasRetryableFailure,
    failedLayerId: canvasModel.diagnostics.failedLayerId,
  };
}

/** 供画布动态面板筛选使用：按层级过滤全局团队动态。 */
export function filterWorkflowBoardEntries(
  entries: readonly TeamDynamicEntry[],
  filter: WorkflowLayerId | 'all',
): TeamDynamicEntry[] {
  if (filter === 'all') {
    return [...entries];
  }
  return entries.filter((entry) => resolveTeamDynamicEntryLayer(entry) === filter);
}
