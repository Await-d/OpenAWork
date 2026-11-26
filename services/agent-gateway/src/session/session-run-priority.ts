import { isGatewayInternalRequestKey } from '../handoff/store/gateway-internal-request-key.js';
import type { SessionRunPriority } from './session-run-concurrency.js';

/**
 * agent 回合的并发优先级判定（唯一裁决处）。
 *
 * 为什么不能在调用点直接写 `isGatewayInternalRequestKey(id) ? 'background' : 'interactive'`：
 * 那个谓词回答的是「这个键是不是网关自己生成的」，而并发闸门要回答的是「这一回合是不是
 * 用户真的在等」。两者在团队会话上**分叉**——`team-inbound:user_input:` 由网关生成（浏览器
 * 不传幂等键时由 `routes/team-inbound.ts` 兜底），但它恰恰是「用户正在团队会话里打字」。
 * 按内部键判成 background 的后果：用户在主对话里点击发送，界面却挂着「排队中 · 等待执行
 * 槽位」，因为槽位被 cron / 子代理唤醒占满——这正是本轮修复要消掉的现象。
 *
 * 注意判定对象是**真正起轮的那个键**：接待层（reception）的用户输入经
 * `inbound-delivery-dispatcher` → `orchestrateReceptionInput({ streamClientRequestId })`
 * 一路透传下来，`normalizeReceptionStreamClientRequestId` 对 ≤128 字符的键**原样保留**，
 * 所以这里看到的仍是 `team-inbound:user_input:<uuid>`。若将来改成在链路上重写键，这条
 * 判定会静默失效（用户又开始排队），改链路时务必回来核对。
 *
 * 刻意**只放行 `user_input`**：
 *  - `clarification_answer` / `cancel_signal` / `pause_signal` / `resume_signal` 是控制与
 *    应答信号，不是「等待模型回复」的回合，留在后台队列不会让人干等；
 *  - `progress_report` / `escalation_request` 由 agent 侧产生，本来就该受闸门约束。
 */

/** 团队反向消息通道里「用户真的在打字」的键前缀（`messageType` 段由路由拼接）。 */
const TEAM_USER_INPUT_KEY_PREFIX = 'team-inbound:user_input:';

export function resolveSessionRunPriority(clientRequestId: string): SessionRunPriority {
  if (clientRequestId.startsWith(TEAM_USER_INPUT_KEY_PREFIX)) {
    return 'interactive';
  }

  return isGatewayInternalRequestKey(clientRequestId) ? 'background' : 'interactive';
}
