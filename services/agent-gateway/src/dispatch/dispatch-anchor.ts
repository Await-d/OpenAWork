import type { DispatchDetail } from '@openAwork/shared';
import { logGatewayWarn } from '../infra/gateway-logger.js';
import { injectSyntheticSessionMessage } from '../message/synthetic-message-injection.js';

/**
 * 把派工锚定到来源会话的时间线。
 *
 * **只在建单成功后调用一次**。锚点的消息 id 固定为 `dispatch:<id>`，因此重复调用是
 * 幂等空操作（`injectSyntheticSessionMessage` 按该 id 去重）；但调用方不应依赖这一点
 * 去做「状态推送」——见下方不变量。
 *
 * ## 不变量：同一 dispatch 的合成消息恒为 1 条
 *
 * 绝不按状态迁移再写消息。原因不是 token 开销，而是行为问题：`role: 'synthetic'`
 * 经 `native-message-bridge` 会**降级为上游 `user`**，于是每条状态消息都会变成历史里
 * 一句「用户说：第 2 项完成了」，模型可能把它当成指令去执行。一条 5 项的派工最少
 * 会产生 `1 + 5 × 3 = 16` 条，带 retry 无上界。
 *
 * 因此锚点只承担「位置 + 身份」：卡片出现在哪一行由这条消息的 `createdAt` 决定，
 * 卡片显示什么状态一律由客户端凭 `dispatchId` 轮询 `GET /dispatch-assistant/:id`。
 *
 * ## 失败只告警，不影响建单
 *
 * 锚点是呈现层。丢了它，派工仍然能在总览页看到并正常执行；若让注入失败回滚建单，
 * 等于把「记录」的可靠性卖给「卡片」的可靠性。会话在建单前已校验归属，
 * 此处的失败面只有并发删除会话、FK 约束、库忙等瞬时问题。
 */
export function injectDispatchAnchor(owner: string, dispatch: DispatchDetail): void {
  const sessionId = dispatch.originSessionId;
  if (!sessionId) return;

  // 建单时派工还是草稿：此时 items 尚未落库，事项数以草稿为准。
  const itemCount = dispatch.draftItems.length || dispatch.total;
  try {
    injectSyntheticSessionMessage({
      sessionId,
      userId: owner,
      notificationId: `dispatch:${dispatch.id}`,
      text: buildAnchorText(dispatch, itemCount),
      description: dispatch.title,
      metadata: { source: 'dispatch', dispatchId: dispatch.id, itemCount },
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    logGatewayWarn(`[dispatch] 派工锚点写入失败 dispatch=${dispatch.id}：${reason}`);
  }
}

/**
 * 锚点正文。
 *
 * 必须**自包含**：`description` / `metadata` 不下发模型，所以「这是什么」只能写在正文里。
 * 同时要明确声明「不是用户发言、无需回应」——它在上游是 `user` 角色，不写清楚会被
 * 当成一条待办指令。
 */
function buildAnchorText(dispatch: DispatchDetail, itemCount: number): string {
  return [
    `<dispatch id="${dispatch.id}" state="created" items="${itemCount}">`,
    `已创建派工「${dispatch.title}」，${itemCount} 个事项将由后台并行执行。`,
    '执行进度与结果展示在界面卡片中，本消息只是系统记录，不是用户发言，无需回应。',
    '</dispatch>',
  ].join('');
}
