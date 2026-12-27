/**
 * 团队工作流画布 · 层级卡片
 *
 * 一张卡片 = 一个层级自己的信息：消息预览、诊断区（有失败可重试 / 批量关闭，
 * 无失败显示「诊断 · 无阻塞」）与执行明细区。
 */

import type { PointerEvent as ReactPointerEvent } from 'react';
import type { WorkflowBoardLayerCard, WorkflowBoardMessage } from './team-workflow-board-model.js';
import {
  MEMBER_SHELF_GAP,
  MEMBER_SHELF_VISIBLE_LIMIT,
  NODE_HEIGHT,
  NODE_WIDTH,
  detailMark,
  detailStateText,
  layerToneClass,
  nodeStatusGlyph,
} from './team-workflow-board-geometry.js';

export function LayerMessagePreview({ card }: { readonly card: WorkflowBoardLayerCard }) {
  // 有失败诊断时卡片需要给错误摘要与重试操作让出高度：消息区只保留最新 1 条，
  // 其余通过「还有 N 条消息 · 点击查看」在详情浮层查看，避免消息被裁切半行。
  const previewLimit = card.diagnostics.count > 0 ? 1 : 2;
  const preview = card.messages.slice(-previewLimit);
  if (preview.length === 0) {
    return (
      <div
        className="team-wfb-node__messages team-wfb-node__messages--empty"
        aria-label={`${card.label}消息`}
      >
        <div className="team-wfb-node__empty-msg">
          <strong>暂无消息</strong>
          <span>等待上游交接后展示</span>
        </div>
      </div>
    );
  }
  return (
    <div className="team-wfb-node__messages" aria-label={`${card.label}消息`}>
      {preview.map((message: WorkflowBoardMessage) => (
        <div
          key={message.id}
          className={`team-wfb-msg${message.live ? ' team-wfb-msg--live' : ''}`}
          data-role={message.role}
          data-live={message.live ? 'true' : undefined}
        >
          <div className="team-wfb-msg__meta">
            <time>{message.time}</time>
            {message.role === 'user' ? (
              <span className="team-wfb-msg__who">你</span>
            ) : (
              <span className="team-wfb-msg__tag" data-tag={message.tag}>
                {message.tag}
              </span>
            )}
          </div>
          <p className="team-wfb-msg__text">{message.text}</p>
        </div>
      ))}
      {card.messages.length > preview.length ? (
        <span className="team-wfb-node__more">
          还有 {card.messages.length - preview.length} 条消息 · 点击查看
        </span>
      ) : null}
    </div>
  );
}

/**
 * 卡片内执行明细的展示行数上限：与 96px 固定槽位（4 行 + 标题）匹配，
 * 保证六张卡片的诊断区与明细区纵向对齐；超出部分在标题行提示并可在详情浮层查看全部。
 */
export const CARD_DETAIL_ROW_LIMIT = 4;

