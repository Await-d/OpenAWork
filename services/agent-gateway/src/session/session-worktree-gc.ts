/**
 * 自动创建 worktree 的过期回收（GC，对齐 `oaw worktree gc` 的保守语义）。
 *
 * 只回收满足全部条件的 **自动创建** worktree：
 * - 路径位于仓库旁 `.openawork-worktrees/<repo>/` 约定目录下，且分支为
 *   `openawork/worktree-*`（用户自定义目录/分支与竞赛 worktree 不参与）；
 * - 没有被任何会话（跨用户）绑定；
 * - 未过期（按目录 / git 管理目录的最新 mtime 计算 idle 时长，默认 7 天）；
 * - 干净（含未跟踪文件视为脏）、非 detached、非 locked、无未合并提交。
 *
 * 与既有清理接口一致：只移除 worktree 目录，**保留分支**，绝不静默丢代码；
 * 失败或不满足条件的条目只记录原因，不中断其它候选。
 */

import { promises as fsp } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { sqliteAll } from '../infra/db.js';
import { defaultGitRunner } from '../workspace/git/executor.js';
import type { GitRunner } from '../workspace/git/types.js';
import { invalidateWorkspaceFileIndex } from '../workspace/workspace-file-index.js';
import { isPathWithinRoot, isSamePath } from '../workspace/workspace-paths.js';
import { inspectWorktree, listWorkspaceWorktrees } from './session-worktree.js';
import {
  parseSessionMetadataJson,
  readSessionWorkspaceBinding,
} from './session-workspace-metadata.js';

export const WORKTREE_GC_DEFAULT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const WORKTREE_GC_MIN_MAX_AGE_MS = 60 * 60 * 1000;
export const WORKTREE_GC_MAX_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;
const GIT_COMMAND_TIMEOUT_MS = 30_000;

export type WorktreeGcAction = 'removed' | 'would_remove' | 'kept';

export interface WorktreeGcEntry {
  path: string;
  branch: string;
  ageMs: number;
  action: WorktreeGcAction;
  /** 保留 / 失败原因（稳定 code）；移除时可为 null。 */
  reason: string | null;
  error: string | null;
}

export interface WorktreeGcResult {
  repoRoot: string;
  maxAgeMs: number;
  dryRun: boolean;
  scanned: number;
  autoCreated: number;
  removed: number;
  kept: number;
  entries: WorktreeGcEntry[];
}

export interface RunWorktreeGcInput {
  userId: string;
  repoRoot: string;
  maxAgeMs?: number;
  dryRun?: boolean;
  runner?: GitRunner;
  now?: () => number;
}

interface SessionMetadataRow {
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

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) return error.message;
  return String(error);
}

function normalizeMaxAgeMs(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return WORKTREE_GC_DEFAULT_MAX_AGE_MS;
  }
  return Math.min(
    WORKTREE_GC_MAX_MAX_AGE_MS,
    Math.max(WORKTREE_GC_MIN_MAX_AGE_MS, Math.floor(value)),
  );
}

function collectBoundWorktreeRoots(): string[] {
  const rows = sqliteAll<SessionMetadataRow>('SELECT metadata_json FROM sessions');
  const roots: string[] = [];
  for (const row of rows) {
    const metadata = parseSessionMetadataJson(row.metadata_json ?? '');
    const binding = readSessionWorkspaceBinding(metadata);
    if (binding?.kind === 'worktree') roots.push(binding.root);
  }
  return roots;
}

async function resolveWorktreeGitDir(worktreePath: string): Promise<string | null> {
  try {
    const pointer = (await fsp.readFile(join(worktreePath, '.git'), 'utf8')).trim();
    if (!pointer.startsWith('gitdir:')) return null;
    const raw = pointer.slice('gitdir:'.length).trim();
    if (!raw) return null;
    return isAbsolute(raw) ? resolve(raw) : resolve(worktreePath, raw);
  } catch {
    return null;
  }
}

async function resolveLastActivityMs(worktreePath: string): Promise<number | null> {
  let rootStat: Awaited<ReturnType<typeof fsp.stat>>;
  try {
    rootStat = await fsp.stat(worktreePath);
  } catch {
    return null;
  }
  let latest = rootStat.mtimeMs;
  const gitDir = await resolveWorktreeGitDir(worktreePath);
  if (gitDir) {
    try {
      const gitDirStat = await fsp.stat(gitDir);
      latest = Math.max(latest, gitDirStat.mtimeMs);
    } catch {
      // worktree 管理目录不可读时只用 worktree 根目录 mtime。
    }
  }
  return latest;
}

