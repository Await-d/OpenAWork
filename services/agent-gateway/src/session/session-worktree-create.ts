/**
 * 会话级 worktree 自动创建（WT-05）。
 *
 * 用户显式开启「隔离工作区」时，网关执行 `git worktree add` + 分支命名 +
 * `.worktreeinclude` 物化 + 会话绑定；整个过程是后台任务，提供进度、取消与
 * 失败回滚（目录与本次新建的分支均清理干净，绝不留下半成品）。
 *
 * 四条硬约束：
 * - 只影响显式调用者；默认会话仍是普通目录；
 * - 目标路径必须落在网关允许的工作区范围内、不在源仓库内部、且原本不存在；
 * - 分支名经 `git check-ref-format --branch` 校验，已存在的分支拒绝（绝不覆盖）；
 * - 失败 / 取消时只回滚本次创建产生的目录与分支（回滚前确认分支原本不存在）。
 */

import { randomUUID } from 'node:crypto';
import { constants as fsConstants, promises as fsp } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { sqliteGet, sqliteRun } from '../infra/db.js';
import { defaultGitRunner } from '../workspace/git/executor.js';
import { locateGitRepo } from '../workspace/git/repo.js';
import { isGitCommandError, type GitRunner } from '../workspace/git/types.js';
import { invalidateUserWorkspaceAllowlist } from '../workspace/user-workspace-allowlist.js';
import {
  invalidateWorkspaceFileIndex,
  warmWorkspaceFileIndex,
} from '../workspace/workspace-file-index.js';
import {
  isPathWithinRoot,
  isSamePath,
  validateWorkspacePath,
} from '../workspace/workspace-paths.js';
import {
  materializeWorktreeIncludes,
  type WorktreeIncludeMaterializeResult,
} from '../workspace/worktree-include.js';
import {
  assertSessionReadyForWorkspaceChange,
  importSessionWorktree,
  loadOwnedSession,
  resolveWorkspaceInputPath,
  SessionWorktreeError,
  type SessionWorktreeErrorCode,
} from './session-worktree.js';
import {
  extractSessionWorkingDirectory,
  parseSessionMetadataJson,
  readSessionWorkspaceBinding,
  type SessionWorkspaceBinding,
} from './session-workspace-metadata.js';

const WORKTREE_CREATE_GIT_TIMEOUT_MS = 30_000;
const MAX_RETAINED_JOBS = 100;
const MAX_JOB_STEPS = 30;
const MAX_UNCOMMITTED_PATCH_BYTES = 32 * 1024 * 1024;
const MAX_UNCOMMITTED_UNTRACKED_FILES = 1000;
const MAX_UNCOMMITTED_UNTRACKED_BYTES = 100 * 1024 * 1024;

export interface WorktreeProvisionRollback {
  attempted: boolean;
  removedWorktree: boolean;
  deletedBranch: boolean;
  errors: string[];
}

export class WorktreeProvisionError extends SessionWorktreeError {
  readonly rollback: WorktreeProvisionRollback | null;

  constructor(
    code: SessionWorktreeErrorCode,
    statusCode: number,
    message: string,
    rollback: WorktreeProvisionRollback | null,
  ) {
    super(code, statusCode, message);
    this.name = 'WorktreeProvisionError';
    this.rollback = rollback;
  }
}

interface ProvisionRollbackState {
  repoRoot: string;
  path: string;
  branch: string;
  baseCommit: string;
  attemptedWorktreeAdd: boolean;
  createdDirs: string[];
}

export interface WorktreeUncommittedCopyResult {
  trackedPatchApplied: boolean;
  untrackedFilesCopied: number;
  untrackedBytesCopied: number;
  skipped: string[];
}

export interface ProvisionedWorktree {
  repoRoot: string;
  path: string;
  branch: string;
  baseRef: string;
  baseCommit: string;
  include: WorktreeIncludeMaterializeResult;
  uncommittedCopy: WorktreeUncommittedCopyResult | null;
  rollbackState: ProvisionRollbackState;
}

export type WorktreeProvisionStep = 'validating' | 'creating' | 'copying' | 'including';

export interface ProvisionWorktreeInput {
  repoRoot: string;
  targetPath?: string;
  branchName?: string;
  baseRef?: string;
  /**
   * 对齐 `oaw worktree create`（无 `--ref`）：把源仓库工作树的未提交改动
   * （已跟踪文件的 staged/unstaged 改动 + 非 ignored 的未跟踪文件）复制到新 worktree。
   * 只允许与源仓库当前 HEAD 一起使用；显式指定其它 baseRef 时拒绝。
   */
  copyUncommitted?: boolean;
  signal?: AbortSignal;
  runner?: GitRunner;
  materializeIncludes?: (input: {
    repoRoot: string;
    worktreeRoot: string;
    signal?: AbortSignal;
  }) => Promise<WorktreeIncludeMaterializeResult>;
  onStep?: (step: WorktreeProvisionStep, progress: number, message: string) => void;
}

async function runGit(
  runner: GitRunner,
  argv: readonly string[],
  cwd: string,
  timeoutMs = WORKTREE_CREATE_GIT_TIMEOUT_MS,
): Promise<{ stdout: string; stderr: string }> {
  const result = await runner.run(argv, { cwd, timeoutMs });
  return { stdout: result.stdout, stderr: result.stderr };
}

