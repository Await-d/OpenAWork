/**
 * 团队工作流画布 · 纯数据模型
 *
 * 把团队动态（TeamDynamicEntry[]）与 handoff 快照（失败 / 活跃）聚合为：
 *   - 6 个工作流节点（接待 / 规划 / 管控 / 执行 / 测试 / 评审）的状态与失败计数
 *   - 错误诊断分组（保留原 ErrorDiagnosticsPanel 的分类、可关闭判定、截断与兜底口径）
 *   - 画布摘要与动态计数
 *
 * 全部为纯函数，不依赖 React / DOM，方便单测直接锁定语义。
 */

import type {
  HandoffEntry,
  HandoffState,
  LayerNode,
  TeamRoleLayer,
} from '../../../../../stores/team/team-events.js';
import { substateLabelAny } from '../../data/substates.js';
import { isHandoffDismissable } from '../../data/team-handoff-dismissability.js';
import { getRoleLayerIdentity } from '../../data/role-layer-identity.js';
import type { AgentTeamsSidebarTeam } from '../../data/team-runtime-types.js';
import type { TeamDynamicEntry } from './team-dynamic-events.js';

/** 画布时间线最多保留的动态条数（按合并后的分组计数）。 */
export const TEAM_WORKFLOW_DYNAMIC_ENTRY_LIMIT = 24;

/** 每个诊断分组内联展示的最大条目数；超出部分折叠为摘要 + 批量关闭入口。 */
export const WORKFLOW_DIAGNOSTIC_ITEM_LIMIT = 5;

/** 浮层最大高度上限与距画布裁剪边的安全间距（px）。 */
export const WORKFLOW_OVERLAY_MAX_HEIGHT = 440;
export const WORKFLOW_OVERLAY_GAP = 16;

/**
 * 依据画布上方到裁剪祖先顶部的可用高度，计算浮层的 max-height。
 *
 * 画布固定在输入框上方（贴近 composer）后，浮层向上展开（`bottom: calc(100% + gap)`），
 * 可用高度由「画布顶边 - 裁剪祖先顶边」决定。
 * 返回 null 表示无法测量（如 jsdom / 未布局），调用方回退到 CSS 默认值。
 */
export function computeWorkflowOverlayMaxHeight(rootTop: number, clipTop: number): number | null {
  if (!Number.isFinite(rootTop) || !Number.isFinite(clipTop) || rootTop <= 0) {
    return null;
  }
  const available = Math.floor(rootTop - clipTop - WORKFLOW_OVERLAY_GAP);
  if (available <= 0) {
    return null;
  }
  return Math.min(WORKFLOW_OVERLAY_MAX_HEIGHT, available);
}

export type WorkflowLayerId = 'reception' | 'pm1' | 'pm2' | 'executor' | 'tester' | 'reviewer';
export type WorkflowNodeStatus = 'done' | 'failed' | 'running' | 'waiting' | 'idle';
export type WorkflowLiveState = 'blocked' | 'running' | 'done' | 'idle';
export type WorkflowErrorCategory = 'api_timeout' | 'syntax_error' | 'tool_binding' | 'unknown';

export interface WorkflowLayerDefinition {
  readonly id: WorkflowLayerId;
  readonly label: string;
  readonly shortLabel: string;
  readonly roleLabel: string;
  readonly description: string;
}

function defineWorkflowLayer(
  id: WorkflowLayerId,
  roleLabel: string,
  description: string,
): WorkflowLayerDefinition {
  const identity = getRoleLayerIdentity(id);
  return {
    id,
    label: identity.label,
    shortLabel: identity.short,
    roleLabel,
    description,
  };
}

export const WORKFLOW_LAYERS: readonly [WorkflowLayerDefinition, ...WorkflowLayerDefinition[]] = [
  defineWorkflowLayer('reception', '需求接待', '承接用户输入，整理上下文并把需求派发给规划层。'),
  defineWorkflowLayer('pm1', '任务规划', '把需求拆解为可执行的任务清单，并生成交接单。'),
  defineWorkflowLayer('pm2', '质量管控', '审核规划产出与执行结果，控制重试、暂停与回退。'),
  defineWorkflowLayer('executor', '执行落地', '按任务清单并行执行，产出代码、样式与文档。'),
  defineWorkflowLayer('tester', '验证测试', '运行测试与回归检查，汇总通过率与阻塞问题。'),
  defineWorkflowLayer('reviewer', '交付评审', '复核交付质量并生成评审结论与产出清单。'),
];

