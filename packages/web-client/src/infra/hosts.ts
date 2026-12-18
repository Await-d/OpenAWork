/**
 * Host 选择器客户端：`GET /hosts` / `POST /sessions/:id/host`（HOST）。
 */

import {
  authHeader,
  extractJsonErrorMessage,
  fetchWithTimeout,
  HttpError,
  isGenericFetchErrorMessage,
  jsonAuthHeaders,
  readJsonErrorData,
  withQuery,
  type JsonErrorData,
} from '../gateway/http.js';

export type HostKind = 'local' | 'ssh' | 'remote-gateway';
export type HostStatus = 'online' | 'offline' | 'connecting' | 'error' | 'configured';

export interface HostSummary {
  id: string;
  kind: HostKind;
  label: string;
  status: HostStatus;
  workspaceRoots: string[];
  lastSeenAt: number | null;
  capabilities: string[];
  sshConnectionId?: string;
  gatewayUrl?: string;
}

export interface BindSessionHostInput {
  hostId: string;
  workingDirectory?: string | null;
}

export interface BindSessionHostResult {
  ok: true;
  changed: boolean;
  hostId: string;
  workingDirectory: string | null;
  sshConnectionId: string | null;
}

export interface HostsClient {
  list(
    token: string,
    options?: { remoteGatewayUrl?: string; signal?: AbortSignal },
  ): Promise<HostSummary[]>;
  bindSession(
    token: string,
    sessionId: string,
    input: BindSessionHostInput,
  ): Promise<BindSessionHostResult>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function buildHostsErrorMessage(
  actionLabel: string,
  status: number,
  data: JsonErrorData | undefined,
): string {
  const extracted = extractJsonErrorMessage(data);
  if (extracted) return extracted;
  if (status === 401 || status === 403) return `认证失效或当前账号无权${actionLabel}。`;
  if (status === 404) return '目标会话或 host 不存在。';
  if (status === 409) return '会话当前状态不允许切换 host（正在运行或等待处理）。';
  return `${actionLabel}失败（HTTP ${status}）。`;
}

async function performHostsRequest<T>(
  actionLabel: string,
  request: () => Promise<Response>,
): Promise<T> {
  try {
    const response = await request();
    if (!response.ok) {
      const data = await readJsonErrorData<JsonErrorData>(response);
      throw new HttpError(
        buildHostsErrorMessage(actionLabel, response.status, data),
        response.status,
        data,
      );
    }
    return (await response.json()) as T;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (error instanceof Error && isGenericFetchErrorMessage(error.message)) {
      throw new HttpError(`${actionLabel}失败：网络异常，请检查网关连接。`, 0);
    }
    throw error;
  }
}

function normalizeHost(value: unknown): HostSummary | null {
  if (!isRecord(value)) return null;
  const id = value['id'];
  const kind = value['kind'];
  const label = value['label'];
  const status = value['status'];
  if (
    typeof id !== 'string' ||
    typeof label !== 'string' ||
    (kind !== 'local' && kind !== 'ssh' && kind !== 'remote-gateway') ||
    (status !== 'online' &&
      status !== 'offline' &&
      status !== 'connecting' &&
      status !== 'error' &&
      status !== 'configured')
  ) {
    return null;
  }
  const workspaceRoots = Array.isArray(value['workspaceRoots'])
    ? value['workspaceRoots'].filter((entry): entry is string => typeof entry === 'string')
    : [];
  const capabilities = Array.isArray(value['capabilities'])
    ? value['capabilities'].filter((entry): entry is string => typeof entry === 'string')
    : [];
  const lastSeenAt = typeof value['lastSeenAt'] === 'number' ? value['lastSeenAt'] : null;
  return {
    id,
    kind,
    label,
    status,
    workspaceRoots,
    lastSeenAt,
    capabilities,
    ...(typeof value['sshConnectionId'] === 'string'
      ? { sshConnectionId: value['sshConnectionId'] }
      : {}),
    ...(typeof value['gatewayUrl'] === 'string' ? { gatewayUrl: value['gatewayUrl'] } : {}),
  };
}

export function createHostsClient(baseUrl: string): HostsClient {
  return {
    async list(token, options) {
      const params = new URLSearchParams();
      if (options?.remoteGatewayUrl) {
        params.set('remoteGatewayUrl', options.remoteGatewayUrl);
      }
      const url = params.size > 0 ? withQuery(`${baseUrl}/hosts`, params) : `${baseUrl}/hosts`;
      const data = await performHostsRequest<{ ok?: boolean; hosts?: unknown[] }>(
        '读取 host 列表',
        () =>
          fetchWithTimeout(url, {
            headers: authHeader(token),
            signal: options?.signal,
          }),
      );
      if (!Array.isArray(data.hosts)) {
        throw new HttpError('host 列表响应格式异常。', 200);
      }
      return data.hosts.map(normalizeHost).filter((host): host is HostSummary => host !== null);
    },

    async bindSession(token, sessionId, input) {
      return performHostsRequest<BindSessionHostResult>('切换会话 host', () =>
        fetchWithTimeout(`${baseUrl}/sessions/${encodeURIComponent(sessionId)}/host`, {
          method: 'POST',
          headers: jsonAuthHeaders(token),
          body: JSON.stringify({
            hostId: input.hostId,
            ...(input.workingDirectory !== undefined
              ? { workingDirectory: input.workingDirectory }
              : {}),
          }),
        }),
      );
    },
  };
}
