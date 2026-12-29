/**
 * SSH 远程工作区文件预览：为 SSH 绑定会话（`sessionId`）与草稿会话
 * （`sshConnectionId` + 远端 `workspaceRoot`）提供「打开 / 预览文件」的远端读取。
 *
 * 网关可能运行在 Windows，而会话工作区是远端 POSIX 路径，本地 fs 与 workspace
 * 路径校验都不适用。路由层因此在任何本地路径校验之前先解析本模块的远端上下文，
 * 命中远端后直接返回；只有解析为 `local`（未提供 SSH 标识 / 会话未绑定）时才回退
 * 到既有本地逻辑。
 *
 * 与 `GET /workspace/files/search` 的 SSH 分支保持同一套身份解析与中文报错，
 * 但把逻辑拆到独立文件，避免 `routes/workspace.ts` 继续膨胀。
 */

import { posix } from 'node:path';
import { createSSHToolProxy } from '@openAwork/agent-core';
import { SSH_SFTP_UNAVAILABLE_MESSAGE, isSshSftpUnavailableError } from '@openAwork/agent-core';
import {
  isRemoteNotFoundError,
  resolveSshRemoteExecutionContext,
  type SshRemoteExecutionContext,
} from '../tools/ssh-remote-execution.js';
import { requireOwnedSshSession } from '../ssh/ssh-session-ownership.js';
import { getSshService } from '../ssh/ssh-service.js';
import { normalizeSshRemoteWorkingDirectory } from '../session/session-workspace-metadata.js';
import { WORKSPACE_ROOTS } from '../infra/db.js';
import { isPathWithinRoot } from './workspace-paths.js';

const SSH_FILE_TOO_LARGE_MESSAGE =
  '文件超过 10MB 预览上限，暂不支持预览与编辑。请下载后用本地应用打开。';
const SSH_PATH_NOT_FILE_MESSAGE = '目标路径不是文件。';
/**
 * 远端 404 文案**必须**与本地端点的 `WORKSPACE_ERROR_MESSAGES.fileNotFound`
 *（「目标文件不存在。」）区分开。
 *
 * 两条分支此前共用同一句文案，于是排障包里 `GET /workspace/file → 404`
 * 完全无法判断是「网关本机 stat 失败」还是「远端 SFTP 返回 ENOENT」——
 * 2026-12-04 那份排障包的 21 条 404 正是如此：文件在网关本机明明存在，
 * 却看不出请求被改道去了远端。文案与 `/ssh/file`、`/ssh/files` 的
 * 「远端文件不存在。」对齐后，一眼就能定位分支。
 */
const SSH_FILE_NOT_FOUND_MESSAGE = '远端文件不存在。';
const SSH_SESSION_FORBIDDEN_MESSAGE = '会话不存在或无权访问。';
const SSH_CONNECTION_FORBIDDEN_MESSAGE = 'SSH 连接不存在或无权访问。';
const SSH_REMOTE_ROOT_INVALID_MESSAGE = 'SSH 远程工作区路径必须是绝对 POSIX 路径。';
const SSH_UNAVAILABLE_SUFFIX = '请先在设置 → 开发者工具 → SSH 远程连接中恢复该连接后重试。';

