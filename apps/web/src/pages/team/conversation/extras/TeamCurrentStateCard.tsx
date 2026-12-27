/**
 * TeamCurrentStateCard · 团队会话顶部「当前步骤 / 卡点」卡
 *
 * 对照 demo/team-conversation-unified 的 `.current-state-card`：让中途进入会话的人
 * 第一眼就知道「现在走到哪一步、卡在哪、下一步做什么」。
 *
 * 与 `TeamRunStateBanner` 的分工：
 *   - 运行正常 / 已完成 / 连接断开 → 仍由一行式 `TeamRunStateBanner` 承担；
 *   - 出现失败 / 等待回答澄清 / 长时间无进展（`isTeamCurrentStateBlocked`）→ 换成
 *     本卡片，把**失败环节 + 完整原因 + 下一步 + 五层阶段进度**一次讲清楚。
 *
 * 纯展示组件：状态由调用方（`useTeamCurrentState`）算好传入，便于单测。
 */

import { useState, type CSSProperties, type ReactNode } from 'react';
import { TEAM_CONVERSATION_COLUMN_MAX_WIDTH } from '../team-conversation-column.js';
import type {
  TeamCurrentState,
  TeamCurrentStateTone,
  TeamStateStageStatus,
} from './team-current-state.js';

export interface TeamCurrentStateCardProps {
  state: TeamCurrentState;
  /** 右侧附加操作（待处理 chip / 视图切换等），与运行横幅共用同一插槽。 */
  rightSlot?: ReactNode;
  /** 点击「回答澄清」：定位到澄清面板。 */
  onFocusPendingInteraction?: () => void;
  /**
   * 紧凑模式：只保留单行状态（kicker / 标题 / note / 澄清按钮 / rightSlot），
   * 隐藏原因正文、下一步与阶段进度。工作流画布已接管失败/动态详情时使用，
   * 避免顶部卡与底部画布重复讲同一件事、挤压对话区。
   */
  compact?: boolean;
  /**
   * 展示位置：`page` 为顶部状态位（默认，按消息正文列对齐）；
   * `composerFooter` 为输入框 footer slot 右侧（去掉外层居中/头像列内边距，按内容收窄）。
   */
  placement?: 'page' | 'composerFooter';
}

interface ToneMeta {
  color: string;
  kicker: string;
}

const TONE_META: Record<TeamCurrentStateTone, ToneMeta> = {
  failed: { color: 'var(--danger)', kicker: '当前卡点' },
  waiting: { color: 'var(--warning)', kicker: '等待你的回复' },
  stalled: { color: 'var(--warning)', kicker: '可能卡住了' },
  running: { color: 'var(--accent)', kicker: '当前步骤' },
  completed: { color: 'var(--success)', kicker: '已完成' },
  idle: { color: 'var(--fg-muted)', kicker: '待命' },
};

const STAGE_STATUS_COLOR: Record<TeamStateStageStatus, string> = {
  done: 'var(--success)',
  active: 'var(--accent)',
  waiting: 'var(--warning)',
  failed: 'var(--danger)',
  pending: 'var(--border-subtle)',
};

const STAGE_STATUS_LABEL: Record<TeamStateStageStatus, string> = {
  done: '已完成',
  active: '进行中',
  waiting: '等待中',
  failed: '失败',
  pending: '未开始',
};

const CHAT_MESSAGE_AVATAR_GUTTER = 40;

const CARD_OUTER_FOOTER_STYLE: CSSProperties = {
  display: 'flex',
  justifyContent: 'flex-end',
  flexShrink: 0,
  minWidth: 0,
  maxWidth: '100%',
  padding: 0,
};

const CARD_OUTER_STYLE: CSSProperties = {
  display: 'flex',
  justifyContent: 'center',
  flexShrink: 0,
  // 与滚动区同一条水平内边距，并在左侧额外让出头像列宽（28px 头像 + 12px gap）：
  // 顶部卡左边缘与下方消息正文列 / 交接卡对齐，不再比消息多探出一截。
  paddingTop: 8,
  paddingRight: 'clamp(10px, 3vw, 32px)',
  paddingBottom: 0,
  paddingLeft: `calc(clamp(10px, 3vw, 32px) + ${CHAT_MESSAGE_AVATAR_GUTTER}px)`,
};

/**
 * 卡片按「状态行 / 正文 / 阶段」三行纵向排布。
 *
 * 早期是左右两栏（正文 + 右侧阶段进度与视图切换），实测 860px 卡内正文只分到
 * 479px，失败原因被迫折成三四行、整卡撑到 122px —— 首屏被顶部卡吃掉的正是这段。
 * 改为纵向后正文独占整行宽度，阶段进度压到一行小字。
 */
