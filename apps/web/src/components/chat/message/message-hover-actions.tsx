import { useCallback, useEffect, useRef, useState } from 'react';
import { copyTextToClipboard } from '../../layout/file-tree/file-tree-actions.js';

/**
 * How long the copy button stays in its "✓ 已复制" / "✕ 复制失败" state
 * before reverting to the default label. Mirrors the value used by
 * the in-block code copy button so the two affordances feel uniform.
 */
const COPY_FEEDBACK_MS = 1500;

type CopyState = 'idle' | 'copied' | 'failed' | 'empty';

const COPY_STATE_LABEL: Record<CopyState, string> = {
  idle: '复制',
  copied: '✓ 已复制',
  failed: '✕ 复制失败',
  empty: '无可复制内容',
};

const COPY_STATE_TITLE: Record<CopyState, string> = {
  idle: '复制消息内容',
  copied: '已复制到剪贴板',
  failed: '复制失败，请检查浏览器的剪贴板权限后重试',
  empty: '这条消息没有可复制的文本',
};

const COPY_STATE_ARIA_LABEL: Record<CopyState, string> = {
  idle: '复制消息',
  copied: '已复制',
  failed: '复制失败',
  empty: '无可复制内容',
};

/**
 * Floating action toolbar that overlays the top-right corner of a
 * chat message bubble. The button group is invisible by default and
 * fades in when the user hovers (or focuses any descendant of) the
 * `.chat-message-row` parent — see `chat-message.css` for the hover
 * trigger. Keeping the trigger in CSS means the toolbar adds zero
 * runtime listeners per message, which matters when 100+ messages
 * are mounted.
 *
 * The toolbar is intentionally minimal: only the copy action is
 * surfaced for now. Quote / forward / regenerate live separately
 * (assistant action header, regenerate banner) so this overlay
 * stays a single-purpose primitive.
 *
 * Every click must produce a visible result. Four states are rendered —
 * `idle` / `copied` / `failed` / `empty` — because a clipboard write can
 * legitimately fail (permission denied, document not focused, browser policy)
 * and a message can carry no copyable text at all. Silently swallowing either
 * case is indistinguishable from a dead button: the user clicks, nothing
 * happens, and the only way to notice is to paste somewhere.
 * The status span below the button carries the same message to screen readers.
 */
export function MessageHoverActions({
  getCopyText,
  isBookmarked = false,
  onToggleBookmark,
}: {
  getCopyText: () => string;
  isBookmarked?: boolean;
  onToggleBookmark?: () => void;
}) {
  const [copyState, setCopyState] = useState<CopyState>('idle');
  const timerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current != null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  const scheduleReset = useCallback(() => {
    if (timerRef.current != null) {
      window.clearTimeout(timerRef.current);
    }
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      if (mountedRef.current) {
        setCopyState('idle');
      }
    }, COPY_FEEDBACK_MS);
  }, []);

  const handleCopy = useCallback(() => {
    const text = getCopyText();
    if (!text || text.trim().length === 0) {
      setCopyState('empty');
      scheduleReset();
      return;
    }
    void copyTextToClipboard(text)
      .then(() => {
        if (!mountedRef.current) return;
        setCopyState('copied');
        scheduleReset();
      })
      .catch((error: unknown) => {
        // 失败必须可见：静默吞掉会让按钮看起来「点了没反应」，
        // 而这正是「复制不能用」最容易被误判成前端失效的形态。
        console.warn('[chat] 复制消息失败', error);
        if (!mountedRef.current) return;
        setCopyState('failed');
        scheduleReset();
      });
  }, [getCopyText, scheduleReset]);

  return (
    <div className="chat-message-hover-actions" data-copy-state={copyState}>
      <button
        type="button"
        className="chat-message-hover-action"
        data-copy-state={copyState}
        onClick={handleCopy}
        title={COPY_STATE_TITLE[copyState]}
        aria-label={COPY_STATE_ARIA_LABEL[copyState]}
      >
        {COPY_STATE_LABEL[copyState]}
      </button>
      <span className="chat-message-hover-actions__status" role="status" aria-live="polite">
        {copyState === 'copied'
          ? '已复制到剪贴板'
          : copyState === 'failed'
            ? '复制失败'
            : copyState === 'empty'
              ? '无可复制内容'
              : ''}
      </span>
      {onToggleBookmark && (
        <button
          type="button"
          className="chat-message-hover-action"
          data-bookmarked={isBookmarked ? 'true' : undefined}
          onClick={(event) => {
            event.stopPropagation();
            onToggleBookmark();
          }}
          title={isBookmarked ? '取消收藏' : '收藏此消息'}
          aria-label={isBookmarked ? '取消收藏' : '收藏'}
          style={{
            color: isBookmarked ? 'var(--warning)' : undefined,
          }}
        >
          {isBookmarked ? '⭐' : '☆'}
        </button>
      )}
    </div>
  );
}
