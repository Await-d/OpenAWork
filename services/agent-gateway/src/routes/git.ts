/**
 * 源代码管理（Git）路由 —— `/workspace/git/*`
 * ───────────────────────────────────────────
 *
 * 这是「源代码管理」面板在 HTTP 层的唯一边界。执行层的职责早已被 `workspace/git/*`
 * 拆干净（`executor` 跑命令、`repo` 做坐标换算、`status` 解析 porcelain、`service`
 * 出可用性结论、`write`/`patch` 做写操作），本文件只回答四件事：
 *
 *   1. **能不能做**（认证、工作区白名单、SSH 拒绝、路径安全）；
 *   2. **在哪儿做**（从 `readWorkspaceStatus` 复用 `location`，不额外 spawn `rev-parse`）；
 *   3. **串行化**（所有写操作在 `withWorktreeLock(workTree)` 内执行）；
 *   4. **怎么表达失败**（预期内的 `GitCommandError.code` → 409 + 中文可执行文案；
 *      真故障 rethrow，交给 Fastify 错误处理器记日志）。
 *
 * ### 三条刻意设计
 *
 * **ETag 是必填项，不是可选优化**。`status` 的响应体由 `createHash('sha1')` 对
 * `{branch, entries, truncated}` 求摘要得到，`If-None-Match` 命中时直接 304 空体。
 * 面板高频轮询仓库状态，没有这条路径时每次都要把上万条 `entries` 序列化一遍。
 * 摘要只覆盖这三项 —— 它们恰好是「用户能看见的状态」的全部，`repo` 只在跨仓库时
 * 变化（而工作区路径不会在一次会话里漂移），纳入只会让 ETag 在无关场景抖动。
 *
 * **SSH 会话必须被拒绝，而且要在碰 git 之前拒绝**。远端主机的仓库与本机同名路径
 * 是两个完全不同的东西（方案文档 D-?）：放行会把「远端 `/home/dev/app`」当成
 * 「本机 `/home/dev/app`」去读写。所以 `sshConnectionId` 或经
 * `resolveSshBoundSessionId` 解析出的绑定会话一律 403，且不 spawn 任何子进程 ——
 * 测试用一个「被调用即抛错」的 runner 钉住这条不变量。
 *
 * **写操作结束一律重读状态**（`respondStatus`）。客户端拿到 `{ ok: true, status }`
 * 就能直接换掉整张列表，不必再发一次 `status` 请求；反过来，如果只回 `ok: true`，
 * 前端要么自己猜新状态（会与真实索引不一致），要么多一次往返（期间可能被别的
 * 进程改动）。重读的唯一代价是一次 `git status`，换掉的是一整类「面板显示与实际
 * 不符」的缺陷。
 *
 * ### 契约与注入
 *
 * 路由表（成功响应）：
 *
 * | 方法 | 路径                     | 输入                                              | 响应                                                        |
 * | ---- | ------------------------ | ------------------------------------------------- | ----------------------------------------------------------- |
 * | GET  | `/workspace/git/status`  | `?path=`                                          | `{available:true, repo, branch, entries, etag, truncated?}`   |
 * | GET  | `/workspace/git/diff`    | `?path=&filePath=&scope=&fromRef=&toRef=`          | `{path, scope, patch, truncated?, binary?}`                   |
 * | POST | `/workspace/git/stage`   | `{path, filePaths}`                                | `{ok:true, status}`                                          |
 * | POST | `/workspace/git/unstage` | `{path, filePaths}`                                | `{ok:true, status}`                                          |
 * | POST | `/workspace/git/discard` | `{path, filePaths}`                                | `{ok:true, undo, status}`                                     |
 * | POST | `/workspace/git/discard/undo` | `{path, undoToken}`                            | `{ok:true, status}`                                          |
 * | POST | `/workspace/git/commit`  | `{path, message, amend?, allowEmpty?}`              | `{ok:true, commitHash, branch, summary, status}`              |
 * | POST | `/workspace/git/hunks`   | `{path, filePath, scope?}`                          | `{hunks, patch}`                                             |
 * | POST | `/workspace/git/hunks/stage`   | `{path, filePath, hunkIndexes}`              | `{ok:true, status}`                                          |
 * | POST | `/workspace/git/hunks/unstage` | `{path, filePath, hunkIndexes}`              | `{ok:true, status}`                                          |
 * | GET  | `/workspace/git/preflight` | `?path=`                                         | `{hasUserName, hasUserEmail, gpgSignEnabled, headExists, gitVersion}` |
 * | GET  | `/workspace/git/branches` | `?path=`                                         | `{branches, current, truncated}`                             |
 * | POST | `/workspace/git/branches/switch` | `{path, branch}`                           | `{ok:true, branch, previous, status}`                        |
 * | POST | `/workspace/git/branches/create` | `{path, branch}`                           | `{ok:true, branch, previous, status}`                        |
 * | GET  | `/workspace/git/log`      | `?path=&cursor=&limit=&filePath=`                 | `{commits, nextCursor}`                                      |
 * | GET  | `/workspace/git/blame`    | `?path=&filePath=&startLine=&endLine=`            | `{lines, clamped}`                                           |
 *
 * 执行器通过 {@link createGitRoutes} 的 `deps.runner` 注入（默认 `defaultGitRunner`）。
 * 选工厂而不是模块级 setter：setter 是进程级可变全局，并行测试互相污染；工厂把
 * 「这一份路由用哪个 runner」变成构造参数，注册点写 `app.register(createGitRoutes())`
 * 即取默认实现。
 */

import { createHash } from 'node:crypto';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';

import type { JwtPayload } from '../infra/auth.js';
import { requireAuth } from '../infra/auth.js';
import { ApiError } from '../infra/error-response.js';
import { matchesIfNoneMatch, readIfNoneMatchHeader } from '../infra/http-etag.js';
import { parseBody, parseQuery } from '../infra/parse-request.js';
import { startRequestWorkflow } from '../runtime/request-workflow.js';
import { resolveSshBoundSessionId } from '../tools/ssh-remote-execution.js';
import { createShadowGitStore, type ShadowGitStore } from '../snapshot/shadow-git-store.js';
import { logGatewayWarn } from '../infra/gateway-logger.js';
import { publishWorkspaceFilesDirty } from '../workspace/workspace-files-events-bus.js';
import { createBranch, listBranches, switchBranch } from '../workspace/git/branch.js';
import { abortOperation, readConflictState, resolveConflict } from '../workspace/git/conflict.js';
import { readFileDiff, type GitDiffScope, type GitFileDiff } from '../workspace/git/diff.js';
import { appendIgnorePaths } from '../workspace/git/gitignore.js';
import { fetchRemote, listRemotes } from '../workspace/git/remote.js';
import { readLineStats, type GitLineStats } from '../workspace/git/numstat.js';
import { readCommitFiles, readGitBlame, readGitLog } from '../workspace/git/history.js';
import { GIT_ERROR_CODES, presentGitError } from '../workspace/git/errors.js';
import { defaultGitRunner } from '../workspace/git/executor.js';
import { withWorktreeLock } from '../workspace/git/locks.js';
import { readFileHunks, stageHunks, unstageHunks, type HunkScope } from '../workspace/git/patch.js';
import { readWorkspaceStatus, type GitStatusAvailability } from '../workspace/git/service.js';
import { createDiscardUndoRegistry, type DiscardUndoRegistry } from '../workspace/git/undo.js';
import { isGitCommandError } from '../workspace/git/types.js';
import type {
  GitChangeEntry,
  GitErrorCode,
  GitLocation,
  GitRunner,
  GitStatusSnapshot,
} from '../workspace/git/types.js';
import {
  commitPaths,
  discardPaths,
  probeCommitPreflight,
  stagePaths,
  unstagePaths,
  type CommitPreflight,
  type CommitResult,
  type GitWriteContext,
} from '../workspace/git/write.js';
import {
  assertWorkspacePathSupportedByCurrentHost,
  isWorkspaceAbsolutePath,
  validateWorkspacePath,
  validateWorkspaceRelativePath,
} from '../workspace/workspace-paths.js';
import { isUserWorkspaceAccessAllowed } from './workspace.js';

// ─── 公开契约 ──────────────────────────────────────────────────────────────

/** 路由构造参数。两项都只在测试里注入，生产注册点用默认值。 */
export interface GitRouteDeps {
  /** git 执行器；缺省 `defaultGitRunner`。 */
  readonly runner?: GitRunner;
  /**
   * SSH 绑定探测；缺省 `tools/ssh-remote-execution.ts` 的 `resolveSshBoundSessionId`。
   * 单测需要在不建 SSH 服务的前提下模拟「会话已绑定远端」时替换它。
   */
  readonly resolveSshBoundSessionId?: (sessionId: string) => string | null;
  /**
   * 丢弃前快照用的影子仓库；缺省用进程内单例（与快照时间线同源）。
   * 单测注入假实现，避免为了验「撤销接线」去建真实影子仓库。
   */
  readonly shadowStore?: ShadowGitStore;
  /** 撤销登记表；缺省用进程内单例。 */
  readonly discardUndo?: DiscardUndoRegistry;
}

// ─── 常量 ──────────────────────────────────────────────────────────────────

/**
 * 用户可见文案（中文、可执行）。
 *
 * 与 `routes/workspace.ts` 的 `WORKSPACE_ERROR_MESSAGES` 保持同口径的三条（路径越界 /
 * 账号无权 / 未授权）逐字对齐：同一类拒绝在两个面板里不该有两套说法。
 */
const GIT_ROUTE_MESSAGES = {
  forbiddenPath: '工作区路径不在允许范围内。',
  userWorkspaceForbidden: '当前账号无权访问该工作区路径。',
  unauthorized: '未授权或登录已失效。',
  invalidFilePath: '目标文件路径无效：必须是工作区内的相对路径（不允许绝对路径或 ../ 越界）。',
  emptyFilePaths: '没有要操作的文件：请至少选择一个文件后重试。',
  emptyHunkIndexes: '没有要操作的代码块：请至少选择一个代码块后重试。',
  invalidHunkScope:
    '不支持的代码块比较范围；可用值：worktree-vs-index（还能暂存什么）、index-vs-head（已暂存了什么）。',
  emptyCommitMessage: '提交信息不能为空：请先填写提交说明后再提交。',
  noStagedChanges: '没有已暂存的改动可提交：请先暂存要提交的改动（或显式允许空提交）。',
  missingIdentity: '未配置 git 提交身份（user.name / user.email），请先在设置中配置后再提交。',
  gpgSignEnabled:
    '该仓库启用了 commit.gpgsign，提交需要交互式输入 GPG 口令，网关无法完成。' +
    '请在该仓库执行 `git config commit.gpgsign false` 关闭签名后重试，或改用终端完成签名提交。',
  undoUnavailable: '撤销窗口已过或凭据无效：改动已无法恢复（可在终端用 reflog / 备份找回）。',
  undoForbidden: '该撤销凭据不属于当前账号。',
  undoWorkspaceMismatch: '该撤销凭据属于另一个工作区，无法在此处撤销。',
  undoRestoreFailed: '撤销失败：无法从丢弃前的快照恢复文件内容。',
} as const;

/**
 * 「预期内」的执行层错误码 —— 恰好 10 个。
 *
 * 从 `GIT_ERROR_CODES` 派生而不是另抄一份：漏改一处时编译器不会报错，但
 * `GIT_ERROR_CODES` 是 UI 空态的唯一来源，派生能保证「新增错误码 → 自动进入映射」，
 * 而 `timeout` / `unknown` 属于执行层的环境 / 未知故障 —— 前者是瞬时争用，后者按
 * 定义就是「无法归类」，把它们压成 409 会让真正的故障失去日志（见 errors.ts 的三档语义）。
 */
const EXPECTED_GIT_ERROR_CODES: ReadonlySet<GitErrorCode> = new Set(
  GIT_ERROR_CODES.filter((code) => code !== 'timeout' && code !== 'unknown'),
);

/**
 * 执行层里「调用方输入有问题」的占位 argv。
 *
 * 分支名校验、非法分页游标这类失败**不是 git 报的错**，而是我们在 spawn 之前就拒绝
 * 了输入。它们与「git 真的失败了」有本质区别：前者该回 400 并让用户改输入，
 * 后者才该进 409 / rethrow 那套错误码映射。执行层统一用这些占位 argv 标记，
 * 路由层据此分流 —— 否则它们会落进 `unknown`，被当成真故障 rethrow 成 500。
 */
