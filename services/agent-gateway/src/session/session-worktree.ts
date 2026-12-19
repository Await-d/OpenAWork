/**
 * 会话级 worktree 导入 / 清理（WT）。
 *
 * 仅做「导入外部已有 git worktree」这一低风险路线：
 * - 校验目录确实是 linked worktree（或带 oaw standalone 标记的独立克隆），
 *   不是主仓库工作树；
 * - 会话必须 idle 且无 pending 交互 / 活跃运行时线程；
 * - SSH 会话不支持（本地守卫与 git 操作无法作用于远端主机）；
 * - 清理前拒绝脏工作树 / detached HEAD，移除目录但**保留分支**（不 `-D`），
 *   并返回未合并提交提示，绝不静默丢代码；
 * - 不改变默认 `workspace_root` 模型：import 只是把这一个会话绑定到 worktree 根。
 */

import { promises as fsp } from 'node:fs';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { sqliteAll, sqliteGet, sqliteRun } from '../infra/db.js';
import { getAnyInFlightStreamRequestForSession } from '../routes/stream-cancellation.js';
import {
  invalidateWorkspaceFileIndex,
  warmWorkspaceFileIndex,
} from '../workspace/workspace-file-index.js';
import { defaultGitRunner } from '../workspace/git/executor.js';
import { locateGitRepo } from '../workspace/git/repo.js';
import { isGitCommandError, type GitRunner } from '../workspace/git/types.js';
import {
  isPathWithinRoot,
  isSamePath,
  validateWorkspacePath,
} from '../workspace/workspace-paths.js';
import { invalidateUserWorkspaceAllowlist } from '../workspace/user-workspace-allowlist.js';
import { hasPendingSessionInteraction } from './session-runtime-state.js';
import { hasFreshSessionRuntimeThread } from './session-runtime-thread-store.js';
import {
  extractSessionSshConnectionId,
  extractSessionWorkingDirectory,
  parseSessionMetadataJson,
  readSessionWorkspaceBinding,
  type SessionWorkspaceBinding,
} from './session-workspace-metadata.js';

const WORKTREE_HISTORY_LIMIT = 50;
const MAX_WORKTREE_LIST_ENTRIES = 500;
const GIT_COMMAND_TIMEOUT_MS = 15_000;

export type SessionWorktreeErrorCode =
  | 'session_not_found'
  | 'ssh_unsupported'
  | 'session_busy'
  | 'workspace_immutable'
  | 'path_not_absolute'
  | 'path_forbidden'
  | 'path_not_found'
  | 'path_not_directory'
  | 'not_git_repo'
  | 'not_worktree_root'
  | 'not_a_worktree'
  | 'worktree_dirty'
  | 'worktree_detached'
  | 'worktree_in_use'
  | 'not_worktree_session'
  | 'worktree_remove_failed'
  | 'worktree_create_conflict'
  | 'worktree_create_not_found'
  | 'worktree_create_cancelled'
  | 'worktree_create_failed'
  | 'worktree_create_in_progress'
  | 'invalid_branch_name'
  | 'invalid_base_ref'
  | 'branch_exists'
  | 'target_path_exists'
  | 'copy_uncommitted_requires_head'
  | 'copy_uncommitted_too_large'
  | 'copy_uncommitted_failed';

export class SessionWorktreeError extends Error {
  readonly code: SessionWorktreeErrorCode;
  readonly statusCode: number;

