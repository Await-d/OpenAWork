/**
 * 该用户当前「活着」的会话运行态（`running` / `paused`）。
 *
 * 只为一件事存在：`/notification-events` 的 `sync` 握手快照要把它们一并下发。
 *
 * **为什么必须有这一步**：`session.state.changed`（`setPersistedSessionStateStatus`
 * 的唯一出口）走的是 `session-state-events-bus` —— 纯内存、**不持久化、不重放**。
 * 客户端过去唯一的对齐手段是 `GET /sessions`（15s 兜底）与空闲期 `/status` 探测
 * （同为 15s），于是「WS 断线窗口里别的端起了一轮」这件事要么靠下一拍轮询捞回来，
 * 要么整轮被错过。跨机器访问时 WS 更容易断（代理 / NAT 空闲回收 / 网络抖动），
 * 现场表现就是「另一端变动要过很久才看到」。
 *
 * 把它挂进握手快照后，**任何一次重连都能立刻对齐**：只要 WS 还能连上（哪怕每
 * 十几秒断一次），状态就是最新的，不再依赖轮询节拍。
 *
 * 只返回 `running` / `paused`：`idle` 是默认值，客户端本来就以 idle 为初值，
 * 下发全量 idle 行既无意义又会让大用户的快照膨胀。
 */

import { sqliteAll } from '../infra/db.js';
import type { SessionStateStatusValue } from './session-state-events-bus.js';

export interface ActiveSessionState {
  sessionId: string;
  stateStatus: SessionStateStatusValue;
}

/**
 * 单个用户的存活会话上限。
 *
 * `running` / `paused` 的会话本就极少（受 `OPENAWORK_SESSION_MAX_CONCURRENT` 约束，
 * 默认 4），这里的上限只是防御脏数据：历史遗留的 `running` 行（进程崩溃未回写）
 * 或异常路径可能堆出很多条，快照不该被它们撑爆。取 200 是因为它远高于任何真实
 * 并发量，同时仍是一个确定的界。
 */
const MAX_ACTIVE_SESSION_STATES = 200;

/**
 * 查询该用户当前存活的会话运行态。
 *
 * 排序取 `updated_at DESC`：客户端按序应用时会以最后一条为准，而 `updated_at`
 * 是 `setPersistedSessionStateStatus` 每次写入都会推进的列，因此「最新的那条
 * 状态」排在最后 —— 与「后写覆盖先写」的直觉一致（同一会话不会重复出现，
 * 这只是给「谁更新」留一个确定的序）。
 */
export function listActiveSessionStates(userId: string): ActiveSessionState[] {
  const rows = sqliteAll<{ id: string; state_status: string }>(
    `SELECT id, state_status FROM sessions
      WHERE user_id = ? AND state_status IN ('running', 'paused')
      ORDER BY updated_at DESC
      LIMIT ?`,
    [userId, MAX_ACTIVE_SESSION_STATES],
  );

  const states: ActiveSessionState[] = [];
  for (const row of rows) {
    // `state_status` 是 TEXT 列，SQL 的 IN 过滤已经收窄，但类型层面仍是 string。
    // 这里显式再判一次而不是断言：脏数据（比如未来新增的状态值）应当被跳过，
    // 而不是把客户端不认识的值塞进帧里。
    if (row.state_status === 'running' || row.state_status === 'paused') {
      states.push({ sessionId: row.id, stateStatus: row.state_status });
    }
  }
  return states;
}
