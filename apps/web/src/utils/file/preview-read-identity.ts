/**
 * 文件预览的 SSH 读取身份：把「单一身份」升级为「有序候选 + 跨主机回退」。
 *
 * 背景（SSH 开发场景）：网关运行在 Windows，而会话工作区是 SSH 远端的
 * POSIX 路径。网关解析预览身份时 `sessionId` 优先、`sshConnectionId` 次之，
 * 二者同时出现时只看 `sessionId`；一旦该会话的 SSH 绑定解析为 `unbound`，
 * 网关就回落到本地路径校验，对 POSIX 路径直接 400
 * （「当前网关运行在 Windows，无法访问 POSIX 路径：…」），预览彻底打不开，
 * 且客户端没有任何退路。
 *
 * 因此前端按优先级给出身份候选列表：先按会话身份读，**只有**在确认失败是
 * 「跨主机路径不兼容」（而不是 404 / 403 这类确定性失败）时，才换用 SSH 连接
 * 身份重试一次。既恢复了 SSH 远端预览，又不会把真实故障重试成噪音。
 */

import { HttpError, type WorkspaceFileReadOptions } from '@openAwork/web-client';
import type { WorkspaceReadIdentity } from '../../stores/ui/uiState.js';

/**
 * 是否为「网关与路径不在同一操作系统」的失败。
 *
 * 与 `WorkspaceFileTreePanel` 的 `isPathIncompatibleError` 同一判据（依赖网关
 * `assertWorkspacePathSupportedByCurrentHost` 的稳定文案），额外在拿到
 * `HttpError` 时收紧为 400，避免把其它 4xx 误判成可回退的身份问题。
 */
export function isCrossHostPathError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const message = error.message;
  if (!message.includes('无法访问') || !message.includes('路径')) {
    return false;
  }
  return error instanceof HttpError ? error.status === 400 : true;
}