// 每个执行层模块用一个占位 argv 标记「这是调用方送错了参数」。新增模块时必须在这里
// 登记，否则它的输入错误会被当成未知故障 rethrow 成 500（本波就漏了 conflict-guard，
// 由路由用例抓出来）。
const CALLER_INPUT_GUARD_ARGV: ReadonlySet<string> = new Set([
  'branch-guard',
  'conflict-guard',
  'commit-guard',
  'gitignore-guard',
  'history-guard',
  'path-guard',
  'remote-guard',
]);

/** 该失败是否来自「输入校验」而不是「git 执行」。 */
function isCallerInputError(error: unknown): error is Error {
  if (!isGitCommandError(error)) return false;
  return error.argv.some((arg) => CALLER_INPUT_GUARD_ARGV.has(arg));
}

/** `status` 不可用的原因（从 `service.ts` 的联合类型推导，避免字面量列表漂移）。 */
type StatusUnavailableReason = Extract<GitStatusAvailability, { available: false }>['reason'];

/** `readWorkspaceStatus` 的可用分支：既有 `location`（路径换算依据）也有快照。 */
type AvailableWorkspaceStatus = Extract<GitStatusAvailability, { available: true }>;

/** 失败响应的三种外壳：状态路由 / 写操作 / 只读路由。 */
type GitErrorResponseShape = 'status' | 'operation' | 'read';

/**
 * 代码块比较范围的别名表。
 *
 * 客户端 `resolveScope` 的缺省口径是 `worktree-vs-head`（评审面板最常见的「相对上次
 * 提交改了什么」）。按块暂存没有这条轴 —— 对「还能暂存什么」而言它等价于
 * `worktree-vs-index`，映射过去比回 400 更符合用户预期（`ref-vs-ref` 没有对应语义，
 * 仍然拒绝）。
 */
const HUNK_SCOPE_ALIASES: Readonly<Record<string, HunkScope>> = {
  'worktree-vs-index': 'worktree-vs-index',
  'index-vs-head': 'index-vs-head',
  'worktree-vs-head': 'worktree-vs-index',
};

const DIFF_SCOPE_VALUES = [
  'worktree-vs-index',
  'index-vs-head',
  'worktree-vs-head',
  'ref-vs-ref',
] as const;

/**
 * 未显式下发 `scope` 时的 diff 口径。
 *
 * 与 web 客户端 `DEFAULT_GIT_DIFF_SCOPE` 取同一个值：两侧默认值一旦分叉，
 * 「同一个文件在面板与网关里看起来不一样」这类缺陷会极难定位。
 */
const DEFAULT_DIFF_SCOPE: GitDiffScope = 'worktree-vs-head';

/** 未显式下发 `scope` 时的代码块口径（「还能暂存什么」）。 */
const DEFAULT_HUNK_SCOPE: HunkScope = 'worktree-vs-index';

/**
 * 进程级撤销登记表。
 *
 * 放在模块级而不是工厂内：撤销凭据必须能跨请求找到（丢弃与撤销是两次 HTTP
 * 请求）。它是纯内存 Map、无 IO，模块加载时创建不会带来任何启动代价；
 * 测试要隔离时通过 `deps.discardUndo` 注入自己的实例。
 */
const defaultDiscardUndoRegistry: DiscardUndoRegistry = createDiscardUndoRegistry();

// ─── zod schema ────────────────────────────────────────────────────────────

/**
 * 所有 schema 都接受可选的 `sessionId` / `sshConnectionId`。
 *
 * 网关无法从 URL 判断「这个会话是不是远端绑定」，只能由客户端带上身份再在服务端
 * 判定（见 {@link isSshBoundRequest}）；不放宽字段就无从拒绝。
 */
const sshIdentitySchema = {
  sessionId: z.string().min(1).optional(),
  sshConnectionId: z.string().min(1).optional(),
};

const pathQuerySchema = z.object({ path: z.string(), ...sshIdentitySchema });

const diffQuerySchema = z.object({
  path: z.string(),
  filePath: z.string(),
  scope: z.enum(DIFF_SCOPE_VALUES).optional(),
  fromRef: z.string().optional(),
  toRef: z.string().optional(),
  ...sshIdentitySchema,
});

const filePathsBodySchema = z.object({
  path: z.string(),
  filePaths: z.array(z.string()),
  ...sshIdentitySchema,
});

const commitBodySchema = z.object({
  path: z.string(),
  message: z.string(),
  amend: z.boolean().optional(),
  allowEmpty: z.boolean().optional(),
  ...sshIdentitySchema,
});

const hunksBodySchema = z.object({
  path: z.string(),
  filePath: z.string(),
  scope: z.string().optional(),
  ...sshIdentitySchema,
});

const hunkSelectionBodySchema = z.object({
  path: z.string(),
  filePath: z.string(),
  hunkIndexes: z.array(z.number().int().nonnegative()),
  ...sshIdentitySchema,
});

/** 分支切换 / 创建：`branch` 是短名，合法性由执行层的 `assertSafeBranchName` 把关。 */
const branchBodySchema = z.object({
  path: z.string(),
  branch: z.string().min(1),
  ...sshIdentitySchema,
});

/**
 * 冲突解决：`side` 用**用户视角**（current / incoming），不用 git 的 ours / theirs。
 *
 * 原因见 `workspace/git/conflict.ts` 文件头：`--ours` / `--theirs` 在 rebase 时方向反转，
 * 把它们暴露到 HTTP 契约上，等于把「猜错不报错」的风险交给每一个调用方。
 */
const conflictResolveBodySchema = z.object({
  path: z.string(),
  filePath: z.string().min(1),
  side: z.enum(['current', 'incoming']),
  ...sshIdentitySchema,
});

/**
 * 忽略规则：`filePaths` 是**工作区相对**路径，转义与去重都在执行层完成。
 *
 * 不在 schema 里校验文件名（比如禁掉 `#` / `!`）——那些是**合法文件名**，只是写进
 * `.gitignore` 时需要转义。挡在入口只会让用户没法忽略这类文件。
 */
const ignoreBodySchema = z.object({
  path: z.string(),
  filePaths: z.array(z.string().min(1)).min(1),
  ...sshIdentitySchema,
});

/** 远程获取：`remote` 可选（只有一个远端时可省略）。 */
const fetchBodySchema = z.object({
  path: z.string(),
  remote: z.string().min(1).optional(),
  ...sshIdentitySchema,
});

/** 单提交文件清单：`ref` 必须是完整 hash（执行层只接受十六进制）。 */
const commitFilesQuerySchema = z.object({
  path: z.string(),
  ref: z.string().min(1),
  ...sshIdentitySchema,
});

/** 中止操作只需要工作区路径（操作类型由执行层探测，不接受调用方指定）。 */
const conflictAbortBodySchema = z.object({
  path: z.string(),
  ...sshIdentitySchema,
});

/** 历史分页：`cursor` 是上一页返回的 `nextCursor`，`filePath` 可选（单文件历史）。 */
const logQuerySchema = z.object({
  path: z.string(),
  cursor: z.string().optional(),
  limit: z.coerce.number().int().positive().optional(),
  filePath: z.string().optional(),
  ...sshIdentitySchema,
});

/** blame 区间：`-L start,end` 的两个边界都是 1 基行号。 */
const blameQuerySchema = z.object({
  path: z.string(),
  filePath: z.string(),
  startLine: z.coerce.number().int().positive(),
  endLine: z.coerce.number().int().positive(),
  ...sshIdentitySchema,
});

/** 撤销丢弃：`undoToken` 是 `POST /discard` 响应里下发的那一个。 */
const discardUndoBodySchema = z.object({
  path: z.string(),
  undoToken: z.string().min(1),
  ...sshIdentitySchema,
});

// ─── 工厂 ──────────────────────────────────────────────────────────────────

/**
 * 构造 Git 路由插件。
 *
 * 注册方式（ coordinator 在 `src/index.ts` 里加一行，与 `workspaceRoutes` 相邻）：
 *
 * ```ts
 * await app.register(createGitRoutes());
 * ```
 *
 * 依赖是构造参数而不是模块全局：setter 式注入会让「哪个 runner 生效」变成进程级
 * 可变状态，并行测试与热重载下都不可推理。
 */