/** 携带 HTTP 状态码的预览错误：路由层直接据此回包，不再二次分类。 */
export class SshPreviewError extends Error {
  override readonly name = 'SshPreviewError';
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

export type SshPreviewResolution =
  { kind: 'local' } | { kind: 'ready'; context: SshRemoteExecutionContext };

function sshUnavailableReasonLabel(reason: 'disconnected' | 'error'): string {
  return reason === 'error' ? '连接失败（error）' : '未连接（disconnected）';
}

function sshConnectionStatusLabel(status: string): string {
  if (status === 'error') return '连接失败（error）';
  if (status === 'connecting') return '连接中（connecting）';
  return '未连接（disconnected）';
}

/**
 * 调用方显式给出的 `workspaceRoot` 是否落在**网关本地**工作区根内。
 *
 * 判据必须锚定 `WORKSPACE_ROOTS`（真实本地根），**不能**用
 * `validateWorkspacePath`：unrestricted 模式下它对任何绝对路径都返回非 null，
 * 远端 POSIX 根（如 `/home/dev/project`）也会被误认为本地。
 */
function isLocalWorkspaceRoot(workspaceRoot: string | undefined): boolean {
  const trimmed = workspaceRoot?.trim() ?? '';
  if (trimmed.length === 0) return false;
  return WORKSPACE_ROOTS.some((root) => isPathWithinRoot(trimmed, root));
}

/**
 * 本次请求是否应走**本地**读取（而不是改道远端 SFTP）。
 *
 * 判据分两级，`workspaceRoot` 优先：
 *   1. 调用方给出了 `workspaceRoot` ⇒ **只**按它判定。给出一个不在本地根内的根，
 *      就是在明确声明「我在浏览远端」，不能因为 `path` 恰好长得像本地路径就改判。
 *   2. `workspaceRoot` 缺失 ⇒ 用 `path` 兜底：它落在本地工作区根内时，最合理的
 *      解释就是本地读取。
 *
 * 第 2 级是 2026-12-01 的修复。此前只判 `workspaceRoot`，而前端
 * `buildPreviewReadAttempts` 在 `workspaceRoot` 与 `identity.workspaceRoot` 同时
 * 为空时**不带根**，`isLocalWorkspaceRoot(undefined)` 恒为 false ⇒ 一个明确位于
 * 本地工作区根内的路径被送去远端 SFTP，远端未启用 sftp 时每条文件请求都变成
 * 501（当日 154 条：`/workspace/file` 129 + `/workspace/tree` 15，只有 9 个文件
 * 被反复重试，用户侧表现是「文件预览完全打不开」）。
 *
 * 收窄而非放宽：命中本判据只是回到本地分支，仍要过
 * `resolveLocalFilePath` / `checkUserWorkspaceAccess` / `shouldProtectForPreview`
 * 全套校验。
 *
 * 导出仅为回归测试使用（`__tests__/workspace/ssh-local-workspace-request.test.ts`），
 * 生产调用方一律经 {@link resolveSshPreviewContext}。
 */
export function isLocalWorkspaceRequest(input: {
  workspaceRoot?: string | undefined;
  path?: string | undefined;
}): boolean {
  const root = input.workspaceRoot?.trim() ?? '';
  if (root.length > 0) return isLocalWorkspaceRoot(root);
  const filePath = input.path?.trim() ?? '';
  if (filePath.length === 0) return false;
  return WORKSPACE_ROOTS.some((candidate) => isPathWithinRoot(filePath, candidate));
}

/**
 * 解析本次预览请求的 SSH 身份：
 *   - 提供 `sessionId`：必须是当前用户拥有的会话，且其（或祖先）绑定的 SSH
 *     连接可用；`ready` 时使用服务端解析出的会话远端根目录。
 *   - 仅提供 `sshConnectionId`：草稿会话，校验连接归属 / 状态，并用客户端提供的
 *     `workspaceRoot`（必须是绝对 POSIX）作为远端根目录。
 *   - 两者都缺省，或会话未绑定 SSH：返回 `local`，交由调用方走本地逻辑。
 *
 * 所有 4xx 语义都以 {@link SshPreviewError} 抛出。
 */
export async function resolveSshPreviewContext(input: {
  user: string;
  sessionId?: string;
  sshConnectionId?: string;
  workspaceRoot?: string;
  /**
   * 本次要读取的路径。仅在 `workspaceRoot` 缺失时用于「本地 / 远端」兜底判定，
   * 不参与任何远端根校验（远端根校验在调用方用 `isRemotePathWithinRoot` 做）。
   */
  path?: string;
}): Promise<SshPreviewResolution> {
  const { user, sessionId, sshConnectionId, workspaceRoot, path } = input;

  if (sessionId !== undefined) {
    // 先解析会话的 SSH 绑定：客户端现在对每个会话都会带上 sessionId（含本地
    // 会话）。若先做 SSH 归属校验，会把「他人的 / 纯本地」会话误判成越权 SSH
    // 会话并 404，破坏本地读取。
    const resolution = await resolveSshRemoteExecutionContext(sessionId);
    // `unbound`：未绑定 SSH，不涉及远端工作区，交由调用方走本地校验。
    if (resolution.kind === 'unbound') return { kind: 'local' };

    // 确定是 SSH 绑定会话后才做归属校验：远端解析器读 `sessions` 行时不带用户
    // 过滤、绑定注册表又是全局的，非归属者绝不能解析出对方的远端工作区上下文。
    try {
      requireOwnedSshSession(user, sessionId);
    } catch {
      throw new SshPreviewError(404, SSH_SESSION_FORBIDDEN_MESSAGE);
    }

    if (resolution.kind === 'unavailable') {
      throw new SshPreviewError(
        409,
        `会话绑定的 SSH 连接 ${resolution.hostLabel} 当前不可用：${sshUnavailableReasonLabel(resolution.reason)}，无法读取远程工作区文件。${SSH_UNAVAILABLE_SUFFIX}`,
      );
    }
    // 调用方显式给出的 `workspaceRoot` 落在**本地**工作区根内 ⇒ 这是本地读取，
    // 不能因为会话绑了 SSH 就改道远端。两条已知事实使这个判据必需：
    //   1. 前端对**每个**会话都会下发 sessionId（`useWorkspace.fetchFile/fetchTree`），
    //      本地会话靠 `unbound` 兜底，但「会话绑了 SSH、当前浏览根是本地工作区」的
    //      混合态会走到这里；
    //   2. 本地绝对路径在 `baseDir === '/'`（远端 $HOME 探测失败时的回退）下同样能
    //      通过 `isRemotePathWithinRoot`，于是远端 SFTP 去读一个只存在于网关本机的
    //      文件 —— 2026-11-27 排障包里 40+ 次 `/workspace/file` 500 即此。
    // 放在归属校验之后（不绕过它）、unavailable 之前（连接断开时本地读仍可用）。
    if (isLocalWorkspaceRequest({ workspaceRoot, path })) return { kind: 'local' };
    return { kind: 'ready', context: resolution.context };
  }

  if (sshConnectionId !== undefined) {
    const service = getSshService();
    const connection = service.getConnection(user, sshConnectionId);
    if (!connection) {
      throw new SshPreviewError(400, SSH_CONNECTION_FORBIDDEN_MESSAGE);
    }
    // 草稿会话没有 sessionId，连接状态只能直接读连接本身；断线 / 连接中时
    // 若静默走本地分支，前端会误把 gateway 本地文件当成远端文件打开。
    if (connection.status !== 'connected') {
      throw new SshPreviewError(
        409,
        `SSH 连接 ${connection.username}@${connection.host}:${connection.port} 当前不可用：${sshConnectionStatusLabel(connection.status)}，无法读取远程工作区文件。${SSH_UNAVAILABLE_SUFFIX}`,
      );
    }

    const remoteRoot = normalizeSshRemoteWorkingDirectory(workspaceRoot ?? '');
    if (!remoteRoot || !remoteRoot.startsWith('/')) {
      throw new SshPreviewError(400, SSH_REMOTE_ROOT_INVALID_MESSAGE);
    }

    const context: SshRemoteExecutionContext = {
      sessionId: '',
      boundSessionId: '',
      connectionId: sshConnectionId,
      host: connection.host,
      username: connection.username,
      port: connection.port,
      baseDir: remoteRoot,
      proxy: createSSHToolProxy(service.getManager(), sshConnectionId),
    };
    return { kind: 'ready', context };
  }

  return { kind: 'local' };
}

/**
 * POSIX 路径包含判断：`remotePath` 必须位于 `root` 之内（相等视为在范围内）。
 * 用 `posix.relative` 而非字符串前缀，避免 `/a/b` 误判 `/a/bc`。
 */
export function isRemotePathWithinRoot(remotePath: string, root: string): boolean {
  const relative = posix.relative(root, remotePath);
  if (posix.isAbsolute(relative)) return false;
  return relative !== '..' && !relative.startsWith('../');
}

/** 本地 / 远端共用的扩展名 → MIME 映射。 */
export function contentTypeForPath(path: string): string {
  const ext = (path.split('.').pop() ?? '').toLowerCase();
  return ext === 'docx'
    ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    : ext === 'xlsx'
      ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      : ext === 'pptx'
        ? 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
        : ext === 'pdf'
          ? 'application/pdf'
          : ext === 'doc'
            ? 'application/msword'
            : ext === 'xls'
              ? 'application/vnd.ms-excel'
              : 'application/octet-stream';
}

export interface RemoteTextFile {
  path: string;
  content: string;
  truncated: boolean;
}

/**
 * 读取远端文本文件；目录 / 不存在映射为明确的 4xx，超过预览上限 → 413。
 *
 * 超限**拒绝**而非截断：与本地端点保持同一口径。截断内容一旦成为编辑基线，
 * 保存就会把远端源文件写短。
 */
export async function readRemoteTextFile(
  context: SshRemoteExecutionContext,
  remotePath: string,
  maxBytes: number,
): Promise<RemoteTextFile> {
  let result;
  try {
    result = await context.proxy.readFileBytes(remotePath, { maxBytes });
  } catch (error) {
    // 远端 sshd 没有 SFTP 子系统：这条连接上**每一次**预览都会走这里。若不降级，
    // 文件预览与文件树在该会话里就是全死的（排障包里 28 条错误日志有 21 条来自
    // 同一根因），而同一连接的 exec 通道完全可用。
    if (isSshSftpUnavailableError(error)) {
      return readRemoteTextFileViaExec(context, remotePath, maxBytes);
    }
    if (isRemoteNotFoundError(error)) throw new SshPreviewError(404, SSH_FILE_NOT_FOUND_MESSAGE);
    throw error;
  }
  if (result.isDirectory) throw new SshPreviewError(400, SSH_PATH_NOT_FILE_MESSAGE);
  if (result.size > maxBytes) throw new SshPreviewError(413, SSH_FILE_TOO_LARGE_MESSAGE);

  return {
    path: remotePath,
    content: result.data.toString('utf8'),
    truncated: false,
  };
}

/** 读取远端二进制文件；目录 → 400，超过预览上限 → 413。 */
export async function readRemoteBinaryFile(
  context: SshRemoteExecutionContext,
  remotePath: string,
  maxBytes: number,
): Promise<{ data: Buffer; contentType: string }> {
  const result = await context.proxy.readFileBytes(remotePath, { maxBytes });
  if (result.isDirectory) throw new SshPreviewError(400, SSH_PATH_NOT_FILE_MESSAGE);
  if (result.size > maxBytes) throw new SshPreviewError(413, SSH_FILE_TOO_LARGE_MESSAGE);

  return { data: result.data, contentType: contentTypeForPath(remotePath) };
}

export interface RemoteFileStat {
  size: number;
  mtimeMs: number;
}

/**
 * 轻量读取远端文件指纹（size + mtime），供文件预览轮询判断是否需要重读。
 *
 * 只执行一次 `stat`（不读正文）；GNU/BSD 的 `stat` 参数不同，先试 `-c` 再试
 * `-f`，都不可用时退回 `wc -c`（mtime 记为 0）。路径统一经 `shellQuoteForExec`
 * 转义，禁止直接拼进远端 shell。
 */
export async function readRemoteFileStat(
  context: SshRemoteExecutionContext,
  remotePath: string,
): Promise<RemoteFileStat> {
  const quoted = shellQuoteForExec(remotePath);
  const command = [
    `if [ -d ${quoted} ]; then exit ${EXEC_EXIT_DIRECTORY}; fi`,
    `if [ ! -e ${quoted} ]; then exit ${EXEC_EXIT_MISSING}; fi`,
    `stat -c '%s %Y' ${quoted} 2>/dev/null || stat -f '%z %m' ${quoted} 2>/dev/null || { size=$(wc -c < ${quoted} | tr -d ' ') || exit 1; echo "$size 0"; }`,
  ].join('; ');
  const result = await context.proxy.execCommand(command, {
    timeoutMs: 10_000,
    maxOutputBytes: 4096,
  });
  if (result.timedOut) throw new SshPreviewError(504, SSH_EXEC_TIMEOUT_MESSAGE);
  if (result.exitCode === EXEC_EXIT_DIRECTORY) {
    throw new SshPreviewError(400, SSH_PATH_NOT_FILE_MESSAGE);
  }
  if (result.exitCode === EXEC_EXIT_MISSING) {
    throw new SshPreviewError(404, SSH_FILE_NOT_FOUND_MESSAGE);
  }
  if (result.exitCode !== 0) {
    throw new SshPreviewError(
      500,
      `远端命令读取文件元数据失败（exit ${result.exitCode}）：${result.stderr.trim() || 'unknown error'}`,
    );
  }
  const firstLine = result.stdout.trim().split('\n')[0] ?? '';
  const [sizeText, mtimeText] = firstLine.split(/\s+/);
  const size = Number(sizeText);
  const mtimeSeconds = Number(mtimeText ?? '0');
  if (!Number.isFinite(size) || size < 0) {
    throw new SshPreviewError(500, `远端文件元数据格式无法解析：${firstLine}`);
  }
  return {
    size,
    mtimeMs: Number.isFinite(mtimeSeconds) ? mtimeSeconds * 1000 : 0,
  };
}

/**
 * 远端目录树节点。与 `routes/workspace.ts` 的 `FileTreeNode` 同构，
 * 使 SSH 分支与本地分支共用同一份响应契约（`{ nodes }`）。
 */
export interface RemoteTreeNode {
  path: string;
  name: string;
  type: 'file' | 'directory';
  children?: RemoteTreeNode[];
}

/** 与本地 `readTree` 的 MAX_ENTRIES / MAX_DEPTH 对齐，避免远端把网关拖死。 */
const REMOTE_TREE_MAX_ENTRIES = 500;
const REMOTE_TREE_MAX_DEPTH = 4;

/**
 * 远端树跳过的目录/文件名：**只有 `node_modules`**，与本地
 * `WORKSPACE_TREE_IGNORED_DIRS` 同口径。
 *
 * 此前这里还排除了 `.git` / `.DS_Store` / `.next` / `dist` / `build` / `.turbo`
 * / `.cache`，与本地文件树（只剪 `node_modules`）分叉：同一个工作区走 SSH 与走
 * 本地会看到两套不同的目录，用户无从判断哪一侧是对的。远端浏览同样是**逐层
 * 展开**（`REMOTE_TREE_MAX_ENTRIES` / `REMOTE_TREE_MAX_DEPTH` 兜住单次响应），
 * 因此除 `node_modules` 外没有必须硬编码排除的目录。
 */
const REMOTE_TREE_IGNORED_NAMES = new Set(['node_modules']);

function compareTreeNodes(left: RemoteTreeNode, right: RemoteTreeNode): number {
  if (left.type === right.type) return left.name.localeCompare(right.name);
  return left.type === 'directory' ? -1 : 1;
}

// ─── exec 通道降级（远端 sshd 未启用 SFTP 子系统） ──────────────────────────────

/**
 * 降级路径的前置判定退出码。
 *
 * 三个判定（目录 / 不存在 / 超限）**必须**用退出码表达，不能把标记串写进 stdout：
 * stdout 就是文件正文本身，一个内容恰好等于标记串的文件会被误判成目录或缺失。
 * 取 3 / 4 / 5 是为了避开 `cat` 自身的失败码（1）与 shell 的 127（命令不存在）。
 */
const EXEC_EXIT_DIRECTORY = 3;
const EXEC_EXIT_MISSING = 4;
const EXEC_EXIT_TOO_LARGE = 5;

/**
 * 降级路径的墙钟上限。
 *
 * `SSH_EXEC_TIMEOUT_MS` 默认 120s 是给 bash 工具的（长命令很常见），而预览请求
 * 不该让用户干等两分钟；一次 `cat` / `find` 的正常耗时远低于 60s。
 */
const EXEC_FALLBACK_TIMEOUT_MS = 60_000;

/** 目录树列表的 exec 输出上限；条目本身另有 `maxEntries`（500）兜底。 */
const EXEC_TREE_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

const SSH_DIRECTORY_NOT_FOUND_MESSAGE = '目标目录不存在。';
const SSH_PATH_INVALID_MESSAGE = '目标路径包含无法用于远端命令的字符。';
const SSH_EXEC_TIMEOUT_MESSAGE = '远端命令执行超时，无法读取远程工作区内容。';

/**
 * 已提示过降级的连接 id。
 *
 * 降级是**连接级**状态：远端 sshd 缺 sftp 子系统后，该连接上每一次预览都会走
 * exec。逐次告警会把日志刷成一片（排障包里 28 条错误日志有 21 条来自同一根因），
 * 故每个连接只提示一次；上限兜住「长期运行时不断新建连接」的场景。
 */
const EXEC_FALLBACK_WARNED_CONNECTIONS = new Set<string>();
const EXEC_FALLBACK_WARN_LIMIT = 64;

function warnExecFallbackOnce(context: SshRemoteExecutionContext): void {
  const key =
    context.connectionId.length > 0 ? context.connectionId : `${context.host}:${context.port}`;
  if (EXEC_FALLBACK_WARNED_CONNECTIONS.has(key)) return;
  if (EXEC_FALLBACK_WARNED_CONNECTIONS.size >= EXEC_FALLBACK_WARN_LIMIT) {
    EXEC_FALLBACK_WARNED_CONNECTIONS.clear();
  }
  EXEC_FALLBACK_WARNED_CONNECTIONS.add(key);
  console.warn(
    `[ssh-workspace-preview] 远端 ${context.username}@${context.host}:${context.port} 未启用 SFTP 子系统，` +
      '工作区文件预览已降级到 exec 通道（cat / find）；功能可用，但性能低于 SFTP，建议在远端 sshd 启用 sftp。',
  );
}

/**
 * POSIX 单引号包裹并转义（`'` → `'\''`）。
 *
 * exec 降级路径的**唯一**插值入口：远端路径来自 HTTP 查询参数，未转义即等于把
 * 任意命令交给远端 shell。含 NUL 的路径一律拒绝——shell 参数无法承载 NUL，静默
 * 截断会让命令作用到另一个路径上。
 */
function shellQuoteForExec(value: string): string {
  if (value.includes('\0')) throw new SshPreviewError(400, SSH_PATH_INVALID_MESSAGE);
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * 通过 exec 通道读取远端文本文件（SFTP 不可用时的降级）。
 *
 * 一条命令里依次做「判目录 → 判存在 → 判体积 → cat」，合并成**一次**远端往返：
 * 降级本身已经比 SFTP 慢，再拆成四次 exec 只会更慢。体积预判必须留在远端——
 * `maxOutputBytes` 只阻止网关侧内存增长，不阻止 `cat` 把 GB 级文件整段推过来。
 *
 * 解码口径与 SFTP 路径一致（字节按 UTF-8 解出字符串），因此二进制文件的行为没有
 * 变化；预览上限同样**拒绝**而非截断，截断内容一旦成为编辑基线就会把远端源文件
 * 写短。
 */
async function readRemoteTextFileViaExec(
  context: SshRemoteExecutionContext,
  remotePath: string,
  maxBytes: number,
): Promise<RemoteTextFile> {
  warnExecFallbackOnce(context);
  const quoted = shellQuoteForExec(remotePath);
  const command = [
    `if [ -d ${quoted} ]; then exit ${EXEC_EXIT_DIRECTORY}; fi`,
    `if [ ! -e ${quoted} ]; then exit ${EXEC_EXIT_MISSING}; fi`,
    // `wc -c <` 在 BSD 上会左填充空格，`tr -d ' '` 归一后再做数值比较。
    `if [ "$(wc -c < ${quoted} | tr -d ' ')" -gt ${maxBytes} ]; then exit ${EXEC_EXIT_TOO_LARGE}; fi`,
    `cat -- ${quoted}`,
  ].join('; ');

  const result = await context.proxy.execCommand(command, {
    timeoutMs: EXEC_FALLBACK_TIMEOUT_MS,
    maxOutputBytes: maxBytes,
  });

  if (result.timedOut) throw new SshPreviewError(504, SSH_EXEC_TIMEOUT_MESSAGE);
  if (result.exitCode === EXEC_EXIT_DIRECTORY) {
    throw new SshPreviewError(400, SSH_PATH_NOT_FILE_MESSAGE);
  }
  if (result.exitCode === EXEC_EXIT_MISSING) {
    throw new SshPreviewError(404, SSH_FILE_NOT_FOUND_MESSAGE);
  }
  // `stdoutTruncated` 是兜底：判体积与 `cat` 之间文件仍可能变大。
  if (result.exitCode === EXEC_EXIT_TOO_LARGE || result.stdoutTruncated) {
    throw new SshPreviewError(413, SSH_FILE_TOO_LARGE_MESSAGE);
  }
  if (result.exitCode !== 0) {
    throw new SshPreviewError(
      500,
      `远端命令读取文件失败（exit ${result.exitCode}）：${result.stderr.trim() || 'unknown error'}`,
    );
  }

  return { path: remotePath, content: result.stdout, truncated: false };
}

/** `find` 列表的一行：相对路径 + 类型。 */
interface ExecTreeEntry {
  /** `find` 输出的相对路径，形如 `./src/app.ts`。 */
  rel: string;
  type: 'file' | 'directory';
}

/**
 * 解析 `find` 列表（每行 `D <相对路径>` / `F <相对路径>`）。
 *
 * 前缀只在行首，因此只按**第一个**空格切分即可，文件名里的空格不影响解析。
 * `find` 自身会打印 `.`（根），跳过它。
 */
function parseExecTreeListing(stdout: string): ExecTreeEntry[] {
  const entries: ExecTreeEntry[] = [];
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line.length < 3 || line[1] !== ' ') continue;
    const marker = line[0];
    if (marker !== 'D' && marker !== 'F') continue;
    const rel = line.slice(2);
    if (!rel.startsWith('./') || rel === './') continue;
    entries.push({ rel, type: marker === 'D' ? 'directory' : 'file' });
  }
  return entries;
}

