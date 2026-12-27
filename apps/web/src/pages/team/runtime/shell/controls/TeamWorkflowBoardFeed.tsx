/**
 * 团队工作流画布 · 全局团队动态面板
 *
 * 画布上唯一的全局面板：横跨六个层级卡片下方，两列事件网格，可按层级筛选，
 * 点击动态定位到对应层级卡片。面板高度可拖拽调整，并可打开「全部团队动态」
 * 浮层查看完整标题与摘要（数据多时不会被面板高度截断）。
 */

import {
  useMemo,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  WORKFLOW_LAYERS,
  getWorkflowLayer,
  resolveTeamDynamicEntryLayer,
  resolveWorkflowEntryDetail,
  type WorkflowLayerId,
} from './team-workflow-canvas-model.js';
import {
  filterWorkflowBoardEntries,
  type TeamWorkflowBoardModel,
} from './team-workflow-board-model.js';
import { FEED_MAX_HEIGHT, FEED_MIN_HEIGHT, FEED_WIDTH } from './team-workflow-board-geometry.js';

export interface GlobalFeedProps {
  readonly model: TeamWorkflowBoardModel;
  readonly position: { readonly x: number; readonly y: number };
  readonly height: number;
  readonly filter: WorkflowLayerId | 'all';
  readonly dragging: boolean;
  readonly onFilterChange: (filter: WorkflowLayerId | 'all') => void;
  readonly onLocate: (layerId: WorkflowLayerId) => void;
  readonly onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
  readonly onResizePointerDown: (event: ReactPointerEvent<HTMLDivElement>) => void;
  readonly onResizeKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
  readonly onResizeDoubleClick: () => void;
  readonly onOpenAll: () => void;
}

function FeedFilterChips({
  model,
  filter,
  onFilterChange,
}: {
  readonly model: TeamWorkflowBoardModel;
  readonly filter: WorkflowLayerId | 'all';
  readonly onFilterChange: (filter: WorkflowLayerId | 'all') => void;
}) {
  const presentLayers = useMemo(
    () =>
      WORKFLOW_LAYERS.filter((layer) =>
        model.entries.some((entry) => resolveTeamDynamicEntryLayer(entry) === layer.id),
      ),
    [model.entries],
  );
  return (
    <div className="team-wfb-feed__filters" role="group" aria-label="按层级筛选动态">
      <button
        type="button"
        className="team-wfb-filter"
        data-filter="all"
        aria-pressed={filter === 'all'}
        aria-label={`全部动态，共 ${model.entries.length} 条`}
        onClick={() => onFilterChange('all')}
      >
        全部
      </button>
      {presentLayers.map((layer) => {
        const count = model.entries.filter(
          (entry) => resolveTeamDynamicEntryLayer(entry) === layer.id,
        ).length;
        return (
          <button
            key={layer.id}
            type="button"
            className="team-wfb-filter"
            data-filter={layer.id}
            aria-pressed={filter === layer.id}
            aria-label={`${layer.label}，${count} 条动态`}
            onClick={() => onFilterChange(layer.id)}
          >
            {layer.label}
          </button>
        );
      })}
    </div>
  );
}

export function GlobalFeedPanel({
  model,
  position,
  height,
  filter,
  dragging,
  onFilterChange,
  onLocate,
  onPointerDown,
  onResizePointerDown,
  onResizeKeyDown,
  onResizeDoubleClick,
  onOpenAll,
}: GlobalFeedProps) {
  const entries = useMemo(
    () => filterWorkflowBoardEntries(model.entries, filter),
    [filter, model.entries],
  );
  return (
    <article
      className={`team-wfb-card team-wfb-panel team-wfb-tone-lilac team-wfb-feed-global${dragging ? ' is-dragging' : ''}`}
      data-card-id="feed"
      style={{ left: position.x, top: position.y, width: FEED_WIDTH, height }}
    >
      <header className="team-wfb-panel__head" data-wfb-drag-handle onPointerDown={onPointerDown}>
        <span className="team-wfb-panel__dot" aria-hidden="true" />
        <h3 className="team-wfb-panel__title">团队动态</h3>
        <span className="team-wfb-panel__count">{model.entries.length}</span>
        <span className="team-wfb-panel__hint">全局事件流 · 最新在前 · 点击动态定位层级</span>
        <button
          type="button"
          className="team-wfb-panel__expand"
          aria-label="查看全部团队动态"
          onClick={onOpenAll}
        >
          查看全部
        </button>
        <span className="team-wfb-panel__grip" aria-hidden="true">
          ⠿
        </span>
      </header>
      <FeedFilterChips model={model} filter={filter} onFilterChange={onFilterChange} />
      <div className="team-wfb-feed__list team-wfb-feed__list--global" aria-label="团队动态列表">
        {entries.length === 0 ? (
          <div className="team-wfb-feed__empty">暂无团队动态</div>
        ) : (
          entries.map((entry) => {
            const layerId = resolveTeamDynamicEntryLayer(entry);
            const layerLabel = layerId
              ? getWorkflowLayer(layerId).label
              : entry.layerLabel || '团队';
            return (
              <button
                key={entry.id}
                type="button"
                className="team-wfb-feed__item"
                data-tone={entry.tone}
                data-node-id={layerId ?? undefined}
                disabled={!layerId}
                onClick={() => {
                  if (layerId) {
                    onLocate(layerId);
                  }
                }}
              >
                <span className="team-wfb-feed__dot" aria-hidden="true" />
                <span className="team-wfb-feed__body">
                  <span className="team-wfb-feed__meta">
                    <time>{entry.timeLabel}</time>
                    <span className="team-wfb-chip" data-layer={layerId ?? undefined}>
                      {layerLabel}
                    </span>
                    <span className="team-wfb-feed__type">{entry.eventLabel}</span>
                  </span>
                  <strong className="team-wfb-feed__title" title={entry.title}>
                    {entry.title}
                    {entry.count > 1 ? ` ×${entry.count}` : ''}
                  </strong>
                  <span className="team-wfb-feed__summary" title={entry.summary}>
                    {entry.summary}
                  </span>
                </span>
              </button>
            );
          })
        )}
      </div>
      <div
        className="team-wfb-feed-resize"
        role="separator"
        aria-orientation="horizontal"
        aria-label="调整团队动态面板高度"
        aria-valuemin={FEED_MIN_HEIGHT}
        aria-valuemax={FEED_MAX_HEIGHT}
        aria-valuenow={Math.round(height)}
        tabIndex={0}
        title="拖动调整高度，双击恢复默认"
        onPointerDown={onResizePointerDown}
        onKeyDown={onResizeKeyDown}
        onDoubleClick={onResizeDoubleClick}
      />
    </article>
  );
}

