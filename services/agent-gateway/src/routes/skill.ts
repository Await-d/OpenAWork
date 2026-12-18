/**
 * `oaw` / 外部 agent skill 接口（SKILL）—— 用 CLI 自身凭证（`OPENAWORK_CLI_API_KEY`）
 * 读写网关会话与统一任务池（POOL），不暴露 admin JWT。
 *
 * ```
 * GET  /skill/status
 * GET  /skill/sessions?limit=&cursor=
 * GET  /skill/sessions/:sessionId?limit=&messages=0|1
 * GET  /skill/tasks?limit=&cursor=&kind=&status=
 * POST /skill/sessions/:sessionId/messages   { text, itemId?, confirm: true }
 * POST /skill/sessions/:sessionId/attach     { name, contentBase64, mimeType?, confirm: true }
 * ```
 *
 * 写操作必须显式 `confirm: true`（skill 侧要求用户确认后再传），否则 400
 * `confirmation_required`；归属由 `resolveCliUserId()` 解析，非归属会话一律 404。
 * 任务查询复用 POOL 的 `listTaskPool`（统一 DTO），不另建模型。
 */

import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Message } from '@openAwork/shared';
import { sqliteAll, sqliteGet } from '../infra/db.js';
import { resolveGatewayArtifactsDir } from '../infra/storage-paths.js';
import { getGatewayArtifactManager } from '../infra/artifact-manager.js';
import { parseBody, parseParams, parseQuery } from '../infra/parse-request.js';
import { listSessionMessagesV2 } from '../message/message-v2-adapter.js';
import { resolveCliUserId } from './openai-compat.js';
import {
  decodeSessionListCursor,
  encodeSessionListCursor,
} from '../session/session-list-cursor.js';
import {
  enqueueComposerQueueItem,
  COMPOSER_QUEUE_TEXT_MAX_LENGTH,
} from '../session/composer-queue-store.js';
import { publishComposerQueueDirty } from '../session/composer-queue-events-bus.js';
import { scheduleComposerQueueAutoRun } from '../session/composer-queue-auto-run.js';
import {
  parseSessionMetadataJson,
  readSessionWorkspaceBinding,
} from '../session/session-workspace-metadata.js';
import {
  countTaskPoolSources,
  decodeTaskPoolCursor,
  listTaskPool,
  TASK_POOL_KINDS,
  TASK_POOL_STATUS_BUCKETS,
} from '../task/task-pool.js';

const CLI_TOKEN_ENV = 'OPENAWORK_CLI_API_KEY';
const MAX_ATTACH_BYTES = 24 * 1024 * 1024;

interface SkillSessionRow {
  id: string;
  title: string | null;
  state_status: string | null;
  last_turn_status: string | null;
  metadata_json: string | null;
  created_at: string;
  updated_at: string;
  updated_at_raw: string;
}

const sessionParamsSchema = z.object({
  sessionId: z.string().min(1).max(200),
});

const listQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().min(1).max(512).optional(),
});

const readQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  messages: z.enum(['0', '1']).optional(),
});

const tasksQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().min(1).max(512).optional(),
  kind: z.enum(TASK_POOL_KINDS).optional(),
  status: z.enum(TASK_POOL_STATUS_BUCKETS).optional(),
});

const sendBodySchema = z
  .object({
    confirm: z.boolean().optional(),
    itemId: z.string().trim().min(1).max(200).optional(),
    text: z.string().trim().min(1).max(COMPOSER_QUEUE_TEXT_MAX_LENGTH),
  })
  .strict();

const attachBodySchema = z
  .object({
    confirm: z.boolean().optional(),
    contentBase64: z.string().min(1),
    mimeType: z.string().trim().min(1).max(255).optional(),
    name: z.string().trim().min(1).max(500),
  })
  .strict();

function readCliToken(): string {
  return (globalThis.process?.env?.[CLI_TOKEN_ENV] ?? '').trim();
}

