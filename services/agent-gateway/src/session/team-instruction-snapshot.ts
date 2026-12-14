/**
 * Team instruction snapshot — 会话级冻结 `buildTeamInstructionStack` 的输出。
 *
 * 背景：`buildTeamInstructionStack` 的结果进入 `buildTwoPartSystemPrompts` 的 **stable**
 * 段，但它每次请求都实时读：
 *   - 磁盘：`architecture.md` / `.agentdocs/project-memory.md` /
 *     `.agentdocs/lessons-learned.md`；
 *   - DB：`constitution_md` / `users.user_memory_md` /
 *     `memories`（workspace knowledge）/ `SOUL`。
 *
 * 这些内容**在会话内会被自己和用户改动**：编码会话改 `.agentdocs/*`、`memory_manage`
 * 写长期记忆、`autoExtractMemoriesForRequest` 每轮抽记忆、团队运行时更新
 * workspace knowledge。任何一次写入都会让 stable system 段字节变化，
 * 「tools + 全部 system 段 + 全部历史」的 prompt-cache 前缀随之整段失效——表现为
 * 「聊着聊着某一轮 fresh input 突然暴涨」，且没有任何测试会失败。
 *
 * 对齐 `session/workspace-context-snapshot.ts` 的做法：会话第一次渲染时形成基线，
 * 会话内不再重渲染；内容变化从**下一个会话**开始生效。
 *
 * 失效条件（任一变化即重建）：
 *   - 工作区路径（会话迁移 / 重新绑定）；
 *   - `teamWorkspaceId`、`roleLayer`（团队上下文换了层 / 换了团队）；
 *   - **ForceApply cache-breaker tag**——这正是它存在的目的：用户改完
 *     user_memory / constitution / persona 后点 ForceApply，下一轮必须 miss 才能
 *     看到新内容。
 *
 * 开关：`OPENAWORK_DISABLE_TEAM_INSTRUCTION_FREEZE=1` 回退为每请求重建。
 */

import { sqliteGet, sqliteRun } from '../infra/db.js';
import { parseSessionMetadataJson } from './session-workspace-metadata.js';
import { getForceApplyCacheTag } from '../team/team-force-apply-store.js';

export const TEAM_INSTRUCTION_SNAPSHOT_KEY = 'teamInstructionSnapshot';

export interface TeamInstructionSnapshot {
  readonly workspacePath: string | null;
  readonly teamWorkspaceId: string | null;
  readonly roleLayer: string | null;
  /** 冻结时的 ForceApply cache-breaker tag；tag 推进即视为失效。 */
  readonly forceApplyTag: string;
  readonly content: string;
  readonly createdAt: number;
}

/** 冻结开关（默认开启）；显式置 1/true/yes 时回退每请求重建。 */
export function isTeamInstructionFreezeDisabled(): boolean {
  const raw = globalThis.process?.env?.['OPENAWORK_DISABLE_TEAM_INSTRUCTION_FREEZE'];
  if (typeof raw !== 'string') return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes';
}

function readMetadata(sessionId: string, userId: string): Record<string, unknown> | null {
  const row = sqliteGet<{ metadata_json: string }>(
    'SELECT metadata_json FROM sessions WHERE id = ? AND user_id = ?',
    [sessionId, userId],
  );
  if (!row?.metadata_json) return null;
  return parseSessionMetadataJson(row.metadata_json);
}

export function readTeamInstructionSnapshot(
  sessionId: string,
  userId: string,
): TeamInstructionSnapshot | null {
  const metadata = readMetadata(sessionId, userId);
  const value = metadata?.[TEAM_INSTRUCTION_SNAPSHOT_KEY];
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const content = record['content'];
  if (typeof content !== 'string' || content.trim().length === 0) return null;
  return {
    workspacePath: typeof record['workspacePath'] === 'string' ? record['workspacePath'] : null,
    teamWorkspaceId:
      typeof record['teamWorkspaceId'] === 'string' ? record['teamWorkspaceId'] : null,
    roleLayer: typeof record['roleLayer'] === 'string' ? record['roleLayer'] : null,
    forceApplyTag: typeof record['forceApplyTag'] === 'string' ? record['forceApplyTag'] : '',
    content,
    createdAt: typeof record['createdAt'] === 'number' ? record['createdAt'] : 0,
  };
}

function writeTeamInstructionSnapshot(
  sessionId: string,
  userId: string,
  snapshot: TeamInstructionSnapshot,
): void {
  // 重读整行再写，避免覆盖 read / write 之间发生的其它 metadata 变更
  //（`pinnedSkillsSnapshot` / `workspaceCtxSnapshot` 也写同一个 JSON）。
  const metadata = readMetadata(sessionId, userId);
  if (metadata === null) return;
  metadata[TEAM_INSTRUCTION_SNAPSHOT_KEY] = snapshot;
  sqliteRun('UPDATE sessions SET metadata_json = ? WHERE id = ? AND user_id = ?', [
    JSON.stringify(metadata),
    sessionId,
    userId,
  ]);
}

export interface FrozenTeamInstructionResult {
  readonly stableBlock: string;
  /** true = 命中会话快照（本轮没有重读磁盘 / DB）。 */
  readonly cached: boolean;
}

/**
 * 读取冻结的团队指令栈；没有快照或失效条件命中时调用 `build` 生成并落库。
 *
 * `build()` 返回空串时不写快照（保持每次重试），避免把「暂时读不到」固化成基线。
 */
export async function resolveFrozenTeamInstructionStack(input: {
  sessionId: string;
  userId: string;
  workspacePath: string | null;
  teamWorkspaceId: string | null;
  roleLayer: string | null;
  build: () => Promise<string>;
}): Promise<FrozenTeamInstructionResult> {
  if (isTeamInstructionFreezeDisabled()) {
    return { stableBlock: await input.build(), cached: false };
  }

  const forceApplyTag = getForceApplyCacheTag(input.userId);
  const snapshot = readTeamInstructionSnapshot(input.sessionId, input.userId);
  if (
    snapshot &&
    snapshot.workspacePath === input.workspacePath &&
    snapshot.teamWorkspaceId === input.teamWorkspaceId &&
    snapshot.roleLayer === input.roleLayer &&
    snapshot.forceApplyTag === forceApplyTag
  ) {
    return { stableBlock: snapshot.content, cached: true };
  }

  const built = await input.build();
  if (built.trim().length === 0) {
    return { stableBlock: built, cached: false };
  }
  writeTeamInstructionSnapshot(input.sessionId, input.userId, {
    workspacePath: input.workspacePath,
    teamWorkspaceId: input.teamWorkspaceId,
    roleLayer: input.roleLayer,
    forceApplyTag,
    content: built,
    createdAt: Date.now(),
  });
  return { stableBlock: built, cached: false };
}
