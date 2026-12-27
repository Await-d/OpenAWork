/**
 * 工作区相关的网关客户端：
 * - `/workspace/root` 列出可用工作区根目录；
 * - `/workspace/tree` 拉取目录树；
 * - `/workspace/file` 读 / 写 / 新建文件；
 * - `/workspace/directory` 新建文件夹；
 * - `/workspace/validate` 校验路径是否可用；
 * - `/workspace/search` 工作区内全文搜索；
 * - `/workspace/files/search` 索引检索，`@` 文件提及唯一的清单来源；
 * - `/workspace/review/*` Git 审阅（status / diff / revert）；
 * - `/sessions/:id/workspace` 绑定 / 解绑会话工作区。
 *
 * 所有方法返回原始负载，错误统一抛 `HttpError`，由调用方决定文案。
 */

import {
  authHeader,
  extractJsonErrorMessage,
  HttpError,
  isGenericFetchErrorMessage,
  jsonAuthHeaders,
  readJsonErrorData,
  type JsonErrorData,
  withQuery,
  fetchWithTimeout,
} from '../gateway/http.js';
import { normalizeWorkspacePathParam } from './workspace-path-param.js';

export interface FileTreeNode {
  path: string;
  name: string;
  type: 'file' | 'directory';
  children?: FileTreeNode[];
}

export interface WorkspaceFileContent {
  content: string;
  truncated?: boolean;
  /** 服务端弱 ETag；用于条件请求与外部变更检测。 */
  etag?: string;
}

/** `GET /workspace/file/stat` 的轻量文件指纹响应。 */
export interface WorkspaceFileStat {
  path: string;
  exists: boolean;
  isFile: boolean;
  size: number;
  mtimeMs: number;
  etag: string;
}

/** 写入成功响应（`PUT /workspace/file` 会附带写后 ETag）。 */
export interface WorkspaceFileWriteResult {
  etag?: string;
}

/**
 * `/workspace/file` 与 `/workspace/file/binary` 的读取选项。
 *
 * `sessionId` / `sshConnectionId` 用于 SSH 工作区读取：已有会话传 `sessionId`，
 * 由网关沿父会话链解析远端连接；草稿态（尚无会话 id）传 `sshConnectionId`。
 * 二者均为 nullish 时不追加任何额外查询参数，请求与本地工作区逐字节一致。
 */
export interface WorkspaceFileReadOptions {
  signal?: AbortSignal;
  workspaceRoot?: string;
  sessionId?: string;
  sshConnectionId?: string;
  /**
   * 允许读取 `workspaceRoot` 之外的路径（仍受网关全局白名单、用户 allowlist、
   * ignore 规则与体积上限约束）。只给只读预览使用：预览目标可能来自会话转录
   * （如截图落在另一个项目的 `temp/`），不该被当前工作区根收窄成 403。
   */
  allowOutsideWorkspace?: boolean;
  /** 条件读取：内容未变时网关返回 304。 */
  ifNoneMatch?: string;
  /** 强制回源验证（`cache: 'no-cache'`），绕过二进制端点的 max-age=30。 */
  fresh?: boolean;
}

/** 覆盖写选项：`force` 确认覆盖自上次读取后被改动的文件（否则网关 409）。 */
export interface WorkspaceFileWriteOptions extends WorkspaceFileReadOptions {
  force?: boolean;
}

/** 目录树读取选项：身份参数与文件读取完全一致，额外带展开深度。 */
export interface WorkspaceTreeReadOptions extends WorkspaceFileReadOptions {
  depth?: number;
}

/**
 * SSH 读取身份的宽松形态。
 *
 * 调用方（`deleteEntry` / `renameEntry` / `searchFileIndexResult`）历史上用
 * `string | null` 表达「无」，而 `WorkspaceFileReadOptions` 用 `undefined`。
 * 两者语义相同（不下发该参数），故 helper 侧统一接受两者。
 */
type WorkspaceReadIdentityLike = {
  sessionId?: string | null;
  sshConnectionId?: string | null;
  workspaceRoot?: string | null;
};

/**
 * 把 SSH 读取身份追加到 query 参数。
 *
 * 统一走这里而不是各方法内联展开：身份三字段一旦漏掉某一个，SSH 远端工作区就会
 * 静默退化为「读网关本机路径」——在网关为 Linux 且同路径存在时不报错，只是数据
 * 是错的，极难发现。
 */
function appendIdentityParams(
  params: URLSearchParams,
  options: WorkspaceReadIdentityLike | undefined,
): void {
  if (!options) return;
  if (options.sessionId) params.set('sessionId', options.sessionId);
  if (options.sshConnectionId) params.set('sshConnectionId', options.sshConnectionId);
  if (options.workspaceRoot) params.set('workspaceRoot', options.workspaceRoot);
}

/** {@link appendIdentityParams} 的对象形式，供 `buildPathParams` 的 extra 使用。 */
function identityParams(
  options: WorkspaceReadIdentityLike | undefined,
): Record<string, string | undefined> {
  return {
    sessionId: options?.sessionId ?? undefined,
    sshConnectionId: options?.sshConnectionId ?? undefined,
    workspaceRoot: options?.workspaceRoot ?? undefined,
  };
}

/** {@link appendIdentityParams} 的 body 形式（写操作走 JSON body 而非 query）。 */
function identityBody(options: WorkspaceReadIdentityLike | undefined): Record<string, string> {
  const body: Record<string, string> = {};
  if (options?.sessionId) body['sessionId'] = options.sessionId;
  if (options?.sshConnectionId) body['sshConnectionId'] = options.sshConnectionId;
  if (options?.workspaceRoot) body['workspaceRoot'] = options.workspaceRoot;
  return body;
}

export interface WorkspaceValidateResult {
  valid: boolean;
  error?: string;
  path?: string;
}