function readRequestToken(request: FastifyRequest): string {
  const authorization = request.headers.authorization;
  if (typeof authorization === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
    if (match?.[1]) return match[1].trim();
  }
  const headerKey = request.headers['x-api-key'];
  return typeof headerKey === 'string' ? headerKey.trim() : '';
}

function tokenMatches(expected: string, actual: string): boolean {
  const left = createHash('sha256').update(expected).digest();
  const right = createHash('sha256').update(actual).digest();
  return timingSafeEqual(left, right);
}

function sendSkillError(
  reply: FastifyReply,
  status: number,
  code: string,
  message: string,
): FastifyReply {
  const name =
    status === 401
      ? 'Unauthorized'
      : status === 404
        ? 'NotFound'
        : status === 409
          ? 'Conflict'
          : status === 400
            ? 'BadRequest'
            : 'InternalError';
  return reply.status(status).send({ name, data: { code, message } });
}

function authorizeSkillRequest(
  request: FastifyRequest,
  reply: FastifyReply,
): { userId: string } | null {
  const expected = readCliToken();
  if (expected.length === 0) {
    sendSkillError(
      reply,
      503,
      'cli_key_absent',
      `CLI 访问未启用：请在网关环境配置 ${CLI_TOKEN_ENV} 并重启。`,
    );
    return null;
  }
  const actual = readRequestToken(request);
  if (actual.length === 0 || !tokenMatches(expected, actual)) {
    sendSkillError(reply, 401, 'unauthorized', 'CLI 凭据缺失或无效。');
    return null;
  }
  const owner = resolveCliUserId();
  if ('error' in owner) {
    sendSkillError(reply, 409, 'cli_user_unresolved', owner.error);
    return null;
  }
  return { userId: owner.userId };
}

function sessionRowToSummary(row: SkillSessionRow) {
  const metadata = parseSessionMetadataJson(row.metadata_json ?? '');
  const workingDirectory =
    typeof metadata['workingDirectory'] === 'string' ? metadata['workingDirectory'] : null;
  const sshConnectionId =
    typeof metadata['sshConnectionId'] === 'string' ? metadata['sshConnectionId'] : null;
  const binding = readSessionWorkspaceBinding(metadata);
  return {
    id: row.id,
    title: row.title,
    stateStatus: row.state_status,
    lastTurnStatus: row.last_turn_status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    hostId: sshConnectionId ? `ssh:${sshConnectionId}` : 'local',
    workingDirectory,
    ...(binding
      ? {
          workspaceKind: binding.kind,
          ...(binding.branch ? { branch: binding.branch } : {}),
        }
      : {}),
  };
}

function loadOwnedSessionRow(sessionId: string, userId: string): SkillSessionRow | null {
  return (
    sqliteGet<SkillSessionRow>(
      `SELECT id, title, state_status, last_turn_status, metadata_json,
              strftime('%Y-%m-%dT%H:%M:%SZ', created_at) AS created_at,
              strftime('%Y-%m-%dT%H:%M:%SZ', updated_at) AS updated_at,
              updated_at AS updated_at_raw
         FROM sessions WHERE id = ? AND user_id = ? LIMIT 1`,
      [sessionId, userId],
    ) ?? null
  );
}

function summarizeMessage(message: Message) {
  const parts = Array.isArray(message.content) ? message.content : [];
  const texts: string[] = [];
  const toolCalls: Array<{ toolCallId: string; toolName: string }> = [];
  let toolErrors = 0;
  for (const part of parts) {
    if (part.type === 'text' && part.text.trim().length > 0) {
      texts.push(part.text);
    } else if (part.type === 'tool_call') {
      toolCalls.push({ toolCallId: part.toolCallId, toolName: part.toolName });
    } else if (part.type === 'tool_result' && part.isError) {
      toolErrors += 1;
    }
  }
  return {
    id: message.id,
    role: message.role,
    createdAt: message.createdAt,
    text: texts.join('\n'),
    ...(message.status ? { status: message.status } : {}),
    ...(message.clientRequestId ? { clientRequestId: message.clientRequestId } : {}),
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
    ...(toolErrors > 0 ? { toolErrors } : {}),
  };
}