const CARD_STYLE: CSSProperties = {
  display: 'grid',
  gap: 4,
  width: '100%',
  // 860 内容列扣除消息头像列后的正文宽度：左右边缘与下方消息正文列对齐。
  maxWidth: TEAM_CONVERSATION_COLUMN_MAX_WIDTH - CHAT_MESSAGE_AVATAR_GUTTER,
  boxSizing: 'border-box',
  padding: '8px 12px',
  border: '1px solid',
  borderRadius: 12,
  fontSize: 12,
};

const CARD_FOOTER_STYLE: CSSProperties = {
  width: 'auto',
  maxWidth: 'min(560px, 100%)',
  borderRadius: 10,
};

const STATUS_ROW_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  flexWrap: 'wrap',
  minWidth: 0,
};

const COPY_STYLE: CSSProperties = {
  display: 'grid',
  gap: 4,
  minWidth: 0,
};

const KICKER_STYLE: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  padding: '0 8px',
  borderRadius: 999,
  fontSize: 10,
  fontWeight: 700,
  letterSpacing: '0.02em',
  whiteSpace: 'nowrap',
  flexShrink: 0,
};

const HEADLINE_STYLE: CSSProperties = {
  fontSize: 13,
  fontWeight: 700,
  color: 'var(--fg-strong)',
  lineHeight: 1.4,
};

const NOTE_STYLE: CSSProperties = {
  fontSize: 11,
  fontWeight: 500,
  color: 'var(--fg-muted)',
};

const REASON_STYLE: CSSProperties = {
  margin: 0,
  fontSize: 12,
  lineHeight: 1.6,
  color: 'var(--fg-default)',
  whiteSpace: 'pre-wrap',
  wordBreak: 'break-word',
};

/** 默认最多展示两行（所有状态一致），避免超长失败原因把顶部卡撑满整屏；可展开查看完整原因。 */
const REASON_CLAMPED_STYLE: CSSProperties = {
  ...REASON_STYLE,
  display: '-webkit-box',
  WebkitBoxOrient: 'vertical',
  WebkitLineClamp: 2,
  overflow: 'hidden',
};

const REASON_ROW_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'baseline',
  gap: 8,
  minWidth: 0,
};

const REASON_TEXT_WRAP_STYLE: CSSProperties = {
  flex: '1 1 auto',
  minWidth: 0,
};

/** 无内联 background：底色 / hover / active / focus 由 `team-v2-control` 共享类提供。 */
const REASON_TOGGLE_STYLE: CSSProperties = {
  appearance: 'none',
  border: 'none',
  padding: 0,
  color: 'var(--accent)',
  fontSize: 11,
  fontWeight: 600,
  lineHeight: 1.4,
  cursor: 'pointer',
  flexShrink: 0,
};

const NEXT_STEP_STYLE: CSSProperties = {
  fontSize: 12,
  lineHeight: 1.5,
  color: 'var(--fg-muted)',
  minWidth: 0,
};

const RIGHT_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'flex-end',
  flexWrap: 'wrap',
  gap: 8,
  marginLeft: 'auto',
  flexShrink: 0,
  minWidth: 0,
  maxWidth: '100%',
};

/** 顶部插槽组合（待处理 chip + 视图切换）：窄屏允许内部换行，避免 375px 溢出。 */
const RIGHT_SLOT_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'flex-end',
  flexWrap: 'wrap',
  gap: 8,
  minWidth: 0,
  maxWidth: '100%',
};

const PROGRESS_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  flexWrap: 'wrap',
  minWidth: 0,
};

const PROGRESS_HEAD_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'baseline',
  gap: 4,
  fontSize: 10,
  fontWeight: 600,
  color: 'var(--fg-muted)',
  whiteSpace: 'nowrap',
};

const PROGRESS_TRACK_STYLE: CSSProperties = {
  display: 'flex',
  gap: 4,
};