/** 去掉首尾空白；非字符串 / 空串统一收敛为 `null`，便于做「有没有根」的判定。 */
function normalizeRoot(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * 是否把会话身份（`sessionId`）下发给工作区读取端点。
 *
 * **这是全仓唯一判据**：`useWorkspace` 的 `fetchFile` / `fetchTree` 与
 * `buildPreviewReadAttempts` 必须共用本函数。两处各写一套就会分叉——2026-11-28
 * 排障包里的「同一文件一条 404、一条 501」正是分叉的现场：`useWorkspace` 已经
 * 判出「纯本地」不下发身份，预览/文件树那条路仍无条件下发。
 *
 * 三条优先级：
 * 1. `remote === true`：前端已明确判定「这是远端身份」⇒ **一律下发**。此时缺身份
 *    会让 SSH 会话读到网关本机的同名文件（数据正确性问题，比多一次明确报错严重
 *    得多）。这条同时兜住「`sshConnectionId` 尚未解析出来」的窗口期。
 * 2. 会话确实绑了 SSH ⇒ 下发。
 * 3. 连边界根都不知道 ⇒ 下发（保守兜底，理由同上）。
 *
 * 只有「确定是本地会话（无绑定 + `remote` 非 true）+ 边界根已知」才不下发——
 * 那正是 2026-11-27 修复要保护的场景：绑过 SSH 的会话在看本地工作区时，不该把
 * 网关本机绝对路径当远端路径去开 SFTP。
 */
export function shouldSendSessionSshIdentity(input: {
  sshConnectionId: string | null | undefined;
  workspaceRoot: string | null | undefined;
  remote?: boolean | undefined;
}): boolean {
  if (input.remote === true) return true;
  const hasSshBinding = input.sshConnectionId !== null && input.sshConnectionId !== undefined;
  const hasKnownRoot = normalizeRoot(input.workspaceRoot) !== null;
  return hasSshBinding || !hasKnownRoot;
}

/**
 * 预览请求**实际会用到**的边界根。
 *
 * `buildPreviewReadAttempts` 在调用方不给根时会回落到 `identity.workspaceRoot`
 * （未绑定会话的默认工作区根）。因此任何「按根过滤候选路径」的调用方都必须用
 * 本函数取根，而不是只看自己手里的 `workspaceRoot` —— 否则会出现「过滤被跳过、
 * 请求却带了根」：拿 A 目录的根去读 B 目录的绝对路径，网关对每一条都回
 * `目标路径超出当前工作区范围。`
 *
 * 现场（2026-11-30 排障包，14 条 403）：未绑定工作区的会话里，编辑器标签桶中
 * 残留了别的项目的绝对路径；`useFileEditor` 的恢复过滤只认自己的 `workspacePath`
 * （此时为 `null` ⇒ 不过滤），请求却经这里的兜底带上了默认工作区根，于是同一批
 * 7 个标签每次进入会话都被拒一次。而且过滤不生效也意味着「剔除无效路径」的
 * 清理不生效，所以它**无限重复**而不是只报一次。
 *
 * 返回 `null` 表示「当前没有任何边界」：请求不带根，调用方也不应把持久化路径
 * 当成可恢复候选——无边界读取出来的内容无法判断归属，写回桶里就是下一次 403
 * 的种子。
 */
export function resolvePreviewBoundaryRoot(
  workspaceRoot: string | null | undefined,
  identity: WorkspaceReadIdentity | null | undefined,
): string | null {
  return normalizeRoot(workspaceRoot) ?? normalizeRoot(identity?.workspaceRoot);
}

/**
 * 按优先级构造预览读取候选：会话身份优先，其次 SSH 连接身份。
 *
 * 恒返回至少一个候选——身份全为空时就是「纯本地读取」，请求参数与改动前
 * 逐字节一致。
 *
 * **边界根兜底**：`workspaceRoot` 参数缺失时回落到 `identity.workspaceRoot`
 * （当前实际浏览根）。网关的 `isLocalWorkspaceRoot` 只认这个参数——缺了它，
 * 一个「绑过 SSH 连接但没设远端目录」的会话会把网关本机路径当远端路径去开
 * SFTP，远端未启用 sftp 时每条文件请求都变成 501（2026-11-28 排障包 69 条）。
 * 兜底逻辑收口在 `resolvePreviewBoundaryRoot`：过滤候选的调用方必须共用它，
 * 否则就会重演「不过滤却带根」的 403。
 */
export interface PreviewReadAttemptOptions {
  /**
   * 允许目标落在边界根之外（仅只读预览使用）。
   *
   * 工具卡缩略图 / 悬浮预览的路径来自会话转录，可能指向另一个项目目录；网关
   * 仍会执行全局白名单、用户 allowlist、ignore 规则与体积上限。缺省不传，请求
   * 参数保持逐字节一致（严格按 `workspaceRoot` 收窄）。
   */
  readonly allowOutsideWorkspace?: boolean;
}

export function buildPreviewReadAttempts(
  workspaceRoot: string | null | undefined,
  identity: WorkspaceReadIdentity | null | undefined,
  options?: PreviewReadAttemptOptions,
): WorkspaceFileReadOptions[] {
  const effectiveRoot = resolvePreviewBoundaryRoot(workspaceRoot, identity);
  const base: WorkspaceFileReadOptions = {
    ...(effectiveRoot !== null ? { workspaceRoot: effectiveRoot } : {}),
    ...(options?.allowOutsideWorkspace === true ? { allowOutsideWorkspace: true } : {}),
  };

  const sessionId = identity?.sessionId ?? null;
  const sshConnectionId = identity?.sshConnectionId ?? null;

  const attempts: WorkspaceFileReadOptions[] = [];
  if (
    sessionId !== null &&
    shouldSendSessionSshIdentity({
      sshConnectionId,
      workspaceRoot: effectiveRoot,
      remote: identity?.remote,
    })
  ) {
    attempts.push({ ...base, sessionId });
    // 会话 SSH 绑定解析为 unbound 时的退路：换用连接身份直接读远端。
    if (sshConnectionId !== null && sshConnectionId !== sessionId) {
      attempts.push({ ...base, sshConnectionId });
    }
    return attempts;
  }

  if (sshConnectionId !== null) {
    attempts.push({ ...base, sshConnectionId });
    return attempts;
  }

  attempts.push({ ...base });
  return attempts;
}

/**
 * 依次尝试候选身份执行读取，仅在「跨主机路径不兼容」时换用下一个候选。
 *
 * 错误归属分两种情况：
 * - 主路径就确定性失败（404 / 403 等，未发生回退）：直接上抛该错误。
 * - 主路径因跨主机失败而回退过：此后无论回退候选怎么失败，都上抛**首个跨主机
 *   错误**。那是用户操作失效的根因（连接断线之类只是退路也不通，不该覆盖它）。
 */
export async function runWithReadIdentityFallback<T>(
  attempts: readonly WorkspaceFileReadOptions[],
  run: (options: WorkspaceFileReadOptions) => Promise<T>,
): Promise<T> {
  let crossHostError: unknown;
  let hasCrossHostError = false;

  for (const options of attempts) {
    try {
      return await run(options);
    } catch (error) {
      if (!isCrossHostPathError(error)) {
        if (hasCrossHostError) {
          throw crossHostError;
        }
        throw error;
      }
      if (!hasCrossHostError) {
        crossHostError = error;
        hasCrossHostError = true;
      }
    }
  }

  throw crossHostError;
}
