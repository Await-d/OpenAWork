/**
 * 260515-team-phase-a · T-04 / T-05 / T-09 路由
 *
 * 集中提供 Phase A 新增的所有 HTTP 端点：
 *   - GET/PUT /team/workspaces/:teamWorkspaceId/constitution
 *   - GET/PUT /team/personas/:roleLayer
 *   - GET     /team/personas               （列出全部 5 层）
 *   - GET/PUT /team/user-memory
 *   - GET     /team/instruction-stack/preview （调试用，预览团队运行时指令栈）
 *   - POST    /team/force-apply
 *   - GET     /team/force-apply/state
 *   - GET     /team/constitution-templates
 *   - GET     /team/soul-defaults
 *
 * 所有写入端点都强制经过 `scanMemoryWriteContent` 安全扫描；命中威胁
 * 模式时返回 400 + 详细 reason，便于前端 toast。
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  memorySourceSchema,
  memoryRoleLayerSchema,
  memoryTypeSchema,
  type MemoryEntry,
  type MemoryRoleLayer,
  type MemoryType,
} from '@openAwork/agent-core';
import type { JwtPayload } from '../infra/auth.js';
import { parseBody, parseQuery } from '../infra/parse-request.js';
import { requireAuth } from '../infra/auth.js';
import { sqliteGet } from '../infra/db.js';
import { startRequestWorkflow } from '../runtime/request-workflow.js';
import {
  scanMemoryWriteContent,
  type MemoryWriteScanResult,
} from '../memory/memory-security-scanner.js';
import {
  listEnabledMemoriesByTypeAndKey,
  listMemoriesForTeamWorkspaceKnowledge,
} from '../memory/memory-store.js';
import { applyManualMemoryChange } from '../memory/governance/memory-commit-service.js';
import { getTeamConstitution, updateTeamConstitution } from '../team/team-constitution-store.js';
import {
  ensureDefaultPersonasForUser,
  getAgentPersona,
  isSoulRoleLayer,
  listAgentPersonas,
  resetAgentPersonaToDefault,
  resolveEffectiveSoul,
  upsertAgentPersona,
  VALID_SOUL_ROLE_LAYERS,
} from '../team/team-personas-store.js';
import { getUserMemory, updateUserMemory } from '../team/team-user-memory-store.js';
import { getForceApplyState, recordForceApply } from '../team/team-force-apply-store.js';
import { buildTeamInstructionStack } from '../team/team-instruction-stack.js';
import {
  buildLayerCapabilitySummaries,
  buildLayerCapabilitySummary,
} from '../team/team-layer-capability-summary.js';
import type { HandoffRoleLayer } from '../handoff/store/handoff-store.js';
import {
  CONSTITUTION_TEMPLATES,
  DEFAULT_SOULS,
  SOUL_ROLE_LAYER_ORDER,
} from '../team-phase-a-content/index.js';
import { parseSessionMetadataJson } from '../session/session-workspace-metadata.js';
import { resolveSessionWorkspaceResolution } from '../session/session-workspace-resolution.js';
import { getTeamWorkspaceForUser } from '../team/team-workspace-store.js';

const constitutionUpdateSchema = z.object({
  body: z.string().max(64 * 1024),
  expectedVersion: z.number().int().min(0),
});

const personaUpdateSchema = z.object({
  soulMd: z.string().max(64 * 1024),
  key: z.string().min(1).max(100).optional().default('default'),
});

const userMemoryUpdateSchema = z.object({
  body: z.string().max(64 * 1024),
});

const booleanQueryParamSchema = z.preprocess((value) => {
  if (typeof value !== 'string') {
    return value;
  }
  const normalized = value.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') {
    return true;
  }
  if (normalized === 'false' || normalized === '0') {
    return false;
  }
  return value;
}, z.boolean().optional());

const WORKSPACE_KNOWLEDGE_LIST_LIMIT_MAX = 1200;

const teamWorkspaceKnowledgeListQuerySchema = z.object({
  type: memoryTypeSchema.optional(),
  roleLayer: memoryRoleLayerSchema.optional(),
  enabled: booleanQueryParamSchema,
  search: z.string().trim().max(200).optional(),
  limit: z
    .preprocess((value) => {
      if (typeof value === 'string') {
        return Number(value);
      }
      return value;
    }, z.number().int().min(1).max(WORKSPACE_KNOWLEDGE_LIST_LIMIT_MAX))
    .optional()
    .default(100),
  offset: z
    .preprocess((value) => {
      if (typeof value === 'string') {
        return Number(value);
      }
      return value;
    }, z.number().int().min(0))
    .optional()
    .default(0),
});

const teamWorkspaceKnowledgeUpsertSchema = z.object({
  type: memoryTypeSchema.default('project_context'),
  key: z.string().trim().min(1).max(200),
  value: z.string().trim().min(1).max(4000),
  source: memorySourceSchema.optional(),
  confidence: z.number().min(0).max(1).optional(),
  priority: z.number().int().min(0).max(100).optional(),
  roleLayers: z.array(memoryRoleLayerSchema).max(5).nullable().optional().default(null),
});

const PERSISTED_KNOWLEDGE_STATUS_LIMIT = WORKSPACE_KNOWLEDGE_LIST_LIMIT_MAX;
const PERSISTED_KNOWLEDGE_STATUS_FETCH_LIMIT = PERSISTED_KNOWLEDGE_STATUS_LIMIT + 1;

const personaQuerySchema = z.object({
  key: z.string().min(1).max(100).optional().default('default'),
});

const instructionStackPreviewQuerySchema = z.object({
  teamWorkspaceId: z.string().min(1).optional(),
  roleLayer: z.string().optional(),
  personaKey: z.string().min(1).optional(),
  /**
   * 可选：指定一个已有 session id，用于复用其 workspace 路径解析逻辑。
   * 不传则回退到 team workspace 的 default_working_root。
   */
  sessionId: z.string().min(1).optional(),
});

