/**
 * 待发队列的「立刻发送」（steering）——把一条待发消息插进**正在执行的回合**。
 *
 * ## 与「排队等空闲」的区别
 *
 * 队列默认语义是 `queued`：本轮跑完、单飞锁释放之后才发。用户排了一条消息后，若想把
 * 它插到当前工作中间（「别改那个文件，先跑测试」），此前只能先点停止再重新发送——这会
 * 丢掉本轮已经完成的工具工作。
 *
 * `steering` 把这条消息插在**当前回合的下一个工具调用边界**：`executeToolCalls` 已经把
 * 本轮的 `tool_result` 全部落库、下一轮 `runModelRound` 还没开始读历史的那一刻。因为
 * `runModelRound` 每轮都从 `message_v2` 重新读取历史（`streamMessagesWithParts` →
 * `filterCompacted` → `toModelMessages`），落一条 user 消息就足以让模型在**同一回合内**
 * 看到它，不需要打断、也不需要额外起一轮。
 *
 * ## 为什么必须在这个位置
 *
 * - 早于 `executeToolCalls`：历史里会出现「assistant(tool_use) → user」而没有 tool_result，
 *   上游（Anthropic / OpenAI）会直接拒绝该请求（tool_use 必须跟随 tool_result）。
 * - 晚于回合收尾：那就退化成 `queued`，用户想要的「插话」失效。
 *
 * ## 关键不变量
 *
 * 1. **一次边界只插一条**：多条 steering 排队时逐个边界插入。一次性把 N 条连续落库会
 *    产生「连续 N 条 user 消息」的历史，部分上游对同角色连发敏感；逐条插入则始终是
 *    `assistant(tool_use) → tool_result → user` 的合法交替。
 * 2. **出队走 claim**：与 `composer-queue-auto-run.ts` 同一套租约互斥——另一端标签页
 *    的 flush 可能同时抢这条条目，claim 失败就说「被别人抢先了」，本端不再动作。
 * 3. **先出队、后落库**：落库由调用方（`stream.ts`）完成，且以 `itemId` 作为
 *    `clientRequestId`——`persistStreamUserMessage` 按 (session, requestId, role) 幂等，
 *    即便重放也不会落出第二条用户消息。
 * 4. **不可插入就降级为 `queued`**：网关侧只能把「图片 + 已有跨端副本」重建成模型输入，
 *    其余附件（file / audio / video、副本缺失、需要重新选择）没有等价装配方式。若原地
 *    不动，这条消息会卡在 `steering` 上：回合内插入点跳过它、回合收尾的 auto-run 也不会
 *    轮到它（不是队首时），用户看到的就是「点了立刻发送，永远不发」。降级之后它会走
 *    客户端发送路径（客户端手上有真实 Blob，能正常上传附件）。
 *
 * ## 已知边界
 *
 * - 会话停在等待审批 / 等待回答（`hasPendingSessionInteraction`）时**不插**：此刻历史
 *   里挂着未回填的 tool_result，插入会破坏配对；条目留在队列里，等审批续跑后的下一个
 *   边界再插，或回合收尾由 auto-run 处理。
 * - 长工具（一条 bash 跑十几分钟）期间不会插：边界只在工具批次执行**完成**后出现。这是
 *   「执行完手头这条指令再听我说」的预期语义，不是延迟缺陷。
 */

import type { InputImageContent } from '@openAwork/shared';
import { describeError, logGatewayWarn } from '../infra/gateway-logger.js';
import { MESSAGE_HARD_MAX_CHARS } from '../infra/message-limits-store.js';
import {
  claimComposerQueueItem,
  COMPOSER_QUEUE_CLAIM_LEASE_MS,
  enqueueComposerQueueItem,
  listComposerQueueSteeringItems,
  releaseComposerQueueItem,
  removeComposerQueueItem,
  setComposerQueueItemDeliveryMode,
  type ComposerQueueItem,
} from './composer-queue-store.js';
import { hasPendingSessionInteraction } from './session-runtime-state.js';

/**
 * 「立刻发送」总开关。默认开启；`OPENAWORK_DISABLE_COMPOSER_QUEUE_STEERING=1` 时新设的
 * steering 条目不会被回合内消费，退化为普通排队语义（与服务端 auto-run 的同类开关同构，
 * 命名遵循项目里统一的 DISABLE 语义）。
 */
export function isComposerQueueSteeringEnabled(): boolean {
  return process.env['OPENAWORK_DISABLE_COMPOSER_QUEUE_STEERING'] !== '1';
}

/** 服务端消费方在 claim 中的固定标识，与客户端「每标签页一个 clientId」区分开。 */
const GATEWAY_STEERING_CLAIM_CLIENT_ID = 'gateway-composer-queue-steering';

export interface ComposerQueueSteeringMessage {
  /** 队列条目 id；同时充当落库消息的 `clientRequestId`（幂等键）。 */
  itemId: string;
  /** 网关侧可重建的图片输入（仅 `type === 'image'` 且带跨端副本的附件）。 */
  inputParts: InputImageContent[];
  /** 原始文本（可能为空——纯图片插话是合法的）。 */
  text: string;
  /**
   * 插入环节失败时把条目原样（含 `steering` 语义）回填。
   *
   * `steering` 必须保留：用户表达的意图没变，失败的是这一次插入（例如会话刚好在这条
   * 边界上被停止）。降级成 `queued` 会让它在下一轮悄悄变成「普通排队」。
   */
  restore: () => void;
}

/**
 * 判定一条 steering 条目能否在网关侧装配成模型输入。
 *
 * 与 `composer-queue-auto-run.ts` 的可消费性判定同源但**不同用途**：那边判「能不能起一轮」，
 * 这边判「能不能插进当前回合」。两者对附件的要求一致（只有图片 + 跨端副本能重建），因此
 * 结论总是对齐的——不会出现「插入点说不行、auto-run 说行」的矛盾。
 */
