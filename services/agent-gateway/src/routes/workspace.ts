import { promises as fsp, type Dirent, type Stats } from 'node:fs';
import { join, resolve } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { JwtPayload } from '../infra/auth.js';
import { requireAuth } from '../infra/auth.js';
import { ApiError } from '../infra/error-response.js';
import { parseBody, parseQuery } from '../infra/parse-request.js';
import {
  createSSHToolProxy,
  defaultIgnoreManager,
  formatPolicyFileDenial,
  isPolicyFilePath,
} from '@openAwork/agent-core';
import {
  WORKSPACE_ACCESS_MODE,
  WORKSPACE_ACCESS_RESTRICTED,
  WORKSPACE_BROWSER_ROOT,
  WORKSPACE_ROOT,
  WORKSPACE_ROOTS,
} from '../infra/db.js';
import { startRequestWorkflow } from '../runtime/request-workflow.js';
import {
  assertWorkspacePathSupportedByCurrentHost,
  isWorkspaceAbsolutePath,
  validateWorkspacePath,
  validateWorkspaceRelativePath,
  isPathWithinRoot,
  isSamePath,
  resolveWorkspaceEntryPathWithinRoot,
} from '../workspace/workspace-paths.js';
import {
  resolveWorkspaceEntryPathForRequest,
  ensureIgnoreRulesLoadedForPath,
  getSessionWorkingDirectoryForUser,
  resolveUnboundSessionFallbackRoot,
  resolveUnboundSessionWorkspaceFallback,
  resolveWorkspaceRootForPath,
} from '../workspace/workspace-safety.js';
import {
  getWorkspaceFileIndex,
  getWorkspaceFileIndexVersion,
  getWorkspaceIgnoreManager,
  invalidateWorkspaceFileIndex,
} from '../workspace/workspace-file-index.js';
import {
  searchWorkspaceFileIndex,
  WORKSPACE_FILE_SEARCH_DEFAULT_LIMIT,
  WORKSPACE_FILE_SEARCH_MAX_LIMIT,
} from '../workspace/workspace-file-search.js';
import {
  buildWorkspaceFileEtag,
  evaluateFileConditionalRequest,
} from '../workspace/workspace-file-etag.js';
import { publishWorkspaceFilesDirty } from '../workspace/workspace-files-events-bus.js';
import { readIfNoneMatchHeader } from '../infra/http-etag.js';
import { logGatewayWarn } from '../infra/gateway-logger.js';
import {
  resolveRemotePath,
  resolveSshRemoteExecutionContext,
  type SshRemoteExecutionContext,
} from '../tools/ssh-remote-execution.js';
import { searchSshWorkspaceFileIndex } from '../workspace/ssh-workspace-file-index.js';
import { WORKSPACE_TREE_IGNORED_DIRS } from '../workspace/workspace-ignored-dirs.js';
import {
  classifySshPreviewError,
  contentTypeForPath,
  isRemotePathWithinRoot,
  readRemoteBinaryFile,
  readRemoteFileStat,
  readRemoteTextFile,
  resolveSshPreviewContext,
  type SshPreviewResolution,
} from '../workspace/ssh-workspace-preview.js';
import { getSshService } from '../ssh/ssh-service.js';
import { handleSshWorkspaceOp, sshIdentityFrom } from '../workspace/workspace-ssh-routes.js';
import { workspaceSearchRoutes } from './workspace-search-routes.js';
import { workspaceBatchDeleteRoutes } from './workspace-batch-delete-routes.js';
import { requireOwnedSshSession } from '../ssh/ssh-session-ownership.js';
import { normalizeSshRemoteWorkingDirectory } from '../session/session-workspace-metadata.js';
import {
  assertFileWriteBaseline,
  FILE_WRITE_CONFLICT_CODE,
  FileWriteConflictError,
  recordFileBaseline,
  refreshFileBaseline,
} from '../session/session-file-conflict-guard.js';
import { isPathInUserAllowlist } from '../workspace/user-workspace-allowlist.js';
import { createWorkspaceRequestThrottle } from '../workspace/workspace-request-throttle.js';
import { createPreviewConcurrencyGate } from '../workspace/preview-concurrency-gate.js';
import {
  getWorkspaceReviewDiff,
  listWorkspaceReviewChanges,
  revertWorkspaceReviewPath,
} from '../workspace/workspace-review.js';

/**
 * Reject workspace operations that target a path outside the user's
 * registered workspace set. Used as a second-level check on top of
 * `validateWorkspacePath` (which only enforces the global
 * `WORKSPACE_ROOTS` whitelist) to prevent one logged-in user from
 * reading another user's project just because both happen to live
 * under the same root. Returns true when access is allowed.
 */
/**
 * per-user allowlist 判定（**不写响应**）。
 *
 * 批量删除必须用这个版本：`checkUserWorkspaceAccess` 在拒绝时会直接
 * `reply.status(...).send()`，循环里第一条被拒就把响应发出去了，后面的条目再也没
 * 机会执行、也无法汇总「哪几条成功」。两个入口共用同一判定，避免权限口径分叉。
 */
export function isUserWorkspaceAccessAllowed(request: FastifyRequest, safePath: string): boolean {
  // In unrestricted mode the global WORKSPACE_ROOTS check (via
  // validateWorkspacePath) is sufficient — the per-user allowlist
  // only makes sense when access IS restricted and multiple users
  // share the same root.
  if (!WORKSPACE_ACCESS_RESTRICTED) {
    return true;
  }
  const user = request.user as JwtPayload | undefined;
  if (!user?.sub) {
    return false;
  }
  return isPathInUserAllowlist(user.sub, safePath);
}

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
    reply.status(401).send({ error: '未授权或登录已失效。' });
    return false;
  }
  reply.status(403).send({ error: WORKSPACE_ERROR_MESSAGES.userWorkspaceForbidden });
  return false;
}

interface FileTreeNode {
  path: string;
  name: string;
  type: 'file' | 'directory';
  children?: FileTreeNode[];
}

const WORKSPACE_ERROR_MESSAGES = {
  forbiddenPath: '工作区路径不在允许范围内。',
  forbiddenWorkspaceRoot: '指定的工作区根目录不在允许范围内。',
  pathOutsideWorkspace: '目标路径超出当前工作区范围。',
  forbiddenByIgnoreRules: '目标路径已被工作区忽略规则拦截。',
  workspaceRootOperationForbidden: '不能直接操作工作区根目录。',
  sessionWorkspaceUnavailable: '当前会话未绑定工作区或工作区不可用。',
  userWorkspaceForbidden: '当前账号无权访问该工作区路径。',
  pathNotDirectory: '目标路径不是文件夹。',
  pathDoesNotExist: '目标路径不存在。',
  fileNotFound: '目标文件不存在。',
  pathNotFile: '目标路径不是文件。',
  fileTooLargeForPreview: '文件超过 10MB 预览上限，暂不支持预览与编辑。请下载后用本地应用打开。',
  fileWriteFailed: '写入文件失败。',
  parentDirectoryInvalid: '父目录无效。',
  parentDirectoryNotFound: '父目录不存在。',
  fileAlreadyExists: '目标文件已存在。',
  targetPathIsDirectory: '目标路径是文件夹，无法创建文件。',
  createFileFailed: '创建文件失败。',
  directoryAlreadyExists: '目标文件夹已存在。',
  createDirectoryFailed: '创建文件夹失败。',
  renameFailed: '重命名/移动文件失败。',
  deleteFailed: '删除文件或目录失败。',
  invalidReviewFilePath: '目标文件路径无效。',
  searchRateLimited: '文件搜索请求过于频繁，请稍后再试。',
  previewBusy: '大文件预览请求过多或等待超时，请稍后重试。',
} as const;

/**
 * 越界文案：带上目标路径与生效的边界根。
 *
 * 只有「越界」这一条需要给出具体值 —— 用户看到「超出当前工作区范围」时无法
 * 自查是哪个根在生效（2026-11-30 排障包里的 14 条 403 全部只能靠猜）。
 * 工具侧早已是 `目标路径超出当前工作区范围：/path（当前工作区：/root）` 的形态
 * （`tools/sandbox/context.ts`），HTTP 侧在这里对齐。
 */
/**
 * 写端点的策略文件闸。
 *
 * `shouldProtect` 回答的是「这个路径受不受策略保护」，而策略文件自身
 * （`.agentignore` / `.openawork.permissions.json`）需要**单独**拒绝 —— 否则直连
 * `PUT /workspace/file` 就能改写访问控制与审批规则，构成持久化自我提权。
 *
 * 返回 `null` 表示放行；返回字符串表示应作为 403 的 `error` 文案。
 * 与工具层（`assertNotPolicyFilePath`）共用同一套判据与文案，不另写一份。
 */
function policyFileWriteDenial(path: string, target: 'file' | 'directory'): string | null {
  return isPolicyFilePath(path) ? formatPolicyFileDenial(target, path) : null;
}

function describePathOutsideWorkspace(targetPath: string, root: string): string {
  return `目标路径超出当前工作区范围：${targetPath}（当前工作区：${root}）`;
}

const MAX_ENTRIES = 500;
const MAX_DEPTH = 4;
/**
 * 预览 / 编辑的体积上限（10MB）。
 *
 * 超过此值一律**明确拒绝**（413），不再返回截断内容：截断文本一旦被当作
 * 编辑基线（`originalContent`），用户任何一次保存都会把源文件写短，属于不可
 * 逆的数据损坏。历史上限是 100KB，导致 `package-lock.json`、构建产物、大 JSON
 * 这类正常文件完全无法查看。
 */
const MAX_FILE_BYTES = 10 * 1024 * 1024;

/**
 * 超过此体积的文件才计入预览并发预算。
 *
 * 小文件是绝大多数场景，让它们也排队只会平白增加延迟；真正会撑爆浏览器内存的
 * 是「多个接近 10MB 上限的文件同时解码」。1MB 是权衡点：高于它才值得让用户等。
 */
const LARGE_PREVIEW_FILE_BYTES = 1 * 1024 * 1024;

/** 单用户单工作区同时在飞的大文件预览数。2 × 10MB ≈ 20MB 峰值，可接受。 */
const LARGE_PREVIEW_CONCURRENCY = 2;

/** 单 key 排队上限，防止洪泛把排队本身变成新的内存问题。 */
const LARGE_PREVIEW_QUEUE_LIMIT = 8;

/** 排队等待上限，超时按 429 处理而不是无限期挂起。 */
const LARGE_PREVIEW_QUEUE_TIMEOUT_MS = 8_000;

/**
 * SSH 预览的并发门控参数——**不带体积阈值**。
 *
 * `readFileBytes` 只在读取完成后才回报 `size`，读之前无法判断是否大文件，
 * 所以这里对所有远端预览请求统一限流，不能像本地那样只拦大文件。
 *
 * 参数比本地宽松（4 并发 vs 2）：单次远端读取含网络往返 + 远端进程开销，
 * 本就比本地慢得多，队列更容易被感知；同时 SSH 连接与远端带宽都有上限，
 * 完全不限会让「同时点开多个远端文件」把连接打满。
 */
const SSH_PREVIEW_CONCURRENCY = 4;
const SSH_PREVIEW_QUEUE_LIMIT = 12;
const SSH_PREVIEW_QUEUE_TIMEOUT_MS = 10_000;

/**
 * Sliding-window budget for `GET /workspace/files/search`, keyed per
 * authenticated user + resolved workspace root. The web client debounces mention
 * lookups by 120ms, so a fast typist can reach ~300 requests/min; the budget is
 * set well above that to avoid throttling normal typing, while still bounding an
 * authenticated flood (each request can force one full workspace walk).
 */
export const WORKSPACE_FILE_SEARCH_RATE_LIMIT = 600;
export const WORKSPACE_FILE_SEARCH_RATE_WINDOW_MS = 60_000;

/**
 * Shared in-process throttle for the file-search endpoint. Exported so tests
 * can reset the state (`workspaceFileSearchThrottle.reset()`) instead of
 * leaking budget between suites.
 */
export const workspaceFileSearchThrottle = createWorkspaceRequestThrottle({
  limit: WORKSPACE_FILE_SEARCH_RATE_LIMIT,
  windowMs: WORKSPACE_FILE_SEARCH_RATE_WINDOW_MS,
});

/**
 * 大文件预览的并发门控。导出实例以便测试 reset，与
 * `workspaceFileSearchThrottle` 保持同样的测试约定。
 */
export const largeFilePreviewGate = createPreviewConcurrencyGate({
  limit: LARGE_PREVIEW_CONCURRENCY,
  maxQueue: LARGE_PREVIEW_QUEUE_LIMIT,
  acquireTimeoutMs: LARGE_PREVIEW_QUEUE_TIMEOUT_MS,
});