function createAbortError(): Error {
  const error = new Error('worktree 自动创建已取消。');
  error.name = 'AbortError';
  return error;
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof Error && error.name === 'AbortError') ||
    (error instanceof SessionWorktreeError && error.code === 'worktree_create_cancelled')
  );
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw createAbortError();
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) return error.message;
  return String(error);
}

async function pathExists(path: string): Promise<boolean> {
  return fsp.lstat(path).then(
    () => true,
    () => false,
  );
}

function sanitizePathSegment(raw: string): string {
  const cleaned = raw
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return cleaned.length > 0 ? cleaned : 'worktree';
}

/**
 * 解析仓库根：允许传入仓库内任意目录，统一收敛到 main worktree 根 /
 * common dir（裸仓库时）。
 */
export async function resolveWorktreeRepoRoot(
  runner: GitRunner,
  rawRepoRoot: string,
): Promise<string> {
  const inputRoot = await resolveWorkspaceInputPath(rawRepoRoot);
  try {
    await locateGitRepo(runner, inputRoot);
  } catch (error) {
    if (isGitCommandError(error)) {
      throw new SessionWorktreeError('not_git_repo', 400, `目录不是有效的 Git 仓库：${inputRoot}`);
    }
    throw error;
  }
  let commonDirOutput: string;
  try {
    commonDirOutput = (
      await runGit(runner, ['rev-parse', '--path-format=absolute', '--git-common-dir'], inputRoot)
    ).stdout.trim();
  } catch (error) {
    throw new SessionWorktreeError(
      'not_git_repo',
      400,
      `读取 git 公共目录失败：${errorMessage(error)}`,
    );
  }
  const commonDir = isAbsolute(commonDirOutput)
    ? resolve(commonDirOutput)
    : resolve(inputRoot, commonDirOutput);
  const repoRoot = basename(commonDir) === '.git' ? dirname(commonDir) : commonDir;
  return fsp.realpath(repoRoot).catch(() => repoRoot);
}

async function resolveBaseCommit(
  runner: GitRunner,
  repoRoot: string,
  baseRefInput: string | undefined,
): Promise<{ baseRef: string; baseCommit: string }> {
  const baseRef = baseRefInput?.trim() || 'HEAD';
  if (baseRef.startsWith('-')) {
    throw new SessionWorktreeError('invalid_base_ref', 400, 'baseRef 不能以 - 开头。');
  }
  try {
    const result = await runGit(runner, ['rev-parse', '--verify', `${baseRef}^{commit}`], repoRoot);
    const commit = result.stdout.trim();
    if (!commit) {
      throw new SessionWorktreeError('invalid_base_ref', 400, `无法解析 baseRef：${baseRef}`);
    }
    return { baseRef, baseCommit: commit };
  } catch (error) {
    if (error instanceof SessionWorktreeError) throw error;
    throw new SessionWorktreeError(
      'invalid_base_ref',
      400,
      `无法解析 baseRef（${baseRef}）：${errorMessage(error)}`,
    );
  }
}

function defaultBranchName(): string {
  return `openawork/worktree-${randomUUID().slice(0, 8)}`;
}

async function resolveBranchName(
  runner: GitRunner,
  repoRoot: string,
  requested: string | undefined,
): Promise<string> {
  const branch = requested?.trim() || defaultBranchName();
  if (branch.startsWith('-')) {
    throw new SessionWorktreeError('invalid_branch_name', 400, '分支名不能以 - 开头。');
  }
  try {
    await runGit(runner, ['check-ref-format', '--branch', branch], repoRoot);
  } catch (error) {
    throw new SessionWorktreeError(
      'invalid_branch_name',
      400,
      `分支名不合法（${branch}）：${errorMessage(error)}`,
    );
  }
  const listed = await runGit(runner, ['branch', '--list', branch], repoRoot);
  if (listed.stdout.trim().length > 0) {
    throw new SessionWorktreeError('branch_exists', 409, `分支已存在：${branch}`);
  }
  return branch;
}

async function ensureParentDirectory(targetDir: string): Promise<string[]> {
  const missing: string[] = [];
  let cursor = resolve(targetDir);
  while (!(await pathExists(cursor))) {
    missing.push(cursor);
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  missing.reverse();
  if (missing.length > 0) {
    await fsp.mkdir(targetDir, { recursive: true });
  }
  return missing;
}

/**
 * 解析一个尚不存在的目标路径的真实位置：沿父目录向上找到最近的存在目录，
 * 对该目录做 `realpath` 后拼回剩余段。用于阻止「白名单内符号链接指向白名单外」
 * 的目标路径绕过 `validateWorkspacePath` 的纯字面校验。
 */
async function canonicalizeTargetPath(path: string): Promise<string> {
  let cursor = resolve(path);
  const tail: string[] = [];
  while (true) {
    try {
      const real = await fsp.realpath(cursor);
      const stats = await fsp.stat(real);
      if (tail.length > 0 && !stats.isDirectory()) {
        throw new SessionWorktreeError(
          'path_not_directory',
          400,
          `目标 worktree 的上级路径不是目录：${cursor}`,
        );
      }
      return tail.length > 0 ? resolve(real, ...tail.reverse()) : resolve(real);
    } catch (error) {
      if (error instanceof SessionWorktreeError) throw error;
      const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw new SessionWorktreeError(
          'path_forbidden',
          403,
          `无法解析目标 worktree 路径的真实位置：${errorMessage(error)}`,
        );
      }
      const parent = dirname(cursor);
      if (parent === cursor) {
        throw new SessionWorktreeError(
          'path_forbidden',
          403,
          '无法解析目标 worktree 路径的真实位置。',
        );
      }
      tail.push(basename(cursor));
      cursor = parent;
    }
  }
}