const WORKFLOW_LAYER_ID_SET = new Set<string>(WORKFLOW_LAYERS.map((layer) => layer.id));

export function isWorkflowLayerId(value: string | null | undefined): value is WorkflowLayerId {
  return typeof value === 'string' && WORKFLOW_LAYER_ID_SET.has(value);
}

export function getWorkflowLayer(layerId: WorkflowLayerId): WorkflowLayerDefinition {
  for (const layer of WORKFLOW_LAYERS) {
    if (layer.id === layerId) {
      return layer;
    }
  }
  return WORKFLOW_LAYERS[0];
}

const ENTRY_LAYER_ALIAS: Record<string, WorkflowLayerId> = {
  reception: 'reception',
  RE: 'reception',
  re: 'reception',
  接待: 'reception',
  接待层: 'reception',
  pm1: 'pm1',
  PM1: 'pm1',
  c: 'pm1',
  规划: 'pm1',
  规划层: 'pm1',
  pm2: 'pm2',
  PM2: 'pm2',
  d: 'pm2',
  管控: 'pm2',
  管控层: 'pm2',
  executor: 'executor',
  EX: 'executor',
  e: 'executor',
  执行: 'executor',
  执行层: 'executor',
  tester: 'tester',
  QA: 'tester',
  f: 'tester',
  测试: 'tester',
  测试层: 'tester',
  reviewer: 'reviewer',
  RV: 'reviewer',
  g: 'reviewer',
  评审: 'reviewer',
  评审层: 'reviewer',
};

export function resolveTeamDynamicEntryLayer(entry: TeamDynamicEntry): WorkflowLayerId | null {
  if (entry.layer && isWorkflowLayerId(entry.layer)) {
    return entry.layer;
  }
  const label = entry.layerLabel?.trim();
  if (!label) {
    return null;
  }
  return ENTRY_LAYER_ALIAS[label] ?? null;
}

/**
 * 动态的 `detail` 在事件映射里经常只是「层级 · 事件名」的重复信息；
 * 只有真正带来额外上下文（如澄清问题预览 / 自定义 detail）时才展示。
 */
export function resolveWorkflowEntryDetail(entry: TeamDynamicEntry): string | null {
  const detail = entry.detail?.trim();
  if (!detail) {
    return null;
  }
  if (detail === entry.summary.trim()) {
    return null;
  }
  if (entry.layerLabel && detail === `${entry.layerLabel} · ${entry.eventLabel}`) {
    return null;
  }
  return detail;
}

// ─── 错误诊断模型（与旧 ErrorDiagnosticsPanel 口径保持一致）──────────────

const ERROR_LAYER_LABELS: Record<string, string> = {
  user: '用户',
  reception: '接待',
  pm1: '规划层',
  pm2: '管控层',
  executor: '执行',
  tester: '测试',
  reviewer: '评审',
};

const CATEGORY_META: Record<WorkflowErrorCategory, { label: string; icon: string }> = {
  api_timeout: { label: 'API 超时 / 网络异常', icon: '⏱' },
  syntax_error: { label: '代码生成语法错误', icon: '✖' },
  tool_binding: { label: '工具绑定冲突', icon: '🔗' },
  unknown: { label: '其他异常', icon: '⚠' },
};

