/**
 * team-init-store · 会话上的「初始化标记」读写
 *
 * 初始化状态持久化在 sessions.metadata_json.teamInit（与 @openAwork/shared 的
 * TeamInitState 同构）。本模块提供原子的读 / 整块写 / 单步更新能力，所有写操作
 * 都经过 validateSessionMetadataPatch 校验，避免写坏 metadata。
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import {
  deriveTeamInitPhase,
  type TeamInitLayerBinding,
  type TeamInitProjectKind,
  type TeamInitState,
  type TeamInitStep,
  type TeamInitStepKey,
  type TeamRuntimeLayer,
} from '@openAwork/shared';
import { sqliteAll, sqliteGet, sqliteRun } from '../../infra/db.js';
import {
  mergeSessionMetadataForUpdate,
  parseSessionMetadataJson,
} from '../../session/session-workspace-metadata.js';
import { resolveSessionWorkspaceResolution } from '../../session/session-workspace-resolution.js';

interface SessionRow {
  id: string;
  user_id: string;
  metadata_json: string | null;
  role_layer: string | null;
}

export interface TeamInitSessionContext {
  sessionId: string;
  userId: string;
  roleLayer: string | null;
  workingDirectory: string | null;
  /** 工作区绑定 SSH 远端主机（team init 本地 fs 扫描必须跳过，避免误读本机同名路径）。 */
  workspaceRemote: boolean;
  teamWorkspaceId: string | null;
  teamInit: TeamInitState | null;
  taskGoal?: string | null;
}

/** 读取会话及其 teamInit 标记。会话不存在 / 跨用户时返回 null。 */
export function loadTeamInitSessionContext(
  sessionId: string,
  userId: string,
): TeamInitSessionContext | null {
  const row = sqliteGet<SessionRow>(
    `SELECT id, user_id, metadata_json, role_layer
       FROM sessions WHERE id = ? AND user_id = ? LIMIT 1`,
    [sessionId, userId],
  );
  if (!row) return null;

  const metadata = parseSessionMetadataJson(row.metadata_json ?? '{}');
  const teamInit = (metadata['teamInit'] as TeamInitState | undefined) ?? null;
  const workingDirectory =
    typeof metadata['workingDirectory'] === 'string' ? metadata['workingDirectory'] : null;
  const teamWorkspaceId =
    typeof metadata['teamWorkspaceId'] === 'string' ? metadata['teamWorkspaceId'] : null;
  const workspaceResolution = resolveSessionWorkspaceResolution({
    metadataJson: row.metadata_json ?? '{}',
    sessionId: row.id,
    userId: row.user_id,
  });

  return {
    sessionId: row.id,
    userId: row.user_id,
    roleLayer: row.role_layer,
    workingDirectory,
    workspaceRemote: workspaceResolution?.remote === true,
    teamWorkspaceId,
    teamInit,
  };
}

/** 把完整 teamInit 状态块写回会话 metadata（保留其它字段）。 */
export function writeTeamInitState(
  sessionId: string,
  userId: string,
  nextState: TeamInitState,
): boolean {
  const row = sqliteGet<SessionRow>(
    `SELECT id, user_id, metadata_json, role_layer
       FROM sessions WHERE id = ? AND user_id = ? LIMIT 1`,
    [sessionId, userId],
  );
  if (!row) return false;

  const current = parseSessionMetadataJson(row.metadata_json ?? '{}');
  const { metadata } = mergeSessionMetadataForUpdate(current, { teamInit: nextState });
  sqliteRun(`UPDATE sessions SET metadata_json = ? WHERE id = ? AND user_id = ?`, [
    JSON.stringify(metadata),
    sessionId,
    userId,
  ]);
  return true;
}

/**
 * 原子更新单个步骤（按 key 定位），并根据剩余步骤重新派生 phase。
 * 当 phase 已是 'skipped'（用户显式跳过）时不覆盖，保留终态。
 * mutate 返回被替换后的 step。
 */
export function updateTeamInitStep(
  sessionId: string,
  userId: string,
  stepKey: TeamInitStepKey,
  mutate: (step: TeamInitStep) => TeamInitStep,
): TeamInitState | null {
  const ctx = loadTeamInitSessionContext(sessionId, userId);
  if (!ctx?.teamInit) return null;

  const steps = ctx.teamInit.steps.map((step) => (step.key === stepKey ? mutate(step) : step));
  const phase = ctx.teamInit.phase === 'skipped' ? 'skipped' : deriveTeamInitPhase(steps);

  const nextState: TeamInitState = {
    ...ctx.teamInit,
    steps,
    phase,
  };
  const ok = writeTeamInitState(sessionId, userId, nextState);
  return ok ? nextState : null;
}