/**
 * SSH 远端预览的并发门控。独立于 `largeFilePreviewGate`：无法预判体积，
 * 因此对所有远端请求生效，且参数更宽松（见常量区注释）。
 */
export const sshFilePreviewGate = createPreviewConcurrencyGate({
  limit: SSH_PREVIEW_CONCURRENCY,
  maxQueue: SSH_PREVIEW_QUEUE_LIMIT,
  acquireTimeoutMs: SSH_PREVIEW_QUEUE_TIMEOUT_MS,
});

/**
 * 门控 key：按「用户 + 工作区」隔离，多用户之间互不影响。
 *
 * 弱化点（如实记录）：`workspaceRoot` 取的是**原始查询参数**而非验证后的规范
 * 路径，所以同一工作区的不同拼写会落到不同 key。对照现有
 * `workspaceFileSearchThrottle` 的 key 用法（同样是原始参数），且本门控的目标是
 * 防止「正常使用下多个大文件同时解码」把浏览器内存打爆，而非防御定向绕过——
 * 真要防后者需要按用户维度单 key 限流，但那会误伤多工作区并行的正常用户。
 */
function largePreviewKey(userId: string, workspaceRoot: string | undefined): string {
  return `${userId}::${workspaceRoot ?? ''}`;
}

/**
 * SSH 门控 key：按「用户 + 会话/连接」隔离。
 *
 * 用 `sessionId ?? sshConnectionId` 而非 workspaceRoot —— 一个远端连接下可能有
 * 多个工作区，它们共享同一条 SSH 通道，正是需要互相让路的同一份资源。
 */
function sshPreviewKey(
  userId: string,
  identity: { sessionId?: string | undefined; sshConnectionId?: string | undefined },
): string {
  return `${userId}::ssh::${identity.sessionId ?? identity.sshConnectionId ?? ''}`;
}

function assertWorkspacePathSupportedByRequestHost(path: string): void {
  if (!isWorkspaceAbsolutePath(path)) {
    return;
  }

  try {
    assertWorkspacePathSupportedByCurrentHost(path);
  } catch (error) {
    throw ApiError.badRequest(
      error instanceof Error ? error.message : '当前设备无法访问该工作区路径。',
    );
  }
}

function validateWorkspacePathForRequest(path: string): string | null {
  assertWorkspacePathSupportedByRequestHost(path);
  return validateWorkspacePath(path);
}

type LocalFilePathResolution =
  | { kind: 'ok'; safePath: string; usesDefaultWorkspace: boolean }
  | { kind: 'forbidden'; message: string };

/**
 * 解析本地文件端点（读：`GET /workspace/file`、`GET /workspace/file/binary`、
 * `GET /workspace/tree`、`GET /workspace/files/search`；写：`PUT /workspace/file`、
 * `POST /workspace/file`、`POST /workspace/directory`）的目标路径。
 *
 *   1. 显式绝对路径照旧走全局 `WORKSPACE_ROOT(S)` 白名单，并可被调用方给出的
 *      `workspaceRoot` 进一步收窄；
 *   2. 解析失败且请求带的是**未绑定工作区的普通 chat 会话**时，回退到「未绑定
 *      会话默认工作区」解析：前端在无工作区时不会做根拼接，会把相对路径（裸
 *      文件名 / 模型输出的根相对路径）原样透传，若不回退，默认工作区里的文件
 *      既读不到也改不了；位于该目录内的绝对路径同样放行；
 *   3. 其余情况维持 403。team / task 子会话与已绑定工作目录的会话都不参与回退
 *      （见 `resolveUnboundSessionFallbackRoot`）。
 *
 * 删除 / 重命名这类需要「作用域根」保护的端点走 `resolveScopedWorkspacePath`，
 * 其未绑定分支以默认工作区为作用域根（同样禁止操作根自身）。
 *
 * 回退根**惰性求值**：只有白名单口径解析失败时才查会话（含父链），已绑定会话
 * 的常规绝对路径请求不为此多付任何 SQL 开销。
 */
function resolveLocalFilePath(input: {
  path: string;
  workspaceRoot?: string | undefined;
  sessionId?: string | undefined;
  /** 允许目标落在 `workspaceRoot` 之外（仅只读预览使用；仍受全局白名单与用户 allowlist 约束）。 */
  allowOutsideWorkspace?: boolean | undefined;
  userId: string;
}): LocalFilePathResolution {
  let safePath = validateWorkspacePathForRequest(input.path);
  let usesDefaultWorkspace = false;
  let defaultWorkspaceRoot: string | null = null;
  if (safePath === null) {
    const unboundFallbackRoot = resolveUnboundSessionFallbackRoot({
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      userId: input.userId,
    });
    if (unboundFallbackRoot !== null) {
      const resolved = resolveWorkspaceEntryPathWithinRoot(input.path, unboundFallbackRoot);
      if (resolved !== null) {
        safePath = resolved;
        usesDefaultWorkspace = true;
        defaultWorkspaceRoot = unboundFallbackRoot;
      }
    }
  }
  if (safePath === null) {
    return { kind: 'forbidden', message: WORKSPACE_ERROR_MESSAGES.forbiddenPath };
  }

  // Caller-supplied root narrows the safe set to that one root. We
  // resolve + validate the root the same way so a malformed /
  // non-workspace root is rejected before being used for the prefix
  // check.
  //
  // 回退场景例外：前端（文件树 / 编辑器读写）会把当前浏览根作为
  // `workspaceRoot` 下发，未绑定会话下它就是默认工作区根——该根本身不在
  // 全局白名单里。此时直接用它做收窄（等价于要求路径在默认工作区内，
  // 口径比白名单更严格），否则前端所有携带根的请求都会 403。
  if (input.workspaceRoot !== undefined) {
    const safeRoot =
      defaultWorkspaceRoot !== null && isSamePath(input.workspaceRoot, defaultWorkspaceRoot)
        ? defaultWorkspaceRoot
        : validateWorkspacePathForRequest(input.workspaceRoot);
    if (!safeRoot) {
      return { kind: 'forbidden', message: WORKSPACE_ERROR_MESSAGES.forbiddenWorkspaceRoot };
    }
    if (!isPathWithinRoot(safePath, safeRoot)) {
      // 只读预览（工具卡缩略图 / 悬浮预览）的目标可能来自会话转录并落在另一个项目
      // 的 temp/ 里；此时当前工作区根只是提示，不该把它收窄成 403。网关仍会执行
      // 全局 WORKSPACE_ROOTS、用户 allowlist、ignore 规则与体积上限。
      if (input.allowOutsideWorkspace !== true) {
        return { kind: 'forbidden', message: describePathOutsideWorkspace(safePath, safeRoot) };
      }
    }
  }

  return { kind: 'ok', safePath, usesDefaultWorkspace };
}

/**
 * 解析一次写操作应广播给哪个工作区根。
 *
 * 优先使用调用方显式给出且通过校验的 `workspaceRoot`；未给出时按会话绑定根 /
 * 未绑定会话默认根回退，最后才按目标路径推断。事件消费方（文件预览、源代码管理）
 * 都按工作区根过滤，根算错会让广播变成无效帧。
 */
function resolveWorkspaceChangeRoot(input: {
  path: string;
  sessionId?: string | undefined;
  userId: string;
  workspaceRoot?: string | undefined;
}): string {
  if (input.workspaceRoot) {
    const validated = validateWorkspacePathForRequest(input.workspaceRoot);
    if (validated) return validated;
    if (input.sessionId) {
      const bound = getSessionWorkingDirectoryForUser(input.sessionId, input.userId);
      if (bound && isSamePath(bound, input.workspaceRoot)) return bound;
      const fallback = resolveUnboundSessionFallbackRoot({
        sessionId: input.sessionId,
        userId: input.userId,
      });
      if (fallback && isSamePath(fallback, input.workspaceRoot)) return fallback;
    }
  }
  if (input.sessionId) {
    const bound = getSessionWorkingDirectoryForUser(input.sessionId, input.userId);
    if (bound) return bound;
    const fallback = resolveUnboundSessionFallbackRoot({
      sessionId: input.sessionId,
      userId: input.userId,
    });
    if (fallback) return fallback;
  }
  return resolveWorkspaceRootForPath(input.path);
}

/**
 * 写操作成功后广播一次「工作区文件变了」。
 *
 * 广播是增强能力：解析 / 发布失败只记 warn，绝不能把已经成功的写操作变成 500。
 */
function notifyWorkspaceFilesChanged(
  request: FastifyRequest,
  input: {
    path: string;
    sessionId?: string | undefined;
    workspaceRoot?: string | undefined;
  },
): void {
  try {
    const userId = (request.user as JwtPayload | undefined)?.sub ?? '';
    publishWorkspaceFilesDirty({
      reason: 'http_write',
      sessionId: input.sessionId ?? null,
      userId,
      workspaceRoot: resolveWorkspaceChangeRoot({
        path: input.path,
        userId,
        ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
        ...(input.workspaceRoot !== undefined ? { workspaceRoot: input.workspaceRoot } : {}),
      }),
    });
  } catch (error) {
    logGatewayWarn('[workspace] 工作区变更广播失败（不影响本次写入）：', String(error));
  }
}

/** 读取刚写完文件的指纹；stat 失败不影响写入成功。 */
async function readLocalFileEtag(path: string): Promise<string | undefined> {
  try {
    const stat = await fsp.stat(path);
    return buildWorkspaceFileEtag(stat);
  } catch {
    return undefined;
  }
}

/**
 * 递归读取目录树。
 *
 * **只按 {@link WORKSPACE_TREE_IGNORED_DIRS} 剪枝（即仅 `node_modules`）**，
 * 刻意**不**调用 `defaultIgnoreManager.shouldIgnore()`：
 *
 * - `.gitignore` 表达的是「不进版本库」，不是「用户不该看见」。拿它当树的
 *   可见性判据，会让 `dist/` / `temp/` / `deploy/` / `.builds/` 这类目录凭空消失，
 *   而界面上没有任何提示说明它们为什么不见了（用户只会当成缺陷）。
 * - 内置敏感模式（`.env` / `*.pem` / `*.db`…）与 `.agentignore` 是**访问控制**：
 *   它们要拦的是「读内容 / 写内容」，不是「列出目录项」。文件名本身不构成泄露，
 *   而「树里看得见、点开被拒」才是可解释的行为。
 *
 * 逐层展开的成本由 `depth` 与 `MAX_ENTRIES` 兜住：单次响应最多 500 个节点，
 * 所以放开可见性不会把一次请求变成全量遍历。
 */
