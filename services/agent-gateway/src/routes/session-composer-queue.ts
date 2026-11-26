/**
 * 会话待发队列（composer queue）的 REST 入口。
 *
 * ```
 * GET    /sessions/:sessionId/composer-queue          列出待发条目（FIFO）
 * POST   /sessions/:sessionId/composer-queue          入队一条（按 itemId 幂等）
 * DELETE /sessions/:sessionId/composer-queue/:itemId  移出单条
 * DELETE /sessions/:sessionId/composer-queue          清空
 * POST   /sessions/:sessionId/composer-queue/:itemId/claim   独占发送权（多端互斥）
 * DELETE /sessions/:sessionId/composer-queue/:itemId/claim   交还发送权（发送失败）
 * PATCH  /sessions/:sessionId/composer-queue/:itemId/attachments  回填附件跨端引用
 * ```
 *
 * 归属校验与会话子域保持一致：未拥有该会话一律 404 而非 403，避免会话 id 可探测。
 * 入队不触碰 `message_v2`——待发条目在真正发出前对模型不可见，这与
 * `task/task-job-delivery.ts` 的「先落库、消费时再唤醒」是同一套语义。
 *
 * 条目离开队列（移出 / 清空）时会**联动回收附件跨端副本**：上传的副本只为「换端
 * 仍能取回附件」而存在，条目没了就无消费者。回收细节与已知边界见
 * `session/composer-queue-artifact-purge.ts`。
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { JwtPayload } from '../infra/auth.js';
import { requireAuth } from '../infra/auth.js';
import { sqliteGet } from '../infra/db.js';
import { ApiError } from '../infra/error-response.js';
import { parseBody, parseParams } from '../infra/parse-request.js';
import { startRequestWorkflow } from '../runtime/request-workflow.js';
import { purgeComposerQueueAttachments } from '../session/composer-queue-artifact-purge.js';
import {
  scheduleComposerQueueAutoRun,
  syncComposerQueueBlockedNotification,
} from '../session/composer-queue-auto-run.js';
import { getAnyInFlightStreamRequestForSession } from './stream-cancellation.js';
import {
  claimComposerQueueItem,
  claimComposerQueueItems,
  clearComposerQueue,
  COMPOSER_QUEUE_ATTACHMENT_MAX_COUNT,
  COMPOSER_QUEUE_CLAIM_LEASE_MS,
  COMPOSER_QUEUE_TEXT_MAX_LENGTH,
  enqueueComposerQueueItem,
  getComposerQueueItem,
  listComposerQueueItems,
  releaseComposerQueueItem,
  removeComposerQueueItem,
  setComposerQueueItemDeliveryMode,
  updateComposerQueueItemAttachments,
  type ComposerQueueAttachment,
  type ComposerQueueItem,
} from '../session/composer-queue-store.js';

const attachmentItemSchema = z.object({
  // 上传成功后回填的跨端产物 id；未上传 / 上传失败 / 旧客户端写入的条目没有。
  artifactId: z.string().min(1).max(200).optional(),
  id: z.string().min(1).max(200),
  name: z.string().min(1).max(500),
  sizeBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  type: z.enum(['audio', 'file', 'image', 'video']),
});

const enqueueBodySchema = z.object({
  attachmentItems: z
    .array(attachmentItemSchema)
    .max(COMPOSER_QUEUE_ATTACHMENT_MAX_COUNT)
    .default([]),
  // 客户端用 crypto.randomUUID() 生成；留足余量但拒绝明显非法的 id，避免污染主键。
  itemId: z.string().min(1).max(200),
  requiresAttachmentRebind: z.boolean().default(false),
  text: z.string().max(COMPOSER_QUEUE_TEXT_MAX_LENGTH),
});

const sessionParamsSchema = z.object({
  sessionId: z.string().min(1).max(200),
});

const queueItemParamsSchema = z.object({
  itemId: z.string().min(1).max(200),
  sessionId: z.string().min(1).max(200),
});

/**
 * claim / release 的请求体。
 *
 * `clientId` 由客户端生成并持久化在 sessionStorage——**每标签页一个**，这样同机多标签页
 * 也会被当作两个独立端互斥。租约时长可选，缺省走服务端常量。
 */
const claimBodySchema = z.object({
  clientId: z.string().min(1).max(200),
  leaseMs: z
    .number()
    .int()
    .positive()
    .max(5 * 60_000)
    .optional(),
});

const claimManyBodySchema = z.object({
  clientId: z.string().min(1).max(200),
  itemIds: z.array(z.string().min(1).max(200)).min(1).max(32),
  leaseMs: z
    .number()
    .int()
    .positive()
    .max(5 * 60_000)
    .optional(),
});

