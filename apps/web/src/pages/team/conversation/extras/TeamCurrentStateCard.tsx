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
  TeamCurrentStateStage,
  TeamCurrentStateTone,
  TeamStateStageStatus,
} from './team-current-state.js';

export interface TeamCurrentStateCardProps {
  state: TeamCurrentState;
  /** 右侧附加操作（待处理 chip / 视图切换等），与运行横幅共用同一插槽。 */
  rightSlot?: ReactNode;
  /** 点击「回答澄清」：定位到澄清面板。 */
  onFocusPendingInteraction?: () => void;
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

const CARD_OUTER_STYLE: CSSProperties = {
  display: 'flex',
  justifyContent: 'center',
  flexShrink: 0,
  // 与滚动区同一条水平内边距：卡片与消息列 / composer 共用 860px 居中轴，
  // 不再出现「顶部卡横跨整屏、对话列窄窄居中」的错位。
  padding: '8px clamp(10px, 3vw, 32px) 0',
};

const CARD_STYLE: CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 12,
  width: '100%',
  maxWidth: TEAM_CONVERSATION_COLUMN_MAX_WIDTH,
  boxSizing: 'border-box',
  padding: '10px 14px',
  border: '1px solid',
  borderRadius: 12,
  fontSize: 12,
};

const COPY_STYLE: CSSProperties = {
  display: 'grid',
  gap: 4,
  flex: '1 1 320px',
  minWidth: 0,
};

const HEADLINE_ROW_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  flexWrap: 'wrap',
  minWidth: 0,
};

const KICKER_STYLE: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  padding: '1px 7px',
  borderRadius: 999,
  fontSize: 10,
  fontWeight: 700,
  letterSpacing: '0.02em',
  whiteSpace: 'nowrap',
  flexShrink: 0,
};

const HEADLINE_STYLE: CSSProperties = {
  fontSize: 12.5,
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

/** 默认最多展示两行，避免超长失败原因把顶部卡撑满整屏；可展开查看完整原因。 */
const REASON_CLAMPED_STYLE: CSSProperties = {
  ...REASON_STYLE,
  display: '-webkit-box',
  WebkitBoxOrient: 'vertical',
  WebkitLineClamp: 2,
  overflow: 'hidden',
};

const REASON_ROW_STYLE: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'flex-start',
  gap: 2,
  minWidth: 0,
};

const REASON_TOGGLE_STYLE: CSSProperties = {
  appearance: 'none',
  border: 'none',
  background: 'transparent',
  padding: 0,
  color: 'var(--accent)',
  fontSize: 11,
  fontWeight: 600,
  lineHeight: 1.4,
  cursor: 'pointer',
};

const NEXT_STEP_STYLE: CSSProperties = {
  fontSize: 11.5,
  lineHeight: 1.5,
  color: 'var(--fg-muted)',
};

const RIGHT_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'flex-end',
  flexWrap: 'wrap',
  gap: 12,
  flexShrink: 0,
};

const PROGRESS_STYLE: CSSProperties = {
  display: 'grid',
  gap: 4,
  justifyItems: 'end',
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
  gap: 3,
};

const PROGRESS_STAGE_ROW_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 6,
  flexWrap: 'wrap',
  justifyContent: 'flex-end',
};

function StageChip({ stage }: { readonly stage: TeamCurrentStateStage }) {
  const color = STAGE_STATUS_COLOR[stage.status];
  return (
    <span
      data-stage-status={stage.status}
      title={`${stage.label} · ${STAGE_STATUS_LABEL[stage.status]}`}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 3,
        fontSize: 10,
        fontWeight: 600,
        color: stage.status === 'pending' ? 'var(--fg-muted)' : color,
        opacity: stage.status === 'pending' ? 0.7 : 1,
        whiteSpace: 'nowrap',
      }}
    >
      <i
        aria-hidden="true"
        style={{
          width: 6,
          height: 6,
          borderRadius: '50%',
          background: color,
          flexShrink: 0,
        }}
      />
      {stage.short}
    </span>
  );
}