async function readTree(
  dirPath: string,
  depth: number,
  counter: { count: number },
): Promise<FileTreeNode[]> {
  if (depth <= 0 || counter.count >= MAX_ENTRIES) return [];

  let entries: Dirent[];
  try {
    entries = await fsp.readdir(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }

  const nodes: FileTreeNode[] = [];

  for (const entry of entries) {
    if (WORKSPACE_TREE_IGNORED_DIRS.has(entry.name)) continue;
    if (counter.count >= MAX_ENTRIES) break;

    const fullPath = join(dirPath, entry.name);
    const isDirectory = entry.isDirectory();
    counter.count++;

    const node: FileTreeNode = {
      path: fullPath,
      name: entry.name,
      type: isDirectory ? 'directory' : 'file',
    };

    if (isDirectory) {
      node.children = await readTree(fullPath, depth - 1, counter);
    }

    nodes.push(node);
  }

  return nodes.sort((left, right) => {
    if (left.type === right.type) return left.name.localeCompare(right.name);
    return left.type === 'directory' ? -1 : 1;
  });
}

interface ScopedWorkspacePathResolution {
  safePath: string | null;
  scopeRoot: string | null;
  missingSessionWorkspace: boolean;
  usesDefaultWorkspace: boolean;
}

function resolveScopedWorkspacePath(input: {
  path: string;
  sessionId?: string;
  userId: string;
  workspaceRoot?: string;
}): ScopedWorkspacePathResolution {
  if (input.sessionId) {
    const boundScopeRoot = getSessionWorkingDirectoryForUser(input.sessionId, input.userId);
    if (boundScopeRoot) {
      assertWorkspacePathSupportedByRequestHost(boundScopeRoot);
      assertWorkspacePathSupportedByRequestHost(input.path);
      return {
        safePath: resolveWorkspaceEntryPathForRequest({
          path: input.path,
          sessionId: input.sessionId,
          userId: input.userId,
        }),
        scopeRoot: boundScopeRoot,
        missingSessionWorkspace: false,
        usesDefaultWorkspace: false,
      };
    }

    // 未绑定工作区的普通 chat 会话：作用域根回退到默认工作区，删除 /
    // 重命名因此同样被限制在默认工作区内，且不能操作该根自身（调用方的
    // scopeRoot 保护照常生效）。team / 非归属会话不参与回退，维持
    // missingSessionWorkspace，交由调用方按「不可用」处理。
    const fallbackRoot = resolveUnboundSessionFallbackRoot({
      sessionId: input.sessionId,
      userId: input.userId,
    });
    if (fallbackRoot) {
      return {
        safePath: resolveWorkspaceEntryPathWithinRoot(input.path, fallbackRoot),
        scopeRoot: fallbackRoot,
        missingSessionWorkspace: false,
        usesDefaultWorkspace: true,
      };
    }

    return {
      safePath: null,
      scopeRoot: null,
      missingSessionWorkspace: true,
      usesDefaultWorkspace: false,
    };
  }

  assertWorkspacePathSupportedByRequestHost(input.path);
  const scopeRoot = input.workspaceRoot
    ? validateWorkspacePathForRequest(input.workspaceRoot)
    : null;
  return {
    safePath: resolveWorkspaceEntryPathForRequest({
      path: input.path,
      userId: input.userId,
      workspaceRoot: input.workspaceRoot,
    }),
    scopeRoot,
    missingSessionWorkspace: false,
    usesDefaultWorkspace: false,
  };
}

export async function workspaceRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/workspace/root',
    { preHandler: requireAuth },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step } = startRequestWorkflow(request, 'workspace.root.get');
      const roots = WORKSPACE_ACCESS_RESTRICTED ? WORKSPACE_ROOTS : [WORKSPACE_BROWSER_ROOT];
      const root = WORKSPACE_ACCESS_RESTRICTED ? WORKSPACE_ROOT : WORKSPACE_BROWSER_ROOT;
      step.succeed(undefined, {
        mode: WORKSPACE_ACCESS_MODE,
        restricted: WORKSPACE_ACCESS_RESTRICTED,
        roots: roots.length,
      });
      return reply.send({
        accessMode: WORKSPACE_ACCESS_MODE,
        restricted: WORKSPACE_ACCESS_RESTRICTED,
        root,
        roots,
      });
    },
  );

  app.get(
    '/workspace/validate',
    { preHandler: requireAuth },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step, child } = startRequestWorkflow(request, 'workspace.validate');
      const user = request.user as JwtPayload;
      const schema = z.object({
        path: z.string(),
        workspaceRoot: z.string().optional(),
        sessionId: z.string().min(1).optional(),
        sshConnectionId: z.string().min(1).optional(),
      });

      const parseStep = child('parse-query');
      const parsed = parseQuery(schema, request.query);
      parseStep.succeed();

      // SSH 远端路径校验必须早于本地校验，否则远端 POSIX 路径会撞上
      // 「无法访问 POSIX 路径」的 400。
      if (
        (
          await handleSshWorkspaceOp({
            reply,
            user: user.sub,
            op: 'validate',
            identity: sshIdentityFrom(parsed),
            path: parsed.path,
          })
        ).kind === 'handled'
      ) {
        return reply;
      }

      const pathStep = child('path-safety');
      const safePath = validateWorkspacePathForRequest(parsed.path);
      if (!safePath) {
        pathStep.fail('forbidden path');
        step.fail('forbidden path');
        return reply.status(403).send({
          valid: false,
          path: parsed.path,
          error: WORKSPACE_ERROR_MESSAGES.forbiddenPath,
        });
      }
      pathStep.succeed();
      if (!checkUserWorkspaceAccess(request, reply, safePath)) return;
      await ensureIgnoreRulesLoadedForPath(safePath);
      if (defaultIgnoreManager.shouldProtect(safePath)) {
        step.fail('ignored path');
        return reply.status(403).send({
          valid: false,
          path: safePath,
          error: WORKSPACE_ERROR_MESSAGES.forbiddenByIgnoreRules,
        });
      }
      await ensureIgnoreRulesLoadedForPath(safePath);

      const statStep = child('stat');
      try {
        const stat = await fsp.stat(safePath);
        if (!stat.isDirectory()) {
          statStep.fail('not a directory');
          step.succeed(undefined, { valid: false });
          return reply.send({
            valid: false,
            path: safePath,
            error: WORKSPACE_ERROR_MESSAGES.pathNotDirectory,
          });
        }
        statStep.succeed(undefined, { isDirectory: true });
        step.succeed(undefined, { valid: true });
        return reply.send({ valid: true, path: safePath });
      } catch {
        statStep.fail('path does not exist');
        step.succeed(undefined, { valid: false });
        return reply.send({
          valid: false,
          path: safePath,
          error: WORKSPACE_ERROR_MESSAGES.pathDoesNotExist,
        });
      }
    },
  );

  app.get(
    '/workspace/tree',
    { preHandler: requireAuth },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step, child } = startRequestWorkflow(request, 'workspace.tree');
      const user = request.user as JwtPayload;
      const schema = z.object({
        path: z.string(),
        depth: z.coerce.number().int().min(1).max(MAX_DEPTH).default(2),
        // SSH 远程工作区身份：与 `/workspace/file`、`/workspace/file/binary` 同构。
        // 缺失时行为与改动前完全一致（纯本地树）。
        workspaceRoot: z.string().optional(),
        sessionId: z.string().min(1).optional(),
        sshConnectionId: z.string().min(1).optional(),
      });

      const parseStep = child('parse-query');
      const parsed = parseQuery(schema, request.query);
      parseStep.succeed(undefined, { depth: parsed.depth });

      // SSH 分支必须早于任何本地路径校验返回：命中 SSH 时提前回包，
      // `local`（会话未绑定 SSH）才继续走本地逻辑。语义见 workspace-ssh-routes.ts。
      if (
        (
          await handleSshWorkspaceOp({
            reply,
            user: user.sub,
            op: 'tree',
            identity: sshIdentityFrom(parsed),
            path: parsed.path,
            depth: parsed.depth,
          })
        ).kind === 'handled'
      ) {
        return reply;
      }

      const pathStep = child('path-safety');
      // 未绑定工作区会话回退默认工作区（与 `/workspace/file` 同口径，见
      // resolveLocalFilePath）：文件树据此浏览未绑定会话创建的文件。
      const resolution = resolveLocalFilePath({
        path: parsed.path,
        ...(parsed.workspaceRoot !== undefined ? { workspaceRoot: parsed.workspaceRoot } : {}),
        ...(parsed.sessionId !== undefined ? { sessionId: parsed.sessionId } : {}),
        userId: user.sub,
      });
      if (resolution.kind === 'forbidden') {
        pathStep.fail(resolution.message);
        step.fail(resolution.message);
        return reply.status(403).send({
          nodes: [],
          error: resolution.message,
        });
      }
      const { safePath, usesDefaultWorkspace } = resolution;
      pathStep.succeed(undefined, { usesDefaultWorkspace });
      // 回退默认工作区时不做 per-user allowlist 检查（与 file 端点同口径）。
      if (!usesDefaultWorkspace && !checkUserWorkspaceAccess(request, reply, safePath)) return;
      // 刻意不对根路径做 `shouldIgnore` / `shouldProtect` 判定：树的可见性只由
      // `WORKSPACE_TREE_IGNORED_DIRS` 决定（见 `readTree` 注释）。命中 `.gitignore`
      // 或 `.agentignore` 的目录仍然可展开，其中文件的**读取**由各自端点
      // （`/workspace/file` 等的 `shouldProtect`）拒绝，与树的可见性互不影响。

      const statStep = child('stat');
      try {
        const stat = await fsp.stat(safePath);
        if (!stat.isDirectory()) {
          statStep.fail('not a directory');
          step.fail('not a directory');
          return reply.status(400).send({
            nodes: [],
            error: WORKSPACE_ERROR_MESSAGES.pathNotDirectory,
          });
        }
        statStep.succeed(undefined, { isDirectory: true });
      } catch {
        statStep.fail('path not found');
        step.fail('path not found');
        return reply.status(404).send({
          nodes: [],
          error: WORKSPACE_ERROR_MESSAGES.pathDoesNotExist,
        });
      }

      const readStep = child('read-tree', undefined, {
        depth: parsed.depth,
        maxDepth: MAX_DEPTH,
        maxEntries: MAX_ENTRIES,
      });
      const counter = { count: 0 };
      const nodes = await readTree(safePath, parsed.depth, counter);
      readStep.succeed(undefined, { returnedNodes: nodes.length, visitedEntries: counter.count });
      step.succeed(undefined, { returnedNodes: nodes.length, visitedEntries: counter.count });

      return reply.send({ nodes });
    },
  );

  /**
   * GET /workspace/files/search?path=&q=&limit=&refresh=
   *
   * 在缓存索引上做服务端检索，服务端分开返回 `files` 与 `directories`：
   * 浏览模式（`q` 为空或带 `/`）目录在前、再按片段排序；搜索模式按相关性
   * 排序（精确 > 前缀 > 子串 > 路径子串），同分时文件优先、浅层优先。
   * UI 负责先渲染目录行再渲染文件行。只返回相对路径。
   *
   * `refresh=1` 表示用户手动刷新索引：跳过 TTL 缓存重建一次后再检索。
   */
  app.get(
    '/workspace/files/search',
    { preHandler: requireAuth },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step, child } = startRequestWorkflow(request, 'workspace.files.search');
      const user = request.user as JwtPayload;
      const schema = z.object({
        path: z.string(),
        q: z.string().max(200).optional(),
        limit: z.coerce.number().int().min(1).max(WORKSPACE_FILE_SEARCH_MAX_LIMIT).optional(),
        refresh: z.enum(['0', '1']).optional(),
        sessionId: z.string().min(1).optional(),
        sshConnectionId: z.string().min(1).optional(),
      });

      const parseStep = child('parse-query');
      const parsed = parseQuery(schema, request.query);
      const query = parsed.q ?? '';
      const limit = parsed.limit ?? WORKSPACE_FILE_SEARCH_DEFAULT_LIMIT;
      const forceRefresh = parsed.refresh === '1';
      parseStep.succeed(undefined, { query, limit, forceRefresh });

      // SSH 绑定会话：在远端索引上检索，必须早于任何本地路径校验返回，否则
      // Windows 网关会把远端 POSIX 工作区误判为跨主机路径而抛错。
      if (parsed.sessionId) {
        // 先解析 SSH 绑定：客户端现在对每个会话都带 sessionId（含本地会话）。
        // 只有确认是 SSH 绑定会话时做归属校验；未绑定的（unbound）他人 / 本地
        // 会话继续走本地逻辑，不再被误判为越权 SSH 会话。
        const resolution = await resolveSshRemoteExecutionContext(parsed.sessionId);
        if (resolution.kind !== 'unbound') {
          // sessionId 完全由客户端提供，而远端解析器读 `sessions` 行时不带用户
          // 过滤、绑定注册表又是全局的：不先做归属校验，任何登录用户都能借他人
          // 的 SSH 绑定会话读到对方的远端工作区列表。
          try {
            requireOwnedSshSession(user.sub, parsed.sessionId);
          } catch {
            step.fail('session forbidden');
            return reply.status(404).send({
              files: [],
              directories: [],
              truncated: false,
              error: '会话不存在或无权访问。',
            });
          }
          if (resolution.kind === 'unavailable') {
            const reasonLabel =
              resolution.reason === 'error' ? '连接失败（error）' : '未连接（disconnected）';
            step.fail('ssh unavailable');
            return reply.status(409).send({
              files: [],
              directories: [],
              truncated: false,
              error: `会话绑定的 SSH 连接 ${resolution.hostLabel} 当前不可用：${reasonLabel}，无法检索远程工作区文件。请先在设置 → 开发者工具 → SSH 远程连接中恢复该连接后重试。`,
            });
          }
          // 远端索引构建前先扣限流预算：冷启动会执行一次远端 find，被拒绝的
          // 请求绝不能触发它。键按连接 + 远端根隔离，与本地根互不干扰。
          const sshStep = child('ssh-search', undefined, {
            connectionId: resolution.context.connectionId,
          });
          const sshThrottleKey = `${user.sub}::ssh:${resolution.context.connectionId}:${resolution.context.baseDir}`;
          const decision = workspaceFileSearchThrottle.tryConsume(sshThrottleKey);
          if (!decision.allowed) {
            sshStep.fail('rate limited');
            step.fail('rate limited');
            return reply
              .status(429)
              .header('Retry-After', String(Math.ceil(decision.retryAfterMs / 1000)))
              .send({
                files: [],
                directories: [],
                truncated: false,
                error: WORKSPACE_ERROR_MESSAGES.searchRateLimited,
              });
          }

          // 忽略客户端 path：远端检索根一律取服务端解析出的 baseDir。
          const result = await searchSshWorkspaceFileIndex({
            context: resolution.context,
            query,
            limit,
            forceRefresh,
          });
          sshStep.succeed(undefined, {
            returnedFiles: result.files.length,
            returnedDirectories: result.directories.length,
          });
          step.succeed(undefined, {
            returnedFiles: result.files.length,
            returnedDirectories: result.directories.length,
          });
          return reply.send({
            root: result.root,
            query,
            files: result.files,
            directories: result.directories,
            truncated: result.truncated,
            count: result.count,
          });
        }
        // `unbound`：会话未绑定 SSH，继续走本地逻辑。
      }

      // 草稿会话（尚无 sessionId）直接指定 SSH 连接 + 远端绝对路径检索。
      if (!parsed.sessionId && parsed.sshConnectionId) {
        const service = getSshService();
        const connection = service.getConnection(user.sub, parsed.sshConnectionId);
        if (!connection) {
          throw ApiError.badRequest('SSH 连接不存在或无权访问。');
        }
        // 草稿会话没有 sessionId，连接状态只能直接读连接本身；断线/连接中时
        // 若静默返回空 200，前端会误以为「远端工作区就是空的」。
        if (connection.status !== 'connected') {
          const statusLabel =
            connection.status === 'error'
              ? '连接失败（error）'
              : connection.status === 'connecting'
                ? '连接中（connecting）'
                : '未连接（disconnected）';
          step.fail('ssh unavailable');
          return reply.status(409).send({
            files: [],
            directories: [],
            truncated: false,
            error: `SSH 连接 ${connection.username}@${connection.host}:${connection.port} 当前不可用：${statusLabel}，无法检索远程工作区文件。请先在设置 → 开发者工具 → SSH 远程连接中恢复该连接后重试。`,
          });
        }
        const remotePath = normalizeSshRemoteWorkingDirectory(parsed.path);
        if (!remotePath || !remotePath.startsWith('/')) {
          throw ApiError.badRequest('SSH 远程工作区路径必须是绝对 POSIX 路径。');
        }

        const sshStep = child('ssh-search', undefined, { connectionId: parsed.sshConnectionId });
        const sshThrottleKey = `${user.sub}::ssh:${parsed.sshConnectionId}:${remotePath}`;
        const decision = workspaceFileSearchThrottle.tryConsume(sshThrottleKey);
        if (!decision.allowed) {
          sshStep.fail('rate limited');
          step.fail('rate limited');
          return reply
            .status(429)
            .header('Retry-After', String(Math.ceil(decision.retryAfterMs / 1000)))
            .send({
              files: [],
              directories: [],
              truncated: false,
              error: WORKSPACE_ERROR_MESSAGES.searchRateLimited,
            });
        }

        const context: SshRemoteExecutionContext = {
          sessionId: '',
          boundSessionId: '',
          connectionId: parsed.sshConnectionId,
          host: connection.host,
          username: connection.username,
          port: connection.port,
          baseDir: remotePath,
          proxy: createSSHToolProxy(service.getManager(), parsed.sshConnectionId),
        };
        const result = await searchSshWorkspaceFileIndex({
          context,
          query,
          limit,
          forceRefresh,
        });
        sshStep.succeed(undefined, {
          returnedFiles: result.files.length,
          returnedDirectories: result.directories.length,
        });
        step.succeed(undefined, {
          returnedFiles: result.files.length,
          returnedDirectories: result.directories.length,
        });
        return reply.send({
          root: result.root,
          query,
          files: result.files,
          directories: result.directories,
          truncated: result.truncated,
          count: result.count,
        });
      }

      const pathStep = child('path-safety');
      // 未绑定工作区会话回退默认工作区（与 `/workspace/file` 同口径，见
      // resolveLocalFilePath）：@ 文件引用在无工作区会话里也能检索。
      const localResolution = resolveLocalFilePath({
        path: parsed.path,
        ...(parsed.sessionId !== undefined ? { sessionId: parsed.sessionId } : {}),
        userId: user.sub,
      });
      if (localResolution.kind === 'forbidden') {
        pathStep.fail(localResolution.message);
        step.fail(localResolution.message);
        return reply.status(403).send({
          files: [],
          directories: [],
          truncated: false,
          error: localResolution.message,
        });
      }
      const { safePath, usesDefaultWorkspace } = localResolution;
      pathStep.succeed(undefined, { usesDefaultWorkspace });
      // 回退默认工作区时不做 per-user allowlist 检查（与 file 端点同口径）。
      if (!usesDefaultWorkspace && !checkUserWorkspaceAccess(request, reply, safePath)) return;
      const ignoreRoot = resolveWorkspaceRootForPath(safePath);
      const ignoreRules = await getWorkspaceIgnoreManager(ignoreRoot);
      if (
        ignoreRules.shouldProtect(safePath) ||
        ignoreRules.shouldIgnore(safePath, { scope: 'explicit-directory' })
      ) {
        step.fail('ignored path');
        return reply.status(403).send({
          files: [],
          directories: [],
          truncated: false,
          error: WORKSPACE_ERROR_MESSAGES.forbiddenByIgnoreRules,
        });
      }

      // Rate guard must run BEFORE `getWorkspaceFileIndex`: a cache miss walks
      // the whole workspace, so a rejected request must never start one.
      const throttleKey = `${user.sub}::${ignoreRoot}`;
      const decision = workspaceFileSearchThrottle.tryConsume(throttleKey);
      if (!decision.allowed) {
        step.fail('rate limited');
        return reply
          .status(429)
          .header('Retry-After', String(Math.ceil(decision.retryAfterMs / 1000)))
          .send({
            files: [],
            directories: [],
            truncated: false,
            error: WORKSPACE_ERROR_MESSAGES.searchRateLimited,
          });
      }

      const statStep = child('stat');
      try {
        const stat = await fsp.stat(safePath);
        if (!stat.isDirectory()) {
          statStep.fail('not a directory');
          step.fail('not a directory');
          return reply.status(400).send({
            files: [],
            directories: [],
            truncated: false,
            error: WORKSPACE_ERROR_MESSAGES.pathNotDirectory,
          });
        }
        statStep.succeed(undefined, { isDirectory: true });
      } catch {
        statStep.fail('path not found');
        step.fail('path not found');
        return reply.status(404).send({
          files: [],
          directories: [],
          truncated: false,
          error: WORKSPACE_ERROR_MESSAGES.pathDoesNotExist,
        });
      }

      const searchStep = child('search-files', undefined, { limit });
      // `.gitignore` 不参与 `@` 列表的可见性（那是「不进版本库」，不是「不可见」）。
      // 过滤只由索引内部完成：硬编码依赖 / VCS 目录 + 安全策略（`.agentignore` / 内置
      // 敏感模式），因此这里不再需要「显式 `dir/` 前缀临时绕开 gitignore」的旁路。
      const index = await getWorkspaceFileIndex({
        rootPath: safePath,
        ignoreRoot,
        forceRefresh,
      });
      const { files, directories } = searchWorkspaceFileIndex({ index, query, limit });
      searchStep.succeed(undefined, {
        returnedFiles: files.length,
        returnedDirectories: directories.length,
        indexedFiles: index.files.length,
      });
      step.succeed(undefined, {
        returnedFiles: files.length,
        returnedDirectories: directories.length,
      });

      return reply.send({
        root: safePath,
        query,
        files,
        directories,
        truncated: index.truncated,
        count: files.length + directories.length,
      });
    },
  );

  /**
   * GET /workspace/files/index-version?path=
   *
   * 只读、O(1) 的工作区文件索引「版本」查询：前端内置浏览器预览轮询它来判断
   * 工作区文件是否变化（Agent 写盘 / 用户保存都会让版本前进），变化时刷新预览。
   *
   * 与 `/workspace/files/search` 不同：这里**不触发**索引构建，也不占用文件索引
   * 全量扫描的限流预算——只读一个进程内计数器，代价恒定。
   *
   * 未绑定工作区的会话（前端只会给出 `__session__:<id>` 这类 UI 作用域键，而非
   * 绝对路径）回退到「未绑定会话默认工作区」，让预览刷新在无工作区时也能工作；
   * 但显式传入的绝对路径若不在允许范围内，仍然按白名单拒绝。
   */
  app.get(
    '/workspace/files/index-version',
    { preHandler: requireAuth },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step, child } = startRequestWorkflow(request, 'workspace.files.index-version');
      const schema = z.object({ path: z.string().optional() });

      const parseStep = child('parse-query');
      const parsed = parseQuery(schema, request.query);
      parseStep.succeed();

      const pathStep = child('path-safety');
      const requestedPath = parsed.path?.trim() ?? '';
      const explicitSafePath = requestedPath
        ? validateWorkspacePathForRequest(requestedPath)
        : null;
      if (requestedPath && explicitSafePath === null && isWorkspaceAbsolutePath(requestedPath)) {
        // 显式给出的绝对路径却不在允许范围内：不放宽白名单，照旧拒绝。
        pathStep.fail('forbidden path');
        step.fail('forbidden path');
        return reply.status(403).send({ error: WORKSPACE_ERROR_MESSAGES.forbiddenPath });
      }
      const usesDefaultWorkspace = explicitSafePath === null;
      const safePath = explicitSafePath ?? resolveUnboundSessionWorkspaceFallback();
      pathStep.succeed(undefined, { usesDefaultWorkspace });
      if (!usesDefaultWorkspace && !checkUserWorkspaceAccess(request, reply, safePath)) return;

      const version = getWorkspaceFileIndexVersion(safePath);
      step.succeed(undefined, { version, usesDefaultWorkspace });
      return reply.send({ root: safePath, version });
    },
  );

  app.get(
    '/workspace/file',
    { preHandler: requireAuth },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step, child } = startRequestWorkflow(request, 'workspace.file.get');
      const user = request.user as JwtPayload;
      const schema = z.object({
        path: z.string(),
        // Optional caller-supplied workspace boundary. When present
        // the requested file MUST live under this root, not just
        // under any allowed WORKSPACE_ROOT. Front-end callers should
        // always supply the user's active workspace root so opening
        // a file in chat / file tree / search hit can never leak a
        // file from a sibling project that the same login also
        // happens to own. The server still applies its own root
        // safety check on top, so a client that omits this parameter
        // (e.g. legacy code paths) keeps working.
        workspaceRoot: z.string().optional(),
        // SSH 远端读取标识：任一存在时在本地路径校验之前解析远端上下文并
        // 直接返回，避免 Windows 网关把远端 POSIX 路径误判为跨主机路径。
        sessionId: z.string().min(1).optional(),
        sshConnectionId: z.string().min(1).optional(),
        // 只读预览（工具卡缩略图 / 悬浮预览）可显式声明目标允许落在
        // `workspaceRoot` 之外：会话转录里的图片可能来自另一个项目目录。
        // 仅跳过调用方根的收窄判定；全局 WORKSPACE_ROOTS、用户 allowlist、
        // 内置敏感模式（.env / 私钥 / .db 等）与 10MB 上限仍然生效。缺省维持严格收窄（403）。
        allowOutsideWorkspace: z.enum(['0', '1']).optional(),
      });

      const parseStep = child('parse-query');
      const parsed = parseQuery(schema, request.query);
      parseStep.succeed();

      // SSH 绑定会话（sessionId）或草稿会话（sshConnectionId + 远端根）：
      // 必须早于任何本地路径校验返回，本分支不触碰 checkUserWorkspaceAccess /
      // ignore 规则 / validateWorkspacePathForRequest。
      if (parsed.sessionId !== undefined || parsed.sshConnectionId !== undefined) {
        const sshStep = child('ssh-preview', undefined, {
          hasSession: parsed.sessionId !== undefined,
          hasConnection: parsed.sshConnectionId !== undefined,
        });
        let resolution: SshPreviewResolution;
        try {
          resolution = await resolveSshPreviewContext({
            user: user.sub,
            ...(parsed.sessionId !== undefined ? { sessionId: parsed.sessionId } : {}),
            ...(parsed.sshConnectionId !== undefined
              ? { sshConnectionId: parsed.sshConnectionId }
              : {}),
            ...(parsed.workspaceRoot !== undefined ? { workspaceRoot: parsed.workspaceRoot } : {}),
            // `workspaceRoot` 缺失时用它兜底判「本地 / 远端」：前端在根未知时
            // 不带 workspaceRoot，只判根会让明确位于本地工作区内的路径被送去
            // 远端 SFTP（远端未启用 sftp 时即 501）。
            path: parsed.path,
          });
        } catch (error) {
          const previewError = classifySshPreviewError(error);
          sshStep.fail(previewError.message);
          step.fail(previewError.message);
          return reply.status(previewError.statusCode).send({ error: previewError.message });
        }

        if (resolution.kind === 'ready') {
          const remotePath = resolveRemotePath(resolution.context, parsed.path);
          if (!isRemotePathWithinRoot(remotePath, resolution.context.baseDir)) {
            sshStep.fail('path outside remote workspace');
            step.fail('path outside remote workspace');
            return reply.status(403).send({ error: '目标路径超出当前工作区范围。' });
          }
          // 远端读取无法预判体积，对所有 SSH 预览统一限并发（见 sshFilePreviewGate）。
          const sshGate = await sshFilePreviewGate.acquire(
            sshPreviewKey(user.sub, {
              sessionId: parsed.sessionId,
              sshConnectionId: parsed.sshConnectionId,
            }),
          );
          if (!sshGate.ok) {
            sshStep.fail('preview gate saturated');
            step.fail('preview gate saturated');
            return reply
              .status(429)
              .header(
                'Retry-After',
                String(Math.max(1, Math.ceil((sshGate.retryAfterMs ?? 1) / 1000))),
              )
              .send({ error: WORKSPACE_ERROR_MESSAGES.previewBusy });
          }
          try {
            const file = await readRemoteTextFile(resolution.context, remotePath, MAX_FILE_BYTES);
            sshStep.succeed(undefined, { truncated: file.truncated });
            step.succeed(undefined, { truncated: file.truncated });
            return reply.send({
              path: file.path,
              content: file.content,
              truncated: file.truncated,
            });
          } catch (error) {
            const previewError = classifySshPreviewError(error);
            sshStep.fail(previewError.message);
            step.fail(previewError.message);
            return reply.status(previewError.statusCode).send({ error: previewError.message });
          } finally {
            sshGate.release?.();
          }
        }
        // `local`：会话未绑定 SSH，继续走本地逻辑。
      }

      const pathStep = child('path-safety');
      const resolution = resolveLocalFilePath({
        path: parsed.path,
        ...(parsed.workspaceRoot !== undefined ? { workspaceRoot: parsed.workspaceRoot } : {}),
        ...(parsed.sessionId !== undefined ? { sessionId: parsed.sessionId } : {}),
        ...(parsed.allowOutsideWorkspace === '1' ? { allowOutsideWorkspace: true } : {}),
        userId: user.sub,
      });
      if (resolution.kind === 'forbidden') {
        pathStep.fail(resolution.message);
        step.fail(resolution.message);
        return reply.status(403).send({ error: resolution.message });
      }
      const { safePath, usesDefaultWorkspace } = resolution;
      pathStep.succeed(undefined, { usesDefaultWorkspace });
      // 回退到未绑定会话默认工作区时不做 per-user allowlist 检查：该目录不属于
      // 任何用户工作区（allowlist 由用户自己的会话 workingDirectory 导出），与
      // `/workspace/files/index-version` 的回退口径一致。
      if (!usesDefaultWorkspace && !checkUserWorkspaceAccess(request, reply, safePath)) return;
      await ensureIgnoreRulesLoadedForPath(safePath);
      // 只读预览只保留内置敏感模式（.env / 私钥 / .db / .git 等）；`.agentignore`
      // 是 agent 策略，不应阻止用户在工作台预览文件树里可见的文件。
      if (defaultIgnoreManager.shouldProtectForPreview(safePath)) {
        step.fail('ignored path');
        return reply.status(403).send({ error: WORKSPACE_ERROR_MESSAGES.forbiddenByIgnoreRules });
      }

      const statStep = child('stat');
      let stat: Stats;
      try {
        stat = await fsp.stat(safePath);
      } catch {
        statStep.fail('file not found');
        step.fail('file not found');
        return reply.status(404).send({ error: WORKSPACE_ERROR_MESSAGES.fileNotFound });
      }

      if (!stat.isFile()) {
        statStep.fail('not a file');
        step.fail('not a file');
        return reply.status(400).send({ error: WORKSPACE_ERROR_MESSAGES.pathNotFile });
      }
      statStep.succeed(undefined, { size: stat.size });

      // 超限一律拒绝，不做静默截断。截断内容进入编辑器基线后，任何一次保存都会
      // 把源文件写短（不可逆损坏）。与二进制端点保持同一口径。
      if (stat.size > MAX_FILE_BYTES) {
        step.fail('file too large');
        return reply.status(413).send({ error: WORKSPACE_ERROR_MESSAGES.fileTooLargeForPreview });
      }

      // ── 条件请求：内容未变直接 304 ─────────────────────────────────────────
      // 放在体积上限判定**之后**（超限文件必须照旧 413，客户端手里没有可复用内容）、
      // 并发门控**之前**（304 不读文件，不该占用大文件预览的预算，否则一次缓存
      // 命中会被排在真正要读大文件的请求后面白等）。
      //
      // `no-cache` = 允许缓存但每次使用前必须回源验证（≠ `no-store` 不缓存）：
      // 浏览器仍会存下响应体，304 时直接复用，省掉的正是响应体传输。文本是用户
      // 可能正在编辑的内容，新鲜度优先于省一次往返——详见 workspace-file-etag.ts。
      const conditional = evaluateFileConditionalRequest({
        ifNoneMatch: readIfNoneMatchHeader(request.headers),
        stat,
      });
      reply.header('etag', conditional.etag);
      reply.header('cache-control', 'private, no-cache');
      if (conditional.notModified) {
        step.succeed(undefined, { notModified: true, size: stat.size });
        return reply.code(304).send();
      }

      const readStep = child('read', undefined, { size: stat.size });
      // 只有大文件计入并发预算：小文件不排队，避免给日常浏览平白增加延迟。
      const needsGate = stat.size > LARGE_PREVIEW_FILE_BYTES;
      const gateResult = needsGate
        ? await largeFilePreviewGate.acquire(largePreviewKey(user.sub, parsed.workspaceRoot))
        : { ok: true, release: undefined };
      if (!gateResult.ok) {
        readStep.fail('preview gate saturated');
        step.fail('preview gate saturated');
        return reply
          .status(429)
          .header(
            'Retry-After',
            String(Math.max(1, Math.ceil((gateResult.retryAfterMs ?? 1) / 1000))),
          )
          .send({ error: WORKSPACE_ERROR_MESSAGES.previewBusy });
      }

      const fd = await fsp.open(safePath, 'r');
      try {
        const buffer = Buffer.alloc(stat.size);
        await fd.read(buffer, 0, buffer.length, 0);
        const content = buffer.toString('utf8');
        readStep.succeed(undefined, { bytesRead: buffer.length, gated: needsGate });
        step.succeed(undefined, { bytesRead: buffer.length });
        return reply.send({ path: safePath, content, truncated: false, etag: conditional.etag });
      } finally {
        await fd.close();
        gateResult.release?.();
      }
    },
  );

  /**
   * GET /workspace/file/stat?path=&workspaceRoot=
   *
   * 轻量文件指纹：只做一次 `stat`（SSH 走一次远端 stat），返回 `size` /
   * `mtimeMs` / `etag`。前端活动文件预览轮询它判断磁盘内容是否变化，变化后才
   * 重读正文；避免每轮把整份文件重新传输一遍。
   */
  app.get(
    '/workspace/file/stat',
    { preHandler: requireAuth },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step, child } = startRequestWorkflow(request, 'workspace.file.stat');
      const user = request.user as JwtPayload;
      const schema = z.object({
        path: z.string(),
        workspaceRoot: z.string().optional(),
        sessionId: z.string().min(1).optional(),
        sshConnectionId: z.string().min(1).optional(),
        allowOutsideWorkspace: z.enum(['0', '1']).optional(),
      });

      const parsed = parseQuery(schema, request.query);
      // 指纹必须始终反映磁盘当前状态，不能被浏览器 HTTP 缓存复用。
      reply.header('cache-control', 'private, no-store');

      if (parsed.sessionId !== undefined || parsed.sshConnectionId !== undefined) {
        const sshStep = child('ssh-preview', undefined, {
          hasSession: parsed.sessionId !== undefined,
          hasConnection: parsed.sshConnectionId !== undefined,
        });
        let resolution: SshPreviewResolution;
        try {
          resolution = await resolveSshPreviewContext({
            user: user.sub,
            ...(parsed.sessionId !== undefined ? { sessionId: parsed.sessionId } : {}),
            ...(parsed.sshConnectionId !== undefined
              ? { sshConnectionId: parsed.sshConnectionId }
              : {}),
            ...(parsed.workspaceRoot !== undefined ? { workspaceRoot: parsed.workspaceRoot } : {}),
            path: parsed.path,
          });
        } catch (error) {
          const previewError = classifySshPreviewError(error);
          sshStep.fail(previewError.message);
          step.fail(previewError.message);
          return reply.status(previewError.statusCode).send({ error: previewError.message });
        }

        if (resolution.kind === 'ready') {
          const remotePath = resolveRemotePath(resolution.context, parsed.path);
          if (!isRemotePathWithinRoot(remotePath, resolution.context.baseDir)) {
            sshStep.fail('path outside remote workspace');
            step.fail('path outside remote workspace');
            return reply.status(403).send({ error: '目标路径超出当前工作区范围。' });
          }
          try {
            const stat = await readRemoteFileStat(resolution.context, remotePath);
            const etag = buildWorkspaceFileEtag(stat);
            sshStep.succeed(undefined, { size: stat.size });
            step.succeed(undefined, { size: stat.size });
            return reply.send({
              path: remotePath,
              exists: true,
              isFile: true,
              size: stat.size,
              mtimeMs: stat.mtimeMs,
              etag,
            });
          } catch (error) {
            const previewError = classifySshPreviewError(error);
            sshStep.fail(previewError.message);
            step.fail(previewError.message);
            return reply.status(previewError.statusCode).send({ error: previewError.message });
          }
        }
        // `local`：会话未绑定 SSH，继续走本地逻辑。
      }

      const pathStep = child('path-safety');
      const resolution = resolveLocalFilePath({
        path: parsed.path,
        ...(parsed.workspaceRoot !== undefined ? { workspaceRoot: parsed.workspaceRoot } : {}),
        ...(parsed.sessionId !== undefined ? { sessionId: parsed.sessionId } : {}),
        ...(parsed.allowOutsideWorkspace === '1' ? { allowOutsideWorkspace: true } : {}),
        userId: user.sub,
      });
      if (resolution.kind === 'forbidden') {
        pathStep.fail(resolution.message);
        step.fail(resolution.message);
        return reply.status(403).send({ error: resolution.message });
      }
      const { safePath, usesDefaultWorkspace } = resolution;
      pathStep.succeed(undefined, { usesDefaultWorkspace });
      if (!usesDefaultWorkspace && !checkUserWorkspaceAccess(request, reply, safePath)) return;
      await ensureIgnoreRulesLoadedForPath(safePath);
      if (defaultIgnoreManager.shouldProtectForPreview(safePath)) {
        step.fail('ignored path');
        return reply.status(403).send({ error: WORKSPACE_ERROR_MESSAGES.forbiddenByIgnoreRules });
      }

      const statStep = child('stat');
      let stat: Stats;
      try {
        stat = await fsp.stat(safePath);
      } catch {
        statStep.fail('file not found');
        step.fail('file not found');
        return reply.status(404).send({ error: WORKSPACE_ERROR_MESSAGES.fileNotFound });
      }
      if (!stat.isFile()) {
        statStep.fail('not a file');
        step.fail('not a file');
        return reply.status(400).send({ error: WORKSPACE_ERROR_MESSAGES.pathNotFile });
      }
      statStep.succeed(undefined, { size: stat.size });
      const etag = buildWorkspaceFileEtag(stat);
      step.succeed(undefined, { size: stat.size });
      return reply.send({
        path: safePath,
        exists: true,
        isFile: true,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        etag,
      });
    },
  );

  /**
   * GET /workspace/file/binary?path=&workspaceRoot=
   *
   * Returns the file as raw bytes with a guessed Content-Type.
   * Distinct from /workspace/file (which utf-8-decodes into a JSON
   * string field) — needed for binary previewables like .docx,
   * .xlsx, .pdf where any decode would corrupt the bytes.
   *
   * Same workspace + user allowlist + ignore-rules safety as the
   * text endpoint. Size capped at MAX_FILE_BYTES so a malicious
   * user can't pull GB-sized files.
   */
  app.get(
    '/workspace/file/binary',
    { preHandler: requireAuth },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step, child } = startRequestWorkflow(request, 'workspace.file.get-binary');
      const user = request.user as JwtPayload;
      const schema = z.object({
        path: z.string(),
        workspaceRoot: z.string().optional(),
        sessionId: z.string().min(1).optional(),
        sshConnectionId: z.string().min(1).optional(),
        allowOutsideWorkspace: z.enum(['0', '1']).optional(),
      });
      const parsed = parseQuery(schema, request.query);

      if (parsed.sessionId !== undefined || parsed.sshConnectionId !== undefined) {
        const sshStep = child('ssh-preview', undefined, {
          hasSession: parsed.sessionId !== undefined,
          hasConnection: parsed.sshConnectionId !== undefined,
        });
        let resolution: SshPreviewResolution;
        try {
          resolution = await resolveSshPreviewContext({
            user: user.sub,
            ...(parsed.sessionId !== undefined ? { sessionId: parsed.sessionId } : {}),
            ...(parsed.sshConnectionId !== undefined
              ? { sshConnectionId: parsed.sshConnectionId }
              : {}),
            ...(parsed.workspaceRoot !== undefined ? { workspaceRoot: parsed.workspaceRoot } : {}),
            // `workspaceRoot` 缺失时用它兜底判「本地 / 远端」：前端在根未知时
            // 不带 workspaceRoot，只判根会让明确位于本地工作区内的路径被送去
            // 远端 SFTP（远端未启用 sftp 时即 501）。
            path: parsed.path,
          });
        } catch (error) {
          const previewError = classifySshPreviewError(error);
          sshStep.fail(previewError.message);
          step.fail(previewError.message);
          return reply.status(previewError.statusCode).send({ error: previewError.message });
        }

        if (resolution.kind === 'ready') {
          const remotePath = resolveRemotePath(resolution.context, parsed.path);
          if (!isRemotePathWithinRoot(remotePath, resolution.context.baseDir)) {
            sshStep.fail('path outside remote workspace');
            step.fail('path outside remote workspace');
            return reply.status(403).send({ error: '目标路径超出当前工作区范围。' });
          }
          const sshGate = await sshFilePreviewGate.acquire(
            sshPreviewKey(user.sub, {
              sessionId: parsed.sessionId,
              sshConnectionId: parsed.sshConnectionId,
            }),
          );
          if (!sshGate.ok) {
            sshStep.fail('preview gate saturated');
            step.fail('preview gate saturated');
            return reply
              .status(429)
              .header(
                'Retry-After',
                String(Math.max(1, Math.ceil((sshGate.retryAfterMs ?? 1) / 1000))),
              )
              .send({ error: WORKSPACE_ERROR_MESSAGES.previewBusy });
          }
          try {
            const file = await readRemoteBinaryFile(resolution.context, remotePath, MAX_FILE_BYTES);
            sshStep.succeed(undefined, { bytesRead: file.data.length });
            step.succeed(undefined, { bytesRead: file.data.length, contentType: file.contentType });
            reply.header('Content-Type', file.contentType);
            reply.header('Content-Length', String(file.data.length));
            reply.header('Cache-Control', 'private, max-age=30');
            return reply.send(file.data);
          } catch (error) {
            const previewError = classifySshPreviewError(error);
            sshStep.fail(previewError.message);
            step.fail(previewError.message);
            return reply.status(previewError.statusCode).send({ error: previewError.message });
          } finally {
            sshGate.release?.();
          }
        }
        // `local`：会话未绑定 SSH，继续走本地逻辑。
      }

      const resolution = resolveLocalFilePath({
        path: parsed.path,
        ...(parsed.workspaceRoot !== undefined ? { workspaceRoot: parsed.workspaceRoot } : {}),
        ...(parsed.sessionId !== undefined ? { sessionId: parsed.sessionId } : {}),
        ...(parsed.allowOutsideWorkspace === '1' ? { allowOutsideWorkspace: true } : {}),
        userId: user.sub,
      });
      if (resolution.kind === 'forbidden') {
        step.fail(resolution.message);
        return reply.status(403).send({ error: resolution.message });
      }
      const { safePath, usesDefaultWorkspace } = resolution;
      // 回退默认工作区时不做 per-user allowlist 检查（与文本端点同口径）。
      if (!usesDefaultWorkspace && !checkUserWorkspaceAccess(request, reply, safePath)) return;
      await ensureIgnoreRulesLoadedForPath(safePath);
      if (defaultIgnoreManager.shouldProtectForPreview(safePath)) {
        step.fail('ignored path');
        return reply.status(403).send({ error: WORKSPACE_ERROR_MESSAGES.forbiddenByIgnoreRules });
      }

      let stat: Stats;
      try {
        stat = await fsp.stat(safePath);
      } catch {
        step.fail('file not found');
        return reply.status(404).send({ error: WORKSPACE_ERROR_MESSAGES.fileNotFound });
      }
      if (!stat.isFile()) {
        step.fail('not a file');
        return reply.status(400).send({ error: WORKSPACE_ERROR_MESSAGES.pathNotFile });
      }
      if (stat.size > MAX_FILE_BYTES) {
        step.fail('file too large');
        return reply.status(413).send({ error: WORKSPACE_ERROR_MESSAGES.fileTooLargeForPreview });
      }

      const contentType = contentTypeForPath(safePath);

      // ── 条件请求：内容未变直接 304 ─────────────────────────────────────────
      // 与文本端点同一份判定（`workspace-file-etag.ts`），但 `Cache-Control` 刻意
      // 不同：二进制是图片 / PDF / 字体这类几乎只读的内容，保留既有 `max-age=30`
      // ——30 s 内浏览器连请求都不发（最快），30 s 后才走条件请求拿 304。
      const conditional = evaluateFileConditionalRequest({
        ifNoneMatch: readIfNoneMatchHeader(request.headers),
        stat,
      });
      reply.header('etag', conditional.etag);
      reply.header('cache-control', 'private, max-age=30');
      if (conditional.notModified) {
        step.succeed(undefined, { notModified: true, size: stat.size });
        return reply.code(304).send();
      }

      // 与文本端点同一套并发预算（见 largeFilePreviewGate 注释）。
      const needsGate = stat.size > LARGE_PREVIEW_FILE_BYTES;
      const gateResult = needsGate
        ? await largeFilePreviewGate.acquire(largePreviewKey(user.sub, parsed.workspaceRoot))
        : { ok: true, release: undefined };
      if (!gateResult.ok) {
        step.fail('preview gate saturated');
        return reply
          .status(429)
          .header(
            'Retry-After',
            String(Math.max(1, Math.ceil((gateResult.retryAfterMs ?? 1) / 1000))),
          )
          .send({ error: WORKSPACE_ERROR_MESSAGES.previewBusy });
      }

      const fd = await fsp.open(safePath, 'r');
      try {
        const buffer = Buffer.alloc(stat.size);
        await fd.read(buffer, 0, buffer.length, 0);
        step.succeed(undefined, { bytesRead: buffer.length, contentType });
        reply.header('Content-Type', contentType);
        reply.header('Content-Length', String(buffer.length));
        // Cache-Control 已在条件请求判定处设好（`private, max-age=30`），
        // 这里不再重复设置——两处各写一份迟早会改一处漏一处。
        return reply.send(buffer);
      } finally {
        await fd.close();
        gateResult.release?.();
      }
    },
  );

  app.put(
    '/workspace/file',
    { preHandler: requireAuth },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step, child } = startRequestWorkflow(request, 'workspace.file.put');
      const user = request.user as JwtPayload;
      const schema = z.object({
        path: z.string(),
        content: z.string(),
        sessionId: z.string().min(1).optional(),
        sshConnectionId: z.string().min(1).optional(),
        workspaceRoot: z.string().min(1).optional(),
        /** 确认覆盖自上次读取后被改动的文件；不传则冲突时 409。 */
        force: z.boolean().optional(),
      });

      const parseStep = child('parse-body');
      const parsed = parseBody(schema, request.body);
      parseStep.succeed();

      if (
        (
          await handleSshWorkspaceOp({
            reply,
            user: user.sub,
            op: 'writeFile',
            identity: sshIdentityFrom(parsed),
            path: parsed.path,
            content: parsed.content,
          })
        ).kind === 'handled'
      ) {
        return reply;
      }

      const pathStep = child('path-safety');
      // 未绑定工作区会话回退默认工作区（与读端点同口径，见 resolveLocalFilePath）。
      const resolution = resolveLocalFilePath({
        path: parsed.path,
        ...(parsed.workspaceRoot !== undefined ? { workspaceRoot: parsed.workspaceRoot } : {}),
        ...(parsed.sessionId !== undefined ? { sessionId: parsed.sessionId } : {}),
        userId: user.sub,
      });
      if (resolution.kind === 'forbidden') {
        pathStep.fail(resolution.message);
        step.fail(resolution.message);
        return reply.status(403).send({ error: resolution.message });
      }
      const { safePath, usesDefaultWorkspace } = resolution;
      await ensureIgnoreRulesLoadedForPath(safePath);
      pathStep.succeed(undefined, { usesDefaultWorkspace });
      // 回退默认工作区时不做 per-user allowlist 检查（与 file 读端点同口径）。
      if (!usesDefaultWorkspace && !checkUserWorkspaceAccess(request, reply, safePath)) return;

      // 写语义用 shouldProtect：与读端点同口径——.gitignore 只表达「不进版本库」，
      // 不构成写禁止；内置敏感模式（.env / *.db / .git 等）仍硬拒绝。
      // 此前写端点完全没有 ignore 校验，等于直连 API 就能覆写 .env。
      if (defaultIgnoreManager.shouldProtect(safePath)) {
        step.fail('ignored path');
        return reply.status(403).send({ error: WORKSPACE_ERROR_MESSAGES.forbiddenByIgnoreRules });
      }
      const policyDenial = policyFileWriteDenial(safePath, 'file');
      if (policyDenial) {
        step.fail('policy file');
        return reply.status(403).send({ error: policyDenial });
      }
      const writeStep = child('write');
      try {
        await assertFileWriteBaseline({
          filePath: safePath,
          force: parsed.force,
          sessionId: parsed.sessionId,
        });
      } catch (error) {
        if (error instanceof FileWriteConflictError) {
          writeStep.fail('file changed since read');
          step.fail('file changed since read');
          return reply.status(409).send({ code: error.code, error: error.message });
        }
        throw error;
      }
      try {
        await fsp.writeFile(safePath, parsed.content, 'utf8');
        if (parsed.sessionId) {
          await recordFileBaseline(parsed.sessionId, safePath);
        }
        invalidateWorkspaceFileIndex(safePath);
        const etag = await readLocalFileEtag(safePath);
        notifyWorkspaceFilesChanged(request, {
          path: safePath,
          ...(parsed.workspaceRoot !== undefined ? { workspaceRoot: parsed.workspaceRoot } : {}),
          ...(parsed.sessionId !== undefined ? { sessionId: parsed.sessionId } : {}),
        });
        writeStep.succeed(undefined, { bytes: parsed.content.length });
        step.succeed(undefined, { bytes: parsed.content.length });
        return reply.send({ success: true, path: safePath, ...(etag ? { etag } : {}) });
      } catch (err) {
        writeStep.fail(String(err));
        step.fail(String(err));
        return reply.status(500).send({ error: WORKSPACE_ERROR_MESSAGES.fileWriteFailed });
      }
    },
  );

  app.post(
    '/workspace/file',
    { preHandler: requireAuth },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step, child } = startRequestWorkflow(request, 'workspace.file.post');
      const user = request.user as JwtPayload;
      const schema = z.object({
        path: z.string(),
        content: z.string().default(''),
        workspaceRoot: z.string().optional(),
        sessionId: z.string().min(1).optional(),
        sshConnectionId: z.string().min(1).optional(),
      });

      const parseStep = child('parse-body');
      const parsed = parseBody(schema, request.body);
      parseStep.succeed();

      if (
        (
          await handleSshWorkspaceOp({
            reply,
            user: user.sub,
            op: 'writeFile',
            identity: sshIdentityFrom(parsed),
            path: parsed.path,
            content: parsed.content,
            mustNotExist: true,
          })
        ).kind === 'handled'
      ) {
        return reply;
      }

      const pathStep = child('path-safety');
      // 未绑定工作区会话回退默认工作区（与读端点同口径，见 resolveLocalFilePath）。
      const resolution = resolveLocalFilePath({
        path: parsed.path,
        ...(parsed.workspaceRoot !== undefined ? { workspaceRoot: parsed.workspaceRoot } : {}),
        ...(parsed.sessionId !== undefined ? { sessionId: parsed.sessionId } : {}),
        userId: user.sub,
      });
      if (resolution.kind === 'forbidden') {
        pathStep.fail(resolution.message);
        step.fail(resolution.message);
        return reply.status(403).send({ error: resolution.message });
      }
      const { safePath, usesDefaultWorkspace } = resolution;
      pathStep.succeed(undefined, { usesDefaultWorkspace });
      // 回退默认工作区时不做 per-user allowlist 检查（与 file 读端点同口径）。
      if (!usesDefaultWorkspace && !checkUserWorkspaceAccess(request, reply, safePath)) return;

      await ensureIgnoreRulesLoadedForPath(safePath);
      // 写语义用 shouldProtect：与读端点同口径——.gitignore 只表达「不进版本库」，
      // 不构成写禁止；内置敏感模式（.env / *.db / .git 等）仍硬拒绝。
      // 此前写端点完全没有 ignore 校验，等于直连 API 就能覆写 .env。
      if (defaultIgnoreManager.shouldProtect(safePath)) {
        step.fail('ignored path');
        return reply.status(403).send({ error: WORKSPACE_ERROR_MESSAGES.forbiddenByIgnoreRules });
      }
      const policyDenial = policyFileWriteDenial(safePath, 'file');
      if (policyDenial) {
        step.fail('policy file');
        return reply.status(403).send({ error: policyDenial });
      }
      const parentPath = resolve(join(safePath, '..'));
      const parentStep = child('parent-directory');
      try {
        const parentStat = await fsp.stat(parentPath);
        if (!parentStat.isDirectory()) {
          parentStep.fail('parent is not a directory');
          step.fail('parent is not a directory');
          return reply.status(400).send({ error: WORKSPACE_ERROR_MESSAGES.parentDirectoryInvalid });
        }
        parentStep.succeed();
      } catch {
        parentStep.fail('parent directory not found');
        step.fail('parent directory not found');
        return reply.status(404).send({ error: WORKSPACE_ERROR_MESSAGES.parentDirectoryNotFound });
      }

      const writeStep = child('create-file');
      try {
        const handle = await fsp.open(safePath, 'wx');
        try {
          await handle.writeFile(parsed.content, 'utf8');
        } finally {
          await handle.close();
        }
        invalidateWorkspaceFileIndex(safePath);
        const etag = await readLocalFileEtag(safePath);
        notifyWorkspaceFilesChanged(request, {
          path: safePath,
          ...(parsed.workspaceRoot !== undefined ? { workspaceRoot: parsed.workspaceRoot } : {}),
          ...(parsed.sessionId !== undefined ? { sessionId: parsed.sessionId } : {}),
        });
        writeStep.succeed(undefined, { bytes: parsed.content.length });
        step.succeed(undefined, { bytes: parsed.content.length });
        return reply.send({ success: true, path: safePath, ...(etag ? { etag } : {}) });
      } catch (error) {
        if (error instanceof Error && 'code' in error) {
          const code = String(error.code);
          if (code === 'EEXIST') {
            writeStep.fail('file already exists');
            step.fail('file already exists');
            return reply.status(409).send({
              code: FILE_WRITE_CONFLICT_CODE,
              error: WORKSPACE_ERROR_MESSAGES.fileAlreadyExists,
            });
          }

          if (code === 'EISDIR') {
            writeStep.fail('path is a directory');
            step.fail('path is a directory');
            return reply
              .status(400)
              .send({ error: WORKSPACE_ERROR_MESSAGES.targetPathIsDirectory });
          }
        }

        writeStep.fail(String(error));
        step.fail(String(error));
        return reply.status(500).send({ error: WORKSPACE_ERROR_MESSAGES.createFileFailed });
      }
    },
  );

  app.post(
    '/workspace/directory',
    { preHandler: requireAuth },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step, child } = startRequestWorkflow(request, 'workspace.directory.post');
      const user = request.user as JwtPayload;
      const schema = z.object({
        path: z.string(),
        sessionId: z.string().min(1).optional(),
        sshConnectionId: z.string().min(1).optional(),
        workspaceRoot: z.string().min(1).optional(),
      });

      const parseStep = child('parse-body');
      const parsed = parseBody(schema, request.body);
      parseStep.succeed();

      if (
        (
          await handleSshWorkspaceOp({
            reply,
            user: user.sub,
            op: 'createDirectory',
            identity: sshIdentityFrom(parsed),
            path: parsed.path,
          })
        ).kind === 'handled'
      ) {
        return reply;
      }

      const pathStep = child('path-safety');
      // 未绑定工作区会话回退默认工作区（与读端点同口径，见 resolveLocalFilePath）。
      const resolution = resolveLocalFilePath({
        path: parsed.path,
        ...(parsed.workspaceRoot !== undefined ? { workspaceRoot: parsed.workspaceRoot } : {}),
        ...(parsed.sessionId !== undefined ? { sessionId: parsed.sessionId } : {}),
        userId: user.sub,
      });
      if (resolution.kind === 'forbidden') {
        pathStep.fail(resolution.message);
        step.fail(resolution.message);
        return reply.status(403).send({ error: resolution.message });
      }
      const { safePath, usesDefaultWorkspace } = resolution;
      pathStep.succeed(undefined, { usesDefaultWorkspace });
      // 回退默认工作区时不做 per-user allowlist 检查（与 file 读端点同口径）。
      if (!usesDefaultWorkspace && !checkUserWorkspaceAccess(request, reply, safePath)) return;

      await ensureIgnoreRulesLoadedForPath(safePath);
      // 写语义用 shouldProtect：与读端点同口径——.gitignore 只表达「不进版本库」，
      // 不构成写禁止；内置敏感模式（.env / *.db / .git 等）仍硬拒绝。
      // 此前写端点完全没有 ignore 校验，等于直连 API 就能覆写 .env。
      if (defaultIgnoreManager.shouldProtect(safePath)) {
        step.fail('ignored path');
        return reply.status(403).send({ error: WORKSPACE_ERROR_MESSAGES.forbiddenByIgnoreRules });
      }
      const policyDenial = policyFileWriteDenial(safePath, 'directory');
      if (policyDenial) {
        step.fail('policy file');
        return reply.status(403).send({ error: policyDenial });
      }
      const mkdirStep = child('mkdir');
      try {
        await fsp.mkdir(safePath);
        invalidateWorkspaceFileIndex(safePath);
        notifyWorkspaceFilesChanged(request, {
          path: safePath,
          ...(parsed.workspaceRoot !== undefined ? { workspaceRoot: parsed.workspaceRoot } : {}),
          ...(parsed.sessionId !== undefined ? { sessionId: parsed.sessionId } : {}),
        });
        mkdirStep.succeed();
        step.succeed();
        return reply.send({ success: true, path: safePath });
      } catch (error) {
        if (error instanceof Error && 'code' in error) {
          const code = String(error.code);
          if (code === 'EEXIST') {
            mkdirStep.fail('directory already exists');
            step.fail('directory already exists');
            return reply
              .status(409)
              .send({ error: WORKSPACE_ERROR_MESSAGES.directoryAlreadyExists });
          }

          if (code === 'ENOENT') {
            mkdirStep.fail('parent directory not found');
            step.fail('parent directory not found');
            return reply
              .status(404)
              .send({ error: WORKSPACE_ERROR_MESSAGES.parentDirectoryNotFound });
          }
        }

        mkdirStep.fail(String(error));
        step.fail(String(error));
        return reply.status(500).send({ error: WORKSPACE_ERROR_MESSAGES.createDirectoryFailed });
      }
    },
  );

  app.delete(
    '/workspace/entry',
    { preHandler: requireAuth },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step, child } = startRequestWorkflow(request, 'workspace.entry.delete');
      const user = request.user as JwtPayload;
      const schema = z.object({
        path: z.string().min(1),
        sessionId: z.string().min(1).optional(),
        sshConnectionId: z.string().min(1).optional(),
        workspaceRoot: z.string().min(1).optional(),
      });
      const parsed = parseQuery(schema, request.query);

      if (
        (
          await handleSshWorkspaceOp({
            reply,
            user: user.sub,
            op: 'deleteEntry',
            identity: sshIdentityFrom(parsed),
            path: parsed.path,
          })
        ).kind === 'handled'
      ) {
        return reply;
      }

      const pathStep = child('path-safety');
      const deleteResolution = resolveScopedWorkspacePath({
        path: parsed.path,
        ...(parsed.sessionId ? { sessionId: parsed.sessionId } : {}),
        userId: user.sub,
        ...(parsed.workspaceRoot ? { workspaceRoot: parsed.workspaceRoot } : {}),
      });
      const { safePath, scopeRoot, missingSessionWorkspace, usesDefaultWorkspace } =
        deleteResolution;
      if (missingSessionWorkspace) {
        pathStep.fail('session workspace unavailable');
        step.fail('session workspace unavailable');
        return reply.status(400).send({
          error: WORKSPACE_ERROR_MESSAGES.sessionWorkspaceUnavailable,
        });
      }
      if (!safePath) {
        pathStep.fail('forbidden path');
        step.fail('forbidden path');
        return reply.status(403).send({ error: WORKSPACE_ERROR_MESSAGES.forbiddenPath });
      }

      if (scopeRoot && isSamePath(safePath, scopeRoot)) {
        pathStep.fail('workspace root operation forbidden');
        step.fail('workspace root operation forbidden');
        return reply.status(400).send({
          error: WORKSPACE_ERROR_MESSAGES.workspaceRootOperationForbidden,
        });
      }

      pathStep.succeed(undefined, { usesDefaultWorkspace });
      // 回退默认工作区时不做 per-user allowlist 检查（与读端点同口径）。
      if (!usesDefaultWorkspace && !checkUserWorkspaceAccess(request, reply, safePath)) return;
      await ensureIgnoreRulesLoadedForPath(safePath);
      if (defaultIgnoreManager.shouldProtect(safePath)) {
        step.fail('ignored path');
        return reply.status(403).send({ error: WORKSPACE_ERROR_MESSAGES.forbiddenByIgnoreRules });
      }
      const policyDenial = policyFileWriteDenial(safePath, 'file');
      if (policyDenial) {
        step.fail('policy file');
        return reply.status(403).send({ error: policyDenial });
      }

      const statStep = child('stat');
      try {
        const stat = await fsp.stat(safePath);
        statStep.succeed(undefined, { isDirectory: stat.isDirectory(), isFile: stat.isFile() });
      } catch {
        statStep.fail('path not found');
        step.fail('path not found');
        return reply.status(404).send({ error: WORKSPACE_ERROR_MESSAGES.pathDoesNotExist });
      }

      const deleteStep = child('delete');
      try {
        await fsp.rm(safePath, { recursive: true, force: false });
        invalidateWorkspaceFileIndex(safePath);
        notifyWorkspaceFilesChanged(request, {
          path: safePath,
          ...(parsed.workspaceRoot !== undefined
            ? { workspaceRoot: parsed.workspaceRoot }
            : scopeRoot
              ? { workspaceRoot: scopeRoot }
              : {}),
          ...(parsed.sessionId !== undefined ? { sessionId: parsed.sessionId } : {}),
        });
        deleteStep.succeed();
        step.succeed(undefined, { path: safePath });
        return reply.send({ ok: true, path: safePath });
      } catch (error) {
        deleteStep.fail(String(error));
        step.fail(String(error));
        return reply.status(500).send({ error: WORKSPACE_ERROR_MESSAGES.deleteFailed });
      }
    },
  );

  app.post(
    '/workspace/rename',
    { preHandler: requireAuth },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step, child } = startRequestWorkflow(request, 'workspace.entry.rename');
      const user = request.user as JwtPayload;
      const schema = z.object({
        oldPath: z.string().min(1),
        newPath: z.string().min(1),
        sessionId: z.string().min(1).optional(),
        sshConnectionId: z.string().min(1).optional(),
        workspaceRoot: z.string().min(1).optional(),
      });
      const parsed = parseBody(schema, request.body);

      if (
        (
          await handleSshWorkspaceOp({
            reply,
            user: user.sub,
            op: 'renameEntry',
            identity: sshIdentityFrom(parsed),
            path: parsed.oldPath,
            newPath: parsed.newPath,
          })
        ).kind === 'handled'
      ) {
        return reply;
      }

      const pathStep = child('path-safety');
      const oldPathResolution = resolveScopedWorkspacePath({
        path: parsed.oldPath,
        ...(parsed.sessionId ? { sessionId: parsed.sessionId } : {}),
        userId: user.sub,
        ...(parsed.workspaceRoot ? { workspaceRoot: parsed.workspaceRoot } : {}),
      });
      const newPathResolution = resolveScopedWorkspacePath({
        path: parsed.newPath,
        ...(parsed.sessionId ? { sessionId: parsed.sessionId } : {}),
        userId: user.sub,
        ...(parsed.workspaceRoot ? { workspaceRoot: parsed.workspaceRoot } : {}),
      });
      const {
        safePath: safeOldPath,
        scopeRoot,
        missingSessionWorkspace,
        usesDefaultWorkspace,
      } = oldPathResolution;
      const { safePath: safeNewPath } = newPathResolution;
      if (missingSessionWorkspace || newPathResolution.missingSessionWorkspace) {
        pathStep.fail('session workspace unavailable');
        step.fail('session workspace unavailable');
        return reply.status(400).send({
          error: WORKSPACE_ERROR_MESSAGES.sessionWorkspaceUnavailable,
        });
      }
      if (!safeOldPath || !safeNewPath) {
        pathStep.fail('forbidden path');
        step.fail('forbidden path');
        return reply.status(403).send({ error: WORKSPACE_ERROR_MESSAGES.forbiddenPath });
      }
      if (
        scopeRoot &&
        (!isPathWithinRoot(safeOldPath, scopeRoot) || !isPathWithinRoot(safeNewPath, scopeRoot))
      ) {
        pathStep.fail('path outside workspace root');
        step.fail('path outside workspace root');
        return reply.status(403).send({ error: WORKSPACE_ERROR_MESSAGES.pathOutsideWorkspace });
      }
      if (scopeRoot && (isSamePath(safeOldPath, scopeRoot) || isSamePath(safeNewPath, scopeRoot))) {
        pathStep.fail('workspace root operation forbidden');
        step.fail('workspace root operation forbidden');
        return reply.status(400).send({
          error: WORKSPACE_ERROR_MESSAGES.workspaceRootOperationForbidden,
        });
      }

      pathStep.succeed(undefined, { usesDefaultWorkspace });
      // 回退默认工作区时不做 per-user allowlist 检查（与读端点同口径）。
      if (!usesDefaultWorkspace && !checkUserWorkspaceAccess(request, reply, safeOldPath)) return;
      if (!usesDefaultWorkspace && !checkUserWorkspaceAccess(request, reply, safeNewPath)) return;
      await ensureIgnoreRulesLoadedForPath(safeOldPath);
      await ensureIgnoreRulesLoadedForPath(safeNewPath);
      if (
        defaultIgnoreManager.shouldProtect(safeOldPath) ||
        defaultIgnoreManager.shouldProtect(safeNewPath)
      ) {
        step.fail('ignored path');
        return reply.status(403).send({ error: WORKSPACE_ERROR_MESSAGES.forbiddenByIgnoreRules });
      }
      // 重命名的两端都要过策略文件闸：既能改掉一个策略文件，也能把任意文件
      // 改名为 `.agentignore` 覆盖它。
      const policyDenial =
        policyFileWriteDenial(safeOldPath, 'file') ?? policyFileWriteDenial(safeNewPath, 'file');
      if (policyDenial) {
        step.fail('policy file');
        return reply.status(403).send({ error: policyDenial });
      }

      if (!isSamePath(safeOldPath, safeNewPath)) {
        const targetStep = child('target-conflict-check');
        try {
          await fsp.stat(safeNewPath);
          targetStep.fail('target already exists');
          step.fail('target already exists');
          return reply.status(409).send({ error: WORKSPACE_ERROR_MESSAGES.fileAlreadyExists });
        } catch (error) {
          if (error instanceof Error && 'code' in error && String(error.code) === 'ENOENT') {
            targetStep.succeed(undefined, { exists: false });
          } else {
            targetStep.fail(String(error));
            step.fail(String(error));
            return reply.status(500).send({ error: WORKSPACE_ERROR_MESSAGES.renameFailed });
          }
        }
      }

      const renameStep = child('rename');
      try {
        await fsp.rename(safeOldPath, safeNewPath);
        invalidateWorkspaceFileIndex(safeOldPath);
        invalidateWorkspaceFileIndex(safeNewPath);
        notifyWorkspaceFilesChanged(request, {
          path: safeNewPath,
          ...(parsed.workspaceRoot !== undefined
            ? { workspaceRoot: parsed.workspaceRoot }
            : scopeRoot
              ? { workspaceRoot: scopeRoot }
              : {}),
          ...(parsed.sessionId !== undefined ? { sessionId: parsed.sessionId } : {}),
        });
        renameStep.succeed(undefined, { oldPath: safeOldPath, newPath: safeNewPath });
        step.succeed(undefined, { oldPath: safeOldPath, newPath: safeNewPath });
        return reply.send({ ok: true, oldPath: safeOldPath, newPath: safeNewPath });
      } catch (error) {
        if (error instanceof Error && 'code' in error) {
          const code = String(error.code);
          if (code === 'ENOENT') {
            renameStep.fail('path not found');
            step.fail('path not found');
            return reply.status(404).send({ error: WORKSPACE_ERROR_MESSAGES.pathDoesNotExist });
          }
          if (code === 'EEXIST') {
            renameStep.fail('target already exists');
            step.fail('target already exists');
            return reply.status(409).send({ error: WORKSPACE_ERROR_MESSAGES.fileAlreadyExists });
          }
        }
        renameStep.fail(String(error));
        step.fail(String(error));
        return reply.status(500).send({ error: WORKSPACE_ERROR_MESSAGES.renameFailed });
      }
    },
  );

  app.get(
    '/workspace/review/status',
    { preHandler: requireAuth },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step, child } = startRequestWorkflow(request, 'workspace.review.status');
      const schema = z.object({ path: z.string() });
      const parsed = parseQuery(schema, request.query);

      const pathStep = child('path-safety');
      const safePath = validateWorkspacePathForRequest(parsed.path);
      if (!safePath) {
        pathStep.fail('forbidden path');
        step.fail('forbidden path');
        return reply.status(403).send({
          changes: [],
          error: WORKSPACE_ERROR_MESSAGES.forbiddenPath,
        });
      }
      pathStep.succeed();
      if (!checkUserWorkspaceAccess(request, reply, safePath)) return;

      const readStep = child('list-review-changes');
      const changes = await listWorkspaceReviewChanges(safePath);
      readStep.succeed(undefined, { changes: changes.length });
      step.succeed(undefined, { changes: changes.length });
      return reply.send({ changes });
    },
  );

  app.get(
    '/workspace/review/diff',
    { preHandler: requireAuth },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step, child } = startRequestWorkflow(request, 'workspace.review.diff');
      const schema = z.object({ path: z.string(), filePath: z.string() });
      const parsed = parseQuery(schema, request.query);

      const pathStep = child('path-safety');
      const safePath = validateWorkspacePathForRequest(parsed.path);
      if (!safePath) {
        pathStep.fail('forbidden path');
        step.fail('forbidden path');
        return reply.status(403).send({
          diff: '',
          error: WORKSPACE_ERROR_MESSAGES.forbiddenPath,
        });
      }

      const relativeFilePath = validateWorkspaceRelativePath(safePath, parsed.filePath);
      if (!relativeFilePath) {
        pathStep.fail('invalid filePath');
        step.fail('invalid filePath');
        return reply.status(400).send({
          diff: '',
          error: WORKSPACE_ERROR_MESSAGES.invalidReviewFilePath,
        });
      }
      if (defaultIgnoreManager.shouldProtectForPreview(join(safePath, relativeFilePath))) {
        step.fail('ignored path');
        return reply.status(403).send({
          diff: '',
          error: WORKSPACE_ERROR_MESSAGES.forbiddenByIgnoreRules,
        });
      }
      pathStep.succeed();
      if (!checkUserWorkspaceAccess(request, reply, safePath)) return;

      const diffStep = child('load-diff');
      const diff = await getWorkspaceReviewDiff(safePath, relativeFilePath);
      diffStep.succeed(undefined, { diffLength: diff.length });
      step.succeed(undefined, { diffLength: diff.length });
      return reply.send({ diff });
    },
  );

  app.post(
    '/workspace/review/revert',
    { preHandler: requireAuth },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step, child } = startRequestWorkflow(request, 'workspace.review.revert');
      const schema = z.object({
        path: z.string(),
        filePath: z.string(),
        sessionId: z.string().min(1).optional(),
        /** 确认覆盖自上次读取后被改动的文件；不传则冲突时 409。 */
        force: z.boolean().optional(),
      });
      const parsed = parseBody(schema, request.body);

      const pathStep = child('path-safety');
      const safePath = validateWorkspacePathForRequest(parsed.path);
      if (!safePath) {
        pathStep.fail('forbidden path');
        step.fail('forbidden path');
        return reply.status(403).send({
          ok: false,
          error: WORKSPACE_ERROR_MESSAGES.forbiddenPath,
        });
      }
      await ensureIgnoreRulesLoadedForPath(safePath);

      const relativeFilePath = validateWorkspaceRelativePath(safePath, parsed.filePath);
      if (!relativeFilePath) {
        pathStep.fail('invalid filePath');
        step.fail('invalid filePath');
        return reply.status(400).send({
          ok: false,
          error: WORKSPACE_ERROR_MESSAGES.invalidReviewFilePath,
        });
      }
      if (defaultIgnoreManager.shouldProtect(join(safePath, relativeFilePath))) {
        step.fail('ignored path');
        return reply.status(403).send({
          ok: false,
          error: WORKSPACE_ERROR_MESSAGES.forbiddenByIgnoreRules,
        });
      }
      const policyDenial = policyFileWriteDenial(join(safePath, relativeFilePath), 'file');
      if (policyDenial) {
        step.fail('policy file');
        return reply.status(403).send({ ok: false, error: policyDenial });
      }
      pathStep.succeed();
      if (!checkUserWorkspaceAccess(request, reply, safePath)) return;

      const revertStep = child('revert');
      const absoluteFilePath = join(safePath, relativeFilePath);
      try {
        await assertFileWriteBaseline({
          sessionId: parsed.sessionId,
          filePath: absoluteFilePath,
          force: parsed.force,
        });
        await revertWorkspaceReviewPath(safePath, relativeFilePath);
      } catch (error) {
        if (error instanceof FileWriteConflictError) {
          revertStep.fail('file changed since read');
          step.fail('file changed since read');
          return reply.status(409).send({
            ok: false,
            code: error.code,
            error: error.message,
          });
        }
        throw error;
      }
      await refreshFileBaseline(parsed.sessionId, absoluteFilePath);
      invalidateWorkspaceFileIndex(absoluteFilePath);
      notifyWorkspaceFilesChanged(request, {
        path: absoluteFilePath,
        workspaceRoot: safePath,
        ...(parsed.sessionId !== undefined ? { sessionId: parsed.sessionId } : {}),
      });
      revertStep.succeed(undefined, { filePath: relativeFilePath });
      step.succeed(undefined, { filePath: relativeFilePath });
      return reply.send({ ok: true });
    },
  );

  // 检索路由（find-by-name / search）拆到独立文件，见 workspace-search-routes.ts。
  // 守卫以参数注入而非互相 import，避免两个路由文件形成环。
  await workspaceSearchRoutes(app, {
    checkUserWorkspaceAccess,
    ensureIgnoreRulesLoadedForPath,
    validateWorkspacePathForRequest,
    forbiddenPathMessage: WORKSPACE_ERROR_MESSAGES.forbiddenPath,
  });

  // 批量删除（文件树多选）拆到独立文件，见 workspace-batch-delete-routes.ts。
  // 同上：依赖以参数注入，避免两个路由文件形成环。
  await workspaceBatchDeleteRoutes(app, {
    resolveScopedWorkspacePath,
    isUserWorkspaceAccessAllowed,
    ensureIgnoreRulesLoadedForPath,
    resolveSshPreviewContext,
    messages: {
      sessionWorkspaceUnavailable: WORKSPACE_ERROR_MESSAGES.sessionWorkspaceUnavailable,
      forbiddenPath: WORKSPACE_ERROR_MESSAGES.forbiddenPath,
      workspaceRootOperationForbidden: WORKSPACE_ERROR_MESSAGES.workspaceRootOperationForbidden,
      userWorkspaceForbidden: WORKSPACE_ERROR_MESSAGES.userWorkspaceForbidden,
      forbiddenByIgnoreRules: WORKSPACE_ERROR_MESSAGES.forbiddenByIgnoreRules,
      pathDoesNotExist: WORKSPACE_ERROR_MESSAGES.pathDoesNotExist,
      deleteFailed: WORKSPACE_ERROR_MESSAGES.deleteFailed,
    },
  });
}
