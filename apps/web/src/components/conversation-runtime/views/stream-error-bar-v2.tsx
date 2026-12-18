import { useState } from 'react';
import type { UpstreamStreamSummary } from '@openAwork/shared';
import { copyTextToClipboard } from '../../layout/file-tree/file-tree-actions.js';
import { formatChatUpstreamSummaryLabel } from './upstream-summary-label.js';
import './stream-error-bar-v2.css';

export interface ChatStreamErrorBarProps {
  streamError: string | null;
  latestUpstreamSummary?: UpstreamStreamSummary | null;
  /**
   * Optional retry affordance. When provided, the bar shows a primary
   * "重试" button next to "知道了". Used by chat to re-send the last
   * user turn after a stream failure.
   */
  onRetry?: () => void;
  retryLabel?: string;
  /**
   * Optional progress line shown while the gateway / client is performing
   * automatic exponential-backoff retries (e.g. "自动重试中 · 第 2/3 次，约 2s 后…").
   * When present, the bar switches to a warning tone instead of pure danger.
   */
  retryProgress?: string | null;
  /**
   * Optional "keep going" affordance. When provided, the bar shows a primary
   * "继续对话" button next to "知道了". Unlike `onRetry` (which replays the
   * failed turn from scratch), this sends a fresh user turn so the agent
   * resumes the interrupted work. Used by chat, where the failed turn usually
   * already produced partial output and replaying it is not what the user
   * wants.
   */
  onContinue?: () => void;
  continueLabel?: string;
  /**
   * 「继续对话」此刻不可用（当前回合仍在跑 / 图片生成中）。
   *
   * 发送路径（`runSendMessage`）在忙态下**静默返回 false**，不给任何反馈——按钮
   * 若不置灰，用户点下去就是「点了没作用」。消费方与 composer 发送键同口径地传入。
   */
  continueDisabled?: boolean;
  onDismiss: () => void;
}