export function classifyWorkflowError(message: string): WorkflowErrorCategory {
  const lower = message.toLowerCase();
  if (
    lower.includes('timeout') ||
    lower.includes('timed out') ||
    lower.includes('超时') ||
    lower.includes('econnreset') ||
    lower.includes('enotfound') ||
    lower.includes('network') ||
    lower.includes('网络')
  ) {
    return 'api_timeout';
  }
  if (
    lower.includes('syntax') ||
    lower.includes('语法') ||
    lower.includes('parse error') ||
    lower.includes('unexpected token') ||
    lower.includes('compilation')
  ) {
    return 'syntax_error';
  }
  if (
    lower.includes('tool') ||
    lower.includes('binding') ||
    lower.includes('工具') ||
    lower.includes('绑定') ||
    lower.includes('command not found') ||
    lower.includes('no such tool')
  ) {
    return 'tool_binding';
  }
  return 'unknown';
}

export interface WorkflowFailureItem {
  readonly handoffId: string;
  readonly layer: WorkflowLayerId | null;
  readonly layerLabel: string;
  readonly message: string;
  readonly dismissable: boolean;
  readonly sessionId?: string;
  /** handoff 的请求摘要（goal / rewrittenIntent 等），与失败原因分开展示。 */
  readonly summary?: string;
  readonly retryCount?: number;
  readonly paused?: boolean;
  readonly recoverable?: boolean;
  readonly updatedAt?: number;
  readonly startedAt?: number;
  readonly endedAt?: number;
  readonly fromLayerLabel?: string;
  readonly toLayerLabel?: string;
}

export interface WorkflowErrorGroup {
  readonly category: WorkflowErrorCategory;
  readonly label: string;
  readonly icon: string;
  readonly items: readonly WorkflowFailureItem[];
}

function partitionDismissableFirst(items: readonly WorkflowFailureItem[]): WorkflowFailureItem[] {
  const dismissable: WorkflowFailureItem[] = [];
  const rest: WorkflowFailureItem[] = [];
  for (const item of items) {
    if (item.dismissable) {
      dismissable.push(item);
    } else {
      rest.push(item);
    }
  }
  return [...dismissable, ...rest];
}

function toWorkflowFailureItem(handoff: HandoffEntry): WorkflowFailureItem {
  const message = handoff.failureReason ?? handoff.summary ?? '未知错误';
  const summary = handoff.summary?.trim();
  const from = getRoleLayerIdentity(handoff.fromRoleLayer);
  const to = getRoleLayerIdentity(handoff.toRoleLayer);
  return {
    handoffId: handoff.id,
    layer: isWorkflowLayerId(handoff.toRoleLayer) ? handoff.toRoleLayer : null,
    layerLabel: handoff.toRoleLayer
      ? (ERROR_LAYER_LABELS[handoff.toRoleLayer] ?? handoff.toRoleLayer)
      : '未知',
    message,
    dismissable: isHandoffDismissable(handoff),
    ...(handoff.sessionId ? { sessionId: handoff.sessionId } : {}),
    ...(summary && summary !== message ? { summary } : {}),
    retryCount: handoff.retryCount ?? 0,
    paused: handoff.paused === true,
    recoverable: handoff.recoverableFailure === true,
    updatedAt: handoff.updatedAt,
    ...(typeof handoff.startedAt === 'number' ? { startedAt: handoff.startedAt } : {}),
    ...(typeof handoff.endedAt === 'number' ? { endedAt: handoff.endedAt } : {}),
    fromLayerLabel: from.label,
    toLayerLabel: to.label,
  };
}

/** 把可见失败 handoff 按错误类别分组，并稳定把可关闭项排在分组前面。 */
export function buildWorkflowErrorGroups(
  visibleFailedHandoffs: readonly HandoffEntry[],
): WorkflowErrorGroup[] {
  const grouped = new Map<WorkflowErrorCategory, WorkflowFailureItem[]>();
  for (const handoff of visibleFailedHandoffs) {
    const item = toWorkflowFailureItem(handoff);
    const category = classifyWorkflowError(item.message);
    const list = grouped.get(category) ?? [];
    list.push(item);
    grouped.set(category, list);
  }
  return Array.from(grouped.entries()).map(([category, items]) => ({
    category,
    label: CATEGORY_META[category].label,
    icon: CATEGORY_META[category].icon,
    items: partitionDismissableFirst(items),
  }));
}

export function isVisibleFailedHandoff(handoff: HandoffEntry): boolean {
  return handoff.state === 'failed' && handoff.reviewDispositionHandled !== true;
}

