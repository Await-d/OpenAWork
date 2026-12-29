/**
 * TeamPlanningProgressCard · 主对话流内的上游规划进度卡。
 *
 * 规划层（PM1 / PM2）走非流式 LLM 调用，在模型返回前不会产生新的对话消息；
 * 只靠顶部一行 Banner 容易让用户误以为会话卡住。本卡片把 `planning.progress`
 * 的状态展开放在主对话流末尾：正在跑的层级、阶段、模型、第几次尝试、已等待时长、
 * 最近心跳、重试原因，以及该层最近一条落库输出的预览和「查看完整对话」入口。
 *
 * 纯展示组件：数据由调用方（`useTeamPlanningProgress` + 子会话消息）提供。
 */

import type { CSSProperties, ReactElement } from 'react';
import type { TeamPlanningProgressEntry } from '../../../../stores/team/team-events.js';
import { getRoleLayerIdentity } from '../../runtime/data/role-layer-identity.js';
import {
  formatPlanningProgressDuration,
  formatPlanningProgressHeartbeat,
  formatPlanningProgressSummary,
} from '../../runtime/data/planning-progress-display.js';

export interface TeamPlanningProgressCardProps {
  progress: TeamPlanningProgressEntry;
  now: number;
  /** 当前会话选中的模型名称（可选；只做展示）。 */
  modelLabel?: string | null;
  /** 该规划层级子会话最近一条 assistant 输出的预览（可选）。 */
  latestMessagePreview?: string | null;
  /** 打开该规划层级完整会话（通常由外层切到子会话详情）。 */
  onOpenSession?: (sessionId: string) => void;
}

const CONTAINER_STYLE: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 6,
  margin: '8px 0',
  padding: '10px 12px',
  border: '1px solid color-mix(in srgb, var(--accent) 30%, var(--border-default))',
  borderRadius: 10,
  background: 'color-mix(in srgb, var(--accent) 6%, var(--bg-overlay))',
  fontSize: 12,
  lineHeight: 1.5,
  color: 'var(--fg-default)',
};

const HEADER_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  flexWrap: 'wrap',
  gap: 8,
  minWidth: 0,
};

const DOT_STYLE: CSSProperties = {
  width: 7,
  height: 7,
  borderRadius: '50%',
  flexShrink: 0,
  background: 'var(--accent)',
};

const TITLE_STYLE: CSSProperties = {
  color: 'var(--fg-strong)',
  fontWeight: 700,
  minWidth: 0,
};

const STATUS_TEXT_STYLE: CSSProperties = {
  color: 'var(--accent)',
  fontSize: 11,
  fontWeight: 600,
  whiteSpace: 'nowrap',
};

const META_STYLE: CSSProperties = {
  color: 'var(--fg-muted)',
  fontSize: 11,
  minWidth: 0,
  overflowWrap: 'anywhere',
};

const PREVIEW_STYLE: CSSProperties = {
  color: 'var(--fg-muted)',
  fontSize: 11,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
};

const ACTION_ROW_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 8,
  flexWrap: 'wrap',
};

export function TeamPlanningProgressCard({
  progress,
  now,
  modelLabel = null,
  latestMessagePreview = null,
  onOpenSession,
}: TeamPlanningProgressCardProps): ReactElement {
  const identity = getRoleLayerIdentity(progress.layer);
  const stageElapsed = formatPlanningProgressDuration(Math.max(0, now - progress.stageStartedAt));
  const heartbeat = formatPlanningProgressHeartbeat(progress.heartbeatAt, now);
  const isRetrying = progress.status === 'retrying';
  const retryRemainingMs = Math.max(0, (progress.retryAt ?? now) - now);
  const retryCountdown =
    retryRemainingMs <= 0 ? '即将' : `${Math.ceil(retryRemainingMs / 1000)} 秒后`;
  const summary = formatPlanningProgressSummary(progress, now);
  const reason = progress.reason?.trim();

  return (
    <section
      data-testid="team-planning-progress-card"
      aria-label="上游规划进度"
      style={CONTAINER_STYLE}
    >
      <div style={HEADER_STYLE}>
        <span aria-hidden="true" style={{ ...DOT_STYLE, background: identity.color }} />
        <span style={TITLE_STYLE}>
          {identity.label} · {isRetrying ? '等待重试' : '上游规划中'}
        </span>
        <span style={STATUS_TEXT_STYLE}>
          {isRetrying
            ? `第 ${progress.attempt + 1} 次模型调用 ${retryCountdown}开始`
            : progress.stageLabel}
        </span>
      </div>
      <div style={META_STYLE} title={summary}>
        {isRetrying
          ? `「${progress.stageLabel}」阶段耗时 ${stageElapsed} · 最近心跳 ${heartbeat}${reason ? ` · 原因：${reason}` : ''}`
          : `正在调用规划模型「${progress.stageLabel}」 · 第 ${progress.attempt} 次模型调用 · 阶段耗时 ${stageElapsed} · 最近心跳 ${heartbeat}`}
      </div>
      {modelLabel ? <div style={META_STYLE}>模型：{modelLabel}</div> : null}
      {latestMessagePreview ? (
        <div style={PREVIEW_STYLE} title={latestMessagePreview}>
          该层最近输出：{latestMessagePreview}
        </div>
      ) : null}
      {onOpenSession ? (
        <div style={ACTION_ROW_STYLE}>
          <span style={META_STYLE}>
            {isRetrying
              ? '模型调用失败后将自动重试，无需重复发送消息'
              : '非流式规划调用进行中，模型返回后该层对话会出现在上下文中'}
          </span>
          <button
            type="button"
            className="team-v2-control team-v2-control--transparent"
            onClick={() => onOpenSession(progress.sessionId)}
          >
            查看该层完整对话
          </button>
        </div>
      ) : null}
    </section>
  );
}