function compareExecTreeEntries(left: ExecTreeEntry, right: ExecTreeEntry): number {
  if (left.type === right.type) return left.rel.localeCompare(right.rel);
  return left.type === 'directory' ? -1 : 1;
}

/**
 * 把扁平列表拼成与 SFTP 路径**同形状**的嵌套树。
 *
 * 三条必须与 `readRemoteDirectoryTree` 逐条对应：
 *   1. 每层按「目录优先 + 名称」排序后再遍历——条目上限是在遍历顺序上截断的，
 *      顺序不同会让两条路径在撞到 `maxEntries` 时保留不同的条目；
 *   2. 深度按层递减，`levelDepth <= 0` 时目录的 `children` 为 `[]`（SFTP 路径在
 *      `depth <= 0` 时同样返回空数组，而不是省略 `children` 键）；
 *   3. `counter` 与 SFTP 路径共享，计数口径（每个节点 +1，深度优先）完全一致。
 */
function buildExecTreeNodes(input: {
  dirPath: string;
  entries: ExecTreeEntry[];
  depth: number;
  maxEntries: number;
  counter: { count: number };
}): RemoteTreeNode[] {
  const { dirPath, entries, maxEntries, counter } = input;

  const childrenByParent = new Map<string, ExecTreeEntry[]>();
  for (const entry of entries) {
    const name = entry.rel.slice(entry.rel.lastIndexOf('/') + 1);
    // `find` 已经用 `-prune` 剪过同一批目录，这里再判一次是纵深防御：一旦某天
    // 命令改动或远端 `find` 忽略 `-prune`，树里也不会冒出 SFTP 路径不会展示的
    // 目录（被剪目录的子孙会因为找不到父节点而自然消失）。
    if (REMOTE_TREE_IGNORED_NAMES.has(name)) continue;
    const slash = entry.rel.lastIndexOf('/');
    // `./a` 的父是 `.`（根）；`./a/b` 的父是 `./a`。
    const parent = slash <= 1 ? '.' : entry.rel.slice(0, slash);
    const bucket = childrenByParent.get(parent);
    if (bucket) bucket.push(entry);
    else childrenByParent.set(parent, [entry]);
  }

  const walk = (parentRel: string, levelDepth: number): RemoteTreeNode[] => {
    const bucket = childrenByParent.get(parentRel);
    if (!bucket || levelDepth <= 0) return [];
    const nodes: RemoteTreeNode[] = [];
    for (const entry of [...bucket].sort(compareExecTreeEntries)) {
      if (counter.count >= maxEntries) break;
      counter.count += 1;
      const name = entry.rel.slice(entry.rel.lastIndexOf('/') + 1);
      const node: RemoteTreeNode = {
        path: posix.join(dirPath, entry.rel.slice(2)),
        name,
        type: entry.type,
      };
      if (entry.type === 'directory') {
        node.children = walk(entry.rel, levelDepth - 1);
      }
      nodes.push(node);
    }
    return nodes;
  };

  return walk('.', input.depth);
}

