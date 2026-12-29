import { isPathWithinRoot } from '../workspace-path.js';

interface TeamSessionRouteGroup {
  readonly sessions: ReadonlyArray<{ readonly id: string }>;
  readonly workspacePath?: string | null;
}

export function buildTeamSessionRoute(
  teamWorkspaceId: string,
  sessionId: string,
  options?: { readonly tab?: string | null },
): string {
  const base = `/team/${encodeURIComponent(teamWorkspaceId)}?sessionId=${encodeURIComponent(sessionId)}`;
  const tab = options?.tab?.trim();
  return tab ? `${base}&tab=${encodeURIComponent(tab)}` : base;
}

export function resolveTeamSessionFromRoute(input: {
  readonly defaultSessionId: string;
  readonly groups: readonly TeamSessionRouteGroup[];
  readonly requestedSessionId: string | null;
}): string | null {
  const requestedSessionId = input.requestedSessionId?.trim() ?? '';
  if (requestedSessionId) {
    const requestedSessionExists = input.groups.some((group) =>
      group.sessions.some((session) => session.id === requestedSessionId),
    );
    if (requestedSessionExists) {
      return requestedSessionId;
    }
  }

  if (!input.defaultSessionId) {
    return null;
  }

  return input.groups.some((group) =>
    group.sessions.some((session) => session.id === input.defaultSessionId),
  )
    ? input.defaultSessionId
    : null;
}

/**
 * 找到某个团队会话所在的会话分组路径。
 * 用于 URL 缺少 workspace 路径时反推该会话归属的工作区。
 */
export function resolveTeamSessionWorkspacePath(input: {
  readonly groups: readonly TeamSessionRouteGroup[];
  readonly sessionId: string;
}): string | null {
  const group = input.groups.find((candidate) =>
    candidate.sessions.some((session) => session.id === input.sessionId),
  );
  if (!group) {
    return null;
  }
  const workspacePath = group.workspacePath?.trim();
  return workspacePath ? workspacePath : null;
}

function normalizeWorkspaceRootForComparison(root: string): string {
  const trimmed = root.trim().replace(/\\/g, '/');
  if (trimmed === '/') return '/';
  return trimmed.replace(/\/+$/, '');
}

function matchingWorkspaceRoots(input: {
  readonly workspacePath: string;
  readonly workspaces: readonly {
    readonly id: string;
    readonly defaultWorkingRoot?: string | null;
  }[];
}): ReadonlyArray<{ readonly id: string; readonly root: string }> {
  return input.workspaces.flatMap((candidate) => {
    const root = candidate.defaultWorkingRoot?.trim();
    if (!root) return [];
    return isPathWithinRoot(input.workspacePath, root) ? [{ id: candidate.id, root }] : [];
  });
}

/**
 * 把会话的工作区路径映射到团队工作区 id。
 *
 * 多个工作区根目录可能嵌套（例如工作区 A 指向 `/repo`、工作区 B 指向 `/repo/app`）：
 * 必须按**最长匹配根**判断归属，不能按工作区列表顺序先命中哪个算哪个。
 */
export function resolveTeamWorkspaceIdForWorkspacePath(input: {
  readonly workspacePath: string | null;
  readonly workspaces: readonly {
    readonly id: string;
    readonly defaultWorkingRoot?: string | null;
  }[];
}): string | null {
  const workspacePath = input.workspacePath?.trim();
  if (!workspacePath) {
    return null;
  }

  const matches = matchingWorkspaceRoots({ workspacePath, workspaces: input.workspaces });
  if (matches.length === 0) {
    return null;
  }
  let best = matches[0]!;
  for (const candidate of matches) {
    if (
      normalizeWorkspaceRootForComparison(candidate.root).length >
      normalizeWorkspaceRootForComparison(best.root).length
    ) {
      best = candidate;
    }
  }
  return best.id;
}

