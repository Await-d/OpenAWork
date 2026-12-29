/**
 * 260515-team-phase-b · T-08 内部助手
 *
 * 创建一条带有团队层级语义的 session（绑定 role_layer / team_parent_session_id /
 * handoff_state）。
 *
 * 与现有 `routes/sessions.ts::POST /sessions` 关键区别：
 *   - 现有端点：generic session，不写 role_layer / team_parent_session_id
 *   - 此处端点：team session，必写 role_layer，可写 team_parent_session_id
 *
 * 这个模块同时被两类调用方使用：
 *   1. HTTP 路由 `POST /team/sessions`（路由层做参数校验）
 *   2. Watcher 守护进程（T-04，内部调用，不走 HTTP）
 */

import { randomUUID } from 'node:crypto';
import type { DialogueMode } from '@openAwork/shared';
import { sqliteAll, sqliteGet, sqliteRun, sqliteTransaction } from '../../infra/db.js';
import type { TaskProfile } from '../capability/dispatch-package.js';
import type { HandoffRoleLayer } from '../store/handoff-store.js';

export interface CreateTeamSessionInput {
  userId: string;
  roleLayer: HandoffRoleLayer;
  teamParentSessionId?: string | null;
  metadataJson?: string;
  teamRoleInstance?: {
    rootSessionId: string;
    personaKey?: string | null;
    displayName?: string | null;
    taskProfile?: TaskProfile;
  };
  /** 初始 handoff_state（pending/running/null） */
  handoffState?: 'pending' | 'running' | null;
  /** session 标题，调用方可选 */
  title?: string | null;
}

export interface CreateTeamSessionResult {
  sessionId: string;
}

export interface TeamRoleSessionLookupInput {
  userId: string;
  rootSessionId: string;
  parentSessionId: string | null;
  roleLayer: HandoffRoleLayer;
  personaKey?: string | null;
}

export interface FindOrCreateTeamRoleSessionInput extends CreateTeamSessionInput {
  rootSessionId?: string | null;
  personaKey?: string | null;
  displayName?: string | null;
  taskProfile?: TaskProfile;
  roleLimit?: number;
}

export interface TeamRoleReuseDecision {
  personaKey: string | null;
  displayName: string | null;
  taskProfile: TaskProfile;
  matched: boolean;
}

export const DEFAULT_TEAM_ROLE_LIMIT_PER_LAYER = 8;

export interface TeamRoleInstanceMetadata {
  rootSessionId: string;
  roleLayer: HandoffRoleLayer;
  personaKey: string | null;
  displayName: string | null;
  taskProfile?: TaskProfile;
}

interface BoundTeamRoleSessionInstance {
  metadataJson: string;
  sessionId: string;
}

class TeamRoleSessionBindingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TeamRoleSessionBindingError';
  }
}

const DEFAULT_DIALOGUE_MODE_BY_ROLE_LAYER: Record<HandoffRoleLayer, DialogueMode> = {
  user: 'coding',
  reception: 'clarify',
  pm1: 'coding',
  pm2: 'coding',
  executor: 'coding',
  reviewer: 'coding',
};

