/**
 * team-init-tool-binding · bind-tools-per-layer 步骤执行体
 *
 * 先发现可用 skill + 已配置 MCP，再让 AI 结合项目上下文（架构摘要 / 一级结构 /
 * 记忆要点）为各执行/规划层挑选合适的子集并给出理由；AI 不可用 / 解析失败时回落
 * 保守启发式（执行层全量、规划/管控层 MCP）。最后把绑定同步进
 * sessions.metadata_json.teamDefinition.memberSlots。
 */

import type { TeamInitLayerBinding, TeamRuntimeLayer } from '@openAwork/shared';
import { sqliteGet, sqliteRun } from '../../infra/db.js';
import { logGatewayWarn } from '../../infra/gateway-logger.js';
import {
  mergeSessionMetadataForUpdate,
  parseSessionMetadataJson,
} from '../../session/session-workspace-metadata.js';
import { runInitLlmJson } from './team-init-llm.js';
import type { TeamInitSessionContext } from './team-init-store.js';
import { normalizeTaskGoal, priorStepResult } from './team-init-step-helpers.js';

/**
 * 按层绑定工具：先发现可用 skill + 已配置 MCP，再让 AI 结合项目上下文
 * （架构摘要 / 一级结构 / 记忆要点）为各执行/规划层挑选合适的子集并给出理由。
 *
 * AI 不可用 / 解析失败时回落到保守的启发式策略：执行层拿全量工具、规划/管控层
 * 拿 MCP（便于查文档/检索），与改造前行为一致，保证链路一开始就带着工具。
 */
