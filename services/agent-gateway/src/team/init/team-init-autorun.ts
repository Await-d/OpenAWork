/**
 * team-init-autorun · 任务对话前的「自动初始化前置」
 *
 * 背景：用户可能不点弹窗里的「执行」，直接在接待会话里提任务。此前的行为是把
 * 未完成的 teamInit 直接标记为 skipped——团队等于没了解项目就开工，不周全。
 *
 * 本模块提供 `ensureTeamInitBeforeTask`：在 reception 编排真正派发任务前调用，
 * 自动把所有还处于 `proposed` 的初始化步骤跑完（复用 team-init-runner 的单步执行 +
 * 其内置的并发保护），再让编排带着初始化产物（架构摘要 / 项目记忆）继续。
 *
 * 设计约束：
 *   - best-effort：单步失败不抛错、不阻塞后续任务（失败步骤标 failed，记录但继续）。
 *   - 幂等 + 并发安全：runTeamInitStep 自带 in-flight guard；这里再加一层 session 级
 *     in-flight 防止「用户手动点执行」与「自动 run」同时跑同一会话。
 *   - 仅跑 proposed 步骤：用户已手动 done / skipped 的步骤保持原状，不重复执行。
 *   - 跑完后把 phase 推进到 completed（若还有 proposed 被中途加入则由 deriveTeamInitPhase
 *     自然处理）。
 */

import {
  TEAM_INIT_STEP_ORDER,
  deriveTeamInitPhase,
  type TeamInitState,
  type TeamInitStepKey,
} from '@openAwork/shared';
import {
  loadTeamInitSessionContext,
  withTeamInitSessionLock,
  writeTeamInitState,
} from './team-init-store.js';
import { runTeamInitSteps } from './team-init-runner.js';
import { autoBindToolsPerLayer } from './team-init-tool-binding.js';
import { publishTeamEvent } from '../../handoff/bus/team-events-bus.js';
import { logGatewayWarn } from '../../infra/gateway-logger.js';

export interface EnsureTeamInitResult {
  /** 是否实际执行了至少一步初始化。 */
  ran: boolean;
  /** 自动执行过的步骤 key。 */
  executedSteps: TeamInitStepKey[];
  /** 执行后失败的步骤 key。 */
  failedSteps: TeamInitStepKey[];
  /** 最终的 teamInit 状态（可为 null：会话无初始化清单）。 */
  state: TeamInitState | null;
  /** 跳过原因（无清单 / 已完成 / 已跳过 / 并发中）。 */
  reason?: string;
}

// session 级 in-flight guard：避免自动 run 与用户手动点执行 / 重复请求并发跑同一会话。
const inFlightAutoInit = new Set<string>();
const MAX_TASK_GOAL_CHARS = 1000;

function autoInitKey(userId: string, sessionId: string): string {
  return `${userId}::${sessionId}`;
}

function normalizeTaskGoal(value: string | null | undefined): string | null {
  const normalized = value?.trim();
  if (!normalized) return null;
  return normalized.slice(0, MAX_TASK_GOAL_CHARS);
}

/**
 * 任务前自动初始化允许自动执行的步骤 key（按 TEAM_INIT_STEP_ORDER 排序）。
 *
 * 仅 `proposed` 步骤参与；并且对**已有内容的项目**（projectKind='existing'）跳过
 * `init-git-repo`：该步骤会执行 `git add -A` + 首个基线提交，可能把未忽略的敏感 /
 * 大文件写入 git 历史，必须由用户在初始化清单里显式确认（或主动点「一键执行全部」），
 * 不在任务派发前静默执行。空项目（<=2 个普通条目、无项目标识）仍自动初始化仓库。
 */
export function selectAutoRunnableInitStepKeys(state: TeamInitState): TeamInitStepKey[] {
  const requiresManualConfirm = state.projectKind === 'existing';
  return TEAM_INIT_STEP_ORDER.filter((stepKey) => {
    if (requiresManualConfirm && stepKey === 'init-git-repo') return false;
    return state.steps.find((s) => s.key === stepKey)?.status === 'proposed';
  });
}

function activateDeferredEmptyProjectInit(input: {
  sessionId: string;
  userId: string;
  state: TeamInitState;
  taskGoal: string | null;
}): TeamInitState {
  if (input.state.phase === 'skipped' || input.state.projectKind !== 'empty' || !input.taskGoal) {
    return input.state;
  }

  let changed = false;
  const goalPreview = input.taskGoal.slice(0, 240);
  const nextSteps = input.state.steps.map((step) => {
    if (step.key === 'scaffold-memory' && step.status === 'not_applicable') {
      changed = true;
      return {
        ...step,
        title: '根据首个目标搭建项目记忆',
        description: '已收到首个项目目标，自动准备一份围绕该目标的项目记忆骨架。',
        status: 'proposed' as const,
        requiresConfirm: false,
        usesLlm: true,
        error: null,
        result: { activatedBy: 'first-user-goal', taskGoalPreview: goalPreview },
      };
    }
    return step;
  });

  if (!changed) return input.state;

  const nextState: TeamInitState = {
    ...input.state,
    steps: nextSteps,
    phase: deriveTeamInitPhase(nextSteps),
  };
  writeTeamInitState(input.sessionId, input.userId, nextState);
  return nextState;
}

