/**
 * team-init-git-step · `init-git-repo` 初始化步骤执行体
 *
 * 在会话有效工作目录上确定性地初始化 Git 仓库（不依赖 LLM）：
 *   - 先解析 realpath，避免工作目录是「指向已有仓库子目录的符号链接」时误判为非仓库、
 *     在真实仓库内部创建嵌套 `.git`；
 *   - 已在 Git 仓库内（含祖先目录，例如工作区是 monorepo 子目录）→ 返回
 *     `alreadyRepo`，绝不嵌套 `git init`；
 *   - 否则 `git init`（统一初始分支为 `main`），缺省时补一份最小 `.gitignore`，
 *     并创建首个基线提交（允许空提交，保证 `git worktree add` 等下游能力可用）；
 *   - `git init` 后再次检查 HEAD：若另一进程已抢先完成初始化并提交，直接沿用；
 *   - 与 `workspace/git` 共用同一把 worktree 锁（`withWorktreeLock`），避免同目录
 *     并发 git 操作互踩；跨会话共享同一工作目录时重复执行也会被仓库探测短路。
 *
 * 失败不吞错：git 缺失 / 超时 / 命令失败原样抛出，由 `team-init-step-runner`
 * 统一写入 `step.error` 并标记 `failed`。
 */

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { validateWorkspacePath } from '../../workspace/workspace-paths.js';
import { defaultGitRunner } from '../../workspace/git/executor.js';
import { withWorktreeLock } from '../../workspace/git/locks.js';
import { locateGitRepo } from '../../workspace/git/repo.js';
import { isGitCommandError } from '../../workspace/git/types.js';
import type { TeamInitSessionContext } from './team-init-store.js';

const INITIAL_COMMIT_MESSAGE = 'chore: initial commit';
const FALLBACK_GIT_USER_NAME = 'OpenAWork';
const FALLBACK_GIT_USER_EMAIL = 'openawork@local';
/** `git add -A` / `commit` 在大项目上可能超过默认 30s，单独放宽上限。 */
const COMMIT_TIMEOUT_MS = 120_000;

/**
 * 仅在新仓库没有 `.gitignore` 时写入的最小基线。
 * 已有 `.gitignore` 一律不覆盖、不追加。
 */
const DEFAULT_GITIGNORE_LINES: readonly string[] = [
  '# 依赖与构建产物',
  'node_modules/',
  'dist/',
  'build/',
  'coverage/',
  '__pycache__/',
  '.venv/',
  'venv/',
  'target/',
  '',
  '# 本地环境变量',
  '.env',
  '.env.local',
  '.env.*.local',
  '',
  '# 系统 / 工具临时文件',
  '.DS_Store',
  'Thumbs.db',
  '.shadow-git/',
];

async function readGitConfigValue(cwd: string, key: string): Promise<string | null> {
  try {
    const result = await defaultGitRunner.run(['config', '--get', key], { cwd });
    const value = result.stdout.trim();
    return value.length > 0 ? value : null;
  } catch {
    // 未配置时 `git config --get` 退出码 1（执行器抛 GitCommandError），视为缺失。
    return null;
  }
}

async function readCurrentBranch(cwd: string): Promise<string | null> {
  try {
    const result = await defaultGitRunner.run(['symbolic-ref', '--short', 'HEAD'], { cwd });
    const branch = result.stdout.trim();
    return branch.length > 0 ? branch : null;
  } catch {
    return null;
  }
}

async function hasHeadCommit(cwd: string): Promise<boolean> {
  try {
    await defaultGitRunner.run(['rev-parse', '--verify', '--quiet', 'HEAD'], { cwd });
    return true;
  } catch {
    return false;
  }
}