/**
 * 通过一次 `find` 构建远端目录树（SFTP 不可用时的降级）。
 *
 * 逐层 `listFiles` 在没有 SFTP 时一步都走不了，而 exec 通道完全可用：一条
 * `find -maxdepth` 就能拿到整棵子树，目录 / 文件各打一个行首前缀，再在本地拼树。
 * 不用 `-printf`（GNU 专有，远端可能是 BSD / macOS）；`-prune` 与 SFTP 路径的
 * `REMOTE_TREE_IGNORED_NAMES` 同源，因此两侧跳过的是同一批目录。
 */
async function readRemoteTreeViaExec(input: {
  context: SshRemoteExecutionContext;
  dirPath: string;
  depth: number;
  maxEntries: number;
  counter: { count: number };
}): Promise<RemoteTreeNode[]> {
  const { context, dirPath, depth, maxEntries, counter } = input;
  warnExecFallbackOnce(context);

  const pruneExpression = [...REMOTE_TREE_IGNORED_NAMES]
    .map((name) => `-name ${shellQuoteForExec(name)}`)
    .join(' -o ');
  const findPrefix = `find . -maxdepth ${depth} \\( ${pruneExpression} \\) -prune -o`;
  const command =
    `cd ${shellQuoteForExec(dirPath)} && { ` +
    `${findPrefix} -type d -print | sed 's/^/D /'; ` +
    `${findPrefix} -type f -print | sed 's/^/F /'; }`;

  const result = await context.proxy.execCommand(command, {
    timeoutMs: EXEC_FALLBACK_TIMEOUT_MS,
    maxOutputBytes: EXEC_TREE_MAX_OUTPUT_BYTES,
  });

  if (result.timedOut) throw new SshPreviewError(504, SSH_EXEC_TIMEOUT_MESSAGE);
  // `cd` 失败会短路整条 `&&`，stdout 为空；`find` 自身的非零（个别子目录无权限）
  // 不影响最后一条管道的退出码，因此这里判到的就是「目录不存在 / 不可进入」。
  if (result.exitCode !== 0 && result.stdout.length === 0) {
    throw new SshPreviewError(404, SSH_DIRECTORY_NOT_FOUND_MESSAGE);
  }

  return buildExecTreeNodes({
    dirPath,
    entries: parseExecTreeListing(result.stdout),
    depth,
    maxEntries,
    counter,
  });
}

