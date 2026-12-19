/**
 * 隔离竞赛（COMPARE / CMP-05）。
 *
 * 同一 prompt 让多个模型在各自独立的 git worktree / 独立会话中执行；每个候选
 * 产出自己的文件 diff，由人工选优后合并回主仓库，并支持一键清理未选中的 worktree。
 *
 * 不变量：
 * - 复用 WT-05 `provisionWorktree`（自动创建 worktree + `.worktreeinclude`）与会话流
 *   `runSessionInBackground`，不另起一套执行引擎；
 * - 每个候选独立 worktree / 会话 / AbortController；单候选失败 / 超时不影响其它候选；
 * - 竞赛记录与 diff 保存在进程内（与只读对比的 activeCompareRuns 同风格），重启后
 *   历史记录丢失但 worktree 与分支保留，可由用户手动清理；
 * - 合并前要求主仓库无未提交改动；冲突时 `git merge --abort` 回滚，绝不留下半合并状态。
 */

import { randomUUID } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import { basename, dirname } from 'node:path';
import { logGatewayWarn } from '../infra/gateway-logger.js';
import { sqliteRun } from '../infra/db.js';
import { listSessionMessagesV2 } from '../message/message-v2-adapter.js';
import { runSessionInBackground } from '../routes/stream-runtime.js';
import { SessionWorktreeError } from '../session/session-worktree.js';
import { provisionWorktree, resolveWorktreeRepoRoot } from '../session/session-worktree-create.js';
import { extractLatestChildSessionSummary } from '../task/task-result-extraction.js';
import { defaultGitRunner } from '../workspace/git/executor.js';
import { isGitCommandError, type GitRunner } from '../workspace/git/types.js';
import { validateWorkspacePath } from '../workspace/workspace-paths.js';
import { readWorktreeIncludeConfig } from '../workspace/worktree-include.js';
import { listCompareModelOptions, type CompareModelOption } from './model-compare.js';

export const COMPETITION_MAX_CANDIDATES = 4;
export const COMPETITION_DEFAULT_TIMEOUT_MS = 10 * 60_000;
export const COMPETITION_MAX_TIMEOUT_MS = 60 * 60_000;
export const COMPETITION_DEFAULT_MAX_ACTIVE_PER_USER = 2;
const MAX_RETAINED_COMPETITIONS = 50;
const GIT_COMMAND_TIMEOUT_MS = 30_000;
const DIFF_PATCH_MAX_CHARS = 300_000;
const DIFF_MAX_FILES = 200;

const MAX_ACTIVE_PER_USER = (() => {
  const raw = globalThis.process?.env?.['OPENAWORK_COMPETITION_MAX_ACTIVE_PER_USER'];
  if (!raw) return COMPETITION_DEFAULT_MAX_ACTIVE_PER_USER;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 1 ? Math.min(10, Math.floor(parsed)) : 2;
})();

export function getCompetitionMaxActivePerUser(): number {
  return MAX_ACTIVE_PER_USER;
}

export type CompetitionStatus = 'running' | 'completed' | 'failed' | 'cancelled';
export type CompetitionCandidateStatus =
  'pending' | 'creating_worktree' | 'running' | 'completed' | 'failed' | 'timeout' | 'cancelled';
export type CompetitionPermissionMode = 'ask' | 'auto-edit' | 'yolo';

export interface CompetitionCandidateInput {
  providerId: string;
  modelId: string;
}

export interface CompetitionDiffFile {
  path: string;
  status: string;
  additions: number;
  deletions: number;
  binary: boolean;
}

export interface CompetitionDiffSummary {
  files: CompetitionDiffFile[];
  filesChanged: number;
  filesTruncated: boolean;
  additions: number;
  deletions: number;
  patch: string;
  patchTruncated: boolean;
}

export interface CompetitionCandidateState extends CompetitionCandidateInput {
  id: string;
  modelLabel: string | null;
  providerName: string | null;
  status: CompetitionCandidateStatus;
  sessionId: string | null;
  worktreePath: string | null;
  branch: string | null;
  baseRef: string | null;
  baseCommit: string | null;
  resultText: string | null;
  error: string | null;
  durationMs: number;
  diff: CompetitionDiffSummary | null;
  startedAt: string | null;
  completedAt: string | null;
  worktreeCleanedAt: string | null;
  cleanupError: string | null;
}

export interface CompetitionRecord {
  id: string;
  userId: string;
  repoRoot: string;
  baseRef: string | null;
  prompt: string;
  system: string | null;
  permissionMode: CompetitionPermissionMode;
  timeoutMs: number;
  status: CompetitionStatus;
  error: string | null;
  cancelRequested: boolean;
  chosenCandidateId: string | null;
  mergedAt: string | null;
  mergeCommit: string | null;
  mergeStatus: 'merged' | 'no_changes' | null;
  mergeNote: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  candidates: CompetitionCandidateState[];
}

export type CompetitionErrorCode =
  | 'competition_not_found'
  | 'competition_active_limit'
  | 'competition_running'
  | 'competition_invalid_request'
  | 'competition_candidate_unavailable'
  | 'competition_operation_in_progress'
  | 'competition_candidate_not_found'
  | 'competition_candidate_not_selectable'
  | 'competition_already_chosen'
  | 'competition_workspace_dirty'
  | 'competition_merge_conflict'
  | 'competition_merge_failed'
  | 'invalid_base_ref';

export class CompetitionError extends Error {
  readonly code: CompetitionErrorCode;
  readonly statusCode: number;

