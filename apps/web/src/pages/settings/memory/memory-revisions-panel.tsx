import type { CSSProperties } from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { MemoryRevisionRecord } from '@openAwork/web-client';
import { BP, BS, IS } from '../shared/settings-section-styles.js';
import {
  REVISION_OPERATION_LABELS,
  REVISION_ORIGIN_LABELS,
  formatRelativeTime,
} from './memory-proposal-presentation.js';

/** 单页历史条数。 */
export const REVISION_PAGE_SIZE = 20;

const REVISION_ROW: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 6,
  padding: '8px 10px',
  borderRadius: 8,
  border: '1px solid var(--border-subtle)',
  background: 'color-mix(in srgb, var(--bg-overlay) 80%, var(--bg-base))',
};

const MUTED: CSSProperties = {
  fontSize: 10,
  color: 'var(--fg-muted)',
  fontVariantNumeric: 'tabular-nums',
};

export interface MemoryRevisionsPanelProps {
  memoryId: string;
  /** 只读：拉取该记忆的历史版本（`limit` / `offset` 可选，缺省由实现取默认值）。 */
  listRevisions: (
    memoryId: string,
    options?: { limit?: number; offset?: number },
  ) => Promise<MemoryRevisionRecord[]>;
  rollback: (revisionId: string) => Promise<{ ok: boolean; error?: string }>;
}

/** 按版本号倒序（新→旧）；追加下一页后仍保持这个顺序。 */
function sortRevisions(records: MemoryRevisionRecord[]): MemoryRevisionRecord[] {
  return records.toSorted((left, right) => right.revision - left.revision);
}

/** 追加并按 `id` 去重：翻页期间若有新版本落库，`offset` 会错位导致同一行落进相邻两页。 */
function mergeRevisions(
  previous: MemoryRevisionRecord[],
  next: MemoryRevisionRecord[],
): MemoryRevisionRecord[] {
  const seen = new Set(previous.map((record) => record.id));
  const merged = [...previous];
  for (const record of next) {
    if (!seen.has(record.id)) {
      seen.add(record.id);
      merged.push(record);
    }
  }
  return sortRevisions(merged);
}

/**
 * 展示变更前后快照；仅允许撤销最新变更，恢复该次变更前状态。
 * 回滚失败显示服务端原因，不伪造成功。
 *
 * 分页：服务端**没有**历史总数接口，因此「还有更多」只能按「本次返回条数 === 页大小」推断，
 * 页脚也不显示「共 N 条」——凭空编一个总数比不显示更糟。
 */
