/**
 * 团队工作流画布 · 浮层面板
 *
 * 所有详情都走画布上方的绝对定位浮层（不参与布局流，不再挤压对话区）：
 *   - 错误诊断简报（头部的失败药丸 / 失败节点进入）
 *   - 节点详情（点击画布节点）
 *   - 团队动态时间线（点击动态药丸 / ticker）
 *
 * 浮层不只是标题 + 摘要：把统计、关联交接、会话实例、失败元数据、动态详情与
 * 建议动作都摊开，让用户不切 tab 也能看清「现在发生了什么、卡在哪、下一步是什么」。
 */

import { useState } from 'react';
import type { TeamDynamicEntry } from './team-dynamic-events.js';
import type { WorkflowBoardMessage } from './team-workflow-board-model.js';
import {
  WORKFLOW_DIAGNOSTIC_ITEM_LIMIT,
  WORKFLOW_LAYERS,
  formatWorkflowHandoffTime,
  getWorkflowLayer,
  resolveTeamDynamicEntryLayer,
  resolveWorkflowEntryDetail,
  sumTeamDynamicEntryCounts,
  type WorkflowDiagnosticsModel,
  type WorkflowErrorGroup,
  type WorkflowFailureItem,
  type WorkflowLayerId,
  type WorkflowNodeHandoff,
  type WorkflowNodeModel,
  type WorkflowNodeSession,
} from './team-workflow-canvas-model.js';
import './team-workflow-canvas-overlays.css';

const NODE_HANDOFF_PREVIEW_LIMIT = 6;
const NODE_SESSION_PREVIEW_LIMIT = 4;

interface OverlayCloseButtonProps {
  readonly label: string;
  readonly onClick: () => void;
}

function OverlayCloseButton({ label, onClick }: OverlayCloseButtonProps) {
  return (
    <button type="button" className="team-wf-icon-btn" aria-label={label} onClick={onClick}>
      <svg
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        aria-hidden="true"
      >
        <path d="m6 6 12 12M18 6 6 18" strokeLinecap="round" />
      </svg>
    </button>
  );
}

function shortId(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length <= 12) {
    return trimmed;
  }
  return `${trimmed.slice(0, 10)}…`;
}

function resolveLayerLabel(entry: TeamDynamicEntry): {
  readonly layerId: WorkflowLayerId | null;
  readonly layerLabel: string;
} {
  const layerId = resolveTeamDynamicEntryLayer(entry);
  const layer = layerId ? getWorkflowLayer(layerId) : null;
  return {
    layerId,
    layerLabel: layer?.label ?? entry.layerLabel ?? '团队',
  };
}

interface WorkflowStat {
  readonly label: string;
  readonly value: string | number;
  readonly tone?: 'default' | 'danger' | 'info' | 'success' | 'warning';
}

function WorkflowStatGrid({ stats }: { readonly stats: readonly WorkflowStat[] }) {
  return (
    <div className="team-wf-stats">
      {stats.map((stat) => (
        <div key={stat.label} className="team-wf-stat" data-tone={stat.tone ?? 'default'}>
          <strong className="team-wf-stat__value">{stat.value}</strong>
          <span className="team-wf-stat__label">{stat.label}</span>
        </div>
      ))}
    </div>
  );
}

interface WorkflowFailureCardProps {
  readonly item: WorkflowFailureItem;
  readonly dismissingHandoffIds: readonly string[];
  readonly onDismissFailed?: (handoffIds: readonly string[]) => void;
}

