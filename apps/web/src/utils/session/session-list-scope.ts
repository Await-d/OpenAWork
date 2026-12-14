/**
 * 主会话历史列表的**范围过滤**（侧栏 / 融合侧栏 / 手机端会话面板 / 会话管理页共用）。
 *
 * ## 为什么需要它（一个真实缺陷）
 *
 * 会话列表的数据源是 `GET /sessions` 的**扁平分页**（按 `updated_at DESC` 游标续页），
 * 而界面渲染的是**树**：子代理会话靠 `metadata.parentSessionId` 挂到父行下面
 *（`session-grouping.ts` 的 `buildWorkspaceSessionTree`）。两者之间有一个缺口——
 * 父会话不在**本批已加载集合**里时，旧实现把子节点**提升为根节点**：
 *
 * ```ts
 * const parentNode = nodeBySessionId.get(parentSessionId);
 * if (!parentNode) { roots.push(node); continue; } // ← 子代理会话变成了「主会话」
 * ```
 *
 * 父会话缺失是常态，而不是异常：
 * - `GET /sessions` 带 `excludeTeam: true`（chat 侧栏固定这么调），父会话是 team 会话时
 *   被 SQL 直接过滤掉；子代理会话本身不带 team 标记（`metadata.parentSessionId` 指向
 *   team 节点，`team_parent_session_id` 为空），于是**漏进主列表**；
 * - 路径筛选（`path` / `sshConnectionId`）或游标窗口把父会话排除在本次结果集外；
 * - 父会话已被删除 / 跨账号，`hydrateMissingParentSessions` 拿到 404。
 *
 * 「加载更早的会话」（游标续页）会一次性带入一批这样的子代理会话，所以症状在那时最
 * 明显：主列表里凭空出现几条以子代理任务标题命名的会话，点进去是子代理的转录。
 *
 * ## 判定口径（三条不可动）
 *
 * 1. **子代理会话的权威标记是 `metadata.createdByTool === 'task'`**（见
 *    `session-metadata.ts` 的 `isSubagentSession`）。**不得**用「有 `parentSessionId`」
 *    代替：对话分支同样写 `parentSessionId`，它是用户主动创建的一等会话。
 * 2. **父会话在列时保留子代理会话**（作为父行的嵌套子节点）。既有业务意图就是「父行上
 *    有个折叠箭头，展开看它派生的子代理」，把它一并剔除会让这个功能失去数据。
 *    因此这里剔除的是**挂不上的**子代理会话，而不是全部子代理会话。
 * 3. **必须在合并后的集合上调用**（第一页 + 置顶补齐 + 已加载的历史页）。只对单页调用
 *    会把「父在第一页、子在第二页」的正常会话误删——那正是「加载更早」最常见的形态。
 *
 * ## 与分页 / 计数的关系（为什么放在显示层）
 *
 * 过滤只作用在**已加载数据的渲染视图**上：游标仍由服务端给出（`nextCursor`），页大小与
 * 「空页 = 到底」的判定读的是服务端原始页，不读过滤结果。因此过滤不会让分页提前结束，
 * 也不会出现「点一次加载更早什么都没多出来」；分组计数从过滤后的集合派生，不会出现
 * 「计数里有、列表里没有」的幽灵行。
 */

import { extractParentSessionId, isSubagentSession } from './session-metadata.js';

/** 过滤所需的最小行形状（`useSessions` 的 `Session` / 管理页的 `SessionRow` 都满足）。 */
export interface MainHistorySessionRow {
  id: string;
  metadata_json?: string;
}

/**
 * 从主会话历史列表中剔除**挂不上父会话的子代理会话**。
 *
 * - 非子代理会话（主会话、对话分支、`look_at` 辅助会话）一律保留；
 * - 子代理会话：沿 `parentSessionId` 上溯，**只要遇到一个在集合内的一等会话**就保留
 *   （它能被渲染成那个祖先的后代节点）；链上任一环缺失（父会话被过滤 / 分页截断 /
 *   已删除）或出现环，则剔除。
 *
 * 无剔除时返回**原数组引用**：调用方（`useMemo` / memo 行组件）靠引用相等 bail out，
 * 每次造新数组等于整列无条件重渲染。
 */
export function scopeSessionsToMainHistory<TSession extends MainHistorySessionRow>(
  sessions: readonly TSession[],
): TSession[] {
  const hasSubagentSession = sessions.some((session) => isSubagentSession(session.metadata_json));
  if (!hasSubagentSession) {
    return sessions as TSession[];
  }

  const sessionById = new Map(sessions.map((session) => [session.id, session]));
  const kept = sessions.filter(
    (session) =>
      !isSubagentSession(session.metadata_json) ||
      canAttachToLoadedMainSession(session, sessionById),
  );

  return kept.length === sessions.length ? (sessions as TSession[]) : kept;
}

/**
 * 该子代理会话能否挂到**集合内**的一等会话上（含多级子代理链）。
 *
 * 上溯到第一个非子代理会话即成功——那个节点本身可以作为根节点渲染（它可能是主会话，
 * 也可能是父链缺失的对话分支），不需要它的祖先也在集合里。
 */
function canAttachToLoadedMainSession<TSession extends MainHistorySessionRow>(
  session: TSession,
  sessionById: ReadonlyMap<string, TSession>,
): boolean {
  // 深度上限取集合大小：脏数据里的父子环（a→b→a）必须终止，不能把列表渲染拖死。
  let current: TSession | undefined = session;
  for (let depth = 0; current !== undefined && depth <= sessionById.size; depth += 1) {
    if (!isSubagentSession(current.metadata_json)) {
      return true;
    }

    const parentSessionId = extractParentSessionId(current.metadata_json);
    if (!parentSessionId) {
      return false;
    }

    current = sessionById.get(parentSessionId);
    if (current === undefined) {
      return false;
    }
  }

  return false;
}