async function resolveTargetPath(input: {
  repoRoot: string;
  branch: string;
  targetPath: string | undefined;
}): Promise<string> {
  if (input.targetPath !== undefined) {
    const trimmed = input.targetPath.trim();
    if (!trimmed || !isAbsolute(trimmed)) {
      throw new SessionWorktreeError(
        'path_not_absolute',
        400,
        '目标 worktree 路径必须是绝对路径。',
      );
    }
    const safePath = validateWorkspacePath(trimmed);
    if (!safePath) {
      throw new SessionWorktreeError(
        'path_forbidden',
        403,
        '目标 worktree 路径不在网关允许的工作区范围内（WORKSPACE_ROOT(S)）。',
      );
    }
    if (isPathWithinRoot(safePath, input.repoRoot) || isSamePath(safePath, input.repoRoot)) {
      throw new SessionWorktreeError(
        'path_forbidden',
        403,
        '目标 worktree 路径不能位于源仓库内部（避免嵌套工作树）。',
      );
    }
    if (await pathExists(safePath)) {
      throw new SessionWorktreeError('target_path_exists', 409, `目标路径已存在：${safePath}`);
    }
    const canonical = await canonicalizeTargetPath(safePath);
    if (!validateWorkspacePath(canonical)) {
      throw new SessionWorktreeError(
        'path_forbidden',
        403,
        '目标 worktree 路径经符号链接解析后落在网关允许的工作区范围之外。',
      );
    }
    if (isPathWithinRoot(canonical, input.repoRoot) || isSamePath(canonical, input.repoRoot)) {
      throw new SessionWorktreeError(
        'path_forbidden',
        403,
        '目标 worktree 路径不能位于源仓库内部（避免嵌套工作树）。',
      );
    }
    if (await pathExists(canonical)) {
      throw new SessionWorktreeError('target_path_exists', 409, `目标路径已存在：${canonical}`);
    }
    return canonical;
  }

  const repoName = sanitizePathSegment(basename(input.repoRoot));
  const baseDir = join(dirname(input.repoRoot), '.openawork-worktrees', repoName);
  if (
    !validateWorkspacePath(baseDir) ||
    isPathWithinRoot(baseDir, input.repoRoot) ||
    isSamePath(baseDir, input.repoRoot)
  ) {
    throw new SessionWorktreeError(
      'path_forbidden',
      403,
      '无法在允许的工作区范围内为源仓库找到非嵌套的 worktree 目录；请把仓库放在工作区根的子目录，或显式指定 targetPath。',
    );
  }
  const labelSource = input.branch
    .split('/')
    .filter((segment) => segment.length > 0)
    .pop();
  const baseLabel = sanitizePathSegment(labelSource ?? 'worktree');
  let candidate = join(baseDir, baseLabel);
  let suffix = 2;
  while (await pathExists(candidate)) {
    candidate = join(baseDir, `${baseLabel}-${suffix}`);
    suffix += 1;
    if (suffix > 1000) {
      throw new SessionWorktreeError('target_path_exists', 409, '无法为 worktree 生成唯一目录名。');
    }
  }
  const canonical = await canonicalizeTargetPath(candidate);
  if (!validateWorkspacePath(canonical)) {
    throw new SessionWorktreeError(
      'path_forbidden',
      403,
      '自动生成的 worktree 路径经符号链接解析后不在网关允许的工作区范围内。',
    );
  }
  if (isPathWithinRoot(canonical, input.repoRoot) || isSamePath(canonical, input.repoRoot)) {
    throw new SessionWorktreeError(
      'path_forbidden',
      403,
      '自动生成的 worktree 路径不能位于源仓库内部。',
    );
  }
  return canonical;
}

async function listBranchExists(
  runner: GitRunner,
  repoRoot: string,
  branch: string,
): Promise<boolean> {
  try {
    const listed = await runGit(runner, ['branch', '--list', branch], repoRoot);
    return listed.stdout.trim().length > 0;
  } catch {
    return false;
  }
}

/**
 * 回滚一次 provision 产生的全部副作用：先移除 worktree（必要时 prune），
 * 再删除本次新建的分支，最后清理本次新建的空父目录。
 */
