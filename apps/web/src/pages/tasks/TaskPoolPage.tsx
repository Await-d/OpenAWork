import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import { formatServerDateTime } from '@openAwork/shared';
import type { TaskPoolItemView, TaskPoolKind, TaskPoolStatusBucket } from '@openAwork/web-client';
import {
  filterTaskPoolItems,
  TASK_POOL_KIND_OPTIONS,
  TASK_POOL_STATUS_OPTIONS,
  taskPoolItemKey,
  taskPoolKindLabel,
  taskPoolStatusLabel,
} from './task-pool-model.js';
import { useTaskPool } from './use-task-pool.js';
import './task-pool-page.css';

function shortId(value: string): string {
  return value.length > 10 ? `${value.slice(0, 8)}…` : value;
}

function TaskPoolDetail({
  item,
  onClose,
  onOpenSession,
  onOpenDispatch,
}: {
  readonly item: TaskPoolItemView | null;
  readonly onClose: () => void;
  readonly onOpenSession: (sessionId: string) => void;
  readonly onOpenDispatch: (dispatchId: string) => void;
}) {
  if (!item) {
    return (
      <aside className="task-pool-detail task-pool-detail--empty" aria-label="任务详情">
        选择左侧任务查看详情。
      </aside>
    );
  }
  return (
    <aside className="task-pool-detail" aria-label="任务详情">
      <div className="task-pool-detail__head">
        <span className="task-pool-kind" data-kind={item.kind}>
          {taskPoolKindLabel(item.kind)}
        </span>
        <button
          aria-label="关闭详情"
          className="task-pool-detail__close"
          onClick={onClose}
          type="button"
        >
          ×
        </button>
      </div>
      <h2 className="task-pool-detail__title">{item.title}</h2>
      <div className="task-pool-detail__meta">
        <span className="task-pool-status" data-status={item.status}>
          {taskPoolStatusLabel(item.status)}
        </span>
        <span className="task-pool-detail__raw">{item.rawStatus}</span>
        <span title={item.id}>ID：{shortId(item.id)}</span>
        <span>更新：{formatServerDateTime(item.updatedAt)}</span>
      </div>

      {item.resultPreview ? (
        <section className="task-pool-detail__section">
          <h3>结果摘要</h3>
          <p>{item.resultPreview}</p>
        </section>
      ) : null}

      {item.dependsOn.length > 0 ? (
        <section className="task-pool-detail__section">
          <h3>依赖</h3>
          <ul>
            {item.dependsOn.map((dependency) => (
              <li key={dependency}>{shortId(dependency)}</li>
            ))}
          </ul>
        </section>
      ) : null}

      {item.ownedPaths.length > 0 ? (
        <section className="task-pool-detail__section">
          <h3>负责路径</h3>
          <ul>
            {item.ownedPaths.map((path) => (
              <li key={path}>
                <code>{path}</code>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <div className="task-pool-detail__actions">
        {item.sessionId ? (
          <button
            className="task-pool-action task-pool-action--primary"
            onClick={() => onOpenSession(item.sessionId ?? '')}
            type="button"
          >
            打开会话
          </button>
        ) : null}
        {item.kind === 'dispatch' ? (
          <button
            className="task-pool-action"
            onClick={() => onOpenDispatch(item.id)}
            type="button"
          >
            打开派工单
          </button>
        ) : null}
        {item.parentSessionId && item.parentSessionId !== item.sessionId ? (
          <button
            className="task-pool-action"
            onClick={() => onOpenSession(item.parentSessionId ?? '')}
            type="button"
          >
            打开父会话
          </button>
        ) : null}
      </div>
    </aside>
  );
}

export default function TaskPoolPage() {
  const navigate = useNavigate();
  const [kind, setKind] = useState<TaskPoolKind | undefined>(undefined);
  const [status, setStatus] = useState<TaskPoolStatusBucket | undefined>(undefined);
  const [search, setSearch] = useState('');
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const pool = useTaskPool({ kind, status });
  const visibleItems = useMemo(() => filterTaskPoolItems(pool.items, search), [pool.items, search]);
  // 详情按 key 从最新列表派生，避免刷新 / 加载更多后继续展示旧的条目快照。
  const selected = useMemo(
    () =>
      selectedKey
        ? (pool.items.find((item) => taskPoolItemKey(item) === selectedKey) ?? null)
        : null,
    [pool.items, selectedKey],
  );

  useEffect(() => {
    if (!selectedKey || pool.loading) return;
    if (!pool.items.some((item) => taskPoolItemKey(item) === selectedKey)) {
      setSelectedKey(null);
    }
  }, [pool.items, pool.loading, selectedKey]);

  return (
    <div className="task-pool-page">
      <header className="page-header">
        <div>
          <h1 className="page-title">任务池</h1>
          <p className="task-pool-subtitle">
            handoff / 子代理 / 派工单的只读聚合视图；不改变底层状态机与写入路径。
          </p>
        </div>
        <div className="task-pool-counts" aria-label="来源计数">
          <span>交接 {pool.counts.handoff}</span>
          <span>子代理 {pool.counts.subagent}</span>
          <span>派工单 {pool.counts.dispatch}</span>
        </div>
      </header>

      <div className="task-pool-toolbar">
        <div className="task-pool-filter-group" role="group" aria-label="来源筛选">
          <button
            aria-pressed={kind === undefined}
            className="task-pool-filter"
            onClick={() => setKind(undefined)}
            type="button"
          >
            全部
          </button>
          {TASK_POOL_KIND_OPTIONS.map((option) => (
            <button
              aria-pressed={kind === option}
              className="task-pool-filter"
              key={option}
              onClick={() => setKind(option)}
              type="button"
            >
              {taskPoolKindLabel(option)}
            </button>
          ))}
        </div>
        <select
          aria-label="状态筛选"
          className="task-pool-select"
          onChange={(event) =>
            setStatus(
              event.target.value === '' ? undefined : (event.target.value as TaskPoolStatusBucket),
            )
          }
          value={status ?? ''}
        >
          <option value="">全部状态</option>
          {TASK_POOL_STATUS_OPTIONS.map((option) => (
            <option key={option} value={option}>
              {taskPoolStatusLabel(option)}
            </option>
          ))}
        </select>
        <input
          aria-label="搜索任务"
          className="task-pool-search"
          onChange={(event) => setSearch(event.target.value)}
          placeholder="搜索标题 / ID / 路径…"
          type="search"
          value={search}
        />
        <button className="task-pool-action" onClick={pool.refresh} type="button">
          刷新
        </button>
      </div>

      {pool.error ? (
        <div className="task-pool-error" role="alert">
          <span>{pool.error}</span>
          <button className="task-pool-action" onClick={pool.refresh} type="button">
            重试
          </button>
        </div>
      ) : null}

      <div className="task-pool-layout">
        <section aria-label="任务列表" className="task-pool-list-wrap">
          {pool.loading ? (
            <div className="task-pool-state">正在加载任务池…</div>
          ) : visibleItems.length === 0 ? (
            <div className="task-pool-state">
              {pool.items.length === 0 ? '还没有任务记录。' : '没有匹配当前搜索的任务。'}
            </div>
          ) : (
            <ul className="task-pool-list">
              {visibleItems.map((item) => {
                const itemKey = taskPoolItemKey(item);
                const active = selectedKey === itemKey;
                return (
                  <li key={itemKey}>
                    <button
                      aria-current={active ? 'true' : undefined}
                      className="task-pool-row"
                      onClick={() => setSelectedKey(itemKey)}
                      type="button"
                    >
                      <span className="task-pool-kind" data-kind={item.kind}>
                        {taskPoolKindLabel(item.kind)}
                      </span>
                      <span className="task-pool-row__main">
                        <span className="task-pool-row__title">{item.title}</span>
                        <span className="task-pool-row__meta">
                          {shortId(item.id)}
                          {item.sessionId ? ` · 会话 ${shortId(item.sessionId)}` : ''}
                          {` · ${formatServerDateTime(item.updatedAt)}`}
                        </span>
                      </span>
                      <span className="task-pool-status" data-status={item.status}>
                        {taskPoolStatusLabel(item.status)}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {pool.nextCursor ? (
            <button
              className="task-pool-more"
              disabled={pool.loadingMore}
              onClick={pool.loadMore}
              type="button"
            >
              {pool.loadingMore ? '加载中…' : '加载更多'}
            </button>
          ) : null}
        </section>

        <TaskPoolDetail
          item={selected}
          onClose={() => setSelectedKey(null)}
          onOpenDispatch={(dispatchId) => navigate(`/dispatches/${dispatchId}`)}
          onOpenSession={(sessionId) => navigate(`/chat/${sessionId}`)}
        />
      </div>
    </div>
  );
}