const releaseBodySchema = z.object({
  clientId: z.string().min(1).max(200),
});

const updateAttachmentsBodySchema = z.object({
  attachmentItems: z.array(attachmentItemSchema).max(COMPOSER_QUEUE_ATTACHMENT_MAX_COUNT),
  // 上传成功即跨端可取回附件，「需重新选择」标记失去依据；不传则保持原值。
  requiresAttachmentRebind: z.boolean().optional(),
});

/**
 * 投递语义的请求体。
 *
 * 只接受两档：`queued`（排队等空闲）与 `steering`（下一步立刻发送）。刻意不做
 * 「打断当前回合」的第三档——那会在用户没预期的情况下丢弃已完成的工作，需要单独的
 * 确认交互，不属于这条路由的语义。
 */
const updateDeliveryBodySchema = z.object({
  deliveryMode: z.enum(['queued', 'steering']),
});

/**
 * 校验会话归属。返回 false 时调用方一律 404。
 *
 * 队列表自身也带 `user_id` 过滤，这里是路由层的第一道闸——与
 * `session-client-error-routes.ts` 完全同构。
 */
function assertSessionOwnership(sessionId: string, userId: string): void {
  const session = sqliteGet<{ id: string }>(
    'SELECT id FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
    [sessionId, userId],
  );
  if (!session) {
    throw ApiError.notFound('目标会话不存在。');
  }
}

function toAttachmentPayload(attachments: ComposerQueueAttachment[]): unknown[] {
  return attachments.map((attachment) => ({ ...attachment }));
}

function toItemPayload(item: ComposerQueueItem): Record<string, unknown> {
  return {
    attachmentItems: toAttachmentPayload(item.attachmentItems),
    /**
     * 投递语义。客户端据此区分「排队等空闲」与「下一步立刻发送」，
     * 旧客户端忽略该字段时行为与改动前一致（一样当排队）。
     */
    deliveryMode: item.deliveryMode,
    enqueuedAt: item.enqueuedAt,
    id: item.id,
    requiresAttachmentRebind: item.requiresAttachmentRebind,
    text: item.text,
  };
}