function WorkflowFailureCard({
  item,
  dismissingHandoffIds,
  onDismissFailed,
}: WorkflowFailureCardProps) {
  const dismissing = dismissingHandoffIds.includes(item.handoffId);
  const timeLabel = item.updatedAt ? formatWorkflowHandoffTime(item.updatedAt) : null;
  const showSummary = Boolean(item.summary && item.summary !== item.message);
  const tags: string[] = [];
  if ((item.retryCount ?? 0) > 0) {
    tags.push(`重试 ×${item.retryCount}`);
  }
  if (item.recoverable) {
    tags.push('可恢复');
  }
  if (item.dismissable) {
    tags.push('可关闭');
  }
  if (item.paused) {
    tags.push('已暂停');
  }
  return (
    <article className="team-wf-failure" data-dismissable={item.dismissable ? 'true' : undefined}>
      <div className="team-wf-failure__head">
        <span className="team-wf-failure__layer">[{item.layerLabel}]</span>
        {item.fromLayerLabel && item.toLayerLabel ? (
          <span className="team-wf-failure__route">
            {item.fromLayerLabel} → {item.toLayerLabel}
          </span>
        ) : null}
        <span className="team-wf-failure__state">失败</span>
        {timeLabel ? <time className="team-wf-failure__time">{timeLabel}</time> : null}
      </div>
      <p className="team-wf-failure__message">{item.message}</p>
      {showSummary ? <p className="team-wf-failure__summary">请求摘要：{item.summary}</p> : null}
      {tags.length > 0 || item.sessionId || item.dismissable ? (
        <div className="team-wf-failure__foot">
          <div className="team-wf-failure__tags">
            {tags.map((tag) => (
              <span key={tag} className="team-wf-tag">
                {tag}
              </span>
            ))}
            {item.sessionId ? (
              <span className="team-wf-tag team-wf-mono">会话 {shortId(item.sessionId)}</span>
            ) : null}
          </div>
          {item.dismissable && onDismissFailed ? (
            <button
              type="button"
              className="team-wf-dismiss"
              disabled={dismissing}
              aria-label={`关闭失败项 ${item.handoffId}`}
              onClick={() => onDismissFailed([item.handoffId])}
            >
              {dismissing ? '关闭中…' : '关闭'}
            </button>
          ) : null}
        </div>
      ) : null}
    </article>
  );
}

interface WorkflowDiagnosticsGroupProps {
  readonly group: WorkflowErrorGroup;
  readonly dismissingHandoffIds: readonly string[];
  readonly onDismissFailed?: (handoffIds: readonly string[]) => void;
}

