/**
 * team-current-state · 团队会话「当前步骤 / 卡点」聚合（纯逻辑）
 *
 * 对照 demo/team-conversation-unified 的 `.current-state-card`：让中途加入会话的人
 * 第一眼就知道「现在走到哪一步、卡在哪、下一步做什么」。本模块只做纯函数派生，
 * 不持有状态；React 侧由 `useTeamCurrentState` 汇总 store 后调用。
 *
 * 卡点（blocked）判定与 `TeamCurrentStateCard` 的展示分工：
 *   - 失败：最近有未处理的 failed handoff，或整体运行态为 failed；
 *   - 等待：有待回答的澄清问题，或有待处理的权限审批；
 *   - 停滞：运行中、无等待、且最后活动已超过阈值（默认 5 分钟）。
 * 其余正常态返回 null，顶部继续由 `TeamRunStateBanner` / `TeamSubstateProgressBar` 承担。
 */

import type { HandoffEntry, LayerNode } from '../../../../stores/team/team-events.js';
import { getRoleLayerIdentity } from '../../runtime/data/role-layer-identity.js';
import {
  collectSessionScope,
  isHandoffInSessionScope,
} from '../../runtime/data/team-runtime-session-scope.js';

export type TeamCurrentStateTone =
  'failed' | 'waiting' | 'stalled' | 'running' | 'completed' | 'idle';

export type TeamStateStageStatus = 'done' | 'active' | 'waiting' | 'failed' | 'pending';

/** 五层阶段进度（与团队架构的权威 5 层一致）。 */
export const TEAM_STATE_STAGE_LAYERS = ['reception', 'pm1', 'pm2', 'executor', 'reviewer'] as const;

export type TeamStateStageLayer = (typeof TEAM_STATE_STAGE_LAYERS)[number];

export interface TeamCurrentStateStage {
  layer: TeamStateStageLayer;
  label: string;
  short: string;
  status: TeamStateStageStatus;
}

export interface TeamCurrentState {
  tone: TeamCurrentStateTone;
  headline: string;
  note?: string | null;
  reason?: string | null;
  nextStep?: string | null;
  /** 1-based 当前阶段下标。 */
  stageIndex?: number;
  stageCount: number;
  stages: TeamCurrentStateStage[];
  pendingClarificationCount: number;
}

/** 构造当前状态所需的 handoff 快照（`HandoffEntry` 的子集，便于单测）。 */
export interface TeamCurrentStateHandoffSnapshot {
  toRoleLayer: string;
  state: string;
  failureReason?: string | null;
  retryCount?: number;
  updatedAt?: number;
  reviewDispositionHandled?: boolean;
}

export interface BuildTeamCurrentStateInput {
  /** 当前活跃 handoff 的目标层（`useTeamRunState.activeLayer`）。 */
  activeLayer: string | null;
  /** 当前会话所在层（`state.roleLayer`）。 */
  currentLayer?: string | null;
  /** 已过滤回退作废窗口、限定在当前会话作用域内的 handoff 快照。 */
  handoffs: readonly TeamCurrentStateHandoffSnapshot[];
  lastActivityAgoMs: number | null;
  pendingClarificationCount: number;
  pendingPermissionCount: number;
  /** 团队整体运行态（`TeamRunPhase`）。 */
  phase: string;
  /** 当前等待是否为允许的等待态（澄清 / 等待下游等），避免误报停滞。 */
  waitingAllowed: boolean;
  /** 停滞阈值（毫秒），默认 5 分钟。 */
  stallThresholdMs?: number;
}

export const TEAM_CURRENT_STATE_STALL_THRESHOLD_MS = 5 * 60 * 1000;

const INTERNAL_CODE_PREFIX = /^[a-z][a-z0-9]*(?:[-_][a-z0-9]+)+(?::|：)\s*/u;
const INTERNAL_ACTION_SUFFIX = /[；;]\s*需要用户介入\s*$/u;

/**
 * 把内部错误串还原成面向用户的失败原因。
 *
 * 例如 `planning-generation-failed: 生成超时；需要用户介入` → `生成超时`：
 * 去掉内部错误码前缀与「需要用户介入」标记，保留可读正文；纯空白返回 null。
 */
export function humanizeTeamFailureReason(reason: string | null | undefined): string | null {
  if (typeof reason !== 'string') return null;
  const trimmed = reason.trim();
  if (trimmed.length === 0) return null;
  const stripped = trimmed
    .replace(INTERNAL_CODE_PREFIX, '')
    .replace(INTERNAL_ACTION_SUFFIX, '')
    .trim();
  return stripped.length > 0 ? stripped : trimmed;
}

