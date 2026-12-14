import { isGitCommandError, type GitErrorCode } from './types.js';

/**
 * Git 错误 → 用户可读结论（UI 空态的唯一文案来源）。
 * ────────────────────────────────────────────────
 *
 * 旧实现的错误面只有两个值（`git_unavailable` / `not_git_repo`），其余全部抛 500：
 * 用户看到的是「加载工作区改动失败」，既不知道是 git 没装、仓库是空的、还是锁没释放，
 * 也不知道下一步该做什么。本模块把执行层的 `GitErrorCode` 映射成**标题 + 说明 +
 * 可执行动作 + 是否可重试**四元组，前端与路由共用同一份文案，避免两处措辞漂移。
 *
 * 三档语义必须分清（这也是 `retryable` 的依据）：
 *   1. **环境不满足**（git_missing / unsupported_git_version）：重试无用，要给安装/升级路径；
 *   2. **仓库状态**（not_a_repo / no_head）：不是故障，给「怎么变成一个可用仓库」；
 *   3. **瞬时争用**（index_locked / timeout / too_large）：可重试，但要说明「正在被谁占用」。
 */

export interface GitErrorPresentation {
  readonly code: GitErrorCode;
  /** 一句话结论（UI 标题）。 */
  readonly title: string;
  /** 详细说明：为什么会这样、当前处于什么状态。 */
  readonly detail: string;
  /** 可执行动作（用户下一步该做什么）；无可操作动作时省略。 */
  readonly action?: string;
  /** 是否值得让用户「重试」。环境类问题一律 false。 */
  readonly retryable: boolean;
}

const PRESENTATIONS: Readonly<Record<GitErrorCode, GitErrorPresentation>> = {
  git_missing: {
    code: 'git_missing',
    title: '服务器上找不到 git',
    detail: '网关所在环境没有 git 可执行文件，仓库状态无法读取或修改。',
    action:
      '在该环境安装 git（Debian/Ubuntu: apt install git；macOS: xcode-select --install）后刷新。',
    retryable: false,
  },
  not_a_repo: {
    code: 'not_a_repo',
    title: '当前工作区不是 Git 仓库',
    detail: '工作区目录及其上级都不是 Git 仓库，因此没有索引、分支与提交可操作。',
    action: '在该目录执行 git init，或把会话工作区切换到一个已有仓库的目录。',
    retryable: false,
  },
  no_head: {
    code: 'no_head',
    title: '仓库还没有第一次提交',
    detail: '空仓库没有 HEAD，凡是「与 HEAD 比较」或「回退到 HEAD」的操作都没有基线。',
    action: '先暂存并提交一次，或改用「暂存区」视角查看改动。',
    retryable: false,
  },
  repo_corrupt: {
    code: 'repo_corrupt',
    title: '仓库对象损坏',
    detail: 'git 报告对象缺失或损坏（loose object / bad object），继续操作可能放大损坏范围。',
    action: '先用 git fsck 检查并备份工作区，再决定是否重建仓库；此时不要提交或回退。',
    retryable: false,
  },
  index_locked: {
    code: 'index_locked',
    title: '索引被占用',
    detail: '另一个进程（通常是并发的 git 命令、IDE 或 agent 的写入）正持有 .git/index.lock。',
    action: '等当前操作结束后重试；若确认没有进程在跑，再手动删除 .git/index.lock。',
    retryable: true,
  },
  ssh_unsupported: {
    code: 'ssh_unsupported',
    title: '远端工作区暂不支持源代码管理',
    detail:
      '当前会话运行在远端主机上，而源代码管理只在本机仓库可用。为避免误改本机同名路径，已直接拒绝。',
    action: '在远端主机上通过终端使用 git，或把会话切换到本机工作区。',
    retryable: false,
  },
  too_large: {
    code: 'too_large',
    title: '改动太多，已截断显示',
    detail: '变更条目或 diff 超过上限，列表与差异只展示了一部分，未展示的内容仍真实存在。',
    action: '缩小范围（指定子目录或文件）再查看，或清理未跟踪的大目录。',
    retryable: false,
  },
  hook_failed: {
    code: 'hook_failed',
    title: '仓库的 Git 钩子执行失败',
    detail: '提交前的钩子（pre-commit / commit-msg 等）返回了非零退出码，git 因此拒绝了这次提交。',
    action: '按钩子输出的提示修正（通常是格式或校验问题）后重试；确需跳过请在设置里显式允许。',
    retryable: true,
  },
  auth_required: {
    code: 'auth_required',
    title: '需要远端凭据',
    detail: '远端要求认证，而网关不提供交互式输入（已禁用 git 的终端提示）。',
    action: '在设置 → 源代码管理中配置访问令牌或 SSH 凭据后重试。',
    retryable: false,
  },
  unsupported_git_version: {
    code: 'unsupported_git_version',
    title: 'git 版本过低',
    detail: '源代码管理依赖 git 2.23 及以上（restore / switch / porcelain v2）。',
    action: '升级 git 到 2.23 或更高版本后刷新。',
    retryable: false,
  },
  branch_exists: {
    code: 'branch_exists',
    title: '分支已存在',
    detail: '同名的本地分支已经存在，git 不会覆盖它。',
    action: '换一个分支名，或先切到那个已有分支再操作。',
    retryable: false,
  },
  timeout: {
    code: 'timeout',
    title: 'git 操作超时',
    detail: '命令在限定时间内没有返回（仓库过大、磁盘繁忙或钩子卡住），已被强制终止。',
    action: '稍后重试；若反复超时，检查仓库大小与磁盘状态。',
    retryable: true,
  },
  unknown: {
    code: 'unknown',
    title: 'git 操作失败',
    detail: 'git 返回了非零退出码，且错误信息无法归入已知类型。',
    action: '查看下方原始错误输出定位原因。',
    retryable: true,
  },
};

/** 全部错误码（顺序即 UI 空态的推荐展示顺序）。 */
export const GIT_ERROR_CODES: readonly GitErrorCode[] = [
  'git_missing',
  'unsupported_git_version',
  'not_a_repo',
  'no_head',
  'repo_corrupt',
  'index_locked',
  'timeout',
  'too_large',
  'hook_failed',
  'auth_required',
  'branch_exists',
  'ssh_unsupported',
  'unknown',
];

/** 取某个错误码的展示结论。 */
export function presentGitError(code: GitErrorCode): GitErrorPresentation {
  return PRESENTATIONS[code];
}

/**
 * 把任意抛出物收敛成错误码。
 *
 * 只认执行层自己的 `GitCommandError`；其它异常（编码错误、ENOENT 无关路径等）一律
 * 归到 `unknown` —— 但**不吞掉原始对象**，调用方拿 `error` 原文去记日志。
 */
export function toGitErrorCode(error: unknown): GitErrorCode {
  return isGitCommandError(error) ? error.code : 'unknown';
}

/** 是否为「值得让用户重试」的错误（供 UI 决定是否显示重试按钮）。 */
export function isRetryableGitError(error: unknown): boolean {
  return presentGitError(toGitErrorCode(error)).retryable;
}
