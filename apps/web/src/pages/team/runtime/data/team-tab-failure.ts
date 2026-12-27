/**
 * team-tab-failure · 任务 / 产物 / 评审 tab 的失败摘要纯逻辑
 *
 * 失败发生在规划层 / 管控层（例如 `planning-generation-failed`）时，任务图、产物、
 * 评审报告往往都还没有生成。此时用户切到其他 tab 只会看到「暂无任务 / 当前还没有
 * 可读产物」，像是什么都没发生。这里把当前会话作用域内的 failed handoff 归并成
 * 可展示的失败项，供各 tab 的空态复用，至少让用户知道「哪一层失败了、原因是什么」。
 */

import { parseServerTimestamp } from '@openAwork/shared';
import { getRoleLayerIdentity } from './role-layer-identity.js';
import { humanizeTeamFailureReason } from './team-failure-reason.js';

const ACTIVE_HANDOFF_STATES = new Set(['pending', 'claimed', 'running']);

/** 兼容 `HandoffEntry`（store）与 `HandoffRecord`（REST）的最小字段集合。 */
export interface TeamTabFailureHandoffSnapshot {
  failureReason?: string | null;
  fromRoleLayer: string;
  fromSessionId?: string;
  id: string;
  recoverableFailure?: boolean;
  reviewDispositionHandled?: boolean;
  retryCount?: number;
  sessionId?: string | null;
  state: string;
  summary?: string | null;
  toRoleLayer: string;
  toSessionId?: string | null;
  updatedAt?: number | string | null;
}

export interface TeamTabFailureItem {
  /** 失败 handoff id；会话级兜底项为 null。 */
  handoffId: string | null;
  id: string;
  layerLabel: string;
  reason: string;
  recoverable: boolean;
  retryCount: number;
  sessionId: string | null;
  transitionLabel: string;
  updatedAtMs: number | null;
}

export function parseTeamFailureTimestamp(
  value: number | string | null | undefined,
): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    return parseServerTimestamp(value);
  }
  return null;
}

/**
 * 合并多来源 handoff 快照（store 实时态 + REST 拉取），按 id 去重并优先保留先出现的项。
 * 先传入实时 store 快照可让 UI 立刻看到最新状态，REST 只做补全。
 */
export function mergeTeamTabFailureHandoffs(
  ...groups: readonly (readonly TeamTabFailureHandoffSnapshot[])[]
): TeamTabFailureHandoffSnapshot[] {
  const merged = new Map<string, TeamTabFailureHandoffSnapshot>();
  for (const group of groups) {
    for (const handoff of group) {
      if (!merged.has(handoff.id)) {
        merged.set(handoff.id, handoff);
      }
    }
  }
  return Array.from(merged.values());
}

/**
 * 汇总当前需要展示的失败项。
 *
 * 与 `buildTeamCurrentState` 保持同一口径：
 *   - 已确认处置（`reviewDispositionHandled`）的失败不再展示；
 *   - 若已有更新的活跃 handoff（新一轮已开始），上一轮遗留的失败不再算当前卡点；
 *   - 没有任何 handoff 记录但会话仍报告失败任务数时，给一条会话级兜底提示，
 *     避免 tab 完全空白。
 */
export function buildTeamTabFailureItems(input: {
  handoffs: readonly TeamTabFailureHandoffSnapshot[];
  taskFailedCount?: number;
}): TeamTabFailureItem[] {
  const latestActiveAt = input.handoffs.reduce((latest, handoff) => {
    if (!ACTIVE_HANDOFF_STATES.has(handoff.state)) {
      return latest;
    }
    return Math.max(latest, parseTeamFailureTimestamp(handoff.updatedAt) ?? 0);
  }, -1);

  const failedHandoffs = input.handoffs
    .filter(
      (handoff) =>
        handoff.state === 'failed' &&
        handoff.reviewDispositionHandled !== true &&
        (latestActiveAt < 0 ||
          (parseTeamFailureTimestamp(handoff.updatedAt) ?? 0) > latestActiveAt),
    )
    .sort(
      (left, right) =>
        (parseTeamFailureTimestamp(right.updatedAt) ?? 0) -
        (parseTeamFailureTimestamp(left.updatedAt) ?? 0),
    );

  if (failedHandoffs.length === 0) {
    const taskFailedCount = input.taskFailedCount ?? 0;
    if (taskFailedCount > 0 && latestActiveAt < 0) {
      return [
        {
          handoffId: null,
          id: 'session-level-failure',
          layerLabel: '会话',
          reason: `当前会话报告 ${taskFailedCount} 个失败任务，请回到对话区查看诊断或重新发送需求。`,
          recoverable: false,
          retryCount: 0,
          sessionId: null,
          transitionLabel: '团队任务',
          updatedAtMs: null,
        },
      ];
    }
    return [];
  }

  return failedHandoffs.map((handoff) => {
    const fromLabel = getRoleLayerIdentity(handoff.fromRoleLayer).label;
    const toLabel = getRoleLayerIdentity(handoff.toRoleLayer).label;
    const reason =
      humanizeTeamFailureReason(handoff.failureReason) ??
      humanizeTeamFailureReason(handoff.summary) ??
      '任务执行未能完成，请回到对话区重新发送需求或重试。';
    return {
      handoffId: handoff.id,
      id: handoff.id,
      layerLabel: toLabel,
      reason,
      recoverable: handoff.recoverableFailure === true,
      retryCount: handoff.retryCount ?? 0,
      sessionId: handoff.sessionId ?? handoff.toSessionId ?? handoff.fromSessionId ?? null,
      transitionLabel: `${fromLabel} → ${toLabel}`,
      updatedAtMs: parseTeamFailureTimestamp(handoff.updatedAt),
    };
  });
}
