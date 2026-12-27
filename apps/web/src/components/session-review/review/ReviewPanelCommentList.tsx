import type { SessionReviewCommentView } from '@openAwork/web-client';

export interface ReviewPanelCommentListProps {
  readonly busy: boolean;
  /** 是否允许把评论发送到会话（默认允许）；能力关闭时按钮置灰。 */
  readonly canSend?: boolean;
  readonly comments: readonly SessionReviewCommentView[];
  readonly onDelete: (commentId: string) => void;
  readonly onReopen: (commentId: string) => void;
  readonly onResolve: (commentId: string) => void;
  /** 把未解决评论合成为一条消息发到会话。 */
  readonly onSend?: () => void;
  readonly sending?: boolean;
}

export function ReviewPanelCommentList({
  busy,
  canSend = true,
  comments,
  onDelete,
  onReopen,
  onResolve,
  onSend,
  sending = false,
}: ReviewPanelCommentListProps) {
  if (comments.length === 0) {
    return null;
  }

  const openCount = comments.filter((comment) => comment.status === 'open').length;

  return (
    <section aria-label="审查评论" className="review-panel-comment-list">
      <div className="review-panel-comment-list__header">
        <span>审查评论</span>
        <span className="review-panel-comment-list__summary">
          未解决 {openCount} / 共 {comments.length}
        </span>
        {onSend !== undefined && (
          <button
            className="review-panel-comment-list__send"
            disabled={busy || sending || openCount === 0 || !canSend}
            onClick={onSend}
            type="button"
          >
            {sending ? '发送中…' : `发送到会话（${openCount}）`}
          </button>
        )}
      </div>
      <div className="review-panel-comment-list__items">
        {comments.map((comment) => (
          <div
            className="review-panel-comment-list__item"
            data-status={comment.status}
            key={comment.id}
          >
            <div className="review-panel-comment-list__meta">
              <span className="review-panel-comment-list__path">
                {comment.filePath}:{comment.lineStart}
                {comment.lineEnd !== comment.lineStart ? `–${comment.lineEnd}` : ''}
              </span>
              <span className="review-panel-comment-list__status">
                {comment.status === 'resolved' ? '已解决' : '待处理'}
              </span>
              {comment.anchorStatus === 'stale' && (
                <span className="review-panel-comment-list__stale">原文已变化</span>
              )}
              <span className="review-panel-comment-list__actions">
                <button
                  disabled={busy}
                  onClick={() =>
                    comment.status === 'resolved' ? onReopen(comment.id) : onResolve(comment.id)
                  }
                  type="button"
                >
                  {comment.status === 'resolved' ? '重新打开' : '解决'}
                </button>
                <button
                  className="review-panel-comment-list__delete"
                  disabled={busy}
                  onClick={() => onDelete(comment.id)}
                  type="button"
                >
                  删除
                </button>
              </span>
            </div>
            <div className="review-panel-comment-list__body">{comment.body}</div>
          </div>
        ))}
      </div>
    </section>
  );
}
