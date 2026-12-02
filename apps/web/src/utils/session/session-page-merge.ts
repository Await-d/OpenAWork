/**
 * 会话列表分页的**合并**规则（侧栏与管理页共用）。
 *
 * 为什么需要它：`GET /sessions` 只返回一页（`SESSIONS_LIST_PAGE_LIMIT` = 100 条），
 * 更早的会话靠游标续页拉取。第一页与续页必须按「第一页优先」合并：
 *
 * - 同一 id 出现在两页时保留**第一页**那份——续页是更早一次请求的快照，它的
 *   `state_status` / `updated_at` 可能已经过期（用户刚发过消息的会话会同时出现在
 *   两页里，因为活跃度把它的时间戳推高了）；
 * - 返回原数组引用而不是新数组：调用方的 `useMemo` 与下游 memo 组件（`SessionCard`）
 *   都靠引用相等 bail out，每次都造新数组等于整列无条件重渲染。
 */

/** 具备稳定标识的会话行（侧栏的 `Session` 与管理页的 `SessionRow` 都满足）。 */
export interface MergeableSessionRow {
  id: string;
}

export function mergeSessionPages<TSession extends MergeableSessionRow>(
  primary: readonly TSession[],
  extra: readonly TSession[],
): TSession[] {
  if (extra.length === 0) {
    return primary as TSession[];
  }

  const knownIds = new Set(primary.map((session) => session.id));
  const appended: TSession[] = [];
  for (const session of extra) {
    if (knownIds.has(session.id)) {
      continue;
    }
    knownIds.add(session.id);
    appended.push(session);
  }

  return appended.length === 0 ? (primary as TSession[]) : [...primary, ...appended];
}