/** 当前状态卡是否属于「卡点」：只有失败 / 等待用户 / 停滞才替换顶部横幅。 */
export function isTeamCurrentStateBlocked(state: TeamCurrentState | null | undefined): boolean {
  return Boolean(
    state && (state.tone === 'failed' || state.tone === 'waiting' || state.tone === 'stalled'),
  );
}

/**
 * 收集当前会话子树内的 handoff。
 *
 * 1. 先按 layerNodes 的父子关系取 `collectSessionScope(sessionId)`；
 * 2. 再用 handoff 端点做传递闭包扩展 —— 层级节点尚未 hydrate（刷新后只有 handoff
 *    快照）时，也能顺着 `fromSessionId → toSessionId` 的链路找到下游 handoff；
 * 3. 只返回任一端点落在作用域内的记录。
 */
export function collectTeamScopedHandoffs<
  T extends Pick<HandoffEntry, 'fromSessionId' | 'sessionId' | 'toSessionId'>,
>(input: {
  handoffs: readonly T[];
  layerNodes: ReadonlyMap<string, Pick<LayerNode, 'sessionId' | 'parentSessionId'>>;
  sessionId: string | null | undefined;
}): T[] {
  const rootSessionId = input.sessionId?.trim();
  if (!rootSessionId) {
    return [...input.handoffs];
  }

  const scope = collectSessionScope(rootSessionId, input.layerNodes.values());
  const scoped: T[] = [];
  const remaining = new Set(input.handoffs);

  let changed = true;
  while (changed) {
    changed = false;
    for (const handoff of [...remaining]) {
      if (!isHandoffInSessionScope(handoff, scope)) continue;
      remaining.delete(handoff);
      scoped.push(handoff);
      changed = true;
      for (const endpoint of [handoff.fromSessionId, handoff.toSessionId, handoff.sessionId]) {
        if (typeof endpoint === 'string' && endpoint.length > 0) {
          scope.add(endpoint);
        }
      }
    }
  }

  return scoped;
}

const ACTIVE_HANDOFF_STATES = new Set(['pending', 'claimed', 'running']);

function latestHandoffByLayer(
  handoffs: readonly TeamCurrentStateHandoffSnapshot[],
): Map<string, TeamCurrentStateHandoffSnapshot> {
  const latest = new Map<string, TeamCurrentStateHandoffSnapshot>();
  for (const handoff of handoffs) {
    const layer = handoff.toRoleLayer;
    if (!layer) continue;
    const existing = latest.get(layer);
    if (existing && (existing.updatedAt ?? 0) > (handoff.updatedAt ?? 0)) continue;
    latest.set(layer, handoff);
  }
  return latest;
}

function resolveStageStatus(input: {
  layer: TeamStateStageLayer;
  latestHandoff: TeamCurrentStateHandoffSnapshot | undefined;
  waitingLayer: string | null;
  activeLayer: string | null;
}): TeamStateStageStatus {
  if (input.waitingLayer === input.layer) return 'waiting';
  if (input.latestHandoff) {
    if (input.latestHandoff.state === 'failed') {
      return input.latestHandoff.reviewDispositionHandled ? 'done' : 'failed';
    }
    if (ACTIVE_HANDOFF_STATES.has(input.latestHandoff.state)) return 'active';
    if (input.latestHandoff.state === 'completed') return 'done';
    return 'pending';
  }
  if (input.activeLayer === input.layer) return 'active';
  return 'pending';
}

function formatAgo(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec} 秒前`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分钟前`;
  return `${Math.floor(min / 60)} 小时前`;
}

/**
 * 由运行态聚合派生「当前步骤 / 卡点」。正常态返回 null（不替换顶部横幅）。
 */
