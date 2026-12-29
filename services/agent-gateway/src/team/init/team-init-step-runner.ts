/**
 * team-init-step-runner · 单步初始化执行入口
 *
 * 每步在用户确认 / 批量调度 / autorun 时调用。执行原则与 reception-orchestrator
 * 一致：失败不抛错，写入 step.error 并返回 ok=false。
 *
 * 并发安全：
 *   - 同 step in-flight 守卫在等待 session 锁之前同步登记，重复确认立即返回
 *     step-already-running，不重复消耗 LLM / 不重复产生副作用。
 *   - 不同步骤通过 withTeamInitSessionLock 串行化；拿到锁后重新读取最新 state，
 *     执行完成用 finalizeTeamInitStep 基于最新 state 合并写回，避免丢更新。
 *   - 同团队工作区 + 同工作目录的已有会话产物（level1 / 记忆 / 架构）优先复用。
 */

import type {
  TeamInitLayerBinding,
  TeamInitState,
  TeamInitStepKey,
  TeamRuntimeLayer,
} from '@openAwork/shared';
import {
  finalizeTeamInitStep,
  findReusableWorkspaceInit,
  loadTeamInitSessionContext,
  updateTeamInitStep,
  withTeamInitSessionLock,
  type TeamInitSessionContext,
  type WorkspaceInitReuse,
} from './team-init-store.js';
import {
  execExtractProjectMemory,
  execReadProjectLevel1,
  execScaffoldMemory,
  execUnderstandArchitecture,
} from './team-init-project-steps.js';
import {
  TEAM_INIT_ARCHITECTURE_SUMMARY_KEY,
  TEAM_INIT_PROJECT_MEMORY_DIGEST_KEY,
  TEAM_INIT_SCAFFOLD_MEMORY_KEY,
  normalizeTaskGoal,
  syncTeamInitKnowledge,
} from './team-init-step-helpers.js';
import { execBindToolsPerLayer } from './team-init-tool-binding.js';
import { execInitGitRepo } from './team-init-git-step.js';
import { computeProjectQuickFingerprint } from './team-init-evidence.js';
import { validateWorkspacePath } from '../../workspace/workspace-paths.js';

export interface RunTeamInitStepResult {
  ok: boolean;
  reason?: string;
  state?: TeamInitState | null;
}

/**
 * In-process guard against concurrent execution of the SAME init step.
 *
 * The confirm route (`POST /team/sessions/:id/init/steps/:key/confirm`) has no
 * re-entrancy protection: a double-click, an impatient client retry, or two
 * tabs can fire two confirms for the same step before the first settles. The
 * pure DB-status check below only rejects `done` / `not_applicable`; a second
 * call that arrives while the first is still `running` (these steps await up to
 * a 60s LLM call) would pass the check, flip the step to `running` again, and
 * RE-EXECUTE — duplicate LLM spend (`understand-architecture`) and duplicate
 * side-effecting writes (`bind-tools-per-layer` for legacy sessions / `scaffold-memory`). A status
 * read can't close this window because the two reads interleave before either
 * write. An in-process in-flight Set keyed by (userId, sessionId, stepKey) makes
 * the second caller a no-op deterministically (mirrors the gateway's
 * `inFlightPm2QualityReviews` / `inFlightStreamRequests` singletons). It's
 * cleared in `finally`, so a process crash naturally releases the key rather
 * than wedging the step forever the way a persisted lock would.
 */
const inFlightTeamInitSteps = new Set<string>();

function teamInitStepKey(userId: string, sessionId: string, stepKey: TeamInitStepKey): string {
  return `${userId}::${sessionId}::${stepKey}`;
}

function currentLevel1Fingerprint(ctx: TeamInitSessionContext): string | null {
  const level1Step = ctx.teamInit?.steps.find(
    (s) => s.key === 'read-project-level1' && s.status === 'done',
  );
  const result = level1Step?.result;
  if (result && typeof result === 'object') {
    const fingerprint = result['quickFingerprint'];
    if (typeof fingerprint === 'string' && fingerprint.length > 0) return fingerprint;
  }
  return null;
}