  constructor(code: CompetitionErrorCode, statusCode: number, message: string) {
    super(message);
    this.name = 'CompetitionError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface CompetitionCandidateRunInput {
  competitionId: string;
  candidateId: string;
  userId: string;
  sessionId: string;
  prompt: string;
  system: string | null;
  worktreePath: string;
  repoRoot: string;
  branch: string;
  providerId: string;
  modelId: string;
  permissionMode: CompetitionPermissionMode;
  signal: AbortSignal;
}

export interface CompetitionCandidateRunOutput {
  ok?: boolean;
  text?: string | null;
  error?: string | null;
}

export type CompetitionCandidateRunner = (
  input: CompetitionCandidateRunInput,
) => Promise<CompetitionCandidateRunOutput>;

export interface CompetitionDiffCollectInput {
  runner: GitRunner;
  worktreePath: string;
  baseCommit?: string;
  excludePaths?: readonly string[];
}

export interface CompetitionDeps {
  runner?: GitRunner;
  runCandidate?: CompetitionCandidateRunner;
  collectDiff?: (input: CompetitionDiffCollectInput) => Promise<CompetitionDiffSummary>;
  modelOptions?: readonly CompareModelOption[];
  now?: () => number;
  id?: string;
}

export interface StartIsolatedCompetitionInput {
  userId: string;
  repoRoot: string;
  prompt: string;
  system?: string;
  candidates: CompetitionCandidateInput[];
  baseRef?: string;
  timeoutMs?: number;
  permissionMode?: CompetitionPermissionMode;
  deps?: CompetitionDeps;
}

export interface CompetitionCleanupResult {
  competition: CompetitionRecord;
  removedCandidateIds: string[];
  keptCandidateIds: string[];
  errors: Array<{ candidateId: string; error: string }>;
}

interface CompetitionEntry {
  record: CompetitionRecord;
  controller: AbortController;
  baseCommit: string;
  done: Promise<void>;
}

const competitionsById = new Map<string, CompetitionEntry>();

// 同一竞赛 / 同一仓库上的 choose 与 cleanup 可能同时操作主仓库（git merge /
// git worktree remove / branch -D），必须串行化；冲突时以 409 快速失败。
const activeCompetitionOperations = new Map<string, symbol>();

function acquireCompetitionOperation(input: {
  competitionId: string;
  repoRoot: string;
  operation: 'choose' | 'cleanup';
}): () => void {
  const keys = [`competition:${input.competitionId}`, `repo:${input.repoRoot}`];
  if (keys.some((key) => activeCompetitionOperations.has(key))) {
    throw new CompetitionError(
      'competition_operation_in_progress',
      409,
      '该隔离竞赛或仓库正在执行其它操作，请稍后重试。',
    );
  }
  const token = Symbol(input.operation);
  for (const key of keys) activeCompetitionOperations.set(key, token);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    for (const key of keys) {
      if (activeCompetitionOperations.get(key) === token) {
        activeCompetitionOperations.delete(key);
      }
    }
  };
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) return error.message;
  return String(error);
}

function createAbortError(): Error {
  const error = new Error('competition candidate aborted');
  error.name = 'AbortError';
  return error;
}