export function MemoryRevisionsPanel({
  memoryId,
  listRevisions,
  rollback,
}: MemoryRevisionsPanelProps) {
  const [revisions, setRevisions] = useState<MemoryRevisionRecord[]>([]);
  const [status, setStatus] = useState<'idle' | 'loading' | 'loaded' | 'error'>('idle');
  const [error, setError] = useState<string | null>(null);
  const [rollbackError, setRollbackError] = useState<string | null>(null);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loadMoreStatus, setLoadMoreStatus] = useState<'idle' | 'loading'>('idle');
  const [rollingBackId, setRollingBackId] = useState<string | null>(null);
  /** 请求代号：连续点「加载更多」或回滚后重载时，只允许最新一次响应落地。 */
  const requestSeqRef = useRef(0);

  const loadFirstPage = useCallback(() => {
    const requestSeq = requestSeqRef.current + 1;
    requestSeqRef.current = requestSeq;
    setStatus('loading');
    setError(null);
    setLoadMoreError(null);
    void listRevisions(memoryId, { limit: REVISION_PAGE_SIZE, offset: 0 })
      .then((next) => {
        if (requestSeqRef.current !== requestSeq) {
          return;
        }
        setRevisions(sortRevisions(next));
        setHasMore(next.length === REVISION_PAGE_SIZE);
        setStatus('loaded');
      })
      .catch((err: unknown) => {
        if (requestSeqRef.current !== requestSeq) {
          return;
        }
        setError(err instanceof Error ? err.message : '加载历史版本失败');
        setStatus('error');
      });
  }, [listRevisions, memoryId]);

  useEffect(() => {
    loadFirstPage();
    return () => {
      // 卸载 / 换记忆后，在途响应不得再写回状态。
      requestSeqRef.current += 1;
    };
  }, [loadFirstPage]);

  const loadMore = useCallback(() => {
    if (!hasMore || loadMoreStatus === 'loading') {
      return;
    }
    const requestSeq = requestSeqRef.current;
    setLoadMoreStatus('loading');
    setLoadMoreError(null);
    void listRevisions(memoryId, { limit: REVISION_PAGE_SIZE, offset: revisions.length })
      .then((next) => {
        if (requestSeqRef.current !== requestSeq) {
          return;
        }
        setRevisions((previous) => mergeRevisions(previous, next));
        setHasMore(next.length === REVISION_PAGE_SIZE);
        setLoadMoreStatus('idle');
      })
      .catch((err: unknown) => {
        if (requestSeqRef.current !== requestSeq) {
          return;
        }
        // 失败**不清空**已加载的历史，只就地提示。
        setLoadMoreError(err instanceof Error ? err.message : '加载更多历史失败');
        setLoadMoreStatus('idle');
      });
  }, [hasMore, listRevisions, loadMoreStatus, memoryId, revisions.length]);

  const handleRollback = (revisionId: string) => {
    setRollingBackId(revisionId);
    setRollbackError(null);
    void rollback(revisionId)
      .then((result) => {
        if (!result.ok) {
          setRollbackError(result.error ?? '回滚失败');
          return;
        }
        // 回滚会生成一条新版本，历史顺序整体变化 → 回到第一页而不是就地拼接。
        loadFirstPage();
      })
      .catch((err: unknown) => {
        setRollbackError(err instanceof Error ? err.message : '回滚或刷新历史失败');
      })
      .finally(() => setRollingBackId(null));
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }} aria-label="记忆历史版本">
      {status === 'loading' && <div style={IS}>正在加载历史版本…</div>}
      {status === 'error' && error && (
        <div
          role="alert"
          style={{
            fontSize: 11,
            color: 'var(--danger)',
            border: '1px solid color-mix(in srgb, var(--danger) 42%, var(--border-default))',
            borderRadius: 8,
            padding: '8px 10px',
          }}
        >
          历史版本加载失败：{error}
        </div>
      )}
      {status === 'loaded' && revisions.length === 0 && (
        <div style={{ fontSize: 11, color: 'var(--fg-muted)' }}>暂无历史版本</div>
      )}
      {rollbackError && (
        <div role="alert" style={{ fontSize: 11, color: 'var(--danger)', fontWeight: 600 }}>
          回滚失败：{rollbackError}
        </div>
      )}
      {status === 'loaded' &&
        revisions.map((revision) => (
          <div key={revision.id} style={REVISION_ROW}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--fg-strong)' }}>
                版本 {revision.revision}
              </span>
              <span style={MUTED}>{REVISION_OPERATION_LABELS[revision.operation]}</span>
              <span style={MUTED}>来源：{REVISION_ORIGIN_LABELS[revision.origin]}</span>
              <span style={{ ...MUTED, marginLeft: 'auto' }}>
                {formatRelativeTime(revision.createdAt)}
              </span>
            </div>
            <details>
              <summary style={{ fontSize: 11 }}>查看变更前后快照</summary>
              <pre
                style={{
                  margin: 0,
                  fontSize: 11,
                  whiteSpace: 'pre-wrap',
                  overflowWrap: 'anywhere',
                }}
              >
                {`变更前：\n${revision.before === null ? '不存在（此操作创建了记忆）' : JSON.stringify(revision.before, null, 2)}\n变更后：\n${revision.after === null ? '不存在' : JSON.stringify(revision.after, null, 2)}`}
              </pre>
            </details>
            <div style={{ fontSize: 11, color: 'var(--fg-default)' }}>
              {revision.payload === null
                ? '回滚影响：撤销创建，停用并归档该记忆，不删除历史。'
                : `回滚影响：恢复变更前的「${revision.payload.key}」及其内容、优先级、作用域和启用状态，生成新版本。`}
            </div>
            {revision.id !== revisions[0]?.id && (
              <div style={MUTED}>仅可回滚最新变更；此记录之后已有修改。</div>
            )}
            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <button
                type="button"
                style={{ ...BS, opacity: rollingBackId === revision.id ? 0.6 : 1 }}
                disabled={rollingBackId !== null || revision.id !== revisions[0]?.id}
                onClick={() => handleRollback(revision.id)}
                aria-label={`回滚版本 ${String(revision.revision)} 的变更`}
              >
                {rollingBackId === revision.id ? '回滚中…' : '回滚此次变更'}
              </button>
            </div>
          </div>
        ))}

      {loadMoreError !== null && (
        <div role="alert" style={{ fontSize: 11, color: 'var(--danger)' }}>
          加载更多失败：{loadMoreError}（已加载的历史保持不变）
        </div>
      )}

      {status === 'loaded' && hasMore && (
        <button
          type="button"
          style={{
            ...BP,
            alignSelf: 'flex-start',
            opacity: loadMoreStatus === 'loading' ? 0.6 : 1,
          }}
          disabled={loadMoreStatus === 'loading'}
          onClick={loadMore}
          aria-label="加载更多历史版本"
        >
          {loadMoreStatus === 'loading' ? '加载中…' : `加载更多（已显示 ${revisions.length} 条）`}
        </button>
      )}

      {status === 'loaded' && revisions.length > 0 && (
        <button
          type="button"
          style={{ ...BP, alignSelf: 'flex-start' }}
          onClick={() => setStatus('idle')}
        >
          收起
        </button>
      )}
    </div>
  );
}