/**
 * 通过 SSH 递归读取远端目录树。
 *
 * 与 `tools/ssh-remote-execution.ts` 的私有 `readRemoteTree` 同算法、同上限，
 * 但导出到此处供 HTTP 层复用 —— 此前文件树接口只能读本地 fs，于是 SSH 工作区的
 * 侧边栏树必然撞上 `assertWorkspacePathSupportedByCurrentHost` 的 400
 * （「当前网关运行在 Windows，无法访问 POSIX 路径：…」）。
 *
 * 逐层 `listFiles` 都是远端调用，因此条目上限与深度都由调用方显式传入，不依赖
 * 调用点自觉。顶层读取失败向上抛（路由层据此回 404/409），子目录失败降级为空
 * 子节点 —— 单个无权限目录不应让整棵树失败。
 */
export async function readRemoteDirectoryTree(input: {
  context: SshRemoteExecutionContext;
  dirPath: string;
  depth: number;
  maxEntries: number;
  counter: { count: number };
}): Promise<RemoteTreeNode[]> {
  const { context, dirPath, depth, maxEntries, counter } = input;
  if (depth <= 0 || counter.count >= maxEntries || maxEntries > REMOTE_TREE_MAX_ENTRIES) {
    return [];
  }
  if (depth > REMOTE_TREE_MAX_DEPTH) {
    throw new SshPreviewError(400, `目录树深度超出上限（最大 ${REMOTE_TREE_MAX_DEPTH} 层）。`);
  }

  const isRootLevel = counter.count === 0;
  let entries: Array<{ name: string; path: string; kind: 'file' | 'directory' }>;
  try {
    entries = await context.proxy.listFiles(dirPath);
  } catch (error) {
    if (!isRootLevel) return [];
    // 顶层 `listFiles` 撞上「远端没有 SFTP 子系统」时整棵树都拿不到（逐层展开的
    // 第一层就失败），此时改用一次 `find` 在 exec 通道上构建**同形状**的树；
    // 其它错误维持既有口径（向上抛，由路由层映射 404/409/500）。
    if (isSshSftpUnavailableError(error)) {
      return readRemoteTreeViaExec({ context, dirPath, depth, maxEntries, counter });
    }
    throw error;
  }

  const nodes: RemoteTreeNode[] = [];
  for (const entry of entries) {
    if (counter.count >= maxEntries) break;
    if (REMOTE_TREE_IGNORED_NAMES.has(entry.name)) continue;

    counter.count += 1;
    const node: RemoteTreeNode = { path: entry.path, name: entry.name, type: entry.kind };
    if (entry.kind === 'directory') {
      node.children = await readRemoteDirectoryTree({
        context,
        dirPath: entry.path,
        depth: depth - 1,
        maxEntries,
        counter,
      });
    }
    nodes.push(node);
  }

  return nodes.sort(compareTreeNodes);
}

