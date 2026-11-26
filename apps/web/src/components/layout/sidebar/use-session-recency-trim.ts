/**
 * 侧栏会话列表的「最近活跃窗口」展开状态。
 *
 * 经典侧栏（`SessionSidebar`）与融合侧栏（`FusionSidebarChatGroupSection`）共用本 hook，
 * 保证两套布局下「默认只显示昨天到今天 + 组内按钮逐批放出历史」的行为完全一致。
 *
 * 展开状态刻意**不持久化**：需求是「默认不加载历史会话」，把展开态写进
 * localStorage 会让用户某次点开之后永远处于展开状态，等于绕过了默认值。
 * 组件级 state 在切走再切回时保持，刷新页面后复位。
 */

import { useEffect, useState } from 'react';
import type { Session } from '../../../hooks/workspace/useSessions.js';
import { useUIStateStore } from '../../../stores/ui/uiState.js';
import {
  SESSION_OLDER_BATCH_SIZE,
  resolveSessionRecencyCutoffMs,
  trimSessionRecencyRoots,
  type SessionRecencyTrimResult,
} from '../../../utils/session/session-recency.js';
import type { WorkspaceSessionTreeNode } from '../../../utils/session/session-grouping.js';

export interface UseSessionRecencyTrimParams {
  /**
   * 是否关闭时间窗口。
   *
   * 搜索态必须关闭：搜索是用户主动找某条会话的行为，历史会话被窗口藏起来
   * 就会出现「明明记得有这条会话，搜不到」。
   */
  disabled: boolean;
  /**
   * 会话列表快照标识（通常直接传 `sessions`，融合侧栏传分组的会话树）。
   *
   * 仅用于在两个自然日的边界（跨零点）后重新评估窗口左边界——列表刷新时顺带
   * 检查一次，不需要额外定时器；同一天内重算结果不变，不会引起重渲染。
   */
  refreshToken: unknown;
}

export interface UseSessionRecencyTrimResult {
  /** 按活跃窗口裁剪某一分组的渲染树（`disabled` 时原样返回）。 */
  trimGroup: (
    groupKey: string,
    roots: readonly WorkspaceSessionTreeNode<Session>[],
  ) => SessionRecencyTrimResult<Session>;
  /** 放出一批更早的会话（每次 {@link SESSION_OLDER_BATCH_SIZE} 条）。 */
  loadOlder: (groupKey: string) => void;
}

export function useSessionRecencyTrim({
  disabled,
  refreshToken,
}: UseSessionRecencyTrimParams): UseSessionRecencyTrimResult {
  const pinnedSessions = useUIStateStore((state) => state.pinnedSessions);
  const [cutoffMs, setCutoffMs] = useState<number>(resolveSessionRecencyCutoffMs);
  const [expandedOlderCountByGroupKey, setExpandedOlderCountByGroupKey] = useState<
    ReadonlyMap<string, number>
  >(() => new Map());

  useEffect(() => {
    setCutoffMs((previous) => {
      const next = resolveSessionRecencyCutoffMs();
      return next === previous ? previous : next;
    });
  }, [refreshToken]);

  const trimGroup = (
    groupKey: string,
    roots: readonly WorkspaceSessionTreeNode<Session>[],
  ): SessionRecencyTrimResult<Session> => {
    if (disabled) {
      return { roots: [...roots], hiddenCount: 0, nextBatchSize: 0 };
    }

    return trimSessionRecencyRoots(roots, {
      cutoffMs,
      pinnedSessionIds: pinnedSessions,
      expandedOlderCount: expandedOlderCountByGroupKey.get(groupKey) ?? 0,
    });
  };

  const loadOlder = (groupKey: string) => {
    setExpandedOlderCountByGroupKey((previous) => {
      const next = new Map(previous);
      next.set(groupKey, (previous.get(groupKey) ?? 0) + SESSION_OLDER_BATCH_SIZE);
      return next;
    });
  };

  return { trimGroup, loadOlder };
}