export async function registerSessionComposerQueueRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/sessions/:sessionId/composer-queue',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId } = parseParams(sessionParamsSchema, request.params);
      const { step } = startRequestWorkflow(request, 'session.composer_queue.list', undefined, {
        sessionId,
      });

      assertSessionOwnership(sessionId, user.sub);
      const items = listComposerQueueItems({ sessionId, userId: user.sub });
      step.succeed(undefined, { count: items.length });
      return reply.send({
        ok: true,
        items: items.map((item) => toItemPayload(item)),
      });
    },
  );

  app.post(
    '/sessions/:sessionId/composer-queue',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId } = parseParams(sessionParamsSchema, request.params);
      const { step } = startRequestWorkflow(request, 'session.composer_queue.enqueue', undefined, {
        sessionId,
      });
      const body = parseBody(enqueueBodySchema, request.body);

      assertSessionOwnership(sessionId, user.sub);
      const result = enqueueComposerQueueItem({
        attachmentItems: body.attachmentItems,
        // 服务端兜底时间戳：客户端时钟不可信，但只在客户端未提供时兜底。
        enqueuedAt: Date.now(),
        itemId: body.itemId,
        requiresAttachmentRebind: body.requiresAttachmentRebind,
        sessionId,
        text: body.text,
        userId: user.sub,
      });
      step.succeed(undefined, { created: result.created });
      return reply.send({
        ok: true,
        created: result.created,
        item: toItemPayload(result.item),
      });
    },
  );

  /**
   * 回填附件跨端引用（客户端上传副本成功后调用）。
   *
   * 入队是乐观的：条目先不带 `artifactId` 落库（保证 Enter 即入队），副本上传完成
   * 后再把 `attachmentItems` 整体补齐。条目此时可能已被消费 / 移出（返回 404），
   * 调用方据此把刚上传的副本当孤儿回收，而不是留下无人引用的磁盘文件。
   */
  app.patch(
    '/sessions/:sessionId/composer-queue/:itemId/attachments',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { itemId, sessionId } = parseParams(queueItemParamsSchema, request.params);
      const { step } = startRequestWorkflow(
        request,
        'session.composer_queue.update_attachments',
        undefined,
        { itemId, sessionId },
      );
      const body = parseBody(updateAttachmentsBodySchema, request.body);

      assertSessionOwnership(sessionId, user.sub);
      const item = updateComposerQueueItemAttachments({
        attachmentItems: body.attachmentItems,
        itemId,
        ...(body.requiresAttachmentRebind === undefined
          ? {}
          : { requiresAttachmentRebind: body.requiresAttachmentRebind }),
        sessionId,
        userId: user.sub,
      });
      if (!item) {
        step.succeed(undefined, { updated: false });
        return reply.status(404).send({ ok: false, error: '目标待发条目不存在。' });
      }
      // 附件回填可能刚好解除了「附件没恢复」这类阻塞：立即重算一次提醒，不让红点
      // 拖到下一个回合收尾才灭。
      syncComposerQueueBlockedNotification({ sessionId, userId: user.sub });
      step.succeed(undefined, { updated: true });
      return reply.send({ ok: true, updated: true, item: toItemPayload(item) });
    },
  );

  /**
   * 设置一条待发消息的投递语义（「立刻发送」/ 改回排队）。
   *
   * `steering` 的行为见 `session/composer-queue-steering.ts`：会话在跑时，下一个
   * 工具调用边界就把这条消息插进对话历史。会话空闲时**没有「下一个边界」可等**，
   * 因此这里直接触发一次消费（`scheduleComposerQueueAutoRun` 会优先挑 steering
   * 条目）——否则条目会一直挂在队列里，等用户下次在这个会话发言才轮到它，
   * 那就不叫「立刻」了。
   *
   * 只改一列、不改 `enqueued_at`：多条 steering 之间仍按用户操作顺序插入。
   */
  app.patch(
    '/sessions/:sessionId/composer-queue/:itemId/delivery',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { itemId, sessionId } = parseParams(queueItemParamsSchema, request.params);
      const { step } = startRequestWorkflow(
        request,
        'session.composer_queue.update_delivery',
        undefined,
        { itemId, sessionId },
      );
      const body = parseBody(updateDeliveryBodySchema, request.body);

      assertSessionOwnership(sessionId, user.sub);
      const item = setComposerQueueItemDeliveryMode({
        deliveryMode: body.deliveryMode,
        itemId,
        sessionId,
        userId: user.sub,
      });
      if (!item) {
        step.succeed(undefined, { updated: false });
        return reply.status(404).send({ ok: false, error: '目标待发条目不存在。' });
      }

      if (item.deliveryMode === 'steering') {
        if (!getAnyInFlightStreamRequestForSession({ sessionId, userId: user.sub })) {
          // fire-and-forget：这里属于 HTTP 响应路径，等一整轮会把这条 PATCH 拖住。
          scheduleComposerQueueAutoRun({ sessionId, userId: user.sub });
        }
      } else {
        // 改回排队 → 原来的「可插」结论作废，重算阻塞提醒（可能是附件类问题）。
        syncComposerQueueBlockedNotification({ sessionId, userId: user.sub });
      }

      step.succeed(undefined, { deliveryMode: item.deliveryMode });
      return reply.send({ ok: true, item: toItemPayload(item) });
    },
  );

  app.delete(
    '/sessions/:sessionId/composer-queue/:itemId',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { itemId, sessionId } = parseParams(queueItemParamsSchema, request.params);
      const { step } = startRequestWorkflow(request, 'session.composer_queue.remove', undefined, {
        itemId,
        sessionId,
      });

      assertSessionOwnership(sessionId, user.sub);
      // 先读条目再删：副本回收需要它的 attachmentItems。两步之间的并发删除
      // （同一会话的另一个端）只会让本次 purge 拿到陈旧的副本列表——remove 幂等，
      // 重复回收无害；真正的孤儿由 PATCH 404 的调用方兜底。
      const existing = getComposerQueueItem({ itemId, sessionId, userId: user.sub });
      const removed = removeComposerQueueItem({ itemId, sessionId, userId: user.sub });
      if (removed && existing) {
        purgeComposerQueueAttachments(existing.attachmentItems);
      }
      // 用户手动移出条目是「消解阻塞」最常见的路径：此刻必须重算提醒，否则红点要等到
      // 下一个回合收尾才灭，而用户可能已经走了。
      if (removed) {
        syncComposerQueueBlockedNotification({ sessionId, userId: user.sub });
      }
      // 条目已不在（可能刚被本会话的另一个标签页消费掉）不算失败：
      // 删除是幂等语义，调用方拿到 ok:true 即可继续。
      step.succeed(undefined, { removed });
      return reply.send({ ok: true, removed });
    },
  );

  app.delete(
    '/sessions/:sessionId/composer-queue',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId } = parseParams(sessionParamsSchema, request.params);
      const { step } = startRequestWorkflow(request, 'session.composer_queue.clear', undefined, {
        sessionId,
      });

      assertSessionOwnership(sessionId, user.sub);
      const existingItems = listComposerQueueItems({ sessionId, userId: user.sub });
      const removedCount = clearComposerQueue({ sessionId, userId: user.sub });
      if (removedCount > 0) {
        purgeComposerQueueAttachments(existingItems.flatMap((item) => item.attachmentItems));
        syncComposerQueueBlockedNotification({ sessionId, userId: user.sub });
      }
      step.succeed(undefined, { removedCount });
      return reply.send({ ok: true, removedCount });
    },
  );

  app.post(
    '/sessions/:sessionId/composer-queue/claim',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId } = parseParams(sessionParamsSchema, request.params);
      const { step } = startRequestWorkflow(
        request,
        'session.composer_queue.claim_many',
        undefined,
        {
          sessionId,
        },
      );
      const body = parseBody(claimManyBodySchema, request.body);
      const itemIds = [...new Set(body.itemIds)];

      assertSessionOwnership(sessionId, user.sub);
      if (getAnyInFlightStreamRequestForSession({ sessionId, userId: user.sub })) {
        const claims = itemIds.map((itemId) => ({
          claimed: false,
          itemId,
          reason: 'session_running' as const,
        }));
        step.succeed(undefined, { count: claims.length, claimedCount: 0 });
        return reply.send({ ok: true, claims });
      }

      const results = claimComposerQueueItems({
        clientId: body.clientId,
        itemIds,
        leaseMs: body.leaseMs ?? COMPOSER_QUEUE_CLAIM_LEASE_MS,
        now: Date.now(),
        sessionId,
        userId: user.sub,
      });
      const claims = results.map((result) =>
        result.claimed ? result : { ...result, reason: 'held_by_other' as const },
      );
      step.succeed(undefined, {
        count: claims.length,
        claimedCount: claims.filter((claim) => claim.claimed).length,
      });
      return reply.send({ ok: true, claims });
    },
  );

  // 发送权独占。`claimed: false` 是正常结果（另一端正在发，或会话仍在跑），不是错误——HTTP 仍回 200，
  // 由调用方决定跳过，不要让客户端把它当失败去重试，那会加剧竞争。
  app.post(
    '/sessions/:sessionId/composer-queue/:itemId/claim',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { itemId, sessionId } = parseParams(queueItemParamsSchema, request.params);
      const { step } = startRequestWorkflow(request, 'session.composer_queue.claim', undefined, {
        itemId,
        sessionId,
      });
      const body = parseBody(claimBodySchema, request.body);

      assertSessionOwnership(sessionId, user.sub);
      // 会话仍在跑(单飞锁被占)时不发放租约,并用 reason 与「另一端正在发这条消息」区分:
      // 后者是条目级的互斥,调用方应跳过;前者是会话级的占用,调用方应保留条目退避重试。
      // 判据与 stream.ts 的 409 SESSION_ALREADY_RUNNING 完全同源(同一张 in-flight 注册表),
      // 让「能不能发」在网关处一次问清,客户端无需再单独探测 /stream/active。
      if (getAnyInFlightStreamRequestForSession({ sessionId, userId: user.sub })) {
        step.succeed(undefined, { claimed: false, reason: 'session_running' });
        return reply.send({ ok: true, claimed: false, reason: 'session_running' });
      }
      const claimed = claimComposerQueueItem({
        clientId: body.clientId,
        itemId,
        leaseMs: body.leaseMs ?? COMPOSER_QUEUE_CLAIM_LEASE_MS,
        now: Date.now(),
        sessionId,
        userId: user.sub,
      });
      step.succeed(undefined, { claimed });
      return reply.send({ ok: true, claimed });
    },
  );

  // 发送失败时交还发送权，否则条目要等租约过期才能被接手。
  app.delete(
    '/sessions/:sessionId/composer-queue/:itemId/claim',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { itemId, sessionId } = parseParams(queueItemParamsSchema, request.params);
      const { step } = startRequestWorkflow(request, 'session.composer_queue.release', undefined, {
        itemId,
        sessionId,
      });
      const body = parseBody(releaseBodySchema, request.body);

      assertSessionOwnership(sessionId, user.sub);
      const released = releaseComposerQueueItem({
        clientId: body.clientId,
        itemId,
        sessionId,
        userId: user.sub,
      });
      step.succeed(undefined, { released });
      return reply.send({ ok: true, released });
    },
  );
}