export interface WorkspaceRootsResponse {
  /** 当前活跃 / 默认根。多根场景下不一定与 `roots[0]` 相同。 */
  root?: string;
  /** 全部已注册根；移动端 / 团队工作区可能返回多条。 */
  roots?: string[];
}

export interface WorkspaceSearchHit {
  path: string;
  line: number;
  text: string;
}

export interface WorkspaceReviewChange {
  path: string;
  status: string;
  staged?: boolean;
  [key: string]: unknown;
}

export interface WorkspaceReviewStatusResponse {
  changes: WorkspaceReviewChange[];
}

export interface WorkspaceReviewDiffResponse {
  diff: string;
}

export interface SessionWorkspaceUpdateResponse {
  ok?: boolean;
  workingDirectory?: string | null;
}

export interface WorkspaceRootsLoadResult {
  errorMessage?: string;
  ok: boolean;
  retryable: boolean;
  roots: string[];
  status?: number;
}

export interface WorkspaceTreeLoadResult {
  errorMessage?: string;
  nodes: FileTreeNode[];
  ok: boolean;
  retryable: boolean;
  status?: number;
}

export interface WorkspaceReviewStatusLoadResult {
  changes: WorkspaceReviewChange[];
  errorMessage?: string;
  ok: boolean;
  retryable: boolean;
  status?: number;
}

export interface WorkspaceFileLoadResult {
  errorMessage?: string;
  file?: WorkspaceFileContent;
  ok: boolean;
  retryable: boolean;
  status?: number;
  etag?: string;
  notModified?: boolean;
}

export interface WorkspaceFileSearch {
  /** 命中的文件（相对工作区根、`/` 分隔），保持服务端返回顺序；前端呈现时目录行在文件行之前。 */
  files: string[];
  /** 命中的目录（相对工作区根、`/` 分隔），用于逐级进入，保持服务端返回顺序。 */
  directories: string[];
  /** 后端索引是否因条目上限被截断。 */
  truncated: boolean;
}

export interface WorkspaceFileSearchLoadResult {
  directories: string[];
  errorMessage?: string;
  files: string[];
  ok: boolean;
  retryable: boolean;
  status?: number;
  truncated: boolean;
}

/** 批量删除的单条结果。`error` 由网关中文化，可直接展示。 */
export interface WorkspaceBatchDeleteEntryResult {
  path: string;
  ok: boolean;
  error?: string;
}

/**
 * 批量删除的汇总结果。
 *
 * `ok` 只在**全部成功**时为 true；部分失败时仍是一次 200 响应，靠 `results`
 * 逐条说明原因。调用方不得只看 `ok` 就断定「全部没删」。
 */
export interface WorkspaceBatchDeleteResult {
  ok: boolean;
  deleted: number;
  failed: number;
  results: WorkspaceBatchDeleteEntryResult[];
}