async function countUnmergedCommits(input: {
  runner: GitRunner;
  repoRoot: string;
  branch: string;
}): Promise<number | null> {
  try {
    const result = await runGit(
      input.runner,
      ['rev-list', '--count', `HEAD..refs/heads/${input.branch}`],
      input.repoRoot,
    );
    const parsed = Number.parseInt(result.stdout.trim(), 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  } catch {
    return null;
  }
}

export async function runWorktreeGc(input: RunWorktreeGcInput): Promise<WorktreeGcResult> {
  const runner = input.runner ?? defaultGitRunner;
  const now = input.now ?? (() => Date.now());
  const dryRun = input.dryRun === true;
  const maxAgeMs = normalizeMaxAgeMs(input.maxAgeMs);
  const listing = await listWorkspaceWorktrees({
    userId: input.userId,
    repoRoot: input.repoRoot,
    runner,
  });
  const repoRoot = listing.repoRoot;
  const autoRoot = join(dirname(repoRoot), '.openawork-worktrees', basename(repoRoot));
  const boundRoots = collectBoundWorktreeRoots();
  const rows = listing.worktrees.filter((entry) => !entry.isMain);
  const entries: WorktreeGcEntry[] = [];

  for (const entry of rows) {
    if (entry.bare) continue;
    const isAutoPath = isPathWithinRoot(entry.path, autoRoot) && !isSamePath(entry.path, autoRoot);
    const isAutoBranch = entry.branch?.startsWith('openawork/worktree-') === true;
    if (!isAutoPath || !isAutoBranch || !entry.branch) continue;

    const baseEntry: WorktreeGcEntry = {
      path: entry.path,
      branch: entry.branch,
      ageMs: 0,
      action: 'kept',
      reason: null,
      error: null,
    };
    if (entry.locked) {
      entries.push({ ...baseEntry, reason: 'locked' });
      continue;
    }
    if (boundRoots.some((root) => isSamePath(root, entry.path))) {
      entries.push({ ...baseEntry, reason: 'bound_session' });
      continue;
    }
    if (entry.detached || !entry.branch) {
      entries.push({ ...baseEntry, reason: 'detached' });
      continue;
    }
    const lastActivityMs = await resolveLastActivityMs(entry.path);
    if (lastActivityMs === null) {
      entries.push({ ...baseEntry, reason: 'stat_failed' });
      continue;
    }
    const ageMs = Math.max(0, now() - lastActivityMs);
    const withAge: WorktreeGcEntry = { ...baseEntry, ageMs };
    if (ageMs < maxAgeMs) {
      entries.push({ ...withAge, reason: 'not_expired' });
      continue;
    }
    let inspection;
    try {
      inspection = await inspectWorktree(entry.path, runner);
    } catch (error) {
      entries.push({ ...withAge, reason: 'inspect_failed', error: errorMessage(error) });
      continue;
    }
    if (inspection.dirty) {
      entries.push({ ...withAge, reason: 'dirty' });
      continue;
    }
    if (inspection.detached || !inspection.branch) {
      entries.push({ ...withAge, reason: 'detached' });
      continue;
    }
    const unmerged = await countUnmergedCommits({
      runner,
      repoRoot,
      branch: inspection.branch,
    });
    if (unmerged === null) {
      entries.push({ ...withAge, reason: 'unmerged_check_failed' });
      continue;
    }
    if (unmerged > 0) {
      entries.push({ ...withAge, reason: `unmerged_commits:${unmerged}` });
      continue;
    }
    if (dryRun) {
      entries.push({ ...withAge, action: 'would_remove', reason: 'expired_clean_merged' });
      continue;
    }
    try {
      await runGit(runner, ['worktree', 'remove', entry.path], repoRoot);
    } catch (error) {
      entries.push({
        ...withAge,
        action: 'kept',
        reason: 'remove_failed',
        error: errorMessage(error),
      });
      continue;
    }
    invalidateWorkspaceFileIndex(entry.path);
    entries.push({ ...withAge, action: 'removed', reason: 'expired_clean_merged' });
  }

  const removed = entries.filter((entry) => entry.action === 'removed').length;
  const kept = entries.filter((entry) => entry.action === 'kept').length;
  return {
    repoRoot,
    maxAgeMs,
    dryRun,
    scanned: rows.length,
    autoCreated: entries.length,
    removed,
    kept,
    entries,
  };
}