function WorkflowDiagnosticsGroup({
  group,
  dismissingHandoffIds,
  onDismissFailed,
}: WorkflowDiagnosticsGroupProps) {
  const [showAll, setShowAll] = useState(false);
  const hiddenItems = group.items.slice(WORKFLOW_DIAGNOSTIC_ITEM_LIMIT);
  const hiddenDismissableIds = hiddenItems
    .filter((item) => item.dismissable)
    .map((item) => item.handoffId);
  const visibleItems = showAll ? group.items : group.items.slice(0, WORKFLOW_DIAGNOSTIC_ITEM_LIMIT);
  const retryableCount = group.items.filter((item) => item.recoverable).length;
  const dismissableCount = group.items.filter((item) => item.dismissable).length;
  return (
    <div className="team-wf-diag-group">
      <div className="team-wf-diag-group__head">
        <span className="team-wf-diag-group__icon" aria-hidden="true">
          {group.icon}
        </span>
        <strong>{group.label}</strong>
        <span className="team-wf-diag-group__count">{group.items.length} 项</span>
      </div>
      {retryableCount > 0 || dismissableCount > 0 ? (
        <div className="team-wf-diag-group__meta">
          {retryableCount > 0 ? <span>可恢复 {retryableCount}</span> : null}
          {dismissableCount > 0 ? <span>可关闭 {dismissableCount}</span> : null}
        </div>
      ) : null}
      <div className="team-wf-diag-group__items">
        {visibleItems.map((item) => (
          <WorkflowFailureCard
            key={`${group.category}-${item.handoffId}`}
            item={item}
            dismissingHandoffIds={dismissingHandoffIds}
            onDismissFailed={onDismissFailed}
          />
        ))}
      </div>
      {hiddenItems.length > 0 ? (
        <div className="team-wf-diag-overflow">
          <button
            type="button"
            className="team-wf-link-btn"
            aria-expanded={showAll}
            aria-label={
              showAll
                ? `收起其余 ${hiddenItems.length} 项失败项`
                : `展开其余 ${hiddenItems.length} 项失败项`
            }
            onClick={() => setShowAll((value) => !value)}
          >
            {showAll ? '收起' : `展开其余 ${hiddenItems.length} 项`}
          </button>
          {!showAll ? <span>切换到「任务」标签页查看完整列表</span> : null}
          {hiddenDismissableIds.length > 0 && onDismissFailed ? (
            <button
              type="button"
              className="team-wf-dismiss"
              aria-label={`关闭其余 ${hiddenDismissableIds.length} 项失败项`}
              onClick={() => onDismissFailed(hiddenDismissableIds)}
            >
              关闭其余 {hiddenDismissableIds.length} 项
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

interface WorkflowDiagnosticsActionsProps {
  readonly groups: readonly WorkflowErrorGroup[];
  readonly dismissingHandoffIds: readonly string[];
  readonly onDismissFailed?: (handoffIds: readonly string[]) => void;
  readonly onRetryFailed?: () => void;
  readonly retrying: boolean;
  readonly canRetry: boolean;
  readonly dismissableIds: readonly string[];
}

function WorkflowDiagnosticsActions({
  groups,
  dismissingHandoffIds,
  onDismissFailed,
  onRetryFailed,
  retrying,
  canRetry,
  dismissableIds,
}: WorkflowDiagnosticsActionsProps) {
  return (
    <>
      {groups.map((group) => (
        <WorkflowDiagnosticsGroup
          key={group.category}
          group={group}
          dismissingHandoffIds={dismissingHandoffIds}
          onDismissFailed={onDismissFailed}
        />
      ))}
      {(onRetryFailed && canRetry) || (onDismissFailed && dismissableIds.length > 0) ? (
        <div className="team-wf-diag-actions">
          {onRetryFailed && canRetry ? (
            <button
              type="button"
              className="team-wf-btn-primary"
              disabled={retrying}
              aria-label="一键重试失败任务"
              onClick={onRetryFailed}
            >
              {retrying ? '重试中…' : '↻ 一键重试'}
            </button>
          ) : null}
          {onDismissFailed && dismissableIds.length > 0 ? (
            <button
              type="button"
              className="team-wf-btn-ghost"
              aria-label="关闭全部可关闭失败项"
              onClick={() => onDismissFailed(dismissableIds)}
            >
              关闭全部
            </button>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

export interface WorkflowDiagnosticsOverlayProps {
  readonly diagnostics: WorkflowDiagnosticsModel;
  readonly dismissingHandoffIds: readonly string[];
  readonly onDismissFailed?: (handoffIds: readonly string[]) => void;
  readonly onRetryFailed?: () => void;
  readonly retrying: boolean;
  readonly canRetry: boolean;
  readonly onClose: () => void;
}

export function WorkflowDiagnosticsOverlay({
  diagnostics,
  dismissingHandoffIds,
  onDismissFailed,
  onRetryFailed,
  retrying,
  canRetry,
  onClose,
}: WorkflowDiagnosticsOverlayProps) {
  const latestFailureLabel = diagnostics.latestFailureAt
    ? formatWorkflowHandoffTime(diagnostics.latestFailureAt)
    : null;
  const stats: WorkflowStat[] = [
    { label: '失败任务', value: diagnostics.totalFailed, tone: 'danger' },
    { label: '涉及层级', value: diagnostics.failedLayerCount },
    { label: '可恢复', value: diagnostics.retryableCount, tone: 'info' },
    { label: '可关闭', value: diagnostics.dismissableCount },
  ];
  return (
    <div
      className="team-wf-overlay"
      role="dialog"
      aria-label="错误诊断简报"
      data-wf-overlay="diagnostics"
    >
      <div className="team-wf-overlay__head">
        <div className="team-wf-overlay__title">
          <span className="team-wf-overlay__icon" data-status="failed" aria-hidden="true">
            !
          </span>
          <div className="team-wf-overlay__heading">
            <h2 className="team-wf-overlay__title-text">错误诊断简报</h2>
            <span className="team-wf-overlay__sub">
              {diagnostics.totalFailed} 个任务失败
              {latestFailureLabel ? ` · 最近失败 ${latestFailureLabel}` : ''}
            </span>
          </div>
        </div>
        <OverlayCloseButton label="关闭错误诊断简报" onClick={onClose} />
      </div>
      <div className="team-wf-overlay__body">
        <WorkflowStatGrid stats={stats} />
        <WorkflowDiagnosticsActions
          groups={diagnostics.groups}
          dismissingHandoffIds={dismissingHandoffIds}
          onDismissFailed={onDismissFailed}
          onRetryFailed={onRetryFailed}
          retrying={retrying}
          canRetry={canRetry}
          dismissableIds={diagnostics.dismissableHandoffIds}
        />
      </div>
      <div className="team-wf-overlay__foot team-wf-overlay__foot--note">
        「关闭」只从当前简报移除失败项，不改变任务状态；「一键重试」会重新派发可恢复的失败任务。
      </div>
    </div>
  );
}

function nodeStatusGlyph(node: WorkflowNodeModel): string {
  switch (node.status) {
    case 'done':
      return '✓';
    case 'failed':
      return '!';
    case 'running':
      return '…';
    case 'waiting':
      return '◌';
    default:
      return '·';
  }
}

function WorkflowHandoffCard({
  handoff,
  showFailureReason,
}: {
  readonly handoff: WorkflowNodeHandoff;
  readonly showFailureReason: boolean;
}) {
  const timeLabel = formatWorkflowHandoffTime(handoff.updatedAt);
  const tags: string[] = [];
  if (handoff.retryCount > 0) {
    tags.push(`重试 ×${handoff.retryCount}`);
  }
  if (handoff.paused) {
    tags.push('已暂停');
  }
  if (handoff.recoverableFailure) {
    tags.push('可恢复');
  }
  if (handoff.dismissableFailure) {
    tags.push('可关闭');
  }
  return (
    <li className="team-wf-handoff" data-state={handoff.state} data-direction={handoff.direction}>
      <div className="team-wf-handoff__top">
        <span className="team-wf-handoff__direction">
          {handoff.direction === 'inbound' ? '入站' : '出站'}
        </span>
        <span className="team-wf-handoff__route">
          {handoff.fromLayerLabel} → {handoff.toLayerLabel}
        </span>
        <span className="team-wf-handoff__state">{handoff.stateLabel}</span>
        <time className="team-wf-handoff__time">{timeLabel}</time>
      </div>
      {handoff.summary ? <p className="team-wf-handoff__summary">{handoff.summary}</p> : null}
      {showFailureReason && handoff.failureReason ? (
        <p className="team-wf-handoff__failure">{handoff.failureReason}</p>
      ) : null}
      {tags.length > 0 || handoff.sessionId ? (
        <div className="team-wf-handoff__meta">
          {tags.map((tag) => (
            <span key={tag} className="team-wf-tag">
              {tag}
            </span>
          ))}
          {handoff.sessionId ? (
            <span className="team-wf-tag team-wf-mono">会话 {shortId(handoff.sessionId)}</span>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

function WorkflowSessionCard({ session }: { readonly session: WorkflowNodeSession }) {
  return (
    <li className="team-wf-session" data-state={session.state}>
      <span className="team-wf-session__dot" aria-hidden="true" />
      <div className="team-wf-session__body">
        <div className="team-wf-session__top">
          <strong>{session.label}</strong>
          <span className="team-wf-session__state">{session.stateLabel}</span>
        </div>
        <div className="team-wf-session__meta">
          {session.substateLabel ? <span>{session.substateLabel}</span> : null}
          {session.title && session.title !== session.label ? <span>{session.title}</span> : null}
          <span className="team-wf-mono">{shortId(session.sessionId)}</span>
        </div>
      </div>
    </li>
  );
}

export interface WorkflowNodeInspectorOverlayProps {
  readonly node: WorkflowNodeModel;
  readonly messages: readonly WorkflowBoardMessage[];
  readonly align: 'left' | 'right';
  readonly groups: readonly WorkflowErrorGroup[];
  readonly dismissableIds: readonly string[];
  readonly dismissingHandoffIds: readonly string[];
  readonly onDismissFailed?: (handoffIds: readonly string[]) => void;
  readonly onRetryFailed?: () => void;
  readonly retrying: boolean;
  readonly canRetry: boolean;
  readonly onOpenTimeline: () => void;
  readonly onClose: () => void;
}

export function WorkflowNodeInspectorOverlay({
  node,
  messages,
  align,
  groups,
  dismissableIds,
  dismissingHandoffIds,
  onDismissFailed,
  onRetryFailed,
  retrying,
  canRetry,
  onOpenTimeline,
  onClose,
}: WorkflowNodeInspectorOverlayProps) {
  const previewHandoffs = node.handoffs.slice(0, NODE_HANDOFF_PREVIEW_LIMIT);
  const hiddenHandoffCount = Math.max(0, node.handoffs.length - previewHandoffs.length);
  const previewSessions = node.sessions.slice(0, NODE_SESSION_PREVIEW_LIMIT);
  const hiddenSessionCount = Math.max(0, node.sessions.length - previewSessions.length);
  const activeSessionCount = node.sessions.filter(
    (session) => session.state === 'running' || session.state === 'claimed',
  ).length;
  const diagnosticMessages = new Set(
    groups.flatMap((group) => group.items.map((item) => item.message)),
  );
  const stats: WorkflowStat[] = [
    { label: '动态记录', value: node.entryCount },
    { label: '关联交接', value: node.handoffs.length },
    {
      label: '活跃成员',
      value: `${activeSessionCount} / ${node.sessions.length}`,
      tone: activeSessionCount > 0 ? 'info' : 'default',
    },
    {
      label: '失败项',
      value: node.failureCount,
      tone: node.failureCount > 0 ? 'danger' : 'default',
    },
  ];
  const recentHint =
    node.entryCount > node.recentEntries.length
      ? `最近 ${node.recentEntries.length} / 共 ${node.entryCount} 条`
      : `${node.recentEntries.length} 条`;
  return (
    <div
      className="team-wf-overlay"
      role="dialog"
      aria-label={`${node.label}节点详情`}
      data-wf-overlay="node"
      data-align={align}
      data-wf-layer={node.id}
    >
      <div className="team-wf-overlay__head">
        <div className="team-wf-overlay__title">
          <span className="team-wf-overlay__icon" data-status={node.status} aria-hidden="true">
            {nodeStatusGlyph(node)}
          </span>
          <div className="team-wf-overlay__heading">
            <h2 className="team-wf-overlay__title-text">{node.label}</h2>
            <span className="team-wf-overlay__sub">{node.roleLabel}</span>
          </div>
          <span className="team-wf-node-state" data-status={node.status}>
            {node.statusText}
          </span>
        </div>
        <OverlayCloseButton label="关闭节点详情" onClick={onClose} />
      </div>
      <div className="team-wf-overlay__body">
        <p className="team-wf-node-desc">{node.description}</p>
        <WorkflowStatGrid stats={stats} />
        <section className="team-wf-section" aria-label="层级对话">
          <div className="team-wf-section__head">
            <span>层级对话</span>
            <span className="team-wf-section__hint">最近 {messages.length} 条</span>
          </div>
          {messages.length > 0 ? (
            <ul className="team-wf-event-list">
              {messages.map((message) => (
                <li key={message.id} className="team-wf-event team-wf-chat-message">
                  <div className="team-wf-event__body">
                    <div className="team-wf-event__top">
                      <strong>{message.author}</strong>
                      <span className="team-wf-chip">{message.tag}</span>
                      {message.live ? <span className="team-wf-chip">实时</span> : null}
                    </div>
                    <p>{message.text}</p>
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <div className="team-wf-empty">当前尚未收到该层级的对话消息。</div>
          )}
        </section>
        {groups.length > 0 ? (
          <section className="team-wf-section" aria-label="节点错误诊断">
            <div className="team-wf-section__head">
              <span>错误诊断简报</span>
              <span className="team-wf-pill-count">{node.failureCount}</span>
            </div>
            <WorkflowDiagnosticsActions
              groups={groups}
              dismissingHandoffIds={dismissingHandoffIds}
              onDismissFailed={onDismissFailed}
              onRetryFailed={onRetryFailed}
              retrying={retrying}
              canRetry={canRetry}
              dismissableIds={dismissableIds}
            />
          </section>
        ) : null}
        <section className="team-wf-section" aria-label="节点关联交接">
          <div className="team-wf-section__head">
            <span>关联交接</span>
            <span className="team-wf-section__hint">{node.handoffs.length} 条</span>
          </div>
          {previewHandoffs.length > 0 ? (
            <>
              <ul className="team-wf-handoff-list">
                {previewHandoffs.map((handoff) => (
                  <WorkflowHandoffCard
                    key={handoff.id}
                    handoff={handoff}
                    showFailureReason={
                      !handoff.failureReason || !diagnosticMessages.has(handoff.failureReason)
                    }
                  />
                ))}
              </ul>
              {hiddenHandoffCount > 0 ? (
                <div className="team-wf-section__more">
                  另有 {hiddenHandoffCount} 条交接记录，切换「画布」标签页查看完整链路。
                </div>
              ) : null}
            </>
          ) : (
            <div className="team-wf-empty">该层级暂无交接记录，等待上游派发后自动更新。</div>
          )}
        </section>
        <section className="team-wf-section" aria-label="节点关联会话">
          <div className="team-wf-section__head">
            <span>成员</span>
            <span className="team-wf-section__hint">
              {activeSessionCount > 0
                ? `活跃 ${activeSessionCount} / 共 ${node.sessions.length}`
                : `共 ${node.sessions.length} 个`}
            </span>
          </div>
          {previewSessions.length > 0 ? (
            <>
              <ul className="team-wf-session-list">
                {previewSessions.map((session) => (
                  <WorkflowSessionCard key={session.sessionId} session={session} />
                ))}
              </ul>
              {hiddenSessionCount > 0 ? (
                <div className="team-wf-section__more">
                  另有 {hiddenSessionCount} 个成员会话实例。
                </div>
              ) : null}
            </>
          ) : (
            <div className="team-wf-empty">该层级暂无成员会话实例。</div>
          )}
        </section>
        <section className="team-wf-section" aria-label="节点最近动态">
          <div className="team-wf-section__head">
            <span>最近动态</span>
            <span className="team-wf-section__hint">{recentHint}</span>
          </div>
          {node.recentEntries.length > 0 ? (
            <ul className="team-wf-event-list">
              {node.recentEntries.map((entry) => {
                const detail = resolveWorkflowEntryDetail(entry);
                return (
                  <li key={entry.id} className="team-wf-event" data-tone={entry.tone}>
                    <span className="team-wf-event__dot" aria-hidden="true" />
                    <div className="team-wf-event__body">
                      <div className="team-wf-event__top">
                        <strong>
                          {entry.title}
                          {entry.count > 1 ? (
                            <span className="team-wf-event__count"> ×{entry.count}</span>
                          ) : null}
                        </strong>
                        <time>{entry.timeLabel}</time>
                      </div>
                      <p>{entry.summary}</p>
                      {detail ? <p className="team-wf-event__detail">{detail}</p> : null}
                      {entry.actions && entry.actions.length > 0 ? (
                        <div className="team-wf-event__actions">
                          {entry.actions.map((action, index) => (
                            <span key={`${entry.id}-action-${index}`} className="team-wf-chip">
                              {action}
                            </span>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : (
            <div className="team-wf-empty">该节点暂无动态记录，等待上游交接后自动更新。</div>
          )}
        </section>
        <div className="team-wf-overlay__foot">
          <button type="button" className="team-wf-link-btn" onClick={onOpenTimeline}>
            在团队动态中查看该层全部动态 →
          </button>
        </div>
      </div>
    </div>
  );
}

export interface WorkflowTimelineOverlayProps {
  readonly entries: readonly TeamDynamicEntry[];
  readonly dynamicCount: number;
  readonly layerFilter: WorkflowLayerId | 'all';
  readonly onLayerFilterChange: (filter: WorkflowLayerId | 'all') => void;
  readonly onLocateNode: (layerId: WorkflowLayerId) => void;
  readonly onClose: () => void;
}

export function WorkflowTimelineOverlay({
  entries,
  dynamicCount,
  layerFilter,
  onLayerFilterChange,
  onLocateNode,
  onClose,
}: WorkflowTimelineOverlayProps) {
  const [query, setQuery] = useState('');
  const presentLayers = WORKFLOW_LAYERS.filter((layer) =>
    entries.some((entry) => resolveTeamDynamicEntryLayer(entry) === layer.id),
  );
  // 动态只保留最近 N 组：筛选项对应的层级滚出窗口后回退到「全部」，避免空列表。
  const effectiveFilter =
    layerFilter === 'all' || presentLayers.some((layer) => layer.id === layerFilter)
      ? layerFilter
      : 'all';
  const layerFiltered =
    effectiveFilter === 'all'
      ? entries
      : entries.filter((entry) => resolveTeamDynamicEntryLayer(entry) === effectiveFilter);
  const keyword = query.trim().toLowerCase();
  const filteredEntries = keyword
    ? layerFiltered.filter((entry) => {
        const { layerLabel } = resolveLayerLabel(entry);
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
      })
    : layerFiltered;
  const totalEntryCount = sumTeamDynamicEntryCounts(entries);
  const latestTimeLabel = entries[0]?.timeLabel ?? '--:--';
  const stats: WorkflowStat[] = [
    { label: '动态条数', value: totalEntryCount },
    { label: '分组记录', value: entries.length },
    { label: '涉及层级', value: presentLayers.length },
    { label: '最近更新', value: latestTimeLabel },
  ];
  return (
    <div
      className="team-wf-overlay team-wf-overlay--timeline"
      role="dialog"
      aria-label="团队动态"
      data-wf-overlay="timeline"
      data-align="right"
    >
      <div className="team-wf-overlay__head">
        <div className="team-wf-overlay__heading">
          <span className="team-wf-overlay__eyebrow">TEAM ACTIVITY</span>
          <h2 className="team-wf-overlay__title-text">
            团队动态
            <span className="team-wf-pill-count">{dynamicCount}</span>
          </h2>
        </div>
        <OverlayCloseButton label="关闭团队动态" onClick={onClose} />
      </div>
      <div className="team-wf-overlay__toolbar">
        <WorkflowStatGrid stats={stats} />
        <div className="team-wf-filters" role="group" aria-label="按层级筛选团队动态">
          <button
            type="button"
            className="team-wf-filter"
            aria-pressed={effectiveFilter === 'all'}
            onClick={() => onLayerFilterChange('all')}
          >
            全部 {totalEntryCount}
          </button>
          {presentLayers.map((layer) => {
            const count = sumTeamDynamicEntryCounts(
              entries.filter((entry) => resolveTeamDynamicEntryLayer(entry) === layer.id),
            );
            return (
              <button
                key={layer.id}
                type="button"
                className="team-wf-filter"
                aria-pressed={effectiveFilter === layer.id}
                onClick={() => onLayerFilterChange(layer.id)}
              >
                {layer.shortLabel} {count}
              </button>
            );
          })}
        </div>
        <div className="team-wf-search">
          <input
            type="search"
            value={query}
            placeholder="搜索动态标题、摘要、详情或层级…"
            aria-label="搜索团队动态"
            onChange={(event) => setQuery(event.target.value)}
          />
          {query ? (
            <button
              type="button"
              className="team-wf-filter"
              aria-label="清空团队动态搜索"
              onClick={() => setQuery('')}
            >
              清空
            </button>
          ) : null}
        </div>
      </div>
      <div className="team-wf-overlay__body">
        {filteredEntries.length === 0 ? (
          <div className="team-wf-empty">{keyword ? '没有匹配的团队动态' : '暂无团队动态'}</div>
        ) : (
          <ol className="team-wf-timeline">
            {filteredEntries.map((entry) => {
              const { layerId, layerLabel } = resolveLayerLabel(entry);
              const detail = resolveWorkflowEntryDetail(entry);
              return (
                <li key={entry.id} className="team-wf-timeline__item" data-tone={entry.tone}>
                  <span className="team-wf-timeline__rail" aria-hidden="true">
                    <i />
                  </span>
                  <article className="team-wf-timeline__card">
                    <div className="team-wf-timeline__meta">
                      <time>{entry.timeLabel}</time>
                      <span className="team-wf-layer-chip" data-wf-layer={layerId ?? undefined}>
                        {layerLabel}
                      </span>
                      <span className="team-wf-timeline__type">{entry.eventLabel}</span>
                      {entry.count > 1 ? (
                        <span className="team-wf-timeline__count">×{entry.count}</span>
                      ) : null}
                      {layerId ? (
                        <button
                          type="button"
                          className="team-wf-locate"
                          aria-label={`定位到${layerLabel}节点`}
                          onClick={() => onLocateNode(layerId)}
                        >
                          定位节点
                        </button>
                      ) : null}
                    </div>
                    <strong className="team-wf-timeline__title">{entry.title}</strong>
                    <p className="team-wf-timeline__summary">{entry.summary}</p>
                    {detail ? <p className="team-wf-timeline__detail">{detail}</p> : null}
                    {entry.actions && entry.actions.length > 0 ? (
                      <div className="team-wf-timeline__chips">
                        <span className="team-wf-timeline__chips-label">建议动作</span>
                        {entry.actions.map((action, index) => (
                          <span key={`${entry.id}-action-${index}`} className="team-wf-chip">
                            {action}
                          </span>
                        ))}
                      </div>
                    ) : null}
                  </article>
                </li>
              );
            })}
          </ol>
        )}
      </div>
      <div className="team-wf-overlay__foot team-wf-overlay__foot--note">
        点击「定位节点」回到画布对应层级；动作标签为只读上下文，不会触发操作。
      </div>
    </div>
  );
}
