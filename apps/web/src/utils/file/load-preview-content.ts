import { HttpError, type WorkspaceClient } from '@openAwork/web-client';
import type { WorkspaceReadIdentity } from '../../stores/ui/uiState.js';
import { getFilePreviewKind } from './file-preview.js';
import { buildPreviewReadAttempts, runWithReadIdentityFallback } from './preview-read-identity.js';

export interface LoadedPreviewContent {
  readonly content: string;
  readonly dispose: () => void;
  /** 服务端弱 ETag，用于后续轮询判断磁盘内容是否变化。 */
  readonly etag?: string;
  /** 条件读取命中 304：内容未变，调用方应保留已有内容。 */
  readonly notModified?: boolean;
  /**
   * 服务端是否因超过预览上限截断了内容。
   *
   * 网关现在对超限文件统一返回 413（不再截断），因此该字段在正常链路上恒为
   * `false`，仅作为协议兼容与防御性兜底保留：为 `true` 时 `content` 只是源文件
   * 前缀，调用方必须禁止写回（见 `useFileEditor` 的 `saveFile`），否则一次普通
   * 保存就会把源文件永久截短。
   */
  readonly truncated?: boolean;
}

interface LoadPreviewContentArgs {
  readonly client: WorkspaceClient;
  readonly token: string;
  readonly path: string;
  readonly workspaceRoot?: string | null;
  /**
   * 工作区读取身份（SSH 会话 / 草稿远程工作区）。为空即本地工作区，
   * 请求参数与改动前逐字节一致。
   */
  readonly identity?: WorkspaceReadIdentity | null;
  /** 强制回源验证（二进制端点绕过 max-age=30）。 */
  readonly fresh?: boolean;
  /** 条件读取：内容未变时网关返回 304。 */
  readonly ifNoneMatch?: string;
  /** 允许目标落在边界根之外（仅只读预览；网关仍执行全局白名单 / 用户 allowlist）。 */
  readonly allowOutsideWorkspace?: boolean;
}

const NOOP_DISPOSE = (): void => undefined;

export async function loadPreviewContent(
  args: LoadPreviewContentArgs,
): Promise<LoadedPreviewContent> {
  // 网关解析身份时 sessionId 独占优先，会话 SSH 绑定失效时会把远端 POSIX
  // 路径误判成跨主机路径而 400；因此按候选身份顺序试读，见 preview-read-identity.ts。
  const attempts = buildPreviewReadAttempts(
    args.workspaceRoot,
    args.identity,
    args.allowOutsideWorkspace === true ? { allowOutsideWorkspace: true } : undefined,
  );

  if (getFilePreviewKind(args.path) === 'image') {
    const data = await runWithReadIdentityFallback(attempts, (options) =>
      args.client.readFileBinary(args.token, args.path, {
        ...options,
        ...(args.fresh ? { fresh: true } : {}),
        ...(args.ifNoneMatch ? { ifNoneMatch: args.ifNoneMatch } : {}),
      }),
    );
    if (data.notModified) {
      return {
        content: '',
        dispose: NOOP_DISPOSE,
        notModified: true,
        ...(data.etag ? { etag: data.etag } : {}),
      };
    }
    const objectUrl = URL.createObjectURL(new Blob([data.buffer], { type: data.contentType }));
    return {
      content: objectUrl,
      dispose: () => {
        URL.revokeObjectURL(objectUrl);
      },
      ...(data.etag ? { etag: data.etag } : {}),
    };
  }

  // 条件读取必须走 `readFileResult`：`readFile` 在 304 时没有响应体，会把
  // `file` 判成缺失并抛错。未传 `ifNoneMatch` 的普通读取仍走 `readFile`，
  // 保持既有调用契约与 mock 兼容。
  if (args.ifNoneMatch) {
    const result = await runWithReadIdentityFallback(attempts, (options) =>
      args.client.readFileResult(args.token, args.path, {
        ...options,
        ...(args.fresh ? { fresh: true } : {}),
        ...(args.ifNoneMatch ? { ifNoneMatch: args.ifNoneMatch } : {}),
      }),
    );
    if (!result.ok) {
      throw new HttpError(result.errorMessage ?? '加载文件内容失败', result.status ?? 500);
    }
    if (result.notModified) {
      return {
        content: '',
        dispose: NOOP_DISPOSE,
        notModified: true,
        ...(result.etag ? { etag: result.etag } : {}),
      };
    }
    const data = result.file;
    const etag = result.etag ?? data?.etag;
    return {
      content: data?.content ?? '',
      dispose: NOOP_DISPOSE,
      ...(etag ? { etag } : {}),
      ...(data?.truncated ? { truncated: true } : {}),
    };
  }

  const data = await runWithReadIdentityFallback(attempts, (options) =>
    args.client.readFile(args.token, args.path, {
      ...options,
      ...(args.fresh ? { fresh: true } : {}),
    }),
  );
  return {
    content: data.content ?? '',
    dispose: NOOP_DISPOSE,
    ...(data.etag ? { etag: data.etag } : {}),
    ...(data.truncated ? { truncated: true } : {}),
  };
}
