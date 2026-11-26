import React from 'react';

export interface ChatScrollBottomButtonProps {
  streaming: boolean;
  hasPendingFollowContent: boolean;
  onScrollToBottom: () => void;
  /**
   * 会话切换快照并入后、用户当时不在底部看到的新消息条数。
   *
   * 与 `hasPendingFollowContent`（流式期间未读完的内容）分开表达：前者是「你离开
   * 期间这批会话发生了 N 条新消息」，后者是「正在流的内容你还没看」。两者可叠加，
   * 此时以计数为准（更具体），强调态共用同一套配色。
   */
  pendingNewMessageCount?: number;
}

export function ChatScrollBottomButton({
  streaming,
  hasPendingFollowContent,
  onScrollToBottom,
  pendingNewMessageCount = 0,
}: ChatScrollBottomButtonProps) {
  const emphasized = hasPendingFollowContent || pendingNewMessageCount > 0;
  const label =
    pendingNewMessageCount > 0
      ? `${pendingNewMessageCount} 条新消息`
      : streaming
        ? hasPendingFollowContent
          ? '有新内容 · 恢复聚焦'
          : '恢复最新对话'
        : '定位最新对话';
  return (
    <button
      type="button"
      data-testid="chat-scroll-bottom"
      onClick={onScrollToBottom}
      aria-label={
        pendingNewMessageCount > 0
          ? `有 ${pendingNewMessageCount} 条新消息，定位到最新对话`
          : streaming
            ? hasPendingFollowContent
              ? '有新内容，恢复最新对话聚焦'
              : '恢复最新对话聚焦'
            : '定位最新对话'
      }
      style={{
        position: 'absolute',
        left: '50%',
        bottom: 'calc(env(safe-area-inset-bottom, 0px) + 18px)',
        transform: 'translateX(-50%)',
        zIndex: 18,
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        minHeight: 36,
        padding: '0 14px',
        maxWidth: 'calc(100% - 28px)',
        borderRadius: 999,
        border: emphasized
          ? '1px solid color-mix(in oklch, var(--accent) 55%, var(--border-default))'
          : '1px solid var(--border-default)',
        background: emphasized
          ? 'color-mix(in oklch, var(--bg-overlay) 82%, var(--accent) 18%)'
          : 'var(--bg-overlay)',
        color: emphasized ? 'var(--fg-strong)' : 'var(--fg-default)',
        boxShadow: 'var(--shadow-md)',
        backdropFilter: 'blur(10px)',
        cursor: 'pointer',
        fontSize: 11,
        fontWeight: 600,
        touchAction: 'manipulation',
      }}
    >
      <svg
        aria-hidden="true"
        width="12"
        height="12"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M12 5v14" />
        <path d="m19 12-7 7-7-7" />
      </svg>
      {label}
    </button>
  );
}
