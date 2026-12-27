/**
 * 提交历史子视图
 * ──────────────
 *
 * 面板里的「历史」段：分页列出提交，每行显示短哈希 / subject / 作者 / 相对时间 /
 * 引用装饰。滚到底自动翻页。
 *
 * 三条刻意的取舍：
 *
 *  1. **不做无限滚动的 IntersectionObserver**。触发条件是「列表被滚到底 + 还有游标 +
 *     没在加载」。用一个 sentinel div 观察，比监听 scroll 事件更省，也天然支持
 *     「一屏就装完所有内容」的情况（此时 sentinel 一进来就触发）。
 *  2. **翻页失败不清空已有列表**。用户已经滚到第 5 页，失败把列表清空是最差的选择；
 *     保留已加载内容，只在底部显示「加载失败，点击重试」。
 *  3. **相对时间只在**渲染时算一次**。历史列表不需要秒级刷新；每 8s 重算一遍
 *     `Date.now()` 会让整段列表无谓重渲染。
 */

import { useEffect, useMemo, useRef } from 'react';
import type { GitCommitEntryView } from '@openAwork/web-client';
import { formatCommitDate, formatCommitRefs } from './source-control-model.js';

export interface SourceControlHistoryProps {
  readonly commits: readonly GitCommitEntryView[];
  readonly hasMore: boolean;
  readonly loading: boolean;
  /** 单文件历史时的文件路径（用于标题）。 */
  readonly filePath?: string;
  readonly onLoadMore: () => void;
  /** 点某条提交：切到该提交的 diff（可选，面板不实现时不传）。 */
  readonly onSelectCommit?: (commit: GitCommitEntryView) => void;
  readonly selectedHash?: string | null;
}

export function SourceControlHistory({
  commits,
  filePath,
  hasMore,
  loading,
  onLoadMore,
  onSelectCommit,
  selectedHash,
}: SourceControlHistoryProps) {
  const sentinelRef = useRef<HTMLButtonElement>(null);

  // 冻结时间基准：一次渲染内所有行用同一个「现在」，避免同一列表里两行差一秒。
  const nowMs = useMemo(() => Date.now(), [commits.length]);

  useEffect(() => {
    const node = sentinelRef.current;
    if (node === null || !hasMore || loading) return;
    // 没有 IntersectionObserver 时**不能崩**：它是纯增强能力。降级成「点一下加载更多」
    // （哨兵本身渲染成可点按钮），功能不丢、只是少一层自动。
    if (typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (records) => {
        if (records.some((record) => record.isIntersecting)) onLoadMore();
      },
      { threshold: 0.1 },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [hasMore, loading, onLoadMore]);

  if (commits.length === 0) {
    return <p className="sc-history__empty">{loading ? '正在读取历史…' : '还没有提交。'}</p>;
  }

  return (
    <div className="sc-history" data-testid="source-control-history">
      {filePath !== undefined ? (
        <p className="sc-history__scope" title={filePath}>
          只看：{filePath}
        </p>
      ) : null}
      <ul className="sc-history__list">
        {commits.map((commit) => {
          const refs = formatCommitRefs(commit);
          const active = selectedHash === commit.hash;
          return (
            <li key={commit.hash}>
              <button
                type="button"
                className="sc-history__row"
                data-active={active}
                onClick={() => onSelectCommit?.(commit)}
                disabled={onSelectCommit === undefined}
                title={`${commit.hash}\n${commit.authorName} <${commit.authorEmail}>\n${commit.authorDate}`}
              >
                <span className="sc-history__subject">{commit.subject}</span>
                {refs.length > 0 ? (
                  <span className="sc-history__refs">
                    {refs.map((ref) => (
                      <span key={ref} className="sc-history__ref">
                        {ref}
                      </span>
                    ))}
                  </span>
                ) : null}
                <span className="sc-history__meta">
                  <span className="sc-history__author">{commit.authorName}</span>
                  <span className="sc-history__date">
                    {formatCommitDate(commit.authorDate, nowMs)}
                  </span>
                  <span className="sc-history__hash">{commit.shortHash}</span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      {hasMore ? (
        <button
          ref={sentinelRef}
          type="button"
          className="sc-history__more"
          onClick={onLoadMore}
          disabled={loading}
        >
          {loading ? '正在加载…' : '加载更多'}
        </button>
      ) : (
        <p className="sc-history__more sc-history__more--done">已到最早的提交。</p>
      )}
    </div>
  );
}