export async function execBindToolsPerLayer(ctx: TeamInitSessionContext): Promise<{
  result: Record<string, unknown>;
  perLayer: Partial<Record<TeamRuntimeLayer, TeamInitLayerBinding>>;
}> {
  let skills: Array<{ id: string; name: string; description: string; tags: string[] }> = [];
  try {
    const { discoverLocalSkills } = await import('../../skill/local-skills.js');
    const discovered = await discoverLocalSkills(new Set());
    skills = discovered.slice(0, 40).map((s) => ({
      id: s.id,
      name: s.displayName || s.name,
      description: s.description,
      tags: s.tags,
    }));
  } catch (err) {
    logGatewayWarn(
      `[team-init-runner] discoverLocalSkills 失败：${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const skillIds = skills.map((s) => s.id);

  let mcps: Array<{ id: string; name: string }> = [];
  try {
    const { loadConfiguredMcpServersForUser } = await import('../../mcp/mcp-runtime.js');
    const servers = loadConfiguredMcpServersForUser(ctx.userId);
    mcps = servers
      .filter((server) => server.enabled !== false)
      .slice(0, 40)
      .map((server) => ({ id: server.id, name: server.name }));
  } catch (err) {
    logGatewayWarn(
      `[team-init-runner] loadConfiguredMcpServersForUser 失败：${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const mcpServerIds = mcps.map((m) => m.id);

  const boundAt = new Date().toISOString();
  const taskGoal = normalizeTaskGoal(ctx.taskGoal);

  if (ctx.teamInit?.projectKind === 'empty' && !taskGoal) {
    return {
      result: {
        mode: 'waiting-for-goal',
        reason: 'empty-workspace-without-goal',
        skillCount: 0,
        mcpCount: 0,
        availableSkillCount: skillIds.length,
        availableMcpCount: mcpServerIds.length,
        boundLayers: [],
        usedLlm: false,
        skillIds: [],
        mcpServerIds: [],
        perLayer: {},
        note: '空项目尚无明确目标，暂不绑定工具能力。',
      },
      perLayer: {},
    };
  }

  // AI 选择：把项目上下文 + 可用工具清单交给模型，按层挑选 skillIds / mcpServerIds。
  const aiPerLayer = await selectToolBindingsWithAi(ctx, { skills, mcps, boundAt });
  const usedLlm = aiPerLayer !== null;
  const mode =
    ctx.teamInit?.projectKind === 'empty' && taskGoal ? 'goal-driven' : 'project-context';

  // 兜底：执行层拿全量工具；规划/管控层拿 MCP（便于查文档/检索）。
  const perLayer: Partial<Record<TeamRuntimeLayer, TeamInitLayerBinding>> = aiPerLayer ?? {
    executor: {
      skillIds,
      mcpServerIds,
      rationale:
        mode === 'goal-driven'
          ? '空项目已收到首个目标，执行层先绑定可用 skill 与 MCP 以支持初始产出。'
          : '执行层负责实际产出，绑定全部可用 skill 与 MCP。',
      boundAt,
    },
    pm1: {
      skillIds: [],
      mcpServerIds,
      rationale: '规划层绑定 MCP 以便检索资料与查文档。',
      boundAt,
    },
    pm2: {
      skillIds: [],
      mcpServerIds,
      rationale: '管控层绑定 MCP 以便核对依赖与上下文。',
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
      usedLlm,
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

/** AI 选择各层工具绑定。无 LLM / 解析失败 / 工具池为空时返回 null（调用方走启发式）。 */
async function selectToolBindingsWithAi(
  ctx: TeamInitSessionContext,
  pool: {
    skills: Array<{ id: string; name: string; description: string; tags: string[] }>;
    mcps: Array<{ id: string; name: string }>;
    boundAt: string;
  },
): Promise<Partial<Record<TeamRuntimeLayer, TeamInitLayerBinding>> | null> {
  // 工具池为空时 AI 无从选择，直接交给启发式（结果一致：空绑定）。
  if (pool.skills.length === 0 && pool.mcps.length === 0) return null;

  const architectureSummary = ctx.teamInit?.bindings.architectureSummary ?? null;
  const memoryDigest = ctx.teamInit?.bindings.projectMemoryDigest ?? null;
  const taskGoal = normalizeTaskGoal(ctx.taskGoal);
  const level1 = priorStepResult(ctx, 'read-project-level1');
  const projectType =
    level1 && typeof level1['projectType'] === 'string' ? level1['projectType'] : '';
  const techStack =
    level1 && Array.isArray(level1['techStack']) ? (level1['techStack'] as string[]) : [];

  const validSkillIds = new Set(pool.skills.map((s) => s.id));
  const validMcpIds = new Set(pool.mcps.map((m) => m.id));

  const contextBlock = [
    projectType ? `项目类型：${projectType}` : '',
    techStack.length > 0 ? `技术栈：${techStack.join(' / ')}` : '',
    architectureSummary ? `项目架构摘要：\n${architectureSummary}` : '',
    memoryDigest ? `项目记忆要点：\n${memoryDigest.slice(0, 1000)}` : '',
    taskGoal ? `用户首个项目目标：\n${taskGoal}` : '',
    level1
      ? `项目一级结构：目录 ${JSON.stringify(level1['directories'] ?? [])}，文件 ${JSON.stringify(
          (level1['files'] as string[] | undefined)?.slice(0, 30) ?? [],
        )}`
      : '',
    `可用 skill（id · 名称 · 标签 · 说明）：\n${
      pool.skills
        .map((s) => `- ${s.id} · ${s.name} · [${s.tags.slice(0, 6).join(', ')}] · ${s.description}`)
        .join('\n') || '（无）'
    }`,
    `可用 MCP（id · 名称）：\n${
      pool.mcps.map((m) => `- ${m.id} · ${m.name}`).join('\n') || '（无）'
    }`,
  ]
    .filter(Boolean)
    .join('\n\n');

  const prompt = [
    '你是一名团队工具配置专家。一个多角色协作团队分为三层：',
    '- executor（执行层）：实际产出代码 / 文档，需要最贴合项目技术栈的 skill 与 MCP；',
    '- pm1（规划层）：拆解需求、检索资料，通常只需 MCP；',
    '- pm2（管控层）：核对依赖与上下文，通常只需 MCP。',
    '请根据下面的项目上下文与可用工具池，为每一层挑选最合适的工具子集——',
    taskGoal
      ? '当前为空项目或早期项目时，优先根据用户首个目标挑选能帮助启动工作的工具；已有项目则优先结合技术栈 / 架构。'
      : '优先选与项目技术栈 / 架构高度相关的工具，宁缺毋滥，不要把不相关的 skill 也塞给执行层。',
    '只能从给定的 id 中选择，不要编造 id。无合适项时给空数组。',
    'rationale 要结合项目特征说明为什么选这些工具。',
    '严格只输出如下 JSON（不要代码块标记以外的任何文字）：',
    '{"executor":{"skillIds":[],"mcpServerIds":[],"rationale":"理由"},' +
      '"pm1":{"skillIds":[],"mcpServerIds":[],"rationale":"理由"},' +
      '"pm2":{"skillIds":[],"mcpServerIds":[],"rationale":"理由"}}',
    '',
    contextBlock,
  ].join('\n');

  type LayerPick = { skillIds?: unknown; mcpServerIds?: unknown; rationale?: unknown };
  const parsed = await runInitLlmJson<Record<string, LayerPick>>(ctx.userId, prompt, {
    temperature: 0.2,
    maxOutputTokens: 1536,
  });
  if (!parsed) return null;

  const sanitizeIds = (value: unknown, valid: Set<string>): string[] => {
    if (!Array.isArray(value)) return [];
    return Array.from(
      new Set(value.filter((id): id is string => typeof id === 'string' && valid.has(id))),
    );
  };

  const perLayer: Partial<Record<TeamRuntimeLayer, TeamInitLayerBinding>> = {};
  for (const layer of ['executor', 'pm1', 'pm2'] as const) {
    const pick = parsed[layer];
    if (!pick || typeof pick !== 'object') continue;
    perLayer[layer] = {
      skillIds: sanitizeIds(pick.skillIds, validSkillIds),
      mcpServerIds: sanitizeIds(pick.mcpServerIds, validMcpIds),
      rationale: typeof pick.rationale === 'string' ? pick.rationale : null,
      boundAt: pool.boundAt,
    };
  }

  // 解析出来但一层都没有 → 视为失败，回落启发式。
  return Object.keys(perLayer).length > 0 ? perLayer : null;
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
      ...(binding.skillIds.length > 0 ? { skillIds: binding.skillIds } : {}),
      ...(binding.mcpServerIds.length > 0 ? { mcpServerIds: binding.mcpServerIds } : {}),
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