/**
 * 把远端读取阶段抛出的任意错误收敛为带状态码的 {@link SshPreviewError}。
 * 未知错误统一 500，并保留原始错误文案便于排查。
 */
export function classifySshPreviewError(error: unknown): SshPreviewError {
  if (error instanceof SshPreviewError) return error;

  const message =
    error instanceof Error ? error.message : typeof error === 'string' ? error : String(error);

  // 远端 sshd 未启用 sftp 子系统：属远端环境能力缺失（重试不恢复、也不是网关故障），
  // 必须与 `/ssh/files` 的 501 保持同口径。否则同一根因在 `/workspace/tree`、
  // `/workspace/file` 上落进末尾的 500 兜底，与相邻的 `/ssh/files`(501) 自相矛盾
  // （2026-10-16 排障包命中：同一连接上 tree → 500、files → 501）。
  if (isSshSftpUnavailableError(error)) {
    return new SshPreviewError(501, SSH_SFTP_UNAVAILABLE_MESSAGE);
  }
  if (isRemoteNotFoundError(error)) {
    return new SshPreviewError(404, SSH_FILE_NOT_FOUND_MESSAGE);
  }
  if (message.startsWith('SSH connection not found:')) {
    return new SshPreviewError(404, SSH_CONNECTION_FORBIDDEN_MESSAGE);
  }
  if (message.startsWith('SSH client not connected:')) {
    return new SshPreviewError(
      409,
      `SSH 连接当前不可用，无法读取远程工作区文件。${SSH_UNAVAILABLE_SUFFIX}`,
    );
  }
  if (message.includes('SSH file too large to preview')) {
    return new SshPreviewError(413, SSH_FILE_TOO_LARGE_MESSAGE);
  }
  return new SshPreviewError(500, message);
}
