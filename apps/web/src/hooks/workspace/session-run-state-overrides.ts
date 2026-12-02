/**
 * 本地运行态覆盖（run state overrides）的过期剪除。
 *
 * 背景：侧栏会话行的 `state_status` 有两个来源——
 *
 *  ① **服务端列表快照**（`GET /sessions`，按周期 / 事件刷新）；
 *  ② **本地流事件**（`publishSessionRunState` → `openAwork:session-run-state`），
 *     只覆盖「本端此刻正在跑」的那一个会话，用来消除「起流到下一拍刷新」之间的延迟。
 *
 * ②以 `Map<sessionId, SessionRunState>` 的形式叠在①之上。它必须是**短期**的：
 * 一旦服务端快照已经能表达同一事实，或者本地这条已经不再可信，就必须丢掉，
 * 否则一个陈旧的覆盖会把服务端的新状态长期压住（而且 `useSessions` 的 run-state
 * 订阅每次收到事件都会把**整个 map** 重放到列表上，压住的不止它自己）。
 *
 * ## 剪除规则（四条，按顺序判定）
 *
 * | 本地 override | 服务端 | 处置 | 理由 |
 * | --- | --- | --- | --- |
 * | 与 override 相同 | — | **删** | 已收敛，覆盖没有存在意义 |
 * | `running` / `paused` | 任意 | **保留** | 前提是该会话是 `activeStreamSessionId`：本端正在跑它，服务端快照可能落后一拍 |
 * | `idle` | `running` / `paused` | **删** | 见下「为什么补这一条」 |
 * | `running` / `paused` | `idle` | **删** | 运行线程已不存在，服务端为准 |
 * | `running` ↔ `paused` | 互为另一态 | **保留** | 两侧都说「活着」，只是细分不同；本端事件更细粒度 |
 *
 * ### 为什么补 `idle` → 非 `idle` 这一条
 *
 * 这一条曾经缺失，现场表现是**活跃会话在列表里长期显示成「已停止」，要切进去
 * （attach 后重新 publish running）才看得到真实状态**。成因：本端跑完一轮
 * publish 了 `idle`，而会话已被**网关侧**接手继续跑——待发队列 auto-run、定时任务、
 * 渠道消息、子代理唤醒都在网关侧起轮，客户端收不到任何通知。本地那条 `idle`
 * 只表示「我这一侧的流结束了」，它不掌握网关侧的后续，把服务端的 `running`
 * 永久压住。回归见 `session-run-state-overrides.test.ts`。
 *
 * ### 为什么「本端正在跑」也不保护 `idle`
 *
 * `activeStreamSessionId` 来自 `sessionStorage` 里的活跃流快照（`useGatewayClient` 的
 * `readPersistedActiveStreamSessionId`），它**没有 TTL**：只要某条路径写入后没清掉
 * （刷新前正在跑、异常退出、切会话时的清理漏网），它会一直指向那个会话。若此时把
 * 「活跃流」当成无条件豁免，本地那条 `idle` 就永远剪不掉——第 ③ 条根本走不到，
 * 会话在列表里**永久**显示「已停止」，而服务端明明还在跑。
 *
 * 而本地 `idle` 的语义本来就只是「**我这一侧**的流结束了」：如果本端确实还在跑，
 * 服务端必然是 `running`，剪掉覆盖后显示 `running` 也是对的。真正需要豁免的是
 * 本地 `running` / `paused`——起流瞬间、审批刚弹出时服务端快照常常还落后一拍。
 *
 * 现场反馈正是「跨工作区切换会话后，另一个工作区里还在跑的会话显示成已停止，
 * 而且不会自愈」：跨工作区切换更容易让活跃流快照残留，于是这条豁免把错误状态钉死。
 *
 * ### 为什么 `running` ↔ `paused` 之间**不**剪
 *
 * 两者都是「存活态」。审批 / 提问刚弹出时，网关往往还没把 `paused` 落库，
 * 列表快照仍报 `running`；此刻若按「服务端为准」剪掉本地的 `paused`，
 * 侧栏会从「待处理」跳回「活跃」，用户就找不到那张等着他批准的卡片了。
 * 反过来（本地 `running`、服务端 `paused`）同理：本端刚起流、服务端报的是
 * 上一轮的 `paused`。**这条不是遗漏**，不要为了「统一成服务端优先」而删掉它。
 */