export interface WorkspaceClient {
  /** GET `/workspace/root`，返回所有工作区根目录的 `roots` 数组（旧版本只回 `root` 字段也兼容）。 */
  listRoots(token: string, options?: { signal?: AbortSignal }): Promise<string[]>;
  listRootsResult(
    token: string,
    options?: { signal?: AbortSignal },
  ): Promise<WorkspaceRootsLoadResult>;
  /**
   * GET `/workspace/files/search?path=&q=&limit=`，在网关侧索引上检索工作区文件。
   * 这是唯一的索引端点（返回 `{ root, query, files, directories, truncated, count }`），
   * `@` 文件提及与全量列表都走它，不再有单独的清单下载接口。
   *
   * `sessionId` / `sshConnectionId` 可选：SSH 绑定会话传 `sessionId`，由网关沿
   * 父会话链解析远端连接；草稿会话（尚无会话 id）传 `sshConnectionId`。二者均缺省
   * 时请求与本地工作区完全一致。`refresh: true` 追加 `refresh=1`，让网关跳过
   * TTL 缓存重建一次索引后再检索。
   */
  searchFileIndexResult(
    token: string,
    path: string,
    options: {
      query: string;
      limit?: number;
      signal?: AbortSignal;
      sessionId?: string | null;
      sshConnectionId?: string | null;
      workspaceRoot?: string | null;
      /** 强制网关跳过 TTL 缓存并重建索引（用户手动刷新 `@` 文件列表）。 */
      refresh?: boolean;
    },
  ): Promise<WorkspaceFileSearchLoadResult>;
  /**
   * GET `/workspace/files/index-version?path=`，读取工作区文件索引的进程内版本号。
   *
   * 版本随索引（重）建与失效单调前进，内置浏览器预览据此轮询判断工作区文件是否
   * 变化。只读且 O(1)，不触发索引构建，失败时抛 `HttpError`。
   *
   * `path` 省略 / 为空时，网关回退到「未绑定会话默认工作区」——供无工作目录的
   * 会话（只有 `__session__:<id>` 这类 UI 作用域键）继续轮询预览刷新。
   */
  getFileIndexVersion(
    token: string,
    path?: string | null,
    options?: { signal?: AbortSignal } & WorkspaceFileReadOptions,
  ): Promise<{ root: string; version: number }>;
  /**
   * GET `/workspace/tree?path=&depth=`，返回展开 `depth` 层的目录树。
   *
   * SSH 远程工作区另可传 `sessionId`（已有会话）或 `sshConnectionId`（草稿态），
   * 网关据此把 POSIX 远端路径解析到对应连接读取远端树；两者都缺省时是纯本地树。
   * 与 {@link readFile} 使用同一套身份参数。
   */
  fetchTree(
    token: string,
    path: string,
    options?: WorkspaceTreeReadOptions,
  ): Promise<FileTreeNode[]>;
  fetchTreeResult(
    token: string,
    path: string,
    options?: WorkspaceTreeReadOptions,
  ): Promise<WorkspaceTreeLoadResult>;
  /**
   * GET `/workspace/file?path=&workspaceRoot=`,读取单个文件内容（含 `truncated` 标志）。
   *
   * 当 `workspaceRoot` 提供时,后端会校验目标路径必须在该 root 之下,
   * 阻止跨工作区读取。前端常规调用应当总是带上当前会话的 workspace
   * root,默认情况下后端只会校验全局 WORKSPACE_ROOTS 白名单 — 不够严格。
   *
   * SSH 会话另可传 `sessionId`（已有会话）或 `sshConnectionId`（草稿态），
   * 网关据此把 POSIX 远端路径解析到对应连接。
   */
  readFile(
    token: string,
    path: string,
    options?: WorkspaceFileReadOptions,
  ): Promise<WorkspaceFileContent>;
  readFileResult(
    token: string,
    path: string,
    options?: WorkspaceFileReadOptions,
  ): Promise<WorkspaceFileLoadResult>;
  /**
   * GET `/workspace/file/stat?path=&workspaceRoot=`，读取轻量文件指纹。
   *
   * 只做一次 `stat`（SSH 走一次远端 stat），用于活动文件预览轮询判断磁盘内容
   * 是否变化；变化后才重读正文。文件不存在时抛带 404 的 `HttpError`。
   */
  getFileStat(
    token: string,
    path: string,
    options?: WorkspaceFileReadOptions,
  ): Promise<WorkspaceFileStat>;
  /**
   * GET `/workspace/file/binary?path=&workspaceRoot=`,读取文件原始字节。
   *
   * 用于 docx / xlsx / pdf 等二进制预览。返回 ArrayBuffer + 推断
   * 的 Content-Type。复用 readFile 同款的 workspaceRoot / SSH 身份校验。
   */
  readFileBinary(
    token: string,
    path: string,
    options?: WorkspaceFileReadOptions,
  ): Promise<{
    buffer: ArrayBuffer;
    contentType: string;
    etag?: string;
    notModified?: boolean;
  }>;
  /** PUT `/workspace/file`，按 `path` 覆盖写入。 */
  /**
   * PUT `/workspace/file`，整文件覆盖写。
   *
   * SSH 会话须传 `readOptions`（sessionId / sshConnectionId / workspaceRoot），
   * 否则网关按本机路径写入，远端工作区会静默写到错误位置。
   */
  writeFile(
    token: string,
    path: string,
    content: string,
    readOptions?: WorkspaceFileWriteOptions,
  ): Promise<WorkspaceFileWriteResult>;
  /** POST `/workspace/file`，创建新文件（默认空内容）。SSH 会话须传 `readOptions`。 */
  createFile(
    token: string,
    path: string,
    content?: string,
    readOptions?: WorkspaceFileReadOptions,
  ): Promise<void>;
  /** POST `/workspace/directory`，创建空目录。SSH 会话须传 `readOptions`。 */
  createDirectory(
    token: string,
    path: string,
    readOptions?: WorkspaceFileReadOptions,
  ): Promise<void>;
  /** GET `/workspace/validate?path=`，校验路径是否在允许范围内。 */
  /**
   * GET `/workspace/validate?path=`，校验路径存在性与类型。
   *
   * SSH 会话须传 `readOptions`，否则远端 POSIX 路径被判为本机越界路径，
   * 用户无法进入远端目录。
   */
  validatePath(
    token: string,
    path: string,
    readOptions?: WorkspaceFileReadOptions,
  ): Promise<WorkspaceValidateResult>;
  /** GET `/workspace/search?q=&path=&maxResults=`。 */
  /**
   * GET `/workspace/search?q=&path=&maxResults=`，在网关上做内容检索。
   *
   * SSH 会话须传身份参数，否则远端检索退化为网关本机 grep。
   */
  search(
    token: string,
    query: string,
    rootPath: string,
    options?: { maxResults?: number; signal?: AbortSignal } & WorkspaceFileReadOptions,
  ): Promise<WorkspaceSearchHit[]>;
  /**
   * GET `/workspace/find-by-name?name=&path=&maxResults=`.
   *
   * Locates files whose **basename** matches `name` exactly. Distinct
   * from `search()` which is a content grep — this is the right
   * primitive for "user clicked a bare filename in chat, find the
   * actual file" since search() can't surface a file that doesn't
   * mention itself in its own contents.
   */
  /**
   * GET `/workspace/find-by-name?name=&path=&maxResults=`，按 basename 精确匹配。
   *
   * Distinct from {@link search}:这是 basename 查找而非内容 grep，适用于「用户在
   * 对话里点了一个裸文件名，定位到真实文件」。
   *
   * SSH 会话须传身份参数，否则会在网关本机按 basename 扫，可能返回**同形的
   * 本机文件**。
   */
  findByName(
    token: string,
    name: string,
    rootPath: string,
    options?: { maxResults?: number; signal?: AbortSignal } & WorkspaceFileReadOptions,
  ): Promise<Array<{ path: string }>>;
  /** GET `/workspace/review/status?path=`，列出未提交改动。 */
  reviewStatus(
    token: string,
    path: string,
    options?: { signal?: AbortSignal },
  ): Promise<WorkspaceReviewChange[]>;
  reviewStatusResult(
    token: string,
    path: string,
    options?: { signal?: AbortSignal },
  ): Promise<WorkspaceReviewStatusLoadResult>;
  /** GET `/workspace/review/diff?path=&filePath=`，返回单文件 diff 文本。 */
  reviewDiff(
    token: string,
    path: string,
    filePath: string,
    options?: { signal?: AbortSignal },
  ): Promise<string>;
  /** POST `/workspace/review/revert`，回退指定文件的工作区改动。 */
  reviewRevert(token: string, path: string, filePath: string): Promise<void>;
  /** DELETE `/workspace/entry?path=`，删除文件或目录。 */
  deleteEntry(
    token: string,
    path: string,
    options?: {
      sessionId?: string | null;
      sshConnectionId?: string | null;
      workspaceRoot?: string | null;
    },
  ): Promise<void>;
  /**
   * POST `/workspace/entries/delete`，批量删除文件 / 目录。
   *
   * 返回**逐条结果**而不是一次成败：网关对部分失败仍回 200，`results` 里给出
   * 每一条的原因，调用方据此精确说出「哪几个没删掉」。把「1 个成功 9 个失败」
   * 压成一句笼统错误会让用户无从下手。
   *
   * SSH 远程工作区会被网关以 400 `batch_not_supported_for_ssh` 拒绝（远端删除是
   * reply 级的，无法在循环里复用）；调用方需回退到 {@link deleteEntry} 逐条串行。
   */
  deleteEntries(
    token: string,
    paths: string[],
    options?: {
      sessionId?: string | null;
      sshConnectionId?: string | null;
      workspaceRoot?: string | null;
    },
  ): Promise<WorkspaceBatchDeleteResult>;
  /** POST `/workspace/rename`，重命名/移动文件或目录。 */
  renameEntry(
    token: string,
    oldPath: string,
    newPath: string,
    options?: {
      sessionId?: string | null;
      sshConnectionId?: string | null;
      workspaceRoot?: string | null;
    },
  ): Promise<void>;
  /**
   * PATCH `/sessions/:sessionId/workspace`，绑定 / 解绑会话工作目录。
   * 传 `null` 解绑。
   */
  setSessionWorkspace(
    token: string,
    sessionId: string,
    workingDirectory: string | null,
  ): Promise<SessionWorkspaceUpdateResponse>;
  /** GET `/workspace/worktrees?repoRoot=`，列出仓库全部 git worktree（含已绑定会话）。 */
  listWorktrees(token: string, repoRoot: string): Promise<WorkspaceWorktreeListResponse>;
  /** POST `/workspace/worktrees/remove`，移除干净 worktree（分支保留）。 */
  removeWorktree(token: string, path: string): Promise<WorkspaceWorktreeRemoveResult>;
  /** POST `/workspace/worktrees/gc`，回收过期自动创建且无工作丢失的 worktree（保留分支）。 */
  gcWorktrees(token: string, input: WorkspaceWorktreeGcInput): Promise<WorkspaceWorktreeGcResponse>;
}