export interface WorkflowDiagnosticsModel {
  readonly visibleFailedHandoffs: readonly HandoffEntry[];
  readonly totalFailed: number;
  readonly hasRetryableFailure: boolean;
  readonly groups: readonly WorkflowErrorGroup[];
  readonly failedLayerCounts: Readonly<Record<WorkflowLayerId, number>>;
  readonly failedLayerId: WorkflowLayerId | null;
  readonly dismissableHandoffIds: readonly string[];
  readonly retryableCount: number;
  readonly dismissableCount: number;
  readonly failedLayerCount: number;
  readonly latestFailureAt: number | null;
}

function createEmptyLayerCounts(): Record<WorkflowLayerId, number> {
  return {
    reception: 0,
    pm1: 0,
    pm2: 0,
    executor: 0,
    tester: 0,
    reviewer: 0,
  };
}

export function collectWorkflowDismissableHandoffIds(
  visibleFailedHandoffs: readonly HandoffEntry[],
): string[] {
  return visibleFailedHandoffs
    .filter((handoff) => isHandoffDismissable(handoff))
    .map((handoff) => handoff.id);
}

export function buildWorkflowDiagnostics(
  failedHandoffs: readonly HandoffEntry[],
  selectedTeam: AgentTeamsSidebarTeam | null,
): WorkflowDiagnosticsModel {
  const visibleFailedHandoffs = failedHandoffs.filter(isVisibleFailedHandoff);
  const taskFailedCount = selectedTeam?.taskFailed ?? 0;
  const totalFailed = Math.max(taskFailedCount, visibleFailedHandoffs.length);
  const hasRetryableFailure = visibleFailedHandoffs.some(
    (handoff) => handoff.recoverableFailure === true,
  );

  let groups = buildWorkflowErrorGroups(visibleFailedHandoffs);
  if (groups.length === 0 && totalFailed > 0) {
    // 没有 handoff 级失败但 selectedTeam 仍报失败任务时，回落到会话级条目
    // （与旧 ErrorDiagnosticsPanel 一致，避免失败简报静默消失）。
    groups = [
      {
        category: 'unknown',
        label: CATEGORY_META.unknown.label,
        icon: CATEGORY_META.unknown.icon,
        items: [
          {
            handoffId: 'session-level',
            layer: null,
            layerLabel: '会话级',
            message: `${totalFailed} 个任务执行失败，详细信息请查看任务看板`,
            dismissable: false,
            ...(selectedTeam?.id ? { sessionId: selectedTeam.id } : {}),
          },
        ],
      },
    ];
  }

  const failedLayerCounts = createEmptyLayerCounts();
  for (const handoff of visibleFailedHandoffs) {
    if (isWorkflowLayerId(handoff.toRoleLayer)) {
      failedLayerCounts[handoff.toRoleLayer] += 1;
    }
  }
  const failedLayerId =
    WORKFLOW_LAYERS.find((layer) => failedLayerCounts[layer.id] > 0)?.id ?? null;
  const dismissableHandoffIds = collectWorkflowDismissableHandoffIds(visibleFailedHandoffs);
  const retryableCount = visibleFailedHandoffs.filter(
    (handoff) => handoff.recoverableFailure === true,
  ).length;
  const failedLayerCount = WORKFLOW_LAYERS.filter(
    (layer) => failedLayerCounts[layer.id] > 0,
  ).length;
  const latestFailureAt = visibleFailedHandoffs.reduce<number | null>(
    (latest, handoff) =>
      latest === null || handoff.updatedAt > latest ? handoff.updatedAt : latest,
    null,
  );

  return {
    visibleFailedHandoffs,
    totalFailed,
    hasRetryableFailure,
    groups,
    failedLayerCounts,
    failedLayerId,
    dismissableHandoffIds,
    retryableCount,
    dismissableCount: dismissableHandoffIds.length,
    failedLayerCount,
    latestFailureAt,
  };
}

// ─── 节点状态 ────────────────────────────────────────────────────────

