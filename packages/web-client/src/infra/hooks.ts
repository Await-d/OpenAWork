/**
 * `/hooks/*` 客户端：用户级 hooks 的发现结果与信任管理。
 *
 * 对应网关端点：
 *   GET    /hooks?workspaceRoot=…        → 某工作区当前生效的 hook 清单
 *   GET    /hooks/trust                  → 已信任工作区 + 逃生门状态
 *   POST   /hooks/trust                  { workspaceRoot }
 *   DELETE /hooks/trust?workspaceRoot=…
 *
 * ## 三个响应字段的语义不可混用
 *
 * - `warnings`：**配置写错了**（非法 JSON / 缺 command / 未知事件名）→ 用户要改文件；
 * - `untrustedFiles`：**配置没错，但还没授权** → 用户要点「信任」；
 * - `bypassed`：逃生门 `OPENAWORK_TRUST_PROJECT_HOOKS=1` 已打开 → 信任列表**不生效**。
 *
 * 前两者合成一条文案会让用户去翻一个完全正确的 JSON；`bypassed` 不呈现会让
 * 「取消信任之后 hook 还在跑」变成无法解释的现象。
 */

import {
  authHeader,
  extractJsonErrorMessage,
  HttpError,
  jsonAuthHeaders,
  readJsonErrorData,
  fetchWithTimeout,
  type JsonErrorData,
} from '../gateway/http.js';

/** hook 来源层。`project` / `cursor` 需要工作区被显式信任。 */
export type GatewayHookSourceLayer = 'user' | 'project' | 'cursor';

export interface GatewayHookSpec {
  readonly command: string;
  readonly enabled: boolean;
  readonly event: string;
  readonly matcher?: string;
  readonly name: string;
  readonly source: GatewayHookSourceLayer;
  readonly sourcePath: string;
  readonly timeoutMs: number;
}

export interface GatewayHooksDiscovery {
  readonly hooks: GatewayHookSpec[];
  /** 实际读到内容的文件（按读取顺序）。 */
  readonly files: string[];
  /** 因为工作区未信任而跳过的文件。 */
  readonly untrustedFiles: string[];
  /** 配置层面的告警（文件语法 / 字段非法）。 */
  readonly warnings: string[];
  readonly workspaceRoot: string | null;
}

export interface GatewayHooksTrust {
  /** 逃生门是否打开。为 true 时 `trustedWorkspaces` 不参与判定。 */
  readonly bypassed: boolean;
  /** 信任文件位置，供排障提示。 */
  readonly trustFilePath: string;
  readonly trustedWorkspaces: string[];
}

export interface HooksClientOptions {
  readonly signal?: AbortSignal;
}

export interface HooksClient {
  list(
    workspaceRoot: string | null,
    token: string,
    options?: HooksClientOptions,
  ): Promise<GatewayHooksDiscovery>;
  getTrust(token: string, options?: HooksClientOptions): Promise<GatewayHooksTrust>;
  trust(
    workspaceRoot: string,
    token: string,
    options?: HooksClientOptions,
  ): Promise<GatewayHooksTrust>;
  untrust(
    workspaceRoot: string,
    token: string,
    options?: HooksClientOptions,
  ): Promise<GatewayHooksTrust>;
}

async function performHooksRequest<T>(input: {
  actionLabel: string;
  request: () => Promise<Response>;
}): Promise<T> {
  let response: Response;
  try {
    response = await input.request();
  } catch (error) {
    throw new Error(
      error instanceof Error ? error.message : `${input.actionLabel}失败：网络异常。`,
    );
  }
  if (!response.ok) {
    // 显式泛型：`readJsonErrorData` 的默认 `T` 是 `unknown`，而
    // `extractJsonErrorMessage` 只接受 `JsonErrorData | undefined`。
    const data = await readJsonErrorData<JsonErrorData>(response);
    const message =
      extractJsonErrorMessage(data) ?? `${input.actionLabel}失败（HTTP ${response.status}）。`;
    throw new HttpError(message, response.status);
  }
  return (await response.json()) as T;
}

function buildWorkspaceQuery(workspaceRoot: string): string {
  return `workspaceRoot=${encodeURIComponent(workspaceRoot)}`;
}

export function createHooksClient(baseUrl: string): HooksClient {
  return {
    async list(workspaceRoot, token, options) {
      const suffix = workspaceRoot === null ? '' : `?${buildWorkspaceQuery(workspaceRoot)}`;
      return performHooksRequest<GatewayHooksDiscovery>({
        actionLabel: '读取 hooks 配置',
        request: () =>
          fetchWithTimeout(`${baseUrl}/hooks${suffix}`, {
            headers: authHeader(token),
            signal: options?.signal,
          }),
      });
    },

    async getTrust(token, options) {
      return performHooksRequest<GatewayHooksTrust>({
        actionLabel: '读取 hooks 信任列表',
        request: () =>
          fetchWithTimeout(`${baseUrl}/hooks/trust`, {
            headers: authHeader(token),
            signal: options?.signal,
          }),
      });
    },

    async trust(workspaceRoot, token, options) {
      return performHooksRequest<GatewayHooksTrust>({
        actionLabel: '信任工作区',
        request: () =>
          fetchWithTimeout(`${baseUrl}/hooks/trust`, {
            method: 'POST',
            headers: jsonAuthHeaders(token),
            body: JSON.stringify({ workspaceRoot }),
            signal: options?.signal,
          }),
      });
    },

    async untrust(workspaceRoot, token, options) {
      return performHooksRequest<GatewayHooksTrust>({
        actionLabel: '撤销工作区信任',
        request: () =>
          fetchWithTimeout(`${baseUrl}/hooks/trust?${buildWorkspaceQuery(workspaceRoot)}`, {
            method: 'DELETE',
            headers: authHeader(token),
            signal: options?.signal,
          }),
      });
    },
  };
}
