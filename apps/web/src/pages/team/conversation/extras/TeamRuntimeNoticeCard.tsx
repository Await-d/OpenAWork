/**
 * TeamRuntimeNoticeCard · 团队运行时「失败 / 异常提示」结构化卡片
 *
 * 把网关写入会话的固定格式提示消息（⚠️ PM1 规划未能完成 / ❌ 层任务执行失败 …）
 * 渲染成 demo 风格的结构化卡片：标题 + 原因 + 下一步 + 可折叠技术详情。
 * 取代此前直接走 markdown 的「一大段文字墙」。
 *
 * 纯展示组件：解析结果由 `parseTeamRuntimeNotice` 传入，便于单测。
 */

import type { CSSProperties } from 'react';
import type { TeamRuntimeNotice, TeamRuntimeNoticeTone } from './team-runtime-notice.js';

export interface TeamRuntimeNoticeCardProps {
  notice: TeamRuntimeNotice;
}

interface ToneMeta {
  color: string;
  icon: string;
  label: string;
}

const TONE_META: Record<TeamRuntimeNoticeTone, ToneMeta> = {
  warning: { color: 'var(--warning)', icon: '⚠️', label: '需要注意' },
  danger: { color: 'var(--danger)', icon: '❌', label: '执行失败' },
  info: { color: 'var(--accent)', icon: 'ℹ️', label: '提示' },
};

const CARD_STYLE: CSSProperties = {
  display: 'grid',
  gap: 8,
  padding: '10px 12px',
  borderRadius: 10,
  border: '1px solid',
  fontSize: 12,
  lineHeight: 1.6,
};

const HEADER_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  flexWrap: 'wrap',
  minWidth: 0,
};

const TITLE_STYLE: CSSProperties = {
  fontSize: 12.5,
  fontWeight: 700,
  color: 'var(--fg-strong)',
  lineHeight: 1.45,
  minWidth: 0,
  wordBreak: 'break-word',
};

const CHIP_STYLE: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  padding: '1px 7px',
  borderRadius: 999,
  fontSize: 10,
  fontWeight: 700,
  whiteSpace: 'nowrap',
  flexShrink: 0,
};

const SECTION_STYLE: CSSProperties = {
  display: 'grid',
  gap: 2,
  minWidth: 0,
};

const LABEL_STYLE: CSSProperties = {
  fontSize: 10,
  fontWeight: 700,
  letterSpacing: '0.03em',
  color: 'var(--fg-muted)',
};

const TEXT_STYLE: CSSProperties = {
  margin: 0,
  fontSize: 12,
  lineHeight: 1.6,
  color: 'var(--fg-default)',
  whiteSpace: 'pre-wrap',
  wordBreak: 'break-word',
};

const HINT_STYLE: CSSProperties = {
  margin: 0,
  fontSize: 11.5,
  lineHeight: 1.55,
  color: 'var(--fg-muted)',
  whiteSpace: 'pre-wrap',
  wordBreak: 'break-word',
};

const DETAILS_STYLE: CSSProperties = {
  fontSize: 11,
  color: 'var(--fg-muted)',
};

const SUMMARY_STYLE: CSSProperties = {
  cursor: 'pointer',
  fontSize: 11,
  fontWeight: 600,
  color: 'var(--fg-muted)',
  outline: 'none',
  userSelect: 'none',
};

const PRE_STYLE: CSSProperties = {
  margin: '6px 0 0',
  padding: '6px 8px',
  borderRadius: 6,
  background: 'color-mix(in srgb, var(--bg-base) 60%, transparent)',
  border: '1px solid var(--border-subtle)',
  fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace',
  fontSize: 11,
  lineHeight: 1.55,
  color: 'var(--fg-default)',
  whiteSpace: 'pre-wrap',
  wordBreak: 'break-word',
  overflowX: 'auto',
};

export function TeamRuntimeNoticeCard({ notice }: TeamRuntimeNoticeCardProps) {
  const tone = TONE_META[notice.tone];

  return (
    <section
      data-testid="team-runtime-notice-card"
      data-tone={notice.tone}
      aria-label={`团队运行提示：${notice.title}`}
      style={{
        ...CARD_STYLE,
        background: `color-mix(in srgb, ${tone.color} 6%, var(--bg-overlay))`,
        borderColor: `color-mix(in srgb, ${tone.color} 28%, transparent)`,
      }}
    >
      <div style={HEADER_STYLE}>
        <span aria-hidden="true" style={{ fontSize: 13, flexShrink: 0 }}>
          {tone.icon}
        </span>
        <strong style={TITLE_STYLE}>{notice.title}</strong>
        <span
          style={{
            ...CHIP_STYLE,
            color: tone.color,
            background: `color-mix(in srgb, ${tone.color} 12%, transparent)`,
            border: `1px solid color-mix(in srgb, ${tone.color} 30%, transparent)`,
          }}
        >
          {tone.label}
        </span>
      </div>

      {notice.reason ? (
        <div style={SECTION_STYLE}>
          <span style={LABEL_STYLE}>原因</span>
          <p style={TEXT_STYLE}>{notice.reason}</p>
        </div>
      ) : null}

      {notice.nextStep ? (
        <div style={SECTION_STYLE}>
          <span style={LABEL_STYLE}>下一步</span>
          <p style={TEXT_STYLE}>{notice.nextStep}</p>
        </div>
      ) : null}

      {notice.hint ? <p style={HINT_STYLE}>{notice.hint}</p> : null}

      {notice.technicalDetail ? (
        <details style={DETAILS_STYLE}>
          <summary style={SUMMARY_STYLE}>技术详情</summary>
          <pre style={PRE_STYLE}>{notice.technicalDetail}</pre>
        </details>
      ) : null}
    </section>
  );
}
