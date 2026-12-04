import type { RunEvent } from '@openAwork/shared';

/**
 * 给**重放**事件补上「这段增量属于第几轮」。
 *
 * ## 为什么必须补
 *
 * 网关按**轮**落库助手消息：带 `tool_use` 的中间轮 `clientRequestId` 是
 * `<req>:assistant:<n>`（`stream-model-round.ts` 的
 * `createIntermediateAssistantRequestId`）。而 `text_delta` / `thinking_delta` 事件
 * 本身不带轮次，`usage` 又只在轮**结束**时下发 —— 于是任何「重放已生成内容」的
 * 通道，消费端都无法区分「已提交轮的补发」与「当前轮的输出」，会把已提交轮的内容
 * 重新累积一遍，收尾时提交成又一条消息：现场就是**同一段回复渲染两次**，第二份
 * 跟着新的思考块一起显示「生成中」。
 *
 * ## 两条重放通道都调用了这里，但只有一条会真的生效
 *
 * 1. `stream-replay.ts` 的 `replayPersistedAssistantResponse`（接管路径）：从已落库
 *    的 `message_v2` 重建，`Message.clientRequestId` **带派生后缀** ⇒ 能解析出轮次。
 * 2. `stream-routes-plugin.ts` 的 attach / multi-attach：从 `session_run_events`
 *    重放。这条**对存量数据恒不生效** —— `session_run_events.client_request_id`
 *    存的是请求 base（纯 UUID，没有 `:assistant:` 后缀），实测 400/400 行如此。
 *    保留这层调用是前向兼容：将来若有通道把派生 id 写进事件行，它自动生效。
 *
 * **因此不要假定「attach 重放的增量一定带 `round`」。** 客户端必须保留
 * `round === undefined` 的启发式兜底（`suppressReplayedRoundContent`），那才是
 * attach 场景下的主判据；只修这条注入而不修兜底，attach 侧一个字都不会变。
 *
 * ## 只在能确定时注入
 *
 * 实时事件（非重放）的 `clientRequestId` 是请求 base（无 `:assistant:` 后缀），
 * 解析不出轮次 ⇒ **原样返回**。消费端必须把 `round === undefined` 当成「未知」并
 * 退回既有启发式，而不是当成第 0 轮。
 */
export function withReplayRound(event: RunEvent, clientRequestId: string | undefined): RunEvent {
  if (event.type !== 'text_delta' && event.type !== 'thinking_delta') return event;
  /**
   * **事件自带的 `round` 优先**：那是发布时写入的权威值（`stream.ts` 的轮次
   * 循环变量），随 `payload_json` 落库、重放时原样读回。
   *
   * 不能让它被 id 解析结果覆盖：两条来源的轮次口径不同（事件来自回合循环、
   * 派生 id 来自 `message_v2` 的落库轮次），一旦不一致，覆盖会把正确值改错。
   * id 解析只用于**没有**自带值的历史数据（该字段上线前落库的旧行）。
   */
  if (typeof event.round === 'number') return event;
  if (!clientRequestId) return event;
  const markerIndex = clientRequestId.lastIndexOf(':assistant:');
  if (markerIndex <= 0) return event;
  const rawRound = clientRequestId.slice(markerIndex + ':assistant:'.length);
  if (rawRound.length === 0) return event;
  for (const character of rawRound) {
    if (character < '0' || character > '9') return event;
  }
  return { ...event, round: Number(rawRound) };
}
