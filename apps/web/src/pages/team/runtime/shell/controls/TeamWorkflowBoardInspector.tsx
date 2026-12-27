/**
 * 团队工作流画布 · 层级详情浮层
 *
 * 点击层级卡片后展示：层级概览、开发者（活跃优先）、层级消息完整线程、
 * 错误诊断分组（可逐项关闭 / 重试）、执行明细与最近动态；不参与画布布局流。
 */

import { useEffect, useRef } from 'react';
import {
  formatWorkflowHandoffTime,
  resolveWorkflowEntryDetail,
  type WorkflowErrorGroup,
  type WorkflowFailureItem,
} from './team-workflow-canvas-model.js';
import type { WorkflowBoardLayerCard, WorkflowBoardMember } from './team-workflow-board-model.js';
import { layerToneClass, nodeStatusGlyph } from './team-workflow-board-geometry.js';
import { LayerDetails } from './TeamWorkflowBoardLayers.js';

export interface LayerInspectorProps {
  readonly card: WorkflowBoardLayerCard;
  readonly dynamicCount: number;
  readonly canRetry: boolean;
  readonly retrying: boolean;
  readonly dismissingHandoffIds: readonly string[];
  readonly onRetryFailed?: () => void;
  readonly onDismissFailed?: (handoffIds: readonly string[]) => void;
  readonly onClose: () => void;
  /** 当前查看的成员 id：点击成员后进入该成员的详细对话视图；为空展示层级概览。 */
  readonly activeMemberId?: string | null;
  readonly onSelectMember?: (memberId: string) => void;
  readonly onBackToLayer?: () => void;
}

function shortSessionId(value: string): string {
  const trimmed = value.trim();
  return trimmed.length <= 12 ? trimmed : `${trimmed.slice(0, 10)}…`;
}

function MemberRow({
  member,
  onSelect,
}: {
  readonly member: WorkflowBoardMember;
  readonly onSelect?: (memberId: string) => void;
}) {
  const sessionId = member.sessionIds[0];
  const hasMeta = Boolean(member.substateLabel || member.title || sessionId);
  return (
    <li
      className="team-wfb-dev"
      data-state={member.state}
      data-active={member.active ? 'true' : undefined}
    >
      <button
        type="button"
        className="team-wfb-dev__btn"
        aria-label={`查看${member.name}的详细对话`}
        onClick={() => onSelect?.(member.id)}
      >
        <span className="team-wfb-dev__avatar" aria-hidden="true">
          {member.name.slice(0, 1)}
        </span>
        <div className="team-wfb-dev__body">
          <div className="team-wfb-dev__top">
            <strong className="team-wfb-dev__name" title={member.name}>
              {member.name}
            </strong>
            {member.role ? <span className="team-wfb-dev__role">{member.role}</span> : null}
            <span className="team-wfb-dev__state">{member.stateLabel}</span>
          </div>
          {hasMeta ? (
            <div className="team-wfb-dev__meta">
              {member.substateLabel ? <span>{member.substateLabel}</span> : null}
              {member.title && member.title !== member.name ? (
                <span title={member.title}>{member.title}</span>
              ) : null}
              {member.sessionCount > 1 ? <span>{member.sessionCount} 个会话</span> : null}
              {member.messages.length > 0 ? <span>{member.messageCount} 条消息</span> : null}
              {sessionId ? (
                <span className="team-wfb-dev__id">{shortSessionId(sessionId)}</span>
              ) : null}
            </div>
          ) : null}
        </div>
        <span className="team-wfb-dev__chevron" aria-hidden="true">
          ›
        </span>
      </button>
    </li>
  );
}