const HANDOFF_STATE_LABELS: Record<HandoffState, string> = {
  pending: '等待接手',
  claimed: '已认领',
  running: '执行中',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
};

export interface WorkflowNodeHandoff {
  readonly id: string;
  readonly direction: 'inbound' | 'outbound';
  readonly state: HandoffState;
  readonly stateLabel: string;
  readonly fromLayerLabel: string;
  readonly toLayerLabel: string;
  readonly summary?: string;
  readonly failureReason?: string;
  readonly retryCount: number;
  readonly paused: boolean;
  readonly recoverableFailure: boolean;
  readonly dismissableFailure: boolean;
  readonly startedAt?: number;
  readonly endedAt?: number;
  readonly updatedAt: number;
  readonly sessionId?: string;
}

export interface WorkflowNodeSession {
  readonly sessionId: string;
  readonly roleLayer: TeamRoleLayer;
  readonly label: string;
  readonly state: HandoffState | 'idle';
  readonly stateLabel: string;
  readonly substateLabel: string | null;
  readonly title?: string;
  /** 角色实例标识：用于把同一成员的多个会话与团队编制合并。 */
  readonly personaKey?: string;
}

export interface WorkflowNodeModel {
  readonly id: WorkflowLayerId;
  readonly label: string;
  readonly shortLabel: string;
  readonly roleLabel: string;
  readonly description: string;
  readonly status: WorkflowNodeStatus;
  readonly statusText: string;
  readonly failureCount: number;
  readonly entryCount: number;
  readonly recentEntries: readonly TeamDynamicEntry[];
  readonly handoffs: readonly WorkflowNodeHandoff[];
  readonly sessions: readonly WorkflowNodeSession[];
}

function toWorkflowNodeHandoff(
  handoff: HandoffEntry,
  layerId: WorkflowLayerId,
): WorkflowNodeHandoff {
  const from = getRoleLayerIdentity(handoff.fromRoleLayer);
  const to = getRoleLayerIdentity(handoff.toRoleLayer);
  const summary = handoff.summary?.trim();
  const failureReason = handoff.failureReason?.trim();
  return {
    id: handoff.id,
    direction: handoff.toRoleLayer === layerId ? 'inbound' : 'outbound',
    state: handoff.state,
    stateLabel: HANDOFF_STATE_LABELS[handoff.state] ?? handoff.state,
    fromLayerLabel: from.label,
    toLayerLabel: to.label,
    ...(summary ? { summary } : {}),
    ...(failureReason ? { failureReason } : {}),
    retryCount: handoff.retryCount ?? 0,
    paused: handoff.paused === true,
    recoverableFailure: handoff.recoverableFailure === true,
    dismissableFailure: handoff.dismissableFailure === true,
    ...(typeof handoff.startedAt === 'number' ? { startedAt: handoff.startedAt } : {}),
    ...(typeof handoff.endedAt === 'number' ? { endedAt: handoff.endedAt } : {}),
    updatedAt: handoff.updatedAt,
    ...(handoff.sessionId ? { sessionId: handoff.sessionId } : {}),
  };
}

function toWorkflowNodeSession(node: LayerNode): WorkflowNodeSession {
  const identity = getRoleLayerIdentity(node.roleLayer);
  const displayName = node.displayName?.trim();
  const title = node.title?.trim();
  const personaKey = node.personaKey?.trim();
  return {
    sessionId: node.sessionId,
    roleLayer: node.roleLayer,
    label: displayName || title || identity.label,
    state: node.state,
    stateLabel: node.state === 'idle' ? '待命' : (HANDOFF_STATE_LABELS[node.state] ?? node.state),
    substateLabel: substateLabelAny(node.substate),
    ...(title ? { title } : {}),
    ...(personaKey ? { personaKey } : {}),
  };
}

export function formatWorkflowNodeStatus(status: WorkflowNodeStatus, failureCount: number): string {
  switch (status) {
    case 'failed':
      return failureCount > 0 ? `阻塞 · ${failureCount} 项失败` : '失败';
    case 'running':
      return '运行中';
    case 'waiting':
      return '等待上游';
    case 'done':
      return '已完成';
    default:
      return '待命';
  }
}

