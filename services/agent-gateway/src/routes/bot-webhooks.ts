/**
 * Bot 通用 webhook 触发器路由（P3 · 261221-Bot能力加强实施方案）。
 *
 * `POST /webhooks/bot/:botId/:triggerId` 不依赖 JWT，由触发器配置的 secret 独立鉴权
 * （HMAC-SHA256 或 Bearer）。插件封装内替换 JSON 解析器以保留原始报文字节，不影响其它路由。
 */

import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  BOT_WEBHOOK_MAX_PAYLOAD_BYTES,
  BotTriggerDispatchError,
  dispatchBotWebhookTrigger,
  type BotTriggerDispatchErrorCode,
} from '../bot/bot-trigger-dispatch.js';
import { logGatewayError } from '../infra/gateway-logger.js';

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: Buffer;
  }
}

const webhookParamsSchema = z.object({
  botId: z.string().trim().min(1).max(200),
  triggerId: z.string().trim().min(1).max(200),
});

const PUBLIC_ERROR_MESSAGES: Record<BotTriggerDispatchErrorCode, string> = {
  bot_not_found: '目标 Bot 不存在。',
  bot_not_active: 'Bot 未处于启用状态。',
  bot_trigger_not_found: '目标触发器不存在。',
  bot_trigger_disabled: '触发器已禁用。',
  bot_webhook_invalid_signature: 'Webhook 签名校验失败。',
  bot_webhook_payload_too_large: 'Webhook 负载超过大小上限。',
};

function resolveRawBody(request: FastifyRequest): Buffer {
  if (request.rawBody) return request.rawBody;
  const body: unknown = request.body;
  if (Buffer.isBuffer(body)) return body;
  if (typeof body === 'string') return Buffer.from(body, 'utf-8');
  if (body === undefined || body === null) return Buffer.alloc(0);
  try {
    return Buffer.from(JSON.stringify(body), 'utf-8');
  } catch {
    return Buffer.alloc(0);
  }
}

export async function registerBotWebhookRoutes(app: FastifyInstance): Promise<void> {
  // 插件作用域内的错误处理：把解析阶段超限（FST_ERR_CTP_BODY_TOO_LARGE）映射为稳定错误码。
  app.setErrorHandler((error: FastifyError, _request: FastifyRequest, reply: FastifyReply) => {
    if (error.code === 'FST_ERR_CTP_BODY_TOO_LARGE' || error.statusCode === 413) {
      return reply.status(413).send({
        ok: false,
        code: 'bot_webhook_payload_too_large',
        error: PUBLIC_ERROR_MESSAGES.bot_webhook_payload_too_large,
      });
    }
    const statusCode =
      typeof error.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 600
        ? error.statusCode
        : 500;
    if (statusCode >= 500) {
      logGatewayError('[bot-webhook] 请求处理失败', {
        code: error.code,
        error: error.message,
      });
    }
    return reply.status(statusCode).send({
      ok: false,
      code: statusCode === 413 ? 'bot_webhook_payload_too_large' : 'invalid_request',
      error: statusCode >= 500 ? '内部错误。' : '请求无效。',
    });
  });

  // 与 github/router.ts 同款原始报文捕获；插件作用域内替换，不污染全局解析器。
  // bodyLimit 与分发层 64KB 上限一致：解析阶段即拒绝超大报文，避免先读入内存再判定。
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser(
    'application/json',
    { parseAs: 'buffer', bodyLimit: BOT_WEBHOOK_MAX_PAYLOAD_BYTES },
    (request: FastifyRequest, body: Buffer, done) => {
      request.rawBody = body;
      if (body.length === 0) {
        done(null, {});
        return;
      }
      try {
        done(null, JSON.parse(body.toString('utf-8')) as unknown);
      } catch (error) {
        done(error instanceof Error ? error : new Error(String(error)), undefined);
      }
    },
  );
  // text/plain 有 Fastify 内置解析器，需先移除再替换，确保原始字节完整进入签名校验。
  app.removeContentTypeParser('text/plain');
  app.addContentTypeParser(
    'text/plain',
    { parseAs: 'buffer', bodyLimit: BOT_WEBHOOK_MAX_PAYLOAD_BYTES },
    (request: FastifyRequest, body: Buffer, done) => {
      request.rawBody = body;
      done(null, body);
    },
  );
  // 兼容非 JSON 的通用 webhook：保留原始字节，由分发层按文本生成摘要。
  app.addContentTypeParser(
    '*',
    { parseAs: 'buffer', bodyLimit: BOT_WEBHOOK_MAX_PAYLOAD_BYTES },
    (request: FastifyRequest, body: Buffer, done) => {
      request.rawBody = body;
      done(null, body);
    },
  );

  app.post(
    '/webhooks/bot/:botId/:triggerId',
    { bodyLimit: BOT_WEBHOOK_MAX_PAYLOAD_BYTES },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const parsedParams = webhookParamsSchema.safeParse(request.params);
      if (!parsedParams.success) {
        return reply.status(400).send({
          ok: false,
          code: 'invalid_params',
          error: 'Webhook 路径参数无效。',
        });
      }

      const rawBody = resolveRawBody(request);
      const headers: Record<string, string | string[] | undefined> = {};
      for (const [key, value] of Object.entries(request.headers)) {
        headers[key] = value;
      }

      try {
        const result = dispatchBotWebhookTrigger({
          botId: parsedParams.data.botId,
          triggerId: parsedParams.data.triggerId,
          rawBody,
          headers,
        });
        if (result.duplicate) {
          return reply.status(202).send({
            ok: true,
            sessionId: result.sessionId,
            duplicate: true,
          });
        }
        return reply.status(202).send({ ok: true, sessionId: result.sessionId });
      } catch (error) {
        if (error instanceof BotTriggerDispatchError) {
          return reply.status(error.statusCode).send({
            ok: false,
            code: error.code,
            error: PUBLIC_ERROR_MESSAGES[error.code],
          });
        }
        logGatewayError('[bot-webhook] 处理 Webhook 触发失败', {
          botId: parsedParams.data.botId,
          triggerId: parsedParams.data.triggerId,
          error: error instanceof Error ? error.message : String(error),
        });
        return reply.status(500).send({ ok: false, code: 'internal_error', error: '内部错误。' });
      }
    },
  );
}
