/**
 * team-init-batch · 批量执行初始化步骤（DAG + 有限并发）
 *
 * 按依赖 DAG 分 stage 执行：
 *   - read-project-level1 先行（其余分析步骤复用其证据）；
 *   - extract-project-memory / understand-architecture / scaffold-memory 依赖 level1，
 *     彼此可并发；
 *   - bind-tools-per-layer 需要架构摘要与项目记忆要点，等 extract / understand 完成后执行。
 *
 * 整个批量执行持有 session 锁；每一步仍经 runTeamInitStep（保留同 step in-flight
 * 守卫与基于最新 state 的合并写回），同 stage 内按 concurrency 上限有限并发。
 */

import { TEAM_INIT_STEP_ORDER, type TeamInitState, type TeamInitStepKey } from '@openAwork/shared';
import { logGatewayWarn } from '../../infra/gateway-logger.js';
import { loadTeamInitSessionContext, withTeamInitSessionLock } from './team-init-store.js';
import { runTeamInitStep } from './team-init-step-runner.js';

/** 批量执行默认并发上限（LLM 调用为 IO 密集，有限并发即可显著缩短首任务阻塞）。 */
const DEFAULT_TEAM_INIT_CONCURRENCY = 3;
const MAX_TEAM_INIT_CONCURRENCY = 4;

export interface TeamInitStepRunOutcome {
  stepKey: TeamInitStepKey;
  ok: boolean;
  reason?: string;
}

export interface RunTeamInitStepsResult {
  state: TeamInitState | null;
  results: TeamInitStepRunOutcome[];
}

export interface RunTeamInitStepsInput {
  sessionId: string;
  userId: string;
  /** 指定只执行这些步骤；不传则执行所有 applicable 且 proposed（以及 failed 重试）的步骤。 */
  stepKeys?: TeamInitStepKey[];
  taskGoal?: string | null;
  /** 同 stage 内的最大并发数（默认 3，上限 4）。 */
  concurrency?: number;
  /** 是否把 failed 步骤纳入默认重试集合（默认 true）。 */
  includeFailed?: boolean;
  /** 每完成一个步骤回调一次（供路由层逐步 publish session.init.changed）。 */
  onStepFinished?: (outcome: TeamInitStepRunOutcome) => void;
}

/**
 * 步骤依赖 DAG：
 *   - read-project-level1 先行（其余分析步骤复用其证据）。
 *   - extract-project-memory / understand-architecture / scaffold-memory 依赖 level1，
 *     彼此可并发。
 *   - bind-tools-per-layer 需要架构摘要与项目记忆要点，等 extract / understand 完成后执行。
 */
const TEAM_INIT_STEP_DEPENDENCIES: Record<TeamInitStepKey, TeamInitStepKey[]> = {
  'scan-shared-record': [],
  'init-git-repo': [],
  // 先完成仓库初始化再分析项目，避免 git init / .gitignore 写入与证据采集并发竞争。
  'read-project-level1': ['init-git-repo'],
  'extract-project-memory': ['read-project-level1'],
  'understand-architecture': ['read-project-level1'],
  'bind-tools-per-layer': [
    'read-project-level1',
    'extract-project-memory',
    'understand-architecture',
  ],
  'scaffold-memory': ['read-project-level1'],
};

function teamInitStepDepth(
  stepKey: TeamInitStepKey,
  target: Set<TeamInitStepKey>,
  memo: Map<TeamInitStepKey, number>,
  visiting: Set<TeamInitStepKey>,
): number {
  const cached = memo.get(stepKey);
  if (cached !== undefined) return cached;
  if (visiting.has(stepKey)) return 0;
  visiting.add(stepKey);
  let depth = 0;
  for (const dep of TEAM_INIT_STEP_DEPENDENCIES[stepKey]) {
    if (!target.has(dep)) continue;
    depth = Math.max(depth, teamInitStepDepth(dep, target, memo, visiting) + 1);
  }
  visiting.delete(stepKey);
  memo.set(stepKey, depth);
  return depth;
}

async function runTasksWithConcurrency(
  tasks: Array<() => Promise<void>>,
  limit: number,
): Promise<void> {
  if (tasks.length === 0) return;
  let cursor = 0;
  const workerCount = Math.max(1, Math.min(limit, tasks.length));
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= tasks.length) return;
      const task = tasks[index];
      if (task) await task();
    }
  });
  await Promise.all(workers);
}