async function workspaceReuseFor(ctx: TeamInitSessionContext): Promise<WorkspaceInitReuse | null> {
  if (!ctx.teamWorkspaceId || !ctx.workingDirectory) return null;
  // 本会话已有 level1 结果时直接使用其落库指纹，避免后续步骤重复 readdir；
  // 仅 read-project-level1 自身（或旧版本无指纹）才现算轻量指纹。
  let quickFingerprint = currentLevel1Fingerprint(ctx);
  if (!quickFingerprint) {
    const safeRoot = validateWorkspacePath(ctx.workingDirectory);
    if (!safeRoot) return null;
    try {
      quickFingerprint = await computeProjectQuickFingerprint(safeRoot);
    } catch {
      return null;
    }
  }
  return findReusableWorkspaceInit({
    userId: ctx.userId,
    teamWorkspaceId: ctx.teamWorkspaceId,
    workingDirectory: ctx.workingDirectory,
    excludeSessionId: ctx.sessionId,
    quickFingerprint,
    ...(ctx.teamInit ? { projectKind: ctx.teamInit.projectKind } : {}),
  });
}

/**
 * 在已持有 session 锁的前提下执行单个步骤并合并写回。
 * 调用方必须已经完成 in-flight 登记与状态前置检查。
 */
async function executeTeamInitStepLocked(input: {
  sessionId: string;
  userId: string;
  stepKey: TeamInitStepKey;
  taskGoal?: string | null;
  ctx: TeamInitSessionContext;
}): Promise<RunTeamInitStepResult> {
  const { ctx } = input;
  const execCtx: TeamInitSessionContext = {
    ...ctx,
    taskGoal: normalizeTaskGoal(input.taskGoal),
  };

  // 标记 running。
  updateTeamInitStep(input.sessionId, input.userId, input.stepKey, (s) => ({
    ...s,
    status: 'running',
    confirmedAt: s.confirmedAt ?? new Date().toISOString(),
    error: null,
  }));

  try {
    let result: Record<string, unknown> = {};
    let architectureSummary: string | null | undefined;
    let projectMemoryDigest: string | null | undefined;
    let scaffoldMemory: string | null | undefined;
    let perLayer: Partial<Record<TeamRuntimeLayer, TeamInitLayerBinding>> | undefined;

    // 工作区级复用：同团队工作区 + 同工作目录的已有会话产物优先复用（best-effort）。
    const reuse =
      input.stepKey === 'read-project-level1' ||
      input.stepKey === 'extract-project-memory' ||
      input.stepKey === 'understand-architecture'
        ? await workspaceReuseFor(execCtx)
        : null;

    switch (input.stepKey) {
      case 'init-git-repo': {
        ({ result } = await execInitGitRepo(execCtx));
        break;
      }
      case 'read-project-level1': {
        if (reuse?.level1) {
          result = { ...reuse.level1.result, reusedFromSessionId: reuse.level1.sessionId };
        } else {
          ({ result } = await execReadProjectLevel1(ctx));
        }
        break;
      }
      case 'extract-project-memory': {
        if (reuse?.projectMemory) {
          result = {
            ...reuse.projectMemory.result,
            reusedFromSessionId: reuse.projectMemory.sessionId,
          };
          projectMemoryDigest = reuse.projectMemory.digest;
        } else {
          const out = await execExtractProjectMemory(ctx);
          result = out.result;
          projectMemoryDigest = out.projectMemoryDigest;
        }
        break;
      }
      case 'understand-architecture': {
        if (reuse?.architecture) {
          result = {
            ...reuse.architecture.result,
            reusedFromSessionId: reuse.architecture.sessionId,
          };
          architectureSummary = reuse.architecture.summary;
        } else {
          const out = await execUnderstandArchitecture(ctx);
          result = out.result;
          architectureSummary = out.architectureSummary;
        }
        break;
      }
      case 'bind-tools-per-layer': {
        const out = await execBindToolsPerLayer(execCtx);
        result = out.result;
        perLayer = out.perLayer;
        break;
      }
      case 'scaffold-memory': {
        ({ result } = await execScaffoldMemory(execCtx));
        const scaffold = result['scaffold'];
        scaffoldMemory = typeof scaffold === 'string' ? scaffold : null;
        break;
      }
      case 'scan-shared-record': {
        // scan 已在 planner 阶段执行；这里只是幂等地标记完成。
        result = ctx.teamInit?.steps.find((s) => s.key === 'scan-shared-record')?.result ?? {};
        break;
      }
      default: {
        return { ok: false, reason: 'unknown-step' };
      }
    }

    // 基于最新 state 合并写回（仅替换本步骤与本次产物字段，不覆盖其它步骤结果）。
    const nextState = finalizeTeamInitStep({
      sessionId: input.sessionId,
      userId: input.userId,
      stepKey: input.stepKey,
      result,
      ...(perLayer !== undefined ||
      architectureSummary !== undefined ||
      projectMemoryDigest !== undefined
        ? {
            bindings: {
              ...(perLayer !== undefined ? { perLayer } : {}),
              ...(architectureSummary !== undefined ? { architectureSummary } : {}),
              ...(projectMemoryDigest !== undefined ? { projectMemoryDigest } : {}),
            },
          }
        : {}),
    });
    if (!nextState) {
      return { ok: false, reason: 'team-init-vanished' };
    }
    if (projectMemoryDigest !== undefined) {
      syncTeamInitKnowledge({
        ctx: execCtx,
        key: TEAM_INIT_PROJECT_MEMORY_DIGEST_KEY,
        value: projectMemoryDigest,
        priority: 75,
        label: '项目记忆摘要',
      });
    }
    if (architectureSummary !== undefined) {
      syncTeamInitKnowledge({
        ctx: execCtx,
        key: TEAM_INIT_ARCHITECTURE_SUMMARY_KEY,
        value: architectureSummary,
        priority: 80,
        label: '架构摘要',
      });
    }
    if (scaffoldMemory !== undefined) {
      syncTeamInitKnowledge({
        ctx: execCtx,
        key: TEAM_INIT_SCAFFOLD_MEMORY_KEY,
        value: scaffoldMemory,
        priority: 60,
        label: '项目记忆骨架',
      });
    }
    return { ok: true, state: nextState };
  } catch (err) {
    const reason = err instanceof Error ? err.message : 'run-step-failed';
    const state = updateTeamInitStep(input.sessionId, input.userId, input.stepKey, (s) => ({
      ...s,
      status: 'failed',
      error: reason,
    }));
    return { ok: false, reason, state };
  }
}