/** 把整个初始化阶段标记为跳过（用户直接提需求时）。 */
export function markTeamInitSkipped(sessionId: string, userId: string): TeamInitState | null {
  const ctx = loadTeamInitSessionContext(sessionId, userId);
  if (!ctx?.teamInit) return null;
  const nextState: TeamInitState = { ...ctx.teamInit, phase: 'skipped' };
  const ok = writeTeamInitState(sessionId, userId, nextState);
  return ok ? nextState : null;
}

// ─── 会话级互斥（串行队列）──────────────────────────────────────────────────

/**
 * 同一 session 的初始化写操作串行队列（进程内互斥）。
 *
 * 手动 confirm、autorun、批量接口共享同一把锁：不同步骤各自跑完后再基于最新
 * state 合并写回，避免两个调用同时读到旧 state、后写者整块覆盖先写者导致丢更新。
 *
 * 使用 AsyncLocalStorage 记录当前异步上下文已持有的锁，允许同一调用链内重入
 * （批量执行持有 session 锁时内部再调用单步执行不会死锁）；不同调用链仍严格串行。
 */
const heldTeamInitLocks = new AsyncLocalStorage<Set<string>>();
const teamInitLockTails = new Map<string, Promise<void>>();

function teamInitLockKey(userId: string, sessionId: string): string {
  return `${userId}::${sessionId}`;
}

export async function withTeamInitSessionLock<T>(
  userId: string,
  sessionId: string,
  fn: () => Promise<T> | T,
): Promise<T> {
  const key = teamInitLockKey(userId, sessionId);
  const held = heldTeamInitLocks.getStore();
  if (held?.has(key)) {
    return fn();
  }

  const previous = teamInitLockTails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => gate);
  teamInitLockTails.set(key, tail);

  await previous.catch(() => undefined);
  try {
    const nextHeld = new Set(held ?? []);
    nextHeld.add(key);
    return await heldTeamInitLocks.run(nextHeld, async () => fn());
  } finally {
    release();
    if (teamInitLockTails.get(key) === tail) {
      teamInitLockTails.delete(key);
    }
  }
}

// ─── 步骤完成合并写回 ───────────────────────────────────────────────────────

export interface TeamInitStepBindingPatch {
  perLayer?: Partial<Record<TeamRuntimeLayer, TeamInitLayerBinding>>;
  architectureSummary?: string | null;
  projectMemoryDigest?: string | null;
}

/**
 * 把单个步骤的结果合并进最新 state 并写回。
 *
 * 同步完成「读最新 state → 仅替换本步骤与本次产物字段 → 写回」，避免整块覆盖
 * 其它并发步骤刚写入的结果（例如 extract 与 understand 并行完成时互不覆盖）。
 */
export function finalizeTeamInitStep(input: {
  sessionId: string;
  userId: string;
  stepKey: TeamInitStepKey;
  result: Record<string, unknown>;
  bindings?: TeamInitStepBindingPatch;
  completedAt?: string;
}): TeamInitState | null {
  const ctx = loadTeamInitSessionContext(input.sessionId, input.userId);
  if (!ctx?.teamInit) return null;

  const nowIso = input.completedAt ?? new Date().toISOString();
  const steps = ctx.teamInit.steps.map((step) =>
    step.key === input.stepKey
      ? { ...step, status: 'done' as const, result: input.result, error: null, completedAt: nowIso }
      : step,
  );
  const patch = input.bindings;
  const nextBindings: TeamInitState['bindings'] = {
    ...ctx.teamInit.bindings,
    ...(patch?.perLayer
      ? { perLayer: { ...ctx.teamInit.bindings.perLayer, ...patch.perLayer } }
      : {}),
    ...(patch && patch.architectureSummary !== undefined
      ? { architectureSummary: patch.architectureSummary }
      : {}),
    ...(patch && patch.projectMemoryDigest !== undefined
      ? { projectMemoryDigest: patch.projectMemoryDigest }
      : {}),
  };
  const nextState: TeamInitState = {
    ...ctx.teamInit,
    steps,
    bindings: nextBindings,
    phase: ctx.teamInit.phase === 'skipped' ? 'skipped' : deriveTeamInitPhase(steps),
  };
  return writeTeamInitState(input.sessionId, input.userId, nextState) ? nextState : null;
}