export function ChatStreamErrorBarV2({
  streamError,
  latestUpstreamSummary,
  onRetry,
  retryLabel = '重试',
  retryProgress = null,
  onContinue,
  continueLabel = '继续对话',
  continueDisabled = false,
  onDismiss,
}: ChatStreamErrorBarProps) {
  const [isExpanded, setIsExpanded] = useState(false);
  const [copySuccess, setCopySuccess] = useState(false);

  if (!streamError && !retryProgress) {
    return null;
  }

  const handleCopy = async () => {
    if (!streamError) return;
    try {
      await copyTextToClipboard(streamError);
      setCopySuccess(true);
      setTimeout(() => setCopySuccess(false), 2000);
    } catch (err) {
      console.error('复制失败:', err);
    }
  };

  const summaryLine = formatChatUpstreamSummaryLabel(latestUpstreamSummary);
  const isRetrying = Boolean(retryProgress) && !streamError;
  const primaryText = streamError ?? retryProgress ?? '';

  // 判断是否需要折叠(超过80字符)
  const needsExpand = primaryText.length > 80;
  const displayText = needsExpand && !isExpanded ? primaryText.slice(0, 80) + '...' : primaryText;

  const toneBorder = isRetrying ? 'var(--warning)' : 'var(--danger-border)';
  const toneFg = isRetrying ? 'var(--warning)' : 'var(--danger)';

  return (
    <div
      data-testid="chat-stream-error-bar"
      style={{
        padding: '0 8px 8px',
        flexShrink: 0,
      }}
    >
      <div
        style={{
          maxWidth: 860,
          margin: '0 auto',
          display: 'flex',
          flexDirection: 'column',
          gap: 4,
          border: `1.5px solid ${toneBorder}`,
          borderRadius: 10,
          padding: '10px 12px',
          boxShadow: `0 2px 8px color-mix(in srgb, ${toneFg} 12%, transparent)`,
        }}
      >
        {/* 主要内容行 */}
        <div
          className="chat-stream-error-main-row"
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 10,
          }}
        >
          {/* 图标 */}
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            style={{
              flexShrink: 0,
              marginTop: 2,
              color: toneFg,
            }}
          >
            {isRetrying ? (
              <>
                <polyline points="23 4 23 10 17 10" />
                <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" />
              </>
            ) : (
              <>
                <circle cx="12" cy="12" r="10" />
                <line x1="12" y1="8" x2="12" y2="12" />
                <line x1="12" y1="16" x2="12.01" y2="16" />
              </>
            )}
          </svg>

          {/* 错误文本 */}
          <div
            className="chat-stream-error-content"
            style={{
              minWidth: 0,
              flex: 1,
              display: 'flex',
              flexDirection: 'column',
              gap: 4,
            }}
          >
            <div
              style={{
                fontSize: 12.5,
                lineHeight: 1.55,
                color: toneFg,
                fontWeight: 600,
                wordBreak: 'break-word',
              }}
            >
              {displayText}
            </div>

            {/* 额外信息行 */}
            {(summaryLine || (streamError && retryProgress)) && (
              <div
                style={{
                  fontSize: 11,
                  lineHeight: 1.45,
                  color: `color-mix(in srgb, ${toneFg} 75%, var(--fg-muted))`,
                  display: 'flex',
                  flexWrap: 'wrap',
                  gap: 6,
                }}
              >
                {summaryLine && <span>{summaryLine}</span>}
                {streamError && retryProgress && (
                  <>
                    <span style={{ opacity: 0.6 }}>·</span>
                    <span>{retryProgress}</span>
                  </>
                )}
              </div>
            )}

            {/* 展开/收起按钮 */}
            {needsExpand && (
              <button
                type="button"
                onClick={() => setIsExpanded(!isExpanded)}
                style={{
                  alignSelf: 'flex-start',
                  border: 'none',
                  background: 'transparent',
                  color: `color-mix(in srgb, ${toneFg} 85%, var(--fg-strong))`,
                  fontSize: 11,
                  fontWeight: 600,
                  cursor: 'pointer',
                  padding: '2px 0',
                  textDecoration: 'underline',
                  textUnderlineOffset: 2,
                }}
              >
                {isExpanded ? '收起' : '查看完整信息'}
              </button>
            )}
          </div>

          {/* 操作按钮组 */}
          <div
            className="chat-stream-error-actions"
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              flexShrink: 0,
            }}
          >
            {/*
              「继续对话」排在「重试」之前：失败的那一轮通常已经产出了部分内容，
              用户想要的多数是「接着往下走」而不是「从头再跑一遍」。用 accent 色
              与 danger 色的重试区分开——错误条本身仍是危险语气，但主行动是常规操作。
            */}
            {onContinue && streamError ? (
              <button
                type="button"
                data-testid="chat-stream-error-continue"
                disabled={continueDisabled}
                title={continueDisabled ? '当前回合仍在运行，等它结束或停止后再继续' : undefined}
                onClick={onContinue}
                style={{
                  border: '1.5px solid var(--accent)',
                  background: 'color-mix(in srgb, var(--accent) 14%, transparent)',
                  color: 'var(--accent)',
                  fontSize: 11.5,
                  fontWeight: 700,
                  cursor: continueDisabled ? 'not-allowed' : 'pointer',
                  opacity: continueDisabled ? 0.5 : 1,
                  padding: '4px 12px',
                  borderRadius: 6,
                  flexShrink: 0,
                  transition: 'all 140ms ease',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 4,
                }}
                onMouseEnter={(e) => {
                  if (continueDisabled) return;
                  e.currentTarget.style.background =
                    'color-mix(in srgb, var(--accent) 22%, transparent)';
                  e.currentTarget.style.transform = 'translateY(-1px)';
                }}
                onMouseLeave={(e) => {
                  if (continueDisabled) return;
                  e.currentTarget.style.background =
                    'color-mix(in srgb, var(--accent) 14%, transparent)';
                  e.currentTarget.style.transform = 'translateY(0)';
                }}
              >
                <svg
                  width="11"
                  height="11"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <line x1="5" y1="12" x2="19" y2="12" />
                  <polyline points="12 5 19 12 12 19" />
                </svg>
                {continueLabel}
              </button>
            ) : null}

            {onRetry && streamError ? (
              <button
                type="button"
                data-testid="chat-stream-error-retry"
                onClick={onRetry}
                style={{
                  border: `1.5px solid ${toneFg}`,
                  background: `color-mix(in srgb, ${toneFg} 14%, transparent)`,
                  color: toneFg,
                  fontSize: 11.5,
                  fontWeight: 700,
                  cursor: 'pointer',
                  padding: '4px 12px',
                  borderRadius: 6,
                  flexShrink: 0,
                  transition: 'all 140ms ease',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 4,
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.background = `color-mix(in srgb, ${toneFg} 20%, transparent)`;
                  e.currentTarget.style.transform = 'translateY(-1px)';
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.background = `color-mix(in srgb, ${toneFg} 14%, transparent)`;
                  e.currentTarget.style.transform = 'translateY(0)';
                }}
              >
                <svg
                  width="11"
                  height="11"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <polyline points="23 4 23 10 17 10" />
                  <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" />
                </svg>
                {retryLabel}
              </button>
            ) : null}

            {streamError ? (
              <>
                <button
                  type="button"
                  data-testid="chat-stream-error-copy"
                  onClick={handleCopy}
                  title={copySuccess ? '已复制' : '复制错误信息'}
                  style={{
                    border: 'none',
                    background: 'transparent',
                    color: `color-mix(in srgb, ${toneFg} 75%, var(--fg-muted))`,
                    fontSize: 11.5,
                    fontWeight: 600,
                    cursor: 'pointer',
                    padding: '4px 8px',
                    flexShrink: 0,
                    borderRadius: 5,
                    transition: 'all 120ms ease',
                    display: 'flex',
                    alignItems: 'center',
                    gap: 4,
                  }}
                  onMouseEnter={(e) => {
                    e.currentTarget.style.background = `color-mix(in srgb, ${toneFg} 10%, transparent)`;
                    e.currentTarget.style.color = toneFg;
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.background = 'transparent';
                    e.currentTarget.style.color = `color-mix(in srgb, ${toneFg} 75%, var(--fg-muted))`;
                  }}
                >
                  {copySuccess ? (
                    <svg
                      width="11"
                      height="11"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2.5"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      aria-hidden="true"
                    >
                      <polyline points="20 6 9 17 4 12" />
                    </svg>
                  ) : (
                    <svg
                      width="11"
                      height="11"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      aria-hidden="true"
                    >
                      <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                    </svg>
                  )}
                  {copySuccess ? '已复制' : '复制'}
                </button>

                <button
                  type="button"
                  data-testid="chat-stream-error-dismiss"
                  onClick={onDismiss}
                  style={{
                    border: 'none',
                    background: 'transparent',
                    color: `color-mix(in srgb, ${toneFg} 75%, var(--fg-muted))`,
                    fontSize: 11.5,
                    fontWeight: 600,
                    cursor: 'pointer',
                    padding: '4px 8px',
                    flexShrink: 0,
                    borderRadius: 5,
                    transition: 'all 120ms ease',
                  }}
                  onMouseEnter={(e) => {
                    e.currentTarget.style.background = `color-mix(in srgb, ${toneFg} 10%, transparent)`;
                    e.currentTarget.style.color = toneFg;
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.background = 'transparent';
                    e.currentTarget.style.color = `color-mix(in srgb, ${toneFg} 75%, var(--fg-muted))`;
                  }}
                >
                  知道了
                </button>
              </>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}