function isAbortFailure(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

async function awaitWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw createAbortError();
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const onAbort = (): void => {
      rejectPromise(createAbortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolvePromise(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        rejectPromise(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

async function runGit(
  runner: GitRunner,
  argv: readonly string[],
  cwd: string,
  timeoutMs = GIT_COMMAND_TIMEOUT_MS,
): Promise<{ stdout: string; stderr: string }> {
  const result = await runner.run(argv, { cwd, timeoutMs });
  return { stdout: result.stdout, stderr: result.stderr };
}

function cloneDiff(diff: CompetitionDiffSummary | null): CompetitionDiffSummary | null {
  if (!diff) return null;
  return { ...diff, files: diff.files.map((file) => ({ ...file })) };
}

function cloneCandidate(candidate: CompetitionCandidateState): CompetitionCandidateState {
  return { ...candidate, diff: cloneDiff(candidate.diff) };
}

function cloneCompetition(record: CompetitionRecord): CompetitionRecord {
  return { ...record, candidates: record.candidates.map(cloneCandidate) };
}

function touch(record: CompetitionRecord, now: () => number): void {
  record.updatedAt = new Date(now()).toISOString();
}

function pruneCompetitions(): void {
  if (competitionsById.size <= MAX_RETAINED_COMPETITIONS) return;
  const terminal = [...competitionsById.values()]
    .filter((entry) => entry.record.status !== 'running')
    .sort((left, right) => left.record.createdAt.localeCompare(right.record.createdAt));
  while (competitionsById.size > MAX_RETAINED_COMPETITIONS && terminal.length > 0) {
    const oldest = terminal.shift();
    if (oldest) competitionsById.delete(oldest.record.id);
  }
}

function validateCompetitionInput(input: StartIsolatedCompetitionInput): {
  candidates: CompetitionCandidateInput[];
  timeoutMs: number;
  permissionMode: CompetitionPermissionMode;
} {
  const prompt = input.prompt;
  if (!prompt || prompt.trim().length === 0) {
    throw new CompetitionError('competition_invalid_request', 400, '竞赛 prompt 不能为空。');
  }
  const seen = new Set<string>();
  const candidates: CompetitionCandidateInput[] = [];
  for (const candidate of input.candidates) {
    const key = `${candidate.providerId}\u0000${candidate.modelId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push({ providerId: candidate.providerId, modelId: candidate.modelId });
  }
  if (candidates.length === 0) {
    throw new CompetitionError('competition_invalid_request', 400, '至少选择一个模型候选。');
  }
  if (candidates.length > COMPETITION_MAX_CANDIDATES) {
    throw new CompetitionError(
      'competition_invalid_request',
      400,
      `隔离竞赛最多支持 ${COMPETITION_MAX_CANDIDATES} 个候选。`,
    );
  }
  const requestedTimeout = input.timeoutMs;
  const timeoutMs =
    typeof requestedTimeout === 'number' &&
    Number.isFinite(requestedTimeout) &&
    requestedTimeout > 0
      ? Math.min(COMPETITION_MAX_TIMEOUT_MS, Math.max(1000, Math.floor(requestedTimeout)))
      : COMPETITION_DEFAULT_TIMEOUT_MS;
  const permissionMode = input.permissionMode ?? 'yolo';
  if (permissionMode !== 'ask' && permissionMode !== 'auto-edit' && permissionMode !== 'yolo') {
    throw new CompetitionError('competition_invalid_request', 400, 'permissionMode 非法。');
  }
  return { candidates, timeoutMs, permissionMode };
}

async function resolveCompetitionRepoRoot(runner: GitRunner, rawRepoRoot: string): Promise<string> {
  const trimmed = rawRepoRoot.trim();
  if (!trimmed) {
    throw new CompetitionError('competition_invalid_request', 400, 'repoRoot 不能为空。');
  }
  const safePath = validateWorkspacePath(trimmed);
  if (!safePath) {
    throw new CompetitionError(
      'competition_invalid_request',
      403,
      '仓库路径不在网关允许的工作区范围内。',
    );
  }
  try {
    return await resolveWorktreeRepoRoot(runner, safePath);
  } catch (error) {
    if (error instanceof SessionWorktreeError) {
      throw new CompetitionError('competition_invalid_request', error.statusCode, error.message);
    }
    throw error;
  }
}

async function resolveCompetitionBaseRef(
  runner: GitRunner,
  repoRoot: string,
  rawBaseRef: string | undefined,
): Promise<{ baseRef: string; baseCommit: string }> {
  const baseRef = rawBaseRef?.trim() || 'HEAD';
  if (baseRef.startsWith('-')) {
    throw new CompetitionError('invalid_base_ref', 400, 'baseRef 不能以 - 开头。');
  }
  try {
    const result = await runGit(runner, ['rev-parse', '--verify', `${baseRef}^{commit}`], repoRoot);
    const baseCommit = result.stdout.trim();
    if (!baseCommit) {
      throw new CompetitionError('invalid_base_ref', 400, `无法解析 baseRef：${baseRef}`);
    }
    return { baseRef, baseCommit };
  } catch (error) {
    if (error instanceof CompetitionError) throw error;
    throw new CompetitionError(
      'invalid_base_ref',
      400,
      `无法解析 baseRef（${baseRef}）：${errorMessage(error)}`,
    );
  }
}

function createCandidateState(
  id: string,
  input: CompetitionCandidateInput,
  option: CompareModelOption | undefined,
): CompetitionCandidateState {
  return {
    id,
    providerId: input.providerId,
    modelId: input.modelId,
    modelLabel: option?.modelLabel ?? null,
    providerName: option?.providerName ?? null,
    status: 'pending',
    sessionId: null,
    worktreePath: null,
    branch: null,
    baseRef: null,
    baseCommit: null,
    resultText: null,
    error: null,
    durationMs: 0,
    diff: null,
    startedAt: null,
    completedAt: null,
    worktreeCleanedAt: null,
    cleanupError: null,
  };
}

function createCandidateSession(input: {
  record: CompetitionRecord;
  candidate: CompetitionCandidateState;
  worktreePath: string;
  branch: string;
  baseRef: string;
  now: () => number;
}): string {
  const sessionId = randomUUID();
  const modelLabel = input.candidate.modelLabel ?? input.candidate.modelId;
  const metadata: Record<string, unknown> = {
    source: 'compare_competition',
    competitionId: input.record.id,
    candidateId: input.candidate.id,
    providerId: input.candidate.providerId,
    modelId: input.candidate.modelId,
    workingDirectory: input.worktreePath,
    workspace: {
      root: input.worktreePath,
      kind: 'worktree',
      repoRoot: input.record.repoRoot,
      branch: input.branch,
      baseRef: input.baseRef,
      importedAt: new Date(input.now()).toISOString(),
    },
    permissionMode: input.record.permissionMode,
    ...(input.record.permissionMode === 'yolo' ? { yoloMode: true } : {}),
  };
  sqliteRun(
    "INSERT INTO sessions (id, user_id, title, metadata_json, state_status) VALUES (?, ?, ?, ?, 'idle')",
    [sessionId, input.record.userId, `竞赛 · ${modelLabel}`, JSON.stringify(metadata)],
  );
  return sessionId;
}

function readCandidateResultText(sessionId: string, userId: string): string {
  try {
    return extractLatestChildSessionSummary(
      listSessionMessagesV2({
        sessionId,
        userId,
        statuses: ['final'],
        turnLimit: 3,
      }),
    );
  } catch (error) {
    logGatewayWarn('[compare-competition] 读取候选输出失败', {
      sessionId,
      error: errorMessage(error),
    });
    return '';
  }
}

const defaultCompetitionCandidateRunner: CompetitionCandidateRunner = async (input) => {
  const result = await runSessionInBackground({
    requestData: {
      clientRequestId: `competition-${input.competitionId.slice(0, 8)}-${input.candidateId}`,
      message: input.prompt,
      model: input.modelId,
      providerId: input.providerId,
      ...(input.system ? { systemPrompt: input.system } : {}),
    },
    sessionId: input.sessionId,
    signal: input.signal,
    userId: input.userId,
  });
  const text = readCandidateResultText(input.sessionId, input.userId);
  if (
    result.statusCode !== 200 ||
    (result.stopReason !== 'end_turn' && result.stopReason !== 'max_tokens')
  ) {
    return {
      ok: false,
      text,
      error:
        result.errorSummary ??
        `会话未正常结束（statusCode=${result.statusCode}${result.stopReason ? `，stopReason=${result.stopReason}` : ''}）`,
    };
  }
  return { ok: true, text };
};

function buildGitAddArgs(excludePaths: readonly string[]): string[] {
  const args: string[] = ['add', '-A'];
  const safeExcludes = excludePaths.filter((entry) => entry.length > 0);
  if (safeExcludes.length > 0) {
    const excludes: string[] = [];
    for (const entry of safeExcludes) {
      if (/[*?]/.test(entry)) {
        // glob pathspec 只匹配目录本身，不会自动把目录内文件当命中；同时排除其下内容。
        excludes.push(`:(exclude,top,glob)${entry}`);
        excludes.push(`:(exclude,top,glob)${entry}/**`);
      } else {
        excludes.push(`:(exclude,top,literal)${entry}`);
      }
    }
    args.push('--', '.', ...excludes);
  }
  return args;
}

export async function collectWorktreeDiff(
  input: CompetitionDiffCollectInput,
): Promise<CompetitionDiffSummary> {
  const { runner, worktreePath } = input;
  const baseCommit = input.baseCommit ?? 'HEAD';
  await runGit(runner, buildGitAddArgs(input.excludePaths ?? []), worktreePath);
  const [numstat, nameStatus, patchResult] = await Promise.all([
    runGit(runner, ['diff', '--cached', '--numstat', baseCommit], worktreePath),
    runGit(runner, ['diff', '--cached', '--name-status', baseCommit], worktreePath),
    runGit(runner, ['diff', '--cached', '--patch', '--unified=3', baseCommit], worktreePath),
  ]);
  const statusByPath = new Map<string, string>();
  for (const rawLine of nameStatus.stdout.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line) continue;
    const parts = line.split('\t');
    const status = parts[0]?.trim() || 'M';
    const target =
      parts.length >= 3 && (status.startsWith('R') || status.startsWith('C')) ? parts[2] : parts[1];
    if (target) statusByPath.set(target, status.charAt(0));
  }
  const files: CompetitionDiffFile[] = [];
  let totalAdditions = 0;
  let totalDeletions = 0;
  for (const rawLine of numstat.stdout.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const rawAdditions = parts[0] ?? '';
    const rawDeletions = parts[1] ?? '';
    const path = parts.slice(2).join('\t');
    const binary = rawAdditions === '-' || rawDeletions === '-';
    const additions = binary ? 0 : Number.parseInt(rawAdditions, 10) || 0;
    const deletions = binary ? 0 : Number.parseInt(rawDeletions, 10) || 0;
    totalAdditions += additions;
    totalDeletions += deletions;
    files.push({
      path,
      status: statusByPath.get(path) ?? 'M',
      additions,
      deletions,
      binary,
    });
  }
  for (const [path, status] of statusByPath) {
    if (files.some((file) => file.path === path)) continue;
    files.push({ path, status, additions: 0, deletions: 0, binary: false });
  }
  const patch = patchResult.stdout;
  const patchTruncated = patch.length > DIFF_PATCH_MAX_CHARS;
  const filesTruncated = files.length > DIFF_MAX_FILES;
  return {
    files: files.slice(0, DIFF_MAX_FILES),
    filesChanged: files.length,
    filesTruncated,
    additions: totalAdditions,
    deletions: totalDeletions,
    patch: patchTruncated ? `${patch.slice(0, DIFF_PATCH_MAX_CHARS)}\n…（patch 已截断）` : patch,
    patchTruncated,
  };
}

async function runCandidate(input: {
  entry: CompetitionEntry;
  candidate: CompetitionCandidateState;
  record: CompetitionRecord;
  repoRoot: string;
  baseCommit: string;
  excludePaths: readonly string[];
  prompt: string;
  system: string | undefined;
  timeoutMs: number;
  deps: {
    runner: GitRunner;
    runCandidate: CompetitionCandidateRunner;
    collectDiff: (input: CompetitionDiffCollectInput) => Promise<CompetitionDiffSummary>;
    now: () => number;
  };
}): Promise<void> {
  const { entry, candidate, record } = input;
  const { now } = input.deps;
  const startedAtMs = now();
  candidate.startedAt = new Date(startedAtMs).toISOString();
  candidate.status = 'creating_worktree';
  touch(record, now);

  let worktreePath: string | null = null;
  let timedOut = false;
  try {
    if (entry.controller.signal.aborted) {
      candidate.status = 'cancelled';
      candidate.error = '已取消';
      return;
    }
    const provisioned = await provisionWorktree({
      repoRoot: input.repoRoot,
      branchName: `openawork/competition-${record.id.slice(0, 8)}-${candidate.id}`,
      baseRef: input.baseCommit,
      signal: entry.controller.signal,
      runner: input.deps.runner,
    });
    worktreePath = provisioned.path;
    candidate.worktreePath = provisioned.path;
    candidate.branch = provisioned.branch;
    candidate.baseRef = record.baseRef ?? provisioned.baseRef;
    candidate.baseCommit = provisioned.baseCommit;
    touch(record, now);
    if (entry.controller.signal.aborted) {
      candidate.status = 'cancelled';
      candidate.error = '已取消';
      return;
    }

    const sessionId = createCandidateSession({
      record,
      candidate,
      worktreePath: provisioned.path,
      branch: provisioned.branch,
      baseRef: candidate.baseRef ?? provisioned.baseRef,
      now,
    });
    candidate.sessionId = sessionId;
    candidate.status = 'running';
    touch(record, now);

    const controller = new AbortController();
    const onParentAbort = (): void => controller.abort();
    entry.controller.signal.addEventListener('abort', onParentAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, input.timeoutMs);
    timer.unref?.();
    try {
      const promise = Promise.resolve().then(() =>
        input.deps.runCandidate({
          competitionId: record.id,
          candidateId: candidate.id,
          userId: record.userId,
          sessionId,
          prompt: input.prompt,
          system: input.system ?? null,
          worktreePath: provisioned.path,
          repoRoot: input.repoRoot,
          branch: provisioned.branch,
          providerId: candidate.providerId,
          modelId: candidate.modelId,
          permissionMode: record.permissionMode,
          signal: controller.signal,
        }),
      );
      promise.catch(() => undefined);
      const output = await awaitWithAbort(promise, controller.signal);
      candidate.resultText = output.text ?? null;
      if (timedOut) {
        candidate.status = 'timeout';
        candidate.error = `超时（${input.timeoutMs}ms）`;
      } else if (entry.controller.signal.aborted) {
        candidate.status = 'cancelled';
        candidate.error = '已取消';
      } else if (output.ok === false) {
        candidate.status = 'failed';
        candidate.error = output.error ?? '执行失败';
      } else {
        candidate.status = 'completed';
        candidate.error = null;
      }
    } catch (error) {
      candidate.resultText =
        readCandidateResultText(sessionId, record.userId) || candidate.resultText;
      if (timedOut) {
        candidate.status = 'timeout';
        candidate.error = `超时（${input.timeoutMs}ms）`;
      } else if (entry.controller.signal.aborted || isAbortFailure(error)) {
        candidate.status = 'cancelled';
        candidate.error = '已取消';
      } else {
        candidate.status = 'failed';
        candidate.error = errorMessage(error);
      }
    } finally {
      clearTimeout(timer);
      entry.controller.signal.removeEventListener('abort', onParentAbort);
    }
  } catch (error) {
    const cancelled =
      entry.controller.signal.aborted ||
      (error instanceof SessionWorktreeError && error.code === 'worktree_create_cancelled') ||
      isAbortFailure(error);
    if (cancelled) {
      candidate.status = 'cancelled';
      candidate.error = '已取消';
    } else {
      candidate.status = 'failed';
      candidate.error =
        error instanceof SessionWorktreeError || error instanceof Error
          ? error.message
          : String(error);
    }
  } finally {
    if (worktreePath) {
      try {
        candidate.diff = await input.deps.collectDiff({
          runner: input.deps.runner,
          worktreePath,
          ...(candidate.baseCommit ? { baseCommit: candidate.baseCommit } : {}),
          excludePaths: input.excludePaths,
        });
      } catch (error) {
        logGatewayWarn('[compare-competition] 收集候选 diff 失败', {
          competitionId: record.id,
          candidateId: candidate.id,
          error: errorMessage(error),
        });
      }
    }
    candidate.durationMs = Math.max(0, now() - startedAtMs);
    candidate.completedAt = new Date(now()).toISOString();
    touch(record, now);
  }
}

async function runCompetition(
  entry: CompetitionEntry,
  deps: {
    runner: GitRunner;
    runCandidate: CompetitionCandidateRunner;
    collectDiff: (input: CompetitionDiffCollectInput) => Promise<CompetitionDiffSummary>;
    now: () => number;
  },
): Promise<void> {
  const { record } = entry;
  try {
    const includeConfig = await readWorktreeIncludeConfig(record.repoRoot).catch(() => ({
      entries: [],
      sharedDirs: [],
      hasConfig: false,
    }));
    await Promise.all(
      record.candidates.map((candidate) =>
        runCandidate({
          entry,
          candidate,
          record,
          repoRoot: record.repoRoot,
          baseCommit: entry.baseCommit,
          excludePaths: includeConfig.sharedDirs,
          prompt: record.prompt,
          system: record.system ?? undefined,
          timeoutMs: record.timeoutMs,
          deps,
        }),
      ),
    );
    record.completedAt = new Date(deps.now()).toISOString();
    record.updatedAt = record.completedAt;
    if (record.cancelRequested) {
      record.status = 'cancelled';
    } else if (record.candidates.some((candidate) => candidate.status === 'completed')) {
      record.status = 'completed';
    } else {
      record.status = 'failed';
      record.error = '所有候选均未成功完成。';
    }
  } catch (error) {
    record.status = 'failed';
    record.error = errorMessage(error);
    record.completedAt = new Date(deps.now()).toISOString();
    record.updatedAt = record.completedAt;
  }
}

export async function startIsolatedCompetition(
  input: StartIsolatedCompetitionInput,
): Promise<CompetitionRecord> {
  const { candidates, timeoutMs, permissionMode } = validateCompetitionInput(input);
  const deps = input.deps ?? {};
  const runner = deps.runner ?? defaultGitRunner;
  const now = deps.now ?? (() => Date.now());
  const modelOptions = deps.modelOptions ?? (await listCompareModelOptions(input.userId));
  const optionByKey = new Map(
    modelOptions.map((option) => [`${option.providerId}\u0000${option.modelId}`, option]),
  );
  const unavailableCandidates = candidates.filter(
    (candidate) => !optionByKey.has(`${candidate.providerId}\u0000${candidate.modelId}`),
  );
  if (unavailableCandidates.length > 0) {
    const labels = unavailableCandidates
      .map((candidate) => `${candidate.providerId} / ${candidate.modelId}`)
      .join('、');
    throw new CompetitionError(
      'competition_candidate_unavailable',
      400,
      `模型不可用或未配置：${labels}。请选择已启用且可用的模型后重试。`,
    );
  }
  const activeForUser = [...competitionsById.values()].filter(
    (entry) => entry.record.userId === input.userId && entry.record.status === 'running',
  ).length;
  if (activeForUser >= MAX_ACTIVE_PER_USER) {
    throw new CompetitionError(
      'competition_active_limit',
      409,
      `当前已有 ${activeForUser} 个进行中的隔离竞赛，达到上限 ${MAX_ACTIVE_PER_USER}；请等待完成或取消后再启动。`,
    );
  }
  const repoRoot = await resolveCompetitionRepoRoot(runner, input.repoRoot);
  const { baseRef, baseCommit } = await resolveCompetitionBaseRef(runner, repoRoot, input.baseRef);
  const createdAt = new Date(now()).toISOString();
  const record: CompetitionRecord = {
    id: deps.id ?? randomUUID(),
    userId: input.userId,
    repoRoot,
    baseRef,
    prompt: input.prompt,
    system: input.system ?? null,
    permissionMode,
    timeoutMs,
    status: 'running',
    error: null,
    cancelRequested: false,
    chosenCandidateId: null,
    mergedAt: null,
    mergeCommit: null,
    mergeStatus: null,
    mergeNote: null,
    createdAt,
    updatedAt: createdAt,
    completedAt: null,
    candidates: candidates.map((candidate, index) =>
      createCandidateState(
        `cand-${index + 1}`,
        candidate,
        optionByKey.get(`${candidate.providerId}\u0000${candidate.modelId}`),
      ),
    ),
  };
  const controller = new AbortController();
  const entry: CompetitionEntry = {
    record,
    controller,
    baseCommit,
    done: Promise.resolve(),
  };
  entry.done = Promise.resolve().then(() =>
    runCompetition(entry, {
      runner,
      runCandidate: deps.runCandidate ?? defaultCompetitionCandidateRunner,
      collectDiff: deps.collectDiff ?? collectWorktreeDiff,
      now,
    }),
  );
  competitionsById.set(record.id, entry);
  pruneCompetitions();
  return cloneCompetition(record);
}

function getOwnedEntry(userId: string, competitionId: string): CompetitionEntry {
  const entry = competitionsById.get(competitionId);
  if (!entry || entry.record.userId !== userId) {
    throw new CompetitionError('competition_not_found', 404, '隔离竞赛不存在。');
  }
  return entry;
}

export function getIsolatedCompetition(userId: string, competitionId: string): CompetitionRecord {
  return cloneCompetition(getOwnedEntry(userId, competitionId).record);
}

export function listIsolatedCompetitions(userId: string, limit = 20): CompetitionRecord[] {
  const safeLimit = Math.min(50, Math.max(1, limit));
  return [...competitionsById.values()]
    .filter((entry) => entry.record.userId === userId)
    .sort((left, right) => right.record.createdAt.localeCompare(left.record.createdAt))
    .slice(0, safeLimit)
    .map((entry) => cloneCompetition(entry.record));
}

export function cancelIsolatedCompetition(
  userId: string,
  competitionId: string,
): { cancelled: boolean; competition: CompetitionRecord } {
  const entry = getOwnedEntry(userId, competitionId);
  if (entry.record.status !== 'running') {
    return { cancelled: false, competition: cloneCompetition(entry.record) };
  }
  entry.record.cancelRequested = true;
  entry.controller.abort();
  return { cancelled: true, competition: cloneCompetition(entry.record) };
}

async function cleanupSingleCandidate(input: {
  record: CompetitionRecord;
  candidate: CompetitionCandidateState;
  runner: GitRunner;
  now: () => number;
}): Promise<{ removed: boolean; error: string | null }> {
  const { record, candidate, runner, now } = input;
  if (!candidate.worktreePath) {
    return { removed: false, error: null };
  }
  if (candidate.worktreeCleanedAt) {
    return { removed: false, error: null };
  }
  const errors: string[] = [];
  const worktreePath = candidate.worktreePath;
  try {
    await runGit(runner, ['worktree', 'remove', '--force', worktreePath], record.repoRoot);
  } catch (error) {
    const exists = await fsp.lstat(worktreePath).then(
      () => true,
      () => false,
    );
    if (exists) {
      try {
        await fsp.rm(worktreePath, { recursive: true, force: true });
      } catch (removeError) {
        errors.push(`删除 worktree 目录失败：${errorMessage(removeError)}`);
      }
    }
    if (errors.length === 0) {
      logGatewayWarn('[compare-competition] git worktree remove 失败，已回退手动删除', {
        worktreePath,
        error: errorMessage(error),
      });
    }
  }
  try {
    await runGit(runner, ['worktree', 'prune'], record.repoRoot);
  } catch (pruneError) {
    errors.push(`git worktree prune 失败：${errorMessage(pruneError)}`);
  }
  if (candidate.branch) {
    try {
      await runGit(runner, ['branch', '-D', candidate.branch], record.repoRoot);
    } catch (branchError) {
      errors.push(`删除分支失败：${errorMessage(branchError)}`);
    }
  }
  // 只清理自动创建约定的 `.openawork-worktrees` 空父目录（非空时 rmdir 失败，
  // 安全跳过）；不要碰用户显式路径的上级目录。
  const parent = dirname(worktreePath);
  const grandParent = dirname(parent);
  if (basename(grandParent) === '.openawork-worktrees') {
    await fsp.rmdir(parent).catch(() => undefined);
    await fsp.rmdir(grandParent).catch(() => undefined);
  }
  const cleanedAt = new Date(now()).toISOString();
  if (errors.length === 0) {
    candidate.worktreeCleanedAt = cleanedAt;
    candidate.cleanupError = null;
    return { removed: true, error: null };
  }
  candidate.cleanupError = errors.join('；');
  return { removed: false, error: candidate.cleanupError };
}

interface CleanupCompetitionInput {
  userId: string;
  competitionId: string;
  keepCandidateId?: string;
  includeChosen?: boolean;
  runner?: GitRunner;
  now?: () => number;
}

async function performCleanupCompetitionWorktrees(
  input: CleanupCompetitionInput,
  entry: CompetitionEntry,
): Promise<CompetitionCleanupResult> {
  const record = entry.record;
  if (record.status === 'running') {
    throw new CompetitionError(
      'competition_running',
      409,
      '隔离竞赛仍在运行中，请先等待完成或取消后再清理 worktree。',
    );
  }
  if (input.keepCandidateId !== undefined) {
    const kept = record.candidates.find((candidate) => candidate.id === input.keepCandidateId);
    if (!kept) {
      throw new CompetitionError('competition_candidate_not_found', 404, '要保留的候选不存在。');
    }
  }
  const keptCandidateId =
    input.keepCandidateId ??
    (input.includeChosen === true ? undefined : (record.chosenCandidateId ?? undefined));
  const runner = input.runner ?? defaultGitRunner;
  const now = input.now ?? (() => Date.now());
  const removedCandidateIds: string[] = [];
  const keptCandidateIds: string[] = [];
  const errors: Array<{ candidateId: string; error: string }> = [];
  for (const candidate of record.candidates) {
    if (!candidate.worktreePath) continue;
    if (candidate.id === keptCandidateId) {
      keptCandidateIds.push(candidate.id);
      continue;
    }
    const outcome = await cleanupSingleCandidate({ record, candidate, runner, now });
    if (outcome.error) {
      errors.push({ candidateId: candidate.id, error: outcome.error });
    }
    if (outcome.removed) removedCandidateIds.push(candidate.id);
  }
  touch(record, now);
  return {
    competition: cloneCompetition(record),
    removedCandidateIds,
    keptCandidateIds,
    errors,
  };
}

export async function cleanupCompetitionWorktrees(
  input: CleanupCompetitionInput,
): Promise<CompetitionCleanupResult> {
  const entry = getOwnedEntry(input.userId, input.competitionId);
  const release = acquireCompetitionOperation({
    competitionId: input.competitionId,
    repoRoot: entry.record.repoRoot,
    operation: 'cleanup',
  });
  try {
    return await performCleanupCompetitionWorktrees(input, entry);
  } finally {
    release();
  }
}

interface ChooseCompetitionInput {
  userId: string;
  competitionId: string;
  candidateId: string;
  cleanupUnselected?: boolean;
  commitMessage?: string;
  runner?: GitRunner;
  now?: () => number;
}

async function performChooseIsolatedCompetitionCandidate(
  input: ChooseCompetitionInput,
  entry: CompetitionEntry,
): Promise<CompetitionCleanupResult & { merged: boolean }> {
  const record = entry.record;
  if (record.status === 'running') {
    throw new CompetitionError('competition_running', 409, '隔离竞赛仍在运行中，尚不能选优合并。');
  }
  const candidate = record.candidates.find((item) => item.id === input.candidateId);
  if (!candidate) {
    throw new CompetitionError('competition_candidate_not_found', 404, '候选不存在。');
  }
  if (record.chosenCandidateId && record.chosenCandidateId !== candidate.id) {
    throw new CompetitionError(
      'competition_already_chosen',
      409,
      '该竞赛已经选择并合并过其它候选，不能重复合并。',
    );
  }
  if (
    candidate.status !== 'completed' ||
    !candidate.worktreePath ||
    !candidate.branch ||
    candidate.worktreeCleanedAt
  ) {
    throw new CompetitionError(
      'competition_candidate_not_selectable',
      409,
      '只能合并已完成且 worktree 仍然存在的候选。',
    );
  }
  const runner = input.runner ?? defaultGitRunner;
  const now = input.now ?? (() => Date.now());
  const alreadySame = record.chosenCandidateId === candidate.id;
  if (!alreadySame) {
    const status = await runGit(
      runner,
      ['status', '--porcelain=v1', '--untracked-files=no'],
      record.repoRoot,
    );
    if (status.stdout.trim().length > 0) {
      throw new CompetitionError(
        'competition_workspace_dirty',
        409,
        '主仓库存在未提交改动，请先提交或暂存后再合并选优结果。',
      );
    }
    const includeConfig = await readWorktreeIncludeConfig(record.repoRoot).catch(() => ({
      entries: [],
      sharedDirs: [],
      hasConfig: false,
    }));
    await runGit(runner, buildGitAddArgs(includeConfig.sharedDirs), candidate.worktreePath);
    const staged = await runGit(
      runner,
      ['diff', '--cached', '--name-only', 'HEAD'],
      candidate.worktreePath,
    );
    const baseCommit = candidate.baseCommit ?? 'HEAD';
    const committedSinceBase = await runGit(
      runner,
      ['diff', '--name-only', baseCommit, 'HEAD'],
      candidate.worktreePath,
    );
    const hasStagedChanges = staged.stdout.trim().length > 0;
    const hasChanges = hasStagedChanges || committedSinceBase.stdout.trim().length > 0;
    if (hasChanges) {
      if (hasStagedChanges) {
        const message =
          input.commitMessage?.trim() ||
          `openawork competition ${record.id} winner ${candidate.modelLabel ?? candidate.modelId}`;
        try {
          await runGit(
            runner,
            [
              '-c',
              'user.name=OpenAWork Competition',
              '-c',
              'user.email=competition@openawork.local',
              '-c',
              'commit.gpgsign=false',
              'commit',
              '--no-verify',
              '-m',
              message,
            ],
            candidate.worktreePath,
          );
        } catch (error) {
          throw new CompetitionError(
            'competition_merge_failed',
            409,
            `提交候选改动失败：${errorMessage(error)}`,
          );
        }
      }
      try {
        await runGit(
          runner,
          ['merge', '--no-gpg-sign', '--no-edit', candidate.branch],
          record.repoRoot,
        );
      } catch (error) {
        // git merge 的冲突摘要在 stdout（CONFLICT ...），GitCommandError 只保留
        // stderr；在 abort 之前直接查询未合并文件来判定冲突。
        let conflictFiles: string[] = [];
        try {
          const unmerged = await runGit(
            runner,
            ['diff', '--name-only', '--diff-filter=U'],
            record.repoRoot,
          );
          conflictFiles = unmerged.stdout
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter((line) => line.length > 0);
        } catch {
          conflictFiles = [];
        }
        try {
          await runGit(runner, ['merge', '--abort'], record.repoRoot);
        } catch {
          // merge --abort 只在确实进入合并状态时有意义；失败时保留原始错误。
        }
        const detail = isGitCommandError(error)
          ? error.stderr || error.message
          : errorMessage(error);
        const conflict = conflictFiles.length > 0 || /conflict/i.test(detail);
        throw new CompetitionError(
          conflict ? 'competition_merge_conflict' : 'competition_merge_failed',
          409,
          conflict
            ? `合并候选分支发生冲突（${conflictFiles.join(', ') || '存在未合并文件'}），已执行 git merge --abort 回滚主仓库。`
            : `合并候选分支失败：${detail}`,
        );
      }
      record.mergeStatus = 'merged';
      record.mergeCommit = (
        await runGit(runner, ['rev-parse', 'HEAD'], record.repoRoot)
      ).stdout.trim();
      record.mergeNote = `已合并候选 ${candidate.id}（${candidate.modelLabel ?? candidate.modelId}）到主仓库。`;
    } else {
      record.mergeStatus = 'no_changes';
      record.mergeCommit = (
        await runGit(runner, ['rev-parse', 'HEAD'], record.repoRoot)
      ).stdout.trim();
      record.mergeNote = '该候选没有文件改动，未产生新的合并提交。';
    }
    record.chosenCandidateId = candidate.id;
    record.mergedAt = new Date(now()).toISOString();
    touch(record, now);
  }
  if (input.cleanupUnselected === true) {
    const cleanup = await performCleanupCompetitionWorktrees(
      {
        userId: input.userId,
        competitionId: input.competitionId,
        keepCandidateId: candidate.id,
        runner,
        now,
      },
      entry,
    );
    return { ...cleanup, merged: record.mergeStatus !== null };
  }
  return {
    competition: cloneCompetition(record),
    removedCandidateIds: [],
    keptCandidateIds: candidate.worktreePath ? [candidate.id] : [],
    errors: [],
    merged: record.mergeStatus !== null,
  };
}

export async function chooseIsolatedCompetitionCandidate(
  input: ChooseCompetitionInput,
): Promise<CompetitionCleanupResult & { merged: boolean }> {
  const entry = getOwnedEntry(input.userId, input.competitionId);
  const release = acquireCompetitionOperation({
    competitionId: input.competitionId,
    repoRoot: entry.record.repoRoot,
    operation: 'choose',
  });
  try {
    return await performChooseIsolatedCompetitionCandidate(input, entry);
  } finally {
    release();
  }
}

/** 仅供测试：等待某场竞赛的后台编排收敛（不存在 / 已结束立即返回）。 */
export async function __waitForCompetitionForTests(competitionId: string): Promise<void> {
  const entry = competitionsById.get(competitionId);
  if (!entry) return;
  await entry.done;
}

/** 仅供测试：清空竞赛记录并中止仍在运行的任务。 */
export function __resetCompetitionsForTests(): void {
  for (const entry of competitionsById.values()) {
    entry.controller.abort();
  }
  competitionsById.clear();
  activeCompetitionOperations.clear();
}

export function __activeCompetitionCountForTests(): number {
  return [...competitionsById.values()].filter((entry) => entry.record.status === 'running').length;
}
