/**
 * layer-conversation-drawer-model · 层级对话抽屉的纯数据模型
 *
 * 把 layer store 里的角色节点收敛成抽屉导航需要的条目与分组：
 *   - 按当前团队会话作用域过滤（不再把其它团队的节点混进 Tab）；
 *   - 层级按 reception → pm1 → pm2 → executor → tester → reviewer → user 排序；
 *   - 状态与子状态统一转成中文文案；
 *   - target 指向的会话尚未落进 layer store 时补一个占位条目，避免「点了没反应」。
 */

import type {
  HandoffState,
  LayerNode,
  TeamRoleLayer,
} from '../../../../../stores/team/team-events.js';
import { getRoleLayerIdentity } from '../../data/role-layer-identity.js';
import { collectSessionScope } from '../../data/team-runtime-session-scope.js';
import { substateLabelAny } from '../../data/substates.js';

export type LayerDrawerItemState = HandoffState | 'idle' | 'paused' | 'unknown';
export type LayerDrawerStateTone = 'active' | 'success' | 'danger' | 'warning' | 'muted';
export type LayerDrawerLayerKey = TeamRoleLayer | 'unknown';

export interface LayerDrawerItem {
  sessionId: string;
  roleLayer: TeamRoleLayer | null;
  layerKey: LayerDrawerLayerKey;
  layerLabel: string;
  layerShort: string;
  layerColor: string;
  layerIcon: string;
  /** 角色实例展示名（displayName / title / 层级名 / 同层序号）。 */
  label: string;
  state: LayerDrawerItemState;
  stateLabel: string;
  stateTone: LayerDrawerStateTone;
  substateLabel: string | null;
  /** true = target 指向的会话尚未进入 layer store，仅用于占位渲染。 */
  isFallback: boolean;
}

export interface LayerDrawerGroup {
  key: LayerDrawerLayerKey;
  label: string;
  short: string;
  color: string;
  icon: string;
  items: LayerDrawerItem[];
}

export interface BuildLayerDrawerItemsInput {
  nodes: Iterable<LayerNode>;
  /** 当前团队会话根 id；传入后只保留该会话子树内的角色实例。 */
  scopeSessionId?: string | null;
  /** 当前抽屉要聚焦的会话 id；即使不在节点表里也会保留一个占位条目。 */
  targetSessionId?: string | null;
}

/** 抽屉导航里的层级顺序（接待 → 规划 → 管控 → 执行 → 测试 → 评审 → 用户）。 */
export const LAYER_DRAWER_ORDER: readonly TeamRoleLayer[] = [
  'reception',
  'pm1',
  'pm2',
  'executor',
  'tester',
  'reviewer',
  'user',
];

const LAYER_RANK = new Map<TeamRoleLayer, number>(
  LAYER_DRAWER_ORDER.map((layer, index) => [layer, index]),
);

const STATE_LABELS: Record<LayerDrawerItemState, string> = {
  pending: '等待接手',
  claimed: '已认领',
  running: '执行中',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
  idle: '待命',
  paused: '已暂停',
  unknown: '正在读取',
};

const STATE_TONES: Record<LayerDrawerItemState, LayerDrawerStateTone> = {
  pending: 'warning',
  claimed: 'active',
  running: 'active',
  completed: 'success',
  failed: 'danger',
  cancelled: 'muted',
  idle: 'muted',
  paused: 'warning',
  unknown: 'muted',
};

const FALLBACK_ITEM_META = {
  layerKey: 'unknown' as const,
  layerLabel: '角色会话',
  layerShort: '角色',
  layerColor: 'var(--fg-muted)',
  layerIcon: '💬',
  label: '角色会话',
};

function normalizeNodeState(state: string | null | undefined): LayerDrawerItemState {
  switch (state) {
    case 'pending':
    case 'claimed':
    case 'running':
    case 'completed':
    case 'failed':
    case 'cancelled':
    case 'idle':
    case 'paused':
      return state;
    default:
      return 'unknown';
  }
}

function resolveNodeLabel(input: {
  displayName: string | null | undefined;
  title: string | null | undefined;
  layerLabel: string;
  layerShort: string;
  ordinal: number;
  sameLayerCount: number;
}): string {
  const displayName = input.displayName?.trim() ?? '';
  if (displayName.length > 0) return displayName;
  const title = input.title?.trim() ?? '';
  if (title.length > 0) return title;
  // 同层多个无名实例不能都叫「执行层」，否则导航里分不清谁是谁。
  return input.sameLayerCount > 1 ? `${input.layerShort} ${input.ordinal}` : input.layerLabel;
}

/**
 * 构建抽屉导航条目。节点顺序保持 layer store 的插入顺序（同层稳定），
 * 跨层按 {@link LAYER_DRAWER_ORDER} 排序；target 未落库时补占位条目。
 */