export async function rollbackProvisionedWorktree(
  state: ProvisionRollbackState,
  runner: GitRunner = defaultGitRunner,
): Promise<WorktreeProvisionRollback> {
  const errors: string[] = [];
  let removedWorktree = !(await pathExists(state.path));
  let deletedBranch = !(await listBranchExists(runner, state.repoRoot, state.branch));

  if (state.attemptedWorktreeAdd) {
    if (await pathExists(state.path)) {
      try {
        await runGit(runner, ['worktree', 'remove', '--force', state.path], state.repoRoot);
        removedWorktree = true;
      } catch (error) {
        errors.push(`git worktree remove 失败：${errorMessage(error)}`);
      }
      if (await pathExists(state.path)) {
        try {
          await fsp.rm(state.path, { recursive: true, force: true });
        } catch (error) {
          errors.push(`删除 worktree 目录失败：${errorMessage(error)}`);
        }
      }
    }
    try {
      await runGit(runner, ['worktree', 'prune'], state.repoRoot);
    } catch (error) {
      errors.push(`git worktree prune 失败：${errorMessage(error)}`);
    }
    removedWorktree = !(await pathExists(state.path));

    if (await listBranchExists(runner, state.repoRoot, state.branch)) {
      // 只有仍指向本次 baseCommit 的分支才确定是本次创建产生的；若已被其它
      // 并发操作推进 / 复用，宁可留下并报错也不误删别人的提交。
      let branchTip: string | null = null;
      try {
        branchTip = (
          await runGit(
            runner,
            ['rev-parse', '--verify', `refs/heads/${state.branch}`],
            state.repoRoot,
          )
        ).stdout.trim();
      } catch (error) {
        errors.push(`读取待回滚分支失败：${errorMessage(error)}`);
      }
      if (branchTip === state.baseCommit) {
        try {
          await runGit(runner, ['branch', '-D', state.branch], state.repoRoot);
          deletedBranch = true;
        } catch (error) {
          errors.push(`删除分支失败：${errorMessage(error)}`);
          deletedBranch = !(await listBranchExists(runner, state.repoRoot, state.branch));
        }
      } else if (branchTip !== null) {
        errors.push(`分支 ${state.branch} 已指向其它提交，已保留未删除。`);
        deletedBranch = false;
      }
    } else {
      deletedBranch = true;
    }
  }

  for (const dir of [...state.createdDirs].reverse()) {
    await fsp.rmdir(dir).catch(() => undefined);
  }

  return {
    attempted: state.attemptedWorktreeAdd,
    removedWorktree,
    deletedBranch,
    errors,
  };
}

async function copyUncommittedToWorktree(input: {
  runner: GitRunner;
  repoRoot: string;
  worktreeRoot: string;
  signal?: AbortSignal;
}): Promise<WorktreeUncommittedCopyResult> {
  const { runner, repoRoot, worktreeRoot, signal } = input;
  let patch = '';
  try {
    const patchResult = await runner.run(
      ['diff', 'HEAD', '--binary', '--no-ext-diff', '--no-color'],
      {
        cwd: repoRoot,
        timeoutMs: WORKTREE_CREATE_GIT_TIMEOUT_MS,
        maxStdoutBytes: MAX_UNCOMMITTED_PATCH_BYTES,
      },
    );
    patch = patchResult.stdout;
  } catch (error) {
    throw new SessionWorktreeError(
      'copy_uncommitted_failed',
      409,
      `读取源工作树未提交改动失败：${errorMessage(error)}`,
    );
  }
  if (Buffer.byteLength(patch, 'utf8') >= MAX_UNCOMMITTED_PATCH_BYTES) {
    throw new SessionWorktreeError(
      'copy_uncommitted_too_large',
      413,
      `源工作树未提交改动过大（上限 ${Math.floor(MAX_UNCOMMITTED_PATCH_BYTES / (1024 * 1024))}MB）；请先提交、暂存为补丁或关闭 copyUncommitted。`,
    );
  }
  let trackedPatchApplied = false;
  if (patch.length > 0) {
    try {
      await runner.run(['apply', '--binary', '--whitespace=nowarn'], {
        cwd: worktreeRoot,
        stdin: patch,
        timeoutMs: WORKTREE_CREATE_GIT_TIMEOUT_MS,
      });
      trackedPatchApplied = true;
    } catch (error) {
      throw new SessionWorktreeError(
        'copy_uncommitted_failed',
        409,
        `应用源工作树未提交改动失败：${errorMessage(error)}`,
      );
    }
  }
  throwIfAborted(signal);

  let untrackedListing: string;
  try {
    untrackedListing = (
      await runner.run(['ls-files', '--others', '--exclude-standard', '-z'], {
        cwd: repoRoot,
        timeoutMs: WORKTREE_CREATE_GIT_TIMEOUT_MS,
        maxStdoutBytes: 4 * 1024 * 1024,
      })
    ).stdout;
  } catch (error) {
    throw new SessionWorktreeError(
      'copy_uncommitted_failed',
      409,
      `列出源工作树未跟踪文件失败：${errorMessage(error)}`,
    );
  }
  const untrackedPaths = untrackedListing.split('\0').filter((entry) => entry.length > 0);
  if (untrackedPaths.length > MAX_UNCOMMITTED_UNTRACKED_FILES) {
    throw new SessionWorktreeError(
      'copy_uncommitted_too_large',
      413,
      `源工作树未跟踪文件过多（${untrackedPaths.length} 个，上限 ${MAX_UNCOMMITTED_UNTRACKED_FILES}）；请先整理或关闭 copyUncommitted。`,
    );
  }
  let untrackedFilesCopied = 0;
  let untrackedBytesCopied = 0;
  const skipped: string[] = [];
  for (const relativePath of untrackedPaths) {
    throwIfAborted(signal);
    if (
      isAbsolute(relativePath) ||
      relativePath.split(/[\\/]+/).some((segment) => segment === '..' || segment === '.git')
    ) {
      skipped.push(relativePath);
      continue;
    }
    const sourcePath = resolve(repoRoot, relativePath);
    const destinationPath = resolve(worktreeRoot, relativePath);
    if (
      !isPathWithinRoot(sourcePath, repoRoot) ||
      !isPathWithinRoot(destinationPath, worktreeRoot)
    ) {
      skipped.push(relativePath);
      continue;
    }
    const sourceStat = await fsp.lstat(sourcePath).catch(() => null);
    if (!sourceStat) continue;
    if (sourceStat.isSymbolicLink() || !sourceStat.isFile()) {
      skipped.push(relativePath);
      continue;
    }
    if (untrackedBytesCopied + sourceStat.size > MAX_UNCOMMITTED_UNTRACKED_BYTES) {
      throw new SessionWorktreeError(
        'copy_uncommitted_too_large',
        413,
        `源工作树未跟踪文件总大小超过上限 ${Math.floor(MAX_UNCOMMITTED_UNTRACKED_BYTES / (1024 * 1024))}MB；请先整理或关闭 copyUncommitted。`,
      );
    }
    await fsp.mkdir(dirname(destinationPath), { recursive: true });
    try {
      await fsp.copyFile(sourcePath, destinationPath, fsConstants.COPYFILE_EXCL);
    } catch (error) {
      const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
      if (code === 'EEXIST') {
        skipped.push(relativePath);
        continue;
      }
      throw new SessionWorktreeError(
        'copy_uncommitted_failed',
        409,
        `复制未跟踪文件 ${relativePath} 失败：${errorMessage(error)}`,
      );
    }
    await fsp.chmod(destinationPath, sourceStat.mode & 0o777).catch(() => undefined);
    untrackedFilesCopied += 1;
    untrackedBytesCopied += sourceStat.size;
  }
  return {
    trackedPatchApplied,
    untrackedFilesCopied,
    untrackedBytesCopied,
    skipped,
  };
}