function isLiveHandoffState(state: HandoffState): boolean {
  return state === 'running' || state === 'claimed' || state === 'pending';
}

function pickLatestHandoff(handoffs: readonly HandoffEntry[]): HandoffEntry | null {
  let latest: HandoffEntry | null = null;
  for (const handoff of handoffs) {
    if (!latest) {
      latest = handoff;
      continue;
    }
    if (handoff.updatedAt > latest.updatedAt) {
      latest = handoff;
      continue;
    }
    // 服务端时间戳是秒级精度：同一秒内「上一条 completed」与「下一条 running」
    // 会 tie。若同秒里既有活跃又有终态，活跃项优先，避免节点在任务刚切换时
    // 误显示「已完成」。
    if (
      handoff.updatedAt === latest.updatedAt &&
      isLiveHandoffState(handoff.state) &&
      !isLiveHandoffState(latest.state)
    ) {
      latest = handoff;
    }
  }
  return latest;
}

function statusFromHandoffs(
  layerId: WorkflowLayerId,
  handoffs: readonly HandoffEntry[],
): WorkflowNodeStatus | null {
  const inbound = handoffs.filter((handoff) => handoff.toRoleLayer === layerId);
  if (inbound.length > 0) {
    return mapHandoffStateToNodeStatus(pickLatestHandoff(inbound)?.state);
  }
  if (layerId !== 'reception') {
    return null;
  }
  // 接待层没有入站 handoff 时看它发出的交接：已完成 / 失败都说明它已完成本轮派发，
  // 下游失败由对应节点的失败计数单独呈现（避免接待层被误标成「等待上游」）。
  const outbound = handoffs.filter((handoff) => handoff.fromRoleLayer === layerId);
  if (outbound.length === 0) {
    return null;
  }
  switch (pickLatestHandoff(outbound)?.state) {
    case 'running':
    case 'claimed':
      return 'running';
    case 'pending':
      return 'waiting';
    case 'completed':
    case 'failed':
      return 'done';
    default:
      return null;
  }
}

function mapHandoffStateToNodeStatus(state: HandoffState | undefined): WorkflowNodeStatus | null {
  switch (state) {
    case 'running':
    case 'claimed':
      return 'running';
    case 'pending':
      return 'waiting';
    case 'completed':
      return 'done';
    // 失败由错误诊断模型单独判定（只有可见失败才会亮红）；这里只表达
    // 流程上的「停住了」，避免 classic 模式下与内联失败卡重复告警。
    case 'failed':
      return 'waiting';
    default:
      return null;
  }
}

function statusFromLayerNodes(
  layerId: WorkflowLayerId,
  layerNodes: readonly LayerNode[],
): WorkflowNodeStatus | null {
  const matched = layerNodes.filter((node) => node.roleLayer === layerId);
  if (matched.length === 0) {
    return null;
  }
  const states = matched.map((node) => node.state);
  if (states.some((state) => state === 'running' || state === 'claimed')) {
    return 'running';
  }
  if (states.some((state) => state === 'pending' || state === 'failed')) {
    return 'waiting';
  }
  if (states.some((state) => state === 'completed')) {
    return 'done';
  }
  return null;
}

function statusFromEntries(layerEntries: readonly TeamDynamicEntry[]): WorkflowNodeStatus | null {
  if (layerEntries.length === 0) {
    return null;
  }
  const latest = layerEntries[0];
  if (!latest) {
    return null;
  }
  if (latest.tone === 'warning' || latest.tone === 'danger') {
    return 'waiting';
  }
  // 澄清类 inbound（「等待你的回复」）在动态里是 info tone，但节点语义是等待用户输入，
  // 不能因为 tone 不是 warning 就误判为已完成。
  if (latest.title.startsWith('等待')) {
    return 'waiting';
  }
  return 'done';
}

export interface WorkflowNodeBuildInput {
  readonly entries: readonly TeamDynamicEntry[];
  readonly handoffs: readonly HandoffEntry[];
  readonly layerNodes: readonly LayerNode[];
  readonly diagnostics: WorkflowDiagnosticsModel;
}

