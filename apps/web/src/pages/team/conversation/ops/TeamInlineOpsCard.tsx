import type { CSSProperties } from 'react';

/* ── tone config ─────────────────────────────────────────────── */

/**
 * 语义色 token 必须用 **实际存在** 的自定义属性名。
 *
 * 历史实现给这四档各写了一个「带 hex 兜底的 `var()`」，而兜底里引用的自定义属性在
 * `apps/web/src/index.css` 的 36 个主题块中**从未定义过** ⇒ 按 CSS 规范兜底永远生效，
 * 四个状态色实际等于硬编码色值：换主题不变，亮色主题下观感尤其错位。
 * 仓库里真实可用的名字是 `--info` / `--warning` / `--danger` / `--success`。
 *
 * 同时刻意**不写兜底值**：兜底会把「token 改名 / 漏定义」这类问题静默吞掉，
 * 让下一次改造又得靠肉眼在浏览器里发现。缺 token 就该露出原色，而不是伪装成正确。
 */
const TONE_TINT: Record<TeamInlineOpsCardProps['tone'], string> = {
  progress: 'var(--info)',
  block: 'var(--warning)',
  fail: 'var(--danger)',
  done: 'var(--success)',
};

/* ── style constants ─────────────────────────────────────────── */

function cardStyle(tone: TeamInlineOpsCardProps['tone']): CSSProperties {
  const tint = TONE_TINT[tone];
  return {
    display: 'flex',
    gap: 0,
    borderRadius: 8,
    border: `1px solid color-mix(in srgb, ${tint} 25%, transparent)`,
    background: 'var(--bg-overlay)',
    overflow: 'hidden',
  };
}

const COLOR_BAR_STYLE: CSSProperties = {
  // 状态色条宽：这是描边宽、不参与 4/8/12/16/20/24/32/48 间距标尺。
  width: 3,
  flexShrink: 0,
  alignSelf: 'stretch',
  borderRadius: '8px 0 0 8px',
};

function colorBarTint(tone: TeamInlineOpsCardProps['tone']): CSSProperties {
  return { background: TONE_TINT[tone] };
}

const BODY_WRAP: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 4,
  flex: 1,
  minWidth: 0,
  padding: '8px 12px',
};

const TITLE_STYLE: CSSProperties = {
  fontSize: 12,
  fontWeight: 600,
  lineHeight: '17px',
  color: 'var(--fg-default)',
};

const TEXT_STYLE: CSSProperties = {
  fontSize: 11,
  lineHeight: '16px',
  color: 'var(--fg-muted)',
};

const TIME_STYLE: CSSProperties = {
  fontSize: 10,
  color: 'var(--fg-muted)',
  whiteSpace: 'nowrap',
};

const CODE_STYLE: CSSProperties = {
  fontSize: 10,
  fontFamily: 'var(--font-mono, monospace)',
  padding: '2px 6px',
  borderRadius: 4,
  background: 'color-mix(in srgb, var(--fg-muted) 8%, transparent)',
  color: 'var(--fg-muted)',
  whiteSpace: 'pre-wrap',
  wordBreak: 'break-all',
  maxHeight: 60,
  overflow: 'auto',
};

const ACTIONS_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 4,
  flexWrap: 'wrap',
};

function btnStyle(variant?: string): CSSProperties {
  const base: CSSProperties = {
    display: 'inline-flex',
    alignItems: 'center',
    padding: '2px 8px',
    borderRadius: 6,
    fontSize: 10,
    fontWeight: 500,
    lineHeight: '18px',
    cursor: 'pointer',
    border: '1px solid color-mix(in srgb, var(--border-default) 60%, transparent)',
    background: 'color-mix(in srgb, var(--bg-overlay) 80%, transparent)',
    color: 'var(--fg-muted)',
    transition: 'background 160ms ease, color 120ms ease',
  };
  if (variant === 'primary') {
    return {
      ...base,
      background: 'color-mix(in srgb, var(--accent) 18%, transparent)',
      color: 'var(--accent)',
      borderColor: 'color-mix(in srgb, var(--accent) 30%, transparent)',
    };
  }
  if (variant === 'danger') {
    return {
      ...base,
      background: 'color-mix(in srgb, var(--danger) 12%, transparent)',
      color: 'var(--danger)',
      borderColor: 'color-mix(in srgb, var(--danger) 25%, transparent)',
    };
  }
  // ghost：颜色 / 边框 / 背景 / 光标与 :hover / :active / :focus-visible 状态交给
  // 外部 className 的 CSS（内联声明会压过伪类规则），这里只保留几何与排版。
  if (variant === 'ghost') {
    return {
      display: 'inline-flex',
      alignItems: 'center',
      padding: '2px 8px',
      borderRadius: 6,
      fontSize: 10,
      fontWeight: 500,
      lineHeight: '18px',
      transition: 'background 160ms ease, color 120ms ease, border-color 160ms ease',
    };
  }
  return base;
}

