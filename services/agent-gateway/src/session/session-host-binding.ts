/**
 * Host 选择器（HOST）——把本地、SSH 连接与桌面端远端网关投影为统一 HostSummary，
 * 并允许空闲会话在本地 / SSH host 之间切换。
 *
 * 不新建 hosts 表：SSH 复用 `ssh_connections` + `ssh_session_bindings`，本地 host
 * 是隐含的当前网关进程，remote-gateway 只是客户端网关配置的只读投影。
 * 会话绑定沿用现有 `metadata.sshConnectionId` / `metadata.workingDirectory` 模型，
 * 不改变 SSH 工具远程执行路径；切换额外写 `metadata.hostBindingHistory` 审计。
 */

import { sqliteAll, sqliteGet, sqliteRun } from '../infra/db.js';
import { getAnyInFlightStreamRequestForSession } from '../routes/stream-cancellation.js';
import {
  invalidateWorkspaceFileIndex,
  warmWorkspaceFileIndex,
} from '../workspace/workspace-file-index.js';
import { invalidateSshWorkspaceFileIndexForSession } from '../workspace/ssh-workspace-file-index.js';
import { validateWorkspacePath } from '../workspace/workspace-paths.js';
import { invalidateUserWorkspaceAllowlist } from '../workspace/user-workspace-allowlist.js';
import { getSshService, type SshConnectionView } from '../ssh/ssh-service.js';
import { hasPendingSessionInteraction } from './session-runtime-state.js';
import { hasFreshSessionRuntimeThread } from './session-runtime-thread-store.js';
import {
  extractSessionSshConnectionId,
  extractSessionWorkingDirectory,
  normalizeSshRemoteWorkingDirectory,
  parseSessionMetadataJson,
} from './session-workspace-metadata.js';

export const LOCAL_HOST_ID = 'local';
export const SSH_HOST_PREFIX = 'ssh:';
export const REMOTE_GATEWAY_HOST_PREFIX = 'remote-gateway:';
const HOST_HISTORY_LIMIT = 50;

export type HostKind = 'local' | 'ssh' | 'remote-gateway';
export type HostStatus = 'online' | 'offline' | 'connecting' | 'error' | 'configured';

/**
 * 统一能力标识（与工具类别对齐，UI 按此置灰不支持的项）。
 *
 * SSH 能力刻意只列真实已实现远程执行的类别（与 `SSH_REMOTE_EXECUTABLE_TOOLS`
 * 同口径）：patch / run_code / ast_grep / LSP / 审查 / worktree / git 等不在列表里，
 * 对应工具在工具层由 `SSH_REMOTE_BLOCKED_TOOLS` 明确拒绝，不会静默落到本地执行。
 */
export const LOCAL_HOST_CAPABILITIES: readonly string[] = Object.freeze([
  'files.read',
  'files.write',
  'files.edit',
  'files.patch',
  'files.ast_grep',
  'files.create_directory',
  'terminal.pty',
  'git',
  'review',
  'worktree',
  'run_code',
  'lsp',
  'codegraph',
  'look_at',
  'browser',
]);

export const SSH_HOST_CAPABILITIES: readonly string[] = Object.freeze([
  'files.read',
  'files.write',
  'files.edit',
  'terminal.pty',
]);

export interface HostSummary {
  id: string;
  kind: HostKind;
  label: string;
  status: HostStatus;
  workspaceRoots: string[];
  lastSeenAt: number | null;
  capabilities: string[];
  /** 仅 SSH host：原始连接 id（与 metadata.sshConnectionId 一致）。 */
  sshConnectionId?: string;
  /** 仅 remote-gateway：目标网关 URL。 */
  gatewayUrl?: string;
}

export type SessionHostErrorCode =
  | 'session_not_found'
  | 'session_busy'
  | 'host_not_found'
  | 'remote_gateway_not_bindable'
  | 'workspace_forbidden'
  | 'working_directory_required'
  | 'working_directory_invalid';

export class SessionHostError extends Error {
  readonly code: SessionHostErrorCode;
  readonly statusCode: number;