/**
 * 低层 provision：校验仓库 / ref / 分支 / 目标路径 → `git worktree add` →
 * 可选的未提交改动复制（对齐 `oaw worktree create` 无 `--ref` 语义）→
 * 应用 `.worktreeinclude`；任一步失败或取消都会自动回滚本次创建的目录与分支。
 */
export async function provisionWorktree(
  input: ProvisionWorktreeInput,
): Promise<ProvisionedWorktree> {
  const runner = input.runner ?? defaultGitRunner;
  const materializeIncludes = input.materializeIncludes ?? materializeWorktreeIncludes;
  const copyUncommitted = input.copyUncommitted === true;
  throwIfAborted(input.signal);
  input.onStep?.('validating', 5, '校验仓库、分支与目标路径');
  const repoRoot = await resolveWorktreeRepoRoot(runner, input.repoRoot);
  const { baseRef, baseCommit } = await resolveBaseCommit(runner, repoRoot, input.baseRef);
  if (copyUncommitted) {
    let headCommit = '';
    try {
      headCommit = (
        await runGit(runner, ['rev-parse', '--verify', 'HEAD^{commit}'], repoRoot)
      ).stdout.trim();
    } catch (error) {
      throw new SessionWorktreeError(
        'copy_uncommitted_failed',
        409,
        `读取源仓库 HEAD 失败：${errorMessage(error)}`,
      );
    }
    if (!headCommit || headCommit !== baseCommit) {
      throw new SessionWorktreeError(
        'copy_uncommitted_requires_head',
        400,
        'copyUncommitted 只能与源仓库当前 HEAD 一起使用；显式指定其它 baseRef 时请关闭 copyUncommitted。',
      );
    }
  }
  const branch = await resolveBranchName(runner, repoRoot, input.branchName);
  const targetPath = await resolveTargetPath({
    repoRoot,
    branch,
    targetPath: input.targetPath,
  });
  throwIfAborted(input.signal);

  input.onStep?.('creating', 20, '执行 git worktree add');
  const createdDirs = await ensureParentDirectory(dirname(targetPath));
  const rollbackState: ProvisionRollbackState = {
    repoRoot,
    path: targetPath,
    branch,
    baseCommit,
    attemptedWorktreeAdd: false,
    createdDirs,
  };
  try {
    rollbackState.attemptedWorktreeAdd = true;
    await runGit(runner, ['worktree', 'add', '-b', branch, targetPath, baseCommit], repoRoot);
    throwIfAborted(input.signal);
    let uncommittedCopy: WorktreeUncommittedCopyResult | null = null;
    if (copyUncommitted) {
      input.onStep?.('copying', 40, '复制源工作树未提交改动');
      uncommittedCopy = await copyUncommittedToWorktree({
        runner,
        repoRoot,
        worktreeRoot: targetPath,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      throwIfAborted(input.signal);
    }
    input.onStep?.('including', 55, '应用 .worktreeinclude 共享依赖');
    const include = await materializeIncludes({
      repoRoot,
      worktreeRoot: targetPath,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    throwIfAborted(input.signal);
    return {
      repoRoot,
      path: targetPath,
      branch,
      baseRef,
      baseCommit,
      include,
      uncommittedCopy,
      rollbackState,
    };
  } catch (error) {
    const rollback = await rollbackProvisionedWorktree(rollbackState, runner);
    if (isAbortError(error) || input.signal?.aborted) {
      throw new WorktreeProvisionError(
        'worktree_create_cancelled',
        409,
        'worktree 自动创建已取消，已回滚创建的目录与分支。',
        rollback,
      );
    }
    if (error instanceof SessionWorktreeError) {
      throw new WorktreeProvisionError(error.code, error.statusCode, error.message, rollback);
    }
    const code: SessionWorktreeErrorCode =
      isGitCommandError(error) && error.code === 'branch_exists'
        ? 'branch_exists'
        : 'worktree_create_failed';
    const statusCode = code === 'branch_exists' ? 409 : 500;
    throw new WorktreeProvisionError(
      code,
      statusCode,
      `创建 worktree 失败：${errorMessage(error)}`,
      rollback,
    );
  }
}

export type WorktreeCreateJobStatus =
  'queued' | 'creating' | 'including' | 'binding' | 'completed' | 'failed' | 'cancelled';

export interface WorktreeCreateJobStep {
  at: string;
  step: string;
  progress: number;
  message: string;
}

export interface WorktreeCreateJob {
  id: string;
  sessionId: string;
  userId: string;
  status: WorktreeCreateJobStatus;
  step: string;
  progress: number;
  message: string;
  repoRoot: string | null;
  path: string | null;
  branch: string | null;
  baseRef: string | null;
  force: boolean;
  copyUncommitted: boolean;
  include: WorktreeIncludeMaterializeResult | null;
  uncommittedCopy: WorktreeUncommittedCopyResult | null;
  workspace: SessionWorkspaceBinding | null;
  error: string | null;
  errorCode: string | null;
  rollback: WorktreeProvisionRollback | null;
  cancelRequested: boolean;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  steps: WorktreeCreateJobStep[];
}

interface ActiveJobEntry {
  job: WorktreeCreateJob;
  controller: AbortController;
}

const jobsById = new Map<string, ActiveJobEntry>();

function isTerminalJobStatus(status: WorktreeCreateJobStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled';
}

function cloneJob(job: WorktreeCreateJob): WorktreeCreateJob {
  return {
    ...job,
    include: job.include ? { ...job.include, skipped: [...job.include.skipped] } : null,
    uncommittedCopy: job.uncommittedCopy
      ? { ...job.uncommittedCopy, skipped: [...job.uncommittedCopy.skipped] }
      : null,
    workspace: job.workspace ? { ...job.workspace } : null,
    rollback: job.rollback ? { ...job.rollback, errors: [...job.rollback.errors] } : null,
    steps: job.steps.map((step) => ({ ...step })),
  };
}

function pushJobStep(
  job: WorktreeCreateJob,
  step: string,
  progress: number,
  message: string,
  now: () => string,
): void {
  const at = now();
  job.step = step;
  job.progress = progress;
  job.message = message;
  job.updatedAt = at;
  job.steps.push({ at, step, progress, message });
  if (job.steps.length > MAX_JOB_STEPS) {
    job.steps = job.steps.slice(-MAX_JOB_STEPS);
  }
}

function findActiveJobForSession(sessionId: string, userId: string): WorktreeCreateJob | null {
  for (const entry of jobsById.values()) {
    if (
      entry.job.sessionId === sessionId &&
      entry.job.userId === userId &&
      !isTerminalJobStatus(entry.job.status)
    ) {
      return entry.job;
    }
  }
  return null;
}

function pruneOldJobs(): void {
  if (jobsById.size <= MAX_RETAINED_JOBS) return;
  const terminalEntries = [...jobsById.values()]
    .filter((entry) => isTerminalJobStatus(entry.job.status))
    .sort((left, right) => left.job.createdAt.localeCompare(right.job.createdAt));
  while (jobsById.size > MAX_RETAINED_JOBS && terminalEntries.length > 0) {
    const oldest = terminalEntries.shift();
    if (oldest) jobsById.delete(oldest.job.id);
  }
}

export interface WorktreeCreateJobDeps {
  runner?: GitRunner;
  importWorktree?: typeof importSessionWorktree;
  materializeIncludes?: (input: {
    repoRoot: string;
    worktreeRoot: string;
    signal?: AbortSignal;
  }) => Promise<WorktreeIncludeMaterializeResult>;
  now?: () => string;
  id?: string;
}

export interface StartWorktreeCreateJobInput {
  sessionId: string;
  userId: string;
  repoRoot?: string;
  targetPath?: string;
  branchName?: string;
  baseRef?: string;
  force?: boolean;
  copyUncommitted?: boolean;
}

export async function startWorktreeCreateJob(
  input: StartWorktreeCreateJobInput,
  deps: WorktreeCreateJobDeps = {},
): Promise<WorktreeCreateJob> {
  const now = deps.now ?? (() => new Date().toISOString());
  const runner = deps.runner ?? defaultGitRunner;
  const importWorktree = deps.importWorktree ?? importSessionWorktree;

  const session = loadOwnedSession(input.sessionId, input.userId);
  assertSessionReadyForWorkspaceChange(session);
  const active = findActiveJobForSession(input.sessionId, input.userId);
  if (active) {
    throw new SessionWorktreeError(
      'worktree_create_conflict',
      409,
      `该会话已有进行中的 worktree 创建任务（${active.id}）。`,
    );
  }
  const metadata = parseSessionMetadataJson(session.metadata_json ?? '');
  const currentWorkingDirectory = extractSessionWorkingDirectory(metadata);
  if (currentWorkingDirectory !== null && input.force !== true) {
    throw new SessionWorktreeError(
      'workspace_immutable',
      409,
      '当前会话已绑定工作区；自动创建 worktree 会切换工作区，请显式 force。',
    );
  }
  const requestedRepoRoot = input.repoRoot?.trim() || currentWorkingDirectory || '';
  if (!requestedRepoRoot) {
    throw new SessionWorktreeError(
      'path_not_absolute',
      400,
      '会话未绑定工作目录，请提供 repoRoot（绝对路径）。',
    );
  }
  const repoRoot = await resolveWorktreeRepoRoot(runner, requestedRepoRoot);
  const explicitBaseRef = input.baseRef?.trim();
  // 对齐 `oaw worktree create`：未指定 baseRef 时默认复制源工作树未提交改动；
  // 显式指定 baseRef 时默认干净检出（仍可显式传 copyUncommitted: true，仅当指向 HEAD）。
  const copyUncommitted = input.copyUncommitted ?? explicitBaseRef === undefined;

  const createdAt = now();
  const job: WorktreeCreateJob = {
    id: deps.id ?? randomUUID(),
    sessionId: input.sessionId,
    userId: input.userId,
    status: 'queued',
    step: 'queued',
    progress: 0,
    message: 'worktree 创建任务已排队',
    repoRoot,
    path: null,
    branch: null,
    baseRef: explicitBaseRef || 'HEAD',
    force: input.force === true,
    copyUncommitted,
    include: null,
    uncommittedCopy: null,
    workspace: null,
    error: null,
    errorCode: null,
    rollback: null,
    cancelRequested: false,
    createdAt,
    updatedAt: createdAt,
    completedAt: null,
    steps: [{ at: createdAt, step: 'queued', progress: 0, message: 'worktree 创建任务已排队' }],
  };
  const controller = new AbortController();
  jobsById.set(job.id, { job, controller });
  pruneOldJobs();

  void executeWorktreeCreateJob({
    job,
    controller,
    input,
    deps: { ...deps, runner, now, importWorktree },
  }).catch((error: unknown) => {
    job.status = 'failed';
    job.errorCode = error instanceof SessionWorktreeError ? error.code : 'worktree_create_failed';
    job.error = errorMessage(error);
    job.completedAt = now();
    job.updatedAt = job.completedAt;
  });

  return cloneJob(job);
}

/**
 * 取消恰好发生在绑定写入期间：回滚前把会话 metadata 恢复成绑定前快照，
 * 避免「目录与分支已回滚、会话却仍指向不存在路径」的悬空绑定。
 */
function restoreSessionMetadataAfterAbortedBind(input: {
  sessionId: string;
  userId: string;
  snapshotMetadataJson: string | null;
  worktreePath: string;
}): void {
  if (input.snapshotMetadataJson === null) return;
  const row = sqliteGet<{ metadata_json: string | null }>(
    'SELECT metadata_json FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
    [input.sessionId, input.userId],
  );
  if (!row) return;
  const current = parseSessionMetadataJson(row.metadata_json ?? '');
  const currentBinding = readSessionWorkspaceBinding(current);
  if (!currentBinding || currentBinding.kind !== 'worktree') return;
  if (!isSamePath(currentBinding.root, input.worktreePath)) return;
  sqliteRun(
    "UPDATE sessions SET metadata_json = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?",
    [input.snapshotMetadataJson, input.sessionId, input.userId],
  );
  invalidateUserWorkspaceAllowlist(input.userId);
  invalidateWorkspaceFileIndex(input.worktreePath);
  const previous = parseSessionMetadataJson(input.snapshotMetadataJson);
  const previousWorkingDirectory = extractSessionWorkingDirectory(previous);
  if (previousWorkingDirectory) {
    warmWorkspaceFileIndex({ rootPath: previousWorkingDirectory });
  }
}

async function executeWorktreeCreateJob(ctx: {
  job: WorktreeCreateJob;
  controller: AbortController;
  input: StartWorktreeCreateJobInput;
  deps: Required<Pick<WorktreeCreateJobDeps, 'now'>> & {
    runner: GitRunner;
    importWorktree: typeof importSessionWorktree;
    materializeIncludes?: WorktreeCreateJobDeps['materializeIncludes'];
  };
}): Promise<void> {
  const { job, controller, input, deps } = ctx;
  const { now } = deps;
  job.status = 'creating';
  pushJobStep(job, 'validating', 5, '校验仓库、分支与目标路径', now);

  let provisioned: ProvisionedWorktree | null = null;
  let rollback: WorktreeProvisionRollback | null = null;
  try {
    provisioned = await provisionWorktree({
      repoRoot: job.repoRoot ?? input.repoRoot ?? '',
      ...(input.targetPath !== undefined ? { targetPath: input.targetPath } : {}),
      ...(input.branchName !== undefined ? { branchName: input.branchName } : {}),
      ...(input.baseRef !== undefined ? { baseRef: input.baseRef } : {}),
      copyUncommitted: job.copyUncommitted,
      signal: controller.signal,
      runner: deps.runner,
      ...(deps.materializeIncludes ? { materializeIncludes: deps.materializeIncludes } : {}),
      onStep: (step, progress, message) => {
        job.status = step === 'including' ? 'including' : 'creating';
        pushJobStep(job, step, progress, message, now);
      },
    });
    job.repoRoot = provisioned.repoRoot;
    job.path = provisioned.path;
    job.branch = provisioned.branch;
    job.baseRef = provisioned.baseRef;
    job.include = provisioned.include;
    job.uncommittedCopy = provisioned.uncommittedCopy;
    throwIfAborted(controller.signal);

    job.status = 'binding';
    pushJobStep(job, 'binding', 80, '绑定会话工作区', now);
    const bindingSnapshot = sqliteGet<{ metadata_json: string | null }>(
      'SELECT metadata_json FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
      [input.sessionId, input.userId],
    );
    const imported = await deps.importWorktree({
      sessionId: input.sessionId,
      userId: input.userId,
      path: provisioned.path,
      force: input.force === true,
      baseRef: provisioned.baseRef,
      runner: deps.runner,
    });
    if (controller.signal.aborted) {
      restoreSessionMetadataAfterAbortedBind({
        sessionId: input.sessionId,
        userId: input.userId,
        snapshotMetadataJson: bindingSnapshot?.metadata_json ?? null,
        worktreePath: provisioned.path,
      });
      throw new SessionWorktreeError(
        'worktree_create_cancelled',
        409,
        'worktree 自动创建已取消，已回滚本次创建的目录、分支与会话绑定。',
      );
    }
    job.workspace = imported.workspace;
    job.status = 'completed';
    pushJobStep(job, 'completed', 100, 'worktree 已创建并绑定到会话', now);
    job.completedAt = now();
    job.updatedAt = job.completedAt;
  } catch (error) {
    if (provisioned) {
      rollback = await rollbackProvisionedWorktree(provisioned.rollbackState, deps.runner);
    } else if (error instanceof WorktreeProvisionError) {
      rollback = error.rollback;
    }
    job.rollback = rollback;
    const cancelled =
      controller.signal.aborted ||
      (error instanceof SessionWorktreeError && error.code === 'worktree_create_cancelled') ||
      isAbortError(error);
    if (cancelled) {
      job.status = 'cancelled';
      job.errorCode = 'worktree_create_cancelled';
      job.error = '已取消，回滚了本次创建的目录与分支。';
      pushJobStep(job, 'cancelled', job.progress, job.error, now);
    } else {
      job.status = 'failed';
      job.errorCode = error instanceof SessionWorktreeError ? error.code : 'worktree_create_failed';
      job.error = errorMessage(error);
      pushJobStep(job, 'failed', job.progress, job.error, now);
    }
    job.completedAt = now();
    job.updatedAt = job.completedAt;
  }
}

function getOwnedJobEntry(sessionId: string, userId: string, jobId: string): ActiveJobEntry {
  const entry = jobsById.get(jobId);
  if (!entry || entry.job.sessionId !== sessionId || entry.job.userId !== userId) {
    throw new SessionWorktreeError('worktree_create_not_found', 404, 'worktree 创建任务不存在。');
  }
  return entry;
}

export function getWorktreeCreateJob(input: {
  sessionId: string;
  userId: string;
  jobId: string;
}): WorktreeCreateJob {
  return cloneJob(getOwnedJobEntry(input.sessionId, input.userId, input.jobId).job);
}

export function listWorktreeCreateJobs(input: {
  sessionId: string;
  userId: string;
  limit?: number;
}): WorktreeCreateJob[] {
  loadOwnedSession(input.sessionId, input.userId);
  const limit = Math.min(50, Math.max(1, input.limit ?? 20));
  return [...jobsById.values()]
    .filter((entry) => entry.job.sessionId === input.sessionId && entry.job.userId === input.userId)
    .sort((left, right) => right.job.createdAt.localeCompare(left.job.createdAt))
    .slice(0, limit)
    .map((entry) => cloneJob(entry.job));
}

export function cancelWorktreeCreateJob(input: {
  sessionId: string;
  userId: string;
  jobId: string;
}): { cancelled: boolean; job: WorktreeCreateJob } {
  const entry = getOwnedJobEntry(input.sessionId, input.userId, input.jobId);
  if (isTerminalJobStatus(entry.job.status)) {
    return { cancelled: false, job: cloneJob(entry.job) };
  }
  entry.job.cancelRequested = true;
  entry.controller.abort();
  return { cancelled: true, job: cloneJob(entry.job) };
}

/** 仅供测试：清空任务表并中止仍在运行的任务。 */
export function __resetWorktreeCreateJobsForTests(): void {
  for (const entry of jobsById.values()) {
    entry.controller.abort();
  }
  jobsById.clear();
}

export function __activeWorktreeCreateJobCountForTests(): number {
  return [...jobsById.values()].filter((entry) => !isTerminalJobStatus(entry.job.status)).length;
}
