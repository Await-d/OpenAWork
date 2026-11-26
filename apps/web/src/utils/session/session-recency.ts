/**
 * 侧栏会话列表的「最近活跃窗口」裁剪。
 *
 * 产品语义：每个工作区分组默认只显示**昨天到今天**活跃过的会话，更早的会话
 * 收进组底部的一个按钮，用户点一次多放出一批（{@link SESSION_OLDER_BATCH_SIZE} 条），
 * 不一次性铺满——一个用了半年的工作区动辄上百条历史，默认全列出来只会把
 * 正在用的那几条挤到看不见。
 *
 * 三条必须守住的口径：
 * - **按活跃时间（`updated_at`）判定**，不是创建时间：用户对「这个会话还在用」的
 *   直觉来自最后一次活动，昨天创建、今天还在跑的会话当然应该留在窗口内。
 * - **置顶会话恒在窗口内**：置顶就是「我要一直看到它」，被时间窗口藏掉等于让
 *   用户的自定义失效。
 * - **时间不可解析时保守显示**：宁可多显示一条旧会话，也不能把用户的会话静默藏起来。
 *
 * 时间边界取本机自然日：`new Date(y, m, d - 1)` 而不是「当前时刻减 24 小时」，
 * 否则 DST 切换日会算错，而且用户理解的「昨天」就是昨天 00:00 起。
 */

import { parseServerTimestamp } from '@openAwork/shared';
import {
  filterSessionTreeRootsByMatcher,
  flattenSessionTreeNodes,
  type SessionWithWorkspaceLike,
  type WorkspaceSessionTreeNode,
} from './session-grouping.js';

/** 默认窗口保留「今天」与「昨天」两个自然日。 */
export const SESSION_RECENCY_WINDOW_DAYS = 1;

/** 每次点击「显示更早的会话」追加放出的条数。 */
export const SESSION_OLDER_BATCH_SIZE = 10;

/**
 * 最近活跃窗口的左边界（毫秒时间戳）：窗口起点那一天的本地 00:00。
 *
 * 默认 `WINDOW_DAYS = 1` 即「昨天 00:00」，配合 `>=` 判定刚好覆盖昨天与今天。
 */
export function resolveSessionRecencyCutoffMs(now: Date = new Date()): number {
  return new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() - SESSION_RECENCY_WINDOW_DAYS,
  ).getTime();
}

/**
 * 会话是否落在最近活跃窗口内（`updated_at >= cutoffMs`）。
 *
 * 解析失败（空串、异常格式）返回 `true`：时间读不出来时不能替用户做「它很旧」的
 * 判断——那会让会话从列表里静默消失，且用户没有任何办法把它找回来。
 */
export function isSessionRecentlyActive(
  session: Pick<SessionWithWorkspaceLike, 'updated_at'>,
  cutoffMs: number,
): boolean {
  const updatedAtMs = parseServerTimestamp(session.updated_at);
  if (updatedAtMs === null) {
    return true;
  }

  return updatedAtMs >= cutoffMs;
}

export interface SessionRecencyTrimOptions {
  /** 窗口左边界，见 {@link resolveSessionRecencyCutoffMs}。 */
  cutoffMs: number;
  /** 置顶会话 id：恒在窗口内。 */
  pinnedSessionIds?: readonly string[];
  /** 该分组已通过按钮额外放出的历史会话条数（默认 0）。 */
  expandedOlderCount?: number;
}

export interface SessionRecencyTrimResult<TSession extends SessionWithWorkspaceLike> {
  /** 裁剪后用于渲染的根节点（祖先链保留，见模块级说明）。 */
  roots: WorkspaceSessionTreeNode<TSession>[];
  /** 仍被收起的更早会话条数（已扣除本轮放出部分）。 */
  hiddenCount: number;
  /** 下一次点击按钮会放出的条数；`0` 表示没有更多。 */
  nextBatchSize: number;
}

/**
 * 按活跃窗口裁剪一组会话树根节点。
 *
 * 顺序语义：从窗口外会话里**按活跃时间从新到旧**取出前 `expandedOlderCount` 条放出。
 * 树结构本身不变（父在子前、命中节点保留祖先链），因此放出的旧会话会出现在它
 * 原本的位置上，列表不会因为点了一次按钮就整体重排。
 */
export function trimSessionRecencyRoots<TSession extends SessionWithWorkspaceLike>(
  roots: readonly WorkspaceSessionTreeNode<TSession>[],
  options: SessionRecencyTrimOptions,
): SessionRecencyTrimResult<TSession> {
  const allNodes = flattenSessionTreeNodes(roots);
  if (allNodes.length === 0) {
    return { roots: [], hiddenCount: 0, nextBatchSize: 0 };
  }

  const pinnedSessionIds = new Set(options.pinnedSessionIds ?? []);
  const visibleSessionIds = new Set<string>();
  const olderSessions: TSession[] = [];

  for (const node of allNodes) {
    if (
      pinnedSessionIds.has(node.session.id) ||
      isSessionRecentlyActive(node.session, options.cutoffMs)
    ) {
      visibleSessionIds.add(node.session.id);
      continue;
    }

    olderSessions.push(node.session);
  }

  const expandedOlderCount = Math.max(0, options.expandedOlderCount ?? 0);
  if (expandedOlderCount > 0 && olderSessions.length > 0) {
    for (const session of pickMostRecentSessions(olderSessions, expandedOlderCount)) {
      visibleSessionIds.add(session.id);
    }
  }

  const trimmedRoots = filterSessionTreeRootsByMatcher(roots, (session) =>
    visibleSessionIds.has(session.id),
  );
  // 隐藏条数取「全部节点 - 实际渲染节点」而非「olderSessions - 本轮放出」：
  // 祖先链保留会让实际渲染的节点数大于命中集合，两个口径对不上就会把
  // 「还剩几条」算多，按钮点完才发现已经没了。
  const hiddenCount = allNodes.length - flattenSessionTreeNodes(trimmedRoots).length;

  return {
    roots: trimmedRoots,
    hiddenCount,
    nextBatchSize: Math.min(SESSION_OLDER_BATCH_SIZE, hiddenCount),
  };
}

/** 按活跃时间从新到旧取前 `count` 条（时间不可解析的排最后，但仍可被放出）。 */
function pickMostRecentSessions<TSession extends SessionWithWorkspaceLike>(
  sessions: readonly TSession[],
  count: number,
): TSession[] {
  return [...sessions]
    .sort((left, right) => {
      const leftMs = parseServerTimestamp(left.updated_at);
      const rightMs = parseServerTimestamp(right.updated_at);
      if (leftMs === null && rightMs === null) {
        return left.id.localeCompare(right.id);
      }
      if (leftMs === null) {
        return 1;
      }
      if (rightMs === null) {
        return -1;
      }
      if (rightMs !== leftMs) {
        return rightMs - leftMs;
      }
      return left.id.localeCompare(right.id);
    })
    .slice(0, count);
}