export function createGitRoutes(deps: GitRouteDeps = {}): (app: FastifyInstance) => Promise<void> {
  const runner: GitRunner = deps.runner ?? defaultGitRunner;
  const resolveSshSession = deps.resolveSshBoundSessionId ?? resolveSshBoundSessionId;
  const shadowStore: ShadowGitStore = deps.shadowStore ?? createShadowGitStore();
  const discardUndo: DiscardUndoRegistry = deps.discardUndo ?? defaultDiscardUndoRegistry;

  /**
   * 丢弃前的整树快照。
   *
   * **失败绝不阻断丢弃**：撤销是增强能力，影子仓库不可用（git 缺失 / 目录只读 /
   * 首次 init 失败）时用户仍应能丢弃，只是这次没有撤销按钮。把 capture 的失败
   * 升级成 409 会让「一个可选的恢复能力」变成「主功能不可用」。
   */
  /**
   * 写操作成功后推一次「工作区文件变了」。
   *
   * 为什么写路由也要发：面板自己知道刚做了什么（响应里就带着新 status），但**另一个端**
   * 不知道 —— 同一账号在两台设备上开着同一个工作区时，A 端暂存，B 端要等到下一次 8s
   * 轮询才看到。这里多发一帧，B 端立刻重读（ETag 未变时是 304 空体，零成本）。
   *
   * 失败一律吞掉：广播是增强能力，绝不能让它把一次已经成功的 git 写操作变成 500。
   */
  function notifyWorkspaceFilesChanged(request: FastifyRequest, workspaceRoot: string): void {
    try {
      publishWorkspaceFilesDirty({
        reason: 'git_write',
        sessionId: null,
        userId: (request.user as JwtPayload | undefined)?.sub ?? '',
        workspaceRoot,
      });
    } catch (error) {
      logGatewayWarn('[git] 工作区变更广播失败（不影响本次写入）：', String(error));
    }
  }

  async function captureDiscardSnapshot(workspaceRoot: string): Promise<string | null> {
    try {
      if (!(await shadowStore.isAvailable())) {
        return null;
      }
      await shadowStore.init(workspaceRoot);
      return await shadowStore.capture(workspaceRoot);
    } catch (error) {
      logGatewayWarn('[git] 丢弃前快照失败，本次丢弃将不可撤销：', String(error));
      return null;
    }
  }

  // ─── 错误表达 ────────────────────────────────────────────────────────────

  /**
   * 错误码 → 用户可读长文案（标题 + 说明 + 动作）。
   *
   * `includeTitle: false` 只给「说明 + 动作」：SSH 拒绝场景下前端已经有「远端工作区
   * 不支持」的标题（`reason` 就是契约），再顶一行标题只会重复。
   */
  function formatGitErrorMessage(
    code: GitErrorCode,
    options: { readonly includeTitle?: boolean } = {},
  ): string {
    const presentation = presentGitError(code);
    const parts: string[] = [];
    if (options.includeTitle !== false) {
      parts.push(presentation.title);
    }
    parts.push(presentation.detail);
    if (presentation.action !== undefined) {
      parts.push(presentation.action);
    }
    return parts.join('\n');
  }

  /** 预期内失败的响应体。三种外壳都带 `error`：客户端统一从该字段取展示文案。 */
  function buildExpectedGitFailureBody(
    code: GitErrorCode,
    shape: GitErrorResponseShape,
  ): Record<string, unknown> {
    const message = formatGitErrorMessage(code);
    if (shape === 'status') {
      return { available: false, error: message, message, reason: code };
    }
    if (shape === 'operation') {
      return { ok: false, error: message, reason: code };
    }
    return { error: message, reason: code };
  }

  /**
   * 把「预期内」的 git 失败回成 409；返回 `null` 表示**没处理**，调用方必须 rethrow。
   *
   * 为什么不用「吞掉所有异常 + 500」：`index_locked` / `hook_failed` 这类失败用户能
   * 自行处理（等锁释放、按 hook 提示改代码），而 `unknown` 之类必须原样抛出去让
   * Fastify 错误处理器带上堆栈与请求上下文 —— 那才是排障入口。
   */
  function respondExpectedGitError(
    reply: FastifyReply,
    error: unknown,
    shape: GitErrorResponseShape,
  ): FastifyReply | null {
    // 输入校验失败优先于错误码映射：它回 400（用户改输入即可），
    // 而不是 409（仓库状态不允许）。两者的恢复动作完全不同。
    if (isCallerInputError(error)) {
      return respondBadRequest(reply, shape === 'read' ? 'read' : 'operation', error.message);
    }
    if (!isGitCommandError(error)) {
      return null;
    }
    if (!EXPECTED_GIT_ERROR_CODES.has(error.code)) {
      return null;
    }
    return reply.status(409).send(buildExpectedGitFailureBody(error.code, shape));
  }

  /** 参数级拒绝（400）：写操作带 `ok: false`，只读路由不带。 */
  function respondBadRequest(
    reply: FastifyReply,
    shape: 'operation' | 'read',
    message: string,
  ): FastifyReply {
    return shape === 'operation'
      ? reply.status(400).send({ ok: false, error: message })
      : reply.status(400).send({ error: message });
  }

  /**
   * SSH 会话拒绝（403）。
   *
   * 响应体固定 `{ available: false, reason: 'ssh_unsupported', message }` —— 即使调用方
   * 是写操作：这不是「某次写入失败」，而是「这个面板在这个会话里根本不可用」，前端
   * 据 `available: false` 整块换成空态比逐次报错更合理。`message` 取
   * `presentGitError('ssh_unsupported')` 的「说明 + 动作」（标题见 `reason`）。
   */
  function respondSshUnsupported(reply: FastifyReply): FastifyReply {
    const message = formatGitErrorMessage('ssh_unsupported', { includeTitle: false });
    return reply
      .status(403)
      .send({ available: false, error: message, message, reason: 'ssh_unsupported' });
  }

  // ─── 访问控制 ────────────────────────────────────────────────────────────

  /**
   * 服务端白名单 + 跨主机路径判定。
   *
   * 与 `routes/workspace.ts` 的同名私有函数逐行等价（它没有导出，本文件是第二个
   * 消费者）。跨主机拒绝要落成 400 而不是 403：那是「网关跑在 Windows，不认识 POSIX
   * 路径」的环境问题，不是权限问题（`assertWorkspacePathSupportedByCurrentHost` 的
   * 文案里带着恢复路径，前端靠它挂 SSH 入口）。
   */
  function validateWorkspacePathForRequest(path: string): string | null {
    if (isWorkspaceAbsolutePath(path)) {
      try {
        assertWorkspacePathSupportedByCurrentHost(path);
      } catch (error) {
        throw ApiError.badRequest(
          error instanceof Error ? error.message : '当前设备无法访问该工作区路径。',
        );
      }
    }
    return validateWorkspacePath(path);
  }

  /**
   * per-user allowlist 判定（在拒绝时**直接回包**）。
   *
   * 判定本体复用 `routes/workspace.ts` 导出的 `isUserWorkspaceAccessAllowed`：口径
   * 只有一份，批量删除端点与本文件不会各自漂移（那条函数存在的原因正是「拒绝时会
   * 立刻 send，循环里没法汇总」）。
   */
  function checkUserWorkspaceAccess(
    request: FastifyRequest,
    reply: FastifyReply,
    safePath: string,
  ): boolean {
    if (isUserWorkspaceAccessAllowed(request, safePath)) {
      return true;
    }
    const user = request.user as JwtPayload | undefined;
    if (!user?.sub) {
      reply.status(401).send({ error: GIT_ROUTE_MESSAGES.unauthorized });
      return false;
    }
    reply.status(403).send({ error: GIT_ROUTE_MESSAGES.userWorkspaceForbidden });
    return false;
  }

  /**
   * 路径安全闸：白名单 → 跨主机 → 用户 allowlist。
   *
   * 返回 `null` 表示**已经回包**，调用方必须原样 `return reply`；返回字符串则是可
   * 用于后续 git 调用的绝对路径。
   */
  function authorizeWorkspacePath(
    request: FastifyRequest,
    reply: FastifyReply,
    rawPath: string,
  ): string | null {
    const safePath = validateWorkspacePathForRequest(rawPath);
    if (safePath === null) {
      reply.status(403).send({ error: GIT_ROUTE_MESSAGES.forbiddenPath });
      return null;
    }
    if (!checkUserWorkspaceAccess(request, reply, safePath)) {
      return null;
    }
    return safePath;
  }

  // ─── SSH 判定 ────────────────────────────────────────────────────────────

  /**
   * 该请求是否来自远端（SSH）绑定会话。
   *
   * 两条独立判据，任一命中即拒绝：
   *  - 显式 `sshConnectionId`（草稿会话尚无 sessionId，只能给连接 id）；
   *  - `sessionId` 经 `resolveSshBoundSessionId` 沿父链解析出绑定（客户端对本地会话
   *    也会带 sessionId，因此不能「带了就拒」，必须真的解析出绑定）。
   */
  function isSshBoundRequest(identity: {
    readonly sessionId?: string | undefined;
    readonly sshConnectionId?: string | undefined;
  }): boolean {
    if ((identity.sshConnectionId ?? '').trim().length > 0) {
      return true;
    }
    const sessionId = (identity.sessionId ?? '').trim();
    if (sessionId.length === 0) {
      return false;
    }
    return resolveSshSession(sessionId) !== null;
  }

  // ─── 路径参数校验 ────────────────────────────────────────────────────────

  /**
   * 文件路径归一：只接受**工作区相对**且不越界的路径。
   *
   * 三层拒绝，缺一层都会留下绕过：
   *  1. 空 / 纯空白 —— 空路径等于「整个工作区」，本层只做文件级操作；
   *  2. 绝对路径（POSIX `/`、Windows `X:\`、UNC `\\`）—— `path.resolve(root, abs)`
   *     会直接跳到绝对位置，单靠 `validateWorkspaceRelativePath` 的包含判定不够直观；
   *  3. 任何 `..` 段 —— 显式拒绝而不是「解析后仍在根内就放行」，因为
   *     `sub/../../x` 这类写法一旦被解析通过，阅读代码的人很难确认它真的没越界。
   *
   * 通过后仍交给 `validateWorkspaceRelativePath` 出规范化结果（`./a//b` → `a/b`），
   * 保证下游 `toRepoRelativePath` 拿到的是干净路径。
   */
  function sanitizeWorkspaceRelativePath(workspaceRoot: string, filePath: string): string | null {
    const trimmed = filePath.trim();
    if (trimmed.length === 0) {
      return null;
    }
    if (/^(?:[A-Za-z]:[\\/]|[\\/])/.test(trimmed)) {
      return null;
    }
    if (trimmed.split(/[\\/]+/).includes('..')) {
      return null;
    }
    const normalized = validateWorkspaceRelativePath(workspaceRoot, trimmed);
    if (normalized === null || normalized.length === 0) {
      return null;
    }
    return normalized;
  }

  /**
   * 批量文件路径归一（去重、保序）。
   *
   * 空数组直接 400：`stagePaths` 对空数组是静默 no-op，而「点了暂存却什么都没发生、
   * 面板还回了个 200」是最难被用户理解的一类假成功。
   */
  function sanitizeFilePaths(
    reply: FastifyReply,
    workspaceRoot: string,
    rawFilePaths: readonly string[],
  ): string[] | null {
    if (rawFilePaths.length === 0) {
      reply.status(400).send({ ok: false, error: GIT_ROUTE_MESSAGES.emptyFilePaths });
      return null;
    }
    const seen = new Set<string>();
    const sanitized: string[] = [];
    for (const rawFilePath of rawFilePaths) {
      const relativePath = sanitizeWorkspaceRelativePath(workspaceRoot, rawFilePath);
      if (relativePath === null) {
        reply.status(400).send({
          ok: false,
          error: `${GIT_ROUTE_MESSAGES.invalidFilePath}（收到 "${rawFilePath}"）`,
        });
        return null;
      }
      if (seen.has(relativePath)) {
        continue;
      }
      seen.add(relativePath);
      sanitized.push(relativePath);
    }
    return sanitized;
  }

  // ─── 状态读取与响应 ──────────────────────────────────────────────────────

  /**
   * 状态读取的三种结局。
   *
   * `responded` 表示**已经回包**（预期内失败的 409 或不可用的 409/200 由调用方按
   * 场景决定，见下），调用方直接 `return reply` 即可。
   */
  type StatusReadOutcome =
    | { readonly kind: 'available'; readonly availability: AvailableWorkspaceStatus }
    | {
        readonly kind: 'unavailable';
        readonly reason: StatusUnavailableReason;
        readonly message: string;
      }
    | { readonly kind: 'responded' };

  /**
   * 读一次状态，并把「预期内的执行层失败」落成 409。
   *
   * 不在这里决定「不可用」怎么表达：`available: false` 对 `GET /status` 是 200
   * （产品空态），对写操作是 409（拿不到 `location` 就无从写）。形态由调用方选。
   */
  async function readStatusOutcome(
    reply: FastifyReply,
    workspaceRoot: string,
  ): Promise<StatusReadOutcome> {
    try {
      const availability = await readWorkspaceStatus(workspaceRoot, undefined, { runner });
      if (!availability.available) {
        return { kind: 'unavailable', message: availability.message, reason: availability.reason };
      }
      return { kind: 'available', availability };
    } catch (error) {
      if (!isGitCommandError(error) || !EXPECTED_GIT_ERROR_CODES.has(error.code)) {
        throw error;
      }
      reply.status(409).send(buildExpectedGitFailureBody(error.code, 'status'));
      return { kind: 'responded' };
    }
  }

  /**
   * 取 `location`（写操作与 diff 都需要它做「工作区 → 仓库根」换算）。
   *
   * 复用 `readWorkspaceStatus` 已经算出的 `location`，**不**再跑一次
   * `rev-parse`：两次 spawn 之间仓库可能被 checkout / re-init，第二次拿到的前缀未必
   * 与本次 `status` 同源（`service.ts` 的注释记录了这个取舍）。
   */
  async function requireLocation(
    reply: FastifyReply,
    workspaceRoot: string,
    shape: 'operation' | 'read',
  ): Promise<GitLocation | null> {
    const outcome = await readStatusOutcome(reply, workspaceRoot);
    if (outcome.kind === 'available') {
      return outcome.availability.location;
    }
    if (outcome.kind === 'unavailable') {
      if (shape === 'operation') {
        reply.status(409).send({ ok: false, error: outcome.message, reason: outcome.reason });
      } else {
        reply.status(409).send({ error: outcome.message, reason: outcome.reason });
      }
    }
    return null;
  }

  /**
   * 状态响应的**唯一**装配点：`GET /status` 与每条写操作都走这里。
   *
   * 三件事只在这里做一次：ETag 计算、`If-None-Match` 命中判断、`repo` 字段摊平。
   * 写操作多传 `wrapOk: true`（外壳 `{ ok: true, …extra, status }`）与 `extra`
   * （提交结果里的 hash / branch / summary）；`GET /status` 传 `ifNoneMatch` 拿 304。
   *
   * 写操作**不**参与 304：`HEAD` 之外的写请求带条件头没有语义，且客户端拿不到
   * 响应体会没法刷新列表。因此 304 分支只在 `wrapOk !== true` 时进入。
   */
  async function respondStatus(
    reply: FastifyReply,
    workspaceRoot: string,
    options: {
      readonly ifNoneMatch?: string | undefined;
      readonly wrapOk?: boolean;
      readonly extra?: Readonly<Record<string, unknown>>;
    } = {},
  ): Promise<FastifyReply> {
    const outcome = await readStatusOutcome(reply, workspaceRoot);
    if (outcome.kind === 'responded') {
      return reply;
    }
    if (outcome.kind === 'unavailable') {
      const unavailable = {
        available: false,
        message: outcome.message,
        reason: outcome.reason,
      };
      if (options.wrapOk === true) {
        return reply.status(200).send({ ok: true, ...options.extra, status: unavailable });
      }
      return reply.status(200).send(unavailable);
    }

    const { availability } = outcome;
    const etag = computeStatusEtag(availability.status);
    reply.header('ETag', etag);
    if (
      options.wrapOk !== true &&
      options.ifNoneMatch !== undefined &&
      matchesIfNoneMatch(options.ifNoneMatch, etag)
    ) {
      // 304 必须不带响应体：任何内容都会让「条件请求」退化成一次全量传输。
      return reply.status(304).send();
    }

    //
    // 行数在 `status` 之后**按需**叠加：`git status` 只回答「哪些文件变了」，
    // 「变了多少行」要另跑 `diff --numstat`。没有变更时 `readLineStats` 直接返回
    // 空 Map、不 spawn 进程，所以干净工作区的代价是 0。
    //
    // 失败一律吞掉：行数是**列表上的辅助信息**，拿不到就不显示，绝不能因为它
    // 让整次 status 变成错误（用户连文件列表都看不到，代价远大于收益）。
    const stats = await readLineStats(
      { location: availability.location, runner },
      {
        untrackedPaths: availability.status.entries
          .filter((entry) => entry.worktree === 'untracked')
          .map((entry) => entry.path),
        workspacePaths: availability.status.entries.map((entry) => entry.path),
      },
    ).catch(() => new Map());
    const payload = buildStatusPayload(availability, etag, stats);
    if (options.wrapOk === true) {
      return reply.status(200).send({ ok: true, ...options.extra, status: payload });
    }
    return reply.status(200).send(payload);
  }

  // ─── 路由 ────────────────────────────────────────────────────────────────

  return async function gitRoutes(app: FastifyInstance): Promise<void> {
    /**
     * GET /workspace/git/status?path=
     *
     * `available: false`（不是仓库 / 没装 git / 版本过低 / 超时）落 200 —— 那是产品
     * 空态，前端据 `reason` 给「在该目录执行 git init」之类的指引，绝不能是 500。
     */
    app.get(
      '/workspace/git/status',
      { preHandler: requireAuth },
      async (request: FastifyRequest, reply: FastifyReply) => {
        const { step, child } = startRequestWorkflow(request, 'git.status');

        const parseStep = child('parse-query');
        const parsed = parseQuery(pathQuerySchema, request.query);
        parseStep.succeed();

        const sshStep = child('ssh-guard');
        if (isSshBoundRequest(parsed)) {
          sshStep.fail('ssh unsupported');
          step.fail('ssh unsupported');
          return respondSshUnsupported(reply);
        }
        sshStep.succeed();

        const pathStep = child('path-safety');
        const workspaceRoot = authorizeWorkspacePath(request, reply, parsed.path);
        if (workspaceRoot === null) {
          pathStep.fail('forbidden path');
          step.fail('forbidden path');
          return reply;
        }
        pathStep.succeed();

        const response = await respondStatus(reply, workspaceRoot, {
          ifNoneMatch: readIfNoneMatchHeader(request.headers),
        });
        step.succeed(undefined, { statusCode: reply.statusCode });
        return response;
      },
    );

    /**
     * GET /workspace/git/diff?path=&filePath=&scope=&fromRef=&toRef=
     *
     * 四条比较轴原样透给 `readFileDiff`（`worktree-vs-index` = 还有哪些没暂存、
     * `index-vs-head` = 下次提交会带上什么、`worktree-vs-head` = 相对上次提交的净改动、
     * `ref-vs-ref` = 两个提交之间）。D-4 的根因就是「比较哪两侧」从未被表达，
     * 这里把它做成必达的入参而不是服务端猜测。
     */
    app.get(
      '/workspace/git/diff',
      { preHandler: requireAuth },
      async (request: FastifyRequest, reply: FastifyReply) => {
        const { step, child } = startRequestWorkflow(request, 'git.diff');

        const parseStep = child('parse-query');
        const parsed = parseQuery(diffQuerySchema, request.query);
        parseStep.succeed();

        const sshStep = child('ssh-guard');
        if (isSshBoundRequest(parsed)) {
          sshStep.fail('ssh unsupported');
          step.fail('ssh unsupported');
          return respondSshUnsupported(reply);
        }
        sshStep.succeed();

        const pathStep = child('path-safety');
        const workspaceRoot = authorizeWorkspacePath(request, reply, parsed.path);
        if (workspaceRoot === null) {
          pathStep.fail('forbidden path');
          step.fail('forbidden path');
          return reply;
        }
        pathStep.succeed();

        const fileStep = child('file-path');
        const relativeFilePath = sanitizeWorkspaceRelativePath(workspaceRoot, parsed.filePath);
        if (relativeFilePath === null) {
          fileStep.fail('invalid filePath');
          step.fail('invalid filePath');
          return respondBadRequest(
            reply,
            'read',
            `${GIT_ROUTE_MESSAGES.invalidFilePath}（收到 "${parsed.filePath}"）`,
          );
        }
        fileStep.succeed();

        const location = await requireLocation(reply, workspaceRoot, 'read');
        if (location === null) {
          step.fail('status unavailable');
          return reply;
        }

        const scope: GitDiffScope = parsed.scope ?? DEFAULT_DIFF_SCOPE;
        const diffStep = child('read-diff', undefined, { scope });
        let diff: GitFileDiff;
        try {
          diff = await readFileDiff(runner, location, {
            path: relativeFilePath,
            scope,
            ...(parsed.fromRef !== undefined ? { fromRef: parsed.fromRef } : {}),
            ...(parsed.toRef !== undefined ? { toRef: parsed.toRef } : {}),
          });
        } catch (error) {
          const handled = respondExpectedGitError(reply, error, 'read');
          if (handled === null) {
            throw error;
          }
          diffStep.fail('git error');
          step.fail('git error');
          return handled;
        }

        diffStep.succeed(undefined, { patchLength: diff.patch.length });
        step.succeed(undefined, { patchLength: diff.patch.length, scope });
        return reply.send(diff);
      },
    );

    /**
     * POST /workspace/git/stage —— 暂存（整文件）。
     *
     * `filePaths` 原样批量透给 `stagePaths`：它内部一次 `git add` 处理整批，逐文件
     * spawn 会在上千条改动时拖死事件循环。
     */
    app.post(
      '/workspace/git/stage',
      { preHandler: requireAuth },
      async (request: FastifyRequest, reply: FastifyReply) => {
        const { step, child } = startRequestWorkflow(request, 'git.stage');

        const parseStep = child('parse-body');
        const parsed = parseBody(filePathsBodySchema, request.body);
        parseStep.succeed();

        const sshStep = child('ssh-guard');
        if (isSshBoundRequest(parsed)) {
          sshStep.fail('ssh unsupported');
          step.fail('ssh unsupported');
          return respondSshUnsupported(reply);
        }
        sshStep.succeed();

        const pathStep = child('path-safety');
        const workspaceRoot = authorizeWorkspacePath(request, reply, parsed.path);
        if (workspaceRoot === null) {
          pathStep.fail('forbidden path');
          step.fail('forbidden path');
          return reply;
        }
        pathStep.succeed();

        const filesStep = child('file-paths');
        const filePaths = sanitizeFilePaths(reply, workspaceRoot, parsed.filePaths);
        if (filePaths === null) {
          filesStep.fail('invalid filePaths');
          step.fail('invalid filePaths');
          return reply;
        }
        filesStep.succeed(undefined, { files: filePaths.length });

        const location = await requireLocation(reply, workspaceRoot, 'operation');
        if (location === null) {
          step.fail('status unavailable');
          return reply;
        }

        const ctx: GitWriteContext = { location, runner };
        const writeStep = child('stage');
        try {
          await withWorktreeLock(location.workTree, async () => {
            await stagePaths(ctx, filePaths);
          });
        } catch (error) {
          const handled = respondExpectedGitError(reply, error, 'operation');
          if (handled === null) {
            throw error;
          }
          writeStep.fail('git error');
          step.fail('git error');
          return handled;
        }
        writeStep.succeed(undefined, { files: filePaths.length });
        // 让另一个端（同账号另一台设备）立刻重读；本端已经拿到响应里的新 status，
        // 但广播是 user 级的，发出去自己也会收到 —— 客户端按 workspaceRoot 过滤后
        // 走一次 ETag 条件请求，未变化时是 304 空体。
        notifyWorkspaceFilesChanged(request, workspaceRoot);

        const response = await respondStatus(reply, workspaceRoot, { wrapOk: true });
        step.succeed(undefined, { files: filePaths.length });
        return response;
      },
    );

    /** POST /workspace/git/unstage —— 取消暂存（不动工作区内容）。 */
    app.post(
      '/workspace/git/unstage',
      { preHandler: requireAuth },
      async (request: FastifyRequest, reply: FastifyReply) => {
        const { step, child } = startRequestWorkflow(request, 'git.unstage');

        const parseStep = child('parse-body');
        const parsed = parseBody(filePathsBodySchema, request.body);
        parseStep.succeed();

        const sshStep = child('ssh-guard');
        if (isSshBoundRequest(parsed)) {
          sshStep.fail('ssh unsupported');
          step.fail('ssh unsupported');
          return respondSshUnsupported(reply);
        }
        sshStep.succeed();

        const pathStep = child('path-safety');
        const workspaceRoot = authorizeWorkspacePath(request, reply, parsed.path);
        if (workspaceRoot === null) {
          pathStep.fail('forbidden path');
          step.fail('forbidden path');
          return reply;
        }
        pathStep.succeed();

        const filesStep = child('file-paths');
        const filePaths = sanitizeFilePaths(reply, workspaceRoot, parsed.filePaths);
        if (filePaths === null) {
          filesStep.fail('invalid filePaths');
          step.fail('invalid filePaths');
          return reply;
        }
        filesStep.succeed(undefined, { files: filePaths.length });

        const location = await requireLocation(reply, workspaceRoot, 'operation');
        if (location === null) {
          step.fail('status unavailable');
          return reply;
        }

        const ctx: GitWriteContext = { location, runner };
        const writeStep = child('unstage');
        try {
          await withWorktreeLock(location.workTree, async () => {
            await unstagePaths(ctx, filePaths);
          });
        } catch (error) {
          const handled = respondExpectedGitError(reply, error, 'operation');
          if (handled === null) {
            throw error;
          }
          writeStep.fail('git error');
          step.fail('git error');
          return handled;
        }
        writeStep.succeed(undefined, { files: filePaths.length });
        // 让另一个端（同账号另一台设备）立刻重读；本端已经拿到响应里的新 status，
        // 但广播是 user 级的，发出去自己也会收到 —— 客户端按 workspaceRoot 过滤后
        // 走一次 ETag 条件请求，未变化时是 304 空体。
        notifyWorkspaceFilesChanged(request, workspaceRoot);

        const response = await respondStatus(reply, workspaceRoot, { wrapOk: true });
        step.succeed(undefined, { files: filePaths.length });
        return response;
      },
    );

    /** POST /workspace/git/discard —— 丢弃工作区改动（不可撤销，前端负责二次确认）。 */
    app.post(
      '/workspace/git/discard',
      { preHandler: requireAuth },
      async (request: FastifyRequest, reply: FastifyReply) => {
        const { step, child } = startRequestWorkflow(request, 'git.discard');

        const parseStep = child('parse-body');
        const parsed = parseBody(filePathsBodySchema, request.body);
        parseStep.succeed();

        const sshStep = child('ssh-guard');
        if (isSshBoundRequest(parsed)) {
          sshStep.fail('ssh unsupported');
          step.fail('ssh unsupported');
          return respondSshUnsupported(reply);
        }
        sshStep.succeed();

        const pathStep = child('path-safety');
        const workspaceRoot = authorizeWorkspacePath(request, reply, parsed.path);
        if (workspaceRoot === null) {
          pathStep.fail('forbidden path');
          step.fail('forbidden path');
          return reply;
        }
        pathStep.succeed();

        const filesStep = child('file-paths');
        const filePaths = sanitizeFilePaths(reply, workspaceRoot, parsed.filePaths);
        if (filePaths === null) {
          filesStep.fail('invalid filePaths');
          step.fail('invalid filePaths');
          return reply;
        }
        filesStep.succeed(undefined, { files: filePaths.length });

        const location = await requireLocation(reply, workspaceRoot, 'operation');
        if (location === null) {
          step.fail('status unavailable');
          return reply;
        }

        const ctx: GitWriteContext = { location, runner };
        const writeStep = child('discard');
        // 撤销凭据：`null` 表示这次没有快照（影子仓库不可用），前端据此不渲染撤销按钮。
        let undo: { readonly token: string; readonly expiresAt: string } | null = null;
        try {
          await withWorktreeLock(location.workTree, async () => {
            // 顺序不能反：先 capture 再 discard，否则拍到的是「已经被丢弃」的状态。
            const treeHash = await captureDiscardSnapshot(workspaceRoot);
            await discardPaths(ctx, filePaths);
            if (treeHash !== null) {
              const userId = (request.user as JwtPayload | undefined)?.sub ?? '';
              const snapshot = discardUndo.register({
                workspaceRoot,
                treeHash,
                filePaths,
                userId,
              });
              undo = {
                token: snapshot.undoToken,
                expiresAt: new Date(snapshot.expiresAtMs).toISOString(),
              };
            }
          });
        } catch (error) {
          const handled = respondExpectedGitError(reply, error, 'operation');
          if (handled === null) {
            throw error;
          }
          writeStep.fail('git error');
          step.fail('git error');
          return handled;
        }
        writeStep.succeed(undefined, { files: filePaths.length, undo: undo !== null });
        // 让另一个端（同账号另一台设备）立刻重读；本端已经拿到响应里的新 status，
        // 但广播是 user 级的，发出去自己也会收到 —— 客户端按 workspaceRoot 过滤后
        // 走一次 ETag 条件请求，未变化时是 304 空体。
        notifyWorkspaceFilesChanged(request, workspaceRoot);

        const response = await respondStatus(reply, workspaceRoot, {
          wrapOk: true,
          extra: { undo },
        });
        step.succeed(undefined, { files: filePaths.length, undo: undo !== null });
        return response;
      },
    );

    /**
     * POST /workspace/git/discard/undo —— 撤销上一次丢弃（60 秒窗口）。
     *
     * 快照来自丢弃前的影子仓库整树 hash；这里用 `restoreSelective` 只把**那一次**
     * 被丢弃的文件放回去，不动工作区其它内容。
     *
     * 三种失败各有明确语义（`undo.ts` 的 `take` 已按此分类）：
     *  - 过期 / 不存在 → 400「窗口已过」；
     *  - 凭据不属于当前账号 → 403；
     *  - 凭据属于另一个工作区 → 400。
     *
     * 越权与工作区不匹配**不消耗**凭据：一次错误的请求不该把本人的撤销机会清掉。
     */
    app.post(
      '/workspace/git/discard/undo',
      { preHandler: requireAuth },
      async (request: FastifyRequest, reply: FastifyReply) => {
        const { step, child } = startRequestWorkflow(request, 'git.discard.undo');

        const parseStep = child('parse-body');
        const parsed = parseBody(discardUndoBodySchema, request.body);
        parseStep.succeed();

        const sshStep = child('ssh-guard');
        if (isSshBoundRequest(parsed)) {
          sshStep.fail('ssh unsupported');
          step.fail('ssh unsupported');
          return respondSshUnsupported(reply);
        }
        sshStep.succeed();

        const pathStep = child('path-safety');
        const workspaceRoot = authorizeWorkspacePath(request, reply, parsed.path);
        if (workspaceRoot === null) {
          pathStep.fail('forbidden path');
          step.fail('forbidden path');
          return reply;
        }
        pathStep.succeed();

        const userId = (request.user as JwtPayload | undefined)?.sub ?? '';
        const undoStep = child('resolve-undo');
        const taken = discardUndo.take({
          undoToken: parsed.undoToken,
          userId,
          workspaceRoot,
        });
        if (taken.kind === 'forbidden') {
          undoStep.fail('undo forbidden');
          step.fail('undo forbidden');
          return reply.status(403).send({ ok: false, error: GIT_ROUTE_MESSAGES.undoForbidden });
        }
        if (taken.kind === 'workspace_mismatch') {
          undoStep.fail('undo workspace mismatch');
          step.fail('undo workspace mismatch');
          return respondBadRequest(reply, 'operation', GIT_ROUTE_MESSAGES.undoWorkspaceMismatch);
        }
        if (taken.kind !== 'ok') {
          // `missing` 与 `expired` 对用户是同一件事：这次撤销已经不可用了。
          undoStep.fail('undo unavailable');
          step.fail('undo unavailable');
          return respondBadRequest(reply, 'operation', GIT_ROUTE_MESSAGES.undoUnavailable);
        }
        undoStep.succeed(undefined, { files: taken.snapshot.filePaths.length });

        const location = await requireLocation(reply, workspaceRoot, 'operation');
        if (location === null) {
          step.fail('status unavailable');
          return reply;
        }

        const restoreStep = child('restore-snapshot');
        try {
          await withWorktreeLock(location.workTree, async () => {
            await shadowStore.restoreSelective(
              workspaceRoot,
              taken.snapshot.treeHash,
              [...taken.snapshot.filePaths],
              { deleteMissing: true },
            );
          });
        } catch (error) {
          restoreStep.fail('restore failed');
          step.fail('restore failed');
          logGatewayWarn('[git] 撤销丢弃失败：', String(error));
          return reply.status(500).send({ ok: false, error: GIT_ROUTE_MESSAGES.undoRestoreFailed });
        }
        restoreStep.succeed(undefined, { files: taken.snapshot.filePaths.length });
        // 让另一个端（同账号另一台设备）立刻重读；本端已经拿到响应里的新 status，
        // 但广播是 user 级的，发出去自己也会收到 —— 客户端按 workspaceRoot 过滤后
        // 走一次 ETag 条件请求，未变化时是 304 空体。
        notifyWorkspaceFilesChanged(request, workspaceRoot);

        const response = await respondStatus(reply, workspaceRoot, { wrapOk: true });
        step.succeed(undefined, { files: taken.snapshot.filePaths.length });
        return response;
      },
    );

    /**
     * POST /workspace/git/commit —— 创建提交。
     *
     * 前置检查刻意放在**提交之前**，且三道都要给可执行文案：
     *
     *  1. 提交信息为空 → 400（`--cleanup=strip` 下 git 会拒绝，提前拦掉更好读）；
     *  2. 没有已暂存的改动 → 400。守卫看的是状态快照里的 index 列，而不是交给
     *     `commitPaths` 的那道「stagedPaths 为空」抛错 —— 后者落在 `unknown` 错误码上，
     *     会被当成真故障 rethrow 成 500（面板只能显示「服务器错误」）；
     *  3. 身份缺失 / 开启 GPG 签名 → 400。前者是 `fatal: unable to auto-detect email
     *     address` 的人话版本；后者网关根本没法完成（需要交互式口令）。
     *
     * 三道检查与提交本身放在同一把锁里：两次 spawn 之间索引可能被并发写，那样
     * 「检查通过」与「实际提交」就不是同一个仓库状态了。
     */
    app.post(
      '/workspace/git/commit',
      { preHandler: requireAuth },
      async (request: FastifyRequest, reply: FastifyReply) => {
        const { step, child } = startRequestWorkflow(request, 'git.commit');

        const parseStep = child('parse-body');
        const parsed = parseBody(commitBodySchema, request.body);
        parseStep.succeed();

        const sshStep = child('ssh-guard');
        if (isSshBoundRequest(parsed)) {
          sshStep.fail('ssh unsupported');
          step.fail('ssh unsupported');
          return respondSshUnsupported(reply);
        }
        sshStep.succeed();

        const pathStep = child('path-safety');
        const workspaceRoot = authorizeWorkspacePath(request, reply, parsed.path);
        if (workspaceRoot === null) {
          pathStep.fail('forbidden path');
          step.fail('forbidden path');
          return reply;
        }
        pathStep.succeed();

        const messageStep = child('commit-message');
        if (parsed.message.trim().length === 0) {
          messageStep.fail('empty message');
          step.fail('empty message');
          return respondBadRequest(reply, 'operation', GIT_ROUTE_MESSAGES.emptyCommitMessage);
        }
        messageStep.succeed();

        const outcome = await readStatusOutcome(reply, workspaceRoot);
        if (outcome.kind === 'responded') {
          step.fail('status unavailable');
          return reply;
        }
        if (outcome.kind === 'unavailable') {
          step.fail('status unavailable');
          return reply
            .status(409)
            .send({ ok: false, error: outcome.message, reason: outcome.reason });
        }

        const location = outcome.availability.location;
        const stagedPaths = outcome.availability.status.entries
          .filter(isStagedEntry)
          .map((entry) => entry.path);
        const allowEmpty = parsed.allowEmpty === true;
        const amend = parsed.amend === true;
        // `--amend` 不需要暂存内容：只改写提交信息 / 补进未暂存内容都是合法用法。
        if (stagedPaths.length === 0 && !allowEmpty && !amend) {
          step.fail('nothing staged');
          return respondBadRequest(reply, 'operation', GIT_ROUTE_MESSAGES.noStagedChanges);
        }

        const ctx: GitWriteContext = { location, runner };
        const writeStep = child('commit', undefined, { staged: stagedPaths.length });
        type CommitAttempt =
          | { readonly kind: 'ok'; readonly commit: CommitResult }
          | { readonly kind: 'identity' }
          | { readonly kind: 'gpg' };

        let attempt: CommitAttempt;
        try {
          attempt = await withWorktreeLock(location.workTree, async (): Promise<CommitAttempt> => {
            const preflight: CommitPreflight = await probeCommitPreflight(ctx);
            if (!preflight.hasUserName || !preflight.hasUserEmail) {
              return { kind: 'identity' };
            }
            if (preflight.gpgSignEnabled) {
              return { kind: 'gpg' };
            }
            const commit = await commitPaths(
              ctx,
              {
                message: parsed.message,
                ...(amend ? { amend: true } : {}),
                ...(allowEmpty ? { allowEmpty: true } : {}),
              },
              stagedPaths,
            );
            return { commit, kind: 'ok' };
          });
        } catch (error) {
          const handled = respondExpectedGitError(reply, error, 'operation');
          if (handled === null) {
            throw error;
          }
          writeStep.fail('git error');
          step.fail('git error');
          return handled;
        }

        if (attempt.kind === 'identity') {
          writeStep.fail('commit identity missing');
          step.fail('commit identity missing');
          return respondBadRequest(reply, 'operation', GIT_ROUTE_MESSAGES.missingIdentity);
        }
        if (attempt.kind === 'gpg') {
          writeStep.fail('commit signing enabled');
          step.fail('commit signing enabled');
          return respondBadRequest(reply, 'operation', GIT_ROUTE_MESSAGES.gpgSignEnabled);
        }
        writeStep.succeed(undefined, { commitHash: attempt.commit.commitHash });
        // 让另一个端（同账号另一台设备）立刻重读；本端已经拿到响应里的新 status，
        // 但广播是 user 级的，发出去自己也会收到 —— 客户端按 workspaceRoot 过滤后
        // 走一次 ETag 条件请求，未变化时是 304 空体。
        notifyWorkspaceFilesChanged(request, workspaceRoot);

        const response = await respondStatus(reply, workspaceRoot, {
          wrapOk: true,
          extra: {
            branch: attempt.commit.branch,
            commitHash: attempt.commit.commitHash,
            summary: attempt.commit.summary,
          },
        });
        step.succeed(undefined, { commitHash: attempt.commit.commitHash });
        return response;
      },
    );

    /**
     * POST /workspace/git/hunks —— 把一个文件的 diff 切成可逐块暂存的列表。
     *
     * 只读（不写索引），因此不加锁；`patch` 一并返回，前端渲染代码块时无需再拉一次
     * diff（两次调用之间文件可能被改动，拼出来的行号会错位）。
     */
    app.post(
      '/workspace/git/hunks',
      { preHandler: requireAuth },
      async (request: FastifyRequest, reply: FastifyReply) => {
        const { step, child } = startRequestWorkflow(request, 'git.hunks');

        const parseStep = child('parse-body');
        const parsed = parseBody(hunksBodySchema, request.body);
        parseStep.succeed();

        const sshStep = child('ssh-guard');
        if (isSshBoundRequest(parsed)) {
          sshStep.fail('ssh unsupported');
          step.fail('ssh unsupported');
          return respondSshUnsupported(reply);
        }
        sshStep.succeed();

        const pathStep = child('path-safety');
        const workspaceRoot = authorizeWorkspacePath(request, reply, parsed.path);
        if (workspaceRoot === null) {
          pathStep.fail('forbidden path');
          step.fail('forbidden path');
          return reply;
        }
        pathStep.succeed();

        const fileStep = child('file-path');
        const relativeFilePath = sanitizeWorkspaceRelativePath(workspaceRoot, parsed.filePath);
        if (relativeFilePath === null) {
          fileStep.fail('invalid filePath');
          step.fail('invalid filePath');
          return respondBadRequest(
            reply,
            'read',
            `${GIT_ROUTE_MESSAGES.invalidFilePath}（收到 "${parsed.filePath}"）`,
          );
        }
        fileStep.succeed();

        const scope = resolveHunkScope(parsed.scope);
        if (scope === null) {
          step.fail('invalid scope');
          return respondBadRequest(reply, 'read', GIT_ROUTE_MESSAGES.invalidHunkScope);
        }

        const location = await requireLocation(reply, workspaceRoot, 'read');
        if (location === null) {
          step.fail('status unavailable');
          return reply;
        }

        const ctx: GitWriteContext = { location, runner };
        const readStep = child('read-hunks', undefined, { scope });
        let hunks: Awaited<ReturnType<typeof readFileHunks>>;
        try {
          hunks = await readFileHunks(ctx, relativeFilePath, scope);
        } catch (error) {
          const handled = respondExpectedGitError(reply, error, 'read');
          if (handled === null) {
            throw error;
          }
          readStep.fail('git error');
          step.fail('git error');
          return handled;
        }

        readStep.succeed(undefined, { hunks: hunks.hunks.length });
        step.succeed(undefined, { hunks: hunks.hunks.length, scope });
        return reply.send({ hunks: hunks.hunks, patch: hunks.patch });
      },
    );

    /**
     * POST /workspace/git/hunks/stage —— 只暂存选中的代码块（VS Code 的「暂存此块」）。
     *
     * `hunkIndexes` 只在**刚读到的那份 patch** 内有效：`patch.ts` 会在锁内重新读一次
     * patch 再校验下标，过期下标会显式失败而不是悄悄把改动打到别的位置。
     */
    app.post(
      '/workspace/git/hunks/stage',
      { preHandler: requireAuth },
      async (request: FastifyRequest, reply: FastifyReply) => {
        const { step, child } = startRequestWorkflow(request, 'git.hunks.stage');

        const parseStep = child('parse-body');
        const parsed = parseBody(hunkSelectionBodySchema, request.body);
        parseStep.succeed();

        const sshStep = child('ssh-guard');
        if (isSshBoundRequest(parsed)) {
          sshStep.fail('ssh unsupported');
          step.fail('ssh unsupported');
          return respondSshUnsupported(reply);
        }
        sshStep.succeed();

        const pathStep = child('path-safety');
        const workspaceRoot = authorizeWorkspacePath(request, reply, parsed.path);
        if (workspaceRoot === null) {
          pathStep.fail('forbidden path');
          step.fail('forbidden path');
          return reply;
        }
        pathStep.succeed();

        const fileStep = child('file-path');
        const relativeFilePath = sanitizeWorkspaceRelativePath(workspaceRoot, parsed.filePath);
        if (relativeFilePath === null) {
          fileStep.fail('invalid filePath');
          step.fail('invalid filePath');
          return respondBadRequest(
            reply,
            'operation',
            `${GIT_ROUTE_MESSAGES.invalidFilePath}（收到 "${parsed.filePath}"）`,
          );
        }
        fileStep.succeed();

        if (parsed.hunkIndexes.length === 0) {
          step.fail('empty hunkIndexes');
          return respondBadRequest(reply, 'operation', GIT_ROUTE_MESSAGES.emptyHunkIndexes);
        }

        const location = await requireLocation(reply, workspaceRoot, 'operation');
        if (location === null) {
          step.fail('status unavailable');
          return reply;
        }

        const ctx: GitWriteContext = { location, runner };
        const writeStep = child('stage-hunks', undefined, { hunks: parsed.hunkIndexes.length });
        try {
          await withWorktreeLock(location.workTree, async () => {
            await stageHunks(ctx, { hunkIndexes: parsed.hunkIndexes, path: relativeFilePath });
          });
        } catch (error) {
          const handled = respondExpectedGitError(reply, error, 'operation');
          if (handled === null) {
            throw error;
          }
          writeStep.fail('git error');
          step.fail('git error');
          return handled;
        }
        writeStep.succeed(undefined, { hunks: parsed.hunkIndexes.length });
        notifyWorkspaceFilesChanged(request, workspaceRoot);

        const response = await respondStatus(reply, workspaceRoot, { wrapOk: true });
        step.succeed(undefined, { hunks: parsed.hunkIndexes.length });
        return response;
      },
    );

    /** POST /workspace/git/hunks/unstage —— 从索引里撤下选中的代码块（工作区不变）。 */
    app.post(
      '/workspace/git/hunks/unstage',
      { preHandler: requireAuth },
      async (request: FastifyRequest, reply: FastifyReply) => {
        const { step, child } = startRequestWorkflow(request, 'git.hunks.unstage');

        const parseStep = child('parse-body');
        const parsed = parseBody(hunkSelectionBodySchema, request.body);
        parseStep.succeed();

        const sshStep = child('ssh-guard');
        if (isSshBoundRequest(parsed)) {
          sshStep.fail('ssh unsupported');
          step.fail('ssh unsupported');
          return respondSshUnsupported(reply);
        }
        sshStep.succeed();

        const pathStep = child('path-safety');
        const workspaceRoot = authorizeWorkspacePath(request, reply, parsed.path);
        if (workspaceRoot === null) {
          pathStep.fail('forbidden path');
          step.fail('forbidden path');
          return reply;
        }
        pathStep.succeed();

        const fileStep = child('file-path');
        const relativeFilePath = sanitizeWorkspaceRelativePath(workspaceRoot, parsed.filePath);
        if (relativeFilePath === null) {
          fileStep.fail('invalid filePath');
          step.fail('invalid filePath');
          return respondBadRequest(
            reply,
            'operation',
            `${GIT_ROUTE_MESSAGES.invalidFilePath}（收到 "${parsed.filePath}"）`,
          );
        }
        fileStep.succeed();

        if (parsed.hunkIndexes.length === 0) {
          step.fail('empty hunkIndexes');
          return respondBadRequest(reply, 'operation', GIT_ROUTE_MESSAGES.emptyHunkIndexes);
        }

        const location = await requireLocation(reply, workspaceRoot, 'operation');
        if (location === null) {
          step.fail('status unavailable');
          return reply;
        }

        const ctx: GitWriteContext = { location, runner };
        const writeStep = child('unstage-hunks', undefined, { hunks: parsed.hunkIndexes.length });
        try {
          await withWorktreeLock(location.workTree, async () => {
            await unstageHunks(ctx, { hunkIndexes: parsed.hunkIndexes, path: relativeFilePath });
          });
        } catch (error) {
          const handled = respondExpectedGitError(reply, error, 'operation');
          if (handled === null) {
            throw error;
          }
          writeStep.fail('git error');
          step.fail('git error');
          return handled;
        }
        writeStep.succeed(undefined, { hunks: parsed.hunkIndexes.length });
        notifyWorkspaceFilesChanged(request, workspaceRoot);

        const response = await respondStatus(reply, workspaceRoot, { wrapOk: true });
        step.succeed(undefined, { hunks: parsed.hunkIndexes.length });
        return response;
      },
    );

    /**
     * GET /workspace/git/preflight?path=
     *
     * 提交前置条件探测。`probeCommitPreflight` 的契约是**永不抛错**（未配置即 false、
     * 版本读不到即 null），因此这里不额外包一层错误映射：它能失败的唯一原因是
     * `location` 拿不到，而那一段已经由 `requireLocation` 处理。
     */
    app.get(
      '/workspace/git/preflight',
      { preHandler: requireAuth },
      async (request: FastifyRequest, reply: FastifyReply) => {
        const { step, child } = startRequestWorkflow(request, 'git.preflight');

        const parseStep = child('parse-query');
        const parsed = parseQuery(pathQuerySchema, request.query);
        parseStep.succeed();

        const sshStep = child('ssh-guard');
        if (isSshBoundRequest(parsed)) {
          sshStep.fail('ssh unsupported');
          step.fail('ssh unsupported');
          return respondSshUnsupported(reply);
        }
        sshStep.succeed();

        const pathStep = child('path-safety');
        const workspaceRoot = authorizeWorkspacePath(request, reply, parsed.path);
        if (workspaceRoot === null) {
          pathStep.fail('forbidden path');
          step.fail('forbidden path');
          return reply;
        }
        pathStep.succeed();

        const location = await requireLocation(reply, workspaceRoot, 'read');
        if (location === null) {
          step.fail('status unavailable');
          return reply;
        }

        const preflightStep = child('probe-preflight');
        const preflight = await probeCommitPreflight({ location, runner });
        preflightStep.succeed(undefined, {
          gpgSignEnabled: preflight.gpgSignEnabled,
          hasUserEmail: preflight.hasUserEmail,
          headExists: preflight.headExists,
        });
        step.succeed();
        return reply.send(preflight);
      },
    );

    /**
     * GET /workspace/git/branches?path=
     *
     * 分支抽屉的数据源。只读、不加锁：`for-each-ref` 不写任何东西。
     *
     * `current` 与 `status.branch.head` 可能不一致（空仓库前者是尚未诞生的分支名、
     * 后者是 null），这不是缺陷：前者回答「切过去会是哪个分支」，后者回答
     * 「HEAD 指向哪个提交」。前端据 `status.branch.oid` 区分「空仓库」与「分离 HEAD」。
     */
    app.get(
      '/workspace/git/branches',
      { preHandler: requireAuth },
      async (request: FastifyRequest, reply: FastifyReply) => {
        const { step, child } = startRequestWorkflow(request, 'git.branches');

        const parseStep = child('parse-query');
        const parsed = parseQuery(pathQuerySchema, request.query);
        parseStep.succeed();

        const sshStep = child('ssh-guard');
        if (isSshBoundRequest(parsed)) {
          sshStep.fail('ssh unsupported');
          step.fail('ssh unsupported');
          return respondSshUnsupported(reply);
        }
        sshStep.succeed();

        const pathStep = child('path-safety');
        const workspaceRoot = authorizeWorkspacePath(request, reply, parsed.path);
        if (workspaceRoot === null) {
          pathStep.fail('forbidden path');
          step.fail('forbidden path');
          return reply;
        }
        pathStep.succeed();

        const location = await requireLocation(reply, workspaceRoot, 'read');
        if (location === null) {
          step.fail('status unavailable');
          return reply;
        }

        const listStep = child('list-branches');
        let listed: Awaited<ReturnType<typeof listBranches>>;
        try {
          listed = await listBranches({ location, runner });
        } catch (error) {
          const handled = respondExpectedGitError(reply, error, 'read');
          if (handled === null) {
            throw error;
          }
          listStep.fail('git error');
          step.fail('git error');
          return handled;
        }
        listStep.succeed(undefined, { branches: listed.branches.length });
        step.succeed(undefined, { branches: listed.branches.length });
        return reply.send(listed);
      },
    );

    /**
     * POST /workspace/git/branches/switch —— 切到已存在的本地分支。
     *
     * 与 `/branches/create` 分开：前者「切不过去」通常是脏工作区（stderr 会指出
     * 哪个文件挡住了），后者「建不出来」通常是重名。把两种失败塞进一个端点会让
     * 前端无从给出正确提示。
     *
     * 切换会改动工作区文件，因此**必须**在 worktree 锁内执行：与并发的 stage /
     * discard 交错会让索引与工作区不一致。
     */
    app.post(
      '/workspace/git/branches/switch',
      { preHandler: requireAuth },
      async (request: FastifyRequest, reply: FastifyReply) => {
        const { step, child } = startRequestWorkflow(request, 'git.branches.switch');

        const parseStep = child('parse-body');
        const parsed = parseBody(branchBodySchema, request.body);
        parseStep.succeed();

        const sshStep = child('ssh-guard');
        if (isSshBoundRequest(parsed)) {
          sshStep.fail('ssh unsupported');
          step.fail('ssh unsupported');
          return respondSshUnsupported(reply);
        }
        sshStep.succeed();

        const pathStep = child('path-safety');
        const workspaceRoot = authorizeWorkspacePath(request, reply, parsed.path);
        if (workspaceRoot === null) {
          pathStep.fail('forbidden path');
          step.fail('forbidden path');
          return reply;
        }
        pathStep.succeed();

        const location = await requireLocation(reply, workspaceRoot, 'operation');
        if (location === null) {
          step.fail('status unavailable');
          return reply;
        }

        const ctx: GitWriteContext = { location, runner };
        const switchStep = child('switch');
        let result: Awaited<ReturnType<typeof switchBranch>>;
        try {
          result = await withWorktreeLock(location.workTree, async () =>
            switchBranch(ctx, parsed.branch),
          );
        } catch (error) {
          const handled = respondExpectedGitError(reply, error, 'operation');
          if (handled === null) {
            throw error;
          }
          switchStep.fail('git error');
          step.fail('git error');
          return handled;
        }
        switchStep.succeed(undefined, { branch: result.branch });

        notifyWorkspaceFilesChanged(request, workspaceRoot);

        const response = await respondStatus(reply, workspaceRoot, {
          wrapOk: true,
          extra: { branch: result.branch, previous: result.previous },
        });
        step.succeed(undefined, { branch: result.branch });
        return response;
      },
    );

    /** POST /workspace/git/branches/create —— 从当前 HEAD 建分支并切过去（`switch -c`）。 */
    app.post(
      '/workspace/git/branches/create',
      { preHandler: requireAuth },
      async (request: FastifyRequest, reply: FastifyReply) => {
        const { step, child } = startRequestWorkflow(request, 'git.branches.create');

        const parseStep = child('parse-body');
        const parsed = parseBody(branchBodySchema, request.body);
        parseStep.succeed();

        const sshStep = child('ssh-guard');
        if (isSshBoundRequest(parsed)) {
          sshStep.fail('ssh unsupported');
          step.fail('ssh unsupported');
          return respondSshUnsupported(reply);
        }
        sshStep.succeed();

        const pathStep = child('path-safety');
        const workspaceRoot = authorizeWorkspacePath(request, reply, parsed.path);
        if (workspaceRoot === null) {
          pathStep.fail('forbidden path');
          step.fail('forbidden path');
          return reply;
        }
        pathStep.succeed();

        const location = await requireLocation(reply, workspaceRoot, 'operation');
        if (location === null) {
          step.fail('status unavailable');
          return reply;
        }

        const ctx: GitWriteContext = { location, runner };
        const createStep = child('create');
        let result: Awaited<ReturnType<typeof createBranch>>;
        try {
          result = await withWorktreeLock(location.workTree, async () =>
            createBranch(ctx, parsed.branch),
          );
        } catch (error) {
          const handled = respondExpectedGitError(reply, error, 'operation');
          if (handled === null) {
            throw error;
          }
          createStep.fail('git error');
          step.fail('git error');
          return handled;
        }
        createStep.succeed(undefined, { branch: result.branch });

        notifyWorkspaceFilesChanged(request, workspaceRoot);

        const response = await respondStatus(reply, workspaceRoot, {
          wrapOk: true,
          extra: { branch: result.branch, previous: result.previous },
        });
        step.succeed(undefined, { branch: result.branch });
        return response;
      },
    );

    /**
     * GET /workspace/git/conflict?path=
     *
     * 冲突上下文：当前处于哪种多步操作 + 冲突文件清单。
     *
     * 只读、不加锁：`ls-files -u` 与标记文件探测都不写仓库。前端用它决定「合并更改」
     * 段里每个文件能点哪些按钮（选边只在 operation !== none 时有意义）。
     */
    app.get('/workspace/git/conflict', { preHandler: requireAuth }, async (request, reply) => {
      const { step, child } = startRequestWorkflow(request, 'git.conflict');

      const parseStep = child('parse-query');
      const parsed = parseQuery(pathQuerySchema, request.query);
      parseStep.succeed();

      const sshStep = child('ssh-guard');
      if (isSshBoundRequest(parsed)) {
        sshStep.fail('ssh unsupported');
        step.fail('ssh unsupported');
        return respondSshUnsupported(reply);
      }
      sshStep.succeed();

      const pathStep = child('path-safety');
      const workspaceRoot = authorizeWorkspacePath(request, reply, parsed.path);
      if (workspaceRoot === null) {
        pathStep.fail('forbidden path');
        step.fail('forbidden path');
        return reply;
      }
      pathStep.succeed();

      const location = await requireLocation(reply, workspaceRoot, 'read');
      if (location === null) {
        step.fail('status unavailable');
        return reply;
      }

      const readStep = child('read-conflict');
      let state: Awaited<ReturnType<typeof readConflictState>>;
      try {
        state = await readConflictState({ location, runner });
      } catch (error) {
        const handled = respondExpectedGitError(reply, error, 'read');
        if (handled === null) {
          throw error;
        }
        readStep.fail('git error');
        step.fail('git error');
        return handled;
      }
      readStep.succeed(undefined, { files: state.files.length });
      step.succeed(undefined, { operation: state.operation });
      return reply.send(state);
    });

    /**
     * POST /workspace/git/conflict/resolve —— 按选定的一侧解决单个冲突文件。
     *
     * `side` 是**用户视角**（current = 我正在做的事，incoming = 对方）。执行层负责把它
     * 映射到索引 stage —— rebase 时这个映射与 merge 相反，所以绝不能由调用方自己算。
     *
     * 会写工作区与索引，因此必须在 worktree 锁内执行。
     */
    app.post(
      '/workspace/git/conflict/resolve',
      { preHandler: requireAuth },
      async (request, reply) => {
        const { step, child } = startRequestWorkflow(request, 'git.conflict.resolve');

        const parseStep = child('parse-body');
        const parsed = parseBody(conflictResolveBodySchema, request.body);
        parseStep.succeed();

        const sshStep = child('ssh-guard');
        if (isSshBoundRequest(parsed)) {
          sshStep.fail('ssh unsupported');
          step.fail('ssh unsupported');
          return respondSshUnsupported(reply);
        }
        sshStep.succeed();

        const pathStep = child('path-safety');
        const workspaceRoot = authorizeWorkspacePath(request, reply, parsed.path);
        if (workspaceRoot === null) {
          pathStep.fail('forbidden path');
          step.fail('forbidden path');
          return reply;
        }
        pathStep.succeed();

        const location = await requireLocation(reply, workspaceRoot, 'operation');
        if (location === null) {
          step.fail('status unavailable');
          return reply;
        }

        const ctx: GitWriteContext = { location, runner };
        const resolveStep = child('resolve');
        try {
          await withWorktreeLock(location.workTree, async () =>
            resolveConflict(ctx, { path: parsed.filePath, side: parsed.side }),
          );
        } catch (error) {
          const handled = respondExpectedGitError(reply, error, 'operation');
          if (handled === null) {
            throw error;
          }
          resolveStep.fail('git error');
          step.fail('git error');
          return handled;
        }
        resolveStep.succeed(undefined, { side: parsed.side });

        notifyWorkspaceFilesChanged(request, workspaceRoot);

        const response = await respondStatus(reply, workspaceRoot, { wrapOk: true });
        step.succeed(undefined, { side: parsed.side });
        return response;
      },
    );

    /**
     * POST /workspace/git/conflict/abort —— 中止进行中的 merge / rebase / cherry-pick / revert。
     *
     * 操作类型**由执行层探测**，不接受调用方指定：让前端决定调 `merge --abort` 还是
     * `rebase --abort`，等于把「当前处于哪种操作」这个真相复制到客户端。
     *
     * 干净仓库上返回 `operation: "none"` 而不是报错 —— 中止是幂等的，用户连点两次
     * 不该看到红色提示。
     */
    app.post(
      '/workspace/git/conflict/abort',
      { preHandler: requireAuth },
      async (request, reply) => {
        const { step, child } = startRequestWorkflow(request, 'git.conflict.abort');

        const parseStep = child('parse-body');
        const parsed = parseBody(conflictAbortBodySchema, request.body);
        parseStep.succeed();

        const sshStep = child('ssh-guard');
        if (isSshBoundRequest(parsed)) {
          sshStep.fail('ssh unsupported');
          step.fail('ssh unsupported');
          return respondSshUnsupported(reply);
        }
        sshStep.succeed();

        const pathStep = child('path-safety');
        const workspaceRoot = authorizeWorkspacePath(request, reply, parsed.path);
        if (workspaceRoot === null) {
          pathStep.fail('forbidden path');
          step.fail('forbidden path');
          return reply;
        }
        pathStep.succeed();

        const location = await requireLocation(reply, workspaceRoot, 'operation');
        if (location === null) {
          step.fail('status unavailable');
          return reply;
        }

        const ctx: GitWriteContext = { location, runner };
        const abortStep = child('abort');
        let aborted: Awaited<ReturnType<typeof abortOperation>>;
        try {
          aborted = await withWorktreeLock(location.workTree, async () => abortOperation(ctx));
        } catch (error) {
          const handled = respondExpectedGitError(reply, error, 'operation');
          if (handled === null) {
            throw error;
          }
          abortStep.fail('git error');
          step.fail('git error');
          return handled;
        }
        abortStep.succeed(undefined, { operation: aborted });

        notifyWorkspaceFilesChanged(request, workspaceRoot);

        const response = await respondStatus(reply, workspaceRoot, {
          wrapOk: true,
          extra: { operation: aborted },
        });
        step.succeed(undefined, { operation: aborted });
        return response;
      },
    );
    /**
     * POST /workspace/git/ignore —— 把文件加入 `.gitignore`。
     *
     * 写的是**工作区根**的 `.gitignore`（不是仓库根）：工作区是仓库子目录时，往仓库根
     * 写等于越界修改工作区之外的文件。详见 `workspace/git/gitignore.ts` 文件头。
     *
     * 响应带 `ineffective`：写入后 `git check-ignore` 仍不认的规则。宁可明确告诉用户
     * 「这条没能忽略」，也不留一条看起来正常、实际无效的规则。
     */
    app.post('/workspace/git/ignore', { preHandler: requireAuth }, async (request, reply) => {
      const { step, child } = startRequestWorkflow(request, 'git.ignore');

      const parseStep = child('parse-body');
      const parsed = parseBody(ignoreBodySchema, request.body);
      parseStep.succeed();

      const sshStep = child('ssh-guard');
      if (isSshBoundRequest(parsed)) {
        sshStep.fail('ssh unsupported');
        step.fail('ssh unsupported');
        return respondSshUnsupported(reply);
      }
      sshStep.succeed();

      const pathStep = child('path-safety');
      const workspaceRoot = authorizeWorkspacePath(request, reply, parsed.path);
      if (workspaceRoot === null) {
        pathStep.fail('forbidden path');
        step.fail('forbidden path');
        return reply;
      }
      pathStep.succeed();

      const location = await requireLocation(reply, workspaceRoot, 'operation');
      if (location === null) {
        step.fail('status unavailable');
        return reply;
      }

      const ctx: GitWriteContext = { location, runner };
      const ignoreStep = child('append-ignore');
      let result: Awaited<ReturnType<typeof appendIgnorePaths>>;
      try {
        result = await withWorktreeLock(location.workTree, async () =>
          appendIgnorePaths(ctx, parsed.filePaths),
        );
      } catch (error) {
        const handled = respondExpectedGitError(reply, error, 'operation');
        if (handled === null) {
          throw error;
        }
        ignoreStep.fail('git error');
        step.fail('git error');
        return handled;
      }
      ignoreStep.succeed(undefined, { added: result.added.length });

      notifyWorkspaceFilesChanged(request, workspaceRoot);

      const response = await respondStatus(reply, workspaceRoot, {
        wrapOk: true,
        extra: {
          added: result.added,
          ineffective: result.ineffective,
          skipped: result.skipped,
        },
      });
      step.succeed(undefined, { added: result.added.length });
      return response;
    });
    /**
     * GET /workspace/git/remotes?path=
     *
     * 面板用它决定「获取」按钮要不要出现、以及下拉里有哪些远端。只读。
     */
    app.get('/workspace/git/remotes', { preHandler: requireAuth }, async (request, reply) => {
      const { step, child } = startRequestWorkflow(request, 'git.remotes');

      const parseStep = child('parse-query');
      const parsed = parseQuery(pathQuerySchema, request.query);
      parseStep.succeed();

      const sshStep = child('ssh-guard');
      if (isSshBoundRequest(parsed)) {
        sshStep.fail('ssh unsupported');
        step.fail('ssh unsupported');
        return respondSshUnsupported(reply);
      }
      sshStep.succeed();

      const pathStep = child('path-safety');
      const workspaceRoot = authorizeWorkspacePath(request, reply, parsed.path);
      if (workspaceRoot === null) {
        pathStep.fail('forbidden path');
        step.fail('forbidden path');
        return reply;
      }
      pathStep.succeed();

      const location = await requireLocation(reply, workspaceRoot, 'read');
      if (location === null) {
        step.fail('status unavailable');
        return reply;
      }

      const listStep = child('list-remotes');
      let remotes: Awaited<ReturnType<typeof listRemotes>>;
      try {
        remotes = await listRemotes({ location, runner });
      } catch (error) {
        const handled = respondExpectedGitError(reply, error, 'read');
        if (handled === null) {
          throw error;
        }
        listStep.fail('git error');
        step.fail('git error');
        return handled;
      }
      listStep.succeed(undefined, { remotes: remotes.length });
      step.succeed(undefined, { remotes: remotes.length });
      return reply.send({ remotes });
    });

    /**
     * POST /workspace/git/fetch —— 从远端拉取更新。
     *
     * **只动 `refs/remotes/*`**：不碰工作区、不碰索引、不产生冲突。这是三个远程
     * 操作里唯一「无论怎么失败都不损坏本地状态」的那个，所以先只做它。
     *
     * 仍在 worktree 锁内执行：与并发的 stage / commit 交错时，`fetch` 本身安全，
     * 但紧随其后的 status 重读需要看到一致的索引。
     */
    app.post('/workspace/git/fetch', { preHandler: requireAuth }, async (request, reply) => {
      const { step, child } = startRequestWorkflow(request, 'git.fetch');

      const parseStep = child('parse-body');
      const parsed = parseBody(fetchBodySchema, request.body);
      parseStep.succeed();

      const sshStep = child('ssh-guard');
      if (isSshBoundRequest(parsed)) {
        sshStep.fail('ssh unsupported');
        step.fail('ssh unsupported');
        return respondSshUnsupported(reply);
      }
      sshStep.succeed();

      const pathStep = child('path-safety');
      const workspaceRoot = authorizeWorkspacePath(request, reply, parsed.path);
      if (workspaceRoot === null) {
        pathStep.fail('forbidden path');
        step.fail('forbidden path');
        return reply;
      }
      pathStep.succeed();

      const location = await requireLocation(reply, workspaceRoot, 'operation');
      if (location === null) {
        step.fail('status unavailable');
        return reply;
      }

      const ctx: GitWriteContext = { location, runner };
      const fetchStep = child('fetch');
      let outcome: Awaited<ReturnType<typeof fetchRemote>>;
      try {
        outcome = await withWorktreeLock(location.workTree, async () =>
          fetchRemote(ctx, { ...(parsed.remote === undefined ? {} : { remote: parsed.remote }) }),
        );
      } catch (error) {
        const handled = respondExpectedGitError(reply, error, 'operation');
        if (handled === null) {
          throw error;
        }
        fetchStep.fail('git error');
        step.fail('git error');
        return handled;
      }
      fetchStep.succeed(undefined, { remote: outcome.remote });

      // fetch 只改远端跟踪引用，不碰工作区文件 —— 因此**不广播** workspace.files.changed
      // （那会让所有订阅方白读一次工作区）。但 status 必须重读：ahead / behind 变了。
      const response = await respondStatus(reply, workspaceRoot, {
        wrapOk: true,
        extra: { detail: outcome.detail, remote: outcome.remote },
      });
      step.succeed(undefined, { remote: outcome.remote });
      return response;
    });
    /**
     * GET /workspace/git/commit/files?path=&ref=
     *
     * 「点开一个提交看它改了什么」的数据源。只读、不加锁。
     *
     * `ref` 只接受十六进制 hash（执行层把关）：任何以 `-` 开头的东西在第一步就被拒，
     * 绝不会作为选项传进 git。
     */
    app.get('/workspace/git/commit/files', { preHandler: requireAuth }, async (request, reply) => {
      const { step, child } = startRequestWorkflow(request, 'git.commit.files');

      const parseStep = child('parse-query');
      const parsed = parseQuery(commitFilesQuerySchema, request.query);
      parseStep.succeed();

      const sshStep = child('ssh-guard');
      if (isSshBoundRequest(parsed)) {
        sshStep.fail('ssh unsupported');
        step.fail('ssh unsupported');
        return respondSshUnsupported(reply);
      }
      sshStep.succeed();

      const pathStep = child('path-safety');
      const workspaceRoot = authorizeWorkspacePath(request, reply, parsed.path);
      if (workspaceRoot === null) {
        pathStep.fail('forbidden path');
        step.fail('forbidden path');
        return reply;
      }
      pathStep.succeed();

      const location = await requireLocation(reply, workspaceRoot, 'read');
      if (location === null) {
        step.fail('status unavailable');
        return reply;
      }

      const ctx: GitWriteContext = { location, runner };
      const filesStep = child('read-commit-files');
      let result: Awaited<ReturnType<typeof readCommitFiles>>;
      try {
        result = await readCommitFiles(ctx, { ref: parsed.ref });
      } catch (error) {
        const handled = respondExpectedGitError(reply, error, 'read');
        if (handled === null) {
          throw error;
        }
        filesStep.fail('git error');
        step.fail('git error');
        return handled;
      }
      filesStep.succeed(undefined, { files: result.files.length });
      step.succeed(undefined, { files: result.files.length });
      return reply.send(result);
    });
    /**
     * GET /workspace/git/log?path=&cursor=&limit=&filePath=
     *
     * 分页提交历史。`cursor` 无效时回 400（不静默退回第一页：那会让前端在
     * 「加载更多」时把第一页又追加一遍，用户看到重复条目却找不到原因）。
     */
    app.get(
      '/workspace/git/log',
      { preHandler: requireAuth },
      async (request: FastifyRequest, reply: FastifyReply) => {
        const { step, child } = startRequestWorkflow(request, 'git.log');

        const parseStep = child('parse-query');
        const parsed = parseQuery(logQuerySchema, request.query);
        parseStep.succeed();

        const sshStep = child('ssh-guard');
        if (isSshBoundRequest(parsed)) {
          sshStep.fail('ssh unsupported');
          step.fail('ssh unsupported');
          return respondSshUnsupported(reply);
        }
        sshStep.succeed();

        const pathStep = child('path-safety');
        const workspaceRoot = authorizeWorkspacePath(request, reply, parsed.path);
        if (workspaceRoot === null) {
          pathStep.fail('forbidden path');
          step.fail('forbidden path');
          return reply;
        }
        pathStep.succeed();

        const fileStep = child('file-path');
        let repoRelativeFile: string | undefined;
        if (parsed.filePath !== undefined) {
          const normalized = sanitizeWorkspaceRelativePath(workspaceRoot, parsed.filePath);
          if (normalized === null) {
            fileStep.fail('invalid filePath');
            step.fail('invalid filePath');
            return respondBadRequest(
              reply,
              'read',
              `${GIT_ROUTE_MESSAGES.invalidFilePath}（收到 "${parsed.filePath}"）`,
            );
          }
          fileStep.succeed();
          repoRelativeFile = normalized;
        } else {
          fileStep.succeed();
        }

        const location = await requireLocation(reply, workspaceRoot, 'read');
        if (location === null) {
          step.fail('status unavailable');
          return reply;
        }

        const ctx: GitWriteContext = { location, runner };
        const logStep = child('read-log');
        let page: Awaited<ReturnType<typeof readGitLog>>;
        try {
          page = await readGitLog(ctx, {
            cursor: parsed.cursor,
            filePath: repoRelativeFile,
            limit: parsed.limit,
          });
        } catch (error) {
          const handled = respondExpectedGitError(reply, error, 'read');
          if (handled === null) {
            throw error;
          }
          logStep.fail('git error');
          step.fail('git error');
          return handled;
        }
        logStep.succeed(undefined, { commits: page.commits.length });
        step.succeed(undefined, { commits: page.commits.length });
        return reply.send(page);
      },
    );

    /**
     * GET /workspace/git/blame?path=&filePath=&startLine=&endLine=
     *
     * 只读可见区间的行级归属。区间超出文件末尾时回 `{lines: [], clamped: true}`
     * 而不是 4xx —— 那是滚动到文件尾部时的常态，不该弹错误。
     */
    app.get(
      '/workspace/git/blame',
      { preHandler: requireAuth },
      async (request: FastifyRequest, reply: FastifyReply) => {
        const { step, child } = startRequestWorkflow(request, 'git.blame');

        const parseStep = child('parse-query');
        const parsed = parseQuery(blameQuerySchema, request.query);
        parseStep.succeed();

        const sshStep = child('ssh-guard');
        if (isSshBoundRequest(parsed)) {
          sshStep.fail('ssh unsupported');
          step.fail('ssh unsupported');
          return respondSshUnsupported(reply);
        }
        sshStep.succeed();

        const pathStep = child('path-safety');
        const workspaceRoot = authorizeWorkspacePath(request, reply, parsed.path);
        if (workspaceRoot === null) {
          pathStep.fail('forbidden path');
          step.fail('forbidden path');
          return reply;
        }
        pathStep.succeed();

        const fileStep = child('file-path');
        const normalized = sanitizeWorkspaceRelativePath(workspaceRoot, parsed.filePath);
        if (normalized === null) {
          fileStep.fail('invalid filePath');
          step.fail('invalid filePath');
          return respondBadRequest(
            reply,
            'read',
            `${GIT_ROUTE_MESSAGES.invalidFilePath}（收到 "${parsed.filePath}"）`,
          );
        }
        fileStep.succeed();

        const location = await requireLocation(reply, workspaceRoot, 'read');
        if (location === null) {
          step.fail('status unavailable');
          return reply;
        }

        const ctx: GitWriteContext = { location, runner };
        const blameStep = child('read-blame');
        let result: Awaited<ReturnType<typeof readGitBlame>>;
        try {
          result = await readGitBlame(ctx, {
            endLine: parsed.endLine,
            filePath: normalized,
            startLine: parsed.startLine,
          });
        } catch (error) {
          const handled = respondExpectedGitError(reply, error, 'read');
          if (handled === null) {
            throw error;
          }
          blameStep.fail('git error');
          step.fail('git error');
          return handled;
        }
        blameStep.succeed(undefined, { lines: result.lines.length });
        step.succeed(undefined, { lines: result.lines.length });
        return reply.send(result);
      },
    );
  };

  // ─── 纯函数辅助 ──────────────────────────────────────────────────────────

  /**
   * 状态 ETag：对「用户能看见的状态」求 SHA-1。
   *
   * 输入只取 `branch` / `entries` / `truncated`：
   *  - `branch` 变化（切换分支、ahead/behind 变化）必须让 ETag 变；
   *  - `entries` 是列表本体；
   *  - `truncated` 表示「列表被上限截断」，它一变，用户看到的列表含义就变了。
   *
   * `repo`（workTree / gitDir / prefix）刻意排除：它只在「换了一个仓库」时变化，而
   * 换仓库必然伴随 `branch` 或 `entries` 的差异；把它算进摘要会让 ETag 在无关场景
   * （例如仓库被 `git worktree add` 挪了位置）抖动，白白让面板重渲染一遍。
   *
   * `JSON.stringify` 的键序由源码字面量固定，`entries` 的顺序由 `git status` 保证
   * 稳定（同一份索引同样的输出顺序），因此摘要**可重复**：同一状态必然同一 ETag，
   * 状态一变必然换值。返回值带双引号（RFC 9110 的 entity-tag 形态）。
   */
  function computeStatusEtag(status: GitStatusSnapshot): string {
    const digest = createHash('sha1')
      .update(
        JSON.stringify({
          branch: status.branch,
          entries: status.entries,
          truncated: status.truncated,
        }),
      )
      .digest('hex');
    return `"${digest}"`;
  }

  /** 摊平 `location` / `branch` / `entries` 成响应体（`GET /status` 与写操作共用）。 */
  /**
   * 组装 status 响应体。
   *
   * `lineStats` 在这里**合并进 entries**，而不是由调用方事后打补丁：payload 的
   * 类型是 `Record<string, unknown>`，在外面改它需要一堆断言。
   *
   * 用条件展开而不是写 `additions: undefined`：后者会让序列化多出显式的
   * `null`，前端 `entry.additions === undefined` 的判断随之失效。
   */
  function buildStatusPayload(
    availability: AvailableWorkspaceStatus,
    etag: string,
    lineStats: Map<string, GitLineStats> = new Map(),
  ): Record<string, unknown> {
    const { location, status } = availability;
    const entries =
      lineStats.size === 0
        ? status.entries
        : status.entries.map((entry) => {
            const line = lineStats.get(entry.path);
            if (line === undefined) return entry;
            return {
              ...entry,
              ...(line.additions === null ? {} : { additions: line.additions }),
              ...(line.binary ? { binary: true } : {}),
              ...(line.deletions === null ? {} : { deletions: line.deletions }),
            };
          });
    return {
      available: true,
      repo: { gitDir: location.gitDir, prefix: location.prefix, workTree: location.workTree },
      branch: status.branch,
      entries,
      etag,
      ...(status.truncated === true ? { truncated: true } : {}),
    };
  }

  /**
   * 该条目是否「已暂存」。
   *
   * 冲突条目（`index === 'conflicted'`）不算可提交内容：未解决的冲突让 `git commit`
   * 必然失败，把它算进去只会让「没有已暂存改动」这道守卫在冲突仓库里失效。
   */
  function isStagedEntry(entry: GitChangeEntry): boolean {
    return entry.index !== null && entry.index !== 'conflicted';
  }

  /**
   * 代码块比较范围归一。
   *
   * `undefined` / 空串 → 默认口径；别名（见 {@link HUNK_SCOPE_ALIASES}）→ 等价口径；
   * 其余值 → `null`（调用方回 400 并列出可用值），绝不静默降级 —— 把 `ref-vs-ref`
   * 当成 `worktree-vs-index` 会让用户按块暂存到「另一个比较轴里的第 0 块」。
   */
  function resolveHunkScope(value: string | undefined): HunkScope | null {
    const trimmed = value?.trim() ?? '';
    if (trimmed.length === 0) {
      return DEFAULT_HUNK_SCOPE;
    }
    return HUNK_SCOPE_ALIASES[trimmed] ?? null;
  }
}
