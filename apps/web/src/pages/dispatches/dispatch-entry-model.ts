import type {
  DispatchAttempt,
  DispatchDetail,
  DispatchStatus,
  DispatchSummary,
} from '@openAwork/shared';

/**
 * 派工条目的纯展示映射。
 *
 * 抽成纯函数的理由：这些判定（哪一段进度轨算什么色、某条事项该显示什么标记）
 * 是页面上最容易被反复微调、也最容易改错的部分，单独放一层才能被单测钉住，
 * 不必为了验证「排队中不该显示成运行中」去渲染整棵 React 树。
 */

/** 进度轨单段的语义。四类，与 `DispatchStatus` 不是一一对应。 */
export type RailSegment = 'done' | 'run' | 'fail' | 'wait';

/**
 * 条目级状态的语气。
 *
 * **刻意不含颜色**：条目层的状态只以文字呈现，颜色全部留给「步骤」这一层。
 * 否则同一行里会出现两套色语义（条目绿点 + 步骤绿条），互相削弱。
 */
export function statusTone(status: DispatchStatus): 'active' | 'done' | 'alert' | 'idle' {
  switch (status) {
    case 'running':
    case 'queued':
    case 'partial':
      return 'active';
    case 'succeeded':
      return 'done';
    case 'failed':
    case 'interrupted':
      return 'alert';
    default:
      return 'idle';
  }
}

/** 取该事项「最新一次执行」——决定它在进度轨与列表里的状态。 */
export function latestAttempt(item: { attempts: DispatchAttempt[] }): DispatchAttempt | null {
  let latest: DispatchAttempt | null = null;
  for (const attempt of item.attempts) {
    if (latest === null || attempt.number > latest.number) {
      latest = attempt;
    }
  }
  return latest;
}

/**
 * 一个事项在进度轨里占哪一段。
 *
 * 没有执行记录（草稿期）按 `wait` 处理——此时整条轨都是中性色，
 * 不代表任何进度，这是正确语义。
 */
export function railSegmentOf(item: { attempts: DispatchAttempt[] }): RailSegment {
  const attempt = latestAttempt(item);
  if (!attempt) return 'wait';
  switch (attempt.status) {
    case 'succeeded':
      return 'done';
    case 'running':
      return 'run';
    case 'failed':
    case 'interrupted':
      return 'fail';
    default:
      return 'wait';
  }
}

/**
 * 事项行左侧的标记。
 *
 * 只用三种符号，且**与颜色解耦**：✓ / ! / ○。运行中用「›」而不是圆点，
 * 因为它要能被一眼从静止项里挑出来。早期版本用「序号数字」表示待办，
 * 但 11px 灰数字在亮色主题下几乎不可见，已废弃。
 */
export function itemMark(item: { attempts: DispatchAttempt[] }): string {
  const attempt = latestAttempt(item);
  if (!attempt) return '○';
  switch (attempt.status) {
    case 'succeeded':
      return '✓';
    case 'running':
      return '›';
    case 'failed':
    case 'interrupted':
      return '!';
    default:
      return '○';
  }
}

/** 事项行的状态，驱动 `data-s` 属性（配色只看这个）。 */
export function itemState(item: { attempts: DispatchAttempt[] }): RailSegment {
  return railSegmentOf(item);
}

/**
 * 条目右侧的进度文案。
 *
 * 草稿期没有事项可数，用「N 项待确认」而不是「0/0」，后者读起来像坏了。
 */
export function entryProgressLabel(entry: Pick<DispatchSummary, 'status' | 'succeeded' | 'total'>) {
  if (entry.total === 0) return '还没有事项';
  if (entry.status === 'draft') return `${entry.total} 项待确认`;
  return `${entry.succeeded}/${entry.total}`;
}

/**
 * 按「今天 / 昨天 / 更早」分组。
 *
 * 排序假定入参已按时间倒序（列表接口就是倒序），这里只做分桶，
 * **不重新排序**——重排会掩盖接口侧的顺序问题，也会让分组边界随本地时钟漂移。
 */
export interface DispatchDayGroup<T> {
  key: 'today' | 'yesterday' | 'earlier';
  label: string;
  entries: T[];
}

export function groupByDay<T extends { updatedAt: number }>(
  entries: readonly T[],
  now: number = Date.now(),
): DispatchDayGroup<T>[] {
  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);
  const todayMs = startOfToday.getTime();
  const yesterdayMs = todayMs - 24 * 60 * 60 * 1000;

  const buckets: Record<DispatchDayGroup<T>['key'], T[]> = {
    today: [],
    yesterday: [],
    earlier: [],
  };

  for (const entry of entries) {
    if (entry.updatedAt >= todayMs) {
      buckets.today.push(entry);
    } else if (entry.updatedAt >= yesterdayMs) {
      buckets.yesterday.push(entry);
    } else {
      buckets.earlier.push(entry);
    }
  }

  const groups: DispatchDayGroup<T>[] = [
    { key: 'today', label: '今天', entries: buckets.today },
    { key: 'yesterday', label: '昨天', entries: buckets.yesterday },
    { key: 'earlier', label: '更早', entries: buckets.earlier },
  ];
  // 空分组不渲染：否则只有一条历史记录时会多出两个空标题。
  return groups.filter((group) => group.entries.length > 0);
}

/** 条目默认是否展开：进行中的需要实时看到，已完成的默认收起以便快速扫读。 */
export function defaultExpanded(status: DispatchStatus): boolean {
  return status === 'running' || status === 'queued' || status === 'partial';
}

/** 单个事项是否有可展开的结果正文。 */
export function hasResultBody(item: { attempts: DispatchAttempt[] }): boolean {
  const attempt = latestAttempt(item);
  return Boolean(attempt?.result && attempt.result.trim().length > 0);
}

/** 汇总条目里各事项的最新状态，供进度轨渲染。 */
export function railSegments(detail: Pick<DispatchDetail, 'draftItems' | 'items'>): RailSegment[] {
  if (detail.items.length > 0) {
    return detail.items.map((item) => railSegmentOf(item));
  }
  return detail.draftItems.map(() => 'wait' as const);
}