export function buildWorkflowNodes(input: WorkflowNodeBuildInput): WorkflowNodeModel[] {
  const nodes = WORKFLOW_LAYERS.map((layer) => {
    const failureCount = input.diagnostics.failedLayerCounts[layer.id];
    const layerEntries = input.entries.filter(
      (entry) => resolveTeamDynamicEntryLayer(entry) === layer.id,
    );
    const layerHandoffs = input.handoffs
      .filter((handoff) => handoff.toRoleLayer === layer.id || handoff.fromRoleLayer === layer.id)
      .toSorted((left, right) => right.updatedAt - left.updatedAt)
      .map((handoff) => toWorkflowNodeHandoff(handoff, layer.id));
    const layerSessions = input.layerNodes
      .filter((node) => node.roleLayer === layer.id)
      .map(toWorkflowNodeSession);
    const status: WorkflowNodeStatus =
      failureCount > 0
        ? 'failed'
        : (statusFromHandoffs(layer.id, input.handoffs) ??
          statusFromLayerNodes(layer.id, input.layerNodes) ??
          statusFromEntries(layerEntries) ??
          'idle');
    return {
      id: layer.id,
      label: layer.label,
      shortLabel: layer.shortLabel,
      roleLabel: layer.roleLabel,
      description: layer.description,
      status,
      statusText: formatWorkflowNodeStatus(status, failureCount),
      failureCount,
      entryCount: layerEntries.length,
      recentEntries: layerEntries.slice(0, 5),
      handoffs: layerHandoffs,
      sessions: layerSessions,
    };
  });
  // 上游已阻塞时，下游尚未开始的节点标成「等待上游」而不是「待命」，
  // 让卡点位置与影响范围一眼可见（与设计稿初始态一致）。
  let blockedUpstream = false;
  return nodes.map((node) => {
    if (node.status === 'failed') {
      blockedUpstream = true;
      return node;
    }
    if (!blockedUpstream || node.status !== 'idle') {
      return node;
    }
    return {
      ...node,
      status: 'waiting',
      statusText: formatWorkflowNodeStatus('waiting', node.failureCount),
    };
  });
}

// ─── 摘要与总模型 ────────────────────────────────────────────────────

export interface WorkflowSummary {
  readonly liveState: WorkflowLiveState;
  readonly text: string;
}

export function buildWorkflowSummary(
  nodes: readonly WorkflowNodeModel[],
  diagnostics: WorkflowDiagnosticsModel,
): WorkflowSummary {
  if (diagnostics.totalFailed > 0) {
    const failedNode = nodes.find((node) => node.status === 'failed');
    return {
      liveState: 'blocked',
      text: failedNode
        ? `${failedNode.label}阻塞 · ${diagnostics.totalFailed} 项失败`
        : `有 ${diagnostics.totalFailed} 个任务失败`,
    };
  }
  const runningNodes = nodes.filter((node) => node.status === 'running');
  if (runningNodes.length > 0) {
    return {
      liveState: 'running',
      text: `运行中 · ${runningNodes.map((node) => node.label).join('、')}`,
    };
  }
  const doneCount = nodes.filter((node) => node.status === 'done').length;
  if (doneCount === nodes.length) {
    return { liveState: 'done', text: `全部完成 · ${doneCount} / ${nodes.length} 节点` };
  }
  return { liveState: 'idle', text: `进行中 · ${doneCount} / ${nodes.length} 节点` };
}

export interface TeamWorkflowCanvasModel {
  readonly nodes: readonly WorkflowNodeModel[];
  readonly diagnostics: WorkflowDiagnosticsModel;
  readonly summary: WorkflowSummary;
  readonly dynamicCount: number;
  readonly latestEntry: TeamDynamicEntry | null;
}

export function sumTeamDynamicEntryCounts(entries: readonly TeamDynamicEntry[]): number {
  return entries.reduce(
    (total, entry) => total + (Number.isFinite(entry.count) ? Math.max(1, entry.count) : 1),
    0,
  );
}

export function formatWorkflowHandoffTime(timestamp: number): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) {
    return '--:--';
  }
  return new Date(timestamp).toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
  });
}