function resolveSteeringPayload(
  item: ComposerQueueItem,
): { kind: 'ok'; inputParts: InputImageContent[] } | { kind: 'unusable'; drop: boolean } {
  if (item.requiresAttachmentRebind) {
    return { kind: 'unusable', drop: false };
  }
  if (item.text.length > MESSAGE_HARD_MAX_CHARS) {
    // 超出上限的文本必须交回客户端：客户端有明确的超限提示与编辑入口，
    // 网关硬发只会把它变成一条模型看不全的消息。
    return { kind: 'unusable', drop: false };
  }
  if (item.text.trim().length === 0 && item.attachmentItems.length === 0) {
    // 空条目（无文本、无附件）没有任何可投递内容，直接丢弃而不是留成僵尸。
    return { kind: 'unusable', drop: true };
  }

  const inputParts: InputImageContent[] = [];
  for (const attachment of item.attachmentItems) {
    if (attachment.type !== 'image' || !attachment.artifactId) {
      return { kind: 'unusable', drop: false };
    }
    inputParts.push({
      type: 'input_image',
      artifactId: attachment.artifactId,
      fileName: attachment.name,
    });
  }
  return { kind: 'ok', inputParts };
}

/**
 * 取走**一条**待插队的待发消息（最早的），供调用方落库。
 *
 * 返回 `null` 表示本次边界没有可插的内容（无条目 / 缺依赖 / 被另一端抢先），调用方直接
 * 继续下一轮即可，不需要区分原因。
 *
 * 全程同步（SQLite 同步 API），因此两次并发触发不会取到同一条——出队本身即互斥。
 */
export function takeComposerQueueSteeringMessage(input: {
  now?: number;
  sessionId: string;
  userId: string;
}): ComposerQueueSteeringMessage | null {
  if (!isComposerQueueSteeringEnabled()) {
    return null;
  }
  // 暂停期间历史里有未回填的 tool_result：此时插入会破坏 tool_use ↔ tool_result 配对。
  // 条目保留，等审批 / 回答续跑后的下一个边界。
  if (hasPendingSessionInteraction(input.sessionId)) {
    return null;
  }

  const items = listComposerQueueSteeringItems(input);
  const head = items[0];
  if (!head) {
    return null;
  }

  const payload = resolveSteeringPayload(head);
  if (payload.kind === 'unusable') {
    if (payload.drop) {
      removeComposerQueueItem({
        itemId: head.id,
        sessionId: input.sessionId,
        userId: input.userId,
      });
      return null;
    }
    // 网关侧装配不出来 → 降级为普通排队，交给客户端发送路径（见文件头不变量 4）。
    setComposerQueueItemDeliveryMode({
      deliveryMode: 'queued',
      itemId: head.id,
      sessionId: input.sessionId,
      userId: input.userId,
    });
    logGatewayWarn('待发队列立刻发送：附件无法在网关侧重建，已降级为排队发送', {
      itemId: head.id,
      sessionId: input.sessionId,
      attachments: head.attachmentItems.length,
    });
    return null;
  }

  const claimed = claimComposerQueueItem({
    clientId: GATEWAY_STEERING_CLAIM_CLIENT_ID,
    itemId: head.id,
    leaseMs: COMPOSER_QUEUE_CLAIM_LEASE_MS,
    now: input.now ?? Date.now(),
    sessionId: input.sessionId,
    userId: input.userId,
  });
  if (!claimed) {
    // 另一端正持有这条条目的发送权（它在按普通发送路径发）：交给它，本端不动作。
    return null;
  }

  // 刻意**不**回收附件跨端副本：这条消息的图片会以同一 `artifactId` 被模型读取，
  // 回收会让读图 404（与 auto-run 的不变量 4 同源）。
  if (
    !removeComposerQueueItem({
      itemId: head.id,
      sessionId: input.sessionId,
      userId: input.userId,
    })
  ) {
    releaseComposerQueueItem({
      clientId: GATEWAY_STEERING_CLAIM_CLIENT_ID,
      itemId: head.id,
      sessionId: input.sessionId,
      userId: input.userId,
    });
    return null;
  }

  return {
    inputParts: payload.inputParts,
    itemId: head.id,
    restore: () => {
      // 幂等回填：同一 itemId 不会产生第二条；原 enqueuedAt 保持它在 steering 队列里的位置。
      enqueueComposerQueueItem({
        attachmentItems: head.attachmentItems,
        enqueuedAt: head.enqueuedAt,
        itemId: head.id,
        requiresAttachmentRebind: head.requiresAttachmentRebind,
        sessionId: input.sessionId,
        text: head.text,
        userId: input.userId,
      });
      setComposerQueueItemDeliveryMode({
        deliveryMode: 'steering',
        itemId: head.id,
        sessionId: input.sessionId,
        userId: input.userId,
      });
    },
    text: head.text,
  };
}

/**
 * 幂等回填，**绝不抛错**。
 *
 * 调用点在回合循环里，此刻可能正好在收尾 / 会话被删除（外键约束会抛），异常逃逸会把
 * 用户的整轮对话变成失败。回填失败只意味着这条消息没插进去（已在队列外），记日志即可。
 */
export function restoreConsumedSteeringMessage(
  message: ComposerQueueSteeringMessage,
  context: { sessionId: string },
): void {
  try {
    message.restore();
  } catch (error) {
    logGatewayWarn('待发队列立刻发送：条目回填失败（消息可能丢失）', {
      itemId: message.itemId,
      sessionId: context.sessionId,
      ...describeError(error),
    });
  }
}