interface SessionWorkspaceRow {
  id: string;
  metadata_json: string;
}

interface TeamWorkspaceKnowledgeScopeRow {
  id: string;
  name: string;
  default_working_root: string | null;
}

interface TeamWorkspaceKnowledgeRecord {
  confidence: number;
  createdAt: string;
  enabled: boolean;
  id: string;
  key: string;
  priority: number;
  source: MemoryEntry['source'];
  teamWorkspaceId: string | null;
  roleLayers: MemoryRoleLayer[] | null;
  type: MemoryType;
  updatedAt: string;
  value: string;
  workspaceRoot: string | null;
}

const TEAM_PHASE_A_ERROR_MESSAGES = {
  constitutionVersionConflict: '团队宪法版本已变化，请刷新后重试。',
  knowledgeKeyConflict: '该知识 key 已被其它工作区占用。',
  invalidRoleLayer: '角色层级无效。',
  memoryWriteBlocked: '安全扫描阻止了此次写入。',
  rateLimited: 'ForceApply 触发过于频繁，请稍后重试。',
  workspaceNotFound: '目标工作区不存在。',
} as const;

function failOnSecurity(
  reply: FastifyReply,
  result: MemoryWriteScanResult,
  field: string,
): FastifyReply {
  return reply.status(400).send({
    error: 'memory-write-blocked',
    message: TEAM_PHASE_A_ERROR_MESSAGES.memoryWriteBlocked,
    field,
    threat: result.threat,
    reason: result.reason,
    sample: result.sample,
  });
}

function getTeamWorkspaceKnowledgeScope(
  userId: string,
  teamWorkspaceId: string,
): TeamWorkspaceKnowledgeScopeRow | undefined {
  return sqliteGet<TeamWorkspaceKnowledgeScopeRow>(
    `SELECT id, name, default_working_root
     FROM team_workspaces
     WHERE id = ? AND user_id = ?
     LIMIT 1`,
    [teamWorkspaceId, userId],
  );
}

/**
 * 把同 type + key 的启用记忆按「当前工作区可复用 / 冲突 / 可独立共存」分类。
 *
 * 记忆的唯一键按作用域划分：`(user_id, scope_type, scope_id, type, key)`。
 * 因此其它**团队工作区**的同名记忆是另一个作用域里的独立条目 —— 写入当前工作区只是
 * 新建一条 team 作用域记忆，不会改绑对方，不得判冲突（否则内置模板的固定 key
 * `resource-agent-template:*` 只能在第一个工作区初始化，第二个工作区选同一模板就会在
 * 「工作区已创建」之后报 409）。
 *
 * 真正需要 409 的是「用户级 / 旧版其它根目录」这类不属于任何团队工作区作用域的
 * 同名记忆，绝不能静默改绑到当前团队工作区。当前工作区（或同根目录旧版条目）已有的
 * 同名记忆则复用更新。
 */
