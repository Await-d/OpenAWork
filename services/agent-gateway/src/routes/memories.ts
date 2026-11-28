import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { JwtPayload } from '../infra/auth.js';
import { parseBody, parseQuery } from '../infra/parse-request.js';
import { requireAuth } from '../infra/auth.js';
import {
  createMemorySchema,
  updateMemorySchema,
  memoryListQuerySchema,
  memorySettingsSchema,
  extractMemoriesFromText,
  type MemoryListFilter,
} from '@openAwork/agent-core';
import { startRequestWorkflow } from '../runtime/request-workflow.js';
import {
  getMemoryById,
  getMemoryStats,
  listMemories,
  readMemorySettings,
  writeMemorySettings,
} from '../memory/memory-store.js';
import { applyManualMemoryChange } from '../memory/governance/memory-commit-service.js';
import { upsertExtractedMemories } from '../memory/memory-extraction-store.js';
import { resolveProposalScopeForSession } from '../memory/governance/memory-scope-resolver.js';
import { readLatestChannelProvenance } from '../memory/governance/memory-provenance-store.js';
import { memoriesProposalsRoutes } from './memories-proposals.js';
import { memoriesRulesRoutes } from './memories-rules.js';
import { sqliteGet } from '../infra/db.js';
import { logGatewayWarn } from '../infra/gateway-logger.js';
import { buildMemoryExtractionTextForSession } from '../memory/memory-runtime.js';
import { scanMemoryWriteContent } from '../memory/memory-security-scanner.js';
import { z } from 'zod';

interface SessionSelectionRow {
  id: string;
  metadata_json: string;
}

type MemoriesRouteErrorCode =
  | 'memory_not_found'
  | 'memory_write_blocked'
  | 'memory_extract_session_not_found'
  | 'memory_revision_conflict';

const MEMORIES_ROUTE_ERROR_MESSAGES: Record<MemoriesRouteErrorCode, string> = {
  memory_not_found: '目标记忆不存在。',
  memory_write_blocked: '记忆内容未通过安全校验。',
  memory_extract_session_not_found: '没有可用于抽取记忆的会话。',
  memory_revision_conflict: '记忆已被修改，请刷新后重试。',
};

