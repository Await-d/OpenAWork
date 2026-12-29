import { sqliteGet } from '../infra/db.js';
import {
  extractSessionSshConnectionId,
  extractSessionWorkingDirectory,
  parseSessionMetadataJson,
  sanitizeSessionMetadataJson,
} from './session-workspace-metadata.js';

interface SessionWorkspaceRow {
  metadata_json: string;
  team_parent_session_id: string | null;
}

/**
 * 会话工作目录解析结果。
 *
 * `remote` 表示路径来源会话绑定了 SSH 连接：此时 `path` 的语义是**远端主机上的
 * 绝对路径**，任何本地文件系统调用（任务图落盘、ignore 规则加载等）都不能直接
 * 使用它 —— 见 `task-graph-root.ts` 的远端分支（否则会把 `/.agentdocs` 之类的
 * 路径写到网关本机根目录，触发 EACCES）。
 */
export interface SessionWorkspaceResolution {
  path: string;
  remote: boolean;
}

export function resolveSessionWorkspacePath(input: {
  metadataJson: string;
  sessionId: string;
  userId: string;
}): string | null {
  return resolveSessionWorkspaceResolution(input)?.path ?? null;
}

export function resolveSessionWorkspaceResolution(input: {
  metadataJson: string;
  sessionId: string;
  userId: string;
}): SessionWorkspaceResolution | null {
  return resolveSessionWorkspaceResolutionRecursive({
    metadataJson: sanitizeSessionMetadataJson(input.metadataJson),
    seenSessionIds: new Set([input.sessionId]),
    sessionId: input.sessionId,
    userId: input.userId,
  });
}

function normalizeWorkspaceComparisonPath(value: string): string {
  const trimmed = value.trim();
  if (trimmed === '/') return '/';
  return trimmed.replace(/\/+$/, '');
}

/**
 * 旧版团队子会话可能只继承了 `workingDirectory` 而没继承 `sshConnectionId`：
 * 沿父链找同一工作目录的 SSH 绑定，避免把远端路径误判成本机路径。
 * 只比较同工作目录，避免把已显式切回本地（路径不同）的会话误标为远端。
 */
function hasAncestorSshBindingForWorkspace(input: {
  sessionId: string;
  userId: string;
  workingDirectory: string;
}): boolean {
  let currentSessionId: string | null = input.sessionId;
  const seen = new Set<string>();
  for (let depth = 0; depth < 8 && currentSessionId; depth += 1) {
    if (seen.has(currentSessionId)) return false;
    seen.add(currentSessionId);
    const row: { metadata_json: string | null; team_parent_session_id: string | null } | undefined =
      sqliteGet<{
        metadata_json: string | null;
        team_parent_session_id: string | null;
      }>(
        `SELECT metadata_json, team_parent_session_id
         FROM sessions
        WHERE id = ? AND user_id = ?
        LIMIT 1`,
        [currentSessionId, input.userId],
      );
    if (!row) return false;
    const metadata = parseSessionMetadataJson(
      sanitizeSessionMetadataJson(row.metadata_json ?? '{}'),
    );
    const sshConnectionId = extractSessionSshConnectionId(metadata);
    if (sshConnectionId) {
      const ancestorWorkspace = extractSessionWorkingDirectory(metadata);
      if (
        ancestorWorkspace &&
        normalizeWorkspaceComparisonPath(ancestorWorkspace) ===
          normalizeWorkspaceComparisonPath(input.workingDirectory)
      ) {
        return true;
      }
    }
    if (
      Object.prototype.hasOwnProperty.call(metadata, 'sshConnectionId') &&
      metadata['sshConnectionId'] === null
    ) {
      return false;
    }
    const metadataParent =
      typeof metadata['parentSessionId'] === 'string' ? metadata['parentSessionId'].trim() : '';
    const nextSessionId: string =
      (row.team_parent_session_id && row.team_parent_session_id.trim()) || metadataParent;
    if (!nextSessionId || nextSessionId === currentSessionId) return false;
    currentSessionId = nextSessionId;
  }
  return false;
}

function resolveSessionWorkspaceResolutionRecursive(input: {
  metadataJson: string;
  seenSessionIds: Set<string>;
  sessionId: string;
  userId: string;
}): SessionWorkspaceResolution | null {
  const parsedMetadata = parseSessionMetadataJson(input.metadataJson);

  const directWorkspacePath = extractSessionWorkingDirectory(parsedMetadata);
  if (directWorkspacePath) {
    // `remote` 优先取会话自身绑定；旧数据子会话可能只继承了 workingDirectory，
    // 此时沿父链找同工作目录的 SSH 绑定（显式 `sshConnectionId: null` 表示已切回本地）。
    const hasOwnSshKey = Object.prototype.hasOwnProperty.call(parsedMetadata, 'sshConnectionId');
    const ownSshConnectionId = extractSessionSshConnectionId(parsedMetadata);
    const remote =
      ownSshConnectionId !== null ||
      (!hasOwnSshKey &&
        hasAncestorSshBindingForWorkspace({
          sessionId: input.sessionId,
          userId: input.userId,
          workingDirectory: directWorkspacePath,
        }));
    return {
      path: directWorkspacePath,
      remote,
    };
  }

  // 优先从 DB 列 team_parent_session_id 获取父 session（team session 创建时
  // 父子关系写入 DB 列而非 metadata JSON）。回退到 metadata 中的 parentSessionId
  // 字段（chat session 或旧数据可能使用此字段）。
  const sessionRow = sqliteGet<SessionWorkspaceRow>(
    'SELECT metadata_json, team_parent_session_id FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
    [input.sessionId, input.userId],
  );
  const dbParentSessionId = sessionRow?.team_parent_session_id ?? null;
  const metadataParentSessionId = parsedMetadata['parentSessionId'];
  const parentSessionId =
    typeof dbParentSessionId === 'string' && dbParentSessionId.length > 0
      ? dbParentSessionId
      : typeof metadataParentSessionId === 'string' && metadataParentSessionId.length > 0
        ? metadataParentSessionId
        : null;

  if (!parentSessionId) {
    return null;
  }

  if (input.seenSessionIds.has(parentSessionId)) {
    return null;
  }

  const parentSession = sqliteGet<SessionWorkspaceRow>(
    'SELECT metadata_json, team_parent_session_id FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
    [parentSessionId, input.userId],
  );
  if (!parentSession) {
    return null;
  }

  return resolveSessionWorkspaceResolutionRecursive({
    metadataJson: sanitizeSessionMetadataJson(parentSession.metadata_json),
    seenSessionIds: new Set([...input.seenSessionIds, parentSessionId]),
    sessionId: parentSessionId,
    userId: input.userId,
  });
}