export async function registerSkillRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/skill/status',
    { onRequest: [] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const auth = authorizeSkillRequest(request, reply);
      if (!auth) return;
      return reply.send({
        ok: true,
        gateway: {
          version: globalThis.process?.env?.['OPENAWORK_APP_VERSION'] ?? 'dev',
          ownerUserId: auth.userId,
        },
        auth: 'cli_api_key',
        capabilities: ['status', 'sessions', 'tasks', 'read', 'send', 'attach'],
        limits: {
          maxEventsPerBatch: 200,
          maxMessageLength: COMPOSER_QUEUE_TEXT_MAX_LENGTH,
          maxAttachBytes: MAX_ATTACH_BYTES,
        },
      });
    },
  );

  app.get(
    '/skill/sessions',
    { onRequest: [] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const auth = authorizeSkillRequest(request, reply);
      if (!auth) return;
      const query = parseQuery(listQuerySchema, request.query);
      const cursor = query.cursor ? decodeSessionListCursor(query.cursor) : null;
      if (query.cursor && !cursor) {
        return sendSkillError(reply, 400, 'invalid_cursor', '会话列表分页游标无效。');
      }
      const rows = sqliteAll<SkillSessionRow>(
        `SELECT id, title, state_status, last_turn_status, metadata_json,
                strftime('%Y-%m-%dT%H:%M:%SZ', created_at) AS created_at,
                strftime('%Y-%m-%dT%H:%M:%SZ', updated_at) AS updated_at,
                updated_at AS updated_at_raw
           FROM sessions
          WHERE user_id = ?
            ${cursor ? 'AND (updated_at < ? OR (updated_at = ? AND id < ?))' : ''}
          ORDER BY updated_at DESC, id DESC
          LIMIT ?`,
        cursor
          ? [auth.userId, cursor.updatedAt, cursor.updatedAt, cursor.id, query.limit + 1]
          : [auth.userId, query.limit + 1],
      );
      const hasMore = rows.length > query.limit;
      const page = rows.slice(0, query.limit);
      const last = page.at(-1);
      return reply.send({
        ok: true,
        sessions: page.map(sessionRowToSummary),
        nextCursor:
          hasMore && last
            ? encodeSessionListCursor({ id: last.id, updatedAt: last.updated_at_raw })
            : null,
      });
    },
  );

  app.get(
    '/skill/sessions/:sessionId',
    { onRequest: [] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const auth = authorizeSkillRequest(request, reply);
      if (!auth) return;
      const { sessionId } = parseParams(sessionParamsSchema, request.params);
      const query = parseQuery(readQuerySchema, request.query);
      const row = loadOwnedSessionRow(sessionId, auth.userId);
      if (!row) {
        return sendSkillError(reply, 404, 'session_not_found', '目标会话不存在。');
      }
      const includeMessages = (query.messages ?? '1') === '1';
      const messages = includeMessages
        ? listSessionMessagesV2({
            sessionId,
            userId: auth.userId,
            limit: query.limit,
          }).map(summarizeMessage)
        : [];
      return reply.send({
        ok: true,
        session: sessionRowToSummary(row),
        ...(includeMessages ? { messages } : {}),
      });
    },
  );

  app.get(
    '/skill/tasks',
    { onRequest: [] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const auth = authorizeSkillRequest(request, reply);
      if (!auth) return;
      const query = parseQuery(tasksQuerySchema, request.query);
      const cursor = query.cursor ? decodeTaskPoolCursor(query.cursor) : null;
      if (query.cursor && !cursor) {
        return sendSkillError(reply, 400, 'invalid_cursor', '任务池分页游标无效。');
      }
      const result = listTaskPool({
        userId: auth.userId,
        limit: query.limit,
        ...(cursor ? { cursor } : {}),
        ...(query.kind ? { kind: query.kind } : {}),
        ...(query.status ? { status: query.status } : {}),
      });
      return reply.send({
        ok: true,
        counts: countTaskPoolSources(auth.userId),
        items: result.items,
        nextCursor: result.nextCursor,
      });
    },
  );

  app.post(
    '/skill/sessions/:sessionId/messages',
    { onRequest: [] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const auth = authorizeSkillRequest(request, reply);
      if (!auth) return;
      const { sessionId } = parseParams(sessionParamsSchema, request.params);
      const body = parseBody(sendBodySchema, request.body);
      if (body.confirm !== true) {
        return sendSkillError(
          reply,
          400,
          'confirmation_required',
          '写操作需要用户显式确认：请确认后带 confirm: true 重试（CLI: --yes）。',
        );
      }
      const row = loadOwnedSessionRow(sessionId, auth.userId);
      if (!row) {
        return sendSkillError(reply, 404, 'session_not_found', '目标会话不存在。');
      }
      const itemId = body.itemId ?? randomUUID();
      const enqueued = enqueueComposerQueueItem({
        attachmentItems: [],
        enqueuedAt: Date.now(),
        itemId,
        requiresAttachmentRebind: false,
        sessionId,
        text: body.text,
        userId: auth.userId,
      });
      if (enqueued.created) {
        publishComposerQueueDirty({ reason: 'enqueued', sessionId, userId: auth.userId });
      }
      scheduleComposerQueueAutoRun({ sessionId, userId: auth.userId });
      return reply.status(enqueued.created ? 202 : 200).send({
        ok: true,
        accepted: true,
        sessionId,
        itemId,
        created: enqueued.created,
      });
    },
  );

  app.post(
    '/skill/sessions/:sessionId/attach',
    { onRequest: [], bodyLimit: 40 * 1024 * 1024 },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const auth = authorizeSkillRequest(request, reply);
      if (!auth) return;
      const { sessionId } = parseParams(sessionParamsSchema, request.params);
      const body = parseBody(attachBodySchema, request.body);
      if (body.confirm !== true) {
        return sendSkillError(
          reply,
          400,
          'confirmation_required',
          '写操作需要用户显式确认：请确认后带 confirm: true 重试（CLI: --yes）。',
        );
      }
      if (!loadOwnedSessionRow(sessionId, auth.userId)) {
        return sendSkillError(reply, 404, 'session_not_found', '目标会话不存在。');
      }
      const buffer = Buffer.from(body.contentBase64, 'base64');
      if (buffer.byteLength > MAX_ATTACH_BYTES) {
        return sendSkillError(
          reply,
          413,
          'attachment_too_large',
          `附件超过 ${Math.floor(MAX_ATTACH_BYTES / 1024 / 1024)}MiB 上限。`,
        );
      }
      const safeName = basename(body.name);
      if (!safeName || safeName === '.' || safeName === '..') {
        return sendSkillError(reply, 400, 'invalid_name', '附件文件名无效。');
      }
      const artifactId = randomUUID();
      const targetDir = join(resolveGatewayArtifactsDir(), sessionId);
      const targetPath = join(targetDir, `${artifactId}${extname(safeName) || '.bin'}`);
      await mkdir(targetDir, { recursive: true });
      await writeFile(targetPath, buffer);
      if (!loadOwnedSessionRow(sessionId, auth.userId)) {
        await rm(targetPath, { force: true }).catch(() => undefined);
        return sendSkillError(reply, 404, 'session_not_found', '目标会话不存在。');
      }
      const artifact = getGatewayArtifactManager().add({
        sessionId,
        type: 'document',
        name: safeName,
        path: targetPath,
        ...(body.mimeType ? { mimeType: body.mimeType } : {}),
        sizeBytes: buffer.byteLength,
      });
      return reply.status(201).send({
        ok: true,
        sessionId,
        artifact: {
          id: artifact.id,
          name: artifact.name,
          mimeType: artifact.mimeType ?? null,
          sizeBytes: artifact.sizeBytes,
          exists: existsSync(targetPath),
        },
      });
    },
  );
}