const ARTIFACT_BTN_STYLE: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  padding: '2px 8px',
  borderRadius: 6,
  fontSize: 10,
  fontWeight: 500,
  lineHeight: '18px',
  cursor: 'pointer',
  border: '1px solid color-mix(in srgb, var(--border-subtle) 50%, transparent)',
  background: 'transparent',
  color: 'var(--fg-muted)',
  textDecoration: 'underline',
  textDecorationStyle: 'dotted',
  textDecorationColor: 'color-mix(in srgb, var(--fg-muted) 40%, transparent)',
  transition: 'color 120ms ease',
};

const DONE_NOTE_STYLE: CSSProperties = {
  fontSize: 10,
  fontWeight: 500,
  color: 'var(--success)',
  whiteSpace: 'nowrap',
};

/* ── props ───────────────────────────────────────────────────── */

export interface InlineOpsAction {
  id: string;
  label: string;
  variant?: 'primary' | 'danger' | 'default' | 'ghost';
  onClick?: () => void;
  /** 忙碌 / 不可用态：按钮禁用，样式见 btnStyle 的 disabled 内联补充。 */
  disabled?: boolean;
  /** 覆盖按钮可读名称（如「关闭失败项 <handoffId>」这类需要上下文的动作）。 */
  ariaLabel?: string;
  /** 伪类状态由外部 CSS 提供时使用（配合 ghost 变体）。 */
  className?: string;
}

export interface InlineOpsArtifact {
  id: string;
  label: string;
  onClick?: () => void;
}

export interface TeamInlineOpsCardProps {
  tone: 'progress' | 'block' | 'fail' | 'done';
  title: string;
  body?: string;
  timeLabel?: string;
  code?: string;
  actions?: InlineOpsAction[];
  artifacts?: InlineOpsArtifact[];
  doneNote?: string;
}

/* ── component ───────────────────────────────────────────────── */

export function TeamInlineOpsCard({
  tone,
  title,
  body,
  timeLabel,
  code,
  actions,
  artifacts,
  doneNote,
}: TeamInlineOpsCardProps) {
  return (
    <div style={cardStyle(tone)}>
      <div style={{ ...COLOR_BAR_STYLE, ...colorBarTint(tone) }} />
      <div style={BODY_WRAP}>
        {/* header row */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span style={TITLE_STYLE}>{title}</span>
          {timeLabel != null && timeLabel !== '' && <span style={TIME_STYLE}>{timeLabel}</span>}
          {doneNote != null && doneNote !== '' && <span style={DONE_NOTE_STYLE}>{doneNote}</span>}
        </div>

        {/* body */}
        {body != null && body !== '' && <span style={TEXT_STYLE}>{body}</span>}

        {/* code */}
        {code != null && code !== '' && (
          <pre style={CODE_STYLE}>
            <code>{code}</code>
          </pre>
        )}

        {/* actions row */}
        {((actions != null && actions.length > 0) ||
          (artifacts != null && artifacts.length > 0)) && (
          <div style={ACTIONS_STYLE}>
            {actions?.map((a) => (
              <button
                key={a.id}
                type="button"
                className={a.className}
                style={{
                  ...btnStyle(a.variant),
                  ...(a.disabled ? { opacity: 0.55, cursor: 'not-allowed' } : {}),
                }}
                onClick={a.onClick}
                disabled={a.disabled}
                aria-label={a.ariaLabel}
              >
                {a.label}
              </button>
            ))}
            {artifacts?.map((ar) => (
              <button key={ar.id} type="button" style={ARTIFACT_BTN_STYLE} onClick={ar.onClick}>
                {ar.label}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