export function buildLayerDrawerItems(input: BuildLayerDrawerItemsInput): LayerDrawerItem[] {
  const allNodes = Array.from(input.nodes);
  const scope = input.scopeSessionId ? collectSessionScope(input.scopeSessionId, allNodes) : null;
  const visibleById = new Map<string, LayerNode>();
  for (const node of allNodes) {
    if (scope && !scope.has(node.sessionId)) continue;
    visibleById.set(node.sessionId, node);
  }

  const targetSessionId = input.targetSessionId?.trim() ?? '';
  if (targetSessionId && !visibleById.has(targetSessionId)) {
    const targetNode = allNodes.find((node) => node.sessionId === targetSessionId);
    if (targetNode) {
      visibleById.set(targetNode.sessionId, targetNode);
    }
  }

  const countByLayer = new Map<TeamRoleLayer, number>();
  for (const node of visibleById.values()) {
    countByLayer.set(node.roleLayer, (countByLayer.get(node.roleLayer) ?? 0) + 1);
  }

  const ordinalByLayer = new Map<TeamRoleLayer, number>();
  const items: LayerDrawerItem[] = [];
  for (const node of visibleById.values()) {
    const identity = getRoleLayerIdentity(node.roleLayer);
    const ordinal = (ordinalByLayer.get(node.roleLayer) ?? 0) + 1;
    ordinalByLayer.set(node.roleLayer, ordinal);
    const state = normalizeNodeState(node.state);
    items.push({
      sessionId: node.sessionId,
      roleLayer: node.roleLayer,
      layerKey: node.roleLayer,
      layerLabel: identity.label,
      layerShort: identity.short,
      layerColor: identity.color,
      layerIcon: identity.icon,
      label: resolveNodeLabel({
        displayName: node.displayName,
        title: node.title,
        layerLabel: identity.label,
        layerShort: identity.short,
        ordinal,
        sameLayerCount: countByLayer.get(node.roleLayer) ?? 1,
      }),
      state,
      stateLabel: STATE_LABELS[state],
      stateTone: STATE_TONES[state],
      substateLabel: substateLabelAny(node.substate),
      isFallback: false,
    });
  }

  if (targetSessionId && !visibleById.has(targetSessionId)) {
    items.push({
      sessionId: targetSessionId,
      roleLayer: null,
      layerKey: FALLBACK_ITEM_META.layerKey,
      layerLabel: FALLBACK_ITEM_META.layerLabel,
      layerShort: FALLBACK_ITEM_META.layerShort,
      layerColor: FALLBACK_ITEM_META.layerColor,
      layerIcon: FALLBACK_ITEM_META.layerIcon,
      label: FALLBACK_ITEM_META.label,
      state: 'unknown',
      stateLabel: STATE_LABELS.unknown,
      stateTone: STATE_TONES.unknown,
      substateLabel: null,
      isFallback: true,
    });
  }

  // 同层存在多个同名角色（例如三个「测试验证工程师」或并行执行时的多个「前端开发者」）
  // 时附加序号，否则导航里同名条目无法区分，选中高亮也会让人分不清看的是哪一个实例。
  const labelTotalsByLayer = new Map<LayerDrawerLayerKey, Map<string, number>>();
  for (const item of items) {
    const totals = labelTotalsByLayer.get(item.layerKey) ?? new Map<string, number>();
    totals.set(item.label, (totals.get(item.label) ?? 0) + 1);
    labelTotalsByLayer.set(item.layerKey, totals);
  }
  const labelSeenByLayer = new Map<LayerDrawerLayerKey, Map<string, number>>();
  const disambiguatedItems = items.map((item) => {
    const totals = labelTotalsByLayer.get(item.layerKey);
    if (!totals || (totals.get(item.label) ?? 0) <= 1) return item;
    const seen = labelSeenByLayer.get(item.layerKey) ?? new Map<string, number>();
    const occurrence = (seen.get(item.label) ?? 0) + 1;
    seen.set(item.label, occurrence);
    labelSeenByLayer.set(item.layerKey, seen);
    return { ...item, label: `${item.label} #${occurrence}` };
  });

  return disambiguatedItems.sort((left, right) => {
    const leftRank = left.roleLayer ? (LAYER_RANK.get(left.roleLayer) ?? 99) : 99;
    const rightRank = right.roleLayer ? (LAYER_RANK.get(right.roleLayer) ?? 99) : 99;
    return leftRank - rightRank;
  });
}

/** 按层级把条目分组，组顺序沿用 items 的层级顺序。 */
export function groupLayerDrawerItems(items: readonly LayerDrawerItem[]): LayerDrawerGroup[] {
  const groups: LayerDrawerGroup[] = [];
  const groupByKey = new Map<LayerDrawerLayerKey, LayerDrawerGroup>();
  for (const item of items) {
    let group = groupByKey.get(item.layerKey);
    if (!group) {
      group = {
        key: item.layerKey,
        label: item.layerLabel,
        short: item.layerShort,
        color: item.layerColor,
        icon: item.layerIcon,
        items: [],
      };
      groupByKey.set(item.layerKey, group);
      groups.push(group);
    }
    group.items.push(item);
  }
  return groups;
}

/** 当前选中项失效（节点被移除 / 切换团队）时回落到第一项。 */
export function resolveSelectedLayerDrawerSessionId(
  items: readonly LayerDrawerItem[],
  activeSessionId: string | null,
): string | null {
  if (activeSessionId && items.some((item) => item.sessionId === activeSessionId)) {
    return activeSessionId;
  }
  return items[0]?.sessionId ?? null;
}