/**
 * 批量执行初始化步骤：按 DAG 分 stage，同一 stage 内有限并发；共享 session 锁，
 * 每一步仍经 runTeamInitStep（保留同 step in-flight 守卫与合并写回）。
 */
export async function runTeamInitSteps(
  input: RunTeamInitStepsInput,
): Promise<RunTeamInitStepsResult> {
  return withTeamInitSessionLock(input.userId, input.sessionId, async () => {
    const ctx = loadTeamInitSessionContext(input.sessionId, input.userId);
    if (!ctx?.teamInit) {
      return { state: null, results: [] };
    }
    const teamInit = ctx.teamInit;
    // 用户已显式跳过整个初始化阶段：批量入口不再复活执行（保持 skipped 终态）。
    if (teamInit.phase === 'skipped') {
      const skippedResults: TeamInitStepRunOutcome[] = (input.stepKeys ?? []).map((stepKey) => ({
        stepKey,
        ok: false,
        reason: 'init-skipped',
      }));
      return { state: teamInit, results: skippedResults };
    }
    const includeFailed = input.includeFailed !== false;

    const orderedKeys: TeamInitStepKey[] = input.stepKeys
      ? Array.from(new Set(input.stepKeys))
      : TEAM_INIT_STEP_ORDER.filter((stepKey) => {
          const step = teamInit.steps.find((s) => s.key === stepKey);
          if (!step) return false;
          if (step.status === 'proposed') return true;
          return includeFailed && step.status === 'failed';
        });

    const outcomes = new Map<TeamInitStepKey, TeamInitStepRunOutcome>();
    const runnable: TeamInitStepKey[] = [];
    for (const stepKey of orderedKeys) {
      const step = teamInit.steps.find((s) => s.key === stepKey);
      if (!step) {
        outcomes.set(stepKey, { stepKey, ok: false, reason: 'step-not-found' });
        continue;
      }
      if (step.status === 'not_applicable') {
        outcomes.set(stepKey, { stepKey, ok: false, reason: 'step-not-applicable' });
        continue;
      }
      if (step.status === 'done') {
        outcomes.set(stepKey, { stepKey, ok: true });
        continue;
      }
      runnable.push(stepKey);
    }

    const runnableSet = new Set(runnable);
    const depthMemo = new Map<TeamInitStepKey, number>();
    const stages = new Map<number, TeamInitStepKey[]>();
    for (const stepKey of runnable) {
      const depth = teamInitStepDepth(stepKey, runnableSet, depthMemo, new Set());
      const bucket = stages.get(depth);
      if (bucket) bucket.push(stepKey);
      else stages.set(depth, [stepKey]);
    }

    const concurrency = Math.max(
      1,
      Math.min(input.concurrency ?? DEFAULT_TEAM_INIT_CONCURRENCY, MAX_TEAM_INIT_CONCURRENCY),
    );
    for (const depth of Array.from(stages.keys()).sort((a, b) => a - b)) {
      const keys = stages.get(depth) ?? [];
      const tasks = keys.map((stepKey) => async () => {
        const res = await runTeamInitStep({
          sessionId: input.sessionId,
          userId: input.userId,
          stepKey,
          taskGoal: input.taskGoal,
        });
        const outcome: TeamInitStepRunOutcome = res.ok
          ? { stepKey, ok: true }
          : { stepKey, ok: false, ...(res.reason ? { reason: res.reason } : {}) };
        outcomes.set(stepKey, outcome);
        if (input.onStepFinished) {
          try {
            input.onStepFinished(outcome);
          } catch (err) {
            logGatewayWarn(
              `[team-init-runner] onStepFinished 回调失败：${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          }
        }
      });
      await runTasksWithConcurrency(tasks, concurrency);
    }

    const results = orderedKeys.map(
      (stepKey) => outcomes.get(stepKey) ?? { stepKey, ok: false, reason: 'step-not-run' },
    );
    const latest = loadTeamInitSessionContext(input.sessionId, input.userId)?.teamInit ?? null;
    return { state: latest, results };
  });
}