export function TeamCurrentStateCard({
  state,
  rightSlot,
  onFocusPendingInteraction,
}: TeamCurrentStateCardProps): React.ReactElement {
  const [reasonExpanded, setReasonExpanded] = useState(false);
  const tone = TONE_META[state.tone];
  const color = tone.color;
  const kicker =
    state.tone === 'waiting' && state.pendingClarificationCount === 0 ? '当前状态' : tone.kicker;
  const progressIndex = state.stageIndex ?? 0;
  const reason = state.reason ?? null;
  const reasonIsLong = Boolean(reason && (reason.length > 72 || reason.includes('\n')));

  const cardStyle: CSSProperties = {
    ...CARD_STYLE,
    background: `color-mix(in srgb, ${color} 8%, var(--bg-overlay))`,
    borderColor: `color-mix(in srgb, ${color} 30%, transparent)`,
  };

  return (
    <div style={CARD_OUTER_STYLE}>
      <section
        role="status"
        aria-live="polite"
        aria-label="团队当前步骤与卡点"
        data-testid="team-current-state-card"
        data-tone={state.tone}
        style={cardStyle}
      >
        <div style={COPY_STYLE}>
          <div style={HEADLINE_ROW_STYLE}>
            <span
              style={{
                ...KICKER_STYLE,
                color,
                background: `color-mix(in srgb, ${color} 14%, transparent)`,
                border: `1px solid color-mix(in srgb, ${color} 34%, transparent)`,
              }}
            >
              {kicker}
            </span>
            <strong style={HEADLINE_STYLE}>{state.headline}</strong>
            {state.note ? <span style={NOTE_STYLE}>{state.note}</span> : null}
          </div>
          {reason ? (
            <div style={REASON_ROW_STYLE}>
              <p style={reasonIsLong && !reasonExpanded ? REASON_CLAMPED_STYLE : REASON_STYLE}>
                {reason}
              </p>
              {reasonIsLong ? (
                <button
                  type="button"
                  style={REASON_TOGGLE_STYLE}
                  onClick={() => setReasonExpanded((expanded) => !expanded)}
                  aria-expanded={reasonExpanded}
                >
                  {reasonExpanded ? '收起完整原因' : '展开完整原因'}
                </button>
              ) : null}
            </div>
          ) : null}
          {state.nextStep ? <div style={NEXT_STEP_STYLE}>下一步：{state.nextStep}</div> : null}
        </div>

        <div style={RIGHT_STYLE}>
          <div style={PROGRESS_STYLE}>
            <div style={PROGRESS_HEAD_STYLE}>
              <span>阶段进度</span>
              <strong style={{ color: 'var(--fg-strong)', fontVariantNumeric: 'tabular-nums' }}>
                {progressIndex} / {state.stageCount}
              </strong>
            </div>
            <div style={PROGRESS_TRACK_STYLE} aria-hidden="true">
              {state.stages.map((stage) => (
                <i
                  key={stage.layer}
                  data-stage-status={stage.status}
                  style={{
                    width: 20,
                    height: 4,
                    borderRadius: 999,
                    background:
                      stage.status === 'pending'
                        ? 'color-mix(in srgb, var(--border-subtle) 70%, transparent)'
                        : STAGE_STATUS_COLOR[stage.status],
                  }}
                />
              ))}
            </div>
            <div style={PROGRESS_STAGE_ROW_STYLE}>
              {state.stages.map((stage) => (
                <StageChip key={stage.layer} stage={stage} />
              ))}
            </div>
          </div>

          {state.pendingClarificationCount > 0 && onFocusPendingInteraction ? (
            <button
              type="button"
              onClick={onFocusPendingInteraction}
              style={{
                padding: '4px 10px',
                borderRadius: 999,
                border: `1px solid color-mix(in srgb, ${color} 40%, transparent)`,
                background: `color-mix(in srgb, ${color} 12%, var(--bg-overlay))`,
                color,
                fontSize: 11,
                fontWeight: 700,
                cursor: 'pointer',
                whiteSpace: 'nowrap',
              }}
            >
              回答澄清 {state.pendingClarificationCount}
            </button>
          ) : null}

          {rightSlot ? (
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>{rightSlot}</div>
          ) : null}
        </div>
      </section>
    </div>
  );
}