/** 不存在 `.gitignore` 时写入默认内容；使用 `wx` 防覆盖（含并发场景）。 */
async function ensureDefaultGitignore(safeRoot: string): Promise<boolean> {
  const target = path.join(safeRoot, '.gitignore');
  try {
    await fs.access(target);
    return false;
  } catch {
    // 不存在 → 继续创建。
  }
  try {
    await fs.writeFile(target, `${DEFAULT_GITIGNORE_LINES.join('\n')}\n`, {
      encoding: 'utf8',
      flag: 'wx',
    });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
}

export async function execInitGitRepo(
  ctx: TeamInitSessionContext,
): Promise<{ result: Record<string, unknown> }> {
  const safeRoot = ctx.workingDirectory ? validateWorkspacePath(ctx.workingDirectory) : null;
  if (!safeRoot) {
    return { result: { initialized: false, reason: 'working-directory-unavailable' } };
  }
  // 统一使用 realpath 做仓库探测、加锁与 git 命令 cwd：符号链接路径可能指向已有仓库
  // 的子目录，`git rev-parse --show-toplevel` 返回的是真实路径，用字面路径比较会被
  // `locateGitRepo` 判成 not_a_repo，从而误建嵌套仓库。
  let realRoot: string;
  try {
    const stat = await fs.stat(safeRoot);
    if (!stat.isDirectory()) {
      return { result: { initialized: false, reason: 'working-directory-not-directory' } };
    }
    realRoot = await fs.realpath(safeRoot);
  } catch {
    return { result: { initialized: false, reason: 'working-directory-unavailable' } };
  }

  return withWorktreeLock(realRoot, async () => {
    // 1) 仓库探测（含祖先目录）。not_a_repo 是预期分支；其余错误（git_missing /
    //    timeout / unknown）向上抛，由 runner 标记 failed。
    let existingWorkTree: string | null = null;
    try {
      const location = await locateGitRepo(defaultGitRunner, realRoot);
      existingWorkTree = location.workTree;
    } catch (error) {
      if (!(isGitCommandError(error) && error.code === 'not_a_repo')) {
        throw error;
      }
    }
    if (existingWorkTree) {
      return {
        result: {
          initialized: false,
          alreadyRepo: true,
          repoRoot: existingWorkTree,
          nestedInRepo: existingWorkTree !== realRoot,
          hasHead: await hasHeadCommit(realRoot),
        },
      };
    }

    // 2) 初始化仓库。`git init` 对已有仓库是幂等的；随后再次检查 HEAD，若另一进程
    //    已抢先完成初始化并提交，直接沿用其仓库（不重复提交、不覆盖分支与 .gitignore）。
    await defaultGitRunner.run(['init', '--quiet'], { cwd: realRoot });
    if (await hasHeadCommit(realRoot)) {
      return {
        result: {
          initialized: false,
          alreadyRepo: true,
          repoRoot: realRoot,
          nestedInRepo: false,
          hasHead: true,
          raceDetected: true,
        },
      };
    }

    // 3) 统一初始分支为 main（不依赖 git 版本对 `init -b` 的支持；已有提交时已在
    //    上一步短路，不会改写用户仓库的分支）。失败不阻断初始化，退回 git 默认分支。
    try {
      await defaultGitRunner.run(['symbolic-ref', 'HEAD', 'refs/heads/main'], { cwd: realRoot });
    } catch {
      // 忽略：readCurrentBranch 会记录实际分支。
    }
    const branch = await readCurrentBranch(realRoot);

    // 4) 缺省 .gitignore（已有则不动）。
    const gitignoreCreated = await ensureDefaultGitignore(realRoot);

    // 5) 首个基线提交：缺身份时仅对本次 commit 用 -c 兜底，不改仓库/全局配置；
    //    --no-verify 跳过可能存在的全局 hooksPath，--allow-empty 兼容空目录。
    const userName = await readGitConfigValue(realRoot, 'user.name');
    const userEmail = await readGitConfigValue(realRoot, 'user.email');
    await defaultGitRunner.run(['add', '-A'], { cwd: realRoot, timeoutMs: COMMIT_TIMEOUT_MS });
    await defaultGitRunner.run(
      [
        ...(userName ? [] : ['-c', `user.name=${FALLBACK_GIT_USER_NAME}`]),
        ...(userEmail ? [] : ['-c', `user.email=${FALLBACK_GIT_USER_EMAIL}`]),
        '-c',
        'commit.gpgsign=false',
        'commit',
        '--allow-empty',
        '--no-verify',
        '--quiet',
        '-m',
        INITIAL_COMMIT_MESSAGE,
      ],
      { cwd: realRoot, timeoutMs: COMMIT_TIMEOUT_MS },
    );
    let initialCommit: string | null = null;
    try {
      const head = await defaultGitRunner.run(['rev-parse', '--short', 'HEAD'], { cwd: realRoot });
      initialCommit = head.stdout.trim() || null;
    } catch {
      initialCommit = null;
    }

    return {
      result: {
        initialized: true,
        alreadyRepo: false,
        repoRoot: realRoot,
        branch,
        gitignoreCreated,
        initialCommit,
        commitMessage: INITIAL_COMMIT_MESSAGE,
        usedFallbackIdentity: !userName || !userEmail,
      },
    };
  });
}