/**
 * 在任务编排前确保初始化完成。
 *
 * 通过 team-init-runner 的批量执行（DAG + 有限并发）一次性跑完所有 proposed
 * 步骤，缩短首条任务的阻塞时间；整个「激活延迟步骤 + 执行」过程持有 session
 * 锁，避免与手动 confirm / 批量接口并发导致状态丢失。
 *
 * @returns EnsureTeamInitResult — 调用方据此决定是否把产物注入编排 context。
 */
export async function ensureTeamInitBeforeTask(input: {
  sessionId: string;
  userId: string;
  taskGoal?: string | null;
}): Promise<EnsureTeamInitResult> {
  const ctx = loadTeamInitSessionContext(input.sessionId, input.userId);
  if (!ctx?.teamInit) {
    return { ran: false, executedSteps: [], failedSteps: [], state: null, reason: 'no-plan' };
  }
  if (ctx.workspaceRemote) {
    return {
      ran: false,
      executedSteps: [],
      failedSteps: [],
      state: ctx.teamInit,
      reason: 'ssh-remote-unsupported',
    };
  }

  const taskGoal = normalizeTaskGoal(input.taskGoal);

  // 自动 run 的 session 级 in-flight guard（与手动执行共享 session 锁；这里额外
  // 拦住同一会话重复触发 autorun 的请求）。
  const guardKey = autoInitKey(input.userId, input.sessionId);
  if (inFlightAutoInit.has(guardKey)) {
    return {
      ran: false,
      executedSteps: [],
      failedSteps: [],
      state: ctx.teamInit,
      reason: 'already-running',
    };
  }
  inFlightAutoInit.add(guardKey);

  const executedSteps: TeamInitStepKey[] = [];
  const failedSteps: TeamInitStepKey[] = [];
  let latestState: TeamInitState | null = ctx.teamInit;
  let skipReason: string | undefined;

  try {
    await withTeamInitSessionLock(input.userId, input.sessionId, async () => {
      const fresh = loadTeamInitSessionContext(input.sessionId, input.userId);
      if (!fresh?.teamInit) {
        latestState = null;
        skipReason = 'no-plan';
        return;
      }
      let state = activateDeferredEmptyProjectInit({
        sessionId: input.sessionId,
        userId: input.userId,
        state: fresh.teamInit,
        taskGoal,
      });
      // 已跳过 → 不再自动绑定或执行，尊重用户选择。
      if (state.phase === 'skipped') {
        latestState = state;
        skipReason = state.phase;
        return;
      }
      const bindStep = state.steps.find((step) => step.key === 'bind-tools-per-layer');
      if (bindStep?.status === 'not_applicable' && !state.bindings.perLayer.executor) {
        const boundState = await autoBindToolsPerLayer({
          ...fresh,
          teamInit: state,
          taskGoal,
        });
        if (boundState) state = boundState;
      }
      latestState = state;

      // 已完成 → 不再自动跑，尊重用户选择。
      if (state.phase === 'completed') {
        skipReason = state.phase;
        return;
      }

      // 仅跑仍处于 proposed 且允许自动执行的步骤：用户已手动 done / skipped 的
      // 步骤保持原状；已有项目的 init-git-repo 需显式确认（见 selectAutoRunnableInitStepKeys）。
      const proposedKeys = selectAutoRunnableInitStepKeys(state);
      if (proposedKeys.length === 0) {
        if (state.steps.some((s) => s.status === 'proposed')) {
          skipReason = 'manual-confirm-required';
        }
        return;
      }

      const run = await runTeamInitSteps({
        sessionId: input.sessionId,
        userId: input.userId,
        stepKeys: proposedKeys,
        taskGoal,
      });
      if (run.state) latestState = run.state;
      for (const outcome of run.results) {
        executedSteps.push(outcome.stepKey);
        if (!outcome.ok) {
          failedSteps.push(outcome.stepKey);
          // best-effort：失败不阻塞后续步骤与任务派发。
        }
      }
    });
  } finally {
    inFlightAutoInit.delete(guardKey);
  }

  if (skipReason) {
    return {
      ran: false,
      executedSteps: [],
      failedSteps: [],
      state: latestState,
      reason: skipReason,
    };
  }

  // 自动初始化跑过任意步骤后，通知前端刷新（弹窗 / 横幅据此更新进度 / 收起）。
  if (executedSteps.length > 0) {
    try {
      publishTeamEvent({
        type: 'session.init.changed',
        sessionId: input.sessionId,
        layer: 'reception',
        timestamp: Date.now(),
        payload: { source: 'auto-run', executed: executedSteps, failed: failedSteps },
        userId: input.userId,
      });
    } catch (err) {
      logGatewayWarn(
        `[team-init-autorun] publish init.changed failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return {
    ran: executedSteps.length > 0,
    executedSteps,
    failedSteps,
    state: latestState,
  };
}

/**
 * 从最终的 teamInit 状态构建编排上下文文本（架构摘要 + 项目记忆要点）。
 * 与 inbound 路由里原本的拼接逻辑一致，抽出来供 autorun 后复用。
 */
export function buildInitContextFromState(state: TeamInitState | null): string | null {
  if (!state) return null;
  const summary = state.bindings.architectureSummary;
  const digest = state.bindings.projectMemoryDigest;
  const parts: string[] = [];
  if (typeof summary === 'string' && summary.trim()) {
    parts.push(`项目架构摘要：\n${summary.trim()}`);
  }
  if (typeof digest === 'string' && digest.trim()) {
    parts.push(`项目记忆要点：\n${digest.trim()}`);
  }
  return parts.length > 0 ? parts.join('\n\n') : null;
}