/**
 * 执行单个初始化步骤并回写状态。step 必须存在且当前不是 done/not_applicable。
 */
export async function runTeamInitStep(input: {
  sessionId: string;
  userId: string;
  stepKey: TeamInitStepKey;
  taskGoal?: string | null;
}): Promise<RunTeamInitStepResult> {
  const preCtx = loadTeamInitSessionContext(input.sessionId, input.userId);
  if (!preCtx?.teamInit) {
    return { ok: false, reason: 'team-init-not-found' };
  }
  if (preCtx.workspaceRemote) {
    return {
      ok: false,
      reason: 'ssh-remote-unsupported',
      state: preCtx.teamInit,
    };
  }
  const preStep = preCtx.teamInit.steps.find((s) => s.key === input.stepKey);
  if (!preStep) {
    return { ok: false, reason: 'step-not-found' };
  }
  if (preStep.status === 'not_applicable' && input.stepKey !== 'bind-tools-per-layer') {
    return { ok: false, reason: 'step-not-applicable' };
  }
  if (preStep.status === 'done') {
    return { ok: true, state: preCtx.teamInit };
  }

  // Concurrent-execution guard: a second confirm for the same step that lands
  // while the first is still in-flight must NOT re-run side effects / LLM calls.
  // 注意：必须在等待 session 锁之前同步登记，否则第二个同 step 调用会排队到
  // 第一个完成之后（看到 done 而返回 ok=true），破坏 step-already-running 语义。
  const inFlightKey = teamInitStepKey(input.userId, input.sessionId, input.stepKey);
  if (inFlightTeamInitSteps.has(inFlightKey)) {
    return { ok: false, reason: 'step-already-running', state: preCtx.teamInit };
  }
  inFlightTeamInitSteps.add(inFlightKey);

  try {
    return await withTeamInitSessionLock(input.userId, input.sessionId, async () => {
      // 拿到锁后重新读取最新 state（可能已有其它步骤先完成并合并写回）。
      const ctx = loadTeamInitSessionContext(input.sessionId, input.userId);
      if (!ctx?.teamInit) {
        return { ok: false, reason: 'team-init-not-found' };
      }
      const step = ctx.teamInit.steps.find((s) => s.key === input.stepKey);
      if (!step) {
        return { ok: false, reason: 'step-not-found' };
      }
      if (step.status === 'not_applicable' && input.stepKey !== 'bind-tools-per-layer') {
        return { ok: false, reason: 'step-not-applicable' };
      }
      if (step.status === 'done') {
        return { ok: true, state: ctx.teamInit };
      }
      return executeTeamInitStepLocked({
        sessionId: input.sessionId,
        userId: input.userId,
        stepKey: input.stepKey,
        taskGoal: input.taskGoal,
        ctx,
      });
    });
  } finally {
    // Release the in-flight key whether the step succeeded, failed, or threw —
    // a crash before this point clears it via process exit, never a stuck lock.
    inFlightTeamInitSteps.delete(inFlightKey);
  }
}