/** 单个成员的详细对话视图：完整消息线程 + 实时流式输出 + 当前任务/会话信息。 */
function MemberConversationView({
  card,
  member,
  onBack,
  onClose,
}: {
  readonly card: WorkflowBoardLayerCard;
  readonly member: WorkflowBoardMember;
  readonly onBack?: () => void;
  readonly onClose: () => void;
}) {
  const threadRef = useRef<HTMLDivElement | null>(null);
  const sessionId = member.sessionIds[0];

  // 打开成员对话 / 有新消息时滚到最新一条
  useEffect(() => {
    const thread = threadRef.current;
    if (thread) {
      thread.scrollTop = thread.scrollHeight;
    }
  }, [member.id, member.messages.length, member.streaming]);

  return (
    <aside
      className={`team-wfb-inspector team-wfb-member-conv ${layerToneClass(card.tone)}`}
      role="dialog"
      aria-label={`${member.name}详细对话`}
    >
      <div className="team-wfb-insp__head">
        {onBack ? (
          <button
            type="button"
            className="team-wfb-icon-btn"
            aria-label="返回层级详情"
            title="返回层级详情"
            onClick={onBack}
          >
            ←
          </button>
        ) : null}
        <span
          className="team-wfb-insp__icon team-wfb-member-conv__avatar"
          data-status={member.state}
          aria-hidden="true"
        >
          {member.name.slice(0, 1)}
        </span>
        <div className="team-wfb-insp__title">
          <strong>{member.name}</strong>
          <span>
            {member.role ? `${member.role} · ` : ''}
            {card.label} · {member.stateLabel}
          </span>
        </div>
        <button
          type="button"
          className="team-wfb-icon-btn"
          aria-label="关闭节点详情"
          onClick={onClose}
        >
          ×
        </button>
      </div>

      <div className="team-wfb-member-conv__meta">
        {member.title ? (
          <span className="team-wfb-member-conv__task" title={member.title}>
            {member.title}
          </span>
        ) : null}
        {member.substateLabel ? (
          <span className="team-wfb-member-conv__substate">{member.substateLabel}</span>
        ) : null}
        {member.sessionCount > 1 ? <span>{member.sessionCount} 个会话</span> : null}
        {sessionId ? <span className="team-wfb-dev__id">{shortSessionId(sessionId)}</span> : null}
      </div>
      <div className="team-wfb-member-conv__status">
        <span>共 {member.messageCount} 条消息</span>
        {member.streaming ? (
          <span className="team-wfb-member-conv__live">
            <i aria-hidden="true" />
            实时输出中
          </span>
        ) : (
          <span>{member.stateLabel}</span>
        )}
      </div>

      <section className="team-wfb-insp__section">
        <div className="team-wfb-insp__section-title">
          <span>详细对话</span>
          <span className="team-wfb-insp__section-hint">{member.messageCount} 条</span>
        </div>
        {member.messages.length > 0 ? (
          <div
            className="team-wfb-insp__thread team-wfb-member-conv__thread"
            aria-label={`${member.name}详细对话记录`}
            ref={threadRef}
          >
            {member.messages.map((message) => (
              <div
                key={message.id}
                className={`team-wfb-insp__msg${message.live ? ' team-wfb-insp__msg--live' : ''}`}
                data-role={message.role}
                data-live={message.live ? 'true' : undefined}
              >
                <div className="team-wfb-insp__msg-meta">
                  <span>{message.author}</span>
                  <span className="team-wfb-msg__tag" data-tag={message.tag}>
                    {message.tag}
                  </span>
                  <time>{message.time}</time>
                </div>
                <p>{message.text}</p>
              </div>
            ))}
          </div>
        ) : (
          <div className="team-wfb-insp__empty">
            该成员暂无对话记录，等待其会话产生消息后自动出现。
          </div>
        )}
      </section>

      <footer className="team-wfb-insp__foot">
        <span>{card.label} · 成员对话</span>
        <span>
          {member.role ?? '成员'} · {member.sessionIds.length} 个会话
        </span>
      </footer>
    </aside>
  );
}