export interface AllTeamDynamicsDialogProps {
  readonly model: TeamWorkflowBoardModel;
  readonly filter: WorkflowLayerId | 'all';
  readonly onFilterChange: (filter: WorkflowLayerId | 'all') => void;
  readonly onLocate: (layerId: WorkflowLayerId) => void;
  readonly onClose: () => void;
}

/** 全部团队动态浮层：完整展示所有条目的标题与摘要，可筛选、点击定位并关闭。 */
export function AllTeamDynamicsDialog({
  model,
  filter,
  onFilterChange,
  onLocate,
  onClose,
}: AllTeamDynamicsDialogProps) {
  const [query, setQuery] = useState('');
  const entries = useMemo(() => {
    const filtered = filterWorkflowBoardEntries(model.entries, filter);
    const keyword = query.trim().toLowerCase();
    if (!keyword) {
      return filtered;
    }
    return filtered.filter((entry) => {
      const layerId = resolveTeamDynamicEntryLayer(entry);
      const layerLabel = layerId ? getWorkflowLayer(layerId).label : entry.layerLabel;
      return [
        entry.title,
        entry.summary,
        entry.detail ?? '',
        entry.eventLabel,
        layerLabel,
        entry.timeLabel,
      ]
        .join('\n')
        .toLowerCase()
        .includes(keyword);
    });
  }, [filter, model.entries, query]);
  return (
    <div
      className="team-wfb-all-feed-backdrop"
      role="presentation"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <section
        className="team-wfb-all-feed"
        role="dialog"
        aria-modal="true"
        aria-label="全部团队动态"
      >
        <header className="team-wfb-all-feed__head">
          <div>
            <h3>全部团队动态</h3>
            <span>
              共 {model.entries.length} 条 · 当前显示 {entries.length} 条
            </span>
          </div>
          <button
            type="button"
            className="team-wfb-icon-btn"
            aria-label="关闭全部团队动态"
            onClick={onClose}
          >
            ×
          </button>
        </header>
        <FeedFilterChips model={model} filter={filter} onFilterChange={onFilterChange} />
        <div className="team-wfb-all-feed__search">
          <input
            type="search"
            value={query}
            placeholder="搜索动态标题、摘要、层级或时间…"
            aria-label="搜索团队动态"
            onChange={(event) => setQuery(event.target.value)}
          />
          {query ? (
            <button type="button" className="team-wfb-filter" onClick={() => setQuery('')}>
              清空
            </button>
          ) : null}
        </div>
        <div className="team-wfb-all-feed__list" aria-label="全部团队动态列表">
          {entries.length === 0 ? (
            <div className="team-wfb-feed__empty">
              {query.trim() ? '没有匹配的团队动态' : '暂无团队动态'}
            </div>
          ) : (
            entries.map((entry) => {
              const layerId = resolveTeamDynamicEntryLayer(entry);
              const layerLabel = layerId
                ? getWorkflowLayer(layerId).label
                : entry.layerLabel || '团队';
              const detail = resolveWorkflowEntryDetail(entry);
              return (
                <button
                  key={entry.id}
                  type="button"
                  className="team-wfb-feed__item team-wfb-all-feed__item"
                  data-tone={entry.tone}
                  data-node-id={layerId ?? undefined}
                  disabled={!layerId}
                  onClick={() => {
                    if (layerId) {
                      onLocate(layerId);
                      onClose();
                    }
                  }}
                >
                  <span className="team-wfb-feed__dot" aria-hidden="true" />
                  <span className="team-wfb-feed__body">
                    <span className="team-wfb-feed__meta">
                      <time>{entry.timeLabel}</time>
                      <span className="team-wfb-chip" data-layer={layerId ?? undefined}>
                        {layerLabel}
                      </span>
                      <span className="team-wfb-feed__type">{entry.eventLabel}</span>
                    </span>
                    <strong className="team-wfb-feed__title">
                      {entry.title}
                      {entry.count > 1 ? ` ×${entry.count}` : ''}
                    </strong>
                    <span className="team-wfb-all-feed__summary">{entry.summary}</span>
                    {detail ? <span className="team-wfb-all-feed__detail">{detail}</span> : null}
                    {entry.actions && entry.actions.length > 0 ? (
                      <span className="team-wfb-all-feed__actions">
                        {entry.actions.map((action, index) => (
                          <span key={`${entry.id}-action-${index}`} className="team-wfb-chip">
                            {action}
                          </span>
                        ))}
                      </span>
                    ) : null}
                  </span>
                </button>
              );
            })
          )}
        </div>
      </section>
    </div>
  );
}