export interface WorkspaceWorktreeEntry {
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

export interface WorkspaceWorktreeListResponse {
  ok: true;
  repoRoot: string;
  worktrees: WorkspaceWorktreeEntry[];
  truncated: boolean;
}

export interface WorkspaceWorktreeRemoveResult {
  ok: true;
  removedPath: string;
  preservedBranch: string;
  branchMerged: boolean;
  unmergedCommitCount: number;
}

export interface WorkspaceWorktreeGcInput {
  repoRoot: string;
  maxAgeMs?: number;
  dryRun?: boolean;
}

export interface WorkspaceWorktreeGcEntry {
  path: string;
  branch: string;
  ageMs: number;
  action: 'removed' | 'would_remove' | 'kept';
  reason: string | null;
  error: string | null;
}

export interface WorkspaceWorktreeGcResponse {
  ok: true;
  repoRoot: string;
  maxAgeMs: number;
  dryRun: boolean;
  scanned: number;
  autoCreated: number;
  removed: number;
  kept: number;
  entries: WorkspaceWorktreeGcEntry[];
}

/**
 * 所有工作区路由共用的查询参数构造。
 *
 * `path` 在此做最后一次绝对化兜底（见 workspace-path-param.ts）：调用方给的是
 * 工作区相对路径时（`@` 提及 / 模型回复 / 工具输出）拼到 `workspaceRoot` 之下，
 * 避免漏掉前端解析器的调用方直接吃到服务端 403。
 */
function buildPathParams(
  path: string,
  extra?: Record<string, string | number | undefined>,
): URLSearchParams {
  const params = new URLSearchParams();
  const workspaceRoot = extra?.['workspaceRoot'];
  params.set(
    'path',
    normalizeWorkspacePathParam(
      path,
      workspaceRoot === undefined ? undefined : String(workspaceRoot),
    ),
  );
  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      if (value !== undefined) {
        params.set(key, String(value));
      }
    }
  }
  return params;
}

function isRetryableWorkspaceStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

function buildWorkspaceRootsErrorMessage(status: number, data: JsonErrorData | undefined): string {
  const extracted = extractJsonErrorMessage(data);
  if (extracted) {
    return extracted;
  }
  if (status === 401 || status === 403) {
    return '认证失效或当前账号无权读取工作区根目录。';
  }
  return `加载工作区根目录失败（HTTP ${status}）。`;
}

function buildWorkspaceTreeErrorMessage(status: number, data: JsonErrorData | undefined): string {
  const extracted = extractJsonErrorMessage(data);
  if (extracted) {
    return extracted;
  }
  if (status === 401 || status === 403) {
    return '认证失效或当前账号无权读取文件树。';
  }
  if (status === 404) {
    return '目标目录不存在或当前工作区已失效。';
  }
  return `加载文件树失败（HTTP ${status}）。`;
}

function readStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
    : [];
}

function buildWorkspaceFilesErrorMessage(status: number, data: JsonErrorData | undefined): string {
  const extracted = extractJsonErrorMessage(data);
  if (extracted) {
    return extracted;
  }
  if (status === 401 || status === 403) {
    return '认证失效或当前账号无权读取工作区文件索引。';
  }
  if (status === 404) {
    return '目标目录不存在或当前工作区已失效。';
  }
  return `加载工作区文件索引失败（HTTP ${status}）。`;
}