/**
 * 判断会话的工作区路径是否属于指定团队工作区。
 *
 * 与 {@link resolveTeamWorkspaceIdForWorkspacePath} 的区别是「归属可能并列」：
 * 两个工作区可以配置同一个根目录；这时任一工作区都应接受该路径下的会话。
 * 嵌套根目录仍以最长匹配为准（`/repo/app` 的会话属于 `/repo/app` 工作区，不属于
 * `/repo` 工作区）。工作区列表尚未加载或目标工作区不存在时保守返回 true，避免把
 * 正在加载中的选中态误清。
 */
export function isTeamSessionWorkspacePathInWorkspace(input: {
  readonly workspacePath: string | null | undefined;
  readonly teamWorkspaceId: string | null | undefined;
  readonly workspaces: readonly {
    readonly id: string;
    readonly defaultWorkingRoot?: string | null;
  }[];
}): boolean {
  const teamWorkspaceId = input.teamWorkspaceId?.trim();
  if (!teamWorkspaceId) {
    return true;
  }
  const activeWorkspace = input.workspaces.find((candidate) => candidate.id === teamWorkspaceId);
  if (!activeWorkspace) {
    return true;
  }
  const workspacePath = input.workspacePath?.trim() ?? '';
  const activeRoot = activeWorkspace.defaultWorkingRoot?.trim() ?? '';
  if (!activeRoot) {
    return workspacePath.length === 0;
  }
  if (!workspacePath) {
    return false;
  }

  const matches = matchingWorkspaceRoots({ workspacePath, workspaces: input.workspaces });
  if (matches.length === 0) {
    return false;
  }
  const deepestLength = Math.max(
    ...matches.map((candidate) => normalizeWorkspaceRootForComparison(candidate.root).length),
  );
  return matches.some(
    (candidate) =>
      candidate.id === teamWorkspaceId &&
      normalizeWorkspaceRootForComparison(candidate.root).length === deepestLength,
  );
}

/**
 * 读取会话 metadata 中持久化的团队工作区 id。
 *
 * 这是精确归属：多个团队工作区可以共用同一个根目录（例如两个入口指向同一仓库），
 * 此时仅凭 `workspacePath` 无法区分，必须优先以这里的 id 为准。
 */
export function readTeamSessionMetadataWorkspaceId(
  metadataJson: string | null | undefined,
): string | null {
  const trimmed = metadataJson?.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const meta = JSON.parse(trimmed) as Record<string, unknown>;
    const id = typeof meta['teamWorkspaceId'] === 'string' ? meta['teamWorkspaceId'].trim() : '';
    return id.length > 0 ? id : null;
  } catch {
    return null;
  }
}

/**
 * 判断团队会话归属哪一个工作区。
 *
 * 1. metadata 带 `teamWorkspaceId` 时以它为准（区分共用根目录的多个工作区）；
 * 2. 没有 metadata 归属时按工作区路径判断，且允许并列根目录（同一路径在多个
 *    工作区的默认根下时都算归属），嵌套根仍按最长匹配。
 */
export function isTeamSessionOwnedByWorkspace(input: {
  readonly metadataJson?: string | null;
  readonly workspacePath?: string | null;
  readonly teamWorkspaceId: string | null | undefined;
  readonly workspaces: readonly {
    readonly id: string;
    readonly defaultWorkingRoot?: string | null;
  }[];
}): boolean {
  const teamWorkspaceId = input.teamWorkspaceId?.trim();
  if (!teamWorkspaceId) {
    return true;
  }
  const metadataWorkspaceId = readTeamSessionMetadataWorkspaceId(input.metadataJson);
  if (metadataWorkspaceId) {
    return metadataWorkspaceId === teamWorkspaceId;
  }
  return isTeamSessionWorkspacePathInWorkspace({
    workspacePath: input.workspacePath,
    teamWorkspaceId,
    workspaces: input.workspaces,
  });
}
