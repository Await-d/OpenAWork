/**
 * team-init-tool-binding · bind-tools-per-layer 步骤执行体
 *
 * 将用户已启用的 Skill 与 MCP 绑定到所有层，不经 LLM 动态筛选。
 * 最后把绑定同步进
 * sessions.metadata_json.teamDefinition.memberSlots。
 */

import type { TeamInitLayerBinding, TeamRuntimeLayer } from '@openAwork/shared';
import { sqliteAll, sqliteGet, sqliteRun } from '../../infra/db.js';
import { logGatewayWarn } from '../../infra/gateway-logger.js';
import {
  mergeSessionMetadataForUpdate,
  parseSessionMetadataJson,
} from '../../session/session-workspace-metadata.js';
import {
  loadTeamInitSessionContext,
  writeTeamInitState,
  type TeamInitSessionContext,
} from './team-init-store.js';
import { normalizeTaskGoal } from './team-init-step-helpers.js';

/**
 * 按层绑定工具：所有用户已启用的 Skill 与 MCP 默认绑定到支持工具注入的 Team 层，
 * 不经 LLM 动态筛选。该函数要求会话已落库，因为它会同步更新 teamDefinition.memberSlots。
 */
export async function execBindToolsPerLayer(ctx: TeamInitSessionContext): Promise<{
  result: Record<string, unknown>;
  perLayer: Partial<Record<TeamRuntimeLayer, TeamInitLayerBinding>>;
}> {
  let skills: Array<{ id: string; name: string; description: string; tags: string[] }> = [];
  try {
    const installedRows = sqliteAll<{
      skill_id: string;
      manifest_json: string;
      enabled: number;
    }>(
      'SELECT skill_id, manifest_json, enabled FROM installed_skills WHERE user_id = ? ORDER BY skill_id ASC',
      [ctx.userId],
    );
    skills = installedRows
      .filter((row) => row.enabled === 1)
      .map((row) => {
        let manifest: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse(row.manifest_json) as unknown;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            manifest = parsed as Record<string, unknown>;
          }
        } catch {
          // 损坏的 manifest 不应让整个层级绑定失败；仍可按 id 绑定，运行时会给出加载错误。
        }
        const tags = Array.isArray(manifest['capabilities'])
          ? manifest['capabilities'].filter((tag): tag is string => typeof tag === 'string')
          : [];
        return {
          id: row.skill_id,
          name:
            (typeof manifest['displayName'] === 'string' && manifest['displayName']) ||
            (typeof manifest['name'] === 'string' && manifest['name']) ||
            row.skill_id,
          description:
            (typeof manifest['description'] === 'string' && manifest['description']) || '',
          tags,
        };
      });
  } catch (err) {
    logGatewayWarn(
      `[team-init-runner] 读取已安装 skill 失败：${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const skillIds = skills.map((s) => s.id);

  let mcpServerIds: string[] = [];
  try {
    const { loadConfiguredMcpServersForUser } = await import('../../mcp/mcp-runtime.js');
    mcpServerIds = loadConfiguredMcpServersForUser(ctx.userId)
      .filter((server) => server.enabled !== false)
      .map((server) => server.id);
  } catch (err) {
    logGatewayWarn(
      `[team-init-runner] loadConfiguredMcpServersForUser 失败：${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const boundAt = new Date().toISOString();
  const taskGoal = normalizeTaskGoal(ctx.taskGoal);
  const mode =
    ctx.teamInit?.projectKind === 'empty' && taskGoal ? 'goal-driven' : 'project-context';

  // 不再让 LLM 动态挑选或过滤注入能力；所有已启用 Skill / MCP 绑定到每一层。
  const perLayer: Partial<Record<TeamRuntimeLayer, TeamInitLayerBinding>> = {
    executor: {
      skillIds,
      mcpServerIds,
      rationale: '注入所有已启用 Skill 与 MCP。',
      boundAt,
    },
    pm1: {
      skillIds,
      mcpServerIds,
      rationale: '注入所有已启用 Skill 与 MCP。',
      boundAt,
    },
    pm2: {
      skillIds,
      mcpServerIds,
      rationale: '注入所有已启用 Skill 与 MCP。',
      boundAt,
    },
  };
  // 同步进 teamDefinition.memberSlots，让运行时直接消费。
  syncBindingsIntoMemberSlots(ctx, perLayer);

  // 汇总实际绑定的工具数（去重所有层）。
  const allSkillIds = new Set<string>();
  const allMcpIds = new Set<string>();
  for (const binding of Object.values(perLayer)) {
    binding?.skillIds.forEach((id) => allSkillIds.add(id));
    binding?.mcpServerIds.forEach((id) => allMcpIds.add(id));
  }

  return {
    result: {
      mode,
      skillCount: allSkillIds.size,
      mcpCount: allMcpIds.size,
      boundLayers: Object.keys(perLayer),
      usedLlm: false,
      skillIds: Array.from(allSkillIds),
      mcpServerIds: Array.from(allMcpIds),
      ...(taskGoal ? { taskGoalPreview: taskGoal.slice(0, 240) } : {}),
      // 预览用：每层绑定明细（前端展开渲染）。
      perLayer: Object.fromEntries(
        Object.entries(perLayer).map(([layer, binding]) => [
          layer,
          {
            skillIds: binding?.skillIds ?? [],
            mcpServerIds: binding?.mcpServerIds ?? [],
            rationale: binding?.rationale ?? null,
          },
        ]),
      ),
    },
    perLayer,
  };
}

/**
 * 创建后自动绑定入口。绑定结果写入 teamInit，但步骤保持 not_applicable，
 * 从而不出现在用户确认清单，也不会改变其它初始化步骤的 phase 计算。
 */
export async function autoBindToolsPerLayer(
  ctx: TeamInitSessionContext,
): Promise<TeamInitSessionContext['teamInit']> {
  const out = await execBindToolsPerLayer(ctx);
  const latest = loadTeamInitSessionContext(ctx.sessionId, ctx.userId);
  if (!latest?.teamInit) return null;
  const steps = latest.teamInit.steps.map((step) =>
    step.key === 'bind-tools-per-layer'
      ? {
          ...step,
          status: 'not_applicable' as const,
          requiresConfirm: false,
          usesLlm: false,
          error: null,
          result: out.result,
          completedAt: new Date().toISOString(),
        }
      : step,
  );
  const nextState = {
    ...latest.teamInit,
    steps,
    bindings: {
      ...latest.teamInit.bindings,
      perLayer: { ...latest.teamInit.bindings.perLayer, ...out.perLayer },
    },
  };
  return writeTeamInitState(ctx.sessionId, ctx.userId, nextState) ? nextState : null;
}

/** 把 per-layer 绑定回写进 sessions.metadata_json.teamDefinition.memberSlots。 */
function syncBindingsIntoMemberSlots(
  ctx: TeamInitSessionContext,
  perLayer: Partial<Record<TeamRuntimeLayer, TeamInitLayerBinding>>,
): void {
  const row = sqliteGet<{ metadata_json: string | null }>(
    `SELECT metadata_json FROM sessions WHERE id = ? AND user_id = ? LIMIT 1`,
    [ctx.sessionId, ctx.userId],
  );
  if (!row) return;
  const metadata = parseSessionMetadataJson(row.metadata_json ?? '{}');
  const teamDefinition = metadata['teamDefinition'];
  if (!teamDefinition || typeof teamDefinition !== 'object') return;

  const def = teamDefinition as Record<string, unknown>;
  const memberSlots = Array.isArray(def['memberSlots'])
    ? (def['memberSlots'] as Array<Record<string, unknown>>)
    : [];
  if (memberSlots.length === 0) return;

  const nextSlots = memberSlots.map((slot) => {
    const layer = slot['layer'];
    if (typeof layer !== 'string') return slot;
    const binding = perLayer[layer as TeamRuntimeLayer];
    if (!binding) return slot;
    return {
      ...slot,
      skillIds: binding.skillIds,
      mcpServerIds: binding.mcpServerIds,
    };
  });

  const nextMetadata = {
    ...metadata,
    teamDefinition: { ...def, memberSlots: nextSlots },
  };
  const { metadata: merged } = mergeSessionMetadataForUpdate(metadata, {
    teamDefinition: nextMetadata['teamDefinition'],
  });
  sqliteRun(`UPDATE sessions SET metadata_json = ? WHERE id = ? AND user_id = ?`, [
    JSON.stringify(merged),
    ctx.sessionId,
    ctx.userId,
  ]);
}