function buildWorkspaceReviewStatusErrorMessage(
  status: number,
  data: JsonErrorData | undefined,
): string {
  const extracted = extractJsonErrorMessage(data);
  if (extracted) {
    return extracted;
  }
  if (status === 401 || status === 403) {
    return '认证失效或当前账号无权读取工作区改动状态。';
  }
  return `加载工作区改动状态失败（HTTP ${status}）。`;
}

function buildWorkspaceFileErrorMessage(status: number, data: JsonErrorData | undefined): string {
  const extracted = extractJsonErrorMessage(data);
  if (extracted) {
    return extracted;
  }
  if (status === 401 || status === 403) {
    return '认证失效或当前账号无权读取文件内容。';
  }
  if (status === 404) {
    return '目标文件不存在。';
  }
  return `加载文件内容失败（HTTP ${status}）。`;
}

function buildWorkspaceActionErrorMessage(
  actionLabel: string,
  status: number,
  data: JsonErrorData | undefined,
): string {
  const extracted = extractJsonErrorMessage(data);
  if (extracted) {
    return extracted;
  }
  if (status === 401 || status === 403) {
    return `认证失效或当前账号无权${actionLabel}。`;
  }
  if (status === 404) {
    return `目标工作区资源不存在，无法${actionLabel}。`;
  }
  if (status === 409) {
    return `当前状态不允许${actionLabel}。`;
  }
  return `${actionLabel}失败（HTTP ${status}）。`;
}

function isGenericWorkspaceNetworkErrorMessage(message: string): boolean {
  return isGenericFetchErrorMessage(message);
}

function normalizeWorkspaceActionError(actionLabel: string, error: unknown): Error {
  if (error instanceof HttpError) {
    const extracted = extractJsonErrorMessage(
      (error.data ?? undefined) as JsonErrorData | undefined,
    );
    if (extracted) {
      return new HttpError(extracted, error.status, error.data);
    }
    return error;
  }
  if (error instanceof Error) {
    const message = error.message.trim();
    if (message.length > 0 && !isGenericWorkspaceNetworkErrorMessage(message)) {
      return error;
    }
  }
  return new Error(`网络异常，${actionLabel}失败。`);
}

async function performWorkspaceJsonRequest<T>(input: {
  actionLabel: string;
  parseJson?: boolean;
  request: () => Promise<Response>;
}): Promise<T> {
  try {
    const response = await input.request();
    if (!response.ok) {
      const data = await readJsonErrorData<JsonErrorData>(response);
      throw new HttpError(
        buildWorkspaceActionErrorMessage(input.actionLabel, response.status, data),
        response.status,
        data,
      );
    }
    if (input.parseJson === false || response.status === 204) {
      return undefined as T;
    }
    return (await response.json()) as T;
  } catch (error) {
    throw normalizeWorkspaceActionError(input.actionLabel, error);
  }
}

