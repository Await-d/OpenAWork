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
 * PATCH  /sessions/:sessionId/composer-queue/:itemId/delivery     设置投递语义（排队 / 立刻发送）
 * PATCH  /sessions/:sessionId/composer-queue/order                调整排队顺序（整队下发）
 * ```
 *
 * 归属校验与会话子域保持一致：未拥有该会话一律 404 而非 403，避免会话 id 可探测。
 * 入队不触碰 `message_v2`——待发条目在真正发出前对模型不可见，这与
 * `task/task-job-delivery.ts` 的「先落库、消费时再唤醒」是同一套语义。
 *
 * 条目离开队列（移出 / 清空）时会**联动回收附件跨端副本**：上传的副本只为「换端
 * 仍能取回附件」而存在，条目没了就无消费者。回收细节与已知边界见
 * `session/composer-queue-artifact-purge.ts`。
 *
 * **跨端可见性**：每条**写**路由在成功提交后都会 `publishComposerQueueChanged`
 * （`session/composer-queue-events-bus.ts`），由 `/notification-events` 那条既有的 WS
 * 以 `composer_queue.changed` 帧下发。**漏一个发布点就是一次静默的跨端不同步**——
 * 另一台设备的面板会停在旧队列上，而且没有任何报错可循。因此：
 *   - 只发布「脏标记」（sessionId + reason），不带队列内容；客户端收到后走既有
 *     `GET /sessions/:id/composer-queue` 重新读全量，服务端仍是唯一真相源。
 *   - **只在提交成功后发布**：404 / 校验失败 / 未真正改动（`removed=false`、
 *     `claimed=false`）一律不发，否则客户端会被无变化的脏标记推着反复拉取。
 *   - GET（读）不发布：读不改变任何状态。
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
  publishComposerQueueDirty,
  type ComposerQueueChangeReason,
} from '../session/composer-queue-events-bus.js';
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
  COMPOSER_QUEUE_REORDER_MAX_ITEMS,
  releaseComposerQueueItem,
  removeComposerQueueItem,
  reorderComposerQueueItems,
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
 * 重排队列的请求体。
 *
 * 传的是**整队 id 顺序**而不是「把 X 移动到第 N 位」：服务端据此做一次「同集校验 +
 * 全量赋值」，既不会因为并发入队把某条甩到队尾，也让同一个请求天然可重放（客户端重试
 * 幂等）。
 */
const reorderBodySchema = z.object({
  itemIds: z.array(z.string().min(1).max(200)).min(1).max(COMPOSER_QUEUE_REORDER_MAX_ITEMS),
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

/**
 * 广播一次队列变化（纯脏标记）。
 *
 * 收敛到一个 helper 而不是各路由内联对象：`type` 字面量写错一处就是「客户端永远收不到
 * 该路由的变化」，而 TypeScript 只能校验字面量类型、拦不住「忘了发」。
 */
function publishQueueChanged(input: {
  reason: ComposerQueueChangeReason;
  sessionId: string;
  userId: string;
}): void {
  publishComposerQueueDirty(input);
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
      // 幂等重入队（created=false）也照发：另一台设备可能正因「缺这条」而显示不一致，
      // 而重复的脏标记只会换来一次内容相同的全量读取，代价可忽略。
      publishQueueChanged({ reason: 'enqueued', sessionId, userId: user.sub });
      // **入队即唤醒**：落库与「该会话回合收尾的 drain」之间存在竞态——客户端在流式末尾
      // 按 Enter 时，drain 已在 `finally` 里同步读过一次队列，这一遍 `POST` 若晚于它，
      // 条目就落进「收尾已过、下一轮未起」的空档，此后没有任何触发源（用户此时往往已
      // 切到别的会话，客户端 flush 也不再针对本会话），要等重新进入该会话才会发出。
      // 会话仍在跑时 drain 内部会自行返回（交给那次收尾），所以这里只需跳过在飞请求，
      // 免掉一次必然无效的读库。
      if (!getAnyInFlightStreamRequestForSession({ sessionId, userId: user.sub })) {
        scheduleComposerQueueAutoRun({ sessionId, userId: user.sub });
      }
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
      // 404 分支已经 return，走到这里必然是「条目还在且已更新」——另一台设备此刻
      // 才拿得到 `artifactId`，不发这条它就会一直停在「需重新选择附件」。
      publishQueueChanged({ reason: 'attachments_bound', sessionId, userId: user.sub });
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

      // 投递语义是**队列的可见状态**（面板上「排队」与「立刻发送」是两个不同的 chip），
      // 别的端必须跟着改，否则它会显示一条「已标记立刻发送」但其实早已退回排队的条目。
      // reason 复用 `enqueued`：脏标记的词表只表达「队列变了」，而改投递语义在语义上
      // 就是「这条待发消息以新的投递意图重新排队」；为单一场景新增 reason 值只会让
      // 客户端多一个永远走同一分支的判断。
      publishQueueChanged({ reason: 'enqueued', sessionId, userId: user.sub });
      step.succeed(undefined, { deliveryMode: item.deliveryMode });
      return reply.send({ ok: true, item: toItemPayload(item) });
    },
  );

  /**
   * 调整排队顺序。
   *
   * 请求体是**整队 id 顺序**：客户端在面板上做「上移 / 下移」后把新顺序整体下发。服务端
   * 校验它与当前队列**完全同集**（长度与元素都一致），不一致就回 409 —— 那意味着客户端
   * 手里是一份过期快照（另一端刚入队 / 消费过），此时按残缺名单重排会把没列进去的条目
   * 静默甩到队尾。客户端收到 409 应重新水合，而不是重试。
   *
   * 为什么值得一条独立路由：排队顺序直接决定「回合收尾先发哪一条」，而客户端此前只能
   * 用「移除 + 重新入队」模拟（会丢附件跨端引用、会改 `enqueuedAt`、还会触发一次多余的
   * 唤醒）。
   */
  app.patch(
    '/sessions/:sessionId/composer-queue/order',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId } = parseParams(sessionParamsSchema, request.params);
      const { step } = startRequestWorkflow(request, 'session.composer_queue.reorder', undefined, {
        sessionId,
      });
      const body = parseBody(reorderBodySchema, request.body);

      assertSessionOwnership(sessionId, user.sub);
      const result = reorderComposerQueueItems({
        itemIds: body.itemIds,
        now: Date.now(),
        sessionId,
        userId: user.sub,
      });
      if (result.status === 'stale') {
        // 409 而非 404：条目集合本身没问题，是**客户端快照**与当前队列不一致。
        // 让调用方去重读，而不是把它当成「条目已消失」把本地队列清掉。
        step.succeed(undefined, { stale: true });
        return reply.status(409).send({
          ok: false,
          error: '待发队列顺序已变化，请重新读取后再调整。',
          code: 'COMPOSER_QUEUE_ORDER_STALE',
        });
      }
      // 顺序变了就是队列状态变了：另一端的面板必须跟着重排，否则它会按旧顺序展示、
      // 并在下一次「上移」时把已经错位的顺序再发一遍。
      publishQueueChanged({ reason: 'reordered', sessionId, userId: user.sub });
      step.succeed(undefined, { count: result.items.length });
      return reply.send({
        ok: true,
        items: result.items.map((item) => toItemPayload(item)),
      });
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
        // 只有真的删掉了才发：`removed=false` 说明条目早已被别处消费（幂等语义），
        // 此刻广播只会让各端白拉一次全量。
        publishQueueChanged({ reason: 'removed', sessionId, userId: user.sub });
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
        publishQueueChanged({ reason: 'cleared', sessionId, userId: user.sub });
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
      // 一条都没认领到（全被别的端持有 / 会话在跑）不发布：队列没有任何变化。
      if (claims.some((claim) => claim.claimed)) {
        publishQueueChanged({ reason: 'claimed', sessionId, userId: user.sub });
      }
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
      // 被别端持有（claimed=false）不发布：条目状态没变，广播只会引发一次无意义的全量读。
      // **租约语义不受影响**：广播是旁路通知，既不读也不写 `claimed_by` / `claimed_until`。
      if (claimed) {
        publishQueueChanged({ reason: 'claimed', sessionId, userId: user.sub });
      }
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
      // 交还成功意味着「这条又能被别端接手了」，别端据此可以提前恢复自动发送。
      if (released) {
        publishQueueChanged({ reason: 'claimed', sessionId, userId: user.sub });
      }
      step.succeed(undefined, { released });
      return reply.send({ ok: true, released });
    },
  );
}