function resolveSameKeyMemoryForTeamUpsert(input: {
  userId: string;
  type: MemoryEntry['type'];
  key: string;
  teamWorkspaceId: string;
  workspaceRoot: string | null;
}): { updatable?: MemoryEntry; conflicting?: MemoryEntry } {
  const sameKeyMemories = listEnabledMemoriesByTypeAndKey(input.userId, input.type, input.key);
  const updatable = sameKeyMemories.find(
    (memory) =>
      memory.teamWorkspaceId === input.teamWorkspaceId ||
      (memory.teamWorkspaceId === null &&
        memory.workspaceRoot !== null &&
        input.workspaceRoot !== null &&
        memory.workspaceRoot === input.workspaceRoot),
  );
  if (updatable) {
    return { updatable };
  }
  const conflicting = sameKeyMemories.find(
    (memory) =>
      !(memory.teamWorkspaceId !== null && memory.teamWorkspaceId !== input.teamWorkspaceId),
  );
  return conflicting ? { conflicting } : {};
}

function toTeamWorkspaceKnowledgeRecord(memory: MemoryEntry): TeamWorkspaceKnowledgeRecord {
  return {
    confidence: memory.confidence,
    createdAt: memory.createdAt,
    enabled: memory.enabled,
    id: memory.id,
    key: memory.key,
    priority: memory.priority,
    source: memory.source,
    teamWorkspaceId: memory.teamWorkspaceId,
    roleLayers: memory.roleLayers,
    type: memory.type,
    updatedAt: memory.updatedAt,
    value: memory.value,
    workspaceRoot: memory.workspaceRoot,
  };
}

function sessionMatchesTeamWorkspace(
  metadataJson: string,
  teamWorkspaceId: string | undefined,
): boolean {
  if (!teamWorkspaceId) {
    return true;
  }
  const metadata = parseSessionMetadataJson(metadataJson);
  const sessionTeamWorkspaceId = metadata['teamWorkspaceId'];
  return typeof sessionTeamWorkspaceId !== 'string' || sessionTeamWorkspaceId === teamWorkspaceId;
}

