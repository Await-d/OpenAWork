import { useState } from 'react';
import type { CSSProperties } from 'react';
import { color, font, motion, radius, spacing } from '../tokens.js';

export interface SubagentTruncationNoticeProps {
  /** 可跳转的目标会话 id（子代理通知即子会话）；缺省时只展示提示文案。 */
  targetSessionId?: string;
  /** 点击「查看完整内容」的回调；未传时不渲染该操作。 */
  onOpen?: (targetSessionId: string) => void;
}

/**
 * 「通知正文被网关截断」的系统级提示。
 *
 * 网关对超长正文截断后追加的是**给模型看**的方括号标记
 * （`[子代理完成通知过长，已截断 — 完整内容见子会话 sessionID: …]`），直接当正文
 * 渲染就是一段原始日志：方括号 + 裸 UUID，既不像系统提示、也点不动。
 * `parseSyntheticNotice` 已在客户端剥离该标记，这里按系统提示的语义重新呈现：
 * 说明「你看到的内容不完整」，并在可跳转时给出「查看完整内容」入口。
 *
 * 语义色取 warning（琥珀）：表达的是「信息有缺失」，与标题行的 done/failed/
 * cancelled 状态标签同族，但用竖条 + 小字承载，不抢占标题行的状态语义。
 */
export function SubagentTruncationNotice({
  targetSessionId,
  onOpen,
}: SubagentTruncationNoticeProps) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);

  const interactive = Boolean(targetSessionId && onOpen);

  const actionStyle: CSSProperties = {
    appearance: 'none',
    margin: 0,
    padding: 0,
    border: 'none',
    background: 'transparent',
    font: 'inherit',
    cursor: 'pointer',
    color: hovered ? color.accentHover : color.accent,
    textDecoration: 'underline',
    textDecorationColor: color.accentBorder,
    textUnderlineOffset: 2,
    borderRadius: radius.xs,
    transition: `color ${motion.micro.duration} ${motion.micro.easing}`,
    ...(focused
      ? {
          outline: `2px solid ${color.accent}`,
          outlineOffset: 2,
          boxShadow: `0 0 0 4px ${color.accentSubtle}`,
        }
      : {}),
  };

  return (
    <div
      data-component="subagent-truncation"
      style={{
        display: 'flex',
        alignItems: 'center',
        flexWrap: 'wrap',
        gap: spacing[1],
        marginTop: spacing[2],
        fontFamily: font.sans,
        fontSize: 12,
        lineHeight: '16px',
        color: color.fgMuted,
      }}
    >
      <span
        aria-hidden="true"
        style={{
          width: 3,
          height: 12,
          borderRadius: radius.xs,
          background: color.warning,
          flexShrink: 0,
        }}
      />
      <span>内容过长，已截断</span>
      {interactive ? (
        <>
          <span aria-hidden="true" style={{ color: color.fgSubtle }}>
            ·
          </span>
          <button
            type="button"
            data-subagent-truncation-action="true"
            onClick={() => {
              if (targetSessionId) {
                onOpen?.(targetSessionId);
              }
            }}
            onMouseEnter={() => setHovered(true)}
            onMouseLeave={() => setHovered(false)}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            style={actionStyle}
          >
            查看完整内容 →
          </button>
        </>
      ) : null}
    </div>
  );
}