  constructor(code: SessionWorktreeErrorCode, statusCode: number, message: string) {
    super(message);
    this.name = 'SessionWorktreeError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface WorktreeInspection {
  root: string;
  repoRoot: string;
  branch: string | null;
  head: string | null;
  detached: boolean;
  dirty: boolean;
  dirtyCount: number;
  standalone: boolean;
}

export interface WorktreeListEntry {
  path: string;
  head: string | null;
  branch: string | null;
  detached: boolean;
  bare: boolean;
  locked: boolean;
  prunable: boolean;
  isMain: boolean;
  boundSessionIds: string[];
}

export interface WorktreeListResult {
  repoRoot: string;
  worktrees: WorktreeListEntry[];
  truncated: boolean;
}

export interface SessionWorktreeImportResult {
  workspace: SessionWorkspaceBinding;
  workingDirectory: string;
  inspection: WorktreeInspection;
  warped: boolean;
}

export interface SessionWorktreeCleanupResult {
  removedPath: string;
  preservedBranch: string;
  branchMerged: boolean;
  unmergedCommitCount: number;
}

export interface SessionRow {
  id: string;
  user_id: string;
  metadata_json: string | null;
  state_status: string | null;
}

interface SessionMetadataRow {
  id: string;
  metadata_json: string | null;
}

async function runGit(
  runner: GitRunner,
  argv: readonly string[],
  cwd: string,
): Promise<{ stdout: string; stderr: string }> {
  const result = await runner.run(argv, { cwd, timeoutMs: GIT_COMMAND_TIMEOUT_MS });
  return { stdout: result.stdout, stderr: result.stderr };
}

export async function resolveWorkspaceInputPath(rawPath: string): Promise<string> {
  const trimmed = rawPath.trim();
  if (!trimmed || !isAbsolute(trimmed)) {
    throw new SessionWorktreeError('path_not_absolute', 400, 'worktree 路径必须是绝对路径。');
  }
  const safePath = validateWorkspacePath(trimmed);
  if (!safePath) {
    throw new SessionWorktreeError(
      'path_forbidden',
      403,
      '目标路径不在网关允许的工作区范围内（WORKSPACE_ROOT(S)）。',
    );
  }
  let canonicalPath: string;
  try {
    canonicalPath = await fsp.realpath(safePath);
  } catch {
    throw new SessionWorktreeError('path_not_found', 404, `worktree 目录不存在：${trimmed}`);
  }
  const safeCanonical = validateWorkspacePath(canonicalPath);
  if (!safeCanonical) {
    throw new SessionWorktreeError(
      'path_forbidden',
      403,
      '目标路径经符号链接解析后落在网关允许的工作区范围之外。',
    );
  }
  const stats = await fsp.stat(canonicalPath);
  if (!stats.isDirectory()) {
    throw new SessionWorktreeError('path_not_directory', 400, `worktree 路径不是目录：${trimmed}`);
  }
  const parsedRoot = resolve(canonicalPath);
  if (dirname(parsedRoot) === parsedRoot) {
    throw new SessionWorktreeError('path_forbidden', 403, '不能绑定文件系统根目录作为 worktree。');
  }
  return parsedRoot;
}

async function readStandaloneSourceMarker(gitDir: string): Promise<string | null> {
  for (const marker of ['grok-worktree-source', 'openawork-worktree-source']) {
    try {
      const content = await fsp.readFile(resolve(gitDir, marker), 'utf8');
      const trimmed = content.trim();
      if (trimmed.length > 0 && isAbsolute(trimmed)) {
        return trimmed;
      }
    } catch {
      // marker 不存在是常态，继续试下一个。
    }
  }
  return null;
}

/**
 * 校验并读取一个本地 git worktree 的元信息。
 *
 * 主仓库工作树（gitDir === commonDir 且没有 standalone 标记）会被拒绝：绑定主仓库
 * 请直接按普通目录处理，不应伪装成隔离 worktree。
 */
export async function inspectWorktree(
  rawPath: string,
  runner: GitRunner = defaultGitRunner,
): Promise<WorktreeInspection> {
  const root = await resolveWorkspaceInputPath(rawPath);

  let location: Awaited<ReturnType<typeof locateGitRepo>>;
  try {
    location = await locateGitRepo(runner, root);
    const realWorkTree = await fsp.realpath(location.workTree);
    if (!isSamePath(realWorkTree, root)) {
      throw new SessionWorktreeError(
        'not_worktree_root',
        400,
        `worktree 路径必须是工作树根目录，而不是其子目录：${root}（根：${realWorkTree}）`,
      );
    }
  } catch (error) {
    if (error instanceof SessionWorktreeError) throw error;
    if (isGitCommandError(error)) {
      throw new SessionWorktreeError(
        'not_git_repo',
        400,
        `目录不是有效的 Git 仓库 / worktree：${root}`,
      );
    }
    throw error;
  }

  let commonDirOutput: string;
  try {
    commonDirOutput = (
      await runGit(runner, ['rev-parse', '--path-format=absolute', '--git-common-dir'], root)
    ).stdout.trim();
  } catch (error) {
    throw new SessionWorktreeError(
      'not_a_worktree',
      400,
      `读取 git 公共目录失败：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const commonDir = isAbsolute(commonDirOutput)
    ? resolve(commonDirOutput)
    : resolve(root, commonDirOutput);
  const linked = !isSamePath(location.gitDir, commonDir);
  const standaloneMarker = linked ? null : await readStandaloneSourceMarker(location.gitDir);
  if (!linked && !standaloneMarker) {
    throw new SessionWorktreeError(
      'not_a_worktree',
      400,
      '该目录是主仓库工作树而不是 linked worktree；直接绑定主仓库目录请使用普通工作区。',
    );
  }

  const repoRoot = linked
    ? basename(commonDir) === '.git'
      ? dirname(commonDir)
      : commonDir
    : (standaloneMarker as string);

  const headResult = await runGit(runner, ['rev-parse', 'HEAD'], root).catch(() => null);
  const head = headResult?.stdout.trim() || null;
  const branchResult = await runGit(runner, ['rev-parse', '--abbrev-ref', 'HEAD'], root).catch(
    () => null,
  );
  const branchRaw = branchResult?.stdout.trim() ?? '';
  const branch = branchRaw && branchRaw !== 'HEAD' ? branchRaw : null;

  let dirtyCount = 0;
  try {
    const status = await runGit(
      runner,
      ['status', '--porcelain=v1', '--untracked-files=normal'],
      root,
    );
    dirtyCount = status.stdout.split(/\r?\n/).filter((line) => line.trim().length > 0).length;
  } catch {
    // 状态读取失败不应当把可绑定 worktree 判成非法；清理前会再次严格检查。
    dirtyCount = 0;
  }

  return {
    root,
    repoRoot,
    branch,
    head,
    detached: branch === null,
    dirty: dirtyCount > 0,
    dirtyCount,
    standalone: !linked,
  };
}

export function loadOwnedSession(sessionId: string, userId: string): SessionRow {
  const session = sqliteGet<SessionRow>(
    'SELECT id, user_id, metadata_json, state_status FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
    [sessionId, userId],
  );
  if (!session) {
    throw new SessionWorktreeError('session_not_found', 404, '目标会话不存在。');
  }
  return session;
}

export function assertSessionReadyForWorkspaceChange(session: SessionRow): void {
  const metadata = parseSessionMetadataJson(session.metadata_json ?? '');
  if (extractSessionSshConnectionId(metadata) !== null) {
    throw new SessionWorktreeError(
      'ssh_unsupported',
      409,
      'SSH 远程会话暂不支持 worktree（远端 git 状态与本地不同）。',
    );
  }
  if (
    session.state_status !== 'idle' ||
    getAnyInFlightStreamRequestForSession({ sessionId: session.id, userId: session.user_id }) ||
    hasFreshSessionRuntimeThread({ sessionId: session.id, userId: session.user_id }) ||
    hasPendingSessionInteraction(session.id)
  ) {
    throw new SessionWorktreeError(
      'session_busy',
      409,
      '会话正在运行或等待审批 / 回答，请先停止或处理完待办后再切换工作区。',
    );
  }
}

function appendWarpHistory(
  metadata: Record<string, unknown>,
  from: string | null,
  to: string | null,
): void {
  if (from === null && to === null) return;
  const existing = metadata['workspaceWarpHistory'];
  const history = Array.isArray(existing) ? [...existing] : [];
  history.push({
    from,
    to,
    at: new Date().toISOString(),
  });
  metadata['workspaceWarpHistory'] = history.slice(-WORKTREE_HISTORY_LIMIT);
}

function applyCleanupToIndex(oldRoot: string | null, newRoot: string): void {
  if (oldRoot && !isSamePath(oldRoot, newRoot)) {
    invalidateWorkspaceFileIndex(oldRoot);
  }
  warmWorkspaceFileIndex({ rootPath: newRoot });
}

/**
 * 把已有 worktree 绑定到会话（导入 API 的核心逻辑）。
 */
export async function importSessionWorktree(input: {
  sessionId: string;
  userId: string;
  path: string;
  force?: boolean;
  baseRef?: string;
  runner?: GitRunner;
}): Promise<SessionWorktreeImportResult> {
  const session = loadOwnedSession(input.sessionId, input.userId);
  assertSessionReadyForWorkspaceChange(session);
  const inspection = await inspectWorktree(input.path, input.runner ?? defaultGitRunner);

  const metadata = parseSessionMetadataJson(session.metadata_json ?? '');
  const currentWorkingDirectory = extractSessionWorkingDirectory(metadata);
  const pathChanged =
    currentWorkingDirectory !== null && !isSamePath(currentWorkingDirectory, inspection.root);
  if (pathChanged && input.force !== true) {
    throw new SessionWorktreeError(
      'workspace_immutable',
      409,
      '当前会话已绑定工作区，切换到 worktree 需要显式 force。',
    );
  }

  const previousBinding = readSessionWorkspaceBinding(metadata);
  const alreadyBound =
    currentWorkingDirectory !== null &&
    isSamePath(currentWorkingDirectory, inspection.root) &&
    previousBinding?.kind === 'worktree' &&
    previousBinding.repoRoot !== undefined &&
    isSamePath(previousBinding.repoRoot, inspection.repoRoot) &&
    (previousBinding.branch ?? null) === inspection.branch;
  if (alreadyBound && input.baseRef === undefined) {
    return {
      workspace: previousBinding,
      workingDirectory: previousBinding.root,
      inspection,
      warped: false,
    };
  }

  const binding: SessionWorkspaceBinding = {
    root: inspection.root,
    kind: 'worktree',
    repoRoot: inspection.repoRoot,
    ...(inspection.branch ? { branch: inspection.branch } : {}),
    ...(input.baseRef ? { baseRef: input.baseRef } : {}),
    importedAt: new Date().toISOString(),
  };
  if (currentWorkingDirectory !== null && !isSamePath(currentWorkingDirectory, inspection.root)) {
    appendWarpHistory(metadata, currentWorkingDirectory, inspection.root);
  }
  metadata['workingDirectory'] = inspection.root;
  metadata['workspace'] = binding;

  sqliteRun(
    "UPDATE sessions SET metadata_json = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?",
    [JSON.stringify(metadata), input.sessionId, input.userId],
  );
  invalidateUserWorkspaceAllowlist(input.userId);
  applyCleanupToIndex(currentWorkingDirectory, inspection.root);

  return {
    workspace: binding,
    workingDirectory: inspection.root,
    inspection,
    warped:
      currentWorkingDirectory !== null && !isSamePath(currentWorkingDirectory, inspection.root),
  };
}

function listUserBoundSessions(userId: string): SessionMetadataRow[] {
  return sqliteAll<SessionMetadataRow>(
    'SELECT id, metadata_json FROM sessions WHERE user_id = ? ORDER BY updated_at DESC',
    [userId],
  );
}

/**
 * 跨用户列出全部会话绑定（清理与 GC 共用口径）。
 *
 * worktree 是磁盘上的共享资产：另一个用户的会话绑定了同一路径时，移除会让对方的
 * 工作区指向已删除目录，因此清理前必须扫描所有会话，不能只看当前用户。
 */
function listAllBoundSessions(): SessionMetadataRow[] {
  return sqliteAll<SessionMetadataRow>(
    'SELECT id, metadata_json FROM sessions ORDER BY updated_at DESC',
  );
}

function findBoundSessionIds(rows: SessionMetadataRow[], worktreePath: string): string[] {
  const ids: string[] = [];
  for (const row of rows) {
    const metadata = parseSessionMetadataJson(row.metadata_json ?? '');
    const binding = readSessionWorkspaceBinding(metadata);
    if (binding?.kind === 'worktree' && isSamePath(binding.root, worktreePath)) {
      ids.push(row.id);
    }
  }
  return ids;
}

interface ParsedPorcelainEntry {
  path: string;
  head: string | null;
  branch: string | null;
  detached: boolean;
  bare: boolean;
  locked: boolean;
  prunable: boolean;
}

function parseWorktreePorcelain(output: string): ParsedPorcelainEntry[] {
  const entries: ParsedPorcelainEntry[] = [];
  let current: ParsedPorcelainEntry | null = null;
  const flush = (): void => {
    if (current) entries.push(current);
    current = null;
  };
  for (const rawLine of output.split(/\r?\n/)) {
    if (rawLine.trim().length === 0) {
      flush();
      continue;
    }
    if (rawLine.startsWith('worktree ')) {
      flush();
      current = {
        path: rawLine.slice('worktree '.length).trim(),
        head: null,
        branch: null,
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
      };
      continue;
    }
    if (!current) continue;
    if (rawLine.startsWith('HEAD ')) {
      current.head = rawLine.slice('HEAD '.length).trim() || null;
    } else if (rawLine.startsWith('branch refs/heads/')) {
      current.branch = rawLine.slice('branch refs/heads/'.length).trim() || null;
    } else if (rawLine === 'detached') {
      current.detached = true;
    } else if (rawLine === 'bare') {
      current.bare = true;
    } else if (rawLine === 'locked' || rawLine.startsWith('locked ')) {
      current.locked = true;
    } else if (rawLine === 'prunable' || rawLine.startsWith('prunable ')) {
      current.prunable = true;
    }
  }
  flush();
  return entries;
}

/**
 * 列出某个仓库（或仓库内任意 worktree）的全部 worktree，并标出当前用户已绑定的会话。
 */
export async function listWorkspaceWorktrees(input: {
  userId: string;
  repoRoot: string;
  runner?: GitRunner;
}): Promise<WorktreeListResult> {
  const runner = input.runner ?? defaultGitRunner;
  const inputRoot = await resolveWorkspaceInputPath(input.repoRoot);
  try {
    await locateGitRepo(runner, inputRoot);
  } catch {
    throw new SessionWorktreeError('not_git_repo', 400, `目录不是有效的 Git 仓库：${inputRoot}`);
  }
  const commonDirOutput = (
    await runGit(runner, ['rev-parse', '--path-format=absolute', '--git-common-dir'], inputRoot)
  ).stdout.trim();
  const commonDir = isAbsolute(commonDirOutput)
    ? resolve(commonDirOutput)
    : resolve(inputRoot, commonDirOutput);
  const repoRoot = basename(commonDir) === '.git' ? dirname(commonDir) : commonDir;
  const output = (await runGit(runner, ['worktree', 'list', '--porcelain'], repoRoot)).stdout;
  const parsed = parseWorktreePorcelain(output);
  const rows = listUserBoundSessions(input.userId);
  const truncated = parsed.length > MAX_WORKTREE_LIST_ENTRIES;
  const worktrees = parsed.slice(0, MAX_WORKTREE_LIST_ENTRIES).map((entry, index) => ({
    path: entry.path,
    head: entry.head,
    branch: entry.branch,
    detached: entry.detached,
    bare: entry.bare,
    locked: entry.locked,
    prunable: entry.prunable,
    isMain: index === 0,
    boundSessionIds: findBoundSessionIds(rows, entry.path),
  }));
  return { repoRoot, worktrees, truncated };
}

async function countUnmergedCommits(input: {
  runner: GitRunner;
  worktreeRoot: string;
  repoRoot: string;
}): Promise<{ count: number; merged: boolean }> {
  // 与主仓库当前 HEAD 比较；主仓库 detached 时以 HEAD 为基线。
  const mainBranchResult = await runGit(
    input.runner,
    ['rev-parse', '--abbrev-ref', 'HEAD'],
    input.repoRoot,
  ).catch(() => null);
  const mainRaw = mainBranchResult?.stdout.trim() ?? '';
  const baseRef = mainRaw && mainRaw !== 'HEAD' ? mainRaw : 'HEAD';
  try {
    const result = await runGit(
      input.runner,
      ['rev-list', '--count', `${baseRef}..HEAD`],
      input.worktreeRoot,
    );
    const count = Number.parseInt(result.stdout.trim(), 10);
    const safeCount = Number.isFinite(count) && count >= 0 ? count : 0;
    return { count: safeCount, merged: safeCount === 0 };
  } catch {
    // standalone 克隆与源仓库对象库可能不共享；无法判定时保守标成未合并。
    return { count: 0, merged: false };
  }
}

/**
 * 清理一个外部 worktree：拒绝脏树 / detached HEAD，移除目录但保留分支。
 */
export async function removeWorktree(input: {
  userId: string;
  worktreePath: string;
  boundSessionId?: string;
  runner?: GitRunner;
}): Promise<SessionWorktreeCleanupResult> {
  const runner = input.runner ?? defaultGitRunner;
  const inspection = await inspectWorktree(input.worktreePath, runner);
  if (inspection.dirty) {
    throw new SessionWorktreeError(
      'worktree_dirty',
      409,
      `worktree 有 ${inspection.dirtyCount} 项未提交改动，已拒绝清理（未丢失任何代码）。请先提交、暂存或手动清理后再重试。`,
    );
  }
  if (inspection.detached || !inspection.branch) {
    throw new SessionWorktreeError(
      'worktree_detached',
      409,
      'worktree 当前处于 detached HEAD，没有可保留的分支；请先切到或创建分支后再清理。',
    );
  }

  const rows = listAllBoundSessions();
  const boundIds = findBoundSessionIds(rows, inspection.root);
  const otherBound = boundIds.filter((id) => id !== input.boundSessionId);
  if (otherBound.length > 0) {
    throw new SessionWorktreeError(
      'worktree_in_use',
      409,
      `该 worktree 还绑定着 ${otherBound.length} 个其它会话，请先切换或清理这些会话后再移除。`,
    );
  }
  if (input.boundSessionId) {
    const session = loadOwnedSession(input.boundSessionId, input.userId);
    assertSessionReadyForWorkspaceChange(session);
  }

  const unmerged = await countUnmergedCommits({
    runner,
    worktreeRoot: inspection.root,
    repoRoot: inspection.repoRoot,
  });
  try {
    await runGit(runner, ['worktree', 'remove', inspection.root], inspection.repoRoot);
  } catch (error) {
    throw new SessionWorktreeError(
      'worktree_remove_failed',
      409,
      `git worktree remove 失败：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return {
    removedPath: inspection.root,
    preservedBranch: inspection.branch,
    branchMerged: unmerged.merged,
    unmergedCommitCount: unmerged.count,
  };
}

/**
 * 清理当前会话绑定的 worktree，并解除会话工作区绑定。
 */
export async function cleanupSessionWorktree(input: {
  sessionId: string;
  userId: string;
  runner?: GitRunner;
}): Promise<SessionWorktreeCleanupResult> {
  const session = loadOwnedSession(input.sessionId, input.userId);
  assertSessionReadyForWorkspaceChange(session);
  const metadata = parseSessionMetadataJson(session.metadata_json ?? '');
  const binding = readSessionWorkspaceBinding(metadata);
  if (!binding || binding.kind !== 'worktree') {
    throw new SessionWorktreeError(
      'not_worktree_session',
      400,
      '当前会话没有绑定 worktree，无需执行 worktree 清理。',
    );
  }
  const result = await removeWorktree({
    userId: input.userId,
    worktreePath: binding.root,
    boundSessionId: input.sessionId,
    ...(input.runner ? { runner: input.runner } : {}),
  });

  const currentWorkingDirectory = extractSessionWorkingDirectory(metadata);
  delete metadata['workspace'];
  delete metadata['workingDirectory'];
  appendWarpHistory(metadata, currentWorkingDirectory ?? binding.root, null);
  sqliteRun(
    "UPDATE sessions SET metadata_json = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?",
    [JSON.stringify(metadata), input.sessionId, input.userId],
  );
  invalidateUserWorkspaceAllowlist(input.userId);
  invalidateWorkspaceFileIndex(binding.root);
  return result;
}

/** 用户是否拥有与该仓库 / worktree 相关的会话（用于列表接口的归属校验）。 */
export function userHasRepositoryAccess(userId: string, repoRoot: string): boolean {
  const rows = listUserBoundSessions(userId);
  for (const row of rows) {
    const metadata = parseSessionMetadataJson(row.metadata_json ?? '');
    const workingDirectory = extractSessionWorkingDirectory(metadata);
    if (workingDirectory && isPathWithinRoot(workingDirectory, repoRoot)) return true;
    const binding = readSessionWorkspaceBinding(metadata);
    if (
      binding &&
      (isSamePath(binding.root, repoRoot) ||
        (binding.repoRoot !== undefined && isSamePath(binding.repoRoot, repoRoot)) ||
        isPathWithinRoot(repoRoot, binding.root) ||
        isPathWithinRoot(binding.root, repoRoot))
    ) {
      return true;
    }
  }
  return false;
}