  constructor(code: SessionHostErrorCode, statusCode: number, message: string) {
    super(message);
    this.name = 'SessionHostError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

interface SessionRow {
  id: string;
  user_id: string;
  metadata_json: string | null;
  state_status: string | null;
}

interface SessionMetadataRow {
  id: string;
  metadata_json: string | null;
}

function mapSshStatus(status: SshConnectionView['status']): HostStatus {
  switch (status) {
    case 'connected':
      return 'online';
    case 'connecting':
      return 'connecting';
    case 'error':
      return 'error';
    default:
      return 'offline';
  }
}

function sshHostId(connectionId: string): string {
  return `${SSH_HOST_PREFIX}${connectionId}`;
}

function normalizeRemoteGatewayUrl(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return trimmed.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

function collectSessionWorkspaceRoots(userId: string): {
  localRoots: string[];
  sshRoots: Map<string, Set<string>>;
} {
  const rows = sqliteAll<SessionMetadataRow>(
    'SELECT id, metadata_json FROM sessions WHERE user_id = ? ORDER BY updated_at DESC',
    [userId],
  );
  const localRoots = new Set<string>();
  const sshRoots = new Map<string, Set<string>>();
  for (const row of rows) {
    const metadata = parseSessionMetadataJson(row.metadata_json ?? '');
    const workingDirectory = extractSessionWorkingDirectory(metadata);
    if (!workingDirectory) continue;
    const sshConnectionId = extractSessionSshConnectionId(metadata);
    if (sshConnectionId) {
      const roots = sshRoots.get(sshConnectionId) ?? new Set<string>();
      roots.add(workingDirectory);
      sshRoots.set(sshConnectionId, roots);
    } else {
      localRoots.add(workingDirectory);
    }
  }
  return { localRoots: [...localRoots], sshRoots };
}

/** 汇总当前用户可见的 host：本地 + 已配置 SSH 连接 + 可选 remote gateway 配置。 */
export function listHostsForUser(input: {
  userId: string;
  remoteGatewayUrl?: string | undefined;
}): HostSummary[] {
  const { localRoots, sshRoots } = collectSessionWorkspaceRoots(input.userId);
  const hosts: HostSummary[] = [
    {
      id: LOCAL_HOST_ID,
      kind: 'local',
      label: '本机',
      status: 'online',
      workspaceRoots: localRoots,
      lastSeenAt: Date.now(),
      capabilities: [...LOCAL_HOST_CAPABILITIES],
    },
  ];

  let connections: SshConnectionView[] = [];
  try {
    connections = getSshService().listConnections(input.userId);
  } catch {
    connections = [];
  }
  for (const connection of connections) {
    const endpoint = `${connection.username}@${connection.host}:${connection.port}`;
    const customName = connection.name?.trim();
    hosts.push({
      id: sshHostId(connection.id),
      kind: 'ssh',
      label: customName && customName.length > 0 ? customName : endpoint,
      status: mapSshStatus(connection.status),
      workspaceRoots: [...(sshRoots.get(connection.id) ?? [])],
      lastSeenAt: connection.lastConnectedAt ?? connection.updatedAt,
      capabilities: [...SSH_HOST_CAPABILITIES],
      sshConnectionId: connection.id,
    });
  }

  const remoteUrl = normalizeRemoteGatewayUrl(
    input.remoteGatewayUrl ?? process.env['OPENAWORK_REMOTE_GATEWAY_URL'],
  );
  if (remoteUrl) {
    let label = remoteUrl;
    try {
      label = new URL(remoteUrl).host || remoteUrl;
    } catch {
      label = remoteUrl;
    }
    hosts.push({
      id: `${REMOTE_GATEWAY_HOST_PREFIX}${remoteUrl}`,
      kind: 'remote-gateway',
      label: `远程网关 · ${label}`,
      status: 'configured',
      workspaceRoots: [],
      lastSeenAt: null,
      capabilities: [...LOCAL_HOST_CAPABILITIES],
      gatewayUrl: remoteUrl,
    });
  }
  return hosts;
}

function loadOwnedSession(sessionId: string, userId: string): SessionRow {
  const session = sqliteGet<SessionRow>(
    'SELECT id, user_id, metadata_json, state_status FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
    [sessionId, userId],
  );
  if (!session) {
    throw new SessionHostError('session_not_found', 404, '目标会话不存在。');
  }
  return session;
}

function assertSessionIdleForHostSwitch(session: SessionRow): void {
  if (
    session.state_status !== 'idle' ||
    getAnyInFlightStreamRequestForSession({ sessionId: session.id, userId: session.user_id }) ||
    hasFreshSessionRuntimeThread({ sessionId: session.id, userId: session.user_id }) ||
    hasPendingSessionInteraction(session.id)
  ) {
    throw new SessionHostError(
      'session_busy',
      409,
      '会话正在运行或等待审批 / 回答；请先停止或处理完待办后再切换 host。',
    );
  }
}

function appendHostHistory(
  metadata: Record<string, unknown>,
  entry: {
    fromHostId: string;
    toHostId: string;
    fromWorkingDirectory: string | null;
    toWorkingDirectory: string | null;
  },
): void {
  const existing = metadata['hostBindingHistory'];
  const history = Array.isArray(existing) ? [...existing] : [];
  history.push({ ...entry, at: new Date().toISOString() });
  metadata['hostBindingHistory'] = history.slice(-HOST_HISTORY_LIMIT);
}

function appendWorkspaceHistory(
  metadata: Record<string, unknown>,
  from: string | null,
  to: string | null,
): void {
  if (from === to) return;
  const existing = metadata['workspaceWarpHistory'];
  const history = Array.isArray(existing) ? [...existing] : [];
  history.push({ from, to, at: new Date().toISOString() });
  metadata['workspaceWarpHistory'] = history.slice(-HOST_HISTORY_LIMIT);
}

function readFreshMetadata(sessionId: string, userId: string): Record<string, unknown> {
  const row = sqliteGet<{ metadata_json: string | null }>(
    'SELECT metadata_json FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
    [sessionId, userId],
  );
  return parseSessionMetadataJson(row?.metadata_json ?? '');
}

export interface BindSessionHostResult {
  changed: boolean;
  hostId: string;
  workingDirectory: string | null;
  sshConnectionId: string | null;
}

/** 把空闲会话绑定 / 切换到指定 host（本地或某个 SSH 连接）。 */
export function bindSessionHost(input: {
  userId: string;
  sessionId: string;
  hostId: string;
  workingDirectory?: string | null;
}): BindSessionHostResult {
  const session = loadOwnedSession(input.sessionId, input.userId);
  assertSessionIdleForHostSwitch(session);
  const metadata = parseSessionMetadataJson(session.metadata_json ?? '');
  const currentSshConnectionId = extractSessionSshConnectionId(metadata);
  const currentWorkingDirectory = extractSessionWorkingDirectory(metadata);
  const currentHostId = currentSshConnectionId ? sshHostId(currentSshConnectionId) : LOCAL_HOST_ID;

  const hostId = input.hostId.trim();
  if (!hostId) {
    throw new SessionHostError('host_not_found', 404, '目标 host 不存在。');
  }
  if (hostId.startsWith(REMOTE_GATEWAY_HOST_PREFIX)) {
    throw new SessionHostError(
      'remote_gateway_not_bindable',
      409,
      '远端网关是整客户端配置（切换网关地址），不支持按会话绑定；请在设置 / 登录页切换网关。',
    );
  }

  let targetSshConnectionId: string | null = null;
  let targetWorkingDirectory: string | null;
  let targetHostId: string;

  if (hostId === LOCAL_HOST_ID) {
    targetHostId = LOCAL_HOST_ID;
    const rawWorkingDirectory = input.workingDirectory;
    if (rawWorkingDirectory === undefined) {
      targetWorkingDirectory = currentSshConnectionId ? null : currentWorkingDirectory;
    } else if (rawWorkingDirectory === null || rawWorkingDirectory.trim().length === 0) {
      targetWorkingDirectory = null;
    } else {
      const safePath = validateWorkspacePath(rawWorkingDirectory.trim());
      if (!safePath) {
        throw new SessionHostError(
          'workspace_forbidden',
          400,
          '目标工作目录不允许（不在网关允许的工作区范围内）。',
        );
      }
      targetWorkingDirectory = safePath;
    }
  } else {
    const maybeConnId = hostId.startsWith(SSH_HOST_PREFIX)
      ? hostId.slice(SSH_HOST_PREFIX.length)
      : hostId;
    let connection: SshConnectionView | null = null;
    try {
      connection = getSshService().getConnection(input.userId, maybeConnId);
    } catch {
      connection = null;
    }
    if (!connection) {
      throw new SessionHostError('host_not_found', 404, '目标 host 不存在或不属于当前用户。');
    }
    targetSshConnectionId = connection.id;
    targetHostId = sshHostId(connection.id);
    const rawWorkingDirectory = input.workingDirectory;
    if (rawWorkingDirectory === undefined || rawWorkingDirectory === null) {
      if (currentSshConnectionId === connection.id && currentWorkingDirectory) {
        targetWorkingDirectory = currentWorkingDirectory;
      } else {
        throw new SessionHostError(
          'working_directory_required',
          400,
          '切换到 SSH host 必须提供远端工作目录（绝对路径）。',
        );
      }
    } else {
      const normalizedRemote = normalizeSshRemoteWorkingDirectory(rawWorkingDirectory);
      if (!normalizedRemote) {
        throw new SessionHostError(
          'working_directory_invalid',
          400,
          '远端工作目录必须是合法的绝对路径（POSIX / Windows 形式均可）。',
        );
      }
      targetWorkingDirectory = normalizedRemote;
    }
  }

  const samePath = currentWorkingDirectory === targetWorkingDirectory;
  if (currentHostId === targetHostId && samePath) {
    return {
      changed: false,
      hostId: targetHostId,
      workingDirectory: targetWorkingDirectory,
      sshConnectionId: targetSshConnectionId,
    };
  }

  const oldSsh = currentSshConnectionId;
  if (oldSsh && oldSsh !== targetSshConnectionId) {
    try {
      getSshService().unbindSession(input.userId, input.sessionId);
    } catch {
      // 会话已校验归属；解绑失败时下面仍会覆盖 metadata，不让旧绑定残留成硬阻塞。
    }
  }

  const freshMetadata = readFreshMetadata(input.sessionId, input.userId);
  appendHostHistory(freshMetadata, {
    fromHostId: currentHostId,
    toHostId: targetHostId,
    fromWorkingDirectory: currentWorkingDirectory,
    toWorkingDirectory: targetWorkingDirectory,
  });
  appendWorkspaceHistory(freshMetadata, currentWorkingDirectory, targetWorkingDirectory);
  delete freshMetadata['workspace'];
  delete freshMetadata['sshConnectionId'];
  if (targetWorkingDirectory) {
    freshMetadata['workingDirectory'] = targetWorkingDirectory;
  } else {
    delete freshMetadata['workingDirectory'];
  }

  sqliteRun(
    "UPDATE sessions SET metadata_json = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?",
    [JSON.stringify(freshMetadata), input.sessionId, input.userId],
  );

  if (targetSshConnectionId) {
    try {
      getSshService().bindSession(input.userId, input.sessionId, targetSshConnectionId);
    } catch {
      // bindSession 会写 sshConnectionId；失败时手动补写字段，保证工具路由仍正确，
      // 内存 binding 的缺失由后续启动/重连对账修复。
      sqliteRun(
        "UPDATE sessions SET metadata_json = json_set(COALESCE(metadata_json, '{}'), '$.sshConnectionId', ?) WHERE id = ? AND user_id = ?",
        [targetSshConnectionId, input.sessionId, input.userId],
      );
    }
  }

  invalidateUserWorkspaceAllowlist(input.userId);
  if (currentSshConnectionId) {
    invalidateSshWorkspaceFileIndexForSession(input.sessionId);
  }
  if (currentWorkingDirectory && !currentSshConnectionId) {
    invalidateWorkspaceFileIndex(currentWorkingDirectory);
  }
  if (targetSshConnectionId) {
    invalidateSshWorkspaceFileIndexForSession(input.sessionId);
  } else if (targetWorkingDirectory) {
    warmWorkspaceFileIndex({ rootPath: targetWorkingDirectory });
  }

  return {
    changed: true,
    hostId: targetHostId,
    workingDirectory: targetWorkingDirectory,
    sshConnectionId: targetSshConnectionId,
  };
}
