import type { WorkspaceClient, WorkspaceFileStat } from '@openAwork/web-client';
import type { WorkspaceReadIdentity } from '../../stores/ui/uiState.js';
import { buildPreviewReadAttempts, runWithReadIdentityFallback } from './preview-read-identity.js';

/**
 * 读取工作区文件的轻量指纹（`GET /workspace/file/stat`）。
 *
 * 与预览读取共用同一套 SSH 身份候选与跨主机回退，避免「正文读得到、指纹读不到」
 * 或反过来的错配。
 */
export async function fetchWorkspaceFileStat(input: {
  client: WorkspaceClient;
  token: string;
  path: string;
  workspaceRoot?: string | null;
  identity?: WorkspaceReadIdentity | null;
  /** 允许目标落在边界根之外（仅只读预览；网关仍执行全局白名单 / 用户 allowlist）。 */
  allowOutsideWorkspace?: boolean;
  signal?: AbortSignal;
}): Promise<WorkspaceFileStat> {
  const attempts = buildPreviewReadAttempts(
    input.workspaceRoot,
    input.identity,
    input.allowOutsideWorkspace === true ? { allowOutsideWorkspace: true } : undefined,
  );
  return runWithReadIdentityFallback(attempts, (options) =>
    input.client.getFileStat(input.token, input.path, {
      ...options,
      ...(input.signal ? { signal: input.signal } : {}),
    }),
  );
}

/** 文件不存在（含远端不存在）统一判定为缺失态。 */
export function isMissingFileError(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { status?: unknown }).status === 404
  );
}