export function LayerDetails({
  card,
  showLabel = true,
  maxRows,
}: {
  readonly card: WorkflowBoardLayerCard;
  readonly showLabel?: boolean;
  /** 不传时展示全部明细（详情浮层）；传入时限制行数并启用对齐槽位。 */
  readonly maxRows?: number;
}) {
  const visibleRows = maxRows === undefined ? card.details : card.details.slice(0, maxRows);
  const hiddenCount = card.details.length - visibleRows.length;
  return (
    <div
      className={`team-wfb-node__details${maxRows === undefined ? '' : ' team-wfb-node__details--slot'}`}
    >
      {showLabel ? (
        <div className="team-wfb-details__label">
          <span>执行明细</span>
          {hiddenCount > 0 ? (
            <span className="team-wfb-details__more">还有 {hiddenCount} 项 · 点击查看</span>
          ) : null}
        </div>
      ) : null}
      {visibleRows.length > 0 ? (
        <div className="team-wfb-details__rows">
          {visibleRows.map((row) => (
            <div key={row.id} className="team-wfb-detail-row" data-status={row.status}>
              <span className="team-wfb-detail-row__mark" aria-hidden="true">
                {detailMark(row)}
              </span>
              <div className="team-wfb-detail-row__body">
                <div className="team-wfb-detail-row__top">
                  <span className="team-wfb-detail-row__label" title={row.label}>
                    {row.label}
                  </span>
                  <span className="team-wfb-detail-row__state">{detailStateText(row)}</span>
                </div>
                <span className="team-wfb-detail-row__bar" aria-hidden="true">
                  <i style={{ width: `${row.progress}%` }} />
                </span>
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="team-wfb-details__empty">暂无执行明细</div>
      )}
    </div>
  );
}

interface LayerDiagProps {
  readonly card: WorkflowBoardLayerCard;
  readonly canRetry: boolean;
  readonly retrying: boolean;
  readonly dismissingHandoffIds: readonly string[];
  readonly onRetryFailed?: () => void;
  readonly onDismissFailed?: (handoffIds: readonly string[]) => void;
}

export function LayerDiagnostics({
  card,
  canRetry,
  retrying,
  dismissingHandoffIds,
  onRetryFailed,
  onDismissFailed,
}: LayerDiagProps) {
  const { diagnostics } = card;
  if (diagnostics.count === 0) {
    return (
      <div className="team-wfb-node__diag team-wfb-node__diag--clear" aria-label="诊断 · 无阻塞">
        <span aria-hidden="true">✓</span>
        <span>诊断 · 无阻塞</span>
      </div>
    );
  }
  const firstItem = diagnostics.items[0];
  const firstGroup = diagnostics.groups[0];
  const dismissableIds = diagnostics.dismissableIds.filter(
    (id) => !dismissingHandoffIds.includes(id),
  );
  return (
    <div className="team-wfb-node__diag" role="group" aria-label={`${card.label} 错误诊断`}>
      <div className="team-wfb-node__diag-head">
        <span className="team-wfb-node__diag-icon" aria-hidden="true">
          ⚠
        </span>
        <strong>诊断 · {diagnostics.count} 项失败</strong>
      </div>
      <p className="team-wfb-node__diag-msg" title={firstItem?.message}>
        {firstGroup ? `${firstGroup.label}：` : ''}
        {firstItem?.message ?? '任务执行失败'}
      </p>
      <div className="team-wfb-node__diag-actions">
        {onRetryFailed && canRetry ? (
          <button
            type="button"
            className="team-wfb-btn team-wfb-btn--primary team-wfb-btn--xs"
            disabled={retrying}
            onClick={onRetryFailed}
          >
            {retrying ? '重试中…' : '↻ 重试'}
          </button>
        ) : null}
        {onDismissFailed && diagnostics.dismissableIds.length > 0 ? (
          <button
            type="button"
            className="team-wfb-btn team-wfb-btn--xs"
            disabled={dismissableIds.length === 0}
            onClick={() => onDismissFailed(dismissableIds)}
          >
            关闭全部
          </button>
        ) : null}
      </div>
    </div>
  );
}

export interface LayerCardProps {
  readonly card: WorkflowBoardLayerCard;
  readonly position: { readonly x: number; readonly y: number };
  readonly dynamicCount: number;
  readonly selected: boolean;
  readonly dragging: boolean;
  readonly ping: boolean;
  readonly canRetry: boolean;
  readonly retrying: boolean;
  readonly dismissingHandoffIds: readonly string[];
  readonly onRetryFailed?: () => void;
  readonly onDismissFailed?: (handoffIds: readonly string[]) => void;
  readonly onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
  readonly onClick: () => void;
  readonly onDoubleClick: () => void;
  readonly onPointerEnter: () => void;
  readonly onPointerLeave: () => void;
}

export function LayerCard({
  card,
  position,
  dynamicCount,
  selected,
  dragging,
  ping,
  canRetry,
  retrying,
  dismissingHandoffIds,
  onRetryFailed,
  onDismissFailed,
  onPointerDown,
  onClick,
  onDoubleClick,
  onPointerEnter,
  onPointerLeave,
}: LayerCardProps) {
  const progress =
    card.status === 'done'
      ? 100
      : card.status === 'running'
        ? 60
        : card.status === 'failed'
          ? 100
          : 0;
  const latestTime =
    card.messages[card.messages.length - 1]?.time ?? card.recentEntries[0]?.timeLabel ?? '—';
  const activeMembers = card.members.filter((member) => member.active);
  const memberCount = card.members.length;
  const memberTitle =
    memberCount === 0
      ? '该层级暂无成员'
      : `成员：${card.members
          .map(
            (member) =>
              `${member.name}（${member.stateLabel}${member.role ? ` · ${member.role}` : ''}）`,
          )
          .join('、')}`;
  return (
    <article
      className={`team-wfb-card team-wfb-node ${layerToneClass(card.tone)}${selected ? ' is-selected' : ''}${dragging ? ' is-dragging' : ''}${ping ? ' is-ping' : ''}`}
      data-card-id={card.layer}
      data-layer={card.layer}
      data-status={card.status}
      style={{ left: position.x, top: position.y, width: NODE_WIDTH, height: NODE_HEIGHT }}
      tabIndex={0}
      role="button"
      aria-pressed={selected}
      aria-label={`${card.label}，${card.statusText}，${card.messageCount} 条消息，活跃成员 ${activeMembers.length}/${memberCount} 名，点击查看详情，可拖动`}
      onPointerDown={onPointerDown}
      onClick={onClick}
      onDoubleClick={onDoubleClick}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      onKeyDown={(event) => {
        if (event.key !== 'Enter' && event.key !== ' ') {
          return;
        }
        event.preventDefault();
        onClick();
      }}
    >
      <div className="team-wfb-node__top">
        <span className="team-wfb-node__mark" aria-hidden="true">
          {card.status === 'running' ? (
            <span className="team-wfb-spinner" />
          ) : (
            nodeStatusGlyph(card.status)
          )}
        </span>
        <span className="team-wfb-node__name">{card.label}</span>
        {card.failureCount > 0 ? (
          <span className="team-wfb-node__badge" aria-label={`${card.failureCount} 项失败`}>
            {card.failureCount}
          </span>
        ) : null}
      </div>
      <div className="team-wfb-node__sub">
        <span className="team-wfb-node__code">{card.shortLabel}</span>
        <span className="team-wfb-node__role">{card.roleLabel}</span>
        <span
          className="team-wfb-node__devs"
          data-active={activeMembers.length > 0 ? 'true' : 'false'}
          title={memberTitle}
          aria-label={`活跃成员 ${activeMembers.length} / 共 ${memberCount} 名`}
        >
          <i aria-hidden="true" />
          <span>
            活跃 {activeMembers.length}/{memberCount}
          </span>
        </span>
      </div>
      <div className="team-wfb-node__status" data-status={card.status}>
        {card.statusText}
      </div>
      <LayerMessagePreview card={card} />
      <LayerDiagnostics
        card={card}
        canRetry={canRetry}
        retrying={retrying}
        dismissingHandoffIds={dismissingHandoffIds}
        onRetryFailed={onRetryFailed}
        onDismissFailed={onDismissFailed}
      />
      <LayerDetails card={card} maxRows={CARD_DETAIL_ROW_LIMIT} />
      <div className="team-wfb-node__foot">
        <span>
          {card.messageCount} 消息 · {dynamicCount} 动态
        </span>
        <span className="team-wfb-node__foot-right">
          <time>{latestTime}</time>
          <span className="team-wfb-node__grip" aria-hidden="true">
            ⠿
          </span>
        </span>
      </div>
      <span className="team-wfb-node__bar" aria-hidden="true">
        <i style={{ width: `${progress}%` }} />
      </span>
    </article>
  );
}

export interface LayerMemberShelfProps {
  readonly card: WorkflowBoardLayerCard;
  readonly position: { readonly x: number; readonly y: number };
  readonly selected: boolean;
  readonly onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
  readonly onClick: () => void;
  /** 点击具体成员：直接打开该成员的详细对话。 */
  readonly onSelectMember?: (memberId: string) => void;
}

/**
 * 层级成员架：贴在层级卡片下方、直接摆在画布上的成员名单。
 * 5 名以内直接展示全部成员（头像首字 + 姓名 + 状态）；超过 5 名时展示 4 名 + 「还有 N 名成员 · 点击查看」。
 * 点击具体成员直接查看该成员的详细对话；点击成员架空白/头部打开层级详情。
 */
export function LayerMemberShelf({
  card,
  position,
  selected,
  onPointerDown,
  onClick,
  onSelectMember,
}: LayerMemberShelfProps) {
  const activeMembers = card.members.filter((member) => member.active);
  // 5 名以内全部直接展示；超过 5 名时让出一行给「还有 N 名」提示（4 行成员 + 1 行提示）
  const visibleLimit = card.members.length > MEMBER_SHELF_VISIBLE_LIMIT ? 4 : 5;
  const visibleMembers = card.members.slice(0, visibleLimit);
  const hiddenMemberCount = card.members.length - visibleMembers.length;
  const shelfTitle =
    card.members.length === 0
      ? `${card.label}暂无成员`
      : `${card.label}成员：${card.members
          .map(
            (member) =>
              `${member.name}（${member.stateLabel}${member.role ? ` · ${member.role}` : ''}）`,
          )
          .join('、')}`;
  return (
    <div
      className={`team-wfb-members ${layerToneClass(card.tone)}${selected ? ' is-selected' : ''}`}
      data-layer-shelf={card.layer}
      data-card-id={`${card.layer}-members`}
      style={{
        left: position.x,
        top: position.y + NODE_HEIGHT + MEMBER_SHELF_GAP,
        width: NODE_WIDTH,
      }}
      role="group"
      aria-label={`${card.label}成员：活跃 ${activeMembers.length} / 共 ${card.members.length} 名`}
      onPointerDown={onPointerDown}
      onClick={onClick}
    >
      <div className="team-wfb-members__head" title={shelfTitle}>
        <span className="team-wfb-members__title">成员</span>
        <span
          className="team-wfb-members__hint"
          data-active={activeMembers.length > 0 ? 'true' : 'false'}
        >
          <i aria-hidden="true" />
          活跃 {activeMembers.length} / {card.members.length}
        </span>
      </div>
      {visibleMembers.length > 0 ? (
        <ul className="team-wfb-members__list">
          {visibleMembers.map((member) => {
            // 活跃成员优先展示实时子状态（如「实现中」）；未识别的英文 key 或「等待开始」回落到状态文案
            const liveAction =
              member.active &&
              member.substateLabel &&
              member.substateLabel !== '等待开始' &&
              /[\u4e00-\u9fff]/.test(member.substateLabel)
                ? member.substateLabel
                : null;
            return (
              <li
                key={member.id}
                className="team-wfb-member"
                data-active={member.active ? 'true' : 'false'}
                data-state={member.state}
              >
                <button
                  type="button"
                  className="team-wfb-member__btn"
                  aria-label={`查看${member.name}的详细对话`}
                  title={`${member.name} · ${member.stateLabel}${liveAction ? ` · ${liveAction}` : ''}${member.title ? ` · ${member.title}` : ''}`}
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation();
                    onSelectMember?.(member.id);
                  }}
                >
                  <span className="team-wfb-member__avatar" aria-hidden="true">
                    {member.name.slice(0, 1)}
                  </span>
                  <span className="team-wfb-member__name">{member.name}</span>
                  <span className="team-wfb-member__state">{liveAction ?? member.stateLabel}</span>
                </button>
              </li>
            );
          })}
        </ul>
      ) : (
        <div className="team-wfb-members__empty">暂无成员</div>
      )}
      {hiddenMemberCount > 0 ? (
        <div className="team-wfb-members__more">还有 {hiddenMemberCount} 名成员 · 点击查看</div>
      ) : null}
    </div>
  );
}