export function LayerInspector({
  card,
  dynamicCount,
  canRetry,
  retrying,
  dismissingHandoffIds,
  onRetryFailed,
  onDismissFailed,
  onClose,
  activeMemberId = null,
  onSelectMember,
  onBackToLayer,
}: LayerInspectorProps) {
  const { diagnostics } = card;
  const dismissableIds = diagnostics.dismissableIds.filter(
    (id) => !dismissingHandoffIds.includes(id),
  );
  const activeMembers = card.members.filter((member) => member.active);
  const activeMember = activeMemberId
    ? (card.members.find((member) => member.id === activeMemberId) ?? null)
    : null;
  const threadRef = useRef<HTMLDivElement | null>(null);

  // 消息线程默认停在最新一条，点击打开即可看到最近上下文
  useEffect(() => {
    const thread = threadRef.current;
    if (thread) {
      thread.scrollTop = thread.scrollHeight;
    }
  }, [card.layer, card.messages.length]);

  if (activeMember) {
    return (
      <MemberConversationView
        card={card}
        member={activeMember}
        onBack={onBackToLayer}
        onClose={onClose}
      />
    );
  }

  return (
    <aside
      className={`team-wfb-inspector ${layerToneClass(card.tone)}`}
      role="dialog"
      aria-label={`${card.label}节点详情`}
    >
      <div className="team-wfb-insp__head">
        <span className="team-wfb-insp__icon" data-status={card.status} aria-hidden="true">
          {card.status === 'running' ? (
            <span className="team-wfb-spinner" />
          ) : (
            nodeStatusGlyph(card.status)
          )}
        </span>
        <div className="team-wfb-insp__title">
          <strong>{card.label}</strong>
          <span>
            {card.shortLabel} · {card.roleLabel}
          </span>
        </div>
        <span className="team-wfb-insp__state" data-status={card.status}>
          {card.statusText}
        </span>
        <button
          type="button"
          className="team-wfb-icon-btn"
          aria-label="关闭节点详情"
          onClick={onClose}
        >
          ×
        </button>
      </div>
      <p className="team-wfb-insp__desc">{card.description}</p>

      <div className="team-wfb-insp__stats" aria-label="层级概览">
        <div
          className="team-wfb-insp__stat"
          data-tone={activeMembers.length > 0 ? 'active' : 'default'}
        >
          <span className="team-wfb-insp__stat-label">活跃成员</span>
          <strong className="team-wfb-insp__stat-value">
            {activeMembers.length}
            <small> / {card.members.length}</small>
          </strong>
        </div>
        <div className="team-wfb-insp__stat">
          <span className="team-wfb-insp__stat-label">消息</span>
          <strong className="team-wfb-insp__stat-value">{card.messageCount}</strong>
        </div>
        <div className="team-wfb-insp__stat">
          <span className="team-wfb-insp__stat-label">明细</span>
          <strong className="team-wfb-insp__stat-value">{card.details.length}</strong>
        </div>
        <div className="team-wfb-insp__stat">
          <span className="team-wfb-insp__stat-label">动态</span>
          <strong className="team-wfb-insp__stat-value">{card.recentEntries.length}</strong>
        </div>
      </div>

      <section className="team-wfb-insp__section">
        <div className="team-wfb-insp__section-title">
          <span>成员</span>
          <span className="team-wfb-insp__section-hint">
            {activeMembers.length > 0
              ? `活跃 ${activeMembers.length} / 共 ${card.members.length}`
              : `共 ${card.members.length} 名`}
          </span>
        </div>
        {card.members.length > 0 ? (
          <ul className="team-wfb-insp__devs" aria-label={`${card.label}成员列表`}>
            {card.members.map((member) => (
              <MemberRow key={member.id} member={member} onSelect={onSelectMember} />
            ))}
          </ul>
        ) : (
          <div className="team-wfb-insp__empty">
            该层级暂无成员，等待团队编制或上游派发后自动出现。
          </div>
        )}
      </section>

      <section className="team-wfb-insp__section">
        <div className="team-wfb-insp__section-title">
          <span>层级消息</span>
          <span className="team-wfb-insp__section-hint">{card.messageCount} 条</span>
        </div>
        {card.messages.length > 0 ? (
          <div
            className="team-wfb-insp__thread"
            aria-label={`${card.label}消息记录`}
            ref={threadRef}
          >
            {card.messages.map((message) => (
              <div
                key={message.id}
                className={`team-wfb-insp__msg${message.live ? ' team-wfb-insp__msg--live' : ''}`}
                data-role={message.role}
                data-live={message.live ? 'true' : undefined}
              >
                <div className="team-wfb-insp__msg-meta">
                  <span>{message.author}</span>
                  <span className="team-wfb-msg__tag" data-tag={message.tag}>
                    {message.tag}
                  </span>
                  <time>{message.time}</time>
                </div>
                <p>{message.text}</p>
              </div>
            ))}
          </div>
        ) : (
          <div className="team-wfb-insp__empty">
            该层级暂无消息，等待上游交接后会自动出现在画布上。
          </div>
        )}
      </section>

      {diagnostics.count > 0 ? (
        <section className="team-wfb-insp__section">
          <div className="team-wfb-insp__section-title">
            <span>错误诊断简报</span>
            <span className="team-wfb-insp__section-hint">{diagnostics.count} 项</span>
          </div>
          {diagnostics.groups.map((group: WorkflowErrorGroup) => (
            <div key={group.category} className="team-wfb-diag-group">
              <div className="team-wfb-diag-group__head">
                <span aria-hidden="true">{group.icon}</span>
                <strong>{group.label}</strong>
                <span className="team-wfb-diag-group__count">{group.items.length} 项</span>
              </div>
              {group.items.map((item: WorkflowFailureItem) => {
                const dismissing = dismissingHandoffIds.includes(item.handoffId);
                const tags: string[] = [];
                if ((item.retryCount ?? 0) > 0) tags.push(`重试 ×${item.retryCount}`);
                if (item.recoverable) tags.push('可恢复');
                if (item.paused) tags.push('已暂停');
                return (
                  <div key={item.handoffId} className="team-wfb-diag-row">
                    <div className="team-wfb-diag-row__head">
                      <span className="team-wfb-diag-row__layer">[{item.layerLabel}]</span>
                      {item.fromLayerLabel && item.toLayerLabel ? (
                        <span className="team-wfb-diag-row__route">
                          {item.fromLayerLabel} → {item.toLayerLabel}
                        </span>
                      ) : null}
                      {item.updatedAt ? (
                        <time className="team-wfb-diag-row__time">
                          {formatWorkflowHandoffTime(item.updatedAt)}
                        </time>
                      ) : null}
                      {item.dismissable && onDismissFailed ? (
                        <button
                          type="button"
                          className="team-wfb-mini-btn"
                          disabled={dismissing}
                          aria-label={`关闭失败项 ${item.handoffId}`}
                          onClick={() => onDismissFailed([item.handoffId])}
                        >
                          {dismissing ? '关闭中…' : '关闭'}
                        </button>
                      ) : null}
                    </div>
                    <p className="team-wfb-diag-row__msg">{item.message}</p>
                    {item.summary && item.summary !== item.message ? (
                      <p className="team-wfb-diag-row__summary">请求摘要：{item.summary}</p>
                    ) : null}
                    {tags.length > 0 ? (
                      <div className="team-wfb-diag-row__tags">
                        {tags.map((tag) => (
                          <span key={tag} className="team-wfb-diag-row__tag">
                            {tag}
                          </span>
                        ))}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ))}
          <div className="team-wfb-insp__actions">
            {onRetryFailed && canRetry ? (
              <button
                type="button"
                className="team-wfb-btn team-wfb-btn--primary"
                disabled={retrying}
                onClick={onRetryFailed}
              >
                {retrying ? '重试中…' : '↻ 一键重试失败任务'}
              </button>
            ) : null}
            {onDismissFailed && diagnostics.dismissableIds.length > 0 ? (
              <button
                type="button"
                className="team-wfb-btn"
                disabled={dismissableIds.length === 0}
                onClick={() => onDismissFailed(dismissableIds)}
              >
                关闭全部
              </button>
            ) : null}
          </div>
        </section>
      ) : (
        <div className="team-wfb-insp__clear" aria-label="诊断 · 无阻塞">
          <span aria-hidden="true">✓</span>
          <span>诊断 · 无阻塞</span>
        </div>
      )}

      <section className="team-wfb-insp__section">
        <div className="team-wfb-insp__section-title">
          <span>执行明细</span>
          <span className="team-wfb-insp__section-hint">{card.details.length} 项</span>
        </div>
        {card.details.length > 0 ? (
          <LayerDetails card={card} showLabel={false} />
        ) : (
          <div className="team-wfb-insp__empty">当前层级暂无执行明细</div>
        )}
      </section>

      <section className="team-wfb-insp__section">
        <div className="team-wfb-insp__section-title">
          <span>最近动态</span>
          <span className="team-wfb-insp__section-hint">{card.recentEntries.length} 条</span>
        </div>
        {card.recentEntries.length > 0 ? (
          <ul className="team-wfb-insp__events">
            {card.recentEntries.map((entry) => {
              const detail = resolveWorkflowEntryDetail(entry);
              return (
                <li key={entry.id} className="team-wfb-insp__event" data-tone={entry.tone}>
                  <span className="team-wfb-insp__event-dot" aria-hidden="true" />
                  <div>
                    <div className="team-wfb-insp__event-top">
                      <strong>
                        {entry.title}
                        {entry.count > 1 ? ` ×${entry.count}` : ''}
                      </strong>
                      <time>{entry.timeLabel}</time>
                    </div>
                    <p>{entry.summary}</p>
                    {detail ? <p className="team-wfb-insp__event-detail">{detail}</p> : null}
                    {entry.actions && entry.actions.length > 0 ? (
                      <div className="team-wfb-insp__event-actions">
                        {entry.actions.map((action, index) => (
                          <span key={`${entry.id}-action-${index}`} className="team-wfb-chip">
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
          <div className="team-wfb-insp__empty">该层级暂无动态记录</div>
        )}
      </section>

      <footer className="team-wfb-insp__foot">
        <span>共 {card.messageCount} 条消息</span>
        <span>
          {card.members.length} 名成员 · {dynamicCount} 条动态
        </span>
      </footer>
    </aside>
  );
}