function parseMetadataJson(metadataJson: string | undefined): Record<string, unknown> {
  if (metadataJson === undefined) {
    return {};
  }
  try {
    const parsed = JSON.parse(metadataJson) as unknown;
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch (_error) {
    return {};
  }
  return {};
}

function normalizeOptionalMetadataString(value: string | null | undefined): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeTeamRoleInstancePersonaKey(value: string | null | undefined): string {
  return normalizeOptionalMetadataString(value) ?? '';
}

function normalizeTeamRoleParentSessionId(value: string | null | undefined): string {
  return normalizeOptionalMetadataString(value) ?? '';
}

function hasActiveHandoffForSession(input: { sessionId: string; userId: string }): boolean {
  const row = sqliteGet<{ id: string }>(
    `SELECT id
       FROM handoff_records
      WHERE user_id = ?
        AND to_session_id = ?
        AND state NOT IN ('completed', 'failed', 'cancelled')
      LIMIT 1`,
    [input.userId, input.sessionId],
  );
  return row !== undefined;
}

export function withRoleLayerDialogueMetadataDefaults(input: {
  metadataJson?: string;
  roleLayer: HandoffRoleLayer;
}): string {
  const metadata = parseMetadataJson(input.metadataJson);

  if (!Object.prototype.hasOwnProperty.call(metadata, 'defaultProvider')) {
    metadata['defaultProvider'] = null;
  }
  if (!Object.prototype.hasOwnProperty.call(metadata, 'defaultModel')) {
    metadata['defaultModel'] = null;
  }
  // 来源托管会话（渠道 / 定时任务）**没有**对话模式：这里不给它们补角色层默认值。
  // 本函数是**最后一个**会给 `dialogueMode` 赋值的写入方，且它会作用于既有会话
  //（`markSessionAsTeamRoleInstance` 对存量团队会话做 UPDATE）——补上这道守卫后，
  // 「没有任何写入方会给来源会话写 dialogueMode」这条不变量按构造成立，而不只是
  // 靠调用链分析成立。团队会话从不带 `source`，故实际行为不变。
  const isSourceManaged = metadata['source'] === 'channel' || metadata['source'] === 'cron';
  if (!isSourceManaged && !Object.prototype.hasOwnProperty.call(metadata, 'dialogueMode')) {
    metadata['dialogueMode'] = DEFAULT_DIALOGUE_MODE_BY_ROLE_LAYER[input.roleLayer];
  }

  return JSON.stringify(metadata);
}

export function withTeamRoleInstanceMetadata(input: {
  metadataJson?: string;
  roleLayer: HandoffRoleLayer;
  rootSessionId: string;
  personaKey?: string | null;
  displayName?: string | null;
  taskProfile?: TaskProfile;
}): string {
  const metadata = parseMetadataJson(input.metadataJson);
  const roleInstance: TeamRoleInstanceMetadata = {
    rootSessionId: input.rootSessionId,
    roleLayer: input.roleLayer,
    personaKey: normalizeOptionalMetadataString(input.personaKey),
    displayName: normalizeOptionalMetadataString(input.displayName),
    ...(input.taskProfile ? { taskProfile: input.taskProfile } : {}),
  };
  metadata['teamRoleInstance'] = roleInstance;
  return JSON.stringify(metadata);
}

/**
 * 校验 team_parent_session_id：必须存在且属于同一用户。
 * 不存在 / 跨用户 → 返回 false 让上层 400/404。
 */
export function validateTeamParentSession(input: {
  userId: string;
  teamParentSessionId: string;
}): boolean {
  const row = sqliteGet<{ id: string }>(
    `SELECT id FROM sessions WHERE id = ? AND user_id = ? LIMIT 1`,
    [input.teamParentSessionId, input.userId],
  );
  return row !== undefined;
}

export function resolveTeamRootSessionId(input: {
  userId: string;
  sessionId: string;
}): string | null {
  let currentSessionId: string | null = input.sessionId;
  const visited = new Set<string>();

  while (currentSessionId) {
    if (visited.has(currentSessionId)) {
      return currentSessionId;
    }
    visited.add(currentSessionId);
    const row: { id: string; team_parent_session_id: string | null } | undefined = sqliteGet<{
      id: string;
      team_parent_session_id: string | null;
    }>(
      `SELECT id, team_parent_session_id
         FROM sessions
        WHERE id = ? AND user_id = ?
        LIMIT 1`,
      [currentSessionId, input.userId],
    );
    if (!row) {
      return null;
    }
    if (!row.team_parent_session_id) {
      return row.id;
    }
    currentSessionId = row.team_parent_session_id;
  }

  return null;
}

export function findReusableTeamRoleSession(
  input: TeamRoleSessionLookupInput,
): CreateTeamSessionResult | null {
  const metadataExpression = `CASE WHEN json_valid(metadata_json) THEN metadata_json ELSE '{}' END`;
  const parentSessionExpression = `COALESCE(team_parent_session_id, NULLIF(json_extract(${metadataExpression}, '$.parentSessionId'), ''), '')`;
  const normalizedPersonaKey = normalizeOptionalMetadataString(input.personaKey);
  const normalizedParentSessionId = normalizeTeamRoleParentSessionId(input.parentSessionId);
  const params: Array<string> = [
    input.userId,
    input.roleLayer,
    input.rootSessionId,
    input.roleLayer,
    normalizedParentSessionId,
  ];
  const personaPredicate =
    normalizedPersonaKey !== null
      ? `AND json_extract(${metadataExpression}, '$.teamRoleInstance.personaKey') = ?`
      : `AND json_extract(${metadataExpression}, '$.teamRoleInstance.personaKey') IS NULL`;
  if (normalizedPersonaKey !== null) {
    params.push(normalizedPersonaKey);
  }

  const row = sqliteGet<{ id: string }>(
    `SELECT s.id
       FROM sessions s
      WHERE user_id = ?
        AND role_layer = ?
        AND json_extract(${metadataExpression}, '$.teamRoleInstance.rootSessionId') = ?
        AND json_extract(${metadataExpression}, '$.teamRoleInstance.roleLayer') = ?
        AND ${parentSessionExpression} = ?
        ${personaPredicate}
        AND COALESCE(s.substate, '') NOT IN ('failed', 'cancelled')
        AND NOT EXISTS (
          SELECT 1
            FROM handoff_records h
           WHERE h.user_id = s.user_id
             AND h.to_session_id = s.id
             AND h.state NOT IN ('completed', 'failed', 'cancelled')
        )
      ORDER BY created_at ASC, id ASC
      LIMIT 1`,
    params,
  );

  return row ? { sessionId: row.id } : null;
}

/**
 * 找出同一 (user, root, parent, layer, personaKey) 下可复用的空闲角色 session。
 *
 * 同一角色（personaKey）允许并发多个实例：只有当前没有活跃 handoff 的实例
 * 才可复用；全部活跃时返回 null，由调用方新建一个实例（不再覆盖旧绑定）。
 */
function findBoundTeamRoleSessionInstance(
  input: TeamRoleSessionLookupInput,
): BoundTeamRoleSessionInstance | null {
  const row = sqliteGet<{ metadata_json: string; session_id: string }>(
    `SELECT s.metadata_json, i.session_id
       FROM team_role_session_instances i
       JOIN sessions s ON s.id = i.session_id AND s.user_id = i.user_id
      WHERE i.user_id = ?
        AND i.root_session_id = ?
        AND i.parent_session_id = ?
        AND i.role_layer = ?
        AND i.persona_key = ?
        AND COALESCE(s.substate, '') NOT IN ('failed', 'cancelled')
        AND NOT EXISTS (
          SELECT 1
            FROM handoff_records h
           WHERE h.user_id = s.user_id
             AND h.to_session_id = s.id
             AND h.state NOT IN ('completed', 'failed', 'cancelled')
        )
      ORDER BY i.created_at ASC, i.id ASC
      LIMIT 1`,
    [
      input.userId,
      input.rootSessionId,
      normalizeTeamRoleParentSessionId(input.parentSessionId),
      input.roleLayer,
      normalizeTeamRoleInstancePersonaKey(input.personaKey),
    ],
  );

  return row ? { metadataJson: row.metadata_json, sessionId: row.session_id } : null;
}

/**
 * 把一个 session 绑定到 (user, root, parent, layer, personaKey) 角色实例槽。
 *
 * 同一 personaKey 允许多个并发实例：只更新「该 session 自己那一行」的
 * display_name / updated_at；不存在则插入新行（不再按 personaKey 覆盖别人的行）。
 */
function bindTeamRoleSessionInstance(
  input: TeamRoleSessionLookupInput & {
    displayName?: string | null;
    sessionId: string;
  },
): BoundTeamRoleSessionInstance {
  const normalizedDisplayName = normalizeOptionalMetadataString(input.displayName);
  const existing = sqliteGet<{ id: string }>(
    `SELECT id FROM team_role_session_instances WHERE session_id = ? LIMIT 1`,
    [input.sessionId],
  );
  if (existing) {
    sqliteRun(
      `UPDATE team_role_session_instances
          SET display_name = COALESCE(?, display_name),
              updated_at = datetime('now')
        WHERE id = ?`,
      [normalizedDisplayName, existing.id],
    );
  } else {
    sqliteRun(
      `INSERT INTO team_role_session_instances (
         id, user_id, root_session_id, parent_session_id, role_layer, persona_key, session_id, display_name
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        randomUUID(),
        input.userId,
        input.rootSessionId,
        normalizeTeamRoleParentSessionId(input.parentSessionId),
        input.roleLayer,
        normalizeTeamRoleInstancePersonaKey(input.personaKey),
        input.sessionId,
        normalizedDisplayName,
      ],
    );
  }

  const row = sqliteGet<{ metadata_json: string; session_id: string }>(
    `SELECT s.metadata_json, i.session_id
       FROM team_role_session_instances i
       JOIN sessions s ON s.id = i.session_id AND s.user_id = i.user_id
      WHERE i.session_id = ?
      LIMIT 1`,
    [input.sessionId],
  );
  if (!row) {
    throw new TeamRoleSessionBindingError('团队角色 session 绑定失败。');
  }
  return { metadataJson: row.metadata_json, sessionId: row.session_id };
}

function updateReusableTeamRoleSessionState(input: {
  handoffState?: 'pending' | 'running' | null;
  sessionId: string;
  userId: string;
}): void {
  sqliteRun(`UPDATE sessions SET handoff_state = ? WHERE id = ? AND user_id = ?`, [
    input.handoffState ?? 'running',
    input.sessionId,
    input.userId,
  ]);
}

function findLegacyReusableTeamRoleSession(input: TeamRoleSessionLookupInput): {
  sessionId: string;
  metadataJson: string;
} | null {
  const payloadExpression = `CASE WHEN json_valid(h.payload_json) THEN h.payload_json ELSE '{}' END`;
  const sessionMetadataExpression = `CASE WHEN json_valid(s.metadata_json) THEN s.metadata_json ELSE '{}' END`;
  const parentSessionExpression = `COALESCE(s.team_parent_session_id, NULLIF(json_extract(${sessionMetadataExpression}, '$.parentSessionId'), ''), '')`;
  const normalizedPersonaKey = normalizeOptionalMetadataString(input.personaKey);
  const normalizedParentSessionId = normalizeTeamRoleParentSessionId(input.parentSessionId);
  const params: Array<string> = [
    input.rootSessionId,
    input.userId,
    input.userId,
    input.userId,
    input.roleLayer,
    input.roleLayer,
    normalizedParentSessionId,
  ];
  const personaPredicate =
    normalizedPersonaKey !== null
      ? `AND json_extract(${payloadExpression}, '$.assignedMember.personaKey') = ?`
      : `AND json_extract(${payloadExpression}, '$.assignedMember.personaKey') IS NULL`;
  if (normalizedPersonaKey !== null) {
    params.push(normalizedPersonaKey);
  }

  const row = sqliteGet<{ id: string; metadata_json: string }>(
    `WITH RECURSIVE session_tree(id) AS (
       SELECT id
         FROM sessions
        WHERE id = ? AND user_id = ?
       UNION ALL
       SELECT child.id
         FROM sessions child
         JOIN session_tree parent ON child.team_parent_session_id = parent.id
        WHERE +child.user_id = ?
     )
     SELECT s.id, s.metadata_json
       FROM handoff_records h
       JOIN sessions s ON s.id = h.to_session_id AND s.user_id = h.user_id
     WHERE h.user_id = ?
       AND h.to_role_layer = ?
       AND h.to_session_id IS NOT NULL
       AND s.role_layer = ?
       AND ${parentSessionExpression} = ?
       AND COALESCE(s.substate, '') NOT IN ('failed', 'cancelled')
        AND NOT EXISTS (
          SELECT 1
            FROM handoff_records active
           WHERE active.user_id = s.user_id
             AND active.to_session_id = s.id
             AND active.state NOT IN ('completed', 'failed', 'cancelled')
        )
        AND (h.from_session_id IN (SELECT id FROM session_tree)
          OR h.to_session_id IN (SELECT id FROM session_tree))
        ${personaPredicate}
      ORDER BY COALESCE(h.started_at, h.created_at) ASC, h.id ASC
      LIMIT 1`,
    params,
  );

  return row ? { sessionId: row.id, metadataJson: row.metadata_json } : null;
}

function markSessionAsTeamRoleInstance(input: {
  userId: string;
  sessionId: string;
  metadataJson: string;
  rootSessionId: string;
  roleLayer: HandoffRoleLayer;
  personaKey?: string | null;
  displayName?: string | null;
  taskProfile?: TaskProfile;
  handoffState?: 'pending' | 'running' | null;
}): void {
  const roleInstanceMetadataJson = withTeamRoleInstanceMetadata({
    metadataJson: input.metadataJson,
    roleLayer: input.roleLayer,
    rootSessionId: input.rootSessionId,
    personaKey: input.personaKey,
    displayName: input.displayName,
    taskProfile: input.taskProfile,
  });
  const metadataJson = withRoleLayerDialogueMetadataDefaults({
    metadataJson: roleInstanceMetadataJson,
    roleLayer: input.roleLayer,
  });
  sqliteRun(
    `UPDATE sessions
        SET metadata_json = ?,
            handoff_state = ?,
            title = COALESCE(title, ?)
      WHERE id = ? AND user_id = ?`,
    [
      metadataJson,
      input.handoffState ?? 'running',
      normalizeOptionalMetadataString(input.displayName),
      input.sessionId,
      input.userId,
    ],
  );
}

function resolveTeamRoleReuseDecision(input: {
  candidates: Array<{
    personaKey: string | null;
    displayName: string | null;
    taskProfile: TaskProfile;
  }>;
  taskProfile: TaskProfile;
}): TeamRoleReuseDecision {
  const matching = input.candidates
    .filter((candidate) => candidate.taskProfile.kind === input.taskProfile.kind)
    .sort((left, right) => {
      const score = (profile: TaskProfile): number =>
        (profile.kind === input.taskProfile.kind ? 4 : 0) +
        (profile.surface === input.taskProfile.surface ? 2 : 0);
      return score(right.taskProfile) - score(left.taskProfile);
    })[0];
  return matching
    ? { ...matching, matched: true }
    : { personaKey: null, displayName: null, taskProfile: input.taskProfile, matched: false };
}

export function findOrCreateTeamRoleSession(
  input: FindOrCreateTeamRoleSessionInput,
): CreateTeamSessionResult {
  const rootSessionId =
    normalizeOptionalMetadataString(input.rootSessionId) ??
    (input.teamParentSessionId
      ? resolveTeamRootSessionId({
          userId: input.userId,
          sessionId: input.teamParentSessionId,
        })
      : null);

  if (!rootSessionId) {
    return createTeamSession(input);
  }

  return sqliteTransaction(() =>
    findOrCreateTeamRoleSessionInTransaction({
      ...input,
      rootSessionId,
    }),
  );
}

function findOrCreateTeamRoleSessionInTransaction(
  input: FindOrCreateTeamRoleSessionInput & { rootSessionId: string },
): CreateTeamSessionResult {
  let personaKey = input.personaKey;
  let displayName = input.displayName;
  const requestedRoleIdentityKey = normalizeTeamRoleInstancePersonaKey(personaKey);
  const taskProfile = input.taskProfile;
  let forceNewSession = false;
  let matchedHistoricalRole = false;
  const roleLimit = Math.max(1, Math.floor(input.roleLimit ?? DEFAULT_TEAM_ROLE_LIMIT_PER_LAYER));
  if (taskProfile) {
    const rows = sqliteAll<{ persona_key: string; display_name: string | null }>(
      `SELECT persona_key, MAX(display_name) AS display_name
         FROM team_role_session_instances
        WHERE user_id = ? AND root_session_id = ? AND role_layer = ?
        GROUP BY persona_key
        ORDER BY MIN(created_at) ASC, persona_key ASC`,
      [input.userId, input.rootSessionId, input.roleLayer],
    );
    const known = rows.map((row) => row.persona_key);
    if (
      requestedRoleIdentityKey &&
      !known.includes(requestedRoleIdentityKey) &&
      known.length >= roleLimit
    ) {
      const historyRows = sqliteAll<{
        payload_json: string | null;
        metadata_json: string | null;
      }>(
        `SELECT h.payload_json, s.metadata_json
           FROM handoff_records h
           JOIN sessions s ON s.id = h.to_session_id AND s.user_id = h.user_id
          WHERE h.user_id = ? AND h.to_role_layer = ? AND h.state = 'completed'
            AND json_extract(CASE WHEN json_valid(s.metadata_json) THEN s.metadata_json ELSE '{}' END,
              '$.teamRoleInstance.rootSessionId') = ?
            AND s.team_parent_session_id = ?
          ORDER BY COALESCE(h.completed_at, h.updated_at, h.created_at) DESC, h.id DESC`,
        [input.userId, input.roleLayer, input.rootSessionId, input.teamParentSessionId ?? null],
      );
      const candidates = historyRows.flatMap((row) => {
        try {
          const payload = JSON.parse(row.payload_json ?? '{}') as Record<string, unknown>;
          const metadata = JSON.parse(row.metadata_json ?? '{}') as Record<string, unknown>;
          const instance = metadata['teamRoleInstance'] as Record<string, unknown> | undefined;
          const profile =
            (instance?.['taskProfile'] as TaskProfile | undefined) ??
            (payload['taskProfile'] as TaskProfile | undefined);
          if (
            !profile ||
            typeof profile.kind !== 'string' ||
            typeof profile.surface !== 'string' ||
            typeof instance?.['personaKey'] !== 'string'
          )
            return [];
          return [
            {
              personaKey: instance['personaKey'],
              displayName:
                typeof instance['displayName'] === 'string' ? instance['displayName'] : null,
              taskProfile: profile,
            },
          ];
        } catch {
          return [];
        }
      });
      const decision = resolveTeamRoleReuseDecision({ candidates, taskProfile });
      const fallbackRole = rows[0];
      if (decision.matched) {
        personaKey = decision.personaKey;
        displayName = decision.displayName;
        matchedHistoricalRole = true;
      } else {
        personaKey = fallbackRole?.persona_key ?? null;
        displayName = fallbackRole?.display_name ?? input.displayName;
      }
      forceNewSession = true;
    }
  }
  if (forceNewSession) {
    const created = createTeamSession({
      ...input,
      teamRoleInstance: matchedHistoricalRole
        ? {
            rootSessionId: input.rootSessionId,
            personaKey,
            displayName,
            taskProfile,
          }
        : undefined,
      title: input.title ?? displayName ?? null,
    });
    if (matchedHistoricalRole) {
      bindTeamRoleSessionInstance({
        userId: input.userId,
        rootSessionId: input.rootSessionId,
        parentSessionId: input.teamParentSessionId ?? null,
        roleLayer: input.roleLayer,
        personaKey,
        displayName,
        sessionId: created.sessionId,
      });
    }
    return created;
  }
  const lookup: TeamRoleSessionLookupInput = {
    userId: input.userId,
    rootSessionId: input.rootSessionId,
    parentSessionId: input.teamParentSessionId ?? null,
    roleLayer: input.roleLayer,
    personaKey,
  };

  // findBoundTeamRoleSessionInstance 已过滤「无活跃 handoff」的实例，这里再兜底确认一次。
  const bound = findBoundTeamRoleSessionInstance(lookup);
  if (
    bound &&
    !hasActiveHandoffForSession({
      sessionId: bound.sessionId,
      userId: input.userId,
    })
  ) {
    updateReusableTeamRoleSessionState({
      handoffState: input.handoffState,
      sessionId: bound.sessionId,
      userId: input.userId,
    });
    return { sessionId: bound.sessionId };
  }

  const existing = findReusableTeamRoleSession({
    userId: input.userId,
    rootSessionId: input.rootSessionId,
    parentSessionId: input.teamParentSessionId ?? null,
    roleLayer: input.roleLayer,
    personaKey: input.personaKey,
  });
  if (existing) {
    const winner = bindTeamRoleSessionInstance({
      ...lookup,
      displayName: input.displayName,
      sessionId: existing.sessionId,
    });
    updateReusableTeamRoleSessionState({
      handoffState: input.handoffState,
      sessionId: winner.sessionId,
      userId: input.userId,
    });
    return { sessionId: winner.sessionId };
  }

  const legacy = findLegacyReusableTeamRoleSession({
    userId: input.userId,
    rootSessionId: input.rootSessionId,
    parentSessionId: input.teamParentSessionId ?? null,
    roleLayer: input.roleLayer,
    personaKey: input.personaKey,
  });
  if (legacy) {
    markSessionAsTeamRoleInstance({
      userId: input.userId,
      sessionId: legacy.sessionId,
      metadataJson: legacy.metadataJson,
      rootSessionId: input.rootSessionId,
      roleLayer: input.roleLayer,
      personaKey: input.personaKey,
      displayName: input.displayName,
      handoffState: input.handoffState,
    });
    const winner = bindTeamRoleSessionInstance({
      ...lookup,
      displayName: input.displayName,
      sessionId: legacy.sessionId,
    });
    updateReusableTeamRoleSessionState({
      handoffState: input.handoffState,
      sessionId: winner.sessionId,
      userId: input.userId,
    });
    return { sessionId: winner.sessionId };
  }

  const created = createTeamSession({
    ...input,
    teamRoleInstance: {
      rootSessionId: input.rootSessionId,
      personaKey: input.personaKey,
      displayName: input.displayName,
      taskProfile: input.taskProfile,
    },
    title: input.title ?? input.displayName ?? null,
  });
  const winner = bindTeamRoleSessionInstance({
    ...lookup,
    displayName: input.displayName,
    sessionId: created.sessionId,
  });
  return { sessionId: winner.sessionId };
}

export function createTeamSession(input: CreateTeamSessionInput): CreateTeamSessionResult {
  const sessionId = randomUUID();
  const roleInstanceMetadataJson = input.teamRoleInstance
    ? withTeamRoleInstanceMetadata({
        metadataJson: input.metadataJson,
        roleLayer: input.roleLayer,
        rootSessionId: input.teamRoleInstance.rootSessionId,
        personaKey: input.teamRoleInstance.personaKey,
        displayName: input.teamRoleInstance.displayName,
        taskProfile: input.teamRoleInstance.taskProfile,
      })
    : input.metadataJson;
  const metadataJson = withRoleLayerDialogueMetadataDefaults({
    metadataJson: roleInstanceMetadataJson,
    roleLayer: input.roleLayer,
  });

  // L1.8 D18：计算 structural_depth 和 execution_depth
  // structural_depth = parent 的 structural_depth + 1（根 session = 0）
  // execution_depth = parent 的 execution_depth + (roleLayer 是 executor/reviewer ? 1 : 0)
  let structuralDepth = 0;
  let executionDepth = 0;
  if (input.teamParentSessionId) {
    const parent = sqliteGet<{ structural_depth: number; execution_depth: number }>(
      `SELECT structural_depth, execution_depth FROM sessions WHERE id = ? LIMIT 1`,
      [input.teamParentSessionId],
    );
    if (parent) {
      structuralDepth = (parent.structural_depth ?? 0) + 1;
      executionDepth =
        (parent.execution_depth ?? 0) +
        (input.roleLayer === 'executor' || input.roleLayer === 'reviewer' ? 1 : 0);
    }
  }

  sqliteRun(
    `INSERT INTO sessions (
       id, user_id, messages_json, state_status, metadata_json, title,
       team_parent_session_id, role_layer, handoff_state,
       structural_depth, execution_depth
     ) VALUES (?, ?, '[]', 'idle', ?, ?, ?, ?, ?, ?, ?)`,
    [
      sessionId,
      input.userId,
      metadataJson,
      input.title ?? null,
      input.teamParentSessionId ?? null,
      input.roleLayer,
      input.handoffState ?? null,
      structuralDepth,
      executionDepth,
    ],
  );
  return { sessionId };
}