export function TeamCurrentStateCard({
  state,
  rightSlot,
  onFocusPendingInteraction,
  compact = false,
  placement = 'page',
}: TeamCurrentStateCardProps): React.ReactElement {
  const [reasonExpanded, setReasonExpanded] = useState(false);
  const tone = TONE_META[state.tone];
  const color = tone.color;
  const awaitingConfirmation =
    state.tone === 'waiting' && state.pendingClarification?.awaitingConfirmation === true;
  const kicker =
    state.tone === 'waiting' && state.pendingClarificationCount === 0
      ? '当前状态'
      : awaitingConfirmation
        ? '等待你的确认'
        : tone.kicker;
  const progressIndex = state.stageIndex ?? 0;
  const reason = state.reason ?? null;
  const reasonIsLong = Boolean(reason && (reason.length > 72 || reason.includes('\n')));
  const inComposerFooter = placement === 'composerFooter';

  const cardStyle: CSSProperties = {
    ...CARD_STYLE,
    ...(compact ? { padding: '6px 12px' } : null),
    ...(inComposerFooter
      ? {
          ...CARD_FOOTER_STYLE,
          padding: compact ? '4px 10px' : '6px 10px',
        }
      : null),
    // composer footer 里的外层卡不描边、也不铺底色（保留 1px 透明边框占位，避免尺寸跳动）；
    // 页面顶部的卡点卡仍保留按语气着色的边框与底色。
    background: inComposerFooter
      ? 'transparent'
      : `color-mix(in srgb, ${color} 8%, var(--bg-overlay))`,
    borderColor: inComposerFooter ? 'transparent' : `color-mix(in srgb, ${color} 30%, transparent)`,
  };

  return (
    <div style={placement === 'composerFooter' ? CARD_OUTER_FOOTER_STYLE : CARD_OUTER_STYLE}>
      <section
        role="status"
        aria-live="polite"
        aria-label="团队当前步骤与卡点"
        data-testid="team-current-state-card"
        data-tone={state.tone}
        data-compact={compact ? 'true' : undefined}
        style={cardStyle}
      >
        <div style={COPY_STYLE}>
          <div style={STATUS_ROW_STYLE}>
            <span
              style={{
                ...KICKER_STYLE,
                ...(inComposerFooter
                  ? { padding: 0, background: 'transparent', border: 'none' }
                  : {
                      background: `color-mix(in srgb, ${color} 14%, transparent)`,
                      border: `1px solid color-mix(in srgb, ${color} 34%, transparent)`,
                    }),
                color,
              }}
            >
              {kicker}
            </span>
            <strong style={HEADLINE_STYLE}>{state.headline}</strong>
            {state.note ? <span style={NOTE_STYLE}>{state.note}</span> : null}

            <div style={RIGHT_STYLE}>
              {compact ? null : (
                <div style={PROGRESS_STYLE}>
                  <div style={PROGRESS_HEAD_STYLE}>
                    <span>阶段</span>
                    <strong
                      style={{ color: 'var(--fg-strong)', fontVariantNumeric: 'tabular-nums' }}
                    >
                      {progressIndex} / {state.stageCount}
                    </strong>
                  </div>
                  <div style={PROGRESS_TRACK_STYLE} aria-hidden="true">
                    {state.stages.map((stage) => (
                      <i
                        key={stage.layer}
                        data-stage-status={stage.status}
                        title={`${stage.label} · ${STAGE_STATUS_LABEL[stage.status]}`}
                        style={{
                          width: 16,
                          height: 4,
                          borderRadius: 999,
                          // 未开始段也必须看得见：`--border-default` 本身是 6% 透明度的
                          // 描边色，拿它填 16×4 的色块几乎不可见，首屏只剩一条红线，
                          // 看起来像误入的破折号而不是进度条。
                          background:
                            stage.status === 'pending'
                              ? 'color-mix(in srgb, var(--fg-muted) 26%, transparent)'
                              : STAGE_STATUS_COLOR[stage.status],
                        }}
                      />
                    ))}
                  </div>
                </div>
              )}

              {state.pendingClarificationCount > 0 && onFocusPendingInteraction ? (
                <button
                  type="button"
                  className="team-v2-control team-v2-control--transparent"
                  onClick={onFocusPendingInteraction}
                  style={{
                    padding: '4px 8px',
                    borderRadius: 999,
                    ...(inComposerFooter
                      ? { border: 'none' }
                      : { border: `1px solid color-mix(in srgb, ${color} 40%, transparent)` }),
                    color,
                    fontSize: 11,
                    fontWeight: 700,
                    cursor: 'pointer',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {awaitingConfirmation ? '确认共识' : '回答澄清'} {state.pendingClarificationCount}
                </button>
              ) : null}

              {rightSlot ? <div style={RIGHT_SLOT_STYLE}>{rightSlot}</div> : null}
            </div>
          </div>

          {!compact && reason ? (
            <div style={REASON_ROW_STYLE}>
              <p
                style={{
                  ...(reasonIsLong && !reasonExpanded ? REASON_CLAMPED_STYLE : REASON_STYLE),
                  ...REASON_TEXT_WRAP_STYLE,
                }}
              >
                {reason}
              </p>
              {reasonIsLong ? (
                <button
                  type="button"
                  className="team-v2-control team-v2-control--transparent"
                  style={REASON_TOGGLE_STYLE}
                  onClick={() => setReasonExpanded((expanded) => !expanded)}
                  aria-expanded={reasonExpanded}
                >
                  {reasonExpanded ? '收起完整原因' : '展开完整原因'}
                </button>
              ) : null}
            </div>
          ) : null}
          {!compact && state.nextStep ? (
            <div style={NEXT_STEP_STYLE}>下一步：{state.nextStep}</div>
          ) : null}
        </div>
      </section>
    </div>
  );
}