export function createWorkspaceClient(baseUrl: string): WorkspaceClient {
  const listRootsResult = async (
    token: string,
    options?: { signal?: AbortSignal },
  ): Promise<WorkspaceRootsLoadResult> => {
    try {
      const response = await fetchWithTimeout(`${baseUrl}/workspace/root`, {
        headers: authHeader(token),
        signal: options?.signal,
      });
      if (!response.ok) {
        return {
          ok: false,
          retryable: isRetryableWorkspaceStatus(response.status),
          errorMessage: buildWorkspaceRootsErrorMessage(
            response.status,
            await readJsonErrorData<JsonErrorData>(response),
          ),
          status: response.status,
          roots: [],
        };
      }
      const data = (await response.json()) as WorkspaceRootsResponse;
      const roots = Array.isArray(data.roots)
        ? data.roots.filter((root) => typeof root === 'string' && root.length > 0)
        : typeof data.root === 'string' && data.root.length > 0
          ? [data.root]
          : [];
      return {
        ok: true,
        retryable: false,
        roots,
      };
    } catch (error) {
      return {
        ok: false,
        retryable: true,
        errorMessage: normalizeWorkspaceActionError('加载工作区根目录', error).message,
        roots: [],
      };
    }
  };

  const fetchTreeResult = async (
    token: string,
    path: string,
    options?: WorkspaceTreeReadOptions,
  ): Promise<WorkspaceTreeLoadResult> => {
    const params = buildPathParams(path, {
      depth: options?.depth ?? 1,
      // SSH 远程工作区身份：缺省时网关走纯本地树，行为与改动前一致。
      workspaceRoot: options?.workspaceRoot ?? undefined,
      sessionId: options?.sessionId ?? undefined,
      sshConnectionId: options?.sshConnectionId ?? undefined,
    });
    try {
      const response = await fetchWithTimeout(withQuery(`${baseUrl}/workspace/tree`, params), {
        headers: authHeader(token),
        signal: options?.signal,
      });
      if (!response.ok) {
        return {
          ok: false,
          retryable: isRetryableWorkspaceStatus(response.status),
          errorMessage: buildWorkspaceTreeErrorMessage(
            response.status,
            await readJsonErrorData<JsonErrorData>(response),
          ),
          status: response.status,
          nodes: [],
        };
      }
      const data = (await response.json()) as { nodes?: FileTreeNode[] } | FileTreeNode[];
      return {
        ok: true,
        retryable: false,
        nodes: Array.isArray(data) ? data : (data.nodes ?? []),
      };
    } catch (error) {
      return {
        ok: false,
        retryable: true,
        errorMessage: normalizeWorkspaceActionError('加载文件树', error).message,
        nodes: [],
      };
    }
  };

  const searchFileIndexResult = async (
    token: string,
    path: string,
    options: {
      query: string;
      limit?: number;
      signal?: AbortSignal;
      sessionId?: string | null;
      sshConnectionId?: string | null;
      workspaceRoot?: string | null;
      refresh?: boolean;
    },
  ): Promise<WorkspaceFileSearchLoadResult> => {
    const params = buildPathParams(path, {
      q: options.query,
      limit: options.limit,
      refresh: options.refresh ? '1' : undefined,
      sessionId: options.sessionId ?? undefined,
      sshConnectionId: options.sshConnectionId ?? undefined,
      workspaceRoot: options.workspaceRoot ?? undefined,
    });
    try {
      const response = await fetchWithTimeout(
        withQuery(`${baseUrl}/workspace/files/search`, params),
        {
          headers: authHeader(token),
          signal: options.signal,
        },
      );
      if (!response.ok) {
        return {
          ok: false,
          retryable: isRetryableWorkspaceStatus(response.status),
          errorMessage: buildWorkspaceFilesErrorMessage(
            response.status,
            await readJsonErrorData<JsonErrorData>(response),
          ),
          status: response.status,
          files: [],
          directories: [],
          truncated: false,
        };
      }
      const data = (await response.json()) as {
        files?: unknown;
        directories?: unknown;
        truncated?: unknown;
      };
      return {
        ok: true,
        retryable: false,
        files: readStringArray(data.files),
        directories: readStringArray(data.directories),
        truncated: data.truncated === true,
      };
    } catch (error) {
      return {
        ok: false,
        retryable: true,
        errorMessage: normalizeWorkspaceActionError('检索工作区文件索引', error).message,
        files: [],
        directories: [],
        truncated: false,
      };
    }
  };

  const getFileIndexVersion = async (
    token: string,
    path?: string | null,
    options?: { signal?: AbortSignal } & WorkspaceFileReadOptions,
  ): Promise<{ root: string; version: number }> => {
    const requestedPath = path?.trim() ?? '';
    const params = new URLSearchParams();
    if (requestedPath) {
      params.set('path', requestedPath);
    }
    // SSH 远端工作区：身份缺省会落到网关本机索引查询（返回错误版本号），
    // 使内置浏览器预览的自动刷新永久停摆。
    appendIdentityParams(params, options);
    const response = await fetchWithTimeout(
      withQuery(`${baseUrl}/workspace/files/index-version`, params),
      {
        headers: authHeader(token),
        signal: options?.signal,
      },
    );
    if (!response.ok) {
      const data = await readJsonErrorData<JsonErrorData>(response);
      throw new HttpError(
        buildWorkspaceFilesErrorMessage(response.status, data),
        response.status,
        data,
      );
    }
    const data = (await response.json()) as { root?: unknown; version?: unknown };
    return {
      root: typeof data.root === 'string' ? data.root : requestedPath,
      version: typeof data.version === 'number' ? data.version : 0,
    };
  };

  const reviewStatusResult = async (
    token: string,
    path: string,
    options?: { signal?: AbortSignal },
  ): Promise<WorkspaceReviewStatusLoadResult> => {
    const params = buildPathParams(path);
    try {
      const response = await fetchWithTimeout(
        withQuery(`${baseUrl}/workspace/review/status`, params),
        {
          headers: authHeader(token),
          signal: options?.signal,
        },
      );
      if (!response.ok) {
        return {
          ok: false,
          retryable: isRetryableWorkspaceStatus(response.status),
          errorMessage: buildWorkspaceReviewStatusErrorMessage(
            response.status,
            await readJsonErrorData<JsonErrorData>(response),
          ),
          status: response.status,
          changes: [],
        };
      }
      const data = (await response.json()) as WorkspaceReviewStatusResponse;
      return {
        ok: true,
        retryable: false,
        changes: data.changes ?? [],
      };
    } catch (error) {
      return {
        ok: false,
        retryable: true,
        errorMessage: normalizeWorkspaceActionError('加载工作区改动状态', error).message,
        changes: [],
      };
    }
  };

  const readFileResult = async (
    token: string,
    path: string,
    options?: WorkspaceFileReadOptions,
  ): Promise<WorkspaceFileLoadResult> => {
    const params = buildPathParams(path, {
      workspaceRoot: options?.workspaceRoot ?? undefined,
      sessionId: options?.sessionId ?? undefined,
      sshConnectionId: options?.sshConnectionId ?? undefined,
      allowOutsideWorkspace: options?.allowOutsideWorkspace ? '1' : undefined,
    });
    const headers: Record<string, string> = { ...authHeader(token) };
    if (options?.ifNoneMatch) {
      headers['If-None-Match'] = options.ifNoneMatch;
    }
    try {
      const response = await fetchWithTimeout(withQuery(`${baseUrl}/workspace/file`, params), {
        headers,
        signal: options?.signal,
        ...(options?.fresh ? { cache: 'no-cache' as RequestCache } : {}),
      });
      if (response.status === 304) {
        const etag = response.headers?.get?.('etag') ?? options?.ifNoneMatch;
        return {
          ok: true,
          retryable: false,
          notModified: true,
          ...(etag ? { etag } : {}),
        };
      }
      if (!response.ok) {
        return {
          ok: false,
          retryable: isRetryableWorkspaceStatus(response.status),
          errorMessage: buildWorkspaceFileErrorMessage(
            response.status,
            await readJsonErrorData<JsonErrorData>(response),
          ),
          status: response.status,
        };
      }
      const data = (await response.json()) as WorkspaceFileContent;
      const headerEtag = response.headers?.get?.('etag');
      const etag = headerEtag ?? data.etag;
      return {
        ok: true,
        retryable: false,
        file: etag ? { ...data, etag } : data,
        ...(etag ? { etag } : {}),
      };
    } catch (error) {
      return {
        ok: false,
        retryable: true,
        errorMessage: normalizeWorkspaceActionError('加载文件内容', error).message,
      };
    }
  };

  const getFileStat = async (
    token: string,
    path: string,
    options?: WorkspaceFileReadOptions,
  ): Promise<WorkspaceFileStat> => {
    const params = buildPathParams(path, {
      ...identityParams(options),
      allowOutsideWorkspace: options?.allowOutsideWorkspace ? '1' : undefined,
    });
    try {
      const response = await fetchWithTimeout(withQuery(`${baseUrl}/workspace/file/stat`, params), {
        headers: authHeader(token),
        signal: options?.signal,
        cache: 'no-store',
      });
      if (!response.ok) {
        const data = await readJsonErrorData<JsonErrorData>(response);
        throw new HttpError(
          buildWorkspaceFileErrorMessage(response.status, data),
          response.status,
          data,
        );
      }
      return (await response.json()) as WorkspaceFileStat;
    } catch (error) {
      throw normalizeWorkspaceActionError('读取文件状态', error);
    }
  };

  return {
    async listRoots(token, options) {
      const result = await listRootsResult(token, options);
      if (!result.ok) {
        throw new HttpError(result.errorMessage ?? '加载工作区根目录失败', result.status ?? 500);
      }
      return result.roots;
    },

    listRootsResult,

    async fetchTree(token, path, options) {
      const result = await fetchTreeResult(token, path, options);
      if (!result.ok) {
        throw new HttpError(result.errorMessage ?? '加载文件树失败', result.status ?? 500);
      }
      return result.nodes;
    },

    fetchTreeResult,

    searchFileIndexResult,

    getFileIndexVersion,

    async readFile(token, path, options) {
      const result = await readFileResult(token, path, options);
      if (!result.ok || !result.file) {
        throw new HttpError(result.errorMessage ?? '加载文件内容失败', result.status ?? 500);
      }
      return result.file;
    },

    readFileResult,

    getFileStat,

    async readFileBinary(token, path, options) {
      const params = buildPathParams(path, {
        workspaceRoot: options?.workspaceRoot ?? undefined,
        sessionId: options?.sessionId ?? undefined,
        sshConnectionId: options?.sshConnectionId ?? undefined,
        allowOutsideWorkspace: options?.allowOutsideWorkspace ? '1' : undefined,
      });
      const headers: Record<string, string> = { ...authHeader(token) };
      if (options?.ifNoneMatch) {
        headers['If-None-Match'] = options.ifNoneMatch;
      }
      try {
        const response = await fetchWithTimeout(
          withQuery(`${baseUrl}/workspace/file/binary`, params),
          {
            headers,
            signal: options?.signal,
            ...(options?.fresh ? { cache: 'no-cache' as RequestCache } : {}),
          },
        );
        const etag = response.headers?.get?.('etag') ?? undefined;
        if (response.status === 304) {
          return {
            buffer: new ArrayBuffer(0),
            contentType: response.headers?.get?.('content-type') ?? 'application/octet-stream',
            notModified: true,
            ...((etag ?? options?.ifNoneMatch) ? { etag: etag ?? options?.ifNoneMatch } : {}),
          };
        }
        if (!response.ok) {
          const data = await readJsonErrorData<JsonErrorData>(response);
          throw new HttpError(
            buildWorkspaceActionErrorMessage('读取二进制文件', response.status, data),
            response.status,
            data,
          );
        }
        const buffer = await response.arrayBuffer();
        const contentType = response.headers?.get?.('content-type') ?? 'application/octet-stream';
        return { buffer, contentType, ...(etag ? { etag } : {}) };
      } catch (error) {
        throw normalizeWorkspaceActionError('读取二进制文件', error);
      }
    },

    async writeFile(token, path, content, readOptions?: WorkspaceFileWriteOptions) {
      const data = await performWorkspaceJsonRequest<{ etag?: unknown }>({
        actionLabel: '写入工作区文件',
        request: () =>
          fetchWithTimeout(`${baseUrl}/workspace/file`, {
            method: 'PUT',
            headers: jsonAuthHeaders(token),
            body: JSON.stringify({
              path,
              content,
              ...identityBody(readOptions),
              ...(readOptions?.force ? { force: true } : {}),
            }),
          }),
      });
      return typeof data?.etag === 'string' ? { etag: data.etag } : {};
    },

    async createFile(token, path, content = '', readOptions?: WorkspaceFileReadOptions) {
      await performWorkspaceJsonRequest({
        actionLabel: '创建工作区文件',
        parseJson: false,
        request: () =>
          fetchWithTimeout(`${baseUrl}/workspace/file`, {
            method: 'POST',
            headers: jsonAuthHeaders(token),
            body: JSON.stringify({ path, content, ...identityBody(readOptions) }),
          }),
      });
    },

    async createDirectory(token, path, readOptions?: WorkspaceFileReadOptions) {
      await performWorkspaceJsonRequest({
        actionLabel: '创建工作区目录',
        parseJson: false,
        request: () =>
          fetchWithTimeout(`${baseUrl}/workspace/directory`, {
            method: 'POST',
            headers: jsonAuthHeaders(token),
            body: JSON.stringify({ path, ...identityBody(readOptions) }),
          }),
      });
    },

    async validatePath(token, path, readOptions?: WorkspaceFileReadOptions) {
      const params = buildPathParams(path, identityParams(readOptions));
      try {
        const response = await fetchWithTimeout(
          withQuery(`${baseUrl}/workspace/validate`, params),
          {
            headers: authHeader(token),
          },
        );
        if (!response.ok) {
          return {
            valid: false,
            error: buildWorkspaceActionErrorMessage(
              '校验工作区路径',
              response.status,
              await readJsonErrorData<JsonErrorData>(response),
            ),
          };
        }
        return (await response.json()) as WorkspaceValidateResult;
      } catch (error) {
        return {
          valid: false,
          error: normalizeWorkspaceActionError('校验工作区路径', error).message,
        };
      }
    },

    async search(token, query, rootPath, options) {
      const params = new URLSearchParams();
      params.set('q', query);
      params.set('path', rootPath);
      if (options?.maxResults !== undefined) {
        params.set('maxResults', String(options.maxResults));
      }
      appendIdentityParams(params, options);
      const data = await performWorkspaceJsonRequest<{ results?: WorkspaceSearchHit[] }>({
        actionLabel: '搜索工作区内容',
        request: () =>
          fetchWithTimeout(withQuery(`${baseUrl}/workspace/search`, params), {
            headers: authHeader(token),
            signal: options?.signal,
          }),
      });
      return data.results ?? [];
    },

    async findByName(token, name, rootPath, options) {
      const params = new URLSearchParams();
      params.set('name', name);
      params.set('path', rootPath);
      if (options?.maxResults !== undefined) {
        params.set('maxResults', String(options.maxResults));
      }
      appendIdentityParams(params, options);
      const data = await performWorkspaceJsonRequest<{ results?: Array<{ path: string }> }>({
        actionLabel: '按文件名查找工作区文件',
        request: () =>
          fetchWithTimeout(withQuery(`${baseUrl}/workspace/find-by-name`, params), {
            headers: authHeader(token),
            signal: options?.signal,
          }),
      });
      return data.results ?? [];
    },

    async reviewStatus(token, path, options) {
      const result = await reviewStatusResult(token, path, options);
      if (!result.ok) {
        throw new HttpError(result.errorMessage ?? '加载工作区改动状态失败', result.status ?? 500);
      }
      return result.changes;
    },

    reviewStatusResult,

    async reviewDiff(token, path, filePath, options) {
      const params = buildPathParams(path, { filePath });
      const data = await performWorkspaceJsonRequest<WorkspaceReviewDiffResponse>({
        actionLabel: '读取工作区审阅 diff',
        request: () =>
          fetchWithTimeout(withQuery(`${baseUrl}/workspace/review/diff`, params), {
            headers: authHeader(token),
            signal: options?.signal,
          }),
      });
      return data.diff ?? '';
    },

    async reviewRevert(token, path, filePath) {
      await performWorkspaceJsonRequest({
        actionLabel: '回退工作区文件改动',
        parseJson: false,
        request: () =>
          fetchWithTimeout(`${baseUrl}/workspace/review/revert`, {
            method: 'POST',
            headers: jsonAuthHeaders(token),
            body: JSON.stringify({ path, filePath }),
          }),
      });
    },

    async deleteEntry(token, path, options) {
      const params = buildPathParams(path, identityParams(options));
      await performWorkspaceJsonRequest({
        actionLabel: '删除工作区条目',
        parseJson: false,
        request: () =>
          fetchWithTimeout(`${baseUrl}/workspace/entry?${params}`, {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${token}` },
          }),
      });
    },

    async deleteEntries(token, paths, options) {
      // SSH 远程工作区：网关会以 400 `batch_not_supported_for_ssh` 拒绝，这里不做
      // 静默降级——调用方需要明确知道「该改走逐条 deleteEntry」，否则用户看到的
      // 就是「批量删除失败」而没有任何下一步指引。
      return performWorkspaceJsonRequest<WorkspaceBatchDeleteResult>({
        actionLabel: '批量删除工作区条目',
        request: () =>
          fetchWithTimeout(`${baseUrl}/workspace/entries/delete`, {
            method: 'POST',
            headers: jsonAuthHeaders(token),
            body: JSON.stringify({ paths, ...identityBody(options) }),
          }),
      });
    },

    async renameEntry(token, oldPath, newPath, options) {
      await performWorkspaceJsonRequest({
        actionLabel: '重命名工作区条目',
        parseJson: false,
        request: () =>
          fetchWithTimeout(`${baseUrl}/workspace/rename`, {
            method: 'POST',
            headers: jsonAuthHeaders(token),
            body: JSON.stringify({ oldPath, newPath, ...identityBody(options) }),
          }),
      });
    },

    async setSessionWorkspace(token, sessionId, workingDirectory) {
      return performWorkspaceJsonRequest<SessionWorkspaceUpdateResponse>({
        actionLabel: '设置会话工作区',
        request: () =>
          fetchWithTimeout(`${baseUrl}/sessions/${sessionId}/workspace`, {
            method: 'PATCH',
            headers: jsonAuthHeaders(token),
            body: JSON.stringify({ workingDirectory }),
          }),
      });
    },

    async listWorktrees(token, repoRoot) {
      return performWorkspaceJsonRequest<WorkspaceWorktreeListResponse>({
        actionLabel: '列出 worktree',
        request: () => {
          const params = new URLSearchParams();
          params.set('repoRoot', repoRoot);
          return fetchWithTimeout(withQuery(`${baseUrl}/workspace/worktrees`, params), {
            headers: authHeader(token),
          });
        },
      });
    },

    async removeWorktree(token, path) {
      return performWorkspaceJsonRequest<WorkspaceWorktreeRemoveResult>({
        actionLabel: '移除 worktree',
        request: () =>
          fetchWithTimeout(`${baseUrl}/workspace/worktrees/remove`, {
            method: 'POST',
            headers: jsonAuthHeaders(token),
            body: JSON.stringify({ path }),
          }),
      });
    },

    async gcWorktrees(token, input) {
      return performWorkspaceJsonRequest<WorkspaceWorktreeGcResponse>({
        actionLabel: '回收过期 worktree',
        request: () =>
          fetchWithTimeout(`${baseUrl}/workspace/worktrees/gc`, {
            method: 'POST',
            headers: jsonAuthHeaders(token),
            body: JSON.stringify(input),
          }),
      });
    },
  };
}
