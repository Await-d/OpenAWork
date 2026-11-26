import { describe, expect, it } from 'vitest';
import type { Session } from '../../hooks/workspace/useSessions.js';
import type { WorkspaceSessionTreeNode } from './session-grouping.js';
import {
  SESSION_OLDER_BATCH_SIZE,
  isSessionRecentlyActive,
  resolveSessionRecencyCutoffMs,
  trimSessionRecencyRoots,
} from './session-recency.js';

/**
 * 断言一律以「本地自然日」为基准构造期望值：窗口边界是用户所在时区的昨天 00:00，
 * 硬编码 `+08:00` 或 UTC 字面量在 CI（UTC）上必挂（见 AGENTS.md「时间与时区」）。
 */
const NOW = new Date(2026, 4, 10, 15, 30);
const CUTOFF_MS = new Date(2026, 4, 9).getTime();

function makeSession(id: string, updatedAt: Date, metadata?: Record<string, unknown>): Session {
  return {
    id,
    title: id,
    updated_at: updatedAt.toISOString(),
    ...(metadata ? { metadata_json: JSON.stringify(metadata) } : {}),
  };
}

function makeNode(
  session: Session,
  children: WorkspaceSessionTreeNode<Session>[] = [],
): WorkspaceSessionTreeNode<Session> {
  return { session, children };
}

/** 窗口内（今天）的会话。 */
function todaySession(id: string, metadata?: Record<string, unknown>): Session {
  return makeSession(id, new Date(2026, 4, 10, 9, 0), metadata);
}

/** 窗口内（昨天白天）的会话。 */
function yesterdaySession(id: string): Session {
  return makeSession(id, new Date(2026, 4, 9, 8, 0));
}

/** 窗口外（前天的会话）。 */
function olderSession(id: string, daysAgo = 2): Session {
  return makeSession(id, new Date(2026, 4, 10 - daysAgo, 8, 0));
}

describe('resolveSessionRecencyCutoffMs', () => {
  it('以本地自然日计算，窗口起点是昨天 00:00', () => {
    expect(resolveSessionRecencyCutoffMs(NOW)).toBe(CUTOFF_MS);
  });

  it('跨月仍按自然日回退一天', () => {
    const firstOfMonth = new Date(2026, 5, 1, 0, 30);
    expect(resolveSessionRecencyCutoffMs(firstOfMonth)).toBe(new Date(2026, 4, 31).getTime());
  });
});

describe('isSessionRecentlyActive', () => {
  it('今天与昨天的会话都在窗口内', () => {
    expect(isSessionRecentlyActive(todaySession('a'), CUTOFF_MS)).toBe(true);
    expect(isSessionRecentlyActive(yesterdaySession('b'), CUTOFF_MS)).toBe(true);
  });

  it('前天及更早的会话在窗口外', () => {
    expect(isSessionRecentlyActive(olderSession('c'), CUTOFF_MS)).toBe(false);
  });

  it('窗口边界当时刻本身算命中（>= 而非 >）', () => {
    const boundary = makeSession('d', new Date(CUTOFF_MS));
    expect(isSessionRecentlyActive(boundary, CUTOFF_MS)).toBe(true);
  });

  it('时间不可解析时保守放行，不把会话静默藏起来', () => {
    expect(isSessionRecentlyActive({ updated_at: '' }, CUTOFF_MS)).toBe(true);
    expect(isSessionRecentlyActive({ updated_at: 'not-a-date' }, CUTOFF_MS)).toBe(true);
  });
});