export async function teamPhaseARoutes(app: FastifyInstance): Promise<void> {
  // ─── Constitution ───────────────────────────────────────────────────────

  app.get(
    '/team/workspaces/:teamWorkspaceId/constitution',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step } = startRequestWorkflow(request, 'team.constitution.get');
      const user = request.user as JwtPayload;
      const teamWorkspaceId = (request.params as { teamWorkspaceId: string }).teamWorkspaceId;

      const record = getTeamConstitution({ userId: user.sub, teamWorkspaceId });
      if (!record) {
        step.fail('workspace not found');
        return reply.status(404).send({ error: TEAM_PHASE_A_ERROR_MESSAGES.workspaceNotFound });
      }
      step.succeed(undefined, { teamWorkspaceId, version: record.version });
      return reply.send(record);
    },
  );

  app.put(
    '/team/workspaces/:teamWorkspaceId/constitution',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step, child } = startRequestWorkflow(request, 'team.constitution.update');
      const user = request.user as JwtPayload;
      const teamWorkspaceId = (request.params as { teamWorkspaceId: string }).teamWorkspaceId;

      const parseStep = child('parse-body');
      const body = parseBody(constitutionUpdateSchema, request.body);
      parseStep.succeed();

      const scanStep = child('security-scan');
      const scan = scanMemoryWriteContent(body.body);
      if (!scan.ok) {
        scanStep.fail(scan.reason ?? 'blocked');
        step.fail('security-scan-blocked');
        return failOnSecurity(reply, scan, 'body');
      }
      scanStep.succeed();

      const updateStep = child('update');
      const result = updateTeamConstitution({
        userId: user.sub,
        teamWorkspaceId,
        body: body.body,
        expectedVersion: body.expectedVersion,
      });
      if (!result.ok) {
        updateStep.fail(result.reason);
        step.fail(result.reason);
        if (result.reason === 'not-found') {
          return reply.status(404).send({ error: TEAM_PHASE_A_ERROR_MESSAGES.workspaceNotFound });
        }
        return reply.status(409).send({
          error: 'version-conflict',
          message: TEAM_PHASE_A_ERROR_MESSAGES.constitutionVersionConflict,
          currentVersion: result.currentVersion ?? null,
        });
      }
      updateStep.succeed();
      step.succeed(undefined, {
        teamWorkspaceId,
        version: result.record.version,
      });
      return reply.send(result.record);
    },
  );

  app.get(
    '/team/constitution-templates',
    { onRequest: [requireAuth] },
    async (_request: FastifyRequest, reply: FastifyReply) => {
      return reply.send({ templates: CONSTITUTION_TEMPLATES });
    },
  );

  // ─── Personas (SOUL) ────────────────────────────────────────────────────

  app.get(
    '/team/personas',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step } = startRequestWorkflow(request, 'team.personas.list');
      const user = request.user as JwtPayload;
      // 一次性确保默认 SOUL 已落库（幂等）
      ensureDefaultPersonasForUser(user.sub);

      const allPersonas = SOUL_ROLE_LAYER_ORDER.flatMap((roleLayer) =>
        listAgentPersonas({ userId: user.sub, roleLayer }),
      );
      step.succeed(undefined, { count: allPersonas.length });
      return reply.send({ personas: allPersonas });
    },
  );

  app.get(
    '/team/personas/:roleLayer',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step } = startRequestWorkflow(request, 'team.personas.get');
      const user = request.user as JwtPayload;
      const roleLayer = (request.params as { roleLayer: string }).roleLayer;

      if (!isSoulRoleLayer(roleLayer)) {
        step.fail('invalid role layer');
        return reply.status(400).send({
          code: 'invalid-role-layer',
          error: TEAM_PHASE_A_ERROR_MESSAGES.invalidRoleLayer,
          allowed: Array.from(VALID_SOUL_ROLE_LAYERS),
        });
      }

      const query = parseQuery(personaQuerySchema, request.query);

      const persona = getAgentPersona({
        userId: user.sub,
        roleLayer,
        key: query.key,
      });
      const effective = resolveEffectiveSoul({
        userId: user.sub,
        roleLayer,
        key: query.key,
      });

      step.succeed(undefined, {
        roleLayer,
        hasOverride: persona !== undefined,
      });

      return reply.send({
        roleLayer,
        key: query.key,
        persona: persona ?? null,
        effective: {
          soulMd: effective.soulMd,
          isDefault: effective.isDefault,
        },
      });
    },
  );

  app.put(
    '/team/personas/:roleLayer',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step, child } = startRequestWorkflow(request, 'team.personas.update');
      const user = request.user as JwtPayload;
      const roleLayer = (request.params as { roleLayer: string }).roleLayer;

      if (!isSoulRoleLayer(roleLayer)) {
        step.fail('invalid role layer');
        return reply.status(400).send({
          code: 'invalid-role-layer',
          error: TEAM_PHASE_A_ERROR_MESSAGES.invalidRoleLayer,
          allowed: Array.from(VALID_SOUL_ROLE_LAYERS),
        });
      }

      const parseStep = child('parse-body');
      const body = parseBody(personaUpdateSchema, request.body);
      parseStep.succeed();

      const scanStep = child('security-scan');
      const scan = scanMemoryWriteContent(body.soulMd);
      if (!scan.ok) {
        scanStep.fail(scan.reason ?? 'blocked');
        step.fail('security-scan-blocked');
        return failOnSecurity(reply, scan, 'soulMd');
      }
      scanStep.succeed();

      const persona = upsertAgentPersona({
        userId: user.sub,
        roleLayer,
        key: body.key,
        soulMd: body.soulMd,
      });
      step.succeed(undefined, { roleLayer, key: body.key });
      return reply.send({ persona });
    },
  );

  app.post(
    '/team/personas/:roleLayer/reset',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step } = startRequestWorkflow(request, 'team.personas.reset');
      const user = request.user as JwtPayload;
      const roleLayer = (request.params as { roleLayer: string }).roleLayer;

      if (!isSoulRoleLayer(roleLayer)) {
        step.fail('invalid role layer');
        return reply.status(400).send({
          code: 'invalid-role-layer',
          error: TEAM_PHASE_A_ERROR_MESSAGES.invalidRoleLayer,
          allowed: Array.from(VALID_SOUL_ROLE_LAYERS),
        });
      }

      const query = parseQuery(personaQuerySchema, request.query);
      const persona = resetAgentPersonaToDefault({
        userId: user.sub,
        roleLayer,
        key: query.key,
      });
      const effective = resolveEffectiveSoul({ userId: user.sub, roleLayer, key: query.key });

      step.succeed(undefined, { roleLayer, key: query.key });
      return reply.send({
        roleLayer,
        key: query.key,
        persona: persona ?? null,
        effective: {
          soulMd: effective.soulMd,
          isDefault: effective.isDefault,
        },
      });
    },
  );

  app.get(
    '/team/soul-defaults',
    { onRequest: [requireAuth] },
    async (_request: FastifyRequest, reply: FastifyReply) => {
      return reply.send({ souls: DEFAULT_SOULS });
    },
  );

  // ─── Layer Capabilities（每层工具/产物/指令能力摘要，只读）──────────────

  app.get(
    '/team/layer-capabilities',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step } = startRequestWorkflow(request, 'team.layer-capabilities.list');
      const query = request.query as { layer?: string };

      if (query.layer) {
        const summary = buildLayerCapabilitySummary(query.layer as HandoffRoleLayer);
        if (!summary) {
          step.fail('invalid or unsupported layer');
          return reply.status(404).send({
            code: 'layer-not-supported',
            error: `层级 ${query.layer} 不绑定独立角色能力（仅 reception / pm1 / pm2 / executor / reviewer）。`,
          });
        }
        step.succeed();
        return reply.send({ layers: [summary] });
      }

      const layers = buildLayerCapabilitySummaries();
      step.succeed(undefined, { count: layers.length });
      return reply.send({ layers });
    },
  );

  // ─── User Memory ────────────────────────────────────────────────────────

  app.get(
    '/team/user-memory',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step } = startRequestWorkflow(request, 'team.user-memory.get');
      const user = request.user as JwtPayload;
      const record = getUserMemory(user.sub);
      step.succeed();
      return reply.send({ body: record?.body ?? '' });
    },
  );

  app.put(
    '/team/user-memory',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step, child } = startRequestWorkflow(request, 'team.user-memory.update');
      const user = request.user as JwtPayload;

      const parseStep = child('parse-body');
      const body = parseBody(userMemoryUpdateSchema, request.body);
      parseStep.succeed();

      const scanStep = child('security-scan');
      const scan = scanMemoryWriteContent(body.body);
      if (!scan.ok) {
        scanStep.fail(scan.reason ?? 'blocked');
        step.fail('security-scan-blocked');
        return failOnSecurity(reply, scan, 'body');
      }
      scanStep.succeed();

      const record = updateUserMemory({ userId: user.sub, body: body.body });
      step.succeed();
      return reply.send(record);
    },
  );

  // ─── Workspace Knowledge（查询 / 入库）──────────────────────────────────

  app.get(
    '/team/workspaces/:teamWorkspaceId/knowledge',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step } = startRequestWorkflow(request, 'team.workspace-knowledge.list');
      const user = request.user as JwtPayload;
      const teamWorkspaceId = (request.params as { teamWorkspaceId: string }).teamWorkspaceId;

      const workspace = getTeamWorkspaceKnowledgeScope(user.sub, teamWorkspaceId);
      if (!workspace) {
        step.fail('workspace not found');
        return reply.status(404).send({ error: TEAM_PHASE_A_ERROR_MESSAGES.workspaceNotFound });
      }

      const query = parseQuery(teamWorkspaceKnowledgeListQuerySchema, request.query);
      const knowledge = listMemoriesForTeamWorkspaceKnowledge(user.sub, {
        enabled: query.enabled,
        limit: query.limit,
        offset: query.offset,
        roleLayer: query.roleLayer,
        search: query.search,
        teamWorkspaceId,
        type: query.type,
        workspaceRoot: workspace.default_working_root,
      }).map(toTeamWorkspaceKnowledgeRecord);
      const persistedKnowledgeRows = listMemoriesForTeamWorkspaceKnowledge(user.sub, {
        enabled: query.enabled,
        limit: PERSISTED_KNOWLEDGE_STATUS_FETCH_LIMIT,
        offset: 0,
        teamWorkspaceId,
        type: query.type,
        workspaceRoot: workspace.default_working_root,
      });
      const persistedKnowledgeTruncated =
        persistedKnowledgeRows.length > PERSISTED_KNOWLEDGE_STATUS_LIMIT;
      const persistedKnowledge = persistedKnowledgeRows
        .slice(0, PERSISTED_KNOWLEDGE_STATUS_LIMIT)
        .map(toTeamWorkspaceKnowledgeRecord);

      step.succeed(undefined, {
        count: knowledge.length,
        persistedCount: persistedKnowledge.length,
        persistedKnowledgeTruncated,
        teamWorkspaceId,
      });
      return reply.send({
        knowledge,
        persistedKnowledge,
        persistedKnowledgeTruncated,
        workspace: {
          id: workspace.id,
          name: workspace.name,
          workspaceRoot: workspace.default_working_root,
        },
      });
    },
  );

  app.post(
    '/team/workspaces/:teamWorkspaceId/knowledge',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step, child } = startRequestWorkflow(request, 'team.workspace-knowledge.upsert');
      const user = request.user as JwtPayload;
      const teamWorkspaceId = (request.params as { teamWorkspaceId: string }).teamWorkspaceId;

      const workspace = getTeamWorkspaceKnowledgeScope(user.sub, teamWorkspaceId);
      if (!workspace) {
        step.fail('workspace not found');
        return reply.status(404).send({ error: TEAM_PHASE_A_ERROR_MESSAGES.workspaceNotFound });
      }

      const parseStep = child('parse-body');
      const body = parseBody(teamWorkspaceKnowledgeUpsertSchema, request.body);
      parseStep.succeed();

      const scanStep = child('security-scan');
      for (const [field, value] of [
        ['key', body.key],
        ['value', body.value],
      ] as const) {
        const scan = scanMemoryWriteContent(value);
        if (!scan.ok) {
          scanStep.fail(scan.reason ?? 'blocked');
          step.fail('security-scan-blocked');
          return failOnSecurity(reply, scan, field);
        }
      }
      scanStep.succeed();

      const workspaceRoot = workspace.default_working_root;

      // 人工保存路径：这是 JWT 鉴权后用户在团队界面里显式提交的表单，内容与范围
      // 已在界面完整展示，故**不二次追问**。
      // 作用域感知查找：`findEnabledMemoryByTypeAndKey` 已被固定为 user 作用域，团队
      // 条目在此查不到，必须按「当前团队工作区 或 同工作区根目录旧版条目」定位；
      // 其它团队工作区的同名记忆属于独立作用域，不构成冲突（见函数注释）。
      const sameKey = resolveSameKeyMemoryForTeamUpsert({
        userId: user.sub,
        type: body.type,
        key: body.key,
        teamWorkspaceId,
        workspaceRoot,
      });
      if (sameKey.conflicting) {
        step.fail('knowledge-key-conflict');
        return reply.status(409).send({
          error: 'knowledge-key-conflict',
          message: TEAM_PHASE_A_ERROR_MESSAGES.knowledgeKeyConflict,
        });
      }
      const updatableSameKey = sameKey.updatable;

      // `source` 是本路由的既有契约（团队知识 / 图谱界面按它做来源筛选与「自动/抽取」
      // 语义词检索），本次改造只加确认语义、绝不改来源标签：未显式指定时沿用旧的
      // `auto_extracted`。写入仍走人工提交器——它保留调用方来源（未指定才回落 manual），
      // 并负责安全扫描、写 `memory_revisions` 与推进 `change_seq`，因此这一入口同样具备
      // 审计与回滚能力。
      const scope = { type: 'team' as const, id: teamWorkspaceId };
      if (updatableSameKey) {
        const updated = applyManualMemoryChange({
          userId: user.sub,
          actorId: user.sub,
          action: 'update',
          memoryId: updatableSameKey.id,
          payload: {
            confidence: body.confidence,
            enabled: true,
            priority: body.priority,
            roleLayers: body.roleLayers,
            source: body.source ?? 'auto_extracted',
            teamWorkspaceId,
            value: body.value,
            workspaceRoot,
          },
        });
        if (!updated.ok || !updated.memory) {
          step.fail('manual-commit-failed');
          return reply.status(400).send({
            error: 'memory-write-blocked',
            message: TEAM_PHASE_A_ERROR_MESSAGES.memoryWriteBlocked,
            ...(updated.error !== undefined ? { detail: updated.error } : {}),
          });
        }
        step.succeed(undefined, {
          created: false,
          knowledgeId: updated.memory.id,
          teamWorkspaceId,
        });
        return reply.send({
          created: false,
          knowledge: toTeamWorkspaceKnowledgeRecord(updated.memory),
        });
      }

      const created = applyManualMemoryChange({
        userId: user.sub,
        actorId: user.sub,
        action: 'create',
        payload: {
          confidence: body.confidence,
          key: body.key,
          priority: body.priority,
          roleLayers: body.roleLayers,
          source: body.source ?? 'auto_extracted',
          teamWorkspaceId,
          type: body.type,
          value: body.value,
          workspaceRoot,
          scope,
        },
      });
      if (!created.ok || !created.memory) {
        step.fail('manual-commit-failed');
        return reply.status(400).send({
          error: 'memory-write-blocked',
          message: TEAM_PHASE_A_ERROR_MESSAGES.memoryWriteBlocked,
          ...(created.error !== undefined ? { detail: created.error } : {}),
        });
      }
      step.succeed(undefined, {
        created: true,
        knowledgeId: created.memory.id,
        teamWorkspaceId,
      });
      return reply.status(201).send({
        created: true,
        knowledge: toTeamWorkspaceKnowledgeRecord(created.memory),
      });
    },
  );

  // ─── ForceApply ─────────────────────────────────────────────────────────

  app.get(
    '/team/force-apply/state',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      return reply.send(getForceApplyState(user.sub));
    },
  );

  app.post(
    '/team/force-apply',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step } = startRequestWorkflow(request, 'team.force-apply');
      const user = request.user as JwtPayload;
      const result = recordForceApply(user.sub);
      if (!result.ok) {
        step.fail(result.reason);
        return reply.status(429).send({
          error: 'rate-limited',
          message: TEAM_PHASE_A_ERROR_MESSAGES.rateLimited,
          state: result.state,
          retryHintHours: 24,
        });
      }
      step.succeed(undefined, { usedInWindow: result.state.usedInWindow });
      return reply.send({ ok: true, state: result.state });
    },
  );

  // ─── Instruction Stack Preview (调试用) ─────────────────────────────────

  app.get(
    '/team/instruction-stack/preview',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step } = startRequestWorkflow(request, 'team.instruction-stack.preview');
      const user = request.user as JwtPayload;

      const query = parseQuery(instructionStackPreviewQuerySchema, request.query);

      let workspace: TeamWorkspaceKnowledgeScopeRow | undefined;
      if (query.teamWorkspaceId) {
        workspace = getTeamWorkspaceKnowledgeScope(user.sub, query.teamWorkspaceId);
        if (!workspace) {
          step.fail('workspace not found');
          return reply.status(404).send({ error: TEAM_PHASE_A_ERROR_MESSAGES.workspaceNotFound });
        }
      }

      let workspaceRoot: string | null = null;
      let workspaceRemote = false;
      if (query.sessionId) {
        const sessionRow = sqliteGet<SessionWorkspaceRow>(
          `SELECT id, COALESCE(metadata_json, '{}') as metadata_json
           FROM sessions
           WHERE id = ? AND user_id = ?
           LIMIT 1`,
          [query.sessionId, user.sub],
        );
        if (
          sessionRow &&
          sessionMatchesTeamWorkspace(sessionRow.metadata_json, query.teamWorkspaceId)
        ) {
          const resolution = resolveSessionWorkspaceResolution({
            metadataJson: sessionRow.metadata_json,
            sessionId: sessionRow.id,
            userId: user.sub,
          });
          workspaceRoot = resolution?.path ?? null;
          workspaceRemote = resolution?.remote === true;
        }
      }
      if (!workspaceRoot && workspace) {
        workspaceRoot = workspace.default_working_root;
      }

      const roleLayer = query.roleLayer;
      const validRoleLayer = roleLayer && isSoulRoleLayer(roleLayer) ? roleLayer : null;

      const result = await buildTeamInstructionStack({
        userId: user.sub,
        workspaceRoot,
        workspaceRemote,
        teamWorkspaceId: query.teamWorkspaceId ?? null,
        roleLayer: validRoleLayer,
        personaKey: query.personaKey,
      });

      step.succeed(undefined, {
        estimatedTokens: result.estimatedTokens,
        oversize: result.oversize,
      });
      return reply.send(result);
    },
  );

  // ─── Converge — 代码库与 spec/plan/tasks 一致性评估 ──────────────────────

  app.post(
    '/team/sessions/:sessionId/converge',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step } = startRequestWorkflow(request, 'team.converge');
      const user = request.user as JwtPayload;
      const sessionId = (request.params as { sessionId: string }).sessionId;

      // 从会话元数据中获取 teamWorkspaceId / workspaceRoot；session 必须归属当前用户。
      let sessionRow:
        | {
            team_workspace_id?: string | null;
            metadata_json: string | null;
          }
        | undefined;
      try {
        sessionRow = sqliteGet<{
          team_workspace_id: string | null;
          metadata_json: string | null;
        }>(
          `SELECT team_workspace_id, metadata_json FROM sessions WHERE id = ? AND user_id = ? LIMIT 1`,
          [sessionId, user.sub],
        );
      } catch {
        // 兼容尚未包含 sessions.team_workspace_id 列的库：回退为仅从 metadata 读取。
        sessionRow = sqliteGet<{ metadata_json: string | null }>(
          `SELECT metadata_json FROM sessions WHERE id = ? AND user_id = ? LIMIT 1`,
          [sessionId, user.sub],
        );
      }
      if (!sessionRow) {
        step.fail('session not found');
        return reply.status(404).send({ error: 'Session not found' });
      }

      // 解析工作区路径（远端 SSH 工作区只做只读评估，不把任务追加到本机路径）
      const workspaceResolution = resolveSessionWorkspaceResolution({
        metadataJson: sessionRow.metadata_json ?? '{}',
        sessionId,
        userId: user.sub,
      });
      if (workspaceResolution?.remote) {
        step.fail('ssh remote workspace unsupported');
        return reply.status(400).send({
          error: 'SSH 远端工作区暂不支持 converge 一致性评估：网关不会读取或修改本机同名路径。',
        });
      }
      const workspaceRoot = workspaceResolution?.path ?? null;
      const metadata = parseSessionMetadataJson(sessionRow.metadata_json ?? '{}');
      const metadataTeamWorkspaceId =
        typeof metadata['teamWorkspaceId'] === 'string' && metadata['teamWorkspaceId'].length > 0
          ? metadata['teamWorkspaceId']
          : null;
      const teamWorkspaceId = sessionRow.team_workspace_id ?? metadataTeamWorkspaceId;

      if (!teamWorkspaceId || !workspaceRoot) {
        step.fail('missing team context');
        return reply.status(400).send({
          error: 'Session is not associated with a team workspace or workspace root',
        });
      }

      // 团队工作区必须归属当前用户，避免借用他人会话读取对方工作区。
      if (!getTeamWorkspaceForUser(user.sub, teamWorkspaceId)) {
        step.fail('workspace not found');
        return reply.status(404).send({ error: TEAM_PHASE_A_ERROR_MESSAGES.workspaceNotFound });
      }

      const { executeConverge, recordConvergeResult } = await import('../team/team-converge.js');

      const result = await executeConverge({
        userId: user.sub,
        teamWorkspaceId,
        sessionId,
        workspaceRoot,
      });

      // 手工 converge（ReviewTab「执行评估」按钮）由 HTTP 请求直接触发，没有聊天回合
      // 上下文，因此 clientRequestId 缺省落 NULL（不可归因）：任何回合回退都不会删除
      // 这条评估记录——它是用户手动动作，不是某回合的派生物（ADR 边界明确列出）。
      recordConvergeResult(teamWorkspaceId, sessionId, result);

      step.succeed(undefined, {
        deviations: result.deviations.length,
        hasCritical: result.hasCriticalDeviations,
        durationMs: result.durationMs,
      });

      return reply.send(result);
    },
  );
}