// ─── 工作区级复用（P2）──────────────────────────────────────────────────────

export interface WorkspaceInitReuse {
  level1?: { sessionId: string; result: Record<string, unknown> };
  projectMemory?: { sessionId: string; result: Record<string, unknown>; digest: string };
  architecture?: { sessionId: string; result: Record<string, unknown>; summary: string };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

/**
 * 查找同团队工作区 + 同工作目录下、已有初始化产物的其它会话，供新会话复用，
 * 避免重复 LLM 调用。best-effort：任何异常都返回 null，不影响正常初始化。
 */
export function findReusableWorkspaceInit(input: {
  userId: string;
  teamWorkspaceId: string;
  workingDirectory: string;
  excludeSessionId: string;
  projectKind?: TeamInitProjectKind;
  /** 当前工作目录的轻量指纹；仅复用指纹一致的会话产物，项目变更后自动失效。 */
  quickFingerprint: string;
}): WorkspaceInitReuse | null {
  try {
    const rows = sqliteAll<{ id: string; metadata_json: string | null }>(
      `SELECT id, metadata_json
         FROM sessions
        WHERE user_id = ?
          AND id != ?
          AND json_valid(metadata_json)
          AND json_extract(metadata_json, '$.teamWorkspaceId') = ?
          AND json_extract(metadata_json, '$.workingDirectory') = ?
        ORDER BY rowid DESC
        LIMIT 20`,
      [input.userId, input.excludeSessionId, input.teamWorkspaceId, input.workingDirectory],
    );

    const reuse: WorkspaceInitReuse = {};
    for (const row of rows) {
      const metadata = parseSessionMetadataJson(row.metadata_json ?? '{}');
      const init = metadata['teamInit'] as TeamInitState | undefined;
      if (!init || !Array.isArray(init.steps) || !isPlainRecord(init.bindings)) continue;
      if (input.projectKind && init.projectKind !== input.projectKind) continue;

      const siblingLevel1Step = init.steps.find(
        (s) => s.key === 'read-project-level1' && s.status === 'done',
      );
      const siblingLevel1Result =
        siblingLevel1Step && isPlainRecord(siblingLevel1Step.result)
          ? siblingLevel1Step.result
          : null;
      const siblingFingerprint =
        siblingLevel1Result && typeof siblingLevel1Result['quickFingerprint'] === 'string'
          ? siblingLevel1Result['quickFingerprint']
          : null;
      // 指纹缺失（旧版本产物）或不一致（项目已变更）都不复用，回退到新鲜初始化。
      if (!siblingFingerprint || siblingFingerprint !== input.quickFingerprint) continue;

      if (!reuse.level1 && siblingLevel1Result) {
        if (
          Array.isArray(siblingLevel1Result['directories']) ||
          Array.isArray(siblingLevel1Result['files'])
        ) {
          reuse.level1 = { sessionId: row.id, result: siblingLevel1Result };
        }
      }

      if (!reuse.projectMemory) {
        const step = init.steps.find(
          (s) => s.key === 'extract-project-memory' && s.status === 'done',
        );
        if (step && isPlainRecord(step.result)) {
          const digest =
            nonEmptyString(init.bindings.projectMemoryDigest) ??
            nonEmptyString(step.result['digest']);
          if (digest) {
            reuse.projectMemory = { sessionId: row.id, result: step.result, digest };
          }
        }
      }

      if (!reuse.architecture) {
        const step = init.steps.find(
          (s) => s.key === 'understand-architecture' && s.status === 'done',
        );
        if (step && isPlainRecord(step.result)) {
          const summary =
            nonEmptyString(init.bindings.architectureSummary) ??
            nonEmptyString(step.result['summary']);
          if (summary) {
            reuse.architecture = { sessionId: row.id, result: step.result, summary };
          }
        }
      }

      if (reuse.level1 && reuse.projectMemory && reuse.architecture) break;
    }

    return reuse.level1 || reuse.projectMemory || reuse.architecture ? reuse : null;
  } catch {
    return null;
  }
}
