/**
 * TeamRuntimeNoticeCard · 团队运行时「失败 / 异常提示」结构化卡片
 *
 * 把网关写入会话的固定格式提示消息（⚠️ PM1 规划未能完成 / ❌ 层任务执行失败 …）
 * 渲染成 demo 风格的结构化卡片：标题 + 原因 + 下一步 + 可折叠技术详情。
 * 取代此前直接走 markdown 的「一大段文字墙」。
 *
 * 默认折叠成一行摘要（图标 + 标题 + 语气标签 + 原因预览），点击展开后显示
 * 原因 / 最新情况 / 下一步 / 提示 / 技术详情，避免警告与错误提示在消息流里
 * 长期占据整屏高度。
 *
 * 纯展示组件：解析结果由 `parseTeamRuntimeNotice` 传入，便于单测。
 */

import { useState, type CSSProperties, type ReactNode } from 'react';
import MarkdownMessageContent from '../../../../components/chat/markdown/markdown-message-content.js';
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
  gap: 0,
  padding: '5px 10px',
  borderRadius: 10,
  border: '1px solid',
  fontSize: 12,
  lineHeight: 1.5,
  minWidth: 0,
};

const HEADER_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  minWidth: 0,
};

/** 无内联 background：hover / active / focus 由 `team-v2-control` 共享类提供。 */
const HEADER_BUTTON_STYLE: CSSProperties = {
  appearance: 'none',
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  width: '100%',
  minWidth: 0,
  padding: 0,
  margin: 0,
  border: 'none',
  color: 'inherit',
  font: 'inherit',
  textAlign: 'left',
  cursor: 'pointer',
};

const ICON_STYLE: CSSProperties = {
  flexShrink: 0,
  fontSize: 13,
  lineHeight: 1,
};

const TITLE_STYLE: CSSProperties = {
  flex: '0 1 auto',
  minWidth: 0,
  fontSize: 12,
  fontWeight: 700,
  color: 'var(--fg-strong)',
  lineHeight: 1.45,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
};

const CHIP_STYLE: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  padding: '0 8px',
  borderRadius: 999,
  fontSize: 10,
  fontWeight: 700,
  whiteSpace: 'nowrap',
  flexShrink: 0,
};

const PREVIEW_STYLE: CSSProperties = {
  flex: '1 1 0',
  minWidth: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  fontSize: 11,
  color: 'var(--fg-muted)',
};

const CHEVRON_STYLE: CSSProperties = {
  flexShrink: 0,
  marginLeft: 'auto',
  fontSize: 10,
  lineHeight: 1,
  color: 'var(--fg-muted)',
};

const BODY_STYLE: CSSProperties = {
  display: 'grid',
  gap: 6,
  paddingTop: 6,
  minWidth: 0,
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

const MARKDOWN_BODY_STYLE: CSSProperties = {
  minWidth: 0,
  fontSize: 12,
  lineHeight: 1.6,
  color: 'var(--fg-default)',
  overflowWrap: 'anywhere',
};

const HINT_STYLE: CSSProperties = {
  margin: 0,
  fontSize: 12,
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
  userSelect: 'none',
};

const PRE_STYLE: CSSProperties = {
  margin: '8px 0 0',
  padding: 8,
  borderRadius: 8,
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
  const [expanded, setExpanded] = useState(false);
  const preview = notice.reason ?? notice.hint ?? null;
  const hasDetails = Boolean(
    notice.reason ||
    notice.nextStep ||
    notice.hint ||
    notice.bodyMarkdown ||
    notice.technicalDetail,
  );

  const headerContent: ReactNode = (
    <>
      <span aria-hidden="true" style={ICON_STYLE}>
        {tone.icon}
      </span>
      <strong style={TITLE_STYLE} title={notice.title}>
        {notice.title}
      </strong>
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
      {!expanded && preview ? (
        <span style={PREVIEW_STYLE} title={preview}>
          · {preview}
        </span>
      ) : null}
      {hasDetails ? (
        <span style={CHEVRON_STYLE} aria-hidden="true">
          {expanded ? '▴' : '▾'}
        </span>
      ) : null}
    </>
  );

  return (
    <section
      data-testid="team-runtime-notice-card"
      data-tone={notice.tone}
      data-expanded={expanded ? 'true' : 'false'}
      aria-label={`团队运行提示：${notice.title}`}
      style={{
        ...CARD_STYLE,
        background: `color-mix(in srgb, ${tone.color} 6%, var(--bg-overlay))`,
        borderColor: `color-mix(in srgb, ${tone.color} 28%, transparent)`,
      }}
    >
      <div style={HEADER_STYLE}>
        {hasDetails ? (
          <button
            type="button"
            className="team-v2-control team-v2-control--transparent"
            style={HEADER_BUTTON_STYLE}
            aria-expanded={expanded}
            aria-label={`${expanded ? '收起' : '展开'}提示：${notice.title}`}
            onClick={() => setExpanded((value) => !value)}
          >
            {headerContent}
          </button>
        ) : (
          headerContent
        )}
      </div>

      {expanded && hasDetails ? (
        <div style={BODY_STYLE}>
          {notice.reason ? (
            <div style={SECTION_STYLE}>
              <span style={LABEL_STYLE}>原因</span>
              <p style={TEXT_STYLE}>{notice.reason}</p>
            </div>
          ) : null}

          {notice.bodyMarkdown ? (
            <div style={MARKDOWN_BODY_STYLE}>
              <MarkdownMessageContent content={notice.bodyMarkdown} />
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
              <summary
                className="team-v2-control team-v2-control--transparent"
                style={SUMMARY_STYLE}
              >
                技术详情
              </summary>
              <pre style={PRE_STYLE}>{notice.technicalDetail}</pre>
            </details>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