/** 从请求体 / 查询里读可选 `expectedRevision`（乐观并发）。 */
function readExpectedRevision(body: unknown, query: unknown): number | null {
  const fromBody =
    body && typeof body === 'object' && !Array.isArray(body)
      ? (body as Record<string, unknown>)['expectedRevision']
      : undefined;
  const fromQuery =
    query && typeof query === 'object' && !Array.isArray(query)
      ? (query as Record<string, unknown>)['expectedRevision']
      : undefined;
  const value = fromBody ?? fromQuery;
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) {
    return value;
  }
  if (typeof value === 'string') {
    const parsed = Number(value);
    if (Number.isInteger(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return null;
}

function memoriesRouteErrorPayload(
  code: MemoriesRouteErrorCode,
  extra?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    code,
    error: MEMORIES_ROUTE_ERROR_MESSAGES[code],
    ...(extra ?? {}),
  };
}

function readWorkspaceRootFromSessionMetadata(
  metadataJson: string | null | undefined,
): string | null {
  if (!metadataJson) {
    return null;
  }

  try {
    const parsed = JSON.parse(metadataJson) as Record<string, unknown>;
    return typeof parsed['workingDirectory'] === 'string' ? parsed['workingDirectory'] : null;
  } catch {
    return null;
  }
}

/**
 * 整理报告摘要对外的**白名单**投影。
 *
 * 逐字段挑出来，而不是把 `summary_json` 反序列化结果整体透传：报告类型
 * （`MemoryMaintenanceSummary`）将来加入任何敏感字段都会被动外泄，白名单则要求
 * 新字段必须手工登记才会出现在响应里。
 */
interface MemoryMaintenanceReportView {
  kind: string | null;
  checked: number;
  proposalsCreated: number;
  expiredProposals: number;
  autoApplied: number;
  duplicates: number;
  conflicts: number;
  transient: number;
  notes: string[];
}

interface MemoryMaintenanceReportRow {
  summary_json: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 计数类字段：非数字 / NaN / 负数一律按 0（与前端 `toReportCount` 同口径）。 */
function readReportCount(source: Record<string, unknown>, key: string): number {
  const value = source[key];
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.floor(value);
}

/** `notes` 只保留字符串项；缺失或非数组按空数组返回。 */
function readReportNotes(source: Record<string, unknown>): string[] {
  const value = source['notes'];
  if (!Array.isArray(value)) {
    return [];
  }
  const notes: string[] = [];
  for (const item of value) {
    if (typeof item === 'string') {
      notes.push(item);
    }
  }
  return notes;
}

/** 反序列化结果 → 白名单投影；根不是对象时返回 `null`（按「没有报告」处理）。 */
function projectMaintenanceSummary(parsed: unknown): MemoryMaintenanceReportView | null {
  if (!isPlainRecord(parsed)) {
    return null;
  }
  const rawKind = parsed['kind'];
  return {
    kind: typeof rawKind === 'string' && rawKind.length > 0 ? rawKind : null,
    checked: readReportCount(parsed, 'checked'),
    proposalsCreated: readReportCount(parsed, 'proposalsCreated'),
    expiredProposals: readReportCount(parsed, 'expiredProposals'),
    autoApplied: readReportCount(parsed, 'autoApplied'),
    duplicates: readReportCount(parsed, 'duplicates'),
    conflicts: readReportCount(parsed, 'conflicts'),
    transient: readReportCount(parsed, 'transient'),
    notes: readReportNotes(parsed),
  };
}

/**
 * 读取某用户**最新一行**整理报告并投影。
 *
 * 脏 JSON / 结构异常不能让面板 500：统一收敛成 `null`（=「暂无报告」）并留一条 warn，
 * 与 `listUnnotifiedMemoryMaintenanceReports` 的解析范式保持一致。
 */
function readLatestMaintenanceReport(userId: string): MemoryMaintenanceReportView | null {
  const row = sqliteGet<MemoryMaintenanceReportRow>(
    `SELECT summary_json
       FROM memory_maintenance_reports
      WHERE user_id = ?
      ORDER BY created_at DESC, id DESC
      LIMIT 1`,
    [userId],
  );
  if (!row) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(row.summary_json);
  } catch (error) {
    logGatewayWarn('[memory-reports] 跳过无法解析的 summary_json', {
      userId,
      error: String(error),
    });
    return null;
  }
  return projectMaintenanceSummary(parsed);
}

/**
 * 记忆列表的 WHERE 条件（列表与 COUNT 共用）。
 *
 * **必须与 `memory-store.listMemories` 的过滤条件逐条对应**：`total` 的语义是「同一过滤条件
 * 下的全量条数」，一旦两边走偏，用户就会看到「已显示 50 / 共 12 条」这类自相矛盾的计数。
 * 因此这里只承接 `listMemories` 支持的字段、同样的运算符、同样的追加顺序。
 */
function buildMemoryListWhere(
  userId: string,
  filter: MemoryListFilter,
): { sql: string; params: Array<string | number | null> } {
  const conditions: string[] = ['user_id = ?'];
  const params: Array<string | number | null> = [userId];

  if (filter.type !== undefined) {
    conditions.push('type = ?');
    params.push(filter.type);
  }
  if (filter.source !== undefined) {
    conditions.push('source = ?');
    params.push(filter.source);
  }
  if (filter.enabled !== undefined) {
    conditions.push('enabled = ?');
    params.push(filter.enabled ? 1 : 0);
  }
  if (filter.workspaceRoot !== undefined) {
    if (filter.workspaceRoot === null) {
      conditions.push('workspace_root IS NULL');
    } else {
      conditions.push('workspace_root = ?');
      params.push(filter.workspaceRoot);
    }
  }
  if (filter.teamWorkspaceId !== undefined) {
    if (filter.teamWorkspaceId === null) {
      conditions.push('team_workspace_id IS NULL');
    } else {
      conditions.push('team_workspace_id = ?');
      params.push(filter.teamWorkspaceId);
    }
  }
  if (filter.roleLayer !== undefined) {
    conditions.push('(role_layers_json IS NULL OR role_layers_json LIKE ?)');
    params.push(`%"${filter.roleLayer}"%`);
  }
  if (filter.search !== undefined && filter.search.trim().length > 0) {
    conditions.push('(key LIKE ? OR value LIKE ?)');
    const searchPattern = `%${filter.search.trim()}%`;
    params.push(searchPattern, searchPattern);
  }

  return { sql: conditions.join(' AND '), params };
}

/**
 * 同过滤条件下的全量条数。
 *
 * 只做 COUNT、不取行：分页页脚要的是「共 M 条」，把整表拉回来再 `length` 是把分页的收益
 * 又还回去。
 */
function countMemories(userId: string, filter: MemoryListFilter): number {
  const where = buildMemoryListWhere(userId, filter);
  const row = sqliteGet<{ total: number }>(
    `SELECT COUNT(*) AS total FROM memories WHERE ${where.sql}`,
    where.params,
  );
  return row?.total ?? 0;
}

export async function memoriesRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/memories',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step } = startRequestWorkflow(request, 'memories.list');
      const user = request.user as JwtPayload;

      const parsed = parseQuery(memoryListQuerySchema, request.query);

      const memories = listMemories(user.sub, parsed);
      // `total` 与列表同一 WHERE 条件（见 `buildMemoryListWhere`），供「已显示 N / 共 M 条」
      // 使用；老客户端只读 `memories`，多一个字段不影响它们。
      const total = countMemories(user.sub, parsed);
      step.succeed(undefined, { count: memories.length, total });
      return reply.send({ memories, total });
    },
  );

  app.post(
    '/memories',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step } = startRequestWorkflow(request, 'memories.create');
      const user = request.user as JwtPayload;

      const parsed = parseBody(createMemorySchema, request.body);

      // 260515-team-phase-a · T-07：拒绝包含注入载荷 / Unicode 异常 / 超大记忆
      for (const [field, content] of [
        ['key', parsed.key],
        ['value', parsed.value],
      ] as const) {
        const scan = scanMemoryWriteContent(content);
        if (!scan.ok) {
          step.fail('memory_write_blocked');
          return reply.status(400).send(
            memoriesRouteErrorPayload('memory_write_blocked', {
              field,
              threat: scan.threat,
              reason: scan.reason,
              sample: scan.sample,
            }),
          );
        }
      }

      // 人工显式保存：仍直接生效（不弹二次确认），由提交器落库并记录
      // confirmationKind='manual' + 递增 revision。
      const result = applyManualMemoryChange({
        userId: user.sub,
        actorId: user.sub,
        action: 'create',
        payload: parsed,
      });
      if (!result.ok || !result.memory) {
        step.fail('memory_write_blocked');
        return reply.status(400).send(
          memoriesRouteErrorPayload('memory_write_blocked', {
            detail: result.error,
          }),
        );
      }

      step.succeed(undefined, { memoryId: result.memory.id });
      return reply.status(201).send({ memory: result.memory });
    },
  );

  app.get(
    '/memories/stats',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step } = startRequestWorkflow(request, 'memories.stats');
      const user = request.user as JwtPayload;

      const stats = getMemoryStats(user.sub);
      step.succeed(undefined, { total: stats.total });
      return reply.send({ stats });
    },
  );

  // 最近一次周期整理报告（供设置页「整理报告」展示 `autoApplied` 等计数）。
  // 无报告 / 报告损坏一律 200 + `{ report: null }`：前端的语义是「暂无报告」，
  // 用 404 会让它走进错误分支，把「还没跑过整理」显示成加载失败。
  app.get(
    '/memories/maintenance-reports/latest',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step } = startRequestWorkflow(request, 'memories.maintenance-report.latest');
      const user = request.user as JwtPayload;

      const report = readLatestMaintenanceReport(user.sub);
      step.succeed(undefined, { hasReport: report !== null });
      return reply.send({ report });
    },
  );

  app.get(
    '/memories/:memoryId',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step } = startRequestWorkflow(request, 'memories.get');
      const user = request.user as JwtPayload;
      const { memoryId } = request.params as { memoryId: string };

      const memory = getMemoryById(user.sub, memoryId);
      if (!memory) {
        step.fail('memory_not_found');
        return reply.status(404).send(memoriesRouteErrorPayload('memory_not_found'));
      }

      step.succeed(undefined, { memoryId });
      return reply.send({ memory });
    },
  );

  app.put(
    '/memories/:memoryId',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step } = startRequestWorkflow(request, 'memories.update');
      const user = request.user as JwtPayload;
      const { memoryId } = request.params as { memoryId: string };

      const parsed = parseBody(updateMemorySchema, request.body);

      // 260515-team-phase-a · T-07：用户更新 memory 时同样跑一遍安全扫描
      for (const [field, content] of [
        ['key', parsed.key],
        ['value', parsed.value],
      ] as const) {
        if (typeof content !== 'string') continue;
        const scan = scanMemoryWriteContent(content);
        if (!scan.ok) {
          step.fail('memory_write_blocked');
          return reply.status(400).send(
            memoriesRouteErrorPayload('memory_write_blocked', {
              field,
              threat: scan.threat,
              reason: scan.reason,
              sample: scan.sample,
            }),
          );
        }
      }

      // 人工显式保存：直接生效；支持可选 expectedRevision 乐观并发（不匹配 → 409）。
      const result = applyManualMemoryChange({
        userId: user.sub,
        actorId: user.sub,
        action: 'update',
        memoryId,
        payload: parsed,
        expectedRevision: readExpectedRevision(request.body, request.query),
      });
      if (!result.ok) {
        if (result.error?.includes('不存在')) {
          step.fail('memory_not_found');
          return reply.status(404).send(memoriesRouteErrorPayload('memory_not_found'));
        }
        step.fail('memory_revision_conflict');
        return reply
          .status(409)
          .send(memoriesRouteErrorPayload('memory_revision_conflict', { detail: result.error }));
      }

      step.succeed(undefined, { memoryId });
      return reply.send({ memory: result.memory });
    },
  );

  app.delete(
    '/memories/:memoryId',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step } = startRequestWorkflow(request, 'memories.delete');
      const user = request.user as JwtPayload;
      const { memoryId } = request.params as { memoryId: string };

      // 人工显式删除：直接生效（同 PUT，支持可选 expectedRevision）。
      const result = applyManualMemoryChange({
        userId: user.sub,
        actorId: user.sub,
        action: 'delete',
        memoryId,
        expectedRevision: readExpectedRevision(request.body, request.query),
      });
      if (!result.ok) {
        if (result.error?.includes('不存在')) {
          step.fail('memory_not_found');
          return reply.status(404).send(memoriesRouteErrorPayload('memory_not_found'));
        }
        step.fail('memory_revision_conflict');
        return reply
          .status(409)
          .send(memoriesRouteErrorPayload('memory_revision_conflict', { detail: result.error }));
      }

      step.succeed(undefined, { memoryId });
      return reply.send({ ok: true });
    },
  );

  app.post(
    '/memories/extract',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step } = startRequestWorkflow(request, 'memories.extract');
      const user = request.user as JwtPayload;

      const bodySchema = z.object({
        sessionId: z.string().trim().min(1).max(200).optional(),
        text: z.string().trim().min(1).max(32768).optional(),
      });
      const parsed = parseBody(bodySchema, request.body);

      let extractionText = parsed.text ?? null;
      let extractedFromSessionId: string | null = null;
      let session: SessionSelectionRow | undefined;

      if (!extractionText) {
        session = parsed.sessionId
          ? sqliteGet<SessionSelectionRow>(
              'SELECT id, metadata_json FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
              [parsed.sessionId, user.sub],
            )
          : sqliteGet<SessionSelectionRow>(
              'SELECT id, metadata_json FROM sessions WHERE user_id = ? ORDER BY updated_at DESC LIMIT 1',
              [user.sub],
            );

        if (!session) {
          step.fail('memory_extract_session_not_found');
          return reply
            .status(404)
            .send(memoriesRouteErrorPayload('memory_extract_session_not_found'));
        }

        extractionText = buildMemoryExtractionTextForSession({
          sessionId: session.id,
          userId: user.sub,
        });
        extractedFromSessionId = session.id;
      }

      const candidates = extractMemoriesFromText(extractionText);
      const metadataJson = session?.metadata_json ?? '{}';
      const workspaceRoot = readWorkspaceRootFromSessionMetadata(session?.metadata_json);
      const settings = readMemorySettings(user.sub);
      // 用户显式点了「立即抽取」：forceAsk，且来源标记为 manual_extract。
      const provenance = extractedFromSessionId
        ? (readLatestChannelProvenance(extractedFromSessionId) ?? null)
        : null;
      const scope = resolveProposalScopeForSession({
        userId: user.sub,
        metadataJson,
        provenance,
      });
      const result = upsertExtractedMemories(user.sub, candidates, workspaceRoot, settings, {
        scope,
        origin: 'manual_extract',
        provenance,
        forceAsk: true,
      });
      // 兼容旧字段名：`created` / `updated` 现在表示「已提交待确认的提议数」，
      // 不再代表已写入；新增 `proposed` 明确语义。
      const extractionSummary = {
        blocked: result.blocked,
        candidates: candidates.length,
        created: result.created,
        duplicates: result.duplicates,
        proposed: result.proposed,
        rejected: result.rejected,
        reviewed: result.reviewed,
        suppressed: result.suppressed,
        transient: result.transient,
        updated: result.updated,
      };

      step.succeed(undefined, extractionSummary);
      return reply.send({
        extracted: result.proposed,
        extractedFromSessionId,
        ...extractionSummary,
      });
    },
  );

  app.get(
    '/memories/settings',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step } = startRequestWorkflow(request, 'memories.settings.get');
      const user = request.user as JwtPayload;

      const settings = readMemorySettings(user.sub);
      step.succeed(undefined, { enabled: settings.enabled });
      return reply.send({ settings });
    },
  );

  app.put(
    '/memories/settings',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step } = startRequestWorkflow(request, 'memories.settings.put');
      const user = request.user as JwtPayload;

      const parsed = parseBody(memorySettingsSchema, request.body);

      writeMemorySettings(user.sub, parsed);
      step.succeed(undefined, { enabled: parsed.enabled });
      return reply.send({ settings: parsed });
    },
  );

  // 提议确认路由（唯一正式写入门）。注册顺序在 `:memoryId` 之后不影响——这些
  // 路由带 `/proposals` / `/revisions` 前缀，交由独立插件按自身顺序注册。
  await app.register(memoriesProposalsRoutes);
  // 结构化规则路由：新增/改内容走提议确认，停用/删除直接收窄生效。
  await app.register(memoriesRulesRoutes);
}