import type { SessionRunState } from '../../utils/session/session-list-events.js';

/** 剪除只需要这两列，不必依赖调用方的完整 `Session` 类型。 */
export interface SessionRunStateRow {
  id: string;
  state_status?: SessionRunState;
}

export function pruneStaleRunStateOverrides(input: {
  sessions: readonly SessionRunStateRow[];
  overrides: Map<string, SessionRunState>;
  activeStreamSessionId: string | null;
}): void {
  const { sessions, overrides, activeStreamSessionId } = input;
  if (overrides.size === 0) {
    return;
  }

  for (const session of sessions) {
    const overrideState = overrides.get(session.id);
    if (!overrideState) {
      continue;
    }

    // 服务端缺列按 idle 处理：`state_status` 可选，缺省语义就是「没在跑」。
    const serverState = session.state_status ?? 'idle';

    // ① 已收敛。
    if (serverState === overrideState) {
      overrides.delete(session.id);
      continue;
    }

    // ② 本端正在跑这个会话：本地 **running / paused** 是权威（服务端快照可能落后一拍）。
    //    本地 `idle` 不在豁免范围——它只表示「我这一侧的流结束了」，服务端说还在跑时
    //    必须让位（否则活跃流快照一旦残留，这个会话就永久显示已停止）。
    if (session.id === activeStreamSessionId && overrideState !== 'idle') {
      continue;
    }

    // ③ 本地记着「已停」、服务端说还在跑 / 已暂停：服务端为准。
    //    本端那条 idle 只表示「我这一侧的流结束了」，不掌握网关侧的后续起轮。
    if (overrideState === 'idle') {
      overrides.delete(session.id);
      continue;
    }

    // ④ 本地记着在跑 / 暂停、服务端说已停：运行线程已不存在，服务端为准。
    if (serverState === 'idle') {
      overrides.delete(session.id);
    }

    // ⑤ 走到这里只剩「本地 running / paused ↔ 服务端 paused / running」：
    //    两侧都说活着，保留本地值（见文件头「为什么 running ↔ paused 之间不剪」）。
  }
}

/**
 * 把整份覆盖应用到列表（**快照路径**专用：`fetchSessions` 剪除之后）。
 *
 * 只在真的有会话需要改状态时才返回新数组，否则原样返回——列表本身已有
 * `isSessionListSemanticallyEqual` 的引用保留，这里再省一层。
 */
export function applyRunStateOverrides<T extends SessionRunStateRow>(
  sessions: T[],
  overrides: ReadonlyMap<string, SessionRunState>,
): T[] {
  if (overrides.size === 0) {
    return sessions;
  }

  let hasChanges = false;
  const nextSessions = sessions.map((session) => {
    const overrideState = overrides.get(session.id);
    if (!overrideState || session.state_status === overrideState) {
      return session;
    }

    hasChanges = true;
    // 只替换 `state_status` 一个字段，其余字段逐字保留，断言回 `T` 是安全的。
    return { ...session, state_status: overrideState } as T;
  });

  return hasChanges ? nextSessions : sessions;
}

/**
 * 只改动**一个**会话（**事件路径**专用：`subscribeSessionRunState`）。
 *
 * 为什么事件路径不能复用 `applyRunStateOverrides`（整 map 重放）：那条订阅每收到
 * 一条事件就把整份覆盖重新压到列表上，于是「别的会话」留下的陈旧覆盖会在每次
 * 事件时被重新压一遍。事件本身只描述「这一个会话现在是什么状态」，就只改这一个；
 * 其余覆盖等快照刷新时的 `pruneStaleRunStateOverrides` 来收口。这条约束同时是
 * 正确性与开销两方面的：陈旧覆盖的存活窗口被压缩到「一次事件」而不是「一次事件
 * × map 大小」。
 */
export function applyRunStateOverrideToSession<T extends SessionRunStateRow>(
  sessions: T[],
  sessionId: string,
  state: SessionRunState,
): T[] {
  let hasChanges = false;
  const nextSessions = sessions.map((session) => {
    if (session.id !== sessionId || session.state_status === state) {
      return session;
    }

    hasChanges = true;
    return { ...session, state_status: state } as T;
  });

  return hasChanges ? nextSessions : sessions;
}