/**
 * 没有实时团队动态（例如刷新后只拿到 runtime 快照）时，用当前作用域 handoff 快照
 * 合成一条最小动态时间线，保证画布仍有 ticker / 动态抽屉，不退化成只有节点的空壳。
 */
export function buildWorkflowEntriesFromHandoffs(
  handoffs: readonly HandoffEntry[],
  limit = TEAM_WORKFLOW_DYNAMIC_ENTRY_LIMIT,
): TeamDynamicEntry[] {
  if (handoffs.length === 0) {
    return [];
  }
  const sorted = handoffs.toSorted((left, right) => left.updatedAt - right.updatedAt);
  const entries: TeamDynamicEntry[] = [];
  for (const handoff of sorted) {
    const from = getRoleLayerIdentity(handoff.fromRoleLayer);
    const to = getRoleLayerIdentity(handoff.toRoleLayer);
    const layer = isWorkflowLayerId(handoff.toRoleLayer) ? handoff.toRoleLayer : null;
    const summary = handoff.summary?.trim();
    const base = {
      id: `workflow-handoff-${handoff.id}`,
      layer,
      layerLabel: to.short,
      timeLabel: formatWorkflowHandoffTime(handoff.updatedAt),
      count: 1,
    };
    switch (handoff.state) {
      case 'failed': {
        entries.push({
          ...base,
          tone: 'danger',
          title: '交接失败',
          summary: handoff.failureReason?.trim() || summary || `${to.label}执行交接任务失败`,
          eventLabel: '交接失败',
          ...(handoff.recoverableFailure ? { actions: ['可重试'] } : {}),
        });
        break;
      }
      case 'running':
      case 'claimed': {
        entries.push({
          ...base,
          tone: 'info',
          title: '开始执行',
          summary: summary || `${to.label}正在处理交接任务`,
          eventLabel: '执行中',
        });
        break;
      }
      case 'pending': {
        entries.push({
          ...base,
          tone: 'warning',
          title: '等待接手',
          summary: summary || `${to.label}等待处理交接任务`,
          eventLabel: '等待中',
        });
        break;
      }
      case 'completed': {
        entries.push({
          ...base,
          tone: 'success',
          title: '交接完成',
          summary: summary || `${from.short} → ${to.short} 交接已完成`,
          eventLabel: '已完成',
        });
        break;
      }
      case 'cancelled': {
        entries.push({
          ...base,
          tone: 'warning',
          title: '交接已取消',
          summary: summary || `${from.short} → ${to.short} 交接已取消`,
          eventLabel: '已取消',
        });
        break;
      }
      default:
        break;
    }
  }
  const safeLimit = Number.isFinite(limit)
    ? Math.max(1, Math.floor(limit))
    : TEAM_WORKFLOW_DYNAMIC_ENTRY_LIMIT;
  return entries.slice(-safeLimit).reverse();
}

export interface BuildTeamWorkflowCanvasModelInput {
  readonly entries: readonly TeamDynamicEntry[];
  readonly handoffs?: readonly HandoffEntry[];
  readonly failedHandoffs?: readonly HandoffEntry[];
  readonly selectedTeam: AgentTeamsSidebarTeam | null;
  readonly layerNodes?: readonly LayerNode[];
}

export function buildTeamWorkflowCanvasModel(
  input: BuildTeamWorkflowCanvasModelInput,
): TeamWorkflowCanvasModel {
  const handoffs = input.handoffs ?? [];
  const layerNodes = input.layerNodes ?? [];
  const diagnostics = buildWorkflowDiagnostics(input.failedHandoffs ?? [], input.selectedTeam);
  const nodes = buildWorkflowNodes({
    entries: input.entries,
    handoffs,
    layerNodes,
    diagnostics,
  });
  const dynamicCount = sumTeamDynamicEntryCounts(input.entries);
  return {
    nodes,
    diagnostics,
    summary: buildWorkflowSummary(nodes, diagnostics),
    dynamicCount,
    latestEntry: input.entries[0] ?? null,
  };
}