export function buildTeamCurrentState(input: BuildTeamCurrentStateInput): TeamCurrentState | null {
  const thresholdMs = input.stallThresholdMs ?? TEAM_CURRENT_STATE_STALL_THRESHOLD_MS;
  const latestByLayer = latestHandoffByLayer(input.handoffs);
  const activeHandoffs = input.handoffs.filter((handoff) =>
    ACTIVE_HANDOFF_STATES.has(handoff.state),
  );
  // 新一轮 handoff 已开始后，上一轮遗留的 failed 不再算「当前卡点」——否则用户
  // 重新发送需求、新任务已经在跑，顶部仍停在失败卡，看起来像对话无法继续。
  const latestActiveUpdatedAt = activeHandoffs.reduce(
    (latest, handoff) => Math.max(latest, handoff.updatedAt ?? 0),
    -1,
  );
  const failedHandoff = input.handoffs
    .filter((handoff) => handoff.state === 'failed' && !handoff.reviewDispositionHandled)
    .filter(
      (handoff) => latestActiveUpdatedAt < 0 || (handoff.updatedAt ?? 0) > latestActiveUpdatedAt,
    )
    .sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0))[0];
  const waitingForClarification = input.pendingClarificationCount > 0;
  const waitingForPermission = input.pendingPermissionCount > 0;
  const waitingForUser = waitingForClarification || waitingForPermission;
  const activeLayer = input.activeLayer?.trim() || input.currentLayer?.trim() || 'reception';
  const failed =
    Boolean(failedHandoff) || (activeHandoffs.length === 0 && input.phase === 'failed');
  const stalled =
    !failed &&
    !waitingForUser &&
    input.phase === 'working' &&
    !input.waitingAllowed &&
    input.lastActivityAgoMs !== null &&
    input.lastActivityAgoMs >= thresholdMs;

  if (!failed && !waitingForUser && !stalled) {
    return null;
  }

  const currentStageLayer = failed ? (failedHandoff?.toRoleLayer ?? activeLayer) : activeLayer;
  const stages: TeamCurrentStateStage[] = TEAM_STATE_STAGE_LAYERS.map((layer) => {
    const identity = getRoleLayerIdentity(layer);
    return {
      layer,
      label: identity.label,
      short: identity.short,
      status: resolveStageStatus({
        layer,
        latestHandoff: latestByLayer.get(layer),
        waitingLayer: waitingForUser ? activeLayer : null,
        activeLayer: currentStageLayer,
      }),
    };
  });

  const activeIndex = stages.findIndex(
    (stage) => stage.status === 'failed' || stage.status === 'waiting' || stage.status === 'active',
  );
  const lastDoneIndex = stages.reduce(
    (index, stage, stageIndex) => (stage.status === 'done' ? stageIndex : index),
    -1,
  );
  const stageIndex = (activeIndex >= 0 ? activeIndex : Math.max(lastDoneIndex, 0)) + 1;
  const stageIdentity = getRoleLayerIdentity(currentStageLayer);

  if (failed) {
    const reason = humanizeTeamFailureReason(failedHandoff?.failureReason ?? null);
    return {
      tone: 'failed',
      headline: `${stageIdentity.label}任务执行失败`,
      note:
        failedHandoff?.retryCount && failedHandoff.retryCount > 0
          ? `已重试 ${failedHandoff.retryCount} 次`
          : null,
      reason: reason ?? '任务执行未能完成，请查看任务与评审详情。',
      nextStep: '请前往「任务」页查看失败详情并重试，或重新发送需求。',
      stageIndex,
      stageCount: stages.length,
      stages,
      pendingClarificationCount: input.pendingClarificationCount,
    };
  }

  if (waitingForUser) {
    if (waitingForClarification) {
      return {
        tone: 'waiting',
        headline: '等待你回答澄清',
        note: `${stageIdentity.label}需要你的补充信息`,
        reason: '团队已提出问题，回答后会自动继续推进。',
        nextStep: '在对话区回答澄清问题后，团队会自动继续。',
        stageIndex,
        stageCount: stages.length,
        stages,
        pendingClarificationCount: input.pendingClarificationCount,
      };
    }
    return {
      tone: 'waiting',
      headline: '等待你处理权限审批',
      note: `${stageIdentity.label}有工具调用等待批准`,
      reason: '有工具调用需要你的批准后才能继续执行。',
      nextStep: '处理对话区的审批卡片后，团队会自动继续。',
      stageIndex,
      stageCount: stages.length,
      stages,
      pendingClarificationCount: input.pendingClarificationCount,
    };
  }

  const minutes = Math.max(1, Math.round((input.lastActivityAgoMs ?? 0) / 60_000));
  return {
    tone: 'stalled',
    headline: `${stageIdentity.label}长时间没有新进展`,
    note:
      input.lastActivityAgoMs !== null ? `最后活动 ${formatAgo(input.lastActivityAgoMs)}` : null,
    reason: `已超过 ${minutes} 分钟没有新的活动，可能卡住了。`,
    nextStep: '可以展开对应层级查看当前会话，或重新发送消息 / 重试任务。',
    stageIndex,
    stageCount: stages.length,
    stages,
    pendingClarificationCount: input.pendingClarificationCount,
  };
}