describe('trimSessionRecencyRoots', () => {
  it('默认只保留昨天到今天的会话，并报告被收起的条数', () => {
    const roots = [makeNode(todaySession('today')), makeNode(olderSession('old-1'))];
    const trim = trimSessionRecencyRoots(roots, { cutoffMs: CUTOFF_MS });

    expect(trim.roots.map((node) => node.session.id)).toEqual(['today']);
    expect(trim.hiddenCount).toBe(1);
    expect(trim.nextBatchSize).toBe(1);
  });

  it('置顶会话即使很旧也始终显示', () => {
    const roots = [makeNode(todaySession('today')), makeNode(olderSession('pinned-old'))];
    const trim = trimSessionRecencyRoots(roots, {
      cutoffMs: CUTOFF_MS,
      pinnedSessionIds: ['pinned-old'],
    });

    expect(trim.roots.map((node) => node.session.id)).toEqual(['today', 'pinned-old']);
    expect(trim.hiddenCount).toBe(0);
    expect(trim.nextBatchSize).toBe(0);
  });

  it('每次放出一批（10 条），按活跃时间从新到旧取', () => {
    const roots = [
      makeNode(todaySession('today')),
      ...Array.from({ length: 25 }, (_value, index) =>
        makeNode(olderSession(`old-${String(index).padStart(2, '0')}`, 2 + index)),
      ),
    ];

    const first = trimSessionRecencyRoots(roots, { cutoffMs: CUTOFF_MS });
    expect(first.roots).toHaveLength(1);
    expect(first.hiddenCount).toBe(25);
    expect(first.nextBatchSize).toBe(SESSION_OLDER_BATCH_SIZE);

    const second = trimSessionRecencyRoots(roots, {
      cutoffMs: CUTOFF_MS,
      expandedOlderCount: SESSION_OLDER_BATCH_SIZE,
    });
    // 放出的是「最新的一批旧会话」（old-00 最接近窗口），不是最老的 10 条。
    expect(second.roots.map((node) => node.session.id)).toEqual([
      'today',
      'old-00',
      'old-01',
      'old-02',
      'old-03',
      'old-04',
      'old-05',
      'old-06',
      'old-07',
      'old-08',
      'old-09',
    ]);
    expect(second.hiddenCount).toBe(15);
    expect(second.nextBatchSize).toBe(SESSION_OLDER_BATCH_SIZE);
  });

  it('剩余不足一批时 nextBatchSize 收缩到剩余条数', () => {
    const roots = [
      ...Array.from({ length: 3 }, (_value, index) =>
        makeNode(olderSession(`old-${index}`, 2 + index)),
      ),
    ];

    const trim = trimSessionRecencyRoots(roots, {
      cutoffMs: CUTOFF_MS,
      expandedOlderCount: SESSION_OLDER_BATCH_SIZE,
    });

    expect(trim.roots).toHaveLength(3);
    expect(trim.hiddenCount).toBe(0);
    expect(trim.nextBatchSize).toBe(0);
  });

  it('子会话命中窗口而父会话很旧时保留父会话（层级不被打平）', () => {
    const parent = olderSession('parent');
    const child = todaySession('child');
    const roots = [makeNode(parent, [makeNode(child)])];

    const trim = trimSessionRecencyRoots(roots, { cutoffMs: CUTOFF_MS });

    expect(trim.roots).toHaveLength(1);
    expect(trim.roots[0]?.session.id).toBe('parent');
    expect(trim.roots[0]?.children.map((node) => node.session.id)).toEqual(['child']);
    // 父会话是被祖先链带进来的，不应当作「已放出」的旧会话重复计数。
    expect(trim.hiddenCount).toBe(0);
  });

  it('整组都很旧时返回空的渲染树，但保留完整计数供按钮使用', () => {
    const roots = [makeNode(olderSession('old-1')), makeNode(olderSession('old-2', 3))];

    const trim = trimSessionRecencyRoots(roots, { cutoffMs: CUTOFF_MS });

    expect(trim.roots).toEqual([]);
    expect(trim.hiddenCount).toBe(2);
    expect(trim.nextBatchSize).toBe(2);
  });

  it('空分组返回空结果', () => {
    expect(trimSessionRecencyRoots([], { cutoffMs: CUTOFF_MS })).toEqual({
      roots: [],
      hiddenCount: 0,
      nextBatchSize: 0,
    });
  });
});
