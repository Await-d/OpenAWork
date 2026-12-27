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
import { humanizeTeamFailureReason } from '../../runtime/data/team-failure-reason.js';
import {
  collectSessionScope,
  isHandoffInSessionScope,
} from '../../runtime/data/team-runtime-session-scope.js';

export { humanizeTeamFailureReason };

export type TeamCurrentStateTone =
  'failed' | 'waiting' | 'stalled' | 'running' | 'completed' | 'idle';

export type TeamStateStageStatus = 'done' | 'active' | 'waiting' | 'failed' | 'pending';

/** 阶段进度：权威 5 层 + 独立测试阶段（executor:qa / verify 任务投影为 tester）。 */
export const TEAM_STATE_STAGE_LAYERS = [
  'reception',
  'pm1',
  'pm2',
  'executor',
  'tester',
  'reviewer',
] as const;

export type TeamStateStageLayer = (typeof TEAM_STATE_STAGE_LAYERS)[number];

export interface TeamCurrentStateStage {
  layer: TeamStateStageLayer;
  label: string;
  short: string;
  status: TeamStateStageStatus;
}

/** 待回答澄清的摘要（与对话内联面板同源）：让等待卡直接讲清「问什么 / 谁在等 / 是否确认」。 */
export interface TeamPendingClarificationSummary {
  /** 首条待回答问题文案。 */
  question: string;
  /** 发起澄清的层（如 pm1）；未知时为 null，由调用方回落到当前阶段层。 */
  sourceLayer: TeamStateStageLayer | null;
  /** 是否只剩确认节点（确认共识后才进入执行）。 */
  awaitingConfirmation: boolean;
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
  /** 等待澄清 / 确认时的摘要；仅当有可回答的待办时存在。 */
  pendingClarification?: TeamPendingClarificationSummary | null;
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
  /** 待回答澄清摘要（问题预览 / 来源层 / 是否确认轮）；缺省时等待卡回落通用文案。 */
  pendingClarification?: TeamPendingClarificationSummary | null;
  /** 团队整体运行态（`TeamRunPhase`）。 */
  phase: string;
  /** 当前等待是否为允许的等待态（澄清 / 等待下游等），避免误报停滞。 */
  waitingAllowed: boolean;
  /** 停滞阈值（毫秒），默认 5 分钟。 */
  stallThresholdMs?: number;
}

export const TEAM_CURRENT_STATE_STALL_THRESHOLD_MS = 5 * 60 * 1000;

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
  const pendingClarification = waitingForClarification
    ? (input.pendingClarification ?? null)
    : null;
  const activeLayer = input.activeLayer?.trim() || input.currentLayer?.trim() || 'reception';
  // 无任何 handoff 时保留调用方以 phase=failed 表达的会话级失败兜底；已有 handoff
  // 记录但无未处置失败（例如仅剩已确认处置的失败）时不得回退成卡点。
  const failed =
    Boolean(failedHandoff) || (input.handoffs.length === 0 && input.phase === 'failed');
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

  // 澄清等待层优先取发起澄清的层（pm1 提问时不应把接待层标成等待 / 阶段 1/6）；
  // 拿不到来源时回落到活跃层，保持既有行为。
  const waitingLayer = failed
    ? waitingForUser
      ? activeLayer
      : null
    : waitingForClarification
      ? (pendingClarification?.sourceLayer ?? activeLayer)
      : waitingForUser
        ? activeLayer
        : null;
  const currentStageLayer = failed
    ? (failedHandoff?.toRoleLayer ?? activeLayer)
    : (waitingLayer ?? activeLayer);
  const stages: TeamCurrentStateStage[] = TEAM_STATE_STAGE_LAYERS.map((layer) => {
    const identity = getRoleLayerIdentity(layer);
    return {
      layer,
      label: identity.label,
      short: identity.short,
      status: resolveStageStatus({
        layer,
        latestHandoff: latestByLayer.get(layer),
        waitingLayer,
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
      const awaitingConfirmation = pendingClarification?.awaitingConfirmation === true;
      const question = pendingClarification?.question.trim() ?? '';
      const sourceLabel = pendingClarification?.sourceLayer
        ? getRoleLayerIdentity(pendingClarification.sourceLayer).label
        : stageIdentity.label;
      const questionSuffix =
        input.pendingClarificationCount > 1 ? `等 ${input.pendingClarificationCount} 项待回答` : '';
      const reason = question
        ? awaitingConfirmation
          ? `「${question}」`
          : `「${question}」${questionSuffix}`
        : awaitingConfirmation
          ? '团队已给出共识方案，确认后才会进入执行。'
          : '团队已提出问题，回答后会自动继续推进。';
      return {
        tone: 'waiting',
        headline: awaitingConfirmation ? '等待你确认共识' : '等待你回答澄清',
        note: awaitingConfirmation
          ? `${sourceLabel}需要你的确认`
          : `${sourceLabel}需要你的补充信息`,
        reason,
        nextStep: awaitingConfirmation
          ? '在输入框上方「需要你确认」面板点击「确认」或「需修改」。'
          : '在输入框上方「需要你回答」面板选择答案即可，提交后团队会自动继续。',
        stageIndex,
        stageCount: stages.length,
        stages,
        pendingClarificationCount: input.pendingClarificationCount,
        pendingClarification,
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
